#!/usr/bin/env bash
set -euo pipefail

if [[ $# -eq 1 && ( "$1" == "--help" || "$1" == "-h" ) ]]; then
  printf '%s\n' 'Usage: bash scripts/install.sh [--non-interactive] [--skip-cli-install]
Install a source deployment and bundled Skills. Use --skip-cli-install to leave native CLI installation unchanged.'
  exit 0
fi

for arg in "$@"; do
  case "$arg" in
    --non-interactive|--skip-cli-install) ;;
    *) echo "Unknown install option: $arg" >&2; exit 2 ;;
  esac
done

if (( EUID == 0 )); then
  echo "Run the source installer from the non-root target account; it uses sudo for host operations." >&2
  exit 1
fi

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SYSTEMD_DIR="/etc/systemd/system"
DEFAULTS_DIR="/etc/default"
# Security floors per supported Node.js line (October 2026 security releases).
NODE_SECURITY_FLOORS="24.22.1 26.12.1"
node_version_admitted() {
  local version="$1" floor major minor patch floor_major floor_minor floor_patch
  [[ "$version" =~ ^v?([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || return 1
  major=$((10#${BASH_REMATCH[1]})); minor=$((10#${BASH_REMATCH[2]})); patch=$((10#${BASH_REMATCH[3]}))
  for floor in $NODE_SECURITY_FLOORS; do
    IFS=. read -r floor_major floor_minor floor_patch <<<"$floor"
    if (( major == floor_major )); then
      (( minor > floor_minor || (minor == floor_minor && patch >= floor_patch) ))
      return
    fi
  done
  return 1
}
TARGET_USER="${SUDO_USER:-${USER}}"
TARGET_HOME="$(getent passwd "${TARGET_USER}" | cut -d: -f6)"

# Resolve node: explicit env var → PATH → nvm directory under the target user's home
if [[ -z "${NODE_BIN:-}" ]]; then
  if command -v node >/dev/null 2>&1; then
    NODE_BIN="$(command -v node)"
  else
    NODE_BIN="$(find "${TARGET_HOME}/.nvm/versions/node" -maxdepth 3 -name node -type f 2>/dev/null | sort -t/ -k7 -V | tail -1 || true)"
  fi
fi
DEFAULT_AGENT_BRIDGE_SKILLS="red-green-refactor-tdd,requirements-to-acceptance,release-readiness-review,systematic-debugging,code-simplification,delivery-directives,manage-skills,manage-mcp,ui-engineering,git-sandbox,cli-auth-telegram,autonomous-work,sensors,engineering-retro,scheduled-routines,workstream-delegation"

# Parse flags
NON_INTERACTIVE=0
SKIP_CLI_INSTALL=0
for _arg in "$@"; do
  case "${_arg}" in
    --non-interactive) NON_INTERACTIVE=1 ;;
    --skip-cli-install) SKIP_CLI_INSTALL=1 ;;
  esac
done

cat <<'EOF'
agent-bridge install
- shared config reads: /etc/default/agent-bridge-shared  (paths, sensors, allowed users)
- interactive Telegram reads /etc/default/agent-bridge-interactive (when configured)
- provider ACP commands and authentication are shared across supported surfaces
- bundled shared skills are installed into native CLI skill directories by default
EOF

require_node() {
  if [[ -z "${NODE_BIN}" || ! -x "${NODE_BIN}" ]]; then
    echo "A patched Node.js runtime is required (minimum per line: ${NODE_SECURITY_FLOORS})." >&2
    exit 1
  fi

  local version
  version="$("${NODE_BIN}" -p 'process.versions.node')"
  if ! node_version_admitted "${version}"; then
    echo "Node.js ${version} at ${NODE_BIN} is unsupported or has known vulnerabilities. Required minimum per line: ${NODE_SECURITY_FLOORS}." >&2
    exit 1
  fi
}

ensure_target_user() {
  if [[ -z "${TARGET_USER}" || -z "${TARGET_HOME}" ]]; then
    echo "Unable to resolve the target user and home directory." >&2
    exit 1
  fi
}

env_file_get() {
  local file="$1" key="$2"
  [[ -f "${file}" ]] || return 0
  awk -F= -v key="${key}" '
    $0 !~ /^[[:space:]]*#/ && $1 == key {
      sub(/^[^=]*=/, "");
      print;
      exit
    }
  ' "${file}"
}


seed_from_env_file() {
  local file="$1"
  local key value
  for key in BRIDGE_ROOT_DIR BRIDGE_PROJECT_DIR BRIDGE_CURRENT_RELEASE_DIR \
              TELEGRAM_ALLOWED_USER_IDS TELEGRAM_ALLOWED_USER_ID \
               TELEGRAM_BOT_TOKEN_INTERACTIVE \
              AGY_ACP_COMMAND AGY_ACP_ARGS \
              CLAUDE_ACP_COMMAND CLAUDE_ACP_ARGS \
              CODEX_ACP_COMMAND CODEX_ACP_ARGS \
              GROK_ACP_COMMAND GROK_ACP_ARGS \
              CURSOR_ACP_COMMAND CURSOR_ACP_ARGS \
              CODEX_PROJECT_DIR ANTIGRAVITY_PROJECT_DIR CLAUDE_PROJECT_DIR \
              AGENT_BRIDGE_SKILLS AGENT_BRIDGE_SKILL_LINK_MODE \
              BRIDGE_EXECUTION_MODE POLL_INTERVAL_MS FETCH_TIMEOUT_MS \
              AGENT_BRIDGE_SOUL_PATH AGENT_BRIDGE_SOUL_MODE \
              AGENT_BRIDGE_AUTONOMY_DIR AGENT_BRIDGE_AUTONOMY_DB_PATH AGENT_BRIDGE_AUTONOMY_MAX_CYCLES \
              AGENT_BRIDGE_SENSOR_CONFIG BRIDGE_RUN_INGRESS_SOCKET BRIDGE_RUN_INGRESS_TOKEN \
              DISCORD_BOT_TOKEN DISCORD_APPLICATION_ID DISCORD_GUILD_ID DISCORD_ALLOWED_USER_IDS \
              DISCORD_CLI CLI_COMMAND CLI_MODEL_PREFERENCE INTERACTIVE_DEFAULT_CLI INTERACTIVE_CLI_CHAIN; do
    value="$(env_file_get "${file}" "${key}")"
    if [[ -n "${value}" && -z "${!key:-}" ]]; then
      export "${key}=${value}"
    fi
  done
  # Normalise singular alias → plural
  if [[ -z "${TELEGRAM_ALLOWED_USER_IDS:-}" && -n "${TELEGRAM_ALLOWED_USER_ID:-}" ]]; then
    export TELEGRAM_ALLOWED_USER_IDS="${TELEGRAM_ALLOWED_USER_ID}"
  fi
  if [[ -z "${DISCORD_ALLOWED_USER_IDS:-}" && -n "${DISCORD_ALLOWED_USER_ID:-}" ]]; then
    export DISCORD_ALLOWED_USER_IDS="${DISCORD_ALLOWED_USER_ID}"
  fi
}

# write_env_file <example> <target>
# Reads the example line-by-line. For each KEY= line, substitutes the current
# shell value if set; otherwise keeps the example's default verbatim.
write_env_file() {
  local example="$1"
  local target="$2"
  local tmpfile
  tmpfile="$(mktemp)"
  while IFS= read -r line || [[ -n "${line}" ]]; do
    if [[ "${line}" =~ ^([A-Z_][A-Z0-9_]*)= ]]; then
      local key="${BASH_REMATCH[1]}"
      local envval="${!key:-}"
      if [[ -n "${envval}" ]]; then
        printf '%s=%s\n' "${key}" "${envval}"
      else
        printf '%s\n' "${line}"
      fi
    else
      printf '%s\n' "${line}"
    fi
  done < "${example}" > "${tmpfile}"
  mv "${tmpfile}" "${target}"
  echo "  wrote ${target}"
}

seed_from_env_file "${REPO_DIR}/.env.shared"
seed_from_env_file "${REPO_DIR}/.env.discord-interactive"

# Migrate only the removed 1.4.5 adapter settings; preserve other explicit overrides.
case "${AGY_ACP_COMMAND:-}" in
  agy_acp_server.par|*/agy_acp_server.par) unset AGY_ACP_COMMAND ;;
esac
if [[ "${AGY_ACP_ARGS:-}" == "--uid=" ]]; then AGY_ACP_ARGS=acp; fi

prompt() {
  local var="$1" label="$2" default="${3:-}"
  local current="${!var:-}"
  if [[ -n "${current}" ]]; then
    return
  fi
  if [[ "${NON_INTERACTIVE}" == "1" ]]; then
    # Use default silently, or leave empty (required vars will be caught by ensure_var)
    export "${var}=${default}"
    return
  fi
  if [[ -n "${default}" ]]; then
    read -r -p "${label} [${default}]: " current || true
    current="${current:-$default}"
  else
    read -r -p "${label}: " current || true
  fi
  export "${var}=${current}"
}

ensure_var() {
  local var="$1" label="$2"
  if [[ -z "${!var:-}" ]]; then
    echo "Error: Missing required value for ${label}." >&2
    if [[ "${NON_INTERACTIVE}" == "1" ]]; then
      echo "  Set it via the environment before calling install.sh --non-interactive." >&2
    fi
    exit 1
  fi
}

prompt BRIDGE_ROOT_DIR    "Bridge root directory"    "${TARGET_HOME}"
prompt BRIDGE_PROJECT_DIR "Bridge project directory" "${REPO_DIR}"
prompt BRIDGE_CURRENT_RELEASE_DIR "Active release pointer" "/opt/agent-bridge/releases/current"
prompt TELEGRAM_ALLOWED_USER_IDS  "Telegram allowed user IDs (comma-separated)"
prompt TELEGRAM_BOT_TOKEN_INTERACTIVE "Interactive bot token (leave blank to skip)"
prompt DISCORD_BOT_TOKEN              "Discord bot token (leave blank to skip)"
prompt DISCORD_APPLICATION_ID         "Discord application ID (leave blank to skip)"
prompt DISCORD_ALLOWED_USER_IDS       "Discord allowed user IDs (leave blank to skip)"
prompt DISCORD_GUILD_ID               "Discord guild ID (optional, leave blank for global commands)"
prompt CODEX_ACP_COMMAND   "Codex ACP command"   "${REPO_DIR}/node_modules/.bin/codex-acp"
prompt CLAUDE_ACP_COMMAND  "Claude ACP command"  "${REPO_DIR}/node_modules/.bin/claude-agent-acp"
prompt GROK_ACP_COMMAND "Grok ACP command" "${REPO_DIR}/node_modules/.bin/grok"
prompt AGY_ACP_COMMAND "Agy ACP command" "${AGENT_BRIDGE_AGY_ACP_LINK:-/usr/local/bin/agy}"
prompt CURSOR_ACP_COMMAND "Cursor ACP command" "$(command -v cursor-agent 2>/dev/null || echo cursor-agent)"
prompt CODEX_PROJECT_DIR       "Codex working directory (blank = BRIDGE_PROJECT_DIR)"       ""
prompt ANTIGRAVITY_PROJECT_DIR "Antigravity working directory (blank = BRIDGE_PROJECT_DIR)" ""
prompt CLAUDE_PROJECT_DIR      "Claude working directory (blank = BRIDGE_PROJECT_DIR)"      ""
prompt AGENT_BRIDGE_SKILLS "Bundled skills to install (comma-separated, none = skip)" "${DEFAULT_AGENT_BRIDGE_SKILLS}"
prompt AGENT_BRIDGE_SKILL_LINK_MODE "Shared skill link mode (symlink|copy)" "symlink"
prompt BRIDGE_EXECUTION_MODE "Execution mode (safe|trusted)" "trusted"
prompt POLL_INTERVAL_MS      "Poll interval ms"               "1000"

ensure_var BRIDGE_ROOT_DIR           "Bridge root directory"
ensure_var BRIDGE_PROJECT_DIR        "Bridge project directory"
ensure_var BRIDGE_CURRENT_RELEASE_DIR "Active release pointer"
ensure_var TELEGRAM_ALLOWED_USER_IDS "Telegram allowed user IDs"
ensure_var BRIDGE_EXECUTION_MODE     "Execution mode"

install_shared_skills() {
  local skills_csv="${AGENT_BRIDGE_SKILLS:-${DEFAULT_AGENT_BRIDGE_SKILLS}}"
  local link_mode="${AGENT_BRIDGE_SKILL_LINK_MODE:-symlink}"
  if [[ -z "${skills_csv}" || "${skills_csv}" == "none" || "${skills_csv}" == "skip" ]]; then
    return
  fi
  if [[ ",${skills_csv}," != *",autonomous-work,"* ]]; then
    skills_csv="${skills_csv},autonomous-work"
  fi
  if [[ ",${skills_csv}," != *",scheduled-routines,"* ]]; then
    skills_csv="${skills_csv},scheduled-routines"
  fi
  if [[ ",${skills_csv}," != *",sensors,"* ]]; then
    skills_csv="${skills_csv},sensors"
  fi
  if [[ "${link_mode}" != "symlink" && "${link_mode}" != "copy" ]]; then
    echo "Invalid AGENT_BRIDGE_SKILL_LINK_MODE: ${link_mode}" >&2
    exit 1
  fi

  IFS=',' read -r -a skills <<< "${skills_csv}"
  for skill in "${skills[@]}"; do
    skill="$(echo "${skill}" | xargs)"
    [[ -n "${skill}" ]] || continue
    if [[ "${skill}" == "advisor" ]]; then
      echo "Skipping retired Advisor skill"
      continue
    fi
    echo "Installing shared skill: ${skill} (${link_mode})"
    if [[ "${USER}" == "${TARGET_USER}" ]]; then
      (cd "${REPO_DIR}" && SHARED_MEMORY_HOME="${TARGET_HOME}" "${NODE_BIN}" ./node_modules/tsx/dist/cli.mjs scripts/skill-manager.ts install "${skill}" --force --keep-user-owned --link-mode "${link_mode}")
    else
      sudo -u "${TARGET_USER}" env HOME="${TARGET_HOME}" SHARED_MEMORY_HOME="${TARGET_HOME}" NODE_BIN="${NODE_BIN}" \
        bash -c 'cd "$1" && "$NODE_BIN" ./node_modules/tsx/dist/cli.mjs scripts/skill-manager.ts install "$2" --force --keep-user-owned --link-mode "$3"' bash "${REPO_DIR}" "${skill}" "${link_mode}"
    fi
  done
  # Retired bundled skill: remove only a bundled-owned projection through the
  # ownership-aware uninstall path. User-owned or absent entries are left alone.
  if [[ "${USER}" == "${TARGET_USER}" ]]; then
    (cd "${REPO_DIR}" && SHARED_MEMORY_HOME="${TARGET_HOME}" "${NODE_BIN}" ./node_modules/tsx/dist/cli.mjs scripts/skill-manager.ts uninstall advisor) >/dev/null 2>&1 || true
  else
    sudo -u "${TARGET_USER}" env HOME="${TARGET_HOME}" SHARED_MEMORY_HOME="${TARGET_HOME}" NODE_BIN="${NODE_BIN}" \
      bash -c 'cd "$1" && "$NODE_BIN" ./node_modules/tsx/dist/cli.mjs scripts/skill-manager.ts uninstall advisor' bash "${REPO_DIR}" >/dev/null 2>&1 || true
  fi
}

mkdir -p "${DEFAULTS_DIR}"

install_unit() {
  local name="$1"
  sed -e "s/BRIDGE_USER/${TARGET_USER}/g" \
      "${REPO_DIR}/systemd/${name}.service" \
    | sudo tee "${SYSTEMD_DIR}/${name}.service" > /dev/null
  sudo chmod 0644 "${SYSTEMD_DIR}/${name}.service"
}

install_timer() {
  local name="$1"
  sed -e "s/BRIDGE_USER/${TARGET_USER}/g" \
      "${REPO_DIR}/systemd/${name}.timer" \
    | sudo tee "${SYSTEMD_DIR}/${name}.timer" > /dev/null
  sudo chmod 0644 "${SYSTEMD_DIR}/${name}.timer"
}

# Returns the path to a binary from PATH only (CLIs are external global installs)
resolve_binary() {
  local binary="$1"
  if command -v "${binary}" >/dev/null 2>&1; then
    command -v "${binary}"
    return
  fi
  echo ""
}

require_node
ensure_target_user
if [[ "${SKIP_CLI_INSTALL}" != "1" ]]; then
  (cd "${REPO_DIR}" && npm install)
  (cd "${REPO_DIR}" && npm run build)
  (cd "${REPO_DIR}" && node_modules/.bin/tsx scripts/exportAcpRegistry.ts --output dist/providers/acpRegistry.locked.json)
  sudo /bin/bash "${REPO_DIR}/scripts/install-opencode-acp.sh"
  if [[ "${USER}" == "${TARGET_USER}" ]]; then
    AGENT_BRIDGE_CURSOR_ACP_USER="${TARGET_USER}" HOME="${TARGET_HOME}" \
      /bin/bash "${REPO_DIR}/scripts/install-cursor-acp.sh"
  else
    sudo -u "${TARGET_USER}" env AGENT_BRIDGE_CURSOR_ACP_USER="${TARGET_USER}" HOME="${TARGET_HOME}" \
      /bin/bash "${REPO_DIR}/scripts/install-cursor-acp.sh"
  fi
  CURSOR_ACP_COMMAND="${CURSOR_ACP_COMMAND:-${TARGET_HOME}/.local/bin/cursor-agent}"
  install_shared_skills
elif [[ -n "${AGENT_BRIDGE_SKILLS:-}" ]]; then
  install_shared_skills
fi

ensure_var CODEX_ACP_COMMAND   "Codex ACP command"
ensure_var CLAUDE_ACP_COMMAND  "Claude ACP command"
ensure_var GROK_ACP_COMMAND "Grok ACP command"
ensure_var AGY_ACP_COMMAND  "Agy ACP command"
ensure_var CURSOR_ACP_COMMAND "Cursor ACP command"

# Write local .env.* files from examples (machine-specific values substituted in)
echo "Writing local env files..."
write_env_file "${REPO_DIR}/.env.shared.example"      "${REPO_DIR}/.env.shared"
if [[ -n "${DISCORD_BOT_TOKEN:-}" ]]; then
  write_env_file "${REPO_DIR}/.env.discord-interactive.example" "${REPO_DIR}/.env.discord-interactive"
fi

write_optional_env() {
  local key="$1"
  if declare -p "${key}" >/dev/null 2>&1; then
    printf '%s=%s\n' "${key}" "${!key}"
  fi
}

# Write shared defaults loaded by all services
_write_shared_defaults() {
  local dest="${DEFAULTS_DIR}/agent-bridge-shared"
  {
    echo "BRIDGE_ROOT_DIR=${BRIDGE_ROOT_DIR}"
    echo "BRIDGE_PROJECT_DIR=${BRIDGE_PROJECT_DIR}"
    echo "NODE_BIN=${NODE_BIN}"
    echo "TELEGRAM_ALLOWED_USER_IDS=${TELEGRAM_ALLOWED_USER_IDS}"
    echo "BRIDGE_EXECUTION_MODE=${BRIDGE_EXECUTION_MODE}"
    echo "BRIDGE_ASYNC_ENABLED=true"
    echo "POLL_INTERVAL_MS=${POLL_INTERVAL_MS:-1000}"
    echo "FETCH_TIMEOUT_MS=${FETCH_TIMEOUT_MS:-45000}"
    [[ -n "${AGENT_BRIDGE_SOUL_PATH:-}" ]]  && echo "AGENT_BRIDGE_SOUL_PATH=${AGENT_BRIDGE_SOUL_PATH}"
    [[ -n "${AGENT_BRIDGE_SOUL_MODE:-}" ]]  && echo "AGENT_BRIDGE_SOUL_MODE=${AGENT_BRIDGE_SOUL_MODE}"
    [[ -n "${AGENT_BRIDGE_AUTONOMY_DIR:-}" ]] && echo "AGENT_BRIDGE_AUTONOMY_DIR=${AGENT_BRIDGE_AUTONOMY_DIR}"
    [[ -n "${AGENT_BRIDGE_AUTONOMY_DB_PATH:-}" ]] && echo "AGENT_BRIDGE_AUTONOMY_DB_PATH=${AGENT_BRIDGE_AUTONOMY_DB_PATH}"
    [[ -n "${AGENT_BRIDGE_AUTONOMY_MAX_CYCLES:-}" ]] && echo "AGENT_BRIDGE_AUTONOMY_MAX_CYCLES=${AGENT_BRIDGE_AUTONOMY_MAX_CYCLES}"
    [[ -n "${CODEX_ACP_COMMAND:-}" ]] && echo "CODEX_ACP_COMMAND=${CODEX_ACP_COMMAND}"
    [[ -n "${CODEX_ACP_ARGS:-}" ]] && echo "CODEX_ACP_ARGS=${CODEX_ACP_ARGS}"
    [[ -n "${CLAUDE_ACP_COMMAND:-}" ]] && echo "CLAUDE_ACP_COMMAND=${CLAUDE_ACP_COMMAND}"
    [[ -n "${GROK_ACP_COMMAND:-}" ]] && echo "GROK_ACP_COMMAND=${GROK_ACP_COMMAND}"
    [[ -n "${CLAUDE_ACP_ARGS:-}" ]] && echo "CLAUDE_ACP_ARGS=${CLAUDE_ACP_ARGS}"
    [[ -n "${AGY_ACP_COMMAND:-}" ]] && echo "AGY_ACP_COMMAND=${AGY_ACP_COMMAND}"
    [[ -n "${AGY_ACP_ARGS:-}" ]] && echo "AGY_ACP_ARGS=${AGY_ACP_ARGS}"
    [[ -n "${CURSOR_ACP_COMMAND:-}" ]] && echo "CURSOR_ACP_COMMAND=${CURSOR_ACP_COMMAND}"
    [[ -n "${CURSOR_ACP_ARGS:-}" ]] && echo "CURSOR_ACP_ARGS=${CURSOR_ACP_ARGS}"
    [[ -n "${AGENT_BRIDGE_SENSOR_CONFIG:-}" ]] && echo "AGENT_BRIDGE_SENSOR_CONFIG=${AGENT_BRIDGE_SENSOR_CONFIG}"
    true
  } | sudo tee "${dest}" > /dev/null
  echo "  wrote ${dest}"
}

_write_release_defaults() {
  local dest="${DEFAULTS_DIR}/agent-bridge-release"
  {
    echo "BRIDGE_CURRENT_RELEASE_DIR=${BRIDGE_CURRENT_RELEASE_DIR}"
  } | sudo tee "${dest}" > /dev/null
  sudo chmod 0644 "${dest}"
  echo "  wrote ${dest}"
}

_write_release_defaults
_write_shared_defaults
_write_interactive_defaults() {
  local dest="${DEFAULTS_DIR}/agent-bridge-interactive"
  {
    echo "BRIDGE_ENV_FILE=${dest}"
    echo "TELEGRAM_BOT_TOKEN_INTERACTIVE=${TELEGRAM_BOT_TOKEN_INTERACTIVE:-}"
    echo "INTERACTIVE_DEFAULT_CLI=${INTERACTIVE_DEFAULT_CLI:-codex}"
    echo "INTERACTIVE_CLI_CHAIN=${INTERACTIVE_CLI_CHAIN:-codex,claude,antigravity,grok,cursor}"
    echo "CODEX_ACP_COMMAND=${CODEX_ACP_COMMAND}"
    echo "CLAUDE_ACP_COMMAND=${CLAUDE_ACP_COMMAND}"
    echo "GROK_ACP_COMMAND=${GROK_ACP_COMMAND}"
    echo "AGY_ACP_COMMAND=${AGY_ACP_COMMAND}"
    echo "CURSOR_ACP_COMMAND=${CURSOR_ACP_COMMAND:-cursor-agent}"
    [[ -n "${CODEX_ACP_ARGS:-}" ]] && echo "CODEX_ACP_ARGS=${CODEX_ACP_ARGS}"
    [[ -n "${CLAUDE_ACP_ARGS:-}" ]] && echo "CLAUDE_ACP_ARGS=${CLAUDE_ACP_ARGS}"
    [[ -n "${CURSOR_ACP_ARGS:-}" ]] && echo "CURSOR_ACP_ARGS=${CURSOR_ACP_ARGS}"
    echo "DB_PATH=${DB_PATH:-${BRIDGE_ROOT_DIR}/runtime/agent-bridge/interactive/bridge.sqlite}"
    [[ -n "${AGENT_BRIDGE_SENSOR_CONFIG:-}" ]] && echo "AGENT_BRIDGE_SENSOR_CONFIG=${AGENT_BRIDGE_SENSOR_CONFIG}"
    [[ -n "${BRIDGE_RUN_INGRESS_SOCKET:-}" ]] && echo "BRIDGE_RUN_INGRESS_SOCKET=${BRIDGE_RUN_INGRESS_SOCKET}"
    [[ -n "${BRIDGE_RUN_INGRESS_TOKEN:-}" ]] && echo "BRIDGE_RUN_INGRESS_TOKEN=${BRIDGE_RUN_INGRESS_TOKEN}"
    true
  } | sudo tee "${dest}" > /dev/null
  echo "  wrote ${dest}"
}

_write_discord_defaults() {
  local bot="$1"
  local dest="${DEFAULTS_DIR}/agent-bridge-${bot}"

  {
    echo "BRIDGE_ENV_FILE=${dest}"
    echo "DISCORD_BOT_TOKEN=${DISCORD_BOT_TOKEN:-}"
    echo "DISCORD_APPLICATION_ID=${DISCORD_APPLICATION_ID:-}"
    [[ -n "${DISCORD_GUILD_ID:-}" ]] && echo "DISCORD_GUILD_ID=${DISCORD_GUILD_ID}"
    [[ -n "${DISCORD_ALLOWED_USER_IDS:-}" ]] && echo "DISCORD_ALLOWED_USER_IDS=${DISCORD_ALLOWED_USER_IDS}"
    if [[ "${bot}" == "discord" ]]; then
      echo "DISCORD_CLI=${DISCORD_CLI:-claude}"
      echo "CLI_COMMAND=${CLI_COMMAND:-claude}"
      [[ -n "${CLI_MODEL_PREFERENCE:-}" ]] && echo "CLI_MODEL_PREFERENCE=${CLI_MODEL_PREFERENCE}"
    else
      echo "INTERACTIVE_DEFAULT_CLI=${INTERACTIVE_DEFAULT_CLI:-codex}"
      echo "INTERACTIVE_CLI_CHAIN=${INTERACTIVE_CLI_CHAIN:-codex,claude,antigravity,grok,cursor}"
      echo "CODEX_ACP_COMMAND=${CODEX_ACP_COMMAND}"
      echo "CLAUDE_ACP_COMMAND=${CLAUDE_ACP_COMMAND}"
      echo "GROK_ACP_COMMAND=${GROK_ACP_COMMAND}"
      echo "AGY_ACP_COMMAND=${AGY_ACP_COMMAND}"
      echo "CURSOR_ACP_COMMAND=${CURSOR_ACP_COMMAND:-cursor-agent}"
      [[ -n "${CODEX_ACP_ARGS:-}" ]] && echo "CODEX_ACP_ARGS=${CODEX_ACP_ARGS}"
      [[ -n "${CLAUDE_ACP_ARGS:-}" ]] && echo "CLAUDE_ACP_ARGS=${CLAUDE_ACP_ARGS}"
      [[ -n "${CURSOR_ACP_ARGS:-}" ]] && echo "CURSOR_ACP_ARGS=${CURSOR_ACP_ARGS}"
      echo "BRIDGE_EXECUTION_MODE=${BRIDGE_EXECUTION_MODE:-trusted}"
    fi
    true
  } | sudo tee "${dest}" > /dev/null
  echo "  wrote ${dest}"
}

if [[ -n "${TELEGRAM_BOT_TOKEN_INTERACTIVE:-}" ]]; then
  _write_interactive_defaults
  install_unit agent-bridge-interactive
fi
# Ops housekeeping — not gated by any bot token, always installed.
install_unit agent-bridge-tmp-cleanup
install_timer agent-bridge-tmp-cleanup

UNITS_TO_ENABLE="agent-bridge-tmp-cleanup.timer"
if [[ -n "${TELEGRAM_BOT_TOKEN_INTERACTIVE:-}" ]]; then
  UNITS_TO_ENABLE="${UNITS_TO_ENABLE} agent-bridge-interactive"
fi
if [[ -n "${DISCORD_BOT_TOKEN:-}" ]]; then
  _write_discord_defaults discord-interactive
  install_unit agent-bridge-discord-interactive
  UNITS_TO_ENABLE="${UNITS_TO_ENABLE} agent-bridge-discord-interactive"
fi

echo "Converging release-owned voice transcription component..."
sudo /usr/bin/env AGENT_BRIDGE_STT_ROOT="/opt/agent-bridge/host-components/voice-stt" \
  /bin/bash "${REPO_DIR}/scripts/install-voice-stt.sh"

sudo systemctl daemon-reload
# Enable only. Pointer activation is a separate guarded operation and service
# startup must not happen until the canonical pointer and its manifest have
# been validated by the rollout helper.
# shellcheck disable=SC2086
sudo systemctl enable ${UNITS_TO_ENABLE}

echo "Installed and enabled, not started: ${UNITS_TO_ENABLE}"
echo "Defaults written to ${DEFAULTS_DIR}/"
if [[ -n "${AGENT_BRIDGE_SKILLS:-}" && "${AGENT_BRIDGE_SKILLS}" != "none" && "${AGENT_BRIDGE_SKILLS}" != "skip" ]]; then
  echo "Shared skills installed: ${AGENT_BRIDGE_SKILLS}"
fi
