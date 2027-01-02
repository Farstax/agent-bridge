// Shared fixture/harness support for the guarded-rollout test suites
// (test/rolloutHelper*.test.ts and test/rolloutUat.test.ts, Phase 4C
// issue #135). Single source of truth so the two suites can never drift
// on what a "fixture" actually looks like.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterAll } from "vitest";
import { createLegacyFixture, ROLE_FIXTURES } from "./legacyDbFixture";

export const helperPath = fileURLToPath(new URL("../../scripts/rollout-agent-bridge.sh", import.meta.url));
export const sentinelClearPath = fileURLToPath(new URL("../../scripts/rollout-sentinel-clear.sh", import.meta.url));
export const restoreHelperPath = fileURLToPath(new URL("../../scripts/rollout-restore.py", import.meta.url));
export const migrationScript = fileURLToPath(new URL("../../scripts/rollout-db.ts", import.meta.url));
export const migrationImplScript = fileURLToPath(new URL("../../scripts/rollout-db-impl.ts", import.meta.url));
export const cleanupScript = fileURLToPath(new URL("../../scripts/reap-tmp-artifacts.sh", import.meta.url));
export const cleanupServiceTemplate = fileURLToPath(new URL("../../systemd/agent-bridge-tmp-cleanup.service", import.meta.url));
export const cleanupTimerTemplate = fileURLToPath(new URL("../../systemd/agent-bridge-tmp-cleanup.timer", import.meta.url));
export const authorizationScript = fileURLToPath(new URL("../../scripts/rollout-authorization.py", import.meta.url));
export const acceptanceScript = fileURLToPath(new URL("../../scripts/rollout-acceptance.py", import.meta.url));
export const tsconfigFile = fileURLToPath(new URL("../../tsconfig.json", import.meta.url));
export const sourceDir = fileURLToPath(new URL("../../src", import.meta.url));
export const nodeModules = fileURLToPath(new URL("../../node_modules", import.meta.url));

export const units = [
  "agent-bridge-slack-interactive.service",
  "agent-bridge-discord-interactive.service",
  "agent-bridge-health.service",
  "agent-bridge-interactive.service",
  "agent-bridge-outward-capacity.service",
];

export interface Fixture {
  root: string;
  project: string;
  /** HEAD of the fixture's "main" branch — the target commit a rollout migrates to. */
  expectedCommit: string;
  /**
   * A distinct, earlier real commit on the same branch (Phase 4C.5, issue
   * #135) — `git reset --hard` to this SHA is what "revert to previous
   * code" actually means in the rollback drills; it's never the same value
   * as expectedCommit.
   */
  previousCommit: string;
  dbPaths: string[];
  actionLog: string;
  stateFile: string;
  backupDir: string;
  logDir: string;
  lockFile: string;
  configFile: string;
  envDir: string;
  cgroupRoot: string;
}

export const roots: string[] = [];

