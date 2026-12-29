#!/usr/bin/python3
"""Private offline SQLite containment and restore primitives for rollout-agent-bridge."""

from __future__ import annotations

import argparse
from contextlib import ExitStack
import ctypes
import errno
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import secrets
import signal
import stat
import subprocess
import sys
import time
from typing import NoReturn


MANIFEST_COLUMNS = "index source backup uid gid mode size source_sha256 backup_sha256 parent_device parent_inode parent_uid parent_gid parent_mode".split()
# A private TSV records only the fixed database inventory and numeric/hash
# evidence, not database bytes. Bound the managed receipt snapshot in RAM.
MAX_MANAGED_BACKUP_MANIFEST_BYTES = 1024 * 1024


def fail(message: str) -> NoReturn:
    raise RuntimeError(message)


def digest_fd(fd: int) -> tuple[int, str]:
    os.lseek(fd, 0, os.SEEK_SET)
    digest = hashlib.sha256()
    size = 0
    while chunk := os.read(fd, 1024 * 1024):
        digest.update(chunk)
        size += len(chunk)
    return size, digest.hexdigest()


def same_inode(left: os.stat_result, right: os.stat_result) -> bool:
    return left.st_dev == right.st_dev and left.st_ino == right.st_ino


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", required=True)
    parser.add_argument("--backup", required=True)
    parser.add_argument("--uid", required=True, type=int)
    parser.add_argument("--gid", required=True, type=int)
    parser.add_argument("--mode", required=True)
    parser.add_argument("--size", required=True, type=int)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--parent-device", required=True, type=int)
    parser.add_argument("--parent-inode", required=True, type=int)
    parser.add_argument("--parent-uid", required=True, type=int)
    parser.add_argument("--parent-gid", required=True, type=int)
    parser.add_argument("--parent-mode", required=True)
    return parser.parse_args()


def verify_parent(info: os.stat_result, args: argparse.Namespace, parent_mode: int, *, allow_write_disabled: bool = False) -> None:
    if info.st_dev != args.parent_device or info.st_ino != args.parent_inode:
        fail("parent directory identity mismatch")
    allowed_modes = (parent_mode, parent_mode & ~0o222) if allow_write_disabled else (parent_mode,)
    if info.st_uid != args.parent_uid or info.st_gid != args.parent_gid or stat.S_IMODE(info.st_mode) not in allowed_modes:
        fail("parent directory metadata mismatch")


def verify_backup_content(fd: int, args: argparse.Namespace) -> None:
    size, digest = digest_fd(fd)
    if size != args.size or digest != args.sha256:
        fail("backup size or SHA-256 mismatch")


def canonical(path: str) -> bool:
    return os.path.isabs(path) and os.path.realpath(path) == path


def validation_owner(paths: list[str]) -> int:
    """Production is root-only; read-only validation may run in the existing isolated fixture."""
    uid = os.geteuid()
    test_root = os.environ.get("AGENT_BRIDGE_ROLLOUT_TEST_ROOT")
    if uid == 0:
        if test_root:
            fail("rollout test root is forbidden during root execution")
        return 0
    if not test_root or not test_root.startswith("/tmp/") or not canonical(test_root) or not os.path.isdir(test_root):
        fail("backup-set validation requires the trusted rollout owner")
    if any(os.path.commonpath((test_root, path)) != test_root for path in paths):
        fail("backup-set test paths must remain inside the canonical fixture root")
    return uid


