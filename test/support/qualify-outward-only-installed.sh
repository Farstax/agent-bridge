#!/usr/bin/env bash
# One-off #1102 authority evidence. Never run on a self-hosted or operator host.
set -Eeuo pipefail
umask 077

[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted &&
   "${GITHUB_REPOSITORY:-}" == Farstax/agent-bridge && "${RUNNER_OS:-}" == Linux &&
   "${GITHUB_EVENT_NAME:-}" == push && "${GITHUB_REF:-}" == refs/heads/test/1102-outward-proof-ubuntu24 &&
   "$(git rev-parse HEAD)" == "${GITHUB_SHA:-}" && "$(id -u)" != 0 ]] || { echo "refused: dedicated public GitHub-hosted proof job required" >&2; exit 1; }

# Refuse all pre-existing Bridge canonical paths/units. This VM is discarded
# after this job; we never remove or overwrite an existing installation.
preflight() {
sudo -n /usr/bin/python3 -I -B - <<'PY'

from pathlib import Path
import os, platform, stat, subprocess
os_release = platform.freedesktop_os_release()
if os_release.get("ID") != "ubuntu" or os_release.get("VERSION_ID") != "24.04":
    raise SystemExit("refused: exact Ubuntu 24.04 disposable runner required")
# Production staging now refuses a writable ancestor, not merely a writable
# leaf. Inspect without creating/chmodding anything. Never repair a runner
# image or try another installation path. Root and /opt must be safe first.
for directory in (Path("/"), Path("/opt")):
    info = directory.lstat()
    try:
        acl = str("system.posix_acl_default" in os.listxattr(directory, follow_symlinks=False)).lower()
    except OSError:
        acl = "unavailable"
    print(f"preflight: {directory} uid/gid={info.st_uid}/{info.st_gid} mode={stat.S_IMODE(info.st_mode):04o} default_acl_present={acl}", flush=True)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or directory.resolve(strict=True) != directory:
        raise SystemExit("refused: unsafe canonical release-root ancestor; installer not run")
fixed = (
    "/etc/agent-bridge", "/opt/agent-bridge", "/var/lib/agent-bridge",
    "/var/backups/agent-bridge", "/var/lib/agent-bridge-rollouts",
    "/run/lock/agent-bridge-deploy.lock", "/run/lock/agent-bridge-rollout.lock",
    "/usr/local/sbin/agent-bridge-deploy", "/usr/local/sbin/rollout-agent-bridge",
    "/usr/local/sbin/rollout-sentinel-clear",
)
patterns = (
    ("/etc/default", "agent-bridge-*"), ("/etc/systemd/system", "agent-bridge-*"),
    ("/usr/local/libexec", "agent-bridge-*"),
)
if any(os.path.lexists(path) for path in fixed) or any(
        any(Path(directory).glob(pattern)) for directory, pattern in patterns):
    raise SystemExit("refused: pre-existing Bridge host paths")
for command in (
    ["list-units", "--all", "--plain", "--no-legend", "--no-pager"],
    ["list-unit-files", "--no-legend", "--no-pager"],
):
    # No-match glob status varies by systemd version. Enumerate the actual
    # successful inventory and check the unit-name column, not descriptions.
    result = subprocess.run(["/usr/bin/systemctl", *command],
                            check=True, text=True, capture_output=True)
    for line in result.stdout.splitlines():
        fields = line.split()
        if fields and fields[0] == "●":
            fields = fields[1:]
        if fields and fields[0].startswith("agent-bridge-"):
            raise SystemExit("refused: pre-existing Bridge systemd units")
systemd = subprocess.run(["/usr/bin/systemctl", "--version"], check=True, text=True, capture_output=True)
print(f"disposable runner: {platform.freedesktop_os_release()['PRETTY_NAME']}; Python {platform.python_version()}; {systemd.stdout.splitlines()[0]}")
PY
echo "clean dedicated disposable VM: verified"
}

preflight
if [[ "${1:-}" == --preflight && "$#" == 1 ]]; then exit 0; fi
[[ "$#" == 0 ]] || { echo "refused: unexpected proof argument" >&2; exit 1; }

# Qualified, unpublished main workflow 53237094770 / artifact 18441640015.
commit=5a26160d1bc3904e4619ffdeae46dbddab6dd92d
tree=988bfc6200cab0e7a4a11bd5dbe40219cd9e9a95
digest=2de3b2527d81ee798ad200767049268e8d55038d55adcfde939eb15811996586
archive="${RUNNER_TEMP:?}/1102-qualified-5a26160d/agent-bridge-$commit.tar.gz"
[[ -f "$archive" && ! -L "$archive" && "$(realpath -e "$archive")" == "$archive" ]]
[[ "$(sha256sum "$archive" | cut -d' ' -f1)" == "$digest" ]] ||
  { echo "refused: qualified archive digest mismatch" >&2; exit 1; }
