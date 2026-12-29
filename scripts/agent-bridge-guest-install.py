#!/usr/bin/env python3
"""Fixed-profile, receipt-bound installation for an isolated guest."""
import argparse
import base64
import ctypes
import datetime
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import socket
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid

DB_ROLES = {"interactive.sqlite": "interactive", "worker.sqlite": "shared", "health.sqlite": "health"}
UNITS = {"agent-bridge-bot.service", "agent-bridge-interactive.service", "agent-bridge-telegram.service",
         "agent-bridge-discord-interactive.service", "agent-bridge-slack-interactive.service",
         "agent-bridge-outward-capacity.service", "agent-bridge-worker-bot.service", "agent-bridge-health.service"}
WORKER = "agent-bridge-outward-capacity.service"
INSTALL = "agent-bridge-guest-install.service"
RECOVERY = "agent-bridge-guest-install-recover.service"
DESK = re.compile(r"agent-bridge-desk-acp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.service")
PHASES = {"draining", "contained", "backed_up", "verifying"}
SCRIPT = "scripts/agent-bridge-guest-install.py"
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C"}
HANDOFF = "AGENT_BRIDGE_GUEST_INSTALL_FD"


class Refusal(RuntimeError):
    pass


def require(value, reason):
    if not value:
        raise Refusal(reason)


def sha(value, size=40):
    return isinstance(value, str) and re.fullmatch(f"[0-9a-f]{{{size}}}", value) is not None


def timestamp():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def tag(manifest):
    value = manifest.get("release", {}).get("tag", "")
    match = re.fullmatch(r"release-(\d{4})\.(\d{2})\.(\d{2})-([1-9]\d{0,15})", value)
    require(match, "release_tag_unverified")
    return tuple(map(int, match.groups()))


def sync(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def directory(path, private=False, create=False):
    if create:
        path.mkdir(mode=0o700 if private else 0o755, parents=True, exist_ok=True)
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid() and path.resolve() == path
            and not info.st_mode & (0o077 if private else 0o022), "unsafe_directory")
    return path


def trusted(path, private=False):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1
            and path.resolve() == path and not info.st_mode & (0o077 if private else 0o022), "unsafe_file")
    return path


