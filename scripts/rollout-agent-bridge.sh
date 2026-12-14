#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

# Guarded production rollout helper. Install root-owned at:
#   /usr/local/sbin/rollout-agent-bridge
# with its root-owned inventory at:
#   /etc/agent-bridge/rollout.conf

readonly -a ALLOWED_UNITS=(
  agent-bridge-discord-interactive.service
  agent-bridge-slack-interactive.service
  # Legacy unified-bot unit. Existing hosted deployments may retain this unit
  # name while their lifecycle owner adopts the next-start definition into the
  # release-pointer contract; fresh installs use agent-bridge-interactive.service.
  agent-bridge-bot.service
  # Legacy input only: removed from the target cohort when the release no longer carries it.
  agent-bridge-health.service
  agent-bridge-interactive.service
  agent-bridge-outward-capacity.service
)
readonly CLEANUP_SERVICE_UNIT="agent-bridge-tmp-cleanup.service"
readonly CLEANUP_TIMER_UNIT="agent-bridge-tmp-cleanup.timer"

is_allowed_unit() {
  local candidate="$1" allowed
  for allowed in "${ALLOWED_UNITS[@]}"; do [[ "$candidate" == "$allowed" ]] && return 0; done
  return 1
}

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

die() {
  echo "rollout-agent-bridge: $*" >&2
  exit 1
}

expected_commit=""
authorization_file=""
approved_artifact_sha256=""
approved_evidence_sha256=""
approved_environment=""
qualification_evidence_file=""
deployer_mode="${AGENT_BRIDGE_DEPLOYER_MODE:-0}"
deployer_artifact_sha256="${AGENT_BRIDGE_DEPLOY_ARTIFACT_SHA256:-}"
deployer_environment="${AGENT_BRIDGE_DEPLOY_ENVIRONMENT:-}"
deployer_approval_reference="${AGENT_BRIDGE_DEPLOY_APPROVAL_REFERENCE:-}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --expected-commit) [[ -z "$expected_commit" && -n "${2:-}" ]] || die "invalid or duplicate --expected-commit"; expected_commit="$2"; shift 2 ;;
    --authorization-file) [[ -z "$authorization_file" && -n "${2:-}" ]] || die "invalid or duplicate --authorization-file"; authorization_file="$2"; shift 2 ;;
    --artifact-sha256) [[ -z "$approved_artifact_sha256" && -n "${2:-}" ]] || die "invalid or duplicate --artifact-sha256"; approved_artifact_sha256="$2"; shift 2 ;;
    --evidence-sha256) [[ -z "$approved_evidence_sha256" && -n "${2:-}" ]] || die "invalid or duplicate --evidence-sha256"; approved_evidence_sha256="$2"; shift 2 ;;
    --environment) [[ -z "$approved_environment" && -n "${2:-}" ]] || die "invalid or duplicate --environment"; approved_environment="$2"; shift 2 ;;
    --evidence-file) [[ -z "$qualification_evidence_file" && -n "${2:-}" ]] || die "invalid or duplicate --evidence-file"; qualification_evidence_file="$2"; shift 2 ;;
    *) die "usage: rollout-agent-bridge --expected-commit <40-character SHA> --authorization-file <approval.json> --artifact-sha256 <SHA-256> --evidence-sha256 <SHA-256> --environment <identity> --evidence-file <qualification-evidence.json>" ;;
  esac
done
[[ -n "$expected_commit" ]] || die "missing --expected-commit"
[[ "$expected_commit" =~ ^[0-9a-f]{40}$ ]] || die "expected commit must be a full 40-character lowercase SHA"

test_root="${AGENT_BRIDGE_ROLLOUT_TEST_ROOT:-}"
if [[ -n "$test_root" ]]; then
  (( EUID != 0 )) || die "test root is forbidden during root execution"
  [[ "$test_root" == /* && -d "$test_root" ]] || die "invalid test root"
  config_file="$test_root/etc/agent-bridge/rollout.conf"
  lock_file="$test_root/run/lock/agent-bridge-rollout.lock"
  systemctl_cmd="$test_root/bin/systemctl"
  runuser_cmd="$test_root/bin/runuser"
  journalctl_cmd="$test_root/bin/journalctl"
  cp_cmd="$test_root/bin/cp"
  restore_cmd="$test_root/bin/rollout-restore"
  release_stage_cmd="$test_root/bin/release-stage"
  activation_cmd="$test_root/bin/release-activate"
  authorization_validator="$test_root/bin/rollout-authorization-trusted"
  acceptance_validator="$test_root/bin/rollout-acceptance-trusted"
  sentinel_clear_cmd="$test_root/bin/rollout-sentinel-clear"
  defaults_dir="$test_root/etc/default"
  systemd_dir="$test_root/etc/systemd/system"
  cgroup_root="$test_root/sys/fs/cgroup"
  systemd_unit_dir="$test_root/systemd"
  smoke_delay=0
  test_mode=1
else
  (( EUID == 0 )) || die "must run as root"
  config_file="/etc/agent-bridge/rollout.conf"
  lock_file="/run/lock/agent-bridge-rollout.lock"
  systemctl_cmd="/usr/bin/systemctl"
  runuser_cmd="/usr/sbin/runuser"
  journalctl_cmd="/usr/bin/journalctl"
  cp_cmd="/usr/bin/cp"
  restore_cmd="/usr/local/libexec/agent-bridge-rollout-restore"
  release_stage_cmd="/usr/local/libexec/agent-bridge-release-stage"
  activation_cmd="/usr/local/libexec/agent-bridge-release-activate"
  authorization_validator="/usr/local/libexec/agent-bridge-rollout-authorization.py"
  acceptance_validator="/usr/local/libexec/agent-bridge-rollout-acceptance.py"
  sentinel_clear_cmd="/usr/local/sbin/rollout-sentinel-clear"
  defaults_dir="/etc/default"
  systemd_dir="/etc/systemd/system"
  cgroup_root="/sys/fs/cgroup"
  systemd_unit_dir="/etc/systemd/system"
  smoke_delay=5
  test_mode=0
fi

for command_path in "$systemctl_cmd" "$runuser_cmd" "$journalctl_cmd" "$cp_cmd" "$restore_cmd" "$release_stage_cmd" /usr/bin/find /usr/bin/flock /usr/bin/git /usr/bin/python3 /usr/bin/sha256sum /usr/bin/tee /usr/bin/realpath /usr/bin/stat /usr/bin/df /usr/bin/id /usr/bin/mv /usr/bin/rm /usr/bin/cut /usr/bin/sleep /usr/bin/mkdir /usr/bin/chmod /usr/bin/chown /usr/bin/dirname /usr/bin/date /usr/bin/mktemp /usr/bin/ln /usr/bin/hostname /usr/bin/sed /usr/bin/grep /usr/bin/readlink /usr/bin/cat; do
  [[ -x "$command_path" ]] || die "required command is unavailable: $command_path"
done
[[ -f "$config_file" && ! -L "$config_file" ]] || die "missing fixed rollout config: $config_file"
if (( test_mode == 0 )); then
  [[ "$(/usr/bin/stat -c %U "$config_file")" == "root" ]] || die "rollout config must be owned by root"
  config_mode="$(/usr/bin/stat -c %a "$config_file")"
  (( (8#$config_mode & 022) == 0 )) || die "rollout config must not be group/world writable"
fi

project_dir=""
release_root=""
current_pointer=""
rollout_helper_sha256=""
activation_helper_sha256=""
authorization_validator_sha256=""
acceptance_validator_sha256=""
release_stage_sha256=""
rollout_restore_sha256=""
environment_identity=""
runtime_user=""
node_bin=""
backup_dir=""
log_dir=""
declare -a databases=()
declare -a units=()
legacy_health_database=""
while IFS='=' read -r key value || [[ -n "$key$value" ]]; do
  [[ -z "$key" || "$key" == \#* ]] && continue
  [[ -n "$value" ]] || die "empty rollout config value for $key"
  case "$key" in
    project_dir) [[ -z "$project_dir" ]] || die "duplicate project_dir"; project_dir="$value" ;;
    release_root) [[ -z "$release_root" ]] || die "duplicate release_root"; release_root="$value" ;;
    current_pointer) [[ -z "$current_pointer" ]] || die "duplicate current_pointer"; current_pointer="$value" ;;
    rollout_helper_sha256) [[ -z "$rollout_helper_sha256" ]] || die "duplicate rollout_helper_sha256"; rollout_helper_sha256="$value" ;;
    activation_helper_sha256) [[ -z "$activation_helper_sha256" ]] || die "duplicate activation_helper_sha256"; activation_helper_sha256="$value" ;;
    authorization_validator_sha256) [[ -z "$authorization_validator_sha256" ]] || die "duplicate authorization_validator_sha256"; authorization_validator_sha256="$value" ;;
    acceptance_validator_sha256) [[ -z "$acceptance_validator_sha256" ]] || die "duplicate acceptance_validator_sha256"; acceptance_validator_sha256="$value" ;;
    release_stage_sha256) [[ -z "$release_stage_sha256" ]] || die "duplicate release_stage_sha256"; release_stage_sha256="$value" ;;
    rollout_restore_sha256) [[ -z "$rollout_restore_sha256" ]] || die "duplicate rollout_restore_sha256"; rollout_restore_sha256="$value" ;;
    environment) [[ -z "$environment_identity" ]] || die "duplicate environment"; environment_identity="$value" ;;
    runtime_user) [[ -z "$runtime_user" ]] || die "duplicate runtime_user"; runtime_user="$value" ;;
    node_bin) [[ -z "$node_bin" ]] || die "duplicate node_bin"; node_bin="$value" ;;
    backup_dir) [[ -z "$backup_dir" ]] || die "duplicate backup_dir"; backup_dir="$value" ;;
    log_dir) [[ -z "$log_dir" ]] || die "duplicate log_dir"; log_dir="$value" ;;
    unit) units+=("$value") ;;
    database) databases+=("$value") ;;
    legacy_database) [[ -z "$legacy_health_database" ]] || die "duplicate legacy_database"; legacy_health_database="$value" ;;
    *) die "unknown rollout config key: $key" ;;
  esac
done < "$config_file"

health_relocation_source=""
health_relocation_target=""
retiring_health=0
health_already_retired=0
orphan_health_adopted=0
retired_health_database=""
retired_health_database_present=0
retired_health_config_database=""
retired_health_defaults="$defaults_dir/agent-bridge-health"
retired_health_unit="$systemd_unit_dir/agent-bridge-health.service"
sensor_config_path="$(/usr/bin/realpath -m "$defaults_dir/../agent-bridge/sensors.json")"
declare -a rollback_units=("${units[@]}")
declare -a backup_database_inventory=("${databases[@]}")
declare -a recovery_db_args=()
health_retirement_config_prepared=0
health_sensor_config_existed=0

release_mode=0
if [[ -n "$release_root" || -n "$current_pointer" ]]; then
  [[ -n "$release_root" && -n "$current_pointer" ]] || die "release_root and current_pointer must be configured together"
  release_mode=1
fi

cleanup_timer_attempted=0
cleanup_timer_completed=0
cleanup_timer_backup_dir=""
declare -A cleanup_timer_was_present=()
declare -A cleanup_timer_was_enabled=()
declare -A cleanup_timer_was_active=()
if (( release_mode == 1 )); then
  [[ -x "$activation_cmd" ]] || die "release activation helper is unavailable: $activation_cmd"
  if (( test_mode == 0 )) && [[ "$deployer_mode" != 1 ]]; then
    [[ -n "$authorization_file" ]] || die "production rollout requires --authorization-file"
    [[ "$approved_artifact_sha256" =~ ^[0-9a-f]{64}$ ]] || die "production rollout requires --artifact-sha256"
    [[ "$approved_evidence_sha256" =~ ^[0-9a-f]{64}$ ]] || die "production rollout requires --evidence-sha256"
    [[ -n "$qualification_evidence_file" ]] || die "production rollout requires --evidence-file"
    [[ -n "$approved_environment" && "$approved_environment" == "$environment_identity" ]] || die "production rollout environment identity does not match fixed config"
    [[ "$environment_identity" =~ ^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$ ]] || die "environment identity is malformed"
    [[ -x "$authorization_validator" && -x "$acceptance_validator" ]] || die "trusted rollout validators are unavailable"
    [[ "$authorization_validator_sha256" =~ ^[0-9a-f]{64}$ ]] || die "authorization validator SHA-256 pin is missing or malformed"
    [[ "$acceptance_validator_sha256" =~ ^[0-9a-f]{64}$ ]] || die "acceptance validator SHA-256 pin is missing or malformed"
    [[ "$activation_helper_sha256" =~ ^[0-9a-f]{64}$ ]] || die "activation helper SHA-256 pin is missing or malformed"
    [[ "$(/usr/bin/sha256sum "$activation_cmd" | /usr/bin/cut -d' ' -f1)" == "$activation_helper_sha256" ]] || die "activation helper SHA-256 mismatch"
    [[ "$(/usr/bin/sha256sum "$authorization_validator" | /usr/bin/cut -d' ' -f1)" == "$authorization_validator_sha256" ]] || die "authorization validator SHA-256 mismatch"
    [[ "$(/usr/bin/sha256sum "$acceptance_validator" | /usr/bin/cut -d' ' -f1)" == "$acceptance_validator_sha256" ]] || die "acceptance validator SHA-256 mismatch"
    [[ "$release_stage_sha256" =~ ^[0-9a-f]{64}$ ]] || die "release-stage SHA-256 pin is missing or malformed"
    [[ "$rollout_restore_sha256" =~ ^[0-9a-f]{64}$ ]] || die "rollout-restore SHA-256 pin is missing or malformed"
    [[ "$(/usr/bin/sha256sum "$release_stage_cmd" | /usr/bin/cut -d' ' -f1)" == "$release_stage_sha256" ]] || die "release-stage SHA-256 mismatch"
    [[ "$(/usr/bin/sha256sum "$restore_cmd" | /usr/bin/cut -d' ' -f1)" == "$rollout_restore_sha256" ]] || die "rollout-restore SHA-256 mismatch"
  fi
fi
for value_name in runtime_user node_bin backup_dir log_dir; do
  [[ -n "${!value_name}" ]] || die "missing rollout config key: $value_name"
done
if (( release_mode == 0 )); then
  [[ -n "$project_dir" ]] || die "missing rollout config key: project_dir"
  [[ "$project_dir" == /* ]] || die "configured project_dir must be absolute"
  [[ -d "$project_dir" && ! -L "$project_dir" ]] || die "project directory is missing or symlinked"
  [[ "$(/usr/bin/realpath -e "$project_dir")" == "$project_dir" ]] || die "project directory is not canonical"
fi
(( ${#units[@]} > 0 )) || die "fixed unit allowlist must select at least one service"
(( ${#databases[@]} > 0 )) || die "fixed database allowlist must contain at least one entry"
[[ "$node_bin" == /* && "$backup_dir" == /* && "$log_dir" == /* ]] || die "configured paths must be absolute"
[[ -x "$node_bin" && ! -L "$node_bin" ]] || die "configured Node binary is missing or symlinked"
node_version="$("$node_bin" -p 'process.versions.node')" || die "unable to read configured Node.js version"
node_version_admitted "$node_version" || die "configured Node.js $node_version is unsupported or has known vulnerabilities; required minimum per line: $NODE_SECURITY_FLOORS"
[[ "$runtime_user" =~ ^[a-z_][a-z0-9_-]*[$]?$ ]] || die "invalid runtime user"
export AGENT_BRIDGE_RUNTIME_USER="$runtime_user"
if (( test_mode == 0 )); then /usr/bin/id -u "$runtime_user" >/dev/null || die "runtime user does not exist"; fi
read_convergence_env_key() {
  local file="$1" target_key="$2" value="$3" required="$4" line mode owner expected_owner
  if [[ ! -e "$file" && ! -L "$file" ]]; then
    [[ "$required" == "0" ]] || die "required EnvironmentFile is missing during autonomy config convergence: $file"
    convergence_env_value="$value"
    return 0
  fi
  [[ -f "$file" && ! -L "$file" ]] || die "unsafe EnvironmentFile during autonomy config convergence: $file"
  [[ "$(/usr/bin/realpath -e "$file")" == "$file" ]] || die "non-canonical EnvironmentFile during autonomy config convergence: $file"
  expected_owner="$EUID"
  (( test_mode == 0 )) && expected_owner=0
  owner="$(/usr/bin/stat -c %u "$file")"
  [[ "$owner" == "$expected_owner" ]] || die "unsafe EnvironmentFile ownership during autonomy config convergence: $file"
  mode="$(/usr/bin/stat -c %a "$file")"
  (( (8#$mode & 022) == 0 )) || die "writable EnvironmentFile during autonomy config convergence: $file"
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
    if [[ "$line" == "$target_key="* ]]; then
      value="${line#*=}"
      [[ -n "$value" && "$value" != *[[:space:]]* ]] || die "unsupported or empty $target_key in $file"
      [[ "$value" != *\"* && "$value" != *"'"* && "$value" != *\\* && "$value" != *'$'* ]] || die "unsupported $target_key in $file"
    fi
  done < "$file"
  convergence_env_value="$value"
}

# Provider API keys are supplied by the Platform-owned, root-managed drop-in.
# Validate its exact credential directives and effective environment inventory;
# any other addition remains a fail-closed unit-definition mismatch.
secure_owner_uid="$EUID"
if (( test_mode == 0 )); then secure_owner_uid=0; fi

validate_secure_path() {
  local path="$1" kind="$2" mode owner canonical
  if [[ "$kind" == directory ]]; then [[ -d "$path" && ! -L "$path" ]] || die "$path must be a non-symlink directory"
  else [[ -f "$path" && ! -L "$path" ]] || die "$path must be a non-symlink regular file"
  fi
  canonical="$(/usr/bin/realpath -e "$path")"
  [[ "$canonical" == "$path" ]] || die "$path is not canonical"
  owner="$(/usr/bin/stat -c %u "$path")"
  [[ "$owner" == "$secure_owner_uid" ]] || die "$path has unsafe ownership"
  mode="$(/usr/bin/stat -c %a "$path")"
  (( (8#$mode & 022) == 0 )) || die "$path must not be group/world writable"
}

# Stable Platform contract: provider-api-keys-encrypted-v1
provider_api_keys_drop_in_is_supported() {
  local drop_in="$1" line header=0
  local -A seen=()
  validate_secure_path "$drop_in" file
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^[[:space:]]*$ || "$line" =~ ^[[:space:]]*# ]] && continue
    if [[ "$line" == '[Service]' ]]; then
      (( header == 0 )) || return 1
      header=1
      continue
    fi
    (( header == 1 )) || return 1
    case "$line" in
      LoadCredentialEncrypted=) ;;
      LoadCredentialEncrypted=CODEX_API_KEY:/var/lib/agent-bridge/credentials/provider-api-key-codex.cred) ;;
      LoadCredentialEncrypted=ANTHROPIC_API_KEY:/var/lib/agent-bridge/credentials/provider-api-key-claude.cred) ;;
      LoadCredentialEncrypted=GEMINI_API_KEY:/var/lib/agent-bridge/credentials/provider-api-key-antigravity.cred) ;;
      LoadCredentialEncrypted=XAI_API_KEY:/var/lib/agent-bridge/credentials/provider-api-key-grok.cred) ;;
      LoadCredentialEncrypted=CURSOR_API_KEY:/var/lib/agent-bridge/credentials/provider-api-key-cursor.cred) ;;
      LoadCredentialEncrypted=OPENROUTER_API_KEY:/var/lib/agent-bridge/credentials/provider-api-key-opencode.cred) ;;
      EnvironmentFile=-/var/lib/agent-bridge/provider-api-keys/codex.env|EnvironmentFile=-/var/lib/agent-bridge/provider-api-keys/claude.env|EnvironmentFile=-/var/lib/agent-bridge/provider-api-keys/antigravity.env|EnvironmentFile=-/var/lib/agent-bridge/provider-api-keys/grok.env|EnvironmentFile=-/var/lib/agent-bridge/provider-api-keys/cursor.env|EnvironmentFile=-/var/lib/agent-bridge/provider-api-keys/opencode.env) ;;
      *) return 1 ;;
    esac
    [[ -z "${seen[$line]:-}" ]] || return 1
    seen[$line]=1
  done < "$drop_in"
  (( header == 1 ))
}

environment_files_are_supported() {
  local actual="$1" base="$2" provider_files
  provider_files="/var/lib/agent-bridge/provider-api-keys/codex.env (ignore_errors=yes)"$'\n'"/var/lib/agent-bridge/provider-api-keys/claude.env (ignore_errors=yes)"$'\n'"/var/lib/agent-bridge/provider-api-keys/antigravity.env (ignore_errors=yes)"$'\n'"/var/lib/agent-bridge/provider-api-keys/grok.env (ignore_errors=yes)"$'\n'"/var/lib/agent-bridge/provider-api-keys/cursor.env (ignore_errors=yes)"
  local provider_files_opencode="$provider_files"$'\n'"/var/lib/agent-bridge/provider-api-keys/opencode.env (ignore_errors=yes)"
  local actor_files="$defaults_dir/agent-bridge-native-actors (ignore_errors=yes)"
  local unit="${3:-}" drop_in line expected_provider_files=""
  if [[ "$unit" == agent-bridge-bot.service || "$unit" == agent-bridge-outward-capacity.service ]]; then
    drop_in="$systemd_unit_dir/$unit.d/provider-api-keys.conf"
    if [[ -e "$drop_in" || -L "$drop_in" ]]; then
      provider_api_keys_drop_in_is_supported "$drop_in" || return 1
      while IFS= read -r line || [[ -n "$line" ]]; do
        if [[ "$line" == EnvironmentFile=* ]]; then
          expected_provider_files+=$'\n'"${line#EnvironmentFile=-} (ignore_errors=yes)"
        fi
      done < "$drop_in"
      [[ "$actual" == "$base$expected_provider_files" || "$actual" == "$base"$'\n'"$actor_files$expected_provider_files" ]]
      return $?
    fi
  fi
  [[ "$actual" == "$base" || "$actual" == "$base"$'\n'"$provider_files" ||
     "$actual" == "$base"$'\n'"$provider_files_opencode" ||
     "$actual" == "$base"$'\n'"$actor_files" || "$actual" == "$base"$'\n'"$actor_files"$'\n'"$provider_files" ||
     "$actual" == "$base"$'\n'"$actor_files"$'\n'"$provider_files_opencode" ]]
}

# The notification and provider drop-ins are owned by the Platform appliance
# configuration; the provider file's effective EnvironmentFiles are checked
# above. Platform's digitalOceanProvider.ts also emits the optional SOUL
# drop-in. Keep its content pinned here so config drift fails closed rather
# than allowing an arbitrary systemd override.
drop_in_paths_are_supported() {
  local unit="$1" actual="$2" expected
  [[ -z "$actual" ]] && return 0
  if [[ "$unit" == agent-bridge-outward-capacity.service ]]; then
    [[ "$actual" == "$systemd_unit_dir/$unit.d/provider-api-keys.conf" ]] || return 1
    provider_api_keys_drop_in_is_supported "$actual"
    return $?
  fi
  [[ "$unit" == "agent-bridge-bot.service" ]] || return 1
  provider_api_keys_drop_in_is_supported "$systemd_unit_dir/$unit.d/provider-api-keys.conf" || return 1
  expected="$systemd_unit_dir/agent-bridge-bot.service.d/owner-notification.conf $systemd_unit_dir/agent-bridge-bot.service.d/provider-api-keys.conf"
  if [[ "$actual" == "$systemd_unit_dir/agent-bridge-bot.service.d/agent-bridge-soul.conf $expected" ]]; then
    local soul_drop_in="$systemd_unit_dir/agent-bridge-bot.service.d/agent-bridge-soul.conf"
    local expected_soul_drop_in
    expected_soul_drop_in=$'[Unit]\n# Managed by Agent Bridge Platform prompt configuration v1.\n[Service]\nEnvironment=AGENT_BRIDGE_SOUL_PATH=/etc/agent-bridge/prompt/SOUL.md\nEnvironment=AGENT_BRIDGE_SOUL_MODE=full'
    validate_secure_path "$soul_drop_in" file
    [[ "$(/usr/bin/cat "$soul_drop_in")" == "$expected_soul_drop_in" ]]
    return $?
  fi
  [[ "$actual" == "$expected" ]]
}

converge_deployer_autonomy_config() {
  [[ "$deployer_mode" == "1" ]] || return 0
  local autonomy_unit="" unit
  for unit in "${units[@]}"; do
    if [[ "$unit" == "agent-bridge-interactive.service" ]]; then
      autonomy_unit="$unit"
      break
    fi
  done
  if [[ -z "$autonomy_unit" ]]; then
    for unit in "${units[@]}"; do
      if [[ "$unit" == "agent-bridge-bot.service" ]]; then
        autonomy_unit="$unit"
        break
      fi
    done
  fi
  [[ -n "$autonomy_unit" ]] || return 0

  local shared_env="$defaults_dir/agent-bridge-shared"
  local release_env="$defaults_dir/agent-bridge-release"
  local unit_env="$defaults_dir/${autonomy_unit%.service}"
  local expected_environment_files actual_environment_files explicit_environment
  expected_environment_files="$shared_env (ignore_errors=yes)"$'\n'"$release_env (ignore_errors=no)"$'\n'"$unit_env (ignore_errors=no)"
  actual_environment_files="$("$systemctl_cmd" show "$autonomy_unit" --property=EnvironmentFiles --value)"
  environment_files_are_supported "$actual_environment_files" "$expected_environment_files" "$autonomy_unit" || die "effective EnvironmentFiles mismatch for $autonomy_unit during autonomy config convergence"
  explicit_environment="$("$systemctl_cmd" show "$autonomy_unit" --property=Environment --value)"
  [[ " $explicit_environment " != *" AGENT_BRIDGE_AUTONOMY_DB_PATH="* ]] || die "explicit systemd AGENT_BRIDGE_AUTONOMY_DB_PATH override is unsupported for $autonomy_unit"
  [[ " $explicit_environment " != *" DB_PATH="* ]] || die "explicit systemd DB_PATH override is unsupported for $autonomy_unit"

  convergence_env_value=""
  read_convergence_env_key "$shared_env" AGENT_BRIDGE_AUTONOMY_DB_PATH "" 0
  read_convergence_env_key "$release_env" AGENT_BRIDGE_AUTONOMY_DB_PATH "$convergence_env_value" 1
  local autonomy_inherited="$convergence_env_value"
  read_convergence_env_key "$unit_env" AGENT_BRIDGE_AUTONOMY_DB_PATH "$autonomy_inherited" 1
  local autonomy_database="$convergence_env_value"
  [[ -n "$autonomy_database" ]] || return 0

  # The public deployer already serializes deployments, but this helper is
  # also a supported privileged boundary. Serialize the config/parent
  # convergence itself so direct concurrent invocations cannot race an
  # append or directory creation before the helper's later rollout lock.
  /usr/bin/mkdir -p "$(/usr/bin/dirname "$lock_file")"
  exec 8>"$lock_file"
  /usr/bin/flock --exclusive --nonblock 8 || die "another rollout is already active"

  # Re-read the live config under the convergence lock. If another
  # invocation already converged this path (or the config was already
  # correct before this helper started), preserve #499's existing path
  # semantics and skip the migration-only sibling-state restriction.
  local database config_key config_value already_configured=0 in_memory=0
  while IFS='=' read -r config_key config_value || [[ -n "$config_key$config_value" ]]; do
    [[ "$config_key" == "database" && "$config_value" == "$autonomy_database" ]] && already_configured=1
  done < "$config_file"
  for database in "${databases[@]}"; do
    [[ "$database" == "$autonomy_database" ]] && in_memory=1
  done
  if (( already_configured == 1 )); then
    (( in_memory == 1 )) || databases+=("$autonomy_database")
    /usr/bin/flock --unlock 8
    exec 8>&-
    return 0
  fi

  convergence_env_value=""
  read_convergence_env_key "$shared_env" DB_PATH "" 0
  read_convergence_env_key "$release_env" DB_PATH "$convergence_env_value" 1
  local db_inherited="$convergence_env_value"
  read_convergence_env_key "$unit_env" DB_PATH "$db_inherited" 1
  local primary_database="$convergence_env_value"
  [[ "$primary_database" == /* && "$autonomy_database" == /* ]] || die "autonomy convergence database paths must be absolute"
  [[ "$(/usr/bin/realpath -m -- "$primary_database")" == "$primary_database" ]] || die "interactive primary database path is not canonical during autonomy config convergence"
  [[ -f "$primary_database" && ! -L "$primary_database" ]] || die "interactive primary database is missing or symlinked during autonomy config convergence"
  [[ "$autonomy_database" != "$primary_database" ]] || die "autonomy database duplicates the interactive primary database"

  local primary_parent managed_state_root autonomy_parent
  primary_parent="$(/usr/bin/dirname -- "$primary_database")"
  managed_state_root="$(/usr/bin/dirname -- "$primary_parent")"
  autonomy_parent="$(/usr/bin/dirname -- "$autonomy_database")"
  [[ "$(/usr/bin/dirname -- "$autonomy_parent")" == "$managed_state_root" ]] || die "autonomy database must live in a sibling managed state directory"
  [[ -d "$managed_state_root" && ! -L "$managed_state_root" && "$(/usr/bin/realpath -e "$managed_state_root")" == "$managed_state_root" ]] || die "managed state root is unsafe during autonomy config convergence"

  if [[ ! -e "$autonomy_parent" && ! -L "$autonomy_parent" ]]; then
    /usr/bin/mkdir --mode=0750 -- "$autonomy_parent"
    if (( test_mode == 0 )); then
      local runtime_uid runtime_gid
      runtime_uid="$(/usr/bin/id -u "$runtime_user")"
      runtime_gid="$(/usr/bin/id -g "$runtime_user")"
      /usr/bin/chown "$runtime_uid:$runtime_gid" "$autonomy_parent"
    fi
  fi
  [[ -d "$autonomy_parent" && ! -L "$autonomy_parent" && "$(/usr/bin/realpath -e "$autonomy_parent")" == "$autonomy_parent" ]] || die "autonomy database parent is missing or unsafe during config convergence"
  local parent_mode
  parent_mode="$(/usr/bin/stat -c %a "$autonomy_parent")"
  (( (8#$parent_mode & 022) == 0 )) || die "autonomy database parent must not be group/world writable"
  if (( test_mode == 0 )); then
    [[ "$(/usr/bin/stat -c %u "$autonomy_parent")" == "$(/usr/bin/id -u "$runtime_user")" ]] || die "autonomy database parent must be owned by the runtime user"
  fi
  if [[ -e "$autonomy_database" || -L "$autonomy_database" ]]; then
    [[ -f "$autonomy_database" && ! -L "$autonomy_database" ]] || die "autonomy database target is occupied by an unsafe path: $autonomy_database"
    [[ "$(/usr/bin/realpath -e "$autonomy_database")" == "$autonomy_database" ]] || die "existing autonomy database target is not canonical: $autonomy_database"
  else
    [[ "$(/usr/bin/realpath -m -- "$autonomy_database")" == "$autonomy_database" ]] || die "autonomy database path is not canonical during autonomy config convergence"
  fi

  local config_dir config_tmp config_current_mode
  config_dir="$(/usr/bin/dirname -- "$config_file")"
  config_tmp="$(/usr/bin/mktemp --tmpdir="$config_dir" .rollout.conf.autonomy.XXXXXX)"
  /usr/bin/cat "$config_file" > "$config_tmp"
  printf '\ndatabase=%s\n' "$autonomy_database" >> "$config_tmp"
  config_current_mode="$(/usr/bin/stat -c %a "$config_file")"
  /usr/bin/chmod "$config_current_mode" "$config_tmp"
  /usr/bin/mv -T -- "$config_tmp" "$config_file"
  echo "converged configured autonomy database into fixed rollout inventory path=$autonomy_database"
  (( in_memory == 1 )) || databases+=("$autonomy_database")
  /usr/bin/flock --unlock 8
  exec 8>&-
}

converge_deployer_autonomy_config
rollout_config_sha256="$(/usr/bin/sha256sum "$config_file" | /usr/bin/cut -d' ' -f1)"
installed_helper_sha256="$(/usr/bin/sha256sum "$0" | /usr/bin/cut -d' ' -f1)"
if (( test_mode == 1 )); then
  [[ -n "$authorization_validator_sha256" ]] || authorization_validator_sha256="$(/usr/bin/sha256sum "$authorization_validator" | /usr/bin/cut -d' ' -f1)"
  [[ -n "$acceptance_validator_sha256" ]] || acceptance_validator_sha256="$(/usr/bin/sha256sum "$acceptance_validator" | /usr/bin/cut -d' ' -f1)"
  [[ -n "$release_stage_sha256" ]] || release_stage_sha256="$(/usr/bin/sha256sum "$release_stage_cmd" | /usr/bin/cut -d' ' -f1)"
  [[ -n "$rollout_restore_sha256" ]] || rollout_restore_sha256="$(/usr/bin/sha256sum "$restore_cmd" | /usr/bin/cut -d' ' -f1)"
fi
if [[ "$deployer_mode" == 1 ]]; then
  [[ -n "$deployer_artifact_sha256" && "$deployer_artifact_sha256" =~ ^[0-9a-f]{64}$ ]] || die "deployer artifact SHA-256 is missing or malformed"
  [[ -n "$deployer_environment" && "$deployer_environment" == "$environment_identity" ]] || die "deployer environment does not match fixed config"
  [[ -n "$deployer_approval_reference" ]] || die "deployer approval reference is missing"
  approved_artifact_sha256="$deployer_artifact_sha256"
  approved_environment="$deployer_environment"
fi
authorization_identity_args=(
  --expected-artifact-sha256 "$approved_artifact_sha256"
  --expected-evidence-sha256 "$approved_evidence_sha256"
  --expected-environment "$approved_environment"
  --expected-rollout-helper-sha256 "$installed_helper_sha256"
  --expected-rollout-config-sha256 "$rollout_config_sha256"
  --expected-activation-helper-sha256 "$activation_helper_sha256"
  --expected-authorization-validator-sha256 "$authorization_validator_sha256"
  --expected-acceptance-validator-sha256 "$acceptance_validator_sha256"
  --expected-release-stage-sha256 "$release_stage_sha256"
  --expected-rollout-restore-sha256 "$rollout_restore_sha256"
)

converge_sentinel_clear_helper() {
  (( release_mode == 1 )) || return 0
  local source="$release_dir/scripts/rollout-sentinel-clear.sh"
  local destination="$sentinel_clear_cmd"
  local destination_dir temporary expected_hash actual_hash destination_mode destination_dir_mode
  [[ -f "$source" && ! -L "$source" ]] || die "release sentinel-clear helper is missing or unsafe: $source"
  expected_hash="$(/usr/bin/sha256sum "$source" | /usr/bin/cut -d' ' -f1)"
  destination_dir="$(/usr/bin/dirname -- "$destination")"
  [[ -d "$destination_dir" && ! -L "$destination_dir" && "$(/usr/bin/realpath -e "$destination_dir")" == "$destination_dir" ]] || die "sentinel-clear helper destination directory is unsafe: $destination_dir"
  if (( test_mode == 0 )); then
    [[ "$(/usr/bin/stat -c %u "$destination_dir")" == "0" ]] || die "sentinel-clear helper destination directory must be root-owned"
    destination_dir_mode="$(/usr/bin/stat -c %a "$destination_dir")"
    (( (8#$destination_dir_mode & 022) == 0 )) || die "sentinel-clear helper destination directory must not be group/world writable"
  fi
  if [[ -e "$destination" || -L "$destination" ]]; then
    [[ -f "$destination" && ! -L "$destination" ]] || die "installed sentinel-clear helper is unsafe: $destination"
    if (( test_mode == 0 )); then
      [[ "$(/usr/bin/stat -c %u "$destination")" == "0" ]] || die "installed sentinel-clear helper must be root-owned"
      destination_mode="$(/usr/bin/stat -c %a "$destination")"
      (( (8#$destination_mode & 022) == 0 )) || die "installed sentinel-clear helper must not be group/world writable"
    fi
    actual_hash="$(/usr/bin/sha256sum "$destination" | /usr/bin/cut -d' ' -f1)"
    if [[ "$actual_hash" == "$expected_hash" && -x "$destination" ]]; then
      return 0
    fi
  fi
  temporary="$(/usr/bin/mktemp --tmpdir="$destination_dir" .rollout-sentinel-clear.XXXXXX)"
  if ! /usr/bin/cp --no-dereference -- "$source" "$temporary" || ! /usr/bin/chmod 0750 "$temporary"; then
    /usr/bin/rm -f -- "$temporary"
    die "failed to stage sentinel-clear helper"
  fi
  if (( test_mode == 0 )) && ! /usr/bin/chown 0:0 "$temporary"; then
    /usr/bin/rm -f -- "$temporary"
    die "failed to set sentinel-clear helper ownership"
  fi
  if [[ "$(/usr/bin/sha256sum "$temporary" | /usr/bin/cut -d' ' -f1)" != "$expected_hash" ]]; then
    /usr/bin/rm -f -- "$temporary"
    die "staged sentinel-clear helper hash mismatch"
  fi
  /usr/bin/mv -f -- "$temporary" "$destination"
  [[ -f "$destination" && ! -L "$destination" && -x "$destination" ]] || die "sentinel-clear helper convergence failed"
  [[ "$(/usr/bin/sha256sum "$destination" | /usr/bin/cut -d' ' -f1)" == "$expected_hash" ]] || die "installed sentinel-clear helper hash mismatch"
  if (( test_mode == 0 )); then
    [[ "$(/usr/bin/stat -c %u "$destination")" == "0" ]] || die "installed sentinel-clear helper must be root-owned"
  fi
  echo "sentinel-clear helper converged path=$destination"
}

validate_secure_path "$backup_dir" directory
validate_secure_path "$log_dir" directory
if (( release_mode == 1 )) && [[ "$deployer_mode" != 1 ]] && { [[ -n "$authorization_file" ]] || (( test_mode == 0 )); }; then
  [[ -n "$qualification_evidence_file" ]] || die "authorized release requires --evidence-file"
  validate_secure_path "$qualification_evidence_file" file
  actual_qualification_evidence_sha256="$(/usr/bin/sha256sum "$qualification_evidence_file" | /usr/bin/cut -d' ' -f1)"
  [[ "$actual_qualification_evidence_sha256" == "$approved_evidence_sha256" ]] || die "qualification evidence SHA-256 does not match the approved evidence identity"
fi

if [[ -n "$release_root" || -n "$current_pointer" ]]; then
  [[ "$release_root" == /* && "$current_pointer" == /* ]] || die "release paths must be absolute"
  [[ "$release_root" != *[[:space:]\"\\]* && "$current_pointer" != *[[:space:]\"\\]* ]] || die "release paths must not contain whitespace or shell metacharacters"
  validate_secure_path "$release_root" directory
  [[ "$current_pointer" == "$release_root/current" ]] || die "current pointer must be release_root/current"
  [[ -L "$current_pointer" ]] || die "current pointer must be a valid symlink"
  pointer_target="$(/usr/bin/readlink -- "$current_pointer")"
  [[ "$pointer_target" =~ ^[0-9a-f]{40}$ ]] || die "current pointer target is not a release commit"
  [[ -d "$release_root/$pointer_target" && ! -L "$release_root/$pointer_target" ]] || die "current pointer target does not match expected commit or an installed release"
  active_release_dir="$(/usr/bin/realpath -e "$current_pointer")"
  [[ "$active_release_dir" == "$release_root/$pointer_target" && -d "$active_release_dir" && ! -L "$active_release_dir" ]] || die "current pointer resolves outside a release"
  release_dir="$release_root/$expected_commit"
  [[ -d "$release_dir" && ! -L "$release_dir" ]] || die "expected release directory is missing"
  [[ -f "$active_release_dir/manifest.json" && ! -L "$active_release_dir/manifest.json" ]] || die "active release manifest is missing"
  active_manifest_commit="$(/usr/bin/grep -m1 -oE '"commit"[[:space:]]*:[[:space:]]*"[0-9a-f]{40}"' "$active_release_dir/manifest.json" | /usr/bin/sed -E 's/.*"([0-9a-f]{40})"/\1/')"
  [[ "$active_manifest_commit" == "$pointer_target" ]] || die "active release manifest commit does not match pointer"
  [[ -f "$release_dir/manifest.json" && ! -L "$release_dir/manifest.json" ]] || die "active release manifest is missing"
  manifest_commit="$(/usr/bin/grep -m1 -oE '"commit"[[:space:]]*:[[:space:]]*"[0-9a-f]{40}"' "$release_dir/manifest.json" | /usr/bin/sed -E 's/.*"([0-9a-f]{40})"/\1/')"
  [[ "$manifest_commit" == "$expected_commit" ]] || die "active release manifest commit does not match expected commit"
  unsafe_release_entry="$(/usr/bin/find "$release_dir" \( -type f -o -type d \) -perm /222 -print -quit)"
  [[ -z "$unsafe_release_entry" ]] || die "active release contains a writable entry: $unsafe_release_entry"
  unsafe_release_owner="$(/usr/bin/find "$release_dir" \( -type f -o -type d \) ! -uid "$secure_owner_uid" -print -quit)"
  [[ -z "$unsafe_release_owner" ]] || die "active release contains an entry with unsafe ownership: $unsafe_release_owner"
  [[ "$(/usr/bin/stat -c %u "$current_pointer")" == "$secure_owner_uid" ]] || die "current pointer has unsafe ownership"
  project_dir="$release_dir"
  [[ "$pointer_target" != "$expected_commit" ]] || die "current pointer already targets expected commit; refusing same-target no-op activation"
  release_mode=1
fi
if (( release_mode == 1 )); then
  if [[ -n "$authorization_file" ]] && [[ "$deployer_mode" != 1 ]]; then
    staging_provenance="$release_root/.${expected_commit}.staging-provenance.json"
    validate_secure_path "$staging_provenance" file
    provenance_commit="$(/usr/bin/grep -m1 -oE '"commit"[[:space:]]*:[[:space:]]*"[0-9a-f]{40}"' "$staging_provenance" | /usr/bin/sed -E 's/.*"([0-9a-f]{40})"/\1/')"
    provenance_artifact_sha256="$(/usr/bin/grep -m1 -oE '"archive_sha256"[[:space:]]*:[[:space:]]*"[0-9a-f]{64}"' "$staging_provenance" | /usr/bin/sed -E 's/.*"([0-9a-f]{64})"/\1/')"
    [[ "$provenance_commit" == "$expected_commit" && "$provenance_artifact_sha256" == "$approved_artifact_sha256" ]] || die "staging provenance does not match the approved artifact"
  fi
  if [[ -n "$authorization_file" ]] && [[ "$deployer_mode" != 1 ]]; then
    "$authorization_validator" --file "$authorization_file" --expected-commit "$expected_commit" "${authorization_identity_args[@]}" >/dev/null || die "rollout authorization validation failed"
  fi
  "$activation_cmd" --validate-only --release-root "$release_root" --current "$current_pointer" --expected-commit "$expected_commit" || die "active release contract validation failed"
fi
if [[ "$deployer_mode" != 1 ]] && { (( test_mode == 0 )) || [[ -n "$rollout_helper_sha256" ]]; }; then
  [[ "$rollout_helper_sha256" =~ ^[0-9a-f]{64}$ ]] || die "rollout_helper_sha256 must be a full lowercase SHA-256 pin"
  installed_helper_sha256="$(/usr/bin/sha256sum "$0" | /usr/bin/cut -d' ' -f1)"
  [[ "$installed_helper_sha256" == "$rollout_helper_sha256" ]] || die "rollout helper SHA-256 mismatch: configured=$rollout_helper_sha256 installed=$installed_helper_sha256"
fi

declare -A selected_units=()
for unit in "${units[@]}"; do
  is_allowed_unit "$unit" || die "unit is not in the compiled allowlist: $unit"
  [[ -z "${selected_units[$unit]:-}" ]] || die "duplicate selected unit: $unit"
  selected_units[$unit]=1
done
if (( release_mode == 1 ))   && [[ -n "${selected_units[agent-bridge-health.service]:-}" ]]   && [[ ! -f "$release_dir/systemd/agent-bridge-health.service" ]]; then
  retiring_health=1
  health_load_state="$("$systemctl_cmd" show agent-bridge-health.service --property=LoadState --value 2>/dev/null || true)"
  if [[ "$health_load_state" == "not-found" ]]; then
    health_already_retired=1
    target_units=()
    for unit in "${units[@]}"; do [[ "$unit" == "agent-bridge-health.service" ]] || target_units+=("$unit"); done
    units=("${target_units[@]}")
    rollback_units=("${target_units[@]}")
    unset 'selected_units[agent-bridge-health.service]'
    echo "retired health unit is already absent; reconciling stale rollout inventory"
  fi
fi
# Inventory can be cleaned while systemd still has the canonical retired unit
# loaded (#1002). Adopt that proven unit into the existing retirement path.
# Leave it out of rollback_units so recovery cannot resurrect the crash loop.
if (( release_mode == 1 && retiring_health == 0 )) \
  && [[ -z "${selected_units[agent-bridge-health.service]:-}" ]] \
  && [[ ! -f "$release_dir/systemd/agent-bridge-health.service" ]] \
  && [[ -e "$retired_health_unit" || -L "$retired_health_unit" ]]; then
  [[ -f "$retired_health_unit" && ! -L "$retired_health_unit" ]] || die "orphaned health unit is not a regular Agent Bridge unit file: $retired_health_unit"
  health_load_state="$("$systemctl_cmd" show agent-bridge-health.service --property=LoadState --value 2>/dev/null || true)"
  case "$health_load_state" in
    not-found)
      echo "orphaned health unit file is present but not loaded; leaving it untouched"
      ;;
    loaded)
      health_fragment_path="$("$systemctl_cmd" show agent-bridge-health.service --property=FragmentPath --value 2>/dev/null || true)"
      health_drop_in_paths="$("$systemctl_cmd" show agent-bridge-health.service --property=DropInPaths --value 2>/dev/null || true)"
      [[ "$health_fragment_path" == "$retired_health_unit" ]] || die "orphaned health unit FragmentPath is not the canonical Agent Bridge unit"
      [[ -z "$health_drop_in_paths" ]] || die "orphaned health unit has unexpected systemd drop-ins"
      /usr/bin/grep -F -x -q "User=${runtime_user}" "$retired_health_unit" || die "orphaned health unit owner does not match the rollout runtime user"
      /usr/bin/grep -E -q '^ExecStart=.*src/index-health\.ts' "$retired_health_unit" || die "orphaned health unit ExecStart is not the retired Agent Bridge health service"
      selected_units[agent-bridge-health.service]=1
      units+=("agent-bridge-health.service")
      retiring_health=1
      orphan_health_adopted=1
      echo "adopting orphaned canonical health unit absent from rollout inventory"
      ;;
    *)
      die "orphaned health unit is in an unrecognized load state: ${health_load_state:-unreadable}"
      ;;
  esac
fi

shared_env="$defaults_dir/agent-bridge-shared"
if [[ -e "$shared_env" ]]; then validate_secure_path "$shared_env" file; fi
release_env="$defaults_dir/agent-bridge-release"
validate_secure_path "$release_env" file
systemd_inventory_dir="$log_dir/systemd-inventory-${expected_commit}-$$"
/usr/bin/mkdir --mode=0700 -- "$systemd_inventory_dir"
for inventory_unit in "${units[@]}"; do
  safe_unit="${inventory_unit%.service}"
  "$systemctl_cmd" cat "$inventory_unit" > "$systemd_inventory_dir/${safe_unit}.cat" || die "systemd unit cannot be captured: $inventory_unit"
  "$systemctl_cmd" show "$inventory_unit" --property=FragmentPath --value > "$systemd_inventory_dir/${safe_unit}.fragment-path" || die "systemd FragmentPath cannot be captured: $inventory_unit"
  "$systemctl_cmd" show "$inventory_unit" --property=DropInPaths --value > "$systemd_inventory_dir/${safe_unit}.drop-in-paths" || die "systemd DropInPaths cannot be captured: $inventory_unit"
  "$systemctl_cmd" show "$inventory_unit" --property=EnvironmentFiles --value > "$systemd_inventory_dir/${safe_unit}.environment-files" || die "systemd EnvironmentFiles cannot be captured: $inventory_unit"
  expected_fragment_path="$systemd_unit_dir/$inventory_unit"
  actual_fragment_path="$(/usr/bin/cat "$systemd_inventory_dir/${safe_unit}.fragment-path")"
  [[ "$actual_fragment_path" == "$expected_fragment_path" ]] || die "FragmentPath mismatch for $inventory_unit"
  actual_drop_in_paths="$(/usr/bin/cat "$systemd_inventory_dir/${safe_unit}.drop-in-paths")"
  drop_in_paths_are_supported "$inventory_unit" "$actual_drop_in_paths" || die "unexpected systemd drop-in for $inventory_unit"
done
{
  for inventory_file in "$systemd_inventory_dir"/*; do
    /usr/bin/sha256sum "$inventory_file"
  done
} > "$systemd_inventory_dir/sha256sums"
/usr/bin/chmod 0600 "$systemd_inventory_dir"/*
read_env_key() {
  local file="$1" target_key="$2" line value="$3"
  [[ -e "$file" ]] || { resolved_env_value="$value"; return 0; }
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
    if [[ "$line" == "$target_key="* ]]; then
      value="${line#*=}"
      [[ -n "$value" && "$value" != *[[:space:]\"\'\\\$]* ]] || die "unsupported or empty $target_key in $file"
    fi
  done < "$file"
  resolved_env_value="$value"
}

declare -A discovered_databases=()
declare -A unit_databases=()
declare -A unit_roles=()
for unit in "${units[@]}"; do
  unit_env="$defaults_dir/${unit%.service}"
  validate_secure_path "$unit_env" file
  expected_environment_files="$shared_env (ignore_errors=yes)"$'\n'"$release_env (ignore_errors=no)"$'\n'"$unit_env (ignore_errors=no)"
  actual_environment_files="$("$systemctl_cmd" show "$unit" --property=EnvironmentFiles --value)"
  environment_files_are_supported "$actual_environment_files" "$expected_environment_files" "$unit" || die "effective EnvironmentFiles mismatch for $unit"
  db_key=DB_PATH
  [[ "$unit" == "agent-bridge-health.service" ]] && db_key=HEALTH_DB_PATH
  explicit_environment="$("$systemctl_cmd" show "$unit" --property=Environment --value)"
  [[ " $explicit_environment " != *" $db_key="* ]] || die "explicit systemd $db_key override is unsupported for $unit"
  if (( release_mode == 1 )); then
    [[ " $explicit_environment " != *" BRIDGE_CURRENT_RELEASE_DIR="* ]] || die "explicit systemd BRIDGE_CURRENT_RELEASE_DIR override is unsupported for $unit"
    resolved_env_value=""
    read_env_key "$shared_env" BRIDGE_CURRENT_RELEASE_DIR ""
    read_env_key "$release_env" BRIDGE_CURRENT_RELEASE_DIR "$resolved_env_value"
    inherited_release_pointer="$resolved_env_value"
    read_env_key "$unit_env" BRIDGE_CURRENT_RELEASE_DIR "$inherited_release_pointer"
    [[ "$resolved_env_value" == "$current_pointer" ]] || die "active release pointer mismatch for $unit"
  fi
  resolved_env_value=""
  read_env_key "$shared_env" "$db_key" ""
  read_env_key "$release_env" "$db_key" "$resolved_env_value"
  inherited_value="$resolved_env_value"
  read_env_key "$unit_env" "$db_key" "$inherited_value"
  discovered="$resolved_env_value"
  [[ "$discovered" == /* ]] || die "$unit would use a missing, relative, or defaulted $db_key"
  if [[ "$unit" == "agent-bridge-health.service" && ! -f "$discovered" && -n "$legacy_health_database" ]]; then
    [[ ! -e "$discovered" && ! -L "$discovered" ]] || die "health database target is occupied by a non-regular path: $discovered"
    [[ "$legacy_health_database" == /* && -f "$legacy_health_database" && ! -L "$legacy_health_database" ]] || die "legacy health database is missing or symlinked: $legacy_health_database"
    health_relocation_source="$legacy_health_database"
    health_relocation_target="$discovered"
    discovered="$legacy_health_database"
  fi
  [[ -f "$discovered" && ! -L "$discovered" ]] || die "missing database or symlinked database for $unit: $discovered"
  canonical="$(/usr/bin/realpath -e "$discovered")"
  [[ "$canonical" == "$discovered" ]] || die "database path for $unit is not canonical: $discovered"
  unit_databases[$unit]="$canonical"
  case "$unit" in
    agent-bridge-health.service) unit_roles[$unit]=health ;;
    agent-bridge-discord-interactive.service|agent-bridge-slack-interactive.service)
      # New shared surface installations use the interactive role. Retired
      # standalone role DBs are not copied into the shared database.
      case "$canonical" in
        */interactive/bridge.sqlite|*/interactive.sqlite) unit_roles[$unit]=interactive ;;
        *) [[ "$unit" == "agent-bridge-discord-interactive.service" ]] && unit_roles[$unit]=discord || unit_roles[$unit]=slack ;;
      esac ;;

    agent-bridge-bot.service|agent-bridge-interactive.service|agent-bridge-outward-capacity.service) unit_roles[$unit]=interactive ;;
    *) unit_roles[$unit]=shared ;;
  esac
  discovered_databases[$canonical]=1
done
# Operator-enrolled remote MCP is an auxiliary writer of the existing interactive
# database. Keep it outside the fixed database inventory but inside containment.
remote_mcp_unit=agent-bridge-remote-mcp.service
remote_mcp_installed=0
remote_mcp_enabled=0
remote_mcp_fragment="$systemd_unit_dir/$remote_mcp_unit"
if [[ -e "$remote_mcp_fragment" || -L "$remote_mcp_fragment" ]]; then
  (( release_mode == 1 )) || die "remote MCP requires guarded release rollout"
  validate_secure_path "$remote_mcp_fragment" file
  remote_mcp_parent="$("$systemctl_cmd" show "$remote_mcp_unit" --property=PartOf --value)"
  case "$remote_mcp_parent" in
    agent-bridge-interactive.service|agent-bridge-discord-interactive.service|agent-bridge-slack-interactive.service) ;;
    *) die "remote MCP has unsupported parent" ;;
  esac
  [[ "${selected_units[$remote_mcp_parent]:-}" == 1 && "${unit_roles[$remote_mcp_parent]:-}" == interactive ]] ||
    die "remote MCP must share a selected standalone interactive database"
  remote_mcp_template="$active_release_dir/systemd/$remote_mcp_unit"
  [[ -f "$remote_mcp_template" ]] || remote_mcp_template="$release_dir/systemd/$remote_mcp_unit"
  [[ -f "$remote_mcp_template" ]] || die "remote MCP template unavailable"
  expected_remote_mcp="$(/usr/bin/sed -e "s|BRIDGE_MCP_PARENT_UNIT|$remote_mcp_parent|g" -e "s|BRIDGE_MCP_PARENT_DEFAULTS|${remote_mcp_parent%.service}|g" -e "s|BRIDGE_MCP_CURRENT_POINTER|$current_pointer|g" -e "s|BRIDGE_USER|$runtime_user|g" "$remote_mcp_template")"
  [[ "$(< "$remote_mcp_fragment")" == "$expected_remote_mcp" ]] || die "remote MCP unit differs from supported template"
  [[ "$("$systemctl_cmd" show "$remote_mcp_unit" --property=FragmentPath --value)" == "$remote_mcp_fragment" &&
     -z "$("$systemctl_cmd" show "$remote_mcp_unit" --property=DropInPaths --value)" &&
     "$("$systemctl_cmd" show "$remote_mcp_unit" --property=User --value)" == "$runtime_user" ]] || die "remote MCP systemd ownership or overrides mismatch"
  remote_mcp_env="$defaults_dir/agent-bridge-remote-mcp"
  validate_secure_path "$remote_mcp_env" file
  expected_remote_env="$shared_env (ignore_errors=yes)" its service identity
# cannot introduce another database or independently change its schema role.
if [[ -n "${selected_units[agent-bridge-outward-capacity.service]:-}" ]]; then
  capacity_owner=""
  if [[ -n "${selected_units[agent-bridge-interactive.service]:-}" ]]; then
    capacity_owner="agent-bridge-interactive.service"
  elif [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]]; then
    capacity_owner="agent-bridge-bot.service"
  fi
  [[ -n "$capacity_owner" &&
     "${unit_databases[agent-bridge-outward-capacity.service]}" == "${unit_databases[$capacity_owner]}" ]] ||
    die "outward worker must share the selected interactive database"
fi
if (( retiring_health == 1 && health_already_retired == 0 )); then
  retired_health_database="${unit_databases[agent-bridge-health.service]:-}"
  [[ -n "$retired_health_database" ]] || die "legacy health unit has no resolved database"
  retired_health_database_present=1
fi
if (( orphan_health_adopted == 1 )); then
  [[ -n "$retired_health_database" ]] || die "orphaned health unit has no resolved database"
  for adopted_unit in "${!unit_databases[@]}"; do
    [[ "$adopted_unit" == "agent-bridge-health.service" ]] && continue
    [[ "${unit_databases[$adopted_unit]}" != "$retired_health_database" ]] || die "orphaned health database is still selected by an active unit: $retired_health_database"
  done
  health_database_allowlisted=0
  for database in "${databases[@]}"; do
    [[ "$database" == "$retired_health_database" ]] && health_database_allowlisted=1
  done
  if (( health_database_allowlisted == 0 )); then
    databases+=("$retired_health_database")
    echo "orphaned health database was absent from rollout inventory; backing it up before retirement path=$retired_health_database"
  fi
fi

# The interactive service may own a second production database for the
# autonomy runtime (issue #498). Resolve it from the same validated
# EnvironmentFile chain as its primary DB_PATH, but never require it to
# already exist: a freshly provisioned host may have the env var configured
# before the file has been bootstrapped. autonomy_bootstrap_path stays empty
# whenever the key is unset (requirement 6: single-DB behavior is an exact
# no-op) or the file already exists (it then flows through as an ordinary
# already-present database).
declare -A unit_autonomy_databases=()
autonomy_bootstrap_path=""
autonomy_unit=""
if [[ -n "${selected_units[agent-bridge-interactive.service]:-}" ]]; then
  autonomy_unit="agent-bridge-interactive.service"
elif [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]]; then
  autonomy_unit="agent-bridge-bot.service"
fi
if [[ -n "$autonomy_unit" ]]; then
  autonomy_unit_env="$defaults_dir/${autonomy_unit%.service}"
  autonomy_key=AGENT_BRIDGE_AUTONOMY_DB_PATH
  autonomy_explicit_environment="$("$systemctl_cmd" show "$autonomy_unit" --property=Environment --value)"
  [[ " $autonomy_explicit_environment " != *" $autonomy_key="* ]] || die "explicit systemd $autonomy_key override is unsupported for $autonomy_unit"
  resolved_env_value=""
  read_env_key "$shared_env" "$autonomy_key" ""
  read_env_key "$release_env" "$autonomy_key" "$resolved_env_value"
  autonomy_inherited_value="$resolved_env_value"
  read_env_key "$autonomy_unit_env" "$autonomy_key" "$autonomy_inherited_value"
  autonomy_candidate="$resolved_env_value"
  if [[ -n "$autonomy_candidate" ]]; then
    [[ "$autonomy_candidate" == /* && "$autonomy_candidate" != *[[:space:]]* ]] || die "$autonomy_unit would use an invalid $autonomy_key"
    if [[ -e "$autonomy_candidate" || -L "$autonomy_candidate" ]]; then
      [[ -f "$autonomy_candidate" && ! -L "$autonomy_candidate" ]] || die "missing database or symlinked database for $autonomy_unit autonomy path: $autonomy_candidate"
      autonomy_canonical="$(/usr/bin/realpath -e "$autonomy_candidate")"
      [[ "$autonomy_canonical" == "$autonomy_candidate" ]] || die "autonomy database path for $autonomy_unit is not canonical: $autonomy_candidate"
      [[ -z "${discovered_databases[$autonomy_canonical]:-}" ]] || die "autonomy database duplicates another managed database: $autonomy_canonical"
      unit_autonomy_databases[$autonomy_unit]="$autonomy_canonical"
      discovered_databases[$autonomy_canonical]=1
    else
      [[ -z "${discovered_databases[$autonomy_candidate]:-}" ]] || die "autonomy database duplicates another managed database: $autonomy_candidate"
      autonomy_bootstrap_path="$autonomy_candidate"
      unit_autonomy_databases[$autonomy_unit]="$autonomy_bootstrap_path"
      discovered_databases[$autonomy_bootstrap_path]=1
    fi
  fi
fi

if (( health_already_retired == 1 )); then
  target_databases=()
  for database in "${databases[@]}"; do
    if [[ -z "${discovered_databases[$database]:-}" ]] && [[ "$database" == "$legacy_health_database" || "$database" == */health/health.sqlite || "$database" == */.data-health/health.sqlite ]]; then
      [[ -z "$retired_health_config_database" ]] || die "multiple stale health database inventory entries remain after retired health unit disappeared"
      retired_health_config_database="$database"
      echo "removing retired health database from active rollout inventory path=$database"
      continue
    fi
    target_databases+=("$database")
  done
  databases=("${target_databases[@]}")

  stale_health_candidates=()
  [[ -z "$retired_health_config_database" ]] || stale_health_candidates+=("$retired_health_config_database")
  if [[ -n "$legacy_health_database" && "$legacy_health_database" != "$retired_health_config_database" ]]; then
    stale_health_candidates+=("$legacy_health_database")
  fi
  for database in "${stale_health_candidates[@]}"; do
    [[ "$database" == /* && "$database" != *[[:space:]]* ]] || die "retired health database path is invalid: $database"
    if [[ -e "$database" || -L "$database" ]]; then
      [[ -f "$database" && ! -L "$database" ]] || die "retired health database is unsafe: $database"
      canonical="$(/usr/bin/realpath -e "$database")"
      [[ "$canonical" == "$database" ]] || die "retired health database path is not canonical: $database"
      [[ -z "${discovered_databases[$canonical]:-}" ]] || die "retired health database is still selected by an active unit: $canonical"
      if (( retired_health_database_present == 1 )) && [[ "$retired_health_database" != "$canonical" ]]; then
        die "multiple surviving retired health databases require manual review"
      fi
      retired_health_database="$canonical"
      retired_health_database_present=1
    elif [[ -z "$retired_health_database" ]]; then
      retired_health_database="$database"
    fi
  done

  if (( retired_health_database_present == 1 )); then
    databases+=("$retired_health_database")
    unit_databases[agent-bridge-health.service]="$retired_health_database"
    unit_roles[agent-bridge-health.service]=health
    discovered_databases[$retired_health_database]=1
    echo "retired health database remains; backing it up before retirement path=$retired_health_database"
  elif [[ -n "$retired_health_database" ]]; then
    echo "retired health database is already absent; removing stale inventory path=$retired_health_database"
  fi
fi

declare -A canonical_databases=()
for database_index in "${!databases[@]}"; do
  database="${databases[$database_index]}"
  [[ "$database" == /* && "$database" != *[[:space:]]* ]] || die "database allowlist entries must be canonical absolute paths without whitespace"
  if [[ -n "$health_relocation_target" && "$database" == "$health_relocation_target" ]]; then
    [[ -n "$health_relocation_source" ]] || die "health relocation source is unavailable"
    databases[$database_index]="$health_relocation_source"
    database="$health_relocation_source"
  fi
  if [[ -n "$autonomy_bootstrap_path" && "$database" == "$autonomy_bootstrap_path" ]]; then
    # Not yet on disk — accept it into the allowlist bijection without an
    # existence check, but keep it out of the databases[] array that
    # preflight inspect/backup/build_db_args iterate until the sanctioned
    # bootstrap call (after containment) actually creates it.
    [[ -z "${canonical_databases[$database]:-}" ]] || die "duplicate database allowlist entry: $database"
    canonical_databases[$database]=1
    unset 'databases[database_index]'
    continue
  fi
  [[ -f "$database" && ! -L "$database" ]] || die "missing database or symlinked database: $database"
  canonical="$(/usr/bin/realpath -e "$database")"
  [[ "$canonical" == "$database" ]] || die "database path is not canonical: $database"
  [[ -z "${canonical_databases[$canonical]:-}" ]] || die "duplicate database allowlist entry: $database"
  canonical_databases[$canonical]=1
done
(( ${#canonical_databases[@]} == ${#discovered_databases[@]} )) || die "configured and discovered database inventory counts differ"
for database in "${!canonical_databases[@]}"; do [[ -n "${discovered_databases[$database]:-}" ]] || die "extra configured database not selected by any unit: $database"; done
for database in "${!discovered_databases[@]}"; do [[ -n "${canonical_databases[$database]:-}" ]] || die "discovered database missing from root allowlist: $database"; done
backup_database_inventory=("${databases[@]}")
recovery_db_args=()
for database in "${backup_database_inventory[@]}"; do recovery_db_args+=(--db "$database"); done
for unit in "${!unit_databases[@]}"; do recovery_db_args+=(--resolving-unit "${unit_databases[$unit]}=$unit"); done
for unit in "${!unit_databases[@]}"; do recovery_db_args+=(--database-role "${unit_databases[$unit]}=${unit_roles[$unit]}"); done

if [[ -n "$autonomy_bootstrap_path" ]]; then
  autonomy_parent_dir="$(/usr/bin/dirname -- "$autonomy_bootstrap_path")"
  [[ -d "$autonomy_parent_dir" && ! -L "$autonomy_parent_dir" && "$(/usr/bin/realpath -e "$autonomy_parent_dir")" == "$autonomy_parent_dir" ]] \
    || die "$autonomy_unit autonomy database parent directory is missing or unsafe: $autonomy_parent_dir"
fi

run_as_runtime() {
  "$runuser_cmd" --user "$runtime_user" -- "$@"
}
# Converge installer-owned native authority under the existing release owner.
# The readable actor file remains canonical across activation and rollback;
# only release-matched source declarations and unit fragments are restored.
converge_standalone_native_actors() {
  (( release_mode == 1 )) && [[ "$deployer_mode" == "1" ]] || return 0
  [[ -d "$systemd_unit_dir" ]] || return 0
  validate_secure_path "$defaults_dir" directory
  validate_secure_path "$systemd_unit_dir" directory
  /usr/bin/python3 - "$defaults_dir" "$systemd_unit_dir" "$active_release_dir" "$release_dir" "$runtime_user" "$systemctl_cmd" "$runuser_cmd" "$secure_owner_uid" "$artifact_dir" "${units[@]}" <<'PY'
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

defaults, fragments, previous, target = map(Path, sys.argv[1:5])
user, systemctl, runuser, owner = sys.argv[5:9]
owner = int(owner)
artifact = Path(sys.argv[9])
units = sys.argv[10:]
adapters = {
    "agent-bridge-interactive.service": ("TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_ALLOWED_USER_ID"),
    "agent-bridge-discord-interactive.service": ("DISCORD_ALLOWED_USER_IDS",),
    "agent-bridge-slack-interactive.service": ("SLACK_ALLOWED_USER_IDS",),
}
worker = "agent-bridge-outward-capacity.service"
actor_keys = {key for keys in adapters.values() for key in keys}
source_keys = {f"BRIDGE_{name}_ACTOR_FILES" for name in ("TELEGRAM", "DISCORD", "SLACK")}
actors_path = defaults / "agent-bridge-native-actors"
actor_line = "EnvironmentFile=-/etc/default/agent-bridge-native-actors\n"
# The protected host already has a canonical actor file installed by its
# Platform owner. Retire only that existing shared declaration during the
# guarded release transaction; never rewrite its custom bot/worker units.
protected = "agent-bridge-bot.service" in units
if protected:
    adapters = {"agent-bridge-bot.service": ("TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_ALLOWED_USER_ID")}
    actor_keys = set(adapters["agent-bridge-bot.service"])
if not any(unit in adapters for unit in units) or any(unit not in adapters and unit != worker for unit in units):
    sys.exit(0)

def read_owned(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or path.resolve() != path or info.st_uid != owner or info.st_mode & 0o022:
        raise RuntimeError(f"unsafe standalone configuration path: {path}")
    return path.read_bytes().decode("utf-8")


# Do not overwrite locally owned fragments. A pre-feature rollback may have
# retained the canonical actor file entry without changing the older template.
unit_updates, prior_units = {}, {}
for unit in ([] if protected else units):
    old_template, new_template, fragment = previous / "systemd" / unit, target / "systemd" / unit, fragments / unit
    if not all(path.is_file() for path in (old_template, new_template, fragment)):
        sys.exit(0)
    old = read_owned(old_template).replace("BRIDGE_USER", user)
    installed = read_owned(fragment)
    base_line = f"EnvironmentFile=/etc/default/{unit.removesuffix('.service')}\n"
    if old.count(base_line) != 1 or actor_line in read_owned(new_template):
        sys.exit(0)
    converged = old if actor_line in old else old.replace(base_line, base_line + actor_line)
    if installed not in (old, converged):
        sys.exit(0)
    unit_updates[fragment] = installed.replace(actor_line, "")
    prior_units[fragment] = installed

shared = defaults / "agent-bridge-shared"
release = defaults / "agent-bridge-release"
paths = [shared, defaults / "agent-bridge-bot"] if protected else [shared, release] + [defaults / unit.removesuffix(".service") for unit in units]
contents = {path: read_owned(path) for path in paths if path != shared or path.exists() or path.is_symlink()}

def extract(text):
    kept, actors, sources = [], {}, {}
    for line in text.splitlines(keepends=True):
        key, sep, value = line.strip().partition("=")
        key, value = key.rstrip(), value.strip()
        if key and not key.startswith(("#", ";")):
            if not sep or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key) or value.endswith("\\"):
                raise RuntimeError("unsupported standalone EnvironmentFile syntax")
            if value.startswith(("'", '"')):
                shlex.split(value, comments=False)
                if value.endswith(value[0]):
                    value = value[1:-1]
            if key in actor_keys:
                if not re.fullmatch(r"[A-Za-z0-9_, \t-]*", value):
                    raise RuntimeError("unsupported standalone native actor value")
                actors[key] = value
                continue
            if key in source_keys:
                if key in sources and sources[key] != value:
                    raise RuntimeError("conflicting standalone actor source")
                sources[key] = value
                continue
        kept.append(line)
    return "".join(kept), actors, sources

parsed = {path: extract(text) for path, text in contents.items()}
if protected:
    if "BRIDGE_TELEGRAM_ACTOR_FILES" not in parsed.get(shared, ("", {}, {}))[2]:
        sys.exit(0)
    fragment = read_owned(fragments / "agent-bridge-bot.service")
    if "EnvironmentFile=/etc/default/agent-bridge-bot\n" not in fragment or actor_line not in fragment:
        raise RuntimeError("protected native actor configuration is not canonical")
declared = [value for _, _, sources in parsed.values() for value in sources.values()]
existing = bool(declared)
if existing:
    if any(value != str(actors_path) for value in declared):
        raise RuntimeError("unsupported standalone actor source")
    canonical = read_owned(actors_path)
    extra, actors, source_declarations = extract(canonical)
    if stat.S_IMODE(actors_path.stat().st_mode) != 0o644 or source_declarations or any(line.strip() and not line.lstrip().startswith(("#", ";")) for line in extra.splitlines()):
        raise RuntimeError("unsafe standalone native actor source")
    if any(values for _, values, _ in parsed.values()):
        raise RuntimeError("duplicate standalone native allowlist")
else:
    if actors_path.exists() or actors_path.is_symlink():
        raise RuntimeError("undeclared standalone native actor source; refusing to infer authority")
    actors = {}
    for unit, keys in adapters.items():
        if unit not in units:
            continue
        effective = {}
        for path in (shared, release, defaults / unit.removesuffix(".service")):
            if path in parsed:
                effective.update(parsed[path][1])
        actors.update({key: effective[key] for key in keys if key in effective})
    if not actors:
        sys.exit(0)
    canonical = "".join(f"{key}={value}\n" for key, value in sorted(actors.items()))

def append_source(text, key):
    if text and not text.endswith("\n"):
        text += "\n"
    return text + f"{key}={actors_path}\n"

updates = {path: parsed.get(path, ("", {}, {}))[0] for path in paths}
for unit, keys in adapters.items():
    if unit in units:
        role = defaults / unit.removesuffix(".service")
        updates[role] = append_source(updates[role], "BRIDGE_" + keys[0].split("_", 1)[0] + "_ACTOR_FILES")

# An older, pre-canonical runtime reads its startup allowlist through its
# existing unit. It must read the same current file, not a historical copy.
prior_defaults = contents if existing else updates
if not existing:
    for fragment, installed in prior_units.items():
        if fragment.name in adapters and actor_line not in installed:
            base_line = f"EnvironmentFile=/etc/default/{fragment.name.removesuffix('.service')}\n"
            prior_units[fragment] = installed.replace(base_line, base_line + actor_line)

if existing and all(contents.get(path) == text for path, text in updates.items()) and all(read_owned(path) == text for path, text in unit_updates.items()):
    subprocess.run([runuser, "--user", user, "--", "/usr/bin/test", "-r", str(actors_path)], check=True)
    sys.exit(0)

def publish(path, text, mode):
    # The fixed directories and existing files are root-owned and validated
    # above; never make the private configuration readable to the runtime.
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            stream.write(text.encode("utf-8"))
            stream.flush()
            os.fsync(stream.fileno())
            os.fchmod(stream.fileno(), mode)
            if os.geteuid() == 0:
                os.fchown(stream.fileno(), owner, path.stat().st_gid if path.exists() else 0)
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


# The existing rollout artifact owns a root-only rollback cohort. Do not
# snapshot the canonical allowlist, which must keep current revocations.
rollback = artifact / "native-actor-rollback"
stage = artifact / "native-actor-rollback.next"
if rollback.exists() or stage.exists():
    raise RuntimeError("stale standalone actor rollback evidence")
stage.mkdir(mode=0o700)
changed = []
def update(path, text, mode):
    original = (read_owned(path), stat.S_IMODE(path.stat().st_mode)) if path.exists() else None
    if original and original[0] == text:
        return
    changed.append((path, original))
    publish(path, text, mode)

try:
    for path, text in {**prior_defaults, **prior_units}.items():
        publish(stage / path.name, text, stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o600)
    if not existing:
        update(actors_path, canonical, 0o644)
    subprocess.run([runuser, "--user", user, "--", "/usr/bin/test", "-r", str(actors_path)], check=True)
    # Publish recovery evidence before changing any release-matched configuration.
    os.replace(stage, rollback)
    for path, text in unit_updates.items():
        update(path, text, stat.S_IMODE(path.stat().st_mode))
    for path, text in updates.items():
        update(path, text, stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o600)
    subprocess.run([systemctl, "daemon-reload"], check=True)
except Exception:
    for path, original in reversed(changed):
        if original is None:
            path.unlink(missing_ok=True)
        else:
            publish(path, *original)
    subprocess.run([systemctl, "daemon-reload"], check=True)
    shutil.rmtree(stage, ignore_errors=True)
    shutil.rmtree(rollback, ignore_errors=True)
    raise
print("converged standalone native actor configuration")
PY
}

restore_standalone_native_actors() {
  local rollback="$artifact_dir/native-actor-rollback" name destination
  [[ -e "$rollback" || -L "$rollback" ]] || return 0
  validate_secure_path "$rollback" directory || return 1
  if [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]]; then
    for name in agent-bridge-shared agent-bridge-bot; do
      validate_secure_path "$rollback/$name" file || return 1
      /usr/bin/cp -a -- "$rollback/$name" "$defaults_dir/$name" || return 1
    done
    "$systemctl_cmd" daemon-reload || return 1
    return 0
  fi
  for name in agent-bridge-shared agent-bridge-release "${units[@]}"; do
    if [[ "$name" == *.service ]]; then
      destination="$systemd_unit_dir/$name"
      [[ -f "$rollback/$name" && ! -L "$rollback/$name" ]] || return 1
      /usr/bin/cp -a -- "$rollback/$name" "$destination" || return 1
      name="${name%.service}"
    fi
    if [[ -f "$rollback/$name" && ! -L "$rollback/$name" ]]; then
      /usr/bin/cp -a -- "$rollback/$name" "$defaults_dir/$name" || return 1
    elif [[ "$name" != agent-bridge-shared ]]; then
      return 1
    fi
  done
  "$systemctl_cmd" daemon-reload || return 1
}

converge_runtime_config_directory() {
  local config_dir runtime_gid
  config_dir="$(/usr/bin/dirname -- "$config_file")"
  [[ -d "$config_dir" && ! -L "$config_dir" ]] || die "runtime configuration directory is missing or unsafe: $config_dir"
  /usr/bin/chmod 0750 "$config_dir"
  if (( test_mode == 0 )); then
    runtime_gid="$(/usr/bin/id -g "$runtime_user")"
    /usr/bin/chown "0:$runtime_gid" "$config_dir"
  fi
  run_as_runtime /usr/bin/test -x "$config_dir" || die "runtime user cannot traverse configuration directory: $config_dir"
}
verify_runtime_assets_readable() {
  if [[ -e "$sensor_config_path" || -L "$sensor_config_path" ]]; then
    [[ -f "$sensor_config_path" && ! -L "$sensor_config_path" ]] || die "runtime sensor configuration is unsafe: $sensor_config_path"
    run_as_runtime /usr/bin/test -r "$sensor_config_path" || die "runtime user cannot read sensor configuration: $sensor_config_path"
  fi
}
git_check() {
  [[ "$(run_as_runtime /usr/bin/git -C "$project_dir" rev-parse --is-inside-work-tree)" == "true" ]] || die "project is not a Git worktree"
  [[ "$(run_as_runtime /usr/bin/git -C "$project_dir" branch --show-current)" == "main" ]] || die "project must be on main"
  actual_commit="$(run_as_runtime /usr/bin/git -C "$project_dir" rev-parse HEAD)"
  [[ "$actual_commit" == "$expected_commit" ]] || die "expected commit $expected_commit but found $actual_commit"
  [[ -z "$(run_as_runtime /usr/bin/git -C "$project_dir" status --porcelain --untracked-files=normal)" ]] || die "project must have a clean working tree"
}
code_check() {
  if (( release_mode == 1 )); then
    [[ -f "$project_dir/scripts/rollout-db.ts" && ! -L "$project_dir/scripts/rollout-db.ts" ]] || die "migration helper is missing from active release"
    [[ -f "$project_dir/scripts/rollout-db-impl.ts" && ! -L "$project_dir/scripts/rollout-db-impl.ts" ]] || die "database implementation helper is missing from active release"
    [[ -f "$project_dir/node_modules/tsx/dist/cli.mjs" && ! -L "$project_dir/node_modules/tsx/dist/cli.mjs" ]] || die "tsx runtime is missing from active release"
  else
    git_check
  fi
}

cleanup_manifest_hash() {
  local manifest="$1" wanted="$2"
  /usr/bin/python3 - "$manifest" "$wanted" <<'PY'
import json
import sys

manifest_path, wanted_path = sys.argv[1:]
with open(manifest_path, encoding="utf-8") as handle:
    manifest = json.load(handle)
for entry in manifest.get("files", []):
    if entry.get("path") == wanted_path:
        print(entry.get("sha256", ""))
        break
PY
}

validate_cleanup_artifact() {
  (( release_mode == 1 )) || die "cleanup timer installation requires immutable release mode"
  local manifest="$project_dir/manifest.json" path expected actual
  [[ -f "$manifest" && ! -L "$manifest" ]] || die "cleanup artifact manifest is missing"
  for path in \
    scripts/reap-tmp-artifacts.sh \
    systemd/$CLEANUP_SERVICE_UNIT \
    systemd/$CLEANUP_TIMER_UNIT; do
    [[ -f "$project_dir/$path" && ! -L "$project_dir/$path" ]] || die "cleanup artifact is missing: $path"
    expected="$(cleanup_manifest_hash "$manifest" "$path")"
    [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || die "cleanup artifact is not listed in the release manifest: $path"
    actual="$(/usr/bin/sha256sum "$project_dir/$path" | /usr/bin/cut -d' ' -f1)"
    [[ "$actual" == "$expected" ]] || die "cleanup artifact manifest hash mismatch: $path expected=$expected actual=$actual"
  done
  /usr/bin/grep -Fq 'BRIDGE_CURRENT_RELEASE_DIR' "$project_dir/systemd/$CLEANUP_SERVICE_UNIT" || die "cleanup service is not release-pointer bound"
  /usr/bin/grep -Fq 'scripts/reap-tmp-artifacts.sh' "$project_dir/systemd/$CLEANUP_SERVICE_UNIT" || die "cleanup service does not invoke the packaged reaper"
}

rollback_cleanup_timer() {
  (( cleanup_timer_attempted == 1 && cleanup_timer_completed == 0 )) || return 0
  local unit source destination marker
  echo "rollback cleanup timer: restoring prior unit files and state"
  "$systemctl_cmd" stop "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || true
  "$systemctl_cmd" disable "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || true
  for unit in "$CLEANUP_SERVICE_UNIT" "$CLEANUP_TIMER_UNIT"; do
    destination="$systemd_dir/$unit"
    marker="$cleanup_timer_backup_dir/$unit.absent"
    if [[ -f "$cleanup_timer_backup_dir/$unit" ]]; then
      /usr/bin/cp -f -- "$cleanup_timer_backup_dir/$unit" "$destination"
      /usr/bin/chmod 0644 "$destination"
    elif [[ -f "$marker" ]]; then
      /usr/bin/rm -f -- "$destination"
    else
      echo "rollback cleanup timer: missing backup state for $unit" >&2
      return 1
    fi
  done
  "$systemctl_cmd" daemon-reload >/dev/null 2>&1 || return 1
  if [[ "${cleanup_timer_was_enabled[$CLEANUP_TIMER_UNIT]:-0}" == 1 ]]; then
    "$systemctl_cmd" enable "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || return 1
  else
    "$systemctl_cmd" disable "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || return 1
  fi
  if [[ "${cleanup_timer_was_active[$CLEANUP_TIMER_UNIT]:-0}" == 1 ]]; then
    "$systemctl_cmd" start "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || return 1
  else
    "$systemctl_cmd" stop "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || true
  fi
  echo "rollback cleanup timer: restored"
  return 0
}

install_cleanup_timer() {
  validate_cleanup_artifact
  cleanup_timer_attempted=1
  cleanup_timer_backup_dir="$artifact_dir/cleanup-unit-backup"
  /usr/bin/mkdir --mode=0700 -- "$cleanup_timer_backup_dir"
  local unit source destination temporary
  for unit in "$CLEANUP_SERVICE_UNIT" "$CLEANUP_TIMER_UNIT"; do
    source="$project_dir/systemd/$unit"
    destination="$systemd_dir/$unit"
    if [[ -e "$destination" || -L "$destination" ]]; then
      [[ -f "$destination" && ! -L "$destination" ]] || die "existing cleanup unit is not a regular file: $destination"
      /usr/bin/cp -f -- "$destination" "$cleanup_timer_backup_dir/$unit"
      cleanup_timer_was_present[$unit]=1
    else
      : > "$cleanup_timer_backup_dir/$unit.absent"
      cleanup_timer_was_present[$unit]=0
    fi
    if "$systemctl_cmd" is-enabled --quiet "$unit"; then cleanup_timer_was_enabled[$unit]=1; else cleanup_timer_was_enabled[$unit]=0; fi
    if "$systemctl_cmd" is-active --quiet "$unit"; then cleanup_timer_was_active[$unit]=1; else cleanup_timer_was_active[$unit]=0; fi
    temporary="$(/usr/bin/mktemp --tmpdir="$systemd_dir" ".${unit}.XXXXXX")"
    /usr/bin/sed -e "s/BRIDGE_USER/${runtime_user}/g" "$source" > "$temporary"
    /usr/bin/chmod 0644 "$temporary"
    /usr/bin/mv -f -- "$temporary" "$destination"
  done
  "$systemctl_cmd" daemon-reload || die "cleanup timer daemon-reload failed"
  "$systemctl_cmd" enable "$CLEANUP_TIMER_UNIT" || die "cleanup timer enable failed"
  "$systemctl_cmd" start "$CLEANUP_TIMER_UNIT" || die "cleanup timer start failed"
  "$systemctl_cmd" is-enabled --quiet "$CLEANUP_TIMER_UNIT" || die "cleanup timer is not enabled"
  local active_state schedule
  active_state="$($systemctl_cmd show "$CLEANUP_TIMER_UNIT" --property=ActiveState --value)"
  [[ "$active_state" == active ]] || die "cleanup timer is not active: $active_state"
  schedule="$($systemctl_cmd show "$CLEANUP_TIMER_UNIT" --property=TimersCalendar --value)"
  [[ -n "$schedule" && "$schedule" != "n/a" ]] || die "cleanup timer schedule is missing"
  for unit in "$CLEANUP_SERVICE_UNIT" "$CLEANUP_TIMER_UNIT"; do
    local expected_hash actual_hash
    expected_hash="$(/usr/bin/sed -e "s/BRIDGE_USER/${runtime_user}/g" "$project_dir/systemd/$unit" | /usr/bin/sha256sum | /usr/bin/cut -d' ' -f1)"
    actual_hash="$(/usr/bin/sha256sum "$systemd_dir/$unit" | /usr/bin/cut -d' ' -f1)"
    [[ "$expected_hash" == "$actual_hash" ]] || die "installed cleanup unit hash mismatch: $unit"
  done
  cleanup_timer_completed=1
  echo "cleanup timer installed and verified schedule=$schedule"
}

assert_service_active() {
  local unit="$1" active_state sub_state
  if ! "$systemctl_cmd" is-active --quiet "$unit"; then
    echo "service is not active: $unit" >&2
    return 1
  fi
  if "$systemctl_cmd" is-failed --quiet "$unit"; then
    echo "service is failed: $unit" >&2
    return 1
  fi
  if ! active_state="$("$systemctl_cmd" show "$unit" --property=ActiveState --value)" \
    || ! sub_state="$("$systemctl_cmd" show "$unit" --property=SubState --value)"; then
    echo "service state could not be read: $unit" >&2
    return 1
  fi
  if [[ "$active_state" != active || "$sub_state" != running ]]; then
    echo "service is not stably running: $unit state=$active_state/$sub_state" >&2
    return 1
  fi
}
assert_service_ready_for_rollout() {
  local unit="$1" active_state sub_state
  active_state="$($systemctl_cmd show "$unit" --property=ActiveState --value)"
  sub_state="$($systemctl_cmd show "$unit" --property=SubState --value)"
  case "$active_state/$sub_state" in
    active/running) assert_service_active "$unit" ;;
    inactive/dead|inactive/exited|failed/dead|failed/failed) ;;
    activating/auto-restart)
      [[ "$unit" == "agent-bridge-health.service" && "$retiring_health" == 1 ]] || die "service is not in a quiesceable state: $unit state=$active_state/$sub_state"
      ;;
    *) die "service is not in a quiesceable state: $unit state=$active_state/$sub_state" ;;
  esac
}

backup_databases() {
  /usr/bin/mkdir --mode=0700 -- "$backup_set"
  printf 'index\tsource\tbackup\tuid\tgid\tmode\tsize\tsource_sha256\tbackup_sha256\tparent_device\tparent_inode\tparent_uid\tparent_gid\tparent_mode\n' > "$manifest"
  local index source source_dir backup uid gid mode size source_hash backup_hash backup_canonical
  local parent_device parent_inode parent_uid parent_gid parent_mode
  for index in "${!backup_database_inventory[@]}"; do
    source="${backup_database_inventory[$index]}"
    source_dir="$(/usr/bin/dirname "$source")"
    [[ -d "$source_dir" && ! -L "$source_dir" && "$(/usr/bin/realpath -e "$source_dir")" == "$source_dir" ]] || die "database parent is unsafe: $source_dir"
    [[ ! -e "${source}-wal" && ! -e "${source}-shm" ]] || die "database has live WAL/SHM sidecars after service stop: $source"
    backup="$backup_set/$(printf '%02d' "$((index + 1))")-${source##*/}"
    expected_backups[$index]="$backup"
    [[ ! -e "$backup" && ! -L "$backup" ]] || die "backup destination already exists: $backup"
    uid="$(/usr/bin/stat -c %u "$source")"
    gid="$(/usr/bin/stat -c %g "$source")"
    mode="$(/usr/bin/stat -c %a "$source")"
    if [[ -f "$sqlite_fence_record" ]]; then
      mode="$(/usr/bin/python3 -c 'import json,sys; m=json.load(open(sys.argv[1])).get(sys.argv[2]); print(format(m,"o") if m is not None else "")' "$sqlite_fence_record" "$source")"
      [[ -n "$mode" ]] || mode="$(/usr/bin/stat -c %a "$source")"
    fi
    # Root reads through the fence; an unprivileged test-mode run cannot, so it
    # briefly reads the file back at its recorded mode (never in production).
    (( test_mode == 0 )) || /usr/bin/chmod "$mode" "$source"
    size="$(/usr/bin/stat -c %s "$source")"
    source_hash="$(/usr/bin/sha256sum "$source" | /usr/bin/cut -d' ' -f1)"
    parent_device="$(/usr/bin/stat -c %d "$source_dir")"
    parent_inode="$(/usr/bin/stat -c %i "$source_dir")"
    parent_uid="$(/usr/bin/stat -c %u "$source_dir")"
    parent_gid="$(/usr/bin/stat -c %g "$source_dir")"
    parent_mode="$(/usr/bin/stat -c %a "$source_dir")"
    "$cp_cmd" --preserve=all --no-dereference -- "$source" "$backup"
    /usr/bin/chmod "$mode" "$backup"
    [[ -f "$backup" && ! -L "$backup" ]] || die "backup is not a regular file: $backup"
    backup_canonical="$(/usr/bin/realpath -e "$backup")"
    [[ "$backup_canonical" == "$backup" && "$(/usr/bin/dirname "$backup")" == "$backup_set" ]] || die "backup escaped fixed backup directory: $backup"
    backup_hash="$(/usr/bin/sha256sum "$backup" | /usr/bin/cut -d' ' -f1)"
    (( test_mode == 0 )) || /usr/bin/chmod 0 "$source"
    [[ "$source_hash" == "$backup_hash" ]] || die "byte-exact backup verification failed: $source"
    [[ "$(/usr/bin/stat -c %u "$backup")" == "$uid" && "$(/usr/bin/stat -c %g "$backup")" == "$gid" && "$(/usr/bin/stat -c %a "$backup")" == "$mode" && "$(/usr/bin/stat -c %s "$backup")" == "$size" ]] || die "backup metadata verification failed: $source"
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$index" "$source" "$backup" "$uid" "$gid" "$mode" "$size" "$source_hash" "$backup_hash" "$parent_device" "$parent_inode" "$parent_uid" "$parent_gid" "$parent_mode" >> "$manifest"
  done
}

restore_backups() {
  [[ -s "$manifest" ]] || return 0
  echo "restoring pre-rollout databases from $manifest"
  local restore_failed=0 restored_count=0
  local index source source_dir backup uid gid mode size source_hash backup_hash actual_backup_hash
  local parent_device parent_inode parent_uid parent_gid parent_mode
  while IFS=$'\t' read -r index source backup uid gid mode size source_hash backup_hash parent_device parent_inode parent_uid parent_gid parent_mode; do
    [[ "$index" == "index" ]] && continue
    [[ "$index" =~ ^[0-9]+$ && "$index" == "$restored_count" ]] || { echo "invalid rollback manifest index: $index" >&2; restore_failed=1; continue; }
    [[ "$source" == "${backup_database_inventory[$index]:-}" && "$backup" == "${expected_backups[$index]:-}" ]] || { echo "rollback manifest path mismatch at index $index" >&2; restore_failed=1; continue; }
    source_dir="$(/usr/bin/dirname "$source")"
    [[ -f "$source" && ! -L "$source" && -f "$backup" && ! -L "$backup" ]] || { echo "unsafe rollback source or backup at index $index" >&2; restore_failed=1; continue; }
    [[ "$(/usr/bin/realpath -e "$source")" == "$source" && "$(/usr/bin/realpath -e "$backup")" == "$backup" && "$(/usr/bin/dirname "$backup")" == "$backup_set" ]] || { echo "rollback path escaped fixed inventory at index $index" >&2; restore_failed=1; continue; }
    [[ -d "$source_dir" && ! -L "$source_dir" && "$(/usr/bin/realpath -e "$source_dir")" == "$source_dir" && "$(/usr/bin/stat -c %d "$source_dir")" == "$parent_device" && "$(/usr/bin/stat -c %i "$source_dir")" == "$parent_inode" && "$(/usr/bin/stat -c %u "$source_dir")" == "$parent_uid" && "$(/usr/bin/stat -c %g "$source_dir")" == "$parent_gid" && "$(/usr/bin/stat -c %a "$source_dir")" == "$parent_mode" ]] || { echo "rollback parent metadata mismatch at index $index" >&2; restore_failed=1; continue; }
    actual_backup_hash="$(/usr/bin/sha256sum "$backup" | /usr/bin/cut -d' ' -f1)"
    [[ "$source_hash" == "$backup_hash" && "$actual_backup_hash" == "$backup_hash" && "$(/usr/bin/stat -c %u "$backup")" == "$uid" && "$(/usr/bin/stat -c %g "$backup")" == "$gid" && "$(/usr/bin/stat -c %a "$backup")" == "$mode" && "$(/usr/bin/stat -c %s "$backup")" == "$size" ]] || { echo "rollback backup metadata/hash mismatch at index $index" >&2; restore_failed=1; continue; }
    if ! "$restore_cmd" --source "$source" --backup "$backup" --uid "$uid" --gid "$gid" --mode "$mode" --size "$size" --sha256 "$source_hash" --parent-device "$parent_device" --parent-inode "$parent_inode" --parent-uid "$parent_uid" --parent-gid "$parent_gid" --parent-mode "$parent_mode"; then
      echo "descriptor-based rollback failed: $source" >&2; restore_failed=1; continue
    fi
    /usr/bin/rm -f -- "${source}-wal" "${source}-shm"
    [[ "$(/usr/bin/sha256sum "$source" | /usr/bin/cut -d' ' -f1)" == "$source_hash" && "$(/usr/bin/stat -c %u "$source")" == "$uid" && "$(/usr/bin/stat -c %g "$source")" == "$gid" && "$(/usr/bin/stat -c %a "$source")" == "$mode" && "$(/usr/bin/stat -c %s "$source")" == "$size" ]] || { echo "restored database verification failed: $source" >&2; restore_failed=1; continue; }
    restored_count=$((restored_count + 1))
  done < "$manifest"
  (( restored_count == ${#backup_database_inventory[@]} )) || restore_failed=1
  (( restore_failed == 0 )) || { echo "ROLLBACK INCOMPLETE; services remain stopped" >&2; return 1; }
  echo "database rollback completed with metadata and hashes verified"
}

set_private_env_key() {
  local file="$1" key="$2" value="$3" tmp
  [[ -f "$file" && ! -L "$file" ]] || die "private environment file is missing or unsafe: $file"
  tmp="$(/usr/bin/mktemp --tmpdir="$defaults_dir" ".${key}.XXXXXX")"
  /usr/bin/awk -F= -v key="$key" '$1 != key { print }' "$file" > "$tmp"
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  /usr/bin/chmod 0600 "$tmp"
  /usr/bin/mv -f -- "$tmp" "$file"
}

prepare_health_retirement_config() {
  (( retiring_health == 1 )) || return 0
  local interactive_env="$defaults_dir/agent-bridge-interactive"
  [[ -f "$interactive_env" && ! -L "$interactive_env" ]] || die "interactive defaults are required to retire the health service"
  /usr/bin/cp -a -- "$interactive_env" "$artifact_dir/pre-health-retirement-interactive.env"
  /usr/bin/cp -a -- "$config_file" "$artifact_dir/pre-health-retirement-rollout.conf"
  if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
    /usr/bin/cp -a -- "$retired_health_defaults" "$artifact_dir/pre-health-retirement-health.env"
  fi
  if [[ -f "$retired_health_unit" && ! -L "$retired_health_unit" ]]; then
    /usr/bin/cp -a -- "$retired_health_unit" "$artifact_dir/pre-health-retirement-health.service"
  fi
  if [[ -e "$sensor_config_path" || -L "$sensor_config_path" ]]; then
    [[ -f "$sensor_config_path" && ! -L "$sensor_config_path" ]] || die "existing sensor config is unsafe"
    health_sensor_config_existed=1
    /usr/bin/cp -a -- "$sensor_config_path" "$artifact_dir/pre-health-retirement-sensors.json"
  fi

  local ingress_socket="" ingress_token="" crawler_enabled="" crawler_script="" runtime_home python_path
  if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
    resolved_env_value=""
    read_env_key "$retired_health_defaults" BRIDGE_RUN_INGRESS_SOCKET ""
    ingress_socket="$resolved_env_value"
    resolved_env_value=""
    read_env_key "$retired_health_defaults" BRIDGE_RUN_INGRESS_TOKEN ""
    ingress_token="$resolved_env_value"
  fi
  if [[ -n "$ingress_socket" ]]; then set_private_env_key "$interactive_env" BRIDGE_RUN_INGRESS_SOCKET "$ingress_socket"; fi
  if [[ -n "$ingress_token" ]]; then set_private_env_key "$interactive_env" BRIDGE_RUN_INGRESS_TOKEN "$ingress_token"; fi

  resolved_env_value=""
  read_env_key "$shared_env" HEALTH_CONTENT_CRAWLER_ENABLED ""
  crawler_enabled="$resolved_env_value"
  if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
    read_env_key "$retired_health_defaults" HEALTH_CONTENT_CRAWLER_ENABLED "$crawler_enabled"
    crawler_enabled="$resolved_env_value"
  fi
  if [[ "$crawler_enabled" == "1" ]]; then
    resolved_env_value=""
    read_env_key "$shared_env" HEALTH_CONTENT_CRAWLER_SCRIPT ""
    crawler_script="$resolved_env_value"
    if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
      read_env_key "$retired_health_defaults" HEALTH_CONTENT_CRAWLER_SCRIPT "$crawler_script"
      crawler_script="$resolved_env_value"
    fi
    runtime_home="$(/usr/bin/getent passwd "$runtime_user" | /usr/bin/cut -d: -f6)"
    [[ "$runtime_home" == /* ]] || die "runtime home is unavailable for Content Crawler sensor migration"
    [[ -n "$crawler_script" ]] || crawler_script="$runtime_home/content-crawler/scripts/health_check.py"
    python_path="$runtime_home/content-crawler/venv/bin/python3"
    /usr/bin/mkdir -p -- "$(/usr/bin/dirname "$sensor_config_path")"
    /usr/bin/python3 - "$sensor_config_path" "$python_path" "$crawler_script" <<'PY'
import json
import os
import sys
path, command, script = sys.argv[1:]
payload = {"external": []}
if os.path.exists(path):
    with open(path, encoding="utf-8") as handle:
        existing = json.load(handle)
    if not isinstance(existing, dict) or not isinstance(existing.get("external", []), list):
        raise RuntimeError("existing sensor config has invalid external list")
    payload["external"] = [
        item for item in existing.get("external", [])
        if isinstance(item, dict) and item.get("id") != "content-crawler"
    ]
payload["external"].append({
    "id": "content-crawler",
    "label": "Content Crawler health",
    "command": command,
    "args": [script],
    "timeoutMs": 30000,
})
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as handle:
    json.dump(payload, handle, indent=2)
    handle.write("\n")
os.chmod(tmp, 0o644)
os.replace(tmp, path)
PY
    /usr/bin/chmod 0644 "$sensor_config_path"
    set_private_env_key "$interactive_env" AGENT_BRIDGE_SENSOR_CONFIG "$sensor_config_path"
  fi
  health_retirement_config_prepared=1
}

restore_health_retirement_config() {
  (( health_retirement_config_prepared == 1 )) || return 0
  local interactive_env="$defaults_dir/agent-bridge-interactive"
  /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-interactive.env" "$interactive_env" || return 1
  /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-rollout.conf" "$config_file" || return 1
  if [[ -f "$artifact_dir/pre-health-retirement-health.env" ]]; then
    /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-health.env" "$retired_health_defaults" || return 1
  fi
  if [[ -f "$artifact_dir/pre-health-retirement-health.service" ]]; then
    /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-health.service" "$retired_health_unit" || return 1
    "$systemctl_cmd" daemon-reload >/dev/null 2>&1 || return 1
  fi
  if (( health_sensor_config_existed == 1 )); then
    /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-sensors.json" "$sensor_config_path" || return 1
  else
    /usr/bin/rm -f -- "$sensor_config_path" || return 1
  fi
  return 0
}

retire_health_state_after_acceptance() {
  (( retiring_health == 1 )) || return 0
  if (( health_already_retired == 0 )); then
    # reset-failed rejects a unit that is no longer loaded, so clear the
    # crash-loop state while the fragment still exists.
    "$systemctl_cmd" reset-failed agent-bridge-health.service || die "failed to clear retired health service failed state"
    "$systemctl_cmd" disable agent-bridge-health.service >/dev/null 2>&1 || die "failed to disable retired health service"
    if "$systemctl_cmd" is-enabled --quiet agent-bridge-health.service >/dev/null 2>&1; then
      die "retired health service remains enabled"
    fi
  fi
  /usr/bin/rm -f -- "$retired_health_unit" "$retired_health_defaults"
  if (( retired_health_database_present == 1 )); then
    /usr/bin/rm -f -- "$retired_health_database" "${retired_health_database}-wal" "${retired_health_database}-shm"
    [[ ! -e "$retired_health_database" && ! -L "$retired_health_database" ]] || die "retired health database could not be removed"
  elif [[ -n "$retired_health_database" ]]; then
    [[ ! -e "$retired_health_database" && ! -L "$retired_health_database" ]] || die "retired health database unexpectedly exists after acceptance"
  fi
  /usr/bin/python3 - "$config_file" "$retired_health_database" "$health_relocation_target" "$retired_health_config_database" <<'PY'
import os
import sys
path, health_db, relocation_target, config_health_db = sys.argv[1:]
drop_prefixes = ("unit=agent-bridge-health.service", "legacy_database=")
drop_exact = set()
if health_db:
    drop_exact.add(f"database={health_db}")
if relocation_target:
    drop_exact.add(f"database={relocation_target}")
if config_health_db:
    drop_exact.add(f"database={config_health_db}")
with open(path, encoding="utf-8") as handle:
    lines = handle.read().splitlines()
kept = [line for line in lines if line not in drop_exact and not any(line.startswith(prefix) for prefix in drop_prefixes)]
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as handle:
    handle.write("\n".join(kept) + "\n")
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
  local env_file tmp
  for env_file in "$shared_env" "$defaults_dir/agent-bridge-interactive"; do
    [[ -f "$env_file" && ! -L "$env_file" ]] || continue
    tmp="$(/usr/bin/mktemp --tmpdir="$defaults_dir" .retire-health-env.XXXXXX)"
    /usr/bin/awk -F= '
      $1 == "TELEGRAM_BOT_TOKEN_HEALTH" { next }
      $1 ~ /^HEALTH_/ { next }
      { print }
    ' "$env_file" > "$tmp"
    /usr/bin/chmod 0600 "$tmp"
    /usr/bin/mv -f -- "$tmp" "$env_file"
  done
  "$systemctl_cmd" daemon-reload
  if (( health_already_retired == 1 )); then
    echo "persisted converged rollout inventory for already-absent retired health service"
  fi
  record_phase HEALTH_STATE_RETIRED
}

verify_remote_mcp_after_start() {
  (( remote_mcp_installed )) || return 0
  if (( remote_mcp_enabled )) && [[ -f "$current_pointer/src/mcp/http.ts" ]]; then
    "$systemctl_cmd" is-active --quiet "$remote_mcp_unit"
  else
    ! "$systemctl_cmd" is-active --quiet "$remote_mcp_unit"
  fi
}

verify_legacy_outward_after_start() {
  (( release_mode == 1 )) || return 0
  [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]] || return 0
  local worker="agent-bridge-outward-capacity.service"
  if [[ -f "$current_pointer/scripts/install-outward-capacity.sh" ]]; then
    [[ -f "$systemd_unit_dir/$worker" && ! -L "$systemd_unit_dir/$worker" ]] ||
      { echo "legacy outward capacity unit missing after activation" >&2; return 1; }
    "$systemctl_cmd" is-active --quiet "$worker" ||
      { echo "legacy outward capacity worker did not start" >&2; return 1; }
  elif "$systemctl_cmd" is-active --quiet "$worker"; then
    echo "legacy outward capacity worker remained active after rollback" >&2
    return 1
  fi
}

restore_previous_release_and_start() {
  (( release_mode == 1 )) || return 0
  restore_health_retirement_config || { echo "health retirement config rollback failed" >&2; return 1; }
  restore_standalone_native_actors || { echo "standalone native actor configuration rollback failed" >&2; return 1; }
  local -a recovery_units=("${rollback_units[@]}")
  [[ "$previous_pointer_target" =~ ^[0-9a-f]{40}$ ]] || { echo "previous release pointer target is unavailable" >&2; return 1; }
  record_recovery_phase POINTER_ROLLBACK_STARTED || return 1
  local current_recovery_target
  current_recovery_target="$(/usr/bin/readlink -- "$current_pointer")" || { echo "current release pointer cannot be read during recovery" >&2; recontain_after_recovery_failure; return 1; }
  if [[ "$current_recovery_target" == "$previous_pointer_target" ]]; then
    "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --converge-active-host-components || { recontain_after_recovery_failure; return 1; }
  elif [[ "$current_recovery_target" == "$expected_commit" ]]; then
    "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$previous_pointer_target" || { recontain_after_recovery_failure; return 1; }
  else
    echo "current release pointer mismatch during recovery: expected active target $expected_commit or previous target $previous_pointer_target, got $current_recovery_target" >&2
    recontain_after_recovery_failure
    return 1
  fi
  if [[ "$(/usr/bin/readlink -- "$current_pointer")" != "$previous_pointer_target" ]]; then
    echo "previous release pointer verification failed" >&2
    recontain_after_recovery_failure
    return 1
  fi
  record_recovery_phase POINTER_ROLLED_BACK || return 1
  echo "restarting verified previous release commit=$previous_pointer_target"
  "$systemctl_cmd" reset-failed "${recovery_units[@]}" || { recontain_after_recovery_failure; return 1; }
  declare -A recovery_restart_baseline=()
  for unit in "${recovery_units[@]}"; do
    if ! recovery_restart_baseline[$unit]="$( "$systemctl_cmd" show "$unit" --property=NRestarts --value )" \
      || [[ ! "${recovery_restart_baseline[$unit]}" =~ ^[0-9]+$ ]]; then
      echo "invalid recovery NRestarts baseline for $unit" >&2
      recontain_after_recovery_failure
      return 1
    fi
  done
  local recovery_since startup_errors current_restarts recovery_evidence recovery_queue_evidence
  local -a recovery_journal_args=()
  for unit in "${recovery_units[@]}"; do recovery_journal_args+=(-u "$unit"); done
  recovery_since="$(/usr/bin/date -u '+%Y-%m-%d %H:%M:%S UTC')"
  record_recovery_phase PREVIOUS_RELEASE_STARTING || return 1
  unfence_sqlite_files || { recontain_after_recovery_failure; return 1; }
  "$systemctl_cmd" start "${recovery_units[@]}" || { recontain_after_recovery_failure; return 1; }
  for unit in "${recovery_units[@]}"; do assert_service_active "$unit" || { recontain_after_recovery_failure; return 1; }; done
  (( smoke_delay > 0 )) && /usr/bin/sleep "$smoke_delay"
  verify_legacy_outward_after_start || { recontain_after_recovery_failure; return 1; }
  verify_remote_mcp_after_start || { recontain_after_recovery_failure; return 1; }
  for unit in "${recovery_units[@]}"; do assert_service_active "$unit" || { recontain_after_recovery_failure; return 1; }; done
  startup_errors="$($journalctl_cmd --since "$recovery_since" --priority err --no-pager "${recovery_journal_args[@]}" 2>&1)" || { recontain_after_recovery_failure; return 1; }
  [[ -z "$startup_errors" || "$startup_errors" == "-- No entries --" ]] || { echo "previous release journal smoke failed" >&2; recontain_after_recovery_failure; return 1; }
  for unit in "${recovery_units[@]}"; do
    if ! current_restarts="$($systemctl_cmd show "$unit" --property=NRestarts --value)" \
      || [[ ! "$current_restarts" =~ ^[0-9]+$ ]]; then
      echo "invalid recovery NRestarts reading for $unit" >&2
      recontain_after_recovery_failure
      return 1
    fi
    if [[ "$current_restarts" != "${recovery_restart_baseline[$unit]}" ]]; then
      echo "previous release restart stability failed" >&2
      recontain_after_recovery_failure
      return 1
    fi
  done
  recovery_evidence="$artifact_dir/recovery-acceptance-evidence.json"
  run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${recovery_db_args[@]}" > "$recovery_evidence" || { recontain_after_recovery_failure; return 1; }
  if ! hash_evidence_file "$recovery_evidence"; then
    echo "recovery acceptance evidence hashing failed" >&2
    recontain_after_recovery_failure
    return 1
  fi
  recovery_queue_evidence="$artifact_dir/recovery-queue-evidence.json"
  run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${recovery_db_args[@]}" > "$recovery_queue_evidence" || { recontain_after_recovery_failure; return 1; }
  if ! hash_evidence_file "$recovery_queue_evidence"; then
    echo "recovery queue evidence hashing failed" >&2
    recontain_after_recovery_failure
    return 1
  fi
  record_recovery_phase PREVIOUS_RELEASE_ACCEPTED || return 1
  recovery_running=1
  return 0
}

hash_evidence_file() {
  local evidence_file="$1" sidecar="${1%.json}.sha256"
  [[ -f "$evidence_file" && ! -L "$evidence_file" ]] || return 1
  if (( test_mode == 1 )) && [[ "${FAKE_FAIL_RECOVERY_EVIDENCE_HASH:-}" == 1 && "$evidence_file" == *recovery-* ]]; then
    return 1
  fi
  /usr/bin/sha256sum "$evidence_file" > "$sidecar" || return 1
  [[ -f "$sidecar" && ! -L "$sidecar" && -s "$sidecar" ]]
}

record_phase() {
  local phase_name="$1"
  if (( test_mode == 1 )) && [[ "$phase_name" == FAILED_RESTORED && "${FAKE_FAIL_TERMINAL_RECOVERY_LEDGER:-}" == 1 ]]; then
    return 1
  fi
  if (( test_mode == 1 )) && [[ "$phase_name" == COMPLETE && "${FAKE_FAIL_COMPLETE_LEDGER:-}" == 1 ]]; then
    return 1
  fi
  printf 'phase=%s timestamp=%s\n' "$phase_name" "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" >> "$phase_ledger"
  /usr/bin/sha256sum "$phase_ledger" > "$phase_ledger.sha256"
}

# Keep the newest proven terminal rollout. Older proven terminal evidence and
# its matching backup set are removed before disk admission. This preserves an
# auditable completed cohort without allowing retained backup copies to
# deadlock the next rollback-safe rollout. Ambiguous, in-progress, and
# sentinel-referenced artifacts are never deleted.
ROLLOUT_TERMINAL_RETENTION_COUNT=1
ROLLOUT_EVIDENCE_BUDGET_BYTES=16777216
ROLLOUT_SAFETY_RESERVE_BYTES=268435456
ROLLOUT_SYSTEM_CONFIG_BUDGET_BYTES=1048576
ROLLOUT_RELEASE_COMMIT_BUDGET_BYTES=1048576

rollout_artifact_has_last_phase() {
  local dir="$1" pattern="$2" ledger="$1/phase-ledger.log" last
  [[ -f "$ledger" && ! -L "$ledger" && -f "$ledger.sha256" && ! -L "$ledger.sha256" ]] || return 1
  /usr/bin/sha256sum -c "$ledger.sha256" >/dev/null 2>&1 || return 1
  last="$(/usr/bin/grep '^phase=' "$ledger" | /usr/bin/tail -n 1 || true)"
  [[ "$last" =~ ^phase=($pattern)\  ]]
}

rollout_artifact_is_terminal() {
  rollout_artifact_has_last_phase "$1" 'COMPLETE|FAILED_RESTORED|PRE_BACKUP_RECOVERED'
}

remove_named_child_directory() {
  local root="$1" name="$2" target canonical root_canonical
  target="$root/$name"
  [[ -d "$target" && ! -L "$target" ]] || return 1
  canonical="$(/usr/bin/realpath -e -- "$target")"
  root_canonical="$(/usr/bin/realpath -e -- "$root")"
  [[ "$canonical" == "$root_canonical/$name" ]] || return 1
  /usr/bin/rm -rf -- "$canonical"
}

prune_rollout_retention() {
  local retention_count="$ROLLOUT_TERMINAL_RETENTION_COUNT"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_RETENTION_COUNT:-}" ]] && retention_count="$AGENT_BRIDGE_ROLLOUT_RETENTION_COUNT"
  [[ "$retention_count" =~ ^[1-9][0-9]*$ ]] || die "rollout retention must preserve at least one qualified restore point"
  local -a terminal=() refused=()
  local entry base
  while IFS= read -r entry; do
    [[ -n "$entry" ]] || continue
    [[ -d "$entry" && ! -L "$entry" ]] || continue
    base="$(/usr/bin/basename -- "$entry")"
    [[ "$base" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{40}$ ]] || continue
    # The running attempt is non-terminal before admission, but after
    # acceptance it becomes the newest proven restore point. Include it
    # then so superseded terminal backups can be pruned immediately.
    if [[ "$entry" == "$artifact_dir" ]] && ! rollout_artifact_is_terminal "$entry"; then
      continue
    fi
    if rollout_artifact_is_terminal "$entry"; then
      terminal+=("$base")
    elif rollout_artifact_has_last_phase "$entry" PRECONDITION_FAILED \
      && [[ ! -e "$backup_dir/$base" && ! -L "$backup_dir/$base" ]]; then
      refused+=("$base")
    fi
  done < <(/usr/bin/find "$log_dir" -mindepth 1 -maxdepth 1 -type d -print | /usr/bin/sort)
  # Refused attempts never stopped a service or wrote a backup, so their
  # evidence is pruned separately and never displaces a completed cohort.
  local refused_pruned=0 refused_index
  for (( refused_index=0; refused_index < ${#refused[@]} - retention_count; refused_index++ )); do
    remove_named_child_directory "$log_dir" "${refused[$refused_index]}" || die "failed to prune refused rollout evidence: ${refused[$refused_index]}"
    refused_pruned=$((refused_pruned + 1))
  done
  echo "rollout refused-attempt retention pruned=${refused_pruned}"
  local pruned=0 retained=${#terminal[@]} reclaimed_bytes=0 backup_bytes
  if (( ${#terminal[@]} > retention_count )); then
    local index name backup
    local remove_until=$(( ${#terminal[@]} - retention_count ))
    for (( index=0; index<remove_until; index++ )); do
      name="${terminal[$index]}"
      if [[ "$name" == "$(/usr/bin/basename -- "$artifact_dir")" ]]; then
        echo "rollout retention protected_backup=$name reason=current_accepted_attempt"
        continue
      fi
      backup="$backup_dir/$name"
      # Remove data first, evidence last. If backup cleanup is interrupted,
      # the verified ledger must remain for a later safe retry.
      if [[ -e "$backup" || -L "$backup" ]]; then
        if [[ ! -d "$backup" || -L "$backup" ]]; then
          echo "rollout retention protected_backup=$name reason=unsafe_backup_path"
          continue
        fi
        backup_bytes="$(/usr/bin/du -sb -- "$backup" 2>/dev/null | /usr/bin/cut -f1)"
        remove_named_child_directory "$backup_dir" "$name" || die "failed to prune proven terminal rollout backup: $name"
        [[ "$backup_bytes" =~ ^[0-9]+$ ]] && reclaimed_bytes=$((reclaimed_bytes + backup_bytes))
      fi
      remove_named_child_directory "$log_dir" "$name" || die "failed to prune proven terminal rollout evidence: $name"
      pruned=$((pruned + 1))
    done
    retained=$(( ${#terminal[@]} - pruned ))
  fi
  echo "rollout retention pruned=${pruned} retained_terminal=${retained} reclaimed_backup_bytes=${reclaimed_bytes}"
  # Historical backup cohorts without verified terminal evidence remain.
  # Name exact ambiguous cohorts for a later bounded recovery audit.
  local protected_count=0
  local held_name held_path
  for held_path in "$backup_dir"/*; do
    [[ -d "$held_path" && ! -L "$held_path" ]] || continue
    held_name="$(/usr/bin/basename -- "$held_path")"
    [[ "$held_name" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{40}$ ]] || continue
    if ! rollout_artifact_is_terminal "$log_dir/$held_name"; then
      echo "rollout retention protected_backup=$held_name reason=terminal_evidence_missing_or_invalid"
      protected_count=$((protected_count + 1))
    fi
  done
  echo "rollout retention protected_ambiguous_count=${protected_count}"
}

# The active pointer is the only rollback baseline for this transaction.  The
# target has already been staged and is needed for activation.  Every other
# immutable release is disposable only when it proves its own identity and is
# not referenced by an in-progress host-component preparation receipt.
# A host-component preparation receipt protects its release while a rollout
# is in progress. After acceptance only the new active release and the
# rollback release can be activated again, so other receipts are retired and
# their releases become reclaimable (#1100). Without this every activated
# release kept its receipt and immutable release retention never pruned.
retire_superseded_host_component_receipts() {
  (( release_mode == 1 )) || return 0
  local receipts="$release_root/.host-components-prepared" entry name retired=0
  [[ -d "$receipts" && ! -L "$receipts" ]] || { echo "host component receipt retirement retired=0"; return 0; }
  while IFS= read -r entry; do
    name="$(/usr/bin/basename -- "$entry" .json)"
    [[ "$(/usr/bin/basename -- "$entry")" == "$name.json" && "$name" =~ ^[0-9a-f]{40}$ ]] || continue
    [[ "$name" != "$expected_commit" && "$name" != "$previous_pointer_target" ]] || continue
    [[ -f "$entry" && ! -L "$entry" ]] || continue
    /usr/bin/rm -f -- "$entry" || return 1
    retired=$((retired + 1))
  done < <(/usr/bin/find "$receipts" -mindepth 1 -maxdepth 1 -type f -name '*.json' -print | /usr/bin/sort)
  echo "host component receipt retirement retired=${retired} retained_active=${expected_commit} retained_rollback=${previous_pointer_target}"
}

prune_immutable_release_retention() {
  (( release_mode == 1 )) || return 0
  local entry name manifest receipt manifest_commit unsafe_entry unsafe_owner pruned=0
  while IFS= read -r entry; do
    [[ -d "$entry" && ! -L "$entry" ]] || continue
    name="$(/usr/bin/basename -- "$entry")"
    [[ "$name" =~ ^[0-9a-f]{40}$ ]] || continue
    [[ "$name" != "$pointer_target" && "$name" != "$expected_commit" ]] || continue
    receipt="$release_root/.host-components-prepared/$name.json"
    [[ ! -e "$receipt" && ! -L "$receipt" ]] || continue
    manifest="$entry/manifest.json"
    [[ -f "$manifest" && ! -L "$manifest" ]] || continue
    manifest_commit="$(/usr/bin/grep -m1 -oE '"commit"[[:space:]]*:[[:space:]]*"[0-9a-f]{40}"' "$manifest" | /usr/bin/sed -E 's/.*"([0-9a-f]{40})"/\1/')"
    [[ "$manifest_commit" == "$name" ]] || continue
    unsafe_entry="$(/usr/bin/find "$entry" \( -type f -o -type d \) -perm /222 -print -quit)"
    unsafe_owner="$(/usr/bin/find "$entry" \( -type f -o -type d \) ! -uid "$secure_owner_uid" -print -quit)"
    [[ -z "$unsafe_entry" && -z "$unsafe_owner" ]] || continue
    /usr/bin/chmod -R u+w -- "$entry" || die "failed to make immutable release removable: $name"
    remove_named_child_directory "$release_root" "$name" || die "failed to prune unreferenced immutable release: $name"
    local provenance="$release_root/.${name}.staging-provenance.json"
    if [[ -e "$provenance" || -L "$provenance" ]]; then
      [[ -f "$provenance" && ! -L "$provenance" ]] || die "unsafe staging provenance for pruned release: $name"
      /usr/bin/rm -f -- "$provenance" || die "failed to prune provenance for immutable release: $name"
    fi
    pruned=$((pruned + 1))
  done < <(/usr/bin/find "$release_root" -mindepth 1 -maxdepth 1 -type d -print | /usr/bin/sort)
  echo "immutable release retention pruned=${pruned} retained_active=${pointer_target} retained_target=${expected_commit}"
}

prune_host_component_retention() {
  (( release_mode == 1 )) || return 0
  local active
  active="$(/usr/bin/readlink -- "$current_pointer" 2>/dev/null || true)"
  if [[ "$active" != "$expected_commit" || ! "$previous_pointer_target" =~ ^[0-9a-f]{40}$ || "$previous_pointer_target" == "$expected_commit" \
    || ! -d "$release_root/$previous_pointer_target" ]]; then
    echo "host component retention skipped reason=release_pins_ambiguous"
    return 0
  fi
  local helper="$release_root/$expected_commit/scripts/host-component-retention.sh"
  if [[ ! -f "$helper" || -L "$helper" ]] || ! ( validate_secure_path "$helper" file ); then
    echo "host component retention skipped reason=accepted_release_helper_unavailable"
    return 0
  fi
  # shellcheck source=scripts/host-component-retention.sh
  source "$helper"
  local unit
  local -a retention_env_files=("$shared_env" "$release_env")
  for unit in "${units[@]}"; do retention_env_files+=("$defaults_dir/${unit%.service}"); done
  prune_host_component_versions agy "$(agy_component_root)/components" remove_agy_version_directory agy_version_dir_is_managed \
    "$release_root/$expected_commit" "$release_root/$previous_pointer_target"
  local runtime_home
  runtime_home="$(resolve_runtime_home 2>/dev/null)" || { echo "host component retention skipped provider=cursor reason=runtime_home_unavailable"; return 0; }
  prune_host_component_versions cursor "$runtime_home/.local/share/agent-bridge/cursor-acp/versions" remove_runtime_child_directory cursor_version_dir_is_managed \
    "$release_root/$expected_commit" "$release_root/$previous_pointer_target" "$runtime_home/.local/bin/cursor-agent"
}

# Bundled Skills live in the runtime user's shared Skills home, which a release
# swap never touches. After acceptance, bring installed bundled-owned Skills in
# line with the accepted release. User-owned and locally edited Skills are left
# alone by the manager. This is hygiene: it never fails the accepted rollout.
reconcile_bundled_skills_after_acceptance() {
  (( release_mode == 1 )) || return 0
  local release_dir="$release_root/$expected_commit" runtime_home tsx manager output
  tsx="$release_dir/node_modules/tsx/dist/cli.mjs"
  manager="$release_dir/scripts/skill-manager.ts"
  if [[ ! -f "$tsx" || -L "$tsx" || ! -f "$manager" || -L "$manager" ]]; then
    echo "bundled skill reconciliation skipped reason=skill_manager_unavailable"
    return 0
  fi
  runtime_home="$(resolve_runtime_home 2>/dev/null)" || { echo "bundled skill reconciliation skipped reason=runtime_home_unavailable"; return 0; }
  if output="$(run_as_runtime /usr/bin/env -C "$runtime_home" HOME="$runtime_home" SHARED_MEMORY_HOME="$runtime_home" "$node_bin" "$tsx" "$manager" reconcile-bundled 2>&1)"; then
    echo "bundled skill reconciliation complete: $(printf '%s' "$output" | /usr/bin/tr -s '[:space:]' ' ' | /usr/bin/cut -c1-600)"
  else
    echo "bundled skill reconciliation failed (non-fatal): $(printf '%s' "$output" | /usr/bin/tr -s '[:space:]' ' ' | /usr/bin/cut -c1-600)" >&2
  fi
  return 0
}

regular_file_bytes() {
  local path="$1"
  if [[ ! -e "$path" && ! -L "$path" ]]; then
    printf '0'
    return 0
  fi
  [[ -f "$path" && ! -L "$path" ]] || die "disk admission cannot measure a non-regular path"
  /usr/bin/stat -c %s -- "$path"
}

# Managed host components are charged to their actual destination
# filesystem, never a single hardcoded root. Cursor installs beneath the
# runtime user's home directory; every other managed component installs
# beneath the root-owned /opt/agent-bridge/host-components tree.
resolve_runtime_home() {
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_RUNTIME_HOME:-}" ]]; then
    printf '%s' "${AGENT_BRIDGE_ROLLOUT_RUNTIME_HOME}"
    return 0
  fi
  local home
  home="$(/usr/bin/getent passwd "$runtime_user" | /usr/bin/cut -d: -f6)"
  [[ "$home" == /* ]] || die "runtime user home directory is unavailable for host-component admission"
  printf '%s' "$home"
}

ROLLOUT_HOST_COMPONENT_ROOT="${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_ROOT:-/opt/agent-bridge/host-components}"

# The Agy installer's own root, including its supported override, so retention
# and installation always resolve the same directory.
agy_component_root() {
  printf '%s' "${AGENT_BRIDGE_AGY_ACP_ROOT:-$ROLLOUT_HOST_COMPONENT_ROOT/agy-acp}"
}

host_component_root_for() {
  local id="$1"
  if [[ "$id" == cursor-acp ]]; then
    resolve_runtime_home
  else
    printf '%s' "$ROLLOUT_HOST_COMPONENT_ROOT"
  fi
}

# Prints "<id>\t<installer>\t<phase_protocol 0|1>" for every host component a
# release declares.
parse_release_host_components() {
  local release_dir="$1"
  [[ -f "$release_dir/package.json" && ! -L "$release_dir/package.json" ]] || die "release package manifest is missing: $release_dir"
  /usr/bin/python3 - "$release_dir/package.json" <<'PY'
import json, sys
manifest = json.load(open(sys.argv[1], encoding="utf-8"))
components = manifest.get("agentBridge", {}).get("hostComponents", [])
if not isinstance(components, list):
    raise SystemExit("host component manifest is malformed")
for component in components:
    if not isinstance(component, dict):
        raise SystemExit("host component manifest is malformed")
    component_id = component.get("id")
    installer = component.get("installer")
    if not isinstance(component_id, str) or not component_id:
        raise SystemExit("host component manifest entry is missing an id")
    if not isinstance(installer, str) or not installer.startswith("scripts/") or ".." in installer.split("/"):
        raise SystemExit("host component installer path is unsafe")
    phase = 1 if component.get("phase_protocol") == 1 else 0
    print(f"{component_id}\t{installer}\t{phase}")
PY
}

# Cursor's installer enforces its unprivileged-runtime-user boundary on
# every invocation, including this measurement call - never invoke it as
# root.
host_component_required_bytes() {
  local release_dir="$1" installer="$2" id="$3" bytes
  [[ -f "$release_dir/$installer" && ! -L "$release_dir/$installer" ]] || die "host component installer is missing: $release_dir/$installer"
  if [[ "$id" == cursor-acp ]]; then
    bytes="$(run_as_runtime /usr/bin/env "AGENT_BRIDGE_CURSOR_ACP_USER=$runtime_user" /usr/bin/bash "$release_dir/$installer" --print-required-bytes)" || die "host component byte preflight failed: $release_dir/$installer"
  else
    bytes="$(/usr/bin/bash "$release_dir/$installer" --print-required-bytes)" || die "host component byte preflight failed: $release_dir/$installer"
  fi
  bytes="${bytes//$'\n'/}"
  [[ "$bytes" =~ ^[0-9]+$ ]] || die "host component byte preflight was not numeric: $release_dir/$installer"
  printf '%s' "$bytes"
}

# Where a component's payload actually lives on disk, for measuring an
# already-installed legacy footprint. Must track each installer's own
# managed root exactly - install-cursor-acp.sh has always installed beneath
# the runtime user's home (~/.local/share/agent-bridge/cursor-acp), never
# under the root-owned /opt tree that host_component_root_for's admission
# bucket otherwise defaults to for every other component.
legacy_host_component_installed_root() {
  local id="$1"
  if [[ "$id" == cursor-acp ]]; then
    printf '%s/.local/share/agent-bridge/cursor-acp' "$(resolve_runtime_home)"
  elif [[ "$id" == agy-acp ]]; then
    agy_component_root
  else
    printf '%s/%s' "$ROLLOUT_HOST_COMPONENT_ROOT" "$id"
  fi
}

# A legacy (pre-phase-protocol) previous release must never be invoked with
# invented prepare/commit semantics. Its rollback allocation is instead
# conservatively bounded from the bytes it already occupies on its actual
# installed root - the same footprint a from-scratch reinstall would need
# to stage alongside, scaled by the same safety factor the phased
# installers apply to a remote archive's Content-Length. When nothing is
# installed yet there is nothing safe to bound, so admission must refuse
# rather than guess.
legacy_host_component_reserve_bytes() {
  local id="$1" root
  root="$(legacy_host_component_installed_root "$id")" || exit 1
  # A legacy component that has never created its managed root has no
  # rollback footprint to reserve. This is distinct from an unsafe or
  # uninspectable root: a dangling symlink still fails closed below.
  if [[ ! -e "$root" && ! -L "$root" ]]; then
    printf '0'
    return 0
  fi
  local safety_factor="${AGENT_BRIDGE_ROLLOUT_LEGACY_HOST_COMPONENT_SAFETY_FACTOR:-4}"
  [[ "$safety_factor" =~ ^[0-9]+$ ]] || die "legacy host component safety factor is not numeric"
  /usr/bin/python3 - "$root" "$safety_factor" <<'PY'
import os, stat, sys
root, factor = sys.argv[1], int(sys.argv[2])
if not os.path.isdir(root) or os.path.islink(root):
    print("unbounded")
    raise SystemExit(0)
total = 0
for current, _dirs, files in os.walk(root, followlinks=False):
    for name in files:
        path = os.path.join(current, name)
        try:
            info = os.lstat(path)
        except OSError:
            print("unbounded")
            raise SystemExit(0)
        if not stat.S_ISREG(info.st_mode):
            continue
        total += info.st_size
print(total * factor)
PY
}

# Prints "<destination-path>\t<bytes>\t<category>" lines for one release's
# declared host components. Legacy (non-phased) entries are tolerated only
# for the previous release and are never executed with phase semantics.
# A process-substitution consumer (`< <(cmd)`) runs `cmd` in its own
# unmonitored subshell - a `die` inside it would only exit that subshell,
# silently truncating the loop instead of aborting the rollout. Every call
# here that can fail closed is therefore captured into a variable first and
# explicitly checked, then read back via a here-string (no extra subshell).
host_component_requirement_lines() {
  local release_dir="$1" label="$2" id installer phase_protocol dest bytes parsed
  parsed="$(parse_release_host_components "$release_dir")" || die "release host component manifest is malformed: $release_dir"
  [[ -n "$parsed" ]] || return 0
  while IFS=$'\t' read -r id installer phase_protocol; do
    [[ -n "$id" ]] || continue
    dest="$(host_component_root_for "$id")" || exit 1
    if (( phase_protocol == 1 )); then
      bytes="$(host_component_required_bytes "$release_dir" "$installer" "$id")" || exit 1
    else
      [[ "$label" == previous ]] || die "release does not declare phased host-component preparation support: $id"
      bytes="$(legacy_host_component_reserve_bytes "$id")" || exit 1
      [[ "$bytes" != unbounded ]] || die "cannot conservatively bound legacy host component rollback allocation for $id; refusing before containment"
    fi
    printf '%s\t%s\t%s\n' "$dest" "$bytes" "host_component_${label}_${id}"
  done <<< "$parsed"
}

# Aggregate requirement lines covering every host component this rollout
# transaction can still touch (target preparation plus previous-release
# rollback), or the raw test override that bypasses invoking real
# installers.
host_component_disk_requirement_lines() {
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES:-}" ]]; then
    [[ "${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES}" =~ ^[0-9]+$ ]] || die "host component byte hook is not numeric"
    (( AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES == 0 )) && return 0
    # IFS=$'\t' read (the only consumer of these lines) treats tab as IFS
    # whitespace and strips a leading empty field, so the destination must
    # never be empty - release_root is unset outside release mode.
    printf '%s\t%s\t%s\n' "${release_root:-.}" "${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES}" host_component
    return 0
  fi
  (( release_mode == 1 )) || return 0
  [[ "$previous_pointer_target" =~ ^[0-9a-f]{40}$ ]] || die "previous release pointer target is unavailable for host-component admission"
  host_component_requirement_lines "$project_dir" target
  host_component_requirement_lines "$release_root/$previous_pointer_target" previous
}

# True only when every component the previous release declares already
# understands prepare/commit - the sole condition under which it is safe
# to invoke its installer with phase semantics at all.
previous_release_host_components_are_phased() {
  local id installer phase_protocol parsed
  parsed="$(parse_release_host_components "$release_root/$previous_pointer_target")" \
    || die "previous release host component manifest is malformed: $release_root/$previous_pointer_target"
  [[ -n "$parsed" ]] || return 0
  while IFS=$'\t' read -r id installer phase_protocol; do
    [[ -n "$id" ]] || continue
    (( phase_protocol == 1 )) || return 1
  done <<< "$parsed"
  return 0
}

# Shared by admit_host_preparation and admit_rollout_disk (dynamic bash
# scoping makes each caller's own `local -A device_*` arrays visible here).
add_disk_requirement() {
  local path="$1" bytes="$2" category="$3" device
  [[ "$bytes" =~ ^[0-9]+$ ]] || die "disk admission requirement is not numeric: $category"
  (( bytes == 0 )) && return 0
  device="$(filesystem_identity "$path")"
  device_required[$device]=$(( ${device_required[$device]:-0} + bytes ))
  [[ -n "${device_path[$device]:-}" ]] || device_path[$device]="$path"
  device_categories[$device]="${device_categories[$device]:-}${device_categories[$device]:+,}$category=$bytes"
}

filesystem_identity() {
  local path="$1" probe="$1"
  while [[ ! -e "$probe" && ! -L "$probe" ]]; do
    probe="$(/usr/bin/dirname -- "$probe")"
    [[ "$probe" != "/" ]] || break
  done
  [[ -d "$probe" && ! -L "$probe" ]] || die "disk admission cannot identify destination filesystem: $path"
  /usr/bin/stat -c %d -- "$probe" || die "disk admission cannot identify destination filesystem: $path"
}

measure_available_bytes() {
  local path="$1"
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES_COMMAND:-}" ]]; then
    local command_bytes
    command_bytes="$("${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES_COMMAND}" "$path")" || die "available byte command failed"
    command_bytes="${command_bytes//$'\n'/}"
    [[ "$command_bytes" =~ ^[0-9]+$ ]] || die "available byte command did not return an integer"
    printf '%s' "$command_bytes"
    return 0
  fi
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES:-}" ]]; then
    [[ "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES}" =~ ^[0-9]+$ ]] || die "available byte hook is not numeric"
    printf '%s' "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES}"
    return 0
  fi
  local probe="$path"
  while [[ ! -e "$probe" && ! -L "$probe" ]]; do probe="$(/usr/bin/dirname -- "$probe")"; done
  local available
  available="$(/usr/bin/df -B1 --output=avail -- "$probe" | /usr/bin/tail -n 1 | /usr/bin/tr -d '[:space:]')" || die "unable to measure available disk"
  [[ "$available" =~ ^[0-9]+$ ]] || die "unable to measure available disk"
  printf '%s' "$available"
}

admit_rollout_disk() {
  local database backup_bytes=0 slack_bytes=0 main_bytes wal_bytes migration_bytes migration_class
  local evidence_bytes="$ROLLOUT_EVIDENCE_BUDGET_BYTES"
  local reserve_bytes="$ROLLOUT_SAFETY_RESERVE_BYTES"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES:-}" ]] && reserve_bytes="${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES}"
  [[ "$reserve_bytes" =~ ^[0-9]+$ && "$evidence_bytes" =~ ^[0-9]+$ ]] || die "disk admission budget is not numeric"
  local post_checkpoint relocation_bytes=0
  local -A device_required=() device_available=() device_path=() device_categories=()
  disk_shortfall_device=""
  disk_shortfall_bytes=0
  disk_shortfall_available=0
  local insufficient_devices=0
  for database in "${databases[@]}"; do
    main_bytes="$(regular_file_bytes "$database")"
    wal_bytes="$(regular_file_bytes "${database}-wal")"
    regular_file_bytes "${database}-shm" >/dev/null
    # Checkpoint can grow the main file by the WAL before the WAL is removed.
    # The backup and the restore temporary are both that post-checkpoint size.
    post_checkpoint=$((main_bytes + wal_bytes))
    backup_bytes=$((backup_bytes + post_checkpoint))
    slack_bytes=$((slack_bytes + wal_bytes))
    migration_class="${migration_growth_by_database[$database]:-}"
    case "$migration_class" in
      copy) migration_bytes="$post_checkpoint" ;;
      none) migration_bytes=0 ;;
      *) die "migration growth contract is missing for $database" ;;
    esac
    add_disk_requirement "$(/usr/bin/dirname -- "$database")" "$wal_bytes" checkpoint_slack
    add_disk_requirement "$(/usr/bin/dirname -- "$database")" "$migration_bytes" migration_growth
    add_disk_requirement "$(/usr/bin/dirname -- "$database")" "$post_checkpoint" restore_scratch
    add_disk_requirement "$backup_dir" "$post_checkpoint" database_backup
  done
  local restore_bytes="$backup_bytes"
  if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
    relocation_bytes="$(regular_file_bytes "$health_relocation_source")"
    add_disk_requirement "$(/usr/bin/dirname -- "$health_relocation_target")" "$relocation_bytes" health_relocation
  fi
  add_disk_requirement "$log_dir" "$evidence_bytes" evidence
  # Contained publication writes only bounded temporary unit/pointer/receipt
  # files. Charge their actual destination filesystems explicitly.
  add_disk_requirement "$systemd_dir" "$ROLLOUT_SYSTEM_CONFIG_BUDGET_BYTES" system_config
  if (( release_mode == 1 )); then
    add_disk_requirement "$release_root" "$ROLLOUT_RELEASE_COMMIT_BUDGET_BYTES" release_commit
  fi
  # Host components are charged to their own real destination filesystem
  # (Cursor to the runtime user's home, everything else to the managed
  # /opt root) rather than a single assumed release-filesystem estimate.
  local host_dest host_bytes host_category host_lines
  host_lines="$(host_component_disk_requirement_lines)" || die "host component disk requirement enumeration failed"
  while IFS=$'\t' read -r host_dest host_bytes host_category; do
    [[ -n "$host_dest" ]] || continue
    add_disk_requirement "$host_dest" "$host_bytes" "$host_category"
  done <<< "$host_lines"
  local device available required
  for device in "${!device_required[@]}"; do
    required=$(( device_required[$device] + reserve_bytes ))
    available="$(measure_available_bytes "${device_path[$device]}")" || die "unable to measure available disk"
    [[ "$available" =~ ^[0-9]+$ ]] || die "unable to measure available disk"
    device_available[$device]="$available"
    echo "disk admission device=$device path=${device_path[$device]} available=$available required=$required reserve=$reserve_bytes categories=${device_categories[$device]}"
    if (( available < required )); then
      echo "disk admission shortfall on device=$device: available=$available required=$required" >&2
      insufficient_devices=$((insufficient_devices + 1))
      disk_shortfall_device="$device"
      disk_shortfall_bytes=$((required - available))
      disk_shortfall_available="$available"
    fi
  done
  if (( insufficient_devices > 0 )); then
    (( insufficient_devices == 1 )) || disk_shortfall_device=""
    return 1
  fi
  record_phase DISK_ADMITTED || die "disk admission evidence could not be recorded"
}

admit_host_preparation() {
  (( release_mode == 1 )) || return 0
  local reserve_bytes="$ROLLOUT_SAFETY_RESERVE_BYTES"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES:-}" ]] && reserve_bytes="${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES}"
  [[ "$reserve_bytes" =~ ^[0-9]+$ ]] || die "disk admission budget is not numeric"
  local -A device_required=() device_available=() device_path=() device_categories=()
  local host_dest host_bytes host_category host_lines
  host_lines="$(host_component_disk_requirement_lines)" || die "host component disk requirement enumeration failed"
  while IFS=$'\t' read -r host_dest host_bytes host_category; do
    [[ -n "$host_dest" ]] || continue
    add_disk_requirement "$host_dest" "$host_bytes" "$host_category"
  done <<< "$host_lines"
  local device available required
  for device in "${!device_required[@]}"; do
    required=$(( device_required[$device] + reserve_bytes ))
    available="$(measure_available_bytes "${device_path[$device]}")"
    device_available[$device]="$available"
    echo "host preparation admission device=$device path=${device_path[$device]} available=$available required=$required reserve=$reserve_bytes categories=${device_categories[$device]}"
    (( available >= required )) || die "insufficient disk for host-component preparation on device=$device: available=$available required=$required"
  done
  record_phase HOST_PREPARATION_ADMITTED
}

# Only existing freelist pages on the refused device justify an offline VACUUM.
# The candidate inventory is pinned by the already-validated DB preflight.
select_disk_rescue_compaction() {
  [[ -n "$disk_shortfall_device" && "$disk_shortfall_bytes" =~ ^[1-9][0-9]*$ ]] || return 1
  local reserve_bytes="$ROLLOUT_SAFETY_RESERVE_BYTES"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES:-}" ]] && reserve_bytes="$AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES"
  local candidates="$artifact_dir/sqlite-compaction-candidates.txt" backup_device
  backup_device="$(filesystem_identity "$backup_dir")" || return 1
  if ! /usr/bin/python3 - "$artifact_dir/preflight-evidence.json" "$disk_shortfall_device" "$disk_shortfall_bytes" "$disk_shortfall_available" "$reserve_bytes" "$backup_device" "${databases[@]}" > "$candidates" <<'PY'
import json, os, stat, sys
try:
    evidence, device, shortfall, available, reserve, backup_device, *inventory = sys.argv[1:]
    shortfall, available, reserve = int(shortfall), int(available), int(reserve)
    rows = json.load(open(evidence, encoding="utf-8"))["databases"]
    if len(rows) != len(inventory) or {r["path"] for r in rows} != set(inventory):
        raise ValueError("database preflight inventory mismatch")
    selected = []
    recovered = 0
    peak_temp = 0
    for row in rows:
        path = row["path"]
        st = os.lstat(path)
        if not stat.S_ISREG(st.st_mode) or str(st.st_dev) != device:
            continue
        info = row.get("sqliteStorage") or {}
        page, pages, free, size = (info[k] for k in ("pageSize", "pageCount", "freePages", "fileBytes"))
        if not all(type(x) is int and x >= 0 for x in (page, pages, free, size)) or page == 0 or free > pages or size != st.st_size:
            raise ValueError("invalid SQLite storage evidence")
        reclaim = page * free
        if reclaim < 64 * 1024 * 1024 or free * 5 < pages:
            continue
        wal = path + "-wal"
        if os.path.islink(wal):
            raise ValueError("unsafe SQLite WAL sidecar")
        wal_bytes = os.lstat(wal).st_size if os.path.isfile(wal) else 0
        compact_bytes = max(page, size - reclaim + wal_bytes)
        peak_temp = max(peak_temp, 2 * compact_bytes + wal_bytes)
        # Restore scratch is on the DB device. Backup savings apply only
        # when the backup directory shares that same filesystem.
        recovered += (2 if backup_device == device else 1) * (reclaim * 9 // 10)
        selected.append(path)
    if not selected or recovered < shortfall or available < reserve + peak_temp:
        raise ValueError("insufficient reclaimable pages or VACUUM temporary headroom")
    print("\n".join(selected))
except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
    print(f"disk compaction not admitted: {error}", file=sys.stderr)
    sys.exit(1)
PY
  then
    /usr/bin/rm -f -- "$candidates"
    return 1
  fi
  mapfile -t compaction_databases < "$candidates"
  (( ${#compaction_databases[@]} > 0 )) || return 1
  compaction_db_args=()
  local database unit
  for database in "${compaction_databases[@]}"; do
    compaction_db_args+=(--db "$database")
    for unit in "${!unit_databases[@]}"; do
      if [[ "${unit_databases[$unit]}" == "$database" ]]; then
        compaction_db_args+=(--resolving-unit "$database=$unit" --database-role "$database=${unit_roles[$unit]}")
      fi
    done
    for unit in "${!unit_autonomy_databases[@]}"; do
      if [[ "${unit_autonomy_databases[$unit]}" == "$database" ]]; then
        compaction_db_args+=(--resolving-unit "$database=$unit" --database-role "$database=interactive")
      fi
    done
  done
  echo "disk compaction admitted database_count=${#compaction_databases[@]} deficit=$disk_shortfall_bytes"
}

# Service-unit containment does not prove exclusive SQLite access: a live outward
# ACP process can sit outside the stopped bot cgroup and keep writing. A release
# interrupts in-process Runs, so after the units stop every process still holding
# a managed database (or its WAL/SHM) open is terminated if it belongs to the
# database owner, and containment is proven only when no holder remains. A
# holder that cannot be terminated, belongs to another account, or reappears
# fails closed before any checkpoint, backup, migration or restore. Any
# same-owner process holding the database (including an operator's sqlite3
# shell) is terminated: exclusive access is the point of the boundary.
sqlite_fence_record=""
sqlite_fence_active=0
contain_sqlite_writers() {
  local evidence="$artifact_dir/${1%.json}-sqlite-writers.json" verify_only="${2:-0}"
  (( verify_only == 1 )) || sqlite_fence_active=1
  /usr/bin/python3 - "$$" "$evidence" "$sqlite_fence_record" "$verify_only" "${databases[@]}" <<'PY'
import json, os, signal, sys, time
self_pid, evidence_path, fence_record, verify_only, dbs = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4] == "1", sys.argv[5:]
targets = {}
for db in dbs:
    real = os.path.realpath(db)
    owner = os.stat(real).st_uid if os.path.exists(real) else None
    for suffix in ("", "-wal", "-shm"):
        targets[real + suffix] = owner
# Fence first, scan second. A point-in-time holder scan cannot exclude a process
# that opens the database afterwards, so every managed file is set to mode 000
# before any scan: nothing but the owner-run rollout database tool (which lifts
# and restores the fence per invocation) or root can open it from here on. The
# original modes are recorded once; the scan below then only has to deal with
# handles that were already open.
try:
    with open(fence_record) as handle:
        recorded = json.load(handle)
except FileNotFoundError:
    recorded = {}
for path in targets:
    try:
        mode = os.lstat(path).st_mode & 0o777
    except FileNotFoundError:
        continue
    if mode and path not in recorded:
        recorded[path] = mode
    os.chmod(path, 0)
with open(fence_record, "w") as handle:
    json.dump(recorded, handle)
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
def finish(code):
    with open(evidence_path, "w") as handle:
        json.dump(evidence, handle)
    sys.exit(code)
if verify_only:
    # Re-check after a database tool lifted the fence for its own run: any
    # holder now opened the database inside that window, so offline work is
    # no longer exclusive. Never signal here; the failure path re-contains.
    found, unreadable = holders()
    if unreadable or found:
        evidence["result"] = "late_writer"; evidence["pids"] = sorted(found); finish(1)
    finish(0)
for attempt in range(3):
    found, unreadable = holders()
    if unreadable:
        evidence["result"] = "unreadable_process_table"; finish(1)
    if not found:
        finish(0)
    for pid, (owner, link, caller) in found.items():
        if caller:
            evidence["result"] = "caller_database_handle"; evidence["pid"] = pid; finish(1)
    for pid, (owner, link, caller) in found.items():
        try:
            uid = os.stat(f"/proc/{pid}").st_uid
        except OSError:
            continue
        if owner is None or uid != owner:
            evidence["result"] = "foreign_writer"; evidence["pid"] = pid; finish(1)
        if not any(item["pid"] == pid for item in evidence["terminated"]):
            evidence["terminated"].append({"pid": pid, "file": link})
        try: os.kill(pid, signal.SIGTERM)
        except OSError: pass
    deadline = time.time() + 3
    while time.time() < deadline and holders()[0]:
        time.sleep(0.2)
    found, unreadable = holders()
    if unreadable:
        evidence["result"] = "unreadable_process_table"; finish(1)
    for pid, (owner, link, caller) in found.items():
        if caller:
            evidence["result"] = "caller_database_handle"; evidence["pid"] = pid; finish(1)
        try:
            uid = os.stat(f"/proc/{pid}").st_uid
        except OSError:
            continue
        if owner is None or uid != owner:
            evidence["result"] = "foreign_writer"; evidence["pid"] = pid; finish(1)
        try: os.kill(pid, signal.SIGKILL)
        except OSError: pass
    time.sleep(0.3)
found, _ = holders()
evidence["result"] = "uncontained_writer"
evidence["pids"] = sorted(found)
finish(1)
PY
  local status=$?
  [[ -f "$evidence" ]] && /usr/bin/sha256sum "$evidence" > "${evidence%.json}.sha256"
  return "$status"
}

# Lifts the offline-exclusion fence set by contain_sqlite_writers; only called
# immediately before services are allowed to start again. Restored database
# files already carry their original mode, which this rewrites unchanged.
unfence_sqlite_files() {
  sqlite_fence_active=0
  [[ -f "$sqlite_fence_record" ]] || return 0
  /usr/bin/python3 - "$sqlite_fence_record" <<'PY' || return 1
import json, os, sys
recorded = json.load(open(sys.argv[1]))
for path, mode in recorded.items():
    if os.path.lexists(path):
        os.chmod(path, mode)
    # Sidecars created while fenced (e.g. by a migration) take the main file's mode.
    base = path.removesuffix("-wal").removesuffix("-shm")
    for suffix in ("-wal", "-shm"):
        if path == base and os.path.lexists(base + suffix) and (os.lstat(base + suffix).st_mode & 0o777) == 0:
            os.chmod(base + suffix, mode)
PY
}

stop_and_verify_all_services() {
  local stop_ok=1 verify_ok=1 unit active_state sub_state result exec_main_code exec_main_status
  local main_pid control_pid control_group cgroup_path cgroup_file pid pair_ok value index
  local cgroup_list_file procs_content
  local -a cgroup_files=()
  local evidence_name="${1:-containment-evidence.json}" evidence_file="$artifact_dir/${1:-containment-evidence.json}" first_unit=1
  local -a remaining_pids=()
  local -a containment_units=("${units[@]}")
  if (( remote_mcp_installed )); then containment_units+=("$remote_mcp_unit"); fi
  # A legacy bot's outward worker is an auxiliary dependency, not a second DB
  # or rollout inventory entry. Verify its full cgroup is contained with the
  # parent before taking the existing SQLite backup.
  if [[ -n "${selected_units[agent-bridge-bot.service]:-}" &&
        -z "${selected_units[agent-bridge-outward-capacity.service]:-}" ]]; then
    local auxiliary="$systemd_unit_dir/agent-bridge-outward-capacity.service"
    if [[ -e "$auxiliary" || -L "$auxiliary" ]]; then
      [[ -f "$auxiliary" && ! -L "$auxiliary" ]] ||
        die "legacy outward capacity unit is unsafe"
      /usr/bin/grep -Fxq '# Managed by Agent Bridge outward-capacity host component' "$auxiliary" ||
        die "legacy outward capacity unit has an unknown owner"
      containment_units+=("agent-bridge-outward-capacity.service")
    fi
  fi
  if ! "$systemctl_cmd" stop "${containment_units[@]}"; then stop_ok=0; fi
  printf '{\n  "createdAt": "%s",\n  "stopCommandSucceeded": %s,\n  "units": [\n' \
    "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" "$([[ "$stop_ok" == 1 ]] && echo true || echo false)" > "$evidence_file"
  for unit in "${containment_units[@]}"; do
    if ! active_state="$("$systemctl_cmd" show "$unit" --property=ActiveState --value 2>/dev/null)" \
      || ! sub_state="$("$systemctl_cmd" show "$unit" --property=SubState --value 2>/dev/null)" \
      || ! result="$("$systemctl_cmd" show "$unit" --property=Result --value 2>/dev/null)" \
      || ! exec_main_code="$("$systemctl_cmd" show "$unit" --property=ExecMainCode --value 2>/dev/null)" \
      || ! exec_main_status="$("$systemctl_cmd" show "$unit" --property=ExecMainStatus --value 2>/dev/null)" \
      || ! main_pid="$("$systemctl_cmd" show "$unit" --property=MainPID --value 2>/dev/null)" \
      || ! control_pid="$("$systemctl_cmd" show "$unit" --property=ControlPID --value 2>/dev/null)" \
      || ! control_group="$("$systemctl_cmd" show "$unit" --property=ControlGroup --value 2>/dev/null)"; then
      verify_ok=0
      active_state=unknown; sub_state=unknown; result=unknown; exec_main_code=unknown; exec_main_status=unknown
      main_pid=unknown; control_pid=unknown; control_group=unknown
    fi
    for value in "$active_state" "$sub_state" "$result" "$exec_main_code" "$exec_main_status" "$main_pid" "$control_pid"; do
      [[ "$value" =~ ^[A-Za-z0-9_-]+$ ]] || verify_ok=0
    done
    [[ -z "$control_group" || ( "$control_group" == /* && "$control_group" != *..* && "$control_group" =~ ^/[A-Za-z0-9_@./:-]+$ ) ]] || verify_ok=0
    pair_ok=0
    [[ "$active_state" == inactive && ( "$sub_state" == dead || "$sub_state" == exited ) ]] && pair_ok=1
    [[ "$active_state" == failed && ( "$sub_state" == dead || "$sub_state" == failed ) ]] && pair_ok=1
    (( pair_ok == 1 )) || verify_ok=0
    [[ "$main_pid" == 0 && "$control_pid" == 0 ]] || verify_ok=0
    remaining_pids=()
    if [[ -n "$control_group" ]]; then
      if [[ "$control_group" != /* || "$control_group" == *..* ]]; then
        verify_ok=0
      else
        cgroup_path="$cgroup_root$control_group"
        if [[ ! -d "$cgroup_path" || -L "$cgroup_path" ]]; then
          verify_ok=0
        else
          cgroup_list_file="$(/usr/bin/mktemp)"
          cgroup_files=()
          if ! /usr/bin/find "$cgroup_path" -type f -name cgroup.procs -print0 > "$cgroup_list_file" 2>/dev/null; then
            verify_ok=0
          else
            mapfile -d '' -t cgroup_files < "$cgroup_list_file"
            for cgroup_file in "${cgroup_files[@]}"; do
              [[ -z "$cgroup_file" ]] && continue
              if ! procs_content="$(< "$cgroup_file")" 2>/dev/null; then
                verify_ok=0
                continue
              fi
              while IFS= read -r pid || [[ -n "$pid" ]]; do
                [[ -z "$pid" ]] && continue
                if [[ "$pid" =~ ^[1-9][0-9]*$ ]]; then remaining_pids+=("$pid"); else verify_ok=0; fi
              done <<< "$procs_content"
            done
          fi
          /usr/bin/rm -f -- "$cgroup_list_file"
        fi
      fi
    fi
    (( ${#remaining_pids[@]} == 0 )) || verify_ok=0
    (( first_unit == 1 )) || printf ',\n' >> "$evidence_file"
    first_unit=0
    printf '    {"unit":"%s","ActiveState":"%s","SubState":"%s","Result":"%s","ExecMainCode":"%s","ExecMainStatus":"%s","MainPID":%s,"ControlPID":%s,"ControlGroup":"%s","remainingCgroupPids":[' \
      "$unit" "$active_state" "$sub_state" "$result" "$exec_main_code" "$exec_main_status" \
      "$([[ "$main_pid" =~ ^[0-9]+$ ]] && echo "$main_pid" || echo -1)" \
      "$([[ "$control_pid" =~ ^[0-9]+$ ]] && echo "$control_pid" || echo -1)" "$control_group" >> "$evidence_file"
    for index in "${!remaining_pids[@]}"; do
      (( index == 0 )) || printf ',' >> "$evidence_file"
      printf '%s' "${remaining_pids[$index]}" >> "$evidence_file"
    done
    printf ']}' >> "$evidence_file"
  done
  printf '\n  ]\n}\n' >> "$evidence_file"
  contain_sqlite_writers "$evidence_name" || { echo "SQLite writers could not be contained" >&2; verify_ok=0; }
  if ! /usr/bin/sha256sum "$evidence_file" > "$artifact_dir/${evidence_name%.json}.sha256"; then
    verify_ok=0
  fi
  if (( verify_ok == 0 )); then
    echo "CONTAINMENT INCOMPLETE: stop_ok=$stop_ok verify_ok=$verify_ok" >&2
    return 1
  fi
  (( stop_ok == 1 )) || echo "systemctl stop returned nonzero; containment independently verified" >&2
  echo "all selected services verified stopped"
}

recontain_after_recovery_failure() {
  containment_verified=0
  if stop_and_verify_all_services rollback-containment-evidence.json; then
    containment_verified=1
  else
    echo "recovery containment could not be re-proven; services remain in an uncertain state" >&2
  fi
  return 1
}

record_recovery_phase() {
  local phase_name="$1"
  if ! record_phase "$phase_name"; then
    echo "failed to durably record recovery phase=$phase_name" >&2
    recontain_after_recovery_failure
    return 1
  fi
}

validate_sqlite_sidecars() {
  local database sidecar
  for database in "${databases[@]}"; do
    for sidecar in "${database}-wal" "${database}-shm"; do
      if [[ -e "$sidecar" || -L "$sidecar" ]]; then
        [[ -f "$sidecar" && ! -L "$sidecar" ]] || die "SQLite sidecar is not a regular non-symlink file: $sidecar"
      fi
    done
  done
}

clear_stale_sqlite_sidecars() {
  local database wal_size
  validate_sqlite_sidecars
  for database in "${databases[@]}"; do
    if [[ -e "${database}-wal" ]]; then
      wal_size="$(/usr/bin/stat -c %s "${database}-wal")"
      [[ "$wal_size" =~ ^[0-9]+$ ]] || die "unable to determine SQLite WAL size: ${database}-wal"
      (( wal_size == 0 )) || die "database has a non-empty WAL after offline checkpoint: $database"
    fi
    if [[ -e "${database}-wal" || -e "${database}-shm" ]]; then
      echo "clear-stale-sidecars database=$database"
      /usr/bin/rm -f -- "${database}-wal" "${database}-shm"
      [[ ! -e "${database}-wal" && ! -L "${database}-wal" && ! -e "${database}-shm" && ! -L "${database}-shm" ]] || die "failed to clear stale SQLite sidecars: $database"
    fi
  done
}

# Removes the sentinel only when sentinel_removable=1 was explicitly set —
# never inferred from $? (the script's own exit status stays nonzero on
# every failure path, including a cleanly auto-restored one, so exit code
# alone can never signal "safe to retry"). Fail-closed: this only reports
# success once it has positively re-verified that the sentinel still is the
# exact one this invocation created (matched by device:inode, captured in
# $sentinel_identity right after creation) and that it is genuinely gone
# afterward. A sentinel that is missing, symlinked, non-regular, or no
# longer matches that identity is never silently treated as "already fine"
# — each of those is its own cleanup failure requiring manual review, not a
# no-op.
remove_sentinel_if_removable() {
  (( sentinel_removable == 1 )) || return 0
  if [[ -z "${sentinel_identity:-}" ]]; then
    echo "SENTINEL CLEANUP FAILED: no sentinel identity recorded for this invocation — manual review required" >&2
    return 1
  fi
  if [[ ! -e "$sentinel_path" && ! -L "$sentinel_path" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel unexpectedly missing before this invocation could remove it: $sentinel_path — manual review required" >&2
    return 1
  fi
  if [[ -L "$sentinel_path" || ! -f "$sentinel_path" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel changed shape (symlink or non-regular) before removal, refusing to touch it: $sentinel_path — manual review required" >&2
    return 1
  fi
  local current_identity
  current_identity="$(/usr/bin/stat -c '%d:%i' "$sentinel_path" 2>/dev/null || true)"
  if [[ "$current_identity" != "$sentinel_identity" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel at $sentinel_path is no longer the one this invocation created (identity mismatch) — manual review required" >&2
    return 1
  fi
  if ! /usr/bin/rm -f -- "$sentinel_path"; then
    echo "SENTINEL CLEANUP FAILED: rm failed for $sentinel_path — manual review required" >&2
    return 1
  fi
  if [[ -e "$sentinel_path" || -L "$sentinel_path" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel still present after removal attempt: $sentinel_path — manual review required" >&2
    return 1
  fi
  echo "rollout sentinel removed: $sentinel_path"
  return 0
}

# The ordinary protected rollout reuses OSS's existing all-role atomic idle
# fence. Its acquisition receipt is held by this still-live shell PID; the
# separate TSX CLI must never become the durable owner.
release_rollout_idle_fence() {
  case "$idle_fence_state" in
    none) return 0 ;;
    acquired) ;;
    *)
      echo "protected idle fence ownership unverified; retain rollout sentinel for trusted recovery" >&2
      return 1
      ;;
  esac
  local outcome
  if ! outcome="$(run_as_runtime "$node_bin" "$project_dir/node_modules/tsx/dist/cli.mjs" "$project_dir/scripts/idle-maintenance.ts" release "${idle_release_args[@]}")"; then
    echo "protected idle fence release failed; retain rollout sentinel for trusted recovery" >&2
    return 1
  fi
  if [[ "$outcome" != '{"released":true}' ]]; then
    echo "protected idle fence release was not verified; retain rollout sentinel for trusted recovery" >&2
    return 1
  fi
  idle_fence_state=none
  return 0
}

on_exit() {
  status=$?
  set +e
  if ! rollback_cleanup_timer; then
    status=1
    echo "rollback cleanup timer failed; manual review required" >&2
  fi
  if (( status == 0 && completed == 1 )); then
    # Do not call the normal failure path after an already-accepted release:
    # it would stop healthy services. Keep the sentinel if the fence cannot
    # be released by its exact tokens.
    if ! release_rollout_idle_fence; then
      echo "release accepted but idle fence release requires operator recovery" >&2
      exit 1
    fi
    sentinel_removable=1
    if remove_sentinel_if_removable; then
      return 0
    fi
    echo "rollout completed successfully but automatic sentinel cleanup failed; manual review required before the next rollout" >&2
    exit 1
  fi
  if (( release_accepted == 1 && completed == 0 )); then
    # A failed exact-token release is not a health-unit retirement failure.
    # Never retry a potentially partial multi-role release or remove its sentinel.
    if [[ "$idle_fence_state" != none ]]; then
      echo "STATE: ACCEPTED_IDLE_FENCE_RELEASE_FAILED — healthy release accepted, fence release unverified; sentinel retained for trusted recovery" >&2
      exit 1
    fi
    # The release itself already activated, started, and passed acceptance,
    # and the only step that can still fail before `completed=1` is the
    # trailing, unrelated health-unit retirement — containing/stopping the
    # already-healthy new release for it would be strictly worse than
    # leaving it running and flagging the orphaned-unit cleanup for manual
    # follow-up. Once `completed=1` is set, a later failure (e.g. writing
    # the completion ledger/result files) is a distinct problem and must
    # not be mislabeled as this one or allowed to clear the sentinel.
    echo "STATE: ACCEPTED_HEALTH_RETIREMENT_FAILED — release $expected_commit is running and accepted; retired health-unit cleanup failed and needs manual follow-up" >&2
    if ! release_rollout_idle_fence; then
      echo "idle fence release requires operator recovery; sentinel retained" >&2
      exit 1
    fi
    sentinel_removable=1
    if ! remove_sentinel_if_removable; then
      echo "automatic sentinel cleanup also failed; manual review required in addition to the failure above" >&2
    fi
    exit 1
  fi
  echo "rollout failed status=$status start_attempted=$start_attempted services_started=$services_started; containing services"
  containment_verified=0
  sentinel_removable=0
  if (( stop_attempted == 0 )); then
    # Pure precondition failure — services were never touched, containment
    # was never even attempted. A bare re-invocation behaves identically to
    # the first attempt. Mark this invocation's own ledger terminal so later
    # retention can prune the refused attempt's evidence.
    sentinel_removable=1
    if ! release_rollout_idle_fence; then
      sentinel_removable=0
      status=1
    fi
    if (( phase_ledger_created == 1 )) && ! record_phase PRECONDITION_FAILED; then
      status=1
      echo "refused rollout evidence could not be marked terminal: $phase_ledger" >&2
    fi
  else
    if stop_and_verify_all_services; then
      containment_verified=1
    else
      status=1
      echo "STATE: containment could not be re-proven — rollback skipped, stopped state is genuinely uncertain; sentinel retained" >&2
    fi
    if (( containment_verified == 1 )); then
      if (( start_attempted == 1 )); then
        # Services were already started against the new schema before
        # failing — an automatic DB rollback here could race live writes,
        # so this always requires operator judgment, never an automatic
        # retry. Migrated databases and evidence are preserved as-is.
        echo "STATE: STOPPED_PRESERVED — services stopped after a post-start failure; database is on the NEW schema; no automatic restore attempted; sentinel retained, operator review required" >&2
      elif (( backup_completed == 1 )); then
        # backup_completed is only set after backup_databases() returns
        # successfully for the *whole* cohort — unlike a bare manifest
        # existence/non-empty check, which would already be true the
        # instant the header row is written, before any actual database has
        # been copied. Without this distinction, a failure partway through
        # backup_databases() itself would be misrouted into attempting
        # (and correctly failing) a restore of zero actually-backed-up
        # databases, mislabeling a STOPPED_UNCHANGED state as
        # RESTORE_INCOMPLETE — same sentinel outcome (retained) either way,
        # but the wrong operator-facing recovery instructions.
        if restore_backups; then
          # restore_backups() only returns success once every database's
          # SHA-256 has been independently re-verified against the backup
          # manifest — "restored" and "verified" are the same check here,
          # not two separate steps that could disagree.
          if ! record_phase DATABASES_RESTORED; then
            status=1
            echo "STATE: RESTORE_INCOMPLETE — database restoration completed but its durable recovery phase could not be recorded; manual review required; sentinel retained" >&2
          elif (( release_mode == 1 )) && ! restore_previous_release_and_start; then
            status=1
            echo "STATE: RESTORE_INCOMPLETE — databases restored but previous release pointer/service recovery failed; manual review required; sentinel retained" >&2
          elif ! record_phase FAILED_RESTORED; then
            status=1
            recovery_running=0
            recontain_after_recovery_failure
            echo "STATE: RESTORE_INCOMPLETE — previous release recovery completed but its terminal phase could not be recorded; manual review required; sentinel retained" >&2
          else
            echo "STATE: FAILED_RESTORED — cohort restored and verified; previous release restored and healthy; sentinel will be removed, but this is 'safe to hand to the documented recovery flow,' not 'safe to bare-retry'" >&2
            sentinel_removable=1
          fi
        else
          status=1
          echo "STATE: RESTORE_INCOMPLETE — automatic restore failed or could not be fully verified for every database; manual restoration required; sentinel retained" >&2
        fi
      else
        # No database migration has run. A checkpoint may have changed the
        # SQLite file layout, but the release is still on the old schema and
        # no complete backup is trusted. Recover directly to the previous
        # release before any new service can start; partial backup artifacts
        # are never used as a restore source.
        if (( release_mode == 1 )) && restore_previous_release_and_start && record_phase PRE_BACKUP_RECOVERED; then
          echo "STATE: PRE_BACKUP_RECOVERED — existing database records retained (file layout may be compacted); previous release restored and healthy; partial backup artifacts under $backup_set are not trusted" >&2
          sentinel_removable=1
        else
          status=1
          echo "STATE: PRE_BACKUP_RECOVERY_INCOMPLETE — no complete verified cohort backup exists; previous release recovery failed; sentinel retained for manual review" >&2
        fi
      fi
    fi
  fi
  # The fence spans the whole offline window including rollback; release it
  # last so a stopped, uncertain host stays operable for the operator.
  if ! unfence_sqlite_files; then
    echo "SQLite fence could not be released; database files remain at mode 000: $sqlite_fence_record" >&2
    status=1
  fi
  if (( containment_verified == 1 && recovery_running == 0 )); then
    echo "services remain stopped; operator review required"
  elif (( recovery_running == 1 )); then
    echo "previous release services running and recovery health verified"
  fi
  # Release after a proven healthy rollback, never after unproven containment.
  # Keep both the fence and the sentinel on an ambiguous stop/restore.
  if (( sentinel_removable == 1 )) && ! release_rollout_idle_fence; then
    sentinel_removable=0
    status=1
  fi
  if ! remove_sentinel_if_removable; then
    echo "automatic sentinel cleanup also failed; manual review required in addition to the failure above" >&2
    status=1
  fi
  # Only a proven pre-stop refusal with completed cleanup is retryable.
  # Emit the legacy-readable marker last, never on a cleanup/rollback failure.
  if (( status == 75 && stop_attempted == 0 && sentinel_removable == 1 )) && [[ -n "$rollout_deferral" ]]; then
    echo "rollout-agent-bridge: $rollout_deferral" >&2
  fi
  exit "${status:-1}"
}

# The cleanup trap must be active before the sentinel is ever published, and
# before every later fallible setup operation — otherwise a failure in that
# gap (the artifact_dir collision check right below is the exact case that
# motivated this) would leave behind a sentinel this invocation created
# without on_exit() ever running to auto-remove it via the pure-precondition-
# failure path.
/usr/bin/mkdir -p "$(/usr/bin/dirname "$lock_file")"
exec 9>"$lock_file"
/usr/bin/flock --exclusive --nonblock 9 || die "another rollout is already active"

timestamp="$(/usr/bin/date -u +%Y%m%dT%H%M%SZ)"
if (( test_mode == 1 )) && [[ -n "${AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP:-}" ]]; then
  timestamp="$AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP"
fi
artifact_dir="$log_dir/$timestamp-$expected_commit"
manifest="$artifact_dir/backup-manifest.tsv"
backup_set="$backup_dir/$timestamp-$expected_commit"
sentinel_path="$log_dir/.rollout-in-progress"
phase_ledger="$artifact_dir/phase-ledger.log"
sqlite_fence_record="$artifact_dir/sqlite-fence-modes.json"

start_attempted=0
services_started=0
recovery_running=0
stop_attempted=0
phase_ledger_created=0
backup_completed=0
pointer_switched=0
completed=0
release_accepted=0
sentinel_removable=0
sentinel_identity=""
previous_pointer_target=""
idle_fence_state=none
rollout_deferral=""
declare -a idle_release_args=()
declare -a expected_backups=()

converge_sentinel_clear_helper

trap on_exit EXIT

# Interrupted-rollout sentinel (Phase 4C.4, issue #135). Checked and, if
# absent, created here — immediately after the lock is acquired and before
# any precondition check runs, including the artifact-directory-uniqueness
# check just below — to close the check-then-act race an earlier draft had:
# a second invocation observing "no sentinel" and only acquiring the lock
# after a third invocation had already failed and left one behind. Lives
# beneath the already-validated canonical, root-owned $log_dir rather than
# a new directory.
if [[ -e "$sentinel_path" || -L "$sentinel_path" ]]; then
  # A sentinel that doesn't look exactly like the ones this helper writes is
  # never trusted or silently overwritten — that's its own containment-
  # uncertain failure, distinct from "a valid sentinel is present."
  [[ ! -L "$sentinel_path" ]] || die "existing rollout sentinel is a symlink, refusing to trust it: $sentinel_path — manual review required"
  [[ -f "$sentinel_path" ]] || die "existing rollout sentinel is not a regular file: $sentinel_path — manual review required"
  sentinel_check_owner="$(/usr/bin/stat -c %u "$sentinel_path")"
  sentinel_check_mode="$(/usr/bin/stat -c %a "$sentinel_path")"
  [[ "$sentinel_check_owner" == "$secure_owner_uid" && "$sentinel_check_mode" == "600" ]] || die "existing rollout sentinel has unsafe ownership or mode: $sentinel_path — manual review required"
  sentinel_prior_commit="$(/usr/bin/sed -n 's/^expected_commit=//p' "$sentinel_path")"
  sentinel_prior_artifact_dir="$(/usr/bin/sed -n 's/^artifact_dir=//p' "$sentinel_path")"
  die "an interrupted rollout sentinel already exists: $sentinel_path (expected_commit=${sentinel_prior_commit:-unknown} artifact_dir=${sentinel_prior_artifact_dir:-unknown}) — review that evidence; clear with: sudo $sentinel_clear_cmd --expected-commit ${sentinel_prior_commit:-unknown} --artifact-dir ${sentinel_prior_artifact_dir:-unknown} ; then re-run the same agent-bridge-deploy command"
fi
sentinel_tmp="$(/usr/bin/mktemp --tmpdir="$log_dir" .rollout-in-progress.XXXXXX)"
{
  printf 'expected_commit=%s\n' "$expected_commit"
  printf 'artifact_dir=%s\n' "$artifact_dir"
  printf 'created_at=%s\n' "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf 'hostname=%s\n' "$(/usr/bin/hostname)"
  printf 'pid=%s\n' "$$"
  printf 'phase_ledger=%s\n' "$phase_ledger"
} > "$sentinel_tmp"
/usr/bin/chmod 0600 "$sentinel_tmp"
# ln (hard link) is the atomic create-if-not-exists primitive here — it
# fails if the target already exists rather than replacing it, the same
# O_CREAT|O_EXCL semantics called for, without needing a separate syscall
# wrapper.
/usr/bin/ln -- "$sentinel_tmp" "$sentinel_path" || die "failed to atomically create rollout sentinel (unexpected concurrent writer?): $sentinel_path"
/usr/bin/rm -f -- "$sentinel_tmp"
sentinel_identity="$(/usr/bin/stat -c '%d:%i' "$sentinel_path")"

prune_rollout_retention

[[ ! -e "$artifact_dir" ]] || die "rollout artifact directory already exists: $artifact_dir"
/usr/bin/mkdir --mode=0700 -- "$artifact_dir"
/usr/bin/chmod 0700 "$artifact_dir"
/usr/bin/cp -a "$systemd_inventory_dir" "$artifact_dir/systemd-inventory"
/usr/bin/sha256sum "$artifact_dir/systemd-inventory/sha256sums" > "$artifact_dir/systemd-inventory.sha256"
touch "$phase_ledger"
chmod 0600 "$phase_ledger"
phase_ledger_created=1
record_phase PRECHECK_STARTED
converge_runtime_config_directory
log_file="$artifact_dir/rollout.log"
latest_tmp="$(/usr/bin/mktemp --tmpdir="$log_dir" .latest.XXXXXX)"
printf '%s\n' "$artifact_dir" > "$latest_tmp"
/usr/bin/chmod 0600 "$latest_tmp"
/usr/bin/mv -T -- "$latest_tmp" "$log_dir/latest"
exec > >(/usr/bin/tee -a "$log_file") 2>&1

echo "rollout start timestamp=$timestamp expected_commit=$expected_commit"
echo "units=${units[*]}"
echo "database_count=${#databases[@]}"

code_check
if (( release_mode == 1 )); then
  authorization_evidence_sha256=""
  if [[ -n "$authorization_file" ]] && [[ "$deployer_mode" != 1 ]]; then
  "$authorization_validator" --file "$authorization_file" --expected-commit "$expected_commit" "${authorization_identity_args[@]}" --output "$artifact_dir/authorization-evidence.json" || die "rollout authorization validation failed"
    hash_evidence_file "$artifact_dir/authorization-evidence.json"
    authorization_evidence_sha256="$(/usr/bin/sha256sum "$artifact_dir/authorization-evidence.json" | /usr/bin/cut -d' ' -f1)"
  fi
  previous_pointer_target="$pointer_target"
  rollout_helper_sha256="$(/usr/bin/sha256sum "$0" | /usr/bin/cut -d ' ' -f1)"
  {
    printf '{\n  "expectedCommit": "%s",\n  "previousCommit": "%s",\n  "currentPointer": "%s",\n  "releaseRoot": "%s",\n  "releaseDir": "%s",\n  "environment": "%s",\n  "artifactSha256": "%s",\n  "qualificationEvidenceFile": "%s",\n  "qualificationEvidenceSha256": "%s",\n  "rolloutHelperSha256": "%s",\n  "rolloutConfigSha256": "%s",\n  "authorizationValidatorSha256": "%s",\n  "acceptanceValidatorSha256": "%s",\n  "authorizationEvidenceSha256": "%s"\n}\n' \
      "$expected_commit" "$previous_pointer_target" "$current_pointer" "$release_root" "$release_dir" "$environment_identity" "$approved_artifact_sha256" "$qualification_evidence_file" "$approved_evidence_sha256" "$rollout_helper_sha256" "$rollout_config_sha256" "$authorization_validator_sha256" "$acceptance_validator_sha256" "$authorization_evidence_sha256"
  } > "$artifact_dir/release-evidence.json"
  /usr/bin/sha256sum "$artifact_dir/release-evidence.json" > "$artifact_dir/release-evidence.sha256"
  printf '{"activationHelperSha256":"%s"}\n' "$activation_helper_sha256" > "$artifact_dir/activation-helper-evidence.json"
  /usr/bin/sha256sum "$artifact_dir/activation-helper-evidence.json" > "$artifact_dir/activation-helper-evidence.sha256"
  printf '{"releaseStageSha256":"%s","rolloutRestoreSha256":"%s","systemdInventorySha256":"%s"}\n' "$release_stage_sha256" "$rollout_restore_sha256" "$(/usr/bin/sha256sum "$systemd_inventory_dir/sha256sums" | /usr/bin/cut -d' ' -f1)" > "$artifact_dir/trusted-helper-evidence.json"
  /usr/bin/sha256sum "$artifact_dir/trusted-helper-evidence.json" > "$artifact_dir/trusted-helper-evidence.sha256"
fi
[[ -f "$project_dir/scripts/rollout-db.ts" ]] || die "migration helper is missing from expected commit"
[[ -f "$project_dir/node_modules/tsx/dist/cli.mjs" ]] || die "tsx runtime is missing"

db_args=()
build_db_args() {
  db_args=()
  for database in "${databases[@]}"; do db_args+=(--db "$database"); done
  # Per-database resolving-units evidence reuses the unit->canonical-path
  # resolution already proven above rather than re-deriving it in TypeScript.
  for unit in "${!unit_databases[@]}"; do db_args+=(--resolving-unit "${unit_databases[$unit]}=$unit"); done
  for unit in "${!unit_databases[@]}"; do db_args+=(--database-role "${unit_databases[$unit]}=${unit_roles[$unit]}"); done
  # The interactive unit's autonomy database (issue #498) is tracked
  # separately from unit_databases because a unit may have both a primary
  # and an autonomy database. Safe to emit unconditionally even before the
  # path exists on disk / is in databases[] — rollout-db.ts only looks up
  # resolving-unit/database-role entries for paths actually passed via --db.
  for unit in "${!unit_autonomy_databases[@]}"; do
    db_args+=(--resolving-unit "${unit_autonomy_databases[$unit]}=$unit")
    db_args+=(--database-role "${unit_autonomy_databases[$unit]}=interactive")
  done
}
build_db_args
preflight_db_args=("${db_args[@]}")
inspect_db_flags=()
if (( retiring_health == 1 && retired_health_database_present == 1 )); then inspect_db_flags+=(--allow-retired-health); fi
# Each tool invocation lifts the SQLite fence for its own run, so another
# process of the runtime user could open the database inside that window.
# While the fence is held, every tool run is followed by a holder re-check that
# fails closed (the caller's failure path re-contains and rolls back).
run_db_tool() {
  run_as_runtime "$node_bin" "$project_dir/node_modules/tsx/dist/cli.mjs" "$project_dir/scripts/rollout-db.ts" "$@" || return $?
  (( sqlite_fence_active == 0 )) || contain_sqlite_writers "verify-after-${1}.json" 1 || { echo "SQLite writer appeared during offline database tool: $1" >&2; return 1; }
}

# A configured autonomy database has no dependency on the old process.  Make
# and validate it before containment so a missing file can never become an
# unreserved post-stop allocator.
if [[ -n "$autonomy_bootstrap_path" ]]; then
  echo "bootstrapping configured autonomy database while services remain active path=$autonomy_bootstrap_path"
  run_db_tool bootstrap --db "$autonomy_bootstrap_path" --role interactive --confirm-new-role "$autonomy_bootstrap_path" --evidence "$artifact_dir/autonomy-bootstrap-evidence.json"
  hash_evidence_file "$artifact_dir/autonomy-bootstrap-evidence.json"
  [[ -f "$autonomy_bootstrap_path" && ! -L "$autonomy_bootstrap_path" ]] || die "autonomy database bootstrap did not create a regular database: $autonomy_bootstrap_path"
  autonomy_canonical_after_bootstrap="$(/usr/bin/realpath -e "$autonomy_bootstrap_path")"
  [[ "$autonomy_canonical_after_bootstrap" == "$autonomy_bootstrap_path" ]] || die "bootstrapped autonomy database path is not canonical: $autonomy_bootstrap_path"
  databases+=("$autonomy_bootstrap_path")
  build_db_args
  preflight_db_args=("${db_args[@]}")
  record_phase AUTONOMY_DB_PREPARED
fi

declare -A restart_baseline=()
"$systemctl_cmd" reset-failed "${units[@]}"
for unit in "${units[@]}"; do
  assert_service_ready_for_rollout "$unit"
  restart_baseline[$unit]="$("$systemctl_cmd" show "$unit" --property=NRestarts --value)"
  [[ "${restart_baseline[$unit]}" =~ ^[0-9]+$ ]] || die "invalid NRestarts for $unit"
done
run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${preflight_db_args[@]}" > "$artifact_dir/preflight-evidence.json"
hash_evidence_file "$artifact_dir/preflight-evidence.json"
record_phase PREFLIGHT
declare -A migration_growth_by_database=()
run_db_tool growth --evidence - "${preflight_db_args[@]}" > "$artifact_dir/migration-growth-evidence.json"
hash_evidence_file "$artifact_dir/migration-growth-evidence.json"
while IFS=$'\t' read -r growth_path growth_bytes; do
  [[ "$growth_path" == /* && ( "$growth_bytes" == copy || "$growth_bytes" == none ) ]] || die "invalid migration growth evidence"
  migration_growth_by_database[$growth_path]="$growth_bytes"
done < <(/usr/bin/python3 - "$artifact_dir/migration-growth-evidence.json" <<'PY'
import json, sys
for item in json.load(open(sys.argv[1], encoding="utf-8")).get("databases", []):
    print(f"{item['path']}\t{item['growthClass']}")
PY
)
# Host payload downloads, extraction, package installation, and model writes
# happen before containment.  Prepare both target and previous release so an
# automatic restore only needs bounded pointer/state publication.
if (( release_mode == 1 )); then
  prune_immutable_release_retention
  admit_host_preparation
  "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$expected_commit" --prepare-host-components > "$artifact_dir/host-components-target-prepared.json"
  hash_evidence_file "$artifact_dir/host-components-target-prepared.json"
  # A legacy previous release predates prepare/commit and must never be
  # invoked with invented phase semantics; admit_host_preparation already
  # reserved its conservative rollback allocation above, and rollback
  # reactivates it through the pre-existing full-converge path instead.
  if previous_release_host_components_are_phased; then
    "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$previous_pointer_target" --prepare-host-components > "$artifact_dir/host-components-previous-prepared.json"
  else
    printf '{"status":"legacy_rollback_reserved"}\n' > "$artifact_dir/host-components-previous-prepared.json"
  fi
  hash_evidence_file "$artifact_dir/host-components-previous-prepared.json"
  record_phase HOST_COMPONENTS_PREPARED
fi
compaction_needed=0
compaction_databases=()
compaction_db_args=()
if ! admit_rollout_disk; then
  if select_disk_rescue_compaction; then
    compaction_needed=1
  else
    (( disk_shortfall_bytes > 0 )) || die "disk admission refusal is unverified"
    rollout_deferral="disk_headroom_insufficient"
    exit 75
  fi
fi

# This is the last pre-stop boundary. All canonical managed database roles
# are known, and this shell will own the fence until acceptance or a proven
# healthy recovery. The fence stops every NEW Run/claim but does not defer to a
# Run already in progress (--interrupt-active): the release interrupts it. A
# live outward ACP writer is not necessarily in the stopped bot unit's cgroup,
# so contain_sqlite_writers proves exclusive database access after the stop.
[[ -f "$project_dir/scripts/idle-maintenance.ts" ]] || die "protected idle admission helper missing from staged release"
idle_db_args=()
for database in "${databases[@]}"; do idle_db_args+=(--db "$database"); done
# Retry transient application deferrals and pre-write SQLite lock contention
# while services are running. The helper must have released all partial fences
# before returning a retryable receipt.
# The helper may have installed fences before the shell receives a receipt.
idle_fence_state=unverified
idle_admitted=0
idle_refusal=""
for admission_attempt in 1 2 3; do
  idle_refusal=""
  if run_as_runtime "$node_bin" "$project_dir/node_modules/tsx/dist/cli.mjs" "$project_dir/scripts/idle-maintenance.ts" acquire --owner-pid "$$" "${idle_db_args[@]}" --interrupt-active > "$artifact_dir/idle-upgrade-admission.json"; then
    idle_admitted=1
    break
  else
    admission_status=$?
  fi
  # Both the existing temporary-failure exit and the structured receipt must
  # agree. Unknown or partial-fence failures cannot become retryable.
  (( admission_status == 75 )) || break
  idle_refusal="$(/usr/bin/python3 - "$artifact_dir/idle-upgrade-admission.json" <<'PY'
import json, sys
try:
    result = json.load(open(sys.argv[1], encoding="utf-8"))
    if result.get("state") != "deferred_busy":
        print("protected_idle_upgrade_admission_unknown")
    else:
        # The final shell outcome keeps older installed deployers compatible.
        # The category, not the legacy marker, identifies the actual refusal.
        reasons = {"existing_fence", "capacity_claim", "outward_reservation",
                   "event_dispatch", "claimed_continuation"}
        category = result.get("reason")
        if category == "sqlite_busy" or "failure" in result:
            if category != "sqlite_busy" or result.get("failure") != {"stage": "begin_immediate", "code": "SQLITE_BUSY"}:
                raise ValueError("unverified SQLite admission deferral")
            print("protected idle upgrade admission deferred: begin_immediate SQLITE_BUSY", file=sys.stderr)
            # The deploy worker parsing this outcome may still be running the
            # installed version. Keep its existing deferral wire contract.
            category = "unknown"
        elif category not in reasons:
            category = "unknown"
        print(f"rollout_admission_deferred_{category} provider_sessions_active")
except (OSError, ValueError, TypeError, AttributeError):
    print("protected_idle_upgrade_admission_unknown")
PY
)"
  if [[ "$idle_refusal" != rollout_admission_deferred_* ]] || (( admission_attempt == 3 )); then break; fi
  /usr/bin/sleep 1
done
if (( idle_admitted != 1 )); then
  if [[ "$idle_refusal" == rollout_admission_deferred_* ]]; then
    idle_fence_state=none
    rollout_deferral="$idle_refusal"
    exit 75
  fi
  die "protected_idle_upgrade_admission_unknown"
fi
# Check all expected paths and exact tokens before beginning containment.
# Preserve the original role inventory even if later migration retires a role.
if ! /usr/bin/python3 - "$artifact_dir/idle-upgrade-admission.json" "${databases[@]}" > "$artifact_dir/idle-upgrade-release-args.txt" <<'PY'
import json, re, sys
receipt = json.load(open(sys.argv[1], encoding="utf-8"))
expected = sys.argv[2:]
roles = receipt.get("roles")
if receipt.get("state") != "admitted" or not isinstance(roles, list) or len(roles) != len(expected):
    raise SystemExit("invalid all-role idle fence receipt")
by_path = {}
for role in roles:
    path = role.get("dbPath")
    token = role.get("fence", {}).get("token")
    if not isinstance(path, str) or not isinstance(token, str) or not re.fullmatch(r"[0-9a-f-]{36}", token) or path in by_path:
        raise SystemExit("invalid idle fence role receipt")
    by_path[path] = token
if set(by_path) != set(expected) or any("\n" in path or "\r" in path for path in expected):
    raise SystemExit("idle fence role inventory mismatch")
for path in expected:
    print("--db")
    print(path)
    print("--token")
    print(by_path[path])
PY
then
  die "protected_idle_upgrade_receipt_unverifiable"
fi
mapfile -t idle_release_args < "$artifact_dir/idle-upgrade-release-args.txt"
(( ${#idle_release_args[@]} > 0 && ${#idle_release_args[@]} == ${#databases[@]} * 4 )) || die "protected_idle_upgrade_receipt_unverifiable"
idle_fence_state=acquired
hash_evidence_file "$artifact_dir/idle-upgrade-admission.json"
echo "protected all-role idle fence acquired"

echo "stopping all services"
stop_attempted=1
stop_and_verify_all_services || die "CONTAINMENT INCOMPLETE during primary stop"
record_phase CONTAINED

code_check
run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${db_args[@]}" > "$artifact_dir/stopped-evidence.json"
hash_evidence_file "$artifact_dir/stopped-evidence.json"
validate_sqlite_sidecars
echo "draining SQLite WAL sidecars offline"
run_db_tool checkpoint "${inspect_db_flags[@]}" --evidence - "${db_args[@]}" > "$artifact_dir/checkpoint-evidence.json"
hash_evidence_file "$artifact_dir/checkpoint-evidence.json"
clear_stale_sqlite_sidecars
record_phase WAL_DRAINED

if (( compaction_needed == 1 )); then
  echo "compacting eligible SQLite databases offline before final disk admission"
  run_db_tool compact "${inspect_db_flags[@]}" --evidence - "${compaction_db_args[@]}" > "$artifact_dir/sqlite-compaction-evidence.json"
  hash_evidence_file "$artifact_dir/sqlite-compaction-evidence.json"
  validate_sqlite_sidecars
  clear_stale_sqlite_sidecars
  record_phase DISK_COMPACTED
  admit_rollout_disk || die "disk admission refused after verified offline compaction"
fi

echo "backing up all databases"
backup_databases
backup_completed=1
/usr/bin/sha256sum "$manifest" > "$artifact_dir/backup-manifest.sha256"
record_phase BACKED_UP

echo "pruning expired ACP telemetry from terminal runs"
run_db_tool prune "${inspect_db_flags[@]}" --evidence - "${db_args[@]}" > "$artifact_dir/acp-telemetry-retention-evidence.json"
hash_evidence_file "$artifact_dir/acp-telemetry-retention-evidence.json"
record_phase TELEMETRY_PRUNED

if (( retiring_health == 1 )); then
  prepare_health_retirement_config
  target_units=()
  for unit in "${units[@]}"; do [[ "$unit" == "agent-bridge-health.service" ]] || target_units+=("$unit"); done
  units=("${target_units[@]}")
  if (( retired_health_database_present == 1 )); then
    target_databases=()
    for database in "${databases[@]}"; do [[ "$database" == "$retired_health_database" ]] || target_databases+=("$database"); done
    databases=("${target_databases[@]}")
  fi
  unset 'unit_databases[agent-bridge-health.service]'
  unset 'unit_roles[agent-bridge-health.service]'
  build_db_args
  record_phase HEALTH_TARGET_SUBTRACTED
fi

if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  echo "relocating legacy health database source=$health_relocation_source target=$health_relocation_target"
  run_db_tool relocate --from "$health_relocation_source" --to "$health_relocation_target"
  # The relocated copy inherits the fence; record the source's original mode for it.
  /usr/bin/python3 - "$sqlite_fence_record" "$health_relocation_source" "$health_relocation_target" <<'PY' || die "SQLite fence record could not be extended to the relocated database"
import json, sys
record, source, target = sys.argv[1:]
data = json.load(open(record))
if source not in data:
    sys.exit("relocated database has no recorded fence mode: " + source)
data[target] = data[source]
with open(record, "w") as handle:
    json.dump(data, handle)
PY
  for database_index in "${!databases[@]}"; do
    [[ "${databases[$database_index]}" == "$health_relocation_source" ]] && databases[$database_index]="$health_relocation_target"
  done
  build_db_args
fi

echo "migrating databases using pre-staged commit $expected_commit"
code_check
run_db_tool migrate --evidence - "${db_args[@]}" > "$artifact_dir/migration-evidence.json"
hash_evidence_file "$artifact_dir/migration-evidence.json"
record_phase MIGRATED
echo "reconciling contained lifecycle ownership after schema migration"
run_db_tool reconcile --reason interrupted_by_controlled_rollout --evidence - "${db_args[@]}" > "$artifact_dir/reconciliation-evidence.json"
hash_evidence_file "$artifact_dir/reconciliation-evidence.json"
record_phase LIFECYCLE_RECONCILED
echo "validating migrated databases"
run_db_tool validate --evidence - "${db_args[@]}" > "$artifact_dir/validation-evidence.json"
hash_evidence_file "$artifact_dir/validation-evidence.json"

if (( release_mode == 1 )); then
  converge_standalone_native_actors
  echo "activating immutable release commit=$expected_commit previous=$previous_pointer_target"
  "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$expected_commit"
  [[ "$(/usr/bin/readlink -- "$current_pointer")" == "$expected_commit" ]] || die "active release pointer did not switch to expected commit"
  pointer_switched=1
  printf '{\n  "previousCommit": "%s",\n  "activeCommit": "%s",\n  "pointer": "%s",\n  "transitionAt": "%s"\n}\n' \
    "$previous_pointer_target" "$expected_commit" "$current_pointer" "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$artifact_dir/pointer-switch-evidence.json"
  hash_evidence_file "$artifact_dir/pointer-switch-evidence.json"
  record_phase POINTER_SWITCHED
  install_cleanup_timer
fi

verify_runtime_assets_readable
echo "starting all services"
journal_since="$(/usr/bin/date -u '+%Y-%m-%d %H:%M:%S UTC')"
start_attempted=1
record_phase SERVICES_STARTING
restart_boundary="$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%S.%3NZ')"
unfence_sqlite_files
"$systemctl_cmd" start "${units[@]}"
for unit in "${units[@]}"; do assert_service_active "$unit"; done
services_started=1
if (( smoke_delay > 0 )); then /usr/bin/sleep "$smoke_delay"; fi
verify_legacy_outward_after_start || die "legacy outward capacity worker acceptance failed"
verify_remote_mcp_after_start || die "remote MCP service acceptance failed"
journal_args=()
for unit in "${units[@]}"; do journal_args+=(-u "$unit"); done
startup_errors="$("$journalctl_cmd" --since "$journal_since" --priority err --no-pager "${journal_args[@]}" 2>&1)" || die "journal smoke command failed"
[[ -z "$startup_errors" || "$startup_errors" == "-- No entries --" ]] || die "startup journal smoke found errors: $startup_errors"
for unit in "${units[@]}"; do
  assert_service_active "$unit"
  current_restarts="$("$systemctl_cmd" show "$unit" --property=NRestarts --value)"
  [[ "$current_restarts" =~ ^[0-9]+$ && "$current_restarts" == "${restart_baseline[$unit]}" ]] || die "service restarted or crash-looped during smoke: $unit"
done
run_db_tool validate --restart-boundary "$restart_boundary" --evidence - "${db_args[@]}" > "$artifact_dir/post-start-evidence.json"
hash_evidence_file "$artifact_dir/post-start-evidence.json"
acceptance_args=(--before "$artifact_dir/preflight-evidence.json" --after "$artifact_dir/post-start-evidence.json" --reconciliation-evidence "$artifact_dir/reconciliation-evidence.json" --output "$artifact_dir/acceptance-evidence.json")
if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  acceptance_args+=(--relocated-from "$health_relocation_source" --relocated-to "$health_relocation_target")
fi
# The bootstrap is deliberately complete before the preflight snapshot, so it
# is now an ordinary managed DB during acceptance rather than a post-stop
# "added" database.
if (( retiring_health == 1 && retired_health_database_present == 1 )); then
  acceptance_args+=(--removed "$retired_health_database")
fi
"$acceptance_validator" "${acceptance_args[@]}" || die "bounded queue/claim/lock acceptance failed"
hash_evidence_file "$artifact_dir/acceptance-evidence.json"
record_phase ACCEPTED
# Acceptance and service health are durable. Release exact fence tokens
# *before* retiring/relocating old database files: the release helper cannot
# open a deleted database to verify a token. New work can now run safely.
release_accepted=1
# The legacy health relocation copies the fenced SQLite file to a new path.
# Release its copied marker with the SAME original token after acceptance,
# otherwise the newly activated health database would remain fenced forever.
if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  relocated_fence_token=""
  for (( arg_index=0; arg_index<${#idle_release_args[@]}; arg_index+=4 )); do
    if [[ "${idle_release_args[$((arg_index + 1))]}" == "$health_relocation_source" ]]; then
      relocated_fence_token="${idle_release_args[$((arg_index + 3))]}"
      break
    fi
  done
  [[ "$relocated_fence_token" =~ ^[0-9a-f-]{36}$ ]] || die "relocated health idle fence token unavailable"
  idle_release_args+=(--db "$health_relocation_target" --token "$relocated_fence_token")
fi
release_rollout_idle_fence || die "accepted release idle fence needs trusted recovery"
# Everything after this line is best-effort retirement of databases/units
# that the accepted new services no longer own. A cleanup failure must not
# stop healthy services.
if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  echo "retiring legacy health database path=$health_relocation_source"
  /usr/bin/rm -f -- "$health_relocation_source" "${health_relocation_source}-wal" "${health_relocation_source}-shm"
  [[ ! -e "$health_relocation_source" && ! -L "$health_relocation_source" ]] || die "legacy health database could not be retired"
  record_phase HEALTH_DB_RELOCATED
fi
retire_health_state_after_acceptance
( prune_host_component_retention ) || echo "post-acceptance component retention deferred" >&2
reconcile_bundled_skills_after_acceptance

completed=1
record_phase COMPLETE
printf '{"status":"complete","targetCommit":"%s","artifactSha256":"%s","environment":"%s","approvalReference":"%s","artifactDir":"%s","completedAt":"%s"}\n' "$expected_commit" "$deployer_artifact_sha256" "$deployer_environment" "$deployer_approval_reference" "$artifact_dir" "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$artifact_dir/deployment-result.json"
/usr/bin/sha256sum "$artifact_dir/deployment-result.json" > "$artifact_dir/deployment-result.sha256"
# Post-acceptance hygiene never invalidates a healthy deployed release.
# The completed cohort is now the newest terminal restore point, so older
# proven backups can be pruned without waiting for another deployment.
( prune_rollout_retention ) || echo "post-acceptance rollout retention deferred; recovery evidence preserved" >&2
# The accepted release is active and the previous release is the rollback
# baseline; the pre-containment retain set is unchanged, so superseded releases
# are reclaimed now instead of accumulating until the next deployment.
( retire_superseded_host_component_receipts && prune_immutable_release_retention ) \
  || echo "post-acceptance immutable release retention deferred" >&2
echo "rollout completed commit=$expected_commit artifacts=$artifact_dir"
\n'"$release_env (ignore_errors=no)" its service identity
# cannot introduce another database or independently change its schema role.
if [[ -n "${selected_units[agent-bridge-outward-capacity.service]:-}" ]]; then
  capacity_owner=""
  if [[ -n "${selected_units[agent-bridge-interactive.service]:-}" ]]; then
    capacity_owner="agent-bridge-interactive.service"
  elif [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]]; then
    capacity_owner="agent-bridge-bot.service"
  fi
  [[ -n "$capacity_owner" &&
     "${unit_databases[agent-bridge-outward-capacity.service]}" == "${unit_databases[$capacity_owner]}" ]] ||
    die "outward worker must share the selected interactive database"
fi
if (( retiring_health == 1 && health_already_retired == 0 )); then
  retired_health_database="${unit_databases[agent-bridge-health.service]:-}"
  [[ -n "$retired_health_database" ]] || die "legacy health unit has no resolved database"
  retired_health_database_present=1
fi
if (( orphan_health_adopted == 1 )); then
  [[ -n "$retired_health_database" ]] || die "orphaned health unit has no resolved database"
  for adopted_unit in "${!unit_databases[@]}"; do
    [[ "$adopted_unit" == "agent-bridge-health.service" ]] && continue
    [[ "${unit_databases[$adopted_unit]}" != "$retired_health_database" ]] || die "orphaned health database is still selected by an active unit: $retired_health_database"
  done
  health_database_allowlisted=0
  for database in "${databases[@]}"; do
    [[ "$database" == "$retired_health_database" ]] && health_database_allowlisted=1
  done
  if (( health_database_allowlisted == 0 )); then
    databases+=("$retired_health_database")
    echo "orphaned health database was absent from rollout inventory; backing it up before retirement path=$retired_health_database"
  fi
fi

# The interactive service may own a second production database for the
# autonomy runtime (issue #498). Resolve it from the same validated
# EnvironmentFile chain as its primary DB_PATH, but never require it to
# already exist: a freshly provisioned host may have the env var configured
# before the file has been bootstrapped. autonomy_bootstrap_path stays empty
# whenever the key is unset (requirement 6: single-DB behavior is an exact
# no-op) or the file already exists (it then flows through as an ordinary
# already-present database).
declare -A unit_autonomy_databases=()
autonomy_bootstrap_path=""
autonomy_unit=""
if [[ -n "${selected_units[agent-bridge-interactive.service]:-}" ]]; then
  autonomy_unit="agent-bridge-interactive.service"
elif [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]]; then
  autonomy_unit="agent-bridge-bot.service"
fi
if [[ -n "$autonomy_unit" ]]; then
  autonomy_unit_env="$defaults_dir/${autonomy_unit%.service}"
  autonomy_key=AGENT_BRIDGE_AUTONOMY_DB_PATH
  autonomy_explicit_environment="$("$systemctl_cmd" show "$autonomy_unit" --property=Environment --value)"
  [[ " $autonomy_explicit_environment " != *" $autonomy_key="* ]] || die "explicit systemd $autonomy_key override is unsupported for $autonomy_unit"
  resolved_env_value=""
  read_env_key "$shared_env" "$autonomy_key" ""
  read_env_key "$release_env" "$autonomy_key" "$resolved_env_value"
  autonomy_inherited_value="$resolved_env_value"
  read_env_key "$autonomy_unit_env" "$autonomy_key" "$autonomy_inherited_value"
  autonomy_candidate="$resolved_env_value"
  if [[ -n "$autonomy_candidate" ]]; then
    [[ "$autonomy_candidate" == /* && "$autonomy_candidate" != *[[:space:]]* ]] || die "$autonomy_unit would use an invalid $autonomy_key"
    if [[ -e "$autonomy_candidate" || -L "$autonomy_candidate" ]]; then
      [[ -f "$autonomy_candidate" && ! -L "$autonomy_candidate" ]] || die "missing database or symlinked database for $autonomy_unit autonomy path: $autonomy_candidate"
      autonomy_canonical="$(/usr/bin/realpath -e "$autonomy_candidate")"
      [[ "$autonomy_canonical" == "$autonomy_candidate" ]] || die "autonomy database path for $autonomy_unit is not canonical: $autonomy_candidate"
      [[ -z "${discovered_databases[$autonomy_canonical]:-}" ]] || die "autonomy database duplicates another managed database: $autonomy_canonical"
      unit_autonomy_databases[$autonomy_unit]="$autonomy_canonical"
      discovered_databases[$autonomy_canonical]=1
    else
      [[ -z "${discovered_databases[$autonomy_candidate]:-}" ]] || die "autonomy database duplicates another managed database: $autonomy_candidate"
      autonomy_bootstrap_path="$autonomy_candidate"
      unit_autonomy_databases[$autonomy_unit]="$autonomy_bootstrap_path"
      discovered_databases[$autonomy_bootstrap_path]=1
    fi
  fi
fi

if (( health_already_retired == 1 )); then
  target_databases=()
  for database in "${databases[@]}"; do
    if [[ -z "${discovered_databases[$database]:-}" ]] && [[ "$database" == "$legacy_health_database" || "$database" == */health/health.sqlite || "$database" == */.data-health/health.sqlite ]]; then
      [[ -z "$retired_health_config_database" ]] || die "multiple stale health database inventory entries remain after retired health unit disappeared"
      retired_health_config_database="$database"
      echo "removing retired health database from active rollout inventory path=$database"
      continue
    fi
    target_databases+=("$database")
  done
  databases=("${target_databases[@]}")

  stale_health_candidates=()
  [[ -z "$retired_health_config_database" ]] || stale_health_candidates+=("$retired_health_config_database")
  if [[ -n "$legacy_health_database" && "$legacy_health_database" != "$retired_health_config_database" ]]; then
    stale_health_candidates+=("$legacy_health_database")
  fi
  for database in "${stale_health_candidates[@]}"; do
    [[ "$database" == /* && "$database" != *[[:space:]]* ]] || die "retired health database path is invalid: $database"
    if [[ -e "$database" || -L "$database" ]]; then
      [[ -f "$database" && ! -L "$database" ]] || die "retired health database is unsafe: $database"
      canonical="$(/usr/bin/realpath -e "$database")"
      [[ "$canonical" == "$database" ]] || die "retired health database path is not canonical: $database"
      [[ -z "${discovered_databases[$canonical]:-}" ]] || die "retired health database is still selected by an active unit: $canonical"
      if (( retired_health_database_present == 1 )) && [[ "$retired_health_database" != "$canonical" ]]; then
        die "multiple surviving retired health databases require manual review"
      fi
      retired_health_database="$canonical"
      retired_health_database_present=1
    elif [[ -z "$retired_health_database" ]]; then
      retired_health_database="$database"
    fi
  done

  if (( retired_health_database_present == 1 )); then
    databases+=("$retired_health_database")
    unit_databases[agent-bridge-health.service]="$retired_health_database"
    unit_roles[agent-bridge-health.service]=health
    discovered_databases[$retired_health_database]=1
    echo "retired health database remains; backing it up before retirement path=$retired_health_database"
  elif [[ -n "$retired_health_database" ]]; then
    echo "retired health database is already absent; removing stale inventory path=$retired_health_database"
  fi
fi

declare -A canonical_databases=()
for database_index in "${!databases[@]}"; do
  database="${databases[$database_index]}"
  [[ "$database" == /* && "$database" != *[[:space:]]* ]] || die "database allowlist entries must be canonical absolute paths without whitespace"
  if [[ -n "$health_relocation_target" && "$database" == "$health_relocation_target" ]]; then
    [[ -n "$health_relocation_source" ]] || die "health relocation source is unavailable"
    databases[$database_index]="$health_relocation_source"
    database="$health_relocation_source"
  fi
  if [[ -n "$autonomy_bootstrap_path" && "$database" == "$autonomy_bootstrap_path" ]]; then
    # Not yet on disk — accept it into the allowlist bijection without an
    # existence check, but keep it out of the databases[] array that
    # preflight inspect/backup/build_db_args iterate until the sanctioned
    # bootstrap call (after containment) actually creates it.
    [[ -z "${canonical_databases[$database]:-}" ]] || die "duplicate database allowlist entry: $database"
    canonical_databases[$database]=1
    unset 'databases[database_index]'
    continue
  fi
  [[ -f "$database" && ! -L "$database" ]] || die "missing database or symlinked database: $database"
  canonical="$(/usr/bin/realpath -e "$database")"
  [[ "$canonical" == "$database" ]] || die "database path is not canonical: $database"
  [[ -z "${canonical_databases[$canonical]:-}" ]] || die "duplicate database allowlist entry: $database"
  canonical_databases[$canonical]=1
done
(( ${#canonical_databases[@]} == ${#discovered_databases[@]} )) || die "configured and discovered database inventory counts differ"
for database in "${!canonical_databases[@]}"; do [[ -n "${discovered_databases[$database]:-}" ]] || die "extra configured database not selected by any unit: $database"; done
for database in "${!discovered_databases[@]}"; do [[ -n "${canonical_databases[$database]:-}" ]] || die "discovered database missing from root allowlist: $database"; done
backup_database_inventory=("${databases[@]}")
recovery_db_args=()
for database in "${backup_database_inventory[@]}"; do recovery_db_args+=(--db "$database"); done
for unit in "${!unit_databases[@]}"; do recovery_db_args+=(--resolving-unit "${unit_databases[$unit]}=$unit"); done
for unit in "${!unit_databases[@]}"; do recovery_db_args+=(--database-role "${unit_databases[$unit]}=${unit_roles[$unit]}"); done

if [[ -n "$autonomy_bootstrap_path" ]]; then
  autonomy_parent_dir="$(/usr/bin/dirname -- "$autonomy_bootstrap_path")"
  [[ -d "$autonomy_parent_dir" && ! -L "$autonomy_parent_dir" && "$(/usr/bin/realpath -e "$autonomy_parent_dir")" == "$autonomy_parent_dir" ]] \
    || die "$autonomy_unit autonomy database parent directory is missing or unsafe: $autonomy_parent_dir"
fi

run_as_runtime() {
  "$runuser_cmd" --user "$runtime_user" -- "$@"
}
# Converge installer-owned native authority under the existing release owner.
# The readable actor file remains canonical across activation and rollback;
# only release-matched source declarations and unit fragments are restored.
converge_standalone_native_actors() {
  (( release_mode == 1 )) && [[ "$deployer_mode" == "1" ]] || return 0
  [[ -d "$systemd_unit_dir" ]] || return 0
  validate_secure_path "$defaults_dir" directory
  validate_secure_path "$systemd_unit_dir" directory
  /usr/bin/python3 - "$defaults_dir" "$systemd_unit_dir" "$active_release_dir" "$release_dir" "$runtime_user" "$systemctl_cmd" "$runuser_cmd" "$secure_owner_uid" "$artifact_dir" "${units[@]}" <<'PY'
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

defaults, fragments, previous, target = map(Path, sys.argv[1:5])
user, systemctl, runuser, owner = sys.argv[5:9]
owner = int(owner)
artifact = Path(sys.argv[9])
units = sys.argv[10:]
adapters = {
    "agent-bridge-interactive.service": ("TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_ALLOWED_USER_ID"),
    "agent-bridge-discord-interactive.service": ("DISCORD_ALLOWED_USER_IDS",),
    "agent-bridge-slack-interactive.service": ("SLACK_ALLOWED_USER_IDS",),
}
worker = "agent-bridge-outward-capacity.service"
actor_keys = {key for keys in adapters.values() for key in keys}
source_keys = {f"BRIDGE_{name}_ACTOR_FILES" for name in ("TELEGRAM", "DISCORD", "SLACK")}
actors_path = defaults / "agent-bridge-native-actors"
actor_line = "EnvironmentFile=-/etc/default/agent-bridge-native-actors\n"
# The protected host already has a canonical actor file installed by its
# Platform owner. Retire only that existing shared declaration during the
# guarded release transaction; never rewrite its custom bot/worker units.
protected = "agent-bridge-bot.service" in units
if protected:
    adapters = {"agent-bridge-bot.service": ("TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_ALLOWED_USER_ID")}
    actor_keys = set(adapters["agent-bridge-bot.service"])
if not any(unit in adapters for unit in units) or any(unit not in adapters and unit != worker for unit in units):
    sys.exit(0)

def read_owned(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or path.resolve() != path or info.st_uid != owner or info.st_mode & 0o022:
        raise RuntimeError(f"unsafe standalone configuration path: {path}")
    return path.read_bytes().decode("utf-8")


# Do not overwrite locally owned fragments. A pre-feature rollback may have
# retained the canonical actor file entry without changing the older template.
unit_updates, prior_units = {}, {}
for unit in ([] if protected else units):
    old_template, new_template, fragment = previous / "systemd" / unit, target / "systemd" / unit, fragments / unit
    if not all(path.is_file() for path in (old_template, new_template, fragment)):
        sys.exit(0)
    old = read_owned(old_template).replace("BRIDGE_USER", user)
    installed = read_owned(fragment)
    base_line = f"EnvironmentFile=/etc/default/{unit.removesuffix('.service')}\n"
    if old.count(base_line) != 1 or actor_line in read_owned(new_template):
        sys.exit(0)
    converged = old if actor_line in old else old.replace(base_line, base_line + actor_line)
    if installed not in (old, converged):
        sys.exit(0)
    unit_updates[fragment] = installed.replace(actor_line, "")
    prior_units[fragment] = installed

shared = defaults / "agent-bridge-shared"
release = defaults / "agent-bridge-release"
paths = [shared, defaults / "agent-bridge-bot"] if protected else [shared, release] + [defaults / unit.removesuffix(".service") for unit in units]
contents = {path: read_owned(path) for path in paths if path != shared or path.exists() or path.is_symlink()}

def extract(text):
    kept, actors, sources = [], {}, {}
    for line in text.splitlines(keepends=True):
        key, sep, value = line.strip().partition("=")
        key, value = key.rstrip(), value.strip()
        if key and not key.startswith(("#", ";")):
            if not sep or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key) or value.endswith("\\"):
                raise RuntimeError("unsupported standalone EnvironmentFile syntax")
            if value.startswith(("'", '"')):
                shlex.split(value, comments=False)
                if value.endswith(value[0]):
                    value = value[1:-1]
            if key in actor_keys:
                if not re.fullmatch(r"[A-Za-z0-9_, \t-]*", value):
                    raise RuntimeError("unsupported standalone native actor value")
                actors[key] = value
                continue
            if key in source_keys:
                if key in sources and sources[key] != value:
                    raise RuntimeError("conflicting standalone actor source")
                sources[key] = value
                continue
        kept.append(line)
    return "".join(kept), actors, sources

parsed = {path: extract(text) for path, text in contents.items()}
if protected:
    if "BRIDGE_TELEGRAM_ACTOR_FILES" not in parsed.get(shared, ("", {}, {}))[2]:
        sys.exit(0)
    fragment = read_owned(fragments / "agent-bridge-bot.service")
    if "EnvironmentFile=/etc/default/agent-bridge-bot\n" not in fragment or actor_line not in fragment:
        raise RuntimeError("protected native actor configuration is not canonical")
declared = [value for _, _, sources in parsed.values() for value in sources.values()]
existing = bool(declared)
if existing:
    if any(value != str(actors_path) for value in declared):
        raise RuntimeError("unsupported standalone actor source")
    canonical = read_owned(actors_path)
    extra, actors, source_declarations = extract(canonical)
    if stat.S_IMODE(actors_path.stat().st_mode) != 0o644 or source_declarations or any(line.strip() and not line.lstrip().startswith(("#", ";")) for line in extra.splitlines()):
        raise RuntimeError("unsafe standalone native actor source")
    if any(values for _, values, _ in parsed.values()):
        raise RuntimeError("duplicate standalone native allowlist")
else:
    if actors_path.exists() or actors_path.is_symlink():
        raise RuntimeError("undeclared standalone native actor source; refusing to infer authority")
    actors = {}
    for unit, keys in adapters.items():
        if unit not in units:
            continue
        effective = {}
        for path in (shared, release, defaults / unit.removesuffix(".service")):
            if path in parsed:
                effective.update(parsed[path][1])
        actors.update({key: effective[key] for key in keys if key in effective})
    if not actors:
        sys.exit(0)
    canonical = "".join(f"{key}={value}\n" for key, value in sorted(actors.items()))

def append_source(text, key):
    if text and not text.endswith("\n"):
        text += "\n"
    return text + f"{key}={actors_path}\n"

updates = {path: parsed.get(path, ("", {}, {}))[0] for path in paths}
for unit, keys in adapters.items():
    if unit in units:
        role = defaults / unit.removesuffix(".service")
        updates[role] = append_source(updates[role], "BRIDGE_" + keys[0].split("_", 1)[0] + "_ACTOR_FILES")

# An older, pre-canonical runtime reads its startup allowlist through its
# existing unit. It must read the same current file, not a historical copy.
prior_defaults = contents if existing else updates
if not existing:
    for fragment, installed in prior_units.items():
        if fragment.name in adapters and actor_line not in installed:
            base_line = f"EnvironmentFile=/etc/default/{fragment.name.removesuffix('.service')}\n"
            prior_units[fragment] = installed.replace(base_line, base_line + actor_line)

if existing and all(contents.get(path) == text for path, text in updates.items()) and all(read_owned(path) == text for path, text in unit_updates.items()):
    subprocess.run([runuser, "--user", user, "--", "/usr/bin/test", "-r", str(actors_path)], check=True)
    sys.exit(0)

def publish(path, text, mode):
    # The fixed directories and existing files are root-owned and validated
    # above; never make the private configuration readable to the runtime.
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            stream.write(text.encode("utf-8"))
            stream.flush()
            os.fsync(stream.fileno())
            os.fchmod(stream.fileno(), mode)
            if os.geteuid() == 0:
                os.fchown(stream.fileno(), owner, path.stat().st_gid if path.exists() else 0)
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


# The existing rollout artifact owns a root-only rollback cohort. Do not
# snapshot the canonical allowlist, which must keep current revocations.
rollback = artifact / "native-actor-rollback"
stage = artifact / "native-actor-rollback.next"
if rollback.exists() or stage.exists():
    raise RuntimeError("stale standalone actor rollback evidence")
stage.mkdir(mode=0o700)
changed = []
def update(path, text, mode):
    original = (read_owned(path), stat.S_IMODE(path.stat().st_mode)) if path.exists() else None
    if original and original[0] == text:
        return
    changed.append((path, original))
    publish(path, text, mode)

try:
    for path, text in {**prior_defaults, **prior_units}.items():
        publish(stage / path.name, text, stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o600)
    if not existing:
        update(actors_path, canonical, 0o644)
    subprocess.run([runuser, "--user", user, "--", "/usr/bin/test", "-r", str(actors_path)], check=True)
    # Publish recovery evidence before changing any release-matched configuration.
    os.replace(stage, rollback)
    for path, text in unit_updates.items():
        update(path, text, stat.S_IMODE(path.stat().st_mode))
    for path, text in updates.items():
        update(path, text, stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o600)
    subprocess.run([systemctl, "daemon-reload"], check=True)
except Exception:
    for path, original in reversed(changed):
        if original is None:
            path.unlink(missing_ok=True)
        else:
            publish(path, *original)
    subprocess.run([systemctl, "daemon-reload"], check=True)
    shutil.rmtree(stage, ignore_errors=True)
    shutil.rmtree(rollback, ignore_errors=True)
    raise
print("converged standalone native actor configuration")
PY
}

restore_standalone_native_actors() {
  local rollback="$artifact_dir/native-actor-rollback" name destination
  [[ -e "$rollback" || -L "$rollback" ]] || return 0
  validate_secure_path "$rollback" directory || return 1
  if [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]]; then
    for name in agent-bridge-shared agent-bridge-bot; do
      validate_secure_path "$rollback/$name" file || return 1
      /usr/bin/cp -a -- "$rollback/$name" "$defaults_dir/$name" || return 1
    done
    "$systemctl_cmd" daemon-reload || return 1
    return 0
  fi
  for name in agent-bridge-shared agent-bridge-release "${units[@]}"; do
    if [[ "$name" == *.service ]]; then
      destination="$systemd_unit_dir/$name"
      [[ -f "$rollback/$name" && ! -L "$rollback/$name" ]] || return 1
      /usr/bin/cp -a -- "$rollback/$name" "$destination" || return 1
      name="${name%.service}"
    fi
    if [[ -f "$rollback/$name" && ! -L "$rollback/$name" ]]; then
      /usr/bin/cp -a -- "$rollback/$name" "$defaults_dir/$name" || return 1
    elif [[ "$name" != agent-bridge-shared ]]; then
      return 1
    fi
  done
  "$systemctl_cmd" daemon-reload || return 1
}

converge_runtime_config_directory() {
  local config_dir runtime_gid
  config_dir="$(/usr/bin/dirname -- "$config_file")"
  [[ -d "$config_dir" && ! -L "$config_dir" ]] || die "runtime configuration directory is missing or unsafe: $config_dir"
  /usr/bin/chmod 0750 "$config_dir"
  if (( test_mode == 0 )); then
    runtime_gid="$(/usr/bin/id -g "$runtime_user")"
    /usr/bin/chown "0:$runtime_gid" "$config_dir"
  fi
  run_as_runtime /usr/bin/test -x "$config_dir" || die "runtime user cannot traverse configuration directory: $config_dir"
}
verify_runtime_assets_readable() {
  if [[ -e "$sensor_config_path" || -L "$sensor_config_path" ]]; then
    [[ -f "$sensor_config_path" && ! -L "$sensor_config_path" ]] || die "runtime sensor configuration is unsafe: $sensor_config_path"
    run_as_runtime /usr/bin/test -r "$sensor_config_path" || die "runtime user cannot read sensor configuration: $sensor_config_path"
  fi
}
git_check() {
  [[ "$(run_as_runtime /usr/bin/git -C "$project_dir" rev-parse --is-inside-work-tree)" == "true" ]] || die "project is not a Git worktree"
  [[ "$(run_as_runtime /usr/bin/git -C "$project_dir" branch --show-current)" == "main" ]] || die "project must be on main"
  actual_commit="$(run_as_runtime /usr/bin/git -C "$project_dir" rev-parse HEAD)"
  [[ "$actual_commit" == "$expected_commit" ]] || die "expected commit $expected_commit but found $actual_commit"
  [[ -z "$(run_as_runtime /usr/bin/git -C "$project_dir" status --porcelain --untracked-files=normal)" ]] || die "project must have a clean working tree"
}
code_check() {
  if (( release_mode == 1 )); then
    [[ -f "$project_dir/scripts/rollout-db.ts" && ! -L "$project_dir/scripts/rollout-db.ts" ]] || die "migration helper is missing from active release"
    [[ -f "$project_dir/scripts/rollout-db-impl.ts" && ! -L "$project_dir/scripts/rollout-db-impl.ts" ]] || die "database implementation helper is missing from active release"
    [[ -f "$project_dir/node_modules/tsx/dist/cli.mjs" && ! -L "$project_dir/node_modules/tsx/dist/cli.mjs" ]] || die "tsx runtime is missing from active release"
  else
    git_check
  fi
}

cleanup_manifest_hash() {
  local manifest="$1" wanted="$2"
  /usr/bin/python3 - "$manifest" "$wanted" <<'PY'
import json
import sys

manifest_path, wanted_path = sys.argv[1:]
with open(manifest_path, encoding="utf-8") as handle:
    manifest = json.load(handle)
for entry in manifest.get("files", []):
    if entry.get("path") == wanted_path:
        print(entry.get("sha256", ""))
        break
PY
}

validate_cleanup_artifact() {
  (( release_mode == 1 )) || die "cleanup timer installation requires immutable release mode"
  local manifest="$project_dir/manifest.json" path expected actual
  [[ -f "$manifest" && ! -L "$manifest" ]] || die "cleanup artifact manifest is missing"
  for path in \
    scripts/reap-tmp-artifacts.sh \
    systemd/$CLEANUP_SERVICE_UNIT \
    systemd/$CLEANUP_TIMER_UNIT; do
    [[ -f "$project_dir/$path" && ! -L "$project_dir/$path" ]] || die "cleanup artifact is missing: $path"
    expected="$(cleanup_manifest_hash "$manifest" "$path")"
    [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || die "cleanup artifact is not listed in the release manifest: $path"
    actual="$(/usr/bin/sha256sum "$project_dir/$path" | /usr/bin/cut -d' ' -f1)"
    [[ "$actual" == "$expected" ]] || die "cleanup artifact manifest hash mismatch: $path expected=$expected actual=$actual"
  done
  /usr/bin/grep -Fq 'BRIDGE_CURRENT_RELEASE_DIR' "$project_dir/systemd/$CLEANUP_SERVICE_UNIT" || die "cleanup service is not release-pointer bound"
  /usr/bin/grep -Fq 'scripts/reap-tmp-artifacts.sh' "$project_dir/systemd/$CLEANUP_SERVICE_UNIT" || die "cleanup service does not invoke the packaged reaper"
}

rollback_cleanup_timer() {
  (( cleanup_timer_attempted == 1 && cleanup_timer_completed == 0 )) || return 0
  local unit source destination marker
  echo "rollback cleanup timer: restoring prior unit files and state"
  "$systemctl_cmd" stop "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || true
  "$systemctl_cmd" disable "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || true
  for unit in "$CLEANUP_SERVICE_UNIT" "$CLEANUP_TIMER_UNIT"; do
    destination="$systemd_dir/$unit"
    marker="$cleanup_timer_backup_dir/$unit.absent"
    if [[ -f "$cleanup_timer_backup_dir/$unit" ]]; then
      /usr/bin/cp -f -- "$cleanup_timer_backup_dir/$unit" "$destination"
      /usr/bin/chmod 0644 "$destination"
    elif [[ -f "$marker" ]]; then
      /usr/bin/rm -f -- "$destination"
    else
      echo "rollback cleanup timer: missing backup state for $unit" >&2
      return 1
    fi
  done
  "$systemctl_cmd" daemon-reload >/dev/null 2>&1 || return 1
  if [[ "${cleanup_timer_was_enabled[$CLEANUP_TIMER_UNIT]:-0}" == 1 ]]; then
    "$systemctl_cmd" enable "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || return 1
  else
    "$systemctl_cmd" disable "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || return 1
  fi
  if [[ "${cleanup_timer_was_active[$CLEANUP_TIMER_UNIT]:-0}" == 1 ]]; then
    "$systemctl_cmd" start "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || return 1
  else
    "$systemctl_cmd" stop "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || true
  fi
  echo "rollback cleanup timer: restored"
  return 0
}

install_cleanup_timer() {
  validate_cleanup_artifact
  cleanup_timer_attempted=1
  cleanup_timer_backup_dir="$artifact_dir/cleanup-unit-backup"
  /usr/bin/mkdir --mode=0700 -- "$cleanup_timer_backup_dir"
  local unit source destination temporary
  for unit in "$CLEANUP_SERVICE_UNIT" "$CLEANUP_TIMER_UNIT"; do
    source="$project_dir/systemd/$unit"
    destination="$systemd_dir/$unit"
    if [[ -e "$destination" || -L "$destination" ]]; then
      [[ -f "$destination" && ! -L "$destination" ]] || die "existing cleanup unit is not a regular file: $destination"
      /usr/bin/cp -f -- "$destination" "$cleanup_timer_backup_dir/$unit"
      cleanup_timer_was_present[$unit]=1
    else
      : > "$cleanup_timer_backup_dir/$unit.absent"
      cleanup_timer_was_present[$unit]=0
    fi
    if "$systemctl_cmd" is-enabled --quiet "$unit"; then cleanup_timer_was_enabled[$unit]=1; else cleanup_timer_was_enabled[$unit]=0; fi
    if "$systemctl_cmd" is-active --quiet "$unit"; then cleanup_timer_was_active[$unit]=1; else cleanup_timer_was_active[$unit]=0; fi
    temporary="$(/usr/bin/mktemp --tmpdir="$systemd_dir" ".${unit}.XXXXXX")"
    /usr/bin/sed -e "s/BRIDGE_USER/${runtime_user}/g" "$source" > "$temporary"
    /usr/bin/chmod 0644 "$temporary"
    /usr/bin/mv -f -- "$temporary" "$destination"
  done
  "$systemctl_cmd" daemon-reload || die "cleanup timer daemon-reload failed"
  "$systemctl_cmd" enable "$CLEANUP_TIMER_UNIT" || die "cleanup timer enable failed"
  "$systemctl_cmd" start "$CLEANUP_TIMER_UNIT" || die "cleanup timer start failed"
  "$systemctl_cmd" is-enabled --quiet "$CLEANUP_TIMER_UNIT" || die "cleanup timer is not enabled"
  local active_state schedule
  active_state="$($systemctl_cmd show "$CLEANUP_TIMER_UNIT" --property=ActiveState --value)"
  [[ "$active_state" == active ]] || die "cleanup timer is not active: $active_state"
  schedule="$($systemctl_cmd show "$CLEANUP_TIMER_UNIT" --property=TimersCalendar --value)"
  [[ -n "$schedule" && "$schedule" != "n/a" ]] || die "cleanup timer schedule is missing"
  for unit in "$CLEANUP_SERVICE_UNIT" "$CLEANUP_TIMER_UNIT"; do
    local expected_hash actual_hash
    expected_hash="$(/usr/bin/sed -e "s/BRIDGE_USER/${runtime_user}/g" "$project_dir/systemd/$unit" | /usr/bin/sha256sum | /usr/bin/cut -d' ' -f1)"
    actual_hash="$(/usr/bin/sha256sum "$systemd_dir/$unit" | /usr/bin/cut -d' ' -f1)"
    [[ "$expected_hash" == "$actual_hash" ]] || die "installed cleanup unit hash mismatch: $unit"
  done
  cleanup_timer_completed=1
  echo "cleanup timer installed and verified schedule=$schedule"
}

assert_service_active() {
  local unit="$1" active_state sub_state
  if ! "$systemctl_cmd" is-active --quiet "$unit"; then
    echo "service is not active: $unit" >&2
    return 1
  fi
  if "$systemctl_cmd" is-failed --quiet "$unit"; then
    echo "service is failed: $unit" >&2
    return 1
  fi
  if ! active_state="$("$systemctl_cmd" show "$unit" --property=ActiveState --value)" \
    || ! sub_state="$("$systemctl_cmd" show "$unit" --property=SubState --value)"; then
    echo "service state could not be read: $unit" >&2
    return 1
  fi
  if [[ "$active_state" != active || "$sub_state" != running ]]; then
    echo "service is not stably running: $unit state=$active_state/$sub_state" >&2
    return 1
  fi
}
assert_service_ready_for_rollout() {
  local unit="$1" active_state sub_state
  active_state="$($systemctl_cmd show "$unit" --property=ActiveState --value)"
  sub_state="$($systemctl_cmd show "$unit" --property=SubState --value)"
  case "$active_state/$sub_state" in
    active/running) assert_service_active "$unit" ;;
    inactive/dead|inactive/exited|failed/dead|failed/failed) ;;
    activating/auto-restart)
      [[ "$unit" == "agent-bridge-health.service" && "$retiring_health" == 1 ]] || die "service is not in a quiesceable state: $unit state=$active_state/$sub_state"
      ;;
    *) die "service is not in a quiesceable state: $unit state=$active_state/$sub_state" ;;
  esac
}

backup_databases() {
  /usr/bin/mkdir --mode=0700 -- "$backup_set"
  printf 'index\tsource\tbackup\tuid\tgid\tmode\tsize\tsource_sha256\tbackup_sha256\tparent_device\tparent_inode\tparent_uid\tparent_gid\tparent_mode\n' > "$manifest"
  local index source source_dir backup uid gid mode size source_hash backup_hash backup_canonical
  local parent_device parent_inode parent_uid parent_gid parent_mode
  for index in "${!backup_database_inventory[@]}"; do
    source="${backup_database_inventory[$index]}"
    source_dir="$(/usr/bin/dirname "$source")"
    [[ -d "$source_dir" && ! -L "$source_dir" && "$(/usr/bin/realpath -e "$source_dir")" == "$source_dir" ]] || die "database parent is unsafe: $source_dir"
    [[ ! -e "${source}-wal" && ! -e "${source}-shm" ]] || die "database has live WAL/SHM sidecars after service stop: $source"
    backup="$backup_set/$(printf '%02d' "$((index + 1))")-${source##*/}"
    expected_backups[$index]="$backup"
    [[ ! -e "$backup" && ! -L "$backup" ]] || die "backup destination already exists: $backup"
    uid="$(/usr/bin/stat -c %u "$source")"
    gid="$(/usr/bin/stat -c %g "$source")"
    mode="$(/usr/bin/stat -c %a "$source")"
    if [[ -f "$sqlite_fence_record" ]]; then
      mode="$(/usr/bin/python3 -c 'import json,sys; m=json.load(open(sys.argv[1])).get(sys.argv[2]); print(format(m,"o") if m is not None else "")' "$sqlite_fence_record" "$source")"
      [[ -n "$mode" ]] || mode="$(/usr/bin/stat -c %a "$source")"
    fi
    # Root reads through the fence; an unprivileged test-mode run cannot, so it
    # briefly reads the file back at its recorded mode (never in production).
    (( test_mode == 0 )) || /usr/bin/chmod "$mode" "$source"
    size="$(/usr/bin/stat -c %s "$source")"
    source_hash="$(/usr/bin/sha256sum "$source" | /usr/bin/cut -d' ' -f1)"
    parent_device="$(/usr/bin/stat -c %d "$source_dir")"
    parent_inode="$(/usr/bin/stat -c %i "$source_dir")"
    parent_uid="$(/usr/bin/stat -c %u "$source_dir")"
    parent_gid="$(/usr/bin/stat -c %g "$source_dir")"
    parent_mode="$(/usr/bin/stat -c %a "$source_dir")"
    "$cp_cmd" --preserve=all --no-dereference -- "$source" "$backup"
    /usr/bin/chmod "$mode" "$backup"
    [[ -f "$backup" && ! -L "$backup" ]] || die "backup is not a regular file: $backup"
    backup_canonical="$(/usr/bin/realpath -e "$backup")"
    [[ "$backup_canonical" == "$backup" && "$(/usr/bin/dirname "$backup")" == "$backup_set" ]] || die "backup escaped fixed backup directory: $backup"
    backup_hash="$(/usr/bin/sha256sum "$backup" | /usr/bin/cut -d' ' -f1)"
    (( test_mode == 0 )) || /usr/bin/chmod 0 "$source"
    [[ "$source_hash" == "$backup_hash" ]] || die "byte-exact backup verification failed: $source"
    [[ "$(/usr/bin/stat -c %u "$backup")" == "$uid" && "$(/usr/bin/stat -c %g "$backup")" == "$gid" && "$(/usr/bin/stat -c %a "$backup")" == "$mode" && "$(/usr/bin/stat -c %s "$backup")" == "$size" ]] || die "backup metadata verification failed: $source"
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$index" "$source" "$backup" "$uid" "$gid" "$mode" "$size" "$source_hash" "$backup_hash" "$parent_device" "$parent_inode" "$parent_uid" "$parent_gid" "$parent_mode" >> "$manifest"
  done
}

restore_backups() {
  [[ -s "$manifest" ]] || return 0
  echo "restoring pre-rollout databases from $manifest"
  local restore_failed=0 restored_count=0
  local index source source_dir backup uid gid mode size source_hash backup_hash actual_backup_hash
  local parent_device parent_inode parent_uid parent_gid parent_mode
  while IFS=$'\t' read -r index source backup uid gid mode size source_hash backup_hash parent_device parent_inode parent_uid parent_gid parent_mode; do
    [[ "$index" == "index" ]] && continue
    [[ "$index" =~ ^[0-9]+$ && "$index" == "$restored_count" ]] || { echo "invalid rollback manifest index: $index" >&2; restore_failed=1; continue; }
    [[ "$source" == "${backup_database_inventory[$index]:-}" && "$backup" == "${expected_backups[$index]:-}" ]] || { echo "rollback manifest path mismatch at index $index" >&2; restore_failed=1; continue; }
    source_dir="$(/usr/bin/dirname "$source")"
    [[ -f "$source" && ! -L "$source" && -f "$backup" && ! -L "$backup" ]] || { echo "unsafe rollback source or backup at index $index" >&2; restore_failed=1; continue; }
    [[ "$(/usr/bin/realpath -e "$source")" == "$source" && "$(/usr/bin/realpath -e "$backup")" == "$backup" && "$(/usr/bin/dirname "$backup")" == "$backup_set" ]] || { echo "rollback path escaped fixed inventory at index $index" >&2; restore_failed=1; continue; }
    [[ -d "$source_dir" && ! -L "$source_dir" && "$(/usr/bin/realpath -e "$source_dir")" == "$source_dir" && "$(/usr/bin/stat -c %d "$source_dir")" == "$parent_device" && "$(/usr/bin/stat -c %i "$source_dir")" == "$parent_inode" && "$(/usr/bin/stat -c %u "$source_dir")" == "$parent_uid" && "$(/usr/bin/stat -c %g "$source_dir")" == "$parent_gid" && "$(/usr/bin/stat -c %a "$source_dir")" == "$parent_mode" ]] || { echo "rollback parent metadata mismatch at index $index" >&2; restore_failed=1; continue; }
    actual_backup_hash="$(/usr/bin/sha256sum "$backup" | /usr/bin/cut -d' ' -f1)"
    [[ "$source_hash" == "$backup_hash" && "$actual_backup_hash" == "$backup_hash" && "$(/usr/bin/stat -c %u "$backup")" == "$uid" && "$(/usr/bin/stat -c %g "$backup")" == "$gid" && "$(/usr/bin/stat -c %a "$backup")" == "$mode" && "$(/usr/bin/stat -c %s "$backup")" == "$size" ]] || { echo "rollback backup metadata/hash mismatch at index $index" >&2; restore_failed=1; continue; }
    if ! "$restore_cmd" --source "$source" --backup "$backup" --uid "$uid" --gid "$gid" --mode "$mode" --size "$size" --sha256 "$source_hash" --parent-device "$parent_device" --parent-inode "$parent_inode" --parent-uid "$parent_uid" --parent-gid "$parent_gid" --parent-mode "$parent_mode"; then
      echo "descriptor-based rollback failed: $source" >&2; restore_failed=1; continue
    fi
    /usr/bin/rm -f -- "${source}-wal" "${source}-shm"
    [[ "$(/usr/bin/sha256sum "$source" | /usr/bin/cut -d' ' -f1)" == "$source_hash" && "$(/usr/bin/stat -c %u "$source")" == "$uid" && "$(/usr/bin/stat -c %g "$source")" == "$gid" && "$(/usr/bin/stat -c %a "$source")" == "$mode" && "$(/usr/bin/stat -c %s "$source")" == "$size" ]] || { echo "restored database verification failed: $source" >&2; restore_failed=1; continue; }
    restored_count=$((restored_count + 1))
  done < "$manifest"
  (( restored_count == ${#backup_database_inventory[@]} )) || restore_failed=1
  (( restore_failed == 0 )) || { echo "ROLLBACK INCOMPLETE; services remain stopped" >&2; return 1; }
  echo "database rollback completed with metadata and hashes verified"
}

set_private_env_key() {
  local file="$1" key="$2" value="$3" tmp
  [[ -f "$file" && ! -L "$file" ]] || die "private environment file is missing or unsafe: $file"
  tmp="$(/usr/bin/mktemp --tmpdir="$defaults_dir" ".${key}.XXXXXX")"
  /usr/bin/awk -F= -v key="$key" '$1 != key { print }' "$file" > "$tmp"
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  /usr/bin/chmod 0600 "$tmp"
  /usr/bin/mv -f -- "$tmp" "$file"
}

prepare_health_retirement_config() {
  (( retiring_health == 1 )) || return 0
  local interactive_env="$defaults_dir/agent-bridge-interactive"
  [[ -f "$interactive_env" && ! -L "$interactive_env" ]] || die "interactive defaults are required to retire the health service"
  /usr/bin/cp -a -- "$interactive_env" "$artifact_dir/pre-health-retirement-interactive.env"
  /usr/bin/cp -a -- "$config_file" "$artifact_dir/pre-health-retirement-rollout.conf"
  if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
    /usr/bin/cp -a -- "$retired_health_defaults" "$artifact_dir/pre-health-retirement-health.env"
  fi
  if [[ -f "$retired_health_unit" && ! -L "$retired_health_unit" ]]; then
    /usr/bin/cp -a -- "$retired_health_unit" "$artifact_dir/pre-health-retirement-health.service"
  fi
  if [[ -e "$sensor_config_path" || -L "$sensor_config_path" ]]; then
    [[ -f "$sensor_config_path" && ! -L "$sensor_config_path" ]] || die "existing sensor config is unsafe"
    health_sensor_config_existed=1
    /usr/bin/cp -a -- "$sensor_config_path" "$artifact_dir/pre-health-retirement-sensors.json"
  fi

  local ingress_socket="" ingress_token="" crawler_enabled="" crawler_script="" runtime_home python_path
  if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
    resolved_env_value=""
    read_env_key "$retired_health_defaults" BRIDGE_RUN_INGRESS_SOCKET ""
    ingress_socket="$resolved_env_value"
    resolved_env_value=""
    read_env_key "$retired_health_defaults" BRIDGE_RUN_INGRESS_TOKEN ""
    ingress_token="$resolved_env_value"
  fi
  if [[ -n "$ingress_socket" ]]; then set_private_env_key "$interactive_env" BRIDGE_RUN_INGRESS_SOCKET "$ingress_socket"; fi
  if [[ -n "$ingress_token" ]]; then set_private_env_key "$interactive_env" BRIDGE_RUN_INGRESS_TOKEN "$ingress_token"; fi

  resolved_env_value=""
  read_env_key "$shared_env" HEALTH_CONTENT_CRAWLER_ENABLED ""
  crawler_enabled="$resolved_env_value"
  if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
    read_env_key "$retired_health_defaults" HEALTH_CONTENT_CRAWLER_ENABLED "$crawler_enabled"
    crawler_enabled="$resolved_env_value"
  fi
  if [[ "$crawler_enabled" == "1" ]]; then
    resolved_env_value=""
    read_env_key "$shared_env" HEALTH_CONTENT_CRAWLER_SCRIPT ""
    crawler_script="$resolved_env_value"
    if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
      read_env_key "$retired_health_defaults" HEALTH_CONTENT_CRAWLER_SCRIPT "$crawler_script"
      crawler_script="$resolved_env_value"
    fi
    runtime_home="$(/usr/bin/getent passwd "$runtime_user" | /usr/bin/cut -d: -f6)"
    [[ "$runtime_home" == /* ]] || die "runtime home is unavailable for Content Crawler sensor migration"
    [[ -n "$crawler_script" ]] || crawler_script="$runtime_home/content-crawler/scripts/health_check.py"
    python_path="$runtime_home/content-crawler/venv/bin/python3"
    /usr/bin/mkdir -p -- "$(/usr/bin/dirname "$sensor_config_path")"
    /usr/bin/python3 - "$sensor_config_path" "$python_path" "$crawler_script" <<'PY'
import json
import os
import sys
path, command, script = sys.argv[1:]
payload = {"external": []}
if os.path.exists(path):
    with open(path, encoding="utf-8") as handle:
        existing = json.load(handle)
    if not isinstance(existing, dict) or not isinstance(existing.get("external", []), list):
        raise RuntimeError("existing sensor config has invalid external list")
    payload["external"] = [
        item for item in existing.get("external", [])
        if isinstance(item, dict) and item.get("id") != "content-crawler"
    ]
payload["external"].append({
    "id": "content-crawler",
    "label": "Content Crawler health",
    "command": command,
    "args": [script],
    "timeoutMs": 30000,
})
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as handle:
    json.dump(payload, handle, indent=2)
    handle.write("\n")
os.chmod(tmp, 0o644)
os.replace(tmp, path)
PY
    /usr/bin/chmod 0644 "$sensor_config_path"
    set_private_env_key "$interactive_env" AGENT_BRIDGE_SENSOR_CONFIG "$sensor_config_path"
  fi
  health_retirement_config_prepared=1
}

restore_health_retirement_config() {
  (( health_retirement_config_prepared == 1 )) || return 0
  local interactive_env="$defaults_dir/agent-bridge-interactive"
  /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-interactive.env" "$interactive_env" || return 1
  /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-rollout.conf" "$config_file" || return 1
  if [[ -f "$artifact_dir/pre-health-retirement-health.env" ]]; then
    /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-health.env" "$retired_health_defaults" || return 1
  fi
  if [[ -f "$artifact_dir/pre-health-retirement-health.service" ]]; then
    /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-health.service" "$retired_health_unit" || return 1
    "$systemctl_cmd" daemon-reload >/dev/null 2>&1 || return 1
  fi
  if (( health_sensor_config_existed == 1 )); then
    /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-sensors.json" "$sensor_config_path" || return 1
  else
    /usr/bin/rm -f -- "$sensor_config_path" || return 1
  fi
  return 0
}

retire_health_state_after_acceptance() {
  (( retiring_health == 1 )) || return 0
  if (( health_already_retired == 0 )); then
    # reset-failed rejects a unit that is no longer loaded, so clear the
    # crash-loop state while the fragment still exists.
    "$systemctl_cmd" reset-failed agent-bridge-health.service || die "failed to clear retired health service failed state"
    "$systemctl_cmd" disable agent-bridge-health.service >/dev/null 2>&1 || die "failed to disable retired health service"
    if "$systemctl_cmd" is-enabled --quiet agent-bridge-health.service >/dev/null 2>&1; then
      die "retired health service remains enabled"
    fi
  fi
  /usr/bin/rm -f -- "$retired_health_unit" "$retired_health_defaults"
  if (( retired_health_database_present == 1 )); then
    /usr/bin/rm -f -- "$retired_health_database" "${retired_health_database}-wal" "${retired_health_database}-shm"
    [[ ! -e "$retired_health_database" && ! -L "$retired_health_database" ]] || die "retired health database could not be removed"
  elif [[ -n "$retired_health_database" ]]; then
    [[ ! -e "$retired_health_database" && ! -L "$retired_health_database" ]] || die "retired health database unexpectedly exists after acceptance"
  fi
  /usr/bin/python3 - "$config_file" "$retired_health_database" "$health_relocation_target" "$retired_health_config_database" <<'PY'
import os
import sys
path, health_db, relocation_target, config_health_db = sys.argv[1:]
drop_prefixes = ("unit=agent-bridge-health.service", "legacy_database=")
drop_exact = set()
if health_db:
    drop_exact.add(f"database={health_db}")
if relocation_target:
    drop_exact.add(f"database={relocation_target}")
if config_health_db:
    drop_exact.add(f"database={config_health_db}")
with open(path, encoding="utf-8") as handle:
    lines = handle.read().splitlines()
kept = [line for line in lines if line not in drop_exact and not any(line.startswith(prefix) for prefix in drop_prefixes)]
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as handle:
    handle.write("\n".join(kept) + "\n")
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
  local env_file tmp
  for env_file in "$shared_env" "$defaults_dir/agent-bridge-interactive"; do
    [[ -f "$env_file" && ! -L "$env_file" ]] || continue
    tmp="$(/usr/bin/mktemp --tmpdir="$defaults_dir" .retire-health-env.XXXXXX)"
    /usr/bin/awk -F= '
      $1 == "TELEGRAM_BOT_TOKEN_HEALTH" { next }
      $1 ~ /^HEALTH_/ { next }
      { print }
    ' "$env_file" > "$tmp"
    /usr/bin/chmod 0600 "$tmp"
    /usr/bin/mv -f -- "$tmp" "$env_file"
  done
  "$systemctl_cmd" daemon-reload
  if (( health_already_retired == 1 )); then
    echo "persisted converged rollout inventory for already-absent retired health service"
  fi
  record_phase HEALTH_STATE_RETIRED
}

verify_legacy_outward_after_start() {
  (( release_mode == 1 )) || return 0
  [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]] || return 0
  local worker="agent-bridge-outward-capacity.service"
  if [[ -f "$current_pointer/scripts/install-outward-capacity.sh" ]]; then
    [[ -f "$systemd_unit_dir/$worker" && ! -L "$systemd_unit_dir/$worker" ]] ||
      { echo "legacy outward capacity unit missing after activation" >&2; return 1; }
    "$systemctl_cmd" is-active --quiet "$worker" ||
      { echo "legacy outward capacity worker did not start" >&2; return 1; }
  elif "$systemctl_cmd" is-active --quiet "$worker"; then
    echo "legacy outward capacity worker remained active after rollback" >&2
    return 1
  fi
}

restore_previous_release_and_start() {
  (( release_mode == 1 )) || return 0
  restore_health_retirement_config || { echo "health retirement config rollback failed" >&2; return 1; }
  restore_standalone_native_actors || { echo "standalone native actor configuration rollback failed" >&2; return 1; }
  local -a recovery_units=("${rollback_units[@]}")
  [[ "$previous_pointer_target" =~ ^[0-9a-f]{40}$ ]] || { echo "previous release pointer target is unavailable" >&2; return 1; }
  record_recovery_phase POINTER_ROLLBACK_STARTED || return 1
  local current_recovery_target
  current_recovery_target="$(/usr/bin/readlink -- "$current_pointer")" || { echo "current release pointer cannot be read during recovery" >&2; recontain_after_recovery_failure; return 1; }
  if [[ "$current_recovery_target" == "$previous_pointer_target" ]]; then
    "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --converge-active-host-components || { recontain_after_recovery_failure; return 1; }
  elif [[ "$current_recovery_target" == "$expected_commit" ]]; then
    "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$previous_pointer_target" || { recontain_after_recovery_failure; return 1; }
  else
    echo "current release pointer mismatch during recovery: expected active target $expected_commit or previous target $previous_pointer_target, got $current_recovery_target" >&2
    recontain_after_recovery_failure
    return 1
  fi
  if [[ "$(/usr/bin/readlink -- "$current_pointer")" != "$previous_pointer_target" ]]; then
    echo "previous release pointer verification failed" >&2
    recontain_after_recovery_failure
    return 1
  fi
  record_recovery_phase POINTER_ROLLED_BACK || return 1
  echo "restarting verified previous release commit=$previous_pointer_target"
  "$systemctl_cmd" reset-failed "${recovery_units[@]}" || { recontain_after_recovery_failure; return 1; }
  declare -A recovery_restart_baseline=()
  for unit in "${recovery_units[@]}"; do
    if ! recovery_restart_baseline[$unit]="$( "$systemctl_cmd" show "$unit" --property=NRestarts --value )" \
      || [[ ! "${recovery_restart_baseline[$unit]}" =~ ^[0-9]+$ ]]; then
      echo "invalid recovery NRestarts baseline for $unit" >&2
      recontain_after_recovery_failure
      return 1
    fi
  done
  local recovery_since startup_errors current_restarts recovery_evidence recovery_queue_evidence
  local -a recovery_journal_args=()
  for unit in "${recovery_units[@]}"; do recovery_journal_args+=(-u "$unit"); done
  recovery_since="$(/usr/bin/date -u '+%Y-%m-%d %H:%M:%S UTC')"
  record_recovery_phase PREVIOUS_RELEASE_STARTING || return 1
  unfence_sqlite_files || { recontain_after_recovery_failure; return 1; }
  "$systemctl_cmd" start "${recovery_units[@]}" || { recontain_after_recovery_failure; return 1; }
  for unit in "${recovery_units[@]}"; do assert_service_active "$unit" || { recontain_after_recovery_failure; return 1; }; done
  (( smoke_delay > 0 )) && /usr/bin/sleep "$smoke_delay"
  verify_legacy_outward_after_start || { recontain_after_recovery_failure; return 1; }
  for unit in "${recovery_units[@]}"; do assert_service_active "$unit" || { recontain_after_recovery_failure; return 1; }; done
  startup_errors="$($journalctl_cmd --since "$recovery_since" --priority err --no-pager "${recovery_journal_args[@]}" 2>&1)" || { recontain_after_recovery_failure; return 1; }
  [[ -z "$startup_errors" || "$startup_errors" == "-- No entries --" ]] || { echo "previous release journal smoke failed" >&2; recontain_after_recovery_failure; return 1; }
  for unit in "${recovery_units[@]}"; do
    if ! current_restarts="$($systemctl_cmd show "$unit" --property=NRestarts --value)" \
      || [[ ! "$current_restarts" =~ ^[0-9]+$ ]]; then
      echo "invalid recovery NRestarts reading for $unit" >&2
      recontain_after_recovery_failure
      return 1
    fi
    if [[ "$current_restarts" != "${recovery_restart_baseline[$unit]}" ]]; then
      echo "previous release restart stability failed" >&2
      recontain_after_recovery_failure
      return 1
    fi
  done
  recovery_evidence="$artifact_dir/recovery-acceptance-evidence.json"
  run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${recovery_db_args[@]}" > "$recovery_evidence" || { recontain_after_recovery_failure; return 1; }
  if ! hash_evidence_file "$recovery_evidence"; then
    echo "recovery acceptance evidence hashing failed" >&2
    recontain_after_recovery_failure
    return 1
  fi
  recovery_queue_evidence="$artifact_dir/recovery-queue-evidence.json"
  run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${recovery_db_args[@]}" > "$recovery_queue_evidence" || { recontain_after_recovery_failure; return 1; }
  if ! hash_evidence_file "$recovery_queue_evidence"; then
    echo "recovery queue evidence hashing failed" >&2
    recontain_after_recovery_failure
    return 1
  fi
  record_recovery_phase PREVIOUS_RELEASE_ACCEPTED || return 1
  recovery_running=1
  return 0
}

hash_evidence_file() {
  local evidence_file="$1" sidecar="${1%.json}.sha256"
  [[ -f "$evidence_file" && ! -L "$evidence_file" ]] || return 1
  if (( test_mode == 1 )) && [[ "${FAKE_FAIL_RECOVERY_EVIDENCE_HASH:-}" == 1 && "$evidence_file" == *recovery-* ]]; then
    return 1
  fi
  /usr/bin/sha256sum "$evidence_file" > "$sidecar" || return 1
  [[ -f "$sidecar" && ! -L "$sidecar" && -s "$sidecar" ]]
}

record_phase() {
  local phase_name="$1"
  if (( test_mode == 1 )) && [[ "$phase_name" == FAILED_RESTORED && "${FAKE_FAIL_TERMINAL_RECOVERY_LEDGER:-}" == 1 ]]; then
    return 1
  fi
  if (( test_mode == 1 )) && [[ "$phase_name" == COMPLETE && "${FAKE_FAIL_COMPLETE_LEDGER:-}" == 1 ]]; then
    return 1
  fi
  printf 'phase=%s timestamp=%s\n' "$phase_name" "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" >> "$phase_ledger"
  /usr/bin/sha256sum "$phase_ledger" > "$phase_ledger.sha256"
}

# Keep the newest proven terminal rollout. Older proven terminal evidence and
# its matching backup set are removed before disk admission. This preserves an
# auditable completed cohort without allowing retained backup copies to
# deadlock the next rollback-safe rollout. Ambiguous, in-progress, and
# sentinel-referenced artifacts are never deleted.
ROLLOUT_TERMINAL_RETENTION_COUNT=1
ROLLOUT_EVIDENCE_BUDGET_BYTES=16777216
ROLLOUT_SAFETY_RESERVE_BYTES=268435456
ROLLOUT_SYSTEM_CONFIG_BUDGET_BYTES=1048576
ROLLOUT_RELEASE_COMMIT_BUDGET_BYTES=1048576

rollout_artifact_has_last_phase() {
  local dir="$1" pattern="$2" ledger="$1/phase-ledger.log" last
  [[ -f "$ledger" && ! -L "$ledger" && -f "$ledger.sha256" && ! -L "$ledger.sha256" ]] || return 1
  /usr/bin/sha256sum -c "$ledger.sha256" >/dev/null 2>&1 || return 1
  last="$(/usr/bin/grep '^phase=' "$ledger" | /usr/bin/tail -n 1 || true)"
  [[ "$last" =~ ^phase=($pattern)\  ]]
}

rollout_artifact_is_terminal() {
  rollout_artifact_has_last_phase "$1" 'COMPLETE|FAILED_RESTORED|PRE_BACKUP_RECOVERED'
}

remove_named_child_directory() {
  local root="$1" name="$2" target canonical root_canonical
  target="$root/$name"
  [[ -d "$target" && ! -L "$target" ]] || return 1
  canonical="$(/usr/bin/realpath -e -- "$target")"
  root_canonical="$(/usr/bin/realpath -e -- "$root")"
  [[ "$canonical" == "$root_canonical/$name" ]] || return 1
  /usr/bin/rm -rf -- "$canonical"
}

prune_rollout_retention() {
  local retention_count="$ROLLOUT_TERMINAL_RETENTION_COUNT"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_RETENTION_COUNT:-}" ]] && retention_count="$AGENT_BRIDGE_ROLLOUT_RETENTION_COUNT"
  [[ "$retention_count" =~ ^[1-9][0-9]*$ ]] || die "rollout retention must preserve at least one qualified restore point"
  local -a terminal=() refused=()
  local entry base
  while IFS= read -r entry; do
    [[ -n "$entry" ]] || continue
    [[ -d "$entry" && ! -L "$entry" ]] || continue
    base="$(/usr/bin/basename -- "$entry")"
    [[ "$base" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{40}$ ]] || continue
    # The running attempt is non-terminal before admission, but after
    # acceptance it becomes the newest proven restore point. Include it
    # then so superseded terminal backups can be pruned immediately.
    if [[ "$entry" == "$artifact_dir" ]] && ! rollout_artifact_is_terminal "$entry"; then
      continue
    fi
    if rollout_artifact_is_terminal "$entry"; then
      terminal+=("$base")
    elif rollout_artifact_has_last_phase "$entry" PRECONDITION_FAILED \
      && [[ ! -e "$backup_dir/$base" && ! -L "$backup_dir/$base" ]]; then
      refused+=("$base")
    fi
  done < <(/usr/bin/find "$log_dir" -mindepth 1 -maxdepth 1 -type d -print | /usr/bin/sort)
  # Refused attempts never stopped a service or wrote a backup, so their
  # evidence is pruned separately and never displaces a completed cohort.
  local refused_pruned=0 refused_index
  for (( refused_index=0; refused_index < ${#refused[@]} - retention_count; refused_index++ )); do
    remove_named_child_directory "$log_dir" "${refused[$refused_index]}" || die "failed to prune refused rollout evidence: ${refused[$refused_index]}"
    refused_pruned=$((refused_pruned + 1))
  done
  echo "rollout refused-attempt retention pruned=${refused_pruned}"
  local pruned=0 retained=${#terminal[@]} reclaimed_bytes=0 backup_bytes
  if (( ${#terminal[@]} > retention_count )); then
    local index name backup
    local remove_until=$(( ${#terminal[@]} - retention_count ))
    for (( index=0; index<remove_until; index++ )); do
      name="${terminal[$index]}"
      if [[ "$name" == "$(/usr/bin/basename -- "$artifact_dir")" ]]; then
        echo "rollout retention protected_backup=$name reason=current_accepted_attempt"
        continue
      fi
      backup="$backup_dir/$name"
      # Remove data first, evidence last. If backup cleanup is interrupted,
      # the verified ledger must remain for a later safe retry.
      if [[ -e "$backup" || -L "$backup" ]]; then
        if [[ ! -d "$backup" || -L "$backup" ]]; then
          echo "rollout retention protected_backup=$name reason=unsafe_backup_path"
          continue
        fi
        backup_bytes="$(/usr/bin/du -sb -- "$backup" 2>/dev/null | /usr/bin/cut -f1)"
        remove_named_child_directory "$backup_dir" "$name" || die "failed to prune proven terminal rollout backup: $name"
        [[ "$backup_bytes" =~ ^[0-9]+$ ]] && reclaimed_bytes=$((reclaimed_bytes + backup_bytes))
      fi
      remove_named_child_directory "$log_dir" "$name" || die "failed to prune proven terminal rollout evidence: $name"
      pruned=$((pruned + 1))
    done
    retained=$(( ${#terminal[@]} - pruned ))
  fi
  echo "rollout retention pruned=${pruned} retained_terminal=${retained} reclaimed_backup_bytes=${reclaimed_bytes}"
  # Historical backup cohorts without verified terminal evidence remain.
  # Name exact ambiguous cohorts for a later bounded recovery audit.
  local protected_count=0
  local held_name held_path
  for held_path in "$backup_dir"/*; do
    [[ -d "$held_path" && ! -L "$held_path" ]] || continue
    held_name="$(/usr/bin/basename -- "$held_path")"
    [[ "$held_name" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{40}$ ]] || continue
    if ! rollout_artifact_is_terminal "$log_dir/$held_name"; then
      echo "rollout retention protected_backup=$held_name reason=terminal_evidence_missing_or_invalid"
      protected_count=$((protected_count + 1))
    fi
  done
  echo "rollout retention protected_ambiguous_count=${protected_count}"
}

# The active pointer is the only rollback baseline for this transaction.  The
# target has already been staged and is needed for activation.  Every other
# immutable release is disposable only when it proves its own identity and is
# not referenced by an in-progress host-component preparation receipt.
# A host-component preparation receipt protects its release while a rollout
# is in progress. After acceptance only the new active release and the
# rollback release can be activated again, so other receipts are retired and
# their releases become reclaimable (#1100). Without this every activated
# release kept its receipt and immutable release retention never pruned.
retire_superseded_host_component_receipts() {
  (( release_mode == 1 )) || return 0
  local receipts="$release_root/.host-components-prepared" entry name retired=0
  [[ -d "$receipts" && ! -L "$receipts" ]] || { echo "host component receipt retirement retired=0"; return 0; }
  while IFS= read -r entry; do
    name="$(/usr/bin/basename -- "$entry" .json)"
    [[ "$(/usr/bin/basename -- "$entry")" == "$name.json" && "$name" =~ ^[0-9a-f]{40}$ ]] || continue
    [[ "$name" != "$expected_commit" && "$name" != "$previous_pointer_target" ]] || continue
    [[ -f "$entry" && ! -L "$entry" ]] || continue
    /usr/bin/rm -f -- "$entry" || return 1
    retired=$((retired + 1))
  done < <(/usr/bin/find "$receipts" -mindepth 1 -maxdepth 1 -type f -name '*.json' -print | /usr/bin/sort)
  echo "host component receipt retirement retired=${retired} retained_active=${expected_commit} retained_rollback=${previous_pointer_target}"
}

prune_immutable_release_retention() {
  (( release_mode == 1 )) || return 0
  local entry name manifest receipt manifest_commit unsafe_entry unsafe_owner pruned=0
  while IFS= read -r entry; do
    [[ -d "$entry" && ! -L "$entry" ]] || continue
    name="$(/usr/bin/basename -- "$entry")"
    [[ "$name" =~ ^[0-9a-f]{40}$ ]] || continue
    [[ "$name" != "$pointer_target" && "$name" != "$expected_commit" ]] || continue
    receipt="$release_root/.host-components-prepared/$name.json"
    [[ ! -e "$receipt" && ! -L "$receipt" ]] || continue
    manifest="$entry/manifest.json"
    [[ -f "$manifest" && ! -L "$manifest" ]] || continue
    manifest_commit="$(/usr/bin/grep -m1 -oE '"commit"[[:space:]]*:[[:space:]]*"[0-9a-f]{40}"' "$manifest" | /usr/bin/sed -E 's/.*"([0-9a-f]{40})"/\1/')"
    [[ "$manifest_commit" == "$name" ]] || continue
    unsafe_entry="$(/usr/bin/find "$entry" \( -type f -o -type d \) -perm /222 -print -quit)"
    unsafe_owner="$(/usr/bin/find "$entry" \( -type f -o -type d \) ! -uid "$secure_owner_uid" -print -quit)"
    [[ -z "$unsafe_entry" && -z "$unsafe_owner" ]] || continue
    /usr/bin/chmod -R u+w -- "$entry" || die "failed to make immutable release removable: $name"
    remove_named_child_directory "$release_root" "$name" || die "failed to prune unreferenced immutable release: $name"
    local provenance="$release_root/.${name}.staging-provenance.json"
    if [[ -e "$provenance" || -L "$provenance" ]]; then
      [[ -f "$provenance" && ! -L "$provenance" ]] || die "unsafe staging provenance for pruned release: $name"
      /usr/bin/rm -f -- "$provenance" || die "failed to prune provenance for immutable release: $name"
    fi
    pruned=$((pruned + 1))
  done < <(/usr/bin/find "$release_root" -mindepth 1 -maxdepth 1 -type d -print | /usr/bin/sort)
  echo "immutable release retention pruned=${pruned} retained_active=${pointer_target} retained_target=${expected_commit}"
}

prune_host_component_retention() {
  (( release_mode == 1 )) || return 0
  local active
  active="$(/usr/bin/readlink -- "$current_pointer" 2>/dev/null || true)"
  if [[ "$active" != "$expected_commit" || ! "$previous_pointer_target" =~ ^[0-9a-f]{40}$ || "$previous_pointer_target" == "$expected_commit" \
    || ! -d "$release_root/$previous_pointer_target" ]]; then
    echo "host component retention skipped reason=release_pins_ambiguous"
    return 0
  fi
  local helper="$release_root/$expected_commit/scripts/host-component-retention.sh"
  if [[ ! -f "$helper" || -L "$helper" ]] || ! ( validate_secure_path "$helper" file ); then
    echo "host component retention skipped reason=accepted_release_helper_unavailable"
    return 0
  fi
  # shellcheck source=scripts/host-component-retention.sh
  source "$helper"
  local unit
  local -a retention_env_files=("$shared_env" "$release_env")
  for unit in "${units[@]}"; do retention_env_files+=("$defaults_dir/${unit%.service}"); done
  prune_host_component_versions agy "$(agy_component_root)/components" remove_agy_version_directory agy_version_dir_is_managed \
    "$release_root/$expected_commit" "$release_root/$previous_pointer_target"
  local runtime_home
  runtime_home="$(resolve_runtime_home 2>/dev/null)" || { echo "host component retention skipped provider=cursor reason=runtime_home_unavailable"; return 0; }
  prune_host_component_versions cursor "$runtime_home/.local/share/agent-bridge/cursor-acp/versions" remove_runtime_child_directory cursor_version_dir_is_managed \
    "$release_root/$expected_commit" "$release_root/$previous_pointer_target" "$runtime_home/.local/bin/cursor-agent"
}

# Bundled Skills live in the runtime user's shared Skills home, which a release
# swap never touches. After acceptance, bring installed bundled-owned Skills in
# line with the accepted release. User-owned and locally edited Skills are left
# alone by the manager. This is hygiene: it never fails the accepted rollout.
reconcile_bundled_skills_after_acceptance() {
  (( release_mode == 1 )) || return 0
  local release_dir="$release_root/$expected_commit" runtime_home tsx manager output
  tsx="$release_dir/node_modules/tsx/dist/cli.mjs"
  manager="$release_dir/scripts/skill-manager.ts"
  if [[ ! -f "$tsx" || -L "$tsx" || ! -f "$manager" || -L "$manager" ]]; then
    echo "bundled skill reconciliation skipped reason=skill_manager_unavailable"
    return 0
  fi
  runtime_home="$(resolve_runtime_home 2>/dev/null)" || { echo "bundled skill reconciliation skipped reason=runtime_home_unavailable"; return 0; }
  if output="$(run_as_runtime /usr/bin/env -C "$runtime_home" HOME="$runtime_home" SHARED_MEMORY_HOME="$runtime_home" "$node_bin" "$tsx" "$manager" reconcile-bundled 2>&1)"; then
    echo "bundled skill reconciliation complete: $(printf '%s' "$output" | /usr/bin/tr -s '[:space:]' ' ' | /usr/bin/cut -c1-600)"
  else
    echo "bundled skill reconciliation failed (non-fatal): $(printf '%s' "$output" | /usr/bin/tr -s '[:space:]' ' ' | /usr/bin/cut -c1-600)" >&2
  fi
  return 0
}

regular_file_bytes() {
  local path="$1"
  if [[ ! -e "$path" && ! -L "$path" ]]; then
    printf '0'
    return 0
  fi
  [[ -f "$path" && ! -L "$path" ]] || die "disk admission cannot measure a non-regular path"
  /usr/bin/stat -c %s -- "$path"
}

# Managed host components are charged to their actual destination
# filesystem, never a single hardcoded root. Cursor installs beneath the
# runtime user's home directory; every other managed component installs
# beneath the root-owned /opt/agent-bridge/host-components tree.
resolve_runtime_home() {
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_RUNTIME_HOME:-}" ]]; then
    printf '%s' "${AGENT_BRIDGE_ROLLOUT_RUNTIME_HOME}"
    return 0
  fi
  local home
  home="$(/usr/bin/getent passwd "$runtime_user" | /usr/bin/cut -d: -f6)"
  [[ "$home" == /* ]] || die "runtime user home directory is unavailable for host-component admission"
  printf '%s' "$home"
}

ROLLOUT_HOST_COMPONENT_ROOT="${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_ROOT:-/opt/agent-bridge/host-components}"

# The Agy installer's own root, including its supported override, so retention
# and installation always resolve the same directory.
agy_component_root() {
  printf '%s' "${AGENT_BRIDGE_AGY_ACP_ROOT:-$ROLLOUT_HOST_COMPONENT_ROOT/agy-acp}"
}

host_component_root_for() {
  local id="$1"
  if [[ "$id" == cursor-acp ]]; then
    resolve_runtime_home
  else
    printf '%s' "$ROLLOUT_HOST_COMPONENT_ROOT"
  fi
}

# Prints "<id>\t<installer>\t<phase_protocol 0|1>" for every host component a
# release declares.
parse_release_host_components() {
  local release_dir="$1"
  [[ -f "$release_dir/package.json" && ! -L "$release_dir/package.json" ]] || die "release package manifest is missing: $release_dir"
  /usr/bin/python3 - "$release_dir/package.json" <<'PY'
import json, sys
manifest = json.load(open(sys.argv[1], encoding="utf-8"))
components = manifest.get("agentBridge", {}).get("hostComponents", [])
if not isinstance(components, list):
    raise SystemExit("host component manifest is malformed")
for component in components:
    if not isinstance(component, dict):
        raise SystemExit("host component manifest is malformed")
    component_id = component.get("id")
    installer = component.get("installer")
    if not isinstance(component_id, str) or not component_id:
        raise SystemExit("host component manifest entry is missing an id")
    if not isinstance(installer, str) or not installer.startswith("scripts/") or ".." in installer.split("/"):
        raise SystemExit("host component installer path is unsafe")
    phase = 1 if component.get("phase_protocol") == 1 else 0
    print(f"{component_id}\t{installer}\t{phase}")
PY
}

# Cursor's installer enforces its unprivileged-runtime-user boundary on
# every invocation, including this measurement call - never invoke it as
# root.
host_component_required_bytes() {
  local release_dir="$1" installer="$2" id="$3" bytes
  [[ -f "$release_dir/$installer" && ! -L "$release_dir/$installer" ]] || die "host component installer is missing: $release_dir/$installer"
  if [[ "$id" == cursor-acp ]]; then
    bytes="$(run_as_runtime /usr/bin/env "AGENT_BRIDGE_CURSOR_ACP_USER=$runtime_user" /usr/bin/bash "$release_dir/$installer" --print-required-bytes)" || die "host component byte preflight failed: $release_dir/$installer"
  else
    bytes="$(/usr/bin/bash "$release_dir/$installer" --print-required-bytes)" || die "host component byte preflight failed: $release_dir/$installer"
  fi
  bytes="${bytes//$'\n'/}"
  [[ "$bytes" =~ ^[0-9]+$ ]] || die "host component byte preflight was not numeric: $release_dir/$installer"
  printf '%s' "$bytes"
}

# Where a component's payload actually lives on disk, for measuring an
# already-installed legacy footprint. Must track each installer's own
# managed root exactly - install-cursor-acp.sh has always installed beneath
# the runtime user's home (~/.local/share/agent-bridge/cursor-acp), never
# under the root-owned /opt tree that host_component_root_for's admission
# bucket otherwise defaults to for every other component.
legacy_host_component_installed_root() {
  local id="$1"
  if [[ "$id" == cursor-acp ]]; then
    printf '%s/.local/share/agent-bridge/cursor-acp' "$(resolve_runtime_home)"
  elif [[ "$id" == agy-acp ]]; then
    agy_component_root
  else
    printf '%s/%s' "$ROLLOUT_HOST_COMPONENT_ROOT" "$id"
  fi
}

# A legacy (pre-phase-protocol) previous release must never be invoked with
# invented prepare/commit semantics. Its rollback allocation is instead
# conservatively bounded from the bytes it already occupies on its actual
# installed root - the same footprint a from-scratch reinstall would need
# to stage alongside, scaled by the same safety factor the phased
# installers apply to a remote archive's Content-Length. When nothing is
# installed yet there is nothing safe to bound, so admission must refuse
# rather than guess.
legacy_host_component_reserve_bytes() {
  local id="$1" root
  root="$(legacy_host_component_installed_root "$id")" || exit 1
  # A legacy component that has never created its managed root has no
  # rollback footprint to reserve. This is distinct from an unsafe or
  # uninspectable root: a dangling symlink still fails closed below.
  if [[ ! -e "$root" && ! -L "$root" ]]; then
    printf '0'
    return 0
  fi
  local safety_factor="${AGENT_BRIDGE_ROLLOUT_LEGACY_HOST_COMPONENT_SAFETY_FACTOR:-4}"
  [[ "$safety_factor" =~ ^[0-9]+$ ]] || die "legacy host component safety factor is not numeric"
  /usr/bin/python3 - "$root" "$safety_factor" <<'PY'
import os, stat, sys
root, factor = sys.argv[1], int(sys.argv[2])
if not os.path.isdir(root) or os.path.islink(root):
    print("unbounded")
    raise SystemExit(0)
total = 0
for current, _dirs, files in os.walk(root, followlinks=False):
    for name in files:
        path = os.path.join(current, name)
        try:
            info = os.lstat(path)
        except OSError:
            print("unbounded")
            raise SystemExit(0)
        if not stat.S_ISREG(info.st_mode):
            continue
        total += info.st_size
print(total * factor)
PY
}

# Prints "<destination-path>\t<bytes>\t<category>" lines for one release's
# declared host components. Legacy (non-phased) entries are tolerated only
# for the previous release and are never executed with phase semantics.
# A process-substitution consumer (`< <(cmd)`) runs `cmd` in its own
# unmonitored subshell - a `die` inside it would only exit that subshell,
# silently truncating the loop instead of aborting the rollout. Every call
# here that can fail closed is therefore captured into a variable first and
# explicitly checked, then read back via a here-string (no extra subshell).
host_component_requirement_lines() {
  local release_dir="$1" label="$2" id installer phase_protocol dest bytes parsed
  parsed="$(parse_release_host_components "$release_dir")" || die "release host component manifest is malformed: $release_dir"
  [[ -n "$parsed" ]] || return 0
  while IFS=$'\t' read -r id installer phase_protocol; do
    [[ -n "$id" ]] || continue
    dest="$(host_component_root_for "$id")" || exit 1
    if (( phase_protocol == 1 )); then
      bytes="$(host_component_required_bytes "$release_dir" "$installer" "$id")" || exit 1
    else
      [[ "$label" == previous ]] || die "release does not declare phased host-component preparation support: $id"
      bytes="$(legacy_host_component_reserve_bytes "$id")" || exit 1
      [[ "$bytes" != unbounded ]] || die "cannot conservatively bound legacy host component rollback allocation for $id; refusing before containment"
    fi
    printf '%s\t%s\t%s\n' "$dest" "$bytes" "host_component_${label}_${id}"
  done <<< "$parsed"
}

# Aggregate requirement lines covering every host component this rollout
# transaction can still touch (target preparation plus previous-release
# rollback), or the raw test override that bypasses invoking real
# installers.
host_component_disk_requirement_lines() {
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES:-}" ]]; then
    [[ "${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES}" =~ ^[0-9]+$ ]] || die "host component byte hook is not numeric"
    (( AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES == 0 )) && return 0
    # IFS=$'\t' read (the only consumer of these lines) treats tab as IFS
    # whitespace and strips a leading empty field, so the destination must
    # never be empty - release_root is unset outside release mode.
    printf '%s\t%s\t%s\n' "${release_root:-.}" "${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES}" host_component
    return 0
  fi
  (( release_mode == 1 )) || return 0
  [[ "$previous_pointer_target" =~ ^[0-9a-f]{40}$ ]] || die "previous release pointer target is unavailable for host-component admission"
  host_component_requirement_lines "$project_dir" target
  host_component_requirement_lines "$release_root/$previous_pointer_target" previous
}

# True only when every component the previous release declares already
# understands prepare/commit - the sole condition under which it is safe
# to invoke its installer with phase semantics at all.
previous_release_host_components_are_phased() {
  local id installer phase_protocol parsed
  parsed="$(parse_release_host_components "$release_root/$previous_pointer_target")" \
    || die "previous release host component manifest is malformed: $release_root/$previous_pointer_target"
  [[ -n "$parsed" ]] || return 0
  while IFS=$'\t' read -r id installer phase_protocol; do
    [[ -n "$id" ]] || continue
    (( phase_protocol == 1 )) || return 1
  done <<< "$parsed"
  return 0
}

# Shared by admit_host_preparation and admit_rollout_disk (dynamic bash
# scoping makes each caller's own `local -A device_*` arrays visible here).
add_disk_requirement() {
  local path="$1" bytes="$2" category="$3" device
  [[ "$bytes" =~ ^[0-9]+$ ]] || die "disk admission requirement is not numeric: $category"
  (( bytes == 0 )) && return 0
  device="$(filesystem_identity "$path")"
  device_required[$device]=$(( ${device_required[$device]:-0} + bytes ))
  [[ -n "${device_path[$device]:-}" ]] || device_path[$device]="$path"
  device_categories[$device]="${device_categories[$device]:-}${device_categories[$device]:+,}$category=$bytes"
}

filesystem_identity() {
  local path="$1" probe="$1"
  while [[ ! -e "$probe" && ! -L "$probe" ]]; do
    probe="$(/usr/bin/dirname -- "$probe")"
    [[ "$probe" != "/" ]] || break
  done
  [[ -d "$probe" && ! -L "$probe" ]] || die "disk admission cannot identify destination filesystem: $path"
  /usr/bin/stat -c %d -- "$probe" || die "disk admission cannot identify destination filesystem: $path"
}

measure_available_bytes() {
  local path="$1"
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES_COMMAND:-}" ]]; then
    local command_bytes
    command_bytes="$("${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES_COMMAND}" "$path")" || die "available byte command failed"
    command_bytes="${command_bytes//$'\n'/}"
    [[ "$command_bytes" =~ ^[0-9]+$ ]] || die "available byte command did not return an integer"
    printf '%s' "$command_bytes"
    return 0
  fi
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES:-}" ]]; then
    [[ "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES}" =~ ^[0-9]+$ ]] || die "available byte hook is not numeric"
    printf '%s' "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES}"
    return 0
  fi
  local probe="$path"
  while [[ ! -e "$probe" && ! -L "$probe" ]]; do probe="$(/usr/bin/dirname -- "$probe")"; done
  local available
  available="$(/usr/bin/df -B1 --output=avail -- "$probe" | /usr/bin/tail -n 1 | /usr/bin/tr -d '[:space:]')" || die "unable to measure available disk"
  [[ "$available" =~ ^[0-9]+$ ]] || die "unable to measure available disk"
  printf '%s' "$available"
}

admit_rollout_disk() {
  local database backup_bytes=0 slack_bytes=0 main_bytes wal_bytes migration_bytes migration_class
  local evidence_bytes="$ROLLOUT_EVIDENCE_BUDGET_BYTES"
  local reserve_bytes="$ROLLOUT_SAFETY_RESERVE_BYTES"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES:-}" ]] && reserve_bytes="${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES}"
  [[ "$reserve_bytes" =~ ^[0-9]+$ && "$evidence_bytes" =~ ^[0-9]+$ ]] || die "disk admission budget is not numeric"
  local post_checkpoint relocation_bytes=0
  local -A device_required=() device_available=() device_path=() device_categories=()
  disk_shortfall_device=""
  disk_shortfall_bytes=0
  disk_shortfall_available=0
  local insufficient_devices=0
  for database in "${databases[@]}"; do
    main_bytes="$(regular_file_bytes "$database")"
    wal_bytes="$(regular_file_bytes "${database}-wal")"
    regular_file_bytes "${database}-shm" >/dev/null
    # Checkpoint can grow the main file by the WAL before the WAL is removed.
    # The backup and the restore temporary are both that post-checkpoint size.
    post_checkpoint=$((main_bytes + wal_bytes))
    backup_bytes=$((backup_bytes + post_checkpoint))
    slack_bytes=$((slack_bytes + wal_bytes))
    migration_class="${migration_growth_by_database[$database]:-}"
    case "$migration_class" in
      copy) migration_bytes="$post_checkpoint" ;;
      none) migration_bytes=0 ;;
      *) die "migration growth contract is missing for $database" ;;
    esac
    add_disk_requirement "$(/usr/bin/dirname -- "$database")" "$wal_bytes" checkpoint_slack
    add_disk_requirement "$(/usr/bin/dirname -- "$database")" "$migration_bytes" migration_growth
    add_disk_requirement "$(/usr/bin/dirname -- "$database")" "$post_checkpoint" restore_scratch
    add_disk_requirement "$backup_dir" "$post_checkpoint" database_backup
  done
  local restore_bytes="$backup_bytes"
  if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
    relocation_bytes="$(regular_file_bytes "$health_relocation_source")"
    add_disk_requirement "$(/usr/bin/dirname -- "$health_relocation_target")" "$relocation_bytes" health_relocation
  fi
  add_disk_requirement "$log_dir" "$evidence_bytes" evidence
  # Contained publication writes only bounded temporary unit/pointer/receipt
  # files. Charge their actual destination filesystems explicitly.
  add_disk_requirement "$systemd_dir" "$ROLLOUT_SYSTEM_CONFIG_BUDGET_BYTES" system_config
  if (( release_mode == 1 )); then
    add_disk_requirement "$release_root" "$ROLLOUT_RELEASE_COMMIT_BUDGET_BYTES" release_commit
  fi
  # Host components are charged to their own real destination filesystem
  # (Cursor to the runtime user's home, everything else to the managed
  # /opt root) rather than a single assumed release-filesystem estimate.
  local host_dest host_bytes host_category host_lines
  host_lines="$(host_component_disk_requirement_lines)" || die "host component disk requirement enumeration failed"
  while IFS=$'\t' read -r host_dest host_bytes host_category; do
    [[ -n "$host_dest" ]] || continue
    add_disk_requirement "$host_dest" "$host_bytes" "$host_category"
  done <<< "$host_lines"
  local device available required
  for device in "${!device_required[@]}"; do
    required=$(( device_required[$device] + reserve_bytes ))
    available="$(measure_available_bytes "${device_path[$device]}")" || die "unable to measure available disk"
    [[ "$available" =~ ^[0-9]+$ ]] || die "unable to measure available disk"
    device_available[$device]="$available"
    echo "disk admission device=$device path=${device_path[$device]} available=$available required=$required reserve=$reserve_bytes categories=${device_categories[$device]}"
    if (( available < required )); then
      echo "disk admission shortfall on device=$device: available=$available required=$required" >&2
      insufficient_devices=$((insufficient_devices + 1))
      disk_shortfall_device="$device"
      disk_shortfall_bytes=$((required - available))
      disk_shortfall_available="$available"
    fi
  done
  if (( insufficient_devices > 0 )); then
    (( insufficient_devices == 1 )) || disk_shortfall_device=""
    return 1
  fi
  record_phase DISK_ADMITTED || die "disk admission evidence could not be recorded"
}

admit_host_preparation() {
  (( release_mode == 1 )) || return 0
  local reserve_bytes="$ROLLOUT_SAFETY_RESERVE_BYTES"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES:-}" ]] && reserve_bytes="${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES}"
  [[ "$reserve_bytes" =~ ^[0-9]+$ ]] || die "disk admission budget is not numeric"
  local -A device_required=() device_available=() device_path=() device_categories=()
  local host_dest host_bytes host_category host_lines
  host_lines="$(host_component_disk_requirement_lines)" || die "host component disk requirement enumeration failed"
  while IFS=$'\t' read -r host_dest host_bytes host_category; do
    [[ -n "$host_dest" ]] || continue
    add_disk_requirement "$host_dest" "$host_bytes" "$host_category"
  done <<< "$host_lines"
  local device available required
  for device in "${!device_required[@]}"; do
    required=$(( device_required[$device] + reserve_bytes ))
    available="$(measure_available_bytes "${device_path[$device]}")"
    device_available[$device]="$available"
    echo "host preparation admission device=$device path=${device_path[$device]} available=$available required=$required reserve=$reserve_bytes categories=${device_categories[$device]}"
    (( available >= required )) || die "insufficient disk for host-component preparation on device=$device: available=$available required=$required"
  done
  record_phase HOST_PREPARATION_ADMITTED
}

# Only existing freelist pages on the refused device justify an offline VACUUM.
# The candidate inventory is pinned by the already-validated DB preflight.
select_disk_rescue_compaction() {
  [[ -n "$disk_shortfall_device" && "$disk_shortfall_bytes" =~ ^[1-9][0-9]*$ ]] || return 1
  local reserve_bytes="$ROLLOUT_SAFETY_RESERVE_BYTES"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES:-}" ]] && reserve_bytes="$AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES"
  local candidates="$artifact_dir/sqlite-compaction-candidates.txt" backup_device
  backup_device="$(filesystem_identity "$backup_dir")" || return 1
  if ! /usr/bin/python3 - "$artifact_dir/preflight-evidence.json" "$disk_shortfall_device" "$disk_shortfall_bytes" "$disk_shortfall_available" "$reserve_bytes" "$backup_device" "${databases[@]}" > "$candidates" <<'PY'
import json, os, stat, sys
try:
    evidence, device, shortfall, available, reserve, backup_device, *inventory = sys.argv[1:]
    shortfall, available, reserve = int(shortfall), int(available), int(reserve)
    rows = json.load(open(evidence, encoding="utf-8"))["databases"]
    if len(rows) != len(inventory) or {r["path"] for r in rows} != set(inventory):
        raise ValueError("database preflight inventory mismatch")
    selected = []
    recovered = 0
    peak_temp = 0
    for row in rows:
        path = row["path"]
        st = os.lstat(path)
        if not stat.S_ISREG(st.st_mode) or str(st.st_dev) != device:
            continue
        info = row.get("sqliteStorage") or {}
        page, pages, free, size = (info[k] for k in ("pageSize", "pageCount", "freePages", "fileBytes"))
        if not all(type(x) is int and x >= 0 for x in (page, pages, free, size)) or page == 0 or free > pages or size != st.st_size:
            raise ValueError("invalid SQLite storage evidence")
        reclaim = page * free
        if reclaim < 64 * 1024 * 1024 or free * 5 < pages:
            continue
        wal = path + "-wal"
        if os.path.islink(wal):
            raise ValueError("unsafe SQLite WAL sidecar")
        wal_bytes = os.lstat(wal).st_size if os.path.isfile(wal) else 0
        compact_bytes = max(page, size - reclaim + wal_bytes)
        peak_temp = max(peak_temp, 2 * compact_bytes + wal_bytes)
        # Restore scratch is on the DB device. Backup savings apply only
        # when the backup directory shares that same filesystem.
        recovered += (2 if backup_device == device else 1) * (reclaim * 9 // 10)
        selected.append(path)
    if not selected or recovered < shortfall or available < reserve + peak_temp:
        raise ValueError("insufficient reclaimable pages or VACUUM temporary headroom")
    print("\n".join(selected))
except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
    print(f"disk compaction not admitted: {error}", file=sys.stderr)
    sys.exit(1)
PY
  then
    /usr/bin/rm -f -- "$candidates"
    return 1
  fi
  mapfile -t compaction_databases < "$candidates"
  (( ${#compaction_databases[@]} > 0 )) || return 1
  compaction_db_args=()
  local database unit
  for database in "${compaction_databases[@]}"; do
    compaction_db_args+=(--db "$database")
    for unit in "${!unit_databases[@]}"; do
      if [[ "${unit_databases[$unit]}" == "$database" ]]; then
        compaction_db_args+=(--resolving-unit "$database=$unit" --database-role "$database=${unit_roles[$unit]}")
      fi
    done
    for unit in "${!unit_autonomy_databases[@]}"; do
      if [[ "${unit_autonomy_databases[$unit]}" == "$database" ]]; then
        compaction_db_args+=(--resolving-unit "$database=$unit" --database-role "$database=interactive")
      fi
    done
  done
  echo "disk compaction admitted database_count=${#compaction_databases[@]} deficit=$disk_shortfall_bytes"
}

# Service-unit containment does not prove exclusive SQLite access: a live outward
# ACP process can sit outside the stopped bot cgroup and keep writing. A release
# interrupts in-process Runs, so after the units stop every process still holding
# a managed database (or its WAL/SHM) open is terminated if it belongs to the
# database owner, and containment is proven only when no holder remains. A
# holder that cannot be terminated, belongs to another account, or reappears
# fails closed before any checkpoint, backup, migration or restore. Any
# same-owner process holding the database (including an operator's sqlite3
# shell) is terminated: exclusive access is the point of the boundary.
sqlite_fence_record=""
sqlite_fence_active=0
contain_sqlite_writers() {
  local evidence="$artifact_dir/${1%.json}-sqlite-writers.json" verify_only="${2:-0}"
  (( verify_only == 1 )) || sqlite_fence_active=1
  /usr/bin/python3 - "$$" "$evidence" "$sqlite_fence_record" "$verify_only" "${databases[@]}" <<'PY'
import json, os, signal, sys, time
self_pid, evidence_path, fence_record, verify_only, dbs = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4] == "1", sys.argv[5:]
targets = {}
for db in dbs:
    real = os.path.realpath(db)
    owner = os.stat(real).st_uid if os.path.exists(real) else None
    for suffix in ("", "-wal", "-shm"):
        targets[real + suffix] = owner
# Fence first, scan second. A point-in-time holder scan cannot exclude a process
# that opens the database afterwards, so every managed file is set to mode 000
# before any scan: nothing but the owner-run rollout database tool (which lifts
# and restores the fence per invocation) or root can open it from here on. The
# original modes are recorded once; the scan below then only has to deal with
# handles that were already open.
try:
    with open(fence_record) as handle:
        recorded = json.load(handle)
except FileNotFoundError:
    recorded = {}
for path in targets:
    try:
        mode = os.lstat(path).st_mode & 0o777
    except FileNotFoundError:
        continue
    if mode and path not in recorded:
        recorded[path] = mode
    os.chmod(path, 0)
with open(fence_record, "w") as handle:
    json.dump(recorded, handle)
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
def finish(code):
    with open(evidence_path, "w") as handle:
        json.dump(evidence, handle)
    sys.exit(code)
if verify_only:
    # Re-check after a database tool lifted the fence for its own run: any
    # holder now opened the database inside that window, so offline work is
    # no longer exclusive. Never signal here; the failure path re-contains.
    found, unreadable = holders()
    if unreadable or found:
        evidence["result"] = "late_writer"; evidence["pids"] = sorted(found); finish(1)
    finish(0)
for attempt in range(3):
    found, unreadable = holders()
    if unreadable:
        evidence["result"] = "unreadable_process_table"; finish(1)
    if not found:
        finish(0)
    for pid, (owner, link, caller) in found.items():
        if caller:
            evidence["result"] = "caller_database_handle"; evidence["pid"] = pid; finish(1)
    for pid, (owner, link, caller) in found.items():
        try:
            uid = os.stat(f"/proc/{pid}").st_uid
        except OSError:
            continue
        if owner is None or uid != owner:
            evidence["result"] = "foreign_writer"; evidence["pid"] = pid; finish(1)
        if not any(item["pid"] == pid for item in evidence["terminated"]):
            evidence["terminated"].append({"pid": pid, "file": link})
        try: os.kill(pid, signal.SIGTERM)
        except OSError: pass
    deadline = time.time() + 3
    while time.time() < deadline and holders()[0]:
        time.sleep(0.2)
    found, unreadable = holders()
    if unreadable:
        evidence["result"] = "unreadable_process_table"; finish(1)
    for pid, (owner, link, caller) in found.items():
        if caller:
            evidence["result"] = "caller_database_handle"; evidence["pid"] = pid; finish(1)
        try:
            uid = os.stat(f"/proc/{pid}").st_uid
        except OSError:
            continue
        if owner is None or uid != owner:
            evidence["result"] = "foreign_writer"; evidence["pid"] = pid; finish(1)
        try: os.kill(pid, signal.SIGKILL)
        except OSError: pass
    time.sleep(0.3)
found, _ = holders()
evidence["result"] = "uncontained_writer"
evidence["pids"] = sorted(found)
finish(1)
PY
  local status=$?
  [[ -f "$evidence" ]] && /usr/bin/sha256sum "$evidence" > "${evidence%.json}.sha256"
  return "$status"
}

# Lifts the offline-exclusion fence set by contain_sqlite_writers; only called
# immediately before services are allowed to start again. Restored database
# files already carry their original mode, which this rewrites unchanged.
unfence_sqlite_files() {
  sqlite_fence_active=0
  [[ -f "$sqlite_fence_record" ]] || return 0
  /usr/bin/python3 - "$sqlite_fence_record" <<'PY' || return 1
import json, os, sys
recorded = json.load(open(sys.argv[1]))
for path, mode in recorded.items():
    if os.path.lexists(path):
        os.chmod(path, mode)
    # Sidecars created while fenced (e.g. by a migration) take the main file's mode.
    base = path.removesuffix("-wal").removesuffix("-shm")
    for suffix in ("-wal", "-shm"):
        if path == base and os.path.lexists(base + suffix) and (os.lstat(base + suffix).st_mode & 0o777) == 0:
            os.chmod(base + suffix, mode)
PY
}

stop_and_verify_all_services() {
  local stop_ok=1 verify_ok=1 unit active_state sub_state result exec_main_code exec_main_status
  local main_pid control_pid control_group cgroup_path cgroup_file pid pair_ok value index
  local cgroup_list_file procs_content
  local -a cgroup_files=()
  local evidence_name="${1:-containment-evidence.json}" evidence_file="$artifact_dir/${1:-containment-evidence.json}" first_unit=1
  local -a remaining_pids=()
  local -a containment_units=("${units[@]}")
  # A legacy bot's outward worker is an auxiliary dependency, not a second DB
  # or rollout inventory entry. Verify its full cgroup is contained with the
  # parent before taking the existing SQLite backup.
  if [[ -n "${selected_units[agent-bridge-bot.service]:-}" &&
        -z "${selected_units[agent-bridge-outward-capacity.service]:-}" ]]; then
    local auxiliary="$systemd_unit_dir/agent-bridge-outward-capacity.service"
    if [[ -e "$auxiliary" || -L "$auxiliary" ]]; then
      [[ -f "$auxiliary" && ! -L "$auxiliary" ]] ||
        die "legacy outward capacity unit is unsafe"
      /usr/bin/grep -Fxq '# Managed by Agent Bridge outward-capacity host component' "$auxiliary" ||
        die "legacy outward capacity unit has an unknown owner"
      containment_units+=("agent-bridge-outward-capacity.service")
    fi
  fi
  if ! "$systemctl_cmd" stop "${containment_units[@]}"; then stop_ok=0; fi
  printf '{\n  "createdAt": "%s",\n  "stopCommandSucceeded": %s,\n  "units": [\n' \
    "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" "$([[ "$stop_ok" == 1 ]] && echo true || echo false)" > "$evidence_file"
  for unit in "${containment_units[@]}"; do
    if ! active_state="$("$systemctl_cmd" show "$unit" --property=ActiveState --value 2>/dev/null)" \
      || ! sub_state="$("$systemctl_cmd" show "$unit" --property=SubState --value 2>/dev/null)" \
      || ! result="$("$systemctl_cmd" show "$unit" --property=Result --value 2>/dev/null)" \
      || ! exec_main_code="$("$systemctl_cmd" show "$unit" --property=ExecMainCode --value 2>/dev/null)" \
      || ! exec_main_status="$("$systemctl_cmd" show "$unit" --property=ExecMainStatus --value 2>/dev/null)" \
      || ! main_pid="$("$systemctl_cmd" show "$unit" --property=MainPID --value 2>/dev/null)" \
      || ! control_pid="$("$systemctl_cmd" show "$unit" --property=ControlPID --value 2>/dev/null)" \
      || ! control_group="$("$systemctl_cmd" show "$unit" --property=ControlGroup --value 2>/dev/null)"; then
      verify_ok=0
      active_state=unknown; sub_state=unknown; result=unknown; exec_main_code=unknown; exec_main_status=unknown
      main_pid=unknown; control_pid=unknown; control_group=unknown
    fi
    for value in "$active_state" "$sub_state" "$result" "$exec_main_code" "$exec_main_status" "$main_pid" "$control_pid"; do
      [[ "$value" =~ ^[A-Za-z0-9_-]+$ ]] || verify_ok=0
    done
    [[ -z "$control_group" || ( "$control_group" == /* && "$control_group" != *..* && "$control_group" =~ ^/[A-Za-z0-9_@./:-]+$ ) ]] || verify_ok=0
    pair_ok=0
    [[ "$active_state" == inactive && ( "$sub_state" == dead || "$sub_state" == exited ) ]] && pair_ok=1
    [[ "$active_state" == failed && ( "$sub_state" == dead || "$sub_state" == failed ) ]] && pair_ok=1
    (( pair_ok == 1 )) || verify_ok=0
    [[ "$main_pid" == 0 && "$control_pid" == 0 ]] || verify_ok=0
    remaining_pids=()
    if [[ -n "$control_group" ]]; then
      if [[ "$control_group" != /* || "$control_group" == *..* ]]; then
        verify_ok=0
      else
        cgroup_path="$cgroup_root$control_group"
        if [[ ! -d "$cgroup_path" || -L "$cgroup_path" ]]; then
          verify_ok=0
        else
          cgroup_list_file="$(/usr/bin/mktemp)"
          cgroup_files=()
          if ! /usr/bin/find "$cgroup_path" -type f -name cgroup.procs -print0 > "$cgroup_list_file" 2>/dev/null; then
            verify_ok=0
          else
            mapfile -d '' -t cgroup_files < "$cgroup_list_file"
            for cgroup_file in "${cgroup_files[@]}"; do
              [[ -z "$cgroup_file" ]] && continue
              if ! procs_content="$(< "$cgroup_file")" 2>/dev/null; then
                verify_ok=0
                continue
              fi
              while IFS= read -r pid || [[ -n "$pid" ]]; do
                [[ -z "$pid" ]] && continue
                if [[ "$pid" =~ ^[1-9][0-9]*$ ]]; then remaining_pids+=("$pid"); else verify_ok=0; fi
              done <<< "$procs_content"
            done
          fi
          /usr/bin/rm -f -- "$cgroup_list_file"
        fi
      fi
    fi
    (( ${#remaining_pids[@]} == 0 )) || verify_ok=0
    (( first_unit == 1 )) || printf ',\n' >> "$evidence_file"
    first_unit=0
    printf '    {"unit":"%s","ActiveState":"%s","SubState":"%s","Result":"%s","ExecMainCode":"%s","ExecMainStatus":"%s","MainPID":%s,"ControlPID":%s,"ControlGroup":"%s","remainingCgroupPids":[' \
      "$unit" "$active_state" "$sub_state" "$result" "$exec_main_code" "$exec_main_status" \
      "$([[ "$main_pid" =~ ^[0-9]+$ ]] && echo "$main_pid" || echo -1)" \
      "$([[ "$control_pid" =~ ^[0-9]+$ ]] && echo "$control_pid" || echo -1)" "$control_group" >> "$evidence_file"
    for index in "${!remaining_pids[@]}"; do
      (( index == 0 )) || printf ',' >> "$evidence_file"
      printf '%s' "${remaining_pids[$index]}" >> "$evidence_file"
    done
    printf ']}' >> "$evidence_file"
  done
  printf '\n  ]\n}\n' >> "$evidence_file"
  contain_sqlite_writers "$evidence_name" || { echo "SQLite writers could not be contained" >&2; verify_ok=0; }
  if ! /usr/bin/sha256sum "$evidence_file" > "$artifact_dir/${evidence_name%.json}.sha256"; then
    verify_ok=0
  fi
  if (( verify_ok == 0 )); then
    echo "CONTAINMENT INCOMPLETE: stop_ok=$stop_ok verify_ok=$verify_ok" >&2
    return 1
  fi
  (( stop_ok == 1 )) || echo "systemctl stop returned nonzero; containment independently verified" >&2
  echo "all selected services verified stopped"
}

recontain_after_recovery_failure() {
  containment_verified=0
  if stop_and_verify_all_services rollback-containment-evidence.json; then
    containment_verified=1
  else
    echo "recovery containment could not be re-proven; services remain in an uncertain state" >&2
  fi
  return 1
}

record_recovery_phase() {
  local phase_name="$1"
  if ! record_phase "$phase_name"; then
    echo "failed to durably record recovery phase=$phase_name" >&2
    recontain_after_recovery_failure
    return 1
  fi
}

validate_sqlite_sidecars() {
  local database sidecar
  for database in "${databases[@]}"; do
    for sidecar in "${database}-wal" "${database}-shm"; do
      if [[ -e "$sidecar" || -L "$sidecar" ]]; then
        [[ -f "$sidecar" && ! -L "$sidecar" ]] || die "SQLite sidecar is not a regular non-symlink file: $sidecar"
      fi
    done
  done
}

clear_stale_sqlite_sidecars() {
  local database wal_size
  validate_sqlite_sidecars
  for database in "${databases[@]}"; do
    if [[ -e "${database}-wal" ]]; then
      wal_size="$(/usr/bin/stat -c %s "${database}-wal")"
      [[ "$wal_size" =~ ^[0-9]+$ ]] || die "unable to determine SQLite WAL size: ${database}-wal"
      (( wal_size == 0 )) || die "database has a non-empty WAL after offline checkpoint: $database"
    fi
    if [[ -e "${database}-wal" || -e "${database}-shm" ]]; then
      echo "clear-stale-sidecars database=$database"
      /usr/bin/rm -f -- "${database}-wal" "${database}-shm"
      [[ ! -e "${database}-wal" && ! -L "${database}-wal" && ! -e "${database}-shm" && ! -L "${database}-shm" ]] || die "failed to clear stale SQLite sidecars: $database"
    fi
  done
}

# Removes the sentinel only when sentinel_removable=1 was explicitly set —
# never inferred from $? (the script's own exit status stays nonzero on
# every failure path, including a cleanly auto-restored one, so exit code
# alone can never signal "safe to retry"). Fail-closed: this only reports
# success once it has positively re-verified that the sentinel still is the
# exact one this invocation created (matched by device:inode, captured in
# $sentinel_identity right after creation) and that it is genuinely gone
# afterward. A sentinel that is missing, symlinked, non-regular, or no
# longer matches that identity is never silently treated as "already fine"
# — each of those is its own cleanup failure requiring manual review, not a
# no-op.
remove_sentinel_if_removable() {
  (( sentinel_removable == 1 )) || return 0
  if [[ -z "${sentinel_identity:-}" ]]; then
    echo "SENTINEL CLEANUP FAILED: no sentinel identity recorded for this invocation — manual review required" >&2
    return 1
  fi
  if [[ ! -e "$sentinel_path" && ! -L "$sentinel_path" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel unexpectedly missing before this invocation could remove it: $sentinel_path — manual review required" >&2
    return 1
  fi
  if [[ -L "$sentinel_path" || ! -f "$sentinel_path" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel changed shape (symlink or non-regular) before removal, refusing to touch it: $sentinel_path — manual review required" >&2
    return 1
  fi
  local current_identity
  current_identity="$(/usr/bin/stat -c '%d:%i' "$sentinel_path" 2>/dev/null || true)"
  if [[ "$current_identity" != "$sentinel_identity" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel at $sentinel_path is no longer the one this invocation created (identity mismatch) — manual review required" >&2
    return 1
  fi
  if ! /usr/bin/rm -f -- "$sentinel_path"; then
    echo "SENTINEL CLEANUP FAILED: rm failed for $sentinel_path — manual review required" >&2
    return 1
  fi
  if [[ -e "$sentinel_path" || -L "$sentinel_path" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel still present after removal attempt: $sentinel_path — manual review required" >&2
    return 1
  fi
  echo "rollout sentinel removed: $sentinel_path"
  return 0
}

# The ordinary protected rollout reuses OSS's existing all-role atomic idle
# fence. Its acquisition receipt is held by this still-live shell PID; the
# separate TSX CLI must never become the durable owner.
release_rollout_idle_fence() {
  case "$idle_fence_state" in
    none) return 0 ;;
    acquired) ;;
    *)
      echo "protected idle fence ownership unverified; retain rollout sentinel for trusted recovery" >&2
      return 1
      ;;
  esac
  local outcome
  if ! outcome="$(run_as_runtime "$node_bin" "$project_dir/node_modules/tsx/dist/cli.mjs" "$project_dir/scripts/idle-maintenance.ts" release "${idle_release_args[@]}")"; then
    echo "protected idle fence release failed; retain rollout sentinel for trusted recovery" >&2
    return 1
  fi
  if [[ "$outcome" != '{"released":true}' ]]; then
    echo "protected idle fence release was not verified; retain rollout sentinel for trusted recovery" >&2
    return 1
  fi
  idle_fence_state=none
  return 0
}

on_exit() {
  status=$?
  set +e
  if ! rollback_cleanup_timer; then
    status=1
    echo "rollback cleanup timer failed; manual review required" >&2
  fi
  if (( status == 0 && completed == 1 )); then
    # Do not call the normal failure path after an already-accepted release:
    # it would stop healthy services. Keep the sentinel if the fence cannot
    # be released by its exact tokens.
    if ! release_rollout_idle_fence; then
      echo "release accepted but idle fence release requires operator recovery" >&2
      exit 1
    fi
    sentinel_removable=1
    if remove_sentinel_if_removable; then
      return 0
    fi
    echo "rollout completed successfully but automatic sentinel cleanup failed; manual review required before the next rollout" >&2
    exit 1
  fi
  if (( release_accepted == 1 && completed == 0 )); then
    # A failed exact-token release is not a health-unit retirement failure.
    # Never retry a potentially partial multi-role release or remove its sentinel.
    if [[ "$idle_fence_state" != none ]]; then
      echo "STATE: ACCEPTED_IDLE_FENCE_RELEASE_FAILED — healthy release accepted, fence release unverified; sentinel retained for trusted recovery" >&2
      exit 1
    fi
    # The release itself already activated, started, and passed acceptance,
    # and the only step that can still fail before `completed=1` is the
    # trailing, unrelated health-unit retirement — containing/stopping the
    # already-healthy new release for it would be strictly worse than
    # leaving it running and flagging the orphaned-unit cleanup for manual
    # follow-up. Once `completed=1` is set, a later failure (e.g. writing
    # the completion ledger/result files) is a distinct problem and must
    # not be mislabeled as this one or allowed to clear the sentinel.
    echo "STATE: ACCEPTED_HEALTH_RETIREMENT_FAILED — release $expected_commit is running and accepted; retired health-unit cleanup failed and needs manual follow-up" >&2
    if ! release_rollout_idle_fence; then
      echo "idle fence release requires operator recovery; sentinel retained" >&2
      exit 1
    fi
    sentinel_removable=1
    if ! remove_sentinel_if_removable; then
      echo "automatic sentinel cleanup also failed; manual review required in addition to the failure above" >&2
    fi
    exit 1
  fi
  echo "rollout failed status=$status start_attempted=$start_attempted services_started=$services_started; containing services"
  containment_verified=0
  sentinel_removable=0
  if (( stop_attempted == 0 )); then
    # Pure precondition failure — services were never touched, containment
    # was never even attempted. A bare re-invocation behaves identically to
    # the first attempt. Mark this invocation's own ledger terminal so later
    # retention can prune the refused attempt's evidence.
    sentinel_removable=1
    if ! release_rollout_idle_fence; then
      sentinel_removable=0
      status=1
    fi
    if (( phase_ledger_created == 1 )) && ! record_phase PRECONDITION_FAILED; then
      status=1
      echo "refused rollout evidence could not be marked terminal: $phase_ledger" >&2
    fi
  else
    if stop_and_verify_all_services; then
      containment_verified=1
    else
      status=1
      echo "STATE: containment could not be re-proven — rollback skipped, stopped state is genuinely uncertain; sentinel retained" >&2
    fi
    if (( containment_verified == 1 )); then
      if (( start_attempted == 1 )); then
        # Services were already started against the new schema before
        # failing — an automatic DB rollback here could race live writes,
        # so this always requires operator judgment, never an automatic
        # retry. Migrated databases and evidence are preserved as-is.
        echo "STATE: STOPPED_PRESERVED — services stopped after a post-start failure; database is on the NEW schema; no automatic restore attempted; sentinel retained, operator review required" >&2
      elif (( backup_completed == 1 )); then
        # backup_completed is only set after backup_databases() returns
        # successfully for the *whole* cohort — unlike a bare manifest
        # existence/non-empty check, which would already be true the
        # instant the header row is written, before any actual database has
        # been copied. Without this distinction, a failure partway through
        # backup_databases() itself would be misrouted into attempting
        # (and correctly failing) a restore of zero actually-backed-up
        # databases, mislabeling a STOPPED_UNCHANGED state as
        # RESTORE_INCOMPLETE — same sentinel outcome (retained) either way,
        # but the wrong operator-facing recovery instructions.
        if restore_backups; then
          # restore_backups() only returns success once every database's
          # SHA-256 has been independently re-verified against the backup
          # manifest — "restored" and "verified" are the same check here,
          # not two separate steps that could disagree.
          if ! record_phase DATABASES_RESTORED; then
            status=1
            echo "STATE: RESTORE_INCOMPLETE — database restoration completed but its durable recovery phase could not be recorded; manual review required; sentinel retained" >&2
          elif (( release_mode == 1 )) && ! restore_previous_release_and_start; then
            status=1
            echo "STATE: RESTORE_INCOMPLETE — databases restored but previous release pointer/service recovery failed; manual review required; sentinel retained" >&2
          elif ! record_phase FAILED_RESTORED; then
            status=1
            recovery_running=0
            recontain_after_recovery_failure
            echo "STATE: RESTORE_INCOMPLETE — previous release recovery completed but its terminal phase could not be recorded; manual review required; sentinel retained" >&2
          else
            echo "STATE: FAILED_RESTORED — cohort restored and verified; previous release restored and healthy; sentinel will be removed, but this is 'safe to hand to the documented recovery flow,' not 'safe to bare-retry'" >&2
            sentinel_removable=1
          fi
        else
          status=1
          echo "STATE: RESTORE_INCOMPLETE — automatic restore failed or could not be fully verified for every database; manual restoration required; sentinel retained" >&2
        fi
      else
        # No database migration has run. A checkpoint may have changed the
        # SQLite file layout, but the release is still on the old schema and
        # no complete backup is trusted. Recover directly to the previous
        # release before any new service can start; partial backup artifacts
        # are never used as a restore source.
        if (( release_mode == 1 )) && restore_previous_release_and_start && record_phase PRE_BACKUP_RECOVERED; then
          echo "STATE: PRE_BACKUP_RECOVERED — existing database records retained (file layout may be compacted); previous release restored and healthy; partial backup artifacts under $backup_set are not trusted" >&2
          sentinel_removable=1
        else
          status=1
          echo "STATE: PRE_BACKUP_RECOVERY_INCOMPLETE — no complete verified cohort backup exists; previous release recovery failed; sentinel retained for manual review" >&2
        fi
      fi
    fi
  fi
  # The fence spans the whole offline window including rollback; release it
  # last so a stopped, uncertain host stays operable for the operator.
  if ! unfence_sqlite_files; then
    echo "SQLite fence could not be released; database files remain at mode 000: $sqlite_fence_record" >&2
    status=1
  fi
  if (( containment_verified == 1 && recovery_running == 0 )); then
    echo "services remain stopped; operator review required"
  elif (( recovery_running == 1 )); then
    echo "previous release services running and recovery health verified"
  fi
  # Release after a proven healthy rollback, never after unproven containment.
  # Keep both the fence and the sentinel on an ambiguous stop/restore.
  if (( sentinel_removable == 1 )) && ! release_rollout_idle_fence; then
    sentinel_removable=0
    status=1
  fi
  if ! remove_sentinel_if_removable; then
    echo "automatic sentinel cleanup also failed; manual review required in addition to the failure above" >&2
    status=1
  fi
  # Only a proven pre-stop refusal with completed cleanup is retryable.
  # Emit the legacy-readable marker last, never on a cleanup/rollback failure.
  if (( status == 75 && stop_attempted == 0 && sentinel_removable == 1 )) && [[ -n "$rollout_deferral" ]]; then
    echo "rollout-agent-bridge: $rollout_deferral" >&2
  fi
  exit "${status:-1}"
}

# The cleanup trap must be active before the sentinel is ever published, and
# before every later fallible setup operation — otherwise a failure in that
# gap (the artifact_dir collision check right below is the exact case that
# motivated this) would leave behind a sentinel this invocation created
# without on_exit() ever running to auto-remove it via the pure-precondition-
# failure path.
/usr/bin/mkdir -p "$(/usr/bin/dirname "$lock_file")"
exec 9>"$lock_file"
/usr/bin/flock --exclusive --nonblock 9 || die "another rollout is already active"

timestamp="$(/usr/bin/date -u +%Y%m%dT%H%M%SZ)"
if (( test_mode == 1 )) && [[ -n "${AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP:-}" ]]; then
  timestamp="$AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP"
fi
artifact_dir="$log_dir/$timestamp-$expected_commit"
manifest="$artifact_dir/backup-manifest.tsv"
backup_set="$backup_dir/$timestamp-$expected_commit"
sentinel_path="$log_dir/.rollout-in-progress"
phase_ledger="$artifact_dir/phase-ledger.log"
sqlite_fence_record="$artifact_dir/sqlite-fence-modes.json"

start_attempted=0
services_started=0
recovery_running=0
stop_attempted=0
phase_ledger_created=0
backup_completed=0
pointer_switched=0
completed=0
release_accepted=0
sentinel_removable=0
sentinel_identity=""
previous_pointer_target=""
idle_fence_state=none
rollout_deferral=""
declare -a idle_release_args=()
declare -a expected_backups=()

converge_sentinel_clear_helper

trap on_exit EXIT

# Interrupted-rollout sentinel (Phase 4C.4, issue #135). Checked and, if
# absent, created here — immediately after the lock is acquired and before
# any precondition check runs, including the artifact-directory-uniqueness
# check just below — to close the check-then-act race an earlier draft had:
# a second invocation observing "no sentinel" and only acquiring the lock
# after a third invocation had already failed and left one behind. Lives
# beneath the already-validated canonical, root-owned $log_dir rather than
# a new directory.
if [[ -e "$sentinel_path" || -L "$sentinel_path" ]]; then
  # A sentinel that doesn't look exactly like the ones this helper writes is
  # never trusted or silently overwritten — that's its own containment-
  # uncertain failure, distinct from "a valid sentinel is present."
  [[ ! -L "$sentinel_path" ]] || die "existing rollout sentinel is a symlink, refusing to trust it: $sentinel_path — manual review required"
  [[ -f "$sentinel_path" ]] || die "existing rollout sentinel is not a regular file: $sentinel_path — manual review required"
  sentinel_check_owner="$(/usr/bin/stat -c %u "$sentinel_path")"
  sentinel_check_mode="$(/usr/bin/stat -c %a "$sentinel_path")"
  [[ "$sentinel_check_owner" == "$secure_owner_uid" && "$sentinel_check_mode" == "600" ]] || die "existing rollout sentinel has unsafe ownership or mode: $sentinel_path — manual review required"
  sentinel_prior_commit="$(/usr/bin/sed -n 's/^expected_commit=//p' "$sentinel_path")"
  sentinel_prior_artifact_dir="$(/usr/bin/sed -n 's/^artifact_dir=//p' "$sentinel_path")"
  die "an interrupted rollout sentinel already exists: $sentinel_path (expected_commit=${sentinel_prior_commit:-unknown} artifact_dir=${sentinel_prior_artifact_dir:-unknown}) — review that evidence; clear with: sudo $sentinel_clear_cmd --expected-commit ${sentinel_prior_commit:-unknown} --artifact-dir ${sentinel_prior_artifact_dir:-unknown} ; then re-run the same agent-bridge-deploy command"
fi
sentinel_tmp="$(/usr/bin/mktemp --tmpdir="$log_dir" .rollout-in-progress.XXXXXX)"
{
  printf 'expected_commit=%s\n' "$expected_commit"
  printf 'artifact_dir=%s\n' "$artifact_dir"
  printf 'created_at=%s\n' "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf 'hostname=%s\n' "$(/usr/bin/hostname)"
  printf 'pid=%s\n' "$$"
  printf 'phase_ledger=%s\n' "$phase_ledger"
} > "$sentinel_tmp"
/usr/bin/chmod 0600 "$sentinel_tmp"
# ln (hard link) is the atomic create-if-not-exists primitive here — it
# fails if the target already exists rather than replacing it, the same
# O_CREAT|O_EXCL semantics called for, without needing a separate syscall
# wrapper.
/usr/bin/ln -- "$sentinel_tmp" "$sentinel_path" || die "failed to atomically create rollout sentinel (unexpected concurrent writer?): $sentinel_path"
/usr/bin/rm -f -- "$sentinel_tmp"
sentinel_identity="$(/usr/bin/stat -c '%d:%i' "$sentinel_path")"

prune_rollout_retention

[[ ! -e "$artifact_dir" ]] || die "rollout artifact directory already exists: $artifact_dir"
/usr/bin/mkdir --mode=0700 -- "$artifact_dir"
/usr/bin/chmod 0700 "$artifact_dir"
/usr/bin/cp -a "$systemd_inventory_dir" "$artifact_dir/systemd-inventory"
/usr/bin/sha256sum "$artifact_dir/systemd-inventory/sha256sums" > "$artifact_dir/systemd-inventory.sha256"
touch "$phase_ledger"
chmod 0600 "$phase_ledger"
phase_ledger_created=1
record_phase PRECHECK_STARTED
converge_runtime_config_directory
log_file="$artifact_dir/rollout.log"
latest_tmp="$(/usr/bin/mktemp --tmpdir="$log_dir" .latest.XXXXXX)"
printf '%s\n' "$artifact_dir" > "$latest_tmp"
/usr/bin/chmod 0600 "$latest_tmp"
/usr/bin/mv -T -- "$latest_tmp" "$log_dir/latest"
exec > >(/usr/bin/tee -a "$log_file") 2>&1

echo "rollout start timestamp=$timestamp expected_commit=$expected_commit"
echo "units=${units[*]}"
echo "database_count=${#databases[@]}"

code_check
if (( release_mode == 1 )); then
  authorization_evidence_sha256=""
  if [[ -n "$authorization_file" ]] && [[ "$deployer_mode" != 1 ]]; then
  "$authorization_validator" --file "$authorization_file" --expected-commit "$expected_commit" "${authorization_identity_args[@]}" --output "$artifact_dir/authorization-evidence.json" || die "rollout authorization validation failed"
    hash_evidence_file "$artifact_dir/authorization-evidence.json"
    authorization_evidence_sha256="$(/usr/bin/sha256sum "$artifact_dir/authorization-evidence.json" | /usr/bin/cut -d' ' -f1)"
  fi
  previous_pointer_target="$pointer_target"
  rollout_helper_sha256="$(/usr/bin/sha256sum "$0" | /usr/bin/cut -d ' ' -f1)"
  {
    printf '{\n  "expectedCommit": "%s",\n  "previousCommit": "%s",\n  "currentPointer": "%s",\n  "releaseRoot": "%s",\n  "releaseDir": "%s",\n  "environment": "%s",\n  "artifactSha256": "%s",\n  "qualificationEvidenceFile": "%s",\n  "qualificationEvidenceSha256": "%s",\n  "rolloutHelperSha256": "%s",\n  "rolloutConfigSha256": "%s",\n  "authorizationValidatorSha256": "%s",\n  "acceptanceValidatorSha256": "%s",\n  "authorizationEvidenceSha256": "%s"\n}\n' \
      "$expected_commit" "$previous_pointer_target" "$current_pointer" "$release_root" "$release_dir" "$environment_identity" "$approved_artifact_sha256" "$qualification_evidence_file" "$approved_evidence_sha256" "$rollout_helper_sha256" "$rollout_config_sha256" "$authorization_validator_sha256" "$acceptance_validator_sha256" "$authorization_evidence_sha256"
  } > "$artifact_dir/release-evidence.json"
  /usr/bin/sha256sum "$artifact_dir/release-evidence.json" > "$artifact_dir/release-evidence.sha256"
  printf '{"activationHelperSha256":"%s"}\n' "$activation_helper_sha256" > "$artifact_dir/activation-helper-evidence.json"
  /usr/bin/sha256sum "$artifact_dir/activation-helper-evidence.json" > "$artifact_dir/activation-helper-evidence.sha256"
  printf '{"releaseStageSha256":"%s","rolloutRestoreSha256":"%s","systemdInventorySha256":"%s"}\n' "$release_stage_sha256" "$rollout_restore_sha256" "$(/usr/bin/sha256sum "$systemd_inventory_dir/sha256sums" | /usr/bin/cut -d' ' -f1)" > "$artifact_dir/trusted-helper-evidence.json"
  /usr/bin/sha256sum "$artifact_dir/trusted-helper-evidence.json" > "$artifact_dir/trusted-helper-evidence.sha256"
fi
[[ -f "$project_dir/scripts/rollout-db.ts" ]] || die "migration helper is missing from expected commit"
[[ -f "$project_dir/node_modules/tsx/dist/cli.mjs" ]] || die "tsx runtime is missing"

db_args=()
build_db_args() {
  db_args=()
  for database in "${databases[@]}"; do db_args+=(--db "$database"); done
  # Per-database resolving-units evidence reuses the unit->canonical-path
  # resolution already proven above rather than re-deriving it in TypeScript.
  for unit in "${!unit_databases[@]}"; do db_args+=(--resolving-unit "${unit_databases[$unit]}=$unit"); done
  for unit in "${!unit_databases[@]}"; do db_args+=(--database-role "${unit_databases[$unit]}=${unit_roles[$unit]}"); done
  # The interactive unit's autonomy database (issue #498) is tracked
  # separately from unit_databases because a unit may have both a primary
  # and an autonomy database. Safe to emit unconditionally even before the
  # path exists on disk / is in databases[] — rollout-db.ts only looks up
  # resolving-unit/database-role entries for paths actually passed via --db.
  for unit in "${!unit_autonomy_databases[@]}"; do
    db_args+=(--resolving-unit "${unit_autonomy_databases[$unit]}=$unit")
    db_args+=(--database-role "${unit_autonomy_databases[$unit]}=interactive")
  done
}
build_db_args
preflight_db_args=("${db_args[@]}")
inspect_db_flags=()
if (( retiring_health == 1 && retired_health_database_present == 1 )); then inspect_db_flags+=(--allow-retired-health); fi
# Each tool invocation lifts the SQLite fence for its own run, so another
# process of the runtime user could open the database inside that window.
# While the fence is held, every tool run is followed by a holder re-check that
# fails closed (the caller's failure path re-contains and rolls back).
run_db_tool() {
  run_as_runtime "$node_bin" "$project_dir/node_modules/tsx/dist/cli.mjs" "$project_dir/scripts/rollout-db.ts" "$@" || return $?
  (( sqlite_fence_active == 0 )) || contain_sqlite_writers "verify-after-${1}.json" 1 || { echo "SQLite writer appeared during offline database tool: $1" >&2; return 1; }
}

# A configured autonomy database has no dependency on the old process.  Make
# and validate it before containment so a missing file can never become an
# unreserved post-stop allocator.
if [[ -n "$autonomy_bootstrap_path" ]]; then
  echo "bootstrapping configured autonomy database while services remain active path=$autonomy_bootstrap_path"
  run_db_tool bootstrap --db "$autonomy_bootstrap_path" --role interactive --confirm-new-role "$autonomy_bootstrap_path" --evidence "$artifact_dir/autonomy-bootstrap-evidence.json"
  hash_evidence_file "$artifact_dir/autonomy-bootstrap-evidence.json"
  [[ -f "$autonomy_bootstrap_path" && ! -L "$autonomy_bootstrap_path" ]] || die "autonomy database bootstrap did not create a regular database: $autonomy_bootstrap_path"
  autonomy_canonical_after_bootstrap="$(/usr/bin/realpath -e "$autonomy_bootstrap_path")"
  [[ "$autonomy_canonical_after_bootstrap" == "$autonomy_bootstrap_path" ]] || die "bootstrapped autonomy database path is not canonical: $autonomy_bootstrap_path"
  databases+=("$autonomy_bootstrap_path")
  build_db_args
  preflight_db_args=("${db_args[@]}")
  record_phase AUTONOMY_DB_PREPARED
fi

declare -A restart_baseline=()
"$systemctl_cmd" reset-failed "${units[@]}"
for unit in "${units[@]}"; do
  assert_service_ready_for_rollout "$unit"
  restart_baseline[$unit]="$("$systemctl_cmd" show "$unit" --property=NRestarts --value)"
  [[ "${restart_baseline[$unit]}" =~ ^[0-9]+$ ]] || die "invalid NRestarts for $unit"
done
run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${preflight_db_args[@]}" > "$artifact_dir/preflight-evidence.json"
hash_evidence_file "$artifact_dir/preflight-evidence.json"
record_phase PREFLIGHT
declare -A migration_growth_by_database=()
run_db_tool growth --evidence - "${preflight_db_args[@]}" > "$artifact_dir/migration-growth-evidence.json"
hash_evidence_file "$artifact_dir/migration-growth-evidence.json"
while IFS=$'\t' read -r growth_path growth_bytes; do
  [[ "$growth_path" == /* && ( "$growth_bytes" == copy || "$growth_bytes" == none ) ]] || die "invalid migration growth evidence"
  migration_growth_by_database[$growth_path]="$growth_bytes"
done < <(/usr/bin/python3 - "$artifact_dir/migration-growth-evidence.json" <<'PY'
import json, sys
for item in json.load(open(sys.argv[1], encoding="utf-8")).get("databases", []):
    print(f"{item['path']}\t{item['growthClass']}")
PY
)
# Host payload downloads, extraction, package installation, and model writes
# happen before containment.  Prepare both target and previous release so an
# automatic restore only needs bounded pointer/state publication.
if (( release_mode == 1 )); then
  prune_immutable_release_retention
  admit_host_preparation
  "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$expected_commit" --prepare-host-components > "$artifact_dir/host-components-target-prepared.json"
  hash_evidence_file "$artifact_dir/host-components-target-prepared.json"
  # A legacy previous release predates prepare/commit and must never be
  # invoked with invented phase semantics; admit_host_preparation already
  # reserved its conservative rollback allocation above, and rollback
  # reactivates it through the pre-existing full-converge path instead.
  if previous_release_host_components_are_phased; then
    "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$previous_pointer_target" --prepare-host-components > "$artifact_dir/host-components-previous-prepared.json"
  else
    printf '{"status":"legacy_rollback_reserved"}\n' > "$artifact_dir/host-components-previous-prepared.json"
  fi
  hash_evidence_file "$artifact_dir/host-components-previous-prepared.json"
  record_phase HOST_COMPONENTS_PREPARED
fi
compaction_needed=0
compaction_databases=()
compaction_db_args=()
if ! admit_rollout_disk; then
  if select_disk_rescue_compaction; then
    compaction_needed=1
  else
    (( disk_shortfall_bytes > 0 )) || die "disk admission refusal is unverified"
    rollout_deferral="disk_headroom_insufficient"
    exit 75
  fi
fi

# This is the last pre-stop boundary. All canonical managed database roles
# are known, and this shell will own the fence until acceptance or a proven
# healthy recovery. The fence stops every NEW Run/claim but does not defer to a
# Run already in progress (--interrupt-active): the release interrupts it. A
# live outward ACP writer is not necessarily in the stopped bot unit's cgroup,
# so contain_sqlite_writers proves exclusive database access after the stop.
[[ -f "$project_dir/scripts/idle-maintenance.ts" ]] || die "protected idle admission helper missing from staged release"
idle_db_args=()
for database in "${databases[@]}"; do idle_db_args+=(--db "$database"); done
# Retry transient application deferrals and pre-write SQLite lock contention
# while services are running. The helper must have released all partial fences
# before returning a retryable receipt.
# The helper may have installed fences before the shell receives a receipt.
idle_fence_state=unverified
idle_admitted=0
idle_refusal=""
for admission_attempt in 1 2 3; do
  idle_refusal=""
  if run_as_runtime "$node_bin" "$project_dir/node_modules/tsx/dist/cli.mjs" "$project_dir/scripts/idle-maintenance.ts" acquire --owner-pid "$$" "${idle_db_args[@]}" --interrupt-active > "$artifact_dir/idle-upgrade-admission.json"; then
    idle_admitted=1
    break
  else
    admission_status=$?
  fi
  # Both the existing temporary-failure exit and the structured receipt must
  # agree. Unknown or partial-fence failures cannot become retryable.
  (( admission_status == 75 )) || break
  idle_refusal="$(/usr/bin/python3 - "$artifact_dir/idle-upgrade-admission.json" <<'PY'
import json, sys
try:
    result = json.load(open(sys.argv[1], encoding="utf-8"))
    if result.get("state") != "deferred_busy":
        print("protected_idle_upgrade_admission_unknown")
    else:
        # The final shell outcome keeps older installed deployers compatible.
        # The category, not the legacy marker, identifies the actual refusal.
        reasons = {"existing_fence", "capacity_claim", "outward_reservation",
                   "event_dispatch", "claimed_continuation"}
        category = result.get("reason")
        if category == "sqlite_busy" or "failure" in result:
            if category != "sqlite_busy" or result.get("failure") != {"stage": "begin_immediate", "code": "SQLITE_BUSY"}:
                raise ValueError("unverified SQLite admission deferral")
            print("protected idle upgrade admission deferred: begin_immediate SQLITE_BUSY", file=sys.stderr)
            # The deploy worker parsing this outcome may still be running the
            # installed version. Keep its existing deferral wire contract.
            category = "unknown"
        elif category not in reasons:
            category = "unknown"
        print(f"rollout_admission_deferred_{category} provider_sessions_active")
except (OSError, ValueError, TypeError, AttributeError):
    print("protected_idle_upgrade_admission_unknown")
PY
)"
  if [[ "$idle_refusal" != rollout_admission_deferred_* ]] || (( admission_attempt == 3 )); then break; fi
  /usr/bin/sleep 1
done
if (( idle_admitted != 1 )); then
  if [[ "$idle_refusal" == rollout_admission_deferred_* ]]; then
    idle_fence_state=none
    rollout_deferral="$idle_refusal"
    exit 75
  fi
  die "protected_idle_upgrade_admission_unknown"
fi
# Check all expected paths and exact tokens before beginning containment.
# Preserve the original role inventory even if later migration retires a role.
if ! /usr/bin/python3 - "$artifact_dir/idle-upgrade-admission.json" "${databases[@]}" > "$artifact_dir/idle-upgrade-release-args.txt" <<'PY'
import json, re, sys
receipt = json.load(open(sys.argv[1], encoding="utf-8"))
expected = sys.argv[2:]
roles = receipt.get("roles")
if receipt.get("state") != "admitted" or not isinstance(roles, list) or len(roles) != len(expected):
    raise SystemExit("invalid all-role idle fence receipt")
by_path = {}
for role in roles:
    path = role.get("dbPath")
    token = role.get("fence", {}).get("token")
    if not isinstance(path, str) or not isinstance(token, str) or not re.fullmatch(r"[0-9a-f-]{36}", token) or path in by_path:
        raise SystemExit("invalid idle fence role receipt")
    by_path[path] = token
if set(by_path) != set(expected) or any("\n" in path or "\r" in path for path in expected):
    raise SystemExit("idle fence role inventory mismatch")
for path in expected:
    print("--db")
    print(path)
    print("--token")
    print(by_path[path])
PY
then
  die "protected_idle_upgrade_receipt_unverifiable"
fi
mapfile -t idle_release_args < "$artifact_dir/idle-upgrade-release-args.txt"
(( ${#idle_release_args[@]} > 0 && ${#idle_release_args[@]} == ${#databases[@]} * 4 )) || die "protected_idle_upgrade_receipt_unverifiable"
idle_fence_state=acquired
hash_evidence_file "$artifact_dir/idle-upgrade-admission.json"
echo "protected all-role idle fence acquired"

echo "stopping all services"
stop_attempted=1
stop_and_verify_all_services || die "CONTAINMENT INCOMPLETE during primary stop"
record_phase CONTAINED

code_check
run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${db_args[@]}" > "$artifact_dir/stopped-evidence.json"
hash_evidence_file "$artifact_dir/stopped-evidence.json"
validate_sqlite_sidecars
echo "draining SQLite WAL sidecars offline"
run_db_tool checkpoint "${inspect_db_flags[@]}" --evidence - "${db_args[@]}" > "$artifact_dir/checkpoint-evidence.json"
hash_evidence_file "$artifact_dir/checkpoint-evidence.json"
clear_stale_sqlite_sidecars
record_phase WAL_DRAINED

if (( compaction_needed == 1 )); then
  echo "compacting eligible SQLite databases offline before final disk admission"
  run_db_tool compact "${inspect_db_flags[@]}" --evidence - "${compaction_db_args[@]}" > "$artifact_dir/sqlite-compaction-evidence.json"
  hash_evidence_file "$artifact_dir/sqlite-compaction-evidence.json"
  validate_sqlite_sidecars
  clear_stale_sqlite_sidecars
  record_phase DISK_COMPACTED
  admit_rollout_disk || die "disk admission refused after verified offline compaction"
fi

echo "backing up all databases"
backup_databases
backup_completed=1
/usr/bin/sha256sum "$manifest" > "$artifact_dir/backup-manifest.sha256"
record_phase BACKED_UP

echo "pruning expired ACP telemetry from terminal runs"
run_db_tool prune "${inspect_db_flags[@]}" --evidence - "${db_args[@]}" > "$artifact_dir/acp-telemetry-retention-evidence.json"
hash_evidence_file "$artifact_dir/acp-telemetry-retention-evidence.json"
record_phase TELEMETRY_PRUNED

if (( retiring_health == 1 )); then
  prepare_health_retirement_config
  target_units=()
  for unit in "${units[@]}"; do [[ "$unit" == "agent-bridge-health.service" ]] || target_units+=("$unit"); done
  units=("${target_units[@]}")
  if (( retired_health_database_present == 1 )); then
    target_databases=()
    for database in "${databases[@]}"; do [[ "$database" == "$retired_health_database" ]] || target_databases+=("$database"); done
    databases=("${target_databases[@]}")
  fi
  unset 'unit_databases[agent-bridge-health.service]'
  unset 'unit_roles[agent-bridge-health.service]'
  build_db_args
  record_phase HEALTH_TARGET_SUBTRACTED
fi

if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  echo "relocating legacy health database source=$health_relocation_source target=$health_relocation_target"
  run_db_tool relocate --from "$health_relocation_source" --to "$health_relocation_target"
  # The relocated copy inherits the fence; record the source's original mode for it.
  /usr/bin/python3 - "$sqlite_fence_record" "$health_relocation_source" "$health_relocation_target" <<'PY' || die "SQLite fence record could not be extended to the relocated database"
import json, sys
record, source, target = sys.argv[1:]
data = json.load(open(record))
if source not in data:
    sys.exit("relocated database has no recorded fence mode: " + source)
data[target] = data[source]
with open(record, "w") as handle:
    json.dump(data, handle)
PY
  for database_index in "${!databases[@]}"; do
    [[ "${databases[$database_index]}" == "$health_relocation_source" ]] && databases[$database_index]="$health_relocation_target"
  done
  build_db_args
fi

echo "migrating databases using pre-staged commit $expected_commit"
code_check
run_db_tool migrate --evidence - "${db_args[@]}" > "$artifact_dir/migration-evidence.json"
hash_evidence_file "$artifact_dir/migration-evidence.json"
record_phase MIGRATED
echo "reconciling contained lifecycle ownership after schema migration"
run_db_tool reconcile --reason interrupted_by_controlled_rollout --evidence - "${db_args[@]}" > "$artifact_dir/reconciliation-evidence.json"
hash_evidence_file "$artifact_dir/reconciliation-evidence.json"
record_phase LIFECYCLE_RECONCILED
echo "validating migrated databases"
run_db_tool validate --evidence - "${db_args[@]}" > "$artifact_dir/validation-evidence.json"
hash_evidence_file "$artifact_dir/validation-evidence.json"

if (( release_mode == 1 )); then
  converge_standalone_native_actors
  echo "activating immutable release commit=$expected_commit previous=$previous_pointer_target"
  "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$expected_commit"
  [[ "$(/usr/bin/readlink -- "$current_pointer")" == "$expected_commit" ]] || die "active release pointer did not switch to expected commit"
  pointer_switched=1
  printf '{\n  "previousCommit": "%s",\n  "activeCommit": "%s",\n  "pointer": "%s",\n  "transitionAt": "%s"\n}\n' \
    "$previous_pointer_target" "$expected_commit" "$current_pointer" "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$artifact_dir/pointer-switch-evidence.json"
  hash_evidence_file "$artifact_dir/pointer-switch-evidence.json"
  record_phase POINTER_SWITCHED
  install_cleanup_timer
fi

verify_runtime_assets_readable
echo "starting all services"
journal_since="$(/usr/bin/date -u '+%Y-%m-%d %H:%M:%S UTC')"
start_attempted=1
record_phase SERVICES_STARTING
restart_boundary="$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%S.%3NZ')"
unfence_sqlite_files
"$systemctl_cmd" start "${units[@]}"
for unit in "${units[@]}"; do assert_service_active "$unit"; done
services_started=1
if (( smoke_delay > 0 )); then /usr/bin/sleep "$smoke_delay"; fi
verify_legacy_outward_after_start || die "legacy outward capacity worker acceptance failed"
journal_args=()
for unit in "${units[@]}"; do journal_args+=(-u "$unit"); done
startup_errors="$("$journalctl_cmd" --since "$journal_since" --priority err --no-pager "${journal_args[@]}" 2>&1)" || die "journal smoke command failed"
[[ -z "$startup_errors" || "$startup_errors" == "-- No entries --" ]] || die "startup journal smoke found errors: $startup_errors"
for unit in "${units[@]}"; do
  assert_service_active "$unit"
  current_restarts="$("$systemctl_cmd" show "$unit" --property=NRestarts --value)"
  [[ "$current_restarts" =~ ^[0-9]+$ && "$current_restarts" == "${restart_baseline[$unit]}" ]] || die "service restarted or crash-looped during smoke: $unit"
done
run_db_tool validate --restart-boundary "$restart_boundary" --evidence - "${db_args[@]}" > "$artifact_dir/post-start-evidence.json"
hash_evidence_file "$artifact_dir/post-start-evidence.json"
acceptance_args=(--before "$artifact_dir/preflight-evidence.json" --after "$artifact_dir/post-start-evidence.json" --reconciliation-evidence "$artifact_dir/reconciliation-evidence.json" --output "$artifact_dir/acceptance-evidence.json")
if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  acceptance_args+=(--relocated-from "$health_relocation_source" --relocated-to "$health_relocation_target")
fi
# The bootstrap is deliberately complete before the preflight snapshot, so it
# is now an ordinary managed DB during acceptance rather than a post-stop
# "added" database.
if (( retiring_health == 1 && retired_health_database_present == 1 )); then
  acceptance_args+=(--removed "$retired_health_database")
fi
"$acceptance_validator" "${acceptance_args[@]}" || die "bounded queue/claim/lock acceptance failed"
hash_evidence_file "$artifact_dir/acceptance-evidence.json"
record_phase ACCEPTED
# Acceptance and service health are durable. Release exact fence tokens
# *before* retiring/relocating old database files: the release helper cannot
# open a deleted database to verify a token. New work can now run safely.
release_accepted=1
# The legacy health relocation copies the fenced SQLite file to a new path.
# Release its copied marker with the SAME original token after acceptance,
# otherwise the newly activated health database would remain fenced forever.
if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  relocated_fence_token=""
  for (( arg_index=0; arg_index<${#idle_release_args[@]}; arg_index+=4 )); do
    if [[ "${idle_release_args[$((arg_index + 1))]}" == "$health_relocation_source" ]]; then
      relocated_fence_token="${idle_release_args[$((arg_index + 3))]}"
      break
    fi
  done
  [[ "$relocated_fence_token" =~ ^[0-9a-f-]{36}$ ]] || die "relocated health idle fence token unavailable"
  idle_release_args+=(--db "$health_relocation_target" --token "$relocated_fence_token")
fi
release_rollout_idle_fence || die "accepted release idle fence needs trusted recovery"
# Everything after this line is best-effort retirement of databases/units
# that the accepted new services no longer own. A cleanup failure must not
# stop healthy services.
if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  echo "retiring legacy health database path=$health_relocation_source"
  /usr/bin/rm -f -- "$health_relocation_source" "${health_relocation_source}-wal" "${health_relocation_source}-shm"
  [[ ! -e "$health_relocation_source" && ! -L "$health_relocation_source" ]] || die "legacy health database could not be retired"
  record_phase HEALTH_DB_RELOCATED
fi
retire_health_state_after_acceptance
( prune_host_component_retention ) || echo "post-acceptance component retention deferred" >&2
reconcile_bundled_skills_after_acceptance

completed=1
record_phase COMPLETE
printf '{"status":"complete","targetCommit":"%s","artifactSha256":"%s","environment":"%s","approvalReference":"%s","artifactDir":"%s","completedAt":"%s"}\n' "$expected_commit" "$deployer_artifact_sha256" "$deployer_environment" "$deployer_approval_reference" "$artifact_dir" "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$artifact_dir/deployment-result.json"
/usr/bin/sha256sum "$artifact_dir/deployment-result.json" > "$artifact_dir/deployment-result.sha256"
# Post-acceptance hygiene never invalidates a healthy deployed release.
# The completed cohort is now the newest terminal restore point, so older
# proven backups can be pruned without waiting for another deployment.
( prune_rollout_retention ) || echo "post-acceptance rollout retention deferred; recovery evidence preserved" >&2
# The accepted release is active and the previous release is the rollback
# baseline; the pre-containment retain set is unchanged, so superseded releases
# are reclaimed now instead of accumulating until the next deployment.
( retire_superseded_host_component_receipts && prune_immutable_release_retention ) \
  || echo "post-acceptance immutable release retention deferred" >&2
echo "rollout completed commit=$expected_commit artifacts=$artifact_dir"
\n'"$defaults_dir/${remote_mcp_parent%.service} (ignore_errors=no)" its service identity
# cannot introduce another database or independently change its schema role.
if [[ -n "${selected_units[agent-bridge-outward-capacity.service]:-}" ]]; then
  capacity_owner=""
  if [[ -n "${selected_units[agent-bridge-interactive.service]:-}" ]]; then
    capacity_owner="agent-bridge-interactive.service"
  elif [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]]; then
    capacity_owner="agent-bridge-bot.service"
  fi
  [[ -n "$capacity_owner" &&
     "${unit_databases[agent-bridge-outward-capacity.service]}" == "${unit_databases[$capacity_owner]}" ]] ||
    die "outward worker must share the selected interactive database"
fi
if (( retiring_health == 1 && health_already_retired == 0 )); then
  retired_health_database="${unit_databases[agent-bridge-health.service]:-}"
  [[ -n "$retired_health_database" ]] || die "legacy health unit has no resolved database"
  retired_health_database_present=1
fi
if (( orphan_health_adopted == 1 )); then
  [[ -n "$retired_health_database" ]] || die "orphaned health unit has no resolved database"
  for adopted_unit in "${!unit_databases[@]}"; do
    [[ "$adopted_unit" == "agent-bridge-health.service" ]] && continue
    [[ "${unit_databases[$adopted_unit]}" != "$retired_health_database" ]] || die "orphaned health database is still selected by an active unit: $retired_health_database"
  done
  health_database_allowlisted=0
  for database in "${databases[@]}"; do
    [[ "$database" == "$retired_health_database" ]] && health_database_allowlisted=1
  done
  if (( health_database_allowlisted == 0 )); then
    databases+=("$retired_health_database")
    echo "orphaned health database was absent from rollout inventory; backing it up before retirement path=$retired_health_database"
  fi
fi

# The interactive service may own a second production database for the
# autonomy runtime (issue #498). Resolve it from the same validated
# EnvironmentFile chain as its primary DB_PATH, but never require it to
# already exist: a freshly provisioned host may have the env var configured
# before the file has been bootstrapped. autonomy_bootstrap_path stays empty
# whenever the key is unset (requirement 6: single-DB behavior is an exact
# no-op) or the file already exists (it then flows through as an ordinary
# already-present database).
declare -A unit_autonomy_databases=()
autonomy_bootstrap_path=""
autonomy_unit=""
if [[ -n "${selected_units[agent-bridge-interactive.service]:-}" ]]; then
  autonomy_unit="agent-bridge-interactive.service"
elif [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]]; then
  autonomy_unit="agent-bridge-bot.service"
fi
if [[ -n "$autonomy_unit" ]]; then
  autonomy_unit_env="$defaults_dir/${autonomy_unit%.service}"
  autonomy_key=AGENT_BRIDGE_AUTONOMY_DB_PATH
  autonomy_explicit_environment="$("$systemctl_cmd" show "$autonomy_unit" --property=Environment --value)"
  [[ " $autonomy_explicit_environment " != *" $autonomy_key="* ]] || die "explicit systemd $autonomy_key override is unsupported for $autonomy_unit"
  resolved_env_value=""
  read_env_key "$shared_env" "$autonomy_key" ""
  read_env_key "$release_env" "$autonomy_key" "$resolved_env_value"
  autonomy_inherited_value="$resolved_env_value"
  read_env_key "$autonomy_unit_env" "$autonomy_key" "$autonomy_inherited_value"
  autonomy_candidate="$resolved_env_value"
  if [[ -n "$autonomy_candidate" ]]; then
    [[ "$autonomy_candidate" == /* && "$autonomy_candidate" != *[[:space:]]* ]] || die "$autonomy_unit would use an invalid $autonomy_key"
    if [[ -e "$autonomy_candidate" || -L "$autonomy_candidate" ]]; then
      [[ -f "$autonomy_candidate" && ! -L "$autonomy_candidate" ]] || die "missing database or symlinked database for $autonomy_unit autonomy path: $autonomy_candidate"
      autonomy_canonical="$(/usr/bin/realpath -e "$autonomy_candidate")"
      [[ "$autonomy_canonical" == "$autonomy_candidate" ]] || die "autonomy database path for $autonomy_unit is not canonical: $autonomy_candidate"
      [[ -z "${discovered_databases[$autonomy_canonical]:-}" ]] || die "autonomy database duplicates another managed database: $autonomy_canonical"
      unit_autonomy_databases[$autonomy_unit]="$autonomy_canonical"
      discovered_databases[$autonomy_canonical]=1
    else
      [[ -z "${discovered_databases[$autonomy_candidate]:-}" ]] || die "autonomy database duplicates another managed database: $autonomy_candidate"
      autonomy_bootstrap_path="$autonomy_candidate"
      unit_autonomy_databases[$autonomy_unit]="$autonomy_bootstrap_path"
      discovered_databases[$autonomy_bootstrap_path]=1
    fi
  fi
fi

if (( health_already_retired == 1 )); then
  target_databases=()
  for database in "${databases[@]}"; do
    if [[ -z "${discovered_databases[$database]:-}" ]] && [[ "$database" == "$legacy_health_database" || "$database" == */health/health.sqlite || "$database" == */.data-health/health.sqlite ]]; then
      [[ -z "$retired_health_config_database" ]] || die "multiple stale health database inventory entries remain after retired health unit disappeared"
      retired_health_config_database="$database"
      echo "removing retired health database from active rollout inventory path=$database"
      continue
    fi
    target_databases+=("$database")
  done
  databases=("${target_databases[@]}")

  stale_health_candidates=()
  [[ -z "$retired_health_config_database" ]] || stale_health_candidates+=("$retired_health_config_database")
  if [[ -n "$legacy_health_database" && "$legacy_health_database" != "$retired_health_config_database" ]]; then
    stale_health_candidates+=("$legacy_health_database")
  fi
  for database in "${stale_health_candidates[@]}"; do
    [[ "$database" == /* && "$database" != *[[:space:]]* ]] || die "retired health database path is invalid: $database"
    if [[ -e "$database" || -L "$database" ]]; then
      [[ -f "$database" && ! -L "$database" ]] || die "retired health database is unsafe: $database"
      canonical="$(/usr/bin/realpath -e "$database")"
      [[ "$canonical" == "$database" ]] || die "retired health database path is not canonical: $database"
      [[ -z "${discovered_databases[$canonical]:-}" ]] || die "retired health database is still selected by an active unit: $canonical"
      if (( retired_health_database_present == 1 )) && [[ "$retired_health_database" != "$canonical" ]]; then
        die "multiple surviving retired health databases require manual review"
      fi
      retired_health_database="$canonical"
      retired_health_database_present=1
    elif [[ -z "$retired_health_database" ]]; then
      retired_health_database="$database"
    fi
  done

  if (( retired_health_database_present == 1 )); then
    databases+=("$retired_health_database")
    unit_databases[agent-bridge-health.service]="$retired_health_database"
    unit_roles[agent-bridge-health.service]=health
    discovered_databases[$retired_health_database]=1
    echo "retired health database remains; backing it up before retirement path=$retired_health_database"
  elif [[ -n "$retired_health_database" ]]; then
    echo "retired health database is already absent; removing stale inventory path=$retired_health_database"
  fi
fi

declare -A canonical_databases=()
for database_index in "${!databases[@]}"; do
  database="${databases[$database_index]}"
  [[ "$database" == /* && "$database" != *[[:space:]]* ]] || die "database allowlist entries must be canonical absolute paths without whitespace"
  if [[ -n "$health_relocation_target" && "$database" == "$health_relocation_target" ]]; then
    [[ -n "$health_relocation_source" ]] || die "health relocation source is unavailable"
    databases[$database_index]="$health_relocation_source"
    database="$health_relocation_source"
  fi
  if [[ -n "$autonomy_bootstrap_path" && "$database" == "$autonomy_bootstrap_path" ]]; then
    # Not yet on disk — accept it into the allowlist bijection without an
    # existence check, but keep it out of the databases[] array that
    # preflight inspect/backup/build_db_args iterate until the sanctioned
    # bootstrap call (after containment) actually creates it.
    [[ -z "${canonical_databases[$database]:-}" ]] || die "duplicate database allowlist entry: $database"
    canonical_databases[$database]=1
    unset 'databases[database_index]'
    continue
  fi
  [[ -f "$database" && ! -L "$database" ]] || die "missing database or symlinked database: $database"
  canonical="$(/usr/bin/realpath -e "$database")"
  [[ "$canonical" == "$database" ]] || die "database path is not canonical: $database"
  [[ -z "${canonical_databases[$canonical]:-}" ]] || die "duplicate database allowlist entry: $database"
  canonical_databases[$canonical]=1
done
(( ${#canonical_databases[@]} == ${#discovered_databases[@]} )) || die "configured and discovered database inventory counts differ"
for database in "${!canonical_databases[@]}"; do [[ -n "${discovered_databases[$database]:-}" ]] || die "extra configured database not selected by any unit: $database"; done
for database in "${!discovered_databases[@]}"; do [[ -n "${canonical_databases[$database]:-}" ]] || die "discovered database missing from root allowlist: $database"; done
backup_database_inventory=("${databases[@]}")
recovery_db_args=()
for database in "${backup_database_inventory[@]}"; do recovery_db_args+=(--db "$database"); done
for unit in "${!unit_databases[@]}"; do recovery_db_args+=(--resolving-unit "${unit_databases[$unit]}=$unit"); done
for unit in "${!unit_databases[@]}"; do recovery_db_args+=(--database-role "${unit_databases[$unit]}=${unit_roles[$unit]}"); done

if [[ -n "$autonomy_bootstrap_path" ]]; then
  autonomy_parent_dir="$(/usr/bin/dirname -- "$autonomy_bootstrap_path")"
  [[ -d "$autonomy_parent_dir" && ! -L "$autonomy_parent_dir" && "$(/usr/bin/realpath -e "$autonomy_parent_dir")" == "$autonomy_parent_dir" ]] \
    || die "$autonomy_unit autonomy database parent directory is missing or unsafe: $autonomy_parent_dir"
fi

run_as_runtime() {
  "$runuser_cmd" --user "$runtime_user" -- "$@"
}
# Converge installer-owned native authority under the existing release owner.
# The readable actor file remains canonical across activation and rollback;
# only release-matched source declarations and unit fragments are restored.
converge_standalone_native_actors() {
  (( release_mode == 1 )) && [[ "$deployer_mode" == "1" ]] || return 0
  [[ -d "$systemd_unit_dir" ]] || return 0
  validate_secure_path "$defaults_dir" directory
  validate_secure_path "$systemd_unit_dir" directory
  /usr/bin/python3 - "$defaults_dir" "$systemd_unit_dir" "$active_release_dir" "$release_dir" "$runtime_user" "$systemctl_cmd" "$runuser_cmd" "$secure_owner_uid" "$artifact_dir" "${units[@]}" <<'PY'
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

defaults, fragments, previous, target = map(Path, sys.argv[1:5])
user, systemctl, runuser, owner = sys.argv[5:9]
owner = int(owner)
artifact = Path(sys.argv[9])
units = sys.argv[10:]
adapters = {
    "agent-bridge-interactive.service": ("TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_ALLOWED_USER_ID"),
    "agent-bridge-discord-interactive.service": ("DISCORD_ALLOWED_USER_IDS",),
    "agent-bridge-slack-interactive.service": ("SLACK_ALLOWED_USER_IDS",),
}
worker = "agent-bridge-outward-capacity.service"
actor_keys = {key for keys in adapters.values() for key in keys}
source_keys = {f"BRIDGE_{name}_ACTOR_FILES" for name in ("TELEGRAM", "DISCORD", "SLACK")}
actors_path = defaults / "agent-bridge-native-actors"
actor_line = "EnvironmentFile=-/etc/default/agent-bridge-native-actors\n"
# The protected host already has a canonical actor file installed by its
# Platform owner. Retire only that existing shared declaration during the
# guarded release transaction; never rewrite its custom bot/worker units.
protected = "agent-bridge-bot.service" in units
if protected:
    adapters = {"agent-bridge-bot.service": ("TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_ALLOWED_USER_ID")}
    actor_keys = set(adapters["agent-bridge-bot.service"])
if not any(unit in adapters for unit in units) or any(unit not in adapters and unit != worker for unit in units):
    sys.exit(0)

def read_owned(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or path.resolve() != path or info.st_uid != owner or info.st_mode & 0o022:
        raise RuntimeError(f"unsafe standalone configuration path: {path}")
    return path.read_bytes().decode("utf-8")


# Do not overwrite locally owned fragments. A pre-feature rollback may have
# retained the canonical actor file entry without changing the older template.
unit_updates, prior_units = {}, {}
for unit in ([] if protected else units):
    old_template, new_template, fragment = previous / "systemd" / unit, target / "systemd" / unit, fragments / unit
    if not all(path.is_file() for path in (old_template, new_template, fragment)):
        sys.exit(0)
    old = read_owned(old_template).replace("BRIDGE_USER", user)
    installed = read_owned(fragment)
    base_line = f"EnvironmentFile=/etc/default/{unit.removesuffix('.service')}\n"
    if old.count(base_line) != 1 or actor_line in read_owned(new_template):
        sys.exit(0)
    converged = old if actor_line in old else old.replace(base_line, base_line + actor_line)
    if installed not in (old, converged):
        sys.exit(0)
    unit_updates[fragment] = installed.replace(actor_line, "")
    prior_units[fragment] = installed

shared = defaults / "agent-bridge-shared"
release = defaults / "agent-bridge-release"
paths = [shared, defaults / "agent-bridge-bot"] if protected else [shared, release] + [defaults / unit.removesuffix(".service") for unit in units]
contents = {path: read_owned(path) for path in paths if path != shared or path.exists() or path.is_symlink()}

def extract(text):
    kept, actors, sources = [], {}, {}
    for line in text.splitlines(keepends=True):
        key, sep, value = line.strip().partition("=")
        key, value = key.rstrip(), value.strip()
        if key and not key.startswith(("#", ";")):
            if not sep or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key) or value.endswith("\\"):
                raise RuntimeError("unsupported standalone EnvironmentFile syntax")
            if value.startswith(("'", '"')):
                shlex.split(value, comments=False)
                if value.endswith(value[0]):
                    value = value[1:-1]
            if key in actor_keys:
                if not re.fullmatch(r"[A-Za-z0-9_, \t-]*", value):
                    raise RuntimeError("unsupported standalone native actor value")
                actors[key] = value
                continue
            if key in source_keys:
                if key in sources and sources[key] != value:
                    raise RuntimeError("conflicting standalone actor source")
                sources[key] = value
                continue
        kept.append(line)
    return "".join(kept), actors, sources

parsed = {path: extract(text) for path, text in contents.items()}
if protected:
    if "BRIDGE_TELEGRAM_ACTOR_FILES" not in parsed.get(shared, ("", {}, {}))[2]:
        sys.exit(0)
    fragment = read_owned(fragments / "agent-bridge-bot.service")
    if "EnvironmentFile=/etc/default/agent-bridge-bot\n" not in fragment or actor_line not in fragment:
        raise RuntimeError("protected native actor configuration is not canonical")
declared = [value for _, _, sources in parsed.values() for value in sources.values()]
existing = bool(declared)
if existing:
    if any(value != str(actors_path) for value in declared):
        raise RuntimeError("unsupported standalone actor source")
    canonical = read_owned(actors_path)
    extra, actors, source_declarations = extract(canonical)
    if stat.S_IMODE(actors_path.stat().st_mode) != 0o644 or source_declarations or any(line.strip() and not line.lstrip().startswith(("#", ";")) for line in extra.splitlines()):
        raise RuntimeError("unsafe standalone native actor source")
    if any(values for _, values, _ in parsed.values()):
        raise RuntimeError("duplicate standalone native allowlist")
else:
    if actors_path.exists() or actors_path.is_symlink():
        raise RuntimeError("undeclared standalone native actor source; refusing to infer authority")
    actors = {}
    for unit, keys in adapters.items():
        if unit not in units:
            continue
        effective = {}
        for path in (shared, release, defaults / unit.removesuffix(".service")):
            if path in parsed:
                effective.update(parsed[path][1])
        actors.update({key: effective[key] for key in keys if key in effective})
    if not actors:
        sys.exit(0)
    canonical = "".join(f"{key}={value}\n" for key, value in sorted(actors.items()))

def append_source(text, key):
    if text and not text.endswith("\n"):
        text += "\n"
    return text + f"{key}={actors_path}\n"

updates = {path: parsed.get(path, ("", {}, {}))[0] for path in paths}
for unit, keys in adapters.items():
    if unit in units:
        role = defaults / unit.removesuffix(".service")
        updates[role] = append_source(updates[role], "BRIDGE_" + keys[0].split("_", 1)[0] + "_ACTOR_FILES")

# An older, pre-canonical runtime reads its startup allowlist through its
# existing unit. It must read the same current file, not a historical copy.
prior_defaults = contents if existing else updates
if not existing:
    for fragment, installed in prior_units.items():
        if fragment.name in adapters and actor_line not in installed:
            base_line = f"EnvironmentFile=/etc/default/{fragment.name.removesuffix('.service')}\n"
            prior_units[fragment] = installed.replace(base_line, base_line + actor_line)

if existing and all(contents.get(path) == text for path, text in updates.items()) and all(read_owned(path) == text for path, text in unit_updates.items()):
    subprocess.run([runuser, "--user", user, "--", "/usr/bin/test", "-r", str(actors_path)], check=True)
    sys.exit(0)

def publish(path, text, mode):
    # The fixed directories and existing files are root-owned and validated
    # above; never make the private configuration readable to the runtime.
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            stream.write(text.encode("utf-8"))
            stream.flush()
            os.fsync(stream.fileno())
            os.fchmod(stream.fileno(), mode)
            if os.geteuid() == 0:
                os.fchown(stream.fileno(), owner, path.stat().st_gid if path.exists() else 0)
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


# The existing rollout artifact owns a root-only rollback cohort. Do not
# snapshot the canonical allowlist, which must keep current revocations.
rollback = artifact / "native-actor-rollback"
stage = artifact / "native-actor-rollback.next"
if rollback.exists() or stage.exists():
    raise RuntimeError("stale standalone actor rollback evidence")
stage.mkdir(mode=0o700)
changed = []
def update(path, text, mode):
    original = (read_owned(path), stat.S_IMODE(path.stat().st_mode)) if path.exists() else None
    if original and original[0] == text:
        return
    changed.append((path, original))
    publish(path, text, mode)

try:
    for path, text in {**prior_defaults, **prior_units}.items():
        publish(stage / path.name, text, stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o600)
    if not existing:
        update(actors_path, canonical, 0o644)
    subprocess.run([runuser, "--user", user, "--", "/usr/bin/test", "-r", str(actors_path)], check=True)
    # Publish recovery evidence before changing any release-matched configuration.
    os.replace(stage, rollback)
    for path, text in unit_updates.items():
        update(path, text, stat.S_IMODE(path.stat().st_mode))
    for path, text in updates.items():
        update(path, text, stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o600)
    subprocess.run([systemctl, "daemon-reload"], check=True)
except Exception:
    for path, original in reversed(changed):
        if original is None:
            path.unlink(missing_ok=True)
        else:
            publish(path, *original)
    subprocess.run([systemctl, "daemon-reload"], check=True)
    shutil.rmtree(stage, ignore_errors=True)
    shutil.rmtree(rollback, ignore_errors=True)
    raise
print("converged standalone native actor configuration")
PY
}

restore_standalone_native_actors() {
  local rollback="$artifact_dir/native-actor-rollback" name destination
  [[ -e "$rollback" || -L "$rollback" ]] || return 0
  validate_secure_path "$rollback" directory || return 1
  if [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]]; then
    for name in agent-bridge-shared agent-bridge-bot; do
      validate_secure_path "$rollback/$name" file || return 1
      /usr/bin/cp -a -- "$rollback/$name" "$defaults_dir/$name" || return 1
    done
    "$systemctl_cmd" daemon-reload || return 1
    return 0
  fi
  for name in agent-bridge-shared agent-bridge-release "${units[@]}"; do
    if [[ "$name" == *.service ]]; then
      destination="$systemd_unit_dir/$name"
      [[ -f "$rollback/$name" && ! -L "$rollback/$name" ]] || return 1
      /usr/bin/cp -a -- "$rollback/$name" "$destination" || return 1
      name="${name%.service}"
    fi
    if [[ -f "$rollback/$name" && ! -L "$rollback/$name" ]]; then
      /usr/bin/cp -a -- "$rollback/$name" "$defaults_dir/$name" || return 1
    elif [[ "$name" != agent-bridge-shared ]]; then
      return 1
    fi
  done
  "$systemctl_cmd" daemon-reload || return 1
}

converge_runtime_config_directory() {
  local config_dir runtime_gid
  config_dir="$(/usr/bin/dirname -- "$config_file")"
  [[ -d "$config_dir" && ! -L "$config_dir" ]] || die "runtime configuration directory is missing or unsafe: $config_dir"
  /usr/bin/chmod 0750 "$config_dir"
  if (( test_mode == 0 )); then
    runtime_gid="$(/usr/bin/id -g "$runtime_user")"
    /usr/bin/chown "0:$runtime_gid" "$config_dir"
  fi
  run_as_runtime /usr/bin/test -x "$config_dir" || die "runtime user cannot traverse configuration directory: $config_dir"
}
verify_runtime_assets_readable() {
  if [[ -e "$sensor_config_path" || -L "$sensor_config_path" ]]; then
    [[ -f "$sensor_config_path" && ! -L "$sensor_config_path" ]] || die "runtime sensor configuration is unsafe: $sensor_config_path"
    run_as_runtime /usr/bin/test -r "$sensor_config_path" || die "runtime user cannot read sensor configuration: $sensor_config_path"
  fi
}
git_check() {
  [[ "$(run_as_runtime /usr/bin/git -C "$project_dir" rev-parse --is-inside-work-tree)" == "true" ]] || die "project is not a Git worktree"
  [[ "$(run_as_runtime /usr/bin/git -C "$project_dir" branch --show-current)" == "main" ]] || die "project must be on main"
  actual_commit="$(run_as_runtime /usr/bin/git -C "$project_dir" rev-parse HEAD)"
  [[ "$actual_commit" == "$expected_commit" ]] || die "expected commit $expected_commit but found $actual_commit"
  [[ -z "$(run_as_runtime /usr/bin/git -C "$project_dir" status --porcelain --untracked-files=normal)" ]] || die "project must have a clean working tree"
}
code_check() {
  if (( release_mode == 1 )); then
    [[ -f "$project_dir/scripts/rollout-db.ts" && ! -L "$project_dir/scripts/rollout-db.ts" ]] || die "migration helper is missing from active release"
    [[ -f "$project_dir/scripts/rollout-db-impl.ts" && ! -L "$project_dir/scripts/rollout-db-impl.ts" ]] || die "database implementation helper is missing from active release"
    [[ -f "$project_dir/node_modules/tsx/dist/cli.mjs" && ! -L "$project_dir/node_modules/tsx/dist/cli.mjs" ]] || die "tsx runtime is missing from active release"
  else
    git_check
  fi
}

cleanup_manifest_hash() {
  local manifest="$1" wanted="$2"
  /usr/bin/python3 - "$manifest" "$wanted" <<'PY'
import json
import sys

manifest_path, wanted_path = sys.argv[1:]
with open(manifest_path, encoding="utf-8") as handle:
    manifest = json.load(handle)
for entry in manifest.get("files", []):
    if entry.get("path") == wanted_path:
        print(entry.get("sha256", ""))
        break
PY
}

validate_cleanup_artifact() {
  (( release_mode == 1 )) || die "cleanup timer installation requires immutable release mode"
  local manifest="$project_dir/manifest.json" path expected actual
  [[ -f "$manifest" && ! -L "$manifest" ]] || die "cleanup artifact manifest is missing"
  for path in \
    scripts/reap-tmp-artifacts.sh \
    systemd/$CLEANUP_SERVICE_UNIT \
    systemd/$CLEANUP_TIMER_UNIT; do
    [[ -f "$project_dir/$path" && ! -L "$project_dir/$path" ]] || die "cleanup artifact is missing: $path"
    expected="$(cleanup_manifest_hash "$manifest" "$path")"
    [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || die "cleanup artifact is not listed in the release manifest: $path"
    actual="$(/usr/bin/sha256sum "$project_dir/$path" | /usr/bin/cut -d' ' -f1)"
    [[ "$actual" == "$expected" ]] || die "cleanup artifact manifest hash mismatch: $path expected=$expected actual=$actual"
  done
  /usr/bin/grep -Fq 'BRIDGE_CURRENT_RELEASE_DIR' "$project_dir/systemd/$CLEANUP_SERVICE_UNIT" || die "cleanup service is not release-pointer bound"
  /usr/bin/grep -Fq 'scripts/reap-tmp-artifacts.sh' "$project_dir/systemd/$CLEANUP_SERVICE_UNIT" || die "cleanup service does not invoke the packaged reaper"
}

rollback_cleanup_timer() {
  (( cleanup_timer_attempted == 1 && cleanup_timer_completed == 0 )) || return 0
  local unit source destination marker
  echo "rollback cleanup timer: restoring prior unit files and state"
  "$systemctl_cmd" stop "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || true
  "$systemctl_cmd" disable "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || true
  for unit in "$CLEANUP_SERVICE_UNIT" "$CLEANUP_TIMER_UNIT"; do
    destination="$systemd_dir/$unit"
    marker="$cleanup_timer_backup_dir/$unit.absent"
    if [[ -f "$cleanup_timer_backup_dir/$unit" ]]; then
      /usr/bin/cp -f -- "$cleanup_timer_backup_dir/$unit" "$destination"
      /usr/bin/chmod 0644 "$destination"
    elif [[ -f "$marker" ]]; then
      /usr/bin/rm -f -- "$destination"
    else
      echo "rollback cleanup timer: missing backup state for $unit" >&2
      return 1
    fi
  done
  "$systemctl_cmd" daemon-reload >/dev/null 2>&1 || return 1
  if [[ "${cleanup_timer_was_enabled[$CLEANUP_TIMER_UNIT]:-0}" == 1 ]]; then
    "$systemctl_cmd" enable "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || return 1
  else
    "$systemctl_cmd" disable "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || return 1
  fi
  if [[ "${cleanup_timer_was_active[$CLEANUP_TIMER_UNIT]:-0}" == 1 ]]; then
    "$systemctl_cmd" start "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || return 1
  else
    "$systemctl_cmd" stop "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || true
  fi
  echo "rollback cleanup timer: restored"
  return 0
}

install_cleanup_timer() {
  validate_cleanup_artifact
  cleanup_timer_attempted=1
  cleanup_timer_backup_dir="$artifact_dir/cleanup-unit-backup"
  /usr/bin/mkdir --mode=0700 -- "$cleanup_timer_backup_dir"
  local unit source destination temporary
  for unit in "$CLEANUP_SERVICE_UNIT" "$CLEANUP_TIMER_UNIT"; do
    source="$project_dir/systemd/$unit"
    destination="$systemd_dir/$unit"
    if [[ -e "$destination" || -L "$destination" ]]; then
      [[ -f "$destination" && ! -L "$destination" ]] || die "existing cleanup unit is not a regular file: $destination"
      /usr/bin/cp -f -- "$destination" "$cleanup_timer_backup_dir/$unit"
      cleanup_timer_was_present[$unit]=1
    else
      : > "$cleanup_timer_backup_dir/$unit.absent"
      cleanup_timer_was_present[$unit]=0
    fi
    if "$systemctl_cmd" is-enabled --quiet "$unit"; then cleanup_timer_was_enabled[$unit]=1; else cleanup_timer_was_enabled[$unit]=0; fi
    if "$systemctl_cmd" is-active --quiet "$unit"; then cleanup_timer_was_active[$unit]=1; else cleanup_timer_was_active[$unit]=0; fi
    temporary="$(/usr/bin/mktemp --tmpdir="$systemd_dir" ".${unit}.XXXXXX")"
    /usr/bin/sed -e "s/BRIDGE_USER/${runtime_user}/g" "$source" > "$temporary"
    /usr/bin/chmod 0644 "$temporary"
    /usr/bin/mv -f -- "$temporary" "$destination"
  done
  "$systemctl_cmd" daemon-reload || die "cleanup timer daemon-reload failed"
  "$systemctl_cmd" enable "$CLEANUP_TIMER_UNIT" || die "cleanup timer enable failed"
  "$systemctl_cmd" start "$CLEANUP_TIMER_UNIT" || die "cleanup timer start failed"
  "$systemctl_cmd" is-enabled --quiet "$CLEANUP_TIMER_UNIT" || die "cleanup timer is not enabled"
  local active_state schedule
  active_state="$($systemctl_cmd show "$CLEANUP_TIMER_UNIT" --property=ActiveState --value)"
  [[ "$active_state" == active ]] || die "cleanup timer is not active: $active_state"
  schedule="$($systemctl_cmd show "$CLEANUP_TIMER_UNIT" --property=TimersCalendar --value)"
  [[ -n "$schedule" && "$schedule" != "n/a" ]] || die "cleanup timer schedule is missing"
  for unit in "$CLEANUP_SERVICE_UNIT" "$CLEANUP_TIMER_UNIT"; do
    local expected_hash actual_hash
    expected_hash="$(/usr/bin/sed -e "s/BRIDGE_USER/${runtime_user}/g" "$project_dir/systemd/$unit" | /usr/bin/sha256sum | /usr/bin/cut -d' ' -f1)"
    actual_hash="$(/usr/bin/sha256sum "$systemd_dir/$unit" | /usr/bin/cut -d' ' -f1)"
    [[ "$expected_hash" == "$actual_hash" ]] || die "installed cleanup unit hash mismatch: $unit"
  done
  cleanup_timer_completed=1
  echo "cleanup timer installed and verified schedule=$schedule"
}

assert_service_active() {
  local unit="$1" active_state sub_state
  if ! "$systemctl_cmd" is-active --quiet "$unit"; then
    echo "service is not active: $unit" >&2
    return 1
  fi
  if "$systemctl_cmd" is-failed --quiet "$unit"; then
    echo "service is failed: $unit" >&2
    return 1
  fi
  if ! active_state="$("$systemctl_cmd" show "$unit" --property=ActiveState --value)" \
    || ! sub_state="$("$systemctl_cmd" show "$unit" --property=SubState --value)"; then
    echo "service state could not be read: $unit" >&2
    return 1
  fi
  if [[ "$active_state" != active || "$sub_state" != running ]]; then
    echo "service is not stably running: $unit state=$active_state/$sub_state" >&2
    return 1
  fi
}
assert_service_ready_for_rollout() {
  local unit="$1" active_state sub_state
  active_state="$($systemctl_cmd show "$unit" --property=ActiveState --value)"
  sub_state="$($systemctl_cmd show "$unit" --property=SubState --value)"
  case "$active_state/$sub_state" in
    active/running) assert_service_active "$unit" ;;
    inactive/dead|inactive/exited|failed/dead|failed/failed) ;;
    activating/auto-restart)
      [[ "$unit" == "agent-bridge-health.service" && "$retiring_health" == 1 ]] || die "service is not in a quiesceable state: $unit state=$active_state/$sub_state"
      ;;
    *) die "service is not in a quiesceable state: $unit state=$active_state/$sub_state" ;;
  esac
}

backup_databases() {
  /usr/bin/mkdir --mode=0700 -- "$backup_set"
  printf 'index\tsource\tbackup\tuid\tgid\tmode\tsize\tsource_sha256\tbackup_sha256\tparent_device\tparent_inode\tparent_uid\tparent_gid\tparent_mode\n' > "$manifest"
  local index source source_dir backup uid gid mode size source_hash backup_hash backup_canonical
  local parent_device parent_inode parent_uid parent_gid parent_mode
  for index in "${!backup_database_inventory[@]}"; do
    source="${backup_database_inventory[$index]}"
    source_dir="$(/usr/bin/dirname "$source")"
    [[ -d "$source_dir" && ! -L "$source_dir" && "$(/usr/bin/realpath -e "$source_dir")" == "$source_dir" ]] || die "database parent is unsafe: $source_dir"
    [[ ! -e "${source}-wal" && ! -e "${source}-shm" ]] || die "database has live WAL/SHM sidecars after service stop: $source"
    backup="$backup_set/$(printf '%02d' "$((index + 1))")-${source##*/}"
    expected_backups[$index]="$backup"
    [[ ! -e "$backup" && ! -L "$backup" ]] || die "backup destination already exists: $backup"
    uid="$(/usr/bin/stat -c %u "$source")"
    gid="$(/usr/bin/stat -c %g "$source")"
    mode="$(/usr/bin/stat -c %a "$source")"
    if [[ -f "$sqlite_fence_record" ]]; then
      mode="$(/usr/bin/python3 -c 'import json,sys; m=json.load(open(sys.argv[1])).get(sys.argv[2]); print(format(m,"o") if m is not None else "")' "$sqlite_fence_record" "$source")"
      [[ -n "$mode" ]] || mode="$(/usr/bin/stat -c %a "$source")"
    fi
    # Root reads through the fence; an unprivileged test-mode run cannot, so it
    # briefly reads the file back at its recorded mode (never in production).
    (( test_mode == 0 )) || /usr/bin/chmod "$mode" "$source"
    size="$(/usr/bin/stat -c %s "$source")"
    source_hash="$(/usr/bin/sha256sum "$source" | /usr/bin/cut -d' ' -f1)"
    parent_device="$(/usr/bin/stat -c %d "$source_dir")"
    parent_inode="$(/usr/bin/stat -c %i "$source_dir")"
    parent_uid="$(/usr/bin/stat -c %u "$source_dir")"
    parent_gid="$(/usr/bin/stat -c %g "$source_dir")"
    parent_mode="$(/usr/bin/stat -c %a "$source_dir")"
    "$cp_cmd" --preserve=all --no-dereference -- "$source" "$backup"
    /usr/bin/chmod "$mode" "$backup"
    [[ -f "$backup" && ! -L "$backup" ]] || die "backup is not a regular file: $backup"
    backup_canonical="$(/usr/bin/realpath -e "$backup")"
    [[ "$backup_canonical" == "$backup" && "$(/usr/bin/dirname "$backup")" == "$backup_set" ]] || die "backup escaped fixed backup directory: $backup"
    backup_hash="$(/usr/bin/sha256sum "$backup" | /usr/bin/cut -d' ' -f1)"
    (( test_mode == 0 )) || /usr/bin/chmod 0 "$source"
    [[ "$source_hash" == "$backup_hash" ]] || die "byte-exact backup verification failed: $source"
    [[ "$(/usr/bin/stat -c %u "$backup")" == "$uid" && "$(/usr/bin/stat -c %g "$backup")" == "$gid" && "$(/usr/bin/stat -c %a "$backup")" == "$mode" && "$(/usr/bin/stat -c %s "$backup")" == "$size" ]] || die "backup metadata verification failed: $source"
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$index" "$source" "$backup" "$uid" "$gid" "$mode" "$size" "$source_hash" "$backup_hash" "$parent_device" "$parent_inode" "$parent_uid" "$parent_gid" "$parent_mode" >> "$manifest"
  done
}

restore_backups() {
  [[ -s "$manifest" ]] || return 0
  echo "restoring pre-rollout databases from $manifest"
  local restore_failed=0 restored_count=0
  local index source source_dir backup uid gid mode size source_hash backup_hash actual_backup_hash
  local parent_device parent_inode parent_uid parent_gid parent_mode
  while IFS=$'\t' read -r index source backup uid gid mode size source_hash backup_hash parent_device parent_inode parent_uid parent_gid parent_mode; do
    [[ "$index" == "index" ]] && continue
    [[ "$index" =~ ^[0-9]+$ && "$index" == "$restored_count" ]] || { echo "invalid rollback manifest index: $index" >&2; restore_failed=1; continue; }
    [[ "$source" == "${backup_database_inventory[$index]:-}" && "$backup" == "${expected_backups[$index]:-}" ]] || { echo "rollback manifest path mismatch at index $index" >&2; restore_failed=1; continue; }
    source_dir="$(/usr/bin/dirname "$source")"
    [[ -f "$source" && ! -L "$source" && -f "$backup" && ! -L "$backup" ]] || { echo "unsafe rollback source or backup at index $index" >&2; restore_failed=1; continue; }
    [[ "$(/usr/bin/realpath -e "$source")" == "$source" && "$(/usr/bin/realpath -e "$backup")" == "$backup" && "$(/usr/bin/dirname "$backup")" == "$backup_set" ]] || { echo "rollback path escaped fixed inventory at index $index" >&2; restore_failed=1; continue; }
    [[ -d "$source_dir" && ! -L "$source_dir" && "$(/usr/bin/realpath -e "$source_dir")" == "$source_dir" && "$(/usr/bin/stat -c %d "$source_dir")" == "$parent_device" && "$(/usr/bin/stat -c %i "$source_dir")" == "$parent_inode" && "$(/usr/bin/stat -c %u "$source_dir")" == "$parent_uid" && "$(/usr/bin/stat -c %g "$source_dir")" == "$parent_gid" && "$(/usr/bin/stat -c %a "$source_dir")" == "$parent_mode" ]] || { echo "rollback parent metadata mismatch at index $index" >&2; restore_failed=1; continue; }
    actual_backup_hash="$(/usr/bin/sha256sum "$backup" | /usr/bin/cut -d' ' -f1)"
    [[ "$source_hash" == "$backup_hash" && "$actual_backup_hash" == "$backup_hash" && "$(/usr/bin/stat -c %u "$backup")" == "$uid" && "$(/usr/bin/stat -c %g "$backup")" == "$gid" && "$(/usr/bin/stat -c %a "$backup")" == "$mode" && "$(/usr/bin/stat -c %s "$backup")" == "$size" ]] || { echo "rollback backup metadata/hash mismatch at index $index" >&2; restore_failed=1; continue; }
    if ! "$restore_cmd" --source "$source" --backup "$backup" --uid "$uid" --gid "$gid" --mode "$mode" --size "$size" --sha256 "$source_hash" --parent-device "$parent_device" --parent-inode "$parent_inode" --parent-uid "$parent_uid" --parent-gid "$parent_gid" --parent-mode "$parent_mode"; then
      echo "descriptor-based rollback failed: $source" >&2; restore_failed=1; continue
    fi
    /usr/bin/rm -f -- "${source}-wal" "${source}-shm"
    [[ "$(/usr/bin/sha256sum "$source" | /usr/bin/cut -d' ' -f1)" == "$source_hash" && "$(/usr/bin/stat -c %u "$source")" == "$uid" && "$(/usr/bin/stat -c %g "$source")" == "$gid" && "$(/usr/bin/stat -c %a "$source")" == "$mode" && "$(/usr/bin/stat -c %s "$source")" == "$size" ]] || { echo "restored database verification failed: $source" >&2; restore_failed=1; continue; }
    restored_count=$((restored_count + 1))
  done < "$manifest"
  (( restored_count == ${#backup_database_inventory[@]} )) || restore_failed=1
  (( restore_failed == 0 )) || { echo "ROLLBACK INCOMPLETE; services remain stopped" >&2; return 1; }
  echo "database rollback completed with metadata and hashes verified"
}

set_private_env_key() {
  local file="$1" key="$2" value="$3" tmp
  [[ -f "$file" && ! -L "$file" ]] || die "private environment file is missing or unsafe: $file"
  tmp="$(/usr/bin/mktemp --tmpdir="$defaults_dir" ".${key}.XXXXXX")"
  /usr/bin/awk -F= -v key="$key" '$1 != key { print }' "$file" > "$tmp"
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  /usr/bin/chmod 0600 "$tmp"
  /usr/bin/mv -f -- "$tmp" "$file"
}

prepare_health_retirement_config() {
  (( retiring_health == 1 )) || return 0
  local interactive_env="$defaults_dir/agent-bridge-interactive"
  [[ -f "$interactive_env" && ! -L "$interactive_env" ]] || die "interactive defaults are required to retire the health service"
  /usr/bin/cp -a -- "$interactive_env" "$artifact_dir/pre-health-retirement-interactive.env"
  /usr/bin/cp -a -- "$config_file" "$artifact_dir/pre-health-retirement-rollout.conf"
  if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
    /usr/bin/cp -a -- "$retired_health_defaults" "$artifact_dir/pre-health-retirement-health.env"
  fi
  if [[ -f "$retired_health_unit" && ! -L "$retired_health_unit" ]]; then
    /usr/bin/cp -a -- "$retired_health_unit" "$artifact_dir/pre-health-retirement-health.service"
  fi
  if [[ -e "$sensor_config_path" || -L "$sensor_config_path" ]]; then
    [[ -f "$sensor_config_path" && ! -L "$sensor_config_path" ]] || die "existing sensor config is unsafe"
    health_sensor_config_existed=1
    /usr/bin/cp -a -- "$sensor_config_path" "$artifact_dir/pre-health-retirement-sensors.json"
  fi

  local ingress_socket="" ingress_token="" crawler_enabled="" crawler_script="" runtime_home python_path
  if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
    resolved_env_value=""
    read_env_key "$retired_health_defaults" BRIDGE_RUN_INGRESS_SOCKET ""
    ingress_socket="$resolved_env_value"
    resolved_env_value=""
    read_env_key "$retired_health_defaults" BRIDGE_RUN_INGRESS_TOKEN ""
    ingress_token="$resolved_env_value"
  fi
  if [[ -n "$ingress_socket" ]]; then set_private_env_key "$interactive_env" BRIDGE_RUN_INGRESS_SOCKET "$ingress_socket"; fi
  if [[ -n "$ingress_token" ]]; then set_private_env_key "$interactive_env" BRIDGE_RUN_INGRESS_TOKEN "$ingress_token"; fi

  resolved_env_value=""
  read_env_key "$shared_env" HEALTH_CONTENT_CRAWLER_ENABLED ""
  crawler_enabled="$resolved_env_value"
  if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
    read_env_key "$retired_health_defaults" HEALTH_CONTENT_CRAWLER_ENABLED "$crawler_enabled"
    crawler_enabled="$resolved_env_value"
  fi
  if [[ "$crawler_enabled" == "1" ]]; then
    resolved_env_value=""
    read_env_key "$shared_env" HEALTH_CONTENT_CRAWLER_SCRIPT ""
    crawler_script="$resolved_env_value"
    if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
      read_env_key "$retired_health_defaults" HEALTH_CONTENT_CRAWLER_SCRIPT "$crawler_script"
      crawler_script="$resolved_env_value"
    fi
    runtime_home="$(/usr/bin/getent passwd "$runtime_user" | /usr/bin/cut -d: -f6)"
    [[ "$runtime_home" == /* ]] || die "runtime home is unavailable for Content Crawler sensor migration"
    [[ -n "$crawler_script" ]] || crawler_script="$runtime_home/content-crawler/scripts/health_check.py"
    python_path="$runtime_home/content-crawler/venv/bin/python3"
    /usr/bin/mkdir -p -- "$(/usr/bin/dirname "$sensor_config_path")"
    /usr/bin/python3 - "$sensor_config_path" "$python_path" "$crawler_script" <<'PY'
import json
import os
import sys
path, command, script = sys.argv[1:]
payload = {"external": []}
if os.path.exists(path):
    with open(path, encoding="utf-8") as handle:
        existing = json.load(handle)
    if not isinstance(existing, dict) or not isinstance(existing.get("external", []), list):
        raise RuntimeError("existing sensor config has invalid external list")
    payload["external"] = [
        item for item in existing.get("external", [])
        if isinstance(item, dict) and item.get("id") != "content-crawler"
    ]
payload["external"].append({
    "id": "content-crawler",
    "label": "Content Crawler health",
    "command": command,
    "args": [script],
    "timeoutMs": 30000,
})
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as handle:
    json.dump(payload, handle, indent=2)
    handle.write("\n")
os.chmod(tmp, 0o644)
os.replace(tmp, path)
PY
    /usr/bin/chmod 0644 "$sensor_config_path"
    set_private_env_key "$interactive_env" AGENT_BRIDGE_SENSOR_CONFIG "$sensor_config_path"
  fi
  health_retirement_config_prepared=1
}

restore_health_retirement_config() {
  (( health_retirement_config_prepared == 1 )) || return 0
  local interactive_env="$defaults_dir/agent-bridge-interactive"
  /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-interactive.env" "$interactive_env" || return 1
  /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-rollout.conf" "$config_file" || return 1
  if [[ -f "$artifact_dir/pre-health-retirement-health.env" ]]; then
    /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-health.env" "$retired_health_defaults" || return 1
  fi
  if [[ -f "$artifact_dir/pre-health-retirement-health.service" ]]; then
    /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-health.service" "$retired_health_unit" || return 1
    "$systemctl_cmd" daemon-reload >/dev/null 2>&1 || return 1
  fi
  if (( health_sensor_config_existed == 1 )); then
    /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-sensors.json" "$sensor_config_path" || return 1
  else
    /usr/bin/rm -f -- "$sensor_config_path" || return 1
  fi
  return 0
}

retire_health_state_after_acceptance() {
  (( retiring_health == 1 )) || return 0
  if (( health_already_retired == 0 )); then
    # reset-failed rejects a unit that is no longer loaded, so clear the
    # crash-loop state while the fragment still exists.
    "$systemctl_cmd" reset-failed agent-bridge-health.service || die "failed to clear retired health service failed state"
    "$systemctl_cmd" disable agent-bridge-health.service >/dev/null 2>&1 || die "failed to disable retired health service"
    if "$systemctl_cmd" is-enabled --quiet agent-bridge-health.service >/dev/null 2>&1; then
      die "retired health service remains enabled"
    fi
  fi
  /usr/bin/rm -f -- "$retired_health_unit" "$retired_health_defaults"
  if (( retired_health_database_present == 1 )); then
    /usr/bin/rm -f -- "$retired_health_database" "${retired_health_database}-wal" "${retired_health_database}-shm"
    [[ ! -e "$retired_health_database" && ! -L "$retired_health_database" ]] || die "retired health database could not be removed"
  elif [[ -n "$retired_health_database" ]]; then
    [[ ! -e "$retired_health_database" && ! -L "$retired_health_database" ]] || die "retired health database unexpectedly exists after acceptance"
  fi
  /usr/bin/python3 - "$config_file" "$retired_health_database" "$health_relocation_target" "$retired_health_config_database" <<'PY'
import os
import sys
path, health_db, relocation_target, config_health_db = sys.argv[1:]
drop_prefixes = ("unit=agent-bridge-health.service", "legacy_database=")
drop_exact = set()
if health_db:
    drop_exact.add(f"database={health_db}")
if relocation_target:
    drop_exact.add(f"database={relocation_target}")
if config_health_db:
    drop_exact.add(f"database={config_health_db}")
with open(path, encoding="utf-8") as handle:
    lines = handle.read().splitlines()
kept = [line for line in lines if line not in drop_exact and not any(line.startswith(prefix) for prefix in drop_prefixes)]
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as handle:
    handle.write("\n".join(kept) + "\n")
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
  local env_file tmp
  for env_file in "$shared_env" "$defaults_dir/agent-bridge-interactive"; do
    [[ -f "$env_file" && ! -L "$env_file" ]] || continue
    tmp="$(/usr/bin/mktemp --tmpdir="$defaults_dir" .retire-health-env.XXXXXX)"
    /usr/bin/awk -F= '
      $1 == "TELEGRAM_BOT_TOKEN_HEALTH" { next }
      $1 ~ /^HEALTH_/ { next }
      { print }
    ' "$env_file" > "$tmp"
    /usr/bin/chmod 0600 "$tmp"
    /usr/bin/mv -f -- "$tmp" "$env_file"
  done
  "$systemctl_cmd" daemon-reload
  if (( health_already_retired == 1 )); then
    echo "persisted converged rollout inventory for already-absent retired health service"
  fi
  record_phase HEALTH_STATE_RETIRED
}

verify_legacy_outward_after_start() {
  (( release_mode == 1 )) || return 0
  [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]] || return 0
  local worker="agent-bridge-outward-capacity.service"
  if [[ -f "$current_pointer/scripts/install-outward-capacity.sh" ]]; then
    [[ -f "$systemd_unit_dir/$worker" && ! -L "$systemd_unit_dir/$worker" ]] ||
      { echo "legacy outward capacity unit missing after activation" >&2; return 1; }
    "$systemctl_cmd" is-active --quiet "$worker" ||
      { echo "legacy outward capacity worker did not start" >&2; return 1; }
  elif "$systemctl_cmd" is-active --quiet "$worker"; then
    echo "legacy outward capacity worker remained active after rollback" >&2
    return 1
  fi
}

restore_previous_release_and_start() {
  (( release_mode == 1 )) || return 0
  restore_health_retirement_config || { echo "health retirement config rollback failed" >&2; return 1; }
  restore_standalone_native_actors || { echo "standalone native actor configuration rollback failed" >&2; return 1; }
  local -a recovery_units=("${rollback_units[@]}")
  [[ "$previous_pointer_target" =~ ^[0-9a-f]{40}$ ]] || { echo "previous release pointer target is unavailable" >&2; return 1; }
  record_recovery_phase POINTER_ROLLBACK_STARTED || return 1
  local current_recovery_target
  current_recovery_target="$(/usr/bin/readlink -- "$current_pointer")" || { echo "current release pointer cannot be read during recovery" >&2; recontain_after_recovery_failure; return 1; }
  if [[ "$current_recovery_target" == "$previous_pointer_target" ]]; then
    "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --converge-active-host-components || { recontain_after_recovery_failure; return 1; }
  elif [[ "$current_recovery_target" == "$expected_commit" ]]; then
    "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$previous_pointer_target" || { recontain_after_recovery_failure; return 1; }
  else
    echo "current release pointer mismatch during recovery: expected active target $expected_commit or previous target $previous_pointer_target, got $current_recovery_target" >&2
    recontain_after_recovery_failure
    return 1
  fi
  if [[ "$(/usr/bin/readlink -- "$current_pointer")" != "$previous_pointer_target" ]]; then
    echo "previous release pointer verification failed" >&2
    recontain_after_recovery_failure
    return 1
  fi
  record_recovery_phase POINTER_ROLLED_BACK || return 1
  echo "restarting verified previous release commit=$previous_pointer_target"
  "$systemctl_cmd" reset-failed "${recovery_units[@]}" || { recontain_after_recovery_failure; return 1; }
  declare -A recovery_restart_baseline=()
  for unit in "${recovery_units[@]}"; do
    if ! recovery_restart_baseline[$unit]="$( "$systemctl_cmd" show "$unit" --property=NRestarts --value )" \
      || [[ ! "${recovery_restart_baseline[$unit]}" =~ ^[0-9]+$ ]]; then
      echo "invalid recovery NRestarts baseline for $unit" >&2
      recontain_after_recovery_failure
      return 1
    fi
  done
  local recovery_since startup_errors current_restarts recovery_evidence recovery_queue_evidence
  local -a recovery_journal_args=()
  for unit in "${recovery_units[@]}"; do recovery_journal_args+=(-u "$unit"); done
  recovery_since="$(/usr/bin/date -u '+%Y-%m-%d %H:%M:%S UTC')"
  record_recovery_phase PREVIOUS_RELEASE_STARTING || return 1
  unfence_sqlite_files || { recontain_after_recovery_failure; return 1; }
  "$systemctl_cmd" start "${recovery_units[@]}" || { recontain_after_recovery_failure; return 1; }
  for unit in "${recovery_units[@]}"; do assert_service_active "$unit" || { recontain_after_recovery_failure; return 1; }; done
  (( smoke_delay > 0 )) && /usr/bin/sleep "$smoke_delay"
  verify_legacy_outward_after_start || { recontain_after_recovery_failure; return 1; }
  for unit in "${recovery_units[@]}"; do assert_service_active "$unit" || { recontain_after_recovery_failure; return 1; }; done
  startup_errors="$($journalctl_cmd --since "$recovery_since" --priority err --no-pager "${recovery_journal_args[@]}" 2>&1)" || { recontain_after_recovery_failure; return 1; }
  [[ -z "$startup_errors" || "$startup_errors" == "-- No entries --" ]] || { echo "previous release journal smoke failed" >&2; recontain_after_recovery_failure; return 1; }
  for unit in "${recovery_units[@]}"; do
    if ! current_restarts="$($systemctl_cmd show "$unit" --property=NRestarts --value)" \
      || [[ ! "$current_restarts" =~ ^[0-9]+$ ]]; then
      echo "invalid recovery NRestarts reading for $unit" >&2
      recontain_after_recovery_failure
      return 1
    fi
    if [[ "$current_restarts" != "${recovery_restart_baseline[$unit]}" ]]; then
      echo "previous release restart stability failed" >&2
      recontain_after_recovery_failure
      return 1
    fi
  done
  recovery_evidence="$artifact_dir/recovery-acceptance-evidence.json"
  run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${recovery_db_args[@]}" > "$recovery_evidence" || { recontain_after_recovery_failure; return 1; }
  if ! hash_evidence_file "$recovery_evidence"; then
    echo "recovery acceptance evidence hashing failed" >&2
    recontain_after_recovery_failure
    return 1
  fi
  recovery_queue_evidence="$artifact_dir/recovery-queue-evidence.json"
  run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${recovery_db_args[@]}" > "$recovery_queue_evidence" || { recontain_after_recovery_failure; return 1; }
  if ! hash_evidence_file "$recovery_queue_evidence"; then
    echo "recovery queue evidence hashing failed" >&2
    recontain_after_recovery_failure
    return 1
  fi
  record_recovery_phase PREVIOUS_RELEASE_ACCEPTED || return 1
  recovery_running=1
  return 0
}

hash_evidence_file() {
  local evidence_file="$1" sidecar="${1%.json}.sha256"
  [[ -f "$evidence_file" && ! -L "$evidence_file" ]] || return 1
  if (( test_mode == 1 )) && [[ "${FAKE_FAIL_RECOVERY_EVIDENCE_HASH:-}" == 1 && "$evidence_file" == *recovery-* ]]; then
    return 1
  fi
  /usr/bin/sha256sum "$evidence_file" > "$sidecar" || return 1
  [[ -f "$sidecar" && ! -L "$sidecar" && -s "$sidecar" ]]
}

record_phase() {
  local phase_name="$1"
  if (( test_mode == 1 )) && [[ "$phase_name" == FAILED_RESTORED && "${FAKE_FAIL_TERMINAL_RECOVERY_LEDGER:-}" == 1 ]]; then
    return 1
  fi
  if (( test_mode == 1 )) && [[ "$phase_name" == COMPLETE && "${FAKE_FAIL_COMPLETE_LEDGER:-}" == 1 ]]; then
    return 1
  fi
  printf 'phase=%s timestamp=%s\n' "$phase_name" "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" >> "$phase_ledger"
  /usr/bin/sha256sum "$phase_ledger" > "$phase_ledger.sha256"
}

# Keep the newest proven terminal rollout. Older proven terminal evidence and
# its matching backup set are removed before disk admission. This preserves an
# auditable completed cohort without allowing retained backup copies to
# deadlock the next rollback-safe rollout. Ambiguous, in-progress, and
# sentinel-referenced artifacts are never deleted.
ROLLOUT_TERMINAL_RETENTION_COUNT=1
ROLLOUT_EVIDENCE_BUDGET_BYTES=16777216
ROLLOUT_SAFETY_RESERVE_BYTES=268435456
ROLLOUT_SYSTEM_CONFIG_BUDGET_BYTES=1048576
ROLLOUT_RELEASE_COMMIT_BUDGET_BYTES=1048576

rollout_artifact_has_last_phase() {
  local dir="$1" pattern="$2" ledger="$1/phase-ledger.log" last
  [[ -f "$ledger" && ! -L "$ledger" && -f "$ledger.sha256" && ! -L "$ledger.sha256" ]] || return 1
  /usr/bin/sha256sum -c "$ledger.sha256" >/dev/null 2>&1 || return 1
  last="$(/usr/bin/grep '^phase=' "$ledger" | /usr/bin/tail -n 1 || true)"
  [[ "$last" =~ ^phase=($pattern)\  ]]
}

rollout_artifact_is_terminal() {
  rollout_artifact_has_last_phase "$1" 'COMPLETE|FAILED_RESTORED|PRE_BACKUP_RECOVERED'
}

remove_named_child_directory() {
  local root="$1" name="$2" target canonical root_canonical
  target="$root/$name"
  [[ -d "$target" && ! -L "$target" ]] || return 1
  canonical="$(/usr/bin/realpath -e -- "$target")"
  root_canonical="$(/usr/bin/realpath -e -- "$root")"
  [[ "$canonical" == "$root_canonical/$name" ]] || return 1
  /usr/bin/rm -rf -- "$canonical"
}

prune_rollout_retention() {
  local retention_count="$ROLLOUT_TERMINAL_RETENTION_COUNT"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_RETENTION_COUNT:-}" ]] && retention_count="$AGENT_BRIDGE_ROLLOUT_RETENTION_COUNT"
  [[ "$retention_count" =~ ^[1-9][0-9]*$ ]] || die "rollout retention must preserve at least one qualified restore point"
  local -a terminal=() refused=()
  local entry base
  while IFS= read -r entry; do
    [[ -n "$entry" ]] || continue
    [[ -d "$entry" && ! -L "$entry" ]] || continue
    base="$(/usr/bin/basename -- "$entry")"
    [[ "$base" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{40}$ ]] || continue
    # The running attempt is non-terminal before admission, but after
    # acceptance it becomes the newest proven restore point. Include it
    # then so superseded terminal backups can be pruned immediately.
    if [[ "$entry" == "$artifact_dir" ]] && ! rollout_artifact_is_terminal "$entry"; then
      continue
    fi
    if rollout_artifact_is_terminal "$entry"; then
      terminal+=("$base")
    elif rollout_artifact_has_last_phase "$entry" PRECONDITION_FAILED \
      && [[ ! -e "$backup_dir/$base" && ! -L "$backup_dir/$base" ]]; then
      refused+=("$base")
    fi
  done < <(/usr/bin/find "$log_dir" -mindepth 1 -maxdepth 1 -type d -print | /usr/bin/sort)
  # Refused attempts never stopped a service or wrote a backup, so their
  # evidence is pruned separately and never displaces a completed cohort.
  local refused_pruned=0 refused_index
  for (( refused_index=0; refused_index < ${#refused[@]} - retention_count; refused_index++ )); do
    remove_named_child_directory "$log_dir" "${refused[$refused_index]}" || die "failed to prune refused rollout evidence: ${refused[$refused_index]}"
    refused_pruned=$((refused_pruned + 1))
  done
  echo "rollout refused-attempt retention pruned=${refused_pruned}"
  local pruned=0 retained=${#terminal[@]} reclaimed_bytes=0 backup_bytes
  if (( ${#terminal[@]} > retention_count )); then
    local index name backup
    local remove_until=$(( ${#terminal[@]} - retention_count ))
    for (( index=0; index<remove_until; index++ )); do
      name="${terminal[$index]}"
      if [[ "$name" == "$(/usr/bin/basename -- "$artifact_dir")" ]]; then
        echo "rollout retention protected_backup=$name reason=current_accepted_attempt"
        continue
      fi
      backup="$backup_dir/$name"
      # Remove data first, evidence last. If backup cleanup is interrupted,
      # the verified ledger must remain for a later safe retry.
      if [[ -e "$backup" || -L "$backup" ]]; then
        if [[ ! -d "$backup" || -L "$backup" ]]; then
          echo "rollout retention protected_backup=$name reason=unsafe_backup_path"
          continue
        fi
        backup_bytes="$(/usr/bin/du -sb -- "$backup" 2>/dev/null | /usr/bin/cut -f1)"
        remove_named_child_directory "$backup_dir" "$name" || die "failed to prune proven terminal rollout backup: $name"
        [[ "$backup_bytes" =~ ^[0-9]+$ ]] && reclaimed_bytes=$((reclaimed_bytes + backup_bytes))
      fi
      remove_named_child_directory "$log_dir" "$name" || die "failed to prune proven terminal rollout evidence: $name"
      pruned=$((pruned + 1))
    done
    retained=$(( ${#terminal[@]} - pruned ))
  fi
  echo "rollout retention pruned=${pruned} retained_terminal=${retained} reclaimed_backup_bytes=${reclaimed_bytes}"
  # Historical backup cohorts without verified terminal evidence remain.
  # Name exact ambiguous cohorts for a later bounded recovery audit.
  local protected_count=0
  local held_name held_path
  for held_path in "$backup_dir"/*; do
    [[ -d "$held_path" && ! -L "$held_path" ]] || continue
    held_name="$(/usr/bin/basename -- "$held_path")"
    [[ "$held_name" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{40}$ ]] || continue
    if ! rollout_artifact_is_terminal "$log_dir/$held_name"; then
      echo "rollout retention protected_backup=$held_name reason=terminal_evidence_missing_or_invalid"
      protected_count=$((protected_count + 1))
    fi
  done
  echo "rollout retention protected_ambiguous_count=${protected_count}"
}

# The active pointer is the only rollback baseline for this transaction.  The
# target has already been staged and is needed for activation.  Every other
# immutable release is disposable only when it proves its own identity and is
# not referenced by an in-progress host-component preparation receipt.
# A host-component preparation receipt protects its release while a rollout
# is in progress. After acceptance only the new active release and the
# rollback release can be activated again, so other receipts are retired and
# their releases become reclaimable (#1100). Without this every activated
# release kept its receipt and immutable release retention never pruned.
retire_superseded_host_component_receipts() {
  (( release_mode == 1 )) || return 0
  local receipts="$release_root/.host-components-prepared" entry name retired=0
  [[ -d "$receipts" && ! -L "$receipts" ]] || { echo "host component receipt retirement retired=0"; return 0; }
  while IFS= read -r entry; do
    name="$(/usr/bin/basename -- "$entry" .json)"
    [[ "$(/usr/bin/basename -- "$entry")" == "$name.json" && "$name" =~ ^[0-9a-f]{40}$ ]] || continue
    [[ "$name" != "$expected_commit" && "$name" != "$previous_pointer_target" ]] || continue
    [[ -f "$entry" && ! -L "$entry" ]] || continue
    /usr/bin/rm -f -- "$entry" || return 1
    retired=$((retired + 1))
  done < <(/usr/bin/find "$receipts" -mindepth 1 -maxdepth 1 -type f -name '*.json' -print | /usr/bin/sort)
  echo "host component receipt retirement retired=${retired} retained_active=${expected_commit} retained_rollback=${previous_pointer_target}"
}

prune_immutable_release_retention() {
  (( release_mode == 1 )) || return 0
  local entry name manifest receipt manifest_commit unsafe_entry unsafe_owner pruned=0
  while IFS= read -r entry; do
    [[ -d "$entry" && ! -L "$entry" ]] || continue
    name="$(/usr/bin/basename -- "$entry")"
    [[ "$name" =~ ^[0-9a-f]{40}$ ]] || continue
    [[ "$name" != "$pointer_target" && "$name" != "$expected_commit" ]] || continue
    receipt="$release_root/.host-components-prepared/$name.json"
    [[ ! -e "$receipt" && ! -L "$receipt" ]] || continue
    manifest="$entry/manifest.json"
    [[ -f "$manifest" && ! -L "$manifest" ]] || continue
    manifest_commit="$(/usr/bin/grep -m1 -oE '"commit"[[:space:]]*:[[:space:]]*"[0-9a-f]{40}"' "$manifest" | /usr/bin/sed -E 's/.*"([0-9a-f]{40})"/\1/')"
    [[ "$manifest_commit" == "$name" ]] || continue
    unsafe_entry="$(/usr/bin/find "$entry" \( -type f -o -type d \) -perm /222 -print -quit)"
    unsafe_owner="$(/usr/bin/find "$entry" \( -type f -o -type d \) ! -uid "$secure_owner_uid" -print -quit)"
    [[ -z "$unsafe_entry" && -z "$unsafe_owner" ]] || continue
    /usr/bin/chmod -R u+w -- "$entry" || die "failed to make immutable release removable: $name"
    remove_named_child_directory "$release_root" "$name" || die "failed to prune unreferenced immutable release: $name"
    local provenance="$release_root/.${name}.staging-provenance.json"
    if [[ -e "$provenance" || -L "$provenance" ]]; then
      [[ -f "$provenance" && ! -L "$provenance" ]] || die "unsafe staging provenance for pruned release: $name"
      /usr/bin/rm -f -- "$provenance" || die "failed to prune provenance for immutable release: $name"
    fi
    pruned=$((pruned + 1))
  done < <(/usr/bin/find "$release_root" -mindepth 1 -maxdepth 1 -type d -print | /usr/bin/sort)
  echo "immutable release retention pruned=${pruned} retained_active=${pointer_target} retained_target=${expected_commit}"
}

prune_host_component_retention() {
  (( release_mode == 1 )) || return 0
  local active
  active="$(/usr/bin/readlink -- "$current_pointer" 2>/dev/null || true)"
  if [[ "$active" != "$expected_commit" || ! "$previous_pointer_target" =~ ^[0-9a-f]{40}$ || "$previous_pointer_target" == "$expected_commit" \
    || ! -d "$release_root/$previous_pointer_target" ]]; then
    echo "host component retention skipped reason=release_pins_ambiguous"
    return 0
  fi
  local helper="$release_root/$expected_commit/scripts/host-component-retention.sh"
  if [[ ! -f "$helper" || -L "$helper" ]] || ! ( validate_secure_path "$helper" file ); then
    echo "host component retention skipped reason=accepted_release_helper_unavailable"
    return 0
  fi
  # shellcheck source=scripts/host-component-retention.sh
  source "$helper"
  local unit
  local -a retention_env_files=("$shared_env" "$release_env")
  for unit in "${units[@]}"; do retention_env_files+=("$defaults_dir/${unit%.service}"); done
  prune_host_component_versions agy "$(agy_component_root)/components" remove_agy_version_directory agy_version_dir_is_managed \
    "$release_root/$expected_commit" "$release_root/$previous_pointer_target"
  local runtime_home
  runtime_home="$(resolve_runtime_home 2>/dev/null)" || { echo "host component retention skipped provider=cursor reason=runtime_home_unavailable"; return 0; }
  prune_host_component_versions cursor "$runtime_home/.local/share/agent-bridge/cursor-acp/versions" remove_runtime_child_directory cursor_version_dir_is_managed \
    "$release_root/$expected_commit" "$release_root/$previous_pointer_target" "$runtime_home/.local/bin/cursor-agent"
}

# Bundled Skills live in the runtime user's shared Skills home, which a release
# swap never touches. After acceptance, bring installed bundled-owned Skills in
# line with the accepted release. User-owned and locally edited Skills are left
# alone by the manager. This is hygiene: it never fails the accepted rollout.
reconcile_bundled_skills_after_acceptance() {
  (( release_mode == 1 )) || return 0
  local release_dir="$release_root/$expected_commit" runtime_home tsx manager output
  tsx="$release_dir/node_modules/tsx/dist/cli.mjs"
  manager="$release_dir/scripts/skill-manager.ts"
  if [[ ! -f "$tsx" || -L "$tsx" || ! -f "$manager" || -L "$manager" ]]; then
    echo "bundled skill reconciliation skipped reason=skill_manager_unavailable"
    return 0
  fi
  runtime_home="$(resolve_runtime_home 2>/dev/null)" || { echo "bundled skill reconciliation skipped reason=runtime_home_unavailable"; return 0; }
  if output="$(run_as_runtime /usr/bin/env -C "$runtime_home" HOME="$runtime_home" SHARED_MEMORY_HOME="$runtime_home" "$node_bin" "$tsx" "$manager" reconcile-bundled 2>&1)"; then
    echo "bundled skill reconciliation complete: $(printf '%s' "$output" | /usr/bin/tr -s '[:space:]' ' ' | /usr/bin/cut -c1-600)"
  else
    echo "bundled skill reconciliation failed (non-fatal): $(printf '%s' "$output" | /usr/bin/tr -s '[:space:]' ' ' | /usr/bin/cut -c1-600)" >&2
  fi
  return 0
}

regular_file_bytes() {
  local path="$1"
  if [[ ! -e "$path" && ! -L "$path" ]]; then
    printf '0'
    return 0
  fi
  [[ -f "$path" && ! -L "$path" ]] || die "disk admission cannot measure a non-regular path"
  /usr/bin/stat -c %s -- "$path"
}

# Managed host components are charged to their actual destination
# filesystem, never a single hardcoded root. Cursor installs beneath the
# runtime user's home directory; every other managed component installs
# beneath the root-owned /opt/agent-bridge/host-components tree.
resolve_runtime_home() {
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_RUNTIME_HOME:-}" ]]; then
    printf '%s' "${AGENT_BRIDGE_ROLLOUT_RUNTIME_HOME}"
    return 0
  fi
  local home
  home="$(/usr/bin/getent passwd "$runtime_user" | /usr/bin/cut -d: -f6)"
  [[ "$home" == /* ]] || die "runtime user home directory is unavailable for host-component admission"
  printf '%s' "$home"
}

ROLLOUT_HOST_COMPONENT_ROOT="${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_ROOT:-/opt/agent-bridge/host-components}"

# The Agy installer's own root, including its supported override, so retention
# and installation always resolve the same directory.
agy_component_root() {
  printf '%s' "${AGENT_BRIDGE_AGY_ACP_ROOT:-$ROLLOUT_HOST_COMPONENT_ROOT/agy-acp}"
}

host_component_root_for() {
  local id="$1"
  if [[ "$id" == cursor-acp ]]; then
    resolve_runtime_home
  else
    printf '%s' "$ROLLOUT_HOST_COMPONENT_ROOT"
  fi
}

# Prints "<id>\t<installer>\t<phase_protocol 0|1>" for every host component a
# release declares.
parse_release_host_components() {
  local release_dir="$1"
  [[ -f "$release_dir/package.json" && ! -L "$release_dir/package.json" ]] || die "release package manifest is missing: $release_dir"
  /usr/bin/python3 - "$release_dir/package.json" <<'PY'
import json, sys
manifest = json.load(open(sys.argv[1], encoding="utf-8"))
components = manifest.get("agentBridge", {}).get("hostComponents", [])
if not isinstance(components, list):
    raise SystemExit("host component manifest is malformed")
for component in components:
    if not isinstance(component, dict):
        raise SystemExit("host component manifest is malformed")
    component_id = component.get("id")
    installer = component.get("installer")
    if not isinstance(component_id, str) or not component_id:
        raise SystemExit("host component manifest entry is missing an id")
    if not isinstance(installer, str) or not installer.startswith("scripts/") or ".." in installer.split("/"):
        raise SystemExit("host component installer path is unsafe")
    phase = 1 if component.get("phase_protocol") == 1 else 0
    print(f"{component_id}\t{installer}\t{phase}")
PY
}

# Cursor's installer enforces its unprivileged-runtime-user boundary on
# every invocation, including this measurement call - never invoke it as
# root.
host_component_required_bytes() {
  local release_dir="$1" installer="$2" id="$3" bytes
  [[ -f "$release_dir/$installer" && ! -L "$release_dir/$installer" ]] || die "host component installer is missing: $release_dir/$installer"
  if [[ "$id" == cursor-acp ]]; then
    bytes="$(run_as_runtime /usr/bin/env "AGENT_BRIDGE_CURSOR_ACP_USER=$runtime_user" /usr/bin/bash "$release_dir/$installer" --print-required-bytes)" || die "host component byte preflight failed: $release_dir/$installer"
  else
    bytes="$(/usr/bin/bash "$release_dir/$installer" --print-required-bytes)" || die "host component byte preflight failed: $release_dir/$installer"
  fi
  bytes="${bytes//$'\n'/}"
  [[ "$bytes" =~ ^[0-9]+$ ]] || die "host component byte preflight was not numeric: $release_dir/$installer"
  printf '%s' "$bytes"
}

# Where a component's payload actually lives on disk, for measuring an
# already-installed legacy footprint. Must track each installer's own
# managed root exactly - install-cursor-acp.sh has always installed beneath
# the runtime user's home (~/.local/share/agent-bridge/cursor-acp), never
# under the root-owned /opt tree that host_component_root_for's admission
# bucket otherwise defaults to for every other component.
legacy_host_component_installed_root() {
  local id="$1"
  if [[ "$id" == cursor-acp ]]; then
    printf '%s/.local/share/agent-bridge/cursor-acp' "$(resolve_runtime_home)"
  elif [[ "$id" == agy-acp ]]; then
    agy_component_root
  else
    printf '%s/%s' "$ROLLOUT_HOST_COMPONENT_ROOT" "$id"
  fi
}

# A legacy (pre-phase-protocol) previous release must never be invoked with
# invented prepare/commit semantics. Its rollback allocation is instead
# conservatively bounded from the bytes it already occupies on its actual
# installed root - the same footprint a from-scratch reinstall would need
# to stage alongside, scaled by the same safety factor the phased
# installers apply to a remote archive's Content-Length. When nothing is
# installed yet there is nothing safe to bound, so admission must refuse
# rather than guess.
legacy_host_component_reserve_bytes() {
  local id="$1" root
  root="$(legacy_host_component_installed_root "$id")" || exit 1
  # A legacy component that has never created its managed root has no
  # rollback footprint to reserve. This is distinct from an unsafe or
  # uninspectable root: a dangling symlink still fails closed below.
  if [[ ! -e "$root" && ! -L "$root" ]]; then
    printf '0'
    return 0
  fi
  local safety_factor="${AGENT_BRIDGE_ROLLOUT_LEGACY_HOST_COMPONENT_SAFETY_FACTOR:-4}"
  [[ "$safety_factor" =~ ^[0-9]+$ ]] || die "legacy host component safety factor is not numeric"
  /usr/bin/python3 - "$root" "$safety_factor" <<'PY'
import os, stat, sys
root, factor = sys.argv[1], int(sys.argv[2])
if not os.path.isdir(root) or os.path.islink(root):
    print("unbounded")
    raise SystemExit(0)
total = 0
for current, _dirs, files in os.walk(root, followlinks=False):
    for name in files:
        path = os.path.join(current, name)
        try:
            info = os.lstat(path)
        except OSError:
            print("unbounded")
            raise SystemExit(0)
        if not stat.S_ISREG(info.st_mode):
            continue
        total += info.st_size
print(total * factor)
PY
}

# Prints "<destination-path>\t<bytes>\t<category>" lines for one release's
# declared host components. Legacy (non-phased) entries are tolerated only
# for the previous release and are never executed with phase semantics.
# A process-substitution consumer (`< <(cmd)`) runs `cmd` in its own
# unmonitored subshell - a `die` inside it would only exit that subshell,
# silently truncating the loop instead of aborting the rollout. Every call
# here that can fail closed is therefore captured into a variable first and
# explicitly checked, then read back via a here-string (no extra subshell).
host_component_requirement_lines() {
  local release_dir="$1" label="$2" id installer phase_protocol dest bytes parsed
  parsed="$(parse_release_host_components "$release_dir")" || die "release host component manifest is malformed: $release_dir"
  [[ -n "$parsed" ]] || return 0
  while IFS=$'\t' read -r id installer phase_protocol; do
    [[ -n "$id" ]] || continue
    dest="$(host_component_root_for "$id")" || exit 1
    if (( phase_protocol == 1 )); then
      bytes="$(host_component_required_bytes "$release_dir" "$installer" "$id")" || exit 1
    else
      [[ "$label" == previous ]] || die "release does not declare phased host-component preparation support: $id"
      bytes="$(legacy_host_component_reserve_bytes "$id")" || exit 1
      [[ "$bytes" != unbounded ]] || die "cannot conservatively bound legacy host component rollback allocation for $id; refusing before containment"
    fi
    printf '%s\t%s\t%s\n' "$dest" "$bytes" "host_component_${label}_${id}"
  done <<< "$parsed"
}

# Aggregate requirement lines covering every host component this rollout
# transaction can still touch (target preparation plus previous-release
# rollback), or the raw test override that bypasses invoking real
# installers.
host_component_disk_requirement_lines() {
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES:-}" ]]; then
    [[ "${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES}" =~ ^[0-9]+$ ]] || die "host component byte hook is not numeric"
    (( AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES == 0 )) && return 0
    # IFS=$'\t' read (the only consumer of these lines) treats tab as IFS
    # whitespace and strips a leading empty field, so the destination must
    # never be empty - release_root is unset outside release mode.
    printf '%s\t%s\t%s\n' "${release_root:-.}" "${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES}" host_component
    return 0
  fi
  (( release_mode == 1 )) || return 0
  [[ "$previous_pointer_target" =~ ^[0-9a-f]{40}$ ]] || die "previous release pointer target is unavailable for host-component admission"
  host_component_requirement_lines "$project_dir" target
  host_component_requirement_lines "$release_root/$previous_pointer_target" previous
}

# True only when every component the previous release declares already
# understands prepare/commit - the sole condition under which it is safe
# to invoke its installer with phase semantics at all.
previous_release_host_components_are_phased() {
  local id installer phase_protocol parsed
  parsed="$(parse_release_host_components "$release_root/$previous_pointer_target")" \
    || die "previous release host component manifest is malformed: $release_root/$previous_pointer_target"
  [[ -n "$parsed" ]] || return 0
  while IFS=$'\t' read -r id installer phase_protocol; do
    [[ -n "$id" ]] || continue
    (( phase_protocol == 1 )) || return 1
  done <<< "$parsed"
  return 0
}

# Shared by admit_host_preparation and admit_rollout_disk (dynamic bash
# scoping makes each caller's own `local -A device_*` arrays visible here).
add_disk_requirement() {
  local path="$1" bytes="$2" category="$3" device
  [[ "$bytes" =~ ^[0-9]+$ ]] || die "disk admission requirement is not numeric: $category"
  (( bytes == 0 )) && return 0
  device="$(filesystem_identity "$path")"
  device_required[$device]=$(( ${device_required[$device]:-0} + bytes ))
  [[ -n "${device_path[$device]:-}" ]] || device_path[$device]="$path"
  device_categories[$device]="${device_categories[$device]:-}${device_categories[$device]:+,}$category=$bytes"
}

filesystem_identity() {
  local path="$1" probe="$1"
  while [[ ! -e "$probe" && ! -L "$probe" ]]; do
    probe="$(/usr/bin/dirname -- "$probe")"
    [[ "$probe" != "/" ]] || break
  done
  [[ -d "$probe" && ! -L "$probe" ]] || die "disk admission cannot identify destination filesystem: $path"
  /usr/bin/stat -c %d -- "$probe" || die "disk admission cannot identify destination filesystem: $path"
}

measure_available_bytes() {
  local path="$1"
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES_COMMAND:-}" ]]; then
    local command_bytes
    command_bytes="$("${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES_COMMAND}" "$path")" || die "available byte command failed"
    command_bytes="${command_bytes//$'\n'/}"
    [[ "$command_bytes" =~ ^[0-9]+$ ]] || die "available byte command did not return an integer"
    printf '%s' "$command_bytes"
    return 0
  fi
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES:-}" ]]; then
    [[ "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES}" =~ ^[0-9]+$ ]] || die "available byte hook is not numeric"
    printf '%s' "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES}"
    return 0
  fi
  local probe="$path"
  while [[ ! -e "$probe" && ! -L "$probe" ]]; do probe="$(/usr/bin/dirname -- "$probe")"; done
  local available
  available="$(/usr/bin/df -B1 --output=avail -- "$probe" | /usr/bin/tail -n 1 | /usr/bin/tr -d '[:space:]')" || die "unable to measure available disk"
  [[ "$available" =~ ^[0-9]+$ ]] || die "unable to measure available disk"
  printf '%s' "$available"
}

admit_rollout_disk() {
  local database backup_bytes=0 slack_bytes=0 main_bytes wal_bytes migration_bytes migration_class
  local evidence_bytes="$ROLLOUT_EVIDENCE_BUDGET_BYTES"
  local reserve_bytes="$ROLLOUT_SAFETY_RESERVE_BYTES"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES:-}" ]] && reserve_bytes="${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES}"
  [[ "$reserve_bytes" =~ ^[0-9]+$ && "$evidence_bytes" =~ ^[0-9]+$ ]] || die "disk admission budget is not numeric"
  local post_checkpoint relocation_bytes=0
  local -A device_required=() device_available=() device_path=() device_categories=()
  disk_shortfall_device=""
  disk_shortfall_bytes=0
  disk_shortfall_available=0
  local insufficient_devices=0
  for database in "${databases[@]}"; do
    main_bytes="$(regular_file_bytes "$database")"
    wal_bytes="$(regular_file_bytes "${database}-wal")"
    regular_file_bytes "${database}-shm" >/dev/null
    # Checkpoint can grow the main file by the WAL before the WAL is removed.
    # The backup and the restore temporary are both that post-checkpoint size.
    post_checkpoint=$((main_bytes + wal_bytes))
    backup_bytes=$((backup_bytes + post_checkpoint))
    slack_bytes=$((slack_bytes + wal_bytes))
    migration_class="${migration_growth_by_database[$database]:-}"
    case "$migration_class" in
      copy) migration_bytes="$post_checkpoint" ;;
      none) migration_bytes=0 ;;
      *) die "migration growth contract is missing for $database" ;;
    esac
    add_disk_requirement "$(/usr/bin/dirname -- "$database")" "$wal_bytes" checkpoint_slack
    add_disk_requirement "$(/usr/bin/dirname -- "$database")" "$migration_bytes" migration_growth
    add_disk_requirement "$(/usr/bin/dirname -- "$database")" "$post_checkpoint" restore_scratch
    add_disk_requirement "$backup_dir" "$post_checkpoint" database_backup
  done
  local restore_bytes="$backup_bytes"
  if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
    relocation_bytes="$(regular_file_bytes "$health_relocation_source")"
    add_disk_requirement "$(/usr/bin/dirname -- "$health_relocation_target")" "$relocation_bytes" health_relocation
  fi
  add_disk_requirement "$log_dir" "$evidence_bytes" evidence
  # Contained publication writes only bounded temporary unit/pointer/receipt
  # files. Charge their actual destination filesystems explicitly.
  add_disk_requirement "$systemd_dir" "$ROLLOUT_SYSTEM_CONFIG_BUDGET_BYTES" system_config
  if (( release_mode == 1 )); then
    add_disk_requirement "$release_root" "$ROLLOUT_RELEASE_COMMIT_BUDGET_BYTES" release_commit
  fi
  # Host components are charged to their own real destination filesystem
  # (Cursor to the runtime user's home, everything else to the managed
  # /opt root) rather than a single assumed release-filesystem estimate.
  local host_dest host_bytes host_category host_lines
  host_lines="$(host_component_disk_requirement_lines)" || die "host component disk requirement enumeration failed"
  while IFS=$'\t' read -r host_dest host_bytes host_category; do
    [[ -n "$host_dest" ]] || continue
    add_disk_requirement "$host_dest" "$host_bytes" "$host_category"
  done <<< "$host_lines"
  local device available required
  for device in "${!device_required[@]}"; do
    required=$(( device_required[$device] + reserve_bytes ))
    available="$(measure_available_bytes "${device_path[$device]}")" || die "unable to measure available disk"
    [[ "$available" =~ ^[0-9]+$ ]] || die "unable to measure available disk"
    device_available[$device]="$available"
    echo "disk admission device=$device path=${device_path[$device]} available=$available required=$required reserve=$reserve_bytes categories=${device_categories[$device]}"
    if (( available < required )); then
      echo "disk admission shortfall on device=$device: available=$available required=$required" >&2
      insufficient_devices=$((insufficient_devices + 1))
      disk_shortfall_device="$device"
      disk_shortfall_bytes=$((required - available))
      disk_shortfall_available="$available"
    fi
  done
  if (( insufficient_devices > 0 )); then
    (( insufficient_devices == 1 )) || disk_shortfall_device=""
    return 1
  fi
  record_phase DISK_ADMITTED || die "disk admission evidence could not be recorded"
}

admit_host_preparation() {
  (( release_mode == 1 )) || return 0
  local reserve_bytes="$ROLLOUT_SAFETY_RESERVE_BYTES"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES:-}" ]] && reserve_bytes="${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES}"
  [[ "$reserve_bytes" =~ ^[0-9]+$ ]] || die "disk admission budget is not numeric"
  local -A device_required=() device_available=() device_path=() device_categories=()
  local host_dest host_bytes host_category host_lines
  host_lines="$(host_component_disk_requirement_lines)" || die "host component disk requirement enumeration failed"
  while IFS=$'\t' read -r host_dest host_bytes host_category; do
    [[ -n "$host_dest" ]] || continue
    add_disk_requirement "$host_dest" "$host_bytes" "$host_category"
  done <<< "$host_lines"
  local device available required
  for device in "${!device_required[@]}"; do
    required=$(( device_required[$device] + reserve_bytes ))
    available="$(measure_available_bytes "${device_path[$device]}")"
    device_available[$device]="$available"
    echo "host preparation admission device=$device path=${device_path[$device]} available=$available required=$required reserve=$reserve_bytes categories=${device_categories[$device]}"
    (( available >= required )) || die "insufficient disk for host-component preparation on device=$device: available=$available required=$required"
  done
  record_phase HOST_PREPARATION_ADMITTED
}

# Only existing freelist pages on the refused device justify an offline VACUUM.
# The candidate inventory is pinned by the already-validated DB preflight.
select_disk_rescue_compaction() {
  [[ -n "$disk_shortfall_device" && "$disk_shortfall_bytes" =~ ^[1-9][0-9]*$ ]] || return 1
  local reserve_bytes="$ROLLOUT_SAFETY_RESERVE_BYTES"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES:-}" ]] && reserve_bytes="$AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES"
  local candidates="$artifact_dir/sqlite-compaction-candidates.txt" backup_device
  backup_device="$(filesystem_identity "$backup_dir")" || return 1
  if ! /usr/bin/python3 - "$artifact_dir/preflight-evidence.json" "$disk_shortfall_device" "$disk_shortfall_bytes" "$disk_shortfall_available" "$reserve_bytes" "$backup_device" "${databases[@]}" > "$candidates" <<'PY'
import json, os, stat, sys
try:
    evidence, device, shortfall, available, reserve, backup_device, *inventory = sys.argv[1:]
    shortfall, available, reserve = int(shortfall), int(available), int(reserve)
    rows = json.load(open(evidence, encoding="utf-8"))["databases"]
    if len(rows) != len(inventory) or {r["path"] for r in rows} != set(inventory):
        raise ValueError("database preflight inventory mismatch")
    selected = []
    recovered = 0
    peak_temp = 0
    for row in rows:
        path = row["path"]
        st = os.lstat(path)
        if not stat.S_ISREG(st.st_mode) or str(st.st_dev) != device:
            continue
        info = row.get("sqliteStorage") or {}
        page, pages, free, size = (info[k] for k in ("pageSize", "pageCount", "freePages", "fileBytes"))
        if not all(type(x) is int and x >= 0 for x in (page, pages, free, size)) or page == 0 or free > pages or size != st.st_size:
            raise ValueError("invalid SQLite storage evidence")
        reclaim = page * free
        if reclaim < 64 * 1024 * 1024 or free * 5 < pages:
            continue
        wal = path + "-wal"
        if os.path.islink(wal):
            raise ValueError("unsafe SQLite WAL sidecar")
        wal_bytes = os.lstat(wal).st_size if os.path.isfile(wal) else 0
        compact_bytes = max(page, size - reclaim + wal_bytes)
        peak_temp = max(peak_temp, 2 * compact_bytes + wal_bytes)
        # Restore scratch is on the DB device. Backup savings apply only
        # when the backup directory shares that same filesystem.
        recovered += (2 if backup_device == device else 1) * (reclaim * 9 // 10)
        selected.append(path)
    if not selected or recovered < shortfall or available < reserve + peak_temp:
        raise ValueError("insufficient reclaimable pages or VACUUM temporary headroom")
    print("\n".join(selected))
except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
    print(f"disk compaction not admitted: {error}", file=sys.stderr)
    sys.exit(1)
PY
  then
    /usr/bin/rm -f -- "$candidates"
    return 1
  fi
  mapfile -t compaction_databases < "$candidates"
  (( ${#compaction_databases[@]} > 0 )) || return 1
  compaction_db_args=()
  local database unit
  for database in "${compaction_databases[@]}"; do
    compaction_db_args+=(--db "$database")
    for unit in "${!unit_databases[@]}"; do
      if [[ "${unit_databases[$unit]}" == "$database" ]]; then
        compaction_db_args+=(--resolving-unit "$database=$unit" --database-role "$database=${unit_roles[$unit]}")
      fi
    done
    for unit in "${!unit_autonomy_databases[@]}"; do
      if [[ "${unit_autonomy_databases[$unit]}" == "$database" ]]; then
        compaction_db_args+=(--resolving-unit "$database=$unit" --database-role "$database=interactive")
      fi
    done
  done
  echo "disk compaction admitted database_count=${#compaction_databases[@]} deficit=$disk_shortfall_bytes"
}

# Service-unit containment does not prove exclusive SQLite access: a live outward
# ACP process can sit outside the stopped bot cgroup and keep writing. A release
# interrupts in-process Runs, so after the units stop every process still holding
# a managed database (or its WAL/SHM) open is terminated if it belongs to the
# database owner, and containment is proven only when no holder remains. A
# holder that cannot be terminated, belongs to another account, or reappears
# fails closed before any checkpoint, backup, migration or restore. Any
# same-owner process holding the database (including an operator's sqlite3
# shell) is terminated: exclusive access is the point of the boundary.
sqlite_fence_record=""
sqlite_fence_active=0
contain_sqlite_writers() {
  local evidence="$artifact_dir/${1%.json}-sqlite-writers.json" verify_only="${2:-0}"
  (( verify_only == 1 )) || sqlite_fence_active=1
  /usr/bin/python3 - "$$" "$evidence" "$sqlite_fence_record" "$verify_only" "${databases[@]}" <<'PY'
import json, os, signal, sys, time
self_pid, evidence_path, fence_record, verify_only, dbs = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4] == "1", sys.argv[5:]
targets = {}
for db in dbs:
    real = os.path.realpath(db)
    owner = os.stat(real).st_uid if os.path.exists(real) else None
    for suffix in ("", "-wal", "-shm"):
        targets[real + suffix] = owner
# Fence first, scan second. A point-in-time holder scan cannot exclude a process
# that opens the database afterwards, so every managed file is set to mode 000
# before any scan: nothing but the owner-run rollout database tool (which lifts
# and restores the fence per invocation) or root can open it from here on. The
# original modes are recorded once; the scan below then only has to deal with
# handles that were already open.
try:
    with open(fence_record) as handle:
        recorded = json.load(handle)
except FileNotFoundError:
    recorded = {}
for path in targets:
    try:
        mode = os.lstat(path).st_mode & 0o777
    except FileNotFoundError:
        continue
    if mode and path not in recorded:
        recorded[path] = mode
    os.chmod(path, 0)
with open(fence_record, "w") as handle:
    json.dump(recorded, handle)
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
def finish(code):
    with open(evidence_path, "w") as handle:
        json.dump(evidence, handle)
    sys.exit(code)
if verify_only:
    # Re-check after a database tool lifted the fence for its own run: any
    # holder now opened the database inside that window, so offline work is
    # no longer exclusive. Never signal here; the failure path re-contains.
    found, unreadable = holders()
    if unreadable or found:
        evidence["result"] = "late_writer"; evidence["pids"] = sorted(found); finish(1)
    finish(0)
for attempt in range(3):
    found, unreadable = holders()
    if unreadable:
        evidence["result"] = "unreadable_process_table"; finish(1)
    if not found:
        finish(0)
    for pid, (owner, link, caller) in found.items():
        if caller:
            evidence["result"] = "caller_database_handle"; evidence["pid"] = pid; finish(1)
    for pid, (owner, link, caller) in found.items():
        try:
            uid = os.stat(f"/proc/{pid}").st_uid
        except OSError:
            continue
        if owner is None or uid != owner:
            evidence["result"] = "foreign_writer"; evidence["pid"] = pid; finish(1)
        if not any(item["pid"] == pid for item in evidence["terminated"]):
            evidence["terminated"].append({"pid": pid, "file": link})
        try: os.kill(pid, signal.SIGTERM)
        except OSError: pass
    deadline = time.time() + 3
    while time.time() < deadline and holders()[0]:
        time.sleep(0.2)
    found, unreadable = holders()
    if unreadable:
        evidence["result"] = "unreadable_process_table"; finish(1)
    for pid, (owner, link, caller) in found.items():
        if caller:
            evidence["result"] = "caller_database_handle"; evidence["pid"] = pid; finish(1)
        try:
            uid = os.stat(f"/proc/{pid}").st_uid
        except OSError:
            continue
        if owner is None or uid != owner:
            evidence["result"] = "foreign_writer"; evidence["pid"] = pid; finish(1)
        try: os.kill(pid, signal.SIGKILL)
        except OSError: pass
    time.sleep(0.3)
found, _ = holders()
evidence["result"] = "uncontained_writer"
evidence["pids"] = sorted(found)
finish(1)
PY
  local status=$?
  [[ -f "$evidence" ]] && /usr/bin/sha256sum "$evidence" > "${evidence%.json}.sha256"
  return "$status"
}

# Lifts the offline-exclusion fence set by contain_sqlite_writers; only called
# immediately before services are allowed to start again. Restored database
# files already carry their original mode, which this rewrites unchanged.
unfence_sqlite_files() {
  sqlite_fence_active=0
  [[ -f "$sqlite_fence_record" ]] || return 0
  /usr/bin/python3 - "$sqlite_fence_record" <<'PY' || return 1
import json, os, sys
recorded = json.load(open(sys.argv[1]))
for path, mode in recorded.items():
    if os.path.lexists(path):
        os.chmod(path, mode)
    # Sidecars created while fenced (e.g. by a migration) take the main file's mode.
    base = path.removesuffix("-wal").removesuffix("-shm")
    for suffix in ("-wal", "-shm"):
        if path == base and os.path.lexists(base + suffix) and (os.lstat(base + suffix).st_mode & 0o777) == 0:
            os.chmod(base + suffix, mode)
PY
}

stop_and_verify_all_services() {
  local stop_ok=1 verify_ok=1 unit active_state sub_state result exec_main_code exec_main_status
  local main_pid control_pid control_group cgroup_path cgroup_file pid pair_ok value index
  local cgroup_list_file procs_content
  local -a cgroup_files=()
  local evidence_name="${1:-containment-evidence.json}" evidence_file="$artifact_dir/${1:-containment-evidence.json}" first_unit=1
  local -a remaining_pids=()
  local -a containment_units=("${units[@]}")
  # A legacy bot's outward worker is an auxiliary dependency, not a second DB
  # or rollout inventory entry. Verify its full cgroup is contained with the
  # parent before taking the existing SQLite backup.
  if [[ -n "${selected_units[agent-bridge-bot.service]:-}" &&
        -z "${selected_units[agent-bridge-outward-capacity.service]:-}" ]]; then
    local auxiliary="$systemd_unit_dir/agent-bridge-outward-capacity.service"
    if [[ -e "$auxiliary" || -L "$auxiliary" ]]; then
      [[ -f "$auxiliary" && ! -L "$auxiliary" ]] ||
        die "legacy outward capacity unit is unsafe"
      /usr/bin/grep -Fxq '# Managed by Agent Bridge outward-capacity host component' "$auxiliary" ||
        die "legacy outward capacity unit has an unknown owner"
      containment_units+=("agent-bridge-outward-capacity.service")
    fi
  fi
  if ! "$systemctl_cmd" stop "${containment_units[@]}"; then stop_ok=0; fi
  printf '{\n  "createdAt": "%s",\n  "stopCommandSucceeded": %s,\n  "units": [\n' \
    "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" "$([[ "$stop_ok" == 1 ]] && echo true || echo false)" > "$evidence_file"
  for unit in "${containment_units[@]}"; do
    if ! active_state="$("$systemctl_cmd" show "$unit" --property=ActiveState --value 2>/dev/null)" \
      || ! sub_state="$("$systemctl_cmd" show "$unit" --property=SubState --value 2>/dev/null)" \
      || ! result="$("$systemctl_cmd" show "$unit" --property=Result --value 2>/dev/null)" \
      || ! exec_main_code="$("$systemctl_cmd" show "$unit" --property=ExecMainCode --value 2>/dev/null)" \
      || ! exec_main_status="$("$systemctl_cmd" show "$unit" --property=ExecMainStatus --value 2>/dev/null)" \
      || ! main_pid="$("$systemctl_cmd" show "$unit" --property=MainPID --value 2>/dev/null)" \
      || ! control_pid="$("$systemctl_cmd" show "$unit" --property=ControlPID --value 2>/dev/null)" \
      || ! control_group="$("$systemctl_cmd" show "$unit" --property=ControlGroup --value 2>/dev/null)"; then
      verify_ok=0
      active_state=unknown; sub_state=unknown; result=unknown; exec_main_code=unknown; exec_main_status=unknown
      main_pid=unknown; control_pid=unknown; control_group=unknown
    fi
    for value in "$active_state" "$sub_state" "$result" "$exec_main_code" "$exec_main_status" "$main_pid" "$control_pid"; do
      [[ "$value" =~ ^[A-Za-z0-9_-]+$ ]] || verify_ok=0
    done
    [[ -z "$control_group" || ( "$control_group" == /* && "$control_group" != *..* && "$control_group" =~ ^/[A-Za-z0-9_@./:-]+$ ) ]] || verify_ok=0
    pair_ok=0
    [[ "$active_state" == inactive && ( "$sub_state" == dead || "$sub_state" == exited ) ]] && pair_ok=1
    [[ "$active_state" == failed && ( "$sub_state" == dead || "$sub_state" == failed ) ]] && pair_ok=1
    (( pair_ok == 1 )) || verify_ok=0
    [[ "$main_pid" == 0 && "$control_pid" == 0 ]] || verify_ok=0
    remaining_pids=()
    if [[ -n "$control_group" ]]; then
      if [[ "$control_group" != /* || "$control_group" == *..* ]]; then
        verify_ok=0
      else
        cgroup_path="$cgroup_root$control_group"
        if [[ ! -d "$cgroup_path" || -L "$cgroup_path" ]]; then
          verify_ok=0
        else
          cgroup_list_file="$(/usr/bin/mktemp)"
          cgroup_files=()
          if ! /usr/bin/find "$cgroup_path" -type f -name cgroup.procs -print0 > "$cgroup_list_file" 2>/dev/null; then
            verify_ok=0
          else
            mapfile -d '' -t cgroup_files < "$cgroup_list_file"
            for cgroup_file in "${cgroup_files[@]}"; do
              [[ -z "$cgroup_file" ]] && continue
              if ! procs_content="$(< "$cgroup_file")" 2>/dev/null; then
                verify_ok=0
                continue
              fi
              while IFS= read -r pid || [[ -n "$pid" ]]; do
                [[ -z "$pid" ]] && continue
                if [[ "$pid" =~ ^[1-9][0-9]*$ ]]; then remaining_pids+=("$pid"); else verify_ok=0; fi
              done <<< "$procs_content"
            done
          fi
          /usr/bin/rm -f -- "$cgroup_list_file"
        fi
      fi
    fi
    (( ${#remaining_pids[@]} == 0 )) || verify_ok=0
    (( first_unit == 1 )) || printf ',\n' >> "$evidence_file"
    first_unit=0
    printf '    {"unit":"%s","ActiveState":"%s","SubState":"%s","Result":"%s","ExecMainCode":"%s","ExecMainStatus":"%s","MainPID":%s,"ControlPID":%s,"ControlGroup":"%s","remainingCgroupPids":[' \
      "$unit" "$active_state" "$sub_state" "$result" "$exec_main_code" "$exec_main_status" \
      "$([[ "$main_pid" =~ ^[0-9]+$ ]] && echo "$main_pid" || echo -1)" \
      "$([[ "$control_pid" =~ ^[0-9]+$ ]] && echo "$control_pid" || echo -1)" "$control_group" >> "$evidence_file"
    for index in "${!remaining_pids[@]}"; do
      (( index == 0 )) || printf ',' >> "$evidence_file"
      printf '%s' "${remaining_pids[$index]}" >> "$evidence_file"
    done
    printf ']}' >> "$evidence_file"
  done
  printf '\n  ]\n}\n' >> "$evidence_file"
  contain_sqlite_writers "$evidence_name" || { echo "SQLite writers could not be contained" >&2; verify_ok=0; }
  if ! /usr/bin/sha256sum "$evidence_file" > "$artifact_dir/${evidence_name%.json}.sha256"; then
    verify_ok=0
  fi
  if (( verify_ok == 0 )); then
    echo "CONTAINMENT INCOMPLETE: stop_ok=$stop_ok verify_ok=$verify_ok" >&2
    return 1
  fi
  (( stop_ok == 1 )) || echo "systemctl stop returned nonzero; containment independently verified" >&2
  echo "all selected services verified stopped"
}

recontain_after_recovery_failure() {
  containment_verified=0
  if stop_and_verify_all_services rollback-containment-evidence.json; then
    containment_verified=1
  else
    echo "recovery containment could not be re-proven; services remain in an uncertain state" >&2
  fi
  return 1
}

record_recovery_phase() {
  local phase_name="$1"
  if ! record_phase "$phase_name"; then
    echo "failed to durably record recovery phase=$phase_name" >&2
    recontain_after_recovery_failure
    return 1
  fi
}

validate_sqlite_sidecars() {
  local database sidecar
  for database in "${databases[@]}"; do
    for sidecar in "${database}-wal" "${database}-shm"; do
      if [[ -e "$sidecar" || -L "$sidecar" ]]; then
        [[ -f "$sidecar" && ! -L "$sidecar" ]] || die "SQLite sidecar is not a regular non-symlink file: $sidecar"
      fi
    done
  done
}

clear_stale_sqlite_sidecars() {
  local database wal_size
  validate_sqlite_sidecars
  for database in "${databases[@]}"; do
    if [[ -e "${database}-wal" ]]; then
      wal_size="$(/usr/bin/stat -c %s "${database}-wal")"
      [[ "$wal_size" =~ ^[0-9]+$ ]] || die "unable to determine SQLite WAL size: ${database}-wal"
      (( wal_size == 0 )) || die "database has a non-empty WAL after offline checkpoint: $database"
    fi
    if [[ -e "${database}-wal" || -e "${database}-shm" ]]; then
      echo "clear-stale-sidecars database=$database"
      /usr/bin/rm -f -- "${database}-wal" "${database}-shm"
      [[ ! -e "${database}-wal" && ! -L "${database}-wal" && ! -e "${database}-shm" && ! -L "${database}-shm" ]] || die "failed to clear stale SQLite sidecars: $database"
    fi
  done
}

# Removes the sentinel only when sentinel_removable=1 was explicitly set —
# never inferred from $? (the script's own exit status stays nonzero on
# every failure path, including a cleanly auto-restored one, so exit code
# alone can never signal "safe to retry"). Fail-closed: this only reports
# success once it has positively re-verified that the sentinel still is the
# exact one this invocation created (matched by device:inode, captured in
# $sentinel_identity right after creation) and that it is genuinely gone
# afterward. A sentinel that is missing, symlinked, non-regular, or no
# longer matches that identity is never silently treated as "already fine"
# — each of those is its own cleanup failure requiring manual review, not a
# no-op.
remove_sentinel_if_removable() {
  (( sentinel_removable == 1 )) || return 0
  if [[ -z "${sentinel_identity:-}" ]]; then
    echo "SENTINEL CLEANUP FAILED: no sentinel identity recorded for this invocation — manual review required" >&2
    return 1
  fi
  if [[ ! -e "$sentinel_path" && ! -L "$sentinel_path" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel unexpectedly missing before this invocation could remove it: $sentinel_path — manual review required" >&2
    return 1
  fi
  if [[ -L "$sentinel_path" || ! -f "$sentinel_path" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel changed shape (symlink or non-regular) before removal, refusing to touch it: $sentinel_path — manual review required" >&2
    return 1
  fi
  local current_identity
  current_identity="$(/usr/bin/stat -c '%d:%i' "$sentinel_path" 2>/dev/null || true)"
  if [[ "$current_identity" != "$sentinel_identity" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel at $sentinel_path is no longer the one this invocation created (identity mismatch) — manual review required" >&2
    return 1
  fi
  if ! /usr/bin/rm -f -- "$sentinel_path"; then
    echo "SENTINEL CLEANUP FAILED: rm failed for $sentinel_path — manual review required" >&2
    return 1
  fi
  if [[ -e "$sentinel_path" || -L "$sentinel_path" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel still present after removal attempt: $sentinel_path — manual review required" >&2
    return 1
  fi
  echo "rollout sentinel removed: $sentinel_path"
  return 0
}

# The ordinary protected rollout reuses OSS's existing all-role atomic idle
# fence. Its acquisition receipt is held by this still-live shell PID; the
# separate TSX CLI must never become the durable owner.
release_rollout_idle_fence() {
  case "$idle_fence_state" in
    none) return 0 ;;
    acquired) ;;
    *)
      echo "protected idle fence ownership unverified; retain rollout sentinel for trusted recovery" >&2
      return 1
      ;;
  esac
  local outcome
  if ! outcome="$(run_as_runtime "$node_bin" "$project_dir/node_modules/tsx/dist/cli.mjs" "$project_dir/scripts/idle-maintenance.ts" release "${idle_release_args[@]}")"; then
    echo "protected idle fence release failed; retain rollout sentinel for trusted recovery" >&2
    return 1
  fi
  if [[ "$outcome" != '{"released":true}' ]]; then
    echo "protected idle fence release was not verified; retain rollout sentinel for trusted recovery" >&2
    return 1
  fi
  idle_fence_state=none
  return 0
}

on_exit() {
  status=$?
  set +e
  if ! rollback_cleanup_timer; then
    status=1
    echo "rollback cleanup timer failed; manual review required" >&2
  fi
  if (( status == 0 && completed == 1 )); then
    # Do not call the normal failure path after an already-accepted release:
    # it would stop healthy services. Keep the sentinel if the fence cannot
    # be released by its exact tokens.
    if ! release_rollout_idle_fence; then
      echo "release accepted but idle fence release requires operator recovery" >&2
      exit 1
    fi
    sentinel_removable=1
    if remove_sentinel_if_removable; then
      return 0
    fi
    echo "rollout completed successfully but automatic sentinel cleanup failed; manual review required before the next rollout" >&2
    exit 1
  fi
  if (( release_accepted == 1 && completed == 0 )); then
    # A failed exact-token release is not a health-unit retirement failure.
    # Never retry a potentially partial multi-role release or remove its sentinel.
    if [[ "$idle_fence_state" != none ]]; then
      echo "STATE: ACCEPTED_IDLE_FENCE_RELEASE_FAILED — healthy release accepted, fence release unverified; sentinel retained for trusted recovery" >&2
      exit 1
    fi
    # The release itself already activated, started, and passed acceptance,
    # and the only step that can still fail before `completed=1` is the
    # trailing, unrelated health-unit retirement — containing/stopping the
    # already-healthy new release for it would be strictly worse than
    # leaving it running and flagging the orphaned-unit cleanup for manual
    # follow-up. Once `completed=1` is set, a later failure (e.g. writing
    # the completion ledger/result files) is a distinct problem and must
    # not be mislabeled as this one or allowed to clear the sentinel.
    echo "STATE: ACCEPTED_HEALTH_RETIREMENT_FAILED — release $expected_commit is running and accepted; retired health-unit cleanup failed and needs manual follow-up" >&2
    if ! release_rollout_idle_fence; then
      echo "idle fence release requires operator recovery; sentinel retained" >&2
      exit 1
    fi
    sentinel_removable=1
    if ! remove_sentinel_if_removable; then
      echo "automatic sentinel cleanup also failed; manual review required in addition to the failure above" >&2
    fi
    exit 1
  fi
  echo "rollout failed status=$status start_attempted=$start_attempted services_started=$services_started; containing services"
  containment_verified=0
  sentinel_removable=0
  if (( stop_attempted == 0 )); then
    # Pure precondition failure — services were never touched, containment
    # was never even attempted. A bare re-invocation behaves identically to
    # the first attempt. Mark this invocation's own ledger terminal so later
    # retention can prune the refused attempt's evidence.
    sentinel_removable=1
    if ! release_rollout_idle_fence; then
      sentinel_removable=0
      status=1
    fi
    if (( phase_ledger_created == 1 )) && ! record_phase PRECONDITION_FAILED; then
      status=1
      echo "refused rollout evidence could not be marked terminal: $phase_ledger" >&2
    fi
  else
    if stop_and_verify_all_services; then
      containment_verified=1
    else
      status=1
      echo "STATE: containment could not be re-proven — rollback skipped, stopped state is genuinely uncertain; sentinel retained" >&2
    fi
    if (( containment_verified == 1 )); then
      if (( start_attempted == 1 )); then
        # Services were already started against the new schema before
        # failing — an automatic DB rollback here could race live writes,
        # so this always requires operator judgment, never an automatic
        # retry. Migrated databases and evidence are preserved as-is.
        echo "STATE: STOPPED_PRESERVED — services stopped after a post-start failure; database is on the NEW schema; no automatic restore attempted; sentinel retained, operator review required" >&2
      elif (( backup_completed == 1 )); then
        # backup_completed is only set after backup_databases() returns
        # successfully for the *whole* cohort — unlike a bare manifest
        # existence/non-empty check, which would already be true the
        # instant the header row is written, before any actual database has
        # been copied. Without this distinction, a failure partway through
        # backup_databases() itself would be misrouted into attempting
        # (and correctly failing) a restore of zero actually-backed-up
        # databases, mislabeling a STOPPED_UNCHANGED state as
        # RESTORE_INCOMPLETE — same sentinel outcome (retained) either way,
        # but the wrong operator-facing recovery instructions.
        if restore_backups; then
          # restore_backups() only returns success once every database's
          # SHA-256 has been independently re-verified against the backup
          # manifest — "restored" and "verified" are the same check here,
          # not two separate steps that could disagree.
          if ! record_phase DATABASES_RESTORED; then
            status=1
            echo "STATE: RESTORE_INCOMPLETE — database restoration completed but its durable recovery phase could not be recorded; manual review required; sentinel retained" >&2
          elif (( release_mode == 1 )) && ! restore_previous_release_and_start; then
            status=1
            echo "STATE: RESTORE_INCOMPLETE — databases restored but previous release pointer/service recovery failed; manual review required; sentinel retained" >&2
          elif ! record_phase FAILED_RESTORED; then
            status=1
            recovery_running=0
            recontain_after_recovery_failure
            echo "STATE: RESTORE_INCOMPLETE — previous release recovery completed but its terminal phase could not be recorded; manual review required; sentinel retained" >&2
          else
            echo "STATE: FAILED_RESTORED — cohort restored and verified; previous release restored and healthy; sentinel will be removed, but this is 'safe to hand to the documented recovery flow,' not 'safe to bare-retry'" >&2
            sentinel_removable=1
          fi
        else
          status=1
          echo "STATE: RESTORE_INCOMPLETE — automatic restore failed or could not be fully verified for every database; manual restoration required; sentinel retained" >&2
        fi
      else
        # No database migration has run. A checkpoint may have changed the
        # SQLite file layout, but the release is still on the old schema and
        # no complete backup is trusted. Recover directly to the previous
        # release before any new service can start; partial backup artifacts
        # are never used as a restore source.
        if (( release_mode == 1 )) && restore_previous_release_and_start && record_phase PRE_BACKUP_RECOVERED; then
          echo "STATE: PRE_BACKUP_RECOVERED — existing database records retained (file layout may be compacted); previous release restored and healthy; partial backup artifacts under $backup_set are not trusted" >&2
          sentinel_removable=1
        else
          status=1
          echo "STATE: PRE_BACKUP_RECOVERY_INCOMPLETE — no complete verified cohort backup exists; previous release recovery failed; sentinel retained for manual review" >&2
        fi
      fi
    fi
  fi
  # The fence spans the whole offline window including rollback; release it
  # last so a stopped, uncertain host stays operable for the operator.
  if ! unfence_sqlite_files; then
    echo "SQLite fence could not be released; database files remain at mode 000: $sqlite_fence_record" >&2
    status=1
  fi
  if (( containment_verified == 1 && recovery_running == 0 )); then
    echo "services remain stopped; operator review required"
  elif (( recovery_running == 1 )); then
    echo "previous release services running and recovery health verified"
  fi
  # Release after a proven healthy rollback, never after unproven containment.
  # Keep both the fence and the sentinel on an ambiguous stop/restore.
  if (( sentinel_removable == 1 )) && ! release_rollout_idle_fence; then
    sentinel_removable=0
    status=1
  fi
  if ! remove_sentinel_if_removable; then
    echo "automatic sentinel cleanup also failed; manual review required in addition to the failure above" >&2
    status=1
  fi
  # Only a proven pre-stop refusal with completed cleanup is retryable.
  # Emit the legacy-readable marker last, never on a cleanup/rollback failure.
  if (( status == 75 && stop_attempted == 0 && sentinel_removable == 1 )) && [[ -n "$rollout_deferral" ]]; then
    echo "rollout-agent-bridge: $rollout_deferral" >&2
  fi
  exit "${status:-1}"
}

# The cleanup trap must be active before the sentinel is ever published, and
# before every later fallible setup operation — otherwise a failure in that
# gap (the artifact_dir collision check right below is the exact case that
# motivated this) would leave behind a sentinel this invocation created
# without on_exit() ever running to auto-remove it via the pure-precondition-
# failure path.
/usr/bin/mkdir -p "$(/usr/bin/dirname "$lock_file")"
exec 9>"$lock_file"
/usr/bin/flock --exclusive --nonblock 9 || die "another rollout is already active"

timestamp="$(/usr/bin/date -u +%Y%m%dT%H%M%SZ)"
if (( test_mode == 1 )) && [[ -n "${AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP:-}" ]]; then
  timestamp="$AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP"
fi
artifact_dir="$log_dir/$timestamp-$expected_commit"
manifest="$artifact_dir/backup-manifest.tsv"
backup_set="$backup_dir/$timestamp-$expected_commit"
sentinel_path="$log_dir/.rollout-in-progress"
phase_ledger="$artifact_dir/phase-ledger.log"
sqlite_fence_record="$artifact_dir/sqlite-fence-modes.json"

start_attempted=0
services_started=0
recovery_running=0
stop_attempted=0
phase_ledger_created=0
backup_completed=0
pointer_switched=0
completed=0
release_accepted=0
sentinel_removable=0
sentinel_identity=""
previous_pointer_target=""
idle_fence_state=none
rollout_deferral=""
declare -a idle_release_args=()
declare -a expected_backups=()

converge_sentinel_clear_helper

trap on_exit EXIT

# Interrupted-rollout sentinel (Phase 4C.4, issue #135). Checked and, if
# absent, created here — immediately after the lock is acquired and before
# any precondition check runs, including the artifact-directory-uniqueness
# check just below — to close the check-then-act race an earlier draft had:
# a second invocation observing "no sentinel" and only acquiring the lock
# after a third invocation had already failed and left one behind. Lives
# beneath the already-validated canonical, root-owned $log_dir rather than
# a new directory.
if [[ -e "$sentinel_path" || -L "$sentinel_path" ]]; then
  # A sentinel that doesn't look exactly like the ones this helper writes is
  # never trusted or silently overwritten — that's its own containment-
  # uncertain failure, distinct from "a valid sentinel is present."
  [[ ! -L "$sentinel_path" ]] || die "existing rollout sentinel is a symlink, refusing to trust it: $sentinel_path — manual review required"
  [[ -f "$sentinel_path" ]] || die "existing rollout sentinel is not a regular file: $sentinel_path — manual review required"
  sentinel_check_owner="$(/usr/bin/stat -c %u "$sentinel_path")"
  sentinel_check_mode="$(/usr/bin/stat -c %a "$sentinel_path")"
  [[ "$sentinel_check_owner" == "$secure_owner_uid" && "$sentinel_check_mode" == "600" ]] || die "existing rollout sentinel has unsafe ownership or mode: $sentinel_path — manual review required"
  sentinel_prior_commit="$(/usr/bin/sed -n 's/^expected_commit=//p' "$sentinel_path")"
  sentinel_prior_artifact_dir="$(/usr/bin/sed -n 's/^artifact_dir=//p' "$sentinel_path")"
  die "an interrupted rollout sentinel already exists: $sentinel_path (expected_commit=${sentinel_prior_commit:-unknown} artifact_dir=${sentinel_prior_artifact_dir:-unknown}) — review that evidence; clear with: sudo $sentinel_clear_cmd --expected-commit ${sentinel_prior_commit:-unknown} --artifact-dir ${sentinel_prior_artifact_dir:-unknown} ; then re-run the same agent-bridge-deploy command"
fi
sentinel_tmp="$(/usr/bin/mktemp --tmpdir="$log_dir" .rollout-in-progress.XXXXXX)"
{
  printf 'expected_commit=%s\n' "$expected_commit"
  printf 'artifact_dir=%s\n' "$artifact_dir"
  printf 'created_at=%s\n' "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf 'hostname=%s\n' "$(/usr/bin/hostname)"
  printf 'pid=%s\n' "$$"
  printf 'phase_ledger=%s\n' "$phase_ledger"
} > "$sentinel_tmp"
/usr/bin/chmod 0600 "$sentinel_tmp"
# ln (hard link) is the atomic create-if-not-exists primitive here — it
# fails if the target already exists rather than replacing it, the same
# O_CREAT|O_EXCL semantics called for, without needing a separate syscall
# wrapper.
/usr/bin/ln -- "$sentinel_tmp" "$sentinel_path" || die "failed to atomically create rollout sentinel (unexpected concurrent writer?): $sentinel_path"
/usr/bin/rm -f -- "$sentinel_tmp"
sentinel_identity="$(/usr/bin/stat -c '%d:%i' "$sentinel_path")"

prune_rollout_retention

[[ ! -e "$artifact_dir" ]] || die "rollout artifact directory already exists: $artifact_dir"
/usr/bin/mkdir --mode=0700 -- "$artifact_dir"
/usr/bin/chmod 0700 "$artifact_dir"
/usr/bin/cp -a "$systemd_inventory_dir" "$artifact_dir/systemd-inventory"
/usr/bin/sha256sum "$artifact_dir/systemd-inventory/sha256sums" > "$artifact_dir/systemd-inventory.sha256"
touch "$phase_ledger"
chmod 0600 "$phase_ledger"
phase_ledger_created=1
record_phase PRECHECK_STARTED
converge_runtime_config_directory
log_file="$artifact_dir/rollout.log"
latest_tmp="$(/usr/bin/mktemp --tmpdir="$log_dir" .latest.XXXXXX)"
printf '%s\n' "$artifact_dir" > "$latest_tmp"
/usr/bin/chmod 0600 "$latest_tmp"
/usr/bin/mv -T -- "$latest_tmp" "$log_dir/latest"
exec > >(/usr/bin/tee -a "$log_file") 2>&1

echo "rollout start timestamp=$timestamp expected_commit=$expected_commit"
echo "units=${units[*]}"
echo "database_count=${#databases[@]}"

code_check
if (( release_mode == 1 )); then
  authorization_evidence_sha256=""
  if [[ -n "$authorization_file" ]] && [[ "$deployer_mode" != 1 ]]; then
  "$authorization_validator" --file "$authorization_file" --expected-commit "$expected_commit" "${authorization_identity_args[@]}" --output "$artifact_dir/authorization-evidence.json" || die "rollout authorization validation failed"
    hash_evidence_file "$artifact_dir/authorization-evidence.json"
    authorization_evidence_sha256="$(/usr/bin/sha256sum "$artifact_dir/authorization-evidence.json" | /usr/bin/cut -d' ' -f1)"
  fi
  previous_pointer_target="$pointer_target"
  rollout_helper_sha256="$(/usr/bin/sha256sum "$0" | /usr/bin/cut -d ' ' -f1)"
  {
    printf '{\n  "expectedCommit": "%s",\n  "previousCommit": "%s",\n  "currentPointer": "%s",\n  "releaseRoot": "%s",\n  "releaseDir": "%s",\n  "environment": "%s",\n  "artifactSha256": "%s",\n  "qualificationEvidenceFile": "%s",\n  "qualificationEvidenceSha256": "%s",\n  "rolloutHelperSha256": "%s",\n  "rolloutConfigSha256": "%s",\n  "authorizationValidatorSha256": "%s",\n  "acceptanceValidatorSha256": "%s",\n  "authorizationEvidenceSha256": "%s"\n}\n' \
      "$expected_commit" "$previous_pointer_target" "$current_pointer" "$release_root" "$release_dir" "$environment_identity" "$approved_artifact_sha256" "$qualification_evidence_file" "$approved_evidence_sha256" "$rollout_helper_sha256" "$rollout_config_sha256" "$authorization_validator_sha256" "$acceptance_validator_sha256" "$authorization_evidence_sha256"
  } > "$artifact_dir/release-evidence.json"
  /usr/bin/sha256sum "$artifact_dir/release-evidence.json" > "$artifact_dir/release-evidence.sha256"
  printf '{"activationHelperSha256":"%s"}\n' "$activation_helper_sha256" > "$artifact_dir/activation-helper-evidence.json"
  /usr/bin/sha256sum "$artifact_dir/activation-helper-evidence.json" > "$artifact_dir/activation-helper-evidence.sha256"
  printf '{"releaseStageSha256":"%s","rolloutRestoreSha256":"%s","systemdInventorySha256":"%s"}\n' "$release_stage_sha256" "$rollout_restore_sha256" "$(/usr/bin/sha256sum "$systemd_inventory_dir/sha256sums" | /usr/bin/cut -d' ' -f1)" > "$artifact_dir/trusted-helper-evidence.json"
  /usr/bin/sha256sum "$artifact_dir/trusted-helper-evidence.json" > "$artifact_dir/trusted-helper-evidence.sha256"
fi
[[ -f "$project_dir/scripts/rollout-db.ts" ]] || die "migration helper is missing from expected commit"
[[ -f "$project_dir/node_modules/tsx/dist/cli.mjs" ]] || die "tsx runtime is missing"

db_args=()
build_db_args() {
  db_args=()
  for database in "${databases[@]}"; do db_args+=(--db "$database"); done
  # Per-database resolving-units evidence reuses the unit->canonical-path
  # resolution already proven above rather than re-deriving it in TypeScript.
  for unit in "${!unit_databases[@]}"; do db_args+=(--resolving-unit "${unit_databases[$unit]}=$unit"); done
  for unit in "${!unit_databases[@]}"; do db_args+=(--database-role "${unit_databases[$unit]}=${unit_roles[$unit]}"); done
  # The interactive unit's autonomy database (issue #498) is tracked
  # separately from unit_databases because a unit may have both a primary
  # and an autonomy database. Safe to emit unconditionally even before the
  # path exists on disk / is in databases[] — rollout-db.ts only looks up
  # resolving-unit/database-role entries for paths actually passed via --db.
  for unit in "${!unit_autonomy_databases[@]}"; do
    db_args+=(--resolving-unit "${unit_autonomy_databases[$unit]}=$unit")
    db_args+=(--database-role "${unit_autonomy_databases[$unit]}=interactive")
  done
}
build_db_args
preflight_db_args=("${db_args[@]}")
inspect_db_flags=()
if (( retiring_health == 1 && retired_health_database_present == 1 )); then inspect_db_flags+=(--allow-retired-health); fi
# Each tool invocation lifts the SQLite fence for its own run, so another
# process of the runtime user could open the database inside that window.
# While the fence is held, every tool run is followed by a holder re-check that
# fails closed (the caller's failure path re-contains and rolls back).
run_db_tool() {
  run_as_runtime "$node_bin" "$project_dir/node_modules/tsx/dist/cli.mjs" "$project_dir/scripts/rollout-db.ts" "$@" || return $?
  (( sqlite_fence_active == 0 )) || contain_sqlite_writers "verify-after-${1}.json" 1 || { echo "SQLite writer appeared during offline database tool: $1" >&2; return 1; }
}

# A configured autonomy database has no dependency on the old process.  Make
# and validate it before containment so a missing file can never become an
# unreserved post-stop allocator.
if [[ -n "$autonomy_bootstrap_path" ]]; then
  echo "bootstrapping configured autonomy database while services remain active path=$autonomy_bootstrap_path"
  run_db_tool bootstrap --db "$autonomy_bootstrap_path" --role interactive --confirm-new-role "$autonomy_bootstrap_path" --evidence "$artifact_dir/autonomy-bootstrap-evidence.json"
  hash_evidence_file "$artifact_dir/autonomy-bootstrap-evidence.json"
  [[ -f "$autonomy_bootstrap_path" && ! -L "$autonomy_bootstrap_path" ]] || die "autonomy database bootstrap did not create a regular database: $autonomy_bootstrap_path"
  autonomy_canonical_after_bootstrap="$(/usr/bin/realpath -e "$autonomy_bootstrap_path")"
  [[ "$autonomy_canonical_after_bootstrap" == "$autonomy_bootstrap_path" ]] || die "bootstrapped autonomy database path is not canonical: $autonomy_bootstrap_path"
  databases+=("$autonomy_bootstrap_path")
  build_db_args
  preflight_db_args=("${db_args[@]}")
  record_phase AUTONOMY_DB_PREPARED
fi

declare -A restart_baseline=()
"$systemctl_cmd" reset-failed "${units[@]}"
for unit in "${units[@]}"; do
  assert_service_ready_for_rollout "$unit"
  restart_baseline[$unit]="$("$systemctl_cmd" show "$unit" --property=NRestarts --value)"
  [[ "${restart_baseline[$unit]}" =~ ^[0-9]+$ ]] || die "invalid NRestarts for $unit"
done
run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${preflight_db_args[@]}" > "$artifact_dir/preflight-evidence.json"
hash_evidence_file "$artifact_dir/preflight-evidence.json"
record_phase PREFLIGHT
declare -A migration_growth_by_database=()
run_db_tool growth --evidence - "${preflight_db_args[@]}" > "$artifact_dir/migration-growth-evidence.json"
hash_evidence_file "$artifact_dir/migration-growth-evidence.json"
while IFS=$'\t' read -r growth_path growth_bytes; do
  [[ "$growth_path" == /* && ( "$growth_bytes" == copy || "$growth_bytes" == none ) ]] || die "invalid migration growth evidence"
  migration_growth_by_database[$growth_path]="$growth_bytes"
done < <(/usr/bin/python3 - "$artifact_dir/migration-growth-evidence.json" <<'PY'
import json, sys
for item in json.load(open(sys.argv[1], encoding="utf-8")).get("databases", []):
    print(f"{item['path']}\t{item['growthClass']}")
PY
)
# Host payload downloads, extraction, package installation, and model writes
# happen before containment.  Prepare both target and previous release so an
# automatic restore only needs bounded pointer/state publication.
if (( release_mode == 1 )); then
  prune_immutable_release_retention
  admit_host_preparation
  "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$expected_commit" --prepare-host-components > "$artifact_dir/host-components-target-prepared.json"
  hash_evidence_file "$artifact_dir/host-components-target-prepared.json"
  # A legacy previous release predates prepare/commit and must never be
  # invoked with invented phase semantics; admit_host_preparation already
  # reserved its conservative rollback allocation above, and rollback
  # reactivates it through the pre-existing full-converge path instead.
  if previous_release_host_components_are_phased; then
    "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$previous_pointer_target" --prepare-host-components > "$artifact_dir/host-components-previous-prepared.json"
  else
    printf '{"status":"legacy_rollback_reserved"}\n' > "$artifact_dir/host-components-previous-prepared.json"
  fi
  hash_evidence_file "$artifact_dir/host-components-previous-prepared.json"
  record_phase HOST_COMPONENTS_PREPARED
fi
compaction_needed=0
compaction_databases=()
compaction_db_args=()
if ! admit_rollout_disk; then
  if select_disk_rescue_compaction; then
    compaction_needed=1
  else
    (( disk_shortfall_bytes > 0 )) || die "disk admission refusal is unverified"
    rollout_deferral="disk_headroom_insufficient"
    exit 75
  fi
fi

# This is the last pre-stop boundary. All canonical managed database roles
# are known, and this shell will own the fence until acceptance or a proven
# healthy recovery. The fence stops every NEW Run/claim but does not defer to a
# Run already in progress (--interrupt-active): the release interrupts it. A
# live outward ACP writer is not necessarily in the stopped bot unit's cgroup,
# so contain_sqlite_writers proves exclusive database access after the stop.
[[ -f "$project_dir/scripts/idle-maintenance.ts" ]] || die "protected idle admission helper missing from staged release"
idle_db_args=()
for database in "${databases[@]}"; do idle_db_args+=(--db "$database"); done
# Retry transient application deferrals and pre-write SQLite lock contention
# while services are running. The helper must have released all partial fences
# before returning a retryable receipt.
# The helper may have installed fences before the shell receives a receipt.
idle_fence_state=unverified
idle_admitted=0
idle_refusal=""
for admission_attempt in 1 2 3; do
  idle_refusal=""
  if run_as_runtime "$node_bin" "$project_dir/node_modules/tsx/dist/cli.mjs" "$project_dir/scripts/idle-maintenance.ts" acquire --owner-pid "$$" "${idle_db_args[@]}" --interrupt-active > "$artifact_dir/idle-upgrade-admission.json"; then
    idle_admitted=1
    break
  else
    admission_status=$?
  fi
  # Both the existing temporary-failure exit and the structured receipt must
  # agree. Unknown or partial-fence failures cannot become retryable.
  (( admission_status == 75 )) || break
  idle_refusal="$(/usr/bin/python3 - "$artifact_dir/idle-upgrade-admission.json" <<'PY'
import json, sys
try:
    result = json.load(open(sys.argv[1], encoding="utf-8"))
    if result.get("state") != "deferred_busy":
        print("protected_idle_upgrade_admission_unknown")
    else:
        # The final shell outcome keeps older installed deployers compatible.
        # The category, not the legacy marker, identifies the actual refusal.
        reasons = {"existing_fence", "capacity_claim", "outward_reservation",
                   "event_dispatch", "claimed_continuation"}
        category = result.get("reason")
        if category == "sqlite_busy" or "failure" in result:
            if category != "sqlite_busy" or result.get("failure") != {"stage": "begin_immediate", "code": "SQLITE_BUSY"}:
                raise ValueError("unverified SQLite admission deferral")
            print("protected idle upgrade admission deferred: begin_immediate SQLITE_BUSY", file=sys.stderr)
            # The deploy worker parsing this outcome may still be running the
            # installed version. Keep its existing deferral wire contract.
            category = "unknown"
        elif category not in reasons:
            category = "unknown"
        print(f"rollout_admission_deferred_{category} provider_sessions_active")
except (OSError, ValueError, TypeError, AttributeError):
    print("protected_idle_upgrade_admission_unknown")
PY
)"
  if [[ "$idle_refusal" != rollout_admission_deferred_* ]] || (( admission_attempt == 3 )); then break; fi
  /usr/bin/sleep 1
done
if (( idle_admitted != 1 )); then
  if [[ "$idle_refusal" == rollout_admission_deferred_* ]]; then
    idle_fence_state=none
    rollout_deferral="$idle_refusal"
    exit 75
  fi
  die "protected_idle_upgrade_admission_unknown"
fi
# Check all expected paths and exact tokens before beginning containment.
# Preserve the original role inventory even if later migration retires a role.
if ! /usr/bin/python3 - "$artifact_dir/idle-upgrade-admission.json" "${databases[@]}" > "$artifact_dir/idle-upgrade-release-args.txt" <<'PY'
import json, re, sys
receipt = json.load(open(sys.argv[1], encoding="utf-8"))
expected = sys.argv[2:]
roles = receipt.get("roles")
if receipt.get("state") != "admitted" or not isinstance(roles, list) or len(roles) != len(expected):
    raise SystemExit("invalid all-role idle fence receipt")
by_path = {}
for role in roles:
    path = role.get("dbPath")
    token = role.get("fence", {}).get("token")
    if not isinstance(path, str) or not isinstance(token, str) or not re.fullmatch(r"[0-9a-f-]{36}", token) or path in by_path:
        raise SystemExit("invalid idle fence role receipt")
    by_path[path] = token
if set(by_path) != set(expected) or any("\n" in path or "\r" in path for path in expected):
    raise SystemExit("idle fence role inventory mismatch")
for path in expected:
    print("--db")
    print(path)
    print("--token")
    print(by_path[path])
PY
then
  die "protected_idle_upgrade_receipt_unverifiable"
fi
mapfile -t idle_release_args < "$artifact_dir/idle-upgrade-release-args.txt"
(( ${#idle_release_args[@]} > 0 && ${#idle_release_args[@]} == ${#databases[@]} * 4 )) || die "protected_idle_upgrade_receipt_unverifiable"
idle_fence_state=acquired
hash_evidence_file "$artifact_dir/idle-upgrade-admission.json"
echo "protected all-role idle fence acquired"

echo "stopping all services"
stop_attempted=1
stop_and_verify_all_services || die "CONTAINMENT INCOMPLETE during primary stop"
record_phase CONTAINED

code_check
run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${db_args[@]}" > "$artifact_dir/stopped-evidence.json"
hash_evidence_file "$artifact_dir/stopped-evidence.json"
validate_sqlite_sidecars
echo "draining SQLite WAL sidecars offline"
run_db_tool checkpoint "${inspect_db_flags[@]}" --evidence - "${db_args[@]}" > "$artifact_dir/checkpoint-evidence.json"
hash_evidence_file "$artifact_dir/checkpoint-evidence.json"
clear_stale_sqlite_sidecars
record_phase WAL_DRAINED

if (( compaction_needed == 1 )); then
  echo "compacting eligible SQLite databases offline before final disk admission"
  run_db_tool compact "${inspect_db_flags[@]}" --evidence - "${compaction_db_args[@]}" > "$artifact_dir/sqlite-compaction-evidence.json"
  hash_evidence_file "$artifact_dir/sqlite-compaction-evidence.json"
  validate_sqlite_sidecars
  clear_stale_sqlite_sidecars
  record_phase DISK_COMPACTED
  admit_rollout_disk || die "disk admission refused after verified offline compaction"
fi

echo "backing up all databases"
backup_databases
backup_completed=1
/usr/bin/sha256sum "$manifest" > "$artifact_dir/backup-manifest.sha256"
record_phase BACKED_UP

echo "pruning expired ACP telemetry from terminal runs"
run_db_tool prune "${inspect_db_flags[@]}" --evidence - "${db_args[@]}" > "$artifact_dir/acp-telemetry-retention-evidence.json"
hash_evidence_file "$artifact_dir/acp-telemetry-retention-evidence.json"
record_phase TELEMETRY_PRUNED

if (( retiring_health == 1 )); then
  prepare_health_retirement_config
  target_units=()
  for unit in "${units[@]}"; do [[ "$unit" == "agent-bridge-health.service" ]] || target_units+=("$unit"); done
  units=("${target_units[@]}")
  if (( retired_health_database_present == 1 )); then
    target_databases=()
    for database in "${databases[@]}"; do [[ "$database" == "$retired_health_database" ]] || target_databases+=("$database"); done
    databases=("${target_databases[@]}")
  fi
  unset 'unit_databases[agent-bridge-health.service]'
  unset 'unit_roles[agent-bridge-health.service]'
  build_db_args
  record_phase HEALTH_TARGET_SUBTRACTED
fi

if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  echo "relocating legacy health database source=$health_relocation_source target=$health_relocation_target"
  run_db_tool relocate --from "$health_relocation_source" --to "$health_relocation_target"
  # The relocated copy inherits the fence; record the source's original mode for it.
  /usr/bin/python3 - "$sqlite_fence_record" "$health_relocation_source" "$health_relocation_target" <<'PY' || die "SQLite fence record could not be extended to the relocated database"
import json, sys
record, source, target = sys.argv[1:]
data = json.load(open(record))
if source not in data:
    sys.exit("relocated database has no recorded fence mode: " + source)
data[target] = data[source]
with open(record, "w") as handle:
    json.dump(data, handle)
PY
  for database_index in "${!databases[@]}"; do
    [[ "${databases[$database_index]}" == "$health_relocation_source" ]] && databases[$database_index]="$health_relocation_target"
  done
  build_db_args
fi

echo "migrating databases using pre-staged commit $expected_commit"
code_check
run_db_tool migrate --evidence - "${db_args[@]}" > "$artifact_dir/migration-evidence.json"
hash_evidence_file "$artifact_dir/migration-evidence.json"
record_phase MIGRATED
echo "reconciling contained lifecycle ownership after schema migration"
run_db_tool reconcile --reason interrupted_by_controlled_rollout --evidence - "${db_args[@]}" > "$artifact_dir/reconciliation-evidence.json"
hash_evidence_file "$artifact_dir/reconciliation-evidence.json"
record_phase LIFECYCLE_RECONCILED
echo "validating migrated databases"
run_db_tool validate --evidence - "${db_args[@]}" > "$artifact_dir/validation-evidence.json"
hash_evidence_file "$artifact_dir/validation-evidence.json"

if (( release_mode == 1 )); then
  converge_standalone_native_actors
  echo "activating immutable release commit=$expected_commit previous=$previous_pointer_target"
  "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$expected_commit"
  [[ "$(/usr/bin/readlink -- "$current_pointer")" == "$expected_commit" ]] || die "active release pointer did not switch to expected commit"
  pointer_switched=1
  printf '{\n  "previousCommit": "%s",\n  "activeCommit": "%s",\n  "pointer": "%s",\n  "transitionAt": "%s"\n}\n' \
    "$previous_pointer_target" "$expected_commit" "$current_pointer" "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$artifact_dir/pointer-switch-evidence.json"
  hash_evidence_file "$artifact_dir/pointer-switch-evidence.json"
  record_phase POINTER_SWITCHED
  install_cleanup_timer
fi

verify_runtime_assets_readable
echo "starting all services"
journal_since="$(/usr/bin/date -u '+%Y-%m-%d %H:%M:%S UTC')"
start_attempted=1
record_phase SERVICES_STARTING
restart_boundary="$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%S.%3NZ')"
unfence_sqlite_files
"$systemctl_cmd" start "${units[@]}"
for unit in "${units[@]}"; do assert_service_active "$unit"; done
services_started=1
if (( smoke_delay > 0 )); then /usr/bin/sleep "$smoke_delay"; fi
verify_legacy_outward_after_start || die "legacy outward capacity worker acceptance failed"
journal_args=()
for unit in "${units[@]}"; do journal_args+=(-u "$unit"); done
startup_errors="$("$journalctl_cmd" --since "$journal_since" --priority err --no-pager "${journal_args[@]}" 2>&1)" || die "journal smoke command failed"
[[ -z "$startup_errors" || "$startup_errors" == "-- No entries --" ]] || die "startup journal smoke found errors: $startup_errors"
for unit in "${units[@]}"; do
  assert_service_active "$unit"
  current_restarts="$("$systemctl_cmd" show "$unit" --property=NRestarts --value)"
  [[ "$current_restarts" =~ ^[0-9]+$ && "$current_restarts" == "${restart_baseline[$unit]}" ]] || die "service restarted or crash-looped during smoke: $unit"
done
run_db_tool validate --restart-boundary "$restart_boundary" --evidence - "${db_args[@]}" > "$artifact_dir/post-start-evidence.json"
hash_evidence_file "$artifact_dir/post-start-evidence.json"
acceptance_args=(--before "$artifact_dir/preflight-evidence.json" --after "$artifact_dir/post-start-evidence.json" --reconciliation-evidence "$artifact_dir/reconciliation-evidence.json" --output "$artifact_dir/acceptance-evidence.json")
if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  acceptance_args+=(--relocated-from "$health_relocation_source" --relocated-to "$health_relocation_target")
fi
# The bootstrap is deliberately complete before the preflight snapshot, so it
# is now an ordinary managed DB during acceptance rather than a post-stop
# "added" database.
if (( retiring_health == 1 && retired_health_database_present == 1 )); then
  acceptance_args+=(--removed "$retired_health_database")
fi
"$acceptance_validator" "${acceptance_args[@]}" || die "bounded queue/claim/lock acceptance failed"
hash_evidence_file "$artifact_dir/acceptance-evidence.json"
record_phase ACCEPTED
# Acceptance and service health are durable. Release exact fence tokens
# *before* retiring/relocating old database files: the release helper cannot
# open a deleted database to verify a token. New work can now run safely.
release_accepted=1
# The legacy health relocation copies the fenced SQLite file to a new path.
# Release its copied marker with the SAME original token after acceptance,
# otherwise the newly activated health database would remain fenced forever.
if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  relocated_fence_token=""
  for (( arg_index=0; arg_index<${#idle_release_args[@]}; arg_index+=4 )); do
    if [[ "${idle_release_args[$((arg_index + 1))]}" == "$health_relocation_source" ]]; then
      relocated_fence_token="${idle_release_args[$((arg_index + 3))]}"
      break
    fi
  done
  [[ "$relocated_fence_token" =~ ^[0-9a-f-]{36}$ ]] || die "relocated health idle fence token unavailable"
  idle_release_args+=(--db "$health_relocation_target" --token "$relocated_fence_token")
fi
release_rollout_idle_fence || die "accepted release idle fence needs trusted recovery"
# Everything after this line is best-effort retirement of databases/units
# that the accepted new services no longer own. A cleanup failure must not
# stop healthy services.
if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  echo "retiring legacy health database path=$health_relocation_source"
  /usr/bin/rm -f -- "$health_relocation_source" "${health_relocation_source}-wal" "${health_relocation_source}-shm"
  [[ ! -e "$health_relocation_source" && ! -L "$health_relocation_source" ]] || die "legacy health database could not be retired"
  record_phase HEALTH_DB_RELOCATED
fi
retire_health_state_after_acceptance
( prune_host_component_retention ) || echo "post-acceptance component retention deferred" >&2
reconcile_bundled_skills_after_acceptance

completed=1
record_phase COMPLETE
printf '{"status":"complete","targetCommit":"%s","artifactSha256":"%s","environment":"%s","approvalReference":"%s","artifactDir":"%s","completedAt":"%s"}\n' "$expected_commit" "$deployer_artifact_sha256" "$deployer_environment" "$deployer_approval_reference" "$artifact_dir" "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$artifact_dir/deployment-result.json"
/usr/bin/sha256sum "$artifact_dir/deployment-result.json" > "$artifact_dir/deployment-result.sha256"
# Post-acceptance hygiene never invalidates a healthy deployed release.
# The completed cohort is now the newest terminal restore point, so older
# proven backups can be pruned without waiting for another deployment.
( prune_rollout_retention ) || echo "post-acceptance rollout retention deferred; recovery evidence preserved" >&2
# The accepted release is active and the previous release is the rollback
# baseline; the pre-containment retain set is unchanged, so superseded releases
# are reclaimed now instead of accumulating until the next deployment.
( retire_superseded_host_component_receipts && prune_immutable_release_retention ) \
  || echo "post-acceptance immutable release retention deferred" >&2
echo "rollout completed commit=$expected_commit artifacts=$artifact_dir"
\n'"$remote_mcp_env (ignore_errors=no)"
  [[ "$("$systemctl_cmd" show "$remote_mcp_unit" --property=EnvironmentFiles --value)" == "$expected_remote_env" ]] ||
    die "remote MCP EnvironmentFiles mismatch"
  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
      ''|\#*|BRIDGE_MCP_HTTP_CONFIG=/*|BRIDGE_ACP_WORKSPACE_ROOT=/*) ;;
      *) die "unsupported remote MCP defaults assignment" ;;
    esac
  done < "$remote_mcp_env"
  for key in BRIDGE_MCP_HTTP_CONFIG BRIDGE_ACP_WORKSPACE_ROOT; do
    read_env_key "$remote_mcp_env" "$key" ""
    [[ "$resolved_env_value" == /* ]] || die "remote MCP requires explicit $key"
  done
  remote_mcp_installed=1
  if "$systemctl_cmd" is-enabled --quiet "$remote_mcp_unit"; then remote_mcp_enabled=1; fi
fi
# The outward worker shares its interactive owner's DB; its service identity
# cannot introduce another database or independently change its schema role.
if [[ -n "${selected_units[agent-bridge-outward-capacity.service]:-}" ]]; then
  capacity_owner=""
  if [[ -n "${selected_units[agent-bridge-interactive.service]:-}" ]]; then
    capacity_owner="agent-bridge-interactive.service"
  elif [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]]; then
    capacity_owner="agent-bridge-bot.service"
  fi
  [[ -n "$capacity_owner" &&
     "${unit_databases[agent-bridge-outward-capacity.service]}" == "${unit_databases[$capacity_owner]}" ]] ||
    die "outward worker must share the selected interactive database"
fi
if (( retiring_health == 1 && health_already_retired == 0 )); then
  retired_health_database="${unit_databases[agent-bridge-health.service]:-}"
  [[ -n "$retired_health_database" ]] || die "legacy health unit has no resolved database"
  retired_health_database_present=1
fi
if (( orphan_health_adopted == 1 )); then
  [[ -n "$retired_health_database" ]] || die "orphaned health unit has no resolved database"
  for adopted_unit in "${!unit_databases[@]}"; do
    [[ "$adopted_unit" == "agent-bridge-health.service" ]] && continue
    [[ "${unit_databases[$adopted_unit]}" != "$retired_health_database" ]] || die "orphaned health database is still selected by an active unit: $retired_health_database"
  done
  health_database_allowlisted=0
  for database in "${databases[@]}"; do
    [[ "$database" == "$retired_health_database" ]] && health_database_allowlisted=1
  done
  if (( health_database_allowlisted == 0 )); then
    databases+=("$retired_health_database")
    echo "orphaned health database was absent from rollout inventory; backing it up before retirement path=$retired_health_database"
  fi
fi

# The interactive service may own a second production database for the
# autonomy runtime (issue #498). Resolve it from the same validated
# EnvironmentFile chain as its primary DB_PATH, but never require it to
# already exist: a freshly provisioned host may have the env var configured
# before the file has been bootstrapped. autonomy_bootstrap_path stays empty
# whenever the key is unset (requirement 6: single-DB behavior is an exact
# no-op) or the file already exists (it then flows through as an ordinary
# already-present database).
declare -A unit_autonomy_databases=()
autonomy_bootstrap_path=""
autonomy_unit=""
if [[ -n "${selected_units[agent-bridge-interactive.service]:-}" ]]; then
  autonomy_unit="agent-bridge-interactive.service"
elif [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]]; then
  autonomy_unit="agent-bridge-bot.service"
fi
if [[ -n "$autonomy_unit" ]]; then
  autonomy_unit_env="$defaults_dir/${autonomy_unit%.service}"
  autonomy_key=AGENT_BRIDGE_AUTONOMY_DB_PATH
  autonomy_explicit_environment="$("$systemctl_cmd" show "$autonomy_unit" --property=Environment --value)"
  [[ " $autonomy_explicit_environment " != *" $autonomy_key="* ]] || die "explicit systemd $autonomy_key override is unsupported for $autonomy_unit"
  resolved_env_value=""
  read_env_key "$shared_env" "$autonomy_key" ""
  read_env_key "$release_env" "$autonomy_key" "$resolved_env_value"
  autonomy_inherited_value="$resolved_env_value"
  read_env_key "$autonomy_unit_env" "$autonomy_key" "$autonomy_inherited_value"
  autonomy_candidate="$resolved_env_value"
  if [[ -n "$autonomy_candidate" ]]; then
    [[ "$autonomy_candidate" == /* && "$autonomy_candidate" != *[[:space:]]* ]] || die "$autonomy_unit would use an invalid $autonomy_key"
    if [[ -e "$autonomy_candidate" || -L "$autonomy_candidate" ]]; then
      [[ -f "$autonomy_candidate" && ! -L "$autonomy_candidate" ]] || die "missing database or symlinked database for $autonomy_unit autonomy path: $autonomy_candidate"
      autonomy_canonical="$(/usr/bin/realpath -e "$autonomy_candidate")"
      [[ "$autonomy_canonical" == "$autonomy_candidate" ]] || die "autonomy database path for $autonomy_unit is not canonical: $autonomy_candidate"
      [[ -z "${discovered_databases[$autonomy_canonical]:-}" ]] || die "autonomy database duplicates another managed database: $autonomy_canonical"
      unit_autonomy_databases[$autonomy_unit]="$autonomy_canonical"
      discovered_databases[$autonomy_canonical]=1
    else
      [[ -z "${discovered_databases[$autonomy_candidate]:-}" ]] || die "autonomy database duplicates another managed database: $autonomy_candidate"
      autonomy_bootstrap_path="$autonomy_candidate"
      unit_autonomy_databases[$autonomy_unit]="$autonomy_bootstrap_path"
      discovered_databases[$autonomy_bootstrap_path]=1
    fi
  fi
fi

if (( health_already_retired == 1 )); then
  target_databases=()
  for database in "${databases[@]}"; do
    if [[ -z "${discovered_databases[$database]:-}" ]] && [[ "$database" == "$legacy_health_database" || "$database" == */health/health.sqlite || "$database" == */.data-health/health.sqlite ]]; then
      [[ -z "$retired_health_config_database" ]] || die "multiple stale health database inventory entries remain after retired health unit disappeared"
      retired_health_config_database="$database"
      echo "removing retired health database from active rollout inventory path=$database"
      continue
    fi
    target_databases+=("$database")
  done
  databases=("${target_databases[@]}")

  stale_health_candidates=()
  [[ -z "$retired_health_config_database" ]] || stale_health_candidates+=("$retired_health_config_database")
  if [[ -n "$legacy_health_database" && "$legacy_health_database" != "$retired_health_config_database" ]]; then
    stale_health_candidates+=("$legacy_health_database")
  fi
  for database in "${stale_health_candidates[@]}"; do
    [[ "$database" == /* && "$database" != *[[:space:]]* ]] || die "retired health database path is invalid: $database"
    if [[ -e "$database" || -L "$database" ]]; then
      [[ -f "$database" && ! -L "$database" ]] || die "retired health database is unsafe: $database"
      canonical="$(/usr/bin/realpath -e "$database")"
      [[ "$canonical" == "$database" ]] || die "retired health database path is not canonical: $database"
      [[ -z "${discovered_databases[$canonical]:-}" ]] || die "retired health database is still selected by an active unit: $canonical"
      if (( retired_health_database_present == 1 )) && [[ "$retired_health_database" != "$canonical" ]]; then
        die "multiple surviving retired health databases require manual review"
      fi
      retired_health_database="$canonical"
      retired_health_database_present=1
    elif [[ -z "$retired_health_database" ]]; then
      retired_health_database="$database"
    fi
  done

  if (( retired_health_database_present == 1 )); then
    databases+=("$retired_health_database")
    unit_databases[agent-bridge-health.service]="$retired_health_database"
    unit_roles[agent-bridge-health.service]=health
    discovered_databases[$retired_health_database]=1
    echo "retired health database remains; backing it up before retirement path=$retired_health_database"
  elif [[ -n "$retired_health_database" ]]; then
    echo "retired health database is already absent; removing stale inventory path=$retired_health_database"
  fi
fi

declare -A canonical_databases=()
for database_index in "${!databases[@]}"; do
  database="${databases[$database_index]}"
  [[ "$database" == /* && "$database" != *[[:space:]]* ]] || die "database allowlist entries must be canonical absolute paths without whitespace"
  if [[ -n "$health_relocation_target" && "$database" == "$health_relocation_target" ]]; then
    [[ -n "$health_relocation_source" ]] || die "health relocation source is unavailable"
    databases[$database_index]="$health_relocation_source"
    database="$health_relocation_source"
  fi
  if [[ -n "$autonomy_bootstrap_path" && "$database" == "$autonomy_bootstrap_path" ]]; then
    # Not yet on disk — accept it into the allowlist bijection without an
    # existence check, but keep it out of the databases[] array that
    # preflight inspect/backup/build_db_args iterate until the sanctioned
    # bootstrap call (after containment) actually creates it.
    [[ -z "${canonical_databases[$database]:-}" ]] || die "duplicate database allowlist entry: $database"
    canonical_databases[$database]=1
    unset 'databases[database_index]'
    continue
  fi
  [[ -f "$database" && ! -L "$database" ]] || die "missing database or symlinked database: $database"
  canonical="$(/usr/bin/realpath -e "$database")"
  [[ "$canonical" == "$database" ]] || die "database path is not canonical: $database"
  [[ -z "${canonical_databases[$canonical]:-}" ]] || die "duplicate database allowlist entry: $database"
  canonical_databases[$canonical]=1
done
(( ${#canonical_databases[@]} == ${#discovered_databases[@]} )) || die "configured and discovered database inventory counts differ"
for database in "${!canonical_databases[@]}"; do [[ -n "${discovered_databases[$database]:-}" ]] || die "extra configured database not selected by any unit: $database"; done
for database in "${!discovered_databases[@]}"; do [[ -n "${canonical_databases[$database]:-}" ]] || die "discovered database missing from root allowlist: $database"; done
backup_database_inventory=("${databases[@]}")
recovery_db_args=()
for database in "${backup_database_inventory[@]}"; do recovery_db_args+=(--db "$database"); done
for unit in "${!unit_databases[@]}"; do recovery_db_args+=(--resolving-unit "${unit_databases[$unit]}=$unit"); done
for unit in "${!unit_databases[@]}"; do recovery_db_args+=(--database-role "${unit_databases[$unit]}=${unit_roles[$unit]}"); done

if [[ -n "$autonomy_bootstrap_path" ]]; then
  autonomy_parent_dir="$(/usr/bin/dirname -- "$autonomy_bootstrap_path")"
  [[ -d "$autonomy_parent_dir" && ! -L "$autonomy_parent_dir" && "$(/usr/bin/realpath -e "$autonomy_parent_dir")" == "$autonomy_parent_dir" ]] \
    || die "$autonomy_unit autonomy database parent directory is missing or unsafe: $autonomy_parent_dir"
fi

run_as_runtime() {
  "$runuser_cmd" --user "$runtime_user" -- "$@"
}
# Converge installer-owned native authority under the existing release owner.
# The readable actor file remains canonical across activation and rollback;
# only release-matched source declarations and unit fragments are restored.
converge_standalone_native_actors() {
  (( release_mode == 1 )) && [[ "$deployer_mode" == "1" ]] || return 0
  [[ -d "$systemd_unit_dir" ]] || return 0
  validate_secure_path "$defaults_dir" directory
  validate_secure_path "$systemd_unit_dir" directory
  /usr/bin/python3 - "$defaults_dir" "$systemd_unit_dir" "$active_release_dir" "$release_dir" "$runtime_user" "$systemctl_cmd" "$runuser_cmd" "$secure_owner_uid" "$artifact_dir" "${units[@]}" <<'PY'
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

defaults, fragments, previous, target = map(Path, sys.argv[1:5])
user, systemctl, runuser, owner = sys.argv[5:9]
owner = int(owner)
artifact = Path(sys.argv[9])
units = sys.argv[10:]
adapters = {
    "agent-bridge-interactive.service": ("TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_ALLOWED_USER_ID"),
    "agent-bridge-discord-interactive.service": ("DISCORD_ALLOWED_USER_IDS",),
    "agent-bridge-slack-interactive.service": ("SLACK_ALLOWED_USER_IDS",),
}
worker = "agent-bridge-outward-capacity.service"
actor_keys = {key for keys in adapters.values() for key in keys}
source_keys = {f"BRIDGE_{name}_ACTOR_FILES" for name in ("TELEGRAM", "DISCORD", "SLACK")}
actors_path = defaults / "agent-bridge-native-actors"
actor_line = "EnvironmentFile=-/etc/default/agent-bridge-native-actors\n"
# The protected host already has a canonical actor file installed by its
# Platform owner. Retire only that existing shared declaration during the
# guarded release transaction; never rewrite its custom bot/worker units.
protected = "agent-bridge-bot.service" in units
if protected:
    adapters = {"agent-bridge-bot.service": ("TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_ALLOWED_USER_ID")}
    actor_keys = set(adapters["agent-bridge-bot.service"])
if not any(unit in adapters for unit in units) or any(unit not in adapters and unit != worker for unit in units):
    sys.exit(0)

def read_owned(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or path.resolve() != path or info.st_uid != owner or info.st_mode & 0o022:
        raise RuntimeError(f"unsafe standalone configuration path: {path}")
    return path.read_bytes().decode("utf-8")


# Do not overwrite locally owned fragments. A pre-feature rollback may have
# retained the canonical actor file entry without changing the older template.
unit_updates, prior_units = {}, {}
for unit in ([] if protected else units):
    old_template, new_template, fragment = previous / "systemd" / unit, target / "systemd" / unit, fragments / unit
    if not all(path.is_file() for path in (old_template, new_template, fragment)):
        sys.exit(0)
    old = read_owned(old_template).replace("BRIDGE_USER", user)
    installed = read_owned(fragment)
    base_line = f"EnvironmentFile=/etc/default/{unit.removesuffix('.service')}\n"
    if old.count(base_line) != 1 or actor_line in read_owned(new_template):
        sys.exit(0)
    converged = old if actor_line in old else old.replace(base_line, base_line + actor_line)
    if installed not in (old, converged):
        sys.exit(0)
    unit_updates[fragment] = installed.replace(actor_line, "")
    prior_units[fragment] = installed

shared = defaults / "agent-bridge-shared"
release = defaults / "agent-bridge-release"
paths = [shared, defaults / "agent-bridge-bot"] if protected else [shared, release] + [defaults / unit.removesuffix(".service") for unit in units]
contents = {path: read_owned(path) for path in paths if path != shared or path.exists() or path.is_symlink()}

def extract(text):
    kept, actors, sources = [], {}, {}
    for line in text.splitlines(keepends=True):
        key, sep, value = line.strip().partition("=")
        key, value = key.rstrip(), value.strip()
        if key and not key.startswith(("#", ";")):
            if not sep or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key) or value.endswith("\\"):
                raise RuntimeError("unsupported standalone EnvironmentFile syntax")
            if value.startswith(("'", '"')):
                shlex.split(value, comments=False)
                if value.endswith(value[0]):
                    value = value[1:-1]
            if key in actor_keys:
                if not re.fullmatch(r"[A-Za-z0-9_, \t-]*", value):
                    raise RuntimeError("unsupported standalone native actor value")
                actors[key] = value
                continue
            if key in source_keys:
                if key in sources and sources[key] != value:
                    raise RuntimeError("conflicting standalone actor source")
                sources[key] = value
                continue
        kept.append(line)
    return "".join(kept), actors, sources

parsed = {path: extract(text) for path, text in contents.items()}
if protected:
    if "BRIDGE_TELEGRAM_ACTOR_FILES" not in parsed.get(shared, ("", {}, {}))[2]:
        sys.exit(0)
    fragment = read_owned(fragments / "agent-bridge-bot.service")
    if "EnvironmentFile=/etc/default/agent-bridge-bot\n" not in fragment or actor_line not in fragment:
        raise RuntimeError("protected native actor configuration is not canonical")
declared = [value for _, _, sources in parsed.values() for value in sources.values()]
existing = bool(declared)
if existing:
    if any(value != str(actors_path) for value in declared):
        raise RuntimeError("unsupported standalone actor source")
    canonical = read_owned(actors_path)
    extra, actors, source_declarations = extract(canonical)
    if stat.S_IMODE(actors_path.stat().st_mode) != 0o644 or source_declarations or any(line.strip() and not line.lstrip().startswith(("#", ";")) for line in extra.splitlines()):
        raise RuntimeError("unsafe standalone native actor source")
    if any(values for _, values, _ in parsed.values()):
        raise RuntimeError("duplicate standalone native allowlist")
else:
    if actors_path.exists() or actors_path.is_symlink():
        raise RuntimeError("undeclared standalone native actor source; refusing to infer authority")
    actors = {}
    for unit, keys in adapters.items():
        if unit not in units:
            continue
        effective = {}
        for path in (shared, release, defaults / unit.removesuffix(".service")):
            if path in parsed:
                effective.update(parsed[path][1])
        actors.update({key: effective[key] for key in keys if key in effective})
    if not actors:
        sys.exit(0)
    canonical = "".join(f"{key}={value}\n" for key, value in sorted(actors.items()))

def append_source(text, key):
    if text and not text.endswith("\n"):
        text += "\n"
    return text + f"{key}={actors_path}\n"

updates = {path: parsed.get(path, ("", {}, {}))[0] for path in paths}
for unit, keys in adapters.items():
    if unit in units:
        role = defaults / unit.removesuffix(".service")
        updates[role] = append_source(updates[role], "BRIDGE_" + keys[0].split("_", 1)[0] + "_ACTOR_FILES")

# An older, pre-canonical runtime reads its startup allowlist through its
# existing unit. It must read the same current file, not a historical copy.
prior_defaults = contents if existing else updates
if not existing:
    for fragment, installed in prior_units.items():
        if fragment.name in adapters and actor_line not in installed:
            base_line = f"EnvironmentFile=/etc/default/{fragment.name.removesuffix('.service')}\n"
            prior_units[fragment] = installed.replace(base_line, base_line + actor_line)

if existing and all(contents.get(path) == text for path, text in updates.items()) and all(read_owned(path) == text for path, text in unit_updates.items()):
    subprocess.run([runuser, "--user", user, "--", "/usr/bin/test", "-r", str(actors_path)], check=True)
    sys.exit(0)

def publish(path, text, mode):
    # The fixed directories and existing files are root-owned and validated
    # above; never make the private configuration readable to the runtime.
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            stream.write(text.encode("utf-8"))
            stream.flush()
            os.fsync(stream.fileno())
            os.fchmod(stream.fileno(), mode)
            if os.geteuid() == 0:
                os.fchown(stream.fileno(), owner, path.stat().st_gid if path.exists() else 0)
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


# The existing rollout artifact owns a root-only rollback cohort. Do not
# snapshot the canonical allowlist, which must keep current revocations.
rollback = artifact / "native-actor-rollback"
stage = artifact / "native-actor-rollback.next"
if rollback.exists() or stage.exists():
    raise RuntimeError("stale standalone actor rollback evidence")
stage.mkdir(mode=0o700)
changed = []
def update(path, text, mode):
    original = (read_owned(path), stat.S_IMODE(path.stat().st_mode)) if path.exists() else None
    if original and original[0] == text:
        return
    changed.append((path, original))
    publish(path, text, mode)

try:
    for path, text in {**prior_defaults, **prior_units}.items():
        publish(stage / path.name, text, stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o600)
    if not existing:
        update(actors_path, canonical, 0o644)
    subprocess.run([runuser, "--user", user, "--", "/usr/bin/test", "-r", str(actors_path)], check=True)
    # Publish recovery evidence before changing any release-matched configuration.
    os.replace(stage, rollback)
    for path, text in unit_updates.items():
        update(path, text, stat.S_IMODE(path.stat().st_mode))
    for path, text in updates.items():
        update(path, text, stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o600)
    subprocess.run([systemctl, "daemon-reload"], check=True)
except Exception:
    for path, original in reversed(changed):
        if original is None:
            path.unlink(missing_ok=True)
        else:
            publish(path, *original)
    subprocess.run([systemctl, "daemon-reload"], check=True)
    shutil.rmtree(stage, ignore_errors=True)
    shutil.rmtree(rollback, ignore_errors=True)
    raise
print("converged standalone native actor configuration")
PY
}

restore_standalone_native_actors() {
  local rollback="$artifact_dir/native-actor-rollback" name destination
  [[ -e "$rollback" || -L "$rollback" ]] || return 0
  validate_secure_path "$rollback" directory || return 1
  if [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]]; then
    for name in agent-bridge-shared agent-bridge-bot; do
      validate_secure_path "$rollback/$name" file || return 1
      /usr/bin/cp -a -- "$rollback/$name" "$defaults_dir/$name" || return 1
    done
    "$systemctl_cmd" daemon-reload || return 1
    return 0
  fi
  for name in agent-bridge-shared agent-bridge-release "${units[@]}"; do
    if [[ "$name" == *.service ]]; then
      destination="$systemd_unit_dir/$name"
      [[ -f "$rollback/$name" && ! -L "$rollback/$name" ]] || return 1
      /usr/bin/cp -a -- "$rollback/$name" "$destination" || return 1
      name="${name%.service}"
    fi
    if [[ -f "$rollback/$name" && ! -L "$rollback/$name" ]]; then
      /usr/bin/cp -a -- "$rollback/$name" "$defaults_dir/$name" || return 1
    elif [[ "$name" != agent-bridge-shared ]]; then
      return 1
    fi
  done
  "$systemctl_cmd" daemon-reload || return 1
}

converge_runtime_config_directory() {
  local config_dir runtime_gid
  config_dir="$(/usr/bin/dirname -- "$config_file")"
  [[ -d "$config_dir" && ! -L "$config_dir" ]] || die "runtime configuration directory is missing or unsafe: $config_dir"
  /usr/bin/chmod 0750 "$config_dir"
  if (( test_mode == 0 )); then
    runtime_gid="$(/usr/bin/id -g "$runtime_user")"
    /usr/bin/chown "0:$runtime_gid" "$config_dir"
  fi
  run_as_runtime /usr/bin/test -x "$config_dir" || die "runtime user cannot traverse configuration directory: $config_dir"
}
verify_runtime_assets_readable() {
  if [[ -e "$sensor_config_path" || -L "$sensor_config_path" ]]; then
    [[ -f "$sensor_config_path" && ! -L "$sensor_config_path" ]] || die "runtime sensor configuration is unsafe: $sensor_config_path"
    run_as_runtime /usr/bin/test -r "$sensor_config_path" || die "runtime user cannot read sensor configuration: $sensor_config_path"
  fi
}
git_check() {
  [[ "$(run_as_runtime /usr/bin/git -C "$project_dir" rev-parse --is-inside-work-tree)" == "true" ]] || die "project is not a Git worktree"
  [[ "$(run_as_runtime /usr/bin/git -C "$project_dir" branch --show-current)" == "main" ]] || die "project must be on main"
  actual_commit="$(run_as_runtime /usr/bin/git -C "$project_dir" rev-parse HEAD)"
  [[ "$actual_commit" == "$expected_commit" ]] || die "expected commit $expected_commit but found $actual_commit"
  [[ -z "$(run_as_runtime /usr/bin/git -C "$project_dir" status --porcelain --untracked-files=normal)" ]] || die "project must have a clean working tree"
}
code_check() {
  if (( release_mode == 1 )); then
    [[ -f "$project_dir/scripts/rollout-db.ts" && ! -L "$project_dir/scripts/rollout-db.ts" ]] || die "migration helper is missing from active release"
    [[ -f "$project_dir/scripts/rollout-db-impl.ts" && ! -L "$project_dir/scripts/rollout-db-impl.ts" ]] || die "database implementation helper is missing from active release"
    [[ -f "$project_dir/node_modules/tsx/dist/cli.mjs" && ! -L "$project_dir/node_modules/tsx/dist/cli.mjs" ]] || die "tsx runtime is missing from active release"
  else
    git_check
  fi
}

cleanup_manifest_hash() {
  local manifest="$1" wanted="$2"
  /usr/bin/python3 - "$manifest" "$wanted" <<'PY'
import json
import sys

manifest_path, wanted_path = sys.argv[1:]
with open(manifest_path, encoding="utf-8") as handle:
    manifest = json.load(handle)
for entry in manifest.get("files", []):
    if entry.get("path") == wanted_path:
        print(entry.get("sha256", ""))
        break
PY
}

validate_cleanup_artifact() {
  (( release_mode == 1 )) || die "cleanup timer installation requires immutable release mode"
  local manifest="$project_dir/manifest.json" path expected actual
  [[ -f "$manifest" && ! -L "$manifest" ]] || die "cleanup artifact manifest is missing"
  for path in \
    scripts/reap-tmp-artifacts.sh \
    systemd/$CLEANUP_SERVICE_UNIT \
    systemd/$CLEANUP_TIMER_UNIT; do
    [[ -f "$project_dir/$path" && ! -L "$project_dir/$path" ]] || die "cleanup artifact is missing: $path"
    expected="$(cleanup_manifest_hash "$manifest" "$path")"
    [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || die "cleanup artifact is not listed in the release manifest: $path"
    actual="$(/usr/bin/sha256sum "$project_dir/$path" | /usr/bin/cut -d' ' -f1)"
    [[ "$actual" == "$expected" ]] || die "cleanup artifact manifest hash mismatch: $path expected=$expected actual=$actual"
  done
  /usr/bin/grep -Fq 'BRIDGE_CURRENT_RELEASE_DIR' "$project_dir/systemd/$CLEANUP_SERVICE_UNIT" || die "cleanup service is not release-pointer bound"
  /usr/bin/grep -Fq 'scripts/reap-tmp-artifacts.sh' "$project_dir/systemd/$CLEANUP_SERVICE_UNIT" || die "cleanup service does not invoke the packaged reaper"
}

rollback_cleanup_timer() {
  (( cleanup_timer_attempted == 1 && cleanup_timer_completed == 0 )) || return 0
  local unit source destination marker
  echo "rollback cleanup timer: restoring prior unit files and state"
  "$systemctl_cmd" stop "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || true
  "$systemctl_cmd" disable "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || true
  for unit in "$CLEANUP_SERVICE_UNIT" "$CLEANUP_TIMER_UNIT"; do
    destination="$systemd_dir/$unit"
    marker="$cleanup_timer_backup_dir/$unit.absent"
    if [[ -f "$cleanup_timer_backup_dir/$unit" ]]; then
      /usr/bin/cp -f -- "$cleanup_timer_backup_dir/$unit" "$destination"
      /usr/bin/chmod 0644 "$destination"
    elif [[ -f "$marker" ]]; then
      /usr/bin/rm -f -- "$destination"
    else
      echo "rollback cleanup timer: missing backup state for $unit" >&2
      return 1
    fi
  done
  "$systemctl_cmd" daemon-reload >/dev/null 2>&1 || return 1
  if [[ "${cleanup_timer_was_enabled[$CLEANUP_TIMER_UNIT]:-0}" == 1 ]]; then
    "$systemctl_cmd" enable "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || return 1
  else
    "$systemctl_cmd" disable "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || return 1
  fi
  if [[ "${cleanup_timer_was_active[$CLEANUP_TIMER_UNIT]:-0}" == 1 ]]; then
    "$systemctl_cmd" start "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || return 1
  else
    "$systemctl_cmd" stop "$CLEANUP_TIMER_UNIT" >/dev/null 2>&1 || true
  fi
  echo "rollback cleanup timer: restored"
  return 0
}

install_cleanup_timer() {
  validate_cleanup_artifact
  cleanup_timer_attempted=1
  cleanup_timer_backup_dir="$artifact_dir/cleanup-unit-backup"
  /usr/bin/mkdir --mode=0700 -- "$cleanup_timer_backup_dir"
  local unit source destination temporary
  for unit in "$CLEANUP_SERVICE_UNIT" "$CLEANUP_TIMER_UNIT"; do
    source="$project_dir/systemd/$unit"
    destination="$systemd_dir/$unit"
    if [[ -e "$destination" || -L "$destination" ]]; then
      [[ -f "$destination" && ! -L "$destination" ]] || die "existing cleanup unit is not a regular file: $destination"
      /usr/bin/cp -f -- "$destination" "$cleanup_timer_backup_dir/$unit"
      cleanup_timer_was_present[$unit]=1
    else
      : > "$cleanup_timer_backup_dir/$unit.absent"
      cleanup_timer_was_present[$unit]=0
    fi
    if "$systemctl_cmd" is-enabled --quiet "$unit"; then cleanup_timer_was_enabled[$unit]=1; else cleanup_timer_was_enabled[$unit]=0; fi
    if "$systemctl_cmd" is-active --quiet "$unit"; then cleanup_timer_was_active[$unit]=1; else cleanup_timer_was_active[$unit]=0; fi
    temporary="$(/usr/bin/mktemp --tmpdir="$systemd_dir" ".${unit}.XXXXXX")"
    /usr/bin/sed -e "s/BRIDGE_USER/${runtime_user}/g" "$source" > "$temporary"
    /usr/bin/chmod 0644 "$temporary"
    /usr/bin/mv -f -- "$temporary" "$destination"
  done
  "$systemctl_cmd" daemon-reload || die "cleanup timer daemon-reload failed"
  "$systemctl_cmd" enable "$CLEANUP_TIMER_UNIT" || die "cleanup timer enable failed"
  "$systemctl_cmd" start "$CLEANUP_TIMER_UNIT" || die "cleanup timer start failed"
  "$systemctl_cmd" is-enabled --quiet "$CLEANUP_TIMER_UNIT" || die "cleanup timer is not enabled"
  local active_state schedule
  active_state="$($systemctl_cmd show "$CLEANUP_TIMER_UNIT" --property=ActiveState --value)"
  [[ "$active_state" == active ]] || die "cleanup timer is not active: $active_state"
  schedule="$($systemctl_cmd show "$CLEANUP_TIMER_UNIT" --property=TimersCalendar --value)"
  [[ -n "$schedule" && "$schedule" != "n/a" ]] || die "cleanup timer schedule is missing"
  for unit in "$CLEANUP_SERVICE_UNIT" "$CLEANUP_TIMER_UNIT"; do
    local expected_hash actual_hash
    expected_hash="$(/usr/bin/sed -e "s/BRIDGE_USER/${runtime_user}/g" "$project_dir/systemd/$unit" | /usr/bin/sha256sum | /usr/bin/cut -d' ' -f1)"
    actual_hash="$(/usr/bin/sha256sum "$systemd_dir/$unit" | /usr/bin/cut -d' ' -f1)"
    [[ "$expected_hash" == "$actual_hash" ]] || die "installed cleanup unit hash mismatch: $unit"
  done
  cleanup_timer_completed=1
  echo "cleanup timer installed and verified schedule=$schedule"
}

assert_service_active() {
  local unit="$1" active_state sub_state
  if ! "$systemctl_cmd" is-active --quiet "$unit"; then
    echo "service is not active: $unit" >&2
    return 1
  fi
  if "$systemctl_cmd" is-failed --quiet "$unit"; then
    echo "service is failed: $unit" >&2
    return 1
  fi
  if ! active_state="$("$systemctl_cmd" show "$unit" --property=ActiveState --value)" \
    || ! sub_state="$("$systemctl_cmd" show "$unit" --property=SubState --value)"; then
    echo "service state could not be read: $unit" >&2
    return 1
  fi
  if [[ "$active_state" != active || "$sub_state" != running ]]; then
    echo "service is not stably running: $unit state=$active_state/$sub_state" >&2
    return 1
  fi
}
assert_service_ready_for_rollout() {
  local unit="$1" active_state sub_state
  active_state="$($systemctl_cmd show "$unit" --property=ActiveState --value)"
  sub_state="$($systemctl_cmd show "$unit" --property=SubState --value)"
  case "$active_state/$sub_state" in
    active/running) assert_service_active "$unit" ;;
    inactive/dead|inactive/exited|failed/dead|failed/failed) ;;
    activating/auto-restart)
      [[ "$unit" == "agent-bridge-health.service" && "$retiring_health" == 1 ]] || die "service is not in a quiesceable state: $unit state=$active_state/$sub_state"
      ;;
    *) die "service is not in a quiesceable state: $unit state=$active_state/$sub_state" ;;
  esac
}

backup_databases() {
  /usr/bin/mkdir --mode=0700 -- "$backup_set"
  printf 'index\tsource\tbackup\tuid\tgid\tmode\tsize\tsource_sha256\tbackup_sha256\tparent_device\tparent_inode\tparent_uid\tparent_gid\tparent_mode\n' > "$manifest"
  local index source source_dir backup uid gid mode size source_hash backup_hash backup_canonical
  local parent_device parent_inode parent_uid parent_gid parent_mode
  for index in "${!backup_database_inventory[@]}"; do
    source="${backup_database_inventory[$index]}"
    source_dir="$(/usr/bin/dirname "$source")"
    [[ -d "$source_dir" && ! -L "$source_dir" && "$(/usr/bin/realpath -e "$source_dir")" == "$source_dir" ]] || die "database parent is unsafe: $source_dir"
    [[ ! -e "${source}-wal" && ! -e "${source}-shm" ]] || die "database has live WAL/SHM sidecars after service stop: $source"
    backup="$backup_set/$(printf '%02d' "$((index + 1))")-${source##*/}"
    expected_backups[$index]="$backup"
    [[ ! -e "$backup" && ! -L "$backup" ]] || die "backup destination already exists: $backup"
    uid="$(/usr/bin/stat -c %u "$source")"
    gid="$(/usr/bin/stat -c %g "$source")"
    mode="$(/usr/bin/stat -c %a "$source")"
    if [[ -f "$sqlite_fence_record" ]]; then
      mode="$(/usr/bin/python3 -c 'import json,sys; m=json.load(open(sys.argv[1])).get(sys.argv[2]); print(format(m,"o") if m is not None else "")' "$sqlite_fence_record" "$source")"
      [[ -n "$mode" ]] || mode="$(/usr/bin/stat -c %a "$source")"
    fi
    # Root reads through the fence; an unprivileged test-mode run cannot, so it
    # briefly reads the file back at its recorded mode (never in production).
    (( test_mode == 0 )) || /usr/bin/chmod "$mode" "$source"
    size="$(/usr/bin/stat -c %s "$source")"
    source_hash="$(/usr/bin/sha256sum "$source" | /usr/bin/cut -d' ' -f1)"
    parent_device="$(/usr/bin/stat -c %d "$source_dir")"
    parent_inode="$(/usr/bin/stat -c %i "$source_dir")"
    parent_uid="$(/usr/bin/stat -c %u "$source_dir")"
    parent_gid="$(/usr/bin/stat -c %g "$source_dir")"
    parent_mode="$(/usr/bin/stat -c %a "$source_dir")"
    "$cp_cmd" --preserve=all --no-dereference -- "$source" "$backup"
    /usr/bin/chmod "$mode" "$backup"
    [[ -f "$backup" && ! -L "$backup" ]] || die "backup is not a regular file: $backup"
    backup_canonical="$(/usr/bin/realpath -e "$backup")"
    [[ "$backup_canonical" == "$backup" && "$(/usr/bin/dirname "$backup")" == "$backup_set" ]] || die "backup escaped fixed backup directory: $backup"
    backup_hash="$(/usr/bin/sha256sum "$backup" | /usr/bin/cut -d' ' -f1)"
    (( test_mode == 0 )) || /usr/bin/chmod 0 "$source"
    [[ "$source_hash" == "$backup_hash" ]] || die "byte-exact backup verification failed: $source"
    [[ "$(/usr/bin/stat -c %u "$backup")" == "$uid" && "$(/usr/bin/stat -c %g "$backup")" == "$gid" && "$(/usr/bin/stat -c %a "$backup")" == "$mode" && "$(/usr/bin/stat -c %s "$backup")" == "$size" ]] || die "backup metadata verification failed: $source"
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$index" "$source" "$backup" "$uid" "$gid" "$mode" "$size" "$source_hash" "$backup_hash" "$parent_device" "$parent_inode" "$parent_uid" "$parent_gid" "$parent_mode" >> "$manifest"
  done
}

restore_backups() {
  [[ -s "$manifest" ]] || return 0
  echo "restoring pre-rollout databases from $manifest"
  local restore_failed=0 restored_count=0
  local index source source_dir backup uid gid mode size source_hash backup_hash actual_backup_hash
  local parent_device parent_inode parent_uid parent_gid parent_mode
  while IFS=$'\t' read -r index source backup uid gid mode size source_hash backup_hash parent_device parent_inode parent_uid parent_gid parent_mode; do
    [[ "$index" == "index" ]] && continue
    [[ "$index" =~ ^[0-9]+$ && "$index" == "$restored_count" ]] || { echo "invalid rollback manifest index: $index" >&2; restore_failed=1; continue; }
    [[ "$source" == "${backup_database_inventory[$index]:-}" && "$backup" == "${expected_backups[$index]:-}" ]] || { echo "rollback manifest path mismatch at index $index" >&2; restore_failed=1; continue; }
    source_dir="$(/usr/bin/dirname "$source")"
    [[ -f "$source" && ! -L "$source" && -f "$backup" && ! -L "$backup" ]] || { echo "unsafe rollback source or backup at index $index" >&2; restore_failed=1; continue; }
    [[ "$(/usr/bin/realpath -e "$source")" == "$source" && "$(/usr/bin/realpath -e "$backup")" == "$backup" && "$(/usr/bin/dirname "$backup")" == "$backup_set" ]] || { echo "rollback path escaped fixed inventory at index $index" >&2; restore_failed=1; continue; }
    [[ -d "$source_dir" && ! -L "$source_dir" && "$(/usr/bin/realpath -e "$source_dir")" == "$source_dir" && "$(/usr/bin/stat -c %d "$source_dir")" == "$parent_device" && "$(/usr/bin/stat -c %i "$source_dir")" == "$parent_inode" && "$(/usr/bin/stat -c %u "$source_dir")" == "$parent_uid" && "$(/usr/bin/stat -c %g "$source_dir")" == "$parent_gid" && "$(/usr/bin/stat -c %a "$source_dir")" == "$parent_mode" ]] || { echo "rollback parent metadata mismatch at index $index" >&2; restore_failed=1; continue; }
    actual_backup_hash="$(/usr/bin/sha256sum "$backup" | /usr/bin/cut -d' ' -f1)"
    [[ "$source_hash" == "$backup_hash" && "$actual_backup_hash" == "$backup_hash" && "$(/usr/bin/stat -c %u "$backup")" == "$uid" && "$(/usr/bin/stat -c %g "$backup")" == "$gid" && "$(/usr/bin/stat -c %a "$backup")" == "$mode" && "$(/usr/bin/stat -c %s "$backup")" == "$size" ]] || { echo "rollback backup metadata/hash mismatch at index $index" >&2; restore_failed=1; continue; }
    if ! "$restore_cmd" --source "$source" --backup "$backup" --uid "$uid" --gid "$gid" --mode "$mode" --size "$size" --sha256 "$source_hash" --parent-device "$parent_device" --parent-inode "$parent_inode" --parent-uid "$parent_uid" --parent-gid "$parent_gid" --parent-mode "$parent_mode"; then
      echo "descriptor-based rollback failed: $source" >&2; restore_failed=1; continue
    fi
    /usr/bin/rm -f -- "${source}-wal" "${source}-shm"
    [[ "$(/usr/bin/sha256sum "$source" | /usr/bin/cut -d' ' -f1)" == "$source_hash" && "$(/usr/bin/stat -c %u "$source")" == "$uid" && "$(/usr/bin/stat -c %g "$source")" == "$gid" && "$(/usr/bin/stat -c %a "$source")" == "$mode" && "$(/usr/bin/stat -c %s "$source")" == "$size" ]] || { echo "restored database verification failed: $source" >&2; restore_failed=1; continue; }
    restored_count=$((restored_count + 1))
  done < "$manifest"
  (( restored_count == ${#backup_database_inventory[@]} )) || restore_failed=1
  (( restore_failed == 0 )) || { echo "ROLLBACK INCOMPLETE; services remain stopped" >&2; return 1; }
  echo "database rollback completed with metadata and hashes verified"
}

set_private_env_key() {
  local file="$1" key="$2" value="$3" tmp
  [[ -f "$file" && ! -L "$file" ]] || die "private environment file is missing or unsafe: $file"
  tmp="$(/usr/bin/mktemp --tmpdir="$defaults_dir" ".${key}.XXXXXX")"
  /usr/bin/awk -F= -v key="$key" '$1 != key { print }' "$file" > "$tmp"
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  /usr/bin/chmod 0600 "$tmp"
  /usr/bin/mv -f -- "$tmp" "$file"
}

prepare_health_retirement_config() {
  (( retiring_health == 1 )) || return 0
  local interactive_env="$defaults_dir/agent-bridge-interactive"
  [[ -f "$interactive_env" && ! -L "$interactive_env" ]] || die "interactive defaults are required to retire the health service"
  /usr/bin/cp -a -- "$interactive_env" "$artifact_dir/pre-health-retirement-interactive.env"
  /usr/bin/cp -a -- "$config_file" "$artifact_dir/pre-health-retirement-rollout.conf"
  if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
    /usr/bin/cp -a -- "$retired_health_defaults" "$artifact_dir/pre-health-retirement-health.env"
  fi
  if [[ -f "$retired_health_unit" && ! -L "$retired_health_unit" ]]; then
    /usr/bin/cp -a -- "$retired_health_unit" "$artifact_dir/pre-health-retirement-health.service"
  fi
  if [[ -e "$sensor_config_path" || -L "$sensor_config_path" ]]; then
    [[ -f "$sensor_config_path" && ! -L "$sensor_config_path" ]] || die "existing sensor config is unsafe"
    health_sensor_config_existed=1
    /usr/bin/cp -a -- "$sensor_config_path" "$artifact_dir/pre-health-retirement-sensors.json"
  fi

  local ingress_socket="" ingress_token="" crawler_enabled="" crawler_script="" runtime_home python_path
  if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
    resolved_env_value=""
    read_env_key "$retired_health_defaults" BRIDGE_RUN_INGRESS_SOCKET ""
    ingress_socket="$resolved_env_value"
    resolved_env_value=""
    read_env_key "$retired_health_defaults" BRIDGE_RUN_INGRESS_TOKEN ""
    ingress_token="$resolved_env_value"
  fi
  if [[ -n "$ingress_socket" ]]; then set_private_env_key "$interactive_env" BRIDGE_RUN_INGRESS_SOCKET "$ingress_socket"; fi
  if [[ -n "$ingress_token" ]]; then set_private_env_key "$interactive_env" BRIDGE_RUN_INGRESS_TOKEN "$ingress_token"; fi

  resolved_env_value=""
  read_env_key "$shared_env" HEALTH_CONTENT_CRAWLER_ENABLED ""
  crawler_enabled="$resolved_env_value"
  if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
    read_env_key "$retired_health_defaults" HEALTH_CONTENT_CRAWLER_ENABLED "$crawler_enabled"
    crawler_enabled="$resolved_env_value"
  fi
  if [[ "$crawler_enabled" == "1" ]]; then
    resolved_env_value=""
    read_env_key "$shared_env" HEALTH_CONTENT_CRAWLER_SCRIPT ""
    crawler_script="$resolved_env_value"
    if [[ -f "$retired_health_defaults" && ! -L "$retired_health_defaults" ]]; then
      read_env_key "$retired_health_defaults" HEALTH_CONTENT_CRAWLER_SCRIPT "$crawler_script"
      crawler_script="$resolved_env_value"
    fi
    runtime_home="$(/usr/bin/getent passwd "$runtime_user" | /usr/bin/cut -d: -f6)"
    [[ "$runtime_home" == /* ]] || die "runtime home is unavailable for Content Crawler sensor migration"
    [[ -n "$crawler_script" ]] || crawler_script="$runtime_home/content-crawler/scripts/health_check.py"
    python_path="$runtime_home/content-crawler/venv/bin/python3"
    /usr/bin/mkdir -p -- "$(/usr/bin/dirname "$sensor_config_path")"
    /usr/bin/python3 - "$sensor_config_path" "$python_path" "$crawler_script" <<'PY'
import json
import os
import sys
path, command, script = sys.argv[1:]
payload = {"external": []}
if os.path.exists(path):
    with open(path, encoding="utf-8") as handle:
        existing = json.load(handle)
    if not isinstance(existing, dict) or not isinstance(existing.get("external", []), list):
        raise RuntimeError("existing sensor config has invalid external list")
    payload["external"] = [
        item for item in existing.get("external", [])
        if isinstance(item, dict) and item.get("id") != "content-crawler"
    ]
payload["external"].append({
    "id": "content-crawler",
    "label": "Content Crawler health",
    "command": command,
    "args": [script],
    "timeoutMs": 30000,
})
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as handle:
    json.dump(payload, handle, indent=2)
    handle.write("\n")
os.chmod(tmp, 0o644)
os.replace(tmp, path)
PY
    /usr/bin/chmod 0644 "$sensor_config_path"
    set_private_env_key "$interactive_env" AGENT_BRIDGE_SENSOR_CONFIG "$sensor_config_path"
  fi
  health_retirement_config_prepared=1
}

restore_health_retirement_config() {
  (( health_retirement_config_prepared == 1 )) || return 0
  local interactive_env="$defaults_dir/agent-bridge-interactive"
  /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-interactive.env" "$interactive_env" || return 1
  /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-rollout.conf" "$config_file" || return 1
  if [[ -f "$artifact_dir/pre-health-retirement-health.env" ]]; then
    /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-health.env" "$retired_health_defaults" || return 1
  fi
  if [[ -f "$artifact_dir/pre-health-retirement-health.service" ]]; then
    /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-health.service" "$retired_health_unit" || return 1
    "$systemctl_cmd" daemon-reload >/dev/null 2>&1 || return 1
  fi
  if (( health_sensor_config_existed == 1 )); then
    /usr/bin/cp -a -- "$artifact_dir/pre-health-retirement-sensors.json" "$sensor_config_path" || return 1
  else
    /usr/bin/rm -f -- "$sensor_config_path" || return 1
  fi
  return 0
}

retire_health_state_after_acceptance() {
  (( retiring_health == 1 )) || return 0
  if (( health_already_retired == 0 )); then
    # reset-failed rejects a unit that is no longer loaded, so clear the
    # crash-loop state while the fragment still exists.
    "$systemctl_cmd" reset-failed agent-bridge-health.service || die "failed to clear retired health service failed state"
    "$systemctl_cmd" disable agent-bridge-health.service >/dev/null 2>&1 || die "failed to disable retired health service"
    if "$systemctl_cmd" is-enabled --quiet agent-bridge-health.service >/dev/null 2>&1; then
      die "retired health service remains enabled"
    fi
  fi
  /usr/bin/rm -f -- "$retired_health_unit" "$retired_health_defaults"
  if (( retired_health_database_present == 1 )); then
    /usr/bin/rm -f -- "$retired_health_database" "${retired_health_database}-wal" "${retired_health_database}-shm"
    [[ ! -e "$retired_health_database" && ! -L "$retired_health_database" ]] || die "retired health database could not be removed"
  elif [[ -n "$retired_health_database" ]]; then
    [[ ! -e "$retired_health_database" && ! -L "$retired_health_database" ]] || die "retired health database unexpectedly exists after acceptance"
  fi
  /usr/bin/python3 - "$config_file" "$retired_health_database" "$health_relocation_target" "$retired_health_config_database" <<'PY'
import os
import sys
path, health_db, relocation_target, config_health_db = sys.argv[1:]
drop_prefixes = ("unit=agent-bridge-health.service", "legacy_database=")
drop_exact = set()
if health_db:
    drop_exact.add(f"database={health_db}")
if relocation_target:
    drop_exact.add(f"database={relocation_target}")
if config_health_db:
    drop_exact.add(f"database={config_health_db}")
with open(path, encoding="utf-8") as handle:
    lines = handle.read().splitlines()
kept = [line for line in lines if line not in drop_exact and not any(line.startswith(prefix) for prefix in drop_prefixes)]
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as handle:
    handle.write("\n".join(kept) + "\n")
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
  local env_file tmp
  for env_file in "$shared_env" "$defaults_dir/agent-bridge-interactive"; do
    [[ -f "$env_file" && ! -L "$env_file" ]] || continue
    tmp="$(/usr/bin/mktemp --tmpdir="$defaults_dir" .retire-health-env.XXXXXX)"
    /usr/bin/awk -F= '
      $1 == "TELEGRAM_BOT_TOKEN_HEALTH" { next }
      $1 ~ /^HEALTH_/ { next }
      { print }
    ' "$env_file" > "$tmp"
    /usr/bin/chmod 0600 "$tmp"
    /usr/bin/mv -f -- "$tmp" "$env_file"
  done
  "$systemctl_cmd" daemon-reload
  if (( health_already_retired == 1 )); then
    echo "persisted converged rollout inventory for already-absent retired health service"
  fi
  record_phase HEALTH_STATE_RETIRED
}

verify_legacy_outward_after_start() {
  (( release_mode == 1 )) || return 0
  [[ -n "${selected_units[agent-bridge-bot.service]:-}" ]] || return 0
  local worker="agent-bridge-outward-capacity.service"
  if [[ -f "$current_pointer/scripts/install-outward-capacity.sh" ]]; then
    [[ -f "$systemd_unit_dir/$worker" && ! -L "$systemd_unit_dir/$worker" ]] ||
      { echo "legacy outward capacity unit missing after activation" >&2; return 1; }
    "$systemctl_cmd" is-active --quiet "$worker" ||
      { echo "legacy outward capacity worker did not start" >&2; return 1; }
  elif "$systemctl_cmd" is-active --quiet "$worker"; then
    echo "legacy outward capacity worker remained active after rollback" >&2
    return 1
  fi
}

restore_previous_release_and_start() {
  (( release_mode == 1 )) || return 0
  restore_health_retirement_config || { echo "health retirement config rollback failed" >&2; return 1; }
  restore_standalone_native_actors || { echo "standalone native actor configuration rollback failed" >&2; return 1; }
  local -a recovery_units=("${rollback_units[@]}")
  [[ "$previous_pointer_target" =~ ^[0-9a-f]{40}$ ]] || { echo "previous release pointer target is unavailable" >&2; return 1; }
  record_recovery_phase POINTER_ROLLBACK_STARTED || return 1
  local current_recovery_target
  current_recovery_target="$(/usr/bin/readlink -- "$current_pointer")" || { echo "current release pointer cannot be read during recovery" >&2; recontain_after_recovery_failure; return 1; }
  if [[ "$current_recovery_target" == "$previous_pointer_target" ]]; then
    "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --converge-active-host-components || { recontain_after_recovery_failure; return 1; }
  elif [[ "$current_recovery_target" == "$expected_commit" ]]; then
    "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$previous_pointer_target" || { recontain_after_recovery_failure; return 1; }
  else
    echo "current release pointer mismatch during recovery: expected active target $expected_commit or previous target $previous_pointer_target, got $current_recovery_target" >&2
    recontain_after_recovery_failure
    return 1
  fi
  if [[ "$(/usr/bin/readlink -- "$current_pointer")" != "$previous_pointer_target" ]]; then
    echo "previous release pointer verification failed" >&2
    recontain_after_recovery_failure
    return 1
  fi
  record_recovery_phase POINTER_ROLLED_BACK || return 1
  echo "restarting verified previous release commit=$previous_pointer_target"
  "$systemctl_cmd" reset-failed "${recovery_units[@]}" || { recontain_after_recovery_failure; return 1; }
  declare -A recovery_restart_baseline=()
  for unit in "${recovery_units[@]}"; do
    if ! recovery_restart_baseline[$unit]="$( "$systemctl_cmd" show "$unit" --property=NRestarts --value )" \
      || [[ ! "${recovery_restart_baseline[$unit]}" =~ ^[0-9]+$ ]]; then
      echo "invalid recovery NRestarts baseline for $unit" >&2
      recontain_after_recovery_failure
      return 1
    fi
  done
  local recovery_since startup_errors current_restarts recovery_evidence recovery_queue_evidence
  local -a recovery_journal_args=()
  for unit in "${recovery_units[@]}"; do recovery_journal_args+=(-u "$unit"); done
  recovery_since="$(/usr/bin/date -u '+%Y-%m-%d %H:%M:%S UTC')"
  record_recovery_phase PREVIOUS_RELEASE_STARTING || return 1
  unfence_sqlite_files || { recontain_after_recovery_failure; return 1; }
  "$systemctl_cmd" start "${recovery_units[@]}" || { recontain_after_recovery_failure; return 1; }
  for unit in "${recovery_units[@]}"; do assert_service_active "$unit" || { recontain_after_recovery_failure; return 1; }; done
  (( smoke_delay > 0 )) && /usr/bin/sleep "$smoke_delay"
  verify_legacy_outward_after_start || { recontain_after_recovery_failure; return 1; }
  for unit in "${recovery_units[@]}"; do assert_service_active "$unit" || { recontain_after_recovery_failure; return 1; }; done
  startup_errors="$($journalctl_cmd --since "$recovery_since" --priority err --no-pager "${recovery_journal_args[@]}" 2>&1)" || { recontain_after_recovery_failure; return 1; }
  [[ -z "$startup_errors" || "$startup_errors" == "-- No entries --" ]] || { echo "previous release journal smoke failed" >&2; recontain_after_recovery_failure; return 1; }
  for unit in "${recovery_units[@]}"; do
    if ! current_restarts="$($systemctl_cmd show "$unit" --property=NRestarts --value)" \
      || [[ ! "$current_restarts" =~ ^[0-9]+$ ]]; then
      echo "invalid recovery NRestarts reading for $unit" >&2
      recontain_after_recovery_failure
      return 1
    fi
    if [[ "$current_restarts" != "${recovery_restart_baseline[$unit]}" ]]; then
      echo "previous release restart stability failed" >&2
      recontain_after_recovery_failure
      return 1
    fi
  done
  recovery_evidence="$artifact_dir/recovery-acceptance-evidence.json"
  run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${recovery_db_args[@]}" > "$recovery_evidence" || { recontain_after_recovery_failure; return 1; }
  if ! hash_evidence_file "$recovery_evidence"; then
    echo "recovery acceptance evidence hashing failed" >&2
    recontain_after_recovery_failure
    return 1
  fi
  recovery_queue_evidence="$artifact_dir/recovery-queue-evidence.json"
  run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${recovery_db_args[@]}" > "$recovery_queue_evidence" || { recontain_after_recovery_failure; return 1; }
  if ! hash_evidence_file "$recovery_queue_evidence"; then
    echo "recovery queue evidence hashing failed" >&2
    recontain_after_recovery_failure
    return 1
  fi
  record_recovery_phase PREVIOUS_RELEASE_ACCEPTED || return 1
  recovery_running=1
  return 0
}

hash_evidence_file() {
  local evidence_file="$1" sidecar="${1%.json}.sha256"
  [[ -f "$evidence_file" && ! -L "$evidence_file" ]] || return 1
  if (( test_mode == 1 )) && [[ "${FAKE_FAIL_RECOVERY_EVIDENCE_HASH:-}" == 1 && "$evidence_file" == *recovery-* ]]; then
    return 1
  fi
  /usr/bin/sha256sum "$evidence_file" > "$sidecar" || return 1
  [[ -f "$sidecar" && ! -L "$sidecar" && -s "$sidecar" ]]
}

record_phase() {
  local phase_name="$1"
  if (( test_mode == 1 )) && [[ "$phase_name" == FAILED_RESTORED && "${FAKE_FAIL_TERMINAL_RECOVERY_LEDGER:-}" == 1 ]]; then
    return 1
  fi
  if (( test_mode == 1 )) && [[ "$phase_name" == COMPLETE && "${FAKE_FAIL_COMPLETE_LEDGER:-}" == 1 ]]; then
    return 1
  fi
  printf 'phase=%s timestamp=%s\n' "$phase_name" "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" >> "$phase_ledger"
  /usr/bin/sha256sum "$phase_ledger" > "$phase_ledger.sha256"
}

# Keep the newest proven terminal rollout. Older proven terminal evidence and
# its matching backup set are removed before disk admission. This preserves an
# auditable completed cohort without allowing retained backup copies to
# deadlock the next rollback-safe rollout. Ambiguous, in-progress, and
# sentinel-referenced artifacts are never deleted.
ROLLOUT_TERMINAL_RETENTION_COUNT=1
ROLLOUT_EVIDENCE_BUDGET_BYTES=16777216
ROLLOUT_SAFETY_RESERVE_BYTES=268435456
ROLLOUT_SYSTEM_CONFIG_BUDGET_BYTES=1048576
ROLLOUT_RELEASE_COMMIT_BUDGET_BYTES=1048576

rollout_artifact_has_last_phase() {
  local dir="$1" pattern="$2" ledger="$1/phase-ledger.log" last
  [[ -f "$ledger" && ! -L "$ledger" && -f "$ledger.sha256" && ! -L "$ledger.sha256" ]] || return 1
  /usr/bin/sha256sum -c "$ledger.sha256" >/dev/null 2>&1 || return 1
  last="$(/usr/bin/grep '^phase=' "$ledger" | /usr/bin/tail -n 1 || true)"
  [[ "$last" =~ ^phase=($pattern)\  ]]
}

rollout_artifact_is_terminal() {
  rollout_artifact_has_last_phase "$1" 'COMPLETE|FAILED_RESTORED|PRE_BACKUP_RECOVERED'
}

remove_named_child_directory() {
  local root="$1" name="$2" target canonical root_canonical
  target="$root/$name"
  [[ -d "$target" && ! -L "$target" ]] || return 1
  canonical="$(/usr/bin/realpath -e -- "$target")"
  root_canonical="$(/usr/bin/realpath -e -- "$root")"
  [[ "$canonical" == "$root_canonical/$name" ]] || return 1
  /usr/bin/rm -rf -- "$canonical"
}

prune_rollout_retention() {
  local retention_count="$ROLLOUT_TERMINAL_RETENTION_COUNT"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_RETENTION_COUNT:-}" ]] && retention_count="$AGENT_BRIDGE_ROLLOUT_RETENTION_COUNT"
  [[ "$retention_count" =~ ^[1-9][0-9]*$ ]] || die "rollout retention must preserve at least one qualified restore point"
  local -a terminal=() refused=()
  local entry base
  while IFS= read -r entry; do
    [[ -n "$entry" ]] || continue
    [[ -d "$entry" && ! -L "$entry" ]] || continue
    base="$(/usr/bin/basename -- "$entry")"
    [[ "$base" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{40}$ ]] || continue
    # The running attempt is non-terminal before admission, but after
    # acceptance it becomes the newest proven restore point. Include it
    # then so superseded terminal backups can be pruned immediately.
    if [[ "$entry" == "$artifact_dir" ]] && ! rollout_artifact_is_terminal "$entry"; then
      continue
    fi
    if rollout_artifact_is_terminal "$entry"; then
      terminal+=("$base")
    elif rollout_artifact_has_last_phase "$entry" PRECONDITION_FAILED \
      && [[ ! -e "$backup_dir/$base" && ! -L "$backup_dir/$base" ]]; then
      refused+=("$base")
    fi
  done < <(/usr/bin/find "$log_dir" -mindepth 1 -maxdepth 1 -type d -print | /usr/bin/sort)
  # Refused attempts never stopped a service or wrote a backup, so their
  # evidence is pruned separately and never displaces a completed cohort.
  local refused_pruned=0 refused_index
  for (( refused_index=0; refused_index < ${#refused[@]} - retention_count; refused_index++ )); do
    remove_named_child_directory "$log_dir" "${refused[$refused_index]}" || die "failed to prune refused rollout evidence: ${refused[$refused_index]}"
    refused_pruned=$((refused_pruned + 1))
  done
  echo "rollout refused-attempt retention pruned=${refused_pruned}"
  local pruned=0 retained=${#terminal[@]} reclaimed_bytes=0 backup_bytes
  if (( ${#terminal[@]} > retention_count )); then
    local index name backup
    local remove_until=$(( ${#terminal[@]} - retention_count ))
    for (( index=0; index<remove_until; index++ )); do
      name="${terminal[$index]}"
      if [[ "$name" == "$(/usr/bin/basename -- "$artifact_dir")" ]]; then
        echo "rollout retention protected_backup=$name reason=current_accepted_attempt"
        continue
      fi
      backup="$backup_dir/$name"
      # Remove data first, evidence last. If backup cleanup is interrupted,
      # the verified ledger must remain for a later safe retry.
      if [[ -e "$backup" || -L "$backup" ]]; then
        if [[ ! -d "$backup" || -L "$backup" ]]; then
          echo "rollout retention protected_backup=$name reason=unsafe_backup_path"
          continue
        fi
        backup_bytes="$(/usr/bin/du -sb -- "$backup" 2>/dev/null | /usr/bin/cut -f1)"
        remove_named_child_directory "$backup_dir" "$name" || die "failed to prune proven terminal rollout backup: $name"
        [[ "$backup_bytes" =~ ^[0-9]+$ ]] && reclaimed_bytes=$((reclaimed_bytes + backup_bytes))
      fi
      remove_named_child_directory "$log_dir" "$name" || die "failed to prune proven terminal rollout evidence: $name"
      pruned=$((pruned + 1))
    done
    retained=$(( ${#terminal[@]} - pruned ))
  fi
  echo "rollout retention pruned=${pruned} retained_terminal=${retained} reclaimed_backup_bytes=${reclaimed_bytes}"
  # Historical backup cohorts without verified terminal evidence remain.
  # Name exact ambiguous cohorts for a later bounded recovery audit.
  local protected_count=0
  local held_name held_path
  for held_path in "$backup_dir"/*; do
    [[ -d "$held_path" && ! -L "$held_path" ]] || continue
    held_name="$(/usr/bin/basename -- "$held_path")"
    [[ "$held_name" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{40}$ ]] || continue
    if ! rollout_artifact_is_terminal "$log_dir/$held_name"; then
      echo "rollout retention protected_backup=$held_name reason=terminal_evidence_missing_or_invalid"
      protected_count=$((protected_count + 1))
    fi
  done
  echo "rollout retention protected_ambiguous_count=${protected_count}"
}

# The active pointer is the only rollback baseline for this transaction.  The
# target has already been staged and is needed for activation.  Every other
# immutable release is disposable only when it proves its own identity and is
# not referenced by an in-progress host-component preparation receipt.
# A host-component preparation receipt protects its release while a rollout
# is in progress. After acceptance only the new active release and the
# rollback release can be activated again, so other receipts are retired and
# their releases become reclaimable (#1100). Without this every activated
# release kept its receipt and immutable release retention never pruned.
retire_superseded_host_component_receipts() {
  (( release_mode == 1 )) || return 0
  local receipts="$release_root/.host-components-prepared" entry name retired=0
  [[ -d "$receipts" && ! -L "$receipts" ]] || { echo "host component receipt retirement retired=0"; return 0; }
  while IFS= read -r entry; do
    name="$(/usr/bin/basename -- "$entry" .json)"
    [[ "$(/usr/bin/basename -- "$entry")" == "$name.json" && "$name" =~ ^[0-9a-f]{40}$ ]] || continue
    [[ "$name" != "$expected_commit" && "$name" != "$previous_pointer_target" ]] || continue
    [[ -f "$entry" && ! -L "$entry" ]] || continue
    /usr/bin/rm -f -- "$entry" || return 1
    retired=$((retired + 1))
  done < <(/usr/bin/find "$receipts" -mindepth 1 -maxdepth 1 -type f -name '*.json' -print | /usr/bin/sort)
  echo "host component receipt retirement retired=${retired} retained_active=${expected_commit} retained_rollback=${previous_pointer_target}"
}

prune_immutable_release_retention() {
  (( release_mode == 1 )) || return 0
  local entry name manifest receipt manifest_commit unsafe_entry unsafe_owner pruned=0
  while IFS= read -r entry; do
    [[ -d "$entry" && ! -L "$entry" ]] || continue
    name="$(/usr/bin/basename -- "$entry")"
    [[ "$name" =~ ^[0-9a-f]{40}$ ]] || continue
    [[ "$name" != "$pointer_target" && "$name" != "$expected_commit" ]] || continue
    receipt="$release_root/.host-components-prepared/$name.json"
    [[ ! -e "$receipt" && ! -L "$receipt" ]] || continue
    manifest="$entry/manifest.json"
    [[ -f "$manifest" && ! -L "$manifest" ]] || continue
    manifest_commit="$(/usr/bin/grep -m1 -oE '"commit"[[:space:]]*:[[:space:]]*"[0-9a-f]{40}"' "$manifest" | /usr/bin/sed -E 's/.*"([0-9a-f]{40})"/\1/')"
    [[ "$manifest_commit" == "$name" ]] || continue
    unsafe_entry="$(/usr/bin/find "$entry" \( -type f -o -type d \) -perm /222 -print -quit)"
    unsafe_owner="$(/usr/bin/find "$entry" \( -type f -o -type d \) ! -uid "$secure_owner_uid" -print -quit)"
    [[ -z "$unsafe_entry" && -z "$unsafe_owner" ]] || continue
    /usr/bin/chmod -R u+w -- "$entry" || die "failed to make immutable release removable: $name"
    remove_named_child_directory "$release_root" "$name" || die "failed to prune unreferenced immutable release: $name"
    local provenance="$release_root/.${name}.staging-provenance.json"
    if [[ -e "$provenance" || -L "$provenance" ]]; then
      [[ -f "$provenance" && ! -L "$provenance" ]] || die "unsafe staging provenance for pruned release: $name"
      /usr/bin/rm -f -- "$provenance" || die "failed to prune provenance for immutable release: $name"
    fi
    pruned=$((pruned + 1))
  done < <(/usr/bin/find "$release_root" -mindepth 1 -maxdepth 1 -type d -print | /usr/bin/sort)
  echo "immutable release retention pruned=${pruned} retained_active=${pointer_target} retained_target=${expected_commit}"
}

prune_host_component_retention() {
  (( release_mode == 1 )) || return 0
  local active
  active="$(/usr/bin/readlink -- "$current_pointer" 2>/dev/null || true)"
  if [[ "$active" != "$expected_commit" || ! "$previous_pointer_target" =~ ^[0-9a-f]{40}$ || "$previous_pointer_target" == "$expected_commit" \
    || ! -d "$release_root/$previous_pointer_target" ]]; then
    echo "host component retention skipped reason=release_pins_ambiguous"
    return 0
  fi
  local helper="$release_root/$expected_commit/scripts/host-component-retention.sh"
  if [[ ! -f "$helper" || -L "$helper" ]] || ! ( validate_secure_path "$helper" file ); then
    echo "host component retention skipped reason=accepted_release_helper_unavailable"
    return 0
  fi
  # shellcheck source=scripts/host-component-retention.sh
  source "$helper"
  local unit
  local -a retention_env_files=("$shared_env" "$release_env")
  for unit in "${units[@]}"; do retention_env_files+=("$defaults_dir/${unit%.service}"); done
  prune_host_component_versions agy "$(agy_component_root)/components" remove_agy_version_directory agy_version_dir_is_managed \
    "$release_root/$expected_commit" "$release_root/$previous_pointer_target"
  local runtime_home
  runtime_home="$(resolve_runtime_home 2>/dev/null)" || { echo "host component retention skipped provider=cursor reason=runtime_home_unavailable"; return 0; }
  prune_host_component_versions cursor "$runtime_home/.local/share/agent-bridge/cursor-acp/versions" remove_runtime_child_directory cursor_version_dir_is_managed \
    "$release_root/$expected_commit" "$release_root/$previous_pointer_target" "$runtime_home/.local/bin/cursor-agent"
}

# Bundled Skills live in the runtime user's shared Skills home, which a release
# swap never touches. After acceptance, bring installed bundled-owned Skills in
# line with the accepted release. User-owned and locally edited Skills are left
# alone by the manager. This is hygiene: it never fails the accepted rollout.
reconcile_bundled_skills_after_acceptance() {
  (( release_mode == 1 )) || return 0
  local release_dir="$release_root/$expected_commit" runtime_home tsx manager output
  tsx="$release_dir/node_modules/tsx/dist/cli.mjs"
  manager="$release_dir/scripts/skill-manager.ts"
  if [[ ! -f "$tsx" || -L "$tsx" || ! -f "$manager" || -L "$manager" ]]; then
    echo "bundled skill reconciliation skipped reason=skill_manager_unavailable"
    return 0
  fi
  runtime_home="$(resolve_runtime_home 2>/dev/null)" || { echo "bundled skill reconciliation skipped reason=runtime_home_unavailable"; return 0; }
  if output="$(run_as_runtime /usr/bin/env -C "$runtime_home" HOME="$runtime_home" SHARED_MEMORY_HOME="$runtime_home" "$node_bin" "$tsx" "$manager" reconcile-bundled 2>&1)"; then
    echo "bundled skill reconciliation complete: $(printf '%s' "$output" | /usr/bin/tr -s '[:space:]' ' ' | /usr/bin/cut -c1-600)"
  else
    echo "bundled skill reconciliation failed (non-fatal): $(printf '%s' "$output" | /usr/bin/tr -s '[:space:]' ' ' | /usr/bin/cut -c1-600)" >&2
  fi
  return 0
}

regular_file_bytes() {
  local path="$1"
  if [[ ! -e "$path" && ! -L "$path" ]]; then
    printf '0'
    return 0
  fi
  [[ -f "$path" && ! -L "$path" ]] || die "disk admission cannot measure a non-regular path"
  /usr/bin/stat -c %s -- "$path"
}

# Managed host components are charged to their actual destination
# filesystem, never a single hardcoded root. Cursor installs beneath the
# runtime user's home directory; every other managed component installs
# beneath the root-owned /opt/agent-bridge/host-components tree.
resolve_runtime_home() {
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_RUNTIME_HOME:-}" ]]; then
    printf '%s' "${AGENT_BRIDGE_ROLLOUT_RUNTIME_HOME}"
    return 0
  fi
  local home
  home="$(/usr/bin/getent passwd "$runtime_user" | /usr/bin/cut -d: -f6)"
  [[ "$home" == /* ]] || die "runtime user home directory is unavailable for host-component admission"
  printf '%s' "$home"
}

ROLLOUT_HOST_COMPONENT_ROOT="${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_ROOT:-/opt/agent-bridge/host-components}"

# The Agy installer's own root, including its supported override, so retention
# and installation always resolve the same directory.
agy_component_root() {
  printf '%s' "${AGENT_BRIDGE_AGY_ACP_ROOT:-$ROLLOUT_HOST_COMPONENT_ROOT/agy-acp}"
}

host_component_root_for() {
  local id="$1"
  if [[ "$id" == cursor-acp ]]; then
    resolve_runtime_home
  else
    printf '%s' "$ROLLOUT_HOST_COMPONENT_ROOT"
  fi
}

# Prints "<id>\t<installer>\t<phase_protocol 0|1>" for every host component a
# release declares.
parse_release_host_components() {
  local release_dir="$1"
  [[ -f "$release_dir/package.json" && ! -L "$release_dir/package.json" ]] || die "release package manifest is missing: $release_dir"
  /usr/bin/python3 - "$release_dir/package.json" <<'PY'
import json, sys
manifest = json.load(open(sys.argv[1], encoding="utf-8"))
components = manifest.get("agentBridge", {}).get("hostComponents", [])
if not isinstance(components, list):
    raise SystemExit("host component manifest is malformed")
for component in components:
    if not isinstance(component, dict):
        raise SystemExit("host component manifest is malformed")
    component_id = component.get("id")
    installer = component.get("installer")
    if not isinstance(component_id, str) or not component_id:
        raise SystemExit("host component manifest entry is missing an id")
    if not isinstance(installer, str) or not installer.startswith("scripts/") or ".." in installer.split("/"):
        raise SystemExit("host component installer path is unsafe")
    phase = 1 if component.get("phase_protocol") == 1 else 0
    print(f"{component_id}\t{installer}\t{phase}")
PY
}

# Cursor's installer enforces its unprivileged-runtime-user boundary on
# every invocation, including this measurement call - never invoke it as
# root.
host_component_required_bytes() {
  local release_dir="$1" installer="$2" id="$3" bytes
  [[ -f "$release_dir/$installer" && ! -L "$release_dir/$installer" ]] || die "host component installer is missing: $release_dir/$installer"
  if [[ "$id" == cursor-acp ]]; then
    bytes="$(run_as_runtime /usr/bin/env "AGENT_BRIDGE_CURSOR_ACP_USER=$runtime_user" /usr/bin/bash "$release_dir/$installer" --print-required-bytes)" || die "host component byte preflight failed: $release_dir/$installer"
  else
    bytes="$(/usr/bin/bash "$release_dir/$installer" --print-required-bytes)" || die "host component byte preflight failed: $release_dir/$installer"
  fi
  bytes="${bytes//$'\n'/}"
  [[ "$bytes" =~ ^[0-9]+$ ]] || die "host component byte preflight was not numeric: $release_dir/$installer"
  printf '%s' "$bytes"
}

# Where a component's payload actually lives on disk, for measuring an
# already-installed legacy footprint. Must track each installer's own
# managed root exactly - install-cursor-acp.sh has always installed beneath
# the runtime user's home (~/.local/share/agent-bridge/cursor-acp), never
# under the root-owned /opt tree that host_component_root_for's admission
# bucket otherwise defaults to for every other component.
legacy_host_component_installed_root() {
  local id="$1"
  if [[ "$id" == cursor-acp ]]; then
    printf '%s/.local/share/agent-bridge/cursor-acp' "$(resolve_runtime_home)"
  elif [[ "$id" == agy-acp ]]; then
    agy_component_root
  else
    printf '%s/%s' "$ROLLOUT_HOST_COMPONENT_ROOT" "$id"
  fi
}

# A legacy (pre-phase-protocol) previous release must never be invoked with
# invented prepare/commit semantics. Its rollback allocation is instead
# conservatively bounded from the bytes it already occupies on its actual
# installed root - the same footprint a from-scratch reinstall would need
# to stage alongside, scaled by the same safety factor the phased
# installers apply to a remote archive's Content-Length. When nothing is
# installed yet there is nothing safe to bound, so admission must refuse
# rather than guess.
legacy_host_component_reserve_bytes() {
  local id="$1" root
  root="$(legacy_host_component_installed_root "$id")" || exit 1
  # A legacy component that has never created its managed root has no
  # rollback footprint to reserve. This is distinct from an unsafe or
  # uninspectable root: a dangling symlink still fails closed below.
  if [[ ! -e "$root" && ! -L "$root" ]]; then
    printf '0'
    return 0
  fi
  local safety_factor="${AGENT_BRIDGE_ROLLOUT_LEGACY_HOST_COMPONENT_SAFETY_FACTOR:-4}"
  [[ "$safety_factor" =~ ^[0-9]+$ ]] || die "legacy host component safety factor is not numeric"
  /usr/bin/python3 - "$root" "$safety_factor" <<'PY'
import os, stat, sys
root, factor = sys.argv[1], int(sys.argv[2])
if not os.path.isdir(root) or os.path.islink(root):
    print("unbounded")
    raise SystemExit(0)
total = 0
for current, _dirs, files in os.walk(root, followlinks=False):
    for name in files:
        path = os.path.join(current, name)
        try:
            info = os.lstat(path)
        except OSError:
            print("unbounded")
            raise SystemExit(0)
        if not stat.S_ISREG(info.st_mode):
            continue
        total += info.st_size
print(total * factor)
PY
}

# Prints "<destination-path>\t<bytes>\t<category>" lines for one release's
# declared host components. Legacy (non-phased) entries are tolerated only
# for the previous release and are never executed with phase semantics.
# A process-substitution consumer (`< <(cmd)`) runs `cmd` in its own
# unmonitored subshell - a `die` inside it would only exit that subshell,
# silently truncating the loop instead of aborting the rollout. Every call
# here that can fail closed is therefore captured into a variable first and
# explicitly checked, then read back via a here-string (no extra subshell).
host_component_requirement_lines() {
  local release_dir="$1" label="$2" id installer phase_protocol dest bytes parsed
  parsed="$(parse_release_host_components "$release_dir")" || die "release host component manifest is malformed: $release_dir"
  [[ -n "$parsed" ]] || return 0
  while IFS=$'\t' read -r id installer phase_protocol; do
    [[ -n "$id" ]] || continue
    dest="$(host_component_root_for "$id")" || exit 1
    if (( phase_protocol == 1 )); then
      bytes="$(host_component_required_bytes "$release_dir" "$installer" "$id")" || exit 1
    else
      [[ "$label" == previous ]] || die "release does not declare phased host-component preparation support: $id"
      bytes="$(legacy_host_component_reserve_bytes "$id")" || exit 1
      [[ "$bytes" != unbounded ]] || die "cannot conservatively bound legacy host component rollback allocation for $id; refusing before containment"
    fi
    printf '%s\t%s\t%s\n' "$dest" "$bytes" "host_component_${label}_${id}"
  done <<< "$parsed"
}

# Aggregate requirement lines covering every host component this rollout
# transaction can still touch (target preparation plus previous-release
# rollback), or the raw test override that bypasses invoking real
# installers.
host_component_disk_requirement_lines() {
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES:-}" ]]; then
    [[ "${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES}" =~ ^[0-9]+$ ]] || die "host component byte hook is not numeric"
    (( AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES == 0 )) && return 0
    # IFS=$'\t' read (the only consumer of these lines) treats tab as IFS
    # whitespace and strips a leading empty field, so the destination must
    # never be empty - release_root is unset outside release mode.
    printf '%s\t%s\t%s\n' "${release_root:-.}" "${AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES}" host_component
    return 0
  fi
  (( release_mode == 1 )) || return 0
  [[ "$previous_pointer_target" =~ ^[0-9a-f]{40}$ ]] || die "previous release pointer target is unavailable for host-component admission"
  host_component_requirement_lines "$project_dir" target
  host_component_requirement_lines "$release_root/$previous_pointer_target" previous
}

# True only when every component the previous release declares already
# understands prepare/commit - the sole condition under which it is safe
# to invoke its installer with phase semantics at all.
previous_release_host_components_are_phased() {
  local id installer phase_protocol parsed
  parsed="$(parse_release_host_components "$release_root/$previous_pointer_target")" \
    || die "previous release host component manifest is malformed: $release_root/$previous_pointer_target"
  [[ -n "$parsed" ]] || return 0
  while IFS=$'\t' read -r id installer phase_protocol; do
    [[ -n "$id" ]] || continue
    (( phase_protocol == 1 )) || return 1
  done <<< "$parsed"
  return 0
}

# Shared by admit_host_preparation and admit_rollout_disk (dynamic bash
# scoping makes each caller's own `local -A device_*` arrays visible here).
add_disk_requirement() {
  local path="$1" bytes="$2" category="$3" device
  [[ "$bytes" =~ ^[0-9]+$ ]] || die "disk admission requirement is not numeric: $category"
  (( bytes == 0 )) && return 0
  device="$(filesystem_identity "$path")"
  device_required[$device]=$(( ${device_required[$device]:-0} + bytes ))
  [[ -n "${device_path[$device]:-}" ]] || device_path[$device]="$path"
  device_categories[$device]="${device_categories[$device]:-}${device_categories[$device]:+,}$category=$bytes"
}

filesystem_identity() {
  local path="$1" probe="$1"
  while [[ ! -e "$probe" && ! -L "$probe" ]]; do
    probe="$(/usr/bin/dirname -- "$probe")"
    [[ "$probe" != "/" ]] || break
  done
  [[ -d "$probe" && ! -L "$probe" ]] || die "disk admission cannot identify destination filesystem: $path"
  /usr/bin/stat -c %d -- "$probe" || die "disk admission cannot identify destination filesystem: $path"
}

measure_available_bytes() {
  local path="$1"
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES_COMMAND:-}" ]]; then
    local command_bytes
    command_bytes="$("${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES_COMMAND}" "$path")" || die "available byte command failed"
    command_bytes="${command_bytes//$'\n'/}"
    [[ "$command_bytes" =~ ^[0-9]+$ ]] || die "available byte command did not return an integer"
    printf '%s' "$command_bytes"
    return 0
  fi
  if [[ -n "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES:-}" ]]; then
    [[ "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES}" =~ ^[0-9]+$ ]] || die "available byte hook is not numeric"
    printf '%s' "${AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES}"
    return 0
  fi
  local probe="$path"
  while [[ ! -e "$probe" && ! -L "$probe" ]]; do probe="$(/usr/bin/dirname -- "$probe")"; done
  local available
  available="$(/usr/bin/df -B1 --output=avail -- "$probe" | /usr/bin/tail -n 1 | /usr/bin/tr -d '[:space:]')" || die "unable to measure available disk"
  [[ "$available" =~ ^[0-9]+$ ]] || die "unable to measure available disk"
  printf '%s' "$available"
}

admit_rollout_disk() {
  local database backup_bytes=0 slack_bytes=0 main_bytes wal_bytes migration_bytes migration_class
  local evidence_bytes="$ROLLOUT_EVIDENCE_BUDGET_BYTES"
  local reserve_bytes="$ROLLOUT_SAFETY_RESERVE_BYTES"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES:-}" ]] && reserve_bytes="${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES}"
  [[ "$reserve_bytes" =~ ^[0-9]+$ && "$evidence_bytes" =~ ^[0-9]+$ ]] || die "disk admission budget is not numeric"
  local post_checkpoint relocation_bytes=0
  local -A device_required=() device_available=() device_path=() device_categories=()
  disk_shortfall_device=""
  disk_shortfall_bytes=0
  disk_shortfall_available=0
  local insufficient_devices=0
  for database in "${databases[@]}"; do
    main_bytes="$(regular_file_bytes "$database")"
    wal_bytes="$(regular_file_bytes "${database}-wal")"
    regular_file_bytes "${database}-shm" >/dev/null
    # Checkpoint can grow the main file by the WAL before the WAL is removed.
    # The backup and the restore temporary are both that post-checkpoint size.
    post_checkpoint=$((main_bytes + wal_bytes))
    backup_bytes=$((backup_bytes + post_checkpoint))
    slack_bytes=$((slack_bytes + wal_bytes))
    migration_class="${migration_growth_by_database[$database]:-}"
    case "$migration_class" in
      copy) migration_bytes="$post_checkpoint" ;;
      none) migration_bytes=0 ;;
      *) die "migration growth contract is missing for $database" ;;
    esac
    add_disk_requirement "$(/usr/bin/dirname -- "$database")" "$wal_bytes" checkpoint_slack
    add_disk_requirement "$(/usr/bin/dirname -- "$database")" "$migration_bytes" migration_growth
    add_disk_requirement "$(/usr/bin/dirname -- "$database")" "$post_checkpoint" restore_scratch
    add_disk_requirement "$backup_dir" "$post_checkpoint" database_backup
  done
  local restore_bytes="$backup_bytes"
  if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
    relocation_bytes="$(regular_file_bytes "$health_relocation_source")"
    add_disk_requirement "$(/usr/bin/dirname -- "$health_relocation_target")" "$relocation_bytes" health_relocation
  fi
  add_disk_requirement "$log_dir" "$evidence_bytes" evidence
  # Contained publication writes only bounded temporary unit/pointer/receipt
  # files. Charge their actual destination filesystems explicitly.
  add_disk_requirement "$systemd_dir" "$ROLLOUT_SYSTEM_CONFIG_BUDGET_BYTES" system_config
  if (( release_mode == 1 )); then
    add_disk_requirement "$release_root" "$ROLLOUT_RELEASE_COMMIT_BUDGET_BYTES" release_commit
  fi
  # Host components are charged to their own real destination filesystem
  # (Cursor to the runtime user's home, everything else to the managed
  # /opt root) rather than a single assumed release-filesystem estimate.
  local host_dest host_bytes host_category host_lines
  host_lines="$(host_component_disk_requirement_lines)" || die "host component disk requirement enumeration failed"
  while IFS=$'\t' read -r host_dest host_bytes host_category; do
    [[ -n "$host_dest" ]] || continue
    add_disk_requirement "$host_dest" "$host_bytes" "$host_category"
  done <<< "$host_lines"
  local device available required
  for device in "${!device_required[@]}"; do
    required=$(( device_required[$device] + reserve_bytes ))
    available="$(measure_available_bytes "${device_path[$device]}")" || die "unable to measure available disk"
    [[ "$available" =~ ^[0-9]+$ ]] || die "unable to measure available disk"
    device_available[$device]="$available"
    echo "disk admission device=$device path=${device_path[$device]} available=$available required=$required reserve=$reserve_bytes categories=${device_categories[$device]}"
    if (( available < required )); then
      echo "disk admission shortfall on device=$device: available=$available required=$required" >&2
      insufficient_devices=$((insufficient_devices + 1))
      disk_shortfall_device="$device"
      disk_shortfall_bytes=$((required - available))
      disk_shortfall_available="$available"
    fi
  done
  if (( insufficient_devices > 0 )); then
    (( insufficient_devices == 1 )) || disk_shortfall_device=""
    return 1
  fi
  record_phase DISK_ADMITTED || die "disk admission evidence could not be recorded"
}

admit_host_preparation() {
  (( release_mode == 1 )) || return 0
  local reserve_bytes="$ROLLOUT_SAFETY_RESERVE_BYTES"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES:-}" ]] && reserve_bytes="${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES}"
  [[ "$reserve_bytes" =~ ^[0-9]+$ ]] || die "disk admission budget is not numeric"
  local -A device_required=() device_available=() device_path=() device_categories=()
  local host_dest host_bytes host_category host_lines
  host_lines="$(host_component_disk_requirement_lines)" || die "host component disk requirement enumeration failed"
  while IFS=$'\t' read -r host_dest host_bytes host_category; do
    [[ -n "$host_dest" ]] || continue
    add_disk_requirement "$host_dest" "$host_bytes" "$host_category"
  done <<< "$host_lines"
  local device available required
  for device in "${!device_required[@]}"; do
    required=$(( device_required[$device] + reserve_bytes ))
    available="$(measure_available_bytes "${device_path[$device]}")"
    device_available[$device]="$available"
    echo "host preparation admission device=$device path=${device_path[$device]} available=$available required=$required reserve=$reserve_bytes categories=${device_categories[$device]}"
    (( available >= required )) || die "insufficient disk for host-component preparation on device=$device: available=$available required=$required"
  done
  record_phase HOST_PREPARATION_ADMITTED
}

# Only existing freelist pages on the refused device justify an offline VACUUM.
# The candidate inventory is pinned by the already-validated DB preflight.
select_disk_rescue_compaction() {
  [[ -n "$disk_shortfall_device" && "$disk_shortfall_bytes" =~ ^[1-9][0-9]*$ ]] || return 1
  local reserve_bytes="$ROLLOUT_SAFETY_RESERVE_BYTES"
  [[ -n "${AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES:-}" ]] && reserve_bytes="$AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES"
  local candidates="$artifact_dir/sqlite-compaction-candidates.txt" backup_device
  backup_device="$(filesystem_identity "$backup_dir")" || return 1
  if ! /usr/bin/python3 - "$artifact_dir/preflight-evidence.json" "$disk_shortfall_device" "$disk_shortfall_bytes" "$disk_shortfall_available" "$reserve_bytes" "$backup_device" "${databases[@]}" > "$candidates" <<'PY'
import json, os, stat, sys
try:
    evidence, device, shortfall, available, reserve, backup_device, *inventory = sys.argv[1:]
    shortfall, available, reserve = int(shortfall), int(available), int(reserve)
    rows = json.load(open(evidence, encoding="utf-8"))["databases"]
    if len(rows) != len(inventory) or {r["path"] for r in rows} != set(inventory):
        raise ValueError("database preflight inventory mismatch")
    selected = []
    recovered = 0
    peak_temp = 0
    for row in rows:
        path = row["path"]
        st = os.lstat(path)
        if not stat.S_ISREG(st.st_mode) or str(st.st_dev) != device:
            continue
        info = row.get("sqliteStorage") or {}
        page, pages, free, size = (info[k] for k in ("pageSize", "pageCount", "freePages", "fileBytes"))
        if not all(type(x) is int and x >= 0 for x in (page, pages, free, size)) or page == 0 or free > pages or size != st.st_size:
            raise ValueError("invalid SQLite storage evidence")
        reclaim = page * free
        if reclaim < 64 * 1024 * 1024 or free * 5 < pages:
            continue
        wal = path + "-wal"
        if os.path.islink(wal):
            raise ValueError("unsafe SQLite WAL sidecar")
        wal_bytes = os.lstat(wal).st_size if os.path.isfile(wal) else 0
        compact_bytes = max(page, size - reclaim + wal_bytes)
        peak_temp = max(peak_temp, 2 * compact_bytes + wal_bytes)
        # Restore scratch is on the DB device. Backup savings apply only
        # when the backup directory shares that same filesystem.
        recovered += (2 if backup_device == device else 1) * (reclaim * 9 // 10)
        selected.append(path)
    if not selected or recovered < shortfall or available < reserve + peak_temp:
        raise ValueError("insufficient reclaimable pages or VACUUM temporary headroom")
    print("\n".join(selected))
except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
    print(f"disk compaction not admitted: {error}", file=sys.stderr)
    sys.exit(1)
PY
  then
    /usr/bin/rm -f -- "$candidates"
    return 1
  fi
  mapfile -t compaction_databases < "$candidates"
  (( ${#compaction_databases[@]} > 0 )) || return 1
  compaction_db_args=()
  local database unit
  for database in "${compaction_databases[@]}"; do
    compaction_db_args+=(--db "$database")
    for unit in "${!unit_databases[@]}"; do
      if [[ "${unit_databases[$unit]}" == "$database" ]]; then
        compaction_db_args+=(--resolving-unit "$database=$unit" --database-role "$database=${unit_roles[$unit]}")
      fi
    done
    for unit in "${!unit_autonomy_databases[@]}"; do
      if [[ "${unit_autonomy_databases[$unit]}" == "$database" ]]; then
        compaction_db_args+=(--resolving-unit "$database=$unit" --database-role "$database=interactive")
      fi
    done
  done
  echo "disk compaction admitted database_count=${#compaction_databases[@]} deficit=$disk_shortfall_bytes"
}

# Service-unit containment does not prove exclusive SQLite access: a live outward
# ACP process can sit outside the stopped bot cgroup and keep writing. A release
# interrupts in-process Runs, so after the units stop every process still holding
# a managed database (or its WAL/SHM) open is terminated if it belongs to the
# database owner, and containment is proven only when no holder remains. A
# holder that cannot be terminated, belongs to another account, or reappears
# fails closed before any checkpoint, backup, migration or restore. Any
# same-owner process holding the database (including an operator's sqlite3
# shell) is terminated: exclusive access is the point of the boundary.
sqlite_fence_record=""
sqlite_fence_active=0
contain_sqlite_writers() {
  local evidence="$artifact_dir/${1%.json}-sqlite-writers.json" verify_only="${2:-0}"
  (( verify_only == 1 )) || sqlite_fence_active=1
  /usr/bin/python3 - "$$" "$evidence" "$sqlite_fence_record" "$verify_only" "${databases[@]}" <<'PY'
import json, os, signal, sys, time
self_pid, evidence_path, fence_record, verify_only, dbs = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4] == "1", sys.argv[5:]
targets = {}
for db in dbs:
    real = os.path.realpath(db)
    owner = os.stat(real).st_uid if os.path.exists(real) else None
    for suffix in ("", "-wal", "-shm"):
        targets[real + suffix] = owner
# Fence first, scan second. A point-in-time holder scan cannot exclude a process
# that opens the database afterwards, so every managed file is set to mode 000
# before any scan: nothing but the owner-run rollout database tool (which lifts
# and restores the fence per invocation) or root can open it from here on. The
# original modes are recorded once; the scan below then only has to deal with
# handles that were already open.
try:
    with open(fence_record) as handle:
        recorded = json.load(handle)
except FileNotFoundError:
    recorded = {}
for path in targets:
    try:
        mode = os.lstat(path).st_mode & 0o777
    except FileNotFoundError:
        continue
    if mode and path not in recorded:
        recorded[path] = mode
    os.chmod(path, 0)
with open(fence_record, "w") as handle:
    json.dump(recorded, handle)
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
def finish(code):
    with open(evidence_path, "w") as handle:
        json.dump(evidence, handle)
    sys.exit(code)
if verify_only:
    # Re-check after a database tool lifted the fence for its own run: any
    # holder now opened the database inside that window, so offline work is
    # no longer exclusive. Never signal here; the failure path re-contains.
    found, unreadable = holders()
    if unreadable or found:
        evidence["result"] = "late_writer"; evidence["pids"] = sorted(found); finish(1)
    finish(0)
for attempt in range(3):
    found, unreadable = holders()
    if unreadable:
        evidence["result"] = "unreadable_process_table"; finish(1)
    if not found:
        finish(0)
    for pid, (owner, link, caller) in found.items():
        if caller:
            evidence["result"] = "caller_database_handle"; evidence["pid"] = pid; finish(1)
    for pid, (owner, link, caller) in found.items():
        try:
            uid = os.stat(f"/proc/{pid}").st_uid
        except OSError:
            continue
        if owner is None or uid != owner:
            evidence["result"] = "foreign_writer"; evidence["pid"] = pid; finish(1)
        if not any(item["pid"] == pid for item in evidence["terminated"]):
            evidence["terminated"].append({"pid": pid, "file": link})
        try: os.kill(pid, signal.SIGTERM)
        except OSError: pass
    deadline = time.time() + 3
    while time.time() < deadline and holders()[0]:
        time.sleep(0.2)
    found, unreadable = holders()
    if unreadable:
        evidence["result"] = "unreadable_process_table"; finish(1)
    for pid, (owner, link, caller) in found.items():
        if caller:
            evidence["result"] = "caller_database_handle"; evidence["pid"] = pid; finish(1)
        try:
            uid = os.stat(f"/proc/{pid}").st_uid
        except OSError:
            continue
        if owner is None or uid != owner:
            evidence["result"] = "foreign_writer"; evidence["pid"] = pid; finish(1)
        try: os.kill(pid, signal.SIGKILL)
        except OSError: pass
    time.sleep(0.3)
found, _ = holders()
evidence["result"] = "uncontained_writer"
evidence["pids"] = sorted(found)
finish(1)
PY
  local status=$?
  [[ -f "$evidence" ]] && /usr/bin/sha256sum "$evidence" > "${evidence%.json}.sha256"
  return "$status"
}

# Lifts the offline-exclusion fence set by contain_sqlite_writers; only called
# immediately before services are allowed to start again. Restored database
# files already carry their original mode, which this rewrites unchanged.
unfence_sqlite_files() {
  sqlite_fence_active=0
  [[ -f "$sqlite_fence_record" ]] || return 0
  /usr/bin/python3 - "$sqlite_fence_record" <<'PY' || return 1
import json, os, sys
recorded = json.load(open(sys.argv[1]))
for path, mode in recorded.items():
    if os.path.lexists(path):
        os.chmod(path, mode)
    # Sidecars created while fenced (e.g. by a migration) take the main file's mode.
    base = path.removesuffix("-wal").removesuffix("-shm")
    for suffix in ("-wal", "-shm"):
        if path == base and os.path.lexists(base + suffix) and (os.lstat(base + suffix).st_mode & 0o777) == 0:
            os.chmod(base + suffix, mode)
PY
}

stop_and_verify_all_services() {
  local stop_ok=1 verify_ok=1 unit active_state sub_state result exec_main_code exec_main_status
  local main_pid control_pid control_group cgroup_path cgroup_file pid pair_ok value index
  local cgroup_list_file procs_content
  local -a cgroup_files=()
  local evidence_name="${1:-containment-evidence.json}" evidence_file="$artifact_dir/${1:-containment-evidence.json}" first_unit=1
  local -a remaining_pids=()
  local -a containment_units=("${units[@]}")
  # A legacy bot's outward worker is an auxiliary dependency, not a second DB
  # or rollout inventory entry. Verify its full cgroup is contained with the
  # parent before taking the existing SQLite backup.
  if [[ -n "${selected_units[agent-bridge-bot.service]:-}" &&
        -z "${selected_units[agent-bridge-outward-capacity.service]:-}" ]]; then
    local auxiliary="$systemd_unit_dir/agent-bridge-outward-capacity.service"
    if [[ -e "$auxiliary" || -L "$auxiliary" ]]; then
      [[ -f "$auxiliary" && ! -L "$auxiliary" ]] ||
        die "legacy outward capacity unit is unsafe"
      /usr/bin/grep -Fxq '# Managed by Agent Bridge outward-capacity host component' "$auxiliary" ||
        die "legacy outward capacity unit has an unknown owner"
      containment_units+=("agent-bridge-outward-capacity.service")
    fi
  fi
  if ! "$systemctl_cmd" stop "${containment_units[@]}"; then stop_ok=0; fi
  printf '{\n  "createdAt": "%s",\n  "stopCommandSucceeded": %s,\n  "units": [\n' \
    "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" "$([[ "$stop_ok" == 1 ]] && echo true || echo false)" > "$evidence_file"
  for unit in "${containment_units[@]}"; do
    if ! active_state="$("$systemctl_cmd" show "$unit" --property=ActiveState --value 2>/dev/null)" \
      || ! sub_state="$("$systemctl_cmd" show "$unit" --property=SubState --value 2>/dev/null)" \
      || ! result="$("$systemctl_cmd" show "$unit" --property=Result --value 2>/dev/null)" \
      || ! exec_main_code="$("$systemctl_cmd" show "$unit" --property=ExecMainCode --value 2>/dev/null)" \
      || ! exec_main_status="$("$systemctl_cmd" show "$unit" --property=ExecMainStatus --value 2>/dev/null)" \
      || ! main_pid="$("$systemctl_cmd" show "$unit" --property=MainPID --value 2>/dev/null)" \
      || ! control_pid="$("$systemctl_cmd" show "$unit" --property=ControlPID --value 2>/dev/null)" \
      || ! control_group="$("$systemctl_cmd" show "$unit" --property=ControlGroup --value 2>/dev/null)"; then
      verify_ok=0
      active_state=unknown; sub_state=unknown; result=unknown; exec_main_code=unknown; exec_main_status=unknown
      main_pid=unknown; control_pid=unknown; control_group=unknown
    fi
    for value in "$active_state" "$sub_state" "$result" "$exec_main_code" "$exec_main_status" "$main_pid" "$control_pid"; do
      [[ "$value" =~ ^[A-Za-z0-9_-]+$ ]] || verify_ok=0
    done
    [[ -z "$control_group" || ( "$control_group" == /* && "$control_group" != *..* && "$control_group" =~ ^/[A-Za-z0-9_@./:-]+$ ) ]] || verify_ok=0
    pair_ok=0
    [[ "$active_state" == inactive && ( "$sub_state" == dead || "$sub_state" == exited ) ]] && pair_ok=1
    [[ "$active_state" == failed && ( "$sub_state" == dead || "$sub_state" == failed ) ]] && pair_ok=1
    (( pair_ok == 1 )) || verify_ok=0
    [[ "$main_pid" == 0 && "$control_pid" == 0 ]] || verify_ok=0
    remaining_pids=()
    if [[ -n "$control_group" ]]; then
      if [[ "$control_group" != /* || "$control_group" == *..* ]]; then
        verify_ok=0
      else
        cgroup_path="$cgroup_root$control_group"
        if [[ ! -d "$cgroup_path" || -L "$cgroup_path" ]]; then
          verify_ok=0
        else
          cgroup_list_file="$(/usr/bin/mktemp)"
          cgroup_files=()
          if ! /usr/bin/find "$cgroup_path" -type f -name cgroup.procs -print0 > "$cgroup_list_file" 2>/dev/null; then
            verify_ok=0
          else
            mapfile -d '' -t cgroup_files < "$cgroup_list_file"
            for cgroup_file in "${cgroup_files[@]}"; do
              [[ -z "$cgroup_file" ]] && continue
              if ! procs_content="$(< "$cgroup_file")" 2>/dev/null; then
                verify_ok=0
                continue
              fi
              while IFS= read -r pid || [[ -n "$pid" ]]; do
                [[ -z "$pid" ]] && continue
                if [[ "$pid" =~ ^[1-9][0-9]*$ ]]; then remaining_pids+=("$pid"); else verify_ok=0; fi
              done <<< "$procs_content"
            done
          fi
          /usr/bin/rm -f -- "$cgroup_list_file"
        fi
      fi
    fi
    (( ${#remaining_pids[@]} == 0 )) || verify_ok=0
    (( first_unit == 1 )) || printf ',\n' >> "$evidence_file"
    first_unit=0
    printf '    {"unit":"%s","ActiveState":"%s","SubState":"%s","Result":"%s","ExecMainCode":"%s","ExecMainStatus":"%s","MainPID":%s,"ControlPID":%s,"ControlGroup":"%s","remainingCgroupPids":[' \
      "$unit" "$active_state" "$sub_state" "$result" "$exec_main_code" "$exec_main_status" \
      "$([[ "$main_pid" =~ ^[0-9]+$ ]] && echo "$main_pid" || echo -1)" \
      "$([[ "$control_pid" =~ ^[0-9]+$ ]] && echo "$control_pid" || echo -1)" "$control_group" >> "$evidence_file"
    for index in "${!remaining_pids[@]}"; do
      (( index == 0 )) || printf ',' >> "$evidence_file"
      printf '%s' "${remaining_pids[$index]}" >> "$evidence_file"
    done
    printf ']}' >> "$evidence_file"
  done
  printf '\n  ]\n}\n' >> "$evidence_file"
  contain_sqlite_writers "$evidence_name" || { echo "SQLite writers could not be contained" >&2; verify_ok=0; }
  if ! /usr/bin/sha256sum "$evidence_file" > "$artifact_dir/${evidence_name%.json}.sha256"; then
    verify_ok=0
  fi
  if (( verify_ok == 0 )); then
    echo "CONTAINMENT INCOMPLETE: stop_ok=$stop_ok verify_ok=$verify_ok" >&2
    return 1
  fi
  (( stop_ok == 1 )) || echo "systemctl stop returned nonzero; containment independently verified" >&2
  echo "all selected services verified stopped"
}

recontain_after_recovery_failure() {
  containment_verified=0
  if stop_and_verify_all_services rollback-containment-evidence.json; then
    containment_verified=1
  else
    echo "recovery containment could not be re-proven; services remain in an uncertain state" >&2
  fi
  return 1
}

record_recovery_phase() {
  local phase_name="$1"
  if ! record_phase "$phase_name"; then
    echo "failed to durably record recovery phase=$phase_name" >&2
    recontain_after_recovery_failure
    return 1
  fi
}

validate_sqlite_sidecars() {
  local database sidecar
  for database in "${databases[@]}"; do
    for sidecar in "${database}-wal" "${database}-shm"; do
      if [[ -e "$sidecar" || -L "$sidecar" ]]; then
        [[ -f "$sidecar" && ! -L "$sidecar" ]] || die "SQLite sidecar is not a regular non-symlink file: $sidecar"
      fi
    done
  done
}

clear_stale_sqlite_sidecars() {
  local database wal_size
  validate_sqlite_sidecars
  for database in "${databases[@]}"; do
    if [[ -e "${database}-wal" ]]; then
      wal_size="$(/usr/bin/stat -c %s "${database}-wal")"
      [[ "$wal_size" =~ ^[0-9]+$ ]] || die "unable to determine SQLite WAL size: ${database}-wal"
      (( wal_size == 0 )) || die "database has a non-empty WAL after offline checkpoint: $database"
    fi
    if [[ -e "${database}-wal" || -e "${database}-shm" ]]; then
      echo "clear-stale-sidecars database=$database"
      /usr/bin/rm -f -- "${database}-wal" "${database}-shm"
      [[ ! -e "${database}-wal" && ! -L "${database}-wal" && ! -e "${database}-shm" && ! -L "${database}-shm" ]] || die "failed to clear stale SQLite sidecars: $database"
    fi
  done
}

# Removes the sentinel only when sentinel_removable=1 was explicitly set —
# never inferred from $? (the script's own exit status stays nonzero on
# every failure path, including a cleanly auto-restored one, so exit code
# alone can never signal "safe to retry"). Fail-closed: this only reports
# success once it has positively re-verified that the sentinel still is the
# exact one this invocation created (matched by device:inode, captured in
# $sentinel_identity right after creation) and that it is genuinely gone
# afterward. A sentinel that is missing, symlinked, non-regular, or no
# longer matches that identity is never silently treated as "already fine"
# — each of those is its own cleanup failure requiring manual review, not a
# no-op.
remove_sentinel_if_removable() {
  (( sentinel_removable == 1 )) || return 0
  if [[ -z "${sentinel_identity:-}" ]]; then
    echo "SENTINEL CLEANUP FAILED: no sentinel identity recorded for this invocation — manual review required" >&2
    return 1
  fi
  if [[ ! -e "$sentinel_path" && ! -L "$sentinel_path" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel unexpectedly missing before this invocation could remove it: $sentinel_path — manual review required" >&2
    return 1
  fi
  if [[ -L "$sentinel_path" || ! -f "$sentinel_path" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel changed shape (symlink or non-regular) before removal, refusing to touch it: $sentinel_path — manual review required" >&2
    return 1
  fi
  local current_identity
  current_identity="$(/usr/bin/stat -c '%d:%i' "$sentinel_path" 2>/dev/null || true)"
  if [[ "$current_identity" != "$sentinel_identity" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel at $sentinel_path is no longer the one this invocation created (identity mismatch) — manual review required" >&2
    return 1
  fi
  if ! /usr/bin/rm -f -- "$sentinel_path"; then
    echo "SENTINEL CLEANUP FAILED: rm failed for $sentinel_path — manual review required" >&2
    return 1
  fi
  if [[ -e "$sentinel_path" || -L "$sentinel_path" ]]; then
    echo "SENTINEL CLEANUP FAILED: sentinel still present after removal attempt: $sentinel_path — manual review required" >&2
    return 1
  fi
  echo "rollout sentinel removed: $sentinel_path"
  return 0
}

# The ordinary protected rollout reuses OSS's existing all-role atomic idle
# fence. Its acquisition receipt is held by this still-live shell PID; the
# separate TSX CLI must never become the durable owner.
release_rollout_idle_fence() {
  case "$idle_fence_state" in
    none) return 0 ;;
    acquired) ;;
    *)
      echo "protected idle fence ownership unverified; retain rollout sentinel for trusted recovery" >&2
      return 1
      ;;
  esac
  local outcome
  if ! outcome="$(run_as_runtime "$node_bin" "$project_dir/node_modules/tsx/dist/cli.mjs" "$project_dir/scripts/idle-maintenance.ts" release "${idle_release_args[@]}")"; then
    echo "protected idle fence release failed; retain rollout sentinel for trusted recovery" >&2
    return 1
  fi
  if [[ "$outcome" != '{"released":true}' ]]; then
    echo "protected idle fence release was not verified; retain rollout sentinel for trusted recovery" >&2
    return 1
  fi
  idle_fence_state=none
  return 0
}

on_exit() {
  status=$?
  set +e
  if ! rollback_cleanup_timer; then
    status=1
    echo "rollback cleanup timer failed; manual review required" >&2
  fi
  if (( status == 0 && completed == 1 )); then
    # Do not call the normal failure path after an already-accepted release:
    # it would stop healthy services. Keep the sentinel if the fence cannot
    # be released by its exact tokens.
    if ! release_rollout_idle_fence; then
      echo "release accepted but idle fence release requires operator recovery" >&2
      exit 1
    fi
    sentinel_removable=1
    if remove_sentinel_if_removable; then
      return 0
    fi
    echo "rollout completed successfully but automatic sentinel cleanup failed; manual review required before the next rollout" >&2
    exit 1
  fi
  if (( release_accepted == 1 && completed == 0 )); then
    # A failed exact-token release is not a health-unit retirement failure.
    # Never retry a potentially partial multi-role release or remove its sentinel.
    if [[ "$idle_fence_state" != none ]]; then
      echo "STATE: ACCEPTED_IDLE_FENCE_RELEASE_FAILED — healthy release accepted, fence release unverified; sentinel retained for trusted recovery" >&2
      exit 1
    fi
    # The release itself already activated, started, and passed acceptance,
    # and the only step that can still fail before `completed=1` is the
    # trailing, unrelated health-unit retirement — containing/stopping the
    # already-healthy new release for it would be strictly worse than
    # leaving it running and flagging the orphaned-unit cleanup for manual
    # follow-up. Once `completed=1` is set, a later failure (e.g. writing
    # the completion ledger/result files) is a distinct problem and must
    # not be mislabeled as this one or allowed to clear the sentinel.
    echo "STATE: ACCEPTED_HEALTH_RETIREMENT_FAILED — release $expected_commit is running and accepted; retired health-unit cleanup failed and needs manual follow-up" >&2
    if ! release_rollout_idle_fence; then
      echo "idle fence release requires operator recovery; sentinel retained" >&2
      exit 1
    fi
    sentinel_removable=1
    if ! remove_sentinel_if_removable; then
      echo "automatic sentinel cleanup also failed; manual review required in addition to the failure above" >&2
    fi
    exit 1
  fi
  echo "rollout failed status=$status start_attempted=$start_attempted services_started=$services_started; containing services"
  containment_verified=0
  sentinel_removable=0
  if (( stop_attempted == 0 )); then
    # Pure precondition failure — services were never touched, containment
    # was never even attempted. A bare re-invocation behaves identically to
    # the first attempt. Mark this invocation's own ledger terminal so later
    # retention can prune the refused attempt's evidence.
    sentinel_removable=1
    if ! release_rollout_idle_fence; then
      sentinel_removable=0
      status=1
    fi
    if (( phase_ledger_created == 1 )) && ! record_phase PRECONDITION_FAILED; then
      status=1
      echo "refused rollout evidence could not be marked terminal: $phase_ledger" >&2
    fi
  else
    if stop_and_verify_all_services; then
      containment_verified=1
    else
      status=1
      echo "STATE: containment could not be re-proven — rollback skipped, stopped state is genuinely uncertain; sentinel retained" >&2
    fi
    if (( containment_verified == 1 )); then
      if (( start_attempted == 1 )); then
        # Services were already started against the new schema before
        # failing — an automatic DB rollback here could race live writes,
        # so this always requires operator judgment, never an automatic
        # retry. Migrated databases and evidence are preserved as-is.
        echo "STATE: STOPPED_PRESERVED — services stopped after a post-start failure; database is on the NEW schema; no automatic restore attempted; sentinel retained, operator review required" >&2
      elif (( backup_completed == 1 )); then
        # backup_completed is only set after backup_databases() returns
        # successfully for the *whole* cohort — unlike a bare manifest
        # existence/non-empty check, which would already be true the
        # instant the header row is written, before any actual database has
        # been copied. Without this distinction, a failure partway through
        # backup_databases() itself would be misrouted into attempting
        # (and correctly failing) a restore of zero actually-backed-up
        # databases, mislabeling a STOPPED_UNCHANGED state as
        # RESTORE_INCOMPLETE — same sentinel outcome (retained) either way,
        # but the wrong operator-facing recovery instructions.
        if restore_backups; then
          # restore_backups() only returns success once every database's
          # SHA-256 has been independently re-verified against the backup
          # manifest — "restored" and "verified" are the same check here,
          # not two separate steps that could disagree.
          if ! record_phase DATABASES_RESTORED; then
            status=1
            echo "STATE: RESTORE_INCOMPLETE — database restoration completed but its durable recovery phase could not be recorded; manual review required; sentinel retained" >&2
          elif (( release_mode == 1 )) && ! restore_previous_release_and_start; then
            status=1
            echo "STATE: RESTORE_INCOMPLETE — databases restored but previous release pointer/service recovery failed; manual review required; sentinel retained" >&2
          elif ! record_phase FAILED_RESTORED; then
            status=1
            recovery_running=0
            recontain_after_recovery_failure
            echo "STATE: RESTORE_INCOMPLETE — previous release recovery completed but its terminal phase could not be recorded; manual review required; sentinel retained" >&2
          else
            echo "STATE: FAILED_RESTORED — cohort restored and verified; previous release restored and healthy; sentinel will be removed, but this is 'safe to hand to the documented recovery flow,' not 'safe to bare-retry'" >&2
            sentinel_removable=1
          fi
        else
          status=1
          echo "STATE: RESTORE_INCOMPLETE — automatic restore failed or could not be fully verified for every database; manual restoration required; sentinel retained" >&2
        fi
      else
        # No database migration has run. A checkpoint may have changed the
        # SQLite file layout, but the release is still on the old schema and
        # no complete backup is trusted. Recover directly to the previous
        # release before any new service can start; partial backup artifacts
        # are never used as a restore source.
        if (( release_mode == 1 )) && restore_previous_release_and_start && record_phase PRE_BACKUP_RECOVERED; then
          echo "STATE: PRE_BACKUP_RECOVERED — existing database records retained (file layout may be compacted); previous release restored and healthy; partial backup artifacts under $backup_set are not trusted" >&2
          sentinel_removable=1
        else
          status=1
          echo "STATE: PRE_BACKUP_RECOVERY_INCOMPLETE — no complete verified cohort backup exists; previous release recovery failed; sentinel retained for manual review" >&2
        fi
      fi
    fi
  fi
  # The fence spans the whole offline window including rollback; release it
  # last so a stopped, uncertain host stays operable for the operator.
  if ! unfence_sqlite_files; then
    echo "SQLite fence could not be released; database files remain at mode 000: $sqlite_fence_record" >&2
    status=1
  fi
  if (( containment_verified == 1 && recovery_running == 0 )); then
    echo "services remain stopped; operator review required"
  elif (( recovery_running == 1 )); then
    echo "previous release services running and recovery health verified"
  fi
  # Release after a proven healthy rollback, never after unproven containment.
  # Keep both the fence and the sentinel on an ambiguous stop/restore.
  if (( sentinel_removable == 1 )) && ! release_rollout_idle_fence; then
    sentinel_removable=0
    status=1
  fi
  if ! remove_sentinel_if_removable; then
    echo "automatic sentinel cleanup also failed; manual review required in addition to the failure above" >&2
    status=1
  fi
  # Only a proven pre-stop refusal with completed cleanup is retryable.
  # Emit the legacy-readable marker last, never on a cleanup/rollback failure.
  if (( status == 75 && stop_attempted == 0 && sentinel_removable == 1 )) && [[ -n "$rollout_deferral" ]]; then
    echo "rollout-agent-bridge: $rollout_deferral" >&2
  fi
  exit "${status:-1}"
}

# The cleanup trap must be active before the sentinel is ever published, and
# before every later fallible setup operation — otherwise a failure in that
# gap (the artifact_dir collision check right below is the exact case that
# motivated this) would leave behind a sentinel this invocation created
# without on_exit() ever running to auto-remove it via the pure-precondition-
# failure path.
/usr/bin/mkdir -p "$(/usr/bin/dirname "$lock_file")"
exec 9>"$lock_file"
/usr/bin/flock --exclusive --nonblock 9 || die "another rollout is already active"

timestamp="$(/usr/bin/date -u +%Y%m%dT%H%M%SZ)"
if (( test_mode == 1 )) && [[ -n "${AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP:-}" ]]; then
  timestamp="$AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP"
fi
artifact_dir="$log_dir/$timestamp-$expected_commit"
manifest="$artifact_dir/backup-manifest.tsv"
backup_set="$backup_dir/$timestamp-$expected_commit"
sentinel_path="$log_dir/.rollout-in-progress"
phase_ledger="$artifact_dir/phase-ledger.log"
sqlite_fence_record="$artifact_dir/sqlite-fence-modes.json"

start_attempted=0
services_started=0
recovery_running=0
stop_attempted=0
phase_ledger_created=0
backup_completed=0
pointer_switched=0
completed=0
release_accepted=0
sentinel_removable=0
sentinel_identity=""
previous_pointer_target=""
idle_fence_state=none
rollout_deferral=""
declare -a idle_release_args=()
declare -a expected_backups=()

converge_sentinel_clear_helper

trap on_exit EXIT

# Interrupted-rollout sentinel (Phase 4C.4, issue #135). Checked and, if
# absent, created here — immediately after the lock is acquired and before
# any precondition check runs, including the artifact-directory-uniqueness
# check just below — to close the check-then-act race an earlier draft had:
# a second invocation observing "no sentinel" and only acquiring the lock
# after a third invocation had already failed and left one behind. Lives
# beneath the already-validated canonical, root-owned $log_dir rather than
# a new directory.
if [[ -e "$sentinel_path" || -L "$sentinel_path" ]]; then
  # A sentinel that doesn't look exactly like the ones this helper writes is
  # never trusted or silently overwritten — that's its own containment-
  # uncertain failure, distinct from "a valid sentinel is present."
  [[ ! -L "$sentinel_path" ]] || die "existing rollout sentinel is a symlink, refusing to trust it: $sentinel_path — manual review required"
  [[ -f "$sentinel_path" ]] || die "existing rollout sentinel is not a regular file: $sentinel_path — manual review required"
  sentinel_check_owner="$(/usr/bin/stat -c %u "$sentinel_path")"
  sentinel_check_mode="$(/usr/bin/stat -c %a "$sentinel_path")"
  [[ "$sentinel_check_owner" == "$secure_owner_uid" && "$sentinel_check_mode" == "600" ]] || die "existing rollout sentinel has unsafe ownership or mode: $sentinel_path — manual review required"
  sentinel_prior_commit="$(/usr/bin/sed -n 's/^expected_commit=//p' "$sentinel_path")"
  sentinel_prior_artifact_dir="$(/usr/bin/sed -n 's/^artifact_dir=//p' "$sentinel_path")"
  die "an interrupted rollout sentinel already exists: $sentinel_path (expected_commit=${sentinel_prior_commit:-unknown} artifact_dir=${sentinel_prior_artifact_dir:-unknown}) — review that evidence; clear with: sudo $sentinel_clear_cmd --expected-commit ${sentinel_prior_commit:-unknown} --artifact-dir ${sentinel_prior_artifact_dir:-unknown} ; then re-run the same agent-bridge-deploy command"
fi
sentinel_tmp="$(/usr/bin/mktemp --tmpdir="$log_dir" .rollout-in-progress.XXXXXX)"
{
  printf 'expected_commit=%s\n' "$expected_commit"
  printf 'artifact_dir=%s\n' "$artifact_dir"
  printf 'created_at=%s\n' "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf 'hostname=%s\n' "$(/usr/bin/hostname)"
  printf 'pid=%s\n' "$$"
  printf 'phase_ledger=%s\n' "$phase_ledger"
} > "$sentinel_tmp"
/usr/bin/chmod 0600 "$sentinel_tmp"
# ln (hard link) is the atomic create-if-not-exists primitive here — it
# fails if the target already exists rather than replacing it, the same
# O_CREAT|O_EXCL semantics called for, without needing a separate syscall
# wrapper.
/usr/bin/ln -- "$sentinel_tmp" "$sentinel_path" || die "failed to atomically create rollout sentinel (unexpected concurrent writer?): $sentinel_path"
/usr/bin/rm -f -- "$sentinel_tmp"
sentinel_identity="$(/usr/bin/stat -c '%d:%i' "$sentinel_path")"

prune_rollout_retention

[[ ! -e "$artifact_dir" ]] || die "rollout artifact directory already exists: $artifact_dir"
/usr/bin/mkdir --mode=0700 -- "$artifact_dir"
/usr/bin/chmod 0700 "$artifact_dir"
/usr/bin/cp -a "$systemd_inventory_dir" "$artifact_dir/systemd-inventory"
/usr/bin/sha256sum "$artifact_dir/systemd-inventory/sha256sums" > "$artifact_dir/systemd-inventory.sha256"
touch "$phase_ledger"
chmod 0600 "$phase_ledger"
phase_ledger_created=1
record_phase PRECHECK_STARTED
converge_runtime_config_directory
log_file="$artifact_dir/rollout.log"
latest_tmp="$(/usr/bin/mktemp --tmpdir="$log_dir" .latest.XXXXXX)"
printf '%s\n' "$artifact_dir" > "$latest_tmp"
/usr/bin/chmod 0600 "$latest_tmp"
/usr/bin/mv -T -- "$latest_tmp" "$log_dir/latest"
exec > >(/usr/bin/tee -a "$log_file") 2>&1

echo "rollout start timestamp=$timestamp expected_commit=$expected_commit"
echo "units=${units[*]}"
echo "database_count=${#databases[@]}"

code_check
if (( release_mode == 1 )); then
  authorization_evidence_sha256=""
  if [[ -n "$authorization_file" ]] && [[ "$deployer_mode" != 1 ]]; then
  "$authorization_validator" --file "$authorization_file" --expected-commit "$expected_commit" "${authorization_identity_args[@]}" --output "$artifact_dir/authorization-evidence.json" || die "rollout authorization validation failed"
    hash_evidence_file "$artifact_dir/authorization-evidence.json"
    authorization_evidence_sha256="$(/usr/bin/sha256sum "$artifact_dir/authorization-evidence.json" | /usr/bin/cut -d' ' -f1)"
  fi
  previous_pointer_target="$pointer_target"
  rollout_helper_sha256="$(/usr/bin/sha256sum "$0" | /usr/bin/cut -d ' ' -f1)"
  {
    printf '{\n  "expectedCommit": "%s",\n  "previousCommit": "%s",\n  "currentPointer": "%s",\n  "releaseRoot": "%s",\n  "releaseDir": "%s",\n  "environment": "%s",\n  "artifactSha256": "%s",\n  "qualificationEvidenceFile": "%s",\n  "qualificationEvidenceSha256": "%s",\n  "rolloutHelperSha256": "%s",\n  "rolloutConfigSha256": "%s",\n  "authorizationValidatorSha256": "%s",\n  "acceptanceValidatorSha256": "%s",\n  "authorizationEvidenceSha256": "%s"\n}\n' \
      "$expected_commit" "$previous_pointer_target" "$current_pointer" "$release_root" "$release_dir" "$environment_identity" "$approved_artifact_sha256" "$qualification_evidence_file" "$approved_evidence_sha256" "$rollout_helper_sha256" "$rollout_config_sha256" "$authorization_validator_sha256" "$acceptance_validator_sha256" "$authorization_evidence_sha256"
  } > "$artifact_dir/release-evidence.json"
  /usr/bin/sha256sum "$artifact_dir/release-evidence.json" > "$artifact_dir/release-evidence.sha256"
  printf '{"activationHelperSha256":"%s"}\n' "$activation_helper_sha256" > "$artifact_dir/activation-helper-evidence.json"
  /usr/bin/sha256sum "$artifact_dir/activation-helper-evidence.json" > "$artifact_dir/activation-helper-evidence.sha256"
  printf '{"releaseStageSha256":"%s","rolloutRestoreSha256":"%s","systemdInventorySha256":"%s"}\n' "$release_stage_sha256" "$rollout_restore_sha256" "$(/usr/bin/sha256sum "$systemd_inventory_dir/sha256sums" | /usr/bin/cut -d' ' -f1)" > "$artifact_dir/trusted-helper-evidence.json"
  /usr/bin/sha256sum "$artifact_dir/trusted-helper-evidence.json" > "$artifact_dir/trusted-helper-evidence.sha256"
fi
[[ -f "$project_dir/scripts/rollout-db.ts" ]] || die "migration helper is missing from expected commit"
[[ -f "$project_dir/node_modules/tsx/dist/cli.mjs" ]] || die "tsx runtime is missing"

db_args=()
build_db_args() {
  db_args=()
  for database in "${databases[@]}"; do db_args+=(--db "$database"); done
  # Per-database resolving-units evidence reuses the unit->canonical-path
  # resolution already proven above rather than re-deriving it in TypeScript.
  for unit in "${!unit_databases[@]}"; do db_args+=(--resolving-unit "${unit_databases[$unit]}=$unit"); done
  for unit in "${!unit_databases[@]}"; do db_args+=(--database-role "${unit_databases[$unit]}=${unit_roles[$unit]}"); done
  # The interactive unit's autonomy database (issue #498) is tracked
  # separately from unit_databases because a unit may have both a primary
  # and an autonomy database. Safe to emit unconditionally even before the
  # path exists on disk / is in databases[] — rollout-db.ts only looks up
  # resolving-unit/database-role entries for paths actually passed via --db.
  for unit in "${!unit_autonomy_databases[@]}"; do
    db_args+=(--resolving-unit "${unit_autonomy_databases[$unit]}=$unit")
    db_args+=(--database-role "${unit_autonomy_databases[$unit]}=interactive")
  done
}
build_db_args
preflight_db_args=("${db_args[@]}")
inspect_db_flags=()
if (( retiring_health == 1 && retired_health_database_present == 1 )); then inspect_db_flags+=(--allow-retired-health); fi
# Each tool invocation lifts the SQLite fence for its own run, so another
# process of the runtime user could open the database inside that window.
# While the fence is held, every tool run is followed by a holder re-check that
# fails closed (the caller's failure path re-contains and rolls back).
run_db_tool() {
  run_as_runtime "$node_bin" "$project_dir/node_modules/tsx/dist/cli.mjs" "$project_dir/scripts/rollout-db.ts" "$@" || return $?
  (( sqlite_fence_active == 0 )) || contain_sqlite_writers "verify-after-${1}.json" 1 || { echo "SQLite writer appeared during offline database tool: $1" >&2; return 1; }
}

# A configured autonomy database has no dependency on the old process.  Make
# and validate it before containment so a missing file can never become an
# unreserved post-stop allocator.
if [[ -n "$autonomy_bootstrap_path" ]]; then
  echo "bootstrapping configured autonomy database while services remain active path=$autonomy_bootstrap_path"
  run_db_tool bootstrap --db "$autonomy_bootstrap_path" --role interactive --confirm-new-role "$autonomy_bootstrap_path" --evidence "$artifact_dir/autonomy-bootstrap-evidence.json"
  hash_evidence_file "$artifact_dir/autonomy-bootstrap-evidence.json"
  [[ -f "$autonomy_bootstrap_path" && ! -L "$autonomy_bootstrap_path" ]] || die "autonomy database bootstrap did not create a regular database: $autonomy_bootstrap_path"
  autonomy_canonical_after_bootstrap="$(/usr/bin/realpath -e "$autonomy_bootstrap_path")"
  [[ "$autonomy_canonical_after_bootstrap" == "$autonomy_bootstrap_path" ]] || die "bootstrapped autonomy database path is not canonical: $autonomy_bootstrap_path"
  databases+=("$autonomy_bootstrap_path")
  build_db_args
  preflight_db_args=("${db_args[@]}")
  record_phase AUTONOMY_DB_PREPARED
fi

declare -A restart_baseline=()
"$systemctl_cmd" reset-failed "${units[@]}"
for unit in "${units[@]}"; do
  assert_service_ready_for_rollout "$unit"
  restart_baseline[$unit]="$("$systemctl_cmd" show "$unit" --property=NRestarts --value)"
  [[ "${restart_baseline[$unit]}" =~ ^[0-9]+$ ]] || die "invalid NRestarts for $unit"
done
run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${preflight_db_args[@]}" > "$artifact_dir/preflight-evidence.json"
hash_evidence_file "$artifact_dir/preflight-evidence.json"
record_phase PREFLIGHT
declare -A migration_growth_by_database=()
run_db_tool growth --evidence - "${preflight_db_args[@]}" > "$artifact_dir/migration-growth-evidence.json"
hash_evidence_file "$artifact_dir/migration-growth-evidence.json"
while IFS=$'\t' read -r growth_path growth_bytes; do
  [[ "$growth_path" == /* && ( "$growth_bytes" == copy || "$growth_bytes" == none ) ]] || die "invalid migration growth evidence"
  migration_growth_by_database[$growth_path]="$growth_bytes"
done < <(/usr/bin/python3 - "$artifact_dir/migration-growth-evidence.json" <<'PY'
import json, sys
for item in json.load(open(sys.argv[1], encoding="utf-8")).get("databases", []):
    print(f"{item['path']}\t{item['growthClass']}")
PY
)
# Host payload downloads, extraction, package installation, and model writes
# happen before containment.  Prepare both target and previous release so an
# automatic restore only needs bounded pointer/state publication.
if (( release_mode == 1 )); then
  prune_immutable_release_retention
  admit_host_preparation
  "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$expected_commit" --prepare-host-components > "$artifact_dir/host-components-target-prepared.json"
  hash_evidence_file "$artifact_dir/host-components-target-prepared.json"
  # A legacy previous release predates prepare/commit and must never be
  # invoked with invented phase semantics; admit_host_preparation already
  # reserved its conservative rollback allocation above, and rollback
  # reactivates it through the pre-existing full-converge path instead.
  if previous_release_host_components_are_phased; then
    "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$previous_pointer_target" --prepare-host-components > "$artifact_dir/host-components-previous-prepared.json"
  else
    printf '{"status":"legacy_rollback_reserved"}\n' > "$artifact_dir/host-components-previous-prepared.json"
  fi
  hash_evidence_file "$artifact_dir/host-components-previous-prepared.json"
  record_phase HOST_COMPONENTS_PREPARED
fi
compaction_needed=0
compaction_databases=()
compaction_db_args=()
if ! admit_rollout_disk; then
  if select_disk_rescue_compaction; then
    compaction_needed=1
  else
    (( disk_shortfall_bytes > 0 )) || die "disk admission refusal is unverified"
    rollout_deferral="disk_headroom_insufficient"
    exit 75
  fi
fi

# This is the last pre-stop boundary. All canonical managed database roles
# are known, and this shell will own the fence until acceptance or a proven
# healthy recovery. The fence stops every NEW Run/claim but does not defer to a
# Run already in progress (--interrupt-active): the release interrupts it. A
# live outward ACP writer is not necessarily in the stopped bot unit's cgroup,
# so contain_sqlite_writers proves exclusive database access after the stop.
[[ -f "$project_dir/scripts/idle-maintenance.ts" ]] || die "protected idle admission helper missing from staged release"
idle_db_args=()
for database in "${databases[@]}"; do idle_db_args+=(--db "$database"); done
# Retry transient application deferrals and pre-write SQLite lock contention
# while services are running. The helper must have released all partial fences
# before returning a retryable receipt.
# The helper may have installed fences before the shell receives a receipt.
idle_fence_state=unverified
idle_admitted=0
idle_refusal=""
for admission_attempt in 1 2 3; do
  idle_refusal=""
  if run_as_runtime "$node_bin" "$project_dir/node_modules/tsx/dist/cli.mjs" "$project_dir/scripts/idle-maintenance.ts" acquire --owner-pid "$$" "${idle_db_args[@]}" --interrupt-active > "$artifact_dir/idle-upgrade-admission.json"; then
    idle_admitted=1
    break
  else
    admission_status=$?
  fi
  # Both the existing temporary-failure exit and the structured receipt must
  # agree. Unknown or partial-fence failures cannot become retryable.
  (( admission_status == 75 )) || break
  idle_refusal="$(/usr/bin/python3 - "$artifact_dir/idle-upgrade-admission.json" <<'PY'
import json, sys
try:
    result = json.load(open(sys.argv[1], encoding="utf-8"))
    if result.get("state") != "deferred_busy":
        print("protected_idle_upgrade_admission_unknown")
    else:
        # The final shell outcome keeps older installed deployers compatible.
        # The category, not the legacy marker, identifies the actual refusal.
        reasons = {"existing_fence", "capacity_claim", "outward_reservation",
                   "event_dispatch", "claimed_continuation"}
        category = result.get("reason")
        if category == "sqlite_busy" or "failure" in result:
            if category != "sqlite_busy" or result.get("failure") != {"stage": "begin_immediate", "code": "SQLITE_BUSY"}:
                raise ValueError("unverified SQLite admission deferral")
            print("protected idle upgrade admission deferred: begin_immediate SQLITE_BUSY", file=sys.stderr)
            # The deploy worker parsing this outcome may still be running the
            # installed version. Keep its existing deferral wire contract.
            category = "unknown"
        elif category not in reasons:
            category = "unknown"
        print(f"rollout_admission_deferred_{category} provider_sessions_active")
except (OSError, ValueError, TypeError, AttributeError):
    print("protected_idle_upgrade_admission_unknown")
PY
)"
  if [[ "$idle_refusal" != rollout_admission_deferred_* ]] || (( admission_attempt == 3 )); then break; fi
  /usr/bin/sleep 1
done
if (( idle_admitted != 1 )); then
  if [[ "$idle_refusal" == rollout_admission_deferred_* ]]; then
    idle_fence_state=none
    rollout_deferral="$idle_refusal"
    exit 75
  fi
  die "protected_idle_upgrade_admission_unknown"
fi
# Check all expected paths and exact tokens before beginning containment.
# Preserve the original role inventory even if later migration retires a role.
if ! /usr/bin/python3 - "$artifact_dir/idle-upgrade-admission.json" "${databases[@]}" > "$artifact_dir/idle-upgrade-release-args.txt" <<'PY'
import json, re, sys
receipt = json.load(open(sys.argv[1], encoding="utf-8"))
expected = sys.argv[2:]
roles = receipt.get("roles")
if receipt.get("state") != "admitted" or not isinstance(roles, list) or len(roles) != len(expected):
    raise SystemExit("invalid all-role idle fence receipt")
by_path = {}
for role in roles:
    path = role.get("dbPath")
    token = role.get("fence", {}).get("token")
    if not isinstance(path, str) or not isinstance(token, str) or not re.fullmatch(r"[0-9a-f-]{36}", token) or path in by_path:
        raise SystemExit("invalid idle fence role receipt")
    by_path[path] = token
if set(by_path) != set(expected) or any("\n" in path or "\r" in path for path in expected):
    raise SystemExit("idle fence role inventory mismatch")
for path in expected:
    print("--db")
    print(path)
    print("--token")
    print(by_path[path])
PY
then
  die "protected_idle_upgrade_receipt_unverifiable"
fi
mapfile -t idle_release_args < "$artifact_dir/idle-upgrade-release-args.txt"
(( ${#idle_release_args[@]} > 0 && ${#idle_release_args[@]} == ${#databases[@]} * 4 )) || die "protected_idle_upgrade_receipt_unverifiable"
idle_fence_state=acquired
hash_evidence_file "$artifact_dir/idle-upgrade-admission.json"
echo "protected all-role idle fence acquired"

echo "stopping all services"
stop_attempted=1
stop_and_verify_all_services || die "CONTAINMENT INCOMPLETE during primary stop"
record_phase CONTAINED

code_check
run_db_tool inspect "${inspect_db_flags[@]}" --evidence - "${db_args[@]}" > "$artifact_dir/stopped-evidence.json"
hash_evidence_file "$artifact_dir/stopped-evidence.json"
validate_sqlite_sidecars
echo "draining SQLite WAL sidecars offline"
run_db_tool checkpoint "${inspect_db_flags[@]}" --evidence - "${db_args[@]}" > "$artifact_dir/checkpoint-evidence.json"
hash_evidence_file "$artifact_dir/checkpoint-evidence.json"
clear_stale_sqlite_sidecars
record_phase WAL_DRAINED

if (( compaction_needed == 1 )); then
  echo "compacting eligible SQLite databases offline before final disk admission"
  run_db_tool compact "${inspect_db_flags[@]}" --evidence - "${compaction_db_args[@]}" > "$artifact_dir/sqlite-compaction-evidence.json"
  hash_evidence_file "$artifact_dir/sqlite-compaction-evidence.json"
  validate_sqlite_sidecars
  clear_stale_sqlite_sidecars
  record_phase DISK_COMPACTED
  admit_rollout_disk || die "disk admission refused after verified offline compaction"
fi

echo "backing up all databases"
backup_databases
backup_completed=1
/usr/bin/sha256sum "$manifest" > "$artifact_dir/backup-manifest.sha256"
record_phase BACKED_UP

echo "pruning expired ACP telemetry from terminal runs"
run_db_tool prune "${inspect_db_flags[@]}" --evidence - "${db_args[@]}" > "$artifact_dir/acp-telemetry-retention-evidence.json"
hash_evidence_file "$artifact_dir/acp-telemetry-retention-evidence.json"
record_phase TELEMETRY_PRUNED

if (( retiring_health == 1 )); then
  prepare_health_retirement_config
  target_units=()
  for unit in "${units[@]}"; do [[ "$unit" == "agent-bridge-health.service" ]] || target_units+=("$unit"); done
  units=("${target_units[@]}")
  if (( retired_health_database_present == 1 )); then
    target_databases=()
    for database in "${databases[@]}"; do [[ "$database" == "$retired_health_database" ]] || target_databases+=("$database"); done
    databases=("${target_databases[@]}")
  fi
  unset 'unit_databases[agent-bridge-health.service]'
  unset 'unit_roles[agent-bridge-health.service]'
  build_db_args
  record_phase HEALTH_TARGET_SUBTRACTED
fi

if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  echo "relocating legacy health database source=$health_relocation_source target=$health_relocation_target"
  run_db_tool relocate --from "$health_relocation_source" --to "$health_relocation_target"
  # The relocated copy inherits the fence; record the source's original mode for it.
  /usr/bin/python3 - "$sqlite_fence_record" "$health_relocation_source" "$health_relocation_target" <<'PY' || die "SQLite fence record could not be extended to the relocated database"
import json, sys
record, source, target = sys.argv[1:]
data = json.load(open(record))
if source not in data:
    sys.exit("relocated database has no recorded fence mode: " + source)
data[target] = data[source]
with open(record, "w") as handle:
    json.dump(data, handle)
PY
  for database_index in "${!databases[@]}"; do
    [[ "${databases[$database_index]}" == "$health_relocation_source" ]] && databases[$database_index]="$health_relocation_target"
  done
  build_db_args
fi

echo "migrating databases using pre-staged commit $expected_commit"
code_check
run_db_tool migrate --evidence - "${db_args[@]}" > "$artifact_dir/migration-evidence.json"
hash_evidence_file "$artifact_dir/migration-evidence.json"
record_phase MIGRATED
echo "reconciling contained lifecycle ownership after schema migration"
run_db_tool reconcile --reason interrupted_by_controlled_rollout --evidence - "${db_args[@]}" > "$artifact_dir/reconciliation-evidence.json"
hash_evidence_file "$artifact_dir/reconciliation-evidence.json"
record_phase LIFECYCLE_RECONCILED
echo "validating migrated databases"
run_db_tool validate --evidence - "${db_args[@]}" > "$artifact_dir/validation-evidence.json"
hash_evidence_file "$artifact_dir/validation-evidence.json"

if (( release_mode == 1 )); then
  converge_standalone_native_actors
  echo "activating immutable release commit=$expected_commit previous=$previous_pointer_target"
  "$activation_cmd" --release-root "$release_root" --current "$current_pointer" --expected-commit "$expected_commit"
  [[ "$(/usr/bin/readlink -- "$current_pointer")" == "$expected_commit" ]] || die "active release pointer did not switch to expected commit"
  pointer_switched=1
  printf '{\n  "previousCommit": "%s",\n  "activeCommit": "%s",\n  "pointer": "%s",\n  "transitionAt": "%s"\n}\n' \
    "$previous_pointer_target" "$expected_commit" "$current_pointer" "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$artifact_dir/pointer-switch-evidence.json"
  hash_evidence_file "$artifact_dir/pointer-switch-evidence.json"
  record_phase POINTER_SWITCHED
  install_cleanup_timer
fi

verify_runtime_assets_readable
echo "starting all services"
journal_since="$(/usr/bin/date -u '+%Y-%m-%d %H:%M:%S UTC')"
start_attempted=1
record_phase SERVICES_STARTING
restart_boundary="$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%S.%3NZ')"
unfence_sqlite_files
"$systemctl_cmd" start "${units[@]}"
for unit in "${units[@]}"; do assert_service_active "$unit"; done
services_started=1
if (( smoke_delay > 0 )); then /usr/bin/sleep "$smoke_delay"; fi
verify_legacy_outward_after_start || die "legacy outward capacity worker acceptance failed"
journal_args=()
for unit in "${units[@]}"; do journal_args+=(-u "$unit"); done
startup_errors="$("$journalctl_cmd" --since "$journal_since" --priority err --no-pager "${journal_args[@]}" 2>&1)" || die "journal smoke command failed"
[[ -z "$startup_errors" || "$startup_errors" == "-- No entries --" ]] || die "startup journal smoke found errors: $startup_errors"
for unit in "${units[@]}"; do
  assert_service_active "$unit"
  current_restarts="$("$systemctl_cmd" show "$unit" --property=NRestarts --value)"
  [[ "$current_restarts" =~ ^[0-9]+$ && "$current_restarts" == "${restart_baseline[$unit]}" ]] || die "service restarted or crash-looped during smoke: $unit"
done
run_db_tool validate --restart-boundary "$restart_boundary" --evidence - "${db_args[@]}" > "$artifact_dir/post-start-evidence.json"
hash_evidence_file "$artifact_dir/post-start-evidence.json"
acceptance_args=(--before "$artifact_dir/preflight-evidence.json" --after "$artifact_dir/post-start-evidence.json" --reconciliation-evidence "$artifact_dir/reconciliation-evidence.json" --output "$artifact_dir/acceptance-evidence.json")
if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  acceptance_args+=(--relocated-from "$health_relocation_source" --relocated-to "$health_relocation_target")
fi
# The bootstrap is deliberately complete before the preflight snapshot, so it
# is now an ordinary managed DB during acceptance rather than a post-stop
# "added" database.
if (( retiring_health == 1 && retired_health_database_present == 1 )); then
  acceptance_args+=(--removed "$retired_health_database")
fi
"$acceptance_validator" "${acceptance_args[@]}" || die "bounded queue/claim/lock acceptance failed"
hash_evidence_file "$artifact_dir/acceptance-evidence.json"
record_phase ACCEPTED
# Acceptance and service health are durable. Release exact fence tokens
# *before* retiring/relocating old database files: the release helper cannot
# open a deleted database to verify a token. New work can now run safely.
release_accepted=1
# The legacy health relocation copies the fenced SQLite file to a new path.
# Release its copied marker with the SAME original token after acceptance,
# otherwise the newly activated health database would remain fenced forever.
if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  relocated_fence_token=""
  for (( arg_index=0; arg_index<${#idle_release_args[@]}; arg_index+=4 )); do
    if [[ "${idle_release_args[$((arg_index + 1))]}" == "$health_relocation_source" ]]; then
      relocated_fence_token="${idle_release_args[$((arg_index + 3))]}"
      break
    fi
  done
  [[ "$relocated_fence_token" =~ ^[0-9a-f-]{36}$ ]] || die "relocated health idle fence token unavailable"
  idle_release_args+=(--db "$health_relocation_target" --token "$relocated_fence_token")
fi
release_rollout_idle_fence || die "accepted release idle fence needs trusted recovery"
# Everything after this line is best-effort retirement of databases/units
# that the accepted new services no longer own. A cleanup failure must not
# stop healthy services.
if [[ -n "$health_relocation_source" ]] && (( retiring_health == 0 )); then
  echo "retiring legacy health database path=$health_relocation_source"
  /usr/bin/rm -f -- "$health_relocation_source" "${health_relocation_source}-wal" "${health_relocation_source}-shm"
  [[ ! -e "$health_relocation_source" && ! -L "$health_relocation_source" ]] || die "legacy health database could not be retired"
  record_phase HEALTH_DB_RELOCATED
fi
retire_health_state_after_acceptance
( prune_host_component_retention ) || echo "post-acceptance component retention deferred" >&2
reconcile_bundled_skills_after_acceptance

completed=1
record_phase COMPLETE
printf '{"status":"complete","targetCommit":"%s","artifactSha256":"%s","environment":"%s","approvalReference":"%s","artifactDir":"%s","completedAt":"%s"}\n' "$expected_commit" "$deployer_artifact_sha256" "$deployer_environment" "$deployer_approval_reference" "$artifact_dir" "$(/usr/bin/date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$artifact_dir/deployment-result.json"
/usr/bin/sha256sum "$artifact_dir/deployment-result.json" > "$artifact_dir/deployment-result.sha256"
# Post-acceptance hygiene never invalidates a healthy deployed release.
# The completed cohort is now the newest terminal restore point, so older
# proven backups can be pruned without waiting for another deployment.
( prune_rollout_retention ) || echo "post-acceptance rollout retention deferred; recovery evidence preserved" >&2
# The accepted release is active and the previous release is the rollback
# baseline; the pre-containment retain set is unchanged, so superseded releases
# are reclaimed now instead of accumulating until the next deployment.
( retire_superseded_host_component_receipts && prune_immutable_release_retention ) \
  || echo "post-acceptance immutable release retention deferred" >&2
echo "rollout completed commit=$expected_commit artifacts=$artifact_dir"