[[ -f "$archive.sha256" && ! -L "$archive.sha256" &&
   "$(cat "$archive.sha256")" == "$digest  agent-bridge-$commit.tar.gz" ]] ||
  { echo "refused: exact archive sidecar mismatch" >&2; exit 1; }

runtime_user="$(id -un)"
node="$(realpath -e "$(command -v node)")"
bootstrap="$(mktemp -d "$RUNNER_TEMP/1102-initial-bootstrap.XXXXXXXX")"
root_bootstrap=""
install_attempted=0
cleanup() {
  local result=$?
  if (( install_attempted )); then
    sudo -n /usr/bin/systemctl stop agent-bridge-tmp-cleanup.timer agent-bridge-outward-capacity.service >/dev/null 2>&1 || result=1
  fi
  if [[ -n "$root_bootstrap" ]]; then
    sudo -n /usr/bin/rm -f -- "$root_bootstrap/agent-bridge-install.py" "$root_bootstrap/release-stage.py" || result=1
    sudo -n /usr/bin/rmdir -- "$root_bootstrap" || result=1
  fi
  rm -rf -- "$bootstrap"
  exit "$result"
}
trap cleanup EXIT



# Record effective policy, never print other rule details. No user/sudoers edits.
sudo -n -l > "$bootstrap/sudo-before"
sudo_policy_hash() {
  sudo -n /usr/bin/python3 -I -B - <<'PY'
from pathlib import Path
from hashlib import sha256
import stat
h = sha256()
for path in [Path("/etc/sudoers"), *sorted(Path("/etc/sudoers.d").rglob("*"))]:
    info = path.lstat()
    h.update(str((str(path), info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode))).encode())
    if stat.S_ISREG(info.st_mode):
        h.update(sha256(path.read_bytes()).digest())
    elif path.is_symlink():
        h.update(str(path.readlink()).encode())
print(h.hexdigest())
PY
}
policy_before="$(sudo_policy_hash)"
if grep -Eq '^[[:space:]]*\(ALL([[:space:]]*:[[:space:]]*ALL)?\)[[:space:]]+NOPASSWD:[[:space:]]+ALL[[:space:]]*$' "$bootstrap/sudo-before"; then
  grep -E '^[[:space:]]*\(ALL([[:space:]]*:[[:space:]]*ALL)?\)[[:space:]]+NOPASSWD:[[:space:]]+ALL[[:space:]]*$' "$bootstrap/sudo-before" | sed 's/^[[:space:]]*/existing effective sudo rule (unrestricted): /'
  echo "No dedicated fixed transient launch authorization is established by that rule."
else
  echo "existing effective sudo rule: unrestricted permission not established; only installer verification will be exercised"
fi

# The exact downloaded archive contains the trusted two-file bootstrap.
tar -xzf "$archive" -C "$bootstrap" ./manifest.json ./qualification-evidence.json \
  ./scripts/agent-bridge-install.py ./scripts/release-stage.py
python3 -I -B - "$bootstrap" "$commit" "$tree" <<'PY'
from pathlib import Path
import json, sys
root, commit, tree = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
for name in ("manifest.json", "qualification-evidence.json"):
    data = json.loads((root / name).read_text())
    if data["commit"] != commit or data["tree"] != tree:
        raise SystemExit("refused: archive commit/tree mismatch")
PY
for name in agent-bridge-install.py release-stage.py; do
  [[ -f "$bootstrap/scripts/$name" && ! -L "$bootstrap/scripts/$name" ]]
done
root_bootstrap="$(sudo -n /usr/bin/mktemp -d /root/1102-initial-bootstrap.XXXXXXXX)"
for name in agent-bridge-install.py release-stage.py; do
  sudo -n /usr/bin/install -m 0600 -o root -g root "$bootstrap/scripts/$name" "$root_bootstrap/$name"
done