export function cleanupRoots(): void {
  for (const root of roots.splice(0)) {
    execFileSync("chmod", ["-R", "u+w", root], { stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  }
}

export function executable(path: string, body: string): void {
  writeFileSync(path, body, { mode: 0o755 });
  chmodSync(path, 0o755);
}

export function createLegacyDb(path: string, pending = 0): void {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec(`
    CREATE TABLE bridge_state (
      chat_id TEXT PRIMARY KEY,
      codex_session_id TEXT,
      gemini_session_id TEXT,
      claude_session_id TEXT,
      antigravity_session_id TEXT,
      active_execution_lock INTEGER NOT NULL DEFAULT 0,
      last_update_id INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE pending_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_key TEXT NOT NULL,
      prompt TEXT NOT NULL,
      chat_id INTEGER NOT NULL,
      thread_id INTEGER,
      chat_type TEXT NOT NULL DEFAULT 'private',
      user_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
  `);
  for (let index = 0; index < pending; index += 1) {
    db.prepare("INSERT INTO pending_messages (chat_key, prompt, chat_id) VALUES (?, ?, ?)")
      .run(`chat-${index}`, `pending-${index}`, index + 1);
  }
  db.close();
}

export function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function metadata(path: string) {
  const stat = statSync(path);
  return { uid: stat.uid, gid: stat.gid, mode: stat.mode & 0o777, size: stat.size, sha256: sha256(path) };
}

export function restoreArguments(source: string, backup: string, parent = statSync(dirname(source))): string[] {
  const expected = metadata(backup);
  return [
    restoreHelperPath,
    "--source", source,
    "--backup", backup,
    "--uid", String(expected.uid),
    "--gid", String(expected.gid),
    "--mode", expected.mode.toString(8),
    "--size", String(expected.size),
    "--sha256", expected.sha256,
    "--parent-device", String(parent.dev),
    "--parent-inode", String(parent.ino),
    "--parent-uid", String(parent.uid),
    "--parent-gid", String(parent.gid),
    "--parent-mode", (parent.mode & 0o7777).toString(8),
  ];
}

export function runRestore(source: string, backup: string, environment: Record<string, string> = {}, parent = statSync(dirname(source))) {
  return spawnSync("sudo", [
    "-n",
    "env",
    "AGENT_BRIDGE_RESTORE_TEST_MODE=1",
    ...Object.entries(environment).map(([key, value]) => `${key}=${value}`),
    ...restoreArguments(source, backup, parent),
  ], { encoding: "utf8" });
}

export function rewriteConfig(fixture: Fixture, transform: (lines: string[]) => string[]): void {
  const lines = readFileSync(fixture.configFile, "utf8").trimEnd().split("\n");
  writeFileSync(fixture.configFile, `${transform(lines).join("\n")}\n`, { mode: 0o600 });
}

export function writeFakeCommands(fixture: Fixture): void {
  const bin = join(fixture.root, "bin");
  mkdirSync(bin, { recursive: true });
  executable(join(bin, "release-stage"), `#!/usr/bin/env bash
set -euo pipefail
echo "release-stage:$*" >> "${fixture.actionLog}"
`);
  executable(join(bin, "rollout-restore"), `#!/usr/bin/env bash
set -euo pipefail
echo "rollout-restore:$*" >> "${fixture.actionLog}"
# Private mode owner and preflight use the same isolated non-root fixture boundary.
case "\${1:-}" in --contain-writers|--unfence|--backup-set|--validate-set) exec "${restoreHelperPath}" "$@" ;; esac
if [ "\${FAKE_RESTORE_FAIL:-}" = 1 ]; then
  echo "simulated descriptor-based rollback failure" >&2
  exit 1
fi
exec sudo -n env AGENT_BRIDGE_RESTORE_TEST_MODE=1 "${restoreHelperPath}" "$@"
`);
  executable(join(bin, "rollout-sentinel-clear"), `#!/usr/bin/env bash
set -euo pipefail
echo "rollout-sentinel-clear:$*" >> "${fixture.actionLog}"
`);
  copyFileSync(authorizationScript, join(bin, "rollout-authorization-trusted"));
  copyFileSync(acceptanceScript, join(bin, "rollout-acceptance-trusted"));
  chmodSync(join(bin, "rollout-authorization-trusted"), 0o755);
  chmodSync(join(bin, "rollout-acceptance-trusted"), 0o755);
  executable(join(bin, "release-activate"), `#!/usr/bin/env bash
set -euo pipefail
echo "release-activate:$*" >> "${fixture.actionLog}"
current=""
expected=""
validate_only=0
converge_active=0
prepare_components=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --current) current="$2"; shift 2 ;;
    --expected-commit) expected="$2"; shift 2 ;;
    --release-root) shift 2 ;;
    --validate-only) validate_only=1; shift ;;
    --converge-active-host-components) converge_active=1; shift ;;
    --prepare-host-components) prepare_components=1; shift ;;
    *) echo "unknown release activation argument: $1" >&2; exit 2 ;;
  esac
done
if [[ "\${FAKE_ASSERT_COMPONENT_RUNTIME:-}" == 1 ]]; then
  if [[ "$validate_only" == 1 ]]; then
    [[ "\${NODE_BIN:-}" == /fixture-ambient-runtime ]] || exit 93
  else
    [[ "\${NODE_BIN:-}" == "${process.execPath}" ]] || exit 94
  fi
fi
if [ "$validate_only" = 1 ]; then exit 0; fi
if [ "$prepare_components" = 1 ]; then
  if [ -n "\${FAKE_PREPARE_GROW_WAL_BYTES:-}" ]; then /usr/bin/truncate -s "\${FAKE_PREPARE_GROW_WAL_BYTES}" "\${FAKE_PREPARE_GROW_DB}-wal"; fi
  echo '{"status":"prepared"}'; exit 0
fi
if [ "$converge_active" = 1 ]; then
  [ -n "$current" ] && [ -L "$current" ] || exit 1
  if [ "\${FAKE_RECOVERY_RESTART_COUNTER_EMPTY:-}" = 1 ]; then
    : > "${fixture.root}/recovery-pointer-activated"
  fi
  exit 0
fi
if [ "$(readlink -- "$current")" = "$expected" ]; then
  echo "release-activate: same target pointer is a no-op activation; refusing POINTER_SWITCHED" >&2
  exit 1
fi
tmp="\${current}.test-new"
rm -f -- "$tmp"
ln -s "$expected" "$tmp"
mv -Tf -- "$tmp" "$current"
if [ "\${FAKE_RECOVERY_RESTART_COUNTER_EMPTY:-}" = 1 ]; then
  : > "${fixture.root}/recovery-pointer-activated"
fi
`);
  executable(join(bin, "systemctl"), `#!/usr/bin/env bash
set -euo pipefail
echo "systemctl:$*" >> "${fixture.actionLog}"
  cmd="$1"; shift
  case "$cmd" in
  cat)
    unit="$1"
    if [ "\${FAKE_UNCAPTURABLE_UNIT:-}" = "$unit" ]; then
      echo "Failed to get unit file: no such unit" >&2
      exit 1
    fi
    printf '[Unit]\nDescription=%s\n[Service]\nEnvironmentFile=-%s\nEnvironmentFile=%s\nEnvironmentFile=%s\n' "$unit" "${fixture.envDir}/agent-bridge-shared" "${fixture.envDir}/agent-bridge-release" "${fixture.envDir}/\${unit%.service}"
    ;;
  daemon-reload)
    if [ "\${FAKE_FAIL_PHASE:-}" = native-actors-reload ] && [ -f "${fixture.envDir}/agent-bridge-native-actors" ] && [ ! -f "${fixture.root}/native-actors-reload-failed" ]; then
      : > "${fixture.root}/native-actors-reload-failed"
      exit 1
    fi
    if [ "\${FAKE_FAIL_PHASE:-}" = native-actors-killed ] && [ -f "${fixture.envDir}/agent-bridge-native-actors" ] && [ ! -f "${fixture.root}/native-actors-killed" ]; then
      : > "${fixture.root}/native-actors-killed"
      kill -KILL "$PPID"
      exit 1
    fi
    : > "${fixture.root}/daemon-reloaded"
    ;;
  enable)
    [ "\${1:-}" = agent-bridge-tmp-cleanup.timer ] && : > "${fixture.root}/cleanup-timer-enabled"
    ;;
  disable)
    if [ "\${1:-}" = agent-bridge-health.service ]; then
      if [ "\${FAKE_FAIL_HEALTH_DISABLE:-}" = 1 ]; then exit 1; fi
      rm -f "${fixture.root}/health-service-enabled"
    fi
    if [ "\${1:-}" = agent-bridge-tmp-cleanup.timer ]; then rm -f "${fixture.root}/cleanup-timer-enabled"; fi
    exit 0
    ;;
  list-units) : ;; # No managed transient Desk units in ordinary rollout fixtures.
  stop)
    if [ "\${1:-}" = agent-bridge-tmp-cleanup.timer ]; then rm -f "${fixture.root}/cleanup-timer-active"; exit 0; fi
    count=0
    [ ! -f "${fixture.root}/stop-count" ] || count="$(cat "${fixture.root}/stop-count")"
    count=$((count + 1))
    printf '%s\n' "$count" > "${fixture.root}/stop-count"
    if [ -n "\${FAKE_SYSTEMCTL_STOP_DELAY:-}" ]; then sleep "$FAKE_SYSTEMCTL_STOP_DELAY"; fi
    if [ "\${FAKE_FAIL_PHASE:-}" = stop ] || { [ "$count" -gt 1 ] && [ "\${FAKE_CONTAINMENT_MODE:-}" = active ]; }; then
      printf '%s\n' "\${1:-}" > "${fixture.stateFile}"
    else
      : > "${fixture.stateFile}"
    fi
    if [ "\${FAKE_CONTAINMENT_MODE:-}" = failed-empty-live-cgroup ] || {
      [ "$count" -gt 1 ] && [ "\${FAKE_CONTAINMENT_MODE:-}" = live-cgroup ];
    }; then
      printf '9876\n' > "${fixture.cgroupRoot}/agent-bridge-test/\${1:-unknown}/cgroup.procs"
    fi
    if [ "\${FAKE_CONTAINMENT_MODE:-}" = unreadable-cgroup-procs ]; then
      chmod 000 "${fixture.cgroupRoot}/agent-bridge-test/\${1:-unknown}/cgroup.procs"
    fi
    if [ "\${FAKE_CONTAINMENT_MODE:-}" = unreadable-cgroup-dir ]; then
      chmod 000 "${fixture.cgroupRoot}/agent-bridge-test/\${1:-unknown}"
    fi
    if [ "\${FAKE_CONTAINMENT_MODE:-}" = failed-empty-stop-error ] || {
      [ "$count" -gt 1 ] && [ "\${FAKE_CONTAINMENT_MODE:-}" = stop-error ];
    }; then exit 1; fi
    ;;
  start)
    if [ "\${1:-}" = agent-bridge-tmp-cleanup.timer ]; then
      if [ "\${FAKE_FAIL_PHASE:-}" = cleanup-timer ] && [ ! -e "${fixture.root}/cleanup-timer-failed" ]; then
        : > "${fixture.root}/cleanup-timer-failed"
        exit 1
      fi
      : > "${fixture.root}/cleanup-timer-active"
      exit 0
    fi
    if [ "\${FAKE_FAIL_RECOVERY_START:-}" = 1 ] && [ ! -e "${fixture.root}/recovery-start-failed" ]; then
      : > "${fixture.root}/recovery-start-failed"
      exit 1
    fi
    if [ "\${FAKE_FAIL_PHASE:-}" = start ]; then exit 1; fi
    printf '%s\n' "$@" > "${fixture.stateFile}"
    : > "${fixture.root}/started"
    if [ "\${FAKE_FAIL_PHASE:-}" = interrupt-start ]; then kill -TERM "$PPID"; exit 0; fi
    if [ "\${FAKE_RECOVERY_JOURNAL_ERROR:-}" = 1 ] || [ "\${FAKE_RECOVERY_EXIT_DURING_SMOKE:-}" = 1 ]; then
      /usr/bin/date -u '+%Y-%m-%d %H:%M:%S UTC' > "${fixture.root}/recovery-started-at"
      : > "${fixture.root}/recovery-started"
    fi
    ;;
  is-active)
    if [ "\${1:-}" = --quiet ]; then shift; fi
    if [ "\${1:-}" = agent-bridge-tmp-cleanup.timer ]; then [ -f "${fixture.root}/cleanup-timer-active" ]; exit $?; fi
    if [ "\${FAKE_RECOVERY_EXIT_DURING_SMOKE:-}" = 1 ] && [ -e "${fixture.root}/recovery-started" ]; then
      checks=0
      [ ! -f "${fixture.root}/recovery-active-checks" ] || checks="$(cat "${fixture.root}/recovery-active-checks")"
      checks=$((checks + 1))
      printf '%s\n' "$checks" > "${fixture.root}/recovery-active-checks"
      if [ "$checks" -gt 7 ]; then exit 1; fi
    fi
    grep -Fxq "\${1:-}" "${fixture.stateFile}"
    ;;
  is-enabled)
    if [ "\${1:-}" = --quiet ]; then shift; fi
    if [ "\${1:-}" = agent-bridge-health.service ]; then [ -f "${fixture.root}/health-service-enabled" ]; exit $?; fi
    [ "\${1:-}" = agent-bridge-tmp-cleanup.timer ] && [ -f "${fixture.root}/cleanup-timer-enabled" ]
    exit $?
    ;;
  is-failed) exit 1 ;;
  reset-failed)
    if [ "\${FAKE_ABSENT_HEALTH:-}" = 1 ]; then
      for unit in "$@"; do
        if [ "$unit" = agent-bridge-health.service ]; then
          echo "Failed to reset failed state of unit agent-bridge-health.service: Unit agent-bridge-health.service not loaded." >&2
          exit 1
        fi
      done
    fi
    # Only the dedicated post-acceptance retirement call passes
    # agent-bridge-health.service alone; the early restart-counter reset
    # passes the full configured unit list. Distinguishing on arity models
    # the real race where LoadState still reads "loaded" early on but the
    # unit has gone not-found by the time retirement runs.
    if [ "\${FAKE_FAIL_HEALTH_RESET_FAILED:-}" = 1 ] && [ "$#" -eq 1 ] && [ "$1" = agent-bridge-health.service ]; then
      echo "Failed to reset failed state of unit agent-bridge-health.service: Unit agent-bridge-health.service not loaded." >&2
      exit 1
    fi
    : > "${fixture.root}/restart-counters-reset"
    ;;
  show)
    unit="$1"; shift
    properties=()
    for arg in "$@"; do case "$arg" in --property=*) properties+=("\${arg#--property=}");; esac; done
    for property in "\${properties[@]}"; do
      case "$property" in
        LoadState)
          if [ "\${FAKE_OUTWARD_ONLY_INVENTORY:-}" = removed-fragment ] && [ "$unit" != agent-bridge-outward-capacity.service ] && [[ "$unit" == agent-bridge-*.service ]] && [ ! -e "${fixture.root}/systemd/$unit" ]; then echo not-found; continue; fi
          if [ "\${FAKE_OUTWARD_ONLY_INVENTORY:-}" = 1 ] && [ "$unit" != agent-bridge-outward-capacity.service ] && [[ "$unit" == agent-bridge-*.service ]] && ! grep -Fxq "$unit" "${fixture.stateFile}" && [ ! -e "${fixture.root}/systemd/$unit" ]; then echo not-found; continue; fi
          if [ "\${FAKE_ABSENT_HEALTH:-}" = 1 ] && [ "$unit" = agent-bridge-health.service ]; then echo not-found; else echo loaded; fi
          ;;
        EnvironmentFiles)
          case "\${FAKE_ENVIRONMENT_FILES_MODE:-correct}" in
            missing) printf '%s\n%s\n' "${fixture.envDir}/agent-bridge-shared (ignore_errors=yes)" "${fixture.envDir}/\${unit%.service} (ignore_errors=no)" ;;
            extra) printf '%s\n%s\n%s\n%s\n' "${fixture.envDir}/agent-bridge-shared (ignore_errors=yes)" "${fixture.envDir}/agent-bridge-release (ignore_errors=no)" "${fixture.envDir}/\${unit%.service} (ignore_errors=no)" "${fixture.envDir}/unexpected (ignore_errors=no)" ;;
            reordered) printf '%s\n%s\n%s\n' "${fixture.envDir}/\${unit%.service} (ignore_errors=no)" "${fixture.envDir}/agent-bridge-release (ignore_errors=no)" "${fixture.envDir}/agent-bridge-shared (ignore_errors=yes)" ;;
            *) printf '%s\n%s\n%s\n' "${fixture.envDir}/agent-bridge-shared (ignore_errors=yes)" "${fixture.envDir}/agent-bridge-release (ignore_errors=no)" "${fixture.envDir}/\${unit%.service} (ignore_errors=no)" ;;
          esac
          if [ "$unit" = agent-bridge-bot.service ] && [[ "\${FAKE_ENVIRONMENT_FILES_MODE:-}" == provider-* ]]; then
            for provider in codex claude antigravity grok cursor; do printf '/var/lib/agent-bridge/provider-api-keys/%s.env (ignore_errors=yes)\\n' "$provider"; done
            if [ "\${FAKE_ENVIRONMENT_FILES_MODE:-}" != provider-legacy ]; then printf '/var/lib/agent-bridge/provider-api-keys/opencode.env (ignore_errors=yes)\\n'; fi
            if [ "\${FAKE_ENVIRONMENT_FILES_MODE:-}" = provider-extra ]; then printf '/var/lib/agent-bridge/provider-api-keys/unknown.env (ignore_errors=yes)\\n'; fi
          fi
          ;;
        FragmentPath)
          if [ "\${FAKE_FRAGMENT_MODE:-correct}" = unexpected ]; then echo "${fixture.root}/unexpected/\${unit}"
          elif [[ "$unit" == agent-bridge-tmp-cleanup.* ]]; then echo "${fixture.root}/etc/systemd/system/$unit"
          else echo "${fixture.root}/systemd/\${unit}"; fi
          ;;
        NeedDaemonReload)
          if [[ "$unit" == agent-bridge-tmp-cleanup.* && "\${FAKE_CLEANUP_NEEDS_RELOAD:-}" == 1 ]]; then echo yes; else echo no; fi
          ;;
        DropInPaths)
          case "\${FAKE_DROPIN_MODE:-empty}" in
            extra|path) echo "${fixture.root}/systemd/agent-bridge.service.d/override.conf" ;;
            managed)
              if [ "$unit" = agent-bridge-bot.service ]; then
                printf '%s %s\\n' "${fixture.root}/systemd/agent-bridge-bot.service.d/owner-notification.conf" "${fixture.root}/systemd/agent-bridge-bot.service.d/provider-api-keys.conf"
              fi
              ;;
            managed-with-soul)
              if [ "$unit" = agent-bridge-bot.service ]; then
                printf '%s %s %s\\n' "${fixture.root}/systemd/agent-bridge-bot.service.d/agent-bridge-soul.conf" "${fixture.root}/systemd/agent-bridge-bot.service.d/owner-notification.conf" "${fixture.root}/systemd/agent-bridge-bot.service.d/provider-api-keys.conf"
              fi
              ;;
            managed-reordered)
              if [ "$unit" = agent-bridge-bot.service ]; then
                printf '%s %s\\n' "${fixture.root}/systemd/agent-bridge-bot.service.d/provider-api-keys.conf" "${fixture.root}/systemd/agent-bridge-bot.service.d/owner-notification.conf"
              fi
              ;;
            newline) printf '\\n' ;;
            multiple-newlines) printf '\\n\\n\\n' ;;
            spaces) printf ' \\n' ;;
          esac
          ;;
        Environment) echo NODE_ENV=production ;;
        ActiveState)
          if [ "$unit" = agent-bridge-health.service ] && [ "\${FAKE_HEALTH_RESTART_LOOP:-}" = 1 ] && grep -Fxq "$unit" "${fixture.stateFile}"; then echo activating
          elif [ "$unit" = agent-bridge-tmp-cleanup.timer ] && [ -f "${fixture.root}/cleanup-timer-active" ]; then echo active
          elif grep -Fxq "$unit" "${fixture.stateFile}"; then echo active
          elif [[ "\${FAKE_CONTAINMENT_MODE:-}" == *failed-empty* ]]; then echo failed
          else echo inactive
          fi
          ;;
        SubState)
          if [ "$unit" = agent-bridge-health.service ] && [ "\${FAKE_HEALTH_RESTART_LOOP:-}" = 1 ] && grep -Fxq "$unit" "${fixture.stateFile}"; then echo auto-restart
          elif [ "$unit" = agent-bridge-tmp-cleanup.timer ] && [ -f "${fixture.root}/cleanup-timer-active" ]; then echo waiting
          elif grep -Fxq "$unit" "${fixture.stateFile}"; then echo running
          else echo dead
          fi
          ;;
        Result) [[ "\${FAKE_CONTAINMENT_MODE:-}" == *failed-empty* ]] && echo exit-code || echo success ;;
        ExecMainCode) [[ "\${FAKE_CONTAINMENT_MODE:-}" == *failed-empty* ]] && echo exited || echo 0 ;;
        ExecMainStatus) [[ "\${FAKE_CONTAINMENT_MODE:-}" == *failed-empty* ]] && echo 143 || echo 0 ;;
        MainPID) grep -Fxq "$unit" "${fixture.stateFile}" && echo 4242 || echo 0 ;;
        ControlPID) echo 0 ;;
        ControlGroup)
          case "\${FAKE_CONTAINMENT_MODE:-}" in
            empty-controlgroup) echo "" ;;
            missing-cgroup-dir) echo "/agent-bridge-missing/$unit" ;;
            *) echo "/agent-bridge-test/$unit" ;;
          esac
          ;;
        NRestarts)
          if [ "\${FAKE_RECOVERY_RESTART_COUNTER_EMPTY:-}" = 1 ] && [ -e "${fixture.root}/recovery-pointer-activated" ]; then :;
          elif [ "\${FAKE_RESTART_COUNTER_HISTORY:-}" ] && [ ! -f "${fixture.root}/restart-counters-reset" ]; then echo "\${FAKE_RESTART_COUNTER_HISTORY}";
          elif [ "\${FAKE_FAIL_PHASE:-}" = delayed ] && [ -f "${fixture.root}/started" ]; then echo 1; else echo 0; fi
          ;;
        TimersCalendar)
          if [ "$unit" = agent-bridge-tmp-cleanup.timer ]; then
            if [ -n "\${FAKE_CORRUPT_CLEANUP_UNIT:-}" ]; then
              printf '\n' >> "${fixture.root}/etc/systemd/system/agent-bridge-tmp-cleanup.service"
            fi
            echo '*-*-* 03:30:00'
          else
            exit 2
          fi
          ;;
        *) exit 2 ;;
      esac
    done
    ;;
  *) exit 2 ;;
esac
`);
  executable(join(bin, "cp"), `#!/usr/bin/env bash
set -euo pipefail
echo "root: backup $*" >> "${fixture.actionLog}"
/usr/bin/cp "$@"
if [ "\${FAKE_FAIL_PHASE:-}" = backup ] && [ ! -e "${fixture.root}/backup-failed" ]; then
  : > "${fixture.root}/backup-failed"
  exit 70
fi
`);
  executable(join(bin, "runuser"), `#!/usr/bin/env bash
set -euo pipefail
echo "runuser:$*" >> "${fixture.actionLog}"
if [ "\${1:-}" = --user ]; then shift 2; fi
if [ "\${1:-}" = -- ]; then shift; fi
phase=""
for arg in "$@"; do case "$arg" in inspect|checkpoint|prune|compact|backup|migrate|validate) phase="$arg";; esac; done
cmd=("$@")
if [[ "\${cmd[1]:-}" == */tsx/dist/cli.mjs && "\${cmd[2]:-}" == */scripts/rollout-db.ts ]]; then
  cmd=("\${cmd[0]}" "${fixture.root}/rollout-db-bundled.mjs" "\${cmd[@]:3}")
fi
# The rollout fixture uses a legacy database shape. Exercise its pre-stop
# integration contract independently of the existing real SQLite fence tests.
if [[ "\${cmd[1]:-}" == */tsx/dist/cli.mjs && "\${cmd[2]:-}" == */scripts/idle-maintenance.ts ]]; then
  action="\${cmd[3]:-}"
  if [[ "$action" == acquire && "\${FAKE_IDLE_UPGRADE_DEFER_ONCE:-}" == 1 && ! -e "\${AGENT_BRIDGE_ROLLOUT_TEST_ROOT}/fake-idle-deferred" ]]; then
    touch -- "\${AGENT_BRIDGE_ROLLOUT_TEST_ROOT}/fake-idle-deferred"
    echo '{"state":"deferred_busy","reason":"outward_reservation"}'
    exit 75
  fi
  if [[ "$action" == acquire && "\${FAKE_IDLE_UPGRADE_RECEIPT:-}" != "" ]]; then
    printf '%s\\n' "$FAKE_IDLE_UPGRADE_RECEIPT"
    exit "$FAKE_IDLE_UPGRADE_EXIT"
  fi
  if [[ "$action" == acquire && "\${FAKE_IDLE_UPGRADE_STATE:-}" == deferred_busy ]]; then
    if [[ -n "\${FAKE_IDLE_UPGRADE_REASON:-}" ]]; then
      printf '{"state":"deferred_busy","reason":"%s"}\\n' "$FAKE_IDLE_UPGRADE_REASON"
    else
      echo '{"state":"deferred_busy"}'
    fi
    if [[ -n "\${FAKE_TAMPER_SENTINEL_DELETE:-}" ]]; then
      rm -f -- "\${FAKE_TAMPER_SENTINEL_DELETE}"
    fi
    exit "\${FAKE_IDLE_UPGRADE_EXIT:-75}"
  fi
  if [[ "$action" == acquire && "\${FAKE_IDLE_UPGRADE_STATE:-}" == unknown ]]; then
    echo '{"state":"unknown"}'
    exit 2
  fi
  if [[ "$action" == status && "\${cmd[4]:-}" == --owner-identity ]]; then
    [[ "\${FAKE_IDLE_OWNER_IDENTITY_FAIL:-}" != 1 ]] || exit 2
    if [[ "\${FAKE_IDLE_OWNER_IDENTITY_FAIL:-}" == second ]]; then
      [[ ! -e "\${AGENT_BRIDGE_ROLLOUT_TEST_ROOT}/fake-idle-owner-read" ]] || exit 2
      touch -- "\${AGENT_BRIDGE_ROLLOUT_TEST_ROOT}/fake-idle-owner-read"
    fi
    owner_pid="$(cat -- "\${AGENT_BRIDGE_ROLLOUT_TEST_ROOT}/fake-idle-owner-pid")"
    node -e 'const [pid,...a]=process.argv.slice(1);const owner={bootId:"11111111-2222-4333-8444-555555555555",pid:Number(pid),startTicks:"424242"};console.log(JSON.stringify({roles:a.flatMap((v,i)=>v==="--db"?[{dbPath:a[i+1],fenced:true,owner}]:[])}));' -- "$owner_pid" "\${cmd[@]:5}"
    exit 0
  fi
  if [[ "$action" == acquire ]]; then
    for (( index=4; index<\${#cmd[@]}; index++ )); do
      if [[ "\${cmd[$index]}" == --owner-pid ]]; then printf '%s\\n' "\${cmd[$((index + 1))]}" > "\${AGENT_BRIDGE_ROLLOUT_TEST_ROOT}/fake-idle-owner-pid"; fi
    done
    if [[ -n "\${FAKE_PLANT_OWNER_RECORD_SYMLINK:-}" ]]; then
      ln -s -- "\${FAKE_PLANT_OWNER_RECORD_SYMLINK}" "$(cat -- "\${AGENT_BRIDGE_ROLLOUT_TEST_ROOT}/logs/latest")/idle-fence-owner.json"
    fi
    node -e 'const a=process.argv.slice(1);const paths=a.flatMap((v,i)=>v==="--db"?[a[i+1]]:[]);const token="00000000-0000-4000-8000-000000000001";console.log(JSON.stringify({state:"admitted",roles:paths.map(dbPath=>({dbPath,fence:{token}}))}));' -- "\${cmd[@]:4}"
    exit 0
  fi
  if [[ "$action" == release ]]; then
    if (( \${#cmd[@]} == 4 )); then
      echo 'Usage: idle-maintenance ...' >&2
      exit 2
    fi
    if [[ -n "\${FAKE_IDLE_FENCE_RELEASE_REASON:-}" ]]; then
      echo "idle_fence_release_failed reason=\${FAKE_IDLE_FENCE_RELEASE_REASON} role=1" >&2
      printf '{"released":false,"reasons":["%s"]}\\n' "\${FAKE_IDLE_FENCE_RELEASE_REASON}"
      exit 2
    fi
    if [[ "\${FAKE_IDLE_FENCE_RELEASE_FAIL:-}" == 1 ]]; then
      echo '{"released":false}'
      exit 2
    fi
    echo '{"released":true}'
    exit 0
  fi
  exit 2
fi
if [ -n "\${FAKE_FAIL_PHASE:-}" ] && [ "\${FAKE_FAIL_PHASE:-}" = "$phase" ]; then
  "\${cmd[@]}"
  if [ -n "\${FAKE_CORRUPT_DB:-}" ]; then fenced=0; [ "$(stat -c %a "$FAKE_CORRUPT_DB")" = 0 ] && fenced=1; [ "$fenced" = 1 ] && chmod 600 "$FAKE_CORRUPT_DB"; printf 'corrupt' > "$FAKE_CORRUPT_DB"; [ "$fenced" = 1 ] && chmod 0 "$FAKE_CORRUPT_DB"; fi
  exit 70
fi
exec "\${cmd[@]}"
`);
  executable(join(bin, "journalctl"), `#!/usr/bin/env bash
set -euo pipefail
echo "journalctl:$*" >> "${fixture.actionLog}"
if [ -n "\${FAKE_TAMPER_SENTINEL_REPLACE:-}" ]; then
  # mv a freshly created, genuinely distinct-inode decoy file over the
  # sentinel path — rm-then-recreate at the same path risks the filesystem
  # reusing the just-freed inode number, which would defeat the point of
  # this test (proving an identity mismatch is detected).
  decoy="\$(mktemp)"
  printf 'tampered\\n' > "\$decoy"
  chmod 0600 "\$decoy"
  mv -f -- "\$decoy" "\${FAKE_TAMPER_SENTINEL_REPLACE}"
fi
if [ -n "\${FAKE_TAMPER_SENTINEL_DELETE:-}" ]; then
  rm -f -- "\${FAKE_TAMPER_SENTINEL_DELETE}"
fi
if [ "\${FAKE_FAIL_PHASE:-}" = smoke ]; then echo 'simulated startup error'; fi
if [ "\${FAKE_RECOVERY_JOURNAL_ERROR:-}" = 1 ] && [ -e "${fixture.root}/recovery-started" ]; then
  since=""
  previous=""
  for arg in "$@"; do
    if [ "$previous" = --since ]; then since="$arg"; fi
    previous="$arg"
  done
  recovery_started="$(cat "${fixture.root}/recovery-started-at")"
  if [ -n "$since" ] && [ "$(/usr/bin/date -u -d "$since" +%s)" -le "$(/usr/bin/date -u -d "$recovery_started" +%s)" ]; then
    echo 'simulated recovery startup error'
  fi
fi
if [ "\${FAKE_NO_JOURNAL_ENTRIES:-}" = 1 ]; then echo '-- No entries --'; fi
`);
}

interface SharedTemplate {
  templateDir: string;
  bundledRolloutDb: string;
  expectedCommit: string;
  previousCommit: string;
}

let sharedTemplate: SharedTemplate | null = null;

function getSharedTemplate(): SharedTemplate {
  if (sharedTemplate) return sharedTemplate;
  const templateRoot = mkdtempSync(join(tmpdir(), "agent-bridge-fixture-template-"));
  const project = join(templateRoot, "project");
  mkdirSync(join(project, "scripts"), { recursive: true });
  mkdirSync(join(project, "systemd"), { recursive: true });
  symlinkSync(sourceDir, join(project, "src"));
  symlinkSync(nodeModules, join(project, "node_modules"));
  if (existsSync(migrationScript)) copyFileSync(migrationScript, join(project, "scripts", "rollout-db.ts"));
  if (existsSync(migrationImplScript)) copyFileSync(migrationImplScript, join(project, "scripts", "rollout-db-impl.ts"));
  copyFileSync(fileURLToPath(new URL("../../scripts/idle-maintenance.ts", import.meta.url)), join(project, "scripts", "idle-maintenance.ts"));
  copyFileSync(cleanupScript, join(project, "scripts", "reap-tmp-artifacts.sh"));
  copyFileSync(sentinelClearPath, join(project, "scripts", "rollout-sentinel-clear.sh"));
  copyFileSync(cleanupServiceTemplate, join(project, "systemd", "agent-bridge-tmp-cleanup.service"));
  copyFileSync(cleanupTimerTemplate, join(project, "systemd", "agent-bridge-tmp-cleanup.timer"));
  if (existsSync(authorizationScript)) copyFileSync(authorizationScript, join(project, "scripts", "rollout-authorization.py"));
  if (existsSync(acceptanceScript)) copyFileSync(acceptanceScript, join(project, "scripts", "rollout-acceptance.py"));
  if (existsSync(tsconfigFile)) copyFileSync(tsconfigFile, join(project, "tsconfig.json"));
  writeFileSync(join(project, "package.json"), JSON.stringify({ type: "module" }) + "\n");
  writeFileSync(join(project, "README.md"), "rollout fixture\n");
  execFileSync("git", ["init", "-q", project]);
  execFileSync("git", ["-C", project, "config", "user.email", "rollout@example.invalid"]);
  execFileSync("git", ["-C", project, "config", "user.name", "Rollout Test"]);
  execFileSync("git", ["-C", project, "add", "."]);
  execFileSync("git", ["-C", project, "commit", "-qm", "fixture (previous release)"]);
  execFileSync("git", ["-C", project, "branch", "-M", "main"]);
  const previousCommit = execFileSync("git", ["-C", project, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  writeFileSync(join(project, "RELEASE_MARKER"), "target release\n");
  execFileSync("git", ["-C", project, "add", "RELEASE_MARKER"]);
  execFileSync("git", ["-C", project, "commit", "-qm", "fixture (target release)"]);
  const expectedCommit = execFileSync("git", ["-C", project, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  symlinkSync(nodeModules, join(templateRoot, "node_modules"));
  const bundledRolloutDb = join(templateRoot, "rollout-db-bundled.mjs");
  execFileSync("./node_modules/.bin/esbuild", [
    join(project, "scripts", "rollout-db.ts"),
    "--bundle",
    "--platform=node",
    "--format=esm",
    "--packages=external",
    `--outfile=${bundledRolloutDb}`,
  ]);

  sharedTemplate = { templateDir: project, bundledRolloutDb, expectedCommit, previousCommit };
  sharedTemplateCleanups.push(() => {
    execFileSync("chmod", ["-R", "u+w", templateRoot], { stdio: "ignore" });
    rmSync(templateRoot, { recursive: true, force: true });
  });
  return sharedTemplate;
}

let emptyLegacyDbTemplate: string | null = null;

function getEmptyLegacyDbTemplate(): string {
  if (emptyLegacyDbTemplate) return emptyLegacyDbTemplate;
  const dir = mkdtempSync(join(tmpdir(), "agent-bridge-legacy-db-template-"));
  const templatePath = join(dir, "empty-legacy.sqlite");
  createLegacyDb(templatePath, 0);
  emptyLegacyDbTemplate = templatePath;
  sharedTemplateCleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return emptyLegacyDbTemplate;
}

// Vitest fork workers exit without emitting process "exit", so the shared
// templates are removed when the importing test file finishes instead.
const sharedTemplateCleanups: Array<() => void> = [];
afterAll(() => {
  for (const cleanup of sharedTemplateCleanups.splice(0)) {
    try { cleanup(); } catch {}
  }
  sharedTemplate = null;
  emptyLegacyDbTemplate = null;
});

export function createFixture(options: { pending?: number; unknownSchema?: boolean; missingDb?: boolean; initiallyStopped?: boolean } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "agent-bridge-rollout-"));
  roots.push(root);
  const project = join(root, "project");
  const dbDir = join(root, "databases");
  const backupDir = join(root, "backups");
  const logDir = join(root, "logs");
  const actionLog = join(root, "actions.log");
  const stateFile = join(root, "active-units");
  const lockFile = join(root, "run", "lock", "agent-bridge-rollout.lock");
  const configFile = join(root, "etc", "agent-bridge", "rollout.conf");
  const envDir = join(root, "etc", "default");
  const systemdDir = join(root, "etc", "systemd", "system");
  const cgroupRoot = join(root, "sys", "fs", "cgroup");
  mkdirSync(dbDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(root, "etc", "agent-bridge"), { recursive: true });
  mkdirSync(envDir, { recursive: true });
  mkdirSync(systemdDir, { recursive: true });
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  for (const unit of units) {
    const cgroup = join(cgroupRoot, "agent-bridge-test", unit);
    mkdirSync(cgroup, { recursive: true });
    writeFileSync(join(cgroup, "cgroup.procs"), "");
  }

  const template = getSharedTemplate();
  execFileSync("cp", ["-a", `${template.templateDir}/.`, project]);
  const expectedCommit = template.expectedCommit;
  const previousCommit = template.previousCommit;
  symlinkSync(nodeModules, join(root, "node_modules"));
  symlinkSync(template.bundledRolloutDb, join(root, "rollout-db-bundled.mjs"));

  const dbPaths = Array.from({ length: 4 }, (_, index) => join(dbDir, `bridge-${index}.sqlite`));
  const emptyTemplate = getEmptyLegacyDbTemplate();
  for (const [index, path] of dbPaths.entries()) {
    if (options.unknownSchema && index === 0) {
      mkdirSync(dirname(path), { recursive: true });
      const db = new Database(path); db.exec("CREATE TABLE unknown_schema(value TEXT)"); db.close();
    } else if (!(options.missingDb && index === 0)) {
      const pending = index === 0 ? (options.pending ?? 0) : 0;
      if (pending === 0) {
        copyFileSync(emptyTemplate, path);
      } else {
        createLegacyDb(path, pending);
      }
    }
  }

  writeFileSync(join(envDir, "agent-bridge-shared"), `DB_PATH=${dbPaths[0]}\n`, { mode: 0o600 });
  writeFileSync(join(envDir, "agent-bridge-release"), "# fixture release environment\n", { mode: 0o600 });
  for (const unit of units) {
    const name = unit.replace(/\.service$/, "");
    let content = "";
    if (unit === "agent-bridge-discord-interactive.service") content = `DB_PATH=${dbPaths[1]}\n`;
    if (unit === "agent-bridge-health.service") content = `HEALTH_DB_PATH=${dbPaths[2]}\n`;
    if (unit === "agent-bridge-interactive.service" || unit === "agent-bridge-outward-capacity.service") content = `DB_PATH=${dbPaths[3]}\n`;
    writeFileSync(join(envDir, name), content, { mode: 0o600 });
  }

  writeFileSync(configFile, [
    `project_dir=${project}`,
    "runtime_user=rollout-test",
    "environment=production-content-crawler",
    `node_bin=${process.execPath}`,
    `backup_dir=${backupDir}`,
    `log_dir=${logDir}`,
    ...units.map((unit) => `unit=${unit}`),
    ...dbPaths.map((path) => `database=${path}`),
    "",
  ].join("\n"), { mode: 0o600 });
  writeFileSync(stateFile, options.initiallyStopped ? "" : `${units.join("\n")}\n`);
  writeFileSync(actionLog, "");
  writeFileSync(join(root, "health-service-enabled"), "");
  const fixture = { root, project, expectedCommit, previousCommit, dbPaths, actionLog, stateFile, backupDir, logDir, lockFile, configFile, envDir, cgroupRoot };
  writeFakeCommands(fixture);
  return fixture;
}

export function runRollout(fixture: Fixture, failPhase?: string, containmentMode?: string, extraEnv: Record<string, string> = {}) {
  return spawnSync("bash", [helperPath, "--expected-commit", fixture.expectedCommit], {
    encoding: "utf8",
    env: {
      ...process.env,
      AGENT_BRIDGE_ROLLOUT_TEST_ROOT: fixture.root,
      ...(failPhase ? { FAKE_FAIL_PHASE: failPhase } : {}),
      ...(containmentMode ? { FAKE_CONTAINMENT_MODE: containmentMode } : {}),
      FAKE_CORRUPT_DB: fixture.dbPaths[0],
      ...extraEnv,
    },
  });
}

export function useMinimalInventory(fixture: Fixture): Fixture {
  const selectedUnit = units[0];
  rewriteConfig(fixture, (lines) => [
    ...lines.filter((line) => !line.startsWith("unit=") && !line.startsWith("database=")),
    `unit=${selectedUnit}`,
    `database=${fixture.dbPaths[0]}`,
  ]);
  writeFileSync(fixture.stateFile, `${selectedUnit}\n`);
  return fixture;
}

export function actions(fixture: Fixture): string {
  return readFileSync(fixture.actionLog, "utf8");
}

export async function waitForAction(fixture: Fixture, pattern: RegExp, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pattern.test(actions(fixture))) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${pattern}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// `systemctl --user` is one real, shared, stateful daemon per OS user —
// unlike every other fixture in this suite, tests that drive it for real
// are not mutually isolated just because each uses its own temp root.
// Concurrent real-systemd tests (across files, under vitest's default
// file-level parallelism) can race the same systemd job queue and cause
// genuine, non-deterministic failures (job cancellation, services not
// reaching "active" in time) that have nothing to do with the script
// under test. This is a real mutual-exclusion lock, not a documented
// "don't run these in parallel" convention — every real-systemd test
// must acquire it before touching systemd --user and release it after.
//
// Kernel-held (real `flock`), not an exclusive-create sentinel file: a
// crashed test runner's own process death releases the flock for free.
// An exclusive-create file would instead be left behind indefinitely,
// blocking every future run until someone notices and removes it by
// hand. The lock file itself (the inode flock operates on) is never
// deleted — only ever the process holding it is killed to release.
const REAL_SYSTEMD_LOCK_PATH = join(tmpdir(), "agent-bridge-real-systemd-uat.flock");

export async function acquireRealSystemdLock(timeoutMs = 60_000): Promise<() => void> {
  const holder = spawn("bash", [
    "-c",
    `exec 9>"${REAL_SYSTEMD_LOCK_PATH}"; flock --exclusive 9; echo LOCKED; exec sleep infinity`,
  ], { stdio: ["ignore", "pipe", "ignore"] });

  let locked = false;
  let output = "";
  holder.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    if (output.includes("LOCKED")) locked = true;
  });

  const deadline = Date.now() + timeoutMs;
  while (!locked) {
    if (Date.now() >= deadline) {
      holder.kill("SIGKILL");
      throw new Error("timed out waiting for the real-systemd UAT lock");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return () => {
    holder.kill("SIGKILL");
  };
}

/**
 * Per-fixture unique suffix (Phase 4C.5, issue #135), deterministic from
 * the fixture's own unique temp root so every call site (the fake
 * systemctl shim, unit-file setup, teardown, assertions) derives the same
 * mapping independently without threading extra state through every
 * function signature.
 */
function uatRunId(fixture: Fixture): string {
  return createHash("sha1").update(fixture.root).digest("hex").slice(0, 12);
}

/**
 * The real, unique systemd unit name a production unit name maps to for
 * this fixture's real-systemd UAT run. `rollout-agent-bridge.sh`'s
 * compiled ALLOWED_UNITS allowlist requires the *config* to list the
 * exact production names — that allowlist is exactly what's under test
 * and must never be loosened — so the remapping happens one layer below,
 * inside the fake systemctl shim that translates each unit-name argument
 * before ever touching the real systemd --user session. Real systemd
 * therefore never manages anything named after a real Agent Bridge
 * service, regardless of what the script itself believes it's operating
 * on.
 */
export function uniqueUnitName(fixture: Fixture, productionUnit: string): string {
  return productionUnit.replace(/\.service$/, `-uat-${uatRunId(fixture)}.service`);
}

/**
 * Reseeds all configured databases from the fixed, pre-versioned
 * PR #147 role fixtures (shared/discord/health/interactive, in the
 * same order as fixture.dbPaths — see the DB_PATH wiring above), instead
 * of the generic minimal shape createFixture() uses by default. Layers a
 * legacy-shaped pending_messages table on top of the untouched upstream
 * fixture: rollout-db.ts's own inspectDatabase() REQUIRE_TABLES check
 * demands pending_messages exist even pre-migration (a stricter
 * precondition than openDb()'s own CREATE TABLE IF NOT EXISTS repair
 * path), so without this the real rollout's preflight `inspect` step
 * would reject the fixture before migration ever ran.
 */
export function seedRoleFixtures(fixture: Fixture): void {
  fixture.dbPaths.forEach((path, index) => {
    const role = ROLE_FIXTURES[index];
    if (!role) throw new Error(`no PR #147 role fixture for database index ${index}`);
    rmSync(path, { force: true });
    rmSync(`${path}-wal`, { force: true });
    rmSync(`${path}-shm`, { force: true });
    createLegacyFixture(path);
    const db = new Database(path);
    db.exec(`
      CREATE TABLE pending_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_key TEXT NOT NULL,
        prompt TEXT NOT NULL,
        chat_id INTEGER NOT NULL,
        thread_id INTEGER,
        chat_type TEXT NOT NULL DEFAULT 'private',
        user_id INTEGER,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
    `);
    db.close();
  });
}

export function prepareImmutableRelease(fixture: Fixture, activeCommit = fixture.expectedCommit): { currentPointer: string; releaseDir: string } {
  const releaseRoot = join(fixture.root, "releases");
  const releaseDir = join(releaseRoot, fixture.expectedCommit);
  mkdirSync(releaseRoot, { recursive: true, mode: 0o755 });
  const cleanupManifestPaths = [
    "scripts/reap-tmp-artifacts.sh",
    "systemd/agent-bridge-tmp-cleanup.service",
    "systemd/agent-bridge-tmp-cleanup.timer",
  ];
  for (const commit of new Set([fixture.previousCommit, fixture.expectedCommit])) {
    const directory = join(releaseRoot, commit);
    mkdirSync(directory, { recursive: true, mode: 0o755 });
    // One cp process per release, not one per file, preserving -a semantics.
    // Exclude .git exactly as before; every test still receives its own copy.
    const entries = readdirSync(fixture.project).filter((entry) => entry !== ".git");
    if (entries.length > 0) {
      execFileSync("cp", ["-a", ...entries.map((entry) => join(fixture.project, entry)), directory]);
    }
    // The instrumented installed helper represents this exact fixture release.
    copyFileSync(join(fixture.root, "bin", "rollout-restore"), join(directory, "scripts", "rollout-restore.py"));
    writeFileSync(join(directory, "manifest.json"), JSON.stringify({
      schema_version: 1,
      commit,
      files: cleanupManifestPaths.map((path) => ({ path, sha256: sha256(join(directory, path)) })),
    }));
    execFileSync("chmod", ["-R", "a-w", directory]);
  }
  const currentPointer = join(releaseRoot, "current");
  symlinkSync(activeCommit, currentPointer);
  rewriteConfig(fixture, (lines) => [
    ...lines.filter((line) => !line.startsWith("project_dir=")),
    `release_root=${releaseRoot}`,
    `current_pointer=${currentPointer}`,
    `activation_helper_sha256=${sha256(join(fixture.root, "bin", "release-activate"))}`,
    `release_stage_sha256=${sha256(join(fixture.root, "bin", "release-stage"))}`,
    `rollout_restore_sha256=${sha256(join(fixture.root, "bin", "rollout-restore"))}`,
  ]);
  writeFileSync(join(fixture.envDir, "agent-bridge-shared"), `DB_PATH=${fixture.dbPaths[0]}\n`, { mode: 0o600 });
  writeFileSync(join(fixture.envDir, "agent-bridge-release"), `BRIDGE_CURRENT_RELEASE_DIR=${currentPointer}\n`, { mode: 0o600 });
  writeFileSync(join(releaseRoot, `.${fixture.expectedCommit}.staging-provenance.json`), JSON.stringify({
    schema_version: 1,
    commit: fixture.expectedCommit,
    archive_sha256: "b".repeat(64),
    release_stage_sha256: sha256(join(fixture.root, "bin", "release-stage")),
  }) + "\n", { mode: 0o444 });
  chmodSync(join(releaseRoot, `.${fixture.expectedCommit}.staging-provenance.json`), 0o444);
  return { currentPointer, releaseDir };
}

export function writeAuthorization(fixture: Fixture, overrides: Record<string, unknown> = {}): string {
  const path = join(fixture.root, "approval.json");
  const evidencePath = join(fixture.root, "qualification-evidence.json");
  writeFileSync(evidencePath, '{"qualification":"offline-pass","commit":"' + fixture.expectedCommit + '"}\n', { mode: 0o600 });
  writeFileSync(path, JSON.stringify({
    principal: "operator@example.invalid",
    reference: "issue-183-deployment-qualification",
    approved_target_commit: fixture.expectedCommit,
    approved_at: "2026-07-26T12:00:00Z",
    expires_at: "2099-07-26T12:00:00Z",
    scope: "issue-183-production-activation",
    approved_artifact_sha256: "b".repeat(64),
    approved_evidence_sha256: sha256(evidencePath),
    approved_environment: "production-content-crawler",
    approved_rollout_helper_sha256: sha256(helperPath),
    approved_rollout_config_sha256: sha256(fixture.configFile),
    approved_activation_helper_sha256: sha256(join(fixture.root, "bin", "release-activate")),
    approved_authorization_validator_sha256: sha256(join(fixture.root, "bin", "rollout-authorization-trusted")),
    approved_acceptance_validator_sha256: sha256(join(fixture.root, "bin", "rollout-acceptance-trusted")),
    approved_release_stage_sha256: sha256(join(fixture.root, "bin", "release-stage")),
    approved_rollout_restore_sha256: sha256(join(fixture.root, "bin", "rollout-restore")),
    ...overrides,
  }) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

export function retireHealthInventory(fixture: Fixture): void {
  rewriteConfig(fixture, (lines) => lines.filter((line) =>
    line !== "unit=agent-bridge-health.service" && line !== `database=${fixture.dbPaths[2]}`));
}

export function useLegacyBotInventory(fixture: Fixture): void {
  const unit = "agent-bridge-bot.service";
  writeFileSync(join(fixture.envDir, "agent-bridge-bot"), `DB_PATH=${fixture.dbPaths[3]}\n`, { mode: 0o600 });
  rewriteConfig(fixture, (lines) => [
    ...lines.filter((line) => !line.startsWith("unit=") && !line.startsWith("database=")),
    `unit=${unit}`,
    `database=${fixture.dbPaths[3]}`,
  ]);
  writeFileSync(fixture.stateFile, `${unit}\n`);
  const dropInDir = join(fixture.root, "systemd", `${unit}.d`);
  mkdirSync(dropInDir, { recursive: true });
  writeFileSync(join(dropInDir, "provider-api-keys.conf"), "[Service]\n", { mode: 0o600 });
}

export function installCanonicalHealthUnit(fixture: Fixture, content = [
  "User=rollout-test",
  "ExecStart=/usr/bin/node --import tsx src/index-health.ts",
  "",
].join("\n")): string {
  const unitPath = join(fixture.root, "systemd", "agent-bridge-health.service");
  mkdirSync(dirname(unitPath), { recursive: true });
  writeFileSync(unitPath, content);
  return unitPath;
}

export function stageSuccessorRelease(fixture: Fixture, currentPointer: string): void {
  execFileSync("git", ["-C", fixture.project, "config", "user.email", "rollout-test@example.invalid"]);
  execFileSync("git", ["-C", fixture.project, "config", "user.name", "Rollout Test"]);
  execFileSync("git", ["-C", fixture.project, "commit", "--allow-empty", "-m", "successor release"], { stdio: "ignore" });
  const secondCommit = execFileSync("git", ["-C", fixture.project, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const releaseRoot = dirname(currentPointer);
  const secondRelease = join(releaseRoot, secondCommit);
  execFileSync("cp", ["-a", join(releaseRoot, fixture.expectedCommit), secondRelease]);
  execFileSync("chmod", ["-R", "u+w", secondRelease]);
  const manifestPath = join(secondRelease, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.commit = secondCommit;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  execFileSync("chmod", ["-R", "a-w", secondRelease]);
  writeFileSync(join(releaseRoot, `.${secondCommit}.staging-provenance.json`), JSON.stringify({
    schema_version: 1,
    commit: secondCommit,
    archive_sha256: "b".repeat(64),
    release_stage_sha256: sha256(join(fixture.root, "bin", "release-stage")),
  }) + "\n", { mode: 0o444 });
  fixture.expectedCommit = secondCommit;
}

export function runAuthorizedRollout(fixture: Fixture, authorizationFile: string, overrides: Record<string, string> = {}) {
  return spawnSync("bash", [helperPath,
    "--expected-commit", fixture.expectedCommit,
    "--artifact-sha256", overrides.artifact ?? "b".repeat(64),
    "--evidence-sha256", overrides.evidence ?? sha256(join(fixture.root, "qualification-evidence.json")),
    "--environment", overrides.environment ?? "production-content-crawler",
    "--evidence-file", join(fixture.root, "qualification-evidence.json"),
    "--authorization-file", authorizationFile,
  ], {
    encoding: "utf8",
    env: { ...process.env, AGENT_BRIDGE_ROLLOUT_TEST_ROOT: fixture.root, FAKE_CORRUPT_DB: fixture.dbPaths[0] },
  });
}
