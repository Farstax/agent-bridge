#!/usr/bin/env bash
set -euo pipefail

if [[ $# -eq 1 && ( "$1" == "--help" || "$1" == "-h" ) ]]; then
  printf '%s\n' 'Usage: bash scripts/upgrade.sh [--update | --clis-only | --skip-cli-install]
Update source deployment, optionally update/qualify CLIs only or skip CLI installation.'
  exit 0
fi

if [[ $# -gt 1 || ( $# -eq 1 && "$1" != "--update" && "$1" != "--clis-only" && "$1" != "--skip-cli-install" ) ]]; then
  echo "Unknown upgrade option; see --help" >&2
  exit 2
fi

if (( EUID == 0 )); then
  echo "Run the source upgrade from the non-root target account; it uses sudo for host operations." >&2
  exit 1
fi

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SYSTEMD_DIR="/etc/systemd/system"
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
TARGET_USER="${SUDO_USER:-$(whoami)}"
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

if [[ -z "${NODE_BIN}" ]]; then
  echo "node not found on PATH" >&2
  exit 1
fi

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

run_as_target_user() {
  if [[ "${USER}" == "${TARGET_USER}" ]]; then
    "$@"
  else
    sudo -u "${TARGET_USER}" env HOME="${TARGET_HOME}" PATH="${PATH}" "$@"
  fi
}

# The qualifier needs the same effective provider service policy the real
# systemd service gets (execution mode, timeouts), but it must run as the
# unprivileged target user for provider auth (~/.codex, ~/.gemini, ...).
# Root-owned service EnvironmentFiles stay unreadable to that user by design,
# so resolve the policy once here (while still privileged) and forward it
# explicitly instead of letting the unprivileged qualifier try to re-read
# files it cannot access.
run_qualifier_as_target_user() {
  local provider="$1"
  shift
  if [[ "${USER}" == "${TARGET_USER}" ]]; then
    "$@"
    return
  fi
  local -a env_pairs=()
  local resolved
  if resolved="$("${NODE_BIN}" "${REPO_DIR}/node_modules/tsx/dist/cli.mjs" "${REPO_DIR}/scripts/provider-qualification.ts" --provider "${provider}" --print-env 2>/dev/null)"; then
    while IFS= read -r line; do
      [[ -n "${line}" ]] && env_pairs+=("${line}")
    done <<< "${resolved}"
  fi
  # HOME/PATH last so the target user's own identity always wins over
  # whatever the resolved policy's operational-key allowlist captured.
  sudo -u "${TARGET_USER}" env "${env_pairs[@]}" HOME="${TARGET_HOME}" PATH="${PATH}" "$@"
}

npm_pkg_version() {
  local listing
  listing="$(npm list -g "${1}" --depth=0 2>/dev/null || true)"
  printf '%s\n' "${listing}" \
    | grep "${1}@" \
    | head -1 \
    | sed 's/.*@//' \
    | tr -d '[:space:]' || true
}

cli_command_version() {
  local command="$1" raw
  local configured=""
  case "${command}" in
    claude) configured="${CLAUDE_ACP_COMMAND:-${REPO_DIR}/node_modules/.bin/claude-agent-acp}" ;;
    codex) configured="${CODEX_ACP_COMMAND:-${REPO_DIR}/node_modules/.bin/codex-acp}" ;;
    grok) configured="${GROK_ACP_COMMAND:-${REPO_DIR}/node_modules/.bin/grok}" ;;
    agy) configured="${AGY_ACP_COMMAND:-}" ;;
    cursor) configured="${CURSOR_ACP_COMMAND:-cursor-agent}" ;;
  esac
  if [[ -n "${configured}" ]]; then
    command="${configured}"
  elif ! command -v "${command}" >/dev/null 2>&1; then
    return 0
  fi
  raw="$(run_as_target_user "${command}" --version 2>/dev/null || true)"
  printf '%s\n' "${raw}" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?' | head -1 || true
}

