import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.js";
import {
  IDLE_UPGRADE_FENCE_KEY, readIdleUpgradeRoleOwners, readIdleUpgradeState, recoverAcceptedIdleUpgradeRoles, tryAdmitIdleUpgradeRoles,
  type IdleUpgradeOwnerIdentity,
} from "../src/idleUpgradeAdmission.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
let dir: string;
let paths: string[];
let holder: Database.Database | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-idle-recover-"));
  paths = ["a.sqlite", "b.sqlite"].map((name) => join(dir, name));
  for (const path of paths) openDb(path).close();
});
afterEach(() => {
  try { holder?.close(); } catch { /* already closed */ }
  holder = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** Fence the roles for a short-lived owner process, then let that owner exit and be reaped. */
async function fenceForDeadOwner(rolePaths: string[]): Promise<IdleUpgradeOwnerIdentity> {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  await new Promise((resolve) => child.once("spawn", resolve));
  const admitted = tryAdmitIdleUpgradeRoles(rolePaths, child.pid!);
  if (admitted.state !== "admitted") throw new Error("fixture was not idle");
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
  return ownerOf(rolePaths[0]);
}

function ownerOf(path: string): IdleUpgradeOwnerIdentity {
  const [role] = readIdleUpgradeRoleOwners([path]);
  if (!role.fenced || !role.owner) throw new Error("role is not fenced");
  return role.owner;
}

function writeRecord(owner: IdleUpgradeOwnerIdentity, roles = paths, extra: Record<string, unknown> = {}): string {
  const path = join(dir, "idle-fence-owner.json");
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, targetCommit: "a".repeat(40), owner, roles, ...extra }), { mode: 0o600 });
  return path;
}

function rewriteStoredBootId(path: string, bootId: string): void {
  const db = new Database(path);
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(IDLE_UPGRADE_FENCE_KEY) as { value: string };
    db.prepare("UPDATE settings SET value = ? WHERE key = ?").run(JSON.stringify({ ...JSON.parse(row.value), bootId }), IDLE_UPGRADE_FENCE_KEY);
  } finally { db.close(); }
}

function fakeClock() {
  let now = 0;
  return { now: () => now, sleep: (ms: number) => { now += ms; } };
}

