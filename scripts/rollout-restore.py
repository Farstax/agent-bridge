#!/usr/bin/python3
"""Descriptor-only database restore primitive for rollout-agent-bridge."""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import secrets
import stat
import sys
from typing import NoReturn


MANIFEST_COLUMNS = "index source backup uid gid mode size source_sha256 backup_sha256 parent_device parent_inode parent_uid parent_gid parent_mode".split()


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


def verify_parent(info: os.stat_result, args: argparse.Namespace, parent_mode: int) -> None:
    if info.st_dev != args.parent_device or info.st_ino != args.parent_inode:
        fail("parent directory identity mismatch")
    if info.st_uid != args.parent_uid or info.st_gid != args.parent_gid or stat.S_IMODE(info.st_mode) != parent_mode:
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


def validate_backup_set(manifest: str, backup_dir: str, databases: list[str]) -> str:
    """Validate every exact legacy manifest row before any contained restore starts."""
    if not databases or len(set(databases)) != len(databases) or not all(canonical(path) for path in [manifest, backup_dir, *databases]):
        fail("invalid canonical backup-set inventory")
    uid = validation_owner([manifest, backup_dir, *databases])
    for directory in (backup_dir, os.path.dirname(manifest)):
        info = os.lstat(directory)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid or info.st_mode & 0o077:
            fail("backup-set evidence directory is unsafe")
    with os.fdopen(os.open(manifest, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC), "r", encoding="utf-8") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_mode & 0o077 or info.st_nlink != 1:
            fail("backup-set manifest is unsafe")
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
                verify_parent(os.fstat(directory_fd), args, int(row["parent_mode"], 8))
                if not stat.S_ISREG(os.stat(os.path.basename(source), dir_fd=directory_fd, follow_symlinks=False).st_mode):
                    fail("restore source must be a regular file")
                fd = os.open(backup, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
                try:
                    backup_stat = os.fstat(fd)
                    if (not stat.S_ISREG(backup_stat.st_mode) or backup_stat.st_uid != args.uid or backup_stat.st_gid != args.gid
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


def main() -> int:
    try:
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
