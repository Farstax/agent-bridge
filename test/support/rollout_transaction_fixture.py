"""Test-only transaction proof using real release/restore helpers.

Not an installation candidate: no systemctl, production profile parser, network,
credentials or provider probe. Only a caller-owned temporary namespace fixture.
"""
from __future__ import annotations

from argparse import Namespace
import hashlib
import importlib.util
import json
import multiprocessing as mp
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import sys
import tarfile

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))
from rollout_transaction import ReceiptStore, ReceiptError, recover_parent_mode, fsync_directory


def load(name):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


stage = load("release-stage")
activation = load("release-activate")
restore = load("rollout-restore")
OLD, NEW = "a" * 40, "b" * 40


class FixtureFailure(RuntimeError):
    pass


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def sync_file(path):
    with path.open("rb") as stream:
        os.fsync(stream.fileno())


def create_artifact(root, commit):
    """Tiny synthetic archive with strict runtime-contract members, no components."""
    source = root / ("build-" + commit)
    source.mkdir()
    files = {
        "package-lock.json": "{}\n",
        "scripts/rollout-db.ts": "// synthetic fixture only\n",
        "scripts/rollout-db-impl.ts": "// synthetic fixture only\n",
    }
    for path, body in files.items():
        target = source / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(body)
    manifest = {
        "schema_version": 1, "commit": commit, "tree": commit, "build_strategy": "compiled",
        "host_components": [], "package_lock_sha256": digest(source / "package-lock.json"),
        "files": [{"path": path, "size": (source / path).stat().st_size,
                   "sha256": digest(source / path)} for path in files],
    }
    (source / "manifest.json").write_text(json.dumps(manifest))
    archive = root / ("agent-bridge-" + commit + ".tar.gz")
    with tarfile.open(archive, "w:gz") as bundle:
        for path in sorted(source.rglob("*")):
            if path.is_file():
                bundle.add(path, arcname=path.relative_to(source))
    shutil.rmtree(source)
    return archive


def held_transaction(db, ready, release):
    with sqlite3.connect(db) as connection:
        connection.execute("BEGIN IMMEDIATE")
        ready.set()
        if not release.wait(5):
            raise FixtureFailure("fixture holder timed out")


class FakeServices:
    """Explicit fixture for systemctl/readiness; holder is a real SQLite process."""
    def __init__(self, root):
        self.marker = root / "services-running"
        self.unhealthy = set()
        self.holder = None
        self.release = None

    def hold(self, db):
        ready, self.release = mp.Event(), mp.Event()
        self.holder = mp.Process(target=held_transaction, args=(db, ready, self.release))
        self.holder.start()
        if not ready.wait(2):
            raise FixtureFailure("fixture holder failed to start")

    def release_holder(self):
        if self.holder:
            self.release.set()
            self.holder.join(2)
            if self.holder.is_alive():
                self.holder.kill(); self.holder.join(2)
            self.holder = None

    def contain(self):
        # A still-admitted owner is not killed or silently cancelled.
        if self.holder and self.holder.is_alive():
            self.holder.join(0.05)
            if self.holder.is_alive():
                return False
        self.stop()
        return True

    def stop(self):
        self.marker.unlink(missing_ok=True)

    def start(self):
        self.marker.touch()

    def healthy(self, owner, expected):
        if not self.marker.exists() or expected in self.unhealthy or owner.active() != expected:
            return False
        for db in owner.databases:
            with sqlite3.connect(db, timeout=0.2) as connection:
                if connection.execute("PRAGMA integrity_check").fetchone() != ("ok",):
                    return False
                modern = "newer" in [r[1] for r in connection.execute("PRAGMA table_info(work)")]
                if modern != (expected == NEW):
                    return False
        return True