def validate_backup_set(manifest: str, backup_dir: str, databases: list[str],
                        *, recover_parent_modes_with_manifest_sha256: str | None = None) -> str:
    """Validate every exact manifest row before any contained restore starts.

    The private managed recovery caller alone may supply its authenticated
    interrupted-restore manifest digest, after holding the transaction locks
    and containing all writers. This authorizes only reversal of restore()'s
    exact temporary write-disable mode, not arbitrary mode repair. It is
    deliberately unavailable through the legacy validation CLI.
    """
    recovering = recover_parent_modes_with_manifest_sha256 is not None
    if not databases or len(set(databases)) != len(databases) or not all(canonical(path) for path in [manifest, backup_dir, *databases]):
        fail("invalid canonical backup-set inventory")
    uid = validation_owner([manifest, backup_dir, *databases])
    for directory in (backup_dir, os.path.dirname(manifest)):
        info = os.lstat(directory)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid or info.st_mode & 0o077:
            fail("backup-set evidence directory is unsafe")
    with ExitStack() as retained, os.fdopen(os.open(manifest, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC), "r", encoding="utf-8") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_mode & 0o077 or info.st_nlink != 1:
            fail("backup-set manifest is unsafe")
        if recovering:
            # Parse exactly the bytes bound by the receipt, not a second
            # open or a differently normalized representation.
            raw_manifest = stream.buffer.read(MAX_MANAGED_BACKUP_MANIFEST_BYTES + 1)
            if len(raw_manifest) > MAX_MANAGED_BACKUP_MANIFEST_BYTES:
                fail("backup manifest too large")
            if hashlib.sha256(raw_manifest).hexdigest() != recover_parent_modes_with_manifest_sha256:
                fail("backup manifest SHA-256 mismatch")
            stream = retained.enter_context(io.StringIO(raw_manifest.decode("utf-8"), newline=None))
        parents = {}
        if stream.readline().rstrip("\n").split("\t") != MANIFEST_COLUMNS:
            fail("invalid backup manifest header")
        rows = ["\t".join(MANIFEST_COLUMNS)]
        for index, source in enumerate(databases):
            fields = stream.readline().rstrip("\n").split("\t")
            if len(fields) != len(MANIFEST_COLUMNS):
                fail("incomplete backup manifest")
            row = dict(zip(MANIFEST_COLUMNS, fields))
            backup = os.path.join(backup_dir, f"{index + 1:02d}-{os.path.basename(source)}")
            if row["index"] != str(index) or row["source"] != source or row["backup"] != backup or not canonical(backup):
                fail("backup manifest inventory mismatch")
            numeric = ("uid", "gid", "size", "parent_device", "parent_inode", "parent_uid", "parent_gid")
            if any(not re.fullmatch(r"[0-9]+", row[key]) for key in numeric):
                fail("invalid backup manifest numeric metadata")
            if any(not re.fullmatch(r"[0-7]{1,4}", row[key]) for key in ("mode", "parent_mode")):
                fail("invalid backup manifest mode")
            if not re.fullmatch(r"[0-9a-f]{64}", row["source_sha256"]) or row["source_sha256"] != row["backup_sha256"]:
                fail("invalid backup manifest digest")
            args = argparse.Namespace(**{key: int(row[key]) for key in numeric}, sha256=row["source_sha256"])
            parent = os.path.dirname(source)
            directory_fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            try:
                parent_mode = int(row["parent_mode"], 8)
                verify_parent(os.fstat(directory_fd), args, parent_mode, allow_write_disabled=recovering)
                if recovering:
                    identity = (args.parent_device, args.parent_inode, args.parent_uid, args.parent_gid, parent_mode)
                    # Distinct canonical paths referring to the same inode
                    # are an ambiguous inventory, not independent repairs.
                    if any(entry[3][:2] == identity[:2] for path, entry in parents.items() if path != parent):
                        fail("ambiguous backup manifest parent identity")
                    if parent in parents:
                        if parents[parent][3] != identity:
                            fail("conflicting backup manifest parent metadata")
                    else:
                        checked_fd = os.dup(directory_fd)
                        retained.callback(os.close, checked_fd)
                        parents[parent] = (checked_fd, args, parent_mode, identity)
                if not stat.S_ISREG(os.stat(os.path.basename(source), dir_fd=directory_fd, follow_symlinks=False).st_mode):
                    fail("restore source must be a regular file")
                fd = os.open(backup, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
                try:
                    backup_stat = os.fstat(fd)
                    if (not stat.S_ISREG(backup_stat.st_mode) or (recovering and backup_stat.st_nlink != 1)
                            or backup_stat.st_uid != args.uid or backup_stat.st_gid != args.gid
                            or stat.S_IMODE(backup_stat.st_mode) != int(row["mode"], 8)):
                        fail("backup metadata mismatch")
                    verify_backup_content(fd, args)
                finally:
                    os.close(fd)
            finally:
                os.close(directory_fd)
            rows.append("\t".join(fields))
        if stream.readline():
            fail("backup manifest has extra rows")
        if recovering:
            def recheck(parent, fd, args, parent_mode, *, allow_write_disabled=True):
                info = os.fstat(fd)
                verify_parent(info, args, parent_mode, allow_write_disabled=allow_write_disabled)
                named = os.lstat(parent)
                if not canonical(parent) or not same_inode(named, info):
                    fail("parent directory identity mismatch")
                verify_parent(named, args, parent_mode, allow_write_disabled=allow_write_disabled)
                return info

            # Every expected row and backup has now been verified. Recheck
            # every retained directory identity before the first mode write.
            for parent, (fd, args, parent_mode, _) in parents.items():
                recheck(parent, fd, args, parent_mode)
            for parent, (fd, args, parent_mode, _) in parents.items():
                if stat.S_IMODE(recheck(parent, fd, args, parent_mode).st_mode) != parent_mode:
                    os.fchmod(fd, parent_mode)
                recheck(parent, fd, args, parent_mode, allow_write_disabled=False)
                # Even an already-restored mode may be from an interrupted
                # prior normalization without a successful durability barrier.
                os.fsync(fd)
                recheck(parent, fd, args, parent_mode, allow_write_disabled=False)
        return "\n".join(rows)


def test_value(name: str, test_mode: bool) -> str | None:
    value = os.environ.get(name)
    if value and not test_mode:
        fail(f"{name} is forbidden outside restore test mode")
    return value


def attempt_substitution_as_user(
    directory_fd: int,
    temporary_name: str,
    target: str,
    uid: int,
    gid: int,
) -> None:
    pid = os.fork()
    if pid == 0:
        try:
            os.setgroups([])
            os.setgid(gid)
            os.setuid(uid)
            os.unlink(temporary_name, dir_fd=directory_fd)
            os.symlink(target, temporary_name, dir_fd=directory_fd)
        except PermissionError:
            os._exit(77)
        except OSError:
            os._exit(78)
        os._exit(0)
    _, status = os.waitpid(pid, 0)
    result = os.waitstatus_to_exitcode(status)
    if result == 0:
        fail("runtime-user substitution unexpectedly succeeded")
    if result != 77:
        fail(f"runtime-user substitution probe failed unexpectedly: {result}")


def restore(args: argparse.Namespace) -> None:
    source = os.path.abspath(args.source)
    backup = os.path.abspath(args.backup)
    source_dir, source_name = os.path.split(source)
    if not source_name or source != args.source or backup != args.backup:
        fail("source and backup must be canonical absolute paths")
    if len(args.sha256) != 64 or any(character not in "0123456789abcdef" for character in args.sha256):
        fail("invalid expected SHA-256")
    mode = int(args.mode, 8)
    parent_mode = int(args.parent_mode, 8)
    if mode < 0 or mode > 0o7777:
        fail("invalid expected mode")
    if parent_mode < 0 or parent_mode > 0o7777:
        fail("invalid expected parent mode")

    test_mode = os.environ.get("AGENT_BRIDGE_RESTORE_TEST_MODE") == "1"
    if os.geteuid() != 0:
        fail("restore helper must run as root")
    if test_mode and not source.startswith("/tmp/"):
        fail("restore test mode is restricted to /tmp")
    try:
        parent_path_stat = os.lstat(source_dir)
    except OSError as error:
        fail(f"cannot inspect source parent: {error}")
    if stat.S_ISLNK(parent_path_stat.st_mode):
        fail("source parent must not be a symlink")

    try:
        directory_fd = os.open(
            source_dir,
            os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
        )
    except OSError as error:
        fail(f"cannot open source parent without following symlinks: {error}")
    backup_fd = -1
    source_fd = -1
    temporary_fd = -1
    temporary_name = ""
    directory_mode_changed = False
    directory_restore_error: RuntimeError | None = None
    try:
        verify_parent(os.fstat(directory_fd), args, parent_mode)
        backup_fd = os.open(backup, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        source_fd = os.open(source_name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=directory_fd)
        if not stat.S_ISREG(os.fstat(backup_fd).st_mode) or not stat.S_ISREG(os.fstat(source_fd).st_mode):
            fail("source and backup must be regular files")
        verify_backup_content(backup_fd, args)

        write_disabled_mode = parent_mode & ~0o222
        os.fchmod(directory_fd, write_disabled_mode)
        directory_mode_changed = True
        if stat.S_IMODE(os.fstat(directory_fd).st_mode) != write_disabled_mode:
            fail("cannot verify source parent write disable")
        if test_value("AGENT_BRIDGE_RESTORE_TEST_FAIL_STAGE", test_mode) == "after-write-disable":
            fail("injected failure after source parent write disable")

        for _ in range(128):
            temporary_name = f".agent-bridge-restore.{secrets.token_hex(16)}"
            try:
                temporary_fd = os.open(
                    temporary_name,
                    os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                    0o600,
                    dir_fd=directory_fd,
                )
                break
            except FileExistsError:
                continue
        if temporary_fd < 0:
            fail("cannot create exclusive restore file")
        temporary_stat = os.fstat(temporary_fd)

        substitution_target = test_value("AGENT_BRIDGE_RESTORE_TEST_SWAP_TARGET", test_mode)
        substitution_stage = test_value("AGENT_BRIDGE_RESTORE_TEST_SWAP_STAGE", test_mode)
        if substitution_target and substitution_stage == "after-create":
            os.unlink(temporary_name, dir_fd=directory_fd)
            os.symlink(substitution_target, temporary_name, dir_fd=directory_fd)

        os.lseek(backup_fd, 0, os.SEEK_SET)
        while chunk := os.read(backup_fd, 1024 * 1024):
            view = memoryview(chunk)
            while view:
                written = os.write(temporary_fd, view)
                if written <= 0:
                    fail("short write while restoring database")
                view = view[written:]
        os.fchown(temporary_fd, args.uid, args.gid)
        os.fchmod(temporary_fd, mode)
        os.fsync(temporary_fd)
        restored_size, restored_hash = digest_fd(temporary_fd)
        restored_stat = os.fstat(temporary_fd)
        if (
            restored_size != args.size
            or restored_hash != args.sha256
            or restored_stat.st_uid != args.uid
            or restored_stat.st_gid != args.gid
            or stat.S_IMODE(restored_stat.st_mode) != mode
        ):
            fail("descriptor restore verification failed")

        path_stat = os.stat(temporary_name, dir_fd=directory_fd, follow_symlinks=False)
        if not same_inode(path_stat, temporary_stat):
            fail("active substitution detected for restore file")
        if substitution_target and substitution_stage == "after-inode-check":
            attacker_uid = int(test_value("AGENT_BRIDGE_RESTORE_TEST_ATTACKER_UID", test_mode) or args.uid)
            attacker_gid = int(test_value("AGENT_BRIDGE_RESTORE_TEST_ATTACKER_GID", test_mode) or args.gid)
            attempt_substitution_as_user(
                directory_fd,
                temporary_name,
                substitution_target,
                attacker_uid,
                attacker_gid,
            )
        os.rename(
            temporary_name,
            source_name,
            src_dir_fd=directory_fd,
            dst_dir_fd=directory_fd,
        )
        temporary_name = ""
        os.fsync(directory_fd)
        final_target = test_value("AGENT_BRIDGE_RESTORE_TEST_FINAL_TARGET", test_mode)
        if final_target:
            os.unlink(source_name, dir_fd=directory_fd)
            os.symlink(final_target, source_name, dir_fd=directory_fd)
        final_path_stat = os.stat(source_name, dir_fd=directory_fd, follow_symlinks=False)
        if not same_inode(final_path_stat, os.fstat(temporary_fd)):
            fail("final destination inode mismatch")
        final_stat = os.fstat(temporary_fd)
        final_size, final_hash = digest_fd(temporary_fd)
        if (
            final_size != args.size
            or final_hash != args.sha256
            or final_stat.st_uid != args.uid
            or final_stat.st_gid != args.gid
            or stat.S_IMODE(final_stat.st_mode) != mode
        ):
            fail("atomic restore verification failed")
    finally:
        if temporary_name and temporary_fd >= 0:
            try:
                path_stat = os.stat(temporary_name, dir_fd=directory_fd, follow_symlinks=False)
                if same_inode(path_stat, os.fstat(temporary_fd)):
                    os.unlink(temporary_name, dir_fd=directory_fd)
            except FileNotFoundError:
                pass
        if directory_mode_changed:
            try:
                os.fchmod(directory_fd, parent_mode)
                if stat.S_IMODE(os.fstat(directory_fd).st_mode) != parent_mode:
                    raise OSError("restored mode verification mismatch")
                os.fsync(directory_fd)
            except OSError as error:
                directory_restore_error = RuntimeError(f"cannot restore source parent mode: {error}")
        for fd in (temporary_fd, source_fd, backup_fd, directory_fd):
            if fd >= 0:
                os.close(fd)
        if directory_restore_error:
            raise directory_restore_error


def read_fence_modes(handle, allowed: set[str] | None = None) -> dict[str, int]:
    info = os.fstat(handle.fileno())
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
            or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1):
        fail("unsafe SQLite fence mode record")
    recorded = json.load(handle)
    if (not isinstance(recorded, dict) or any((allowed is not None and path not in allowed)
            or type(mode) is not int or not 0 < mode <= 0o777 for path, mode in recorded.items())):
        fail("invalid SQLite fence mode record")
    return recorded


def contain_sqlite_writers(self_pid: int, evidence_path: str, fence_record: str, verify_only: bool,
                          relocation_source: str, relocation_target: str, retiring: bool,
                          original: list[str], dbs: list[str]) -> int:
    """Fence the fixed offline inventory, then scan its existing writer paths."""
    paths = [evidence_path, fence_record, *original, *dbs, *filter(None, (relocation_source, relocation_target))]
    if not dbs or self_pid <= 1 or not all(canonical(path) for path in paths):
        fail("invalid canonical SQLite containment inventory")
    if os.path.dirname(evidence_path) != os.path.dirname(fence_record):
        fail("SQLite containment evidence must share the private mode-record directory")
    validation_owner(paths)
    dbs = list(dbs)
    if retiring:
        relocation_target = ""
    if relocation_target and relocation_target not in dbs:
        dbs += [relocation_target]
    suffixes = ("", "-wal", "-shm")
    allowed = {db + suffix for db in original + dbs for suffix in suffixes}
    targets, opened = {}, {}
    directory_fd = os.open(os.path.dirname(fence_record), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    record_name = os.path.basename(fence_record)
    try:
        directory_info = os.fstat(directory_fd)
        if (os.path.realpath(os.path.dirname(fence_record)) != os.path.dirname(fence_record)
                or directory_info.st_uid != os.geteuid() or stat.S_IMODE(directory_info.st_mode) != 0o700):
            raise RuntimeError("unsafe SQLite fence evidence directory")
        try:
            fd = os.open(record_name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=directory_fd)
        except FileNotFoundError:
            recorded = {}
        else:
            with os.fdopen(fd) as handle:
                recorded = read_fence_modes(handle, allowed)
        previous = recorded.copy()
        for db in dbs:
            if not os.path.isabs(db) or os.path.realpath(db) != db:
                raise RuntimeError("noncanonical SQLite fence database")
            owner = None
            for suffix in suffixes:
                path = db + suffix
                try:
                    fd = os.open(path, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
                except FileNotFoundError:
                    if not suffix and db != relocation_target:
                        raise RuntimeError("missing SQLite fence database")
                    targets[path] = owner
                    continue
                info = os.fstat(fd)
                opened[path] = (fd, info)
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or os.path.realpath(path) != path:
                    raise RuntimeError("unsafe SQLite fence file")
                if db == relocation_target and db not in previous:
                    raise RuntimeError("unexpected occupied health relocation target")
                if not suffix:
                    owner = info.st_uid
                targets[path] = owner
                mode = info.st_mode & 0o777
                if path not in recorded:
                    if mode == 0:
                        raise RuntimeError("SQLite fence original mode unavailable")
                    recorded[path] = mode
        # Preserve existing original modes. An absent sidecar created by the
        # trusted offline tool is normalized to its main file's mode (the existing
        # unfence contract), so record that planned mode BEFORE the tool can
        # create and chmod the sidecar to zero. The authorized absent relocation
        # target takes the same source-derived normalization.
        if relocation_target:
            if relocation_source not in recorded:
                raise RuntimeError("health relocation source mode unavailable")
            for suffix in suffixes:
                recorded.setdefault(relocation_target + suffix, recorded[relocation_source])
        for db in dbs:
            for suffix in suffixes[1:]:
                recorded.setdefault(db + suffix, recorded[db])
        if recorded != previous:
            name = ".sqlite-fence-" + secrets.token_hex(16)
            try:
                fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory_fd)
                with os.fdopen(fd, "w") as handle:
                    json.dump(recorded, handle)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(name, record_name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
            finally:
                try: os.unlink(name, dir_fd=directory_fd)
                except FileNotFoundError: pass
        # Even if a previous invocation died after replace and before fsync,
        # establish the publication barrier before the first mode side effect.
        os.fsync(directory_fd)
        parent_fd = os.open(os.path.dirname(os.path.dirname(fence_record)), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try: os.fsync(parent_fd)
        finally: os.close(parent_fd)
        for path, (fd, captured) in opened.items():
            current = os.lstat(path)
            if (current.st_dev, current.st_ino, current.st_mode, current.st_nlink) != (captured.st_dev, captured.st_ino, captured.st_mode, 1):
                raise RuntimeError("SQLite fence file replaced before chmod")
            os.chmod(f"/proc/self/fd/{fd}", 0)
            current = os.lstat(path)
            if (current.st_dev, current.st_ino, current.st_mode & 0o777, current.st_nlink) != (captured.st_dev, captured.st_ino, 0, 1):
                raise RuntimeError("SQLite fence file replaced during chmod")
    finally:
        for fd, _ in opened.values(): os.close(fd)
        os.close(directory_fd)
    def ppid(pid):
        try:
            raw = open(f"/proc/{pid}/stat").read()
            return int(raw[raw.rindex(")") + 2:].split()[1])
        except (OSError, ValueError):
            return 0
    def ours(pid):
        seen = 0
        while pid > 1 and seen < 64:
            if pid == self_pid:
                return True
            pid, seen = ppid(pid), seen + 1
        return False
    # Never interrupt the caller chain, but do not assume its database handles are
    # quiescent: a caller with an open connection can write during offline work.
    ancestors, walk, seen = set(), self_pid, 0
    while walk > 1 and seen < 64:
        ancestors.add(walk)
        walk, seen = ppid(walk), seen + 1
    def holders():
        found, unreadable = {}, []
        for entry in os.listdir("/proc"):
            if not entry.isdigit():
                continue
            pid = int(entry)
            if pid == os.getpid() or pid == self_pid or (pid not in ancestors and ours(pid)):
                continue
            try:
                for fd in os.listdir(f"/proc/{pid}/fd"):
                    try:
                        link = os.readlink(f"/proc/{pid}/fd/{fd}").removesuffix(" (deleted)")
                    except OSError:
                        continue
                    if link in targets:
                        found[pid] = (targets[link], link, pid in ancestors)
            except PermissionError:
                if os.geteuid() == 0:
                    unreadable.append(pid)
            except OSError:
                continue
        return found, unreadable
    evidence = {"terminated": [], "result": "contained"}
    def scan_is_partial():
        # CAP_SYS_PTRACE is bit 19. A guest lacks it, so another user's
        # descriptor links cannot be read and holders() skips them.
        if os.geteuid() != 0:
            return False
        with open("/proc/self/status") as handle:
            effective = next(line for line in handle if line.startswith("CapEff:"))
        return not int(effective.split()[1], 16) & (1 << 19)
    def unseen_holders():
        # Ask the kernel instead: it grants a write lease only while no other
        # open file or mapping exists on the inode, whoever holds it. A lease
        # needs the file owner's fsuid; CAP_LEASE is unavailable in a guest.
        if not scan_is_partial():
            return []
        libc = ctypes.CDLL(None)
        held = []
        previous_handler = signal.signal(signal.SIGIO, signal.SIG_IGN)
        try:
            for path, (_, captured) in opened.items():
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
                try:
                    info = os.fstat(fd)
                    if (info.st_dev, info.st_ino) != (captured.st_dev, captured.st_ino):
                        raise RuntimeError("SQLite fence file replaced before holder check")
                    libc.setfsuid(info.st_uid)
                    try:
                        fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_WRLCK)
                        fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_UNLCK)
                    except OSError as error:
                        if error.errno != errno.EAGAIN:
                            raise
                        held.append(path)
                    finally:
                        libc.setfsuid(0)
                finally:
                    os.close(fd)
        finally:
            signal.signal(signal.SIGIO, previous_handler)
        return held
    def finish(code):
        if code == 0:
            # A closed descriptor releases its lease conflict; a live holder the
            # scan could not inspect does not.
            deadline = time.time() + 3
            try:
                held = unseen_holders()
                while held and time.time() < deadline:
                    time.sleep(0.2)
                    held = unseen_holders()
            except OSError as error:
                evidence["result"], code = "holder_check_unavailable", 1
                evidence["error"] = errno.errorcode.get(error.errno, "unknown")
            else:
                if held:
                    evidence["result"], code = "uninspectable_holder", 1
                    evidence["files"] = held
        with open(evidence_path, "w") as handle:
            json.dump(evidence, handle)
        return code
    if verify_only:
        # Re-check after a database tool lifted the fence for its own run: any
        # holder now opened the database inside that window, so offline work is
        # no longer exclusive. Never signal here; the failure path re-contains.
        found, unreadable = holders()
        if unreadable or found:
            evidence["result"] = "late_writer"; evidence["pids"] = sorted(found); return finish(1)
        return finish(0)
    for attempt in range(3):
        found, unreadable = holders()
        if unreadable:
            evidence["result"] = "unreadable_process_table"; return finish(1)
        if not found:
            return finish(0)
        for pid, (owner, link, caller) in found.items():
            if caller:
                evidence["result"] = "caller_database_handle"; evidence["pid"] = pid; return finish(1)
        for pid, (owner, link, caller) in found.items():
            try:
                uid = os.stat(f"/proc/{pid}").st_uid
            except OSError:
                continue
            if owner is None or uid != owner:
                evidence["result"] = "foreign_writer"; evidence["pid"] = pid; return finish(1)
            if not any(item["pid"] == pid for item in evidence["terminated"]):
                evidence["terminated"].append({"pid": pid, "file": link})
            try: os.kill(pid, signal.SIGTERM)
            except OSError: pass
        deadline = time.time() + 3
        while time.time() < deadline and holders()[0]:
            time.sleep(0.2)
        found, unreadable = holders()
        if unreadable:
            evidence["result"] = "unreadable_process_table"; return finish(1)
        for pid, (owner, link, caller) in found.items():
            if caller:
                evidence["result"] = "caller_database_handle"; evidence["pid"] = pid; return finish(1)
            try:
                uid = os.stat(f"/proc/{pid}").st_uid
            except OSError:
                continue
            if owner is None or uid != owner:
                evidence["result"] = "foreign_writer"; evidence["pid"] = pid; return finish(1)
            try: os.kill(pid, signal.SIGKILL)
            except OSError: pass
        time.sleep(0.3)
    found, _ = holders()
    evidence["result"] = "uncontained_writer"
    evidence["pids"] = sorted(found)
    return finish(1)

def unfence_sqlite_files(record: str, dbs: list[str]) -> None:
    """Restore the existing recorded modes through exact current descriptors."""
    if not dbs or not all(canonical(path) for path in [record, *dbs]):
        fail("invalid canonical SQLite unfence inventory")
    validation_owner([record, *dbs])
    allowed = {db + suffix for db in dbs for suffix in ("", "-wal", "-shm")}
    with os.fdopen(os.open(record, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)) as handle:
        recorded = read_fence_modes(handle, allowed)
    opened = {}
    try:
        for path in recorded:
            try: fd = os.open(path, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
            except FileNotFoundError: continue
            info = os.fstat(fd)
            opened[path] = (fd, info)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or os.path.realpath(path) != path:
                raise RuntimeError("unsafe SQLite unfence file")
        for path, (fd, captured) in opened.items():
            current = os.lstat(path)
            if (current.st_dev, current.st_ino, current.st_mode, current.st_nlink) != (captured.st_dev, captured.st_ino, captured.st_mode, 1):
                raise RuntimeError("SQLite unfence file replaced before chmod")
            os.chmod(f"/proc/self/fd/{fd}", recorded[path])
            current = os.lstat(path)
            if (current.st_dev, current.st_ino, current.st_mode & 0o777, current.st_nlink) != (captured.st_dev, captured.st_ino, recorded[path], 1):
                raise RuntimeError("SQLite unfence file replaced during chmod")
    finally:
        for fd, _ in opened.values(): os.close(fd)

def trusted_fixed_copy(path: str) -> bool:
    # Ubuntu may install the fixed /usr/bin/cp name as a link to its
    # root-controlled GNU implementation. Validate every actual alias hop
    # and its ancestors; retain the original fixed argv (multicall binaries
    # may dispatch by name). No PATH search or runtime-owned executable.
    try:
        current = Path(path)
        if not current.is_absolute():
            return False
        for _ in range(16):
            for parent in reversed(current.parents):
                info = parent.lstat()
                if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
                    return False
            info = current.lstat()
            if info.st_uid != 0:
                return False
            if stat.S_ISLNK(info.st_mode):
                current = Path(os.path.abspath(current.parent / os.readlink(current)))
                continue
            return bool(stat.S_ISREG(info.st_mode) and not info.st_mode & 0o022
                        and current.resolve(strict=True) == current and Path(path).resolve(strict=True) == current
                        and os.access(current, os.X_OK))
    except (OSError, RuntimeError):
        return False
    return False


def backup_databases(manifest: str, backup_set: str, fence_record: str, lock_fd: int, databases: list[str], *, guest: bool = False, inherit_lock: bool = True) -> None:
    """Copy the contained checkpoint's byte images; publish only a complete verified manifest."""
    paths = [manifest, backup_set, fence_record, *databases]
    if not databases or len(set(databases)) != len(databases) or not all(canonical(path) for path in paths):
        fail("invalid canonical backup-set inventory")
    owner = validation_owner(paths)
    if not inherit_lock and not guest:
        fail("only the guest systemd transaction may omit copy-child lock inheritance")
    # Production uses only the fixed system copy command and already-owned
    # rollout lock. The existing non-root fixture supplies its own fixed cp.
    fixture = os.environ.get("AGENT_BRIDGE_ROLLOUT_TEST_ROOT", "") if owner != 0 else ""
    cp = fixture + "/bin/cp" if fixture else "/usr/bin/cp"
    # Only the fixed private receipt owner chooses the guest's existing
    # lock. No new lock or caller-provided path reaches this byte-copy helper.
    lock = fixture + ("/opt/.agent-bridge-release-transaction.lock" if guest else "/run/lock/agent-bridge-rollout.lock")
    if lock_fd < 3 or not canonical(lock):
        fail("invalid rollout lock identity for backup")
    acquired, named = os.fstat(lock_fd), os.lstat(lock)
    if (not stat.S_ISREG(acquired.st_mode) or acquired.st_uid != owner or acquired.st_nlink != 1
            or acquired.st_mode & 0o022 or not same_inode(acquired, named)):
        fail("invalid rollout lock identity for backup")
    trusted_copy = trusted_fixed_copy(cp) if owner == 0 else (
        canonical(cp) and os.path.isfile(cp) and os.access(cp, os.X_OK))
    if not trusted_copy:
        fail("fixed backup copy command is unavailable")
    artifact_dir, backup_dir = os.path.dirname(manifest), os.path.dirname(backup_set)
    if os.path.dirname(fence_record) != artifact_dir:
        fail("backup manifest must share the private mode-record directory")
    for directory in (artifact_dir, backup_dir):
        info = os.lstat(directory)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or info.st_mode & 0o077:
            fail("unsafe backup evidence directory")
    with os.fdopen(os.open(fence_record, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)) as handle:
        # Other current/relocation paths may be recorded; backup consumes only
        # its original fixed database inventory, never acts on those entries.
        recorded = read_fence_modes(handle)
    if any(source not in recorded for source in databases):
        fail("SQLite backup original mode unavailable")
    if os.path.lexists(manifest):
        fail("backup manifest destination already exists")
    os.mkdir(backup_set, 0o700)
    rows = ["\t".join(MANIFEST_COLUMNS)]
    for index, source in enumerate(databases):
        parent = os.path.dirname(source)
        parent_info = os.lstat(parent)
        if not stat.S_ISDIR(parent_info.st_mode) or not canonical(parent):
            fail(f"database parent is unsafe: {parent}")
        if any(os.path.lexists(source + suffix) for suffix in ("-wal", "-shm")):
            fail(f"database has live WAL/SHM sidecars after service stop: {source}")
        backup = os.path.join(backup_set, f"{index + 1:02d}-{os.path.basename(source)}")
        if os.path.lexists(backup):
            fail(f"backup destination already exists: {backup}")
        mode = recorded[source]
        source_fd = os.open(source, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
        lifted = False
        try:
            source_info = os.fstat(source_fd)
            if (not stat.S_ISREG(source_info.st_mode) or source_info.st_nlink != 1
                    or source_info.st_mode & 0o777 or not canonical(source)):
                fail(f"database is not a contained regular file: {source}")
            source_handle = f"/proc/self/fd/{source_fd}"
            # Production root reads through mode 000. Only the isolated
            # non-root fixture needs its original read mode during the copy.
            if owner != 0:
                os.chmod(source_handle, mode)
                lifted = True
            fd = os.open(source_handle, os.O_RDONLY | os.O_CLOEXEC)
            try: size, source_hash = digest_fd(fd)
            finally: os.close(fd)
            if size != source_info.st_size or not same_inode(os.lstat(source), source_info):
                fail(f"database changed before backup: {source}")
            # Pass the caller's already-held exact flock description to the
            # bounded copy child, even if its transaction parent is killed.
            # The small guest install unit instead retires its entire cgroup
            # before recovery, so its children must not keep the lock alive.
            quiet_guest = guest and not inherit_lock
            result = subprocess.run([cp, "--preserve=all", "--no-dereference", "--", source, backup],
                                    pass_fds=(lock_fd,) if inherit_lock else (),
                                    stdout=subprocess.DEVNULL if quiet_guest else None,
                                    stderr=subprocess.DEVNULL if quiet_guest else None)
            if result.returncode != 0:
                fail(f"backup copy failed: {source}")
            current, parent_now = os.lstat(source), os.lstat(parent)
            if (not canonical(source) or not same_inode(current, source_info) or current.st_nlink != 1
                    or (current.st_mode & 0o777) != (mode if lifted else 0)
                    or (current.st_uid, current.st_gid, current.st_size, current.st_mtime_ns)
                    != (source_info.st_uid, source_info.st_gid, source_info.st_size, source_info.st_mtime_ns)
                    or not same_inode(parent_now, parent_info)
                    or (parent_now.st_uid, parent_now.st_gid, parent_now.st_mode)
                    != (parent_info.st_uid, parent_info.st_gid, parent_info.st_mode)):
                fail(f"database identity changed during backup: {source}")
            if any(os.path.lexists(source + suffix) for suffix in ("-wal", "-shm")):
                fail(f"database has live WAL/SHM sidecars during backup: {source}")
            fd = os.open(backup, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
            try:
                copied = os.fstat(fd)
                if not stat.S_ISREG(copied.st_mode) or copied.st_nlink != 1 or not canonical(backup):
                    fail(f"backup is not a unique regular file: {backup}")
                os.fchmod(fd, mode)
                backup_size, backup_hash = digest_fd(fd)
                backup_info = os.fstat(fd)
                if source_hash != backup_hash:
                    fail(f"byte-exact backup verification failed: {source}")
                if (backup_size != size or backup_info.st_size != size or backup_info.st_nlink != 1
                        or not same_inode(os.lstat(backup), backup_info)
                        or backup_info.st_uid != source_info.st_uid or backup_info.st_gid != source_info.st_gid
                        or stat.S_IMODE(backup_info.st_mode) != mode):
                    fail(f"backup metadata verification failed: {source}")
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            try:
                if lifted:
                    os.chmod(f"/proc/self/fd/{source_fd}", 0)
            finally:
                os.close(source_fd)
        rows.append("\t".join(map(str, (index, source, backup, source_info.st_uid, source_info.st_gid,
                                   format(mode, "o"), size, source_hash, backup_hash, parent_info.st_dev,
                                   parent_info.st_ino, parent_info.st_uid, parent_info.st_gid,
                                   format(stat.S_IMODE(parent_info.st_mode), "o")))))
    # The complete legacy TSV is the publication, not a header or partial
    # row set. Preserve all byte-verified backups and names before returning.
    temp = manifest + ".new-" + secrets.token_hex(16)
    try:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write("\n".join(rows) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, manifest)
        for directory in dict.fromkeys((backup_set, backup_dir, artifact_dir, os.path.dirname(artifact_dir))):
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            try: os.fsync(fd)
            finally: os.close(fd)
    finally:
        try: os.unlink(temp)
        except FileNotFoundError: pass


def main() -> int:
    try:
        if sys.argv[1:2] == ["--contain-writers"]:
            args = sys.argv[2:]
            split = args.index("--", 7)
            if len(args) < 10 or args[3] not in ("0", "1") or args[6] not in ("0", "1"):
                fail("invalid private SQLite containment arguments")
            return contain_sqlite_writers(int(args[0]), args[1], args[2], args[3] == "1",
                                          args[4], args[5], args[6] == "1", args[7:split], args[split + 1:])
        if sys.argv[1:2] == ["--unfence"]:
            args = sys.argv[2:]
            if len(args) < 2:
                fail("invalid private SQLite unfence arguments")
            unfence_sqlite_files(args[0], args[1:])
            return 0
        if sys.argv[1:2] == ["--backup-set"]:
            args = sys.argv[2:]
            if len(args) < 5:
                fail("invalid private SQLite backup arguments")
            backup_databases(args[0], args[1], args[2], int(args[3]), args[4:])
            return 0
        if sys.argv[1:2] == ["--validate-set"]:
            parser = argparse.ArgumentParser()
            parser.add_argument("--validate-set", required=True)
            parser.add_argument("--backup-dir", required=True)
            parser.add_argument("--database", action="append", required=True)
            args = parser.parse_args()
            print(validate_backup_set(args.validate_set, args.backup_dir, args.database))
        else:
            restore(parse_args())
    except (OSError, RuntimeError, ValueError) as error:
        print(f"rollout-restore: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