describe("recoverAcceptedIdleUpgradeRoles", () => {
  it("recovers every role when the recorded owner is dead and a held write lock is released during backoff", async () => {
    const owner = await fenceForDeadOwner(paths);
    const identity = writeRecord(owner);
    holder = new Database(paths[1]);
    holder.exec("BEGIN IMMEDIATE");
    const clock = fakeClock();
    let sleeps = 0;
    const outcome = recoverAcceptedIdleUpgradeRoles(identity, {
      busyTimeoutMs: 0, now: clock.now,
      sleep: (ms) => { sleeps++; clock.sleep(ms); if (sleeps === 3) holder!.exec("COMMIT"); },
    });
    expect(outcome).toMatchObject({ recovered: true });
    expect(outcome.attempts).toBeGreaterThan(1);
    expect(outcome.elapsedMs).toBe(clock.now());
    expect(paths.map(readIdleUpgradeState)).toEqual(["idle", "idle"]);
  });

  it("reports busy_exhausted after the budget and leaves the locked role fenced", async () => {
    const owner = await fenceForDeadOwner(paths);
    const identity = writeRecord(owner);
    holder = new Database(paths[1]);
    holder.exec("BEGIN IMMEDIATE");
    const clock = fakeClock();
    const outcome = recoverAcceptedIdleUpgradeRoles(identity, { busyTimeoutMs: 0, budgetMs: 60_000, now: clock.now, sleep: clock.sleep });
    expect(outcome).toMatchObject({ recovered: false, reason: "busy_exhausted" });
    expect(clock.now()).toBe(60_000);
    holder.exec("ROLLBACK");
    expect(readIdleUpgradeRoleOwners([paths[1]])[0]).toMatchObject({ fenced: true });
  });

  it("defaults to a ten-minute budget with jittered backoff", async () => {
    const owner = await fenceForDeadOwner(paths);
    const identity = writeRecord(owner);
    holder = new Database(paths[0]);
    holder.exec("BEGIN IMMEDIATE");
    const clock = fakeClock();
    const sleeps: number[] = [];
    const outcome = recoverAcceptedIdleUpgradeRoles(identity, {
      busyTimeoutMs: 0, now: clock.now, random: () => 0,
      sleep: (ms) => { sleeps.push(ms); clock.sleep(ms); },
    });
    expect(outcome).toMatchObject({ recovered: false, reason: "busy_exhausted" });
    expect(clock.now()).toBe(10 * 60_000);
    // With random() = 0 every delay is half its uncapped exponential step.
    expect(sleeps.slice(0, 3)).toEqual([50, 100, 200]);
  });

  it("refuses with ownership_conflict and changes no role when a fence has a different owner", async () => {
    const owner = await fenceForDeadOwner([paths[0]]);
    await fenceForDeadOwner([paths[1]]);
    const identity = writeRecord(owner);
    const outcome = recoverAcceptedIdleUpgradeRoles(identity, { busyTimeoutMs: 0 });
    expect(outcome).toMatchObject({ recovered: false, reason: "ownership_conflict" });
    expect(paths.map((path) => readIdleUpgradeRoleOwners([path])[0].fenced)).toEqual([true, true]);
  });

  it("refuses with owner_alive while the recorded owner is still running", () => {
    const admitted = tryAdmitIdleUpgradeRoles(paths, process.pid);
    if (admitted.state !== "admitted") throw new Error("fixture was not idle");
    const identity = writeRecord(ownerOf(paths[0]));
    expect(recoverAcceptedIdleUpgradeRoles(identity, { busyTimeoutMs: 0 })).toMatchObject({ recovered: false, reason: "owner_alive" });
    expect(paths.map(readIdleUpgradeState)).not.toContain("idle");
  });

  it("recovers after a reboot when the recorded identity matches the stored fence from the old boot", () => {
    const admitted = tryAdmitIdleUpgradeRoles(paths, process.pid);
    if (admitted.state !== "admitted") throw new Error("fixture was not idle");
    const previousBoot = "99999999-9999-4999-8999-999999999999";
    for (const path of paths) rewriteStoredBootId(path, previousBoot);
    const identity = writeRecord({ ...ownerOf(paths[0]), bootId: previousBoot });
    expect(recoverAcceptedIdleUpgradeRoles(identity, { busyTimeoutMs: 0 })).toMatchObject({ recovered: true });
    expect(paths.map(readIdleUpgradeState)).toEqual(["idle", "idle"]);
  });

  it("is idempotent once every recorded role is already released", async () => {
    const identity = writeRecord(await fenceForDeadOwner(paths));
    expect(recoverAcceptedIdleUpgradeRoles(identity, { busyTimeoutMs: 0 })).toMatchObject({ recovered: true });
    expect(recoverAcceptedIdleUpgradeRoles(identity, { busyTimeoutMs: 0 })).toMatchObject({ recovered: true });
  });

  describe("identity_invalid", () => {
    let owner: IdleUpgradeOwnerIdentity;
    beforeEach(async () => { owner = await fenceForDeadOwner(paths); });
    const invalid = (identity: string) => {
      expect(recoverAcceptedIdleUpgradeRoles(identity, { busyTimeoutMs: 0 })).toMatchObject({ recovered: false, reason: "identity_invalid" });
      expect(paths.map(readIdleUpgradeState)).not.toContain("idle");
    };

    it("when the record is missing", () => { invalid(join(dir, "absent.json")); });
    it("when the record is a symlink", () => {
      const link = join(dir, "link.json");
      symlinkSync(writeRecord(owner), link);
      invalid(link);
    });
    it("when the record has the wrong schema", () => { invalid(writeRecord(owner, paths, { schemaVersion: 2 })); });
    it("when the record lists a role twice", () => { invalid(writeRecord(owner, [paths[0], paths[0]])); });
    it("when the record is readable by others", () => {
      const path = writeRecord(owner);
      chmodSync(path, 0o644);
      invalid(path);
    });
  });
});

describe("idle-maintenance recover-accepted CLI", { timeout: 45_000 }, () => {
  it("is root-only and requires containment verification", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/idle-maintenance.ts", "recover-accepted", "--identity", join(dir, "x.json"), "--containment-verified"], {
      cwd: repoRoot, encoding: "utf8", timeout: 60_000,
    });
    expect(process.getuid?.()).not.toBe(0);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("root-owned containment verification is required");
  });

  it("documents the command in standalone help", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/idle-maintenance.ts", "recover-accepted", "--help"], {
      cwd: repoRoot, encoding: "utf8", timeout: 60_000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("recover-accepted --identity <owner-record>");
  });
});
