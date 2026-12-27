import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

const helper = fileURLToPath(new URL("../scripts/rollout-restore.py", import.meta.url));
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const mode = (path: string) => statSync(path).mode & 0o777;

const importBackup = `
import fcntl, importlib.util, os, sys
helper, root, manifest, backup_set, record, lock, *dbs = sys.argv[1:]
spec = importlib.util.spec_from_file_location("rollout_restore", helper)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
expected = os.open(lock, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
lock_fd = os.open(root + "/other.lock", os.O_RDWR | os.O_CREAT, 0o600) if os.environ.get("WRONG_LOCK") == "1" else expected
fcntl.flock(lock_fd, fcntl.LOCK_EX)
assert module.contain_sqlite_writers(os.getpid(), os.path.dirname(record) + "/writers.json", record,
    False, "", "", False, dbs, dbs) == 0
shared = os.environ.get("SHARED_EVIDENCE")
if shared == "backup": os.chmod(os.path.dirname(backup_set), 0o750)
if shared == "artifact": os.chmod(os.path.dirname(manifest), 0o750)
module.backup_databases(manifest, backup_set, record, lock_fd, dbs)
assert all(os.stat(db).st_mode & 0o777 == 0 for db in dbs)
assert module.validate_backup_set(manifest, backup_set, dbs).startswith("index\\tsource")
module.unfence_sqlite_files(record, dbs)
print("caller continued")
`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "bridge-backup-owner-"));
  roots.push(root);
  for (const d of ["db", "backups", "logs", "logs/rollout", "run", "run/lock", "bin"]) {
    mkdirSync(join(root, d), { mode: 0o700 });
  }
  const sources = [join(root, "db", "first.db"), join(root, "db", "second.db")];
  const modes = [0o640, 0o600];
  for (const [i, path] of sources.entries()) {
    const db = new Database(path);
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE retained(value TEXT NOT NULL)");
    db.prepare("INSERT INTO retained VALUES (?)").run("retained-" + i);
    db.close();
    chmodSync(path, modes[i]);
  }
  const initial = sources.map(sha);
  const artifactDir = join(root, "logs", "rollout");
  const manifest = join(artifactDir, "backup-manifest.tsv");
  const record = join(artifactDir, "sqlite-fence-modes.json");
  const backupSet = join(root, "backups", "rollout");
  const lock = join(root, "run", "lock", "agent-bridge-rollout.lock");
  const cp = join(root, "bin", "cp");
  const executable = (body: string) => { writeFileSync(cp, body, { mode: 0o700 }); chmodSync(cp, 0o700); };
  executable('#!/bin/sh\nexec /usr/bin/cp "$@"\n');
  const args = ["-c", importBackup, helper, root, manifest, backupSet, record, lock, ...sources];
  const env = { ...process.env, AGENT_BRIDGE_ROLLOUT_TEST_ROOT: root, PYTHONDONTWRITEBYTECODE: "1", WRONG_LOCK: "", SHARED_EVIDENCE: "" };
  const run = (extraEnv: Record<string, string> = {}) =>
    spawnSync("/usr/bin/python3", args, { encoding: "utf8", env: { ...env, ...extraEnv } });
  return { root, sources, modes, initial, manifest, record, backupSet, lock, executable, args, env, run };
}

