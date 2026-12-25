import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.js";
import { currentBootId, readProcessStartTicks } from "../src/runOwnedProcesses.js";
import { tryAdmitIdleUpgradeRoles } from "../src/idleUpgradeAdmission.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
let dir: string;
let paths: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-idle-owner-"));
  paths = ["a.sqlite", "b.sqlite"].map((name) => join(dir, name));
  for (const path of paths) openDb(path).close();
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function status(args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/idle-maintenance.ts", "status", ...args], {
    cwd: repoRoot, encoding: "utf8", timeout: 60_000,
  });
}

describe("idle-maintenance status --owner-identity", { timeout: 45_000 }, () => {
  it("reads back each role's stored fence owner without its token", () => {
    const admitted = tryAdmitIdleUpgradeRoles(paths, process.pid);
    if (admitted.state !== "admitted") throw new Error("fixture was not idle");
    const result = status(["--owner-identity", "--db", paths[0], "--db", paths[1]]);
    expect(result.status, result.stderr).toBe(0);
    const owner = { bootId: currentBootId(), pid: process.pid, startTicks: readProcessStartTicks(process.pid) };
    expect(JSON.parse(result.stdout)).toEqual({
      roles: [{ dbPath: paths[0], fenced: true, owner }, { dbPath: paths[1], fenced: true, owner }],
    });
    for (const { fence } of admitted.roles) expect(`${result.stdout}${result.stderr}`).not.toContain(fence.token);
  });

  it("reports an unfenced role as not fenced", () => {
    const result = status(["--owner-identity", "--db", paths[0]]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ roles: [{ dbPath: paths[0], fenced: false }] });
  });

  it("fails rather than guessing when a role cannot be read", () => {
    const result = status(["--owner-identity", "--db", join(dir, "missing.sqlite")]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
  });
});
