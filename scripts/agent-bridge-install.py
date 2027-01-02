#!/usr/bin/env python3
"""One-time exact-release installer for a fresh Agent Bridge host."""

from __future__ import annotations

import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import importlib.util
import json
import os
import pwd
import re
import shutil
import stat
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path
from typing import Mapping, Sequence

SHA = re.compile(r"^[0-9a-f]{40}$")
TOKEN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$")
USERNAME = re.compile(r"^[a-z_][a-z0-9_-]*[$]?$")

DEFAULT_RELEASE_ROOT = Path("/opt/agent-bridge/releases")
DEFAULT_STATE_ROOT = Path("/var/lib/agent-bridge")
DEFAULT_BACKUP_DIR = Path("/var/backups/agent-bridge")
DEFAULT_LOG_DIR = Path("/var/lib/agent-bridge-rollouts")
DEFAULTS_DIR = Path("/etc/default")
SYSTEMD_DIR = Path("/etc/systemd/system")
TRUSTED_COMPONENT_PATH = "/usr/sbin:/usr/bin:/sbin:/bin"
COMPONENT_ENV_ALLOWLIST = (
    "AGENT_BRIDGE_STT_ROOT",
    "AGENT_BRIDGE_SHARED_ENV_FILE",
    "AGENT_BRIDGE_AGY_ACP_ROOT",
    "AGENT_BRIDGE_AGY_ACP_LINK",
    "AGENT_BRIDGE_AGY_HARNESS_LINK",
)
ROLLOUT_CONFIG = Path("/etc/agent-bridge/rollout.conf")
DEPLOY_LOCK = Path("/run/lock/agent-bridge-deploy.lock")
ROLLOUT_LOCK = Path("/run/lock/agent-bridge-rollout.lock")
CLEANUP_SERVICE = "agent-bridge-tmp-cleanup.service"
CLEANUP_TIMER = "agent-bridge-tmp-cleanup.timer"
DEFAULT_AGENT_BRIDGE_SKILLS = (
    "red-green-refactor-tdd",
    "requirements-to-acceptance",
    "release-readiness-review",
    "systematic-debugging",
    "delivery-directives",
    "git-sandbox",
    "cli-auth-telegram",
    "autonomous-work",
    "scheduled-routines",
    "sensors",
    "engineering-retro",
    "workstream-delegation",
)

# unit, defaults file, enabling token(s), persistent database directory
SERVICES: tuple[tuple[str, str, tuple[str, ...], str], ...] = (
    ("agent-bridge-interactive.service", "agent-bridge-interactive", ("TELEGRAM_BOT_TOKEN_INTERACTIVE",), "interactive"),
    ("agent-bridge-discord-interactive.service", "agent-bridge-discord-interactive", ("DISCORD_BOT_TOKEN",), "discord-interactive"),
    ("agent-bridge-slack-interactive.service", "agent-bridge-slack-interactive", ("SLACK_BOT_TOKEN_FILE",), "slack-interactive"),
)

# Provenance roles are intentionally independent of service database paths:
# the three single-CLI bridges share the same database shape but retain
# separate persistent state.
DATABASE_ROLES = {
    "interactive": "interactive",
    "discord-interactive": "interactive",
    "slack-interactive": "interactive",
}

# release path, installed path, rollout identity key
HELPERS: tuple[tuple[str, Path, str], ...] = (
    ("scripts/agent-bridge-deploy.py", Path("/usr/local/sbin/agent-bridge-deploy"), "deployer"),
    ("scripts/rollout-agent-bridge.sh", Path("/usr/local/sbin/rollout-agent-bridge"), "rollout"),
    ("scripts/rollout-sentinel-clear.sh", Path("/usr/local/sbin/rollout-sentinel-clear"), "sentinel_clear"),
    ("scripts/release-stage.py", Path("/usr/local/libexec/agent-bridge-release-stage"), "stage"),
    ("scripts/release-activate.py", Path("/usr/local/libexec/agent-bridge-release-activate"), "activate"),
    ("scripts/rollout-restore.py", Path("/usr/local/libexec/agent-bridge-rollout-restore"), "restore"),
    ("scripts/rollout-authorization.py", Path("/usr/local/libexec/agent-bridge-rollout-authorization.py"), "authorization"),
    ("scripts/rollout-acceptance.py", Path("/usr/local/libexec/agent-bridge-rollout-acceptance.py"), "acceptance"),
)

NATIVE_ACTOR_KEYS = (
    "TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_ALLOWED_USER_ID",
    "DISCORD_ALLOWED_USER_IDS", "SLACK_ALLOWED_USER_IDS",
)

SHARED_KEYS = (
    "BRIDGE_EXECUTION_MODE", "BRIDGE_BUSY_MESSAGE_MODE", "BRIDGE_ASYNC_ENABLED",
    "POLL_INTERVAL_MS", "FETCH_TIMEOUT_MS", "AGENT_BRIDGE_INSTALLATION_ID",
    "AGENT_BRIDGE_SOUL_PATH", "AGENT_BRIDGE_SOUL_MODE",
    "AGENT_BRIDGE_AUTONOMY_DIR", "AGENT_BRIDGE_AUTONOMY_DB_PATH",
    "AGENT_BRIDGE_AUTONOMY_MAX_CYCLES",
    "AGENT_BRIDGE_AUTONOMY_REQUIRE_EPISODE_APPROVAL",
    "AGENT_BRIDGE_AUTONOMY_MAX_EPISODES_PER_DAY",
    "AGENT_BRIDGE_SENSOR_CONFIG",
    "AGENT_BRIDGE_MAX_CONCURRENT_EXECUTIONS",
    "CODEX_ACP_COMMAND", "CODEX_ACP_ARGS", "CLAUDE_ACP_COMMAND", "CLAUDE_ACP_ARGS",
    "GROK_ACP_COMMAND", "GROK_ACP_ARGS",
    "AGY_ACP_COMMAND", "AGY_ACP_ARGS",
    "CURSOR_ACP_COMMAND", "CURSOR_ACP_ARGS", "OPENCODE_ACP_COMMAND",
)

