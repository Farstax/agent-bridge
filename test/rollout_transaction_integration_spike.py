"""Non-publishing integration spike. Run only via unshare -Ur, never host root."""
import multiprocessing as mp
import json
import hashlib
import shutil
import os
from pathlib import Path
import signal
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from support.rollout_transaction_fixture import FixtureOwner, OLD, NEW, ReceiptError, FixtureFailure
from rollout_transaction import validate, public_slot


def kill():
    os.kill(os.getpid(), signal.SIGKILL)


def run_and_crash(owner, point):
    owner.run(crash=lambda phase: kill() if phase == point else None)


def crash_inside_restore(owner):
    # Kill the *owning* process after the real descriptor helper disables the
    # parent; helper is inline, so it cannot survive the killed lock owner.
    original = os.fchmod
    parent = owner.databases[0].parent.stat()
    def fchmod(fd, mode):
        original(fd, mode)
        current = os.fstat(fd)
        if (current.st_dev, current.st_ino) == (parent.st_dev, parent.st_ino) and mode == (parent.st_mode & 0o7777 & ~0o222):
            kill()
    with patch("support.rollout_transaction_fixture.restore.os.fchmod", fchmod):
        owner.run()


def assert_isolated_namespace():
    mapping = Path("/proc/self/uid_map").read_text().split()
    if os.geteuid() != 0 or len(mapping) != 3 or mapping[0] != "0" or mapping[1] == "0" or mapping[2] != "1":
        raise RuntimeError("fixture requires unshare -Ur mapping only the caller's non-root UID")


class IntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert_isolated_namespace()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="ab-rollout-integration-", dir="/tmp")
        self.owner = FixtureOwner(Path(self.tmp.name))
        self.owner.seed()

    def tearDown(self):
        self.owner.cleanup()
        self.tmp.cleanup()

    def read(self):
        with self.owner.store() as store:
            return store.read()

    def assert_release(self, commit, modern):
        self.assertEqual(self.owner.active(), commit)
        for db in self.owner.databases:
            with sqlite3.connect(db) as connection:
                self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone(), ("ok",))
                self.assertEqual(connection.execute("SELECT value FROM work WHERE id=1").fetchone(), ("retained",))
                self.assertEqual("newer" in [r[1] for r in connection.execute("PRAGMA table_info(work)")], modern)

    def crash(self, point):
        process = mp.Process(target=run_and_crash, args=(self.owner, point))
        process.start(); process.join(5)
        self.assertEqual(process.exitcode, -signal.SIGKILL)

    def test_receipt_inventory_binds_ordered_physical_slots_not_distinct_roles(self):
        from uuid import uuid4
        receipt = {"version": 1, "transactionId": str(uuid4()), "phase": "draining",
                   "previousCommit": OLD, "candidateCommit": NEW,
                   "artifactSha256": self.owner.archive_digest, "roles": [public_slot(r) for r in self.owner.inventory()],
                   "precontainmentManifestSha256": "0"*64,
                   "backupManifestSha256": None, "activeCommit": None, "acceptedAt": None, "outcome": None}
        self.assertEqual(validate(receipt), receipt)
        for roles in (list(reversed(receipt["roles"])),
                      [receipt["roles"][0], {**receipt["roles"][1], "databaseIndex": 0}]):
            with self.assertRaises(ReceiptError): validate({**receipt, "roles": roles})

    def test_public_receipt_exposes_only_opaque_slots_and_digest(self):
        self.crash("migrated")
        with self.owner.store() as store:
            receipt = store.read()
            self.assertEqual([set(role) for role in receipt["roles"]],
                             [{"databaseIndex", "role"}, {"databaseIndex", "role"}])
            self.assertIn("precontainmentManifestSha256", receipt)
            manifest = store.private_manifest()
            self.assertEqual([slot["path"] for slot in manifest["roles"]], list(map(str, self.owner.databases)))
            self.assertEqual(manifest["units"], self.owner.units)
            private = store.private_directory / (receipt["transactionId"] + ".json")
            self.assertEqual(private.stat().st_mode & 0o7777, 0o600)
            self.assertEqual(private.parent.stat().st_mode & 0o7777, 0o700)
            self.assertEqual(store.path.stat().st_mode & 0o7777, 0o644)
            self.assertEqual(hashlib.sha256(private.read_bytes()).hexdigest(), receipt["precontainmentManifestSha256"])
            self.assertNotIn(str(self.owner.root), store.path.read_text())
            self.assertNotIn(self.owner.units[0], store.path.read_text())

    def test_private_manifest_required_before_first_public_receipt(self):
        # Real private write may fail before its durability barrier. No public
        # gate or containment can be published by this invocation.
        with patch("rollout_transaction.fsync_directory", side_effect=OSError("private sync failed")):
            with patch.object(self.owner.service, "contain", side_effect=AssertionError("unexpected containment")):
                with self.assertRaisesRegex(OSError, "private sync failed"):
                    self.owner.run()
        self.assertIsNone(self.read())
        self.assertTrue(self.owner.service.marker.exists())
        self.assert_release(OLD, False)

    def test_missing_corrupt_or_mismatched_private_manifest_refuses_before_effect(self):
        self.crash("migrated")
        receipt = self.read()
        with self.owner.store() as store:
            private = store.private_directory / (receipt["transactionId"] + ".json")
            public = store.path
        original, original_public = private.read_bytes(), public.read_bytes()
        for defect in ("missing", "corrupt", "world-readable", "different-transaction", "different-unit", "different-path"):
            with self.subTest(defect=defect):
                private.write_bytes(original); private.chmod(0o600); public.write_bytes(original_public)
                if defect == "missing": private.unlink()
                elif defect == "corrupt": private.write_bytes(b"{}")
                elif defect == "world-readable": private.chmod(0o644)
                else:
                    # Digest matches these private bytes but exact transaction
                    # or fixed-profile authority does not. Simulates a mixed
                    # owner record, not an unprivileged writer modifying root files.
                    data = json.loads(original)
                    if defect == "different-transaction": data["transactionId"] = "00000000-0000-0000-0000-000000000000"
                    elif defect == "different-unit": data["units"] = ["other.service"]
                    else: data["roles"][0]["path"] = str(self.owner.root / "other.sqlite")
                    private.write_text(json.dumps(data))
                    value = json.loads(original_public)
                    value["precontainmentManifestSha256"] = hashlib.sha256(private.read_bytes()).hexdigest()
                    public.write_text(json.dumps(value))
                with patch.object(self.owner.service, "contain", side_effect=AssertionError("unexpected containment")):
                    with self.assertRaises(ReceiptError): self.owner.run()
                self.assert_release(OLD, True)
                self.assertEqual(self.read()["phase"], "switching")
        private.write_bytes(original); private.chmod(0o600); public.write_bytes(original_public)
        self.assertEqual(self.owner.run(), "recovered")
        self.assert_release(OLD, False)

    def test_deploy_and_same_commit_noop(self):
        self.assertEqual(self.owner.run(), "deployed")
        self.assert_release(NEW, True)
        receipt = self.read()
        self.assertEqual(receipt["phase"], "accepted")
        self.assertEqual(receipt["activeCommit"], NEW)
        self.assertEqual([r["role"] for r in receipt["roles"]], ["interactive", "interactive"])
        self.assertEqual([r["databaseIndex"] for r in receipt["roles"]], [0, 1])
        self.assertEqual(self.owner.run(), "no_op")
        self.assertEqual(self.read(), receipt)
        self.assert_release(NEW, True)
        self.assertTrue((self.owner.releases / OLD).is_dir())

    def test_corrupt_archive_and_disk_refuse_before_receipt(self):
        with patch("support.rollout_transaction_fixture.shutil.disk_usage", return_value=(1, 1, 0)):
            with self.assertRaises(FixtureFailure): self.owner.run()
        self.assertIsNone(self.read())
        self.owner.archive.write_bytes(b"corrupt")
        with self.assertRaises(RuntimeError): self.owner.run()
        self.assertIsNone(self.read())
        self.assert_release(OLD, False)
        self.assertTrue(self.owner.service.marker.exists())

    def test_busy_holder_defers_without_db_or_pointer_mutation(self):
        self.owner.service.hold(self.owner.databases[0])
        before = self.owner.databases[0].read_bytes()
        self.assertEqual(self.owner.run(), "deferred_busy")
        self.assertEqual(self.owner.active(), OLD)
        self.assertEqual(self.owner.databases[0].read_bytes(), before)
        self.assertEqual(self.read()["outcome"], "rolled_back")
        self.assertIsNone(self.read()["backupManifestSha256"])
        self.assertTrue(self.owner.service.holder.is_alive())
        self.owner.service.release_holder()
        self.assert_release(OLD, False)

    def test_migration_failure_restores_all_physical_slots(self):
        self.owner.fail_migration = True
        self.assertEqual(self.owner.run(), "rolled_back")
        self.assert_release(OLD, False)
        self.assertEqual(self.read()["outcome"], "rolled_back")

    def test_postflip_unhealthy_candidate_restores_old(self):
        self.owner.service.unhealthy.add(NEW)
        self.assertEqual(self.owner.run(), "rolled_back")
        self.assert_release(OLD, False)
        self.assertEqual(self.read()["activeCommit"], OLD)

    def test_owner_sigkill_inside_descriptor_restore_recovers_parent_mode_and_cohort(self):
        self.crash("migrated")
        process = mp.Process(target=crash_inside_restore, args=(self.owner,))
        process.start(); process.join(5)
        self.assertEqual(process.exitcode, -signal.SIGKILL)
        self.assertEqual(self.owner.databases[0].parent.stat().st_mode & 0o7777, 0o500)
        self.assertEqual(self.read()["phase"], "switching")
        self.assertFalse(self.owner.service.marker.exists())
        self.assertEqual(self.owner.run(), "recovered")
        self.assertEqual(self.owner.databases[0].parent.stat().st_mode & 0o7777, 0o700)
        self.assert_release(OLD, False)

    def test_rollback_health_failure_retains_closed_receipt(self):
        self.owner.service.unhealthy.update((OLD, NEW))
        with self.assertRaises(FixtureFailure): self.owner.run()
        self.assertNotEqual(self.read()["phase"], "accepted")
        self.assertFalse(self.owner.service.marker.exists())
        self.assert_release(OLD, False)
        self.owner.service.unhealthy.clear()
        self.assertEqual(self.owner.run(), "recovered")
        self.assertEqual(self.read()["activeCommit"], OLD)

    def test_owner_sigkill_after_mutation_recovers_before_staging(self):
        self.crash("migrated")
        self.assertEqual(self.read()["phase"], "switching")
        self.assertEqual(self.owner.active(), OLD)
        self.assert_release(OLD, True)
        # A fresh invocation must recover existing receipt before considering the next artifact.
        self.owner.archive.unlink()
        self.assertEqual(self.owner.run(), "recovered")
        self.assert_release(OLD, False)
        self.assertEqual(self.read()["activeCommit"], OLD)

    def test_owner_sigkill_after_pointer_flip_recovers(self):
        self.crash("flipped")
        self.assertEqual(self.read()["phase"], "switching")
        self.assert_release(NEW, True)
        self.assertEqual(self.owner.run(), "recovered")
        self.assert_release(OLD, False)

    def test_owner_sigkill_after_accept_never_restores_new_work(self):
        self.crash("accepted")
        receipt = self.read()
        self.assertEqual(receipt["phase"], "accepted")
        with sqlite3.connect(self.owner.databases[0]) as connection:
            connection.execute("INSERT INTO work(id,value) VALUES(2,'after accepted')")
        # Accepted is terminal: retention may remove private recovery evidence;
        # absence cannot trigger a restore or invalidate the accepted state.
        with self.owner.store() as store:
            (store.private_directory / (receipt["transactionId"] + ".json")).unlink()
        shutil.rmtree(self.owner.backup_dir(receipt))
        self.assertEqual(self.owner.run(), "no_op")
        self.assertEqual(self.read(), receipt)
        with sqlite3.connect(self.owner.databases[0]) as connection:
            self.assertEqual(connection.execute("SELECT value FROM work WHERE id=2").fetchone(), ("after accepted",))

    def test_corrupt_second_backup_refuses_before_first_restore(self):
        self.crash("migrated")
        receipt = self.read()
        backup = self.owner.backup_dir(receipt) / "02-autonomy.sqlite"
        with backup.open("ab") as stream: stream.write(b"tampered")
        with self.assertRaises(RuntimeError): self.owner.run()
        self.assert_release(OLD, True)
        self.assertFalse(self.owner.service.marker.exists())
        self.assertNotEqual(self.read()["phase"], "accepted")

    def test_second_legacy_lock_contention_has_no_new_effect(self):
        import fcntl
        with self.owner.locks[1].open("w") as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError): self.owner.run()
            # Partial acquisition released the first existing lock even while
            # the second is still held by the other owner.
            with self.owner.locks[0].open("r+") as first:
                fcntl.flock(first, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.assertIsNone(self.read())
        self.assertFalse((self.owner.releases / NEW).exists())
        self.assertTrue(self.owner.service.marker.exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
