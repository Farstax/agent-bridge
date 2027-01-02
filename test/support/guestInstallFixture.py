"""Temporary filesystem/real SQLite crash-boundary tests; external systemd and
release-owned runtime tools are fakes. No guest admission or health qualification."""
import argparse
import base64
import fcntl
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import pwd
import shutil
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import tarfile
import threading
import time

INSTALLER = Path(sys.argv[1]).resolve()
CASE = sys.argv[2]
PRIOR, TARGET, CHECKSUM = "a" * 40, "b" * 40, "c" * 64
SPEC = importlib.util.spec_from_file_location("guest_installer", INSTALLER)
M = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(M)
PID_UNIT = M.WORKER
REPO = INSTALLER.parent.parent
REAL_SLEEP = time.sleep
ENV_DEFAULTS = ("BRIDGE_EXECUTION_MODE=trusted\nBRIDGE_PROJECT_DIR=/apps/hello-world\n"
                "CODEX_COMMAND=/usr/local/bin/agent-bridge-app-codex\n"
                "CLAUDE_COMMAND=/usr/local/bin/agent-bridge-app-claude\n"
                "ANTIGRAVITY_COMMAND=/usr/local/bin/agent-bridge-app-antigravity\n"
                "GROK_COMMAND=/home/agentbridge/.grok/bin/grok\n"
                "CODEX_MODEL_PREFERENCE=one,two\nCLAUDE_MODEL_PREFERENCE=one\n"
                "ANTIGRAVITY_MODEL_PREFERENCE=one\nGROK_MODEL_PREFERENCE=one\n")


def put(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content)


def create_release(path, commit, tag):
    path.mkdir(parents=True)
    # Existing release-activation entry point, mocked at the external boundary.
    put(path / "scripts/release-activate.py", """
import argparse, os
from pathlib import Path
def commit_prepared_host_components(*args, **kwargs): pass
if __name__ == '__main__':
 p=argparse.ArgumentParser(); p.add_argument('--release-root'); p.add_argument('--current')
 p.add_argument('--expected-commit'); p.add_argument('--prepare-host-components',action='store_true'); a=p.parse_args()
 if not a.prepare_host_components:
  Path(a.current).unlink(missing_ok=True); Path(a.current).symlink_to(a.expected_commit)
""")
    put(path / "src/rolloutAdmissionGate.ts", "gate")
    put(path / "dist/acpServer/stdio.js", "entry")
    put(path / "package.json", json.dumps({"version":tag.removeprefix("release-").replace(".01", ".1")}))
    records = [{"path": str(f.relative_to(path)), "sha256": M.digest(f), "size": f.stat().st_size}
               for f in path.rglob("*") if f.is_file()]
    put(path / "manifest.json", json.dumps({"schema_version": 1, "commit": commit, "release": {
        "tag": tag, "compatibility_version": tag.removeprefix("release-").replace(".01", ".1")}, "files": records}))


def initialize(root, legacy):
    a = M.GuestInstaller(root)
    a.releases.mkdir(parents=True)
    a.log.mkdir(parents=True, mode=0o700)
    a.db_dir.mkdir(parents=True)
    a.control.parent.mkdir(parents=True)
    (root / "apps").mkdir()
    (root / "sys/fs/cgroup/system.slice").mkdir(parents=True)
    previous = a.alias if legacy else a.releases / PRIOR
    create_release(previous, PRIOR, "release-2026.01.01-1")
    create_release(a.releases / TARGET, TARGET, "release-2026.01.01-2")
    if not legacy:
        a.current.symlink_to(PRIOR)
        a.alias.symlink_to("agent-bridge/releases/current")
    put(a.releases / f".{TARGET}.staging-provenance.json", json.dumps({"commit": TARGET, "archive_sha256": CHECKSUM}))
    put(a.control.parent / "bridge.env", "example")
    if not legacy:
        a.adopt_legacy_receipt(PRIOR)
    with sqlite3.connect(a.db_dir / "interactive.sqlite") as db:
        db.executescript("CREATE TABLE data(value TEXT); INSERT INTO data VALUES('before'); CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE runs(status TEXT); INSERT INTO runs VALUES('running'); CREATE TABLE resumes(value INTEGER);")
    state = root / "systemctl.json"
    put(state, json.dumps({"active": True, "pid": 100, "stops": 0, "starts": 0}))
    fake = root / "usr/bin/systemctl"
    put(fake, f"""#!{sys.executable}
import json, sys
from pathlib import Path
path=Path({str(state)!r}); s=json.loads(path.read_text()); args=sys.argv[1:]
if 'list-units' in args: print({PID_UNIT!r},'loaded', 'active' if s['active'] else 'inactive','running')
elif 'show' in args:
 if args[-1]=={PID_UNIT!r}: print('LoadState=loaded\\nActiveState='+('active' if s['active'] else 'inactive')+'\\nMainPID='+str(s['pid'] if s['active'] else 0)+'\\nControlPID=0\\nSubState='+('running' if s['active'] else 'dead')+'\\nTransient=no\\nExecMainStartTimestampMonotonic='+str(s['pid'])+'\\nControlGroup=\\nRequires=')
 else: print('LoadState=not-found\\nActiveState=inactive\\nMainPID=0\\nControlGroup=\\nRequires=')
elif 'stop' in args: s.update(active=False,stops=s['stops']+1)
elif 'start' in args: s.update(active=True,pid=s['pid']+1,starts=s['starts']+1)
elif 'is-active' in args: sys.exit(0)
path.write_text(json.dumps(s))
""")
    fake.chmod(0o700)
    (root / 'usr/bin/python3').symlink_to(sys.executable)