SERVICE_KEYS = (
    "TELEGRAM_BOT_TOKEN_INTERACTIVE",
    "DISCORD_BOT_TOKEN", "DISCORD_APPLICATION_ID",
    "DISCORD_GUILD_ID",
    "SLACK_BOT_TOKEN_FILE", "SLACK_APP_TOKEN_FILE", "SLACK_STATUS_FILE",
    "GITHUB_USERNAME",
    "GITHUB_TOKEN_FILE",
    "INTERACTIVE_DEFAULT_CLI", "INTERACTIVE_CLI_CHAIN", "BRIDGE_COMPACTION_CHAIN",
    "BRIDGE_COMPACTION_MAX_ATTEMPTS", "BRIDGE_COMPACTION_REPAIR_ATTEMPTS",
    "CODEX_MODEL_PREFERENCE", "CODEX_EFFORT", "CODEX_PROJECT_DIR",
    "CODEX_ACP_COMMAND", "CODEX_ACP_ARGS", "CLAUDE_ACP_COMMAND", "CLAUDE_ACP_ARGS",
    "AGY_ACP_COMMAND", "AGY_ACP_ARGS",
    "ANTIGRAVITY_MODEL_PREFERENCE", "ANTIGRAVITY_EFFORT",
    "ANTIGRAVITY_PROJECT_DIR", "CLAUDE_ACP_COMMAND", "CLAUDE_ACP_ARGS", "CLAUDE_MODEL_PREFERENCE",
    "CLAUDE_EFFORT", "CLAUDE_PROJECT_DIR", "GROK_ACP_COMMAND", "GROK_ACP_ARGS",
    "GROK_MODEL_PREFERENCE", "GROK_EFFORT", "GROK_PROJECT_DIR",
    "CURSOR_ACP_COMMAND", "CURSOR_ACP_ARGS", "CURSOR_MODEL_PREFERENCE", "CURSOR_EFFORT", "CURSOR_PROJECT_DIR",
)


def fail(message: str) -> None:
    raise RuntimeError(message)