qualification_bridge_commit() {
  local configured="${AGENT_BRIDGE_COMMIT:-${BRIDGE_COMMIT:-${BRIDGE_RELEASE_COMMIT:-}}}"
  if [[ -n "${configured}" ]]; then
    printf '%s\n' "${configured}"
    return
  fi
  if [[ "$(basename "${REPO_DIR}")" =~ ^[0-9a-f]{40}$ ]]; then
    basename "${REPO_DIR}"
    return
  fi
  git -C "${REPO_DIR}" rev-parse HEAD 2>/dev/null || printf '%s\n' unknown
}

qualify_provider_if_needed() {
  local provider="$1" before="$2" after="$3"
  local qualifier="${REPO_DIR}/scripts/provider-qualification.ts"
  local tsx="${REPO_DIR}/node_modules/tsx/dist/cli.mjs"
  if [[ ! -f "${qualifier}" || ! -f "${tsx}" ]]; then
    echo "provider qualification unavailable for ${provider}; runtime payload is incomplete" >&2
    return 2
  fi

  local args=(
    "${NODE_BIN}" "${tsx}" "${qualifier}"
    --provider "${provider}"
    --expected-version "${after}"
    --bridge-commit "$(qualification_bridge_commit)"
    --if-needed
  )
  if [[ -n "${before}" ]]; then
    args+=(--previous-version "${before}")
  fi

  echo "[qualification] ${provider} ${after}"
  local output status
  if output="$(run_qualifier_as_target_user "${provider}" "${args[@]}")"; then
    status=0
  else
    status=$?
  fi
  if [[ -n "${output}" ]]; then
    printf '%s\n' "${output}"
  fi
  if [[ "${status}" == "0" ]]; then
    return 0
  fi
  if [[ "${status}" == "1"
        && "${output}" == *"\"provider\":\"${provider}\""*
        && "${output}" == *"\"overall\":\"fail\""* ]]; then
    # Exit 1 plus the qualifier's fail JSON means the failed evidence was
    # produced successfully. Keep the installed CLI for diagnosis.
    echo "[qualification] ${provider} ${after}: FAILED — provider marked degraded; no automatic rollback" >&2
    return 0
  fi
  echo "[qualification] ${provider} ${after}: qualification runner failed (exit ${status})" >&2
  return "${status}"
}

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

converge_voice_stt() {
  echo "[update] Converging release-owned voice transcription component..."
  sudo /usr/bin/env AGENT_BRIDGE_STT_ROOT="/opt/agent-bridge/host-components/voice-stt" \
    /bin/bash "${REPO_DIR}/scripts/install-voice-stt.sh"
}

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
  if [[ -z "${TARGET_HOME}" ]]; then
    echo "Unable to resolve target home for ${TARGET_USER}" >&2
    exit 1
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

require_node

