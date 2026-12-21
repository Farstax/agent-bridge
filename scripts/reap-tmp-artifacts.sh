#!/usr/bin/env bash
# Idempotent janitor for temporary artifacts that agent-bridge and its bots
# leave behind when a run/session/test is interrupted instead of reaching its
# own cleanup code (crash, kill, timeout, Ctrl-C). Safe to run repeatedly:
# every file/dir it removes is either uniquely named (no in-flight run will
# ever reuse the name) or an already-merged, uncommitted-change-free git
# worktree.
set -uo pipefail

TMP_ROOT="${REAP_TMP_ROOT:-/tmp}"
MAX_AGE_HOURS="${REAP_MAX_AGE_HOURS:-24}"
MAX_AGE_MIN=$(( MAX_AGE_HOURS * 60 ))
DRY_RUN=0
FAILURES=0
MANAGED_MODE=0
SCHEDULED=0
PRESSURE=0
DAILY=1
MANAGED_DEPENDENCIES_PLANNED=0
if [[ "${1:-}" == "--conversation-checkout" ]]; then
  MANAGED_MODE=1
  shift
fi
if [[ "${1:-}" == "--scheduled" ]]; then
  SCHEDULED=1
  shift
elif (( MANAGED_MODE )) && [[ "${1:-}" == "--pressure-pass" ]]; then
  PRESSURE=1
  shift
  MAX_AGE_HOURS=72
  MAX_AGE_MIN=$(( MAX_AGE_HOURS * 60 ))
fi
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1

if [[ ! "$MAX_AGE_HOURS" =~ ^[1-9][0-9]*$ ]]; then
  echo "[reap-tmp-artifacts] REAP_MAX_AGE_HOURS must be a positive integer" >&2
  exit 2
fi

log() { echo "[reap-tmp-artifacts] $*"; }