def digest(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def load_module(name: str, path: Path):
    # Helpers are loaded from the verified immutable release. Root ignores its
    # read-only modes, so never write __pycache__ into the release tree.
    sys.dont_write_bytecode = True
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        fail(f"unable to load helper: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


OUTWARD_SERVICE = ("agent-bridge-outward-capacity.service", "agent-bridge-outward-capacity", (), "interactive")


def selected_services(env: Mapping[str, str], outward_only: bool = False) -> list[tuple[str, str, tuple[str, ...], str]]:
    if outward_only:
        native_prefixes = ("TELEGRAM_", "DISCORD_", "SLACK_", "BRIDGE_TELEGRAM_", "BRIDGE_DISCORD_", "BRIDGE_SLACK_", "BRIDGE_RUN_INGRESS_")
        if any(key.startswith(native_prefixes) and value.strip() for key, value in env.items()):
            fail("outward-only installation cannot contain native messaging configuration")
        return [OUTWARD_SERVICE]
    if env.get("SLACK_BOT_TOKEN", "").strip() or env.get("SLACK_APP_TOKEN", "").strip():
        fail("Production Slack credentials must be supplied as private token files, not env tokens")
    slack_fields = ("SLACK_BOT_TOKEN_FILE", "SLACK_APP_TOKEN_FILE", "SLACK_ALLOWED_USER_IDS")
    if any(env.get(k, "").strip() for k in slack_fields) and not all(env.get(k, "").strip() for k in slack_fields):
        fail("Slack requires both token FILE paths and a nonempty user ID allowlist")
    selected = [service for service in SERVICES if any(env.get(key, "").strip() for key in service[2])]
    if not selected:
        fail("at least one Agent Bridge service token must be configured")
    if env.get("DISCORD_BOT_TOKEN", "").strip() and not env.get("DISCORD_APPLICATION_ID", "").strip():
        fail("DISCORD_APPLICATION_ID is required with DISCORD_BOT_TOKEN")
    return selected


def validate_slack_credentials(env: Mapping[str, str], account: pwd.struct_passwd, release_root: Path) -> None:
    """Preflight two external, runtime-readable private token files before changing host state."""
    if not env.get("SLACK_BOT_TOKEN_FILE", "").strip():
        return
    for key, prefix in (("SLACK_BOT_TOKEN_FILE", "xoxb-"), ("SLACK_APP_TOKEN_FILE", "xapp-")):
        raw = env[key]
        path = Path(raw)
        if not path.is_absolute() or os.path.normpath(raw) != raw or release_root in path.parents:
            fail(f"{key} must be a canonical absolute path outside the immutable release root")
        try:
            info = path.lstat()
        except OSError:
            fail(f"{key} is missing or unreadable")
        if not stat.S_ISREG(info.st_mode) or info.st_uid != account.pw_uid or info.st_mode & 0o077:
            fail(f"{key} must be an owner-only regular file owned by the runtime user")
        # Read prefix only, avoid exposing contents through argv, logs or permanent defaults.
        if not path.read_text(encoding="utf-8").strip().startswith(prefix):
            fail(f"{key} must contain the correct nonrotating Slack token type")
    user_ids = [v.strip() for v in env["SLACK_ALLOWED_USER_IDS"].split(",") if v.strip()]
    if not user_ids or any(re.fullmatch(r"[UW][A-Z0-9]{2,}", v) is None for v in user_ids):
        fail("SLACK_ALLOWED_USER_IDS must contain Slack member IDs (default deny)")



def database_path(state_root: Path, service: tuple[str, str, tuple[str, ...], str]) -> Path:
    return state_root / ("interactive" if service[3] in {"interactive", "discord-interactive", "slack-interactive"} else service[3]) / "bridge.sqlite"


def configured_autonomy_database(
    env: Mapping[str, str],
    state_root: Path,
    services: Sequence[tuple[str, str, tuple[str, ...], str]],
) -> Path | None:
    raw = env.get("AGENT_BRIDGE_AUTONOMY_DB_PATH", "")
    if not raw:
        return None
    if (
        not Path(raw).is_absolute()
        or any(char.isspace() for char in raw)
        or any(char in "\"'\\$" for char in raw)
        or os.path.normpath(raw) != raw
    ):
        fail("AGENT_BRIDGE_AUTONOMY_DB_PATH must be a canonical absolute path without shell metacharacters")
    if not any(service[0] == "agent-bridge-interactive.service" for service in services):
        fail("AGENT_BRIDGE_AUTONOMY_DB_PATH requires agent-bridge-interactive.service")
    path = Path(raw)
    if path.parent.parent != state_root:
        fail("AGENT_BRIDGE_AUTONOMY_DB_PATH must live in a direct child of the managed state root")
    primary_paths = {database_path(state_root, service) for service in services}
    if path in primary_paths:
        fail("AGENT_BRIDGE_AUTONOMY_DB_PATH must not duplicate a primary service database")
    return path


def require_fresh_database_targets(
    state_root: Path,
    services: Sequence[tuple[str, str, tuple[str, ...], str]],
    env: Mapping[str, str] | None = None,
) -> None:
    env = os.environ if env is None else env
    targets = [database_path(state_root, service) for service in services]
    autonomy_database = configured_autonomy_database(env, state_root, services)
    if autonomy_database is not None:
        targets.append(autonomy_database)
    occupied = [str(path) for path in targets if path.exists() or path.is_symlink()]
    if occupied:
        fail(f"persistent database targets already exist; refusing initial installation: {', '.join(occupied)}")


def bootstrap_databases(
    release: Path,
    node_bin: Path,
    account: pwd.struct_passwd,
    services: Sequence[tuple[str, str, tuple[str, ...], str]],
    databases: Sequence[Path],
    state_root: Path,
) -> None:
    """Bootstrap each selected database once, even when services share it."""
    service_roles = {database_path(state_root, service): DATABASE_ROLES[service[3]] for service in services}
    extras = [path for path in databases if path not in service_roles]
    if len(databases) != len(set(databases)) or set(service_roles) - set(databases) or len(extras) > 1:
        fail("selected service and database inventories do not match")
    tsx = release / "node_modules/tsx/dist/cli.mjs"
    bootstrap = release / "scripts/rollout-db.ts"
    if any(path.is_symlink() or not path.is_file() for path in (tsx, bootstrap)):
        fail("release is missing database bootstrap runtime")

    def bootstrap_database(database: Path, role: str) -> None:
        subprocess.run([
            "/usr/sbin/runuser", "--user", account.pw_name, "--", str(node_bin),
            str(tsx), str(bootstrap), "bootstrap", "--db", str(database), "--role", role,
            "--confirm-new-role", str(database),
        ], check=True, capture_output=True, text=True)

    for database, role in service_roles.items():
        bootstrap_database(database, role)
    if extras:
        if not any(service[0] == "agent-bridge-interactive.service" for service in services):
            fail("secondary autonomy database requires agent-bridge-interactive.service")
        bootstrap_database(extras[0], "interactive")


def install_shared_skills(
    release: Path,
    node_bin: Path,
    account: pwd.struct_passwd,
    env: Mapping[str, str],
) -> None:
    """Install and verify bundled skills in the runtime user's shared home."""
    configured = env.get("AGENT_BRIDGE_SKILLS", ",".join(DEFAULT_AGENT_BRIDGE_SKILLS)).strip()
    if configured.lower() in {"none", "skip"}:
        return
    skills = [name.strip() for name in configured.split(",") if name.strip()]
    if not skills:
        fail("AGENT_BRIDGE_SKILLS must name at least one skill, none, or skip")
    # Legacy installations may still explicitly include this retired bundled skill.
    skills = [name for name in skills if name != "advisor"]
    if "autonomous-work" not in skills:
        skills.append("autonomous-work")
    link_mode = env.get("AGENT_BRIDGE_SKILL_LINK_MODE", "symlink")
    if link_mode not in {"symlink", "copy"}:
        fail("AGENT_BRIDGE_SKILL_LINK_MODE must be symlink or copy")

    tsx = release / "node_modules/tsx/dist/cli.mjs"
    manager = release / "scripts/skill-manager.ts"
    if any(path.is_symlink() or not path.is_file() for path in (tsx, manager)):
        fail("release is missing shared skill manager runtime")
    command_prefix = [
        "/usr/sbin/runuser", "--user", account.pw_name, "--", "env",
        f"HOME={account.pw_dir}", f"SHARED_MEMORY_HOME={account.pw_dir}",
        str(node_bin), str(tsx), str(manager),
    ]
    for skill in skills:
        subprocess.run([
            *command_prefix, "install", skill, "--force", "--keep-user-owned", "--link-mode", link_mode,
        ], check=True, stdout=subprocess.PIPE, text=True)
    for skill in skills:
        subprocess.run([
            *command_prefix, "verify", skill, "--keep-user-owned",
        ], check=True, stdout=subprocess.PIPE, text=True)
    # Retired bundled skill: the ownership-aware uninstall refuses user-owned or
    # unregistered entries, which are intentionally left untouched.
    subprocess.run([*command_prefix, "uninstall", "advisor"], check=False, capture_output=True, text=True)


def remove_bootstrapped_databases(databases: Sequence[Path]) -> None:
    """Restore a retryable fresh-state boundary after bootstrap/start failure."""
    for database in databases:
        for path in (database, Path(f"{database}-wal"), Path(f"{database}-shm"), Path(f"{database}.provenance.json")):
            if path.is_symlink() or path.is_file():
                path.unlink()


def render_env(values: Mapping[str, str]) -> str:
    for key, value in values.items():
        if "\n" in value or "\r" in value:
            fail(f"environment value for {key} contains a newline")
    return "".join(f"{key}={values[key]}\n" for key in sorted(values))


def render_systemd_file(name: str, text: str, runtime_user: str) -> str:
    if "BRIDGE_USER" in text:
        return text.replace("BRIDGE_USER", runtime_user)
    if name.endswith(".timer"):
        return text
    fail(f"systemd unit has no BRIDGE_USER placeholder: {name}")


def render_rollout_config(
    release_root: Path,
    environment: str,
    runtime_user: str,
    node_bin: Path,
    units: Sequence[str],
    databases: Sequence[Path],
    helpers: Mapping[str, Path],
    backup_dir: Path = DEFAULT_BACKUP_DIR,
    log_dir: Path = DEFAULT_LOG_DIR,
) -> str:
    lines = [
        f"release_root={release_root}",
        f"current_pointer={release_root / 'current'}",
        f"rollout_helper_sha256={digest(helpers['rollout'])}",
        f"activation_helper_sha256={digest(helpers['activate'])}",
        f"authorization_validator_sha256={digest(helpers['authorization'])}",
        f"acceptance_validator_sha256={digest(helpers['acceptance'])}",
        f"release_stage_sha256={digest(helpers['stage'])}",
        f"rollout_restore_sha256={digest(helpers['restore'])}",
        f"environment={environment}",
        f"runtime_user={runtime_user}",
        f"node_bin={node_bin}",
        f"backup_dir={backup_dir}",
        f"log_dir={log_dir}",
    ]
    lines += [f"unit={unit}" for unit in units]
    lines += [f"database={database}" for database in databases]
    return "\n".join(lines) + "\n"


def safe_write(path: Path, content: str, mode: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, mode)
        os.chown(temporary, 0, 0)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def ensure_config_directory(path: Path, account: pwd.struct_passwd) -> None:
    path.mkdir(parents=True, exist_ok=True)
    if path.is_symlink() or not path.is_dir():
        fail(f"configuration directory must be a canonical directory: {path}")
    os.chown(path, 0, account.pw_gid)
    os.chmod(path, 0o750)


def install_file(source: Path, destination: Path, mode: int) -> None:
    if source.is_symlink() or not source.is_file():
        fail(f"release is missing required regular file: {source}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_name(f".{destination.name}.tmp-{os.getpid()}")
    try:
        shutil.copyfile(source, temporary, follow_symlinks=False)
        os.chmod(temporary, mode)
        os.chown(temporary, 0, 0)
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)


# Security floors per supported Node.js line (October 2026 security releases).
NODE_SECURITY_FLOORS = {24: (24, 22, 1), 26: (26, 12, 1)}


def node_version_admitted(version: str) -> bool:
    match = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)", version)
    if not match:
        return False
    parsed = tuple(int(part) for part in match.groups())
    floor = NODE_SECURITY_FLOORS.get(parsed[0])
    return floor is not None and parsed >= floor


def validate_host(runtime_user: str, node_bin: Path) -> pwd.struct_passwd:
    if not USERNAME.fullmatch(runtime_user) or runtime_user == "root":
        fail("runtime user must be an existing non-root account")
    try:
        account = pwd.getpwnam(runtime_user)
    except KeyError:
        fail(f"runtime user does not exist: {runtime_user}")
    if account.pw_uid == 0:
        fail("runtime user must be an existing non-root account")
    if not node_bin.is_absolute() or node_bin.is_symlink() or not node_bin.is_file() or not os.access(node_bin, os.X_OK):
        fail("node binary must be an absolute executable regular non-symlink file")
    sudo_check = subprocess.run(
        ["/usr/sbin/runuser", "--user", runtime_user, "--", "/usr/bin/sudo", "-k", "-n", "true"],
        check=False, capture_output=True, text=True, timeout=5,
    )
    if sudo_check.returncode != 0:
        fail(f"passwordless sudo verification failed for {runtime_user}")
    return account


def validate_runtime_temp_root(path: Path, account: pwd.struct_passwd) -> Path:
    """Require a root-controlled directory that the runtime account can traverse."""
    path = path.absolute()
    groups = {account.pw_gid, *os.getgrouplist(account.pw_name, account.pw_gid)}
    directories = [*reversed(path.parents), path]
    for directory in directories:
        try:
            metadata = directory.lstat()
        except OSError as error:
            fail(f"unable to inspect runtime temporary directory {directory}: {error}")
        if (
            stat.S_ISLNK(metadata.st_mode)
            or not stat.S_ISDIR(metadata.st_mode)
            or metadata.st_uid != 0
            or metadata.st_mode & 0o022
        ):
            fail(f"unsafe runtime temporary directory: {directory}")
        if account.pw_uid == metadata.st_uid:
            searchable = bool(metadata.st_mode & stat.S_IXUSR)
        elif metadata.st_gid in groups:
            searchable = bool(metadata.st_mode & stat.S_IXGRP)
        else:
            searchable = bool(metadata.st_mode & stat.S_IXOTH)
        if not searchable:
            fail(f"runtime user cannot traverse temporary directory: {directory}")
    return path


def component_installer_environment(
    node_dir: Path,
    runtime_user: str,
    source: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """Build a minimal environment for root-run host component scripts."""
    source = os.environ if source is None else source
    environment = {
        "HOME": "/root",
        "LANG": "C",
        "LC_ALL": "C",
        "PATH": TRUSTED_COMPONENT_PATH,
        "NODE_BIN": str(node_dir / "node"),
        "AGENT_BRIDGE_RUNTIME_USER": runtime_user,
    }
    for key in COMPONENT_ENV_ALLOWLIST:
        if source.get(key):
            environment[key] = source[key]
    return environment


@contextmanager
def component_environment_context(environment: Mapping[str, str]):
    """Temporarily isolate the release helper's subprocess environment."""
    previous = os.environ.copy()
    os.environ.clear()
    os.environ.update(environment)
    try:
        yield
    finally:
        os.environ.clear()
        os.environ.update(previous)


def copy_node_binary(source: Path, destination: Path) -> Path:
    """Snapshot the selected Node executable into a root-owned private directory."""
    source_fd = os.open(source, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0))
    try:
        before = os.fstat(source_fd)
        if not stat.S_ISREG(before.st_mode):
            fail("node binary must be a regular file")
        destination_fd = os.open(
            destination,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0),
            0o700,
        )
        try:
            with os.fdopen(source_fd, "rb", closefd=False) as input_stream, os.fdopen(destination_fd, "wb", closefd=False) as output_stream:
                shutil.copyfileobj(input_stream, output_stream)
                output_stream.flush()
                os.fsync(destination_fd)
            after = os.fstat(source_fd)
            if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
                after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns,
            ):
                fail("node binary changed while it was being copied")
            os.fchmod(destination_fd, 0o755)
        except Exception:
            os.close(destination_fd)
            destination.unlink(missing_ok=True)
            raise
        os.close(destination_fd)
        return destination
    finally:
        os.close(source_fd)


