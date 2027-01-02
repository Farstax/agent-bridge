import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readlinkSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseEnv } from "node:util";
import { nativeActorIds } from "../src/interactiveEnv.js";
import {
  actions,
  cleanupRoots,
  createFixture,
  helperPath,
  prepareImmutableRelease,
  rewriteConfig,
  runRollout,
  sha256,
  units,
  useMinimalInventory,
  useLegacyBotInventory,
} from "./support/rolloutFixture";

afterEach(cleanupRoots);

describe("guarded rollout helper", { timeout: 30_000 }, () => {
  it.each(["valid", "rollback", "tampered", "wrong database", "managed readback", "standalone readback", "source rollout", "missing receipt", "malformed receipt", "non-private receipt", "native receipt", "native fragment", "native loaded", "native active without fragment", "socket enabled", "socket disabled", "socket rollback", "socket prebackup", "socket unverified", "socket partial", "socket incompatible", "socket regressed-owner", "socket reopen-failed", "http enabled", "http disabled", "http rollback", "http prebackup", "http unverified", "http incompatible", "http regressed-owner", "http session-regressed-owner", "http session-regressed-disabled", "http first-transition rollback", "http first-transition prebackup", "native http enabled", "native http rollback", "native http prebackup", "native http regressed-owner", "native http changed-template"])("checks standalone outward worker ownership (%s)", (kind) => {
    const firstTransition = kind.startsWith("http first-transition ");
    if (firstTransition) kind=kind.replace("first-transition ","");
    const native = kind.startsWith("native http ");
    if (native) kind = kind.replace("native ", "");
    const http = kind.startsWith("http ");
    if (http) kind = kind.replace("http ", "socket ");
    const fixture = createFixture();
    const worker = "agent-bridge-outward-capacity.service";
    const database = join(fixture.root, "databases", "interactive", "bridge.sqlite");
    mkdirSync(dirname(database), { recursive: true });
    copyFileSync(fixture.dbPaths[3], database);
    const selectedDatabase = kind === "wrong database" ? fixture.dbPaths[3] : database;
    const template = readFileSync(join(process.cwd(), "systemd", worker), "utf8");
    writeFileSync(join(fixture.project, "systemd", worker), template);
    const fragment = join(fixture.root, "systemd", worker);
    mkdirSync(dirname(fragment), { recursive: true });
    writeFileSync(fragment, template.replaceAll("BRIDGE_USER", "rollout-test") + (kind === "tampered" ? "\n# changed\n" : ""));
    const nativeUnits = native ? ["agent-bridge-interactive.service", "agent-bridge-discord-interactive.service"] : [];
    const selected = native ? [nativeUnits[0], worker, nativeUnits[1]] : [worker];
    for (const name of nativeUnits) {
      const content = readFileSync(join(process.cwd(),"systemd",name),"utf8");
      writeFileSync(join(fixture.project,"systemd",name),content);
      writeFileSync(join(dirname(fragment),name),content.replaceAll("BRIDGE_USER","rollout-test"));
      writeFileSync(join(fixture.envDir,name.replace(/\.service$/,"")), "DB_PATH="+database+"\n",{mode:0o600});
    }
    const socket = "agent-bridge-desk-acp.socket";
    const socketTemplate = "agent-bridge-desk-acp@.service";
    const httpUnit = "agent-bridge-desk.service";
    if (kind.startsWith("socket ")) {
      for (const name of ["rollout-agent-bridge.sh", "agent-bridge-deploy.py"])
        copyFileSync(join(process.cwd(), "scripts", name), join(fixture.project, "scripts", name));
      for (const name of [socket, socketTemplate, ...(http ? [httpUnit] : [])]) {
        const content = readFileSync(join(process.cwd(), "systemd", name), "utf8");
        writeFileSync(join(fixture.project, "systemd", name), content);
        if (kind !== "socket partial" || name === socket) writeFileSync(join(dirname(fragment), name), content.replaceAll("BRIDGE_USER", "rollout-test"));
      }
      if (http) {
        writeFileSync(join(fixture.envDir, "agent-bridge-desk"), "BRIDGE_DESK_ENABLED=1\n", { mode:0o600 });
        for (const name of ["dist/desk/localAuthCli.js","dist/desk/localHost.js","desk/dist/index.html","desk/dist/THIRD-PARTY-NOTICES.txt"]) {
          mkdirSync(dirname(join(fixture.project,name)),{recursive:true});
          writeFileSync(join(fixture.project,name),"fixture");
        }
        mkdirSync(join(fixture.cgroupRoot,"system.slice"),{recursive:true});
      }
    }
    const immutable = kind === "source rollout" ? undefined : prepareImmutableRelease(fixture, fixture.previousCommit);
    if (firstTransition) {
      // Exact prior format has no remembered-session marker; target does.
      for (const name of ["rollout-agent-bridge.sh","agent-bridge-deploy.py"]) {
        const prior=join(dirname(immutable!.currentPointer),fixture.previousCommit,"scripts",name);
        chmodSync(prior,0o644);
        writeFileSync(prior,readFileSync(prior,"utf8").replace("# AGENT_BRIDGE_DESK_SESSIONS_API=1\n",""));
        chmodSync(prior,0o444);
      }
    }
    if (kind === "socket regressed-owner") {
      const target = join(immutable!.releaseDir, "scripts", "agent-bridge-deploy.py");
      chmodSync(target, 0o644);
      writeFileSync(target, readFileSync(target, "utf8").replace(native ? "# AGENT_BRIDGE_DESK_NATIVE_CONTAINMENT_API=1\n" : http ? "# AGENT_BRIDGE_DESK_HTTP_CONTAINMENT_API=1\n" : "# AGENT_BRIDGE_DESK_SOCKET_CONTAINMENT_API=1\n", ""));
      chmodSync(target, 0o444);
    }
    if (kind.startsWith("socket session-regressed")) {
      const target = join(immutable!.releaseDir, "scripts", "agent-bridge-deploy.py");
      chmodSync(target, 0o644);
      writeFileSync(target, readFileSync(target, "utf8").replace("# AGENT_BRIDGE_DESK_SESSIONS_API=1\n", ""));
      chmodSync(target, 0o444);
    }
    // Actual guarded rollback backs up and restores exact SQLite paths,
    // never the sibling remembered-device state.
    const rememberedState = join(dirname(database), ".desk-auth", "sessions.json");
    if (http && !firstTransition && (kind === "socket rollback" || kind === "socket enabled")) {
      mkdirSync(dirname(rememberedState), {mode:0o700});
      writeFileSync(rememberedState,"durable-revocation-evidence",{mode:0o600});
    }
    if (kind === "socket changed-template") {
      const target = join(immutable!.releaseDir,"systemd",nativeUnits[1]);
      chmodSync(target,0o644);
      writeFileSync(target,readFileSync(target,"utf8")+"\n# incompatible native template\n");
      chmodSync(target,0o444);
    }
    if (kind === "socket incompatible") {
      const target = join(immutable!.releaseDir, "systemd", http ? httpUnit : socket);
      chmodSync(dirname(target), 0o755);
      rmSync(target);
      chmodSync(dirname(target), 0o555);
    }
    writeFileSync(join(fixture.envDir, worker.replace(/\.service$/, "")), `DB_PATH=${selectedDatabase}\n`, { mode: 0o600 });
    rewriteConfig(fixture, (lines) => [
      ...lines.filter((line) => !line.startsWith("unit=") && !line.startsWith("database=")),
      ...selected.map(name => `unit=${name}`),
      `database=${selectedDatabase}`,
    ]);
    writeFileSync(fixture.stateFile, selected.join("\n") + "\n");
    if (kind !== "missing receipt") {
      writeFileSync(join(fixture.root, "databases", "installation-result.json"), kind === "malformed receipt" ? "invalid-json" : JSON.stringify({
        schema_version: 1, status: "installed", runtime_user: "rollout-test",
        environment: "production-content-crawler", commit: fixture.previousCommit,
        archive_sha256: "a".repeat(64), units: kind === "native receipt" ? ["agent-bridge-interactive.service", worker] : selected,
        databases: [selectedDatabase],
      }), { mode: kind === "non-private receipt" ? 0o644 : 0o600 });
    }
    if (kind === "native fragment") writeFileSync(join(fixture.root, "systemd", "agent-bridge-interactive.service"), "stale native unit");
    if (kind === "native loaded" || kind === "native active without fragment") writeFileSync(fixture.stateFile, worker + "\nagent-bridge-interactive.service\n");
    if (kind === "managed readback" || kind === "standalone readback") {
      const { currentPointer, releaseDir } = immutable!;
      const standalone = kind === "standalone readback";
      if (standalone) {
        const shared = join(fixture.envDir, "agent-bridge-shared");
        writeFileSync(shared, readFileSync(shared, "utf8") + "BRIDGE_ROOT_DIR=/fixture-home\nNODE_BIN=/fixture-node\n");
      }
      const result = spawnSync("bash", ["-c", standalone
        ? 'set -Eeuo pipefail; source "$1"; shift; standalone_desk_inventory production-content-crawler /fixture-home /fixture-node "$@"'
        : 'set -Eeuo pipefail; source "$1"; shift; managed_rollout_inventory "$@"',
        "bash", helperPath, currentPointer, join(dirname(currentPointer), fixture.previousCommit), releaseDir,
        "rollout-test", join(fixture.logDir, "managed-readback"), "1", worker, selectedDatabase],
        { encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_ROLLOUT_TEST_ROOT: fixture.root,
          ...(standalone ? { FAKE_OUTWARD_ONLY_INVENTORY: "1" } : {}) } });
      if (standalone) {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.split("\0").slice(0, 4)).toEqual(["db", selectedDatabase, worker, "interactive"]);
      } else {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("outward worker must share the selected interactive database");
      }
      expect(actions(fixture)).not.toContain("systemctl:stop");
      return;
    }
    if (kind.startsWith("socket ")) {
      const manager = join(fixture.root, "bin/systemctl");
      const live = join(fixture.root, "socket-listening");
      const httpLive = join(fixture.root, "http-live");
      if (kind !== "socket disabled" && kind !== "socket session-regressed-disabled") { writeFileSync(live, ""); if (http) writeFileSync(httpLive,""); }
      renameSync(manager, manager + ".ordinary");
      writeFileSync(manager, `#!/usr/bin/bash
set -Eeuo pipefail
if [[ "$1" == list-units ]]; then
  "${manager}.ordinary" "$@"
  if [[ -e "${live}" ]]; then echo "${socket} loaded active listening fixture"; else echo "${socket} loaded inactive dead fixture"; fi
  if [[ "${http}" == true ]]; then
    if [[ -e "${httpLive}" ]]; then echo "${httpUnit} loaded active running fixture"; else echo "${httpUnit} loaded inactive dead fixture"; fi
  fi
  exit 0
elif [[ "${http}" == true && "$1" == cat && "${"$"}{2:-}" == "${socketTemplate}" ]]; then
  printf '# %s\n' "${dirname(fragment)}/${socketTemplate}"
  cat "${dirname(fragment)}/${socketTemplate}"
elif [[ "${http}" == true && "$1" == is-active && "${"$"}{3:-}" == "${httpUnit}" ]]; then
  [[ -e "${httpLive}" ]]
elif [[ "${http}" == true && "${"$"}{2:-}" == "${httpUnit}" ]]; then
  echo "systemctl:$*" >> "${fixture.actionLog}"
  case "$1" in
    stop) rm -f "${httpLive}" ;;
    show)
      case "$3" in
        --property=FragmentPath) echo "${dirname(fragment)}/${httpUnit}" ;;
        --property=DropInPaths|--property=ControlGroup) echo "" ;;
        --property=NeedDaemonReload) echo no ;;
        --property=UnitFileState) echo enabled ;;
        --property=ActiveState) [[ ! -e "${httpLive}" ]] && echo inactive || echo active ;;
        --property=SubState) [[ ! -e "${httpLive}" ]] && echo dead || echo running ;;
        --property=Result) echo success ;;
        --property=MainPID|--property=ControlPID|--property=ExecMainCode|--property=ExecMainStatus) echo 0 ;;
        *) exit 2 ;;
      esac ;;
    *) exit 2 ;;
  esac
elif [[ "${"$"}{2:-}" == "${socket}" ]]; then
  echo "systemctl:$*" >> "${fixture.actionLog}"
  case "$1" in
    stop) rm -f "${live}" ;;
    start)
      [[ ! -e "${fixture.logDir}/.rollout-in-progress" ]]
      [[ "$(readlink "${immutable!.currentPointer}")" == "${kind === "socket rollback" || kind === "socket prebackup" ? fixture.previousCommit : fixture.expectedCommit}" ]]
      grep -Fxq "${worker}" "${fixture.stateFile}"
      /usr/bin/python3 - "${database}" <<'PY'
import sqlite3,sys
db=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro",uri=True)
assert db.execute("SELECT 1 FROM settings WHERE key='agent-bridge:idle-maintenance:v1'").fetchone() is None
PY
      "${kind === "socket reopen-failed" ? "/usr/bin/false" : "/usr/bin/true"}"
      touch "${live}"
      if [[ "${http}" == true ]]; then touch "${httpLive}"; echo "http-wants-start" >> "${fixture.actionLog}"; fi ;;
    show)
      case "$3" in
        --property=FragmentPath) echo "${dirname(fragment)}/${socket}" ;;
        --property=DropInPaths) echo "" ;;
        --property=NeedDaemonReload) echo no ;;
        --property=UnitFileState) echo "${kind === "socket disabled" ? "disabled" : "enabled"}" ;;
        --property=ActiveState) [[ ! -e "${live}" ]] && echo inactive || echo active ;;
        --property=SubState) [[ ! -e "${live}" ]] && echo dead || echo listening ;;
        *) exit 2 ;;
      esac ;;
    *) exit 2 ;;
  esac
else
  exec "${manager}.ordinary" "$@"
fi
`, { mode: 0o755 });
    }
    const failure = kind === "rollback" || kind === "socket rollback" ? "cleanup-timer" :
      kind === "socket prebackup" ? "backup" : kind === "socket unverified" ? "stop" : undefined;
    const registration=join(fixture.envDir,"agent-bridge-desk");
    const registrationBefore=http?statSync(registration,{bigint:true}):undefined;
    const result = runRollout(fixture, failure, undefined, { FAKE_OUTWARD_ONLY_INVENTORY: kind === "native active without fragment" ? "removed-fragment" : "1" });
    if (http && registrationBefore) {
      const after=statSync(registration,{bigint:true});
      expect([after.dev,after.ino,after.ctimeNs]).toEqual([registrationBefore.dev,registrationBefore.ino,registrationBefore.ctimeNs]);
      if (firstTransition) expect(existsSync(rememberedState)).toBe(false);
      else if (kind==="socket enabled" || kind==="socket rollback") expect(readFileSync(rememberedState,"utf8")).toBe("durable-revocation-evidence");
    }
    if (kind.startsWith("socket ")) {
      const log = actions(fixture);
      const live = existsSync(join(fixture.root, "socket-listening"));
      const httpLive = existsSync(join(fixture.root,"http-live"));
      const sentinel = existsSync(join(fixture.logDir, ".rollout-in-progress"));
      if (kind === "socket partial" || kind === "socket incompatible" || kind === "socket regressed-owner" || kind === "socket changed-template" || kind.startsWith("socket session-regressed")) {
        expect(result.status).not.toBe(0);
        if (kind.startsWith("socket session-regressed")) expect(result.stderr).toContain("remembered-device compatibility floor");
        expect(log).not.toContain("systemctl:stop");
        expect(log).not.toContain("systemctl:start " + socket);
      } else if (kind === "socket unverified") {
        expect(result.status).not.toBe(0);
        expect(log).toContain("systemctl:stop " + socket);
        expect(log).not.toContain("systemctl:start " + socket);
        expect(live).toBe(false);
        if (http) expect(httpLive).toBe(false);
        expect(sentinel).toBe(true);
      } else {
        expect(log.indexOf("systemctl:stop " + socket)).toBeGreaterThanOrEqual(0);
        expect(log.indexOf("systemctl:stop " + socket)).toBeLessThan(log.indexOf("systemctl:stop " + selected[0]));
        if (http) {
          expect(log.indexOf("systemctl:stop " + httpUnit)).toBeGreaterThan(log.indexOf("systemctl:stop " + socket));
          expect(log.indexOf("systemctl:stop " + httpUnit)).toBeLessThan(log.indexOf("systemctl:stop " + selected[0]));
        }
        if (kind === "socket rollback" || kind === "socket prebackup") {
          expect(result.status).not.toBe(0);
          expect(result.stdout + result.stderr).toContain(kind === "socket rollback" ? "FAILED_RESTORED" : "PRE_BACKUP_RECOVERED");
          expect(readlinkSync(immutable!.currentPointer)).toBe(fixture.previousCommit);
        } else expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(sentinel).toBe(false);
        expect(live).toBe(kind === "socket enabled" || kind === "socket rollback" || kind === "socket prebackup");
        if (http) {
          expect(httpLive).toBe(live);
          expect(log.includes("http-wants-start")).toBe(live);
        }
        if (kind !== "socket disabled") expect(log).toContain("systemctl:start " + socket);
        else expect(log).not.toContain("systemctl:start " + socket);
        if (kind === "socket reopen-failed") expect(result.stdout + result.stderr).toContain("Desk socket unavailable");
      }
    } else if (kind === "rollback") {
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stdout + result.stderr).toContain("FAILED_RESTORED");
      expect(actions(fixture)).toContain(`systemctl:stop ${worker}`);
      expect(readFileSync(fixture.stateFile, "utf8"), result.stdout + result.stderr).toContain(worker);
      expect(readlinkSync(immutable!.currentPointer)).toBe(fixture.previousCommit);
    } else if (kind === "valid") {
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(actions(fixture)).toContain(`systemctl:stop ${worker}`);
      const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
      const evidence = JSON.parse(readFileSync(join(artifacts, "post-start-evidence.json"), "utf8"));
      expect(evidence.databases).toEqual([expect.objectContaining({
        path: database, role: "interactive", resolvingUnits: [worker],
      })]);
    } else {
      expect(result.status).not.toBe(0);
      expect(actions(fixture)).not.toContain("systemctl:stop");
    }
  }, 15_000);

  it.each(["canonical", "missing receipt", "wrong receipt", "unlisted adapter", "custom template", "separate DB", "missing worker"])("checks native + outward Desk eligibility (%s)", (kind) => {
    const fixture = createFixture();
    const worker = "agent-bridge-outward-capacity.service";
    const telegram = "agent-bridge-interactive.service";
    const discord = "agent-bridge-discord-interactive.service";
    const slack = "agent-bridge-slack-interactive.service";
    const selected = [telegram, worker, discord].filter(unit => kind !== "missing worker" || unit !== worker);
    const database = join(fixture.root, "databases", "interactive", "bridge.sqlite");
    mkdirSync(dirname(database), { recursive: true });
    copyFileSync(fixture.dbPaths[3], database);
    mkdirSync(join(fixture.root,"systemd"),{recursive:true});
    for (const unit of [...selected,...(kind === "unlisted adapter" ? [slack] : [])]) {
      const template = readFileSync(join(process.cwd(),"systemd",unit),"utf8");
      writeFileSync(join(fixture.project,"systemd",unit),template);
      writeFileSync(join(fixture.root,"systemd",unit),template.replaceAll("BRIDGE_USER","rollout-test") +
        (kind === "custom template" && unit === discord ? "\n# changed\n" : ""));
      writeFileSync(join(fixture.envDir,unit.replace(/\.service$/,"")), "DB_PATH=" +
        (kind === "separate DB" && unit === discord ? fixture.dbPaths[1] : database) + "\n",{mode:0o600});
    }
    const {currentPointer,releaseDir} = prepareImmutableRelease(fixture,fixture.previousCommit);
    const databases = [database,...(kind === "separate DB" ? [fixture.dbPaths[1]] : [])];
    const shared = join(fixture.envDir,"agent-bridge-shared");
    writeFileSync(shared,readFileSync(shared,"utf8")+"BRIDGE_ROOT_DIR=/fixture-home\nNODE_BIN=/fixture-node\n");
    writeFileSync(fixture.stateFile,selected.join("\n")+"\n");
    if (kind !== "missing receipt") writeFileSync(join(fixture.root,"databases","installation-result.json"),JSON.stringify({
      schema_version:1,status:"installed",runtime_user:"rollout-test",environment:"production-content-crawler",
      commit:fixture.previousCommit,archive_sha256:"a".repeat(64),
      units:kind === "wrong receipt" ? [worker] : selected,databases,
    }),{mode:0o600});
    const result = spawnSync("bash",["-c",
      'set -Eeuo pipefail; source "$1"; shift; standalone_desk_inventory production-content-crawler /fixture-home /fixture-node "$@"',
      "bash",helperPath,currentPointer,join(dirname(currentPointer),fixture.previousCommit),releaseDir,"rollout-test",
      join(fixture.logDir,"native-readback"),String(selected.length),...selected,...databases],{
      encoding:"utf8",env:{...process.env,AGENT_BRIDGE_ROLLOUT_TEST_ROOT:fixture.root,FAKE_OUTWARD_ONLY_INVENTORY:"1"}
    });
    if (kind === "canonical") {
      expect(result.status,result.stderr).toBe(0);
      expect(result.stdout.split("\0").filter(Boolean)).toEqual(selected.flatMap(unit => ["db",database,unit,"interactive"]));
    } else expect(result.status,result.stdout).not.toBe(0);
    expect(actions(fixture)).not.toContain("systemctl:stop");
  },15_000);

  it("can be sourced for trusted inventory readback without performing any rollout effect", () => {
    const fixture = createFixture();
    const result = spawnSync("bash", ["-c", String.raw`
set +e +u
umask 022
trap ':' EXIT
before_options="$-"; before_trap="$(trap -p EXIT)"
source "$1"
[[ "$-" == "$before_options" && "$(umask)" == 0022 && "$(trap -p EXIT)" == "$before_trap" ]] || exit 2
declare -F managed_rollout_inventory >/dev/null || exit 3
printf 'sourced only'
`, "bash", helperPath, "not-a-rollout"], { encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_ROLLOUT_TEST_ROOT: fixture.root } });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toBe("sourced only");
    expect(actions(fixture)).toBe("");
    expect(existsSync(fixture.lockFile)).toBe(false);
    expect(readdirSync(fixture.logDir)).toEqual([]);
    // Existing Platform legacy adoption verifies these actual source contracts.
    // The local readonly declaration and equivalent role alternative ordering
    // preserve its legacy recognition without a source-time assignment.
    const source = readFileSync(helperPath, "utf8");
    expect(source).toMatch(/readonly -a ALLOWED_UNITS=\([\s\S]*?\n\s*agent-bridge-bot\.service(?:\s|$)/);
    expect(source).toMatch(/agent-bridge-bot\.service\|agent-bridge-interactive\.service\)\s+unit_roles\[\$unit\]=interactive/);
  });

  it("reads exact shared physical slots and autonomy association without starting, stopping or bootstrapping", () => {
    const fixture = createFixture();
    const { currentPointer, releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    const bot = "agent-bridge-bot.service";
    const capacity = "agent-bridge-outward-capacity.service";
    const primary = fixture.dbPaths[3];
    const autonomy = fixture.dbPaths[0];
    writeFileSync(join(fixture.envDir, "agent-bridge-bot"), `DB_PATH=${primary}\nAGENT_BRIDGE_AUTONOMY_DB_PATH=${autonomy}\n`, { mode: 0o600 });
    const units = [bot, capacity];
    const beforeConfig = readFileSync(fixture.configFile);
    const beforeDbs = [sha256(primary), sha256(autonomy)];
    const inventory = (databases: string[], env: Record<string, string> = {}) =>
      spawnSync("bash", ["-c", 'set -Eeuo pipefail; source "$1"; shift; managed_rollout_inventory "$@"',
        "bash", helperPath, currentPointer, join(dirname(currentPointer), fixture.previousCommit), releaseDir,
        "rollout-test", join(fixture.logDir, "managed-readback"), String(units.length), ...units, ...databases],
        { encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_ROLLOUT_TEST_ROOT: fixture.root, ...env } });
    const observed = inventory([primary, autonomy]);
    expect(observed.status, observed.stdout + observed.stderr).toBe(0);
    expect(observed.stdout.split("\0").slice(0, -1)).toEqual([
      "db", primary, bot, "interactive", "db", primary, capacity, "interactive",
      "autonomy", autonomy, bot, "interactive",
    ]);
    rmSync(join(fixture.logDir, "managed-readback"), { recursive: true, force: true });
    expect(inventory([primary, autonomy], { FAKE_ENVIRONMENT_FILES_MODE: "extra" }).status).not.toBe(0);
    rmSync(join(fixture.logDir, "managed-readback"), { recursive: true, force: true });
    expect(inventory([primary]).status).not.toBe(0);
    rmSync(join(fixture.logDir, "managed-readback"), { recursive: true, force: true });
    const missing = join(fixture.root, "databases", "missing-autonomy.sqlite");
    writeFileSync(join(fixture.envDir, "agent-bridge-bot"), `DB_PATH=${primary}\nAGENT_BRIDGE_AUTONOMY_DB_PATH=${missing}\n`, { mode: 0o600 });
    const refused = inventory([primary, missing]);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/compatibility floor.*autonomy/i);
    expect(existsSync(missing)).toBe(false);
    expect(readFileSync(fixture.configFile)).toEqual(beforeConfig);
    expect([sha256(primary), sha256(autonomy)]).toEqual(beforeDbs);
    expect(actions(fixture)).not.toMatch(/systemctl:(stop|start|reset-failed|daemon-reload|enable|disable)|runuser:/);
    expect(existsSync(fixture.lockFile)).toBe(false);
  });

  it.each(["missing", "extra", "reordered"])("rejects %s EnvironmentFiles inventory before stopping services", (mode) => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, undefined, undefined, { FAKE_ENVIRONMENT_FILES_MODE: mode });
    expect(result.status).not.toBe(0);
    expect(readFileSync(fixture.actionLog, "utf8")).not.toContain("systemctl:stop");
  });

  it.each([
    ["drop-in path", { FAKE_DROPIN_MODE: "path" }, /drop-?in/i],
    ["drop-in spaces", { FAKE_DROPIN_MODE: "spaces" }, /drop-?in/i],
    ["fragment path", { FAKE_FRAGMENT_MODE: "unexpected" }, /FragmentPath/i],
  ])("rejects an unexpected systemd %s before stopping services", (_label, environment, error) => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, undefined, undefined, environment);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(error);
    expect(readFileSync(fixture.actionLog, "utf8")).not.toContain("systemctl:stop");
  });

  it.each(["empty", "newline", "multiple-newlines"])("accepts %s-only DropInPaths output", (mode) => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, undefined, undefined, { FAKE_DROPIN_MODE: mode, FAKE_FAIL_PHASE: "inspect" });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/unexpected systemd drop-in/i);
    const inventory = readdirSync(fixture.logDir).find((entry) => entry.startsWith("systemd-inventory-"));
    expect(inventory).toBeDefined();
    for (const unit of units) {
      const stem = unit.replace(/\.service$/, "");
      expect(readFileSync(join(fixture.logDir, inventory!, `${stem}.drop-in-paths`), "utf8")).toBe(
        mode === "empty" ? "" : mode === "newline" ? "\n" : "\n\n\n",
      );
    }
  });

  it.each(["reset", "single", "all", "dual", "legacy", "directive", "environment", "unknown", "name", "filename", "duplicate", "header", "symlink", "writable", "world-writable"])("validates provider credential drop-in contract: %s", (mode) => {
    const root = createFixture().root;
    const file = join(root, "provider-api-keys.conf");
    const bindings = ["CODEX_API_KEY:codex", "ANTHROPIC_API_KEY:claude", "GEMINI_API_KEY:antigravity", "XAI_API_KEY:grok", "CURSOR_API_KEY:cursor", "OPENROUTER_API_KEY:opencode"].map((pair) => {
      const [key, provider] = pair.split(":");
      return `LoadCredentialEncrypted=${key}:/var/lib/agent-bridge/credentials/provider-api-key-${provider}.cred`;
    });
    const lines = ["# owner managed", "", "[Service]", "LoadCredentialEncrypted="];
    if (["single", "dual", "duplicate"].includes(mode)) lines.push(bindings[5]);
    if (mode === "all") lines.push(...bindings);
    if (["dual", "legacy"].includes(mode)) lines.push("EnvironmentFile=-/var/lib/agent-bridge/provider-api-keys/opencode.env");
    if (mode === "directive") lines.push("ExecStart=/bin/false");
    if (mode === "environment") lines.push("Environment=SECRET=override");
    if (mode === "name") lines.push("LoadCredentialEncrypted=OTHER_API_KEY:/var/lib/agent-bridge/credentials/provider-api-key-opencode.cred");
    if (mode === "filename") lines.push("LoadCredentialEncrypted=OPENROUTER_API_KEY:/var/lib/agent-bridge/credentials/provider-api-key-codex.cred");
    if (mode === "unknown") lines.push("LoadCredentialEncrypted=OPENROUTER_API_KEY:/tmp/key.cred");
    if (mode === "duplicate") lines.push(bindings[5]);
    if (mode === "header") lines.splice(2, 1);
    writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
    if (mode === "writable") chmodSync(file, 0o660);
    if (mode === "world-writable") chmodSync(file, 0o606);
    if (mode === "symlink") { renameSync(file, `${file}.real`); symlinkSync(`${file}.real`, file); }
    const source = readFileSync(helperPath, "utf8");
    const definition = (name: string) => source.slice(source.indexOf(`${name}() {`), source.indexOf("\n}", source.indexOf(`${name}() {`)) + 2);
    const result = spawnSync("bash", ["-c", `set -e; secure_owner_uid=$(id -u); die() { exit 1; }; ${definition("validate_secure_path")}\n${definition("provider_api_keys_drop_in_is_supported")}\nprovider_api_keys_drop_in_is_supported "$1"`, "bash", file], { encoding: "utf8" });
    expect(result.status).toBe(["reset", "single", "all", "dual", "legacy"].includes(mode) ? 0 : 1);
  });

  it.each(["reset", "single", "all", "dual", "legacy"])("admits validated %s credentials on both supported units", (mode) => {
    const fixture = createFixture();
    const source = readFileSync(helperPath, "utf8");
    const definition = (name: string) => source.slice(source.indexOf(`${name}() {`), source.indexOf("\n}", source.indexOf(`${name}() {`)) + 2);
    for (const unit of ["agent-bridge-bot.service", "agent-bridge-outward-capacity.service"]) {
      const dir = join(fixture.root, "systemd", `${unit}.d`);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "provider-api-keys.conf");
      const providers = mode === "all" ? ["codex", "claude", "antigravity", "grok", "cursor", "opencode"] : ["opencode"];
      const keys = ["CODEX_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "XAI_API_KEY", "CURSOR_API_KEY", "OPENROUTER_API_KEY"];
      const names = ["codex", "claude", "antigravity", "grok", "cursor", "opencode"];
      const lines = ["[Service]", "LoadCredentialEncrypted="];
      if (!["reset", "legacy"].includes(mode)) lines.push(...providers.map((provider) => `LoadCredentialEncrypted=${keys[names.indexOf(provider)]}:/var/lib/agent-bridge/credentials/provider-api-key-${provider}.cred`));
      if (["dual", "legacy"].includes(mode)) lines.push("EnvironmentFile=-/var/lib/agent-bridge/provider-api-keys/opencode.env");
      writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
      const paths = unit === "agent-bridge-bot.service" ? `${dir}/owner-notification.conf ${file}` : file;
      const actualEnv = "base" + (["dual", "legacy"].includes(mode) ? "\n/var/lib/agent-bridge/provider-api-keys/opencode.env (ignore_errors=yes)" : "");
      const script = `set -e; secure_owner_uid=$(id -u); systemd_unit_dir="$1/systemd"; defaults_dir="$1/defaults"; die() { exit 1; }; ${["validate_secure_path", "provider_api_keys_drop_in_is_supported", "environment_files_are_supported", "drop_in_paths_are_supported"].map(definition).join("\n")}\ndrop_in_paths_are_supported "$2" "$3"; environment_files_are_supported "$4" base "$2"`;
      const result = spawnSync("bash", ["-c", script, "bash", fixture.root, unit, paths, actualEnv], { encoding: "utf8" });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      const extra = spawnSync("bash", ["-c", script, "bash", fixture.root, unit, `${paths} ${dir}/override.conf`, actualEnv], { encoding: "utf8" });
      expect(extra.status).toBe(1);
    }
  });

  it("accepts only the Platform-owned bot drop-in pair", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    const result = runRollout(fixture, undefined, undefined, { FAKE_DROPIN_MODE: "managed", FAKE_FAIL_PHASE: "inspect" });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/unexpected systemd drop-in/i);
  });

  it.each(["provider-legacy", "provider-opencode", "provider-extra"])("validates the exact provider-key EnvironmentFiles inventory (%s)", (mode) => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    writeFileSync(join(fixture.root, "systemd", "agent-bridge-bot.service.d", "provider-api-keys.conf"), "[Service]\n" + ["codex", "claude", "antigravity", "grok", "cursor", ...(mode === "provider-legacy" ? [] : ["opencode"])].map((provider) => `EnvironmentFile=-/var/lib/agent-bridge/provider-api-keys/${provider}.env`).join("\n") + "\n", { mode: 0o600 });
    const result = runRollout(fixture, undefined, undefined, { FAKE_DROPIN_MODE: "managed", FAKE_ENVIRONMENT_FILES_MODE: mode, FAKE_FAIL_PHASE: "inspect" });
    const output = result.stdout + "\n" + result.stderr;
    if (mode === "provider-extra") {
      expect(output).toMatch(/EnvironmentFiles mismatch/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
    } else {
      expect(output).not.toMatch(/EnvironmentFiles mismatch/i);
      expect(readFileSync(fixture.actionLog, "utf8")).toContain(" inspect --evidence -");
    }
  });

  it("accepts the exact Platform-managed soul drop-in with the fixed notification and provider drop-ins", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    const dropInDir = join(fixture.root, "systemd", "agent-bridge-bot.service.d");
    mkdirSync(dropInDir, { recursive: true });
    writeFileSync(join(dropInDir, "agent-bridge-soul.conf"), [
      "[Unit]",
      "# Managed by Agent Bridge Platform prompt configuration v1.",
      "[Service]",
      "Environment=AGENT_BRIDGE_SOUL_PATH=/etc/agent-bridge/prompt/SOUL.md",
      "Environment=AGENT_BRIDGE_SOUL_MODE=full",
      "",
    ].join("\n"), { mode: 0o644 });

    const result = runRollout(fixture, undefined, undefined, { FAKE_DROPIN_MODE: "managed-with-soul", FAKE_FAIL_PHASE: "inspect" });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/unexpected systemd drop-in/i);
    expect(readFileSync(fixture.actionLog, "utf8")).toContain(" inspect --evidence -");
  });

  it("rejects a Platform soul drop-in that adds any unreviewed systemd configuration", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    const dropInDir = join(fixture.root, "systemd", "agent-bridge-bot.service.d");
    mkdirSync(dropInDir, { recursive: true });
    writeFileSync(join(dropInDir, "agent-bridge-soul.conf"), [
      "[Service]",
      "Environment=AGENT_BRIDGE_SOUL_PATH=/etc/agent-bridge/prompt/SOUL.md",
      "ExecStart=/bin/false",
      "",
    ].join("\n"), { mode: 0o644 });

    const result = runRollout(fixture, undefined, undefined, { FAKE_DROPIN_MODE: "managed-with-soul" });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/unexpected systemd drop-in/i);
    expect(readFileSync(fixture.actionLog, "utf8")).not.toContain("systemctl:stop");
  });

  it("rejects a reordered managed bot drop-in pair before stopping services", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    const result = runRollout(fixture, undefined, undefined, { FAKE_DROPIN_MODE: "managed-reordered" });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/unexpected systemd drop-in/i);
    expect(readFileSync(fixture.actionLog, "utf8")).not.toContain("systemctl:stop");
  });

  it("resolves the release environment file for the active pointer", () => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    writeFileSync(join(fixture.envDir, "agent-bridge-shared"), `DB_PATH=${fixture.dbPaths[0]}\nBRIDGE_CURRENT_RELEASE_DIR=${join(fixture.root, "wrong-current")}\n`, { mode: 0o600 });
    const result = runRollout(fixture, "inspect");
    expect(`${result.stdout}\n${result.stderr}`).not.toMatch(/active release pointer mismatch/i);
  });

  it("captures cat, FragmentPath, DropInPaths and EnvironmentFiles evidence for every allowlisted unit", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, undefined, undefined, { FAKE_FAIL_PHASE: "inspect" });
    expect(result.status).not.toBe(0);
    const inventory = readdirSync(fixture.logDir).find((entry) => entry.startsWith("systemd-inventory-"));
    expect(inventory).toBeDefined();
    for (const unit of units) {
      const stem = unit.replace(/\.service$/, "");
      expect(readFileSync(join(fixture.logDir, inventory!, `${stem}.cat`), "utf8")).toContain("EnvironmentFile");
      expect(readFileSync(join(fixture.logDir, inventory!, `${stem}.fragment-path`), "utf8")).toContain("systemd");
      expect(existsSync(join(fixture.logDir, inventory!, `${stem}.drop-in-paths`))).toBe(true);
      expect(existsSync(join(fixture.logDir, inventory!, `${stem}.environment-files`))).toBe(true);
    }
  }, 15_000);

  it("captures inventory only for the configured unit on a single-service host, not the full compiled allowlist", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useMinimalInventory(fixture);
    const result = runRollout(fixture, undefined, undefined, { FAKE_FAIL_PHASE: "inspect" });
    expect(result.status).not.toBe(0);
    const actionLogContent = readFileSync(fixture.actionLog, "utf8");
    expect(actionLogContent).toContain(`systemctl:cat ${units[0]}`);
    for (const unallowedUnit of units.slice(1)) {
      expect(actionLogContent).not.toContain(`systemctl:cat ${unallowedUnit}`);
    }
  }, 15_000);

  it("rolls out the legacy Farstax bot unit as the interactive database owner", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const legacyUnit = "agent-bridge-bot.service";
    const legacyDefaults = join(fixture.envDir, "agent-bridge-bot");
    writeFileSync(legacyDefaults, `DB_PATH=${fixture.dbPaths[3]}\n`, { mode: 0o600 });
    mkdirSync(join(fixture.cgroupRoot, "agent-bridge-test", legacyUnit), { recursive: true });
    writeFileSync(join(fixture.cgroupRoot, "agent-bridge-test", legacyUnit, "cgroup.procs"), "");
    rewriteConfig(fixture, (lines) => [
      ...lines.filter((line) => !line.startsWith("unit=") && !line.startsWith("database=")),
      `unit=${legacyUnit}`,
      `database=${fixture.dbPaths[3]}`,
    ]);
    writeFileSync(fixture.stateFile, `${legacyUnit}\n`);

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(actions(fixture)).toContain(`systemctl:stop ${legacyUnit}`);
    expect(readFileSync(fixture.stateFile, "utf8")).toContain(legacyUnit);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    const postStart = JSON.parse(readFileSync(join(artifacts, "post-start-evidence.json"), "utf8"));
    expect(postStart.databases).toEqual([
      expect.objectContaining({
        path: fixture.dbPaths[3],
        role: "interactive",
        resolvingUnits: [legacyUnit],
      }),
    ]);
  }, 15_000);

  it.each([false, true])("converges protected native authority without projecting it into Desk or the worker (rollback=%s)", (rollback) => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    const cgroup = join(fixture.cgroupRoot, "agent-bridge-test", "agent-bridge-bot.service");
    mkdirSync(cgroup, { recursive: true });
    writeFileSync(join(cgroup, "cgroup.procs"), "");
    const actor = join(fixture.envDir, "agent-bridge-native-actors");
    const shared = join(fixture.envDir, "agent-bridge-shared");
    const bot = join(fixture.envDir, "agent-bridge-bot");
    writeFileSync(actor, "TELEGRAM_ALLOWED_USER_IDS=12345,12346\n", { mode: 0o644 });
    writeFileSync(shared, "BRIDGE_TELEGRAM_ACTOR_FILES=" + actor + "\nBRIDGE_PROVIDER_LOCK=claude\n", { mode: 0o600 });
    const fragment = join(fixture.root, "systemd", "agent-bridge-bot.service");
    mkdirSync(dirname(fragment), { recursive: true });
    const unit = "User=rollout-test\nEnvironmentFile=/etc/default/agent-bridge-bot\nEnvironmentFile=-/etc/default/agent-bridge-native-actors\n";
    writeFileSync(fragment, unit, { mode: 0o644 });
    const result = runRollout(fixture, rollback ? "cleanup-timer" : undefined, undefined, {
      AGENT_BRIDGE_DEPLOYER_MODE: "1",
      AGENT_BRIDGE_DEPLOY_ARTIFACT_SHA256: "b".repeat(64),
      AGENT_BRIDGE_DEPLOY_ENVIRONMENT: "production-content-crawler",
      AGENT_BRIDGE_DEPLOY_APPROVAL_REFERENCE: "test-protected-upgrade",
    });
    const output = result.stdout + "\n" + result.stderr;
    if (rollback) {
      expect(result.status, output).not.toBe(0);
      expect(output).toContain("FAILED_RESTORED");
    } else expect(result.status, output).toBe(0);
    expect(readlinkSync(currentPointer)).toBe(rollback ? fixture.previousCommit : fixture.expectedCommit);
    expect(readFileSync(shared, "utf8").includes("BRIDGE_TELEGRAM_ACTOR_FILES=" + actor)).toBe(rollback);
    expect(readFileSync(bot, "utf8").includes("BRIDGE_TELEGRAM_ACTOR_FILES=" + actor)).toBe(!rollback);
    expect(readFileSync(shared, "utf8")).toContain("BRIDGE_PROVIDER_LOCK=claude");
    expect(readFileSync(fragment, "utf8")).toBe(unit);
    const env = { ...parseEnv(readFileSync(shared, "utf8")), ...parseEnv(readFileSync(bot, "utf8")) };
    expect(nativeActorIds("telegram:interactive", env, true)).toEqual(["12345", "12346"]);
    writeFileSync(actor, "TELEGRAM_ALLOWED_USER_IDS=12346\n");
    expect(nativeActorIds("telegram:interactive", env, true)).toEqual(["12346"]);
  });

  it("contains the legacy auxiliary worker alongside the bot before backing up its shared DB", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useLegacyBotInventory(fixture);
    const worker = "agent-bridge-outward-capacity.service";
    const unitPath = join(fixture.root, "systemd", worker);
    mkdirSync(dirname(unitPath), { recursive: true });
    writeFileSync(unitPath, "# Managed by Agent Bridge outward-capacity host component\n", { mode: 0o644 });
    for (const unit of ["agent-bridge-bot.service", worker]) {
      const cgroup = join(fixture.cgroupRoot, "agent-bridge-test", unit);
      mkdirSync(cgroup, { recursive: true });
      writeFileSync(join(cgroup, "cgroup.procs"), "");
    }
    writeFileSync(fixture.stateFile, `agent-bridge-bot.service\n${worker}\n`);

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(actions(fixture)).toContain(`systemctl:stop agent-bridge-bot.service ${worker}`);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    const evidence = JSON.parse(readFileSync(join(artifacts, "containment-evidence.json"), "utf8"));
    expect(evidence.units.map((entry: { unit: string }) => entry.unit)).toContain(worker);
    // The worker shares the bot DB; it must not create a second database role.
    const postStart = JSON.parse(readFileSync(join(artifacts, "post-start-evidence.json"), "utf8"));
    expect(postStart.databases).toHaveLength(1);
    expect(postStart.databases[0].role).toBe("interactive");
  }, 15_000);

  it("treats the fresh outward worker and interactive bot as one interactive database role", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const interactive = "agent-bridge-interactive.service";
    const worker = "agent-bridge-outward-capacity.service";
    writeFileSync(join(fixture.envDir, "agent-bridge-outward-capacity"),
      `DB_PATH=${fixture.dbPaths[3]}\n`, { mode: 0o600 });
    rewriteConfig(fixture, (lines) => [
      ...lines.filter((line) => !line.startsWith("unit=") && !line.startsWith("database=")),
      `unit=${interactive}`, `unit=${worker}`, `database=${fixture.dbPaths[3]}`,
    ]);
    for (const unit of [interactive, worker]) {
      const cgroup = join(fixture.cgroupRoot, "agent-bridge-test", unit);
      mkdirSync(cgroup, { recursive: true });
      writeFileSync(join(cgroup, "cgroup.procs"), "");
    }
    writeFileSync(fixture.stateFile, `${interactive}\n${worker}\n`);

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    const postStart = JSON.parse(readFileSync(join(artifacts, "post-start-evidence.json"), "utf8"));
    expect(postStart.databases).toEqual([
      expect.objectContaining({
        path: fixture.dbPaths[3], role: "interactive",
        resolvingUnits: expect.arrayContaining([interactive, worker]),
      }),
    ]);
  }, 15_000);

  it("rejects an outward worker pointed at a different DB before containment", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const interactive = "agent-bridge-interactive.service";
    const worker = "agent-bridge-outward-capacity.service";
    writeFileSync(join(fixture.envDir, "agent-bridge-outward-capacity"),
      `DB_PATH=${fixture.dbPaths[0]}\n`, { mode: 0o600 });
    rewriteConfig(fixture, (lines) => [
      ...lines.filter((line) => !line.startsWith("unit=") && !line.startsWith("database=")),
      `unit=${interactive}`, `unit=${worker}`, `database=${fixture.dbPaths[3]}`,
    ]);
    writeFileSync(fixture.stateFile, `${interactive}\n${worker}\n`);

    const result = runRollout(fixture);

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain("outward worker must share the selected interactive database");
    expect(actions(fixture)).not.toContain("systemctl:stop");
  }, 15_000);

  it("captures inventory for every configured unit when multiple units are selected", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const result = runRollout(fixture, undefined, undefined, { FAKE_FAIL_PHASE: "inspect" });
    expect(result.status).not.toBe(0);
    const actionLogContent = readFileSync(fixture.actionLog, "utf8");
    for (const unit of units) {
      expect(actionLogContent).toContain(`systemctl:cat ${unit}`);
    }
  }, 15_000);

  it("fails closed before stopping services when a configured unit's systemd inventory cannot be captured", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    useMinimalInventory(fixture);
    const result = runRollout(fixture, undefined, undefined, { FAKE_UNCAPTURABLE_UNIT: units[0] });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/systemd unit cannot be captured/i);
    expect(readFileSync(fixture.actionLog, "utf8")).not.toContain("systemctl:stop");
  }, 15_000);

  it("converges a missing sentinel recovery helper from the immutable release before rollout", () => {
    const fixture = createFixture();
    const { releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const installedHelper = join(fixture.root, "bin", "rollout-sentinel-clear");
    rmSync(installedHelper, { force: true });

    const result = runRollout(fixture);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, output).toBe(0);
    expect(output).toContain(`sentinel-clear helper converged path=${installedHelper}`);
    expect(existsSync(installedHelper)).toBe(true);
    expect(sha256(installedHelper)).toBe(sha256(join(releaseDir, "scripts", "rollout-sentinel-clear.sh")));
    expect(statSync(installedHelper).mode & 0o777).toBe(0o750);
  }, 15_000);

  it("prunes only an unreferenced immutable release before host-component admission", () => {
    const fixture = createFixture();
    const { releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const obsoleteCommit = "f".repeat(40);
    const obsoleteDir = join(dirname(releaseDir), obsoleteCommit);
    execFileSync("cp", ["-a", releaseDir, obsoleteDir]);
    execFileSync("chmod", ["-R", "u+w", obsoleteDir]);
    writeFileSync(join(obsoleteDir, "manifest.json"), JSON.stringify({ schema_version: 1, commit: obsoleteCommit, files: [] }));
    execFileSync("chmod", ["-R", "a-w", obsoleteDir]);

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(existsSync(obsoleteDir)).toBe(false);
    expect(existsSync(join(dirname(releaseDir), fixture.previousCommit))).toBe(true);
    expect(existsSync(releaseDir)).toBe(true);
    expect(`${result.stdout}\n${result.stderr}`).toContain(`immutable release retention pruned=1 retained_active=${fixture.previousCommit} retained_target=${fixture.expectedCommit}`);
  }, 15_000);

  it("reclaims superseded releases whose host-component receipts outlived their rollout (#1100)", () => {
    const fixture = createFixture();
    const { releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const releaseRoot = dirname(releaseDir);
    const receipts = join(releaseRoot, ".host-components-prepared");
    mkdirSync(receipts, { recursive: true });
    const obsoleteCommit = "f".repeat(40);
    const obsoleteDir = join(releaseRoot, obsoleteCommit);
    execFileSync("cp", ["-a", releaseDir, obsoleteDir]);
    execFileSync("chmod", ["-R", "u+w", obsoleteDir]);
    writeFileSync(join(obsoleteDir, "manifest.json"), JSON.stringify({ schema_version: 1, commit: obsoleteCommit, files: [] }));
    execFileSync("chmod", ["-R", "a-w", obsoleteDir]);
    for (const commit of [obsoleteCommit, fixture.previousCommit, fixture.expectedCommit]) {
      writeFileSync(join(receipts, `${commit}.json`), JSON.stringify({ commit, components: [], schema_version: 1 }));
    }
    const unrelated = join(receipts, "notes.txt");
    writeFileSync(unrelated, "kept\n");

    const result = runRollout(fixture);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, output).toBe(0);
    expect(existsSync(obsoleteDir)).toBe(false);
    expect(existsSync(join(receipts, `${obsoleteCommit}.json`))).toBe(false);
    expect(existsSync(join(releaseRoot, fixture.previousCommit))).toBe(true);
    expect(existsSync(join(receipts, `${fixture.previousCommit}.json`))).toBe(true);
    expect(existsSync(join(releaseRoot, fixture.expectedCommit))).toBe(true);
    expect(existsSync(join(receipts, `${fixture.expectedCommit}.json`))).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(output).toContain("host component receipt retirement retired=1");
    expect(output).toContain(`immutable release retention pruned=1 retained_active=${fixture.previousCommit} retained_target=${fixture.expectedCommit}`);
  }, 15_000);
});