# The first actual install refused the production root check. Record only
# kernel metadata, with the same sudo/environment and Python startup as the
# installer; do not mkdir/chmod or otherwise repair the examined paths.
release_root_diagnostics() {
  local phase="$1"
  sudo -n /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root \
    AGENT_BRIDGE_SKILLS=none AGENT_BRIDGE_MAX_CONCURRENT_EXECUTIONS=1 \
    /usr/bin/python3 -I -B - "$phase" "$commit" <<'PY_ROOT'
import os, stat, sys
from pathlib import Path
phase, commit = sys.argv[1:]
status = Path("/proc/self/status").read_text().splitlines()
umask = next(line.split(":", 1)[1].strip() for line in status if line.startswith("Umask:"))
print(f"{phase}: installer invocation kernel umask={umask}, euid={os.geteuid()}, egid={os.getegid()}")
for path in (Path("/"), Path("/opt"), Path("/opt/agent-bridge"),
             Path("/opt/agent-bridge/releases"), Path("/opt/agent-bridge/releases") / commit):
    try:
        info = path.lstat()
    except FileNotFoundError:
        print(f"{phase}: {path} absent")
        continue
    kind = "directory" if stat.S_ISDIR(info.st_mode) else "symlink" if stat.S_ISLNK(info.st_mode) else "other"
    try:
        acl = str("system.posix_acl_default" in os.listxattr(path, follow_symlinks=False)).lower()
    except OSError:
        acl = "unavailable"
    print(f"{phase}: {path} type={kind} uid/gid={info.st_uid}/{info.st_gid} "
          f"mode={stat.S_IMODE(info.st_mode):04o} default_acl_present={acl}")
PY_ROOT
}
release_root_diagnostics before-install

# No native credentials, provider keys, checkout credentials or host component
# overrides are inherited. The optional skill install is disabled on this
# disposable CI account; all release-owned host component convergence runs.
install_attempted=1
if ! timeout 15m sudo -n /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root \
  AGENT_BRIDGE_SKILLS=none AGENT_BRIDGE_MAX_CONCURRENT_EXECUTIONS=1 \
  /usr/bin/python3 -I -B "$root_bootstrap/agent-bridge-install.py" \
  --outward-only --release "$archive" --runtime-user "$runtime_user" \
  --node-bin "$node" --environment qualification-outward-only --acceptance-timeout 60 \
  > "$bootstrap/install.log" 2>&1; then
  echo "actual installer failed; no installed authority claimed (bounded redacted installer diagnostics)" >&2
  release_root_diagnostics after-refusal >&2 ||
    echo "after-refusal release root metadata unavailable" >&2
  python3 -I -B - "$bootstrap/install.log" >&2 <<'PY_LOG'
import pathlib, re, sys
for line in pathlib.Path(sys.argv[1]).read_text(errors="replace").splitlines()[-30:]:
    if re.search(r"(?i)token|api[_ -]?key|secret|credential|authorization", line):
        print("[redacted credential-related diagnostic]")
    else:
        print(re.sub(r"https?://[^\s]+", "[redacted URL]", line)[:300])
PY_LOG
  exit 1
fi

sudo -n /usr/bin/python3 -I -B - "$runtime_user" "$node" "$commit" "$tree" "$digest" <<'PY'
from pathlib import Path
import json, os, pwd, stat, subprocess, sys, time
owner, node, commit, tree, digest = sys.argv[1:]
account = pwd.getpwnam(owner)
worker = "agent-bridge-outward-capacity.service"
root = Path("/opt/agent-bridge/releases")
current = root / "current"
release = root / commit
state = Path("/var/lib/agent-bridge")
db = state / "interactive/bridge.sqlite"
defaults = Path("/etc/default")

def require(condition, label):
    if not condition:
        raise SystemExit("installed proof failed: " + label)

def private(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
            and stat.S_IMODE(info.st_mode) == 0o600, "root-owned private " + path.name)

def show(unit, field):
    return subprocess.run(["/usr/bin/systemctl", "show", unit, "--property=" + field, "--value"],
                          check=True, text=True, capture_output=True).stdout.strip()

require(account.pw_uid != 0, "nonroot account")
for path in (state / "installation-result.json", Path("/etc/agent-bridge/rollout.conf"),
             *(defaults / name for name in ("agent-bridge-shared", "agent-bridge-release", "agent-bridge-outward-capacity")),
             Path("/run/lock/agent-bridge-deploy.lock"), Path("/run/lock/agent-bridge-rollout.lock")):
    private(path)
for directory in (Path("/"), Path("/opt"), root.parent, state, root, release):
    info = directory.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022,
            "root-owned " + directory.name)
require(current.is_symlink() and current.lstat().st_uid == 0 and current.readlink() == Path(commit)
        and current.resolve(strict=True) == release, "canonical commit pointer")
manifest = json.loads((release / "manifest.json").read_text())
require(manifest["commit"] == commit and manifest["tree"] == tree and not release.stat().st_mode & 0o222,
        "installed immutable manifest identity")