def stage_and_inspect(archive: Path, stage_module, release_root: Path) -> tuple[dict, str, Path]:
    """Stage the archive once and inspect the verified immutable release (#1100).

    The bootstrap stage helper performs the only full extraction, verifies
    every member against the manifest and publishes the release atomically, so
    no separate inspection copy is written. Fresh install needs no unpacked
    scratch tree beside the staged release.
    """
    if archive.is_symlink() or not archive.is_file():
        fail("release archive must be a regular non-symlink file")
    archive_sha256 = digest(archive)
    metadata: dict[str, bytes] = {}
    with archive.open("rb") as stream, tarfile.open(fileobj=stream, mode="r|gz") as bundle:
        for member in bundle:
            name = member.name[2:] if member.name.startswith("./") else member.name
            if name in ("manifest.json", "qualification-evidence.json") and member.isfile() and name not in metadata:
                source = bundle.extractfile(member)
                metadata[name] = source.read() if source else b""
    try:
        early_manifest = json.loads(metadata["manifest.json"].decode("utf-8"))
        early_evidence = json.loads(metadata["qualification-evidence.json"].decode("utf-8"))
    except KeyError as error:
        fail(f"release archive must contain a regular {error.args[0]}")
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        fail(f"invalid release metadata: {error}")
    commit = early_manifest.get("commit") if isinstance(early_manifest, dict) else None
    if not isinstance(commit, str) or not SHA.fullmatch(commit):
        fail("release manifest commit is invalid")
    if not isinstance(early_evidence, dict) or early_evidence.get("commit") != commit or early_evidence.get("tree") != early_manifest.get("tree"):
        fail("qualification evidence does not match the release manifest")
    print(stage_module.stage(archive, release_root, commit, archive_sha256), flush=True)
    release = release_root / commit
    manifest = stage_module.load_manifest(release)
    stage_module.verify_manifest(release, manifest)
    evidence_path = release / "qualification-evidence.json"
    if evidence_path.is_symlink() or not evidence_path.is_file():
        fail("release archive must contain qualification-evidence.json")
    try:
        evidence = json.loads(evidence_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        fail(f"invalid qualification evidence: {error}")
    if evidence.get("commit") != manifest.get("commit") or evidence.get("tree") != manifest.get("tree"):
        fail("qualification evidence does not match the release manifest")
    return manifest, archive_sha256, release


def service_values(
    env: Mapping[str, str], defaults_path: Path, db_path: Path, token_keys: Sequence[str],
) -> dict[str, str]:
    values = {"BRIDGE_ENV_FILE": str(defaults_path), "DB_PATH": str(db_path)}
    other_tokens = {key for service in SERVICES for key in service[2] if key not in token_keys}
    for key in set(SERVICE_KEYS) - other_tokens:
        if env.get(key, "") != "":
            values[key] = env[key]
    slack_keys = ("SLACK_BOT_TOKEN_FILE", "SLACK_APP_TOKEN_FILE", "SLACK_ALLOWED_USER_IDS", "SLACK_STATUS_FILE")
    if defaults_path.name == "agent-bridge-slack-interactive":
        # Slack is operator-opted-in with two external files; never persist raw tokens.
        values["BRIDGE_EXECUTION_MODE"] = "safe"
        values.pop("SLACK_BOT_TOKEN", None)
        values.pop("SLACK_APP_TOKEN", None)
    else:
        for key in slack_keys:
            values.pop(key, None)
    if defaults_path.name == "agent-bridge-interactive":
        for key in ("BRIDGE_RUN_INGRESS_SOCKET", "BRIDGE_RUN_INGRESS_TOKEN"):
            if env.get(key, "") != "":
                values[key] = env[key]
    return values


def capacity_values(settings: Mapping[str, str]) -> dict[str, str]:
    return {
        key: value for key, value in settings.items()
        if (
            key in ("DB_PATH", "INTERACTIVE_DEFAULT_CLI", "INTERACTIVE_CLI_CHAIN")
            or re.fullmatch(
                r"(?:CODEX|CLAUDE|GROK|ANTIGRAVITY|AGY|CURSOR)_"
                r"(?:COMMAND|ARGS|ACP_COMMAND|ACP_ARGS|MODEL_PREFERENCE|EFFORT|PROJECT_DIR|EXECUTION_MODE)",
                key,
            )
        )
    }


def configure_host(
    release: Path,
    account: pwd.struct_passwd,
    node_bin: Path,
    selected: Sequence[tuple[str, str, tuple[str, ...], str]],
    env: Mapping[str, str],
    release_root: Path,
    state_root: Path,
    backup_dir: Path,
    log_dir: Path,
    environment: str,
) -> tuple[list[str], list[Path]]:
    current = release_root / "current"
    ensure_config_directory(ROLLOUT_CONFIG.parent, account)
    shared = {
        "BRIDGE_ROOT_DIR": account.pw_dir,
        "BRIDGE_PROJECT_DIR": str(current),
        "NODE_BIN": str(node_bin),
        "BRIDGE_EXECUTION_MODE": env.get("BRIDGE_EXECUTION_MODE", "trusted"),
        "BRIDGE_BUSY_MESSAGE_MODE": env.get("BRIDGE_BUSY_MESSAGE_MODE", "augment"),
        "BRIDGE_ASYNC_ENABLED": env.get("BRIDGE_ASYNC_ENABLED", "true"),
        "POLL_INTERVAL_MS": env.get("POLL_INTERVAL_MS", "1000"),
        "FETCH_TIMEOUT_MS": env.get("FETCH_TIMEOUT_MS", "45000"),
    }
    shared.update({key: env[key] for key in SHARED_KEYS if env.get(key, "") != ""})
    raw_capacity = env.get("AGENT_BRIDGE_MAX_CONCURRENT_EXECUTIONS", "0")
    if not re.fullmatch(r"0|[1-9][0-9]*", raw_capacity):
        fail("AGENT_BRIDGE_MAX_CONCURRENT_EXECUTIONS must be a non-negative integer")
    if int(raw_capacity) > 0:
        # Every selected surface inherits this one already-managed SQLite DB.
        # Prefer the ordinary interactive DB when present; otherwise use the
        # first selected service DB. The installer bootstraps it below, so it
        # never creates an extra coordinator database.
        coordinator_service = next((service for service in selected if service[3] == "interactive"), selected[0])
        shared["AGENT_BRIDGE_EXECUTION_COORDINATION_DB_PATH"] = str(database_path(state_root, coordinator_service))
    # Split only native actor IDs from private runtime configuration. This is
    # the actual adapter allowlist, not a copy of credentials or Run grants.
    selected_adapters = {service[3].replace("-interactive", "") if service[3] != "interactive" else "telegram" for service in selected}
    actors = {key: env[key] for key in NATIVE_ACTOR_KEYS
              if key.split("_", 1)[0].lower() in selected_adapters and env.get(key, "") != ""}
    outward_only = list(selected) == [OUTWARD_SERVICE]
    if not actors and not outward_only:
        fail("an allowed Telegram, Discord or Slack user ID must be configured")
    actors_path = DEFAULTS_DIR / "agent-bridge-native-actors"
    if not outward_only:
        safe_write(actors_path, render_env(actors), 0o644)
    safe_write(DEFAULTS_DIR / "agent-bridge-shared", render_env(shared), 0o600)
    safe_write(DEFAULTS_DIR / "agent-bridge-release", render_env({"BRIDGE_CURRENT_RELEASE_DIR": str(current)}), 0o600)

    state_root.mkdir(parents=True, exist_ok=True)
    units: list[str] = []
    databases: list[Path] = []
    for unit, defaults_name, token_keys, db_name in selected:
        service = (unit, defaults_name, token_keys, db_name)
        db_path = database_path(state_root, service)
        db_path.parent.mkdir(parents=True, exist_ok=True)
        os.chown(db_path.parent, account.pw_uid, account.pw_gid)
        os.chmod(db_path.parent, 0o750)
        defaults_path = DEFAULTS_DIR / defaults_name
        settings = service_values(env, defaults_path, db_path, token_keys)
        if unit == OUTWARD_SERVICE[0]:
            settings = capacity_values(settings)
        else:
            adapter = "TELEGRAM" if db_name == "interactive" else db_name.removesuffix("-interactive").upper()
            settings[f"BRIDGE_{adapter}_ACTOR_FILES"] = str(actors_path)
        if db_name == "slack-interactive":
            settings["SLACK_STATUS_FILE"] = str(db_path.parent / "slack-status.json")
        safe_write(defaults_path, render_env(settings), 0o600)
        unit_source = release / "systemd" / unit
        if unit_source.is_symlink() or not unit_source.is_file():
            fail(f"release is missing systemd unit: {unit_source}")
        safe_write(SYSTEMD_DIR / unit, render_systemd_file(unit, unit_source.read_text(encoding="utf-8"), account.pw_name), 0o644)
        units.append(unit)
        if db_path not in databases:
            databases.append(db_path)
        if db_name == "interactive" and unit != OUTWARD_SERVICE[0]:
            # Outward ACP continuations share the interactive database, but
            # need no Telegram/Discord/Slack secrets or new database/runtime.
            safe_write(DEFAULTS_DIR / "agent-bridge-outward-capacity", render_env(capacity_values(settings)), 0o600)
            capacity_unit = "agent-bridge-outward-capacity.service"
            capacity_source = release / "systemd" / capacity_unit
            if capacity_source.is_symlink() or not capacity_source.is_file():
                fail(f"release is missing systemd unit: {capacity_source}")
            safe_write(SYSTEMD_DIR / capacity_unit, render_systemd_file(
                capacity_unit, capacity_source.read_text(encoding="utf-8"), account.pw_name,
            ), 0o644)
            units.append(capacity_unit)

    autonomy_database = configured_autonomy_database(env, state_root, selected)
    if autonomy_database is not None:
        if state_root.is_symlink() or not state_root.is_dir() or state_root.resolve() != state_root:
            fail("managed state root must be a canonical non-symlink directory for autonomy database provisioning")
        autonomy_parent = autonomy_database.parent
        autonomy_parent.mkdir(mode=0o750, exist_ok=True)
        if autonomy_parent.is_symlink() or not autonomy_parent.is_dir() or autonomy_parent.resolve() != autonomy_parent:
            fail("autonomy database parent must be a canonical non-symlink directory")
        os.chown(autonomy_parent, account.pw_uid, account.pw_gid)
        os.chmod(autonomy_parent, 0o750)
        databases.append(autonomy_database)

    for name in (CLEANUP_SERVICE, CLEANUP_TIMER):
        source = release / "systemd" / name
        if source.is_symlink() or not source.is_file():
            fail(f"release is missing systemd unit: {source}")
        safe_write(SYSTEMD_DIR / name, render_systemd_file(name, source.read_text(encoding="utf-8"), account.pw_name), 0o644)

    installed: dict[str, Path] = {}
    for source_name, destination, identity in HELPERS:
        install_file(release / source_name, destination, 0o750)
        installed[identity] = destination

    for directory in (backup_dir, log_dir):
        directory.mkdir(parents=True, exist_ok=True)
        os.chmod(directory, 0o700)
    safe_write(ROLLOUT_CONFIG, render_rollout_config(
        release_root, environment, account.pw_name, node_bin, units, databases,
        installed, backup_dir, log_dir,
    ), 0o600)
    return units, databases


def systemctl(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["/usr/bin/systemctl", *args], check=check, capture_output=True, text=True)


def require_outward_only_fresh_host() -> None:
    # Fresh means no independently installed writer, including a stale capacity
    # worker whose previous release or runtime is not owned by this install.
    units = [service[0] for service in SERVICES] + [
        "agent-bridge-bot.service", "agent-bridge-health.service", "agent-bridge-remote-mcp.service", OUTWARD_SERVICE[0],
    ]
    for unit in units:
        fragment = SYSTEMD_DIR / unit
        states = systemctl("show", unit, "--property=LoadState", "--property=ActiveState", "--value").stdout.splitlines()
        if fragment.exists() or fragment.is_symlink() or sorted(states) != ["inactive", "not-found"]:
            fail("outward-only installation requires absence of existing Bridge writers")
    # An independently supervised Desk socket can survive fragment removal;
    # this is a new install, not authority to adopt or stop its writers.
    if any(os.path.lexists(SYSTEMD_DIR / unit) for unit in
           ("agent-bridge-desk-acp.socket", "agent-bridge-desk-acp@.service", "agent-bridge-desk.service")) or os.path.lexists(DEFAULTS_DIR / "agent-bridge-desk"):
        fail("outward-only installation requires absence of existing Bridge writers")
    inventory = systemctl("list-units", "--all", "--type=service,socket", "--plain",
                          "--full", "--no-legend", "--no-pager").stdout
    for row in inventory.splitlines():
        name = row.split()[0] if row.strip() else ""
        if name in ("agent-bridge-desk-acp.socket", "agent-bridge-desk.service") or name.startswith("agent-bridge-desk-acp@"):
            fail("outward-only installation requires absence of existing Bridge writers")


def accept(units: Sequence[str], databases: Sequence[Path], timeout: int, state_root: Path | None = None) -> None:
    deadline = time.monotonic() + timeout
    pending = set(units)
    while pending and time.monotonic() < deadline:
        pending = {
            unit for unit in pending
            if systemctl("is-active", "--quiet", unit, check=False).returncode != 0
        }
        if pending:
            time.sleep(1)
    if pending:
        fail(f"services did not become active: {', '.join(sorted(pending))}")
    if "agent-bridge-slack-interactive.service" in units and state_root is not None:
        status_path = state_root / "slack-interactive" / "slack-status.json"
        ready = False
        while time.monotonic() < deadline:
            try:
                status_info = status_path.lstat()
                if not stat.S_ISREG(status_info.st_mode) or status_info.st_mode & 0o077:
                    fail("Slack readiness file has unsafe permissions")
                status = json.loads(status_path.read_text(encoding="utf-8"))
                pid = status.get("pid")
                age = time.time() - (status_path.stat().st_mtime)
                if (
                    status.get("schemaVersion") == 1
                    and status.get("state") == "connected"
                    and status.get("errorCode") is None
                    and status.get("appId") and status.get("teamId")
                    and isinstance(pid, int) and pid > 1 and age < 45
                    and status.get("generation")
                ):
                    os.kill(pid, 0)
                    active_pid = systemctl(
                        "show", "--property=MainPID", "--value",
                        "agent-bridge-slack-interactive.service",
                    ).stdout.strip()
                    if active_pid != str(pid):
                        raise ValueError("stale Slack status process")
                    ready = True
                    break
            except (OSError, ValueError, json.JSONDecodeError, TypeError):
                pass
            time.sleep(1)
        if not ready:
            fail("Slack Socket Mode did not prove a live connected app/team before acceptance deadline")
    for database in databases:
        while not database.is_file() and time.monotonic() < deadline:
            time.sleep(0.25)
        if database.is_symlink() or not database.is_file():
            fail(f"service database was not created: {database}")
        connection = sqlite3.connect(f"file:{database}?mode=ro", uri=True)
        try:
            if connection.execute("PRAGMA quick_check").fetchone() != ("ok",):
                fail(f"database quick_check failed: {database}")
            if connection.execute("PRAGMA foreign_key_check").fetchone() is not None:
                fail(f"database foreign_key_check failed: {database}")
        finally:
            connection.close()


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="agent-bridge-install")
    parser.add_argument("--release", required=True, type=Path)
    parser.add_argument("--runtime-user", required=True)
    parser.add_argument("--node-bin", required=True, type=Path)
    parser.add_argument("--environment", default="production-agent-bridge")
    parser.add_argument("--release-root", type=Path, default=DEFAULT_RELEASE_ROOT)
    parser.add_argument("--state-root", type=Path, default=DEFAULT_STATE_ROOT)
    parser.add_argument("--backup-dir", type=Path, default=DEFAULT_BACKUP_DIR)
    parser.add_argument("--log-dir", type=Path, default=DEFAULT_LOG_DIR)
    parser.add_argument("--acceptance-timeout", type=int, default=30)
    parser.add_argument("--outward-only", action="store_true", help="Install the outward ACP worker without a native messaging service")
    return parser.parse_args(argv)