describe.skipIf(process.getuid?.() === 0)("private same-owner byte backup", () => {
  it("imports the actual backup primitive, preserves real SQLite bytes/modes and publishes the verified manifest", () => {
    const f = fixture();
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("caller continued");
    const rows = readFileSync(f.manifest, "utf8").trimEnd().split("\n");
    expect(rows).toHaveLength(3);
    for (const [i, path] of f.sources.entries()) {
      const backup = join(f.backupSet, `0${i + 1}-${i === 0 ? "first" : "second"}.db`);
      expect(sha(path)).toBe(f.initial[i]);
      expect(sha(backup)).toBe(f.initial[i]);
      expect(mode(path)).toBe(f.modes[i]);
      expect(mode(backup)).toBe(f.modes[i]);
      const row = rows[i + 1].split("\t");
      expect(row.slice(0, 3)).toEqual([String(i), path, backup]);
      expect(row.slice(5, 9)).toEqual([f.modes[i].toString(8), String(statSync(path).size), f.initial[i], f.initial[i]]);
      const db = new Database(backup, { readonly: true });
      expect(db.prepare("SELECT value FROM retained").get()).toEqual({ value: "retained-" + i });
      db.close();
    }
    expect(mode(f.manifest)).toBe(0o600);
    expect(mode(f.backupSet)).toBe(0o700);
  });

  it("does not publish a complete manifest or reopen source modes on a later copy failure", () => {
    const f = fixture();
    f.executable(`#!/bin/bash
set -eu
/usr/bin/cp "$@"
dest=""
for dest in "$@"; do :; done
case "$dest" in */02-second.db) exit 73 ;; esac
`);
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("backup copy failed");
    expect(existsSync(join(f.backupSet, "01-first.db"))).toBe(true);
    expect(existsSync(f.manifest)).toBe(false);
    expect(f.sources.map(mode)).toEqual([0, 0]);
  });

  it("refuses a changed contained source mode after the copy", () => {
    const f = fixture();
    f.executable(`#!/bin/bash
set -eu
/usr/bin/cp "$@"
source=""; dest=""
for dest_arg in "$@"; do source="$dest"; dest="$dest_arg"; done
case "$source" in */first.db) chmod 0600 "$source" ;; esac
`);
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("database identity changed during backup");
    expect(existsSync(f.manifest)).toBe(false);
    expect(f.sources.map(mode)).toEqual([0, 0]);
  });

  it("refuses a hardlinked backup before changing an unrelated inode's mode", () => {
    const f = fixture();
    const victim = join(f.root, "victim.db");
    copyFileSync(f.sources[0], victim);
    chmodSync(victim, 0o664);
    f.executable(`#!/bin/bash
set -eu
/usr/bin/cp "$@"
dest=""
for dest in "$@"; do :; done
case "$dest" in */01-first.db) rm -- "$dest"; ln -- "${victim}" "$dest" ;; esac
`);
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("backup is not a unique regular file");
    expect(existsSync(f.manifest)).toBe(false);
    expect(mode(victim)).toBe(0o664);
    expect(sha(victim)).toBe(f.initial[0]);
  });

  it.each(["backup", "artifact"])("refuses non-private evidence directory %s before copying", directory => {
    const f = fixture();
    const result = f.run({ SHARED_EVIDENCE: directory });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("unsafe backup evidence directory");
    expect(existsSync(f.backupSet)).toBe(false);
    expect(existsSync(f.manifest)).toBe(false);
  });

  it("refuses an inherited descriptor for a different lock before any backup copy", () => {
    const f = fixture();
    const result = f.run({ WRONG_LOCK: "1" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("rollout lock identity");
    expect(existsSync(f.backupSet)).toBe(false);
    expect(existsSync(f.manifest)).toBe(false);
  });

  it("keeps the existing lock held in the copy child when its exact transaction owner is killed", async () => {
    const f = fixture();
    const marker = join(f.root, "copy.pid");
    f.executable(`#!/usr/bin/python3
import os, signal
with open(${JSON.stringify(marker)}, "w") as handle:
    handle.write(str(os.getpid()))
signal.pause()
`);
    const parent = spawn("/usr/bin/python3", f.args, { env: f.env, stdio: "ignore" });
    let copyPid = 0;
    try {
      for (let i = 0; i < 100 && copyPid <= 1 && parent.exitCode === null; i++) {
        if (existsSync(marker)) copyPid = Number(readFileSync(marker, "utf8"));
        if (copyPid <= 1) await new Promise(resolve => setTimeout(resolve, 50));
      }
      expect(copyPid).toBeGreaterThan(1);
      const exited = new Promise(resolve => parent.once("exit", resolve));
      parent.kill("SIGKILL");
      await exited;
      const attempt = () => spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", f.lock, "/usr/bin/true"]).status;
      expect(attempt()).not.toBe(0);
      process.kill(copyPid, "SIGKILL");
      copyPid = 0;
      let acquired = attempt();
      for (let i = 0; i < 100 && acquired !== 0; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
        acquired = attempt();
      }
      expect(acquired).toBe(0);
      expect(existsSync(f.manifest)).toBe(false);
    } finally {
      try { parent.kill("SIGKILL"); } catch { /* exited */ }
      if (copyPid > 1) try { process.kill(copyPid, "SIGKILL"); } catch { /* exited */ }
    }
  }, 15_000);
});
