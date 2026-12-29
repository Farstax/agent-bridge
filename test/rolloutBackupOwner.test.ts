import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

const helper = fileURLToPath(new URL("../scripts/rollout-restore.py", import.meta.url));
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => {
  for (const dir of ["db", "old-db"]) if (existsSync(join(root, dir))) chmodSync(join(root, dir), 0o700);
  rmSync(root, { recursive: true, force: true });
}));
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
if os.environ.get("GUEST_FIXTURE") == "1":
    if os.environ.get("GUEST_NO_INHERIT") == "1":
        module.backup_databases(manifest, backup_set, record, lock_fd, dbs, guest=True, inherit_lock=False)
    else:
        module.backup_databases(manifest, backup_set, record, lock_fd, dbs, guest=True)
else:
    module.backup_databases(manifest, backup_set, record, lock_fd, dbs)
assert all(os.stat(db).st_mode & 0o777 == 0 for db in dbs)
assert module.validate_backup_set(manifest, backup_set, dbs).startswith("index\\tsource")
module.unfence_sqlite_files(record, dbs)
print("caller continued")
`;

function fixture(guest = false) {
  const root = mkdtempSync(join(tmpdir(), "bridge-backup-owner-"));
  roots.push(root);
  for (const d of ["db", "backups", "logs", "logs/rollout", "run", "run/lock", "bin", "opt"]) {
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
  const lock = guest ? join(root, "opt", ".agent-bridge-release-transaction.lock") : join(root, "run", "lock", "agent-bridge-rollout.lock");
  const cp = join(root, "bin", "cp");
  const executable = (body: string) => { writeFileSync(cp, body, { mode: 0o700 }); chmodSync(cp, 0o700); };
  executable('#!/bin/sh\nexec /usr/bin/cp "$@"\n');
  const args = ["-c", importBackup, helper, root, manifest, backupSet, record, lock, ...sources];
  const env = { ...process.env, AGENT_BRIDGE_ROLLOUT_TEST_ROOT: root, PYTHONDONTWRITEBYTECODE: "1", WRONG_LOCK: "", SHARED_EVIDENCE: "", GUEST_FIXTURE: guest ? "1" : "" };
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

  it("uses the fixed guest OFD for the same actual SQLite copy/validation owner", () => {
    const f = fixture(true);
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("caller continued");
    const rows = readFileSync(f.manifest, "utf8").trimEnd().split("\n");
    expect(rows).toHaveLength(3);
    for (const [i, path] of f.sources.entries()) {
      const backup = join(f.backupSet, `0${i + 1}-${i === 0 ? "first" : "second"}.db`);
      expect(sha(path)).toBe(f.initial[i]);
      expect(sha(backup)).toBe(f.initial[i]);
    }
    const wrong = fixture(true);
    const refused = wrong.run({ WRONG_LOCK: "1" });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("rollout lock identity");
    expect(existsSync(wrong.backupSet)).toBe(false);
  });

  it("keeps the guest systemd-owned install lock out of the bounded copy child", () => {
    const f = fixture(true);
    f.executable(`#!/usr/bin/python3
import os, sys
lock = ${JSON.stringify(f.lock)}
for name in os.listdir("/proc/self/fd"):
    try:
        if os.readlink("/proc/self/fd/" + name) == lock: sys.exit(70)
    except FileNotFoundError: pass