@contextmanager
def _exclusive_initial_installation():
    # The two-file fresh bootstrap cannot import an installed deployer
    # which may not exist yet. Use its exact same lock paths, order and
    # trusted inode rules, with no public override or additional lock.
    descriptors = []
    owner = os.geteuid()
    try:
        for path in (DEPLOY_LOCK, ROLLOUT_LOCK):
            try:
                parent = path.parent.lstat()
                if (not stat.S_ISDIR(parent.st_mode) or parent.st_uid != owner
                        or path.parent.resolve(strict=True) != path.parent
                        or (parent.st_mode & 0o022 and not parent.st_mode & stat.S_ISVTX)):
                    fail("unsafe installation lock directory")
                descriptor = os.open(path, os.O_RDWR | os.O_CREAT | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
            except OSError:
                fail("unsafe installation lock path")
            descriptors.append((path, descriptor))
            info = os.fstat(descriptor)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != owner
                    or info.st_nlink != 1 or info.st_mode & 0o022):
                fail("unsafe installation lock file")
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                fail("installation or rollout is already active")
        for path, descriptor in descriptors:
            info = path.lstat()
            actual = os.fstat(descriptor)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != owner
                    or info.st_nlink != 1 or info.st_mode & 0o022
                    or (info.st_dev, info.st_ino) != (actual.st_dev, actual.st_ino)):
                fail("unsafe installation lock inode changed")

        # A genuine first install may have no /etc/agent-bridge yet. Its
        # trusted /etc parent must already exist; existing control parents
        # must be canonical. Any managed directory name refuses legacy
        # initialization, even accepted, incomplete or malformed.
        parent = ROLLOUT_CONFIG.parent
        etc = parent.parent
        try:
            info = etc.lstat()
            if (not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or info.st_mode & 0o022
                    or etc.resolve(strict=True) != etc):
                fail("unsafe rollout receipt parent")
            try:
                info = parent.lstat()
            except FileNotFoundError:
                pass
            else:
                if (not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or info.st_mode & 0o022
                        or parent.resolve(strict=True) != parent):
                    fail("unsafe rollout receipt parent")
                try:
                    (parent / "rollout-transaction").lstat()
                except FileNotFoundError:
                    pass
                else:
                    fail("managed rollout receipt requires transaction owner")
        except OSError:
            fail("unsafe rollout receipt parent")
        yield
    finally:
        # No child inherits either lock; this guards the live legacy
        # initializer, not orphan-child crash recovery or managed cutover.
        for _, descriptor in reversed(descriptors):
            os.close(descriptor)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    if os.geteuid() != 0:
        fail("agent-bridge-install must run as root")
    test_keys = sorted(key for key in os.environ if key.startswith("AGENT_BRIDGE_") and "_TEST" in key)
    if test_keys:
        fail(f"test overrides are forbidden during root installation: {', '.join(test_keys)}")
    if not TOKEN.fullmatch(args.environment) or args.acceptance_timeout <= 0:
        fail("invalid environment identity or acceptance timeout")

    with _exclusive_initial_installation():
        return _install_locked(args)