# ── --update mode: update CLIs + qualify + build + test + safe restart ────────
# Does NOT reinstall systemd units.
if [[ "${1:-}" == "--update" ]]; then
  before_codex="$(cli_command_version codex)"
  before_claude="$(cli_command_version claude)"
  before_agy="$(cli_command_version agy)"
  before_cursor="$(cli_command_version cursor)"

  echo "[update] Updating CLI packages..."
  if command -v npm >/dev/null 2>&1; then
    (cd "${REPO_DIR}" && npm install --include=dev)
    (cd "${REPO_DIR}" && npm run build)
    if [[ -n "${OPENCODE_ACP_COMMAND:-}" && "${OPENCODE_ACP_COMMAND}" != opencode ]]; then
      echo "[update] OpenCode ACP uses configured OPENCODE_ACP_COMMAND; leaving custom runtime unchanged."
    else
      (cd "${REPO_DIR}" && node_modules/.bin/tsx scripts/exportAcpRegistry.ts --output dist/providers/acpRegistry.locked.json)
      sudo /bin/bash "${REPO_DIR}/scripts/install-opencode-acp.sh"
    fi
  fi
  echo "[update] Agy ACP uses the host-installed agy_acp_server.par; not downloaded by upgrade."
  if [[ -n "${CURSOR_ACP_COMMAND:-}" ]]; then
    echo "[update] Cursor ACP uses configured CURSOR_ACP_COMMAND; leaving custom runtime unchanged."
  elif [[ -f "${REPO_DIR}/dist/providers/acpRegistry.js" ]]; then
    echo "[update] Converging the release-locked Cursor ACP binary..."
    run_as_target_user env AGENT_BRIDGE_CURSOR_ACP_USER="${TARGET_USER}" HOME="${TARGET_HOME}" \
      /bin/bash "${REPO_DIR}/scripts/install-cursor-acp.sh"
  else
    echo "[update] Cursor ACP installer unavailable until the release build exists; refusing mutable fallback." >&2
  fi

  after_claude="$(cli_command_version claude)"
  if [[ -z "${after_claude}" ]]; then
    echo "unable to verify active Claude runtime version after update" >&2
    exit 1
  fi
  qualify_provider_if_needed claude "${before_claude}" "${after_claude}"

  after_codex="$(cli_command_version codex)"
  [[ -z "${after_codex}" ]] || qualify_provider_if_needed codex "${before_codex}" "${after_codex}"
  after_agy="$(cli_command_version agy)"
  [[ -z "${after_agy}" ]] || qualify_provider_if_needed agy "${before_agy}" "${after_agy}"
  after_cursor="$(cli_command_version cursor)"
  [[ -z "${after_cursor}" ]] || qualify_provider_if_needed cursor "${before_cursor}" "${after_cursor}"

  echo "[update] Converging shared skills..."
  install_shared_skills

  if (cd "${REPO_DIR}" && npm run | grep -q '^  build$'); then
    echo "[update] Building bridge..."
    (cd "${REPO_DIR}" && npm run build)
  else
    echo "[update] No build script; skipping build"
  fi

  echo "[update] Running tests..."
  if ! (cd "${REPO_DIR}" && npm test); then
    echo "[update] Tests FAILED — aborting service restarts" >&2
    exit 1
  fi

  converge_voice_stt

  echo "[update] Restarting active services..."
  UPDATE_SERVICES=(
    agent-bridge-interactive
    agent-bridge-discord-interactive
    agent-bridge-slack-interactive
  )
  for svc in "${UPDATE_SERVICES[@]}"; do
    if systemctl is-active --quiet "${svc}" 2>/dev/null; then
      echo "[update]   Restarting ${svc}..."
      sudo systemctl restart "${svc}"
      sleep 2
      if systemctl is-active --quiet "${svc}"; then
        echo "[update]   ${svc}: running"
      else
        echo "[update]   ${svc}: FAILED — check: sudo journalctl -u ${svc} -n 50" >&2
      fi
    else
      echo "[update]   Skipping ${svc} (not active)"
    fi
  done

  echo "[update] Done"
  exit 0
fi

# ── --clis-only mode: upgrade npm CLIs, qualify installed contracts ───────────
if [[ "${1:-}" == "--clis-only" ]]; then
  if ! command -v npm >/dev/null 2>&1; then
    echo "npm not found" >&2
    exit 1
  fi

  updated_any=0
  claude_version="$(cli_command_version claude)"
  if [[ -z "${claude_version}" ]]; then
    echo "unable to verify release-owned Claude ACP runtime version" >&2
    exit 1
  fi
  echo "verified: claude-acp ${claude_version}"
  qualify_provider_if_needed claude "${claude_version}" "${claude_version}"

  if [[ "${updated_any}" == "0" ]]; then
    echo "no-op: CLIs already up to date; qualification cache verified"
  fi
  exit 0
fi

