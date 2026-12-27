import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// Exercise the exact embedded protected containment owner, including its
// existing /proc scan, in a non-root disposable directory. Only test Python's
// generic chmod call is interrupted; production has no test-mode bypass.
const source = readFileSync(new URL("../scripts/rollout-agent-bridge.sh", import.meta.url), "utf8");
const start = source.indexOf("contain_sqlite_writers() {");
const end = source.indexOf("\nstop_and_verify_all_services() {", start);
const owner = source.slice(start, end);
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "bridge-fence-mode-"));
  roots.push(root);
  const first = join(root, "first.db"), second = join(root, "second.db"), record = join(root, "sqlite-fence-modes.json");
  writeFileSync(first, "one", { mode: 0o640 });
  writeFileSync(second, "two", { mode: 0o600 });
  chmodSync(first, 0o640);
  chmodSync(second, 0o600);
  writeFileSync(first + "-wal", "wal", { mode: 0o644 });
  chmodSync(first + "-wal", 0o644);
  const injection = join(root, "inject");
  mkdirSync(injection);
  writeFileSync(join(injection, "sitecustomize.py"), `
import os, signal
original = os.chmod
def interrupt(path, mode, *args, **kwargs):
    if mode == 0 and os.environ.get("CRASH") == "before":
        os.kill(os.getpid(), signal.SIGKILL)
    original(path, mode, *args, **kwargs)
    if mode == 0 and os.environ.get("CRASH") == "after":
        os.kill(os.getpid(), signal.SIGKILL)
os.chmod = interrupt
`);
  const mode = (path: string) => statSync(path).mode & 0o777;
  const read = () => JSON.parse(readFileSync(record, "utf8")) as Record<string, number>;
  const invoke = (verify = false, crash = "", relocationTarget = "", unfence = false) => spawnSync("/bin/bash", ["-c", `
set -Eeuo pipefail
artifact_dir="$1"
sqlite_fence_record="$artifact_dir/sqlite-fence-modes.json"
sqlite_fence_active=0
databases=("$artifact_dir/first.db" "$artifact_dir/second.db")
backup_database_inventory=("\${databases[@]}")
health_relocation_source="$artifact_dir/first.db"
health_relocation_target="$3"
retiring_health=0
${owner}
if [[ "$4" = yes ]]; then unfence_sqlite_files; else contain_sqlite_writers test.json "$2"; fi
`, "test-fence", root, verify ? "1" : "0", relocationTarget, unfence ? "yes" : "no"], {
    encoding: "utf8", env: { ...process.env, PYTHONPATH: injection, CRASH: crash },
  });
  return { root, first, second, record, mode, read, invoke };
}

describe("durable protected SQLite mode evidence", () => {
  it.each(["before", "after"])("persists all original and planned modes before a real SIGKILL %s first chmod", crash => {
    const f = fixture();
    expect(f.invoke(false, crash).status).not.toBe(0);
    expect(f.read()).toEqual({
      [f.first]: 0o640, [f.first + "-wal"]: 0o644, [f.first + "-shm"]: 0o640,
      [f.second]: 0o600, [f.second + "-wal"]: 0o600, [f.second + "-shm"]: 0o600,
    });
    expect(f.mode(f.record)).toBe(0o600);
    expect(f.mode(f.first)).toBe(crash === "after" ? 0 : 0o640);
    expect(f.mode(f.second)).toBe(0o600);
    expect(f.invoke().status).toBe(0);
    expect(f.mode(f.first)).toBe(0);
    expect(f.mode(f.second)).toBe(0);
  });

  it("has durable normalization for newly created zero-mode sidecars and the authorized absent relocation target", () => {
    const f = fixture();
    const target = join(f.root, "relocated.db");
    expect(f.invoke(false, "", target).status).toBe(0);
    expect(f.read()).toMatchObject({
      [target]: 0o640, [target + "-wal"]: 0o640, [target + "-shm"]: 0o640,
      [f.second + "-wal"]: 0o600, [f.second + "-shm"]: 0o600,
    });
    for (const path of [target, target + "-wal", f.second + "-wal", f.second + "-shm"]) {
      writeFileSync(path, "created by offline tool");
      chmodSync(path, 0);
    }
    expect(f.invoke(true, "", target).status).toBe(0);
    expect(f.mode(target)).toBe(0);
    expect(f.read()[target + "-wal"]).toBe(0o640);
  });

  it("restores the recorded observed and planned sidecar modes, skipping absent files", () => {
    const f = fixture();
    expect(f.invoke().status).toBe(0);
    writeFileSync(f.second + "-shm", "created by offline tool");
    chmodSync(f.second + "-shm", 0);
    expect(f.invoke(true, "", "", true).status).toBe(0);
    expect(f.mode(f.first)).toBe(0o640);
    expect(f.mode(f.first + "-wal")).toBe(0o644);
    expect(f.mode(f.second + "-shm")).toBe(0o600);
    expect(existsSync(f.second + "-wal")).toBe(false);
  });

  it.each(["symlink", "hardlink"])("refuses a %s substituted for a planned sidecar before restoring modes", link => {
    const f = fixture();
    expect(f.invoke().status).toBe(0);
    const victim = join(f.root, "unrelated");
    writeFileSync(victim, "unrelated", { mode: 0o644 });
    chmodSync(victim, 0o644);
    if (link === "symlink") symlinkSync(victim, f.second + "-shm");
    else linkSync(victim, f.second + "-shm");
    expect(f.invoke(true, "", "", true).status).not.toBe(0);
    expect(f.mode(victim)).toBe(0o644);
    expect(f.mode(f.first)).toBe(0);
  });

  it.each(["unknown mode", "symlink", "hardlink"])("fails closed without fencing an earlier valid database on %s", damage => {
    const f = fixture();
    if (damage === "unknown mode") chmodSync(f.second, 0);
    else if (damage === "symlink") symlinkSync(f.second, f.second + "-shm");
    else linkSync(f.second, f.second + "-shm");
    expect(f.invoke().status).not.toBe(0);
    expect(f.mode(f.first)).toBe(0o640);
    if (damage === "hardlink") expect(f.mode(f.second)).toBe(0o600);
    expect(existsSync(f.record)).toBe(false);
  });
});