from hashlib import sha256
entry = release / "dist/acpServer/stdio.js"
records = [row for row in manifest["files"] if row["path"] == "dist/acpServer/stdio.js"]
require(stat.S_ISREG(entry.lstat().st_mode) and entry.stat().st_uid == 0 and not entry.stat().st_mode & 0o222
        and len(records) == 1 and records[0]["sha256"] == sha256(entry.read_bytes()).hexdigest(),
        "installed compiled ACP entry bound to artifact")
receipt = json.loads((state / "installation-result.json").read_text())
require(receipt == {"schema_version": 1, "status": "installed", "commit": commit,
                    "archive_sha256": digest, "runtime_user": owner, "environment": "qualification-outward-only",
                    "units": [worker], "databases": [str(db)]}, "initial receipt sole ownership")
conf = [line.split("=", 1) for line in Path("/etc/agent-bridge/rollout.conf").read_text().splitlines()]
require([v for k, v in conf if k == "unit"] == [worker] and [v for k, v in conf if k == "database"] == [str(db)],
        "fixed sole worker and DB inventory")
conf = dict(conf)
require(conf["runtime_user"] == owner and conf["node_bin"] == node and conf["current_pointer"] == str(current)
        and conf["release_root"] == str(root), "fixed runtime and release inputs")
provenance = root / f".{commit}.staging-provenance.json"
info = provenance.lstat()
require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
        and stat.S_IMODE(info.st_mode) == 0o444
        and json.loads(provenance.read_text()) == {"schema_version": 1, "commit": commit, "archive_sha256": digest},
        "exact retained stage provenance")
for name, pin in (("stage", "release_stage_sha256"), ("activate", "activation_helper_sha256")):
    helper = Path("/usr/local/libexec/agent-bridge-release-" + name)
    info = helper.lstat()
    records = [row for row in manifest["files"] if row["path"] == "scripts/release-" + name + ".py"]
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022 and len(records) == 1
            and records[0]["sha256"] == sha256(helper.read_bytes()).hexdigest() == conf[pin],
            "installed exact " + name + " helper and pin")
print("actual installed hardened staging and activation helper hashes match manifest and fixed pins")
require(not os.path.lexists("/etc/agent-bridge/rollout-transaction"), "no managed receipt")
native = ("agent-bridge-interactive", "agent-bridge-discord-interactive", "agent-bridge-slack-interactive",
          "agent-bridge-bot", "agent-bridge-health", "agent-bridge-remote-mcp")
for unit in native:
    require(not os.path.lexists(defaults / unit)
            and show(unit + ".service", "LoadState") == "not-found"
            and show(unit + ".service", "ActiveState") == "inactive", "absent " + unit)
require(not os.path.lexists(defaults / "agent-bridge-native-actors"), "no native actor file")
require(show(worker, "User") == owner and show(worker, "Group") in ("", str(account.pw_gid)),
        "configured worker UID/GID")
fragment = Path("/etc/systemd/system") / worker
template = release / "systemd" / worker
require(show(worker, "FragmentPath") == str(fragment) and show(worker, "DropInPaths") == ""
        and show(worker, "NeedDaemonReload") == "no" and fragment.read_text() == template.read_text().replace("BRIDGE_USER", owner),
        "canonical worker fragment")
expected_files = [str(defaults / "agent-bridge-shared") + " (ignore_errors=yes)",
                  str(defaults / "agent-bridge-release") + " (ignore_errors=no)",
                  str(defaults / "agent-bridge-outward-capacity") + " (ignore_errors=no)"]
require(show(worker, "EnvironmentFiles").splitlines() == expected_files, "exact effective worker defaults")
require(show(worker, "ActiveState") == "active" and show(worker, "NRestarts") == "0",
        "worker active without restart")
pid = int(show(worker, "MainPID"))
require(pid > 1 and show(worker, "ControlGroup") == "/system.slice/" + worker, "real worker cgroup")
# Allow the installed bash/tsx startup to reach Node, but never replay anything.
deadline = time.monotonic() + 20
while time.monotonic() < deadline and os.path.realpath(f"/proc/{pid}/exe") != node:
    time.sleep(0.2)
require(os.path.realpath(f"/proc/{pid}/exe") == node and int(show(worker, "MainPID")) == pid,
        "actual worker Node process")
proc = Path(f"/proc/{pid}")
require(b"src/acpServer/continuationWorker.ts" in (proc / "cmdline").read_bytes().split(b"\0"),
        "actual worker entry point")
status = dict(line.split(":", 1) for line in (proc / "status").read_text().splitlines() if ":" in line)
require(set(status["Uid"].split()) == {str(account.pw_uid)}
        and set(status["Gid"].split()) == {str(account.pw_gid)}, "effective worker nonroot UID/GID")