class FixtureInstaller(M.GuestInstaller):
    def __init__(self, root, fault):
        super().__init__(root)
        self.fault = fault
        self.fence_checks = 0

    def account(self):
        return pwd.getpwuid(os.geteuid())

    def install_recovery(self, candidate):
        pass  # actual host unit and recovery service are covered only in a guest

    def prepare(self, candidate):
        pass  # no external host components in this fixture

    def verify_provenance(self, release, names, identity):
        assert identity == "11111111-2222-4333-8444-555555555555"

    def run_node(self, release, args, **kwargs):
        # Run the actual fence program against real SQLite.
        if args[0] == "-e":
            self.fence_checks += 1
            if self.fault == "legacy_fence" or (self.fault == "racing_fence" and self.fence_checks == 2):
                with sqlite3.connect(self.db_dir / "interactive.sqlite") as db:
                    db.execute("INSERT OR IGNORE INTO settings VALUES('agent-bridge:idle-maintenance:v1','{}')")
            return subprocess.run([shutil.which("node"), *args], cwd=REPO, capture_output=True, check=False, timeout=5)
        with sqlite3.connect(self.db_dir / "interactive.sqlite") as db:
            op = args[args.index("scripts/rollout-db.ts") + 1]
            # Which release ran each phase: the order and owner are the contract.
            with (self.root / "phases").open("a") as log:
                log.write(f"{release.name[:1]}:{op}\n")
            if op == "arm":
                db.execute("INSERT INTO resumes SELECT 1 FROM runs WHERE status='running' AND NOT EXISTS (SELECT 1 FROM resumes)")
            if op == "reconcile":
                assert args[args.index("--reason") + 1] == "interrupted_by_controlled_rollout"
                db.execute("UPDATE runs SET status='failed'")
            if op == "migrate":
                db.execute("UPDATE data SET value='after'")
                if self.fault == "migration_failure":
                    db.commit()
                    raise M.Refusal("migration_failed")
            if op == "validate":
                assert db.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
            return subprocess.CompletedProcess(args, 0)

    def contain(self, release, tx, names, *, allow_holder=False):
        if self.fault == "holder" and not allow_holder:
            raise M.Refusal("database_writer_uncontained")

    def unfence(self, release, tx, names):
        pass

    def backup(self, release, tx, names):
        for n in names:
            shutil.copyfile(self.db_dir / n, tx / n)
        M.dump(tx / "complete_backup.json", {n: M.digest(tx / n) for n in names})
        return M.digest(tx / "complete_backup.json")

    def restore_databases(self, release, tx, names, backup_hash):
        assert M.digest(tx / "complete_backup.json") == backup_hash
        for n, expected in M.read(tx / "complete_backup.json").items():
            assert M.digest(tx / n) == expected
            shutil.copyfile(tx / n, self.db_dir / n)

    def restore_components(self, meta):
        pass

    def probe(self, release):
        if (self.fault.endswith("health_failure") or self.fault == "two_failed_upgrades") and release.name == TARGET:
            raise M.Refusal("candidate_probe_failure")

    def probe_previous(self, previous, meta):
        self.probe(previous)