def _install_locked(args: argparse.Namespace) -> int:
    node_bin = args.node_bin.absolute()
    account = validate_host(args.runtime_user, node_bin)
    selected = selected_services(os.environ, args.outward_only)
    release_root = args.release_root.absolute()
    state_root = args.state_root.absolute()
    if args.outward_only:
        if state_root != DEFAULT_STATE_ROOT or state_root.resolve() != state_root:
            fail("outward-only installation requires the canonical state root")
        # The same root-controlled, runtime-traversable ancestry invariant
        # used for the admitted temporary Node copy also protects the receipt.
        validate_runtime_temp_root(state_root if state_root.exists() else state_root.parent, account)
    backup_dir = args.backup_dir.absolute()
    log_dir = args.log_dir.absolute()
    for path, label in ((state_root, "state"), (backup_dir, "backup"), (log_dir, "log")):
        if path == release_root or release_root in path.parents:
            fail(f"{label} directory must be outside the immutable release root")
    current = release_root / "current"
    if current.exists() or current.is_symlink():
        fail("an active release already exists; use agent-bridge-deploy for upgrades")
    if args.outward_only:
        require_outward_only_fresh_host()
    validate_slack_credentials(os.environ, account, release_root)
    require_fresh_database_targets(state_root, selected, os.environ)

    bootstrap_stage = load_module("agent_bridge_bootstrap_stage", Path(__file__).with_name("release-stage.py"))
    managed_units: list[str] = []
    bootstrapped_databases: list[Path] = []
    activated_commit = ""
    archive_sha256 = ""
    node_dir: Path | None = None
    try:
        # Snapshot and qualify the selected Node before writing config or
        # staging any release bytes. Validation and later nonroot runtime
        # operations use this same copy outside the root component PATH.
        runtime_tmp_root = validate_runtime_temp_root(Path("/run"), account)
        node_dir = Path(tempfile.mkdtemp(prefix="agent-bridge-install-node-", dir=runtime_tmp_root))
        pinned_node = copy_node_binary(node_bin, node_dir / "node")
        os.chmod(node_dir, 0o755)
        pinned_version = subprocess.run(
            ["/usr/sbin/runuser", "--user", args.runtime_user, "--", str(pinned_node), "-p", "process.versions.node"],
            check=True, capture_output=True, text=True, env={"PATH": "/usr/bin:/bin"},
        ).stdout.strip()
        if len(pinned_version) > 32 or not re.fullmatch(r"v?[0-9]+\.[0-9]+\.[0-9]+", pinned_version):
            fail("copied Node version response is invalid")
        if not node_version_admitted(pinned_version):
            fail(f"copied Node.js {pinned_version} is unsupported or has known vulnerabilities")
        component_environment = component_installer_environment(node_dir, args.runtime_user, os.environ)
        manifest, archive_sha256, staged = stage_and_inspect(args.release, bootstrap_stage, release_root)
        activated_commit = manifest["commit"]
        if not SHA.fullmatch(activated_commit):
            fail("release manifest commit is invalid")
        units, databases = configure_host(
            staged, account, node_bin, selected, os.environ, release_root,
            state_root, backup_dir, log_dir, args.environment,
        )
        managed_units = [*units, CLEANUP_TIMER]
        systemctl("daemon-reload")
        systemctl("enable", *managed_units)

        activate = load_module("agent_bridge_release_activate", staged / "scripts/release-activate.py")
        activate.validate_release(staged, activated_commit, strict=True)
        # Activation requires the commit-addressed host-component receipt, as
        # guarded rollout prepares before containment. Prepare components with
        # the runtime account and the same admitted Node copy.
        with component_environment_context(component_environment):
            print(json.dumps(activate.prepare_release_host_components(release_root, staged, activated_commit), sort_keys=True), flush=True)
        install_shared_skills(release_root / activated_commit, pinned_node, account, os.environ)
        bootstrapped_databases = list(databases)
        bootstrap_databases(release_root / activated_commit, pinned_node, account, selected, databases, state_root)
        # Commit-mode activation runs the component installers again.
        with component_environment_context(component_environment):
            print(activate.activate(release_root, current, activated_commit), flush=True)

        systemctl("start", *managed_units)
        accept(units, databases, args.acceptance_timeout, state_root)
        result = {
            "schema_version": 1,
            "status": "installed",
            "commit": activated_commit,
            "archive_sha256": archive_sha256,
            "runtime_user": args.runtime_user,
            "environment": args.environment,
            "units": units,
            "databases": [str(path) for path in databases],
        }
        safe_write(state_root / "installation-result.json", json.dumps(result, sort_keys=True, indent=2) + "\n", 0o600)
        print(f"installed {activated_commit} {archive_sha256}")
        return 0
    except Exception as error:
        if managed_units:
            systemctl("disable", "--now", *reversed(managed_units), check=False)
        remove_bootstrapped_databases(bootstrapped_databases)
        if current.is_symlink() and os.readlink(current) == activated_commit:
            current.unlink()
        if activated_commit:
            try:
                safe_write(state_root / "installation-result.json", json.dumps({
                    "schema_version": 1,
                    "status": "failed",
                    "commit": activated_commit,
                    "archive_sha256": archive_sha256,
                    "error": str(error),
                }, sort_keys=True, indent=2) + "\n", 0o600)
            except Exception:
                pass
        raise
    finally:
        if node_dir is not None:
            shutil.rmtree(node_dir, ignore_errors=True)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(f"agent-bridge-install: {error}", file=sys.stderr)
        raise SystemExit(1)