os.execv("/usr/bin/cp", ["/usr/bin/cp", *sys.argv[1:]])
`);
    const result = f.run({ GUEST_NO_INHERIT: "1" });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(f.manifest)).toBe(true);
    expect(f.sources.map(sha)).toEqual(f.initial);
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

const importParentRecovery = `
import argparse, importlib.util, os, signal, sys
helper, manifest, backup_set, expected_digest, action, *dbs = sys.argv[1:]
spec = importlib.util.spec_from_file_location("rollout_restore", helper)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
if action == "kill":
    with open(manifest) as stream:
        columns = stream.readline().strip().split("\t")
        row = dict(zip(columns, stream.readline().strip().split("\t")))
    args = argparse.Namespace(**{key: int(row[key]) for key in
        ("uid","gid","size","parent_device","parent_inode","parent_uid","parent_gid")},
        source=row["source"], backup=row["backup"], mode=row["mode"],
        sha256=row["source_sha256"], parent_mode=row["parent_mode"])
    # The actual restore normally requires root to create within the
    # write-disabled directory. Stop it immediately after the production
    # fchmod; the real fixture user owns this isolated directory.
    os.geteuid = lambda: 0
    fchmod = os.fchmod
    def kill_after_chmod(fd, mode):
        fchmod(fd, mode)
        os.kill(os.getpid(), signal.SIGKILL)
    os.fchmod = kill_after_chmod
    module.restore(args)
else:
    fchmod, fsync = os.fchmod, os.fsync
    def record_chmod(fd, mode):
        print("chmod", flush=True)
        return fchmod(fd, mode)
    def record_sync(fd):
        print("sync", flush=True)
        if action == "sync-eio":
            raise OSError("fixture sync failure")
        return fsync(fd)
    os.fchmod, os.fsync = record_chmod, record_sync
    if action == "late-parent-swap":
        verified = 0
        verify_backup = module.verify_backup_content
        def swap_after_final_backup(fd, args):
            global verified
            verify_backup(fd, args)
            verified += 1
            if verified == len(dbs):
                parent = os.path.dirname(dbs[0])
                os.rename(parent, os.path.join(os.path.dirname(parent), "old-db"))
                os.mkdir(parent, 0o500)
        module.verify_backup_content = swap_after_final_backup
    kwargs = {} if action == "legacy" else {"recover_parent_modes_with_manifest_sha256":expected_digest}
    module.validate_backup_set(manifest, backup_set, dbs, **kwargs)
    print("validated")