def child():
    root, action, fault = Path(sys.argv[3]), sys.argv[4], sys.argv[5]
    a = FixtureInstaller(root, CASE if action == "install" else "")
    M.time.sleep = lambda _: None
    # Each observed boundary calls the actual state transition or external
    # fixture operation before abruptly exiting without a finally block.
    def wrap(name):
        original = getattr(a, name)
        def observed(*args, **kwargs):
            result = original(*args, **kwargs)
            label = name
            if name == "publish":
                label += ":" + args[0]["phase"]
            if name == "run_db":
                label += ":" + args[1]
            if label == fault:
                os._exit(137)
            return result
        setattr(a, name, observed)
    for name in ("interrupt_runs", "publish", "stop", "contain", "run_db", "backup", "activate", "unfence", "start_units", "health", "probe", "restore_databases"):
        wrap(name)
    sys.stdin = io.TextIOWrapper(io.BytesIO(b"11111111-2222-4333-8444-555555555555\n"))
    if action == "install":
        fd = os.open(a.lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        os.environ[M.HANDOFF] = str(fd)
        os.environ[M.HANDOFF + "_START"] = str(time.monotonic())
        target = PRIOR if CASE == "same_version" else TARGET
        sys.argv[0] = str(a.releases / target / M.SCRIPT)
        result = a.run(argparse.Namespace(action=action, archive=root / "unused.tar.gz", commit=target, sha256=CHECKSUM))
    else:
        result = a.run(argparse.Namespace(action=action))
    print(json.dumps(result))
    return result[0]


def check_release_ancestry(root):
    a = M.GuestInstaller(root)
    opt = a.lock_path.parent
    opt.mkdir()
    if CASE in {"root_writable", "root_symlink", "root_secure_leaf", "root_unsafe_leaf"}:
        parent = a.releases.parent
        if CASE == "root_symlink":
            target = root / "outside"
            target.mkdir()
            opt.rmdir()
            opt.symlink_to(target, target_is_directory=True)
        elif CASE == "root_writable":
            opt.chmod(0o777)
        elif CASE == "root_secure_leaf":
            a.releases.mkdir(parents=True)
            parent.chmod(0o777)
        else:
            a.releases.mkdir(parents=True)
            a.releases.chmod(0o777)
        before = {str(p.relative_to(root)): (p.lstat().st_mode, p.lstat().st_uid)
                  for p in root.rglob("*")}
        try:
            a.acquire()
        except M.Refusal:
            pass
        else:
            if a.lock is not None:
                os.close(a.lock)
            raise AssertionError("unsafe release ancestry admitted")
        after = {str(p.relative_to(root)): (p.lstat().st_mode, p.lstat().st_uid)
                 for p in root.rglob("*")}
        assert after == before, (before, after)
        assert not a.lock_path.exists()
        return

    # Legacy installs have no immutable root before staging. Exercise the
    # real archive-bound stage helper; only the test's temporary root uses
    # its existing fixture mode, never a production CLI override.
    create_release(a.alias, PRIOR, "release-2026.01.01-1")
    a.log.mkdir(parents=True, mode=0o700)
    a.db_dir.mkdir(parents=True)
    put(a.bridge_env, "example")
    python = root / "usr/bin/python3"
    python.parent.mkdir(parents=True)
    python.symlink_to(sys.executable)
    stage_helper = (REPO / "scripts/release-stage.py").read_bytes()
    if CASE.startswith("root_old_helper"):
        # Model the prior helper API and its unsafe recursive mkdir. The
        # current installer must not execute that path for a missing root.
        stage_helper = b"""import sys
from pathlib import Path
def validate_release_root(release_root):
    release_root.mkdir(parents=True, exist_ok=True)
    return release_root
if __name__ == '__main__':
    root = validate_release_root(Path(sys.argv[sys.argv.index('--release-root')+1]))
    (root / 'old-helper-ran').touch()
"""
        if CASE == "root_old_helper_existing":
            a.releases.mkdir(parents=True)

    lock_data = b"lock\n"
    lock_sha = hashlib.sha256(lock_data).hexdigest()
    files = {"scripts/release-stage.py": stage_helper, "package-lock.json": lock_data}
    manifest = {"schema_version": 1, "commit": TARGET, "tree": "d" * 40,
                "release": {"tag": "release-2026.01.01-2"},
                "package_lock_sha256": lock_sha,
                "files": [{"path": name, "sha256": hashlib.sha256(data).hexdigest(),
                           "size": len(data)} for name, data in files.items()]}
    files["manifest.json"] = json.dumps(manifest).encode()
    archive = root / "incoming.tar.gz"
    with tarfile.open(archive, "w:gz") as bundle:
        for name, data in files.items():
            item = tarfile.TarInfo(name)
            item.size = len(data)
            item.mode = 0o644
            bundle.addfile(item, io.BytesIO(data))
    if CASE == "root_missing_acl":
        payload = struct.pack("<I", 2) + b"".join(
            struct.pack("<HHI", tag, 7, uid) for tag, uid in
            ((1, 0xffffffff), (2, os.getuid()+1), (4, 0xffffffff), (16, 0xffffffff), (32, 0xffffffff)))
        os.setxattr(opt, "system.posix_acl_default", payload)
    if CASE.startswith("root_old_helper"):
        try:
            assert a.acquire()
            if CASE == "root_old_helper_existing":
                a.stage(archive, TARGET, M.digest(archive), a.alias, [])
                assert (a.releases / "old-helper-ran").is_file()
            else:
                try:
                    a.stage(archive, TARGET, M.digest(archive), a.alias, [])
                except M.Refusal as error:
                    assert str(error) == "release_root_staging_helper_too_old", str(error)
                else:
                    raise AssertionError("old helper admitted for a missing release root")
                assert not a.releases.parent.exists()
        finally:
            if a.lock is not None:
                os.close(a.lock)
        return
    if CASE == "root_capacity_refused":
        checked = []
        def disk_usage(path):
            checked.append(path)
            return argparse.Namespace(free=0)
        original_disk_usage = shutil.disk_usage
        shutil.disk_usage = disk_usage
        try:
            assert a.acquire()
            try:
                a.stage(archive, TARGET, M.digest(archive), a.alias, [])
            except M.Refusal as error:
                assert str(error) == "insufficient_disk_space"
            else:
                raise AssertionError("insufficient capacity admitted")
            assert checked == [opt]
            assert not a.releases.parent.exists()
        finally:
            shutil.disk_usage = original_disk_usage
            if a.lock is not None:
                os.close(a.lock)
        return
    command = a.command
    def invoke_stage(args, **kwargs):
        assert not a.releases.parent.exists(), "caller created release root before trusted helper"
        kwargs["env"] = {**kwargs.get("env", {}), "AGENT_BRIDGE_RELEASE_STAGE_TEST": "1"}
        return command(args, **kwargs)
    a.command = invoke_stage
    mask = os.umask(0o000 if CASE == "root_missing_000" else 0o077)
    try:
        assert a.acquire()
        a.stage(archive, TARGET, M.digest(archive), a.alias, [])
        assert a.releases.parent.stat().st_mode & 0o777 == 0o755
        assert a.releases.stat().st_mode & 0o777 == 0o755
        assert (a.releases / TARGET / "manifest.json").is_file()
        if CASE == "root_missing_acl":
            assert os.getxattr(a.releases.parent, "system.posix_acl_default") == payload
        assert not a.current.exists() and not a.alias.is_symlink()
    finally:
        os.umask(mask)
        if a.lock is not None:
            os.close(a.lock)
        # TemporaryDirectory must be able to remove the immutable fixture.
        if a.releases.exists():
            for path in a.releases.rglob("*"):
                if path.is_dir():
                    path.chmod(0o755)


def check():
    with tempfile.TemporaryDirectory(prefix="guest-install-test-") as temp:
        root = Path(temp)
        if CASE.startswith("root_"):
            check_release_ancestry(root)
            print("verified", CASE)
            return
        legacy = CASE.startswith("legacy_")
        initialize(root, legacy)
        a = M.GuestInstaller(root)
        if CASE == "actual_checkpoint_backup":
            assert os.geteuid() != 0, "real fixture backup cannot use live root profile"
            a = FixtureInstaller(root, CASE)
            source = a.db_dir / "interactive.sqlite"
            source.unlink()
            node = shutil.which("node")
            subprocess.run([node, "--import", "tsx", "--input-type=module", "-e",
                            'import {openDb} from "./src/db.ts";const d=openDb(process.argv[1]);d.close();',
                            str(source)], cwd=REPO, check=True, capture_output=True)
            tx = a.log / "checkpoint-proof"
            tx.mkdir(mode=0o700)
            os.environ["AGENT_BRIDGE_ROLLOUT_TEST_ROOT"] = str(root)
            owner = M.module(REPO / "scripts/rollout-restore.py")
            paths = [str(source)]
            cp = root / "bin/cp"
            put(cp, '#!/bin/sh\nexec /usr/bin/cp "$@"\n')
            cp.chmod(0o700)
            fd = os.open(a.lock_path, os.O_CREAT | os.O_RDWR, 0o600)
            fcntl.flock(fd, fcntl.LOCK_EX)
            def contain_fixture():
                assert owner.contain_sqlite_writers(os.getpid(), str(tx / "holders.json"), str(tx / "modes.json"),
                    True, "", "", False, paths, paths) == 0
            contain_fixture()
            subprocess.run([node, "--import", "tsx", "scripts/rollout-db.ts", "checkpoint",
                            "--db", str(source), "--database-role", f"{source}=interactive"],
                           cwd=REPO, check=True, capture_output=True)
            contain_fixture()
            wal, shm = Path(str(source) + "-wal"), Path(str(source) + "-shm")
            assert wal.is_file() and wal.stat().st_size == 0 and shm.is_file()
            assert all(p.stat().st_mode & 0o777 == 0 for p in (source, wal, shm))
            a.clear_stale_sidecars(["interactive.sqlite"])
            owner.backup_databases(str(tx / "backup.tsv"), str(tx / "backup"), str(tx / "modes.json"),
                                   fd, paths, guest=True, inherit_lock=False)
            assert not os.path.lexists(wal) and not os.path.lexists(shm)
            assert owner.validate_backup_set(str(tx / "backup.tsv"), str(tx / "backup"), paths).startswith("index\tsource")
            owner.unfence_sqlite_files(str(tx / "modes.json"), paths)
            assert M.digest(source) == M.digest(tx / "backup/01-interactive.sqlite")
            print("verified", CASE)
            return
        if CASE in {"nonempty_wal", "unsafe_wal", "hardlink_wal", "unfenced_wal"}:
            a = FixtureInstaller(root, CASE)
            wal = a.db_dir / "interactive.sqlite-wal"
            shm = a.db_dir / "interactive.sqlite-shm"
            put(shm, "stale-shm")
            shm.chmod(0o000)
            if CASE == "unsafe_wal":
                wal.symlink_to(root / "other")
            elif CASE == "hardlink_wal":
                put(root / "other", "")
                os.link(root / "other", wal)
                wal.chmod(0o000)
            elif CASE == "unfenced_wal":
                put(wal, "")
                wal.chmod(0o600)
            else:
                put(wal, "not-empty")
                wal.chmod(0o000)
            try:
                a.clear_stale_sidecars(["interactive.sqlite"])
            except M.Refusal:
                pass
            else:
                raise AssertionError("unsafe WAL was removed")
            assert os.path.lexists(wal) and os.path.lexists(shm)
            print("verified", CASE)
            return
        if CASE == "backup_reason":
            class FailedOwner:
                def backup_databases(self, *args, **kw):
                    raise RuntimeError("database has live WAL/SHM sidecars after service stop: /private/path")
            tx = a.log / "backup"
            tx.mkdir(mode=0o700)
            a.bound = lambda *_: "verified-helper"
            M.module = lambda *_: FailedOwner()
            try:
                a.backup(a.releases / TARGET, tx, ["interactive.sqlite"])
            except M.Refusal as error:
                assert str(error) == "backup_failed" and "/private" not in str(error), str(error)
            else:
                raise AssertionError("unsafe backup failure accepted")
            print("verified", CASE)
            return
        if CASE == "stage_env_defaults":
            a = FixtureInstaller(root, CASE)
            (a.control.parent / "bridge.env").unlink()
            incoming = root / "incoming"
            incoming.mkdir(mode=0o700)
            sidecar = incoming / "bridge.env.defaults"
            put(sidecar, ENV_DEFAULTS)
            sidecar.chmod(0o600)
            helper = incoming / "release-stage.py"
            put(helper, "pass\n")
            archive = incoming / "release.tar.gz"
            with tarfile.open(archive, "w:gz") as bundle:
                bundle.add(a.releases / TARGET / "manifest.json", arcname="manifest.json")
                bundle.add(helper, arcname="scripts/release-stage.py")
            previous, _ = a.active()
            staged = a.stage(archive, TARGET, M.digest(archive), previous, ["interactive.sqlite"])
            sidecar.unlink()
            assert staged.is_file() and not (a.control.parent / "bridge.env").exists()
            copied = a.stage_dir / "bridge.env.defaults"
            assert copied.read_text() == ENV_DEFAULTS and copied.stat().st_mode & 0o777 == 0o600
            assert a.inspect_environment() == M.digest(copied)
            print("verified", CASE)
            return
        if CASE == "environment_no_clobber":
            target = a.control.parent / "bridge.env"
            before = target.read_bytes()
            try:
                M.atomic(target, b"must not overwrite", 0o640, exclusive=True)
            except FileExistsError:
                pass
            else:
                raise AssertionError("exclusive publication overwrote existing configuration")
            assert target.read_bytes() == before
            print("verified", CASE)
            return
        if CASE.startswith("database_metadata"):
            a = FixtureInstaller(root, CASE)
            path = a.db_dir / "interactive.sqlite.provenance.json"
            put(path, '{"installationId":"not-read"}')
            path.chmod(0o600)
            expected_ok = CASE == "database_metadata"
            if CASE == "database_metadata_unknown":
                put(a.db_dir / "interactive.sqlite.backup", "unknown")
            if CASE == "database_metadata_public":
                path.chmod(0o644)
            if CASE == "database_metadata_symlink":
                path.unlink()
                path.symlink_to(root / "nonexistent")
            try:
                names = a.database_inventory()
            except M.Refusal:
                assert not expected_ok
            else:
                assert expected_ok and names == ["interactive.sqlite"], names
                assert path.read_text() == '{"installationId":"not-read"}'
            print("verified", CASE)
            return
        if CASE.startswith("legacy_env_"):
            (a.control.parent / "bridge.env").unlink()
            if CASE != "legacy_env_refused":
                a.stage_dir.mkdir(mode=0o700)
                sidecar = a.stage_dir / "bridge.env.defaults"
                put(sidecar, ENV_DEFAULTS if CASE != "legacy_env_invalid" else "x" * 4097)
                sidecar.chmod(0o600)
        if CASE == "dropin_idempotent":
            a.apply_dropin()
            before = a.dropin.read_bytes()
            a.apply_dropin()
            assert a.dropin.read_bytes() == before, "repeated activation duplicated managed dropin"
            print("verified", CASE)
            return
        if CASE == "unknown_containment":
            tx = a.log / "test"
            tx.mkdir()
            a.bound = lambda *_: "verified-helper"
            # A stale holder result must not authorize reopening on an
            # arbitrary subsequent helper failure.
            evidence = tx / "holders.json"
            M.dump(evidence, {"result": "late_writer"})
            a.command = lambda *_args, **_kwargs: subprocess.CompletedProcess([], 1)
            try:
                a.contain(a.releases / TARGET, tx, ["interactive.sqlite"], allow_holder=True)
            except M.Refusal:
                pass
            else:
                raise AssertionError("unknown containment failure accepted")
            assert not evidence.exists()
            def explicit_holder(*_args, **_kwargs):
                M.dump(evidence, {"result": "late_writer"})
                return subprocess.CompletedProcess([], 1)
            a.command = explicit_holder
            a.contain(a.releases / TARGET, tx, ["interactive.sqlite"], allow_holder=True)
            print("verified", CASE)
            return
        if CASE in ("recover_while_locked", "recover_locked_pending"):
            # Another holder is busy; a crashed service asks systemd for this unit.
            pending = CASE == "recover_locked_pending"
            if pending:
                a.publish({**a.read_receipt(), "phase": "draining", "previousCommit": PRIOR, "candidateCommit": TARGET,
                           "artifactSha256": CHECKSUM, "precontainmentManifestSha256": CHECKSUM,
                           "backupManifestSha256": None, "activeCommit": None, "acceptedAt": None, "outcome": None})
            fd = os.open(a.lock_path, os.O_CREAT | os.O_RDWR, 0o600)
            fcntl.flock(fd, fcntl.LOCK_EX)
            with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as listener:
                listener.bind(str(root / "notify"))
                listener.setblocking(False)
                os.environ["NOTIFY_SOCKET"] = str(root / "notify")
                code = M.GuestInstaller(root).run(argparse.Namespace(action="recover"))[0]
                try:
                    ready = listener.recv(64)
                except BlockingIOError:
                    ready = b""
            assert (code, ready) == ((3, b"") if pending else (0, b"READY=1")), (code, ready)
            print("verified", CASE)
            return
        def run(action, crash=""):
            return subprocess.run([sys.executable, "-I", "-B", __file__, str(INSTALLER), CASE, str(root), action, crash],
                                  capture_output=True, text=True, timeout=15)
        crash = CASE.removeprefix("kill_") if CASE.startswith("kill_") else ""
        if CASE == "double_recovery":
            crash = "run_db:migrate"
        if CASE == "legacy_env_kill_activate":
            crash = "activate"
        retained = a.releases / ("d" * 40)
        if CASE == "two_failed_upgrades":
            create_release(retained, retained.name, "release-2025.01.01-1")
        first = run("install", crash)
        expected = 0 if CASE in ("normal", "legacy_normal", "same_version", "legacy_env_success") else 2 if CASE in ("legacy_fence", "racing_fence", "legacy_env_refused", "legacy_env_invalid") else 137 if crash else 5
        assert first.returncode == expected, (first.returncode, first.stdout, first.stderr)
        if CASE == "two_failed_upgrades":
            assert retained.is_dir(), "retained release retired after first rollback"
            create_release(a.releases / TARGET, TARGET, "release-2026.01.01-2")
            put(a.releases / f".{TARGET}.staging-provenance.json", json.dumps({"commit": TARGET, "archive_sha256": CHECKSUM}))
            second = run("install")
            assert second.returncode == 5, (second.returncode, second.stdout, second.stderr)
            assert retained.is_dir(), "retained release retired after second rollback"
        if crash:
            if CASE == "double_recovery":
                second = run("recover", "restore_databases")
                assert second.returncode == 137, (second.returncode, second.stdout, second.stderr)
            restored = run("recover")
            assert restored.returncode == (0 if crash == "publish:accepted" else 5), (restored.returncode, restored.stdout, restored.stderr)
        successful = CASE in ("normal", "legacy_normal", "kill_publish:accepted", "legacy_env_success")
        if CASE.startswith("legacy_env_"):
            env = a.control.parent / "bridge.env"
            assert env.is_file() == successful, "generated environment not restored correctly"
            if successful:
                assert env.read_text() == ENV_DEFAULTS and env.stat().st_mode & 0o777 == 0o640
        active, layout = a.active()
        assert a.manifest(active)["commit"] == (TARGET if successful else PRIOR)
        assert layout == (legacy and not successful)
        receipt = a.read_receipt()
        if receipt:
            assert receipt["phase"] == "accepted"
        with sqlite3.connect(a.db_dir / "interactive.sqlite") as db:
            assert db.execute("SELECT value FROM data").fetchone()[0] == ("after" if successful else "before")
        state = json.loads((root / "systemctl.json").read_text())
        assert state["active"]
        # Once services were stopped, success or rollback leaves the Run settled
        # with exactly one resume; untouched services leave it running with none.
        with sqlite3.connect(a.db_dir / "interactive.sqlite") as db:
            observed = (db.execute("SELECT status FROM runs").fetchone()[0], db.execute("SELECT count(*) FROM resumes").fetchone()[0])
        assert observed == (("failed", 1) if state["stops"] and CASE != "holder" else ("running", 0)), (observed, state)
        if successful and state["stops"] and not crash:
            assert (root / "phases").read_text().split()[:4] == ["b:arm", "a:reconcile", "a:checkpoint", "b:migrate"]
        if CASE in ("legacy_fence", "racing_fence", "kill_publish:draining", "same_version", "legacy_env_refused", "legacy_env_invalid"):
            assert state["stops"] == 0
        if CASE in ("legacy_fence", "racing_fence", "legacy_env_refused"):
            assert not (a.releases / TARGET).exists(), "deferred candidate left on disk"
        if CASE == "same_version":
            assert (a.releases / PRIOR).is_dir()
        print("verified", CASE)


if len(sys.argv) > 3:
    sys.exit(child())
check()