def atomic(path, data, mode=0o600, gid=None, exclusive=False):
    fd, name = tempfile.mkstemp(prefix=".guest-install-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as target:
            target.write(data)
            if gid is not None:
                os.fchown(target.fileno(), -1, gid)
            os.fchmod(target.fileno(), mode)
            target.flush()
            os.fsync(target.fileno())
        if exclusive:
            # Guest is Linux: atomically publish absence-only without the
            # extra-hardlink crash window of link()+unlink().
            libc = ctypes.CDLL(None, use_errno=True)
            if libc.renameat2(-100, os.fsencode(name), -100, os.fsencode(path), 1):
                raise OSError(ctypes.get_errno(), "exclusive publication failed")
        else:
            os.replace(name, path)
        sync(path.parent)
    finally:
        Path(name).unlink(missing_ok=True)


def dump(path, value, mode=0o600):
    atomic(path, (json.dumps(value, sort_keys=True) + "\n").encode(), mode)


def read(path, private=False):
    trusted(path, private)
    return json.loads(path.read_bytes())


def module(path):
    spec = importlib.util.spec_from_file_location("guest_install_release_helper", trusted(path))
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


def notify_ready():
    address = os.environ.get("NOTIFY_SOCKET")
    if address:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notifier:
            notifier.connect("\0" + address[1:] if address.startswith("@") else address)
            notifier.sendall(b"READY=1")


class GuestInstaller:
    def __init__(self, root=Path("/")):
        self.root = root
        self.alias = self.path("/opt/agent-bridge-ux")
        self.releases = self.path("/opt/agent-bridge/releases")
        self.current = self.releases / "current"
        self.log = self.path("/var/lib/agent-bridge-rollouts")
        self.stage_dir = self.log / ".guest-install-stage"
        self.control = self.path("/etc/agent-bridge/rollout-transaction")
        self.receipt_path = self.control / "receipt.json"
        self.lock_path = self.path("/opt/.agent-bridge-release-transaction.lock")
        self.db_dir = self.path("/var/lib/agent-bridge")
        self.node = self.path("/opt/node/bin/node")
        self.helper = self.path("/usr/local/libexec/agent-bridge-guest-install")
        self.dropin = self.path(f"/etc/systemd/system/{WORKER}.d/10-managed-rollout.conf")
        self.start = time.monotonic()
        self.down = None
        self.old = self.target = None
        self.lock = None
        self.receipt = None
        self.runtime = None
        self.recovering = False
        self.recovery_tx = None
        self.components = {}
        self.bridge_env = self.path("/etc/agent-bridge/bridge.env")
        self.env_default_digest = None

    def path(self, name):
        return self.root / name.lstrip("/")

    def command(self, args, *, cwd=None, env=None, check=True, input=None, stdin=None, timeout=120):
        # Children never inherit the transaction lock. systemd owns their lifetime.
        args = list(map(str, args))
        result = subprocess.run(args, cwd=cwd, env={**ENV, **(env or {})}, input=input,
                                stdin=stdin, capture_output=True, timeout=timeout, check=False)
        if check and result.returncode:
            raise Refusal(f"{Path(args[0]).name}_failed")
        return result

    def systemctl(self, *args, **kwargs):
        return self.command([self.path("/usr/bin/systemctl"), *args], **kwargs)

    def acquire(self, inherited=None):
        fd = inherited if inherited is not None else os.open(
            self.lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        self.lock = fd
        info, named = os.fstat(fd), self.lock_path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.geteuid()
                and not info.st_mode & 0o022 and (info.st_dev, info.st_ino) == (named.st_dev, named.st_ino),
                "invalid_transaction_lock")
        os.set_inheritable(fd, False)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        return True

    def manifest(self, release):
        directory(release)
        manifest = read(release / "manifest.json")
        require(manifest.get("schema_version") == 1 and sha(manifest.get("commit")), "release_identity_unverified")
        tag(manifest)
        return manifest

    def active(self):
        if self.alias.is_symlink():
            require(os.readlink(self.alias) == "agent-bridge/releases/current" and self.current.is_symlink()
                    and sha(os.readlink(self.current)), "invalid_current_pointer")
            root = self.releases / os.readlink(self.current)
            require(self.manifest(root)["commit"] == root.name, "current_commit_mismatch")
            return root, False
        require(not os.path.lexists(self.current), "unexpected_current_pointer")
        self.manifest(self.alias)
        return self.alias, True

    def read_receipt(self):
        if not os.path.lexists(self.control):
            return None
        directory(self.control)
        r = read(self.receipt_path)
        require(r.get("version") == 1 and r.get("phase") in PHASES | {"accepted"}
                and re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", str(r.get("transactionId"))),
                "receipt_unverified")
        if r["phase"] == "accepted":
            require(sha(r.get("activeCommit")) and isinstance(r.get("acceptedAt"), str), "receipt_unverified")
            require(datetime.datetime.fromisoformat(r["acceptedAt"].replace("Z", "+00:00")).tzinfo is not None, "receipt_timestamp_unverified")
        else:
            require(sha(r.get("previousCommit")) and sha(r.get("candidateCommit"))
                    and r["previousCommit"] != r["candidateCommit"] and sha(r.get("artifactSha256"), 64)
                    and sha(r.get("precontainmentManifestSha256"), 64)
                    and all(r.get(k) is None for k in ("activeCommit", "acceptedAt", "outcome")), "receipt_unverified")
            require(sha(r.get("backupManifestSha256"), 64) if r["phase"] in {"backed_up", "verifying"}
                    else r.get("backupManifestSha256") is None, "backup_receipt_unverified")
        return r

    def publish(self, receipt):
        dump(self.receipt_path, receipt, 0o644)
        self.receipt = receipt

    def adopt_legacy_receipt(self, commit):
        r = {"version": 1, "phase": "accepted", "transactionId": str(uuid.uuid4()),
             "activeCommit": commit, "acceptedAt": timestamp()}
        directory(self.control.parent, create=True)
        temporary = Path(tempfile.mkdtemp(prefix=".guest-receipt-", dir=self.control.parent))
        try:
            temporary.chmod(0o755)
            dump(temporary / "receipt.json", r, 0o644)
            os.rename(temporary, self.control)
            sync(self.control.parent)
        finally:
            if temporary.exists():
                shutil.rmtree(temporary)
        return r

    def advance(self, phase, **updates):
        self.publish({**self.receipt, "phase": phase, **updates})

    def accept(self, commit, outcome):
        self.advance("accepted", activeCommit=commit, acceptedAt=timestamp(), outcome=outcome)

    def database_inventory(self):
        require(self.db_dir.is_dir() and self.db_dir.resolve() == self.db_dir, "database_directory_unverified")
        names = sorted(p.name for p in self.db_dir.glob("*.sqlite"))
        require("interactive.sqlite" in names and set(names) <= DB_ROLES.keys(), "unknown_or_missing_database")
        uid = self.account().pw_uid
        for path in self.db_dir.glob("*.sqlite*"):
            # Bootstrap publishes fixed private provenance sidecars. Their
            # contents are never read; provenance authority remains in the DB.
            metadata = path.name in {n + ".provenance.json" for n in names}
            require(metadata or path.name in {n + s for n in names for s in ("", "-wal", "-shm")},
                    "unknown_database_file")
            info = path.lstat()
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == uid
                    and path.resolve() == path and (not metadata or stat.S_IMODE(info.st_mode) == 0o600),
                    "unsafe_database_file")
        return names

    def account(self):
        if self.runtime is None:
            self.runtime = pwd.getpwnam("agentbridge")
            require(self.runtime.pw_uid > 0, "invalid_runtime_user")
        return self.runtime

    def db_paths(self, names):
        require("interactive.sqlite" in names and sorted(set(names)) == names and set(names) <= DB_ROLES.keys(),
                "unverified_database_inventory")
        return [str(self.db_dir / n) for n in names]

    def run_node(self, release, args, *, env=None, **kwargs):
        account = self.account()
        return self.command([self.path("/usr/sbin/runuser"), "-u", account.pw_name, "--", self.node, *args],
                            cwd=release, env={**(env or {}), "HOME": account.pw_dir, "NODE_BIN": str(self.node)}, **kwargs)

    def run_db(self, release, operation, names, *args):
        flags = [item for n in names for item in ("--db", str(self.db_dir / n), "--database-role", f"{self.db_dir / n}={DB_ROLES[n]}")]
        self.run_node(release, ["./node_modules/tsx/dist/cli.mjs", "scripts/rollout-db.ts", operation, *flags, *args])

    def verify_provenance(self, release, names, installation_id):
        program = """import Database from 'better-sqlite3';
import {assertDatabaseInstallationProvenance} from './dist/db.js';
const args=process.argv.slice(1);
for(let i=0;i<args.length;i+=2){
const db=new Database(args[i],{readonly:true,fileMustExist:true});
try{assertDatabaseInstallationProvenance(db,args[i],process.env.AGENT_BRIDGE_INSTALLATION_ID,args[i+1]);}finally{db.close();}
}"""
        argv = [item for n in names for item in (str(self.db_dir / n), DB_ROLES[n])]
        self.run_node(release, ["--input-type=module", "-e", program, *argv],
                      env={"AGENT_BRIDGE_INSTALLATION_ID": installation_id})

    def idle(self, release, names, *, barrier=False):
        paths = self.db_paths(names)
        if barrier:
            # Wait out admissions that evaluated the old gate inside an uncommitted
            # SQLite write before receipt closure. Subsequent admissions see closed.
            program = """const Database=require('better-sqlite3');
for(const p of process.argv.slice(1)){const db=new Database(p,{fileMustExist:true,timeout:3000});
try{db.exec('BEGIN IMMEDIATE');db.exec('ROLLBACK');}finally{db.close();}}"""
            self.run_node(release, ["-e", program, *paths])
        args = [item for p in paths for item in ("--db", p)]
        code = self.run_node(release, ["./node_modules/tsx/dist/cli.mjs", "scripts/idle-maintenance.ts", "status", *args], check=False).returncode
        return 0 if code == 0 else 75 if code == 75 else 2

    def validated_env_defaults(self, path):
        path = trusted(path, private=True)
        require(0 < path.stat().st_size <= 4096, "bridge_environment_defaults_unverified")
        data = path.read_bytes()
        fixed = {"BRIDGE_EXECUTION_MODE": "trusted", "BRIDGE_PROJECT_DIR": "/apps/hello-world",
                 "CODEX_COMMAND": "/usr/local/bin/agent-bridge-app-codex",
                 "CLAUDE_COMMAND": "/usr/local/bin/agent-bridge-app-claude",
                 "ANTIGRAVITY_COMMAND": "/usr/local/bin/agent-bridge-app-antigravity",
                 "GROK_COMMAND": "/home/agentbridge/.grok/bin/grok"}
        models = {provider + "_MODEL_PREFERENCE" for provider in ("CODEX", "CLAUDE", "ANTIGRAVITY", "GROK")}
        try:
            lines = data.decode("ascii").split("\n")
        except UnicodeError:
            raise Refusal("bridge_environment_defaults_unverified") from None
        require(lines[-1] == "" and len(lines) == len(fixed) + len(models) + 1
                and all("=" in line for line in lines[:-1]), "bridge_environment_defaults_unverified")
        values = dict(line.split("=", 1) for line in lines[:-1])
        require(values.keys() == fixed.keys() | models
                and all(values[name] == value for name, value in fixed.items())
                and all(re.fullmatch(r"[A-Za-z0-9._-]+(?:,[A-Za-z0-9._-]+)*", values[name]) for name in models),
                "bridge_environment_defaults_unverified")
        return data

    def inspect_environment(self):
        if os.path.lexists(self.bridge_env):
            trusted(self.bridge_env)
            return None
        sidecar = self.stage_dir / "bridge.env.defaults"
        require(os.path.lexists(sidecar), "bridge_environment_defaults_required")
        return hashlib.sha256(self.validated_env_defaults(sidecar)).hexdigest()

    def stage(self, archive, commit, checksum, previous, names):
        require(not archive.resolve().is_relative_to(self.stage_dir), "archive_inside_staging")
        directory(self.releases, create=True)
        directory(self.log, create=True)
        if os.path.lexists(self.stage_dir):
            shutil.rmtree(directory(self.stage_dir, private=True))
        self.stage_dir.mkdir(mode=0o700)
        archive_copy = self.stage_dir / "archive.tar.gz"
        descriptor = os.open(archive, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        with os.fdopen(descriptor, "rb") as original:
            info = os.fstat(original.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_size > 0, "archive_unverified")
            with tarfile.open(fileobj=original, mode="r:gz") as bundle:
                members = bundle.getmembers()
                unpacked = sum(m.size for m in members if m.isfile())
                matches = [m for m in members if m.name.removeprefix("./") == "manifest.json"]
                require(len(matches) == 1 and matches[0].isfile() and matches[0].size <= 16_777_216, "manifest_unverified")
                m = json.load(bundle.extractfile(matches[0]))
            require(m.get("commit") == commit and tag(m) > tag(self.manifest(previous)), "wrong_commit_or_downgrade")
            database_size = sum(p.stat().st_size for p in self.db_dir.glob("*.sqlite*"))
            reserve = 2 * info.st_size + unpacked + 2 * database_size + 512 * 1024**2
            require(all(shutil.disk_usage(path).free >= reserve for path in (self.releases, self.log, self.db_dir)),
                    "insufficient_disk_space")
            original.seek(0)
            with archive_copy.open("xb") as target:
                os.fchmod(target.fileno(), 0o600)
                remaining = info.st_size
                while remaining:
                    chunk = original.read(min(remaining, 1024**2))
                    require(chunk, "archive_changed")
                    target.write(chunk)
                    remaining -= len(chunk)
                require(not original.read(1), "archive_changed")
                target.flush()
                os.fsync(target.fileno())
        require(digest(archive_copy) == checksum, "archive_checksum_mismatch")
        if not os.path.lexists(self.bridge_env):
            sidecar = archive.parent / "bridge.env.defaults"
            require(os.path.lexists(sidecar), "bridge_environment_defaults_required")
            directory(archive.parent, private=True)
            atomic(self.stage_dir / sidecar.name, self.validated_env_defaults(sidecar))
        with tarfile.open(archive_copy, "r:gz") as bundle:
            helpers = [m for m in bundle.getmembers() if m.name.removeprefix("./") == "scripts/release-stage.py"]
            require(len(helpers) == 1 and helpers[0].isfile() and helpers[0].size <= 1024**2, "stage_helper_unverified")
            atomic(self.stage_dir / "release-stage.py", bundle.extractfile(helpers[0]).read())
        self.command([self.path("/usr/bin/python3"), "-I", "-B", self.stage_dir / "release-stage.py", "--archive", archive_copy,
                      "--release-root", self.releases, "--expected-commit", commit, "--archive-sha256", checksum],
                     env={"TMPDIR": str(self.stage_dir)}, timeout=600)
        return archive_copy

    def handoff(self, archive, commit, checksum):
        entry = trusted(self.releases / commit / SCRIPT)
        os.set_inheritable(self.lock, True)
        os.execve(sys.executable, [sys.executable, "-I", "-B", str(entry), "install", "--archive", str(archive),
                                  "--commit", commit, "--sha256", checksum],
                  {**ENV, HANDOFF: str(self.lock), HANDOFF + "_START": str(self.start)})

    def bound(self, release, name):
        path = trusted(release / name)
        records = [r for r in self.manifest(release).get("files", []) if r.get("path") == name]
        require(len(records) == 1 and records[0].get("type", "file") == "file"
                and records[0].get("size") == path.stat().st_size and records[0].get("sha256") == digest(path),
                "release_helper_unverified")
        return path

    def units(self):
        lines = self.systemctl("list-units", "--all", "--plain", "--full", "--no-pager", "--no-legend", "--type=service",
                               "agent-bridge-*.service").stdout.decode().splitlines()
        result = {}
        for line in lines:
            unit = line.split()[0]
            if unit in {INSTALL, RECOVERY, "agent-bridge-tmp-cleanup.service"}:
                continue
            state = self.unit_state(unit)
            require(unit in UNITS or DESK.fullmatch(unit) or state["ActiveState"] in {"inactive", "failed"},
                    "unknown_active_bridge_unit")
            if unit in UNITS or DESK.fullmatch(unit):
                require(state["Transient"] == ("yes" if DESK.fullmatch(unit) else "no")
                        and state["ControlGroup"] in {"", "/system.slice/" + unit}, "unit_custody_unverified")
                result[unit] = state
        return result

    def unit_state(self, unit):
        properties = "LoadState,ActiveState,SubState,MainPID,ControlPID,ControlGroup,Requires,Transient,ExecMainStartTimestampMonotonic"
        result = self.systemctl("show", "--property=" + properties, unit, check=False)
        state = dict(line.split("=", 1) for line in result.stdout.decode().splitlines() if "=" in line)
        if state.get("LoadState") == "not-found":
            return {"ActiveState": "inactive", "SubState": "dead", "MainPID": "0", "ControlPID": "0", "ControlGroup": "", "Requires": "", "Transient": "no", "ExecMainStartTimestampMonotonic": "0"}
        require(result.returncode == 0 and {"ActiveState", "SubState", "MainPID", "ControlPID", "ControlGroup", "Requires", "Transient", "ExecMainStartTimestampMonotonic"} <= state.keys(), "unit_state_unverified")
        return state

    def cohort(self):
        states = self.units()
        names = sorted(u for u, s in states.items() if s["ActiveState"] == "active" and u in UNITS)
        require(WORKER in names, "required_worker_inactive")
        return names

    def prove_empty(self, unit, group):
        state = self.unit_state(unit)
        require((state["ActiveState"], state["SubState"]) in {("inactive", "dead"), ("inactive", "exited"), ("failed", "dead"), ("failed", "failed")}
                and state["MainPID"] == state["ControlPID"] == "0", "unit_not_stopped")
        canonical = "/system.slice/" + unit
        require(group in {"", canonical}, "invalid_unit_cgroup")
        path = self.path("/sys/fs/cgroup" + canonical)
        require(path.parent.is_dir() and path.parent.resolve() == path.parent, "unit_cgroup_parent_unverified")
        try:
            require(path.lstat() and path.resolve() == path and "populated 0" in (path / "cgroup.events").read_text().splitlines(),
                    "unit_cgroup_not_empty")
        except FileNotFoundError:
            require(not os.path.lexists(path) and not state["ControlGroup"], "unit_cgroup_unverified")

    def stop(self):
        states = self.units()
        names = [u for u, s in states.items() if s["ActiveState"] != "inactive" or s["ControlGroup"]]
        if names:
            self.systemctl("stop", *names, timeout=30)
        for unit, state in states.items():
            self.prove_empty(unit, state["ControlGroup"])
        after = self.units()
        require(after.keys() <= states.keys(), "new_writer_unit")
        for unit, state in after.items():
            self.prove_empty(unit, state["ControlGroup"])

    def contain(self, release, tx, names, *, allow_holder=False):
        paths = self.db_paths(names)
        evidence = tx / "holders.json"
        evidence.unlink(missing_ok=True)
        result = self.command([self.path("/usr/bin/python3"), "-I", "-B", self.bound(release, "scripts/rollout-restore.py"),
                               "--contain-writers", os.getpid(), evidence, tx / "modes.json",
                               "1", "", "", "0", *paths, "--", *paths], check=False)
        # A pre-backup rollback may reopen the unchanged prior DB with a
        # surviving holder, but not on an unknown/malformed containment failure.
        require(result.returncode == 0 or (allow_holder and evidence.is_file()
                and read(evidence).get("result") in {"late_writer", "uninspectable_holder"}),
                "database_writer_uncontained")

    def unfence(self, release, tx, names):
        if (tx / "modes.json").exists():
            self.command([self.path("/usr/bin/python3"), "-I", "-B", self.bound(release, "scripts/rollout-restore.py"),
                          "--unfence", tx / "modes.json", *self.db_paths(names)])
        require(all((self.db_dir / n).stat().st_mode & 0o777 for n in names), "database_fence_not_lifted")

    def clear_stale_sidecars(self, names):
        # The trusted checkpoint ends with a read-only integrity inspection
        # that can recreate empty WAL/SHM. Only run after recontainment proved
        # no holders. Match the old owner's zero-WAL rule, using fixed names.
        self.db_paths(names)
        require(self.db_dir.resolve() == self.db_dir, "backup_database_parent_unverified")
        try:
            parent = os.open(self.db_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        except OSError:
            raise Refusal("backup_database_parent_unverified") from None
        opened = {}
        try:
            parent_info, named_parent = os.fstat(parent), self.db_dir.lstat()
            require((parent_info.st_dev, parent_info.st_ino) == (named_parent.st_dev, named_parent.st_ino),
                    "backup_database_parent_unverified")
            for database in names:
                for suffix in ("-wal", "-shm"):
                    name = database + suffix
                    try:
                        fd = os.open(name, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent)
                    except FileNotFoundError:
                        continue
                    info = os.fstat(fd)
                    opened[name] = (fd, info)
                    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == self.account().pw_uid
                            and stat.S_IMODE(info.st_mode) == 0 and (not name.endswith("-wal") or info.st_size == 0),
                            "backup_sidecar_unverified")
            for name, (fd, info) in opened.items():
                current = os.stat(name, dir_fd=parent, follow_symlinks=False)
                identity = lambda s: (s.st_dev, s.st_ino, s.st_mode, s.st_uid, s.st_nlink, s.st_size)
                require(identity(current) == identity(info) == identity(os.fstat(fd)), "backup_sidecar_changed")
                os.unlink(name, dir_fd=parent)
            os.fsync(parent)
            named_parent = self.db_dir.lstat()
            require((parent_info.st_dev, parent_info.st_ino) == (named_parent.st_dev, named_parent.st_ino),
                    "backup_database_parent_unverified")
            require(not any(os.path.lexists(self.db_dir / (n + suffix)) for n in names for suffix in ("-wal", "-shm")),
                    "backup_sidecar_reappeared")
        except OSError:
            raise Refusal("backup_sidecar_io_failed") from None
        finally:
            for fd, _ in opened.values():
                os.close(fd)
            os.close(parent)

    def backup(self, release, tx, names):
        owner = module(self.bound(release, "scripts/rollout-restore.py"))
        try:
            owner.backup_databases(str(tx / "backup.tsv"), str(tx / "backup"), str(tx / "modes.json"),
                                   self.lock, self.db_paths(names), guest=True, inherit_lock=False)
        except RuntimeError as error:
            # Existing helper descriptions may contain filesystem paths.
            # Only stable allowlisted categories cross the JSON boundary.
            category = {
                "invalid rollout lock identity for backup": "lock_unverified",
                "fixed backup copy command is unavailable": "copy_unverified",
                "unsafe backup evidence directory": "evidence_unverified",
                "SQLite backup original mode unavailable": "mode_unverified",
                "database has live WAL/SHM sidecars after service stop": "live_sidecars",
                "database has live WAL/SHM sidecars during backup": "live_sidecars",
                "database is not a contained regular file": "database_uncontained",
                "database parent is unsafe": "database_parent_unverified",
                "database changed before backup": "source_changed",
                "database identity changed during backup": "source_changed",
                "backup copy failed": "copy_failed",
                "byte-exact backup verification failed": "content_unverified",
                "backup metadata verification failed": "metadata_unverified",
            }.get(str(error).split(": ", 1)[0], "owner_failed")
            raise Refusal("backup_" + category) from None
        except OSError:
            raise Refusal("backup_io_failed") from None
        except ValueError:
            raise Refusal("backup_evidence_unverified") from None
        return digest(tx / "backup.tsv")

    def restore_databases(self, release, tx, names, backup_hash):
        owner = module(self.bound(release, "scripts/rollout-restore.py"))
        rows = owner.validate_backup_set(str(tx / "backup.tsv"), str(tx / "backup"), self.db_paths(names),
                                        recover_parent_modes_with_manifest_sha256=backup_hash).splitlines()[1:]
        for line in rows:
            row = dict(zip(owner.MANIFEST_COLUMNS, line.split("\t")))
            for suffix in ("-wal", "-shm"):
                path = Path(row["source"] + suffix)
                if os.path.lexists(path):
                    require(stat.S_ISREG(path.lstat().st_mode) and path.lstat().st_nlink == 1, "unsafe_database_sidecar")
                    path.unlink()
            sync(Path(row["source"]).parent)
            args = {k: int(row[k]) for k in ("uid", "gid", "size", "parent_device", "parent_inode", "parent_uid", "parent_gid")}
            owner.restore(argparse.Namespace(**args, source=row["source"], backup=row["backup"],
                mode=row["mode"], sha256=row["backup_sha256"], parent_mode=row["parent_mode"]))
        self.contain(release, tx, names)

    def start_units(self, units):
        require(WORKER in units and set(units) <= UNITS, "invalid_restart_cohort")
        if os.environ.get("NOTIFY_SOCKET"):
            notify_ready()
            self.systemctl("start", *units)
        else:
            # The install transaction has itself restored the prerequisite state.
            # Do not recursively queue recovery while holding its lock; prove
            # every other required unit is already active before bypassing it.
            for unit in units:
                for required in self.unit_state(unit)["Requires"].split():
                    if required != RECOVERY and required not in units:
                        require(self.systemctl("is-active", "--quiet", required, check=False).returncode == 0,
                                "required_unit_inactive")
            self.systemctl("--job-mode=ignore-requirements", "start", *units)

    def health(self, release, names, units):
        def pids():
            result = [self.unit_state(u) for u in units]
            require(all(s["ActiveState"] == "active" and s["MainPID"].isdigit() and int(s["MainPID"]) > 0 for s in result),
                    "service_unhealthy")
            return [(s["MainPID"], s["ExecMainStartTimestampMonotonic"]) for s in result]
        before = pids()
        time.sleep(10)
        require(pids() == before, "service_restarted")
        self.run_db(release, "validate", names)


    def install_recovery(self, candidate):
        directory(self.helper.parent, create=True)
        atomic(self.helper, self.bound(candidate, SCRIPT).read_bytes(), 0o700)
        target = self.path("/etc/systemd/system/" + RECOVERY)
        atomic(target, self.bound(candidate, "systemd/" + RECOVERY).read_bytes(), 0o644)
        self.systemctl("daemon-reload")
        self.systemctl("enable", RECOVERY)

    def prepare(self, candidate):
        previous, _ = self.active()
        supported = {"voice-stt", "agy-acp", "cursor-acp", "opencode-acp", "outward-capacity"}
        for release in (previous, candidate):
            components = self.manifest(release).get("host_components")
            require(isinstance(components, list) and all(c.get("id") in supported and c.get("phase_protocol") == 1 for c in components),
                    "unknown_host_component")
        self.components = self.component_snapshot()
        self.command([self.path("/usr/bin/python3"), "-I", "-B", self.bound(candidate, "scripts/release-activate.py"),
                      "--release-root", self.releases, "--current", self.current, "--expected-commit", candidate.name,
                      "--prepare-host-components"],
                     env={"NODE_BIN": str(self.node), "AGENT_BRIDGE_RUNTIME_USER": self.account().pw_name}, timeout=3600)
        require(self.component_snapshot() == self.components, "component_preparation_changed_prior_custody")

    def switch_pointer(self, commit):
        require(sha(commit), "current_commit_unverified")
        temporary = self.releases / (".current-" + str(uuid.uuid4()))
        try:
            temporary.symlink_to(commit)
            os.replace(temporary, self.current)
            sync(self.releases)
        finally:
            temporary.unlink(missing_ok=True)

    def apply_dropin(self):
        directory(self.dropin.parent, create=True)
        previous = trusted(self.dropin).read_text().rstrip() if os.path.lexists(self.dropin) else ""
        addition = (f"[Service]\nEnvironment=NODE_BIN={self.node}\n"
                    f"Environment=BRIDGE_CURRENT_RELEASE_DIR={self.current}")
        if not previous.endswith(addition):
            atomic(self.dropin, ((previous + "\n" if previous else "") + addition + "\n").encode(), 0o644)
        self.systemctl("daemon-reload")

    def publish_environment(self, meta):
        expected = meta["bridgeEnvDefault"]
        if expected is None:
            trusted(self.bridge_env)
            return
        data = self.validated_env_defaults(self.stage_dir / "bridge.env.defaults")
        require(hashlib.sha256(data).hexdigest() == expected and not os.path.lexists(self.bridge_env),
                "bridge_environment_changed")
        directory(self.bridge_env.parent)
        atomic(self.bridge_env, data, 0o640, self.account().pw_gid, exclusive=True)

    def restore_environment(self, meta):
        expected = meta.get("bridgeEnvDefault")
        if expected is not None and os.path.lexists(self.bridge_env):
            path = trusted(self.bridge_env)
            require(digest(path) == expected and stat.S_IMODE(path.stat().st_mode) == 0o640
                    and path.stat().st_gid == self.account().pw_gid, "bridge_environment_changed")
            path.unlink()
            sync(path.parent)

    def probe(self, release):
        manifest = self.manifest(release)
        metadata = manifest["release"]
        expected = {"commit": manifest["commit"], "tag": metadata["tag"], "version": metadata["compatibility_version"]}
        unit = "agent-bridge-desk-acp-" + self.receipt["transactionId"] + ".service"
        account = self.account()
        values = {"PATH": f"{self.node.parent}:/usr/local/bin:/usr/bin:/bin", "HOME": account.pw_dir,
                  "NODE_ENV": "production", "BRIDGE_PROJECT_DIR": str(self.path("/apps")),
                  "BRIDGE_ACP_WORKSPACE_ROOT": str(self.path("/apps")), "DB_PATH": str(self.db_dir / "interactive.sqlite"),
                  "BRIDGE_CURRENT_RELEASE_DIR": str(self.current), "NODE_BIN": str(self.node),
                  "AGENT_BRIDGE_DESK_ROLLOUT_GENERATION": digest(self.receipt_path)}
        self.prove_empty(unit, "/system.slice/" + unit)
        try:
            with tempfile.TemporaryFile() as request:
                os.fchmod(request.fileno(), 0o600)
                request.write(b'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}\n')
                request.flush()
                request.seek(0)
                fd = os.open(f"/proc/self/fd/{request.fileno()}", os.O_RDONLY | os.O_CLOEXEC)
                try:
                    result = self.command([self.path("/usr/bin/systemd-run"), "--quiet", "--wait", "--pipe", "--collect",
                                           "--unit=" + unit, f"--uid={account.pw_uid}", f"--gid={account.pw_gid}",
                                           f"--working-directory={release}", "--property=RuntimeMaxSec=30s",
                                           "--property=TimeoutStopSec=5s", "--property=PrivateNetwork=yes", "/usr/bin/env", "-i",
                                           *(f"{k}={v}" for k, v in values.items()), self.node, release / "dist/acpServer/stdio.js"],
                                          stdin=fd, timeout=40)
                finally:
                    os.close(fd)
            require(len(result.stdout) <= 16384 and len(result.stdout.splitlines()) == 1, "invalid_acp_initialize")
            frame = json.loads(result.stdout)
            require(frame["id"] == 1 and frame["jsonrpc"] == "2.0" and frame["result"]["protocolVersion"] == 1
                    and frame["result"]["agentInfo"]["name"] == "agent-bridge"
                    and frame["result"]["agentCapabilities"]["_meta"]["agent-bridge"]["releaseIdentity"] == expected,
                    "acp_release_identity_unverified")
        finally:
            if self.unit_state(unit)["ActiveState"] not in {"inactive", "failed"}:
                self.systemctl("stop", unit)
            self.prove_empty(unit, "/system.slice/" + unit)


    def activate(self, candidate, legacy, meta):
        self.command([self.path("/usr/bin/python3"), "-I", "-B", self.bound(candidate, "scripts/release-activate.py"),
                      "--release-root", self.releases, "--current", self.current, "--expected-commit", candidate.name],
                     env={"NODE_BIN": str(self.node), "AGENT_BRIDGE_RUNTIME_USER": self.account().pw_name})
        require(self.current.is_symlink() and os.readlink(self.current) == candidate.name, "activation_pointer_unverified")
        if legacy:
            require(not self.alias.is_symlink() and self.manifest(self.alias)["commit"] == self.old, "legacy_root_changed")
            self.alias.rename(self.releases / (".legacy-" + self.old))
            sync(self.alias.parent)
            sync(self.releases)
            self.alias.symlink_to("agent-bridge/releases/current")
            sync(self.alias.parent)
        self.publish_environment(meta)
        self.apply_dropin()

    def restore_layout(self, meta):
        if os.path.lexists(self.current):
            require(self.current.is_symlink() and os.readlink(self.current) in {self.old, self.target},
                    "unexpected_recovery_pointer")
        if meta["legacy"]:
            roots = [p for p in (self.alias, self.releases / (".legacy-" + self.old), self.releases / self.old)
                     if p.is_dir() and not p.is_symlink()]
            require(len(roots) == 1 and self.manifest(roots[0])["commit"] == self.old, "legacy_root_unverified")
            if self.alias.is_symlink():
                require(os.readlink(self.alias) == "agent-bridge/releases/current", "unexpected_legacy_alias")
                self.alias.unlink()
                sync(self.alias.parent)
            if self.current.is_symlink():
                self.current.unlink()
                sync(self.releases)
            if roots[0] != self.alias:
                roots[0].rename(self.alias)
                sync(self.releases)
                sync(self.alias.parent)
            previous = self.alias
        else:
            require(self.alias.is_symlink() and os.readlink(self.alias) == "agent-bridge/releases/current",
                    "unexpected_immutable_alias")
            previous = self.releases / self.old
            require(self.manifest(previous)["commit"] == self.old, "previous_commit_unverified")
            self.switch_pointer(self.old)
        self.restore_environment(meta)
        saved = meta["dropin"]
        if saved is None:
            if os.path.lexists(self.dropin):
                trusted(self.dropin).unlink()
                sync(self.dropin.parent)
        else:
            directory(self.dropin.parent, create=True)
            atomic(self.dropin, base64.b64decode(saved["bytes"]), saved["mode"], saved["gid"])
        self.systemctl("daemon-reload")
        return previous


    def component_links(self):
        home = Path(self.account().pw_dir)
        host = self.path("/opt/agent-bridge/host-components")
        return {
            str(host / "voice-stt/current"): (host / "voice-stt/components", 0),
            str(host / "voice-stt/previous"): (host / "voice-stt/components", 0),
            str(self.path("/usr/local/bin/agy")): (host / "agy-acp/components", 0),
            str(self.path("/usr/local/bin/opencode")): (host / "opencode-acp/components", 0),
            str(home / ".local/bin/cursor-agent"): (home / ".local/share/agent-bridge/cursor-acp/versions", self.account().pw_uid),
        }

    def payload_digest(self, root, uid):
        # User-owned Cursor payloads must never be opened with root authority.
        # The same inspection runs as their owner, including directory walks.
        program = """import hashlib,json,pathlib,sys
root=pathlib.Path(sys.argv[1])
assert root.resolve(strict=True)==root and root.is_dir()
import os,stat
def custody(path):
 info=path.lstat()
 assert info.st_uid==0 and (stat.S_ISLNK(info.st_mode) or not info.st_mode & 0o022)
if os.geteuid()==0:
 for parent in (root,*root.parents): custody(parent)
h=hashlib.sha256()
for path in sorted(root.rglob('*')):
 assert path.resolve().is_relative_to(root)
 info=path.lstat()
 if os.geteuid()==0: custody(path)
 if path.is_symlink(): value=path.readlink().as_posix()
 elif path.is_file():
  with path.open('rb') as f: value=hashlib.file_digest(f,'sha256').hexdigest()
 else:
  assert path.is_dir()
  value=''
 h.update(json.dumps([str(path.relative_to(root)),info.st_mode,value]).encode())
print(h.hexdigest())"""
        args = [self.path("/usr/bin/python3"), "-I", "-B", "-c", program, root]
        if uid:
            args = [self.path("/usr/sbin/runuser"), "-u", self.account().pw_name, "--", *args]
        result = self.command(args, timeout=120).stdout.decode().strip()
        require(sha(result, 64), "component_payload_unverified")
        return result

    def component_snapshot(self):
        require(not os.path.lexists(self.path("/etc/default/agent-bridge-bot")), "unexpected_legacy_host_component_layout")
        links = {}
        for name, (namespace, uid) in self.component_links().items():
            path = Path(name)
            if not os.path.lexists(path):
                links[name] = None
                continue
            require(path.is_symlink() and path.lstat().st_uid == uid and path.parent.resolve() == path.parent,
                    "unmanaged_component_link")
            target = path.resolve(strict=True)
            require(target.is_relative_to(namespace) and target != namespace, "component_target_unverified")
            payload = namespace / target.relative_to(namespace).parts[0]
            links[name] = {"target": os.readlink(path), "digest": self.payload_digest(payload, uid)}
        voice_models = {}
        voice = self.path("/opt/agent-bridge/host-components/voice-stt")
        for path in (voice / "current", voice / "previous"):
            if links[str(path)]:
                m = read(path.resolve(strict=True) / "manifest.json")
                name = m["model"]
                require(Path(name).name == name and sha(m.get("modelSha256"), 64), "voice_model_unverified")
                model = trusted(voice / "models" / name)
                require(digest(model) == m["modelSha256"], "voice_model_unverified")
                voice_models[name] = m["modelSha256"]
        shared = trusted(self.path("/etc/default/agent-bridge-shared"))
        assignments = [line for line in shared.read_text().splitlines() if line.startswith("AGENT_BRIDGE_STT_ROOT=")]
        require(assignments in ([], ["AGENT_BRIDGE_STT_ROOT=" + str(voice)]), "ambiguous_voice_environment")
        return {"links": links, "voiceModels": voice_models,
                "voiceAssignment": assignments[0] if assignments else None}

    def verify_component_snapshot(self, snapshot):
        require(set(snapshot["links"]) == self.component_links().keys(), "component_inventory_unverified")
        for name, item in snapshot["links"].items():
            if item:
                namespace, uid = self.component_links()[name]
                target = (Path(name).parent / item["target"]).resolve(strict=True)
                require(target.is_relative_to(namespace) and target != namespace, "retained_component_target_unverified")
                payload = namespace / target.relative_to(namespace).parts[0]
                require(self.payload_digest(payload, uid) == item["digest"], "retained_component_payload_changed")
        for name, expected in snapshot["voiceModels"].items():
            require(Path(name).name == name and sha(expected, 64) and
                    digest(trusted(self.path("/opt/agent-bridge/host-components/voice-stt/models") / name)) == expected,
                    "retained_voice_models_changed")

    def restore_components(self, meta):
        snapshot = meta["components"]
        self.verify_component_snapshot(snapshot)
        # The previous flat release need not have a preparation receipt. Do
        # not bypass the release-activate commit gate: restore recorded links.
        program = """import os,pathlib,sys,uuid
p=pathlib.Path(sys.argv[1]);present=sys.argv[2]=='1'
assert p.parent.resolve()==p.parent and (not os.path.lexists(p) or p.is_symlink())
if present:
 q=p.with_name('.guest-link-'+uuid.uuid4().hex);q.symlink_to(sys.argv[3])
 try:os.replace(q,p)
 finally:q.unlink(missing_ok=True)
else:p.unlink(missing_ok=True)
if p.parent.exists():
 fd=os.open(p.parent,os.O_DIRECTORY|os.O_NOFOLLOW);os.fsync(fd);os.close(fd)"""
        for name, item in snapshot["links"].items():
            path = Path(name)
            if item is None and not os.path.lexists(path):
                continue
            _, uid = self.component_links()[name]
            args = [self.path("/usr/bin/python3"), "-I", "-B", "-c", program, name,
                    "1" if item else "0", item["target"] if item else ""]
            if uid:
                args = [self.path("/usr/sbin/runuser"), "-u", self.account().pw_name, "--", *args]
            self.command(args)
        shared = trusted(self.path("/etc/default/agent-bridge-shared"))
        lines = [line for line in shared.read_text().splitlines() if not line.startswith("AGENT_BRIDGE_STT_ROOT=")]
        if snapshot["voiceAssignment"]:
            lines.append(snapshot["voiceAssignment"])
        atomic(shared, ("\n".join(lines) + "\n").encode(), stat.S_IMODE(shared.stat().st_mode), shared.stat().st_gid)

    def probe_previous(self, previous, meta):
        if not meta["legacy"]:
            self.probe(previous)
            return
        # The unchanged old private probe binds a real commit-named root.
        # While the receipt remains closed and services are stopped, verify
        # that same prior tree at that name, then reverse the original rename.
        named = self.releases / self.old
        require(not os.path.lexists(named), "prior_probe_target_occupied")
        previous.rename(named)
        sync(self.alias.parent)
        sync(self.releases)
        try:
            self.switch_pointer(self.old)
            self.alias.symlink_to("agent-bridge/releases/current")
            sync(self.alias.parent)
            self.probe(named)
        finally:
            self.restore_layout(meta)

    def readable_prior_manifest(self, previous):
        self.bound(previous, "dist/acpServer/stdio.js")
        data = self.manifest(previous)
        require(read(previous / "package.json").get("version") == data["release"]["compatibility_version"],
                "prior_release_stamp_unverified")
        path = trusted(previous / "manifest.json")
        before = digest(path)
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            old, named = os.fstat(fd), path.lstat()
            require((old.st_dev, old.st_ino) == (named.st_dev, named.st_ino), "prior_manifest_replaced")
            # Only make public artifact metadata readable for the non-root
            # private/ordinary ACP verifier; preserve root ownership and bytes.
            os.fchmod(fd, stat.S_IMODE(old.st_mode) | 0o044)
            os.fsync(fd)
            require(path.lstat().st_ino == old.st_ino and digest(path) == before, "prior_manifest_changed")
        finally:
            os.close(fd)

    def transaction(self, previous, legacy, names, cohort, checksum):
        require(self.inspect_environment() == self.env_default_digest, "bridge_environment_changed")
        txid = str(uuid.uuid4())
        tx = self.log / ("transaction-" + txid)
        tx.mkdir(mode=0o700)
        metadata = {"format": "small-guest-install-v1", "legacy": legacy, "databases": names, "units": cohort,
                    "previousReceipt": self.receipt, "previousManifest": digest(previous / "manifest.json"),
                    "components": self.components, "bridgeEnvDefault": self.env_default_digest,
                    "candidateManifest": digest(self.releases / self.target / "manifest.json"),
                    "dropin": {"bytes": base64.b64encode(trusted(self.dropin).read_bytes()).decode(),
                               "mode": stat.S_IMODE(self.dropin.stat().st_mode), "gid": self.dropin.stat().st_gid}
                               if os.path.lexists(self.dropin) else None}
        dump(tx / "transaction.json", metadata)
        sync(self.log)
        self.publish({"version": 1, "phase": "draining", "transactionId": txid, "previousCommit": self.old,
                      "candidateCommit": self.target, "artifactSha256": checksum,
                      "precontainmentManifestSha256": digest(tx / "transaction.json"), "backupManifestSha256": None,
                      "roles": [{"databaseIndex": i, "role": DB_ROLES[n]} for i, n in enumerate(names)],
                      "activeCommit": None, "acceptedAt": None, "outcome": None})
        return tx, metadata

    def pending(self):
        r = self.receipt
        tx = directory(self.log / ("transaction-" + r["transactionId"]), private=True)
        meta = read(tx / "transaction.json", private=True)
        require(meta.get("format") == "small-guest-install-v1"
                and digest(tx / "transaction.json") == r["precontainmentManifestSha256"]
                and meta.get("previousReceipt", {}).get("activeCommit") == r["previousCommit"]
                and (meta.get("bridgeEnvDefault") is None or sha(meta["bridgeEnvDefault"], 64))
                and isinstance(meta.get("legacy"), bool) and set(meta.get("units", [])) <= UNITS
                and WORKER in meta["units"], "unknown_pending_transaction")
        self.db_paths(meta["databases"])
        require(r["roles"] == [{"databaseIndex": i, "role": DB_ROLES[n]} for i, n in enumerate(meta["databases"])], "receipt_roles_unverified")
        candidate = self.releases / r["candidateCommit"]
        require(self.manifest(candidate)["commit"] == r["candidateCommit"]
                and digest(candidate / "manifest.json") == meta["candidateManifest"], "pending_candidate_unverified")
        return tx, meta, candidate

    def install(self, archive, commit, checksum, inherited=False):
        self.target = commit
        self.receipt = self.read_receipt()
        if self.receipt and self.receipt["phase"] != "accepted":
            return self.recover()
        previous, legacy = self.active()
        self.old = self.manifest(previous)["commit"]
        require(not self.receipt or self.receipt["activeCommit"] == self.old, "current_receipt_mismatch")
        names = self.database_inventory()
        units = self.cohort()
        if self.old == commit:
            self.health(previous, names, units)
            return 0, "no_op", None
        require((previous / "src/rolloutAdmissionGate.ts").is_file(), "previous_release_too_old")
        if not inherited:
            archive_copy = self.stage(archive, commit, checksum, previous, names)
            self.handoff(archive_copy, commit, checksum)
            raise Refusal("handoff_failed")
        candidate = self.releases / commit
        require(self.manifest(candidate)["commit"] == commit and tag(self.manifest(candidate)) > tag(self.manifest(previous)),
                "staged_identity_unverified")
        provenance = read(self.releases / f".{commit}.staging-provenance.json")
        require(provenance.get("commit") == commit and provenance.get("archive_sha256") == checksum, "staging_provenance_unverified")
        self.env_default_digest = self.inspect_environment()
        self.prepare(candidate)
        self.install_recovery(candidate)
        identity = sys.stdin.buffer.read(128).decode().strip()
        require(re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", identity), "installation_identity_required")
        self.verify_provenance(previous, names, identity)
        del identity
        idle = self.idle(previous, names)
        if idle:
            return idle, "busy" if idle == 75 else "refused", "not_idle"
        if legacy:
            self.readable_prior_manifest(previous)
        if self.receipt is None:
            self.receipt = self.adopt_legacy_receipt(self.old)
        tx, meta = self.transaction(previous, legacy, names, units, checksum)
        try:
            idle = self.idle(previous, names, barrier=True)
            unchanged = self.database_inventory() == names and self.cohort() == units
        except Exception:
            idle, unchanged = 2, False
        if idle or not unchanged:
            self.publish(meta["previousReceipt"])
            shutil.rmtree(tx)
            return (75, "busy", "not_idle") if idle == 75 else (2, "refused", "idle_or_inventory_unverified")
        # This durable cohort marker is the authority to stop; absent means
        # recovery can reopen the untouched prior receipt without stopping a Run.
        dump(tx / "restart-cohort.json", units)
        self.down = time.monotonic()
        self.stop()
        self.contain(candidate, tx, names)
        self.advance("contained")
        self.run_db(previous, "checkpoint", names)
        self.contain(candidate, tx, names)
        self.clear_stale_sidecars(names)
        self.advance("backed_up", backupManifestSha256=self.backup(candidate, tx, names))
        for step in ("migrate", "reconcile", "validate"):
            self.run_db(candidate, step, names, *(["--reason", "guest_release"] if step == "reconcile" else []))
            self.contain(candidate, tx, names)
        self.activate(candidate, legacy, meta)
        self.advance("verifying")
        self.unfence(candidate, tx, names)
        self.start_units(units)
        self.probe(candidate)
        self.health(candidate, names, units)
        self.accept(commit, "deployed")
        self.cleanup(tx, commit, self.old)
        return 0, "installed", None

    def recover(self):
        self.recovering = True
        self.receipt = self.read_receipt()
        if self.receipt is None or self.receipt["phase"] == "accepted":
            notify_ready()
            return 0, "no_op", None
        self.old, self.target = self.receipt["previousCommit"], self.receipt["candidateCommit"]
        tx, meta, candidate = self.pending()
        names, units = meta["databases"], meta["units"]
        if os.path.lexists(tx / "restart-cohort.json"):
            self.recovery_tx = (candidate, tx, names)
        if not os.path.lexists(tx / "restart-cohort.json"):
            previous, legacy = self.active()
            require(legacy == meta["legacy"] and digest(previous / "manifest.json") == meta["previousManifest"],
                    "untouched_prior_unverified")
            observed = self.cohort_or_empty()
            if observed != units:
                self.start_units(units)
                self.health(previous, names, units)
            else:
                notify_ready()
            self.publish(meta["previousReceipt"])
        else:
            require(read(tx / "restart-cohort.json", private=True) == units, "restart_cohort_unverified")
            self.down = self.down or time.monotonic()
            self.stop()
            backup_hash = self.receipt["backupManifestSha256"]
            self.contain(candidate, tx, names, allow_holder=not backup_hash)
            if backup_hash:
                self.restore_databases(candidate, tx, names, backup_hash)
            previous = self.restore_layout(meta)
            require(digest(previous / "manifest.json") == meta["previousManifest"], "prior_manifest_changed")
            if backup_hash:
                self.restore_components(meta)
            self.unfence(candidate, tx, names)
            self.probe_previous(previous, meta)
            self.start_units(units)
            self.health(previous, names, units)
            self.accept(self.old, "rolled_back")
        # Rollback must never retire an older healthy retained tree. Only the
        # failed candidate is disposable; successful activation owns pruning.
        self.cleanup(tx, self.old, None)
        return 5, "rolled_back", None

    def cohort_or_empty(self):
        return sorted(u for u, s in self.units().items() if u in UNITS and s["ActiveState"] == "active")

    def cleanup(self, tx, current, previous):
        try:
            shutil.rmtree(directory(tx, private=True))
            for path in self.releases.iterdir():
                commit = path.name.removeprefix(".legacy-")
                if sha(commit) and commit not in {current, previous} and (previous or commit == self.target):
                    shutil.rmtree(directory(path))
                    (self.releases / f".{commit}.staging-provenance.json").unlink(missing_ok=True)
                    (self.releases / ".host-components-prepared" / f"{commit}.json").unlink(missing_ok=True)
            sync(self.releases)
            sync(self.log)
        except (OSError, RuntimeError):
            print("guest installer cleanup incomplete", file=sys.stderr)

    def run(self, args):
        inherited = os.environ.pop(HANDOFF, None)
        if args.action == "status":
            self.receipt = self.read_receipt()
            return 0, "status", None
        require(sha(args.commit) and sha(args.sha256, 64) if args.action == "install" else inherited is None,
                "invalid_install_request")
        if inherited is not None:
            require(args.action == "install" and Path(sys.argv[0]).resolve() == self.releases / args.commit / SCRIPT,
                    "invalid_handoff")
            self.start = float(os.environ.pop(HANDOFF + "_START"))
        if not self.acquire(int(inherited) if inherited is not None else None):
            return 3, "locked", "transaction_lock_busy"
        try:
            if args.action == "recover":
                return self.recover()
            return self.install(args.archive, args.commit, args.sha256, inherited is not None)
        except Exception as error:
            reason = str(error) if isinstance(error, Refusal) else type(error).__name__
            try:
                self.receipt = self.read_receipt()
                if self.receipt and self.receipt["phase"] != "accepted" and args.action == "install" and not self.recovering:
                    code, outcome, _ = self.recover()
                    return code, outcome, reason
                if self.receipt and self.receipt["phase"] != "accepted":
                    raise Refusal("recovery_failed")
            except Exception:
                # Recontain any failed rollback startup, but never undo visible acceptance.
                try:
                    state = self.read_receipt()
                    if self.recovery_tx and state and state["phase"] != "accepted":
                        self.stop()
                        self.contain(*self.recovery_tx)
                except Exception:
                    pass
                return 6, "restore_failed", reason
            if self.down is not None:
                return 6, "restore_failed", "terminal_receipt_durability_unverified"
            return 2, "refused", reason
        finally:
            if self.receipt is None or self.receipt["phase"] == "accepted":
                if self.stage_dir.is_dir():
                    try:
                        shutil.rmtree(directory(self.stage_dir, private=True))
                    except (OSError, RuntimeError):
                        print("guest installer staging cleanup incomplete", file=sys.stderr)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Refusal("invalid_arguments")


def main():
    parser = Parser(prog="agent-bridge-guest-install")
    commands = parser.add_subparsers(dest="action", required=True)
    install = commands.add_parser("install")
    install.add_argument("--archive", type=Path, required=True)
    install.add_argument("--commit", required=True)
    install.add_argument("--sha256", required=True)
    commands.add_parser("recover")
    commands.add_parser("status")
    installer = GuestInstaller()
    try:
        args = parser.parse_args()
        require(os.geteuid() == 0, "root_required")
        require(installer.path("/run/systemd/container").read_text().strip() == "systemd-nspawn", "ordinary_guest_required")
        if args.action != "status":
            unit = INSTALL if args.action == "install" else RECOVERY
            require(f"0::/system.slice/{unit}" in Path("/proc/self/cgroup").read_text().splitlines(),
                    "named_systemd_transaction_required")
        result = installer.run(args)
    except Exception as error:
        result = (2, "refused", str(error) if isinstance(error, Refusal) else type(error).__name__)
    code, outcome, reason = result
    active, legacy, phase = None, None, None
    try:
        r = installer.read_receipt()
        phase = r["phase"] if r else None
        root, legacy = installer.active()
        commit = installer.manifest(root)["commit"]
        if not r or (phase == "accepted" and r["activeCommit"] == commit):
            active = commit
    except Exception:
        pass
    print(json.dumps({"outcome": outcome, "from": installer.old, "to": installer.target, "phase": phase,
                      "reason": reason, "totalMs": round((time.monotonic() - installer.start) * 1000),
                      "downtimeMs": round((time.monotonic() - installer.down) * 1000) if installer.down else 0,
                      "activeCommit": active, "layout": "legacy" if legacy is True else "immutable" if legacy is False else None}))
    if installer.lock is not None:
        os.close(installer.lock)
    return code


if __name__ == "__main__":
    sys.exit(main())
