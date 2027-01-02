#!/usr/bin/env python3
# AGENT_BRIDGE_DESK_SOCKET_CONTAINMENT_API=1
# AGENT_BRIDGE_DESK_HTTP_CONTAINMENT_API=1
# AGENT_BRIDGE_DESK_NATIVE_CONTAINMENT_API=1
# AGENT_BRIDGE_DESK_SESSIONS_API=1
"""The single public Agent Bridge deployment command."""

from __future__ import annotations

import argparse
import ctypes
import fcntl
import hashlib
import http.client
import importlib.machinery
import importlib.util
import json
import os
import pwd
import re
import shlex
import stat
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from collections import deque
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

SHA = re.compile(r"^[0-9a-f]{40}$")
SHA256 = re.compile(r"^[0-9a-f]{64}$")
TOKEN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$")
USERNAME = re.compile(r"^[a-z_][a-z0-9_-]*[$]?$")
REPOSITORY_IDENTIFIER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")
REPOSITORY_OWNER_IDENTIFIER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")
DEPLOY_UNIT = re.compile(r"^agent-bridge-deploy-[1-9][0-9]*\.service$")
DEPLOY_UNIT_ENV = "AGENT_BRIDGE_DEPLOY_UNIT"
ROLLOUT_SAFETY_RESERVE_ENV = "AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES"
DEPLOY_CGROUP_PARENT = Path("/sys/fs/cgroup/system.slice")
DEPLOY_LOCK = Path("/run/lock/agent-bridge-deploy.lock")
ROLLOUT_LOCK = Path("/run/lock/agent-bridge-rollout.lock")
# The existing isolated guest owner has one fixed lock, not a protected pair.
GUEST_ROLLOUT_LOCK = Path("/opt/.agent-bridge-release-transaction.lock")
GUEST_BRIDGE_ENV = Path("/etc/agent-bridge/bridge.env")
# Names the last run's unit. It lives no longer than that unit's processes can.
GUEST_RUN_RECORD = Path("/run/agent-bridge-guest-rollout.unit")
GUEST_UNIT_PATTERN = re.compile(r"[A-Za-z0-9_.@-]{1,200}\.service")
GUEST_DB_ROOT = Path("/var/lib/agent-bridge")
GUEST_SHARED_ENV = Path("/etc/default/agent-bridge-shared")
GUEST_DB_ROLES = {"interactive.sqlite":"interactive", "worker.sqlite":"shared", "health.sqlite":"health"}
GUEST_UNIT_DATABASE = {unit:"interactive.sqlite" for unit in (
    "agent-bridge-bot.service", "agent-bridge-interactive.service", "agent-bridge-telegram.service",
    "agent-bridge-outward-capacity.service", "agent-bridge-discord-interactive.service",
    "agent-bridge-slack-interactive.service",
)}
GUEST_UNIT_DATABASE.update({"agent-bridge-worker-bot.service":"worker.sqlite", "agent-bridge-health.service":"health.sqlite"})
GUEST_RELEASE_ROOT = Path("/opt/agent-bridge/releases")
GUEST_LOG_DIR = Path("/var/lib/agent-bridge-rollouts")
GUEST_REQUIRED_UNIT = "agent-bridge-outward-capacity.service"
GUEST_RETIRED_UNITS = frozenset(("agent-bridge-worker-bot.service", "agent-bridge-health.service"))
GUEST_SNAPSHOT_MAX_BYTES = 65536
GUEST_UUID_PATTERN = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
GUEST_SNAPSHOT_FIELDS = frozenset((
    "schemaVersion", "environment", "runtimeUser", "nodeBin", "backupDir", "logDir",
    "releaseRoot", "currentPointer", "releaseStageSha256", "units", "activeRestartCohort",
    "databases", "roles", "primaryByUnit", "effectiveEnvironment",
))
RELEASE_STAGE_HELPER = Path("/usr/local/libexec/agent-bridge-release-stage")
RELEASE_ACTIVATE_HELPER = Path("/usr/local/libexec/agent-bridge-release-activate")
HANDOFF_ROOT = Path("/etc/agent-bridge/deploy-requests")
RETIRED_HANDOFF_ROOT = Path("/var/lib/agent-bridge-retired-handoffs")
SYSTEMD_RUN = "/usr/bin/systemd-run"
RUNUSER = "/usr/sbin/runuser"
SUDO = "/usr/bin/sudo"
JOURNALCTL = "/usr/bin/journalctl"
ROLLOUT_CONFIG = Path("/etc/agent-bridge/rollout.conf")
PROTECTED_APPLIANCE_ROOT = Path("/opt/agent-bridge")
PROTECTED_CONTROL_UNIT = Path("/etc/systemd/system/agent-bridge-control-plane-agent.service")
SENTINEL_CLEAR = "/usr/local/sbin/rollout-sentinel-clear"
ACCEPTED_FENCE_RELEASE_FAILED = "STATE: ACCEPTED_IDLE_FENCE_RELEASE_FAILED"
FENCE_RECOVERY_INTERVAL = "15min"
# Outcomes that may clear by themselves are retried; every other reason stops.
FENCE_RECOVERY_TRANSIENT = ("busy_exhausted", "owner_alive", "readback_pending")
FENCE_RECOVERY_HELPER_REASONS = ("busy_exhausted", "owner_alive", "ownership_conflict", "identity_invalid", "error")
# The helper's own budget is ten minutes per attempt.
FENCE_RECOVERY_HELPER_TIMEOUT_SECONDS = 15 * 60
SUDO_CHECK_TIMEOUT_SECONDS = 5

# These helpers are safe to converge only after the release archive has been
# verified and staged by the installed bootstrap pair. The deployer and
# release-stage are converged separately, after acceptance (BOOTSTRAP_REFRESH_MAP).
HELPER_REFRESH_MAP = (
    ("scripts/rollout-agent-bridge.sh", "/usr/local/sbin/rollout-agent-bridge", "rollout_helper_sha256"),
    ("scripts/release-activate.py", "/usr/local/libexec/agent-bridge-release-activate", "activation_helper_sha256"),
    ("scripts/rollout-restore.py", "/usr/local/libexec/agent-bridge-rollout-restore", "rollout_restore_sha256"),
    ("scripts/rollout-authorization.py", "/usr/local/libexec/agent-bridge-rollout-authorization.py", "authorization_validator_sha256"),
    ("scripts/rollout-acceptance.py", "/usr/local/libexec/agent-bridge-rollout-acceptance.py", "acceptance_validator_sha256"),
)


# Converged only after a release is accepted: the files that verify the next one.
BOOTSTRAP_REFRESH_MAP = (
    ("scripts/agent-bridge-deploy.py", "/usr/local/sbin/agent-bridge-deploy", None),
    ("scripts/release-stage.py", "/usr/local/libexec/agent-bridge-release-stage", "release_stage_sha256"),
)


def staging_module(helper: Path, expected_sha256: str | None = None):
    loader = importlib.machinery.SourceFileLoader("agent_bridge_release_stage", str(helper))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    if spec is None:
        fail(f"private release staging primitive is unavailable: {helper}")
    module = importlib.util.module_from_spec(spec)
    # Verify and execute the same source snapshot; timestamp-valid pyc files
    # are not evidence for the installed helper bytes or their digest.
    source = helper.read_bytes()
    if expected_sha256 is not None and hashlib.sha256(source).hexdigest() != expected_sha256:
        fail("installed staging helper pin mismatch")
    exec(compile(source, str(helper), "exec"), module.__dict__)
    return module


def fail(message: str) -> None:
    raise RuntimeError(message)


class AcceptedFenceReleaseFailed(RuntimeError):
    """The rollout accepted a healthy release but could not release its idle fence."""


class FenceRecoveryRefused(RuntimeError):
    """Automatic fence recovery cannot be proven safe; a person must decide."""

    def __init__(self, reason: str):
        self.reason = reason
        super().__init__(reason)


class DeploymentDeferred(RuntimeError):
    """A proven pre-effect refusal, safe to retry with the same authority."""

    def __init__(self, reason: str, detail: str = ""):
        self.reason = reason
        super().__init__(f"{reason}: {detail}" if detail else reason)


def raise_rollout_failure(return_code: int, diagnostics) -> None:
    # New helpers emit a final reason only after successful pre-stop cleanup.
    # For old helpers accept only the known terminal precondition sequence;
    # incidental mentions of a resource or a failure after stop are not proof.
    lines = [line.rstrip("\r\n") for line in diagnostics]
    signal = ""
    if return_code == 75 and lines:
        signal = lines[-1]
    elif (return_code == 1 and len(lines) >= 3
          and lines[-1].startswith("rollout sentinel removed: ")
          and lines[-2] == "rollout failed status=1 start_attempted=0 services_started=0; containing services"):
        signal = lines[-3]
    match = re.fullmatch(
        r"rollout-agent-bridge: (rollout_admission_deferred_(?:capacity_claim|outward_reservation|event_dispatch|existing_fence|claimed_continuation|unknown)) (?:legacy_retryable_)?provider_sessions_active",
        signal,
    )
    if match:
        raise DeploymentDeferred(match.group(1))
    match = re.fullmatch(
        r"rollout-agent-bridge: (release_disk_space_insufficient|disk_headroom_insufficient|memory_pressure_high|provider_sessions_active)",
        signal,
    )
    if match:
        raise DeploymentDeferred(match.group(1))
    if signal == "rollout-agent-bridge: insufficient disk for rollout and rollback; no safe, useful offline compaction available":
        raise DeploymentDeferred("disk_headroom_insufficient")
    # Only a candidate: eligibility is proven from the rollout's own durable
    # evidence (sentinel, phase ledger, owner record), never from log text.
    if return_code == 1 and any(line.startswith(ACCEPTED_FENCE_RELEASE_FAILED + " ") for line in lines):
        raise AcceptedFenceReleaseFailed("rollout_hard_or_ambiguous_failure")
    fail("rollout_hard_or_ambiguous_failure")


def parse_utc_timestamp(value: object, field: str) -> datetime:
    if not isinstance(value, str) or not value.endswith("Z"):
        fail(f"owner deployment request {field} must be an ISO-8601 UTC timestamp")
    try:
        parsed = datetime.fromisoformat(value[:-1] + "+00:00")
    except ValueError as error:
        fail(f"owner deployment request {field} is invalid: {error}")
    if parsed.tzinfo != timezone.utc:
        fail(f"owner deployment request {field} must use UTC")
    return parsed


