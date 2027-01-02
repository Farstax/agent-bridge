#!/usr/bin/env python3
"""Validate, converge and atomically activate immutable Agent Bridge releases."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pwd
import signal
import stat
import subprocess
import sys
import tempfile
from pathlib import Path


SHA = 40
HOST_COMPONENT_ID_CHARS = frozenset("abcdefghijklmnopqrstuvwxyz0123456789-")
DEFAULT_STT_ROOT = "/opt/agent-bridge/host-components/voice-stt"
RUNTIME_USER_CHARS = frozenset("abcdefghijklmnopqrstuvwxyz0123456789_-$")
_active_component_process: subprocess.Popen[str] | None = None


def fail(message: str) -> None:
    raise RuntimeError(message)


def production_mode() -> bool:
    return os.environ.get("AGENT_BRIDGE_RELEASE_ACTIVATE_TEST") != "1"


def validate_commit(commit: str) -> None:
    if len(commit) != SHA or any(char not in "0123456789abcdef" for char in commit):
        fail("expected commit must be a full lowercase 40-character SHA")


def validate_release_root(path: Path) -> Path:
    if path.anchor != "/" or ".." in path.parts or path == Path("/"):
        fail("release root must be a canonical absolute directory")
    production = production_mode()
    trusted_uids = {0} if production else {0, os.getuid()}
    # Keep the same root-to-leaf ancestry contract as release-stage.py.
    # These privileged helpers are independently pinned and deployed;
    # activation is read-only here and must never repair the layout.
    for component in (*reversed(path.parents), path):
        metadata = component.lstat()
        if not stat.S_ISDIR(metadata.st_mode):
            fail(f"release root ancestry must be regular directories, not symlinks: {component}")
        fixture_sticky = (
            not production and component != path and metadata.st_uid == 0
            and metadata.st_mode & stat.S_ISVTX
        )
        if metadata.st_uid not in trusted_uids or (metadata.st_mode & 0o022 and not fixture_sticky):
            fail(f"release root ancestry must be trusted and not group/world writable: {component}")
    return path


def _regular(path: Path) -> bool:
    return path.is_file() and not path.is_symlink()


def _sha256_file(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def _load_manifest(release: Path) -> dict:
    manifest_path = release / "manifest.json"
    if manifest_path.is_symlink() or not manifest_path.is_file():
        fail("target release is missing a regular manifest.json")
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        fail(f"invalid target release manifest: {error}")
    if not isinstance(manifest, dict):
        fail("target release manifest must be an object")
    return manifest


def _manifest_files(release: Path, manifest: dict) -> dict[str, dict]:
    entries = manifest.get("files")
    if not isinstance(entries, list):
        fail("strict release manifest must contain files")
    expected: dict[str, dict] = {}
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("path"), str):
            fail("release manifest contains an invalid file entry")
        relative = entry["path"]
        candidate = (release / relative).resolve()
        if Path(relative).is_absolute() or (candidate != release and release not in candidate.parents):
            fail(f"release manifest contains an unsafe path: {relative}")
        if relative in expected:
            fail(f"release manifest contains a duplicate path: {relative}")
        expected[relative] = entry
    actual: dict[str, Path] = {}
    for current, directories, files in os.walk(release, followlinks=False):
        for name in files:
            path = Path(current) / name
            if path == release / "manifest.json":
                continue
            actual[str(path.relative_to(release))] = path
        for name in directories:
            path = Path(current) / name
            if path.is_symlink():
                actual[str(path.relative_to(release))] = path
    if set(actual) != set(expected):
        fail("release manifest paths do not match the archived filesystem")
    package_lock = expected.get("package-lock.json")
    if package_lock and manifest.get("package_lock_sha256") != package_lock.get("sha256"):
        fail("release manifest package-lock hash does not match its file entry")
    for relative, path in actual.items():
        entry = expected[relative]
        kind = "symlink" if path.is_symlink() else "file" if path.is_file() else "directory" if path.is_dir() else "other"
        if entry.get("type", "file") != kind:
            fail(f"release manifest type mismatch: {relative}")
        if kind == "file":
            if entry.get("sha256") != _sha256_file(path):
                fail(f"release manifest hash mismatch: {relative}")
            if entry.get("size") != path.stat().st_size:
                fail(f"release manifest size mismatch: {relative}")
        if kind == "symlink" and entry.get("target") != os.readlink(path):
            fail(f"release manifest symlink mismatch: {relative}")
    return expected


def _host_components(release: Path, manifest: dict, manifest_files: dict[str, dict] | None = None) -> list[dict[str, str | int]]:
    value = manifest.get("host_components")
    if value is None:
        return []
    if not isinstance(value, list):
        fail("release manifest host_components must be an array")
    seen: set[str] = set()
    components: list[dict[str, str]] = []
    for entry in value:
        if not isinstance(entry, dict):
            fail("release manifest contains an invalid host component")
        component_id = entry.get("id")
        installer = entry.get("installer")
        if (
            not isinstance(component_id, str)
            or not component_id
            or component_id[0] == "-"
            or any(char not in HOST_COMPONENT_ID_CHARS for char in component_id)
        ):
            fail("release manifest contains an invalid host component id")
        if component_id in seen:
            fail(f"release manifest contains duplicate host component: {component_id}")
        seen.add(component_id)
        if not isinstance(installer, str) or not installer:
            fail(f"host component {component_id} is missing installer")
        installer_path = Path(installer)
        candidate = (release / installer_path).resolve()
        if installer_path.is_absolute() or candidate == release or release not in candidate.parents:
            fail(f"host component {component_id} has unsafe installer path")
        if not _regular(release / installer_path):
            fail(f"host component {component_id} installer is missing or not regular: {installer}")
        if manifest_files is not None:
            file_entry = manifest_files.get(installer)
            if not file_entry or file_entry.get("type", "file") != "file":
                fail(f"host component {component_id} installer is not manifest-bound: {installer}")
        phase_protocol = entry.get("phase_protocol")
        components.append({"id": component_id, "installer": installer, "phase_protocol": phase_protocol if phase_protocol == 1 else 0})
    return components


def validate_release(release: Path, expected_commit: str, strict: bool = False) -> None:
    if release.is_symlink() or not release.is_dir():
        fail("target release must be an immutable regular directory")
    manifest = _load_manifest(release)
    if manifest.get("schema_version") != 1 or manifest.get("commit") != expected_commit:
        fail("target release manifest identity does not match expected commit")
    manifest_files = _manifest_files(release, manifest) if strict else None
    _host_components(release, manifest, manifest_files)
    if strict:
        required = ("scripts/rollout-db.ts", "scripts/rollout-db-impl.ts")
        if any(not _regular(release / path) for path in required):
            fail("release runtime contract is missing a required regular helper")
        strategy = manifest.get("build_strategy", "source-tsx")
        if strategy == "source-tsx":
            for path in ("tsconfig.json", "node_modules/tsx/dist/cli.mjs", "src/index.ts", "src/index-interactive.ts", "src/index-discord-interactive.ts"):
                if not _regular(release / path):
                    fail(f"source-tsx runtime contract requires regular file: {path}")

    for current, directories, files in os.walk(release, followlinks=False):
        for name in directories + files:
            path = Path(current) / name
            if path.is_symlink():
                target = os.readlink(path)
                resolved = (path.parent / target).resolve()
                if os.path.isabs(target) or (resolved != release and release not in resolved.parents):
                    fail(f"target release contains an escaping symlink: {path}")
                continue
            if path.stat().st_mode & 0o222:
                fail(f"target release is writable: {path}")
    if release.stat().st_mode & 0o222:
        fail("target release directory is writable")


def _parse_component_status(stdout: str, component_id: str) -> str:
    marker = "host_component_status="
    statuses = [line.strip()[len(marker):] for line in stdout.splitlines() if line.strip().startswith(marker)]
    if len(statuses) != 1 or statuses[0] not in {"no_op", "converged"}:
        fail(f"host component {component_id} installer returned invalid convergence status")
    return statuses[0]


def _parse_component_health(stdout: str, component_id: str) -> None:
    marker = "host_component_health="
    statuses = [line.strip()[len(marker):] for line in stdout.splitlines() if line.strip().startswith(marker)]
    if statuses != ["healthy"]:
        fail(f"host component {component_id} installer returned invalid health status")


def _root_component_environment(environment: dict[str, str]) -> dict[str, str]:
    component_environment = environment.copy()
    component_environment["PATH"] = "/usr/sbin:/usr/bin:/sbin:/bin"
    for key in ("NODE_BIN", "NODE_OPTIONS", "NODE_PATH", "BASH_ENV", "ENV",
                "LD_PRELOAD", "LD_LIBRARY_PATH", "PYTHONPATH", "PYTHONHOME"):
        component_environment.pop(key, None)
    return component_environment


def _cursor_component_environment(environment: dict[str, str], runtime_user: str) -> dict[str, str]:
    try:
        account = pwd.getpwnam(runtime_user)
    except KeyError:
        fail("Cursor ACP runtime user does not exist")
    if account.pw_uid == 0 or not os.path.isabs(account.pw_dir):
        fail("Cursor ACP requires a non-root runtime user and home")
    component_environment = _root_component_environment(environment)
    component_environment["AGENT_BRIDGE_CURSOR_ACP_USER"] = runtime_user
    component_environment["HOME"] = account.pw_dir
    # Old retained Cursor installers use the node command from PATH. Keep
    # the configured runtime Node available only in this runuser child.
    component_environment["PATH"] = "/usr/local/bin:" + component_environment["PATH"]
    node_bin = environment.get("NODE_BIN", "")
    if os.path.isabs(node_bin):
        component_environment["NODE_BIN"] = node_bin
        if Path(node_bin).name == "node":
            component_environment["PATH"] = str(Path(node_bin).parent) + ":" + component_environment["PATH"]
    return component_environment


def _runtime_user() -> str:
    """Read the rollout user or, for active convergence, the live bot owner."""
    runtime_user = os.environ.get("AGENT_BRIDGE_RUNTIME_USER", "").strip()
    if not runtime_user:
        try:
            completed = subprocess.run(
                ["/usr/bin/systemctl", "show", "agent-bridge-bot.service", "--property=User", "--value"],
                check=True,
                capture_output=True,
                text=True,
                timeout=15,
            )
        except (OSError, subprocess.SubprocessError):
            fail("Cursor ACP runtime user is unavailable")
        runtime_user = completed.stdout.strip()
    if not runtime_user or any(character not in RUNTIME_USER_CHARS for character in runtime_user):
        fail("Cursor ACP runtime user is unavailable")
    return runtime_user


def converge_release_host_components(release: Path) -> dict:
    """Converge the components explicitly declared by one immutable release."""
    manifest = _load_manifest(release)
    components = _host_components(release, manifest)
    results: list[dict[str, str]] = []
    if not production_mode():
        return {"status": "no_op", "components": [{"id": entry["id"], "status": "no_op"} for entry in components]}
    component_environment = os.environ.copy()
    component_environment["AGENT_BRIDGE_STT_ROOT"] = DEFAULT_STT_ROOT
    runtime_user = _runtime_user() if any(component["id"] == "cursor-acp" for component in components) else ""
    for component in components:
        installer_environment = _root_component_environment(component_environment)
        if component["id"] == "cursor-acp":
            installer_environment = _cursor_component_environment(component_environment, runtime_user)
        installer = release / component["installer"]
        try:
            command = ["/bin/bash", str(installer)]
            if component["id"] == "cursor-acp":
                command = ["/usr/sbin/runuser", "--preserve-environment", "--user", runtime_user, "--", *command]
            completed = subprocess.run(
                command,
                check=True,
                capture_output=True,
                text=True,
                timeout=900,
                env=installer_environment,
            )
        except subprocess.TimeoutExpired as error:
            fail(f"host component {component['id']} convergence timed out after {error.timeout}s")
        except subprocess.CalledProcessError as error:
            # An active phased release can have an obsolete converge/prepare
            # check (such as an old OS package pin); verify and publish its
            # already-installed payload through its own commit phase before
            # failing closed.
            status = None
            if component["phase_protocol"] == 1:
                commit_env = installer_environment.copy()
                commit_env["AGENT_BRIDGE_HOST_COMPONENT_PHASE"] = "commit"
                try:
                    committed = subprocess.run(
                        command,
                        check=True,
                        capture_output=True,
                        text=True,
                        timeout=120,
                        env=commit_env,
                    )
                    status = _parse_component_status(committed.stdout, component["id"])
                except (subprocess.TimeoutExpired, subprocess.CalledProcessError, RuntimeError):
                    pass
            if status is None:
                stderr = (error.stderr or "").strip()
                detail = f": {stderr}" if stderr else ""
                fail(f"host component {component['id']} convergence failed with exit {error.returncode}{detail}")
        else:
            status = _parse_component_status(completed.stdout, component["id"])
        results.append({"id": component["id"], "status": status})
    aggregate = "converged" if any(entry["status"] == "converged" for entry in results) else "no_op"
    return {"status": aggregate, "components": results}


def read_prepared_component_receipt(receipt: Path, expected_commit: str, component_ids: list[str]) -> dict | None:
    if not receipt.exists() and not receipt.is_symlink():
        return None
    if receipt.is_symlink() or not receipt.is_file():
        fail("host-component preparation receipt is unsafe")
    try:
        value = json.loads(receipt.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        fail(f"invalid host-component preparation receipt: {error}")
    if (not isinstance(value, dict) or value.get("commit") != expected_commit
            or value.get("components") != component_ids):
        fail("host-component preparation receipt identity mismatch")
    return value


def require_prepared_host_components(release_root: Path, expected_commit: str) -> list[str]:
    # Managed rollback is only allowed with a previously prepared phased
    # cohort. This is read-only; never repair or publish its active links here.
    manifest = _load_manifest(release_root / expected_commit)
    if "host_components" not in manifest:
        fail("host-component declaration unavailable")
    components = _host_components(release_root / expected_commit, manifest)
    if any(component["phase_protocol"] != 1 for component in components):
        fail("release does not declare phased host-component preparation support")
    component_ids = [entry["id"] for entry in components]
    state_root = release_root / ".host-components-prepared"
    directory = state_root.lstat()
    receipt = state_root / f"{expected_commit}.json"
    info = receipt.lstat()
    if (not stat.S_ISDIR(directory.st_mode) or directory.st_uid != os.geteuid() or directory.st_mode & 0o077
            or not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
            or stat.S_IMODE(info.st_mode) != 0o400):
        fail("unsafe phased host-component preparation receipt")
    value = read_prepared_component_receipt(receipt, expected_commit, component_ids)
    if not value or type(value.get("schema_version")) is not int or value["schema_version"] != 1:
        fail("phased host-component preparation receipt unavailable")
    return component_ids


def prepare_release_host_components(
    release_root: Path, release: Path, expected_commit: str, current: Path | None = None
) -> dict:
    """Do all expensive component work while the old service is still live.

    The immutable release itself is never used as mutable state.  A
    root-owned, commit-addressed receipt beside the release pointer makes the
    subsequent activation a fail-closed pointer/publication operation.
    """
    validate_release(release, expected_commit, strict=production_mode())
    components = _host_components(release, _load_manifest(release))
    if any(component["phase_protocol"] != 1 for component in components):
        fail("release does not declare phased host-component preparation support")
    state_root = release_root / ".host-components-prepared"
    receipt = state_root / f"{expected_commit}.json"
    read_prepared_component_receipt(receipt, expected_commit, [entry["id"] for entry in components])
    # Receipt identity alone never proves payload durability. Re-run the
    # phase-aware prepare validation before allowing containment; a valid
    # installer returns no-op without downloading, while a missing or
    # corrupt payload is repaired here while services still run.
    if not production_mode():
        return {"status": "prepared", "components": [entry["id"] for entry in components]}
    is_active_rollback = (
        current is not None
        and current.parent == release_root
        and current.name == "current"
        and current_target(current, release_root) == expected_commit
    )
    state_root.mkdir(mode=0o700, exist_ok=True)
    if state_root.is_symlink() or not state_root.is_dir():
        fail("host-component preparation state root is unsafe")
    environment = os.environ.copy()
    environment["AGENT_BRIDGE_STT_ROOT"] = DEFAULT_STT_ROOT
    environment["AGENT_BRIDGE_HOST_COMPONENT_PHASE"] = "prepare"
    runtime_user = _runtime_user() if any(component["id"] == "cursor-acp" for component in components) else ""
    results: list[str] = []
    for component in components:
        component_env = _root_component_environment(environment)
        if component["id"] == "cursor-acp":
            component_env = _cursor_component_environment(environment, runtime_user)
        command = ["/bin/bash", str(release / component["installer"])]
        if component["id"] == "cursor-acp":
            command = ["/usr/sbin/runuser", "--preserve-environment", "--user", runtime_user, "--", *command]
        try:
            completed = subprocess.run(command, check=True,
                capture_output=True, text=True, timeout=900, env=component_env)
        except subprocess.TimeoutExpired as error:
            fail(f"host component {component['id']} preparation timed out after {error.timeout}s")
        except subprocess.CalledProcessError as error:
            # A rollback release can have an obsolete prepare or verify check
            # (such as an old OS package pin) even when its installed payload
            # is valid. Trust only its own verifier, or for the currently
            # active release its own non-downloading commit phase.
            recovered = False
            verify_env = component_env.copy()
            verify_env["AGENT_BRIDGE_HOST_COMPONENT_PHASE"] = "verify"
            try:
                verified = subprocess.run(command, check=True,
                    capture_output=True, text=True, timeout=900, env=verify_env)
                _parse_component_health(verified.stdout, component["id"])
                recovered = True
            except (subprocess.TimeoutExpired, subprocess.CalledProcessError, RuntimeError):
                pass
            if not recovered and is_active_rollback:
                commit_env = component_env.copy()
                commit_env["AGENT_BRIDGE_HOST_COMPONENT_PHASE"] = "commit"
                try:
                    committed = subprocess.run(command, check=True,
                        capture_output=True, text=True, timeout=120, env=commit_env)
                    _parse_component_status(committed.stdout, component["id"])
                    recovered = True
                except (subprocess.TimeoutExpired, subprocess.CalledProcessError, RuntimeError):
                    pass
            if not recovered:
                fail(f"host component {component['id']} preparation failed: {(error.stderr or '').strip()}")
        else:
            _parse_component_status(completed.stdout, component["id"])
        results.append(component["id"])
    temporary = receipt.with_suffix(".tmp")
    temporary.write_text(json.dumps({"schema_version": 1, "commit": expected_commit, "components": results}, sort_keys=True) + "\n", encoding="utf-8")
    os.chmod(temporary, 0o400)
    if production_mode(): os.chown(temporary, 0, 0)
    with temporary.open("rb") as handle:
        os.fsync(handle.fileno())
    os.replace(temporary, receipt)
    for directory in (state_root, release_root):
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try: os.fsync(fd)
        finally: os.close(fd)
    return {"status": "prepared", "components": results}


def current_target(current: Path, release_root: Path) -> str | None:
    if not current.exists() and not current.is_symlink():
        return None
    if not current.is_symlink():
        fail("current pointer must be a symlink or absent")
    target = os.readlink(current)
    if os.path.isabs(target) or Path(target).name != target:
        fail("current pointer target must be a relative release name")
    previous = release_root / target
    if target == "current" or previous.is_symlink() or not previous.is_dir():
        fail("current pointer does not resolve to a release directory")
    return target


def converge_active_release_host_components(release_root: Path, current: Path) -> dict:
    release_root = validate_release_root(release_root)
    if current.parent != release_root or current.name != "current":
        fail("current pointer must be release-root/current")
    target = current_target(current, release_root)
    if target is None:
        fail("current release pointer is absent")
    validate_commit(target)
    release = release_root / target
    validate_release(release, target, strict=True)
    result = converge_release_host_components(release)
    return {"schema_version": 1, "release": target, **result}


def check_active_release_host_components(release_root: Path, current: Path) -> dict:
    """Read-only verification for every component declared by the active release.

    The release is validated before any component runs.  Each declared installer
    owns its identity and health verification and must explicitly support the
    verify phase.  This path never calls convergence or preparation.
    """
    try:
        release_root = validate_release_root(release_root)
        if current.parent != release_root or current.name != "current":
            fail("current pointer must be release-root/current")
        target = current_target(current, release_root)
        if target is None:
            fail("current release pointer is absent")
        validate_commit(target)
        release = release_root / target
        validate_release(release, target, strict=True)
        manifest = _load_manifest(release)
        if "host_components" not in manifest:
            return {"schema_version": 1, "release": target, "declared": False, "status": "unverifiable", "components": []}
        components = _host_components(release, manifest)
    except Exception:
        return {"schema_version": 1, "declared": False, "status": "unverifiable", "components": []}

    environment = os.environ.copy()
    environment["AGENT_BRIDGE_STT_ROOT"] = DEFAULT_STT_ROOT
    environment["AGENT_BRIDGE_HOST_COMPONENT_PHASE"] = "verify"
    try:
        runtime_user = _runtime_user() if any(component["id"] == "cursor-acp" for component in components) else ""
    except Exception:
        return {"schema_version": 1, "release": target, "declared": True, "status": "unverifiable", "components": [
            {"id": component["id"], "status": "unverifiable"} for component in components
        ]}

    def terminate_active_verifier(_signum: int, _frame: object) -> None:
        if _active_component_process:
            try:
                os.killpg(_active_component_process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        raise SystemExit(128 + _signum)

    previous_term = signal.signal(signal.SIGTERM, terminate_active_verifier)
    previous_int = signal.signal(signal.SIGINT, terminate_active_verifier)
    results: list[dict[str, str]] = []
    try:
      for component in components:
        component_env = _root_component_environment(environment)
        command = ["/bin/bash", str(release / component["installer"])]
        if component["id"] == "cursor-acp":
            try:
                component_env = _cursor_component_environment(environment, runtime_user)
            except Exception:
                results.append({"id": component["id"], "status": "unverifiable"})
                continue
            command = ["/usr/sbin/runuser", "--preserve-environment", "--user", runtime_user, "--", *command]
        try:
            global _active_component_process
            blocked = {signal.SIGTERM, signal.SIGINT}
            previous_mask = signal.pthread_sigmask(signal.SIG_BLOCK, blocked)
            try:
                process = subprocess.Popen(
                    command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                    env=component_env, start_new_session=True,
                )
                _active_component_process = process
            finally:
                signal.pthread_sigmask(signal.SIG_SETMASK, previous_mask)
            try:
                stdout, _stderr = process.communicate(timeout=60)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.communicate()
                raise
            if process.returncode:
                raise subprocess.CalledProcessError(process.returncode, command)
            _parse_component_health(stdout, component["id"])
        except subprocess.CalledProcessError:
            results.append({"id": component["id"], "status": "unhealthy"})
            continue
        except subprocess.TimeoutExpired:
            results.append({"id": component["id"], "status": "unverifiable"})
            continue
        except Exception:
            results.append({"id": component["id"], "status": "unverifiable"})
            continue
        results.append({"id": component["id"], "status": "healthy"})
    finally:
        _active_component_process = None
        signal.signal(signal.SIGTERM, previous_term)
        signal.signal(signal.SIGINT, previous_int)

    # A pointer switch between validation and the final decision makes the
    # answer unsafe to consume, even when every individual check passed.
    try:
        if current_target(current, release_root) != target:
                return {"schema_version": 1, "release": target, "declared": True, "status": "unverifiable", "components": results}
    except Exception:
            return {"schema_version": 1, "release": target, "declared": True, "status": "unverifiable", "components": results}
    status = "unverifiable" if any(entry["status"] == "unverifiable" for entry in results) else (
        "unhealthy" if any(entry["status"] == "unhealthy" for entry in results) else "healthy"
    )
    return {"schema_version": 1, "release": target, "declared": True, "status": status, "components": results}


def commit_prepared_host_components(release_root: Path, release: Path, expected_commit: str) -> None:
    """Commit an already validated prepared cohort, without a pointer change."""
    receipt = release_root / ".host-components-prepared" / f"{expected_commit}.json"
    if production_mode() and (not receipt.is_file() or receipt.is_symlink()):
        fail("target host components were not prepared before containment")
    # Installers receive commit mode only after their immutable preparation
    # receipt exists.  They may publish links/state, but must not download,
    # extract, install packages, or replace component payloads in this mode.
    environment = os.environ.copy()
    environment["AGENT_BRIDGE_STT_ROOT"] = DEFAULT_STT_ROOT
    environment["AGENT_BRIDGE_HOST_COMPONENT_PHASE"] = "commit"
    components = _host_components(release, _load_manifest(release))
    runtime_user = _runtime_user() if any(component["id"] == "cursor-acp" for component in components) else ""
    for component in components:
        if not production_mode():
            continue
        component_env = _root_component_environment(environment)
        if component["id"] == "cursor-acp":
            component_env = _cursor_component_environment(environment, runtime_user)
        command = ["/bin/bash", str(release / component["installer"])]
        if component["id"] == "cursor-acp":
            command = ["/usr/sbin/runuser", "--preserve-environment", "--user", runtime_user, "--", *command]
        completed = subprocess.run(command, check=True,
            capture_output=True, text=True, timeout=120, env=component_env)
        _parse_component_status(completed.stdout, component["id"])


def activate(release_root: Path, current: Path, expected_commit: str) -> str:
    validate_commit(expected_commit)
    release_root = validate_release_root(release_root)
    if current.parent != release_root or current.name != "current":
        fail("current pointer must be release-root/current")
    release = release_root / expected_commit
    validate_release(release, expected_commit, strict=production_mode())
    previous = current_target(current, release_root)
    if previous == expected_commit:
        fail("same target pointer is a no-op activation; refusing POINTER_SWITCHED")
    commit_prepared_host_components(release_root, release, expected_commit)

    descriptor, temporary_name = tempfile.mkstemp(prefix=".current-", dir=release_root)
    os.close(descriptor)
    temporary = Path(temporary_name)
    temporary.unlink()
    try:
        os.symlink(expected_commit, temporary)
        directory_fd = os.open(release_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.replace(temporary, current)
            # Atomic replacement alone does not make the new name durable.
            # A failed sync may leave current changed; the caller must recover.
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        if temporary.is_symlink() or temporary.exists():
            temporary.unlink()
    if previous:
        return f"activated {expected_commit} (previous {previous})"
    return f"activated {expected_commit} (previous none)"


def require_legacy_active_convergence(parent: Path = Path("/etc/agent-bridge"), uid: int = 0) -> None:
    # The managed root transaction is the only owner of component mutation
    # once its canonical receipt directory exists. Do not interpret phase
    # contents, follow dangling aliases, or grant an FD-based bypass.
    def trusted_directory(path: Path) -> None:
        info=path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid!=uid or info.st_mode & 0o022:
            fail("unsafe managed rollout receipt parent")
    trusted_directory(parent.parent)
    try:
        trusted_directory(parent)
    except FileNotFoundError:
        return
    try:
        (parent/"rollout-transaction").lstat()
    except FileNotFoundError:
        return
    fail("managed rollout owner requires component convergence through the transaction owner")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--release-root", type=Path, required=True)
    parser.add_argument("--current", type=Path, required=True)
    parser.add_argument("--expected-commit")
    parser.add_argument("--validate-only", action="store_true")
    parser.add_argument("--converge-active-host-components", action="store_true")
    parser.add_argument("--check-active-host-components", action="store_true")
    parser.add_argument("--prepare-host-components", action="store_true")
    args = parser.parse_args()
    if os.geteuid() != 0 and production_mode():
        fail("release activation must run as root")
    if args.converge_active_host_components:
        if args.expected_commit or args.validate_only:
            fail("active host-component convergence does not accept activation arguments")
        if os.geteuid() == 0 or production_mode():
            require_legacy_active_convergence()
        print(json.dumps(converge_active_release_host_components(args.release_root, args.current), sort_keys=True))
        return 0
    if args.check_active_host_components:
        if args.expected_commit or args.validate_only or args.prepare_host_components:
            fail("active host-component health check does not accept activation arguments")
        print(json.dumps(check_active_release_host_components(args.release_root, args.current), sort_keys=True))
        return 0
    if not args.expected_commit:
        fail("--expected-commit is required for validation or activation")
    if args.prepare_host_components:
        validate_release_root(args.release_root)
        print(json.dumps(prepare_release_host_components(args.release_root, args.release_root / args.expected_commit, args.expected_commit, args.current), sort_keys=True))
    elif args.validate_only:
        validate_release_root(args.release_root)
        validate_release(args.release_root / args.expected_commit, args.expected_commit, strict=True)
        print(f"validated {args.expected_commit}")
    else:
        print(activate(args.release_root, args.current, args.expected_commit))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(f"release-activate: {error}", file=sys.stderr)
        raise SystemExit(1)