`;

function interruptedRestore() {
  const f = fixture();
  const backup = f.run();
  expect(backup.status, backup.stderr).toBe(0);
  const parent = join(f.root, "db");
  const digest = sha(f.manifest);
  const recover = (action = "recover", expectedDigest = digest) => spawnSync("/usr/bin/python3",
    ["-c", importParentRecovery, helper, f.manifest, f.backupSet, expectedDigest, action, ...f.sources],
    { encoding: "utf8", env: f.env });
  expect(recover("kill").signal).toBe("SIGKILL");
  expect(mode(parent)).toBe(0o500);
  return { ...f, parent, digest, recover };
}

describe.skipIf(process.getuid?.() === 0)("private interrupted restore parent normalization", () => {
  it("recovers the exact documented mode left by actual restore process death with one parent write", () => {
    const f = interruptedRestore();
    const legacy = f.recover("legacy");
    expect(legacy.status).not.toBe(0);
    expect(legacy.stderr).toContain("parent directory metadata mismatch");
    expect(mode(f.parent)).toBe(0o500);
    const result = f.recover();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual(["chmod", "sync", "validated"]);
    expect(mode(f.parent)).toBe(0o700);
    expect(f.sources.map(sha)).toEqual(f.initial);
    expect(f.recover("legacy").status).toBe(0);
    expect(f.recover().stdout.trim().split("\n")).toEqual(["sync", "validated"]);
  });

  it("refuses an oversized matching-digest manifest before parsing or changing parent modes", () => {
    const f = interruptedRestore();
    const original = readFileSync(f.manifest);
    writeFileSync(f.manifest, Buffer.concat([original, Buffer.alloc(1024 * 1024, 0x61)]));
    const result = f.recover("recover", sha(f.manifest));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("backup manifest too large");
    expect(result.stdout).toBe("");
    expect(mode(f.parent)).toBe(0o500);
  });

  it("refuses a wrong receipt digest before any parent mode mutation", () => {
    const f = interruptedRestore();
    const result = f.recover("recover", "0".repeat(64));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("backup manifest SHA-256 mismatch");
    expect(result.stdout).toBe("");
    expect(mode(f.parent)).toBe(0o500);
  });

  it("refuses any undocumented parent mode without normalizing it", () => {
    const f = interruptedRestore();
    chmodSync(f.parent, 0o550);
    const result = f.recover();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("parent directory metadata mismatch");
    expect(result.stdout).toBe("");
    expect(mode(f.parent)).toBe(0o550);
  });

  it("refuses replaced parent inode even with identical original ownership and restricted mode", () => {
    const f = interruptedRestore();
    const original = join(f.root, "old-db");
    renameSync(f.parent, original);
    mkdirSync(f.parent, { mode: 0o700 });
    for (const source of f.sources) {
      copyFileSync(join(original, source.split("/").at(-1)!), source);
    }
    chmodSync(f.parent, 0o500);
    chmodSync(original, 0o700);
    const result = f.recover();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("parent directory identity mismatch");
    expect(result.stdout).toBe("");
    expect(mode(f.parent)).toBe(0o500);
  });

  it("rechecks named parent identity after the complete backup scan before chmod", () => {
    const f = interruptedRestore();
    const result = f.recover("late-parent-swap");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("parent directory identity mismatch");
    expect(result.stdout).toBe("");
    expect(mode(f.parent)).toBe(0o500);
    expect(mode(join(f.root, "old-db"))).toBe(0o500);
  });

  it.each(["corrupt-backup", "missing-backup", "hardlinked-backup", "missing-row", "conflicting-mode", "wrong-owner", "wrong-group"])(
    "validates the entire expected backup set before touching any parent (%s)", defect => {
      const f = interruptedRestore();
      const laterBackup = join(f.backupSet, "02-second.db");
      const rows = readFileSync(f.manifest, "utf8").trimEnd().split("\n");
      if (defect === "corrupt-backup") writeFileSync(laterBackup, "corrupt");
      else if (defect === "missing-backup") rmSync(laterBackup);
      else if (defect === "hardlinked-backup") linkSync(laterBackup, join(f.root, "backup-alias"));
      else if (defect === "missing-row") rows.pop();
      else {
        const fields = rows[2].split("\t");
        if (defect === "conflicting-mode") fields[13] = "720"; // same restricted 500, conflicting original
        else if (defect === "wrong-owner") fields[11] = String(Number(fields[11]) + 1);
        else fields[12] = String(Number(fields[12]) + 1);
        rows[2] = fields.join("\t");
      }
      writeFileSync(f.manifest, rows.join("\n") + "\n");
      const result = f.recover("recover", sha(f.manifest));
      expect(result.status).not.toBe(0);
      const reason = {
        "corrupt-backup": "backup size or SHA-256 mismatch",
        "missing-backup": "FileNotFoundError",
        "hardlinked-backup": "backup metadata mismatch",
        "missing-row": "incomplete backup manifest",
        "conflicting-mode": "conflicting backup manifest parent metadata",
        "wrong-owner": "parent directory metadata mismatch",
        "wrong-group": "parent directory metadata mismatch",
      }[defect];
      expect(result.stderr).toContain(reason);
      expect(result.stdout).toBe("");
      expect(mode(f.parent)).toBe(0o500);
    },
  );

  it("refuses an fsync failure and re-syncs already-normal metadata on an exact retry", () => {
    const f = interruptedRestore();
    const failed = f.recover("sync-eio");
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("fixture sync failure");
    expect(failed.stdout.trim().split("\n")).toEqual(["chmod", "sync"]);
    expect(mode(f.parent)).toBe(0o700);
    const retry = f.recover();
    expect(retry.status, retry.stderr).toBe(0);
    expect(retry.stdout.trim().split("\n")).toEqual(["sync", "validated"]);
  });
});