class FixtureOwner:
    """Fixed protected-shaped profile, two physical slots sharing logical role."""

    def __init__(self, root):
        mapping = Path("/proc/self/uid_map").read_text().split()
        if (os.geteuid() != 0 or len(mapping) != 3 or mapping[0] != "0" or
                mapping[1] == "0" or mapping[2] != "1" or root.parent != Path("/tmp") or
                not root.name.startswith("ab-rollout-integration-") or root.resolve() != root or
                not root.is_dir() or root.stat().st_uid != 0 or root.stat().st_mode & 0o077):
            raise FixtureFailure("not an isolated caller-owned fixture namespace")
        if (not stage.production_mode() or not activation.production_mode()
                or os.environ.get("AGENT_BRIDGE_RESTORE_TEST_MODE")
                or os.environ.get("AGENT_BRIDGE_ROLLOUT_TEST_ROOT")):
            raise FixtureFailure("fixture requires strict helper validation, never test escape")
        self.root = root
        self.parent = root / "etc/agent-bridge"
        # Existing production lock spellings and ordering, rooted only under fixture.
        self.locks = tuple(root / "run/lock" / name for name in
                           ("agent-bridge-deploy.lock", "agent-bridge-rollout.lock"))
        self.releases = root / "opt/agent-bridge/releases"
        self.current = self.releases / "current"
        self.databases = tuple(root / "var/lib/agent-bridge" / name for name in
                               ("interactive.sqlite", "autonomy.sqlite"))
        self.units = ["agent-bridge-bot.service", "agent-bridge-outward-capacity.service",
                      "agent-bridge-control-plane-agent.service"]
        self.backups = root / "var/lib/agent-bridge-backups"
        self.service = FakeServices(root)
        self.fail_migration = False

    def seed(self):
        for directory in (self.parent, self.locks[0].parent, self.releases,
                          self.databases[0].parent, self.backups):
            directory.mkdir(parents=True, mode=0o700, exist_ok=True)
        for db in self.databases:
            with sqlite3.connect(db) as connection:
                connection.execute("PRAGMA journal_mode=WAL")
                connection.execute("CREATE TABLE work(id INTEGER PRIMARY KEY, value TEXT)")
                connection.execute("INSERT INTO work VALUES(1,'retained')")
            connection.close()
            db.chmod(0o600)
        old = create_artifact(self.root, OLD)
        self.archive = create_artifact(self.root, NEW)
        self.archive_digest = digest(self.archive)
        stage.stage(old, self.releases, OLD, digest(old), old.stat().st_size)
        activation.prepare_release_host_components(self.releases, self.releases / OLD, OLD, self.current)
        activation.activate(self.releases, self.current, OLD)
        self.service.start()

    def cleanup(self):
        self.service.release_holder()
        # Stage makes test artifact immutable. Only make our own fixture removable.
        for tree in self.releases.iterdir():
            if tree.is_dir() and not tree.is_symlink():
                for current, dirs, files in os.walk(tree):
                    Path(current).chmod(0o700)
                    for name in files:
                        path = Path(current) / name
                        if not path.is_symlink(): path.chmod(0o600)

    def store(self):
        return ReceiptStore(self.parent, self.locks)

    def active(self):
        return activation.current_target(self.current, self.releases)

    def inventory(self):
        result = []
        for index, db in enumerate(self.databases):
            info, parent = db.lstat(), db.parent.lstat()
            if not stat.S_ISREG(info.st_mode) or not stat.S_ISDIR(parent.st_mode):
                raise FixtureFailure("unsafe fixture database inventory")
            result.append({"databaseIndex": index, "role": "interactive", "path": str(db),
                           "databaseUid": info.st_uid, "databaseGid": info.st_gid,
                           "mode": stat.S_IMODE(info.st_mode), "parentDevice": parent.st_dev,
                           "parentInode": parent.st_ino, "parentMode": stat.S_IMODE(parent.st_mode),
                           "parentUid": parent.st_uid, "parentGid": parent.st_gid})
        return result

    def private_inventory(self, store):
        manifest = store.private_manifest()
        if manifest["units"] != self.units or len(manifest["roles"]) != len(self.databases):
            raise ReceiptError("private inventory differs from fixed profile")
        for index, (db, role) in enumerate(zip(self.databases, manifest["roles"], strict=True)):
            if role["databaseIndex"] != index or role["role"] != "interactive" or role["path"] != str(db):
                raise ReceiptError("physical inventory differs from fixed profile")
            info, parent = db.lstat(), db.parent.lstat()
            if (not stat.S_ISREG(info.st_mode) or not stat.S_ISDIR(parent.st_mode)
                    or (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) !=
                       (role["databaseUid"], role["databaseGid"], role["mode"])
                    or (parent.st_dev, parent.st_ino, parent.st_uid, parent.st_gid) !=
                       (role["parentDevice"], role["parentInode"], role["parentUid"], role["parentGid"])
                    or stat.S_IMODE(parent.st_mode) not in (role["parentMode"], role["parentMode"] & ~0o222)):
                raise ReceiptError("physical owner or metadata changed")
        return manifest["roles"]

    def backup_dir(self, receipt):
        return self.backups / receipt["transactionId"]

    def checkpoint(self):
        for db in self.databases:
            connection = sqlite3.connect(db, timeout=0)
            try:
                connection.execute("BEGIN IMMEDIATE"); connection.rollback()
                if connection.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] != 0:
                    raise FixtureFailure("live WAL holder")
            finally:
                connection.close()
            for suffix in ("-wal", "-shm"):
                if Path(str(db) + suffix).exists():
                    raise FixtureFailure("live database sidecar after containment")

    def backup(self, receipt):
        # Match existing byte-exact manifest contract after real SQLite checkpoint,
        # rather than falsely equating SQLite backup API bytes with source bytes.
        directory = self.backup_dir(receipt)
        directory.mkdir(mode=0o700)
        manifest = directory / "backup-manifest.tsv"
        rows = ["\t".join(restore.MANIFEST_COLUMNS)]
        for index, db in enumerate(self.databases):
            info, parent = db.stat(), db.parent.stat()
            target = directory / f"{index + 1:02d}-{db.name}"
            source_hash = digest(db)
            shutil.copy2(db, target, follow_symlinks=False)
            sync_file(target)
            rows.append("\t".join(map(str, (index, db, target, info.st_uid, info.st_gid,
                        format(stat.S_IMODE(info.st_mode), "o"), info.st_size, source_hash,
                        digest(target), parent.st_dev, parent.st_ino, parent.st_uid, parent.st_gid,
                        format(stat.S_IMODE(parent.st_mode), "o")))))
        manifest.write_text("\n".join(rows) + "\n")
        manifest.chmod(0o600)
        sync_file(manifest); fsync_directory(directory); fsync_directory(self.backups)
        restore.validate_backup_set(str(manifest), str(directory), list(map(str, self.databases)))
        return digest(manifest)

    def restore_backup(self, receipt):
        directory = self.backup_dir(receipt)
        manifest = directory / "backup-manifest.tsv"
        if digest(manifest) != receipt["backupManifestSha256"]:
            raise FixtureFailure("backup manifest digest mismatch")
        validated = restore.validate_backup_set(str(manifest), str(directory), list(map(str, self.databases)))
        for line in validated.splitlines()[1:]:
            row = dict(zip(restore.MANIFEST_COLUMNS, line.split("\t")))
            numeric = ("uid", "gid", "size", "parent_device", "parent_inode", "parent_uid", "parent_gid")
            args = Namespace(**{key: int(row[key]) for key in numeric},
                             source=row["source"], backup=row["backup"], mode=row["mode"],
                             parent_mode=row["parent_mode"], sha256=row["source_sha256"])
            # Actual descriptor restore; in-process under both locks so no helper
            # subprocess can outlive the owner's lock after SIGKILL.
            restore.restore(args)
            for suffix in ("-wal", "-shm"):
                Path(row["source"] + suffix).unlink(missing_ok=True)
            fsync_directory(Path(row["source"]).parent)

    def migrate(self):
        # Fixture schema change, not OSS release migration implementation.
        for db in self.databases:
            connection = sqlite3.connect(db)
            try:
                with connection: connection.execute("ALTER TABLE work ADD COLUMN newer TEXT")
            finally:
                connection.close()
            if self.fail_migration:
                raise FixtureFailure("injected fixture migration failure")

    def rollback(self, store):
        receipt = store.read()
        previous = receipt["previousCommit"]
        roles = self.private_inventory(store)
        if not self.service.contain():
            raise FixtureFailure("cannot contain fixture holders for recovery")
        for db, role in zip(self.databases, roles, strict=True):
            recover_parent_mode(db.parent, role)
        if store.recovery() == "restore_backups":
            self.restore_backup(receipt)
        if self.active() != previous:
            activation.activate(self.releases, self.current, previous)
        self.service.start()
        if not self.service.healthy(self, previous):
            self.service.stop()
            raise FixtureFailure("rollback verification failed")
        store.accept(previous, rolled_back=True)

    def run(self, crash=lambda _point: None):
        with self.store() as store:
            if store.recovery():
                self.rollback(store)
                return "recovered"
            previous = self.active()
            if previous not in (OLD, NEW):
                raise FixtureFailure("unexpected fixture pointer")
            old = store.read()
            if old and old["activeCommit"] != previous:
                raise ReceiptError("receipt and actual pointer disagree")
            # Tiny fixture reserve, not production sizing evidence.
            need = self.archive.stat().st_size * 4 + sum(p.stat().st_size for p in self.databases) + 1024 * 1024
            if shutil.disk_usage(self.releases)[2] < need:
                raise FixtureFailure("fixture reserve unavailable")
            stage.stage(self.archive, self.releases, NEW, self.archive_digest, self.archive.stat().st_size)
            activation.prepare_release_host_components(self.releases, self.releases / NEW, NEW, self.current)
            if previous == NEW:
                if not self.service.healthy(self, NEW):
                    raise FixtureFailure("same-target health failed")
                return "no_op"
            store.begin(previous, NEW, self.archive_digest, self.inventory(), self.units)
            self.private_inventory(store)
            if not self.service.contain():
                # No offline mutation was attempted. Preserve admitted holder.
                if not self.service.healthy(self, previous):
                    raise FixtureFailure("busy prior runtime health failed")
                store.accept(previous, rolled_back=True)
                return "deferred_busy"
            try:
                self.checkpoint()
                store.advance("contained")
                manifest = self.backup(store.read())
                store.advance("backed_up", manifest)
                store.advance("switching")  # before first migration or pointer write
                self.migrate()
                crash("migrated")
                activation.activate(self.releases, self.current, NEW)
                crash("flipped")
                store.advance("verifying")
                self.service.start()
                if not self.service.healthy(self, NEW):
                    raise FixtureFailure("candidate verification failed")
            except Exception:
                self.rollback(store)
                return "rolled_back"
            store.accept(NEW)
            crash("accepted")
            return "deployed"
