import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, type BridgeDb } from "../src/db.js";
import {
  IDLE_UPGRADE_FENCE_KEY, readIdleUpgradeState, releaseIdleUpgradeWithRetry, tryAdmitIdleUpgrade,
} from "../src/idleUpgradeAdmission.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const OTHER_TOKEN = "11111111-1111-4111-8111-111111111111";

let dir: string;
let path: string;
let db: BridgeDb;
let holder: Database.Database | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-idle-release-"));
  path = join(dir, "interactive.sqlite");
  db = openDb(path);
});
afterEach(() => {
  try { holder?.close(); } catch { /* already closed */ }
  holder = undefined;
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function admit() {
  const result = tryAdmitIdleUpgrade(path);
  if (result.state !== "admitted") throw new Error("test fixture was not idle");
  return result.fence;
}

/** A second connection that holds the SQLite write lock until released. */
function holdWriteLock(): () => void {
  holder = new Database(path);
  holder.exec("BEGIN IMMEDIATE");
  return () => { holder!.exec("COMMIT"); };
}

function fakeClock() {
  let now = 0;
  return { now: () => now, sleep: (ms: number) => { now += ms; } };
}

describe("releaseIdleUpgradeWithRetry", () => {
  it("succeeds after a second connection releases its write lock during backoff", () => {
    const fence = admit();
    const release = holdWriteLock();
    const clock = fakeClock();
    let sleeps = 0;
    const outcome = releaseIdleUpgradeWithRetry(path, fence.token, {
      busyTimeoutMs: 0, budgetMs: 5_000, now: clock.now,
      sleep: (ms) => { sleeps++; clock.sleep(ms); if (sleeps === 2) release(); },
    });
    expect(outcome).toEqual({ released: true });
    expect(sleeps).toBe(2);
    expect(readIdleUpgradeState(path)).toBe("idle");
  });

  it("reports busy_exhausted and keeps the fence when the lock outlasts the budget", () => {
    const fence = admit();
    holdWriteLock();
    const clock = fakeClock();
    const outcome = releaseIdleUpgradeWithRetry(path, fence.token, {
      busyTimeoutMs: 0, budgetMs: 1_000, now: clock.now, sleep: clock.sleep,
    });
    expect(outcome).toMatchObject({ released: false, reason: "busy_exhausted" });
    expect(clock.now()).toBeGreaterThanOrEqual(1_000);
    expect(db.getSetting(IDLE_UPGRADE_FENCE_KEY)).toBeTruthy();
  });

  it("keeps retrying for 30 seconds by default", () => {
    const fence = admit();
    const release = holdWriteLock();
    const clock = fakeClock();
    const outcome = releaseIdleUpgradeWithRetry(path, fence.token, {
      busyTimeoutMs: 0, now: clock.now,
      sleep: (ms) => { clock.sleep(ms); if (clock.now() >= 29_000) release(); },
    });
    expect(outcome).toEqual({ released: true });
    expect(readIdleUpgradeState(path)).toBe("idle");
  });

  it("gives up with busy_exhausted once the 30-second default budget is spent", () => {
    const fence = admit();
    holdWriteLock();
    const clock = fakeClock();
    const outcome = releaseIdleUpgradeWithRetry(path, fence.token, { busyTimeoutMs: 0, now: clock.now, sleep: clock.sleep });
    expect(outcome).toMatchObject({ released: false, reason: "busy_exhausted" });
    expect(clock.now()).toBe(30_000);
    expect(db.getSetting(IDLE_UPGRADE_FENCE_KEY)).toBeTruthy();
  });

  it("fails fast with token_mismatch and never retries or removes the fence", () => {
    admit();
    let sleeps = 0;
    const outcome = releaseIdleUpgradeWithRetry(path, OTHER_TOKEN, { sleep: () => { sleeps++; } });
    expect(outcome).toMatchObject({ released: false, reason: "token_mismatch" });
    expect(sleeps).toBe(0);
    expect(db.getSetting(IDLE_UPGRADE_FENCE_KEY)).toBeTruthy();
  });

  it("reports a missing fence as token_mismatch", () => {
    expect(releaseIdleUpgradeWithRetry(path, OTHER_TOKEN, { sleep: () => { throw new Error("no retry"); } }))
      .toMatchObject({ released: false, reason: "token_mismatch" });
  });

  it("does not retry non-busy errors", () => {
    let sleeps = 0;
    const outcome = releaseIdleUpgradeWithRetry(join(dir, "missing.sqlite"), OTHER_TOKEN, { sleep: () => { sleeps++; } });
    expect(outcome).toMatchObject({ released: false, reason: "error" });
    expect(sleeps).toBe(0);
  });
});

describe("idle-maintenance release CLI markers", { timeout: 45_000 }, () => {
  function runRelease(args: string[], env: Record<string, string> = {}) {
    return spawnSync(process.execPath, ["--import", "tsx", "scripts/idle-maintenance.ts", "release", ...args], {
      cwd: repoRoot, encoding: "utf8", timeout: 60_000, env: { ...process.env, ...env },
    });
  }

  it("emits the token mismatch marker without printing any token", () => {
    const fence = admit();
    const result = runRelease(["--db", path, "--token", OTHER_TOKEN]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("idle_fence_release_failed reason=token_mismatch role=1");
    expect(`${result.stdout}${result.stderr}`).not.toContain(OTHER_TOKEN);
    expect(`${result.stdout}${result.stderr}`).not.toContain(fence.token);
    expect(JSON.parse(result.stdout)).toMatchObject({ released: false, reasons: ["token_mismatch"] });
  });

  it("emits the busy marker when a held write lock outlasts the budget", () => {
    const fence = admit();
    holdWriteLock();
    const result = runRelease(["--db", path, "--token", fence.token], { AGENT_BRIDGE_IDLE_RELEASE_BUDGET_MS: "300" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("idle_fence_release_failed reason=busy_exhausted role=1");
    expect(result.stderr).not.toContain(fence.token);
    expect(JSON.parse(result.stdout)).toMatchObject({ released: false, reasons: ["busy_exhausted"] });
  });

  it("still attempts every role after an earlier role fails", () => {
    const fence = admit();
    const secondPath = join(dir, "second.sqlite");
    const second = openDb(secondPath);
    const admitted = tryAdmitIdleUpgrade(secondPath);
    if (admitted.state !== "admitted") throw new Error("second role not idle");
    try {
      const result = runRelease(["--db", path, "--token", OTHER_TOKEN, "--db", secondPath, "--token", admitted.fence.token]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("reason=token_mismatch role=1");
      expect(readIdleUpgradeState(secondPath)).toBe("idle");
      expect(readIdleUpgradeState(path)).not.toBe("idle");
      expect(fence.token).not.toBe(OTHER_TOKEN);
    } finally { second.close(); }
  });

  it("releases successfully with the unchanged success wire format", () => {
    const fence = admit();
    const result = runRelease(["--db", path, "--token", fence.token]);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('{"released":true}');
    expect(readIdleUpgradeState(path)).toBe("idle");
  });
});
