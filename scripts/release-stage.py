#!/usr/bin/env python3
"""Stage and validate one immutable Agent Bridge release artifact.

This command does not stop services, touch databases, switch a pointer, or
change a Git checkout. Production invocation is root-only; the explicit test
environment escape is used only by fixture tests.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import signal
import shutil
import stat
import sys
import tarfile
import tempfile
from pathlib import Path
from typing import BinaryIO


SHA = 40
SHA256 = 64


def production_mode() -> bool:
    return os.environ.get("AGENT_BRIDGE_RELEASE_STAGE_TEST") != "1"


def fail(message: str) -> None:
    raise RuntimeError(message)


def safe_relative(name: str) -> str:
    path = Path(name)
    if path.is_absolute() or any(part in ("", ".", "..") for part in path.parts):
        fail(f"unsafe archive path: {name}")
    return "/".join(path.parts)


def safe_target(path: Path, target: str, root: Path) -> None:
    if os.path.isabs(target):
        fail(f"absolute symlink target is not allowed: {path} -> {target}")
    resolved = (path.parent / target).resolve()
    if resolved != root and root not in resolved.parents:
        fail(f"symlink escaped release root: {path} -> {target}")


def digest_stream(stream: BinaryIO) -> str:
    hasher = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        hasher.update(chunk)
    return hasher.hexdigest()


# The deployer passes the verified archive size so a source that grows after
# verification cannot write more than the admitted snapshot (#1100).
SNAPSHOT_LIMIT_SUPPORTED = True
# Managed deployment must explicitly bootstrap/pin this stage helper before
# relying on the successful stage return as a durability barrier.
DURABLE_STAGING_SUPPORTED = True


def snapshot_stream(source: BinaryIO, snapshot: BinaryIO, max_bytes: int | None = None) -> str:
    hasher = hashlib.sha256()
    written = 0
    for chunk in iter(lambda: source.read(1024 * 1024), b""):
        written += len(chunk)
        if max_bytes is not None and written > max_bytes:
            fail("archive is larger than its verified size")
        hasher.update(chunk)
        snapshot.write(chunk)
    snapshot.flush()
    return hasher.hexdigest()


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return digest_stream(stream)


def open_archive(path: Path) -> BinaryIO:
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as error:
        fail(f"unable to open archive safely: {error}")
    metadata = os.fstat(descriptor)
    if not stat.S_ISREG(metadata.st_mode):
        os.close(descriptor)
        fail("archive must resolve to a regular file")
    return os.fdopen(descriptor, "rb", closefd=True)


def provenance_path(release_root: Path, expected_commit: str) -> Path:
    return release_root / f".{expected_commit}.staging-provenance.json"


def load_provenance(path: Path, expected_commit: str, expected_archive_sha256: str) -> dict:
    if path.is_symlink() or not path.is_file():
        fail("staging provenance is missing or is not a regular file")
    if path.stat().st_mode & 0o222:
        fail("staging provenance must be immutable")
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        fail(f"invalid staging provenance: {error}")
    expected = {"archive_sha256": expected_archive_sha256, "commit": expected_commit, "schema_version": 1}
    if any(value.get(key) != expected_value for key, expected_value in expected.items()):
        fail("staging provenance identity does not match the expected commit or archive SHA-256")
    return value


def sync_path(path: Path, *, directory: bool = False) -> None:
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
    if directory:
        flags |= os.O_DIRECTORY
    descriptor = os.open(path, flags)
    try:
        mode = os.fstat(descriptor).st_mode
        if not (stat.S_ISDIR(mode) if directory else stat.S_ISREG(mode)):
            fail("staged durability path has unexpected file type")
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def sync_stage_names(release_root: Path) -> None:
    # The first install may have created the release root and ancestors.
    # Persist actual directory names bottom-up, including on retry after
    # a partially successful creation. No filesystem-wide data sync.
    actual = release_root.resolve(strict=True)
    for directory in (actual, *actual.parents):
        sync_path(directory, directory=True)


def publish_provenance(release_root: Path, expected_commit: str, archive_sha256: str) -> None:
    target = provenance_path(release_root, expected_commit)
    if target.exists() or target.is_symlink():
        load_provenance(target, expected_commit, archive_sha256)
        sync_path(target)
        return
    descriptor, temporary_name = tempfile.mkstemp(prefix=f".{expected_commit}.provenance-", dir=release_root)
    os.close(descriptor)
    temporary = Path(temporary_name)
    try:
        temporary.write_text(json.dumps({
            "schema_version": 1,
            "commit": expected_commit,
            "archive_sha256": archive_sha256,
        }, sort_keys=True) + "\n", encoding="utf-8")
        os.chmod(temporary, 0o444)
        if production_mode():
            os.chown(temporary, 0, 0)
        sync_path(temporary)
        try:
            os.link(temporary, target)
        except FileExistsError:
            load_provenance(target, expected_commit, archive_sha256)
            sync_path(target)
    finally:
        temporary.unlink(missing_ok=True)


def load_manifest(root: Path) -> dict:
    path = root / "manifest.json"
    if not path.is_file() or path.is_symlink():
        fail("release artifact is missing a regular manifest.json")
    try:
        manifest = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        fail(f"invalid release manifest: {error}")
    if manifest.get("schema_version") != 1:
        fail("unsupported release manifest schema")
    commit = manifest.get("commit")
    tree = manifest.get("tree")
    if not isinstance(commit, str) or len(commit) != SHA or any(c not in "0123456789abcdef" for c in commit):
        fail("manifest commit is not a full lowercase SHA")
    if not isinstance(tree, str) or len(tree) != SHA or any(c not in "0123456789abcdef" for c in tree):
        fail("manifest tree is not a full lowercase SHA")
    if not isinstance(manifest.get("files"), list):
        fail("manifest files must be a list")
    return manifest


def raise_walk_error(error: OSError) -> None:
    # os.walk otherwise silently omits directories on enumeration failure.
    raise error


def verify_manifest(root: Path, manifest: dict) -> None:
    expected: dict[str, dict] = {}
    for entry in manifest["files"]:
        path = entry.get("path") if isinstance(entry, dict) else None
        if not isinstance(path, str):
            fail("manifest file path is invalid")
        path = safe_relative(path)
        if path == "manifest.json" or path in expected:
            fail(f"manifest contains duplicate or self-referential file: {path}")
        expected[path] = entry

    actual: set[str] = set()
    for current, directories, files in os.walk(root, followlinks=False, onerror=raise_walk_error):
        current_path = Path(current)
        directories[:] = sorted(directories)
        files = sorted(files)
        for name in files + directories:
            path = current_path / name
            relative = path.relative_to(root).as_posix()
            if relative == "manifest.json":
                continue
            if path.is_symlink():
                actual.add(relative)
                entry = expected.get(relative)
                if not entry or entry.get("type") != "symlink" or os.readlink(path) != entry.get("target"):
                    fail(f"release symlink does not match manifest: {relative}")
            elif path.is_file():
                actual.add(relative)
                entry = expected.get(relative)
                if not entry or entry.get("type", "file") != "file":
                    fail(f"release file is not in the manifest: {relative}")
                if digest(path) != entry.get("sha256") or path.stat().st_size != entry.get("size"):
                    fail(f"release file hash or size mismatch: {relative}")
            elif path.is_dir():
                continue
            else:
                fail(f"unsupported release entry: {relative}")
    if actual != set(expected):
        fail("release contents do not match the manifest")
    lock = expected.get("package-lock.json")
    if not lock or lock.get("sha256") != manifest.get("package_lock_sha256"):
        fail("package-lock hash binding is invalid")


def extract_archive(archive: BinaryIO, destination: Path) -> None:
    seen: set[str] = set()
    with tarfile.open(fileobj=archive, mode="r:gz") as bundle:
        # Validate each member before writing it. The destination remains unpublished
        # until every member and the manifest pass; pre-listing rewinds gzip.
        for member in bundle:
            if member.name in (".", "./"):
                continue
            relative = safe_relative(member.name)
            if relative in seen:
                fail(f"duplicate archive member: {relative}")
            seen.add(relative)
            target = destination / relative
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            if member.issym():
                safe_target(target, member.linkname, destination)
                os.symlink(member.linkname, target)
                continue
            if member.islnk():
                linkname = member.linkname
                while linkname.startswith("./"):
                    linkname = linkname[2:]
                link_relative = safe_relative(linkname)
                if link_relative not in seen:
                    fail(f"hardlink target must precede link: {relative} -> {linkname}")
                source = destination / link_relative
                if source.is_symlink() or not source.is_file():
                    fail(f"hardlink target is not a regular file: {relative} -> {linkname}")
                os.link(source, target)
                continue
            if not member.isfile():
                fail(f"unsupported archive member: {relative}")
            source = bundle.extractfile(member)
            if source is None:
                fail(f"unable to read archive member: {relative}")
            with target.open("xb") as output:
                shutil.copyfileobj(source, output)
            os.chmod(target, member.mode & 0o777)


def make_immutable(root: Path) -> None:
    for current, _, files in os.walk(root, topdown=False, followlinks=False, onerror=raise_walk_error):
        directory = Path(current)
        for name in files:
            path = directory / name
            if path.is_symlink():
                continue
            mode = path.stat().st_mode
            os.chmod(path, 0o555 if mode & stat.S_IXUSR else 0o444)
            if production_mode():
                os.chown(path, 0, 0)
            sync_path(path)
        os.chmod(directory, 0o555)
        if production_mode():
            os.chown(directory, 0, 0)
        # Includes symlink/hardlink names and all completed child entries.
        sync_path(directory, directory=True)


def discard_temporary(root: Path) -> None:
    # An EIO halfway through the immutable walk may leave read-only
    # directories. Only undo modes in the unpublished temporary tree,
    # never a retained verification target or a published release.
    if root.is_symlink() or not root.is_dir():
        fail("unsafe staging temporary directory")
    for current, _, _ in os.walk(root, followlinks=False):
        os.chmod(current, 0o700)
    shutil.rmtree(root)


def validate_release_root(release_root: Path, *, create: bool = True) -> Path:
    if release_root.anchor != "/" or ".." in release_root.parts or release_root == Path("/"):
        fail("release root must be a canonical absolute directory")
    production = production_mode()
    trusted_uids = {0} if production else {0, os.getuid()}

    def trusted(component: Path, metadata: os.stat_result) -> None:
        if not stat.S_ISDIR(metadata.st_mode):
            fail(f"release root ancestry must be regular directories, not symlinks: {component}")
        # Only fixture mode permits the root-owned sticky temporary ancestor.
        # The actual release root must always be owned by a trusted UID and
        # unable to be replaced through a writable parent.
        fixture_sticky = (
            not production and component != release_root and metadata.st_uid == 0
            and metadata.st_mode & stat.S_ISVTX
        )
        if metadata.st_uid not in trusted_uids or (metadata.st_mode & 0o022 and not fixture_sticky):
            fail(f"release root ancestry must be trusted and not group/world writable: {component}")

    # Validate from the root down, before any write below a directory. An
    # untrusted ancestor must never be followed to an otherwise secure leaf.
    for component in (*reversed(release_root.parents), release_root):
        created = False
        try:
            metadata = component.lstat()
        except FileNotFoundError:
            if not create:
                raise
            try:
                # Explicit creation mode caps inherited default ACL access
                # even when the process umask is ignored by the filesystem.
                component.mkdir(mode=0o755)
                created = True
            except FileExistsError:
                pass  # A concurrent owner created it; validate, never chmod.
            metadata = component.lstat()
        trusted(component, metadata)
        if created and stat.S_IMODE(metadata.st_mode) != 0o755:
            # Only newly-created secure directories may be adjusted for a
            # restrictive umask/default ACL. Runtime users must traverse them.
            descriptor = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            try:
                opened = os.fstat(descriptor)
                if (opened.st_dev, opened.st_ino) != (metadata.st_dev, metadata.st_ino):
                    fail(f"new release root directory identity changed: {component}")
                trusted(component, opened)
                os.fchmod(descriptor, 0o755)
                current = component.lstat()
                if (current.st_dev, current.st_ino) != (opened.st_dev, opened.st_ino):
                    fail(f"new release root directory identity changed: {component}")
                trusted(component, current)
            finally:
                os.close(descriptor)
    return release_root


def validate_existing(release: Path, release_root: Path, expected_commit: str, archive_sha256: str,
                      *, durable: bool = False) -> str:
    validate_release_root(release_root, create=False)
    if release.is_symlink() or not release.is_dir():
        fail(f"existing release path is not a directory: {release}")
    manifest = load_manifest(release)
    if manifest["commit"] != expected_commit:
        fail("existing release commit does not match expected commit")
    verify_manifest(release, manifest)
    provenance = provenance_path(release_root, expected_commit)
    load_provenance(provenance, expected_commit, archive_sha256)
    for current, _, files in os.walk(release, topdown=False, followlinks=False, onerror=raise_walk_error if durable else None):
        directory = Path(current)
        for name in files:
            path = directory / name
            if path.is_symlink():
                continue
            if path.stat().st_mode & 0o222:
                fail("existing release is writable")
            if durable:
                sync_path(path)
        if (directory != release or durable) and directory.stat().st_mode & 0o222:
            fail("existing release is writable")
        if durable:
            sync_path(directory, directory=True)
    # Ordinary prior-artifact readback is still read-only. Only the
    # actual stage return upgrades a cached verified payload to durable.
    if durable:
        sync_path(provenance)
        sync_stage_names(release_root)
    return f"already staged {expected_commit}"


def stage(archive: Path, release_root: Path, expected_commit: str, expected_archive_sha256: str, max_archive_bytes: int | None = None) -> str:
    if len(expected_commit) != SHA or any(c not in "0123456789abcdef" for c in expected_commit):
        fail("expected commit must be a full lowercase 40-character SHA")
    if len(expected_archive_sha256) != SHA256 or any(c not in "0123456789abcdef" for c in expected_archive_sha256):
        fail("expected archive SHA-256 must be a full lowercase SHA-256")
    release_root = validate_release_root(release_root)
    with open_archive(archive) as archive_stream:
        with tempfile.TemporaryFile(prefix="agent-bridge-archive-") as snapshot:
            archive_sha256 = snapshot_stream(archive_stream, snapshot, max_archive_bytes)
            if archive_sha256 != expected_archive_sha256:
                fail("archive SHA-256 does not match the expected digest")
            replacement = os.environ.get("AGENT_BRIDGE_RELEASE_STAGE_TEST_REPLACE_ARCHIVE")
            if replacement and not production_mode():
                os.replace(replacement, archive)
            if os.environ.get("AGENT_BRIDGE_RELEASE_STAGE_TEST_MUTATE_ARCHIVE") and not production_mode():
                with archive.open("r+b") as mutated:
                    mutated.truncate(0)
                    mutated.write(b"mutated after hashing")

            release = release_root / expected_commit
            if release.exists() or release.is_symlink():
                return validate_existing(release, release_root, expected_commit, archive_sha256, durable=True)

            temporary = Path(tempfile.mkdtemp(prefix=f".staging-{expected_commit}-", dir=release_root))
            previous_sigterm = signal.getsignal(signal.SIGTERM)

            def terminate_staging(signum: int, _frame) -> None:
                raise SystemExit(128 + signum)

            signal.signal(signal.SIGTERM, terminate_staging)
            try:
                snapshot.seek(0)
                extract_archive(snapshot, temporary)
                manifest = load_manifest(temporary)
                if manifest["commit"] != expected_commit:
                    fail("archive manifest commit does not match expected commit")
                verify_manifest(temporary, manifest)
                make_immutable(temporary)
                try:
                    os.rename(temporary, release)
                except FileExistsError:
                    discard_temporary(temporary)
                    return validate_existing(release, release_root, expected_commit, archive_sha256, durable=True)
                publish_provenance(release_root, expected_commit, archive_sha256)
                # Both the immutable tree rename and provenance link (and
                # removal of its temporary name) must be durable before
                # the release owner can rely on successful staging.
                sync_stage_names(release_root)
                return f"staged {expected_commit}"
            except BaseException:
                if temporary.exists():
                    try:
                        discard_temporary(temporary)
                    except Exception as cleanup_error:
                        print(f"release-stage: unable to clean unpublished temporary tree: {cleanup_error}", file=sys.stderr)
                raise
            finally:
                signal.signal(signal.SIGTERM, previous_sigterm)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive", type=Path, required=True)
    parser.add_argument("--release-root", type=Path, required=True)
    parser.add_argument("--expected-commit", required=True)
    parser.add_argument("--archive-sha256", required=True)
    parser.add_argument("--max-archive-bytes", type=int)
    args = parser.parse_args()
    if args.max_archive_bytes is not None and args.max_archive_bytes < 0:
        fail("max archive bytes must not be negative")
    if os.geteuid() != 0 and os.environ.get("AGENT_BRIDGE_RELEASE_STAGE_TEST") != "1":
        fail("release staging must run as root")
    print(stage(args.archive, args.release_root, args.expected_commit, args.archive_sha256, args.max_archive_bytes))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(f"release-stage: {error}", file=sys.stderr)
        raise SystemExit(1)