env = dict(item.split(b"=", 1) for item in (proc / "environ").read_bytes().split(b"\0") if b"=" in item)
require(env.get(b"DB_PATH") == os.fsencode(db) and env.get(b"BRIDGE_CURRENT_RELEASE_DIR") == os.fsencode(current)
        and env.get(b"NODE_ENV") == b"production", "actual worker DB/release environment")
prefixes = (b"TELEGRAM_", b"DISCORD_", b"SLACK_", b"BRIDGE_TELEGRAM_", b"BRIDGE_DISCORD_",
            b"BRIDGE_SLACK_", b"BRIDGE_RUN_INGRESS_")
secret_names = {b"CODEX_API_KEY", b"OPENAI_API_KEY", b"ANTHROPIC_API_KEY", b"ANTHROPIC_AUTH_TOKEN",
                b"GEMINI_API_KEY", b"GOOGLE_API_KEY", b"XAI_API_KEY", b"GROK_CODE_XAI_API_KEY",
                b"CURSOR_API_KEY", b"CURSOR_AUTH_TOKEN", b"OPENROUTER_API_KEY", b"GH_TOKEN", b"GITHUB_TOKEN"}
require(not any(key.startswith(prefixes) or key in secret_names for key in env), "no native/provider credential keys")
require(stat.S_ISREG(db.lstat().st_mode) and db.stat().st_uid == account.pw_uid and db.resolve() == db,
        "runtime-owned canonical interactive database")
print(f"installed exact {commit}; root-private receipt/defaults/locks verified; sole worker UID/GID={account.pw_uid}/{account.pw_gid}; no native writer or credential key")
for name in ("agent-bridge-deploy.lock", "agent-bridge-rollout.lock"):
    info = (Path("/run/lock") / name).lstat()
    print(f"installed fixed lock {name}: device/inode={info.st_dev}/{info.st_ino}, uid={info.st_uid}, mode=0600")
PY

# The installed runtime cannot read the root-private launch/admission inputs.
for path in /etc/agent-bridge/rollout.conf /var/lib/agent-bridge/installation-result.json \
    /etc/default/agent-bridge-shared /etc/default/agent-bridge-release /etc/default/agent-bridge-outward-capacity \
    /run/lock/agent-bridge-deploy.lock /run/lock/agent-bridge-rollout.lock; do
  [[ ! -r "$path" ]] || { echo "installed proof failed: unexpected direct runtime read access" >&2; exit 1; }
done
echo "direct runtime read of private inputs denied (no sudo used)"

# Read the existing bootstrap provenance as the actual runtime UID, not root.
/usr/bin/python3 -I -B - "$commit" <<'PY'
from pathlib import Path
import json, re, sqlite3, sys
db = Path("/var/lib/agent-bridge/interactive/bridge.sqlite")
manifest = json.loads((Path("/opt/agent-bridge/releases") / sys.argv[1] / "manifest.json").read_text())
conn = sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=5)
try:
    values = dict(conn.execute("SELECT key, value FROM settings WHERE key IN (?, ?)",
                              ("agent_bridge_installation_id", "agent_bridge_database_provenance")))
    ident = values["agent_bridge_installation_id"]
    prov = json.loads(values["agent_bridge_database_provenance"])
    file = json.loads(Path(str(db) + ".provenance.json").read_text())
    assert re.fullmatch(r"install-[0-9a-f]{32}", ident)
    assert prov["schemaVersion"] == 1 and prov["source"] == "fresh-install"
    assert prov["role"] == "interactive" and prov["path"] == str(db) and prov["installationId"] == ident
    assert all(file[k] == prov[k] for k in ("schemaVersion", "source", "role", "path", "installationId", "createdAt"))
    assert re.fullmatch(r"[0-9a-f]{64}", file["databaseSha256"])
    assert conn.execute("PRAGMA user_version").fetchone() == (manifest["database_schema_version"],)
    assert conn.execute("SELECT COUNT(*) FROM bridge_runs").fetchone() == (0,)
finally:
    conn.close()
print("runtime read-only bootstrap provenance, matching schema, and zero Runs: verified")
PY

sudo -n -l > "$bootstrap/sudo-after"
[[ "$policy_before" == "$(sudo_policy_hash)" ]] && cmp -s "$bootstrap/sudo-before" "$bootstrap/sudo-after" ||
  { echo "installed proof failed: sudo policy changed" >&2; exit 1; }
echo "existing sudoers policy unchanged; no dedicated transient launch authority claimed or exercised"