if [[ "${1:-}" != "--skip-cli-install" ]]; then
  if command -v npm >/dev/null 2>&1; then
    (cd "${REPO_DIR}" && npm install)
    install_shared_skills
  fi

  if [[ -x "${CODEX_ACP_COMMAND:-${REPO_DIR}/node_modules/.bin/codex-acp}" ]]; then
    run_as_target_user "${CODEX_ACP_COMMAND:-${REPO_DIR}/node_modules/.bin/codex-acp}" --version >/dev/null
  fi

  if [[ -x "${AGY_ACP_COMMAND:-}" ]]; then
    run_as_target_user "${AGY_ACP_COMMAND}" --version >/dev/null
  fi

  if [[ -x "${CLAUDE_ACP_COMMAND:-${REPO_DIR}/node_modules/.bin/claude-agent-acp}" ]]; then
    run_as_target_user "${CLAUDE_ACP_COMMAND:-${REPO_DIR}/node_modules/.bin/claude-agent-acp}" --version >/dev/null
  fi

  if [[ -x "${GROK_ACP_COMMAND:-${REPO_DIR}/node_modules/.bin/grok}" ]]; then
    run_as_target_user "${GROK_ACP_COMMAND:-${REPO_DIR}/node_modules/.bin/grok}" --version >/dev/null
  fi

  if [[ -x "${CURSOR_ACP_COMMAND:-}" ]] || command -v "${CURSOR_ACP_COMMAND:-cursor-agent}" >/dev/null 2>&1; then
    run_as_target_user "${CURSOR_ACP_COMMAND:-cursor-agent}" --version >/dev/null
  fi
elif [[ -n "${AGENT_BRIDGE_SKILLS:-}" && "${AGENT_BRIDGE_SKILLS}" != "none" && "${AGENT_BRIDGE_SKILLS}" != "skip" ]]; then
  install_shared_skills
fi

# Ops housekeeping — not gated by any bot token, always installed.
install_unit agent-bridge-tmp-cleanup
install_timer agent-bridge-tmp-cleanup

ensure_node_default() {
  local file="$1"
  if [[ ! -f "${file}" ]]; then
    return
  fi
  if grep -q '^NODE_BIN=' "${file}"; then
    sudo sed -i "s|^NODE_BIN=.*|NODE_BIN=${NODE_BIN}|" "${file}"
  else
    printf '\nNODE_BIN=%s\n' "${NODE_BIN}" | sudo tee -a "${file}" > /dev/null
  fi
}

UNITS_TO_ENABLE="agent-bridge-tmp-cleanup.timer"

INTERACTIVE_DEFAULTS="/etc/default/agent-bridge-interactive"
if [[ -f "${INTERACTIVE_DEFAULTS}" ]]; then
  install_unit agent-bridge-interactive
  ensure_node_default "${INTERACTIVE_DEFAULTS}"
  UNITS_TO_ENABLE="${UNITS_TO_ENABLE} agent-bridge-interactive"
fi

DISCORD_INT_DEFAULTS="/etc/default/agent-bridge-discord-interactive"
if [[ -f "${DISCORD_INT_DEFAULTS}" ]]; then
  install_unit agent-bridge-discord-interactive
  ensure_node_default "${DISCORD_INT_DEFAULTS}"
  UNITS_TO_ENABLE="${UNITS_TO_ENABLE} agent-bridge-discord-interactive"
fi

converge_voice_stt

sudo systemctl daemon-reload
# shellcheck disable=SC2086
sudo systemctl enable --now ${UNITS_TO_ENABLE}

echo "Installed and started: ${UNITS_TO_ENABLE}"
echo "Node: ${NODE_BIN}"
if [[ "${AGENT_BRIDGE_SKILLS:-${DEFAULT_AGENT_BRIDGE_SKILLS}}" != "none" && "${AGENT_BRIDGE_SKILLS:-${DEFAULT_AGENT_BRIDGE_SKILLS}}" != "skip" ]]; then
  echo "Shared skills installed for ${TARGET_USER}: ${AGENT_BRIDGE_SKILLS:-${DEFAULT_AGENT_BRIDGE_SKILLS}}"
fi