# The daily cleanup timer is the existing bounded service lifecycle for host
# housekeeping. It may prune only the configured interactive database and only
# through rollout-db's terminal-run ACP predicate; never discover DBs on disk.
# A genuinely unconfigured interactive service is optional, but configured
# installations must not silently report retention success when wiring breaks.
retention_unavailable() {
  if [[ "${REAP_REQUIRE_INTERACTIVE_DB:-0}" == "1" ]]; then
    log "ACP telemetry retention failed: $1" >&2
    FAILURES=$((FAILURES + 1))
  else
    log "ACP telemetry retention skipped: $1"
  fi
}
prune_acp_telemetry() {
  (( DRY_RUN )) && return 0
  local database="${DB_PATH:-${BRIDGE_DB_PATH:-}}" release node_bin
  [[ -n "$database" ]] || { retention_unavailable "configured interactive database path is unset"; return 0; }
  [[ "$database" == /* && -f "$database" && ! -L "$database" ]] || { retention_unavailable "database path is unsafe"; return 0; }
  release="${BRIDGE_CURRENT_RELEASE_DIR:-}"
  [[ -L "$release" ]] || { retention_unavailable "active release pointer is unavailable"; return 0; }
  release="$(realpath -e "$release")" || { retention_unavailable "active release pointer is unresolved"; return 0; }
  node_bin="${NODE_BIN:-node}"
  command -v "$node_bin" >/dev/null 2>&1 || { retention_unavailable "node is unavailable"; return 0; }
  [[ -f "$release/node_modules/tsx/dist/cli.mjs" && -f "$release/scripts/rollout-db.ts" ]] || { retention_unavailable "active retention tooling is unavailable"; return 0; }
  local prune_error
  if prune_error="$("$node_bin" "$release/node_modules/tsx/dist/cli.mjs" "$release/scripts/rollout-db.ts" prune --db "$database" --database-role "$database=interactive" 2>&1 >/dev/null)"; then
    return 0
  fi
  # The live bridge may hold the write lock. Committed batches stay deleted;
  # the remainder is retried by the next daily run.
  if [[ "$prune_error" == *SQLITE_BUSY* || "$prune_error" == *"database is locked"* ]]; then
    log "ACP telemetry retention deferred: configured database is busy"
    return 0
  fi
  printf '%s\n' "$prune_error" >&2
  log "ACP telemetry retention failed for configured database" >&2
  FAILURES=$((FAILURES + 1))
}

# ACP session expiry and attachment cleanup share this existing timer.  Only
# the explicitly configured database and workspace root are eligible.
maintenance_skip() {
  if (( PRESSURE )); then log "early pass skipped ($1)"; fi
  return 0
}

run_acp_maintenance() {
  local database="${DB_PATH:-${BRIDGE_DB_PATH:-}}" release node_bin error
  [[ "$database" == /* && -f "$database" && ! -L "$database" ]] || { maintenance_skip "configured database unavailable"; return 0; }
  release="${BRIDGE_CURRENT_RELEASE_DIR:-}"
  [[ -L "$release" ]] || { maintenance_skip "active release unavailable"; return 0; }
  release="$(realpath -e "$release")" || { maintenance_skip "active release unresolved"; return 1; }
  node_bin="${NODE_BIN:-node}"
  command -v "$node_bin" >/dev/null 2>&1 || { maintenance_skip "Node unavailable"; return 0; }
  [[ -f "$release/node_modules/tsx/dist/cli.mjs" && -f "$release/src/acpServer/maintenance.ts" ]] || { maintenance_skip "active maintenance tooling unavailable"; return 0; }
  local -a args=()
  if (( PRESSURE )); then
    args+=(--pressure-pass)
    (( DAILY )) && args+=(--daily-maintenance)
  fi
  (( DRY_RUN )) && args+=(--dry-run)
  if error="$("$node_bin" "$release/node_modules/tsx/dist/cli.mjs" "$release/src/acpServer/maintenance.ts" "${args[@]}" 2>&1)"; then
    [[ -z "$error" ]] || printf '%s\n' "$error"
    return 0
  fi
  if [[ "$error" == *SQLITE_BUSY* || "$error" == *"database is locked"* ]]; then
    log "ACP maintenance deferred: configured database is busy"
    return 0
  fi
  printf '%s\n' "$error" >&2
  log "ACP maintenance failed" >&2
  FAILURES=$((FAILURES + 1))
}

remove_entry() {
  local entry="$1" reason="$2" rm_error="" sudo_error=""
  if (( DRY_RUN )); then
    log "would remove ($reason): $entry"
    return 0
  fi

  log "removing ($reason): $entry"
  if rm_error="$(rm -rf -- "$entry" 2>&1)"; then
    return 0
  fi

  # Keep privileged cleanup bounded to the exact entry that already passed
  # the janitor's path/age/ownership checks. The runtime account is required
  # by the host-administration contract to have non-interactive admin sudo.
  if command -v sudo >/dev/null 2>&1; then
    if sudo_error="$(sudo -n /usr/bin/rm -rf -- "$entry" 2>&1)"; then
      log "removed with administrative fallback: $entry"
      return 0
    fi
  fi

  [[ -n "$rm_error" ]] && printf '%s\n' "$rm_error" >&2
  [[ -n "$sudo_error" ]] && printf '%s\n' "$sudo_error" >&2
  log "failed to remove eligible artifact: $entry" >&2
  FAILURES=$((FAILURES + 1))
  return 0
}

has_live_pid_marker() {
  local entry="$1" marker pid
  while IFS= read -r -d '' marker; do
    pid="$(tr -cd '0-9' < "$marker" 2>/dev/null || true)"
    [[ "$pid" =~ ^[1-9][0-9]*$ ]] || continue
    if kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  done < <(find "$entry" -maxdepth 2 -type f \( -name .pid -o -name '*.pid' -o -name .lease -o -name '*.lease' \) -print0 2>/dev/null)
  return 1
}

has_open_file_owner() {
  local entry="$1"
  command -v fuser >/dev/null 2>&1 && fuser -s -- "$entry" 2>/dev/null
}

has_ownership_signal() {
  local entry="$1"
  if has_live_pid_marker "$entry" || has_open_file_owner "$entry"; then
    log "preserving (ownership signal): $entry"
    return 0
  fi
  return 1
}


# Only explicit checkouts or detached worktrees registered to a known OSS repo.
# Never discover candidates by walking home directories.
checkout_has_active_process() {
  local checkout="$1" proc target
  local -a args
  # Bash builtins only for filtering; one readlink per owned process. A host
  # with hundreds of processes must not make cleanup minutes long.
  for proc in /proc/[0-9]*; do
    [[ -O "$proc" ]] || continue
    args=()
    mapfile -d '' -t args < "$proc/cmdline" 2>/dev/null || true
    [[ "${args[*]:-}" == *"$checkout"* ]] && return 0
    while IFS= read -r target; do
      if [[ "$target" == "$checkout" || "$target" == "$checkout/"* ]]; then
        return 0
      fi
    done < <(readlink -- "$proc/cwd" "$proc/exe" "$proc"/fd/* 2>/dev/null)
  done
  return 1
}

# Explicit inventories must not bypass the conversation admission owner.
is_conversation_checkout() {
  local path="$1" canonical
  canonical="$(realpath -e -- "$path" 2>/dev/null)" || return 1
  [[ "$canonical/" == */.agent-bridge-conversations/* ]]
}

# Reject mounts, including same-device bind mounts, within the candidate.
managed_tree_safe() {
  local path="$1" root="$2" mount_id parent dev fsroot mount rest
  [[ "$path" == "$root/"* && "$path" != *[[:space:]\\]* ]] || return 1
  [[ -d "$path" && ! -L "$path" && "$(realpath -e -- "$path" 2>/dev/null)" == "$path" ]] || return 1
  [[ "$(stat -c %u -- "$path" 2>/dev/null)" == "$(id -u)" ]] || return 1
  [[ "$(stat -c %d -- "$path" 2>/dev/null)" == "$(stat -c %d -- "$root" 2>/dev/null)" ]] || return 1
  [[ -r /proc/self/mountinfo ]] || return 1
  while read -r mount_id parent dev fsroot mount rest; do
    if [[ "$mount" == "$root" || "$mount" == "$path" || "$mount" == "$path/"* || ( "$path" == "$mount/"* && "$mount" == "$root/"* ) ]]; then return 1; fi
  done < /proc/self/mountinfo
  return 0
}

# Git status deliberately hides modifications under assume-unchanged and
# skip-worktree. Never use such an index as evidence that a checkout is clean.
checkout_index_visible() {
  local entries
  entries="$(git -C "$1" ls-files -v 2>/dev/null)" || return 1
  if grep -qE '^[a-zS] ' <<< "$entries"; then
    log "preserving (hidden index entries): $1"
    return 1
  fi
  return 0
}

# Recheck filesystem ownership and both activity scopes at the mutation boundary.
managed_worktree_removable() {
  local checkout="$1" primary="$2" foreign
  managed_tree_safe "$checkout" "$REAP_MANAGED_ROOT" || return 1
  foreign="$(find "$checkout" -xdev ! -uid "$(id -u)" -print -quit 2>/dev/null)" || return 1
  [[ -z "$foreign" ]] || return 1
  ! has_ownership_signal "$REAP_MANAGED_ROOT" && ! checkout_has_active_process "$REAP_MANAGED_ROOT" \
    && ! has_ownership_signal "$primary" && ! checkout_has_active_process "$primary"
}

# Managed proof was acquired outside the DB transaction and is scoped to
# the exact immutable tip. Never substitute a cached ref for this proof.
commit_integrated() {
  local repo="$1" tip="$2" base="$3" resolved
  if (( MANAGED_MODE )); then
    resolved="$(git -C "$repo" rev-parse --verify "$tip^{commit}" 2>/dev/null)" || return 1
    [[ "$resolved" == "${REAP_MANAGED_PROVEN_TIP:-}" ]]
  else
    git -C "$repo" merge-base --is-ancestor "$tip" "$base" 2>/dev/null
  fi
}

# A supplied merge ref is verified by the managed-conversation owner.
reap_checkout_dependencies() {
  local checkout="$1" merge_ref="${2:-}" root origin status dependencies age now git_dir head_status
  if (( ! MANAGED_MODE )) && is_conversation_checkout "$checkout"; then return 0; fi
  [[ "$checkout" == /* && -d "$checkout" && ! -L "$checkout" ]] || return 0
  [[ "$(realpath -e -- "$checkout" 2>/dev/null)" == "$checkout" ]] || return 0
  [[ "$(stat -c %u -- "$checkout" 2>/dev/null)" == "$(id -u)" ]] || return 0
  [[ -e "$checkout/.git" ]] || return 0
  root="$(git -C "$checkout" rev-parse --show-toplevel 2>/dev/null)" || return 0
  [[ "$root" == "$checkout" ]] || return 0
  git_dir="$(git -C "$checkout" rev-parse --absolute-git-dir 2>/dev/null)" || return 0
  [[ ! -e "$git_dir/locked" && ! -L "$git_dir/locked" ]] || return 0
  if [[ -z "$merge_ref" ]]; then
    # The configured inventory provides the expected upstream identity.
    # No hosted-product name or arbitrary remote is hardcoded into OSS cleanup.
    origin="$(git -C "$checkout" remote get-url origin 2>/dev/null)" || return 0
    local expected_origin="${REAP_OSS_ORIGIN:-}"
    if [[ -z "$expected_origin" ]]; then
      local inventory_repo="${REAP_WORKTREE_REPOS:-${HOME:-}/agent-bridge}"
      inventory_repo="${inventory_repo%%,*}"
      expected_origin="$(git -C "$inventory_repo" remote get-url origin 2>/dev/null)" || return 0
    fi
    [[ -n "$expected_origin" && "$origin" == "$expected_origin" ]] || {
      log "preserving (unverified OSS origin): $checkout"
      return 0
    }
    git -C "$checkout" symbolic-ref -q HEAD >/dev/null 2>&1
    head_status=$?
    (( head_status == 1 )) || return 0
    merge_ref=refs/remotes/origin/main
  fi
  checkout_index_visible "$checkout" || return 0
  status="$(git -C "$checkout" status --porcelain=v1 --untracked-files=all --ignore-submodules=none 2>/dev/null)" || return 0
  [[ -z "$status" ]] || { log "preserving (dirty checkout): $checkout"; return 0; }
  commit_integrated "$checkout" HEAD "$merge_ref" || {
    log "preserving (unverified detached commit): $checkout"
    return 0
  }
  dependencies="$checkout/node_modules"
  [[ -d "$dependencies" && ! -L "$dependencies" ]] || return 0
  [[ "$(stat -c %u -- "$dependencies" 2>/dev/null)" == "$(id -u)" ]] || return 0
  # A directory named node_modules is not necessarily disposable: preserve
  # tracked content and require explicit Git ignore evidence before removal.
  local tracked_dependencies
  tracked_dependencies="$(git -C "$checkout" ls-files -- node_modules 2>/dev/null)" || return 0
  [[ -z "$tracked_dependencies" ]] || {
    log "preserving (tracked dependencies): $checkout"
    return 0
  }
  git -C "$checkout" check-ignore -q -- node_modules/ 2>/dev/null || return 0
  now="$(date +%s)"
  age="$(stat -c %Y -- "$dependencies" 2>/dev/null)" || return 0
  (( now - age > MAX_AGE_MIN * 60 )) || return 0
  # A recently written nested package makes a stale directory mtime misleading.
  # Any unreadable subtree or recent write means ownership cannot be proved.
  local recently_changed
  recently_changed="$(find "$dependencies" -xdev -mmin "-$MAX_AGE_MIN" -print -quit 2>/dev/null)" || {
    log "preserving (dependency activity unverified): $checkout"
    return 0
  }
  [[ -z "$recently_changed" ]] || {
    log "preserving (recent dependency writes): $checkout"
    return 0
  }
  if has_ownership_signal "$checkout" || checkout_has_active_process "$checkout"; then
    log "preserving (active checkout): $checkout"
    return 0
  fi
  if (( MANAGED_MODE )); then
    managed_tree_safe "$checkout" "$REAP_MANAGED_ROOT" || return 0
    local foreign
    foreign="$(find "$dependencies" -xdev \( ! -uid "$(id -u)" -o -name .git \) -print -quit 2>/dev/null)" || return 0
    [[ -z "$foreign" ]] || return 0
    if has_ownership_signal "$REAP_MANAGED_ROOT" || checkout_has_active_process "$REAP_MANAGED_ROOT"; then
      log "preserving (active conversation): $REAP_MANAGED_ROOT"
      return 0
    fi
    if (( DRY_RUN )); then
      MANAGED_DEPENDENCIES_PLANNED=1
      log "would remove (inactive clean managed dependencies): $dependencies"
    elif rm -rf --one-file-system -- "$dependencies"; then
      log "removed (inactive clean managed dependencies): $dependencies"
    else
      log "failed to remove eligible managed dependencies: $dependencies" >&2
      FAILURES=$((FAILURES + 1))
    fi
  else
    remove_entry "$dependencies" "inactive clean detached OSS dependencies"
  fi
}


# Narrowly owned, reproducible cache locations only. Do not recurse through
# arbitrary user homes or touch any cache referenced by a running process.
sweep_owned_build_cache() {
  local cache_root="$1" expected_parent="$2" entry age now recent pattern
  [[ -d "$cache_root" && ! -L "$cache_root" && "$cache_root" == "$expected_parent/"* ]] || return 0
  [[ "$(realpath -e -- "$cache_root" 2>/dev/null)" == "$cache_root" ]] || return 0
  [[ "$(stat -c %u -- "$cache_root" 2>/dev/null)" == "$(id -u)" ]] || return 0
  [[ -d "$expected_parent" && ! -L "$expected_parent" ]] || return 0
  [[ "$(realpath -e -- "$expected_parent" 2>/dev/null)" == "$expected_parent" ]] || return 0
  # An active build or browser can return to a cache between filesystem calls.
  # Preserve the entire cache while an owning user process references it.
  if has_ownership_signal "$cache_root" || checkout_has_active_process "$cache_root"; then
    log "preserving (active build cache): $cache_root"
    return 0
  fi
  now="$(date +%s)"
  shift 2
  for pattern in "$@"; do
    for entry in "$cache_root"/$pattern; do
      [[ -e "$entry" ]] || continue
      [[ ! -L "$entry" && -d "$entry" ]] || continue
      [[ "$(stat -c %u -- "$entry" 2>/dev/null)" == "$(id -u)" ]] || continue
      age="$(stat -c %Y -- "$entry" 2>/dev/null)" || continue
      (( now - age > MAX_AGE_MIN * 60 )) || continue
      recent="$(find "$entry" -xdev -mmin "-$MAX_AGE_MIN" -print -quit 2>/dev/null)" || continue
      [[ -z "$recent" ]] || continue
      has_ownership_signal "$entry" && continue
      remove_entry "$entry" "verified inactive reproducible cache"
    done
  done
}

# Age-sweep every direct child of $dir matching an optional -name glob.
# Safe because every name here embeds a UUID/PID/random suffix — nothing
# still running will ever look for an old name again.
sweep_by_age() {
  local dir="$1" name_glob="${2:-}"
  [[ -d "$dir" ]] || return 0
  local find_args=("$dir" -maxdepth 1 -mindepth 1 -mmin "+${MAX_AGE_MIN}")
  [[ -n "$name_glob" ]] && find_args+=(-name "$name_glob")
  while IFS= read -r -d '' entry; do
    has_ownership_signal "$entry" && continue
    remove_entry "$entry" "age > ${MAX_AGE_HOURS}h"
  done < <(find "${find_args[@]}" -print0 2>/dev/null)
}

# A generic Bridge-looking name is not an ownership record. Old scratch
# may contain nested checkouts, recovery data, or shared dependencies.
report_unverified_scratch() {
  local entry mtime now
  now="$(date +%s)"
  for entry in "$1"/agent-bridge-*; do
    [[ -d "$entry" && ! -L "$entry" ]] || continue
    mtime="$(stat -c %Y -- "$entry" 2>/dev/null)" || continue
    if (( now - mtime > MAX_AGE_MIN * 60 )); then
      log "preserving (unverified scratch ownership): $entry"
    fi
  done
}

# Remove worktrees of $repo whose branch is already merged into the repo's
# default branch AND have no uncommitted changes (staged or unstaged).
# Preserve dirty, unmerged, locked and active worktrees. Verified inactive
# detached checkouts are eligible only for the separate dependency cleanup.
reap_worktree_repo() {
  local repo="$1" target="${2:-}" trusted_merge_ref="${3:-}"
  [[ -e "$repo/.git" ]] || return 0

  local default_branch merge_ref remotes worktrees primary=""
  default_branch="$(git -C "$repo" symbolic-ref -q refs/remotes/origin/HEAD 2>/dev/null)" || default_branch="refs/remotes/origin/main"
  [[ "$default_branch" == refs/remotes/origin/* ]] || return 0
  merge_ref="$default_branch"
  default_branch="${default_branch#refs/remotes/origin/}"
  remotes="$(git -C "$repo" remote 2>/dev/null)" || return 0
  # A repository with no remote has only its own default branch as authority.
  # For a remote-backed repository, never substitute potentially unpushed main.
  [[ -n "$remotes" ]] || merge_ref="refs/heads/$default_branch"
  if [[ -n "$trusted_merge_ref" ]]; then
    merge_ref="$trusted_merge_ref"
    default_branch="${REAP_MANAGED_DEFAULT_BRANCH:-$default_branch}"
  fi
  worktrees="$(git -C "$repo" worktree list --porcelain 2>/dev/null)" || return 0

  local wt="" branch="" status="" locked=0 detached=0 branch_tip remaining
  while IFS= read -r line; do
    case "$line" in
      "worktree "*)
        wt="${line#worktree }"
        [[ -n "$primary" ]] || primary="$wt"
        ;;
      "branch "*)
        branch="${line#branch }"
        branch="${branch#refs/heads/}"
        ;;
      "detached")
        detached=1
        ;;
      "locked"|"locked "*)
        locked=1
        ;;
      "")
        if [[ -n "$target" && "$wt" != "$target" ]] || { (( ! MANAGED_MODE )) && is_conversation_checkout "$wt"; }; then
          :
        elif [[ -n "$wt" && ( "$wt" != "$repo" || -n "$target" ) && "$wt" != "$primary" ]] && (( detached && ! locked )); then
          reap_checkout_dependencies "$wt" "$trusted_merge_ref"
        elif [[ -n "$wt" && -n "$branch" && ( "$wt" != "$repo" || -n "$target" ) && "$wt" != "$primary" && "$branch" != "$default_branch" && "$branch" != main ]] && (( ! locked )); then
          MANAGED_DEPENDENCIES_PLANNED=0
          if (( MANAGED_MODE )) && commit_integrated "$repo" "refs/heads/$branch" "$merge_ref"; then
            reap_checkout_dependencies "$wt" "$merge_ref"
          fi
          # An error is not a clean status. Also preserve a live checkout even
          # when its branch is already integrated and its index is clean.
          # Ordinary git worktree remove can delete ignored files too.
          # Leave such worktrees intact until their disposable content is
          # separately verified and reclaimed by its owner.
          if ! checkout_index_visible "$wt"; then
            :
          elif ! status="$(git -C "$wt" status --porcelain=v1 --untracked-files=all --ignored=matching --ignore-submodules=none 2>/dev/null)"; then
            log "preserving (unverified worktree status): $wt"
          elif { [[ -z "$status" ]] || { (( MANAGED_DEPENDENCIES_PLANNED )) && [[ "$status" == "!! node_modules/" ]]; }; } && commit_integrated "$repo" "refs/heads/$branch" "$merge_ref"; then
            if has_ownership_signal "$wt" || checkout_has_active_process "$wt"; then
              log "preserving (active worktree): $wt"
            elif (( DRY_RUN )); then
              if { (( ! MANAGED_MODE )) || managed_worktree_removable "$wt" "$repo"; }; then
                log "would remove worktree (merged+clean): $wt [$branch]"
              fi
            elif branch_tip="$(git -C "$repo" rev-parse --verify "refs/heads/$branch^{commit}" 2>/dev/null)" \
              && commit_integrated "$repo" "$branch_tip" "$merge_ref" \
              && [[ "$(git -C "$wt" rev-parse --verify 'HEAD^{commit}' 2>/dev/null)" == "$branch_tip" ]] \
              && checkout_index_visible "$wt" \
              && { (( ! MANAGED_MODE )) || managed_worktree_removable "$wt" "$repo"; } \
              && git -C "$repo" worktree remove "$wt" 2>/dev/null; then
              log "removed worktree (merged+clean): $wt [$branch]"
              if (( PRESSURE )); then
                # An early pass never removes a local branch reference.
                log "preserving local branch (early pass): $branch"
              elif (( MANAGED_MODE )); then
                # The exact integrated tip is known. CAS protects a ref
                # advanced after verification, and normal Git registration
                # must show no other worktree still using the branch.
                remaining="$(git -C "$repo" worktree list --porcelain 2>/dev/null)" || remaining="branch refs/heads/$branch"
                if [[ "$remaining"$'\n' == *"branch refs/heads/$branch"$'\n'* ]] \
                  || ! git -C "$repo" update-ref -d "refs/heads/$branch" "$branch_tip" 2>/dev/null; then
                  log "preserving local branch (safe deletion refused): $branch"
                else
                  log "removed local branch (verified integrated tip): $branch"
                fi
              elif ! git -C "$repo" branch -d -- "$branch" 2>/dev/null; then
                log "preserving local branch (safe deletion refused): $branch"
              fi
            else
              log "preserving (safe worktree removal refused): $wt"
            fi
          elif (( PRESSURE )); then
            log "preserving (dirty or unverified worktree): $wt"
          fi
        fi
        wt=""
        branch=""
        locked=0
        detached=0
        ;;
    esac
  # Command substitution strips trailing newlines. Supply the final blank
  # record separator explicitly so the last listed worktree is processed.
  done < <(printf '%s\n\n' "$worktrees")
}


# Invoked by the existing database-backed housekeeping owner.
reap_managed_checkout() {
  local root="${REAP_MANAGED_ROOT:-}" checkout="${REAP_MANAGED_CHECKOUT:-}" source="${REAP_MANAGED_SOURCE:-}"
  local origin ref="${REAP_MANAGED_PROVEN_TIP:-}" primary source_root worktrees first tip
  [[ -n "$root" && -n "$checkout" && -n "$source" && "$ref" =~ ^[0-9a-f]{40}$ ]] || return 0
  [[ "$root/" == */.agent-bridge-conversations/* && "$(realpath -e -- "$root" 2>/dev/null)" == "$root" ]] || return 0
  managed_tree_safe "$checkout" "$root" || { log "preserving (unsafe checkout tree): $checkout"; return 0; }
  if (( PRESSURE )); then
    if [[ "$(stat -c %d -- "$checkout" 2>/dev/null)" != "${REAP_PRESSURE_DEVICE:-}" ]]; then
      log "preserving (checkout is not on the pressured filesystem): $checkout"
      return 0
    fi
    local recent
    if ! recent="$(timeout 5s find "$checkout" -xdev -mmin "-$MAX_AGE_MIN" -print -quit 2>/dev/null)" || [[ -n "$recent" ]]; then
      log "preserving (checkout modified within 72h or age unverified): $checkout"
      return 0
    fi
  fi
  [[ "$(git -C "$checkout" rev-parse --show-toplevel 2>/dev/null)" == "$checkout" ]] || return 0
  if has_ownership_signal "$root" || checkout_has_active_process "$root"; then
    log "preserving (active conversation): $root"
    return 0
  fi
  origin="$(git -C "$checkout" remote get-url origin 2>/dev/null)" || return 0
  [[ "$origin" == "${REAP_MANAGED_PROVEN_ORIGIN:-}" ]] || return 0
  tip="$(git -C "$checkout" rev-parse --verify 'HEAD^{commit}' 2>/dev/null)" || return 0
  [[ "$tip" == "$ref" ]] || return 0
  if [[ -f "$checkout/.git" && ! -L "$checkout/.git" ]]; then
    worktrees="$(git -C "$checkout" worktree list --porcelain 2>/dev/null)" || return 0
    IFS= read -r first <<< "$worktrees"
    [[ "$first" == "worktree "* ]] || return 0
    primary="${first#worktree }"
    [[ "$primary" != "$checkout" && -d "$primary/.git" && ! -L "$primary/.git" ]] || return 0
    [[ "$(realpath -e -- "$primary" 2>/dev/null)" == "$primary" ]] || return 0
    [[ "$(stat -c %u -- "$primary" 2>/dev/null)" == "$(id -u)" ]] || return 0
    source_root="$(git -C "$source" rev-parse --show-toplevel 2>/dev/null)" || source_root=""
    # Never mutate an unrelated repository's Git metadata. The primary
    # must be the admitted source or another checkout of this conversation.
    if [[ "$primary" != "$source_root" ]]; then
      managed_tree_safe "$primary" "$root" || return 0
    fi
    if has_ownership_signal "$primary" || checkout_has_active_process "$primary"; then
      log "preserving (active primary checkout): $primary"
      return 0
    fi
    reap_worktree_repo "$primary" "$checkout" "$ref"
  elif [[ -d "$checkout/.git" && ! -L "$checkout/.git" ]]; then
    # Keep the clone and its branch; only reproducible dependencies qualify.
    reap_checkout_dependencies "$checkout" "$ref"
  fi
}

if (( MANAGED_MODE )); then
  reap_managed_checkout
  exit "$(( FAILURES > 0 ? 1 : 0 ))"
fi

# Capacity is observed at the same chosen filesystem before and after cleanup.
# Concurrent writers may change the counters; report observed free-space change,
# not a claim that every extra free byte came from this janitor.
REPORT_ROOT="${REAP_REPORT_ROOT:-${TMP_ROOT}}"
(( SCHEDULED )) && REPORT_ROOT="${REAP_REPORT_ROOT:-/}"
[[ -d "$REPORT_ROOT" && ! -L "$REPORT_ROOT" ]] || REPORT_ROOT="/"
read_capacity() {
  df -P -B1 -- "$REPORT_ROOT" 2>/dev/null | awk 'NR == 2 { print $4, $2 }'
}
read_inodes() {
  df -P -i -- "$REPORT_ROOT" 2>/dev/null | awk 'NR == 2 { print $4 }'
}
read -r capacity_before capacity_total < <(read_capacity)
daily_record=""
if (( SCHEDULED )); then
  # One systemd unit serializes scheduled invocations. On normal space the
  # persistent stamp keeps the 30-minute checks from becoming full sweeps.
  state="${STATE_DIRECTORY:-}"
  if [[ "$state" != /* || -L "$state" || ! -d "$state" || ! -O "$state" ]]; then
    log "scheduled cleanup refused: missing owned state directory" >&2
    exit 2
  fi
  daily_record="$state/daily"
  daily_period="$(date -d '210 minutes ago' +%F)" || exit 2
  if [[ "$capacity_before" =~ ^[0-9]{1,18}$ && "$capacity_total" =~ ^[0-9]{1,18}$ ]] && (( capacity_total > 0 )); then
    limit=$(( (capacity_total / 100) * 15 + (capacity_total % 100 * 15 + 99) / 100 ))
    (( limit < 3 * 1024 ** 3 )) && limit=$(( 3 * 1024 ** 3 ))
    if (( capacity_before < limit )); then
      PRESSURE=1
      export REAP_PRESSURE_DEVICE
      REAP_PRESSURE_DEVICE="$(stat -c %d -- "$REPORT_ROOT")" || exit 2
      log "trigger=low_disk root=$REPORT_ROOT free_bytes_before=$capacity_before threshold_bytes=$limit"
    fi
  else
    log "early pass skipped (unverified disk capacity): $REPORT_ROOT"
  fi
  if [[ -f "$daily_record" && ! -L "$daily_record" && "$(< "$daily_record")" == "$daily_period" ]]; then
    DAILY=0
  fi
  if (( ! PRESSURE && ! DAILY )); then exit 0; fi
fi
inodes_before="$(read_inodes)"

if (( DAILY )); then
  sweep_by_age "${TMP_ROOT}/bridge-out"
  sweep_by_age "${TMP_ROOT}" "bridge-uploads-*"
  sweep_by_age "${TMP_ROOT}" "antigravity-*.log"
  sweep_by_age "${TMP_ROOT}" "agent-bridge-advisor-*.sock"
  sweep_by_age "${TMP_ROOT}/agent-bridge-voice" "voice-*"
  report_unverified_scratch "${TMP_ROOT}"

  prune_acp_telemetry

  # Named producer caches, never a blanket ~/.cache or ~/.npm sweep.
  cache_home="${HOME:-}"
  if [[ "$cache_home" == /* && -d "$cache_home" && ! -L "$cache_home" ]]; then
    sweep_owned_build_cache "$cache_home/.npm/_cacache" "$cache_home/.npm" "tmp"
    sweep_owned_build_cache "$cache_home/.cache/ms-playwright" "$cache_home/.cache" \
      "chromium-[0-9]*" "chromium_headless_shell-[0-9]*" "firefox-[0-9]*" "webkit-[0-9]*"
  fi

fi

# Expire authoritative non-checkout staging first. In an early pass only
# the DB-backed checkout inventory can exclude Run admission and prove
# current integration. Never accelerate the legacy/direct checkout sweeps.
run_acp_maintenance
if (( ! PRESSURE )); then
  IFS=',' read -r -a REPOS <<< "${REAP_WORKTREE_REPOS:-${HOME:-}/agent-bridge}"
  for repo in "${REPOS[@]}"; do
    [[ -n "$repo" ]] && reap_worktree_repo "$repo"
  done

  # Optional exact detached-checkout inventory, for standalone detached clones
  # that are not linked Git worktrees. All candidates receive the same checks.
  IFS=',' read -r -a DETACHED_CHECKOUTS <<< "${REAP_DETACHED_CHECKOUTS:-}"
  for checkout in "${DETACHED_CHECKOUTS[@]}"; do
    [[ -n "$checkout" ]] && reap_checkout_dependencies "$checkout"
  done

fi

read -r capacity_after _ < <(read_capacity)
inodes_after="$(read_inodes)"
if [[ "$capacity_before" =~ ^[0-9]+$ && "$capacity_after" =~ ^[0-9]+$ && "$inodes_after" =~ ^[0-9]+$ ]]; then
  gain=$(( capacity_after > capacity_before ? capacity_after - capacity_before : 0 ))
  log "disk_headroom root=$REPORT_ROOT free_bytes=$capacity_after observed_recovered_bytes=$gain free_inodes=$inodes_after before_free_inodes=$inodes_before"
  required="${REAP_REQUIRED_HEADROOM_BYTES:-0}"
  if [[ "$required" =~ ^[0-9]+$ && ${#required} -le 18 ]]; then
    shortfall=$(( required > capacity_after ? required - capacity_after : 0 ))
    log "disk_admission required_bytes=$required shortfall_bytes=$shortfall"
  else
    log "disk_admission=unknown reason=invalid_required_bytes"
  fi
else
  log "disk_headroom=unknown root=$REPORT_ROOT"
fi

if (( SCHEDULED && DAILY && ! DRY_RUN && FAILURES == 0 )); then
  daily_tmp="$(mktemp "$state/.daily.XXXXXX")" || exit 1
  if ! printf '%s\n' "$daily_period" > "$daily_tmp" || ! mv -fT -- "$daily_tmp" "$daily_record"; then
    rm -f -- "$daily_tmp"
    exit 1
  fi
fi
if (( FAILURES > 0 )); then
  log "cleanup incomplete: ${FAILURES} eligible artifact(s) could not be removed" >&2
  exit 1
fi

exit 0