def digest(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def secure_file(path: Path, production: bool) -> bytes:
    if path.is_symlink() or not path.is_file():
        fail(f"{path} must be a regular non-symlink file")
    metadata = path.stat()
    if metadata.st_mode & 0o077:
        fail(f"{path} must not be group/world accessible")
    if production and metadata.st_uid != 0:
        fail(f"{path} must be root-owned")
    return path.read_bytes()


def parse_approval(path: Path, expected_commit: str, release_sha256: str, now: datetime, production: bool, fixed_environment: str | None = None) -> dict:
    try:
        document = json.loads(secure_file(path, production).decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        fail(f"invalid deployment approval: {error}")
    required = ("environment", "target_commit", "release_sha256", "approval_reference", "expires_at")
    if not isinstance(document, dict) or set(document) != set(required) or any(not isinstance(document.get(key), str) or not document[key] for key in required):
        fail("approval requires environment, target_commit, release_sha256, approval_reference and expires_at")
    if not TOKEN.fullmatch(document["environment"]) or not TOKEN.fullmatch(document["approval_reference"]):
        fail("approval contains an invalid environment or reference")
    if fixed_environment is not None and document["environment"] != fixed_environment:
        fail("approval environment does not match the fixed deployment environment")
    if not SHA.fullmatch(document["target_commit"]) or document["target_commit"] != expected_commit:
        fail("approval target commit does not match the release manifest")
    if not SHA256.fullmatch(document["release_sha256"]) or document["release_sha256"] != release_sha256:
        fail("approval release SHA-256 does not match the supplied archive")
    try:
        expires = datetime.fromisoformat(document["expires_at"].replace("Z", "+00:00"))
    except ValueError as error:
        fail(f"approval expiry is invalid: {error}")
    if expires.tzinfo != timezone.utc or expires <= now:
        fail("approval is expired")
    return document


def archive_members(archive: Path, stage):
    """Yield (relative, member, bundle) for every checked archive member, in order.

    Without an extraction there is no filesystem to refuse a member below a
    file or symlink, so the path topology is checked here: every parent must
    be a directory, and nothing may later replace an implied directory.
    """
    kinds: dict[str, str] = {}
    with archive.open("rb") as stream, tarfile.open(fileobj=stream, mode="r|gz") as bundle:
        for member in bundle:
            if member.name in (".", "./"):
                continue
            relative = stage.safe_relative(member.name)
            if relative in kinds and (kinds[relative] != "implied" or not member.isdir()):
                raise RuntimeError(f"duplicate archive member: {relative}")
            parts = relative.split("/")
            for index in range(1, len(parts)):
                parent = "/".join(parts[:index])
                if kinds.get(parent, "implied") not in ("dir", "implied"):
                    raise RuntimeError(f"archive member is below a non-directory: {relative}")
                kinds.setdefault(parent, "implied")
            kinds[relative] = "dir" if member.isdir() else "entry"
            yield relative, member, bundle


def candidate_bytes(raw: tuple, block: int) -> int:
    """Conservative candidate allocation without assuming directory packing.

    Charge one filesystem block for every directory entry, including dot
    entries. This deliberately overcounts packed directories and covers
    metadata layouts that differ from ext4. File data and symlinks are charged
    separately, with a 1% margin.
    """
    file_sizes, symlinks, directories = raw
    total = sum(-(-size // block) * block for size in file_sizes) + symlinks * block
    total += sum(len(records) + 2 for records in directories) * block
    return total + total // 100


def verify_archive_stream(archive: Path, stage) -> tuple[dict, bytes | None]:
    """Verify a release archive against its manifest without extracting it.

    The deployer needs the release identity and an early refusal of a bad
    archive. Staging still performs the single full extraction and its own
    on-disk verification, so this check streams the archive twice instead of
    writing another expanded copy of the release to disk (#1100).
    """
    manifest_bytes = None
    qualification_bytes = None
    for relative, member, bundle in archive_members(archive, stage):
        if relative in ("manifest.json", "qualification-evidence.json") and member.isfile():
            if member.size > 64 * 1024 * 1024:
                raise RuntimeError(f"release metadata is too large: {relative}")
            source = bundle.extractfile(member)
            data = source.read() if source else b""
            if relative == "manifest.json":
                manifest_bytes = data
            else:
                qualification_bytes = data
    if manifest_bytes is None:
        raise RuntimeError("release artifact is missing a regular manifest.json")
    try:
        manifest = json.loads(manifest_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError(f"invalid release manifest: {error}") from error
    if not isinstance(manifest, dict) or manifest.get("schema_version") != 1:
        raise RuntimeError("unsupported release manifest schema")
    for field in ("commit", "tree"):
        if not isinstance(manifest.get(field), str) or not SHA.fullmatch(manifest[field]):
            raise RuntimeError(f"manifest {field} is not a full lowercase SHA")
    if not isinstance(manifest.get("files"), list):
        raise RuntimeError("manifest files must be a list")

    expected: dict[str, dict] = {}
    for entry in manifest["files"]:
        path = entry.get("path") if isinstance(entry, dict) else None
        if not isinstance(path, str):
            raise RuntimeError("manifest file path is invalid")
        path = stage.safe_relative(path)
        if path == "manifest.json" or path in expected:
            raise RuntimeError(f"manifest contains duplicate or self-referential file: {path}")
        expected[path] = entry

    actual: set[str] = set()
    regular: dict[str, tuple[str, int]] = {}
    # Staging footprint, counted from the archive members themselves: data
    # blocks per regular file, one block per symlink (long targets need one),
    # and every directory sized by its entries (8-byte header plus the
    # 4-byte-aligned name, as in ext4), at least one block.
    # Per directory: [blocks, bytes used in the last block]; "." and ".." first.
    entry_bytes: dict[str, list[int]] = {}
    named: set[str] = set()

    def add_entry(directory: str, name: str) -> None:
        entry_bytes.setdefault(directory, []).append(8 + -(-len(name.encode()) // 4) * 4)

    add_entry("", ".")
    file_sizes: list[int] = []
    symlinks = 0
    footprint_inodes = 1
    transaction_header = None
    deployer_header = None
    for relative, member, bundle in archive_members(archive, stage):
        parts = relative.split("/")
        for index in range(1, len(parts) + 1):
            path = "/".join(parts[:index])
            if path in named:
                continue
            named.add(path)
            add_entry("/".join(parts[:index - 1]), parts[index - 1])
            if index < len(parts):
                entry_bytes.setdefault(path, [])
        if member.isdir():
            entry_bytes.setdefault(relative, [])
            continue
        if not member.islnk():
            footprint_inodes += 1
        if member.isfile():
            file_sizes.append(member.size)
        elif member.issym():
            symlinks += 1
        if member.issym():
            target = member.linkname
            resolved = os.path.normpath(os.path.join(os.path.dirname(relative), target))
            if os.path.isabs(target) or resolved == ".." or resolved.startswith("../"):
                raise RuntimeError(f"symlink escaped release root: {relative} -> {target}")
            entry = expected.get(relative)
            if not entry or entry.get("type") != "symlink" or target != entry.get("target"):
                raise RuntimeError(f"release symlink does not match manifest: {relative}")
            actual.add(relative)
            continue
        if member.islnk():
            linkname = member.linkname
            while linkname.startswith("./"):
                linkname = linkname[2:]
            source = regular.get(stage.safe_relative(linkname))
            if source is None:
                raise RuntimeError(f"hardlink target must be a preceding regular file: {relative} -> {linkname}")
            file_digest, size = source
        elif member.isfile():
            stream = bundle.extractfile(member)
            if stream is None:
                raise RuntimeError(f"unable to read archive member: {relative}")
            if relative == "scripts/rollout-agent-bridge.sh":
                transaction_header = stream.peek(512)[:512]
            elif relative == "scripts/agent-bridge-deploy.py":
                deployer_header = stream.peek(512)[:512]
            file_digest, size = stage.digest_stream(stream), member.size
        else:
            raise RuntimeError(f"unsupported archive member: {relative}")
        regular[relative] = (file_digest, size)
        if relative == "manifest.json":
            continue
        entry = expected.get(relative)
        if not entry or entry.get("type", "file") != "file":
            raise RuntimeError(f"release file is not in the manifest: {relative}")
        if file_digest != entry.get("sha256") or size != entry.get("size"):
            raise RuntimeError(f"release file hash or size mismatch: {relative}")
        actual.add(relative)
    if "manifest.json" not in regular:
        raise RuntimeError("release artifact is missing a regular manifest.json")
    footprint_inodes += len(entry_bytes)
    raw = (tuple(file_sizes), symlinks, tuple(tuple(records) for records in entry_bytes.values()))
    manifest = {**manifest, "_managed_transaction_api5": None if transaction_header is None else transaction_header.startswith(MANAGED_TRANSACTION_HEADER),
                "_standalone_desk_socket_api1": bool(transaction_header and transaction_header.startswith(DESK_SOCKET_ROLLOUT_HEADER)
                    and deployer_header and deployer_header.startswith(DESK_SOCKET_DEPLOYER_HEADER)),
                "_standalone_desk_http_api1": bool(transaction_header and transaction_header.startswith(DESK_HTTP_ROLLOUT_HEADER)
                    and deployer_header and deployer_header.startswith(DESK_HTTP_DEPLOYER_HEADER)),
                "_standalone_desk_native_api1": bool(transaction_header and transaction_header.startswith(DESK_NATIVE_ROLLOUT_HEADER)
                    and deployer_header and deployer_header.startswith(DESK_NATIVE_DEPLOYER_HEADER)),
                "_standalone_desk_sessions_api1": bool(transaction_header and transaction_header.startswith(DESK_SESSIONS_ROLLOUT_HEADER)
                    and deployer_header and deployer_header.startswith(DESK_SESSIONS_DEPLOYER_HEADER)),
                "_staging_footprint": (candidate_bytes(raw, STAGING_BLOCK_BYTES), footprint_inodes, archive.stat().st_size, raw)}
    if actual != set(expected):
        raise RuntimeError("release contents do not match the manifest")
    lock = expected.get("package-lock.json")
    if not lock or lock.get("sha256") != manifest.get("package_lock_sha256"):
        raise RuntimeError("package-lock hash binding is invalid")
    return manifest, qualification_bytes


MANAGED_TRANSACTION_HEADER = b"#!/usr/bin/env bash\n# AGENT_BRIDGE_ROLLOUT_INVENTORY_API=1\n# AGENT_BRIDGE_ROLLOUT_TRANSACTION_API=5\n"
DESK_SOCKET_CONTAINMENT_MARKER = b"# AGENT_BRIDGE_DESK_SOCKET_CONTAINMENT_API=1\n"
DESK_SOCKET_ROLLOUT_HEADER = MANAGED_TRANSACTION_HEADER + DESK_SOCKET_CONTAINMENT_MARKER
DESK_SOCKET_DEPLOYER_HEADER = b"#!/usr/bin/env python3\n" + DESK_SOCKET_CONTAINMENT_MARKER
DESK_HTTP_CONTAINMENT_MARKER = b"# AGENT_BRIDGE_DESK_HTTP_CONTAINMENT_API=1\n"
DESK_HTTP_ROLLOUT_HEADER = DESK_SOCKET_ROLLOUT_HEADER + DESK_HTTP_CONTAINMENT_MARKER
DESK_HTTP_DEPLOYER_HEADER = DESK_SOCKET_DEPLOYER_HEADER + DESK_HTTP_CONTAINMENT_MARKER
DESK_NATIVE_CONTAINMENT_MARKER = b"# AGENT_BRIDGE_DESK_NATIVE_CONTAINMENT_API=1\n"
DESK_NATIVE_ROLLOUT_HEADER = DESK_HTTP_ROLLOUT_HEADER + DESK_NATIVE_CONTAINMENT_MARKER
DESK_NATIVE_DEPLOYER_HEADER = DESK_HTTP_DEPLOYER_HEADER + DESK_NATIVE_CONTAINMENT_MARKER
DESK_SESSIONS_MARKER = b"# AGENT_BRIDGE_DESK_SESSIONS_API=1\n"
DESK_SESSIONS_ROLLOUT_HEADER = DESK_NATIVE_ROLLOUT_HEADER + DESK_SESSIONS_MARKER
DESK_SESSIONS_DEPLOYER_HEADER = DESK_NATIVE_DEPLOYER_HEADER + DESK_SESSIONS_MARKER
VERIFIED_MANIFESTS: dict[str, dict] = {}
STAGING_BLOCK_BYTES = 4096
DEFAULT_STAGING_SAFETY_RESERVE_BYTES = 268435456  # ROLLOUT_SAFETY_RESERVE_BYTES in rollout-agent-bridge.sh
STAGING_INODE_RESERVE = 1024


def filesystem_probe(path: Path) -> Path:
    probe = path
    while not probe.exists():
        parent = probe.parent
        if parent == probe:
            fail(f"unable to locate a filesystem for staging path: {path}")
        probe = parent
    return probe


def missing_directories(path: Path) -> list[Path]:
    missing: list[Path] = []
    probe = path
    while not probe.exists():
        if probe.is_symlink():
            fail(f"staging directory must not be a symlink: {probe}")
        missing.append(probe)
        parent = probe.parent
        if parent == probe:
            fail(f"unable to locate a parent for staging directory: {path}")
        probe = parent
    if probe.is_symlink() or not probe.is_dir():
        fail(f"staging directory parent is not a regular directory: {probe}")
    return missing


def in_handoff_spool(archive: Path) -> bool:
    """True for the root-owned durable handoff copy, which no caller can grow or replace."""
    try:
        relative = archive.relative_to(HANDOFF_ROOT)
    except ValueError:
        return False
    if len(relative.parts) != 2 or relative.parts[1] != "release.tar.gz":
        return False
    # Check every path component, not only the leaf and its parent. A safe
    # root-owned directory below a caller-writable ancestor can still be
    # renamed and replaced between admission and the legacy helper's snapshot.
    components = [Path("/")]
    current = Path("/")
    for part in (*HANDOFF_ROOT.parts[1:], *relative.parts):
        current = current / part
        components.append(current)
    for item in components:
        metadata = item.lstat()
        if stat.S_ISLNK(metadata.st_mode) or metadata.st_uid != 0 or metadata.st_mode & 0o022:
            return False
    return True


def snapshot_limit_args(stage_helper: Path, archive: Path, archive_sha256: str, production: bool) -> list[str]:
    """Bound release-stage's snapshot to the verified archive size.

    A bootstrap helper installed before the limit existed cannot bound it, so
    production then accepts only an archive that root alone can change, such as
    the root-owned handoff copy, and otherwise fails closed (#1100).
    """
    manifest = VERIFIED_MANIFESTS.get(archive_sha256)
    if manifest is None:
        fail("staging disk admission requires the verified release manifest")
    if getattr(staging_module(stage_helper), "SNAPSHOT_LIMIT_SUPPORTED", False):
        return ["--max-archive-bytes", str(manifest["_staging_footprint"][2])]
    if production and not in_handoff_spool(archive):
        fail("installed release-stage cannot bound its archive snapshot; bootstrap release-stage or deploy with --handoff")
    return []


def admit_staging(archive: Path, commit: str, archive_sha256: str, release_root: Path, production: bool,
                  handoff_directory: Path | None = None, authorization_directory: Path | None = None) -> None:
    """Refuse before writing, while services still run, unless one candidate fits (#1100).

    Charges, per filesystem, the expanded candidate (counted from the verified
    archive members, including directories and inodes), release-stage's archive
    snapshot and staging metadata in TMPDIR, plus the stage directory and
    provenance inode. Owner-request deployments also reserve the authorization
    record before materializing it. Handoffs charge the durable copy and its
    metadata. Each
    filesystem keeps the rollout safety reserve. An already staged release needs
    no new candidate, but release-stage still writes its snapshot.
    """
    if release_root.is_symlink() or (release_root.exists() and not release_root.is_dir()):
        fail("release root must be a regular directory")
    if production and not release_root.is_dir():
        fail("release root must already exist before staging")
    missing_release_dirs = missing_directories(release_root)
    missing_handoff_dirs = missing_directories(handoff_directory) if handoff_directory is not None else []
    missing_authorization_dirs = missing_directories(authorization_directory) if authorization_directory is not None else []
    manifest = VERIFIED_MANIFESTS.get(archive_sha256)
    if manifest is None or manifest.get("commit") != commit or "_staging_footprint" not in manifest:
        fail("staging disk admission requires the verified release manifest")
    footprint = manifest["_staging_footprint"]
    candidate_at_default, candidate_inodes, archive_bytes = footprint[:3]
    raw = footprint[3] if len(footprint) > 3 else None
    if archive.stat().st_size != archive_bytes:
        fail("release archive changed after verification")

    def blocks_of(path: Path) -> int:
        usage = os.statvfs(path)
        return max(usage.f_frsize, usage.f_bsize, STAGING_BLOCK_BYTES)

    def file_charge(size: int, block: int) -> int:
        return -(-size // block) * block

    # release-stage always snapshots the archive into TMPDIR before it checks
    # for an existing release, so only the candidate charge can be skipped.
    charges: list[tuple[Path, str, int]] = [(Path(tempfile.gettempdir()), "snapshot", 1)]
    if not (release_root / commit).exists():
        # candidate_inodes includes the extracted tree root and every archive
        # member. Staging creates one additional temporary directory and the
        # immutable provenance record alongside the published release.
        charges.append((release_root, "candidate", candidate_inodes + 2 + len(missing_release_dirs)))
    if handoff_directory is not None:
        # The archive, two optional authorization receipts, and atomic result
        # replacement may all allocate. Directory creation is charged below.
        charges.append((handoff_directory, "handoff", 0))
    if authorization_directory is not None:
        authorization = authorization_directory / f"deployment-authorization-{commit}.json"
        if not authorization.exists() and not authorization.is_symlink():
            charges.append((authorization_directory, "authorization", 1 + len(missing_authorization_dirs)))
    required: dict[int, list] = {}
    for path, kind, inodes in charges:
        probe = filesystem_probe(path)
        block = blocks_of(probe)
        if kind == "candidate":
            # Include release_root's temporary child entry and the provenance
            # record. Every missing directory needs its own block and room for
            # the entry in its parent directory.
            size = (candidate_bytes(raw, block) if raw is not None else candidate_at_default) + 2 * block
            size += len(missing_release_dirs) * 2 * block
        elif kind == "snapshot":
            # TemporaryFile may fall back to a named file when O_TMPFILE is
            # unavailable. Charge its parent-directory entry as well.
            size = file_charge(archive_bytes, block) + block
        elif kind == "authorization":
            # Reserve a block for the authorization record and another for its
            # parent-directory entry. Include any directory chain that the
            # owner-request path must materialize.
            size = 2 * block + len(missing_authorization_dirs) * 2 * block
        else:
            handoff_archive = handoff_directory / "release.tar.gz"
            if handoff_archive.exists():
                size = 0
                inodes = 0
            else:
                # The archive data and its parent-directory record.
                size = file_charge(archive_bytes, block) + block
                inodes = 1
            # Three possible new metadata files: result temporary, approval,
            # owner request. Reserve a data block and a parent entry block for
            # each, even when the optional receipt is absent on this request.
            size += 6 * block
            inodes += 3
            # Each absent directory needs a directory block and one parent
            # entry block, plus its own inode.
            size += len(missing_handoff_dirs) * 2 * block
            inodes += len(missing_handoff_dirs)
        entry = required.setdefault(probe.stat().st_dev, [probe, 0, 0])
        entry[1] += size
        entry[2] += inodes
    override = rollout_safety_reserve_override()
    reserve = int(override) if override else DEFAULT_STAGING_SAFETY_RESERVE_BYTES
    simulated_bytes = None if production else os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_AVAILABLE_BYTES")
    simulated_inodes = None if production else os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_AVAILABLE_INODES")
    for probe, size, inodes in required.values():
        usage = os.statvfs(probe)
        available = int(simulated_bytes) if simulated_bytes is not None else usage.f_bavail * usage.f_frsize
        free_inodes = int(simulated_inodes) if simulated_inodes is not None else usage.f_favail
        if available < size + reserve:
            raise DeploymentDeferred("release_disk_space_insufficient",
                                     f"staging disk admission refused: {probe} needs {size + reserve} bytes "
                                     f"({size} staging + {reserve} reserve) but {available} are available")
        # Filesystems without a fixed inode table report zero total inodes.
        if (usage.f_files or simulated_inodes is not None) and free_inodes < inodes + STAGING_INODE_RESERVE:
            raise DeploymentDeferred("release_disk_space_insufficient",
                                     f"staging disk admission refused: {probe} needs {inodes + STAGING_INODE_RESERVE} inodes "
                                     f"but {free_inodes} are available")


def validate_archive(archive: Path, approval: Path | None, now: datetime, production: bool, fixed_environment: str | None = None, stage_helper: Path | None = None) -> tuple[str, str, dict | None]:
    if archive.is_symlink() or not archive.is_file():
        fail("release archive must be a regular non-symlink file")
    release_sha256 = digest(archive)
    try:
        stage = staging_module(stage_helper or Path(__file__).with_name("release-stage.py"))
        manifest, qualification_bytes = verify_archive_stream(archive, stage)
        VERIFIED_MANIFESTS[release_sha256] = manifest
    except Exception as error:
        fail(f"release archive or manifest validation failed: {error}")
    if not SHA.fullmatch(manifest["commit"]):
        fail("release manifest commit is invalid")
    if production and qualification_bytes is None:
        fail("release archive must contain embedded qualification-evidence.json")
    if qualification_bytes is not None:
        try:
            qualification_document = json.loads(qualification_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            fail(f"embedded qualification evidence is invalid: {error}")
        if not isinstance(qualification_document, dict) or qualification_document.get("commit") != manifest["commit"] or qualification_document.get("tree") != manifest["tree"]:
            fail("embedded qualification evidence does not match the release manifest")
    approval_document = parse_approval(Path(approval), manifest["commit"], release_sha256, now, production, fixed_environment) if approval else None
    return manifest["commit"], release_sha256, approval_document


def parse_owner_request(path: Path, expected_commit: str, now: datetime, production: bool) -> dict:
    try:
        document = json.loads(secure_file(path, production).decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        fail(f"invalid owner deployment request: {error}")
    required = ("repository", "owner", "authenticated", "reference", "requested_at", "expires_at", "target_commit")
    if not isinstance(document, dict) or set(document) != set(required):
        fail("owner deployment request has an invalid shape")
    repository = document["repository"]
    owner = document["owner"]
    if not isinstance(repository, str) or not REPOSITORY_IDENTIFIER.fullmatch(repository):
        fail("owner deployment request repository is invalid")
    if not isinstance(owner, str) or not REPOSITORY_OWNER_IDENTIFIER.fullmatch(owner):
        fail("owner deployment request owner is invalid")
    if repository.partition("/")[0] != owner:
        fail("owner deployment request repository and owner do not match")
    if document["authenticated"] is not True:
        fail("owner deployment request is not authenticated")
    if not TOKEN.fullmatch(document["reference"]):
        fail("owner deployment request reference is invalid")
    if not SHA.fullmatch(document["target_commit"]) or document["target_commit"] != expected_commit:
        fail("owner deployment request target commit does not match the release manifest")
    requested_at = parse_utc_timestamp(document["requested_at"], "requested_at")
    expires_at = parse_utc_timestamp(document["expires_at"], "expires_at")
    if expires_at <= requested_at or requested_at > now or expires_at <= now:
        fail("owner deployment request is expired or not yet valid")
    return document


def materialize_owner_approval(owner_request: dict, commit: str, release_sha256: str, environment: str, directory: Path) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    output = directory / f"deployment-authorization-{commit}.json"
    document = {
        "environment": environment,
        "target_commit": commit,
        "release_sha256": release_sha256,
        "approval_reference": owner_request["reference"],
        "expires_at": owner_request["expires_at"],
    }
    content = (json.dumps(document, sort_keys=True) + "\n").encode("utf-8")
    if output.exists():
        if output.is_symlink() or output.read_bytes() != content:
            fail(f"owner authorization already exists with different content: {output}")
        return output
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    descriptor = os.open(output, flags, 0o600)
    try:
        os.write(descriptor, content)
    finally:
        os.close(descriptor)
    return output


def configured_value(config: Path, name: str) -> str:
    found = None
    for line in config.read_text(encoding="utf-8").splitlines():
        key, separator, value = line.partition("=")
        if separator and key == name:
            if found is not None:
                fail(f"private rollout configuration duplicates {name}")
            found = value
    if found is None:
        fail(f"private rollout configuration is missing {name}")
    return found


def verify_runtime_sudo(config: Path) -> None:
    runtime_user = configured_value(config, "runtime_user")
    if not USERNAME.fullmatch(runtime_user):
        fail("invalid runtime user in private rollout configuration")
    try:
        result = subprocess.run(
            [RUNUSER, "--user", runtime_user, "--", SUDO, "-k", "-n", "true"],
            check=False,
            capture_output=True,
            text=True,
            timeout=SUDO_CHECK_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired:
        fail("passwordless sudo verification timed out for the runtime account")
    except OSError as error:
        fail(f"passwordless sudo verification could not run: {error}")
    if result.returncode != 0:
        diagnostic = (result.stderr or "").strip()
        suffix = f": {diagnostic}" if diagnostic else ""
        fail(f"passwordless sudo check failed for the runtime account{suffix}")


def validate_private_file(path: Path, executable: bool) -> None:
    if path.is_symlink() or not path.is_file():
        fail(f"private deployer file is unavailable: {path}")
    metadata = path.stat()
    if metadata.st_uid != 0 or metadata.st_mode & 0o022:
        fail(f"private deployer file must be root-owned and non-writable: {path}")
    if executable and not metadata.st_mode & 0o111:
        fail(f"private deployer helper is not executable: {path}")


def validate_private_helper(path: Path) -> None:
    validate_private_file(path, True)


def preserve_metadata(tmp_path: Path, destination: Path) -> None:
    metadata = destination.stat()
    os.chmod(tmp_path, metadata.st_mode & 0o777)
    if os.geteuid() == 0:
        os.chown(tmp_path, metadata.st_uid, metadata.st_gid)


def stage_bytes_for_destination(data: bytes, destination: Path, prefix: str) -> tuple[Path, str]:
    descriptor, tmp_name = tempfile.mkstemp(dir=str(destination.parent), prefix=prefix)
    tmp_path = Path(tmp_name)
    expected_sha256 = hashlib.sha256(data).hexdigest()
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(data)
        preserve_metadata(tmp_path, destination)
        if digest(tmp_path) != expected_sha256:
            fail(f"staged file hash mismatch: {destination}")
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink()
        raise
    return tmp_path, expected_sha256


def stage_installed_helper(source: Path, destination: Path) -> tuple[Path, str]:
    if source.is_symlink() or not source.is_file():
        fail(f"release helper source is missing or not a regular file: {source}")
    if destination.is_symlink() or not destination.is_file():
        fail(f"privileged helper destination is missing or not a regular file: {destination}")
    return stage_bytes_for_destination(source.read_bytes(), destination, f".{destination.name}.new-")


def stage_snapshot(path: Path) -> tuple[Path, str]:
    if path.is_symlink() or not path.is_file():
        fail(f"cannot snapshot non-regular file: {path}")
    return stage_bytes_for_destination(path.read_bytes(), path, f".{path.name}.rollback-")


def staged_config_with_pins(config: Path, pins: dict[str, str]) -> tuple[Path, str]:
    lines = config.read_text(encoding="utf-8").splitlines()
    seen: set[str] = set()
    updated: list[str] = []
    for line in lines:
        key, separator, _value = line.partition("=")
        if separator and key in pins:
            updated.append(f"{key}={pins[key]}")
            seen.add(key)
        else:
            updated.append(line)
    for key, value in pins.items():
        if key not in seen:
            updated.append(f"{key}={value}")
    return stage_bytes_for_destination(("\n".join(updated) + "\n").encode("utf-8"), config, f".{config.name}.new-")


def publish_staged_file(tmp_path: Path, destination: Path, expected_sha256: str) -> None:
    os.replace(tmp_path, destination)
    if digest(destination) != expected_sha256:
        fail(f"published file hash mismatch: {destination}")


def helper_commit_fail_after() -> int:
    if os.environ.get("AGENT_BRIDGE_DEPLOY_TEST") != "1":
        return 0
    raw = os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_HELPER_COMMIT_FAIL_AFTER", "0")
    try:
        value = int(raw)
    except ValueError:
        fail("invalid helper commit failpoint")
    if value < 0:
        fail("invalid helper commit failpoint")
    return value


def refresh_privileged_helpers(release_dir: Path, config: Path, install_root: Path | None = None,
                               helper_map: tuple = HELPER_REFRESH_MAP) -> dict[str, str]:
    """Publish the release-owned helper cohort and its pins as one rollback
    transaction.

    All new helpers, old-helper rollback snapshots, the old config snapshot and
    the new config are staged before the first live path is replaced. If any
    helper publication, hash verification or config publication then fails, the
    complete old helper cohort and old config are restored and re-verified
    before the error escapes. rollout-agent-bridge is therefore never invoked
    against a mixed helper/pin cohort.
    """
    staged: list[dict[str, object]] = []
    config_backup: Path | None = None
    config_backup_sha256 = ""
    config_new: Path | None = None
    config_new_sha256 = ""
    mutation_started = False
    original_error: Exception | None = None
    try:
        for relative_source, destination_str, pin_key in helper_map:
            source = release_dir / relative_source
            destination = Path(destination_str)
            if install_root is not None:
                destination = install_root / destination.relative_to("/")
            replacement, replacement_sha256 = stage_installed_helper(source, destination)
            backup, backup_sha256 = stage_snapshot(destination)
            staged.append({
                "replacement": replacement,
                "replacement_sha256": replacement_sha256,
                "backup": backup,
                "backup_sha256": backup_sha256,
                "destination": destination,
                "pin_key": pin_key,
            })

        pins = {str(item["pin_key"]): str(item["replacement_sha256"]) for item in staged if item["pin_key"]}
        config_backup, config_backup_sha256 = stage_snapshot(config)
        config_new, config_new_sha256 = staged_config_with_pins(config, pins)

        fail_after = helper_commit_fail_after()
        mutation_started = True
        for index, item in enumerate(staged, start=1):
            publish_staged_file(
                item["replacement"],  # type: ignore[arg-type]
                item["destination"],  # type: ignore[arg-type]
                str(item["replacement_sha256"]),
            )
            if fail_after and index == fail_after:
                fail(f"test failpoint after helper commit {index}")

        if os.environ.get("AGENT_BRIDGE_DEPLOY_TEST") == "1" and os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_PIN_PUBLISH_FAIL") == "1":
            fail("test failpoint before pin publication")

        assert config_new is not None
        publish_staged_file(config_new, config, config_new_sha256)
        for item in staged:
            if digest(item["destination"]) != item["replacement_sha256"]:  # type: ignore[arg-type]
                fail(f"helper cohort verification failed: {item['destination']}")
        if digest(config) != config_new_sha256:
            fail("rollout config verification failed after helper refresh")
        return pins
    except Exception as error:
        original_error = error
        if mutation_started:
            rollback_errors: list[str] = []
            for item in staged:
                backup = item["backup"]
                destination = item["destination"]
                try:
                    if not isinstance(backup, Path) or not backup.exists():
                        raise RuntimeError("rollback snapshot is missing")
                    publish_staged_file(backup, destination, str(item["backup_sha256"]))  # type: ignore[arg-type]
                except Exception as rollback_error:
                    rollback_errors.append(f"{destination}: {rollback_error}")
            if config_backup is not None:
                try:
                    if not config_backup.exists():
                        raise RuntimeError("rollout config rollback snapshot is missing")
                    publish_staged_file(config_backup, config, config_backup_sha256)
                except Exception as rollback_error:
                    rollback_errors.append(f"{config}: {rollback_error}")
            if rollback_errors:
                raise RuntimeError(
                    f"privileged helper refresh failed ({error}); rollback also failed: {'; '.join(rollback_errors)}"
                ) from error
        raise
    finally:
        for item in staged:
            for key in ("replacement", "backup"):
                path = item.get(key)
                if isinstance(path, Path) and path.exists():
                    path.unlink()
        for path in (config_backup, config_new):
            if path is not None and path.exists():
                path.unlink()
        _ = original_error


def reject_root_test_overrides() -> None:
    test_override_keys = sorted(key for key in os.environ
                                if key.startswith("AGENT_BRIDGE_DEPLOY_TEST") or key.startswith("AGENT_BRIDGE_RELEASE_STAGE_TEST"))
    if os.geteuid() == 0 and test_override_keys:
        fail(f"test overrides are forbidden for root deployment: {', '.join(test_override_keys)}")


def absolute_input(path: Path) -> Path:
    return Path(os.path.abspath(os.fspath(path)))


def current_cgroup_has_unit(unit: str, cgroup_text: str | None = None) -> bool:
    if not DEPLOY_UNIT.fullmatch(unit):
        return False
    try:
        text = cgroup_text if cgroup_text is not None else Path("/proc/self/cgroup").read_text(encoding="utf-8")
    except OSError:
        return False
    for line in text.splitlines():
        cgroup_path = line.split(":", 2)[-1]
        if unit in cgroup_path.split("/"):
            return True
    return False


def deployment_lock_path(production: bool) -> Path:
    if production:
        return DEPLOY_LOCK
    override = os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_LOCK_FILE")
    if override:
        path = Path(override)
    else:
        root = os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_HELPER_ROOT") or os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT")
        if not root:
            fail("mutating test deployment requires a deploy lock root")
        path = Path(root) / ".agent-bridge-deploy.lock"
    if not path.is_absolute():
        fail("deployment lock path must be absolute")
    return path


@contextmanager
def _deployment_lock_descriptor(path: Path, production: bool, *, blocking: bool = True, marker: str | None = None):
    if production:
        parent = path.parent.lstat()
        # /run/lock may be root-owned sticky-writable; root's lock inode
        # cannot be replaced by another UID once present.
        if (not stat.S_ISDIR(parent.st_mode) or parent.st_uid != 0
                or (parent.st_mode & 0o022 and not parent.st_mode & stat.S_ISVTX)):
            fail("unsafe deployment lock directory")
    flags = os.O_RDWR | os.O_CREAT | os.O_CLOEXEC | os.O_NOFOLLOW
    try:
        descriptor = os.open(path, flags, 0o600)
    except OSError as error:
        fail(f"unable to open deployment lock safely: {error}")
    try:
        metadata = os.fstat(descriptor)
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1:
            fail("deployment lock must be a single-link regular file")
        if production and metadata.st_uid != 0:
            fail("deployment lock must be root-owned")
        if metadata.st_mode & 0o022:
            fail("deployment lock must not be group/world writable")
        if marker:
            Path(marker).touch()
        fcntl.flock(descriptor, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        yield descriptor
    finally:
        # Close, not explicit LOCK_UN: a future offline helper may inherit the
        # same locked description and must retain exclusion until it exits.
        os.close(descriptor)


def managed_rollout_owner_present(production: bool) -> bool:
    # No existing legacy path publishes this directory. Once the receipt owner
    # exists (even accepted), legacy refresh/recovery cannot own new mutations.
    config = ROLLOUT_CONFIG if production else os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_ROLLOUT_CONFIG")
    if config is None:
        return False
    parent = Path(config).parent
    info = parent.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o022 or (production and info.st_uid != 0):
        fail("unsafe rollout receipt parent")
    try:
        (parent / "rollout-transaction").lstat()
    except FileNotFoundError:
        return False
    return True


def _require_legacy_rollout_owner(production: bool) -> None:
    if managed_rollout_owner_present(production):
        fail("managed rollout receipt requires transaction owner; use --handoff or --resume-pending")


@contextmanager
def exclusive_deployment_lock(production: bool):
    marker = os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_LOCK_ATTEMPT_MARKER") if not production else None
    with _deployment_lock_descriptor(deployment_lock_path(production), production, marker=marker):
        _require_legacy_rollout_owner(production)
        yield


# Receipt-bound transaction foundation. The only production owner is the
# existing installed detached root deployer; no separate command or flag.
# First adoption remains blocked until its Platform authority is provable.
def read_transaction_configuration(config: Path) -> dict:
    validate_private_file(config, False)
    content = config.read_bytes()
    lines = content.decode("utf-8").splitlines()
    values: dict[str, str] = {}
    units: list[str] = []
    databases: list[str] = []
    pins = {pin for _, _, pin in HELPER_REFRESH_MAP} | {"release_stage_sha256"}
    keys = pins | {"release_root", "current_pointer", "environment", "runtime_user", "node_bin", "backup_dir", "log_dir"}
    for line in lines:
        if not line or line.startswith("#"):
            continue
        key, sep, value = line.partition("=")
        if not sep or not value:
            raise RolloutReceiptError("invalid fixed rollout configuration")
        if key == "unit": units.append(value)
        elif key == "database": databases.append(value)
        elif key in keys and key not in values: values[key] = value
        # Legacy project_dir/legacy_database relocation requires the existing
        # compatibility migration first; the managed owner never guesses it.
        else: raise RolloutReceiptError("unsupported or duplicate fixed rollout configuration")
    if set(values) != keys or not all(SHA256.fullmatch(values[pin]) for pin in pins):
        raise RolloutReceiptError("incomplete fixed rollout configuration")
    # Match the existing roll-out owner ALLOWED_UNITS: current installer
    # services plus the legacy unified bot/retired health inputs. Neither
    # the control plane nor cleanup/other units belong to this inventory.
    allowed_units = {
        "agent-bridge-discord-interactive.service", "agent-bridge-slack-interactive.service",
        "agent-bridge-bot.service", "agent-bridge-health.service",
        "agent-bridge-interactive.service", "agent-bridge-outward-capacity.service",
    }
    if not units or len(set(units)) != len(units) or not set(units) <= allowed_units:
        raise RolloutReceiptError("invalid fixed rollout units")
    if not databases or len(set(databases)) != len(databases):
        raise RolloutReceiptError("invalid fixed rollout databases")
    for value in [*databases, *(values[key] for key in ("release_root", "node_bin", "backup_dir", "log_dir"))]:
        if not os.path.isabs(value) or any(c.isspace() for c in value) or os.path.realpath(value) != value:
            raise RolloutReceiptError("noncanonical fixed rollout path")
    release_root=Path(values["release_root"])
    current=Path(values["current_pointer"])
    if current!=release_root/"current":
        raise RolloutReceiptError("invalid fixed release layout")
    if not USERNAME.fullmatch(values["runtime_user"]) or not TOKEN.fullmatch(values["environment"]):
        raise RolloutReceiptError("invalid fixed rollout identity")
    # This profile may select runtime-owned executables. The fixed managed
    # root owner may never run them as UID zero, even via a different name.
    if values["runtime_user"] == "root":
        raise RolloutReceiptError("managed runtime account must exist and be nonroot")
    if os.geteuid() == 0:
        try:
            account = pwd.getpwnam(values["runtime_user"])
        except (KeyError, OSError) as exc:
            raise RolloutReceiptError("managed runtime account must exist and be nonroot") from exc
        if account.pw_uid <= 0:
            raise RolloutReceiptError("managed runtime account must exist and be nonroot")
    return {"config":config,"configSha256":hashlib.sha256(content).hexdigest(),"values":values,
            "units":units,"databases":databases,"release_root":release_root,"current":current}


def read_transaction_profile(config: Path) -> dict:
    profile = read_transaction_configuration(config)
    if not profile["release_root"].is_dir() or not profile["current"].is_symlink():
        raise RolloutReceiptError("invalid fixed release layout")
    return profile


def validate_transaction_inventory(profile: dict, roles: list[dict], units: list[str], recovery: bool = False) -> None:
    # Logical roles come from the existing authoritative discovery/readback,
    # never from basename guesses. Bind that ordered physical inventory to the
    # trusted configured allowlist before publishing or recovering a receipt.
    if units!=profile["units"] or [r["path"] for r in roles]!=profile["databases"]:
        raise RolloutReceiptError("physical rollout inventory differs from fixed profile")
    for index, role in enumerate(roles):
        if role["databaseIndex"]!=index:
            raise RolloutReceiptError("invalid physical database slot")
        path=Path(role["path"])
        info,parent=path.lstat(),path.parent.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or not stat.S_ISDIR(parent.st_mode)
            or (info.st_uid,info.st_gid)!=(role["databaseUid"],role["databaseGid"])
            or (parent.st_dev,parent.st_ino,parent.st_uid,parent.st_gid)!=(role["parentDevice"],role["parentInode"],role["parentUid"],role["parentGid"])
            or stat.S_IMODE(info.st_mode) not in ((role["mode"],0) if recovery else (role["mode"],))
            or stat.S_IMODE(parent.st_mode) not in ((role["parentMode"],role["parentMode"]&~0o222) if recovery else (role["parentMode"],))):
            raise RolloutReceiptError("physical rollout database metadata changed")


def validate_managed_associations(inventory: dict, profile: dict) -> None:
    # One private mapping from effective discovery to precontainment/recovery.
    roles = {role["path"]: role["role"] for role in inventory["roles"]}
    units = profile["units"]
    primary, autonomy, resolving, auxiliary = (inventory[key] for key in
        ("primaryByUnit", "autonomyByUnit", "resolvingUnits", "auxiliaryUnits"))
    # Only the fixed private guest profile admits known inactive roles.
    # A present DB with no writer unit is still protected by the shared
    # containment/backup inventory, never attributed to a fabricated unit.
    guest = profile["config"] == GUEST_BRIDGE_ENV
    unbound = {str(GUEST_DB_ROOT/name) for name in ("worker.sqlite", "health.sqlite")} if guest else set()
    if guest and (
            any(roles[path] != GUEST_DB_ROLES.get(Path(path).name) or Path(path).parent != GUEST_DB_ROOT for path in roles)
            or not isinstance(primary,dict) or autonomy or auxiliary
            or primary.get("agent-bridge-outward-capacity.service") != str(GUEST_DB_ROOT/"interactive.sqlite")
            or any(unit not in GUEST_UNIT_DATABASE or path != str(GUEST_DB_ROOT/GUEST_UNIT_DATABASE[unit])
                   for unit,path in primary.items())):
        raise RolloutReceiptError("invalid fixed guest database associations")
    if (not all(isinstance(value, dict) for value in (primary, autonomy, resolving))
            or set(primary) != set(units) or not set(autonomy) <= set(units)
            or set(resolving) != set(roles)
            or any(not isinstance(path, str) or path not in roles for path in primary.values())
            or any(not isinstance(path, str) or path not in roles or roles[path] != "interactive"
                   or primary[unit] == path for unit, path in autonomy.items())
            or any(resolving[path] != [unit for unit in units if primary[unit] == path or autonomy.get(unit) == path]
                   or (not resolving[path] and path not in unbound) for path in roles)):
        raise RolloutReceiptError("invalid managed database associations")
    if (not isinstance(auxiliary, list) or len(auxiliary) > 1
            or any(not isinstance(item, dict) or set(item) != {"unit", "parent", "enabled"}
                   or item["unit"] != "agent-bridge-remote-mcp.service"
                   or not isinstance(item["parent"], str) or item["parent"] not in primary
                   or roles[primary[item["parent"]]] != "interactive" or type(item["enabled"]) is not bool
                   for item in auxiliary)):
        raise RolloutReceiptError("invalid managed auxiliary writer")


def verify_prior_helper_cohort(profile: dict, previous: str, *, require_installed: bool = True, require_root_tree: bool = False) -> str:
    # The bootstrap staging helper is independently pinned, not refreshed from
    # release source. Release-owned helpers must match *both* config pins and
    # the exact retained old artifact, not a mixed currently installed cohort.
    if not SHA.fullmatch(previous) or digest(profile["config"])!=profile["configSha256"]:
        raise RolloutReceiptError("previous rollout configuration changed")
    validate_private_helper(RELEASE_STAGE_HELPER)
    stage=staging_module(RELEASE_STAGE_HELPER,profile["values"]["release_stage_sha256"])
    if getattr(stage, "DURABLE_STAGING_SUPPORTED", None) is not True:
        raise RolloutReceiptError("managed durable staging compatibility floor unavailable")
    root=stage.validate_release_root(profile["release_root"])
    prior=root/previous
    artifact = retained_provenance_digest(stage, root, previous)
    if (require_installed or os.geteuid() != 0) and not require_root_tree:
        stage.validate_existing(prior,root,previous,artifact)
    else:
        verify_immutable_retained_release(stage,root,previous,artifact)
    # The legacy installed cohort is a first-entry floor, not a second
    # managed authority. After takeover the verified retained artifact
    # and pinned bootstrap helper own every effect.
    if not require_installed:
        return artifact
    for relative, installed, pin in HELPER_REFRESH_MAP:
        path=Path(installed)
        validate_private_helper(path)
        expected=profile["values"][pin]
        if digest(path)!=expected or digest(prior/relative)!=expected:
            raise RolloutReceiptError("previous release helper cohort mismatch")
    return artifact


@contextmanager
def handoff_deployment_lock(production: bool, adoption_fd: int | None = None):
    # Handoff admission/readback and the actual detached worker share the
    # existing ordered lock inodes. Legacy mutation keeps its existing owner.
    # Never choose legacy after any managed owner directory exists.
    marker = os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_LOCK_ATTEMPT_MARKER") if not production else None
    with _deployment_lock_descriptor(deployment_lock_path(production), production, marker=marker) as deploy_fd:
        if adoption_fd is not None:
            if not production:
                raise RolloutReceiptError("managed adoption requires root-owned guard")
            require_held_flock(adoption_fd)
        if adoption_fd is None and (not production or not managed_rollout_owner_present(production)):
            _require_legacy_rollout_owner(production)
            yield None
            return
        with _deployment_lock_descriptor(ROLLOUT_LOCK,True,blocking=False) as rollout_fd:
            profile=read_transaction_profile(ROLLOUT_CONFIG)
            owner=RolloutReceiptStore(profile,((DEPLOY_LOCK,deploy_fd),(ROLLOUT_LOCK,rollout_fd)))
            if owner.read() is None and adoption_fd is None:
                raise RolloutReceiptError("managed transaction adoption authority unavailable")
            yield owner


def managed_inventory_source(release: Path) -> Path:
    # Only a manifest-validated immutable artifact reaches this check. Never
    # source a pre-floor helper: those execute the rollout at top level.
    helper = release / "scripts/rollout-agent-bridge.sh"
    # Staging validates manifest contents and immutability. Executing root
    # source additionally requires actual owned, non-writable regular paths.
    for directory in (release, helper.parent):
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o222:
            raise RolloutReceiptError("unsafe managed inventory source directory")
    info = helper.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o222:
        raise RolloutReceiptError("unsafe managed inventory source")
    with helper.open("rb") as stream:
        header = stream.read(256)
    if not header.startswith(b"#!/usr/bin/env bash\n# AGENT_BRIDGE_ROLLOUT_INVENTORY_API=1\n"):
        raise RolloutReceiptError("managed rollout inventory compatibility floor unavailable")
    return helper


def managed_containment_source(release: Path) -> Path:
    helper = managed_inventory_source(release)
    with helper.open("rb") as stream:
        header = stream.read(256)
    if not header.startswith(MANAGED_TRANSACTION_HEADER):
        raise RolloutReceiptError("managed transaction compatibility floor unavailable")
    return helper


def managed_readback_environment(owner) -> dict[str, str]:
    if owner.uid != 0:
        return os.environ.copy()
    environment = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}
    reserve = rollout_safety_reserve_override()
    if reserve is not None:
        environment[ROLLOUT_SAFETY_RESERVE_ENV] = reserve
    return environment


def read_guest_stdin_identity(stream=None) -> str:
    source = sys.stdin if stream is None else stream
    raw = source.read(129)
    if isinstance(raw, bytes):
        try:
            raw = raw.decode("ascii")
        except UnicodeDecodeError as exc:
            raise RolloutReceiptError("guest installation identity must be valid ASCII UUID") from exc
    if len(raw) > 128 or "\0" in raw:
        raise RolloutReceiptError("guest installation identity invalid")
    lines = [line for line in raw.splitlines() if line != ""]
    if len(lines) != 1 or not receipt_matches(lines[0], GUEST_UUID_PATTERN):
        raise RolloutReceiptError("guest installation identity invalid")
    return lines[0]


def read_guest_snapshot_file(path: Path, uid: int) -> tuple[bytes, dict]:
    raw = read_trusted_bytes(path, uid, GUEST_SNAPSHOT_MAX_BYTES, private=True)
    try:
        document = json.loads(raw.decode("utf-8"), object_pairs_hook=no_duplicate_keys)
    except (UnicodeDecodeError, ValueError, RolloutReceiptError) as exc:
        raise RolloutReceiptError("invalid guest rollout snapshot") from exc
    if not isinstance(document, dict) or set(document) != GUEST_SNAPSHOT_FIELDS:
        raise RolloutReceiptError("invalid guest rollout snapshot schema")
    return raw, document


def validate_guest_snapshot(raw: bytes, document: dict, installation_identity: str, *, snapshot_path: Path | None = None) -> dict:
    if not receipt_matches(installation_identity, GUEST_UUID_PATTERN):
        raise RolloutReceiptError("guest installation identity invalid")
    if type(document.get("schemaVersion")) is not int or document["schemaVersion"] != 1:
        raise RolloutReceiptError("unsupported guest rollout snapshot version")
    environment = document["environment"]
    runtime_user = document["runtimeUser"]
    if not isinstance(environment, str) or not TOKEN.fullmatch(environment):
        raise RolloutReceiptError("invalid guest rollout environment")
    if not isinstance(runtime_user, str) or not USERNAME.fullmatch(runtime_user) or runtime_user == "root":
        raise RolloutReceiptError("managed runtime account must exist and be nonroot")
    if os.geteuid() == 0:
        try:
            account = pwd.getpwnam(runtime_user)
        except (KeyError, OSError) as exc:
            raise RolloutReceiptError("managed runtime account must exist and be nonroot") from exc
        if account.pw_uid <= 0:
            raise RolloutReceiptError("managed runtime account must exist and be nonroot")
    if not isinstance(document["releaseStageSha256"], str) or not SHA256.fullmatch(document["releaseStageSha256"]):
        raise RolloutReceiptError("invalid guest release stage helper pin")
    for field in ("nodeBin", "backupDir", "logDir", "releaseRoot", "currentPointer"):
        value = document[field]
        if not isinstance(value, str) or not os.path.isabs(value) or any(c.isspace() for c in value):
            raise RolloutReceiptError("noncanonical guest rollout path")
    release_root = Path(document["releaseRoot"])
    current = Path(document["currentPointer"])
    if os.geteuid() == 0 and (release_root != GUEST_RELEASE_ROOT or Path(document["logDir"]) != GUEST_LOG_DIR):
        raise RolloutReceiptError("guest rollout paths differ from fixed profile")
    if current != release_root / "current":
        raise RolloutReceiptError("invalid fixed guest release layout")
    for value in (document["nodeBin"], document["backupDir"], document["logDir"], document["releaseRoot"]):
        if os.path.realpath(value) != value:
            raise RolloutReceiptError("noncanonical guest rollout path")
    units = document["units"]
    cohort = document["activeRestartCohort"]
    databases = document["databases"]
    roles = document["roles"]
    primary_by_unit = document["primaryByUnit"]
    effective_env = document["effectiveEnvironment"]
    if (not isinstance(units, list) or not units or any(not isinstance(u, str) for u in units)
            or len(set(units)) != len(units) or GUEST_REQUIRED_UNIT not in units
            or any(u in GUEST_RETIRED_UNITS or u not in GUEST_UNIT_DATABASE for u in units)):
        raise RolloutReceiptError("invalid guest rollout unit inventory")
    if (not isinstance(cohort, list) or any(not isinstance(u, str) for u in cohort)
            or len(set(cohort)) != len(cohort) or not set(cohort) <= set(units)
            or GUEST_REQUIRED_UNIT not in cohort):
        raise RolloutReceiptError("invalid guest active restart cohort")
    if (not isinstance(databases, list) or not databases or any(not isinstance(p, str) for p in databases)
            or len(set(databases)) != len(databases)
            or str(GUEST_DB_ROOT / "interactive.sqlite") not in databases
            or any(Path(p).parent != GUEST_DB_ROOT or Path(p).name not in GUEST_DB_ROLES for p in databases)):
        raise RolloutReceiptError("invalid guest rollout database inventory")
    if (not isinstance(roles, dict) or set(roles) != set(databases)
            or any(roles[p] != GUEST_DB_ROLES[Path(p).name] for p in databases)):
        raise RolloutReceiptError("invalid guest database role mapping")
    if (not isinstance(primary_by_unit, dict) or set(primary_by_unit) != set(units)
            or any(primary_by_unit[u] != str(GUEST_DB_ROOT / GUEST_UNIT_DATABASE[u]) for u in units)):
        raise RolloutReceiptError("invalid guest unit database mapping")
    if not isinstance(effective_env, dict):
        raise RolloutReceiptError("invalid guest effective environment")
    snapshot_sha256 = hashlib.sha256(raw).hexdigest()
    identity_sha256 = hashlib.sha256(installation_identity.encode()).hexdigest()
    values = {
        "release_root": str(release_root),
        "current_pointer": str(current),
        "environment": environment,
        "runtime_user": runtime_user,
        "node_bin": document["nodeBin"],
        "backup_dir": document["backupDir"],
        "log_dir": document["logDir"],
        "release_stage_sha256": document["releaseStageSha256"],
    }
    config_sha256 = digest(GUEST_BRIDGE_ENV)
    profile = {
        "config": GUEST_BRIDGE_ENV,
        "configSha256": config_sha256,
        "values": values,
        "units": list(units),
        "databases": list(databases),
        "release_root": release_root,
        "current": current,
        "installationIdentity": installation_identity,
        "installationIdentitySha256": identity_sha256,
        "guestSnapshot": {
            "projectionSha256": snapshot_sha256,
            "activeRestartCohort": list(cohort),
            "roles": dict(roles),
            "primaryByUnit": dict(primary_by_unit),
            "effectiveEnvironment": dict(effective_env),
        },
        "guestSnapshotSha256": snapshot_sha256,
        "guestSnapshotPath": snapshot_path,
    }
    return profile


def read_guest_inventory_from_snapshot(owner, *, contained_roles: list[dict] | None = None, recovery: bool = False) -> dict:
    profile = owner.profile
    snapshot = profile["guestSnapshot"]
    role_by_path = snapshot["roles"]
    primary_by_unit = dict(snapshot["primaryByUnit"])
    resolved = {path: [unit for unit in profile["units"] if primary_by_unit[unit] == path] for path in profile["databases"]}
    if contained_roles is not None:
        validate_transaction_inventory(profile, contained_roles, profile["units"], recovery=True)
        for role in contained_roles:
            path = Path(role["path"])
            if not recovery and (stat.S_IMODE(path.lstat().st_mode) != 0 or stat.S_IMODE(path.parent.lstat().st_mode) != role["parentMode"]):
                raise RolloutReceiptError("managed forward inventory is not contained")
        roles = [{**role, "role": role_by_path[role["path"]]} for role in contained_roles]
    else:
        roles = []
        for index, path in enumerate(profile["databases"]):
            source = Path(path)
            database, parent = source.lstat(), source.parent.lstat()
            roles.append({
                "databaseIndex": index, "role": role_by_path[path], "path": path,
                "mode": stat.S_IMODE(database.st_mode), "databaseUid": database.st_uid, "databaseGid": database.st_gid,
                "parentDevice": parent.st_dev, "parentInode": parent.st_ino, "parentMode": stat.S_IMODE(parent.st_mode),
                "parentUid": parent.st_uid, "parentGid": parent.st_gid,
            })
        if not all(valid_role(role) for role in roles):
            raise RolloutReceiptError("invalid managed physical inventory")
        validate_transaction_inventory(profile, roles, profile["units"])
    inventory = {
        "roles": roles, "resolvingUnits": resolved, "primaryByUnit": primary_by_unit,
        "autonomyByUnit": {}, "auxiliaryUnits": [],
    }
    validate_managed_associations(inventory, profile)
    return inventory


def read_managed_inventory(owner, previous_root: Path, candidate_root: Path, *, contained_roles: list[dict] | None = None, recovery: bool = False) -> dict:
    profile = owner.profile
    if "guestSnapshot" in profile:
        return read_guest_inventory_from_snapshot(owner, contained_roles=contained_roles, recovery=recovery)
    managed_inventory_source(previous_root)
    helper = managed_inventory_source(candidate_root)
    log_dir = Path(profile["values"]["log_dir"])
    info = log_dir.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner.uid or info.st_mode & 0o077:
        raise RolloutReceiptError("unsafe private inventory evidence directory")
    # The source-only function is the existing inventory owner. The Bash
    # child has no arbitrary operational invocation, no inherited lock
    # authority, and its private diagnostics do not enter the public receipt.
    with tempfile.TemporaryDirectory(prefix=".rollout-inventory-", dir=log_dir) as scratch:
        environment = managed_readback_environment(owner)
        result = subprocess.run([
            "/usr/bin/bash", "-c", 'set -Eeuo pipefail; source "$1"; shift; managed_rollout_inventory "$@"',
            "bash", str(helper), str(profile["current"]), str(previous_root), str(candidate_root),
            profile["values"]["runtime_user"], str(Path(scratch) / "evidence"),
            str(len(profile["units"])), *profile["units"], *profile["databases"],
        ], check=False, capture_output=True, env=environment, timeout=60)
    if result.returncode or not 0 < len(result.stdout) <= TRANSACTION_MAX_BYTES:
        raise RolloutReceiptError("managed effective inventory readback refused")
    fields = result.stdout.decode("utf-8").split("\0")
    if fields[-1] != "" or (len(fields) - 1) % 4:
        raise RolloutReceiptError("invalid managed inventory readback")
    resolved = {path: [] for path in profile["databases"]}
    role_by_path = {}
    primary_by_unit = {}
    autonomy_by_unit = {}
    auxiliary = []
    for index in range(0, len(fields) - 1, 4):
        kind, path, unit, role = fields[index:index + 4]
        if kind in ("db", "autonomy"):
            if path not in resolved or unit not in profile["units"] or role not in TRANSACTION_ROLES:
                raise RolloutReceiptError("invalid managed database association")
            association = primary_by_unit if kind == "db" else autonomy_by_unit
            if (unit in association or unit in resolved[path]
                    or (kind == "autonomy" and role != "interactive")
                    or (path in role_by_path and role_by_path[path] != role)):
                raise RolloutReceiptError("ambiguous managed database association")
            association[unit] = path
            role_by_path[path] = role
            resolved[path].append(unit)
        elif kind == "aux":
            if auxiliary or path != "agent-bridge-remote-mcp.service" or unit not in profile["units"] or role not in ("0", "1"):
                raise RolloutReceiptError("invalid managed auxiliary writer")
            auxiliary.append({"unit": path, "parent": unit, "enabled": role == "1"})
        else:
            raise RolloutReceiptError("invalid managed inventory record")
    if not all(resolved.values()) or set(primary_by_unit) != set(profile["units"]):
        raise RolloutReceiptError("incomplete managed effective inventory")
    if contained_roles is not None:
        # Re-read the effective associations while mode000 is intentional.
        # The digest-bound original metadata remains the authority; do not
        # manufacture an original mode from the contained file's mode.
        validate_transaction_inventory(profile, contained_roles, profile["units"], recovery=True)
        for role in contained_roles:
            path = Path(role["path"])
            if not recovery and (stat.S_IMODE(path.lstat().st_mode) != 0 or stat.S_IMODE(path.parent.lstat().st_mode) != role["parentMode"]):
                raise RolloutReceiptError("managed forward inventory is not contained")
        roles = [{**role, "role": role_by_path[role["path"]]} for role in contained_roles]
    else:
        roles = []
        for index, path in enumerate(profile["databases"]):
            source = Path(path)
            database, parent = source.lstat(), source.parent.lstat()
            roles.append({
                "databaseIndex": index, "role": role_by_path[path], "path": path,
                "mode": stat.S_IMODE(database.st_mode), "databaseUid": database.st_uid, "databaseGid": database.st_gid,
                "parentDevice": parent.st_dev, "parentInode": parent.st_ino, "parentMode": stat.S_IMODE(parent.st_mode),
                "parentUid": parent.st_uid, "parentGid": parent.st_gid,
            })
        if not all(valid_role(role) for role in roles):
            raise RolloutReceiptError("invalid managed physical inventory")
        validate_transaction_inventory(profile, roles, profile["units"])
    # The same unit may resolve a primary and a secondary interactive DB.
    # The protected launcher must use the actual primary, not infer by role,
    # order or filename from the physical inventory.
    inventory = {"roles": roles, "resolvingUnits": resolved, "primaryByUnit": primary_by_unit,
                 "autonomyByUnit": autonomy_by_unit, "auxiliaryUnits": auxiliary}
    validate_managed_associations(inventory, profile)
    return inventory


def managed_db_args(inventory: dict) -> list[str]:
    roles = inventory["roles"]
    resolving_units = inventory["resolvingUnits"]
    args = []
    for role in roles:
        path = role["path"]
        if "=" in path:  # Existing rollout-db association syntax is PATH=VALUE.
            raise RolloutReceiptError("unsupported managed database association path")
        args.extend(("--db", path))
    for path, units in resolving_units.items():
        for unit in units:
            args.extend(("--resolving-unit", f"{path}={unit}"))
    for role in roles:
        args.extend(("--database-role", f'{role["path"]}={role["role"]}'))
    return args


def verify_guest_readable_database_provenance(owner, release: Path, inventory: dict) -> None:
    # The caller has already verified the exact immutable release. Reuse the
    # production startup's read-only comparator, without first-boot writes,
    # exposing UUID in argv, or giving runtime children the root lock FD.
    profile = owner.profile
    identity = profile.get("installationIdentity")
    if (profile["config"] != GUEST_BRIDGE_ENV
            or not receipt_matches(identity,r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")):
        raise RolloutReceiptError("guest installation provenance unavailable")
    owner._require_lock()
    validate_transaction_inventory(profile,inventory["roles"],profile["units"])
    validate_managed_associations(inventory,profile)
    environment = managed_readback_environment(owner)
    environment["AGENT_BRIDGE_INSTALLATION_ID"] = identity
    runtime = profile["values"]["runtime_user"]
    runuser = "/usr/sbin/runuser"
    if owner.uid == 0:
        if pwd.getpwnam(runtime).pw_uid <= 0:
            raise RolloutReceiptError("guest provenance runtime user is unverified")
    else:
        test_root = environment.get("AGENT_BRIDGE_ROLLOUT_TEST_ROOT")
        if not test_root:
            raise RolloutReceiptError("guest provenance readback requires root")
        runuser = str(Path(test_root)/"bin/runuser")
    entry = release/"dist/db.js"
    info = entry.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != owner.uid or info.st_mode & 0o222
            or Path(os.path.realpath(entry)) != entry):
        raise RolloutReceiptError("guest compiled provenance helper is unverified")
    program = """
import Database from "better-sqlite3";
import { assertDatabaseInstallationProvenance } from "./dist/db.js";
const argv=process.argv.slice(1);
if (!argv.length || argv.length % 2) process.exit(2);
for (let i=0;i<argv.length;i+=2) {
  const raw=new Database(argv[i],{readonly:true,fileMustExist:true});
  try { assertDatabaseInstallationProvenance(raw,argv[i],process.env.AGENT_BRIDGE_INSTALLATION_ID,argv[i+1]); }
  finally { raw.close(); }
}
"""
    args = [part for role in inventory["roles"] for part in (role["path"],role["role"])]
    try:
        result = subprocess.run([runuser,"--user",runtime,"--",profile["values"]["node_bin"],
                                 "--input-type=module","-e",program,*args],
                                cwd=release,env=environment,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                                timeout=30,check=False)
    except (OSError,subprocess.SubprocessError) as exc:
        raise RolloutReceiptError("guest database provenance unverified") from exc
    if result.returncode:
        raise RolloutReceiptError("guest database provenance unverified")


def read_managed_db_preflight(owner, candidate_root: Path, inventory: dict) -> dict:
    profile = owner.profile
    roles = inventory["roles"]
    resolving_units = inventory["resolvingUnits"]
    args = managed_db_args(inventory)
    node = Path(profile["values"]["node_bin"])
    tsx = candidate_root / "node_modules/tsx/dist/cli.mjs"
    tool = candidate_root / "scripts/rollout-db.ts"
    if node.is_symlink() or not node.is_file() or not os.access(node, os.X_OK) or any(
            path.is_symlink() or not path.is_file() for path in (tsx, tool)):
        raise RolloutReceiptError("managed rollout database tool unavailable")
    environment = managed_readback_environment(owner)
    runuser = "/usr/sbin/runuser"
    if owner.uid != 0:
        test_root = environment.get("AGENT_BRIDGE_ROLLOUT_TEST_ROOT")
        if not test_root:
            raise RolloutReceiptError("managed rollout database preflight requires root")
        runuser = str(Path(test_root) / "bin/runuser")
    helper = managed_inventory_source(candidate_root)
    version = subprocess.run(["/usr/bin/bash", "-c", 'set -Eeuo pipefail; source "$1"; shift; managed_node_security_floor "$@"',
                              "bash", str(helper), str(node), runuser, profile["values"]["runtime_user"]],
                             env=environment, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if version.returncode:
        raise RolloutReceiptError("configured Node security floor unverified")

    def read(mode: str) -> dict:
        validate_transaction_inventory(profile, roles, profile["units"])
        # Same actual online inspect/growth entrypoint and argument semantics as
        # legacy. Do not inherit root mutation FDs, provider credentials, or log
        # private evidence. Read at most the existing 16 MiB evidence budget
        # after the child exits; this does not bound the child's file writes.
        with tempfile.TemporaryFile(dir=profile["values"]["log_dir"]) as output:
            result = subprocess.run([
                runuser, "--user", profile["values"]["runtime_user"], "--",
                str(node), str(tsx), str(tool), mode, "--evidence", "-", *args,
            ], check=False, stdout=output, stderr=subprocess.DEVNULL, env=environment)
            output.seek(0)
            data = output.read(16 * 1024 * 1024 + 1)
        if result.returncode or not 0 < len(data) <= 16 * 1024 * 1024:
            raise RolloutReceiptError(f"managed database {mode} refused")
        document = json.loads(data, object_pairs_hook=no_duplicate_keys)
        if not isinstance(document, dict) or document.get("mode") != mode or not isinstance(document.get("databases"), list):
            raise RolloutReceiptError(f"invalid managed database {mode} evidence")
        rows = document["databases"]
        if any(not isinstance(row, dict) for row in rows) or [row.get("path") for row in rows] != profile["databases"]:
            raise RolloutReceiptError(f"managed database {mode} inventory mismatch")
        return document

    inspected = read("inspect")
    for role, row in zip(roles, inspected["databases"]):
        if (row.get("role") != role["role"] or row.get("integrity") != "ok"
                or row.get("resolvingUnits") != resolving_units[role["path"]]):
            raise RolloutReceiptError("managed database inspect association mismatch")
    growth = read("growth")["databases"]
    growth_by_path = {}
    for row, inspected_row in zip(growth, inspected["databases"]):
        if (row.get("schemaVersion") != inspected_row.get("schemaVersion")
                or row.get("growthClass") not in ("copy", "none")):
            raise RolloutReceiptError("managed database growth evidence changed")
        growth_by_path[row["path"]] = row["growthClass"]
    return {"inspect": inspected, "growth": growth_by_path}


def admit_managed_capacity(owner, previous_root: Path, candidate_root: Path,
                           growth_by_path: dict, mode: str) -> str:
    if mode not in ("host", "final"):
        raise RolloutReceiptError("invalid managed capacity boundary")
    profile = owner.profile
    if list(growth_by_path) != profile["databases"]:
        raise RolloutReceiptError("managed capacity growth inventory mismatch")
    growth_args = [value for path, growth in growth_by_path.items() for value in (path, growth)]
    helper = managed_inventory_source(candidate_root)
    result = subprocess.run([
        "/usr/bin/bash", "-c", 'set -Eeuo pipefail; source "$1"; shift; declare -F managed_rollout_capacity >/dev/null || exit 78; managed_rollout_capacity "$@"',
        "bash", str(helper), mode, str(profile["current"]), str(previous_root), str(candidate_root),
        profile["values"]["runtime_user"], profile["values"]["backup_dir"], profile["values"]["log_dir"],
        *growth_args,
    ], check=False, capture_output=True, env=managed_readback_environment(owner))
    if result.returncode == 78:
        raise RolloutReceiptError("managed rollout capacity compatibility floor unavailable")
    # Only the existing final formula's proven shortfall is a typed deferral.
    if mode == "final" and result.returncode == 75:
        raise DeploymentDeferred("disk_headroom_insufficient")
    if result.returncode or len(result.stdout) > TRANSACTION_MAX_BYTES:
        raise RolloutReceiptError(f"managed {mode} capacity readback refused")
    return result.stdout.decode("utf-8")


def run_managed_component_helper(owner, helper: Path, arguments: list[str]) -> dict:
    profile = owner.profile
    environment = managed_readback_environment(owner)
    environment["AGENT_BRIDGE_RUNTIME_USER"] = profile["values"]["runtime_user"]
    environment["NODE_BIN"] = profile["values"]["node_bin"]
    fds = tuple(fd for _, fd in owner.locked)
    owner._require_lock()
    command = ["/usr/bin/python3", str(helper), "--release-root", str(profile["release_root"]),
               "--current", str(profile["current"]), *arguments]
    result = subprocess.run(command, env=environment, check=False, capture_output=True, pass_fds=fds)
    if result.returncode or not 0 < len(result.stdout) <= 16 * 1024 * 1024:
        raise RolloutReceiptError("managed host component preparation unverified")
    document = json.loads(result.stdout, object_pairs_hook=no_duplicate_keys)
    if not isinstance(document, dict):
        raise RolloutReceiptError("invalid managed host component evidence")
    return document


def managed_component_owner(owner, candidate: str):
    helper = owner.profile["release_root"] / candidate / "scripts/release-activate.py"
    info = helper.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != owner.uid or info.st_mode & 0o222:
        raise RolloutReceiptError("invalid immutable host component helper")
    return staging_module(helper)


def verify_managed_prior_components(owner, previous: str, candidate: str):
    # Exact previously prepared active cohort, read-only. No repair/commit
    # fallback while admission is open or when abandoning an untouched drain.
    owner._require_lock()
    profile = owner.profile
    root = profile["release_root"]
    current = profile["current"]
    activation = managed_component_owner(owner, candidate)
    helper = Path(activation.__file__)
    try:
        prior_ids = activation.require_prepared_host_components(root, previous)
    except (OSError, RuntimeError, AttributeError, ValueError) as exc:
        raise RolloutReceiptError("prior host component preparation is unverified") from exc
    if os.readlink(current) != previous:
        raise RolloutReceiptError("managed component preparation pointer changed")
    prior = run_managed_component_helper(owner, helper, ["--check-active-host-components"])
    if (prior.get("release") != previous or prior.get("declared") is not True or prior.get("status") != "healthy"
            or prior.get("components") != [{"id": component, "status": "healthy"} for component in prior_ids]):
        raise RolloutReceiptError("prior host component preparation is unverified")
    return activation


def prepare_release_components(owner, activation, commit: str) -> None:
    prepared = run_managed_component_helper(owner, Path(activation.__file__),
                                           ["--expected-commit", commit, "--prepare-host-components"])
    if prepared.get("status") != "prepared" or not isinstance(prepared.get("components"), list):
        raise RolloutReceiptError("host component preparation is unverified")
    if owner.uid == 0 and activation.require_prepared_host_components(owner.profile["release_root"], commit) != prepared["components"]:
        raise RolloutReceiptError("host component preparation receipt changed")


def prepare_guest_host_components(owner, previous: str, candidate: str) -> None:
    # No earlier owner prepared this guest, so prepare both releases while it is
    # online: recovery must be able to re-commit and start the previous one.
    # Component activation publishes into the shared environment and preparation
    # does not check it, so refuse here rather than after the drain.
    try:
        info = GUEST_SHARED_ENV.lstat()
    except OSError as exc:
        raise RolloutReceiptError("guest shared environment is unavailable") from exc
    if not stat.S_ISREG(info.st_mode) or info.st_uid != owner.uid or info.st_mode & 0o022:
        raise RolloutReceiptError("unsafe guest shared environment")
    activation = managed_component_owner(owner, candidate)
    for commit in (previous, candidate):
        prepare_release_components(owner, activation, commit)
    if os.readlink(owner.profile["current"]) != previous:
        raise RolloutReceiptError("managed component preparation changed active pointer")


def prepare_managed_host_components(owner, previous: str, candidate: str) -> None:
    if previous == candidate:
        raise RolloutReceiptError("managed component preparation requires distinct target")
    activation = verify_managed_prior_components(owner, previous, candidate)
    prepare_release_components(owner, activation, candidate)
    if os.readlink(owner.profile["current"]) != previous:
        raise RolloutReceiptError("managed component preparation changed active pointer")


def require_sentinel_absent(path: Path) -> None:
    # Absence counts only inside one held, private directory that is still the
    # named one after the lookup. A missing or swapped parent proves nothing.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = None
    try:
        fd = os.open(path.anchor, flags)
        for part in path.parent.parts[1:]:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        held = os.fstat(fd)
        if not transaction_trusted(held, os.geteuid(), stat.S_ISDIR):
            raise RolloutReceiptError("legacy rollout sentinel directory unverified")
        try:
            os.stat(path.name, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            named = os.lstat(path.parent)
            if (named.st_dev, named.st_ino) == (held.st_dev, held.st_ino):
                return
            raise RolloutReceiptError("legacy rollout sentinel directory unverified")
    except OSError as exc:
        raise RolloutReceiptError("legacy rollout sentinel directory unverified") from exc
    finally:
        if fd is not None:
            os.close(fd)
    raise RolloutReceiptError("legacy rollout sentinel prevents managed admission")


def require_legacy_sentinel_absent(profile: dict) -> None:
    require_sentinel_absent(Path(profile["values"]["log_dir"]) / ".rollout-in-progress")


def managed_idle_readback(owner, previous: str) -> tuple[int, dict]:
    # Actual previous artifact status owner only. No acquire, release,
    # interrupt-active or recovery command and no root descriptors in runtime.
    profile = owner.profile
    release = profile["release_root"] / previous
    tsx = release / "node_modules/tsx/dist/cli.mjs"
    tool = release / "scripts/idle-maintenance.ts"
    for path in (tsx, tool):
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != owner.uid or info.st_mode & 0o222:
            raise RolloutReceiptError("managed previous idle readback helper unavailable")
    if os.readlink(profile["current"]) != previous:
        raise RolloutReceiptError("managed drain previous pointer changed")
    owner._require_lock()
    environment = managed_readback_environment(owner)
    runuser = "/usr/sbin/runuser"
    if owner.uid != 0:
        test_root = environment.get("AGENT_BRIDGE_ROLLOUT_TEST_ROOT")
        if not test_root:
            raise RolloutReceiptError("managed idle readback requires root")
        runuser = str(Path(test_root) / "bin/runuser")
    args = [runuser, "--user", profile["values"]["runtime_user"], "--", profile["values"]["node_bin"],
            str(tsx), str(tool), "status", "--owner-identity"]
    for database in profile["databases"]:
        args.extend(("--db", database))
    try:
        result = subprocess.run(args, env=environment, check=False, capture_output=True, timeout=10)
        if not 0 < len(result.stdout) <= TRANSACTION_MAX_BYTES:
            raise RolloutReceiptError("managed drain status unverified")
        value = json.loads(result.stdout, object_pairs_hook=no_duplicate_keys)
        if not isinstance(value, dict):
            raise RolloutReceiptError("managed drain status unverified")
        return result.returncode, value
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise RolloutReceiptError("managed drain status unverified") from exc


def require_legacy_fences_clear(owner, previous: str) -> None:
    require_legacy_sentinel_absent(owner.profile)
    status, value = managed_idle_readback(owner, previous)
    expected = [{"dbPath": database, "fenced": False} for database in owner.profile["databases"]]
    if status != 0 or value != {"roles": expected}:
        raise RolloutReceiptError("legacy idle fence is present or unverified")


def require_untouched_drain(owner, receipt: dict) -> dict:
    if (owner.read() != receipt or receipt["phase"] != "draining"
            or receipt["backupManifestSha256"] is not None):
        raise RolloutReceiptError("managed drain is not untouched")
    manifest = owner.private_manifest()
    validate_transaction_inventory(owner.profile, manifest["roles"], manifest["units"])
    artifact = Path(manifest["artifactDir"])
    try: parent = artifact.parent.lstat()
    except OSError as exc:
        raise RolloutReceiptError("managed drain evidence parent unverified") from exc
    if (not stat.S_ISDIR(parent.st_mode) or parent.st_uid != owner.uid
            or parent.st_mode & 0o077 or Path(os.path.realpath(artifact.parent)) != artifact.parent):
        raise RolloutReceiptError("managed drain evidence parent unverified")
    # The actual stop owner durably creates this exact directory before any
    # service or SQLite mode mutation. Absence counts only under the trusted
    # existing parent; presence is never treated as harmless.
    try: artifact.lstat()
    except FileNotFoundError: pass
    else: raise RolloutReceiptError("managed drain may have attempted containment")
    return manifest


def verified_receipt_candidate(profile: dict, receipt: dict) -> Path:
    # Reuse the independently pinned stage owner's whole immutable artifact
    # and exact archive provenance verification before sourcing its helpers.
    stage = staging_module(RELEASE_STAGE_HELPER, profile["values"]["release_stage_sha256"])
    root = profile["release_root"]
    candidate = root / receipt["candidateCommit"]
    if os.geteuid() == 0:
        return verify_immutable_retained_release(stage,root,receipt["candidateCommit"],receipt["artifactSha256"])
    stage.validate_existing(candidate, root, receipt["candidateCommit"], receipt["artifactSha256"])
    return candidate


def abandon_untouched_drain(owner, receipt: dict) -> None:
    manifest = require_untouched_drain(owner, receipt)
    profile = owner.profile
    previous = receipt["previousCommit"]
    if verify_prior_helper_cohort(profile, previous, require_installed=False) != manifest["previousArtifactSha256"]:
        raise RolloutReceiptError("managed drain previous artifact changed")
    verified_receipt_candidate(profile, receipt)
    require_legacy_fences_clear(owner, previous)
    if "guestSnapshot" not in profile:
        verify_managed_prior_components(owner, previous, receipt["candidateCommit"])
    systemctl = "/usr/bin/systemctl"
    if owner.uid != 0:
        test_root = managed_readback_environment(owner).get("AGENT_BRIDGE_ROLLOUT_TEST_ROOT")
        if not test_root:
            raise RolloutReceiptError("managed drain readback requires root")
        systemctl = str(Path(test_root) / "bin/systemctl")
    readiness_units = (
        list(profile["guestSnapshot"]["activeRestartCohort"])
        if "guestSnapshot" in profile
        else [*profile["units"], *(item["unit"] for item in manifest["auxiliaryUnits"] if item["enabled"])]
    )
    if not read_release_units_health(profile["current"], previous, readiness_units, systemctl):
        raise RolloutReceiptError("managed untouched drain previous readiness unverified")
    reprove_managed_effective_inventory(owner, receipt, manifest)
    require_untouched_drain(owner, receipt)
    owner.accept(previous, rolled_back=True)


def prepare_managed_transaction(owner, archive: Path, candidate: str, artifact_sha256: str) -> dict:
    # The existing request/authorization owner must already have validated
    # this archive. Online preparation shares artifact and
    # component preparation/readback; no receipt publication, DB effects,
    # helper refresh or activation.
    owner.require_no_pending()
    profile = owner.profile
    require_legacy_sentinel_absent(profile)
    previous = os.readlink(profile["current"])
    old = owner.read()
    if old and old["activeCommit"] != previous:
        raise RolloutReceiptError("previous commit mismatch")
    if previous == candidate:
        raise RolloutReceiptError("same target requires readiness integration")
    previous_artifact = verify_prior_helper_cohort(profile, previous, require_installed=(old is None and "guestSnapshot" not in profile))
    previous_root = profile["release_root"] / previous
    managed_containment_source(previous_root)
    owner._require_lock()
    # Stage changes immutable release-tree/disk state even before the first
    # receipt. A surviving child must exclude both the new owner and the old
    # wrapper, which can stage before acquiring its rollout mutation lock.
    stage_verified_archive(archive, candidate, artifact_sha256, profile["release_root"],
                           RELEASE_STAGE_HELPER, owner.uid == 0,
                           lock_fds=tuple(fd for _, fd in owner.locked))
    candidate_root = profile["release_root"] / candidate
    managed_containment_source(candidate_root)
    inventory = read_managed_inventory(owner, previous_root, candidate_root)
    desk = read_protected_desk_binding(owner, candidate_root, inventory)
    if "guestSnapshot" in profile:
        verify_guest_readable_database_provenance(owner, candidate_root, inventory)
    preflight = read_managed_db_preflight(owner, candidate_root, inventory)
    preflight["hostCapacity"] = admit_managed_capacity(owner, previous_root, candidate_root,
                                                       preflight["growth"], "host")
    if "guestSnapshot" in profile:
        prepare_guest_host_components(owner, previous, candidate)
    else:
        prepare_managed_host_components(owner, previous, candidate)
    # Re-measure actual space after preparation; the existing formula must
    # reserve no second copy of already-prepared host component payloads.
    preflight["finalCapacity"] = admit_managed_capacity(owner, previous_root, candidate_root,
                                                        preflight["growth"], "final")
    if digest(profile["config"]) != profile["configSha256"] or os.readlink(profile["current"]) != previous:
        raise RolloutReceiptError("managed rollout profile changed during preparation")
    if profile.get("guestSnapshotPath") is not None and digest(profile["guestSnapshotPath"]) != profile["guestSnapshotSha256"]:
        raise RolloutReceiptError("guest rollout snapshot changed during preparation")
    return {"previousCommit": previous, "previousArtifactSha256": previous_artifact,
            "candidateCommit": candidate, "artifactSha256": artifact_sha256, **inventory, "protectedDeskRuntime": desk, "preflight": preflight}


def reprove_managed_effective_inventory(owner, receipt: dict, manifest: dict, *, active_commit: str | None = None, modes: str | None = None) -> None:
    # The durable private mapping does not prove that effective systemd
    # EnvironmentFiles or auxiliary associations stayed unchanged. Reuse the
    # same discovery owner before consequential containment or reopening.
    profile = owner.profile
    root = profile["release_root"]
    active = active_commit or receipt["previousCommit"]
    if active not in (receipt["previousCommit"], receipt["candidateCommit"]):
        raise RolloutReceiptError("invalid managed effective inventory commit")
    if modes not in (None, "original", "contained", "recovery"):
        raise RolloutReceiptError("invalid managed inventory mode proof")
    contained_roles = manifest["roles"] if modes in ("contained", "recovery") or (modes is None and receipt["phase"] in ("backed_up", "switching")) else None
    actual = read_managed_inventory(owner, root / active, root / receipt["candidateCommit"], contained_roles=contained_roles,
                                    recovery=modes == "recovery")
    if (any(actual[key] != manifest[key] for key in actual)
            or digest(profile["config"]) != profile["configSha256"]
            or os.readlink(profile["current"]) != active):
        raise RolloutReceiptError("managed effective inventory changed")
    if read_protected_desk_binding(owner, root / receipt["candidateCommit"], actual) != manifest["protectedDeskRuntime"]:
        raise RolloutReceiptError("managed protected Desk runtime changed")
    if profile.get("guestSnapshotPath") is not None and digest(profile["guestSnapshotPath"]) != profile["guestSnapshotSha256"]:
        raise RolloutReceiptError("guest rollout snapshot changed")


def verified_managed_containment_helpers(owner, receipt: dict, manifest: dict):
    profile = owner.profile
    if "guestSnapshot" in profile and profile["config"] == GUEST_BRIDGE_ENV:
        # The guest has no handoff worker: its one held flock is the authority.
        # claim_guest_run() and supervise_guest_descendants() exclude successors.
        owner._require_lock()
    elif owner.uid == 0:
        unit = manifest["ownerUnit"]
        if os.environ.get(DEPLOY_UNIT_ENV) != unit or not current_cgroup_has_unit(unit):
            raise RolloutReceiptError("managed containment requires exact handoff worker")
        directory = HANDOFF_ROOT / manifest["handoffId"]
        secure_handoff_directory(directory, True, create=False)
        handoff = json.loads(secure_file(directory / "result.json", True))
        if (handoff.get("targetCommit") != receipt["candidateCommit"]
                or handoff.get("archiveSha256") != receipt["artifactSha256"]
                or handoff.get("status") != "activating"):
            raise RolloutReceiptError("managed containment handoff authority changed")
    if verify_prior_helper_cohort(profile, receipt["previousCommit"], require_installed=False) != manifest["previousArtifactSha256"]:
        raise RolloutReceiptError("managed containment previous artifact changed")
    managed_containment_source(profile["release_root"] / receipt["previousCommit"])
    candidate = verified_receipt_candidate(profile, receipt)
    helper = managed_containment_source(candidate)
    restore = candidate / "scripts/rollout-restore.py"
    info = restore.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != owner.uid or info.st_mode & 0o222 or not info.st_mode & 0o111:
        raise RolloutReceiptError("invalid immutable SQLite containment helper")
    # Execute the exact validated source bytes, not a stale timestamp pyc;
    # keep this module for the same held-lock, offline backup operation.
    restore_owner = staging_module(restore)
    return helper, restore_owner


def run_managed_containment(owner, manifest: dict, helper: Path, restore_owner, evidence: str) -> None:
    profile = owner.profile
    artifact = Path(manifest["artifactDir"])
    info = artifact.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != owner.uid
            or stat.S_IMODE(info.st_mode) != 0o700 or Path(os.path.realpath(artifact)) != artifact):
        raise RolloutReceiptError("unsafe private containment evidence directory")
    auxiliary = manifest["auxiliaryUnits"]
    # Keep both root-owner locks with consequential shell/helper processes
    # on owner death; these functions never launch provider/runtime work.
    owner._require_lock()
    try:
        result = subprocess.run([
            "/usr/bin/bash", "-c", 'set -Eeuo pipefail; source "$1"; shift; managed_stop_and_contain "$@"',
            "bash", str(helper), str(artifact), str(restore_owner.__file__), manifest["modeRecord"],
            auxiliary[0]["unit"] if auxiliary else "", evidence, str(len(profile["units"])),
            *profile["units"], *profile["databases"],
        ], env=managed_readback_environment(owner), check=False, timeout=120,
            pass_fds=tuple(fd for _, fd in owner.locked))
    except (OSError, subprocess.SubprocessError):
        raise SystemExit("managed containment outcome uncertain; closed receipt retained for successor")
    if result.returncode < 0 or result.returncode >= 128:
        # The bounded stop shell may have left a root child in its exact
        # worker cgroup. Only a quiescent successor can resolve this receipt.
        raise SystemExit("managed containment outcome uncertain; closed receipt retained for successor")
    if result.returncode:
        raise RolloutReceiptError("managed service and SQLite containment unverified")

def contain_managed_transaction(owner):
    # Called only after the fixed owner drains the existing handoff.
    # A closed receipt and its private, fsynced authority precede
    # every stop or mode change. Never source the mutable installed cohort.
    receipt = owner.read()
    if not receipt or receipt["phase"] != "draining":
        raise RolloutReceiptError("managed containment requires draining receipt")
    manifest = owner.private_manifest()
    profile = owner.profile
    validate_transaction_inventory(profile, manifest["roles"], profile["units"])
    if os.readlink(profile["current"]) != receipt["previousCommit"]:
        raise RolloutReceiptError("managed containment previous pointer changed")
    helper, restore_owner = verified_managed_containment_helpers(owner, receipt, manifest)
    reprove_managed_effective_inventory(owner, receipt, manifest)
    artifact = Path(manifest["artifactDir"])
    info = artifact.parent.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner.uid or info.st_mode & 0o077:
        raise RolloutReceiptError("unsafe private containment evidence parent")
    artifact.mkdir(mode=0o700)
    fsync_directory(artifact.parent)
    run_managed_containment(owner, manifest, helper, restore_owner, "containment-evidence.json")
    owner.advance("contained")
    return restore_owner


@contextmanager
def managed_runtime_lock_fds(owner):
    # The existing private Bash ABI carries two numeric descriptors solely
    # for inheritance and close-before-runuser. The guest still owns exactly
    # one flock OFD; its temporary alias is not a second lock or authority.
    owner._require_lock()
    fds = tuple(fd for _, fd in owner.locked)
    if owner.profile["config"] != GUEST_BRIDGE_ENV:
        yield fds
        return
    duplicate = os.dup(fds[0])
    try:
        yield (fds[0], duplicate)
    finally:
        os.close(duplicate)


def run_managed_offline_database_phase(owner, restore_owner, phase: str, *, boundary: str | None = None, previous: bool = False) -> None:
    receipt = owner.read()
    required = {"arm": ("contained",), "settle": ("contained",),
                "checkpoint": ("contained",), "migrate": ("switching",),
                "inspect_previous": ("draining", "contained", "backed_up", "switching", "verifying"),
                "post_start": ("draining", "contained", "backed_up", "verifying")}
    if (not receipt or phase not in required or receipt["phase"] not in required[phase]
            or (phase in ("inspect_previous", "settle") and not previous)
            or (phase == "arm" and previous)
            or (phase == "post_start") != (boundary is not None)):
        raise RolloutReceiptError("invalid managed database phase")
    manifest = owner.private_manifest()
    profile = owner.profile
    candidate = profile["release_root"] / receipt["candidateCommit"]
    helper = managed_containment_source(candidate)
    restore = candidate / "scripts/rollout-restore.py"
    if Path(restore_owner.__file__) != restore:
        raise RolloutReceiptError("managed offline helper identity changed")
    active = receipt["previousCommit"] if previous else receipt["candidateCommit"]
    project = profile["release_root"] / active
    if phase == "post_start":
        if (not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", boundary)
                or os.readlink(profile["current"]) != active):
            raise RolloutReceiptError("managed post-start boundary unverified")
        validate_transaction_inventory(profile, manifest["roles"], manifest["units"])
    elif any(stat.S_IMODE(Path(path).lstat().st_mode) != 0 for path in profile["databases"]):
        raise RolloutReceiptError("managed offline database not contained")
    with managed_runtime_lock_fds(owner) as fds:
        args = [
            "/usr/bin/bash", "-c", 'set -Eeuo pipefail; source "$1"; shift; managed_offline_database_phase "$@"',
            "bash", str(helper), phase, manifest["artifactDir"], str(project), str(restore), manifest["modeRecord"],
            profile["values"]["runtime_user"], profile["values"]["node_bin"], *map(str,fds),
            str(len(profile["databases"])), *profile["databases"], *([boundary] if boundary else []), *managed_db_args(manifest),
        ]
        try:
            result = subprocess.run(args, env=managed_readback_environment(owner), check=False, pass_fds=fds)
        except (OSError, subprocess.SubprocessError):
            raise SystemExit("managed database tool outcome uncertain; closed receipt retained for successor")
    if result.returncode < 0 or result.returncode >= 128:
        raise SystemExit("managed database tool outcome uncertain; closed receipt retained for successor")
    if result.returncode:
        raise RolloutReceiptError(f"managed offline {phase} unverified")
    # Preserve actual tool evidence for later acceptance, without retaining
    # another lifecycle ledger. The backup manifest has its own digest.
    names = {"arm": ("arm-evidence",), "settle": ("reconciliation-evidence",),
             "checkpoint": ("stopped-evidence", "checkpoint-evidence"),
             "migrate": ("migration-evidence","validation-evidence"),
             "inspect_previous": ("recovery-stopped-evidence",), "post_start": ("post-start-evidence",)}[phase]
    directory = Path(manifest["artifactDir"])
    for name in names:
        path = directory / (name + ".json")
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != owner.uid or info.st_nlink != 1
                    or info.st_mode & 0o077 or not 0 < info.st_size <= 16 * 1024 * 1024):
                raise RolloutReceiptError("invalid managed offline database evidence")
            os.fsync(fd)
        finally:
            os.close(fd)
    fsync_directory(directory)


def settle_interrupted_runs(owner, restore_owner) -> None:
    # Before the backup, so a rollback restores the resume as well. The
    # candidate records one resume per running Run; the previous release,
    # whose schema still matches, then settles those Runs.
    run_managed_offline_database_phase(owner, restore_owner, "arm")
    run_managed_offline_database_phase(owner, restore_owner, "settle", previous=True)


def checkpoint_managed_transaction(owner, restore_owner) -> None:
    run_managed_offline_database_phase(owner, restore_owner, "checkpoint")


def migrate_managed_transaction(owner, restore_owner) -> None:
    receipt = owner.read()
    if not receipt or receipt["phase"] != "backed_up":
        raise RolloutReceiptError("managed migration requires complete backup")
    manifest = owner.private_manifest()
    if digest(Path(manifest["backupManifest"])) != receipt["backupManifestSha256"]:
        raise RolloutReceiptError("managed migration backup manifest changed")
    # The complete backup is already durable. Record restore-required before
    # the first backup-protected migration, not after it succeeds.
    owner.advance("switching")
    run_managed_offline_database_phase(owner, restore_owner, "migrate")


def require_managed_original_modes(owner, manifest: dict, restore_owner) -> None:
    profile = owner.profile
    databases = profile["databases"]
    allowed = {path + suffix for path in databases for suffix in ("", "-wal", "-shm")}
    with os.fdopen(os.open(manifest["modeRecord"], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)) as handle:
        recorded = restore_owner.read_fence_modes(handle, allowed)
    if any(recorded.get(role["path"]) != role["mode"] for role in manifest["roles"]):
        raise RolloutReceiptError("managed precontainment modes changed")


def backup_managed_transaction(owner, restore_owner) -> None:
    # The same fixed owner checkpoints offline before copying. Reuse the
    # verified candidate restore module, not a new byte-copy owner.
    receipt = owner.read()
    if not receipt or receipt["phase"] != "contained":
        raise RolloutReceiptError("managed backup requires contained receipt")
    manifest = owner.private_manifest()
    profile = owner.profile
    if Path(restore_owner.__file__) != profile["release_root"] / receipt["candidateCommit"] / "scripts/rollout-restore.py":
        raise RolloutReceiptError("managed backup helper identity changed")
    validate_transaction_inventory(profile, manifest["roles"], profile["units"], recovery=True)
    databases = profile["databases"]
    require_managed_original_modes(owner, manifest, restore_owner)
    checkpoint_managed_transaction(owner, restore_owner)
    owner._require_lock()
    guest = profile["config"] == GUEST_BRIDGE_ENV
    restore_owner.backup_databases(manifest["backupManifest"], manifest["backupSet"], manifest["modeRecord"],
                                   owner.locked[-1][1], databases, **({"guest": True} if guest else {}))
    # The actual helper verifies byte hashes, source identity and backup
    # metadata, then fsyncs the complete TSV. Bind its rows to the earlier
    # precontainment authority (rather than rehashing all payloads again).
    path = Path(manifest["backupManifest"])
    data = secure_file(path, owner.uid == 0)
    lines = data.decode("utf-8").splitlines()
    if not lines or lines[0].split("\t") != restore_owner.MANIFEST_COLUMNS or len(lines) != len(databases) + 1:
        raise RolloutReceiptError("managed backup manifest inventory changed")
    for line, role in zip(lines[1:], manifest["roles"]):
        row = dict(zip(restore_owner.MANIFEST_COLUMNS, line.split("\t")))
        expected = {"index":str(role["databaseIndex"]), "source":role["path"], "uid":str(role["databaseUid"]),
                    "gid":str(role["databaseGid"]), "mode":format(role["mode"],"o"),
                    "parent_device":str(role["parentDevice"]), "parent_inode":str(role["parentInode"]),
                    "parent_uid":str(role["parentUid"]), "parent_gid":str(role["parentGid"]),
                    "parent_mode":format(role["parentMode"],"o")}
        if any(row.get(key) != value for key,value in expected.items()):
            raise RolloutReceiptError("managed backup metadata differs from precontainment inventory")
    owner.advance("backed_up", hashlib.sha256(data).hexdigest())


# Only nonsecret effective inputs needed by the real initialize-only app.
# Provider commands, credentials, tokens, arbitrary EnvironmentFiles and
# presentation context are intentionally not part of this qualification.
PROTECTED_DESK_INHERITED = (
    "AGENT_BRIDGE_INSTALLATION_ID", "AGENT_BRIDGE_MAX_CONCURRENT_EXECUTIONS",
    "AGENT_BRIDGE_EXECUTION_COORDINATION_DB_PATH", "BRIDGE_EXECUTION_MODE",
    "BRIDGE_PROVIDER_LOCK", "BRIDGE_CURRENT_RELEASE_DIR",
)
PROTECTED_DESK_REQUIRED = frozenset((
    "BRIDGE_PROJECT_DIR", "BRIDGE_ACP_WORKSPACE_ROOT", "DB_PATH", "NODE_BIN",
    "INTERACTIVE_CLI_CHAIN", "INTERACTIVE_DEFAULT_CLI",
    "AGENT_BRIDGE_INSTALLATION_ID", "BRIDGE_CURRENT_RELEASE_DIR",
))


def validate_protected_desk_binding(binding, profile, inventory):
    guest = profile["config"] == GUEST_BRIDGE_ENV
    identity_field = "installationIdentitySha256" if guest else "platformArtifact"
    if (not isinstance(binding, dict) or set(binding) != {"projectionSha256",identity_field,"uid","gid","environment"}
            or not all(receipt_matches(binding[key],r"[0-9a-f]{64}") for key in ("projectionSha256",identity_field))
            or any(type(binding[key]) is not int or binding[key] <= 0 for key in ("uid","gid"))):
        raise RolloutReceiptError("invalid protected Desk binding")
    required = PROTECTED_DESK_REQUIRED
    allowed = required | set(PROTECTED_DESK_INHERITED)
    if guest:
        identity = profile.get("installationIdentity")
        if (not receipt_matches(identity,r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
                or hashlib.sha256(identity.encode()).hexdigest() != binding[identity_field]):
            raise RolloutReceiptError("guest installation provenance binding changed")
        # The host installation UUID is never persisted in a new guest
        # authority file, passed in the probe argv, or supplied to providers.
        required = (required - {"AGENT_BRIDGE_INSTALLATION_ID"}) | {"BRIDGE_EXECUTION_MODE"}
        allowed = (allowed - {"AGENT_BRIDGE_INSTALLATION_ID"})
    env = binding["environment"]
    if (not isinstance(env,dict) or not required <= set(env)
            or not set(env) <= allowed
            or any(not isinstance(value,str) or len(value)>4096 or any(char in value for char in ("\0","\r","\n")) for value in env.values())
            or not all(env[key] for key in required)
            or env["BRIDGE_PROJECT_DIR"] != env["BRIDGE_ACP_WORKSPACE_ROOT"]
            or env["DB_PATH"] != inventory["primaryByUnit"].get("agent-bridge-outward-capacity.service" if guest else "agent-bridge-bot.service")
            or (guest and (env["BRIDGE_PROJECT_DIR"] != "/apps" or env["DB_PATH"] != str(GUEST_DB_ROOT/"interactive.sqlite")
                           or env["BRIDGE_EXECUTION_MODE"] != "trusted"))
            or env["NODE_BIN"] != profile["values"]["node_bin"]
            or env["BRIDGE_CURRENT_RELEASE_DIR"] != str(profile["current"])):
        raise RolloutReceiptError("protected Desk runtime differs from managed profile")
    coordinator = env.get("AGENT_BRIDGE_EXECUTION_COORDINATION_DB_PATH")
    if coordinator and coordinator not in profile["databases"]:
        raise RolloutReceiptError("protected Desk coordinator outside managed inventory")
    return binding


def load_pinned_protected_desk_projection():
    root = PROTECTED_APPLIANCE_ROOT
    validate_root_directory(root)
    manifest = json.loads(read_trusted_bytes(root/"PLATFORM-APPLIANCE-MANIFEST.json",0,256*1024),
                          object_pairs_hook=no_duplicate_keys)
    if (not isinstance(manifest,dict) or type(manifest.get("schemaVersion")) is not int or manifest["schemaVersion"]!=1
            or manifest.get("kind")!="platform-appliance-component"
            or not isinstance(manifest.get("repository"),str) or not REPOSITORY_IDENTIFIER.fullmatch(manifest["repository"])
            or not receipt_matches(manifest.get("sourceCommitSha"),r"[0-9a-f]{40}")
            or not receipt_matches(manifest.get("artifactId"),r"[0-9a-f]{64}")
            or manifest.get("archiveSha256")!=manifest["artifactId"]
            or not receipt_matches(manifest.get("protectedDeskRuntimeProjectionSha256"),r"[0-9a-f]{64}")):
        raise RolloutReceiptError("protected Desk appliance projection pin unavailable")
    source = root/"src/appliance/protected-desk-runtime.py"
    validate_root_directory(source.parent)
    data = read_trusted_bytes(source,0,64*1024,private=True)
    pin = manifest["protectedDeskRuntimeProjectionSha256"]
    if hashlib.sha256(data).hexdigest()!=pin:
        raise RolloutReceiptError("protected Desk appliance projection pin mismatch")
    scope = {}
    try:
        exec(compile(data,str(source),"exec"),scope)
    except (Exception,SystemExit):
        raise RolloutReceiptError("protected Desk projection refused") from None
    return pin, manifest, scope


def read_pinned_protected_desk_projection():
    pin, manifest, scope = load_pinned_protected_desk_projection()
    try:
        resolver = scope["resolve_installed_protected_desk_runtime"]
        inputs = scope["PROTECTED_DESK_RUNTIME_INPUTS"]
        # Trust only fixed sources from the verified Platform projection.
        for key in ("workspaceEnv","sharedEnv","interactiveEnv","releaseEnv","hostBotEnv"):
            path = Path(inputs[key])
            validate_root_directory(path.parent)
            try: path.lstat()
            except FileNotFoundError:
                if key in ("releaseEnv","hostBotEnv"): raise
            else: validate_private_file(path,False)
        selected = resolver()
        if not isinstance(selected,dict):
            raise ValueError()
    except (Exception,SystemExit):
        raise RolloutReceiptError("protected Desk projection refused") from None
    return pin,manifest["artifactId"],inputs,selected


def acquire_protected_adoption_guard() -> int:
    # The existing producer-pinned private Platform module owns its outer
    # lock and the stable effective workload/appliance/old-writer proof.
    # No root execution of runtime-owned workload files and no override.
    fd = None
    try:
        _, manifest, scope = load_pinned_protected_desk_projection()
        if type(manifest.get("protectedRootTransferApiVersion")) is not int or manifest["protectedRootTransferApiVersion"] != 1:
            raise RolloutReceiptError("protected transfer capability unavailable")
        fd = scope["acquire_installed_protected_adoption_guard"]()
        if type(fd) is not int or fd < 3:
            raise RolloutReceiptError("invalid protected adoption lock")
        require_held_flock(fd)
        return fd
    except (Exception,SystemExit) as error:
        if type(fd) is int and fd >= 3:
            os.close(fd)
        reason = str(error)
        named = f" ({reason[:200]})" if reason.startswith("protected adoption refused: ") else ""
        raise RolloutReceiptError("managed adoption blocked: verified compatible Platform and quiescent protected workload required" + named) from None


def retained_transaction_header(release: Path, commit: str, uid: int) -> bytes:
    manifest = json.loads(read_trusted_bytes(release/"manifest.json",uid,64*1024*1024),
                          object_pairs_hook=no_duplicate_keys)
    if (not isinstance(manifest,dict) or manifest.get("commit")!=commit or manifest.get("schema_version")!=1
            or not isinstance(manifest.get("files"),list)):
        raise RolloutReceiptError("managed prior manifest identity unverified")
    entries = [entry for entry in manifest["files"] if isinstance(entry,dict) and entry.get("path")=="scripts/rollout-agent-bridge.sh"]
    if (len(entries)!=1 or entries[0].get("type","file")!="file"
            or not receipt_matches(entries[0].get("sha256"),r"[0-9a-f]{64}")
            or type(entries[0].get("size")) is not int):
        raise RolloutReceiptError("managed prior helper manifest binding unavailable")
    helper = release/"scripts/rollout-agent-bridge.sh"
    data = read_trusted_bytes(helper,uid,1024*1024)
    if helper.lstat().st_mode & 0o222 or len(data)!=entries[0]["size"] or hashlib.sha256(data).hexdigest()!=entries[0]["sha256"]:
        raise RolloutReceiptError("managed prior helper identity mismatch")
    return data[:256]



DESK_SOCKET_UNITS = ("agent-bridge-desk-acp.socket", "agent-bridge-desk-acp@.service")
DESK_HTTP_UNIT = "agent-bridge-desk.service"
DESK_HTTP_ENV = Path("/etc/default/agent-bridge-desk")
DESK_SESSION_STATE = Path("/var/lib/agent-bridge/interactive/.desk-auth/sessions.json")
DESK_OWNER_SOCKET = Path("/run/agent-bridge-desk-owner/owner.sock")
DESK_ACP_SOCKET = Path("/run/agent-bridge-desk-acp/acp.sock")
DESK_SOCKET_UNIT_DIRECTORY = Path("/etc/systemd/system")
DESK_SOCKET_RELEASE_ROOT = Path("/opt/agent-bridge/releases")


def require_compatible_desk_socket_templates(release: Path, active: dict, installed: Path,
                                              runtime_user: str, candidate: dict | None, uid: int,
                                              *, http: bool = False, native_units: tuple[str, ...] = (), durable_sessions: bool = False, check_installed: bool = True) -> dict[str, bytes]:
    # The existing release manifest binds immutable templates AND helper bytes.
    # The target's two capability markers are derived from the already verified
    # archive stream, not asserted by untrusted manifest fields. Identical assets
    # without a socket-aware rollback/deployment owner do not cross the floor.
    if candidate is not None and candidate.get("_standalone_desk_socket_api1") is not True:
        fail("Desk socket release compatibility floor: socket-aware deployer and rollout helper required")

    if http and candidate is not None and candidate.get("_standalone_desk_http_api1") is not True:
        fail("Desk HTTP release compatibility floor: HTTP-aware deployer and rollout helper required")

    if native_units and candidate is not None and candidate.get("_standalone_desk_native_api1") is not True:
        fail("Desk native release compatibility floor: coexistence-aware deployer and rollout helper required")

    if durable_sessions and not http:
        fail("Desk remembered-device compatibility floor requires session-aware deployer and rollout helper")

    if http:
        # Assets may legitimately change between releases. Require their
        # presence in the independently verified manifest; only the fixed
        # installed unit template must be byte-identical across the floor.
        for manifest in (active,) if candidate is None else (active, candidate):
            records = manifest.get("files", [])
            for path in ("dist/desk/localAuthCli.js", "dist/desk/localHost.js", "desk/dist/index.html", "desk/dist/THIRD-PARTY-NOTICES.txt"):
                matches = [record for record in records if isinstance(record, dict) and record.get("path") == path]
                if len(matches) != 1 or matches[0].get("type", "file") != "file":
                    fail("Desk HTTP release compatibility floor: compiled assets unavailable")

    def require_binding(manifest: dict, path: str, data: bytes) -> None:
        entries = manifest.get("files", [])
        records = [entry for entry in entries if isinstance(entry, dict) and entry.get("path") == path] if isinstance(entries, list) else []
        if (len(records) != 1 or records[0].get("type", "file") != "file"
                or type(records[0].get("size")) is not int or records[0]["size"] != len(data)
                or records[0].get("sha256") != hashlib.sha256(data).hexdigest()):
            fail("Desk socket release compatibility floor: exact manifest-bound files required")

    active_session_markers = []
    for path, header in (("scripts/rollout-agent-bridge.sh", DESK_SESSIONS_ROLLOUT_HEADER if durable_sessions else DESK_NATIVE_ROLLOUT_HEADER if native_units else DESK_HTTP_ROLLOUT_HEADER if http else DESK_SOCKET_ROLLOUT_HEADER),
                         ("scripts/agent-bridge-deploy.py", DESK_SESSIONS_DEPLOYER_HEADER if durable_sessions else DESK_NATIVE_DEPLOYER_HEADER if native_units else DESK_HTTP_DEPLOYER_HEADER if http else DESK_SOCKET_DEPLOYER_HEADER)):
        source = release / path
        data = read_trusted_bytes(source, uid, 4 * 1024 * 1024)
        if source.lstat().st_mode & 0o222 or not data.startswith(header):
            fail("Desk socket release compatibility floor: active helper identity unverified")
        require_binding(active, path, data)
        active_session_markers.append(data.startswith(DESK_SESSIONS_ROLLOUT_HEADER if path.endswith(".sh") else DESK_SESSIONS_DEPLOYER_HEADER))
    # A registered active format-aware release can start Desk and create the
    # first empty state between preflight and containment. Refuse a legacy
    # target even if that first startup is disabled, failed or still racing.
    if http and (durable_sessions or any(active_session_markers)):
        if not all(active_session_markers) or (candidate is not None and candidate.get("_standalone_desk_sessions_api1") is not True):
            fail("Desk remembered-device compatibility floor requires session-aware deployer and rollout helper")
    # Existing rollout does not replace arbitrary native fragments. Until a
    # separately qualified owner can do so, the registered mixed cohort must
    # remain canonical after activation; reject a changed unit before stopping.
    for name in native_units:
        source = release / "systemd" / name
        data = read_trusted_bytes(source, uid, 16384)
        require_binding(active, "systemd/" + name, data)
        if candidate is not None:
            require_binding(candidate, "systemd/" + name, data)
    rendered = {}
    for name in (*DESK_SOCKET_UNITS, DESK_HTTP_UNIT) if http else DESK_SOCKET_UNITS:
        path = "systemd/" + name
        source = release / path
        data = read_trusted_bytes(source, uid, 16384)
        if source.lstat().st_mode & 0o222:
            fail("Desk socket source template is not immutable")
        require_binding(active, path, data)
        if candidate is not None:
            require_binding(candidate, path, data)
        expected = data.replace(b"BRIDGE_USER", runtime_user.encode("ascii"))
        if check_installed and read_trusted_bytes(installed / name, uid, 16384) != expected:
            fail("Desk registered template differs from active release")
        rendered[name] = expected
    return rendered


def registered_desk_socket(production: bool) -> bool:
    if not production:
        return False
    if (os.path.lexists(DESK_HTTP_ENV) or
            any(os.path.lexists(DESK_SOCKET_UNIT_DIRECTORY / name) for name in (*DESK_SOCKET_UNITS, DESK_HTTP_UNIT))):
        return True
    # A removed fragment can leave a listening socket or accepted instances in
    # systemd. Don't launch an older helper that would overlook those writers.
    result = subprocess.run(["/usr/bin/systemctl", "list-units", "--all", "--type=service,socket",
                             "--plain", "--full", "--no-legend", "--no-pager"],
                            check=True, capture_output=True, text=True)
    for line in result.stdout.splitlines():
        name = line.split()[0] if line.strip() else ""
        if name in (DESK_SOCKET_UNITS[0], DESK_HTTP_UNIT) or name.startswith("agent-bridge-desk-acp@"):
            fail("Desk socket removed-fragment authority is unverified")
    return False


def require_standalone_desk_profile() -> dict:
    # Existing fixed standalone owner only. The shell inventory proves original
    # install receipt, canonical effective units/DB and unselected writer absence.
    if managed_rollout_owner_present(True) or integrated_protected_owner_present():
        fail("Desk socket is not supported by the managed rollout owner")
    require_existing_upgrade_current(True)
    profile = read_transaction_profile(ROLLOUT_CONFIG)
    units = profile["units"]
    worker = "agent-bridge-outward-capacity.service"
    telegram = "agent-bridge-interactive.service"
    native_units = {telegram, worker, "agent-bridge-discord-interactive.service",
                    "agent-bridge-slack-interactive.service"}
    if (profile["release_root"] != DESK_SOCKET_RELEASE_ROOT
            or profile["values"]["log_dir"] != "/var/lib/agent-bridge-rollouts"
            or profile["databases"] != ["/var/lib/agent-bridge/interactive/bridge.sqlite"]
            or not (units == [worker] or (
                len(set(units)) == len(units) and {worker, telegram} <= set(units) <= native_units))):
        fail("Desk socket requires canonical standalone profile with existing outward capacity worker")
    return profile


def require_desk_socket_compatibility(production: bool, candidate: dict | None = None) -> None:
    if not registered_desk_socket(production):
        return
    profile = require_standalone_desk_profile()
    release = profile["release_root"] / os.readlink(profile["current"])
    for directory in (DESK_SOCKET_UNIT_DIRECTORY, release, release / "systemd", release / "scripts"):
        validate_root_directory(directory)
    active = json.loads(read_trusted_bytes(release / "manifest.json", 0, 64 * 1024 * 1024),
                        object_pairs_hook=no_duplicate_keys)
    if not isinstance(active, dict) or active.get("schema_version") != 1 or active.get("commit") != release.name:
        fail("Desk socket active release identity unverified")
    http = os.path.lexists(DESK_HTTP_ENV) or os.path.lexists(DESK_SOCKET_UNIT_DIRECTORY / DESK_HTTP_UNIT)
    if http:
        validate_root_directory(DESK_HTTP_ENV.parent)
        validate_desk_http_configuration(profile)
    require_compatible_desk_socket_templates(release, active, DESK_SOCKET_UNIT_DIRECTORY,
                                            profile["values"]["runtime_user"], candidate, 0, http=http, native_units=tuple(profile["units"]) if len(profile["units"]) > 1 else (), durable_sessions=os.path.lexists(DESK_SESSION_STATE))
    # The registered listener must be the effective fixed unit, not a stale
    # manager snapshot or a drop-in that changes the listening address.
    for name in (DESK_SOCKET_UNITS[0], DESK_HTTP_UNIT) if http else (DESK_SOCKET_UNITS[0],):
        require_effective_desk_unit(name)
    if http:
        template = DESK_SOCKET_UNIT_DIRECTORY / DESK_SOCKET_UNITS[1]
        actual = subprocess.run(["/usr/bin/systemctl", "cat", DESK_SOCKET_UNITS[1]],
            check=True, capture_output=True, timeout=10).stdout
        expected = b"# " + str(template).encode() + b"\n" + read_trusted_bytes(template,0,16384)
        if actual.rstrip(b"\n") != expected.rstrip(b"\n"):
            fail("Desk ACP instance template effective authority unverified")


def require_effective_desk_unit(name: str) -> None:
    for property_name, expected in (
            ("FragmentPath", str(DESK_SOCKET_UNIT_DIRECTORY / name)),
            ("DropInPaths", ""), ("NeedDaemonReload", "no")):
        actual = subprocess.run(["/usr/bin/systemctl", "show", name,
                                 "--property=" + property_name, "--value"],
                                check=True, capture_output=True, text=True).stdout.strip()
        if actual != expected:
            fail("Desk effective unit authority unverified")


def reopen_recovered_desk_socket(production: bool) -> None:
    # Existing accepted-fence recovery has already proved health, released the
    # exact fences and removed the trusted sentinel. Enabled unit state is the
    # existing owner intent; failure remains optional Desk unavailability.
    try:
        if not registered_desk_socket(production):
            return
        require_desk_socket_compatibility(production)
        status = subprocess.run(["/usr/bin/systemctl", "show", DESK_SOCKET_UNITS[0],
                                 "--property=UnitFileState", "--value"],
                                check=True, capture_output=True, text=True).stdout.strip()
        if status == "disabled":
            return
        if status != "enabled":
            fail("Desk socket enablement unverified")
        subprocess.run(["/usr/bin/systemctl", "start", DESK_SOCKET_UNITS[0]], check=True)
        if subprocess.run(["/usr/bin/systemctl", "show", DESK_SOCKET_UNITS[0], "--property=SubState", "--value"],
                          check=True, capture_output=True, text=True).stdout.strip() != "listening":
            fail("Desk socket listener recovery unverified")
        if os.path.lexists(DESK_SOCKET_UNIT_DIRECTORY / DESK_HTTP_UNIT) and subprocess.run(
                ["/usr/bin/systemctl", "is-active", "--quiet", DESK_HTTP_UNIT], check=False).returncode:
            print("agent-bridge-deploy: Desk HTTP unavailable after verified recovery; operator review required", file=sys.stderr)
    except Exception:
        print("agent-bridge-deploy: Desk socket unavailable after verified recovery; operator review required", file=sys.stderr)


def valid_desk_base_path(base_path: str) -> bool:
    # Same canonical segment grammar as Desk localAuth.ts; never decode paths
    # or interpolate an arbitrary URL/environment value into root defaults.
    # Bound the installed path before any registration can leave an
    # oversized unreadable defaults file or HTTP request target.
    return len(base_path) <= 2048 and re.fullmatch(r"/(?:[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*)?", base_path) is not None


def valid_desk_public_origin(origin: str | None) -> bool:
    if origin is None:
        return True
    # Match localAuth.ts exactly: canonical lowercase ASCII DNS, no IDN
    # aliases, numeric/shorthand hosts, default port or ignored URL suffix.
    match = re.fullmatch(r"https://([a-z0-9.-]{1,253})(?::([1-9][0-9]{0,4}))?", origin)
    if match is None:
        return False
    labels = match.group(1).split(".")
    if not re.match(r"[a-z]", labels[-1]) or any(
            re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) is None or label.startswith("xn--")
            for label in labels):
        return False
    return match.group(2) is None or (int(match.group(2)) <= 65535 and int(match.group(2)) != 443)


def render_desk_http_configuration(profile: dict, installation_id: str, base_path: str = "/desk",
                                   public_origin: str | None = None) -> bytes:
    if not valid_desk_base_path(base_path):
        fail("invalid Desk base path")
    if not valid_desk_public_origin(public_origin):
        fail("invalid Desk public HTTPS origin")
    account = pwd.getpwnam(profile["values"]["runtime_user"])
    home = Path(account.pw_dir)
    node = Path(profile["values"]["node_bin"])
    if (account.pw_uid <= 0 or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", installation_id)
            or any(not re.fullmatch(r"/[A-Za-z0-9._/-]+", str(path)) or path.resolve(strict=True) != path
                   for path in (home, node)) or not home.is_dir() or not node.is_file()):
        fail("Desk runtime configuration is unverified")
    # Exactly these nonsecret fields. Do not load shared/provider/messaging
    # defaults into the browser-facing service.
    origin_line = f"BRIDGE_DESK_PUBLIC_ORIGIN={public_origin}\n" if public_origin is not None else ""
    return (f"BRIDGE_DESK_ENABLED=1\nBRIDGE_DESK_INSTALLATION_ID={installation_id}\n"
            f"BRIDGE_DESK_BASE_PATH={base_path}\n{origin_line}BRIDGE_DESK_PORT=8765\nBRIDGE_DESK_SOCKET={DESK_OWNER_SOCKET}\n"
            f"BRIDGE_ROOT_DIR={home}\nNODE_BIN={node}\n").encode()


def validate_desk_http_configuration(profile: dict) -> tuple[str, str, str | None, bytes]:
    data = read_trusted_bytes(DESK_HTTP_ENV, 0, 16384, private=True)
    ids = re.findall(rb"(?m)^BRIDGE_DESK_INSTALLATION_ID=([A-Za-z0-9_-]{1,128})$", data)
    base_paths = re.findall(rb"(?m)^BRIDGE_DESK_BASE_PATH=(/(?:[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*)?)$", data)
    public_origins = re.findall(rb"(?m)^BRIDGE_DESK_PUBLIC_ORIGIN=(https://[a-z0-9.:-]+)$", data)
    if (len(ids) != 1 or len(base_paths) != 1 or len(public_origins) > 1
            or data != render_desk_http_configuration(profile, ids[0].decode("ascii"), base_paths[0].decode("ascii"),
                                                       public_origins[0].decode("ascii") if public_origins else None)):
        fail("Desk registered configuration differs from fixed runtime profile")
    return (ids[0].decode("ascii"), base_paths[0].decode("ascii"),
            public_origins[0].decode("ascii") if public_origins else None, data)


def require_exact_desk_file(path: Path, content: bytes, mode: int, uid: int) -> None:
    if os.path.lexists(path):
        if (read_trusted_bytes(path, uid, 16384, private=mode==0o600) != content
                or stat.S_IMODE(path.lstat().st_mode) != mode):
            fail("Desk registration has unexpected existing bytes or permissions")


def publish_desk_file(path: Path, content: bytes, mode: int, uid: int = 0) -> None:
    require_exact_desk_file(path, content, mode, uid)
    if os.path.lexists(path):
        # A preceding attempt may have died after rename but before the
        # directory durability barrier; exact retry completes that barrier.
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try: os.fsync(fd)
        finally: os.close(fd)
        fsync_directory(path.parent)
        return
    descriptor, name = tempfile.mkstemp(prefix=".desk-registration-", dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            os.fchmod(stream.fileno(), mode)
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        # Only the fixed root-owned parent and locked installation owner may
        # publish. Recheck an unexpected name instead of overwriting it.
        require_exact_desk_file(path, content, mode, uid)
        if not os.path.lexists(path):
            os.replace(temporary, path)
            fsync_directory(path.parent)
        if not os.path.lexists(path):
            fail("Desk registration disappeared before readback")
        require_exact_desk_file(path, content, mode, uid)
    finally:
        temporary.unlink(missing_ok=True)


def require_desk_registration_inventory(paths: dict[Path, tuple[bytes, int]]) -> None:
    complete = all(os.path.lexists(path) for path in paths)
    result = subprocess.run(["/usr/bin/systemctl", "list-units", "--all", "--type=service,socket",
                             "--plain", "--full", "--no-legend", "--no-pager"],
                            check=True, capture_output=True, text=True, timeout=10)
    for row in result.stdout.splitlines():
        name = row.split()[0] if row.strip() else ""
        if name.startswith(("agent-bridge-desk-acp@", "agent-bridge-desk-acp-")):
            fail("Desk registration requires existing ACP instances to finish first")
        if name in (DESK_SOCKET_UNITS[0], DESK_HTTP_UNIT) and not complete:
            fail("Desk incomplete registration has a loaded unit; operator review required")


def require_standalone_inventory(profile: dict, release: Path) -> None:
    helper = managed_inventory_source(release)
    log_dir = Path(profile["values"]["log_dir"])
    validate_root_directory(log_dir)
    if stat.S_IMODE(log_dir.lstat().st_mode) & 0o077:
        fail("Desk private rollout inventory directory is unsafe")
    account = pwd.getpwnam(profile["values"]["runtime_user"])
    with tempfile.TemporaryDirectory(prefix=".desk-inventory-", dir=log_dir) as scratch:
        result = subprocess.run(["/usr/bin/bash", "-c",
            'set -Eeuo pipefail; source "$1"; shift; standalone_desk_inventory "$@"',
            "bash", str(helper), profile["values"]["environment"], account.pw_dir, profile["values"]["node_bin"],
            str(profile["current"]), str(release), str(release),
            profile["values"]["runtime_user"], str(Path(scratch)/"evidence"),
            str(len(profile["units"])), *profile["units"], *profile["databases"]],
            env={"PATH":"/usr/bin:/bin", "LANG":"C.UTF-8"}, capture_output=True, timeout=60, check=False)
    if result.returncode or not 0 < len(result.stdout) <= TRANSACTION_MAX_BYTES:
        fail("Desk standalone effective inventory is unverified")


def run_desk_owner_cli(profile: dict, release: Path, command: str) -> bytes:
    account = pwd.getpwnam(profile["values"]["runtime_user"])
    result = subprocess.run(["/usr/sbin/runuser", "--user", account.pw_name, "--",
        profile["values"]["node_bin"], str(release/"dist/desk/localAuthCli.js"), command],
        cwd=release, env={"PATH":"/usr/bin:/bin", "HOME":account.pw_dir}, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, timeout=15, check=False)
    if result.returncode or len(result.stdout) > 16384:
        fail("Desk runtime owner verification refused")
    return result.stdout


def require_desk_socket_owner(path: Path, uid: int, directory_uid: int, directory_mode: int) -> None:
    validate_root_directory(path.parent.parent)
    directory = path.parent.lstat()
    info = path.lstat()
    if (not stat.S_ISDIR(directory.st_mode) or directory.st_uid != directory_uid
            or stat.S_IMODE(directory.st_mode) != directory_mode
            or not stat.S_ISSOCK(info.st_mode) or info.st_uid != uid or stat.S_IMODE(info.st_mode) != 0o600):
        fail("Desk socket ownership or permissions are unverified")


def require_desk_process_root(unit: str, release: Path, account) -> None:
    def main_pid() -> str:
        return subprocess.run(["/usr/bin/systemctl", "show", unit, "--property=MainPID", "--value"],
                              check=True, capture_output=True, text=True, timeout=10).stdout.strip()
    pid = main_pid()
    if not re.fullmatch(r"[1-9][0-9]*", pid) or int(pid) <= 1:
        fail("Desk active runtime process unavailable")
    process = Path("/proc")/pid
    status = (process/"status").read_text(encoding="utf-8")
    for key, expected in (("Uid", account.pw_uid), ("Gid", account.pw_gid)):
        field = re.search(rf"(?m)^{key}:\s*([0-9]+)[ \t]+([0-9]+)[ \t]+([0-9]+)[ \t]+([0-9]+)$", status)
        if not field or any(int(value) != expected for value in field.groups()):
            fail("Desk active runtime account changed")
    if (os.readlink(process/"cwd") != str(release)
            or f"0::/system.slice/{unit}" not in (process/"cgroup").read_text(encoding="utf-8").splitlines()
            or (process/"cwd").stat().st_ino != release.stat().st_ino
            or (process/"cwd").stat().st_dev != release.stat().st_dev or main_pid() != pid):
        fail("Desk active runtime root or unit identity changed")


def require_desk_http_ready(base_path: str, public_origin: str | None = None) -> None:
    # Direct loopback request, never a proxy or a credential. The unpaired
    # browser session endpoint must refuse before the owner enables boot.
    connection = http.client.HTTPConnection("127.0.0.1", 8765, timeout=2)
    try:
        headers = {"Host": public_origin.removeprefix("https://")} if public_origin is not None else {}
        connection.request("GET", base_path.rstrip("/") + "/api/auth/session", headers=headers)
        if connection.getresponse().status != 401:
            fail("Desk unauthenticated HTTP readiness unverified")
    finally:
        connection.close()


def desk_unit_file_state(name: str) -> str:
    state = subprocess.run(["/usr/bin/systemctl", "show", name, "--property=UnitFileState", "--value"],
                           check=True, capture_output=True, text=True, timeout=10).stdout.strip()
    if state not in ("enabled", "disabled"):
        fail("Desk unit enablement unverified")
    return state


def wait_registered_desk_http(profile: dict, release: Path, base_path: str, public_origin: str | None) -> None:
    account = pwd.getpwnam(profile["values"]["runtime_user"])
    deadline = time.monotonic()+30
    while True:
        try:
            require_desk_socket_owner(DESK_OWNER_SOCKET, account.pw_uid, account.pw_uid, 0o700)
            sessions = json.loads(run_desk_owner_cli(profile, release, "sessions"))
            if not isinstance(sessions,list): fail("Desk owner socket readback unverified")
            require_desk_process_root(DESK_HTTP_UNIT, release, account)
            require_desk_http_ready(base_path, public_origin)
            break
        except (OSError, ValueError, RuntimeError, http.client.HTTPException):
            if time.monotonic() >= deadline: fail("Desk HTTP readiness unverified; retain exact registration for retry")
            time.sleep(0.25)


def start_registered_desk(profile: dict, release: Path, base_path: str, public_origin: str | None = None) -> None:
    was_enabled = desk_unit_file_state(DESK_SOCKET_UNITS[0]) == "enabled"
    desk_unit_file_state(DESK_HTTP_UNIT)
    try:
        # Weak socket wants link first; persistent socket boot intent last.
        # No service restart or cancellation of an accepted ACP instance.
        subprocess.run(["/usr/bin/systemctl", "start", DESK_SOCKET_UNITS[0]], check=True, timeout=30)
        account = pwd.getpwnam(profile["values"]["runtime_user"])
        require_desk_socket_owner(DESK_ACP_SOCKET, account.pw_uid, 0, 0o755)
        subprocess.run(["/usr/bin/systemctl", "start", DESK_HTTP_UNIT], check=True, timeout=30)
        wait_registered_desk_http(profile, release, base_path, public_origin)
        subprocess.run(["/usr/bin/systemctl", "enable", DESK_HTTP_UNIT], check=True, timeout=30)
        subprocess.run(["/usr/bin/systemctl", "enable", DESK_SOCKET_UNITS[0]], check=True, timeout=30)
        for name in (DESK_SOCKET_UNITS[0], DESK_HTTP_UNIT):
            if desk_unit_file_state(name) != "enabled":
                fail("Desk enablement readback unverified")
        for name in (DESK_SOCKET_UNITS[0], DESK_HTTP_UNIT):
            if subprocess.run(["/usr/bin/systemctl", "is-active", "--quiet", name], check=False, timeout=10).returncode:
                fail("Desk service readiness changed during enablement")
    except Exception:
        # Preserve verified registration bytes for exact retry. On a first
        # opt-in failure, close new admission and HTTP only; never stop an
        # accepted ACP instance or undo an already enabled owner's intent.
        if not was_enabled:
            for args in (("disable", DESK_SOCKET_UNITS[0]), ("stop", DESK_SOCKET_UNITS[0]), ("stop", DESK_HTTP_UNIT)):
                try:
                    if subprocess.run(["/usr/bin/systemctl", *args], check=False, timeout=30).returncode:
                        print("agent-bridge-deploy: Desk optional service cleanup unverified; operator review required", file=sys.stderr)
                except Exception:
                    print("agent-bridge-deploy: Desk optional service cleanup unverified; operator review required", file=sys.stderr)
        raise


def desk_systemd_property(name: str, property_name: str) -> str:
    return subprocess.run(["/usr/bin/systemctl", "show", name, "--property=" + property_name, "--value"],
                          check=True, capture_output=True, text=True, timeout=10).stdout.strip()


def stop_registered_desk_http() -> None:
    # Close session and transport authority before publishing a different
    # durable origin. An interrupted owner cannot leave the old HTTP session
    # active against a new config; the independent ACP listener is untouched.
    subprocess.run(["/usr/bin/systemctl", "stop", DESK_HTTP_UNIT], check=True, timeout=30)
    if (any(desk_systemd_property(DESK_HTTP_UNIT, key) != expected for key, expected in
            (("ActiveState", "inactive"), ("SubState", "dead"), ("MainPID", "0"), ("ControlPID", "0")))
            or os.path.lexists(DESK_OWNER_SOCKET)):
        fail("Desk HTTP stop unverified; configuration was not reopened")


def replace_desk_configuration(previous: bytes, content: bytes) -> None:
    # Only this fixed root-private name may be replaced. Existing registration
    # must remain exact; never repair a missing, symlinked or foreign file.
    path = DESK_HTTP_ENV
    if not os.path.lexists(path):
        fail("Desk registered configuration missing")
    require_exact_desk_file(path, previous, 0o600, 0)
    if content == previous:
        publish_desk_file(path, previous, 0o600)
        return
    descriptor, name = tempfile.mkstemp(prefix=".desk-configuration-", dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        if not os.path.lexists(path):
            fail("Desk registered configuration disappeared")
        require_exact_desk_file(path, previous, 0o600, 0)
        os.replace(temporary, path)
        fsync_directory(path.parent)
        require_exact_desk_file(path, content, 0o600, 0)
    finally:
        temporary.unlink(missing_ok=True)


def configure_registered_desk(profile: dict, release: Path, paths: dict[Path, tuple[bytes, int]],
                              installation_id: str, base_path: str | None, public_origin: str | None,
                              local_only: bool) -> tuple[str, str | None]:
    # Caller already holds the same deployment/rollout locks and proved the
    # accepted immutable release. Do not use the initial registration
    # inventory guard here: existing ACP instances are valid and survive.
    if not all(os.path.lexists(path) for path in (*paths, DESK_HTTP_ENV)):
        fail("Desk configuration requires complete registered units and defaults")
    old_id, old_base, old_origin, previous = validate_desk_http_configuration(profile)
    if old_id != installation_id:
        fail("Desk registered installation identity changed")
    require_exact_desk_file(DESK_HTTP_ENV, previous, 0o600, 0)
    for path, (content, mode) in paths.items():
        require_exact_desk_file(path, content, mode, 0)
    require_desk_socket_compatibility(True)
    if any(desk_unit_file_state(name) != "enabled" for name in (DESK_SOCKET_UNITS[0], DESK_HTTP_UNIT)):
        fail("Desk configuration requires complete enabled registration")
    if desk_systemd_property(DESK_SOCKET_UNITS[0], "SubState") != "listening":
        fail("Desk ACP listener unavailable")
    account = pwd.getpwnam(profile["values"]["runtime_user"])
    require_desk_socket_owner(DESK_ACP_SOCKET, account.pw_uid, 0, 0o755)
    if desk_systemd_property(DESK_HTTP_UNIT, "ActiveState") == "active":
        require_desk_process_root(DESK_HTTP_UNIT, release, account)
        require_desk_socket_owner(DESK_OWNER_SOCKET, account.pw_uid, account.pw_uid, 0o700)
    desired_base = old_base if base_path is None else base_path
    desired_origin = None if local_only else (old_origin if public_origin is None else public_origin)
    content = render_desk_http_configuration(profile, installation_id, desired_base, desired_origin)
    stop_registered_desk_http()
    # New bytes remain durable for retry after failure or owner interruption.
    # Do not re-start the previous authority or stop any ACP work.
    try:
        replace_desk_configuration(previous, content)
        subprocess.run(["/usr/bin/systemctl", "start", DESK_HTTP_UNIT], check=True, timeout=30)
        wait_registered_desk_http(profile, release, desired_base, desired_origin)
    except Exception:
        try:
            stop_registered_desk_http()
        except Exception:
            print("agent-bridge-deploy: Desk HTTP cleanup unverified; operator review required", file=sys.stderr)
        raise
    return desired_base, desired_origin


def enable_standalone_desk(base_path: str | None = "/desk", public_origin: str | None = None,
                           *, configure: bool = False, local_only: bool = False) -> str:
    if base_path is not None and not valid_desk_base_path(base_path):
        fail("invalid Desk base path")
    if not valid_desk_public_origin(public_origin):
        fail("invalid Desk public HTTPS origin")
    if configure and base_path is None and public_origin is None and not local_only:
        fail("requires an explicit Desk configuration change")
    if local_only and (not configure or public_origin is not None):
        fail("conflicting Desk origin options")
    if os.geteuid() != 0 or Path(__file__).absolute() != Path("/usr/local/sbin/agent-bridge-deploy"):
        fail("Desk enablement requires the installed root deployment owner")
    validate_root_directory(Path(__file__).parent)
    validate_private_helper(Path(__file__))
    with _deployment_lock_descriptor(DEPLOY_LOCK, True, blocking=False) as deploy_fd, \
         _deployment_lock_descriptor(ROLLOUT_LOCK, True, blocking=False) as rollout_fd:
        locked = ((DEPLOY_LOCK, deploy_fd), (ROLLOUT_LOCK, rollout_fd))
        require_rollout_lock_identity(ROLLOUT_CONFIG.parent, locked, 0)
        for _, fd in locked: require_held_flock(fd)
        profile = require_standalone_desk_profile()
        require_quiescent_handoffs(True)
        require_sentinel_absent(rollout_sentinel(True))
        commit = os.readlink(profile["current"])
        if not SHA.fullmatch(commit) or not release_health_readback(commit):
            fail("Desk requires an accepted healthy immutable release")
        verify_prior_helper_cohort(profile, commit, require_root_tree=True)
        release = profile["release_root"]/commit
        # The installed root bootstrap pair must be the active manifest's bytes.
        if (digest(Path(__file__)) != digest(release/"scripts/agent-bridge-deploy.py")
                or digest(RELEASE_STAGE_HELPER) != digest(release/"scripts/release-stage.py")):
            fail("Desk installed deployment bootstrap cohort mismatch")
        require_standalone_inventory(profile, release)
        require_desk_process_root("agent-bridge-outward-capacity.service", release, pwd.getpwnam(profile["values"]["runtime_user"]))
        active = json.loads(read_trusted_bytes(release/"manifest.json", 0, 64*1024*1024), object_pairs_hook=no_duplicate_keys)
        if not isinstance(active, dict) or active.get("commit") != commit or active.get("schema_version") != 1:
            fail("Desk active release manifest unverified")
        rendered = require_compatible_desk_socket_templates(release, active, DESK_SOCKET_UNIT_DIRECTORY,
            profile["values"]["runtime_user"], None, 0, http=True, native_units=tuple(profile["units"]) if len(profile["units"]) > 1 else (), durable_sessions=os.path.lexists(DESK_SESSION_STATE), check_installed=False)
        validate_root_directory(DESK_SOCKET_UNIT_DIRECTORY)
        validate_root_directory(DESK_HTTP_ENV.parent)
        installation_id = run_desk_owner_cli(profile, release, "installation-id").decode("ascii").rstrip("\n")
        paths = {DESK_SOCKET_UNIT_DIRECTORY/name:(data,0o644) for name,data in rendered.items()}
        if not configure:
            base_path = "/desk" if base_path is None else base_path
            paths[DESK_HTTP_ENV] = (render_desk_http_configuration(profile, installation_id, base_path, public_origin),0o600)
            for path,(content,mode) in paths.items():
                require_exact_desk_file(path, content, mode, 0)
            require_desk_registration_inventory(paths)
        require_rollout_lock_identity(ROLLOUT_CONFIG.parent, locked, 0)
        for _, fd in locked: require_held_flock(fd)
        if os.readlink(profile["current"]) != commit or digest(ROLLOUT_CONFIG) != profile["configSha256"]:
            fail("Desk activation authority changed")
        require_sentinel_absent(rollout_sentinel(True))
        if configure:
            base_path, public_origin = configure_registered_desk(profile, release, paths, installation_id,
                                                                 base_path, public_origin, local_only)
            return "Standalone Desk configured at " + (public_origin or "http://127.0.0.1:8765") + base_path
        for path,(content,mode) in paths.items():
            publish_desk_file(path, content, mode)
        subprocess.run(["/usr/bin/systemctl", "daemon-reload"], check=True, timeout=30)
        require_desk_socket_compatibility(True)
        start_registered_desk(profile, release, base_path, public_origin)
        return "Standalone Desk enabled at " + (public_origin or "http://127.0.0.1:8765") + base_path


def retained_prior_supports_managed_transaction() -> bool:
    # Eligibility readback is a narrowing observation, not authority. The
    # existing current verifier remains authoritative, and the worker repeats
    # this read under the real deploy lock before any legacy/managed mutation.
    require_existing_upgrade_current(True)
    root = Path(configured_value(ROLLOUT_CONFIG,"release_root"))
    current = Path(configured_value(ROLLOUT_CONFIG,"current_pointer"))
    release = root / os.readlink(current)
    helper = release / "scripts/rollout-agent-bridge.sh"
    validate_root_directory(helper.parent)
    validate_private_helper(helper)
    return retained_transaction_header(release,release.name,0).startswith(MANAGED_TRANSACTION_HEADER)


def validate_durable_handoff_manifest(archive: Path, commit: str, sha256: str, environment: str) -> dict:
    # This process may already have verified the exact root-owned archive
    # while acquiring the outer guard. Re-bind its bytes before reuse.
    prior=VERIFIED_MANIFESTS.get(sha256)
    if prior is not None and prior.get("commit")==commit and secure_handoff_archive(archive,sha256,True):
        return prior
    validated_commit,validated_sha,_=validate_archive(archive,None,datetime.now(timezone.utc),True,environment,RELEASE_STAGE_HELPER)
    if (validated_commit,validated_sha)!=(commit,sha256):
        raise RolloutReceiptError("managed handoff archive identity changed")
    return VERIFIED_MANIFESTS[sha256]


def integrated_protected_owner_present() -> bool:
    # The OSS release root itself is shared by standalone installations.
    # Existing Platform-owned artifacts/host identity are the discriminator;
    # any partial or dangling ownership evidence requires the real guard.
    paths = (PROTECTED_APPLIANCE_ROOT/"PLATFORM-APPLIANCE-MANIFEST.json",
             PROTECTED_APPLIANCE_ROOT/"src/appliance/protected-desk-runtime.py",
             ROLLOUT_CONFIG.parent/"workspace.env",
             ROLLOUT_CONFIG.parent/"agent-bridge.env",
             ROLLOUT_CONFIG.parent/"appliance-credential",
             PROTECTED_CONTROL_UNIT)
    for path in paths:
        try:
            path.lstat()
            return True
        except FileNotFoundError:
            parent=path.parent
            while True:
                try:
                    parent.lstat()
                    validate_root_directory(parent)
                    break
                except FileNotFoundError:
                    if parent==parent.parent: raise
                    parent=parent.parent
    return False


def candidate_supports_managed_transaction(verified: dict) -> bool:
    # Only a regular, hash-verified older helper means a legacy target.
    # Missing/nonregular source cannot silently select the legacy owner.
    value=verified.get("_managed_transaction_api5")
    if type(value) is not bool:
        raise RolloutReceiptError("managed candidate rollout helper identity unverified")
    return value


@contextmanager
def first_adoption_guard(archive: Path, commit: str, sha256: str):
    # Outer lock precedes both OSS locks. If the narrowing observation
    # changes before acquisition, the recheck under the deploy lock refuses
    # first entry rather than silently selecting legacy.
    if (managed_rollout_owner_present(True) or not integrated_protected_owner_present()
            or not retained_prior_supports_managed_transaction()):
        yield None
        return
    verified=validate_durable_handoff_manifest(archive,commit,sha256,configured_value(ROLLOUT_CONFIG,"environment"))
    if not candidate_supports_managed_transaction(verified):
        yield None
        return
    fd = acquire_protected_adoption_guard()
    try:
        yield fd
    finally:
        os.close(fd)


def read_protected_desk_binding(owner, release: Path, inventory: dict) -> dict:
    profile = owner.profile
    if "guestSnapshot" in profile:
        owner._require_lock()
        account = pwd.getpwnam(profile["values"]["runtime_user"])
        if account.pw_uid <= 0 or account.pw_gid <= 0:
            raise RolloutReceiptError("managed runtime account must exist and be nonroot")
        snapshot = profile["guestSnapshot"]
        binding = {
            "projectionSha256": snapshot["projectionSha256"],
            "installationIdentitySha256": profile["installationIdentitySha256"],
            "uid": account.pw_uid,
            "gid": account.pw_gid,
            "environment": dict(snapshot["effectiveEnvironment"]),
        }
        return validate_protected_desk_binding(binding, profile, inventory)
    if owner.uid != 0:
        raise RolloutReceiptError("protected Desk projection requires root")
    owner._require_lock()
    pin, artifact, inputs, selected = read_pinned_protected_desk_projection()
    account = pwd.getpwnam(profile["values"]["runtime_user"])
    result = subprocess.run(["/usr/bin/systemctl","show","agent-bridge-bot.service","--property=User","--property=Group"],
                            capture_output=True,text=True,timeout=5,check=False,env=managed_readback_environment(owner))
    rows = result.stdout.splitlines()
    properties = dict(row.split("=",1) for row in rows if "=" in row)
    if (result.returncode or len(rows)!=2 or set(properties)!={"User","Group"}
            or properties["User"]!=account.pw_name or account.pw_uid<=0 or account.pw_gid<=0):
        raise RolloutReceiptError("protected Desk runtime owner changed")
    if properties["Group"]:
        import grp
        if grp.getgrnam(properties["Group"]).gr_gid != account.pw_gid:
            raise RolloutReceiptError("protected Desk runtime group changed")
    # Source the single existing verification owner for inherited scalar
    # EnvironmentFile values. The installed selection overrides them, exactly
    # as the normal protected launcher appends its private runtime file.
    keys = [key for key in PROTECTED_DESK_INHERITED if key not in selected]
    helper = managed_inventory_source(release)
    result = subprocess.run([
        "/usr/bin/bash","-c", 'set -Eeuo pipefail; source "$1"; shared="$2"; release="$3"; shift 3; '
        'for key; do read_env_key "$shared" "$key" "" allow-empty; read_env_key "$release" "$key" "$resolved_env_value" allow-empty; '
        r'printf "%s\0%s\0" "$key" "$resolved_env_value"; done',
        "bash",str(helper),inputs["sharedEnv"],inputs["releaseEnv"],*keys],
        env=managed_readback_environment(owner),capture_output=True,timeout=10,check=False)
    if result.returncode or len(result.stdout)>TRANSACTION_MAX_BYTES:
        raise RolloutReceiptError("protected Desk inherited runtime unverified")
    fields = result.stdout.decode("utf-8").split("\0")
    if fields[-1]!="" or fields[:-1:2]!=keys or len(fields)!=2*len(keys)+1:
        raise RolloutReceiptError("protected Desk inherited runtime unverified")
    env = {key:value for key,value in zip(fields[:-1:2],fields[1:-1:2]) if value}
    env.update({key:value for key,value in selected.items() if key in PROTECTED_DESK_REQUIRED | set(PROTECTED_DESK_INHERITED)})
    binding = {"projectionSha256":pin,"platformArtifact":artifact,"uid":account.pw_uid,"gid":account.pw_gid,"environment":env}
    return validate_protected_desk_binding(binding,profile,inventory)


def validate_private_initialize_response(data: bytes, identity: dict, deferred_capacity: bool) -> None:
    try:
        if not 0<len(data)<=16384 or len(data.splitlines())!=1:
            raise ValueError()
        frame = json.loads(data,object_pairs_hook=no_duplicate_keys)
        result = frame["result"]
        capabilities = result["agentCapabilities"]
        bridge = capabilities["_meta"]["agent-bridge"]
        if (frame.get("jsonrpc")!="2.0" or type(frame.get("id")) is not int or frame["id"]!=1
                or "error" in frame or type(result.get("protocolVersion")) is not int or result["protocolVersion"]!=1
                or result["agentInfo"].get("name")!="agent-bridge"
                or capabilities.get("loadSession") is not True or bridge.get("releaseIdentity")!=identity
                or any(type(bridge.get(key)) is not int or bridge[key]!=1 for key in ("workstreams","workstreamEvents","historyPages","artifacts"))
                or (deferred_capacity and (type(bridge.get("deferredCapacity")) is not int or bridge["deferredCapacity"]!=1))
                or (not deferred_capacity and "deferredCapacity" in bridge)):
            raise ValueError()
    except (KeyError,TypeError,ValueError,AttributeError,RolloutReceiptError):
        raise RolloutReceiptError("private protected ACP initialize unverified") from None


def run_private_protected_initialize(release: Path, fingerprint: str, transaction_id: str, binding: dict,
                                     identity: dict, deferred_capacity: bool) -> None:
    # The root caller already proved the fixed profile, current artifact and
    # receipt. One finite, root-owned anonymous read-only stdin grants only
    # initialize on the exact transaction-named nonroot transient unit.
    if (os.geteuid()!=0 or binding["uid"]<=0 or binding["gid"]<=0
            or not receipt_matches(fingerprint,r"[0-9a-f]{64}")
            or not receipt_matches(transaction_id,r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")):
        raise RolloutReceiptError("invalid protected ACP transaction unit")
    unit = "agent-bridge-desk-acp-"+transaction_id+".service"
    if known_transient_unit_is_active(unit):
        raise RolloutReceiptError("private protected ACP unit is not collected")
    values = binding["environment"]
    account = pwd.getpwuid(binding["uid"])
    env = {**values,"PATH":"/usr/bin:/bin","HOME":account.pw_dir,"NODE_ENV":"production",
           "AGENT_BRIDGE_DESK_ROLLOUT_GENERATION":fingerprint}
    if deferred_capacity:
        env["BRIDGE_OUTWARD_DEFERRED_CAPACITY_ENABLED"]="1"
    command = [SYSTEMD_RUN,"--quiet","--wait","--pipe","--collect",
               f"--uid={binding['uid']}",f"--gid={binding['gid']}",f"--unit={unit}",
               f"--working-directory={release}","--property=RuntimeMaxSec=30s","--property=TimeoutStopSec=5s",
               "--property=PrivateNetwork=yes","/usr/bin/env","-i",*(f"{key}={value}" for key,value in sorted(env.items())),
               values["NODE_BIN"],str(release/"dist/acpServer/stdio.js")]
    request = b'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}\n'
    try:
        with tempfile.TemporaryFile() as request_file, tempfile.TemporaryFile() as output:
            os.fchmod(request_file.fileno(),0o600)
            request_file.write(request); request_file.flush(); request_file.seek(0)
            fd = os.open(f"/proc/self/fd/{request_file.fileno()}",os.O_RDONLY|os.O_CLOEXEC)
            try:
                result = subprocess.run(command,stdin=fd,stdout=output,stderr=subprocess.DEVNULL,
                                        env={"PATH":"/usr/bin:/bin"},timeout=40,check=False)
            finally: os.close(fd)
            if result.returncode:
                raise RolloutReceiptError("private protected ACP initialize failed")
            output.seek(0)
            validate_private_initialize_response(output.read(16385),identity,deferred_capacity)
    except (OSError,subprocess.SubprocessError):
        raise RolloutReceiptError("private protected ACP initialize failed") from None
    finally:
        if known_transient_unit_is_active(unit):
            try:
                subprocess.run(["/usr/bin/systemctl","stop",unit],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                               env={"PATH":"/usr/bin:/bin"},timeout=10,check=False)
            except subprocess.SubprocessError:
                pass
            deadline = time.monotonic()+5
            while known_transient_unit_is_active(unit):
                if time.monotonic()>=deadline:
                    raise RolloutReceiptError("private protected ACP unit collection unverified")
                time.sleep(0.1)


def verify_managed_protected_desk(owner) -> None:
    if owner.uid!=0:
        raise RolloutReceiptError("private protected ACP requires root")
    owner._require_lock()
    for _,fd in owner.locked: require_held_flock(fd)
    receipt,fingerprint = owner.read_with_fingerprint()
    if not receipt or receipt["phase"] not in ("draining", "contained", "backed_up", "verifying"):
        raise RolloutReceiptError("private protected ACP requires verification-ready receipt")
    manifest = owner.private_manifest()
    profile = owner.profile
    active = os.readlink(profile["current"])
    permitted = (receipt["previousCommit"],receipt["candidateCommit"]) if receipt["phase"] == "verifying" else (receipt["previousCommit"],)
    if active not in permitted:
        raise RolloutReceiptError("private protected ACP current release mismatch")
    validate_root_directory(RELEASE_STAGE_HELPER.parent)
    validate_private_helper(RELEASE_STAGE_HELPER)
    stage = staging_module(RELEASE_STAGE_HELPER,profile["values"]["release_stage_sha256"])
    candidate = verify_immutable_retained_release(stage,profile["release_root"],receipt["candidateCommit"],receipt["artifactSha256"])
    # Effective inventory reuses candidate helper bytes even when probing the
    # retained prior root. Both sources must be proved before root import.
    release = candidate if active==receipt["candidateCommit"] else verify_immutable_retained_release(
        stage,profile["release_root"],active,manifest["previousArtifactSha256"])
    activation = staging_module(release/"scripts/release-activate.py")
    if existing_current_target(profile["release_root"],profile["current"],activation,True)!=active:
        raise RolloutReceiptError("private protected ACP current release mismatch")
    reprove_managed_effective_inventory(owner,receipt,manifest,active_commit=active,modes="original")
    loaded = json.loads((release/"manifest.json").read_bytes(),object_pairs_hook=no_duplicate_keys)
    metadata = loaded.get("release") or {}
    identity = {"commit":active,"tag":metadata.get("tag"),"version":metadata.get("compatibility_version")}
    if (loaded.get("build_strategy")!="compiled" or not all(isinstance(value,str) and value for value in identity.values())
            or json.loads((release/"package.json").read_bytes(),object_pairs_hook=no_duplicate_keys).get("version")!=identity["version"]):
        raise RolloutReceiptError("private protected ACP installed identity unavailable")
    capacity_status = subprocess.run(["/usr/bin/systemctl","is-active","--quiet","agent-bridge-outward-capacity.service"],
                                     env={"PATH":"/usr/bin:/bin"},timeout=5,check=False).returncode
    capacity = capacity_status==0
    if capacity_status not in (0,3,4) or capacity != ("agent-bridge-outward-capacity.service" in managed_resident_units(profile, manifest["units"])):
        raise RolloutReceiptError("private protected ACP capacity owner unverified")
    run_private_protected_initialize(release,fingerprint,receipt["transactionId"],manifest["protectedDeskRuntime"],identity,capacity)
    if owner.read_with_fingerprint()!=(receipt,fingerprint) or os.readlink(profile["current"])!=active:
        raise RolloutReceiptError("private protected ACP authority changed")
    reprove_managed_effective_inventory(owner,receipt,manifest,active_commit=active,modes="original")


def managed_resident_units(profile: dict, units: list[str]) -> list[str]:
    # A guest may hold installed but inactive units. They are contained with the
    # rest, but only Platform's active restart cohort is started and checked.
    return list(profile["guestSnapshot"]["activeRestartCohort"]) if "guestSnapshot" in profile else units


def managed_candidate_start_context(owner, receipt: dict, manifest: dict, helper: Path, restore_owner,
                                    phase: str, *, previous: bool = False) -> subprocess.CompletedProcess:
    profile = owner.profile
    auxiliary = manifest["auxiliaryUnits"]
    root = profile["release_root"]
    units = managed_resident_units(profile, profile["units"])
    environment = managed_readback_environment(owner)
    environment.pop("AGENT_BRIDGE_ROLLOUT_GUEST", None)
    if "guestSnapshot" in profile:
        environment["AGENT_BRIDGE_ROLLOUT_GUEST"] = "1"
    with managed_runtime_lock_fds(owner) as fds:
        return subprocess.run([
            "/usr/bin/bash", "-c", 'set -Eeuo pipefail; source "$1"; shift; managed_candidate_start "$@"',
            "bash", str(helper), phase, manifest["artifactDir"], str(root / receipt["previousCommit" if previous else "candidateCommit"]),
            str(root / receipt["previousCommit"]), str(profile["current"]), profile["values"]["runtime_user"],
            str(restore_owner.__file__), manifest["modeRecord"],
            auxiliary[0]["unit"] if auxiliary else "", "1" if auxiliary and auxiliary[0]["enabled"] else "0",
            *map(str, fds), str(len(units)), *units, *profile["databases"],
        ], env=environment, check=False, capture_output=True, text=True,
            pass_fds=fds)


def migrate_and_start_managed_candidate(owner, restore_owner) -> str:
    # One forward attempt, only from the complete durable backup. Interrupted
    # switching/verifying never re-enters migration or restarts the candidate.
    receipt = owner.read()
    if not receipt or receipt["phase"] != "backed_up":
        raise RolloutReceiptError("managed candidate start requires complete backup")
    manifest = owner.private_manifest()
    profile = owner.profile
    root = profile["release_root"]
    helper, verified_restore = verified_managed_containment_helpers(owner, receipt, manifest)
    if Path(restore_owner.__file__) != Path(verified_restore.__file__):
        raise RolloutReceiptError("managed offline helper identity changed")
    if os.readlink(profile["current"]) != receipt["previousCommit"]:
        raise RolloutReceiptError("managed candidate previous pointer changed")
    activation = root / receipt["candidateCommit"] / "scripts/release-activate.py"
    activation_owner = staging_module(activation)
    # Use the existing prepared receipt owner. Neither candidate nor prior
    # can fall back to a repair/download after the drain.
    for commit in (receipt["previousCommit"], receipt["candidateCommit"]):
        activation_owner.require_prepared_host_components(root, commit)
    # Existing actor/timer owners must prove a read-only no-op floor. Do not
    # alter root configuration not covered by this managed restore-set.
    reprove_managed_effective_inventory(owner, receipt, manifest)
    if managed_candidate_start_context(owner, receipt, manifest, helper, verified_restore, "check").returncode:
        raise RolloutReceiptError("managed startup compatibility floor unverified")
    migrate_managed_transaction(owner, verified_restore)
    owner._require_lock()
    environment = managed_readback_environment(owner)
    environment["AGENT_BRIDGE_RUNTIME_USER"] = profile["values"]["runtime_user"]
    environment["NODE_BIN"] = profile["values"]["node_bin"]
    try:
        result = subprocess.run([
            "/usr/bin/python3", str(activation), "--release-root", str(root),
            "--current", str(profile["current"]), "--expected-commit", receipt["candidateCommit"],
        ], env=environment, check=False, pass_fds=tuple(fd for _, fd in owner.locked))
    except (OSError, subprocess.SubprocessError):
        raise SystemExit("managed activation outcome uncertain; closed receipt retained for successor")
    if result.returncode:
        # The existing activation CLI maps a failed/killed/timed-out
        # component installer to generic nonzero. Do not infer that its
        # descendants are quiescent; the exact detached successor owns restore.
        raise SystemExit("managed activation outcome uncertain; closed receipt retained for successor")
    if os.readlink(profile["current"]) != receipt["candidateCommit"]:
        raise RolloutReceiptError("managed candidate pointer unverified")
    # A prepared component commit can alter effective service definitions.
    # Never start a cohort whose exact private mapping no longer matches.
    reprove_managed_effective_inventory(owner, receipt, manifest, active_commit=receipt["candidateCommit"])
    # The pointer is durable but the transaction remains closed. Verifying
    # precedes the first possible resident start or SQLite mode reopening.
    receipt = owner.advance("verifying")
    try:
        result = managed_candidate_start_context(owner, receipt, manifest, helper, verified_restore, "start")
    except (OSError, subprocess.SubprocessError):
        raise SystemExit("managed startup outcome uncertain; closed receipt retained for successor")
    if result.returncode < 0 or result.returncode >= 128:
        # A killed shell can leave a systemctl descendant. Do not race it
        # with rollback; the existing successor worker must prove this exact
        # handoff cgroup quiescent before recovering the pending receipt.
        raise SystemExit("managed startup outcome uncertain; closed receipt retained for successor")
    boundary = result.stdout.strip()
    if result.returncode or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", boundary):
        # A completed failed start may have opened any of the databases.
        # Prove actual containment before proceeding to backup restore.
        run_managed_containment(owner, manifest, helper, verified_restore, "candidate-start-failure-containment-evidence.json")
        raise RolloutReceiptError("managed candidate startup unverified")
    # This is only the existing service smoke evidence. Private real ACP
    # initialize and final DB acceptance still have to precede accepted.
    return boundary


def rollback_managed_prepared_pointer(owner, receipt: dict, candidate: Path) -> None:
    profile = owner.profile
    helper = candidate / "scripts/release-activate.py"
    info = helper.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != owner.uid or info.st_mode & 0o222:
        raise RolloutReceiptError("invalid immutable rollback component helper")
    # The actual private helper is loaded from the verified candidate source.
    # Same-pointer recovery re-commits only the prior prepared cohort; the
    # existing activate owner handles the distinct pointer case as before.
    program = """import os, runpy, sys
from pathlib import Path
helper, root, current = map(Path,sys.argv[1:4])
previous,candidate = sys.argv[4:]
m = runpy.run_path(str(helper),run_name="release_activate_private")
m["require_prepared_host_components"](root,previous)
target=os.readlink(current)
if target==previous:
    m["commit_prepared_host_components"](root,root/previous,previous)
elif target==candidate:
    m["activate"](root,current,previous)
else:
    raise RuntimeError("unverified rollback pointer")
if os.readlink(current)!=previous:
    raise RuntimeError("previous pointer not restored")
"""
    environment = managed_readback_environment(owner)
    environment["AGENT_BRIDGE_RUNTIME_USER"] = profile["values"]["runtime_user"]
    environment["NODE_BIN"] = profile["values"]["node_bin"]
    owner._require_lock()
    try:
        result = subprocess.run(["/usr/bin/python3", "-I", "-c", program, str(helper),
                                 str(profile["release_root"]), str(profile["current"]),
                                 receipt["previousCommit"], receipt["candidateCommit"]],
                                env=environment, check=False, pass_fds=tuple(fd for _, fd in owner.locked))
    except (OSError, subprocess.SubprocessError):
        raise SystemExit("managed component rollback outcome uncertain; closed receipt retained for successor")
    if result.returncode:
        # Like candidate activation, generic failure can hide a terminated or
        # timed-out installer with surviving descendants. Restore may retry
        # only from the existing quiescent successor worker.
        raise SystemExit("managed component rollback outcome uncertain; closed receipt retained for successor")
    if os.readlink(profile["current"]) != receipt["previousCommit"]:
        raise RolloutReceiptError("managed prepared component rollback unverified")


def restore_managed_transaction(owner) -> None:
    receipt = owner.read()
    if not receipt or receipt["phase"] not in ("switching", "verifying"):
        raise RolloutReceiptError("managed restore requires pending restore-required receipt")
    manifest = owner.private_manifest()
    profile = owner.profile
    if os.readlink(profile["current"]) not in (receipt["previousCommit"],receipt["candidateCommit"]):
        raise RolloutReceiptError("managed restore pointer unverified")
    helper, restore_owner = verified_managed_containment_helpers(owner, receipt, manifest)
    require_managed_original_modes(owner, manifest, restore_owner)
    reprove_managed_effective_inventory(owner,receipt,manifest,active_commit=os.readlink(profile["current"]),modes="recovery")
    # A prior process or partially started cohort cannot share a writer
    # boundary with restoration. Reprove actual complete containment first.
    run_managed_containment(owner, manifest, helper, restore_owner, "rollback-containment-evidence.json")
    validated = restore_owner.validate_backup_set(
        manifest["backupManifest"], manifest["backupSet"], profile["databases"],
        recover_parent_modes_with_manifest_sha256=receipt["backupManifestSha256"])
    owner._require_lock()
    try:
        result = subprocess.run([
            "/usr/bin/bash", "-c", 'set -Eeuo pipefail; source "$1"; shift; managed_restore_backup_rows "$@"',
            "bash", str(helper), str(restore_owner.__file__), *profile["databases"],
        ], input=validated + "\n", text=True, env=managed_readback_environment(owner), check=False,
            pass_fds=tuple(fd for _, fd in owner.locked))
    except (OSError, subprocess.SubprocessError):
        raise SystemExit("managed restore outcome uncertain; closed receipt retained for successor")
    if result.returncode < 0 or result.returncode >= 128:
        # A killed shell may leave its exact descriptor child. The existing
        # detached successor must first prove this worker cgroup quiescent.
        raise SystemExit("managed restore outcome uncertain; closed receipt retained for successor")
    # A completed partial/failed descriptor restore may have restored original
    # file modes. Independently recontain before any pointer recovery or exit.
    run_managed_containment(owner, manifest, helper, restore_owner, "rollback-restored-containment-evidence.json")
    if result.returncode:
        raise RolloutReceiptError("managed descriptor restore unverified")
    rollback_managed_prepared_pointer(owner, receipt, profile["release_root"] / receipt["candidateCommit"])


def managed_release_health(owner, manifest: dict, active: str) -> bool:
    systemctl = "/usr/bin/systemctl"
    if owner.uid != 0:
        test_root = managed_readback_environment(owner).get("AGENT_BRIDGE_ROLLOUT_TEST_ROOT")
        if not test_root:
            raise RolloutReceiptError("managed readiness requires root")
        systemctl = str(Path(test_root) / "bin/systemctl")
    units = [*managed_resident_units(owner.profile, manifest["units"]),
             *(item["unit"] for item in manifest["auxiliaryUnits"] if item["enabled"])]
    return read_release_units_health(owner.profile["current"], active, units, systemctl)


def accept_managed_started(owner, restore_owner, boundary: str, *, previous: bool = False) -> None:
    receipt = owner.read()
    if not receipt or receipt["phase"] == "accepted":
        raise RolloutReceiptError("managed acceptance requires pending transaction")
    manifest = owner.private_manifest()
    active = receipt["previousCommit" if previous else "candidateCommit"]
    # The real finite private initialize is the launch proof, not a health
    # status or a new public method. It also independently checks the
    # current immutable root, bound projection and exact worker collection.
    verify_managed_protected_desk(owner)
    run_managed_offline_database_phase(owner, restore_owner, "post_start", boundary=boundary, previous=previous)
    release = owner.profile["release_root"] / active
    comparator = staging_module(release / "scripts/rollout-acceptance.py")
    directory = Path(manifest["artifactDir"])
    before = directory / ("recovery-stopped-evidence.json" if previous else "stopped-evidence.json")
    after = directory / "post-start-evidence.json"
    # The same pre/post comparison owned by the ordinary rollout. No
    # second SQL interpretation; no acceptance from an unverified result.
    acceptance = comparator.compare(comparator.load(before), comparator.load(after))
    if acceptance.get("accepted") is not True:
        raise RolloutReceiptError("managed database acceptance unverified")
    write_handoff_json(directory, "acceptance-evidence.json", acceptance)
    if not managed_release_health(owner, manifest, active):
        raise RolloutReceiptError("managed service readiness changed before acceptance")
    reprove_managed_effective_inventory(owner, receipt, manifest, active_commit=active, modes="original")
    owner.accept(active, rolled_back=previous)


def recover_managed_transaction(owner) -> None:
    # Never repair/restore a terminal receipt. Recovery is authorized only
    # by this exact pending handoff after its old worker has been collected.
    receipt = owner.read()
    if not receipt or receipt["phase"] == "accepted":
        return
    manifest = owner.private_manifest()
    profile = owner.profile
    previous = receipt["previousCommit"]
    if receipt["phase"] == "draining":
        try:
            Path(manifest["artifactDir"]).lstat()
        except FileNotFoundError:
            # This proof includes exact original modes, bound effective
            # mapping, no prior stop attempt and healthy old cohort.
            abandon_untouched_drain(owner, receipt)
            return
    if receipt["phase"] in ("switching", "verifying"):
        restore_managed_transaction(owner)
        if receipt["phase"] == "switching":
            owner.advance("verifying")
    else:
        if os.readlink(profile["current"]) != previous:
            raise RolloutReceiptError("managed pre-switch recovery pointer changed")
        helper, restore_owner = verified_managed_containment_helpers(owner, receipt, manifest)
        reprove_managed_effective_inventory(owner,receipt,manifest,active_commit=previous,modes="recovery")
        # The durable mode evidence is written before the first chmod.
        # A partly completed stop has not migrated or switched anything.
        # Contain again, preserving original evidence; no backup invented.
        run_managed_containment(owner, manifest, helper, restore_owner, "recovery-containment-evidence.json")
        require_managed_original_modes(owner, manifest, restore_owner)
        if receipt["phase"] == "draining":
            owner.advance("contained")
        if receipt["phase"] != "backed_up":
            # Without this the restarted services would settle these Runs as
            # crashed. Reopening the previous release matters more.
            try:
                settle_interrupted_runs(owner, restore_owner)
            except RolloutReceiptError as error:
                print(f"agent-bridge-deploy: could not record resumes: {error}", file=sys.stderr)
    receipt = owner.read()
    manifest = owner.private_manifest()
    helper, restore_owner = verified_managed_containment_helpers(owner, receipt, manifest)
    reprove_managed_effective_inventory(owner, receipt, manifest, active_commit=previous, modes="contained")
    run_managed_offline_database_phase(owner, restore_owner, "inspect_previous", previous=True)
    try:
        result = managed_candidate_start_context(owner, receipt, manifest, helper, restore_owner, "start", previous=True)
    except (OSError, subprocess.SubprocessError):
        raise SystemExit("managed prior startup outcome uncertain; closed receipt retained for successor")
    if result.returncode < 0 or result.returncode >= 128:
        raise SystemExit("managed prior startup outcome uncertain; closed receipt retained for successor")
    boundary = result.stdout.strip()
    if result.returncode or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", boundary):
        run_managed_containment(owner, manifest, helper, restore_owner, "prior-start-failure-containment-evidence.json")
        raise RolloutReceiptError("managed prior service startup unverified")
    try:
        accept_managed_started(owner, restore_owner, boundary, previous=True)
    except Exception:
        # Publication may have succeeded before the final durability
        # barrier failed. Never contain a visible terminal generation.
        latest = owner.read()
        if latest and latest["phase"] == "accepted":
            raise
        # A prior verification failure cannot reopen admission or leave a
        # partially verified cohort running without containment.
        run_managed_containment(owner, manifest, helper, restore_owner, "prior-start-failure-containment-evidence.json")
        raise


def require_managed_noop(owner, commit: str, artifact_sha256: str) -> None:
    current = owner.read()
    profile = owner.profile
    if current and (current["phase"] != "accepted" or current["activeCommit"] != commit):
        raise RolloutReceiptError("managed current acceptance unverified")
    artifact = verify_prior_helper_cohort(profile, commit, require_installed=(current is None and "guestSnapshot" not in profile))
    if artifact != artifact_sha256 or os.readlink(profile["current"]) != commit:
        raise RolloutReceiptError("managed current artifact changed")
    root = profile["release_root"] / commit
    managed_containment_source(root)
    require_legacy_fences_clear(owner, commit)
    inventory = read_managed_inventory(owner, root, root)
    if "guestSnapshot" in profile:
        verify_guest_readable_database_provenance(owner, root, inventory)
    else:
        verify_managed_prior_components(owner, commit, commit)
    if not managed_release_health(owner, {**inventory, "units": profile["units"]}, commit):
        raise RolloutReceiptError("managed current readiness unverified")


def require_managed_handoff_target(owner, commit: str, sha256: str) -> None:
    receipt = owner.read()
    if not receipt:
        raise RolloutReceiptError("managed handoff requires adopted owner")
    active = os.readlink(owner.profile["current"])
    if receipt["phase"] != "accepted":
        if (receipt["candidateCommit"], receipt["artifactSha256"]) != (commit, sha256):
            raise RolloutReceiptError("another managed transaction requires recovery")
        if not owner.recovery() or active not in (receipt["previousCommit"], receipt["candidateCommit"]):
            raise RolloutReceiptError("managed pending current unverified")
        verified_receipt_candidate(owner.profile, receipt)
    elif active != receipt["activeCommit"]:
        raise RolloutReceiptError("managed accepted current unverified")
    else:
        verify_prior_helper_cohort(owner.profile, active, require_installed=False)
    require_legacy_sentinel_absent(owner.profile)


def handoff_readback(owner, commit: str, sha256: str, production: bool) -> bool:
    if owner is None:
        return production and verify_handoff_readback(commit)
    receipt = owner.read()
    if not receipt or receipt["phase"] != "accepted" or receipt["activeCommit"] != commit:
        return False
    # A terminal receipt can represent a rolled-back prior release. Its
    # exact retained archive provenance must match this request, not the
    # failed candidate's digest.
    require_managed_noop(owner, commit, sha256)
    return True


def execute_managed_transaction(owner, archive: Path, candidate: str, artifact_sha256: str, *, adoption_fd: int | None = None) -> str:
    # Single fixed transaction owner: an interrupted nonterminal generation
    # recovers before any new preparation, never replays migration.
    current = owner.read()
    if current and current["phase"] != "accepted":
        if (current["candidateCommit"], current["artifactSha256"]) != (candidate, artifact_sha256):
            raise RolloutReceiptError("another managed transaction requires recovery")
        recover_managed_transaction(owner)
        return "rolled_back"
    profile = owner.profile
    active = os.readlink(profile["current"])
    if current and current["activeCommit"] != active:
        raise RolloutReceiptError("managed current pointer unverified")
    if active == candidate:
        require_managed_noop(owner, candidate, artifact_sha256)
        return "no_op"
    if current is None and owner.uid == 0:
        if adoption_fd is None:
            raise RolloutReceiptError("managed first adoption requires verified Platform guard")
        require_held_flock(adoption_fd)
    prepared = prepare_managed_transaction(owner, archive, candidate, artifact_sha256)
    if current is None and owner.uid == 0:
        require_held_flock(adoption_fd)
    owner.begin(prepared["previousCommit"], candidate, artifact_sha256, prepared)
    try:
        restore_owner = contain_managed_transaction(owner)
        settle_interrupted_runs(owner, restore_owner)
        backup_managed_transaction(owner, restore_owner)
        boundary = migrate_and_start_managed_candidate(owner, restore_owner)
        accept_managed_started(owner, restore_owner, boundary)
    except Exception:
        # Uncertain helper/descendant outcomes leave via SystemExit and
        # become recovery work for the exact collected successor instead.
        record = owner.read()
        if record and record["phase"] == "accepted":
            raise
        recover_managed_transaction(owner)
        return "rolled_back"
    prune_after_acceptance(owner, prepared["previousCommit"], candidate)
    return "deployed"


def prune_after_acceptance(owner, previous: str, candidate: str) -> None:
    # Only the protected host: a guest's releases and backups are Platform's.
    # The release is already accepted, so nothing here may change the result.
    try:
        profile = owner.profile
        if "guestSnapshot" in profile:
            return
        helper = managed_containment_source(profile["release_root"] / candidate)
        result = subprocess.run([
            "/usr/bin/bash", "-c", 'set -Eeuo pipefail; source "$1"; shift; managed_prune_retention "$@"',
            "bash", str(helper), str(profile["release_root"]), str(profile["current"]), candidate, previous,
            profile["values"]["log_dir"], profile["values"]["backup_dir"], "transaction-" + owner.read()["transactionId"],
        ], env=managed_readback_environment(owner), check=False, timeout=600, stdout=sys.stderr,
            pass_fds=tuple(fd for _, fd in owner.locked))
        if result.returncode:
            raise RolloutReceiptError(f"retention exited {result.returncode}")
    except Exception as error:
        print(f"agent-bridge-deploy: post-acceptance retention deferred: {error}", file=sys.stderr)


TRANSACTION_MAX_BYTES=16384
TRANSACTION_ROLES=frozenset(("interactive","discord","slack","shared","health"))
TRANSACTION_PHASES=("draining","contained","backed_up","switching","verifying","accepted")
TRANSACTION_SLOT_FIELDS={"databaseIndex","role"}
TRANSACTION_ROLE_FIELDS=TRANSACTION_SLOT_FIELDS|{"path","mode","databaseUid","databaseGid","parentDevice","parentInode","parentMode","parentUid","parentGid"}
TRANSACTION_FIELDS={"version","transactionId","phase","previousCommit","candidateCommit","artifactSha256","roles","precontainmentManifestSha256","backupManifestSha256","activeCommit","acceptedAt","outcome"}
class RolloutReceiptError(RuntimeError): pass

def receipt_matches(value,pattern):
    return isinstance(value,str) and bool(re.fullmatch(pattern,value))
def public_slot(r):
    return {key:r[key] for key in ("databaseIndex","role")}
def valid_slot(r):
    return (isinstance(r,dict) and set(r)==TRANSACTION_SLOT_FIELDS and isinstance(r["role"],str) and r["role"] in TRANSACTION_ROLES
            and type(r["databaseIndex"]) is int and r["databaseIndex"]>=0)
def valid_role(r):
    return (isinstance(r,dict) and set(r)==TRANSACTION_ROLE_FIELDS and valid_slot(public_slot(r))
        and isinstance(r["path"],str) and os.path.isabs(r["path"]) and "\0" not in r["path"]
        and os.path.normpath(r["path"])==r["path"]
        and all(type(r[k]) is int and r[k]>=0 for k in TRANSACTION_ROLE_FIELDS-{"role","path"})
        and 0<r["mode"]<=0o7777 and r["parentMode"]<=0o7777)
def transaction_private_paths(profile: dict, receipt: dict) -> dict:
    name = "transaction-" + receipt["transactionId"]
    artifact_dir = Path(profile["values"]["log_dir"]) / name
    return {"handoffId": handoff_identity(receipt["candidateCommit"], receipt["artifactSha256"]),
            "ownerUnit": handoff_unit(receipt["candidateCommit"], receipt["artifactSha256"]),
            "artifactDir": str(artifact_dir), "modeRecord": str(artifact_dir / "sqlite-fence-modes.json"),
            "backupManifest": str(artifact_dir / "backup-manifest.tsv"),
            "backupSet": str(Path(profile["values"]["backup_dir"]) / name)}

def validate_precontainment_manifest(manifest,receipt,profile):
    paths = transaction_private_paths(profile, receipt)
    if (not isinstance(manifest,dict) or set(manifest)!={"version","transactionId","roles","units","configSha256","previousArtifactSha256",
            "primaryByUnit","autonomyByUnit","resolvingUnits","auxiliaryUnits","protectedDeskRuntime"} | set(paths)
        or type(manifest["version"]) is not int or manifest["version"]!=1
        or manifest["transactionId"]!=receipt["transactionId"]
        or not all(receipt_matches(manifest[key],r"[0-9a-f]{64}") for key in ("configSha256","previousArtifactSha256"))
        or not isinstance(manifest["roles"],list) or not all(valid_role(r) for r in manifest["roles"])
        or [public_slot(r) for r in manifest["roles"]]!=receipt["roles"]
        or len({r["path"] for r in manifest["roles"]})!=len(manifest["roles"])
        or not isinstance(manifest["units"],list) or not manifest["units"]
        or not all(receipt_matches(unit,r"[a-zA-Z0-9][a-zA-Z0-9_.@-]*\.service") for unit in manifest["units"])
        or len(set(manifest["units"]))!=len(manifest["units"])):
        raise RolloutReceiptError("invalid private precontainment inventory")
    if any(manifest[key] != value for key, value in paths.items()):
        raise RolloutReceiptError("private transaction path or handoff binding mismatch")
    validate_managed_associations(manifest, profile)
    validate_protected_desk_binding(manifest["protectedDeskRuntime"], profile, manifest)
    return manifest
def validate_rollout_receipt(r):
    if not isinstance(r,dict) or set(r)!=TRANSACTION_FIELDS or type(r["version"]) is not int or r["version"]!=1:
        raise RolloutReceiptError("invalid receipt fields/version")
    if (r["phase"] not in TRANSACTION_PHASES or not receipt_matches(r["transactionId"],r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
        or not all(receipt_matches(r[k],r"[0-9a-f]{40}") for k in ("previousCommit","candidateCommit"))
        or not receipt_matches(r["artifactSha256"],r"[0-9a-f]{64}") or not isinstance(r["roles"],list)
        or not r["roles"] or not all(valid_slot(role) for role in r["roles"])
        or [role["databaseIndex"] for role in r["roles"]]!=list(range(len(r["roles"])))):
        raise RolloutReceiptError("invalid receipt identity or roles")
    if not receipt_matches(r["precontainmentManifestSha256"],r"[0-9a-f]{64}"):
        raise RolloutReceiptError("missing private precontainment digest")
    if r["phase"] in ("draining","contained") and r["backupManifestSha256"] is not None:
        raise RolloutReceiptError("unexpected backup evidence")
    if r["phase"] in ("backed_up","switching","verifying") and not receipt_matches(r["backupManifestSha256"],r"[0-9a-f]{64}"):
        raise RolloutReceiptError("missing backup evidence")
    if r["backupManifestSha256"] is not None and not receipt_matches(r["backupManifestSha256"],r"[0-9a-f]{64}"):
        raise RolloutReceiptError("invalid backup digest")
    if r["phase"]=="accepted":
        if r["outcome"] not in ("deployed","rolled_back"):
            raise RolloutReceiptError("invalid accepted outcome")
        expected=r["previousCommit"] if r["outcome"]=="rolled_back" else r["candidateCommit"]
        if r["activeCommit"]!=expected or not isinstance(r["acceptedAt"],str):
            raise RolloutReceiptError("invalid active identity")
        try:
            if datetime.fromisoformat(r["acceptedAt"]).tzinfo is None: raise ValueError()
        except ValueError as exc:
            raise RolloutReceiptError("invalid acceptance timestamp") from exc
        if r["outcome"]=="deployed" and not receipt_matches(r["backupManifestSha256"],r"[0-9a-f]{64}"):
            raise RolloutReceiptError("missing accepted backup evidence")
    elif any(r[k] is not None for k in ("activeCommit","acceptedAt","outcome")):
        raise RolloutReceiptError("nonterminal receipt claims acceptance")
    return r
def transaction_trusted(st,uid,kind):
    return kind(st.st_mode) and st.st_uid==uid and not (st.st_mode&0o022)
def fsync_directory(path):
    fd=os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try: os.fsync(fd)
    finally: os.close(fd)
def no_duplicate_keys(pairs):
    result={}
    for key,value in pairs:
        if key in result: raise RolloutReceiptError("duplicate receipt key")
        result[key]=value
    return result

def require_rollout_lock_identity(parent: Path, locked: tuple, uid: int, *, guest: bool = False) -> None:
    expected = (GUEST_ROLLOUT_LOCK,) if guest else (DEPLOY_LOCK, ROLLOUT_LOCK)
    if tuple(path for path, _ in locked) != expected:
        raise RolloutReceiptError("exact guest rollout lock required" if guest else "both exact rollout locks required in order")
    if guest and (parent != GUEST_BRIDGE_ENV.parent
            or not transaction_trusted(GUEST_ROLLOUT_LOCK.parent.lstat(), uid, stat.S_ISDIR)
            or Path(os.path.realpath(GUEST_ROLLOUT_LOCK.parent)) != GUEST_ROLLOUT_LOCK.parent):
        raise RolloutReceiptError("unsafe fixed guest lock parent")
    if not transaction_trusted(parent.lstat(), uid, stat.S_ISDIR):
        raise RolloutReceiptError("unsafe receipt parent")
    for path, fd in locked:
        info = path.lstat()
        actual = os.fstat(fd)
        if (not transaction_trusted(info, uid, stat.S_ISREG) or info.st_nlink != 1
                or (info.st_dev, info.st_ino) != (actual.st_dev, actual.st_ino)):
            raise RolloutReceiptError("rollout lock inode changed")
        if guest:
            require_held_flock(fd)


def require_held_flock(fd: int) -> None:
    # fdinfo describes locks on this open file description, not simply the
    # inode. The original flock subprocess may have exited (PID 0).
    try:
        info = os.fstat(fd)
        lines = Path(f"/proc/self/fdinfo/{fd}").read_text(encoding="ascii").splitlines()
        locks = [line.split() for line in lines if line.startswith("lock:")]
        if len(locks) == 1:
            item = locks[0]
            if len(item) == 9 and item[2:5] == ["FLOCK", "ADVISORY", "WRITE"] and item[7:] == ["0", "EOF"]:
                major, minor, inode = item[6].split(":")
                if (int(major, 16), int(minor, 16), int(inode)) == (os.major(info.st_dev), os.minor(info.st_dev), info.st_ino):
                    return
    except (OSError, ValueError):
        pass
    raise RolloutReceiptError("inherited exclusive rollout lock is unverified")


def read_trusted_bytes(path: Path, uid: int, limit: int, *, private: bool = False) -> bytes:
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC), "rb") as handle:
        info = os.fstat(handle.fileno())
        if (not transaction_trusted(info, uid, stat.S_ISREG) or info.st_nlink != 1
                or not 0 < info.st_size <= limit or (private and stat.S_IMODE(info.st_mode) != 0o600)):
            raise RolloutReceiptError("unsafe trusted file")
        data = handle.read(limit + 1)
        current = path.lstat()
        if len(data) != info.st_size or (current.st_dev, current.st_ino) != (info.st_dev, info.st_ino):
            raise RolloutReceiptError("unstable trusted file")
    return data


class RolloutReceiptStore:
    def __init__(self, profile, locked):
        self.profile=profile
        self.parent=profile["config"].parent
        self.directory=self.parent/"rollout-transaction"
        self.path=self.directory/"receipt.json"
        self.private_directory=self.parent/"rollout-transaction-private"
        self.locked=tuple(locked)
        self.uid=os.geteuid()
    def _require_lock(self):
        require_rollout_lock_identity(self.parent, self.locked, self.uid,
                                      guest=self.profile["config"] == GUEST_BRIDGE_ENV)
    def read(self):
        return self.read_with_fingerprint()[0]
    def read_with_fingerprint(self):
        self._require_lock()
        try: info=self.directory.lstat()
        except FileNotFoundError: return None, None
        if not transaction_trusted(info,self.uid,stat.S_ISDIR): raise RolloutReceiptError("unsafe receipt directory")
        try:
            data = read_trusted_bytes(self.path, self.uid, TRANSACTION_MAX_BYTES)
            return validate_rollout_receipt(json.loads(data,object_pairs_hook=no_duplicate_keys)), hashlib.sha256(data).hexdigest()
        except (OSError,ValueError,TypeError) as exc:
            raise RolloutReceiptError("unreadable receipt") from exc
    def _publish(self,r,first=False):
        self._require_lock()
        data=(json.dumps(validate_rollout_receipt(r),separators=(",",":"),sort_keys=True)+"\n").encode()
        if len(data)>TRANSACTION_MAX_BYTES: raise RolloutReceiptError("receipt too large")
        directory=Path(tempfile.mkdtemp(prefix=".rollout-transaction-",dir=self.parent)) if first else self.directory
        fd,name=tempfile.mkstemp(prefix=".receipt-",dir=directory)
        temporary=Path(name)
        try:
            with os.fdopen(fd,"wb") as handle:
                handle.write(data);handle.flush()
                os.fchmod(handle.fileno(),0o644);os.fsync(handle.fileno())
            os.replace(temporary,directory/"receipt.json")
            if first: directory.chmod(0o755)
            fsync_directory(directory)
            if first:
                os.rename(directory,self.directory)
                fsync_directory(self.parent)
        finally:
            temporary.unlink(missing_ok=True)
        return r
    def _trusted_private_directory(self):
        info=self.private_directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid!=self.uid or stat.S_IMODE(info.st_mode)!=0o700:
            raise RolloutReceiptError("unsafe private manifest directory")
    def _write_private(self,manifest):
        self._require_lock()
        try: self.private_directory.mkdir(mode=0o700)
        except FileExistsError: pass
        self._trusted_private_directory()
        data=(json.dumps(manifest,separators=(",",":"),sort_keys=True)+"\n").encode()
        if len(data)>TRANSACTION_MAX_BYTES: raise RolloutReceiptError("private manifest too large")
        path=self.private_directory/(manifest["transactionId"]+".json")
        # Publish only an immutable, fully durable private inode before the
        # public receipt can reference it; never modify a manifest in place.
        fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
        with os.fdopen(fd,"wb") as handle:
            handle.write(data);handle.flush()
            os.fchmod(handle.fileno(),0o600);os.fsync(handle.fileno())
        fsync_directory(self.private_directory)
        fsync_directory(self.parent)
        return hashlib.sha256(data).hexdigest()
    def private_manifest(self):
        r=self.read()
        if not r or r["phase"]=="accepted":
            raise RolloutReceiptError("no pending private recovery inventory")
        try:
            self._trusted_private_directory()
            path=self.private_directory/(r["transactionId"]+".json")
            fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC)
            with os.fdopen(fd,"rb") as handle:
                info=os.fstat(handle.fileno())
                if (not stat.S_ISREG(info.st_mode) or info.st_uid!=self.uid or stat.S_IMODE(info.st_mode)!=0o600
                    or info.st_nlink!=1 or not 0<info.st_size<=TRANSACTION_MAX_BYTES):
                    raise RolloutReceiptError("unsafe private manifest")
                data=handle.read(TRANSACTION_MAX_BYTES+1)
                if len(data)!=info.st_size or hashlib.sha256(data).hexdigest()!=r["precontainmentManifestSha256"]:
                    raise RolloutReceiptError("private manifest digest mismatch")
            manifest=validate_precontainment_manifest(json.loads(data,object_pairs_hook=no_duplicate_keys),r,self.profile)
            if manifest["configSha256"]!=self.profile["configSha256"] or digest(self.profile["config"])!=manifest["configSha256"]:
                raise RolloutReceiptError("private rollout configuration changed")
            validate_transaction_inventory(self.profile,manifest["roles"],manifest["units"],recovery=True)
            return manifest
        except (OSError,ValueError,TypeError) as exc:
            raise RolloutReceiptError("unreadable private precontainment manifest") from exc
    def recovery(self):
        r=self.read()
        if not r or r["phase"]=="accepted": return None
        manifest=self.private_manifest()
        if verify_prior_helper_cohort(self.profile,r["previousCommit"],require_installed=False)!=manifest["previousArtifactSha256"]:
            raise RolloutReceiptError("previous release provenance changed")
        return "restore_backups" if r["phase"] in ("switching","verifying") else "restart_old"
    def require_no_pending(self):
        if self.recovery(): raise RolloutReceiptError("interrupted rollout must recover before helper refresh")
    def begin(self,previous,candidate,artifact,inventory):
        self.require_no_pending()
        old=self.read()
        if old and old["activeCommit"]!=previous: raise RolloutReceiptError("previous commit mismatch")
        if previous==candidate: raise RolloutReceiptError("same commit is a no-op")
        roles=inventory["roles"]
        if not isinstance(roles,list) or not roles or not all(valid_role(r) for r in roles):
            raise RolloutReceiptError("invalid private roles")
        units=self.profile["units"]
        validate_transaction_inventory(self.profile,roles,units)
        validate_managed_associations(inventory,self.profile)
        if not self.profile["current"].is_symlink() or os.readlink(self.profile["current"])!=previous:
            raise RolloutReceiptError("previous release is not the current pointer")
        previous_artifact=verify_prior_helper_cohort(self.profile,previous,require_installed=old is None and "guestSnapshot" not in self.profile)
        if (inventory["previousCommit"]!=previous or inventory["previousArtifactSha256"]!=previous_artifact
                or inventory["candidateCommit"]!=candidate or inventory["artifactSha256"]!=artifact):
            raise RolloutReceiptError("managed prepared artifact identity changed")
        require_legacy_fences_clear(self,previous)
        # Use the same verified candidate scalar/inventory owner in both
        # forward and prior-readback paths; a retained prior parser need not
        # know the optional empty provider-lock convention.
        candidate_root = verified_receipt_candidate(self.profile, {"candidateCommit": candidate, "artifactSha256": artifact})
        desk = read_protected_desk_binding(self, candidate_root, inventory)
        if desk != inventory.get("protectedDeskRuntime"):
            raise RolloutReceiptError("managed protected Desk runtime changed")
        transaction_id=str(uuid4())
        public={"version":1,"transactionId":transaction_id,"phase":"draining","previousCommit":previous,
                "candidateCommit":candidate,"artifactSha256":artifact,"roles":[public_slot(r) for r in roles],
                "precontainmentManifestSha256":"0"*64,"backupManifestSha256":None,
                "activeCommit":None,"acceptedAt":None,"outcome":None}
        validate_rollout_receipt(public)
        manifest=validate_precontainment_manifest({"version":1,"transactionId":transaction_id,"roles":roles,"units":units,
            "configSha256":self.profile["configSha256"],"previousArtifactSha256":previous_artifact,
            "protectedDeskRuntime": desk,
            **{key:inventory[key] for key in ("primaryByUnit","autonomyByUnit","resolvingUnits","auxiliaryUnits")},
            **transaction_private_paths(self.profile,public)},public,self.profile)
        public["precontainmentManifestSha256"]=self._write_private(manifest)
        return self._publish(public,first=old is None)
    def advance(self,phase,manifest=None):
        r=self.read()
        if not r or phase not in TRANSACTION_PHASES[1:-1] or TRANSACTION_PHASES.index(phase)!=TRANSACTION_PHASES.index(r["phase"])+1:
            raise RolloutReceiptError("invalid transition")
        if (phase=="backed_up")!=(manifest is not None): raise RolloutReceiptError("unexpected backup manifest")
        self.private_manifest()
        return self._publish({**r,"phase":phase,"backupManifestSha256":manifest if manifest is not None else r["backupManifestSha256"]})
    def accept(self,active,rolled_back=False):
        r=self.read()
        if not r or r["phase"]=="accepted" or (not rolled_back and r["phase"]!="verifying"):
            raise RolloutReceiptError("invalid acceptance")
        expected=r["previousCommit"] if rolled_back else r["candidateCommit"]
        if active!=expected: raise RolloutReceiptError("active commit mismatch")
        self.private_manifest()
        return self._publish({**r,"phase":"accepted","activeCommit":active,"acceptedAt":datetime.now(timezone.utc).isoformat(),
                              "outcome":"rolled_back" if rolled_back else "deployed"})


def mutating_deployment(production: bool) -> bool:
    if os.environ.get("AGENT_BRIDGE_DEPLOY_VALIDATE_ONLY") == "1":
        return False
    if production:
        return True
    return bool(os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT"))


def rollout_safety_reserve_override() -> str | None:
    value = os.environ.get(ROLLOUT_SAFETY_RESERVE_ENV)
    if value is None:
        return None
    if not re.fullmatch(r"[0-9]+", value):
        fail("rollout safety reserve must be an unsigned integer")
    return value


def detached_command(release: Path, approval: Path | None, owner_request: Path | None, unit: str, script: Path | None = None) -> list[str]:
    if not DEPLOY_UNIT.fullmatch(unit):
        fail("invalid transient deployment unit")
    command = [
        SYSTEMD_RUN,
        "--system",
        f"--unit={unit}",
        "--collect",
        "--wait",
        "--quiet",
        "--service-type=exec",
        "--property=KillMode=control-group",
        f"--setenv={DEPLOY_UNIT_ENV}={unit}",
        "/usr/bin/python3",
        str(script or Path(__file__).resolve()),
        "--internal-worker",
        "--release",
        str(absolute_input(release)),
    ]
    reserve = rollout_safety_reserve_override()
    if reserve is not None:
        command.insert(command.index("/usr/bin/python3"), f"--setenv={ROLLOUT_SAFETY_RESERVE_ENV}={reserve}")
    if approval:
        command.extend(["--approval", str(absolute_input(approval))])
    if owner_request:
        command.extend(["--owner-request", str(absolute_input(owner_request))])
    return command


def retry_command(release: Path, approval: Path | None, owner_request: Path | None) -> str:
    command = [
        SUDO,
        "/usr/local/sbin/agent-bridge-deploy",
        "--release",
        str(absolute_input(release)),
    ]
    if approval:
        command.extend(["--approval", str(absolute_input(approval))])
    if owner_request:
        command.extend(["--owner-request", str(absolute_input(owner_request))])
    return " ".join(shlex.quote(value) for value in command)


def launch_detached(release: Path, approval: Path | None, owner_request: Path | None) -> int:
    unit = f"agent-bridge-deploy-{os.getpid()}.service"
    print(f"deployment continuing in transient unit {unit}", flush=True)
    result = subprocess.run(detached_command(release, approval, owner_request, unit), check=False)
    if result.returncode != 0:
        try:
            diagnostic = subprocess.run(
                [JOURNALCTL, "--unit", unit, "--no-pager", "--lines", "80"],
                check=False,
                capture_output=True,
                text=True,
            )
            output = (diagnostic.stdout or diagnostic.stderr or "").strip()
            if output:
                print(f"deployment failed in {unit}; underlying rollout output:\n{output}", file=sys.stderr)
        except OSError as error:
            print(f"deployment failed in {unit}; unable to read rollout journal: {error}", file=sys.stderr)
        print(f"retry with: {retry_command(release, approval, owner_request)}", file=sys.stderr)
    return result.returncode



def handoff_root(production: bool) -> Path:
    if production:
        return HANDOFF_ROOT
    return Path(os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_ROOT", "/tmp/agent-bridge-deploy-test-handoff"))


def retired_handoff_root(production: bool) -> Path:
    if production:
        return RETIRED_HANDOFF_ROOT
    return Path(os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_RETIRED_HANDOFF_ROOT", "/tmp/agent-bridge-deploy-test-retired-handoff"))


def handoff_unit_is_active(unit: str, production: bool) -> bool:
    if not production:
        return os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_HANDOFF_UNIT_ACTIVE") == unit
    return not DEPLOY_UNIT.fullmatch(unit) or known_transient_unit_is_active(unit)


def known_transient_unit_is_active(unit: str) -> bool:
    # Caller supplies an exact locally derived unit identity. is-active is
    # false during deactivation even while a descendant may still write.
    properties = ("LoadState", "ActiveState", "SubState", "MainPID", "ControlPID", "ControlGroup")
    try:
        result = subprocess.run(["/usr/bin/systemctl", "show", "--no-pager", unit,
                                 *("--property=" + key for key in properties)],
                                capture_output=True, text=True, check=False, timeout=5)
        if result.returncode:
            return True
        rows = [line.split("=", 1) for line in result.stdout.splitlines()]
        if any(len(row) != 2 for row in rows) or len(rows) != len(properties):
            return True
        state = dict(rows)
        if set(state) != set(properties):
            return True
        if (state["LoadState"] not in ("loaded", "not-found")
                or (state["ActiveState"], state["SubState"]) not in (("inactive", "dead"), ("inactive", "exited"), ("failed", "dead"), ("failed", "failed"))
                or state["MainPID"] != "0" or state["ControlPID"] != "0"
                or state["ControlGroup"] not in ("", "/system.slice/" + unit)):
            return True
        # systemd may clear ControlGroup before a populated subtree is gone.
        # Always inspect the canonical exact group, never a manager-selected
        # arbitrary path. Absence is evidence only under the trusted parent.
        parent = DEPLOY_CGROUP_PARENT.lstat()
        if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.geteuid() or parent.st_mode & 0o022:
            return True
        group = DEPLOY_CGROUP_PARENT / unit
        try:
            info = group.lstat()
        except FileNotFoundError:
            return False
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
            return True
        events = group / "cgroup.events"
        info = events.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
            return True
        populated = [line for line in events.read_text(encoding="ascii").splitlines()
                     if line.split()[:1] == ["populated"]]
        return populated != ["populated 0"]
    except (OSError, UnicodeError, subprocess.SubprocessError):
        return True


def handoff_result_unit(directory: Path, receipt: dict) -> str:
    if not isinstance(receipt, dict):
        fail("deployment handoff receipt must be an object")
    commit, sha256 = receipt.get("targetCommit"), receipt.get("archiveSha256")
    if (not isinstance(commit, str) or not isinstance(sha256, str)
            or handoff_identity(commit, sha256) != directory.name):
        fail("deployment handoff receipt identity mismatch")
    return handoff_unit(commit, sha256)


def require_verified_handoff_quiescence(directory: Path, receipt: dict, production: bool) -> None:
    if handoff_unit_is_active(handoff_result_unit(directory, receipt), production):
        fail("prior verified handoff worker quiescence is unverified")


def assert_terminally_failed_handoff_retireable(
    directory: Path, receipt: dict, production: bool,
) -> None:
    identity = directory.name
    try:
        commit, sha256 = identity.split("-", 1)
    except ValueError:
        fail("failed handoff identity is invalid")
    if handoff_identity(commit, sha256) != identity:
        fail("failed handoff identity is invalid")
    if receipt.get("status") != "failed":
        fail("only a terminally failed handoff can be retired")
    if receipt.get("targetCommit") != commit or receipt.get("archiveSha256") != sha256:
        fail("failed handoff receipt identity does not match directory")
    if handoff_unit_is_active(handoff_unit(commit, sha256), production):
        fail("failed handoff worker is still active")


def retire_terminally_failed_handoff(
    directory: Path, receipt: dict, production: bool, superseded_by: str | None = None,
) -> Path:
    identity = directory.name
    assert_terminally_failed_handoff_retireable(directory, receipt, production)
    retired_root = retired_handoff_root(production)
    secure_handoff_directory(retired_root, production)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    destination = retired_root / f"{identity}-{stamp}"
    if destination.exists() or destination.is_symlink():
        fail("retired handoff destination already exists")
    shutil.move(str(directory), str(destination))
    persist_handoff_file(destination / "retirement.json", json.dumps({
        "retiredAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "originalIdentity": identity,
        "originalStatus": "failed",
        "originalDetail": receipt.get("detail") or "",
        "supersededBy": superseded_by,
        "reason": "terminally_failed_handoff_superseded" if superseded_by else "terminally_failed_handoff_retired",
    }, sort_keys=True).encode() + b"\n")
    return destination


def retire_failed_handoff() -> str:
    reject_root_test_overrides()
    production = os.geteuid() == 0 or os.environ.get("AGENT_BRIDGE_DEPLOY_TEST") != "1"
    root = handoff_root(production)
    if not root.exists():
        fail("no terminally failed handoff is present")
    secure_handoff_directory(root, production, create=False)
    failed = []
    with handoff_deployment_lock(production) as managed_owner:
        if managed_owner is not None and managed_owner.read()["phase"] != "accepted":
            raise RolloutReceiptError("pending managed transaction cannot retire its handoff")
        for directory in root.iterdir():
            if not directory.is_dir() or directory.is_symlink():
                continue
            receipt = read_handoff_result(directory, production)
            status = receipt.get("status")
            if status == "verified":
                continue
            if status == "failed":
                failed.append((directory, receipt))
            elif status == "recovering":
                fail("a recovering handoff is not terminally failed; its accepted release is still releasing its idle fence automatically")
            elif status in ("accepted", "activating", "deferred"):
                fail("another accepted deployment request is unresolved")
            else:
                fail("pending handoff has an unknown terminal status")
        if len(failed) > 1:
            fail("multiple unresolved handoff targets require a bounded recovery audit")
        if not failed:
            fail("no terminally failed handoff is present")
        directory, receipt = failed[0]
        destination = retire_terminally_failed_handoff(directory, receipt, production)
    return f"retired {directory.name} {destination}"


def handoff_identity(commit: str, sha256: str) -> str:
    if not SHA.fullmatch(commit) or not SHA256.fullmatch(sha256):
        fail("invalid handoff identity")
    return commit + "-" + sha256


def secure_handoff_directory(root: Path, production: bool, create: bool = True) -> None:
    # The deployer is an installed, privileged trust boundary. Never use a
    # writable runtime-owned directory as the root of its handoff spool.
    if root.is_symlink():
        fail("deployment handoff directory must not be a symlink")
    if not root.exists() and not create:
        parent = root.parent
        if parent.is_symlink() or not parent.is_dir():
            fail("deployment handoff parent must already exist as a regular directory")
        metadata = parent.stat()
        if production and (metadata.st_uid != 0 or metadata.st_mode & 0o022):
            fail("deployment handoff parent must be root-owned and not group/world writable")
        return
    if create:
        root.mkdir(mode=0o700, exist_ok=True)
    metadata = root.stat()
    if not stat.S_ISDIR(metadata.st_mode) or (metadata.st_mode & 0o077):
        fail("deployment handoff directory must be private")
    if production and metadata.st_uid != 0:
        fail("deployment handoff directory must be root-owned")


def read_handoff_result(directory: Path, production: bool) -> dict:
    secure_handoff_directory(directory, production, create=False)
    try:
        receipt = json.loads(secure_file(directory / "result.json", production), object_pairs_hook=no_duplicate_keys)
        handoff_result_unit(directory, receipt)
        return receipt
    except (OSError, ValueError, TypeError) as error:
        raise RuntimeError("existing deployment handoff cannot be safely inventoried") from error


def require_quiescent_handoffs(production: bool) -> None:
    # Existing spool and known target units only. No inventory creation,
    # settlement, retirement, scheduler or new receipt authority.
    root = handoff_root(production)
    if production:
        validate_root_directory(root.parent)
    secure_handoff_directory(root, production, create=False)
    try:
        root.lstat()
    except FileNotFoundError:
        return
    for directory in root.iterdir():
        receipt = read_handoff_result(directory, production)
        if receipt.get("status") != "verified":
            fail("protected transfer requires resolved deployment handoffs")
        require_verified_handoff_quiescence(directory, receipt, production)


def secure_handoff_archive(path: Path, expected_sha256: str, production: bool) -> bool:
    if path.is_symlink() or not path.is_file():
        return False
    metadata = path.stat()
    if not stat.S_ISREG(metadata.st_mode) or metadata.st_mode & 0o077:
        return False
    if production and metadata.st_uid != 0:
        return False
    return digest(path) == expected_sha256


def persist_handoff_file(path: Path, content: bytes) -> None:
    if path.exists() or path.is_symlink():
        if secure_file(path, False) != content:
            fail("existing deployment handoff identity has different content")
        return
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
    except BaseException:
        path.unlink(missing_ok=True)
        raise


def write_handoff_json(directory: Path, name: str, record: dict) -> None:
    descriptor, temp_name = tempfile.mkstemp(prefix=f".{Path(name).stem}-", dir=directory)
    temp = Path(temp_name)
    try:
        with os.fdopen(descriptor, "w", encoding="utf8") as stream:
            os.fchmod(stream.fileno(), 0o600)
            json.dump(record, stream, sort_keys=True)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, directory / name)
        directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        temp.unlink(missing_ok=True)


def update_handoff_result(directory: Path, status: str, commit: str, sha256: str, detail: str = "",
                          approval_reference: str | None = None, recovery_reason: str | None = None,
                          recovery_attempts: int | None = None) -> None:
    if status not in ("accepted", "activating", "verified", "deferred", "failed", "recovering"):
        fail("invalid deployment handoff status")
    prior = directory / "result.json"
    if approval_reference is None and prior.is_file() and not prior.is_symlink():
        previous = json.loads(secure_file(prior, False))
        if previous.get("targetCommit") != commit or previous.get("archiveSha256") != sha256:
            fail("handoff receipt identity mismatch")
        approval_reference = previous.get("approvalReference")
    approval_reference = approval_reference or "control-plane-pinned-release"
    if not TOKEN.fullmatch(approval_reference):
        fail("invalid accepted handoff approval reference")
    record = {"status": status, "targetCommit": commit, "archiveSha256": sha256,
              "approvalReference": approval_reference, "detail": detail}
    if recovery_reason is not None:
        record["recoveryReason"] = recovery_reason
    if recovery_attempts is not None:
        record["recoveryAttempts"] = recovery_attempts
    write_handoff_json(directory, "result.json", record)


def handoff_unit(commit: str, sha256: str) -> str:
    # Stable per immutable release, unlike the initiating provider PID.
    return f"agent-bridge-deploy-{int(hashlib.sha256((commit + sha256).encode()).hexdigest()[:20], 16)}.service"


def rollout_log_dir(production: bool) -> Path:
    if not production:
        fail("rollout log directory is only configured for root deployment")
    return Path(configured_value(ROLLOUT_CONFIG, "log_dir"))


def read_release_units_health(current: Path, commit: str, units: list[str], systemctl: str) -> bool:
    if not current.is_symlink() or os.readlink(current) != commit:
        return False
    return all(subprocess.run([systemctl, "is-active", "--quiet", unit], check=False).returncode == 0
               for unit in units)


def release_health_readback(commit: str) -> bool:
    """The accepted release is the current pointer and every service is active."""
    current = Path(configured_value(ROLLOUT_CONFIG, "current_pointer"))
    units = [line.partition("=")[2] for line in ROLLOUT_CONFIG.read_text(encoding="utf8").splitlines() if line.startswith("unit=")]
    return read_release_units_health(current, commit, units, "/usr/bin/systemctl")


def rollout_sentinel(production: bool) -> Path:
    return rollout_log_dir(production) / ".rollout-in-progress"


def verify_handoff_readback(commit: str, production: bool = True) -> bool:
    if not release_health_readback(commit):
        return False
    try:
        require_sentinel_absent(rollout_sentinel(production))
    except RolloutReceiptError:
        return False
    return True


def clean_verified_archive(path: Path) -> None:
    try:
        size = path.stat().st_size if path.exists() else 0
        path.unlink(missing_ok=True)
        if size:
            print(f"verified deployment staging reclaimed_bytes={size}", file=sys.stderr)
    except OSError:
        print("verified deployment archive cleanup deferred", file=sys.stderr)


HANDOFF_INSTALLER = "agent-bridge-deploy.py"


def stage_handoff_installer(release_copy: Path, directory: Path, manifest: dict) -> Path | None:
    """The deployer shipped in the accepted release, verified against its manifest."""
    name = "scripts/" + HANDOFF_INSTALLER
    records = [entry for entry in manifest.get("files", []) if entry.get("path") == name]
    if not records:
        return None
    with tarfile.open(release_copy, "r:gz") as bundle:
        members = [m for m in bundle.getmembers() if m.name.removeprefix("./") == name]
        if len(members) != 1 or not members[0].isfile() or members[0].size > 4 * 1024 * 1024:
            fail("release deployer is unverified")
        content = bundle.extractfile(members[0]).read()
    if hashlib.sha256(content).hexdigest() != records[0].get("sha256"):
        fail("release deployer does not match its manifest")
    installer = directory / HANDOFF_INSTALLER
    persist_handoff_file(installer, content)
    installer.chmod(0o700)
    return installer


def handoff_installer(directory: Path, production: bool) -> Path | None:
    installer = directory / HANDOFF_INSTALLER
    if not os.path.lexists(installer):
        return None
    secure_file(installer, production)
    return installer


def publish_release_installer(release_dir: Path, config: Path, install_root: Path | None = None) -> None:
    """Converge the bootstrap files from an accepted release, never otherwise.

    A failure leaves the previous pair installed and does not change the
    result of the deployment that was already accepted.
    """
    try:
        refresh_privileged_helpers(release_dir, config, install_root, BOOTSTRAP_REFRESH_MAP)
    except Exception as error:
        print(f"agent-bridge-deploy: installed deployer not updated: {error}", file=sys.stderr)


def repair_release_installer(owner, commit: str) -> None:
    """Finish a publish that a killed worker left half done.

    The deployer is replaced first, so any mixed state is found by this code.
    Runs before anything checks the staging helper against its pin, and only
    for a pending request whose release the managed transaction accepted.
    """
    receipt = owner.read() if owner is not None else None
    if not receipt or receipt["phase"] != "accepted" or receipt["activeCommit"] != commit:
        return
    publish_release_installer(owner.profile["release_root"] / commit, ROLLOUT_CONFIG)
    # The pin lives in the configuration this owner's profile is bound to.
    owner.profile = read_transaction_profile(ROLLOUT_CONFIG)


def accept_handoff(
    archive: Path, approval: Path | None, owner_request: Path | None, supersede_failed: bool = False,
) -> str:
    reject_root_test_overrides()
    production = os.geteuid() == 0 or os.environ.get("AGENT_BRIDGE_DEPLOY_TEST") != "1"
    config = ROLLOUT_CONFIG if production else None
    stage_helper = RELEASE_STAGE_HELPER if production else Path(
        os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_STAGE_HELPER", Path(__file__).with_name("release-stage.py")))
    if production:
        assert config is not None
        validate_private_file(config, False)
        validate_private_helper(stage_helper)
    environment = configured_value(config, "environment") if config else os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_ENVIRONMENT")
    now = datetime.now(timezone.utc)
    commit, sha256, _ = validate_archive(archive, None, now, production, environment, stage_helper)
    identity = handoff_identity(commit, sha256)
    root = handoff_root(production)
    with handoff_deployment_lock(production) as managed_owner:
        if registered_desk_socket(production):
            require_desk_socket_compatibility(production, VERIFIED_MANIFESTS[sha256])
        secure_handoff_directory(root, production, create=False)
        directory = root / identity
        if managed_owner is not None:
            if ((directory / "result.json").exists() and not directory.is_symlink()
                    and read_handoff_result(directory, production).get("status") in ("accepted", "activating", "deferred", "failed")):
                repair_release_installer(managed_owner, commit)
            require_managed_handoff_target(managed_owner, commit, sha256)
        if directory.is_symlink():
            fail("deployment handoff identity is a symlink")
        own_result = directory / "result.json"
        if own_result.exists() and json.loads(secure_file(own_result, production)).get("status") == "recovering":
            fail("this release is recovering its idle fence automatically; wait for it to be verified")
        # One accepted request at a time: a different release must not displace
        # or race a request whose authority was already durably accepted.
        failed_others = []
        for other in root.iterdir() if root.exists() else ():
            if other.name == identity or other.is_symlink() or not other.is_dir():
                continue
            other_receipt = read_handoff_result(other, production)
            other_status = other_receipt.get("status")
            if other_status == "verified":
                require_verified_handoff_quiescence(other, other_receipt, production)
                continue
            if other_status == "recovering":
                fail("another accepted release is recovering its idle fence automatically; wait for it to be verified")
            if other_status == "failed" and supersede_failed:
                failed_others.append((other, other_receipt))
                continue
            fail("another accepted deployment request is unresolved")
        if len(failed_others) > 1:
            fail("multiple unresolved handoff targets require a bounded recovery audit")
        for other, other_receipt in failed_others:
            assert_terminally_failed_handoff_retireable(other, other_receipt, production)
        def retire_superseded_failures() -> None:
            # Retire only after this replacement is durably accepted or verified.
            # Retiring first would drop the fail-closed interlock if admission
            # or receipt persistence then fails.
            for other, other_receipt in failed_others:
                retire_terminally_failed_handoff(other, other_receipt, production, superseded_by=identity)
        unit = handoff_unit(commit, sha256)
        # Check the old worker before reporting current health or touching its
        # archive. A missing/unreadable unit proof is not a new accepted receipt.
        if handoff_unit_is_active(unit, production):
            previous = json.loads(secure_file(own_result, production)) if own_result.exists() else {}
            if (previous.get("targetCommit") == commit and previous.get("archiveSha256") == sha256
                    and previous.get("status") in ("accepted", "activating", "deferred")):
                return f"accepted {commit} {sha256} unit={unit} pending"
            fail("deployment handoff worker quiescence is unverified")
        if managed_owner is not None and managed_owner.read()["phase"] != "accepted":
            # This exact request already has durable authority and its staged
            # artifact. Do not renew approval, charge staging, copy archives
            # or retire other requests to resume an interrupted transaction.
            if failed_others:
                fail("another failed handoff requires resolution before recovery")
            prior = read_handoff_result(directory, production)
            if prior.get("status") not in ("accepted", "activating", "deferred", "failed"):
                fail("managed pending handoff authority unavailable")
            release_copy = directory / "release.tar.gz"
            if not secure_handoff_archive(release_copy, sha256, production):
                fail("accepted handoff archive is missing or has changed")
            update_handoff_result(directory, "accepted", commit, sha256)
            command = detached_command(release_copy, None, None, unit, script=handoff_installer(directory, production))
            command.remove("--wait")
            command.append("--handoff-id=" + identity)
            outcome = subprocess.run(command, check=False)
            if outcome.returncode:
                update_handoff_result(directory, "deferred", commit, sha256, "worker_launch_failed")
                fail("deployment handoff worker could not be restarted")
            return f"accepted {commit} {sha256} unit={unit} pending"
        approval_document = parse_approval(approval, commit, sha256, now, production, environment) if approval else None
        owner_document = parse_owner_request(owner_request, commit, now, production) if owner_request else None
        approval_reference = (
            owner_document["reference"] if owner_document else
            approval_document["approval_reference"] if approval_document else
            "control-plane-pinned-release"
        )
        if managed_owner is None:
            require_existing_upgrade_current(production)
        staging_root = Path(configured_value(config, "release_root")) if config else Path(
            os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT") or tempfile.gettempdir())
        admit_staging(archive, commit, sha256, staging_root, production, directory)
        secure_handoff_directory(root, production)
        directory.mkdir(mode=0o700, exist_ok=True)
        secure_handoff_directory(directory, production)
        release_copy = directory / "release.tar.gz"
        # The original temporary archive belongs to the caller. Copy it before
        # returning, and never allow the caller's disposal to invalidate worker input.
        if not release_copy.exists():
            descriptor = os.open(release_copy, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            try:
                with os.fdopen(descriptor, "wb") as target, archive.open("rb") as source:
                    # Never copy more than the verified size, even if the
                    # caller-owned source grows after admission (#1100).
                    remaining = VERIFIED_MANIFESTS[sha256]["_staging_footprint"][2]
                    while remaining:
                        chunk = source.read(min(remaining, 1024 * 1024))
                        if not chunk:
                            break
                        target.write(chunk)
                        remaining -= len(chunk)
                    if source.read(1):
                        fail("release archive changed during handoff")
                    target.flush()
                    os.fsync(target.fileno())
                if digest(release_copy) != sha256:
                    fail("release archive changed during handoff")
            except BaseException:
                release_copy.unlink(missing_ok=True)
                raise
        elif not secure_handoff_archive(release_copy, sha256, production):
            fail("durable deployment archive checksum mismatch")
        approved_copy = None
        owner_copy = None
        if approval:
            approved_copy = directory / "approval.json"
            persist_handoff_file(approved_copy, secure_file(approval, production))
        if owner_request:
            owner_copy = directory / "owner-request.json"
            persist_handoff_file(owner_copy, secure_file(owner_request, production))
        if handoff_readback(managed_owner, commit, sha256, production):
            if managed_owner is None:
                reopen_recovered_desk_socket(production)
            update_handoff_result(directory, "verified", commit, sha256)
            retire_superseded_failures()
            clean_verified_archive(release_copy)
            return f"verified {commit} {sha256} unit={unit}"
        result_file = directory / "result.json"
        if result_file.exists():
            previous = json.loads(secure_file(result_file, production))
            if previous.get("targetCommit") != commit or previous.get("archiveSha256") != sha256:
                fail("handoff receipt identity mismatch")
            if previous.get("status") == "verified":
                # A prior success is not proof that this release remains active.
                # If it was rolled back or services lost health, retry the
                # guarded owner rather than report a stale verified receipt.
                if not production or handoff_readback(managed_owner, commit, sha256, production):
                    clean_verified_archive(release_copy)
                    retire_superseded_failures()
                    return f"verified {commit} {sha256} unit={unit}"
        update_handoff_result(directory, "accepted", commit, sha256, approval_reference=approval_reference)
        retire_superseded_failures()
        installer = stage_handoff_installer(release_copy, directory, VERIFIED_MANIFESTS[sha256])
        command = detached_command(release_copy, approved_copy, owner_copy, unit, script=installer)
        command.remove("--wait")
        command.append("--handoff-id=" + identity)
        outcome = subprocess.run(command, check=False)
        if outcome.returncode:
            update_handoff_result(directory, "deferred", commit, sha256, "worker_launch_failed")
            fail("deployment handoff worker could not be started")
    return f"accepted {commit} {sha256} unit={unit} pending"


def resume_pending_handoff() -> str:
    production = os.geteuid() == 0 or os.environ.get("AGENT_BRIDGE_DEPLOY_TEST") != "1"
    root = handoff_root(production)
    if not root.exists():
        return "none"
    secure_handoff_directory(root, production)
    with handoff_deployment_lock(production) as managed_owner:
        pending = []
        recovering = []
        verified = []
        for directory in root.iterdir():
            if not directory.is_dir() or directory.is_symlink():
                continue
            result = read_handoff_result(directory, production)
            if result.get("status") == "failed":
                fail("unresolved manual deployment requires a recovery decision")
            if result.get("status") in ("accepted", "activating", "deferred"):
                pending.append(directory)
            elif result.get("status") == "recovering":
                recovering.append(directory)
            elif result.get("status") == "verified":
                verified.append((directory, result))
            else:
                fail("pending handoff has an unknown terminal status")
        if len(pending) + len(recovering) > 1:
            fail("multiple unresolved handoff targets require a bounded recovery audit")
        if pending:
            for directory, result in verified:
                require_verified_handoff_quiescence(directory, result, production)
        if recovering:
            if managed_owner is not None:
                raise RolloutReceiptError("legacy fence recovery cannot own a managed transaction")
            # Backstop for a lost recovery timer, for example after a reboot.
            commit, sha256 = recovering[0].name.split("-", 1)
            return attempt_fence_recovery(recovering[0], commit, sha256, production)
        if not pending:
            return "none"
        directory = pending[0]
        commit, sha256 = directory.name.split("-", 1)
        socket_registered = registered_desk_socket(production)
        if socket_registered and managed_owner is not None:
            fail("Desk socket is not supported by the managed rollout owner")
        if managed_owner is not None:
            repair_release_installer(managed_owner, commit)
            require_managed_handoff_target(managed_owner, commit, sha256)
        archive = directory / "release.tar.gz"
        if not secure_handoff_archive(archive, sha256, production):
            fail("accepted handoff archive is missing or has changed")
        if socket_registered:
            verified_manifest = validate_durable_handoff_manifest(archive, commit, sha256,
                configured_value(ROLLOUT_CONFIG, "environment"))
            require_desk_socket_compatibility(production, verified_manifest)
            retained = handoff_installer(directory, production)
            if retained is not None:
                data = read_trusted_bytes(retained, 0, 4 * 1024 * 1024)
                records = [entry for entry in verified_manifest["files"] if entry.get("path") == "scripts/" + HANDOFF_INSTALLER]
                if (len(records) != 1 or records[0].get("size") != len(data)
                        or records[0].get("sha256") != hashlib.sha256(data).hexdigest()):
                    fail("Desk socket retained handoff deployer identity unverified")
        unit = handoff_unit(commit, sha256)
        # The root-owned receipt records authority accepted before the original
        # request expired. Retry the SAME bytes; do not re-authorize, advance its
        # target, or make the owner repeat their approval after a temporary refusal.
        if handoff_unit_is_active(unit, production):
            return f"accepted {commit} {sha256} unit={unit} pending"
        if managed_owner is None:
            require_existing_upgrade_current(production)
        if handoff_readback(managed_owner, commit, sha256, production):
            if managed_owner is None:
                reopen_recovered_desk_socket(production)
            update_handoff_result(directory, "verified", commit, sha256)
            clean_verified_archive(archive)
            return f"verified {commit} {sha256} unit={unit}"
        update_handoff_result(directory, "accepted", commit, sha256)
        command = detached_command(archive, None, None, unit, script=handoff_installer(directory, production))
        command.remove("--wait")
        command.append("--handoff-id=" + directory.name)
        outcome = subprocess.run(command, check=False)
        if outcome.returncode:
            update_handoff_result(directory, "deferred", commit, sha256, "worker_launch_failed")
            fail("pending handoff worker could not be restarted")
        return f"accepted {commit} {sha256} unit={unit} pending"


def finish_handoff_worker(identity: str, archive: Path, approval: Path | None, owner_request: Path | None) -> str:
    production = os.geteuid() == 0 or os.environ.get("AGENT_BRIDGE_DEPLOY_TEST") != "1"
    root = handoff_root(production)
    directory = root / identity
    if not directory.is_dir() or directory.is_symlink() or archive != directory / "release.tar.gz":
        fail("worker handoff input does not match durable owner receipt")
    commit, sha256 = identity.split("-", 1)
    if not SHA.fullmatch(commit) or not SHA256.fullmatch(sha256) or not secure_handoff_archive(archive, sha256, production):
        fail("worker handoff artifact identity mismatch")
    receipt = json.loads(secure_file(directory / "result.json", production))
    if receipt.get("targetCommit") != commit or receipt.get("archiveSha256") != sha256:
        fail("worker receipt identity mismatch")
    if receipt.get("status") not in ("accepted", "activating", "deferred"):
        fail("worker handoff has no live accepted request")
    if approval and approval != directory / "approval.json":
        fail("worker approval is not durable handoff authority")
    if owner_request and owner_request != directory / "owner-request.json":
        fail("worker owner request is not durable handoff authority")
    if production:
        unit = handoff_unit(commit,sha256)
        if os.environ.get(DEPLOY_UNIT_ENV)!=unit or not current_cgroup_has_unit(unit):
            fail("deployment handoff worker has no exact unit authority")
    update_handoff_result(directory, "activating", commit, sha256)
    try:
        # This worker is root-owned, unit-verified and bound to the prior
        # immutable accepted receipt. Expiry governs accepting NEW authority,
        # not completing a request already durably accepted.
        if production:
            with first_adoption_guard(archive,commit,sha256) as adoption_fd, handoff_deployment_lock(True,adoption_fd) as managed_owner:
                if managed_owner is None:
                    require_existing_upgrade_current(True)
                    if integrated_protected_owner_present() and retained_prior_supports_managed_transaction():
                        verified=validate_durable_handoff_manifest(archive,commit,sha256,configured_value(ROLLOUT_CONFIG,"environment"))
                        if candidate_supports_managed_transaction(verified):
                            fail("managed adoption blocked: retry exact handoff with verified Platform guard")
                    outcome = _run_deployment(archive, None, None, receipt.get("approvalReference"))
                    if not verify_handoff_readback(commit):
                        fail("deployment handoff commit, service health or recovery-sentinel readback failed")
                else:
                    first = managed_owner.read() is None
                    if first:
                        if adoption_fd is None or not retained_prior_supports_managed_transaction():
                            fail("managed adoption prior compatibility changed")
                    else:
                        require_managed_handoff_target(managed_owner,commit,sha256)
                    verified=validate_durable_handoff_manifest(archive,commit,sha256,managed_owner.profile["values"]["environment"])
                    if first and not candidate_supports_managed_transaction(verified):
                        fail("managed adoption candidate compatibility changed")
                    managed_outcome = execute_managed_transaction(managed_owner,archive,commit,sha256,adoption_fd=adoption_fd)
                    if managed_outcome == "rolled_back":
                        fail("managed deployment rolled back after verification or recovery")
                    if managed_outcome not in ("deployed","no_op"):
                        fail("managed deployment outcome unverified")
                    # The transaction already performed all service, ACP and
                    # DB proof before its sole accepted write. Do not add a
                    # post-accept database gate or attempt restore thereafter.
                    accepted = managed_owner.read()
                    if ((not accepted and not (first and managed_outcome=="no_op"))
                            or (accepted and (accepted["phase"]!="accepted" or accepted["activeCommit"]!=commit))
                            or os.readlink(managed_owner.profile["current"])!=commit):
                        fail("managed deployment acceptance unverified")
                    outcome = f"{managed_outcome} {commit} {sha256}"
                # Still under the deploy lock, and only for an accepted release.
                publish_release_installer(
                    Path(configured_value(ROLLOUT_CONFIG, "release_root")) / commit, ROLLOUT_CONFIG)
        else:
            outcome = run_deployment(archive, None, None, receipt.get("approvalReference"))
            test_helper_root = os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_HELPER_ROOT")
            test_config = os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_ROLLOUT_CONFIG")
            if test_helper_root and test_config:
                publish_release_installer(
                    Path(os.environ["AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT"]) / commit, Path(test_config), Path(test_helper_root))
        update_handoff_result(directory, "verified", commit, sha256)
        # Archive bytes have been consumed and the immutable installed release
        # is accepted. Keep only the small durable receipt, not a redundant
        # duplicate archive on this capacity-constrained host.
        clean_verified_archive(archive)
        return outcome
    except DeploymentDeferred as error:
        update_handoff_result(directory, "deferred", commit, sha256, error.reason)
        raise
    except AcceptedFenceReleaseFailed:
        with exclusive_deployment_lock(production):
            return attempt_fence_recovery(directory, commit, sha256, production)
    except Exception as error:
        # Provenance, approval, rollback and ambiguous failures require action.
        detail = "action_required"
        if str(error).startswith("managed adoption blocked"):
            detail += ": " + str(error)[:300]
        update_handoff_result(directory, "failed", commit, sha256, detail)
        raise


def accepted_fence_evidence(commit: str, sentinel: Path, production: bool) -> tuple[Path, Path]:
    """Prove from the rollout's own root-owned evidence that it accepted this
    release and only its fence release failed. Returns (artifact_dir, record)."""
    try:
        fields = dict(line.partition("=")[::2] for line in secure_file(sentinel, production).decode().splitlines())
        artifact = Path(fields.get("artifact_dir", ""))
        if (fields.get("expected_commit") != commit or artifact.parent != sentinel.parent
                or not artifact.name.endswith("-" + commit) or artifact.is_symlink() or not artifact.is_dir()
                or fields.get("phase_ledger") != str(artifact / "phase-ledger.log")):
            raise FenceRecoveryRefused("recovery_ineligible")
        phases = [line for line in secure_file(artifact / "phase-ledger.log", production).decode().splitlines() if line]
        if not phases or not phases[-1].startswith("phase=ACCEPTED "):
            raise FenceRecoveryRefused("recovery_ineligible")
    except (RuntimeError, OSError, UnicodeDecodeError) as error:
        if isinstance(error, FenceRecoveryRefused):
            raise
        raise FenceRecoveryRefused("recovery_ineligible") from error
    record = artifact / "idle-fence-owner.json"
    try:
        owner = json.loads(secure_file(record, production))
    except (RuntimeError, OSError, ValueError) as error:
        raise FenceRecoveryRefused("identity_invalid") from error
    if not isinstance(owner, dict) or owner.get("schemaVersion") != 1 or owner.get("targetCommit") != commit:
        raise FenceRecoveryRefused("identity_invalid")
    if owner.get("sentinel") != {"path": str(sentinel), "identity": sentinel_identity(sentinel)}:
        raise FenceRecoveryRefused("sentinel_mismatch")
    return artifact, record


def sentinel_identity(sentinel: Path) -> str:
    metadata = sentinel.lstat()
    return f"{metadata.st_dev}:{metadata.st_ino}" if stat.S_ISREG(metadata.st_mode) else ""


def validate_root_directory(path: Path) -> None:
    if not path.is_absolute() or ".." in path.parts:
        fail("private runtime path must be absolute and canonical")
    for directory in (*reversed(path.parents), path):
        metadata = directory.lstat()
        if not stat.S_ISDIR(metadata.st_mode) or metadata.st_uid != 0 or metadata.st_mode & 0o022:
            fail("private runtime directory is not root-controlled")


def trusted_node_target(source: Path) -> Path:
    validate_root_directory(source.parent)
    candidate = source
    metadata = candidate.lstat()
    for _ in range(16):
        if metadata.st_uid != 0:
            fail("private runtime is not root-controlled")
        if stat.S_ISLNK(metadata.st_mode):
            candidate = Path(os.path.abspath(candidate.parent / os.readlink(candidate)))
            validate_root_directory(candidate.parent)
            metadata = candidate.lstat()
            continue
        validate_private_helper(candidate)
        if source.resolve(strict=True) != candidate:
            fail("private runtime identity is inconsistent")
        return candidate
    fail("private runtime alias is unresolved")


def select_trusted_node(sources: tuple[Path, ...]) -> Path:
    for source in sources:
        try:
            validate_root_directory(source.parent)
            source.lstat()
        except FileNotFoundError:
            continue
        return trusted_node_target(source)
    fail("private system runtime is unavailable")


def trusted_recovery_node() -> Path:
    # Same fixed system runtime selection as the protected appliance. Only
    # genuine absence permits trying the next source, not an unsafe alias.
    return select_trusted_node((Path("/usr/local/bin/node"), Path("/usr/bin/node")))


def retained_provenance_digest(stage, root: Path, commit: str) -> str:
    provenance = stage.provenance_path(root, commit)
    validate_private_file(provenance, False)
    value = json.loads(provenance.read_text(encoding="utf-8"), object_pairs_hook=no_duplicate_keys)
    artifact = value.get("archive_sha256") if isinstance(value, dict) else None
    if not isinstance(artifact, str) or not SHA256.fullmatch(artifact):
        raise RolloutReceiptError("retained release provenance unavailable")
    return artifact


def verify_immutable_retained_release(stage, root: Path, commit: str, archive_sha256: str) -> Path:
    if not SHA.fullmatch(commit) or not SHA256.fullmatch(archive_sha256):
        fail("accepted release identity is invalid")
    release = root / commit
    validate_root_directory(release)
    if release.stat().st_mode & 0o222:
        fail("accepted release is writable")
    validate_private_file(stage.provenance_path(root, commit), False)
    # The stage verifier binds exact contents, modes and archive provenance.
    # Require source ownership as well, before trusting manifest or imports.
    def walk_error(error):
        raise error
    for directory, dirs, files in os.walk(release, followlinks=False, onerror=walk_error):
        for name in dirs + files:
            path = Path(directory) / name
            info = path.lstat()
            if info.st_uid != 0 or (not stat.S_ISLNK(info.st_mode) and info.st_mode & 0o222):
                fail("accepted release payload is not root-controlled")
            if stat.S_ISLNK(info.st_mode) and not path.resolve().is_relative_to(release):
                fail("accepted release alias leaves immutable root")
    stage.validate_existing(release, root, commit, archive_sha256)
    return release


def verified_recovery_release(commit: str, archive_sha256: str) -> Path:
    validate_root_directory(ROLLOUT_CONFIG.parent)
    validate_private_file(ROLLOUT_CONFIG, False)
    root = Path(configured_value(ROLLOUT_CONFIG, "release_root"))
    validate_root_directory(RELEASE_STAGE_HELPER.parent)
    validate_private_helper(RELEASE_STAGE_HELPER)
    stage = staging_module(RELEASE_STAGE_HELPER, configured_value(ROLLOUT_CONFIG, "release_stage_sha256"))
    return verify_immutable_retained_release(stage, root, commit, archive_sha256)


def run_fence_recovery_helper(commit: str, archive_sha256: str, record: Path) -> str | None:
    """Run the accepted release's root-only recover-accepted. None means every
    recorded role is released; otherwise a stable reason."""
    try:
        release = verified_recovery_release(commit, archive_sha256)
        node = trusted_recovery_node()
        environment = {"PATH": "/usr/local/bin:/usr/bin:/bin"}
        version = subprocess.run([str(node), "-p", "process.versions.node"], check=True,
            capture_output=True, text=True, timeout=10, env=environment, cwd=release).stdout.strip()
        installer = release / "scripts/agent-bridge-install.py"
        validate_private_file(installer, False)
        version_admitted = staging_module(installer).node_version_admitted
        if len(version) > 32 or not version_admitted(version):
            return "error"
        result = subprocess.run(
            [str(node), str(release / "node_modules/tsx/dist/cli.mjs"), str(release / "scripts/idle-maintenance.ts"),
             "recover-accepted", "--identity", str(record), "--containment-verified"],
            cwd=release, check=False, capture_output=True, text=True, timeout=FENCE_RECOVERY_HELPER_TIMEOUT_SECONDS,
            env=environment,
        )
    except (RuntimeError, OSError, ValueError, AttributeError, subprocess.SubprocessError):
        return "error"
    # The helper prints only stable markers and counters, never tokens.
    for line in result.stderr.splitlines():
        print(line, file=sys.stderr)
    if result.returncode == 0 and any(line.startswith("idle_fence_recovered ") for line in result.stderr.splitlines()):
        return None
    for line in result.stderr.splitlines():
        match = re.match(r"idle_fence_recovery_failed reason=([a-z_]+) ", line)
        if match and match.group(1) in FENCE_RECOVERY_HELPER_REASONS:
            return match.group(1)
    return "error"


def clear_rollout_sentinel(commit: str, artifact: Path, production: bool) -> bool:
    # The existing guarded owner: rollout lock, exact commit/artifact match, audit.
    return subprocess.run([SENTINEL_CLEAR, "--expected-commit", commit, "--artifact-dir", str(artifact)],
                          check=False).returncode == 0


def arm_fence_recovery_timer(identity: str, commit: str, sha256: str, attempt: int) -> str:
    # One transient timer per attempt, bound to the handoff identity, so a
    # finished timer never collides with the next one.
    unit = handoff_unit(commit, sha256).replace("agent-bridge-deploy-", "agent-bridge-fence-recovery-").removesuffix(".service") + f"-{attempt}"
    command = [SYSTEMD_RUN, "--system", f"--unit={unit}", f"--on-active={FENCE_RECOVERY_INTERVAL}",
               "--timer-property=AccuracySec=1min", "--collect", "--quiet", "--service-type=exec",
               "/usr/bin/python3", str(Path(__file__).resolve()), "--recover-accepted", identity]
    if subprocess.run(command, check=False).returncode:
        print(f"agent-bridge-deploy: fence_recovery timer could not be armed unit={unit}; --resume-pending will retry", file=sys.stderr)
    return unit


def attempt_fence_recovery(directory: Path, commit: str, sha256: str, production: bool) -> str:
    """One idempotent self-heal attempt for an accepted release whose idle fence
    release failed. Caller holds the exclusive deployment lock."""
    progress_path = directory / "fence-recovery.json"
    progress = {"attempts": 0, "reasons": [], "sentinelRemoved": False}
    try:
        if progress_path.exists() or progress_path.is_symlink():
            stored = json.loads(secure_file(progress_path, production))
            if (not isinstance(stored, dict) or set(stored) != set(progress) or type(stored["attempts"]) is not int
                    or not isinstance(stored["reasons"], list) or not isinstance(stored["sentinelRemoved"], bool)):
                raise FenceRecoveryRefused("error")
            progress = stored
    except Exception:
        progress["unreadable"] = True
    attempts = progress["attempts"] + 1
    try:
        if progress.pop("unreadable", False):
            raise FenceRecoveryRefused("error")
        unit = handoff_unit(commit, sha256)
        # The executing handoff may immediately repair its own accepted
        # fence. An external timer/backstop must wait for the prior exact
        # worker (including runtime descendants) to be quiescent.
        self_worker = os.environ.get(DEPLOY_UNIT_ENV) == unit and current_cgroup_has_unit(unit)
        if not self_worker and handoff_unit_is_active(unit, production):
            raise FenceRecoveryRefused("readback_pending")
        # Legacy history may contain a different verified receipt whose unit
        # has not yet exited. Use only known, durable handoff identities, not
        # a new process inventory or a second timer-specific recovery owner.
        for prior in directory.parent.iterdir():
            if prior == directory or prior.is_symlink() or not prior.is_dir():
                continue
            prior_receipt = read_handoff_result(prior, production)
            if prior_receipt.get("status") == "verified" and handoff_unit_is_active(
                    handoff_result_unit(prior, prior_receipt), production):
                raise FenceRecoveryRefused("readback_pending")
        sentinel = rollout_sentinel(production)
        if not progress["sentinelRemoved"]:
            artifact, record = accepted_fence_evidence(commit, sentinel, production)
            if not release_health_readback(commit):
                reason = "readback_pending"
            else:
                reason = run_fence_recovery_helper(commit, sha256, record)
                if reason is None:
                    # Re-check immediately before the guarded clear.
                    accepted_fence_evidence(commit, sentinel, production)
                    if clear_rollout_sentinel(commit, artifact, production):
                        progress["sentinelRemoved"] = True
                    else:
                        # Fences are released; the next attempt re-proves the
                        # evidence, finds nothing fenced and retries the clear.
                        reason = "readback_pending"
        if progress["sentinelRemoved"]:
            reason = "fence_recovered" if verify_handoff_readback(commit, production) else "readback_pending"
    except FenceRecoveryRefused as error:
        reason = error.reason
    except Exception:
        reason = "error"
    progress.update(attempts=attempts, reasons=[*progress["reasons"], reason])
    write_handoff_json(directory, "fence-recovery.json", progress)
    if reason == "fence_recovered":
        reopen_recovered_desk_socket(production)
        update_handoff_result(directory, "verified", commit, sha256, "fence_recovered", recovery_attempts=attempts)
        print(f"agent-bridge-deploy: fence_recovery status=verified detail=fence_recovered attempts={attempts}", file=sys.stderr)
        clean_verified_archive(directory / "release.tar.gz")
        return f"verified {commit} {sha256} detail=fence_recovered attempts={attempts}"
    if reason in FENCE_RECOVERY_TRANSIENT:
        update_handoff_result(directory, "recovering", commit, sha256, reason, recovery_attempts=attempts)
        unit = arm_fence_recovery_timer(directory.name, commit, sha256, attempts)
        print(f"agent-bridge-deploy: fence_recovery status=recovering detail={reason} attempts={attempts} "
              f"next_attempt={FENCE_RECOVERY_INTERVAL} unit={unit}.timer", file=sys.stderr)
        return f"recovering {commit} {sha256} detail={reason} attempts={attempts}"
    update_handoff_result(directory, "failed", commit, sha256, "action_required",
                          recovery_reason=reason, recovery_attempts=attempts)
    print(f"agent-bridge-deploy: fence_recovery status=failed detail=action_required reason={reason} attempts={attempts}", file=sys.stderr)
    raise FenceRecoveryRefused(f"fence_recovery_action_required reason={reason}")


def recover_accepted_handoff(identity: str) -> str:
    """Timer entry: re-attempt one recovering handoff under the deployment lock."""
    reject_root_test_overrides()
    production = os.geteuid() == 0 or os.environ.get("AGENT_BRIDGE_DEPLOY_TEST") != "1"
    if production and os.geteuid() != 0:
        fail("fence recovery must run as root")
    try:
        commit, sha256 = identity.split("-", 1)
    except ValueError:
        fail("invalid handoff identity")
    if handoff_identity(commit, sha256) != identity:
        fail("invalid handoff identity")
    root = handoff_root(production)
    with exclusive_deployment_lock(production):
        secure_handoff_directory(root, production, create=False)
        directory = root / identity
        if directory.is_symlink() or not directory.is_dir():
            fail("recovering handoff is missing")
        secure_handoff_directory(directory, production)
        receipt = json.loads(secure_file(directory / "result.json", production))
        if receipt.get("targetCommit") != commit or receipt.get("archiveSha256") != sha256:
            fail("recovering handoff identity does not match receipt")
        if receipt.get("status") != "recovering":
            # A previous attempt already finished; repeated timers are harmless.
            return f"{receipt.get('status')} {commit} {sha256} detail={receipt.get('detail') or ''}"
        return attempt_fence_recovery(directory, commit, sha256, production)


def stage_verified_archive(archive: Path, commit: str, archive_sha256: str, release_root: Path,
                           stage_helper: Path, production: bool, *, lock_fds: tuple[int, ...] = ()) -> None:
    admit_staging(archive, commit, archive_sha256, release_root, production)
    environment = None if production else {**os.environ, "AGENT_BRIDGE_RELEASE_STAGE_TEST": "1"}
    subprocess.run([
        "/usr/bin/python3" if production else sys.executable,
        str(stage_helper), "--archive", str(archive),
        "--release-root", str(release_root), "--expected-commit", commit,
        "--archive-sha256", archive_sha256, *snapshot_limit_args(stage_helper, archive, archive_sha256, production),
    ], check=True, env=environment, pass_fds=lock_fds)


def existing_current_target(root: Path, current: Path, activation, production: bool) -> str:
    target = activation.current_target(current, root)
    if target is None or current.lstat().st_uid != (0 if production else os.getuid()):
        fail("current release pointer is unavailable")
    activation.validate_commit(target)
    if production:
        validate_root_directory(root / target)
    return target


def read_quiescent_protected_rollout_transfer(deploy_fd: int, rollout_fd: int) -> dict:
    """Private root caller only, with the existing ordered exclusive OFDs.
    No lock acquisition, repair, transfer, receipt publication or recovery.
    """
    if os.geteuid() != 0:
        fail("protected rollout transfer readback requires root")
    reject_root_test_overrides()
    validate_root_directory(ROLLOUT_CONFIG.parent)
    locked = ((DEPLOY_LOCK, deploy_fd), (ROLLOUT_LOCK, rollout_fd))
    require_rollout_lock_identity(ROLLOUT_CONFIG.parent, locked, 0)
    for _, fd in locked:
        require_held_flock(fd)
    validate_private_file(ROLLOUT_CONFIG, False)
    logical_value = configured_value(ROLLOUT_CONFIG, "release_root")
    current_value = configured_value(ROLLOUT_CONFIG, "current_pointer")
    logical = Path(logical_value)
    if (not logical.is_absolute() or ".." in logical.parts or logical.name != "releases"
            or str(logical) != logical_value or current_value != str(logical / "current")):
        fail("invalid protected release layout")
    previous_root = logical.parent.with_name(logical.parent.name + ".previous") / logical.name
    # Ancestors may be group-writable (Ubuntu's /var/log is root:syslog 0775).
    # require_sentinel_absent proves the log directory itself is private.
    sentinel = rollout_sentinel(True)
    if not sentinel.is_absolute() or ".." in sentinel.parts:
        fail("protected transfer log directory must be absolute and canonical")
    if any(sentinel.parent.is_relative_to(root.parent) for root in (logical, previous_root)):
        fail("protected transfer log directory must remain outside the appliance roots")
    require_sentinel_absent(sentinel)
    require_quiescent_handoffs(True)
    record = None
    if managed_rollout_owner_present(True):
        profile = read_transaction_configuration(ROLLOUT_CONFIG)
        record = RolloutReceiptStore(profile, locked).read()
        if not record or record["phase"] != "accepted":
            fail("protected transfer requires accepted rollout")
    roots = []
    for root in (logical, previous_root):
        try:
            validate_root_directory(root)
        except FileNotFoundError:
            continue
        roots.append(root)
    if len(roots) != 1:
        fail("protected transfer release root is missing or ambiguous")
    root = roots[0]
    current = root / "current"
    for helper in (RELEASE_ACTIVATE_HELPER, RELEASE_STAGE_HELPER):
        validate_root_directory(helper.parent)
        validate_private_helper(helper)
    activation = staging_module(RELEASE_ACTIVATE_HELPER, configured_value(ROLLOUT_CONFIG, "activation_helper_sha256"))
    stage = staging_module(RELEASE_STAGE_HELPER, configured_value(ROLLOUT_CONFIG, "release_stage_sha256"))
    target = existing_current_target(root, current, activation, True)
    if record and record["activeCommit"] != target:
        fail("accepted rollout differs from active release")
    artifact = retained_provenance_digest(stage, root, target)
    if record and record["outcome"] == "deployed" and record["artifactSha256"] != artifact:
        fail("accepted rollout differs from active archive")
    def identity(path):
        info = path.lstat()
        return {"device": str(info.st_dev), "inode": str(info.st_ino)}
    release = root / target
    paths = (root, current, release)
    identities = [identity(path) for path in paths]
    verify_immutable_retained_release(stage, root, target, artifact)
    if identities != [identity(path) for path in paths] or existing_current_target(root, current, activation, True) != target:
        fail("protected transfer active identity changed")
    return {"mode": "accepted" if record else "legacy", "activeCommit": target,
            "archiveSha256": artifact, "releaseRoot": str(root),
            "releaseRootIdentity": identities[0], "currentIdentity": identities[1],
            "activeReleaseIdentity": identities[2]}

def require_existing_upgrade_current(production: bool) -> None:
    """Under the existing deployment lock, refuse upgrade effects without a current release."""
    if production:
        config = ROLLOUT_CONFIG
        helper = RELEASE_ACTIVATE_HELPER
    else:
        test_config = os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_ROLLOUT_CONFIG")
        if not test_config:
            return  # Existing archive-only and source fixture mode.
        config = Path(test_config)
        # Only the existing explicit release-layout fixture represents a
        # managed immutable current; older source-only fixtures test staging.
        if not any(line.startswith(("release_root=", "current_pointer=")) for line in config.read_text().splitlines()):
            return
        test_root = os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_HELPER_ROOT")
        helper = (Path(test_root) / RELEASE_ACTIVATE_HELPER.relative_to("/")) if test_root else Path(__file__).with_name("release-activate.py")
    try:
        if production:
            validate_root_directory(config.parent)
            validate_private_file(config, False)
            validate_root_directory(helper.parent)
            validate_private_helper(helper)
        root = Path(configured_value(config, "release_root"))
        current = Path(configured_value(config, "current_pointer"))
        if current != root / "current" or not root.is_absolute() or root.resolve(strict=True) != root:
            fail("invalid existing release layout")
        if production:
            validate_root_directory(root)
        activation = staging_module(helper, configured_value(config, "activation_helper_sha256"))
        target = existing_current_target(root, current, activation, production)
        release = root / target
        # The active release requires its established identity and immutable
        # layout; the candidate's full strict content validation remains with
        # the existing staging and rollout owners.
        activation.validate_release(release, target, strict=False)
    except (OSError, RuntimeError, ValueError, AttributeError) as error:
        fail(f"upgrade requires an existing verified current release: {error}")


def run_deployment(archive: Path, approval: Path | None, owner_request: Path | None = None, accepted_reference: str | None = None) -> str:
    production = os.geteuid() == 0 or os.environ.get("AGENT_BRIDGE_DEPLOY_TEST") != "1"
    if not mutating_deployment(production):
        return _run_deployment(archive, approval, owner_request, accepted_reference)
    with exclusive_deployment_lock(production):
        require_existing_upgrade_current(production)
        if production and integrated_protected_owner_present() and retained_prior_supports_managed_transaction():
            commit,sha256,_=validate_archive(archive,None,datetime.now(timezone.utc),True,
                configured_value(ROLLOUT_CONFIG,"environment"),RELEASE_STAGE_HELPER)
            if candidate_supports_managed_transaction(VERIFIED_MANIFESTS[sha256]):
                fail("managed rollout requires the existing --handoff command")
        return _run_deployment(archive, approval, owner_request, accepted_reference)


def _run_deployment(archive: Path, approval: Path | None, owner_request: Path | None = None, accepted_reference: str | None = None) -> str:
    reject_root_test_overrides()
    production = os.geteuid() == 0 or os.environ.get("AGENT_BRIDGE_DEPLOY_TEST") != "1"
    config = ROLLOUT_CONFIG if production else None
    stage_helper = RELEASE_STAGE_HELPER if production else Path(os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_STAGE_HELPER", Path(__file__).with_name("release-stage.py")))
    if production:
        assert config is not None
        validate_private_file(config, False)
        for private_file in (
            stage_helper,
            Path("/usr/local/sbin/rollout-agent-bridge"),
            RELEASE_ACTIVATE_HELPER,
            Path("/usr/local/libexec/agent-bridge-rollout-restore"),
            Path("/usr/local/libexec/agent-bridge-rollout-authorization.py"),
            Path("/usr/local/libexec/agent-bridge-rollout-acceptance.py"),
        ):
            validate_private_helper(private_file)
        verify_runtime_sudo(config)
    fixed_environment = configured_value(config, "environment") if config else os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_ENVIRONMENT")
    if owner_request:
        commit, archive_sha256, _ = validate_archive(archive, None, datetime.now(timezone.utc), production, fixed_environment, stage_helper)
        request = parse_owner_request(Path(owner_request), commit, datetime.now(timezone.utc), production)
        authorization_dir = Path("/etc/agent-bridge") if production else Path(os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_AUTHORIZATION_DIR", Path(owner_request).parent))
        if os.environ.get("AGENT_BRIDGE_DEPLOY_VALIDATE_ONLY") != "1":
            release_root_value = configured_value(config, "release_root") if config else os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT", "")
            if production or release_root_value:
                release_root = Path(release_root_value) if release_root_value else Path(configured_value(config, "release_root"))
                # Capacity refusal must happen before the durable owner approval
                # record is materialized. The ordinary staging path repeats the
                # check immediately before extracting the release.
                admit_staging(archive, commit, archive_sha256, release_root, production,
                              authorization_directory=authorization_dir)
            approval = materialize_owner_approval(request, commit, archive_sha256, fixed_environment or "production-content-crawler", authorization_dir)
    commit, archive_sha256, approval_document = validate_archive(archive, approval, datetime.now(timezone.utc), production, fixed_environment, stage_helper)
    if approval_document is None:
        approval_document = {
            "environment": fixed_environment or "production-content-crawler",
            "target_commit": commit,
            "release_sha256": archive_sha256,
            "approval_reference": accepted_reference or "direct-operator-instruction",
        }
    if os.environ.get("AGENT_BRIDGE_DEPLOY_VALIDATE_ONLY") == "1":
        return f"validated {commit} {archive_sha256}"
    if not production:
        release_root_value = os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_RELEASE_ROOT", "")
        if release_root_value:
            release_root = Path(release_root_value)
            stage_verified_archive(archive, commit, archive_sha256, release_root, stage_helper, production)
            test_helper_root = os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_HELPER_ROOT")
            test_rollout_config = os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_ROLLOUT_CONFIG")
            if test_helper_root and test_rollout_config:
                refresh_privileged_helpers(release_root / commit, Path(test_rollout_config), Path(test_helper_root))
            runner = os.environ.get("AGENT_BRIDGE_DEPLOY_TEST_RUNNER")
            if runner:
                runner_environment = os.environ.copy()
                runner_environment.update({
                    "AGENT_BRIDGE_DEPLOY_ARTIFACT_SHA256": archive_sha256,
                    "AGENT_BRIDGE_DEPLOY_ENVIRONMENT": approval_document["environment"],
                    "AGENT_BRIDGE_DEPLOY_APPROVAL_REFERENCE": approval_document["approval_reference"],
                })
                subprocess.run([runner, "--expected-commit", commit], check=True, env=runner_environment)
            return f"deployed {commit} {archive_sha256}"
        return f"validated {commit} {archive_sha256}"
    if os.geteuid() != 0:
        fail("agent-bridge-deploy must run as root")
    assert config is not None
    release_root = Path(configured_value(config, "release_root"))
    rollout_helper = Path("/usr/local/sbin/rollout-agent-bridge")
    if registered_desk_socket(production):
        require_desk_socket_compatibility(production, VERIFIED_MANIFESTS[archive_sha256])
    stage_verified_archive(archive, commit, archive_sha256, release_root, stage_helper, production)
    refresh_privileged_helpers(release_root / commit, config)
    environment = os.environ.copy()
    environment["AGENT_BRIDGE_DEPLOYER_MODE"] = "1"
    environment["AGENT_BRIDGE_DEPLOY_ARTIFACT_SHA256"] = archive_sha256
    environment["AGENT_BRIDGE_DEPLOY_ENVIRONMENT"] = approval_document["environment"]
    environment["AGENT_BRIDGE_DEPLOY_APPROVAL_REFERENCE"] = approval_document["approval_reference"]
    diagnostics: deque[str] = deque(maxlen=80)
    # Stream full rollout output straight to the existing systemd journal.
    # Retain only a bounded diagnostic tail in memory on a small protected host.
    with subprocess.Popen([str(rollout_helper), "--expected-commit", commit],
                          env=environment, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          text=True, errors="replace") as process:
        assert process.stdout is not None
        for line in process.stdout:
            sys.stdout.write(line)
            diagnostics.append(line[-512:])
        return_code = process.wait()
    if return_code:
        raise_rollout_failure(return_code, diagnostics)
    return f"deployed {commit} {archive_sha256}"


def cgroup_is_populated(unit: str) -> bool:
    try:
        events = (DEPLOY_CGROUP_PARENT / unit / "cgroup.events").read_text(encoding="ascii")
    except FileNotFoundError:
        return False
    return "populated 0" not in events.splitlines()


def claim_guest_run(lock_fd: int, retain: tuple[tuple[Path, Path], ...] = ()) -> None:
    """Refuse to start while any process of the previous guest run is alive.

    The flock is freed once its descriptor holders die, although tools that never
    inherited it can still be writing. So each run must own a service unit, whose
    cgroup keeps every descendant however it is reparented, and names that unit
    under the lock for its successor to inspect. The private Desk initialize runs
    in a second, transaction-named unit.

    The caller's recovery custody is shared with that previous run, so the
    (incoming, retained) files in `retain` are published only after the proof.
    """
    uid = os.geteuid()
    require_rollout_lock_identity(GUEST_BRIDGE_ENV.parent, ((GUEST_ROLLOUT_LOCK, lock_fd),), uid, guest=True)
    try:
        membership = Path("/proc/self/cgroup").read_text(encoding="utf-8")
        # The proof below reads the unified tree, so membership there is what counts.
        # A host that has a name-only v1 systemd hierarchy mounted lists it too;
        # at its root it tracks nothing. Any other extra line is refused.
        lines = [line for line in membership.splitlines()
                 if not re.fullmatch(r"[1-9][0-9]*:name=systemd:/", line)]
        parts = lines[0].split("/") if len(lines) == 1 else []
        if len(parts) != 3 or parts[:2] != ["0::", "system.slice"] or not GUEST_UNIT_PATTERN.fullmatch(parts[2]):
            # Unit paths carry no secrets; repr and the cap keep it to one bounded line.
            raise RolloutReceiptError(
                f"guest rollout must run in its own service unit (/proc/self/cgroup read {membership[:256]!r})")
        unit = parts[2]
        group = DEPLOY_CGROUP_PARENT / unit
        if ((group / "cgroup.procs").read_text(encoding="ascii").split() != [str(os.getpid())]
                or any(child.is_dir() for child in group.iterdir())):
            raise RolloutReceiptError("guest rollout unit has other processes")
        earlier = []
        if os.path.lexists(GUEST_RUN_RECORD):
            previous = read_trusted_bytes(GUEST_RUN_RECORD, uid, 256).decode("ascii")
            if not GUEST_UNIT_PATTERN.fullmatch(previous):
                raise RolloutReceiptError("guest rollout run record is invalid")
            if previous != unit:  # Our own unit was proved empty above.
                earlier.append(previous)
        receipt = GUEST_BRIDGE_ENV.parent / "rollout-transaction/receipt.json"
        if os.path.lexists(receipt):
            transaction = json.loads(read_trusted_bytes(receipt, uid, TRANSACTION_MAX_BYTES))["transactionId"]
            probe = f"agent-bridge-desk-acp-{transaction}.service"
            if not GUEST_UNIT_PATTERN.fullmatch(probe):
                raise RolloutReceiptError("guest rollout receipt transaction is invalid")
            earlier.append(probe)
        for name in earlier:
            if cgroup_is_populated(name):
                raise RolloutReceiptError(f"previous guest rollout is still running in {name}")
        fd, temporary = tempfile.mkstemp(prefix=".guest-rollout-", dir=GUEST_RUN_RECORD.parent)
        try:
            with os.fdopen(fd, "w", encoding="ascii") as handle:
                handle.write(unit)
            os.replace(temporary, GUEST_RUN_RECORD)
        finally:
            Path(temporary).unlink(missing_ok=True)
    except (OSError, UnicodeError, ValueError, KeyError, TypeError) as error:
        raise RolloutReceiptError("guest rollout cannot prove the previous run ended") from error
    try:
        for incoming, retained in retain:
            if incoming.is_symlink() or not incoming.is_file():
                raise RolloutReceiptError("guest rollout custody must be a regular file")
            os.replace(incoming, retained)
    except OSError as error:
        raise RolloutReceiptError("guest rollout cannot retain its recovery custody") from error


def supervise_guest_descendants() -> None:
    """Return in a worker process; this one holds the guest lock and reaps.

    Runtime-user tools and component installers never inherit the guest flock, so
    adopt any orphaned by a dead parent and keep the lock until they exit. They are reaped at once: the guest cannot inspect a
    zombie's descriptors, which would refuse SQLite containment.
    """
    if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise RolloutReceiptError("guest rollout cannot adopt orphaned descendants")
    sys.stdout.flush()
    worker = os.fork()
    if worker == 0:
        return
    result = 1
    while True:
        try:
            pid, status = os.wait()
        except ChildProcessError:
            break
        if pid == worker:
            code = os.waitstatus_to_exitcode(status)
            result = code if code >= 0 else 128 - code
    os._exit(result)


def run_guest_transaction(
    archive: Path,
    candidate: str,
    artifact_sha256: str,
    snapshot_path: Path,
    lock_fd: int,
    *,
    stdin=None,
) -> dict:
    if not SHA.fullmatch(candidate) or not SHA256.fullmatch(artifact_sha256):
        raise RolloutReceiptError("guest rollout requires exact commit and archive SHA-256")
    if type(lock_fd) is not int or lock_fd < 3:
        raise RolloutReceiptError("guest rollout requires inherited lock descriptor")
    uid = os.geteuid()
    require_rollout_lock_identity(GUEST_BRIDGE_ENV.parent, ((GUEST_ROLLOUT_LOCK, lock_fd),), uid, guest=True)
    identity = read_guest_stdin_identity(stdin)
    raw_snapshot, document = read_guest_snapshot_file(snapshot_path, uid)
    profile = validate_guest_snapshot(raw_snapshot, document, identity, snapshot_path=snapshot_path)
    owner = RolloutReceiptStore(profile, ((GUEST_ROLLOUT_LOCK, lock_fd),))
    # Staging admits only an archive this process has itself verified.
    validate_private_helper(RELEASE_STAGE_HELPER)
    staging_module(RELEASE_STAGE_HELPER, profile["values"]["release_stage_sha256"])
    verified_commit, verified_sha, _ = validate_archive(
        archive, None, datetime.now(timezone.utc), uid == 0, profile["values"]["environment"], RELEASE_STAGE_HELPER)
    if (verified_commit, verified_sha) != (candidate, artifact_sha256):
        raise RolloutReceiptError("guest release archive identity differs from request")
    status = execute_managed_transaction(owner, archive, candidate, artifact_sha256, adoption_fd=lock_fd)
    active = os.readlink(profile["current"]) if profile["current"].is_symlink() else None
    return {
        "status": status,
        "activeCommit": active,
        "installationIdentitySha256": profile["installationIdentitySha256"],
    }


def main() -> int:
    parser = argparse.ArgumentParser(prog="agent-bridge-deploy")
    parser.add_argument("--release", type=Path)
    parser.add_argument("--enable-standalone-desk", action="store_true", help="Enable local Desk on the verified standalone outward-only installation")
    parser.add_argument("--configure-standalone-desk", action="store_true", help="Change the fully registered Desk browser authority without stopping ACP")
    parser.add_argument("--desk-local-only", action="store_true", help="Restore loopback HTTP authority; requires --configure-standalone-desk")
    parser.add_argument("--desk-base-path", help="Standalone Desk base path (default /desk initially; preserve if omitted during configuration)")
    parser.add_argument("--desk-public-origin", help="Standalone Desk external HTTPS DNS origin (optional; preserve if omitted during configuration)")
    parser.add_argument("--approval", type=Path)
    parser.add_argument("--owner-request", type=Path)
    parser.add_argument("--validate-only", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--internal-worker", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--handoff", action="store_true", help="Durably hand an authorised release to the independent systemd deployer")
    parser.add_argument("--handoff-id", help=argparse.SUPPRESS)
    parser.add_argument("--resume-pending", action="store_true", help="Resume an existing immutable deployment request")
    parser.add_argument("--supersede-failed", action="store_true", help="Retire a terminally failed prior handoff before accepting a new one")
    parser.add_argument("--retire-failed", action="store_true", help="Retire the single terminally failed handoff without accepting a replacement")
    parser.add_argument("--recover-accepted", metavar="HANDOFF_ID", help="Re-attempt releasing the idle fence of an accepted release that is recovering")
    parser.add_argument("--guest-profile", action="store_true", help="Execute the fixed isolated guest profile reusing the shared transaction owner")
    parser.add_argument("--snapshot", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--lock-fd", type=int, help=argparse.SUPPRESS)
    parser.add_argument("--commit", help=argparse.SUPPRESS)
    parser.add_argument("--sha256", help=argparse.SUPPRESS)
    parser.add_argument("--retain-release", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--retain-snapshot", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.approval is not None and args.owner_request is not None:
        parser.error("provide at most one of --approval or --owner-request")
    reject_root_test_overrides()
    desk_action = args.enable_standalone_desk or args.configure_standalone_desk
    if args.desk_base_path is not None and not desk_action:
        parser.error("--desk-base-path requires --enable-standalone-desk or --configure-standalone-desk")
    if args.desk_public_origin is not None and not desk_action:
        parser.error("--desk-public-origin requires --enable-standalone-desk or --configure-standalone-desk")
    if args.desk_local_only and not args.configure_standalone_desk:
        parser.error("--desk-local-only requires --configure-standalone-desk")
    if desk_action:
        if args.enable_standalone_desk and args.configure_standalone_desk:
            parser.error("provide exactly one Desk action")
        if args.desk_local_only and args.desk_public_origin is not None:
            parser.error("conflicting Desk origin options")
        base_path = args.desk_base_path
        if args.configure_standalone_desk and base_path is None and args.desk_public_origin is None and not args.desk_local_only:
            parser.error("requires an explicit Desk configuration change")
        if base_path is not None and not valid_desk_base_path(base_path):
            parser.error("invalid Desk base path")
        if not valid_desk_public_origin(args.desk_public_origin):
            parser.error("invalid Desk public HTTPS origin")
        if any(value is not None and value is not False for key,value in vars(args).items()
               if key not in ("enable_standalone_desk", "configure_standalone_desk", "desk_local_only", "desk_base_path", "desk_public_origin")):
            parser.error("Desk action accepts no release or authority overrides")
        print(enable_standalone_desk(base_path, args.desk_public_origin, configure=args.configure_standalone_desk, local_only=args.desk_local_only))
        return 0
    if args.guest_profile:
        if (args.handoff or args.internal_worker or args.validate_only or args.approval
                or args.owner_request or args.handoff_id or args.resume_pending
                or args.supersede_failed or args.retire_failed or args.recover_accepted):
            parser.error("--guest-profile accepts no protected rollout flags")
        if (args.release is None or args.snapshot is None or args.lock_fd is None
                or not args.commit or not args.sha256):
            parser.error("--guest-profile requires --release, --snapshot, --lock-fd, --commit, and --sha256")
        if (args.retain_release is None) != (args.retain_snapshot is None):
            parser.error("--retain-release and --retain-snapshot go together")
        retain = ()
        if args.retain_release is not None:
            retain = ((args.release, args.retain_release), (args.snapshot, args.retain_snapshot))
        claim_guest_run(args.lock_fd, retain)
        if retain:
            args.release, args.snapshot = args.retain_release, args.retain_snapshot
        supervise_guest_descendants()
        print(json.dumps(run_guest_transaction(args.release, args.commit, args.sha256, args.snapshot, args.lock_fd)))
        return 0
    if any(value is not None for value in (
            args.snapshot, args.lock_fd, args.commit, args.sha256, args.retain_release, args.retain_snapshot)):
        parser.error("--snapshot, --lock-fd, --commit, --sha256, and --retain-* require --guest-profile")
    if args.recover_accepted:
        if args.release or args.handoff or args.internal_worker or args.validate_only or args.approval or args.owner_request or args.handoff_id or args.resume_pending or args.supersede_failed or args.retire_failed:
            parser.error("--recover-accepted accepts no release or authority overrides")
        print(recover_accepted_handoff(args.recover_accepted))
        return 0
    if args.retire_failed:
        if args.release or args.handoff or args.internal_worker or args.validate_only or args.approval or args.owner_request or args.handoff_id or args.resume_pending or args.supersede_failed:
            parser.error("--retire-failed accepts no release or authority overrides")
        print(retire_failed_handoff())
        return 0
    if args.resume_pending:
        if args.release or args.handoff or args.internal_worker or args.validate_only or args.approval or args.owner_request or args.handoff_id or args.supersede_failed:
            parser.error("--resume-pending accepts no release or authority overrides")
        print(resume_pending_handoff())
        return 0
    if args.release is None:
        parser.error("--release is required except for --resume-pending or --retire-failed")
    if args.supersede_failed and not args.handoff:
        parser.error("--supersede-failed requires --handoff")
    if args.handoff and (args.internal_worker or args.validate_only or args.handoff_id):
        parser.error("--handoff is only valid for a new normal deployment request")
    if args.handoff_id and not args.internal_worker:
        parser.error("--handoff-id requires a systemd worker")
    if args.validate_only:
        os.environ["AGENT_BRIDGE_DEPLOY_VALIDATE_ONLY"] = "1"
    if args.handoff:
        print(accept_handoff(args.release, args.approval, args.owner_request, supersede_failed=args.supersede_failed))
        return 0
    if os.geteuid() == 0 and not args.validate_only:
        unit = os.environ.get(DEPLOY_UNIT_ENV, "")
        if args.internal_worker:
            if not current_cgroup_has_unit(unit):
                fail("internal deployment worker is not running in its assigned transient systemd unit")
        else:
            return launch_detached(args.release, args.approval, args.owner_request)
    elif args.internal_worker:
        fail("internal deployment worker requires a root transient systemd unit")
    if args.handoff_id:
        print(finish_handoff_worker(args.handoff_id, args.release, args.approval, args.owner_request))
    else:
        print(run_deployment(args.release, args.approval, args.owner_request))
    return 0


if __name__ == "__main__":
    script_directory = str(Path(__file__).resolve().parent)
    if script_directory not in sys.path:
        sys.path.insert(0, script_directory)
    try:
        raise SystemExit(main())
    except Exception as error:
        print(f"agent-bridge-deploy: {error}", file=sys.stderr)
        raise SystemExit(1)
