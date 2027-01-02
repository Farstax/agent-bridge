import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const helper = fileURLToPath(new URL("../scripts/rollout-agent-bridge.sh", import.meta.url));
// Execute the actual containment owner and its supporting functions, not a
// reimplementation. The existing separate SQLite-holder proof is represented
// only by a marker here; full rollout fixtures exercise that owner as before.
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const unit = "agent-bridge-interactive.service";
const controlPlane = "agent-bridge-platform.service";
const desk = "agent-bridge-desk-acp-12345678-1234-4234-9234-123456789abc.service";
const late = "agent-bridge-desk-acp-87654321-1234-4234-a234-123456789abc.service";

function harness(cgroupRoot?: string) {
  const root = mkdtempSync(join(tmpdir(), "bridge-desk-containment-"));
  roots.push(root);
  const cgroups = cgroupRoot ?? join(root, "cgroups");
  const manager = join(root, "systemctl");
  const log = join(root, "actions");
  const evidence = join(root, "containment-evidence.json");
  const run = (mode: string, actual = false) => spawnSync("/usr/bin/bash", ["-c", `
set -euo pipefail
artifact_dir="$1"; cgroup_root="$2"; systemctl_cmd="$3"
units=(); declare -A selected_units=()
if [[ "$4" != real ]]; then units+=(agent-bridge-interactive.service); selected_units[agent-bridge-interactive.service]=1; fi
remote_mcp_installed=0; systemd_unit_dir="$1"
source "$5"
contain_sqlite_writers() { printf '%s\\n' holder-proof >> "$artifact_dir/actions"; }
if stop_and_verify_all_services; then printf '%s\\n' backup-allowed >> "$artifact_dir/actions"; else exit 1; fi
`, "--", root, cgroups, manager, actual ? "real" : "fixture", helper], {
    env: { ...process.env, TEST_MODE: mode, TEST_ROOT: root, TEST_CGROUP: cgroups, TEST_UNIT: unit, TEST_DESK: desk, TEST_LATE: late, TEST_CONTROL: controlPlane },
    encoding: "utf8", timeout: 20_000,
  });
  return { root, cgroups, manager, log, evidence, run,
    actions: () => existsSync(log) ? readFileSync(log, "utf8") : "",
    inspect: () => JSON.parse(readFileSync(evidence, "utf8")),
  };
}

function fake(mode: string) {
  const f = harness();
  mkdirSync(join(f.cgroups, "system.slice", desk, "nested"), { recursive: true });
  writeFileSync(join(f.cgroups, "system.slice", desk, "cgroup.procs"), "7777\n");
  writeFileSync(join(f.cgroups, "system.slice", desk, "nested", "cgroup.procs"), "8888\n");
  mkdirSync(join(f.cgroups, "ordinary"), { recursive: true });
  writeFileSync(join(f.cgroups, "ordinary", "cgroup.procs"), "");
  writeFileSync(f.manager, `#!/usr/bin/bash
set -euo pipefail
echo "systemctl:$*" >> "$TEST_ROOT/actions"
case "$1" in
  list-units)
    [[ "$TEST_MODE" != inventory-failed ]] || exit 7
    if [[ "$TEST_MODE" == post-list-error && -e "$TEST_ROOT/desk-stopped" ]]; then exit 7; fi
    printf '%s loaded active running ordinary\\n' "$TEST_UNIT" "$TEST_CONTROL"
    if [[ ! -e "$TEST_ROOT/desk-stopped" ]]; then
      case "$TEST_MODE" in
        malformed) printf '%s loaded active\\n' "$TEST_DESK" ;;
        invalid-name) printf '%s loaded active running invalid\\n' "agent-bridge-desk-acp-not-a-uuid.service" ;;
        duplicate) printf '%s loaded active running desk\\n' "$TEST_DESK" "$TEST_DESK" ;;
        activating) printf '%s loaded activating start desk\\n' "$TEST_DESK" ;;
        *) printf '%s loaded active running desk\\n' "$TEST_DESK" ;;
      esac
    elif [[ "$TEST_MODE" == late ]]; then printf '%s loaded activating start late\\n' "$TEST_LATE"
    elif [[ "$TEST_MODE" == retained ]]; then printf '%s loaded inactive dead desk\\n' "$TEST_DESK"
    fi ;;
  stop)
    for u in "${"$"}{@:2}"; do
      [[ "$u" != "$TEST_CONTROL" ]] || exit 99
      if [[ "$u" == "$TEST_DESK" ]]; then
        touch "$TEST_ROOT/desk-stopped"
        case "$TEST_MODE" in
          stale-cgroup) : ;;
          missing-parent) rm -rf -- "$TEST_CGROUP/system.slice" ;;
          nested-live) : > "$TEST_CGROUP/system.slice/$TEST_DESK/cgroup.procs" ;;
          retained) : > "$TEST_CGROUP/system.slice/$TEST_DESK/cgroup.procs"; : > "$TEST_CGROUP/system.slice/$TEST_DESK/nested/cgroup.procs" ;;
          *) rm -rf -- "$TEST_CGROUP/system.slice/$TEST_DESK" ;;
        esac
      fi
    done ;;
  show)
    u="$2"; property="${"$"}{3#--property=}"
    if [[ "$u" == "$TEST_DESK" ]]; then
      if [[ -e "$TEST_ROOT/desk-stopped" && "$TEST_MODE" != retained ]]; then exit 1; fi
      case "$property" in
        Transient) [[ "$TEST_MODE" != nontransient ]] && echo yes || echo no ;;
        ControlGroup)
          if [[ "$TEST_MODE" == unexpected-cgroup ]]; then echo /other.slice/unrelated.service
          elif [[ "$TEST_MODE" == activating || "$TEST_MODE" == retained ]]; then echo ""
          else echo "/system.slice/$TEST_DESK"; fi ;;
        ActiveState) echo inactive ;;
        SubState) echo dead ;;
        Result) echo success ;;
        MainPID|ControlPID|ExecMainCode|ExecMainStatus) echo 0 ;;
        *) exit 2 ;;
      esac
    else
      case "$property" in
        ActiveState) echo inactive ;;
        SubState) echo dead ;;
        Result) echo success ;;
        MainPID|ControlPID|ExecMainCode|ExecMainStatus) echo 0 ;;
        ControlGroup) echo /ordinary ;;
        *) exit 2 ;;
      esac
    fi ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
  return f;
}

describe("managed Desk transient writer containment", () => {
  it.each(["active", "activating", "retained"])("contains exact %s Desk unit without depending on a database holder", mode => {
    const f = fake(mode);
    const result = f.run(mode);
    expect(result.status, result.stderr).toBe(0);
    expect(f.actions()).toContain(`systemctl:stop ${unit} ${desk}`);
    expect(f.actions()).not.toMatch(/systemctl:stop[^\n]*agent-bridge-platform/);
    expect(f.actions()).toContain("holder-proof\nbackup-allowed");
    const row = f.inspect().units.find((entry: { unit: string }) => entry.unit === desk);
    expect(row).toBeTruthy();
    expect(row.remainingCgroupPids).toEqual([]);
    expect(row.inspectedCgroup).toBe(`/system.slice/${desk}`);
    if (mode !== "retained") {
      expect(row).toMatchObject({ ActiveState: "not-listed", MainPID: -1, ControlPID: -1, unitCollected: true });
    } else expect(row).toMatchObject({ ActiveState: "inactive", MainPID: 0, ControlPID: 0, unitCollected: false });
  });

  it.each(["stale-cgroup", "nested-live"])("refuses a collected unit with remaining cgroup processes (%s)", mode => {
    const f = fake(mode);
    const result = f.run(mode);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(f.actions()).not.toContain("backup-allowed");
    expect(f.inspect().units.find((entry: { unit: string }) => entry.unit === desk).remainingCgroupPids).toContain(8888);
  });

  it.each(["inventory-failed", "malformed", "invalid-name", "duplicate", "nontransient", "unexpected-cgroup"])(
    "refuses uncertain %s inventory without stopping a lookalike", mode => {
      const f = fake(mode);
      const result = f.run(mode);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(f.actions()).not.toContain("systemctl:stop");
      expect(f.actions()).not.toContain("backup-allowed");
    },
  );

  it.each(["post-list-error", "missing-parent"])("refuses missing post-stop evidence (%s)", mode => {
    const f = fake(mode);
    const result = f.run(mode);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(f.actions()).toContain(`systemctl:stop ${unit} ${desk}`);
    expect(f.actions()).not.toContain("backup-allowed");
  });

  it("refuses a new named unit appearing in the post-stop inventory", () => {
    const f = fake("late");
    const result = f.run("late");
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(f.actions()).toContain(`systemctl:stop ${unit} ${desk}`);
    expect(f.actions()).not.toMatch(/systemctl:stop[^\n]*87654321/);
    expect(f.actions()).not.toContain("backup-allowed");
  });
});


describe("private Desk socket writer containment", () => {
  it.each(["valid", "late", "wrong-fragment", "unowned", "listener-still-active", "http valid", "http survives", "http unowned"])(
    "contains exactly the registered socket instances only after listener closure (%s)", (mode) => {
      const f = harness();
      const socket = "agent-bridge-desk-acp.socket";
      const template = "agent-bridge-desk-acp@.service";
      const http = "agent-bridge-desk.service";
      const instance = "agent-bridge-desk-acp@0-123-1000.service";
      const later = "agent-bridge-desk-acp@1-124-1000.service";
      mkdirSync(join(f.cgroups, "system.slice", instance), { recursive: true });
      mkdirSync(join(f.cgroups, "ordinary"), { recursive: true });
      writeFileSync(join(f.cgroups, "system.slice", instance, "cgroup.procs"), "4321\n");
      writeFileSync(join(f.cgroups, "ordinary", "cgroup.procs"), "");
      if (mode.startsWith("http ")) {
        mkdirSync(join(f.cgroups, "system.slice", http), { recursive: true });
        writeFileSync(join(f.cgroups, "system.slice", http, "cgroup.procs"), "9999\n");
      }
      writeFileSync(f.manager, `#!/usr/bin/bash
set -euo pipefail
echo "$*" >> "${f.log}"
case "$1" in
  list-units)
    printf '%s loaded active running ordinary\\n' "${unit}"
    if [[ ! -e "${f.root}/listener-stopped" ]]; then printf '%s loaded active listening socket\\n' "${socket}"; fi
    if [[ "${mode}" == http* && ! -e "${f.root}/http-stopped" ]]; then printf '%s loaded active running http\\n' "${http}"; fi
    if [[ ! -e "${f.root}/instance-stopped" ]]; then printf '%s loaded activating start instance\\n' "${instance}"
    elif [[ "${mode}" == late ]]; then printf '%s loaded activating start late\\n' "${later}"; fi ;;
  stop)
    shift
    for u in "$@"; do
      case "$u" in
        "${socket}") touch "${f.root}/listener-stopped" ;;
        "${http}") if [[ "${mode}" != "http survives" ]]; then touch "${f.root}/http-stopped"; rm -rf "${f.cgroups}/system.slice/${http}"; fi ;;
        "${instance}") touch "${f.root}/instance-stopped"; rm -rf "${f.cgroups}/system.slice/${instance}" ;;
        "${unit}") : ;;
        *) exit 99 ;;
      esac
    done ;;
  show)
    u="$2"; property="\${3#--property=}"
    if [[ "$u" == "${socket}" ]]; then
      case "$property" in
        ActiveState) [[ "${mode}" == listener-still-active ]] && echo active || echo inactive ;;
        SubState) echo dead ;;
        *) exit 2 ;;
      esac
    elif [[ "$u" == "${http}" ]]; then
      case "$property" in
        ActiveState) [[ -e "${f.root}/http-stopped" ]] && echo inactive || echo active ;;
        SubState) [[ -e "${f.root}/http-stopped" ]] && echo dead || echo running ;;
        Result) echo success ;;
        MainPID|ControlPID|ExecMainCode|ExecMainStatus) echo 0 ;;
        ControlGroup) [[ -e "${f.root}/http-stopped" ]] && echo "" || echo "/system.slice/${http}" ;;
        *) exit 2 ;;
      esac
    elif [[ "$u" == "${instance}" ]]; then
      [[ ! -e "${f.root}/instance-stopped" ]] || exit 1
      case "$property" in
        Transient) echo no ;;
        ControlGroup) echo "/system.slice/${instance}" ;;
        FragmentPath) [[ "${mode}" != wrong-fragment ]] && echo "${f.root}/${template}" || echo /other.service ;;
        DropInPaths) echo "" ;;
        NeedDaemonReload) echo no ;;
        TriggeredBy) echo "${socket}" ;;
        *) exit 2 ;;
      esac
    else
      case "$property" in
        ActiveState) echo inactive ;;
        SubState) echo dead ;;
        Result) echo success ;;
        MainPID|ControlPID|ExecMainCode|ExecMainStatus) echo 0 ;;
        ControlGroup) echo /ordinary ;;
        *) exit 2 ;;
      esac
    fi ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
      const result = spawnSync("bash", ["-c", `
set -Eeuo pipefail
source "$1"
artifact_dir="$2"; cgroup_root="$3"; systemctl_cmd="$4"; systemd_unit_dir="$2"
units=("${unit}"); declare -A selected_units=(["${unit}"]=1); remote_mcp_installed=0
desk_socket_installed=${mode === "unowned" ? 0 : 1}
desk_http_installed=${mode === "http valid" || mode === "http survives" ? 1 : 0}
contain_sqlite_writers() { echo holder-proof >> "$artifact_dir/actions"; }
if stop_and_verify_all_services; then echo backup-allowed >> "$artifact_dir/actions"; else exit 1; fi
`, "--", helper, f.root, f.cgroups, f.manager], { encoding: "utf8", timeout: 10_000 });
      const actions = f.actions();
      if (mode === "valid" || mode === "http valid") {
        expect(result.status, result.stderr).toBe(0);
        expect(actions.indexOf("stop " + socket)).toBeGreaterThanOrEqual(0);
        expect(actions.indexOf("stop " + socket)).toBeLessThan(actions.indexOf("list-units"));
        if (mode === "http valid") {
          expect(actions.indexOf("stop " + http)).toBeGreaterThan(actions.indexOf("stop " + socket));
          expect(actions.indexOf("stop " + http)).toBeLessThan(actions.indexOf("list-units"));
          expect(actions).toContain("stop " + unit + " " + http + " " + instance);
        } else expect(actions).toContain("stop " + unit + " " + instance);
        expect(actions).toContain("holder-proof\nbackup-allowed");
      } else {
        expect(result.status).not.toBe(0);
        expect(actions).not.toContain("backup-allowed");
        if (mode === "wrong-fragment" || mode === "unowned" || mode === "listener-still-active" || mode === "http unowned")
          expect(actions).not.toContain("stop " + unit);
      }
    },
  );
});

it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "contains real collected active and activating systemd units before any SQLite open", async () => {
    const f = harness("/sys/fs/cgroup");
    const names = [randomUUID(), randomUUID()].map(id => `agent-bridge-desk-acp-${id}.service`);
    const systemctl = (...args: string[]) => execFileSync("sudo", ["-n", "/usr/bin/systemctl", ...args], { encoding: "utf8" });
    // Only on the isolated hosted qualification runner, and never if any
    // pre-existing managed Desk unit is present. Stop/cleanup only our UUIDs.
    expect(systemctl("list-units", "--all", "--type=service", "--plain", "--no-legend", "--no-pager", "agent-bridge-desk-acp-*.service").trim()).toBe("");
    writeFileSync(f.manager, `#!/usr/bin/bash
set -euo pipefail
case "$1" in
  stop) for arg in "${"$"}{@:2}"; do [[ "$arg" == "${names[0]}" || "$arg" == "${names[1]}" ]] || exit 98; done ;;
  list-units|show) : ;;
  *) exit 98 ;;
esac
exec sudo -n /usr/bin/systemctl "$@"
`, { mode: 0o755 });
    try {
      for (const [index, name] of names.entries()) {
        execFileSync("sudo", ["-n", "systemd-run", "--quiet", "--no-block", "--collect", `--unit=${name}`,
          `--property=Type=${index === 0 ? "simple" : "notify"}`, "--property=TimeoutStartSec=30s", "/bin/sleep", "60"], { stdio: "ignore" });
      }
      const deadline = Date.now() + 5_000;
      while (true) {
        const states = names.map(name => [
          systemctl("show", name, "--property=ActiveState", "--value").trim(),
          systemctl("show", name, "--property=ControlGroup", "--value").trim(),
        ]);
        if (states.every(([state, group], i) => state === (i === 0 ? "active" : "activating") && group === `/system.slice/${names[i]}`)) break;
        if (Date.now() > deadline) throw new Error("real Desk containment fixtures did not start");
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const result = f.run("real", true);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      for (const name of names) {
        const row = f.inspect().units.find((entry: { unit: string }) => entry.unit === name);
        expect(row).toMatchObject({ inspectedCgroup: `/system.slice/${name}`, remainingCgroupPids: [] });
        // --collect is asynchronous. The stop owner must accept a retained
        // but verified inactive/failed unit or positive absence, never
        // invent PIDs for an absent unit. Check the real manager separately.
        if (row.unitCollected) expect(row).toMatchObject({ ActiveState: "not-listed", MainPID: -1, ControlPID: -1 });
        else expect(row).toMatchObject({ ActiveState: expect.stringMatching(/^(inactive|failed)$/), MainPID: 0, ControlPID: 0 });
        const collectionDeadline = Date.now() + 5_000;
        while (systemctl("list-units", "--all", "--type=service", "--plain", "--no-legend", "--no-pager", name).trim()) {
          if (Date.now() > collectionDeadline) throw new Error("stopped transient fixture did not collect");
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      }
      expect(f.actions()).toContain("backup-allowed");
    } finally {
      spawnSync("sudo", ["-n", "/usr/bin/systemctl", "stop", ...names], { stdio: "ignore" });
    }
  }, 30_000,
);


// Real private root transaction transport in the disposable hosted runtime.
// Overlay only this unit's /etc from a synthetic root-owned tree; do not create
// or replace the host's fixed receipt path. No preload, mocked UID/cgroup,
// provider keys, live prompt, or production root launcher is involved.
it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "proves real compiled private verifying initialize and ordinary closed admission", async () => {
    const { openDb } = await import("../src/db.js");
    const { PROTOCOL_VERSION } = await import("@agentclientprotocol/sdk/unstable");
    const root = mkdtempSync(join("/tmp", "bridge-private-initialize-"));
    const releases = join(root, "releases"), etc = join(root, "etc"), workspace = join(root, "workspace");
    const candidate = "a".repeat(40), previous = "b".repeat(40);
    const dbPath = join(workspace, "interactive.sqlite");
    const composedDb = join(workspace, "composed.sqlite");
    const entry = "dist/acpServer/stdio.js";
    try {
      mkdirSync(join(releases, candidate), { recursive: true });
      mkdirSync(join(etc, "agent-bridge/rollout-transaction"), { recursive: true, mode: 0o755 });
      mkdirSync(workspace);
      writeFileSync(join(etc, "passwd"), "root:x:0:0:root:/root:/bin/sh\nfixture:x:" + process.getuid!() + ":" + process.getgid!() + ":fixture:" + workspace + ":/bin/sh\n");
      writeFileSync(join(etc, "group"), "root:x:0:\nfixture:x:" + process.getgid!() + ":\n");
      openDb(dbPath, { databaseRole: "interactive" }).close();
      const composed = openDb(composedDb, { databaseRole: "interactive" });
      try {
        composed.setSetting("agent_bridge_installation_id", "fixture-composed");
        composed.setSetting("agent_bridge_database_provenance", JSON.stringify({ schemaVersion: 1, source: "fresh-install",
          installationId: "fixture-composed", role: "interactive", path: composedDb }));
      } finally { composed.close(); }
      execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "--outDir", join(releases, candidate, "dist"),
        "--declaration", "false", "--declarationMap", "false", "--sourceMap", "false"],
      { cwd: process.cwd(), timeout: 90_000, encoding: "utf8" });
      cpSync(join(releases, candidate), join(releases, previous), { recursive: true });
      for (const commit of [candidate, previous]) {
        const path = join(releases, commit);
        const version = "2026.12.27-1";
        writeFileSync(join(path, "package.json"), JSON.stringify({ type: "module", version }));
        const bytes = readFileSync(join(path, entry));
        writeFileSync(join(path, "manifest.json"), JSON.stringify({
          schema_version: 1, commit, build_strategy: "compiled", release: { tag: "release-2026.12.27-1", compatibility_version: version },
          files: [{ path: entry, type: "file", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }],
        }));
        symlinkSync(join(process.cwd(), "node_modules"), join(path, "node_modules"));
        cpSync("src", join(path, "src"), { recursive: true });
        mkdirSync(join(path, "scripts"));
        for (const name of ["rollout-agent-bridge.sh", "release-activate.py", "rollout-restore.py", "rollout-acceptance.py", "rollout-db.ts", "rollout-db-impl.ts"]) {
          cpSync(join("scripts",name), join(path,"scripts",name));
        }
      }
      const request = (id: number, method: string, params: object) => JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      const wire = request(1, "initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
        + request(2, "session/new", { cwd: workspace, mcpServers: [] });
      const python = String.raw`
import hashlib,importlib.util,json,os,pathlib,subprocess,sys,tempfile,uuid,shutil,stat,pwd
node,root,uid,gid,candidate,previous,wire,module_path=sys.argv[1:]
spec=importlib.util.spec_from_file_location("deployer",module_path)
owner=importlib.util.module_from_spec(spec);spec.loader.exec_module(owner)
if os.path.lexists("/etc/agent-bridge"):
    raise SystemExit("fixture requires absent installed receipt parent")
root=pathlib.Path(root)
if root.resolve()!=root or root.parent!=pathlib.Path("/tmp") or not root.name.startswith("bridge-private-initialize-"):
    raise SystemExit("unsafe fixture root")
releases=root/"releases"; etc=root/"etc"; workspace=root/"workspace"
current=releases/"current"; receipt=etc/"agent-bridge/rollout-transaction/receipt.json"
# Root owns actual fixture artifact and receipt chain; never follow dependencies'
# symlink when changing ownership. Parent restores only these two test trees.
def chown(owner):
    subprocess.run(["/usr/bin/chown","-R","--no-dereference",owner,str(releases),str(etc)],check=True,timeout=20)
def launch(case,commit,phase="verifying",transaction=None,use_caller=False):
    transaction=transaction or str(uuid.uuid4())
    record={"version":1,"phase":phase,"transactionId":transaction,"candidateCommit":candidate,"previousCommit":previous,
        "artifactSha256":"c"*64,"roles":[{"databaseIndex":0,"role":"interactive"}],
        "precontainmentManifestSha256":"d"*64,"backupManifestSha256":None if phase in ("draining","contained") else "e"*64,
        "activeCommit":None,"acceptedAt":None,"outcome":None}
    if phase=="accepted": record.update(activeCommit=commit,acceptedAt="2026-12-27T04:00:00Z",outcome="deployed")
    data=json.dumps(record).encode()
    temp=receipt.with_suffix(".next")
    with open(temp,"wb") as stream:
        os.fchmod(stream.fileno(),0o644);stream.write(data);stream.flush();os.fsync(stream.fileno())
    os.replace(temp,receipt)
    fd=os.open(receipt.parent,os.O_RDONLY|os.O_DIRECTORY)
    try: os.fsync(fd)
    finally: os.close(fd)
    current.unlink(missing_ok=True)
    current.symlink_to(previous if case=="wrong-root" else commit)
    fingerprint=hashlib.sha256(data).hexdigest() if case!="wrong-fingerprint" else "0"*64
    unit="agent-bridge-desk-acp-"+(str(uuid.uuid4()) if case=="wrong-unit" else transaction)+".service"
    release=releases/commit
    ordinary=case=="ordinary-closed"
    positive=case in ("candidate","previous")
    command=["/usr/bin/systemd-run","--quiet","--wait","--pipe","--collect",
        "--uid="+uid,"--unit="+unit,"--working-directory="+str(workspace if ordinary else release),
        "--property=RuntimeMaxSec=30s","--property=TimeoutStopSec=5s",
        "--property=PrivateNetwork=yes","--property=BindReadOnlyPaths="+str(etc)+":/etc",
        "--property=UnsetEnvironment=CODEX_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN GEMINI_API_KEY GOOGLE_API_KEY XAI_API_KEY GROK_CODE_XAI_API_KEY CURSOR_API_KEY CURSOR_AUTH_TOKEN OPENROUTER_API_KEY CREDENTIALS_DIRECTORY TELEGRAM_BOT_TOKEN_INTERACTIVE TELEGRAM_BOT_TOKEN_WORKER DISCORD_BOT_TOKEN SLACK_BOT_TOKEN SLACK_APP_TOKEN NODE_OPTIONS"+(" AGENT_BRIDGE_DESK_ROLLOUT_GENERATION" if ordinary else ""),
        "--setenv=NODE_ENV=production","--setenv=HOME="+str(workspace),
        "--setenv=BRIDGE_PROJECT_DIR="+str(workspace),"--setenv=BRIDGE_ACP_WORKSPACE_ROOT="+str(workspace),
        "--setenv=DB_PATH="+str(workspace/("interactive.sqlite" if positive or ordinary else "missing.sqlite")),
        "--setenv=BRIDGE_CURRENT_RELEASE_DIR="+str(current),"--setenv=AGENT_BRIDGE_INSTALLATION_ID="]
    if not ordinary: command+=["--setenv=AGENT_BRIDGE_DESK_ROLLOUT_GENERATION="+fingerprint]
    command += [node,str(release/"dist/acpServer/stdio.js")]
    if use_caller:
        # Reuse the actual new production launch/response/collection owner;
        # the only harness addition is the existing isolated /etc overlay.
        actual_run=owner.subprocess.run
        def isolated_run(argv,*args,**kwargs):
            if argv[0]==owner.SYSTEMD_RUN:
                assert "AGENT_BRIDGE_DESK_ROLLOUT_GENERATION="+fingerprint in argv
                assert "-i" in argv and "--property=PrivateNetwork=yes" in argv
                assert "pass_fds" not in kwargs and all("API_KEY=" not in part for part in argv)
                argv=[argv[0],"--property=BindReadOnlyPaths="+str(etc)+":/etc",*argv[1:]]
            return actual_run(argv,*args,**kwargs)
        owner.subprocess.run=isolated_run
        binding={"uid":int(uid),"gid":int(gid),"environment":{"BRIDGE_PROJECT_DIR":str(workspace),
            "BRIDGE_ACP_WORKSPACE_ROOT":str(workspace),"DB_PATH":str(workspace/"interactive.sqlite"),
            "NODE_BIN":node,"BRIDGE_CURRENT_RELEASE_DIR":str(current),"AGENT_BRIDGE_INSTALLATION_ID":""}}
        try:
            owner.run_private_protected_initialize(release,fingerprint,transaction,binding,
                {"commit":commit,"tag":"release-2026.12.27-1","version":"2026.12.27-1"},False)
        finally: owner.subprocess.run=actual_run
        assert not owner.known_transient_unit_is_active(unit)
        return {"case":case,"status":0,"stdout":"","stderr":""}
    try:
        if case=="pipe" or ordinary:
            result=subprocess.run(command,input=wire.encode(),capture_output=True,timeout=40)
        else:
            with tempfile.TemporaryFile() as f:
                os.fchmod(f.fileno(),0o600)
                if case=="wrong-owner": os.fchown(f.fileno(),int(uid),int(gid))
                f.write(wire.encode());f.flush();f.seek(0)
                fd=os.open("/proc/self/fd/"+str(f.fileno()),os.O_RDONLY|os.O_CLOEXEC)
                try: result=subprocess.run(command,stdin=fd,capture_output=True,timeout=40)
                finally: os.close(fd)
        return {"case":case,"status":result.returncode,"stdout":result.stdout.decode(),"stderr":result.stderr.decode()}
    finally:
        subprocess.run(["/usr/bin/systemctl","stop",unit],capture_output=True,timeout=10,check=False)
        if subprocess.run(["/usr/bin/systemctl","is-active","--quiet",unit],timeout=5,check=False).returncode==0:
            raise SystemExit("fixture unit still active")
def composed_acceptance():
    # This extra fixture runs the actual receipt owner, real SQLite
    # checkpoint/backup/migrate tools, production verification callable,
    # real nonroot systemd ACP and comparator. The compiled fixture has
    # external dependency links: artifact verification and installed
    # Platform/systemd inventory are the explicit synthetic boundaries.
    with tempfile.TemporaryDirectory(prefix="bridge-composed-",dir="/run") as scratch:
        private=pathlib.Path(scratch); private.chmod(0o755)
        composed_root=private/"releases"; shutil.copytree(releases,composed_root,symlinks=True)
        node_path=str(pathlib.Path(node).resolve())
        candidate_root=composed_root/candidate; previous_root=composed_root/previous
        # The root-owned fixture source files are copied from the exact
        # checkout. Dependencies remain the explicitly synthetic artifact seam.
        stage=private/"stage.py"; shutil.copyfile(pathlib.Path(module_path).with_name("release-stage.py"),stage); stage.chmod(0o500)
        owner.RELEASE_STAGE_HELPER=stage
        log=private/"logs"; log.mkdir(mode=0o700); backup=private/"backup"; backup.mkdir(mode=0o700)
        config=etc/"agent-bridge/rollout.conf"; config.write_text("fixture\n"); config.chmod(0o600)
        shutil.rmtree(receipt.parent) # only our preceding synthetic receipt directory
        lockdir=private/"locks"; lockdir.mkdir(mode=0o700)
        subprocess.run(["/usr/bin/mount","--bind",str(lockdir),"/run/lock"],check=True,timeout=5)
        try:
            owner.DEPLOY_LOCK=pathlib.Path("/run/lock/agent-bridge-deploy.lock")
            owner.ROLLOUT_LOCK=pathlib.Path("/run/lock/agent-bridge-rollout.lock")
            path=workspace/"composed.sqlite"; info=path.stat(); parent=path.parent.stat()
            role={"databaseIndex":0,"role":"interactive","path":str(path),"mode":stat.S_IMODE(info.st_mode),
                  "databaseUid":info.st_uid,"databaseGid":info.st_gid,"parentDevice":parent.st_dev,
                  "parentInode":parent.st_ino,"parentMode":stat.S_IMODE(parent.st_mode),"parentUid":parent.st_uid,"parentGid":parent.st_gid}
            unit="agent-bridge-bot.service"; composed_current=composed_root/"current"
            composed_current.unlink(missing_ok=True); composed_current.symlink_to(previous)
            profile={"config":config,"configSha256":owner.digest(config),"release_root":composed_root,"current":composed_current,
                "units":[unit],"databases":[str(path)],"values":{"runtime_user":pwd.getpwuid(int(uid)).pw_name,
                "node_bin":node_path,"log_dir":str(log),"backup_dir":str(backup),"release_stage_sha256":owner.digest(stage)}}
            binding={"projectionSha256":"1"*64,"platformArtifact":"2"*64,"uid":int(uid),"gid":int(gid),
                "environment":{"BRIDGE_PROJECT_DIR":str(workspace),"BRIDGE_ACP_WORKSPACE_ROOT":str(workspace),
                    "DB_PATH":str(path),"NODE_BIN":node_path,"BRIDGE_CURRENT_RELEASE_DIR":str(composed_current),
                    "AGENT_BRIDGE_INSTALLATION_ID":"fixture-composed","INTERACTIVE_CLI_CHAIN":"codex,claude","INTERACTIVE_DEFAULT_CLI":"codex"}}
            inventory={"roles":[role],"resolvingUnits":{str(path):[unit]},"primaryByUnit":{unit:str(path)},"autonomyByUnit":{},"auxiliaryUnits":[]}
            artifacts={commit:owner.digest(composed_root/commit/"manifest.json") for commit in (candidate,previous)}
            def fixture_artifact(_stage,root,commit,digest):
                release=root/commit; manifest=json.loads((release/"manifest.json").read_text())
                assert manifest["commit"]==commit and owner.digest(release/"manifest.json")==digest==artifacts[commit]
                entry=manifest["files"][0]; assert owner.digest(release/entry["path"])==entry["sha256"]
                return release
            owner.verify_immutable_retained_release=fixture_artifact
            owner.verify_prior_helper_cohort=lambda _profile,commit,**_:artifacts[commit]
            owner.verified_receipt_candidate=lambda _profile,record:fixture_artifact(None,composed_root,record["candidateCommit"],record["artifactSha256"])
            owner.read_protected_desk_binding=lambda *_:binding
            owner.read_managed_inventory=lambda *_a,**_kw:inventory
            owner.managed_idle_readback=lambda *_a,**_kw:(0,{"roles":[{"dbPath":str(path),"fenced":False}]})
            # Existing exact helper validates immutable file ownership for
            # its private source. Fixture source is root-owned read-only.
            for release in (candidate_root,previous_root):
                for name in ("rollout-agent-bridge.sh","rollout-restore.py","rollout-acceptance.py","release-activate.py"):
                    (release/"scripts"/name).chmod(0o555)
                (release/"scripts").chmod(0o555); release.chmod(0o555)
            actual_run=owner.subprocess.run; reject=[True]
            def fixture_manager(argv,*args,**kwargs):
                if len(argv)>2 and argv[0]=="/usr/bin/bash" and "managed_offline_database_phase" in argv[2]:
                    # Product diagnostic output is not the fixture's JSON response.
                    kwargs["stdout"]=sys.stderr
                if argv[:3]==["/usr/bin/systemctl","is-active","--quiet"]:
                    if argv[-1]==unit: return subprocess.CompletedProcess(argv,0)
                    if argv[-1]=="agent-bridge-outward-capacity.service": return subprocess.CompletedProcess(argv,3)
                if argv[0]==owner.SYSTEMD_RUN:
                    argv=[argv[0],"--property=BindReadOnlyPaths="+str(etc)+":/etc",*argv[1:]]
                    if reject[0]:
                        argv=[("AGENT_BRIDGE_DESK_ROLLOUT_GENERATION="+"0"*64) if arg.startswith("AGENT_BRIDGE_DESK_ROLLOUT_GENERATION=") else arg for arg in argv]
                return actual_run(argv,*args,**kwargs)
            owner.subprocess.run=fixture_manager
            with owner._deployment_lock_descriptor(private/"outer.lock",True) as outer_fd:
                with owner._deployment_lock_descriptor(owner.DEPLOY_LOCK,True) as deploy_fd:
                    with owner._deployment_lock_descriptor(owner.ROLLOUT_LOCK,True) as rollout_fd:
                        store=owner.RolloutReceiptStore(profile,((owner.DEPLOY_LOCK,deploy_fd),(owner.ROLLOUT_LOCK,rollout_fd)))
                        real_publish=store._publish; first_published=[]
                        def assert_first_lock(record,first=False):
                            if first: owner.require_held_flock(outer_fd); first_published.append(True)
                            return real_publish(record,first)
                        store._publish=assert_first_lock
                        def begin(old,new):
                            return store.begin(old,new,artifacts[new],dict(inventory,previousCommit=old,
                                previousArtifactSha256=artifacts[old],candidateCommit=new,artifactSha256=artifacts[new],
                                protectedDeskRuntime=binding))
                        begin(previous,candidate)
                        assert first_published==[True] and store.read()["phase"]=="draining"
                        manifest=store.private_manifest(); artifact=pathlib.Path(manifest["artifactDir"]); artifact.mkdir(mode=0o700)
                        restore_owner=owner.staging_module(candidate_root/"scripts/rollout-restore.py")
                        assert restore_owner.contain_sqlite_writers(os.getpid(),str(artifact/"fixture-containment.json"),
                            manifest["modeRecord"],False,"","",False,[str(path)],[str(path)])==0
                        store.advance("contained")
                        # Real hosted /usr/bin/cp may be a root-owned alias
                        # to gnucp. It stays the exact invoked name below.
                        assert restore_owner.trusted_fixed_copy("/usr/bin/cp")
                        target=private/"fixture-copy"; target.write_text("#!/bin/sh\nexit 0\n"); target.chmod(0o755)
                        alias=private/"fixture-copy-alias"; alias.symlink_to(target.name)
                        assert restore_owner.trusted_fixed_copy(str(alias))
                        target.chmod(0o775); assert not restore_owner.trusted_fixed_copy(str(alias)); target.chmod(0o755)
                        os.chown(target,int(uid),int(gid)); assert not restore_owner.trusted_fixed_copy(str(alias)); os.chown(target,0,0)
                        os.lchown(alias,int(uid),int(gid)); assert not restore_owner.trusted_fixed_copy(str(alias)); os.lchown(alias,0,0)
                        writable=private/"writable-copy-parent"; writable.mkdir(mode=0o775); writable.chmod(0o775)
                        other=writable/"copy"; shutil.copyfile(target,other); other.chmod(0o755)
                        alias.unlink(); alias.symlink_to(other)
                        assert not restore_owner.trusted_fixed_copy(str(alias))
                        owner.backup_managed_transaction(store,restore_owner)
                        owner.migrate_managed_transaction(store,restore_owner)
                        # Synthetic prepared component/activation seam: actual
                        # stable pointer readback and private app still run.
                        pointer=composed_current.with_suffix(".next"); pointer.symlink_to(candidate); os.replace(pointer,composed_current)
                        store.advance("verifying")
                        restore_owner.unfence_sqlite_files(manifest["modeRecord"],[str(path)])
                        boundary=owner.datetime.now(owner.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00","Z")
                        try: owner.accept_managed_started(store,restore_owner,boundary)
                        except owner.RolloutReceiptError: pass
                        else: raise AssertionError("refused private initialize accepted receipt")
                        assert store.read()["phase"]=="verifying" and not (artifact/"acceptance-evidence.json").exists()
                        reject[0]=False
                        owner.accept_managed_started(store,restore_owner,boundary)
                        assert store.read()["phase"]=="accepted" and store.read()["activeCommit"]==candidate
                        assert json.loads((artifact/"acceptance-evidence.json").read_text())["accepted"] is True
                        direct=subprocess.run(["/usr/bin/unshare","--mount","--propagation","private","/usr/bin/bash","-c",
                            'set -e; /usr/bin/mount --bind "$1" /etc; shift; exec /usr/bin/python3 "$@"',"bash",str(etc),
                            str(candidate_root/"scripts/release-activate.py"),"--release-root",str(composed_root),
                            "--current",str(composed_current),"--converge-active-host-components"],capture_output=True,text=True,timeout=10)
                        assert direct.returncode!=0 and "managed rollout owner requires component convergence" in direct.stderr
                        # Actual prior-only early phase, deliberately no backup.
                        begin(candidate,previous)
                        manifest=store.private_manifest(); artifact=pathlib.Path(manifest["artifactDir"]); artifact.mkdir(mode=0o700)
                        restore_owner=owner.staging_module(previous_root/"scripts/rollout-restore.py")
                        assert restore_owner.contain_sqlite_writers(os.getpid(),str(artifact/"fixture-containment.json"),
                            manifest["modeRecord"],False,"","",False,[str(path)],[str(path)])==0
                        store.advance("contained")
                        owner.run_managed_offline_database_phase(store,restore_owner,"inspect_previous",previous=True)
                        restore_owner.unfence_sqlite_files(manifest["modeRecord"],[str(path)])
                        boundary=owner.datetime.now(owner.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00","Z")
                        owner.accept_managed_started(store,restore_owner,boundary,previous=True)
                        assert store.read()["phase"]=="accepted" and store.read()["outcome"]=="rolled_back"
                        assert store.read()["activeCommit"]==candidate and store.read()["backupManifestSha256"] is None
                        assert json.loads((artifact/"acceptance-evidence.json").read_text())["accepted"] is True
            owner.subprocess.run=actual_run
        finally:
            subprocess.run(["/usr/bin/umount","/run/lock"],check=True,timeout=5)
    return {"case":"composed-production-acceptance","status":0,"stdout":"","stderr":""}
try:
    chown("0:0")
    shared_transaction=str(uuid.uuid4())
    results=[launch("caller-candidate",candidate,transaction=shared_transaction,use_caller=True),
             launch("caller-previous",previous,transaction=shared_transaction,use_caller=True),
             launch("caller-previous-draining",previous,"draining",transaction=shared_transaction,use_caller=True),
             launch("caller-previous-contained",previous,"contained",transaction=shared_transaction,use_caller=True),
             launch("caller-previous-backed-up",previous,"backed_up",transaction=shared_transaction,use_caller=True)]
    results += [launch("candidate",candidate),launch("previous",previous),
        launch("wrong-owner",candidate),launch("pipe",candidate),launch("wrong-unit",candidate),
        launch("wrong-fingerprint",candidate),launch("wrong-root",candidate),
        launch("wrong-phase",candidate,"switching"),launch("accepted-phase",candidate,"accepted"),
        launch("candidate-too-early",candidate,"contained"),
        launch("ordinary-closed",candidate)]
    results.append(composed_acceptance())
    print(json.dumps(results))
finally:
    chown(uid+":"+gid)
    if os.path.lexists("/etc/agent-bridge"):
        raise SystemExit("installed receipt parent unexpectedly appeared")
      `;
      const result = spawnSync("sudo", ["-n", "/usr/bin/unshare", "--mount", "--propagation", "private", "/usr/bin/python3", "-B", "-c", python,
        process.execPath, root, String(process.getuid!()), String(process.getgid!()), candidate, previous, wire, join(process.cwd(),"scripts/agent-bridge-deploy.py")],
      { encoding: "utf8", timeout: 240_000, maxBuffer: 1024 * 1024 });
      expect(result.status, JSON.stringify({ stdout: result.stdout, stderr: result.stderr, error: result.error?.message })).toBe(0);
      const observations = JSON.parse(result.stdout) as Array<{ case: string; status: number; stdout: string; stderr: string }>;
      expect(observations).toHaveLength(17);
      for (const observed of observations) {
        if (observed.case.startsWith("caller-") || observed.case === "composed-production-acceptance") {
          expect(observed.status, JSON.stringify(observed)).toBe(0);
        } else if (["candidate", "previous", "ordinary-closed"].includes(observed.case)) {
          expect(observed.status, JSON.stringify(observed)).toBe(0);
          const frames = observed.stdout.trim().split("\n").map(line => JSON.parse(line));
          expect(frames.find(row => row.id === 1)).toMatchObject({ result: {
            protocolVersion: PROTOCOL_VERSION, agentInfo: { name: "agent-bridge" }, agentCapabilities: { loadSession: true },
          } });
          if (observed.case === "ordinary-closed") {
            expect(frames.find(row => row.id === 2)).toMatchObject({ error: { code: -32002, data: { reason: "workspace_rollout_in_progress" } } });
          } else {
            expect(frames.find(row => row.id === 1).result.agentCapabilities._meta["agent-bridge"].releaseIdentity)
              .toMatchObject({ commit: observed.case === "candidate" ? candidate : previous });
            expect(frames.find(row => row.id === 2)).toMatchObject({ error: { code: -32601 } });
          }
        } else {
          expect(observed.status, JSON.stringify(observed)).toBe(75);
          expect(observed.stderr).toContain("DESK_ACP_FAILURE=workspace_rollout_in_progress");
          expect(observed.stderr).not.toContain("DatabaseMissingError");
          expect(observed.stdout).toBe("");
        }
      }
      const db = openDb(dbPath, { databaseRole: "interactive" });
      try {
        expect(db.raw.prepare("SELECT count(*) AS n FROM bridge_runs").get()).toEqual({ n: 0 });
        expect(db.raw.prepare("SELECT count(*) AS n FROM outward_acp_sessions").get()).toEqual({ n: 0 });
      } finally { db.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 300_000);

// Existing detached handoff worker, not another deployment launcher. The
// worker and child are temporary fixture code; actual systemd KillMode, unit
// naming, cgroup and the existing handoff predicate are the subject.
it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "does not retire or restart an exact handoff worker while its real runtime-descendant cgroup is populated", () => {
    const root = mkdtempSync(join("/tmp", "bridge-handoff-worker-"));
    const commit = createHash("sha1").update(root).digest("hex");
    const artifact = createHash("sha256").update(root).digest("hex");
    const unit = `agent-bridge-deploy-${BigInt("0x" + createHash("sha256").update(commit + artifact).digest("hex").slice(0, 20))}.service`;
    const python = String.raw`
import hashlib, importlib.util, os, pathlib, pwd, subprocess, sys, tempfile, time
root=pathlib.Path(sys.argv[1]); module_path=pathlib.Path(sys.argv[2]); runtime_uid=int(sys.argv[3])
if root.resolve()!=root or root.parent!=pathlib.Path("/tmp") or not root.name.startswith("bridge-handoff-worker-"):
    raise SystemExit("unsafe fixture root")
spec=importlib.util.spec_from_file_location("agent_bridge_deploy",module_path)
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
commit=hashlib.sha1(str(root).encode()).hexdigest()
artifact=hashlib.sha256(str(root).encode()).hexdigest()
unit=m.handoff_unit(commit,artifact)
group=pathlib.Path("/sys/fs/cgroup/system.slice")/unit
runtime_user=pwd.getpwuid(runtime_uid).pw_name
if runtime_uid==0:
    raise SystemExit("fixture requires an actual nonroot runtime account")
def systemctl(*args):
    return subprocess.run(["/usr/bin/systemctl",*args],capture_output=True,text=True,timeout=8)
def listed():
    result=systemctl("list-units","--all","--type=service","--plain","--no-legend","--no-pager",unit)
    if result.returncode: raise RuntimeError("fixture unit inventory failed")
    return bool(result.stdout.strip())
if listed() or group.exists():
    raise SystemExit("fixture unit already exists")
# Authorize only this exact fixture cleanup after positive manager absence.
(root/"fixture-unit-owned").write_text(unit)
child_source=r"""
import pathlib, os, signal, sys, time
root=pathlib.Path(sys.argv[1])
def terminate(*_):
    (root/"child-terminating").touch()
    deadline=time.monotonic()+3.8
    while not (root/"finish").exists() and time.monotonic()<deadline:
        time.sleep(0.01)
    raise SystemExit(0)
signal.signal(signal.SIGTERM,terminate)
(root/"child.pid").write_text(str(os.getpid()))
while True: time.sleep(0.05)
"""
worker=root/"worker.py"
worker_source=f"""
import importlib.util, os, pathlib, subprocess, sys
root=pathlib.Path({str(root)!r})
spec=importlib.util.spec_from_file_location("agent_bridge_deploy",{str(module_path)!r})
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
unit=os.environ[m.DEPLOY_UNIT_ENV]
assert unit=={unit!r} and m.current_cgroup_has_unit(unit)
with m._deployment_lock_descriptor(root/"deploy.lock",False):
    with m._deployment_lock_descriptor(root/"rollout.lock",False):
        child=subprocess.Popen(["/usr/sbin/runuser","--user",{runtime_user!r},"--",sys.executable,"-c",{child_source!r},str(root)],close_fds=True)
        (root/"main.pid").write_text(str(os.getpid()))
        child.wait()
"""
worker.write_text(worker_source); worker.chmod(0o700)
archive=root/"fixture-archive"; archive.touch()
cmd=m.detached_command(archive,None,None,unit,script=worker)
assert "--property=KillMode=control-group" in cmd and "--wait" in cmd
cmd.remove("--wait")  # Existing accepted handoff launch removes only --wait.
# Fixture-only lifetime bound even if the test harness itself dies.
idx=cmd.index("/usr/bin/python3")
cmd[idx:idx]=["--property=RuntimeMaxSec=15s","--property=TimeoutStopSec=5s"]
def wait(predicate,what,seconds=5):
    deadline=time.monotonic()+seconds
    while not predicate():
        if time.monotonic()>deadline: raise AssertionError(what)
        time.sleep(0.01)
def populated():
    try: return "populated 1" in (group/"cgroup.events").read_text().splitlines()
    except FileNotFoundError: return False
# Prepare the actual root-private spool before starting the teardown clock.
spool=tempfile.TemporaryDirectory(prefix="bridge-handoff-transfer-",dir="/run")
m.HANDOFF_ROOT=pathlib.Path(spool.name)/"requests"
m.secure_handoff_directory(m.HANDOFF_ROOT,True)
request=m.HANDOFF_ROOT/m.handoff_identity(commit,artifact); request.mkdir(mode=0o700)
m.update_handoff_result(request,"verified",commit,artifact)
before=(request/"result.json").read_bytes()
try:
    subprocess.run(cmd,check=True,capture_output=True,text=True,timeout=8)
    wait(lambda:(root/"main.pid").exists() and (root/"child.pid").exists(),"worker fixture not ready")
    owner=int((root/"main.pid").read_text()); child=int((root/"child.pid").read_text())
    assert systemctl("show",unit,"--property=MainPID","--value").stdout.strip()==str(owner)
    assert systemctl("show",unit,"--property=ControlGroup","--value").stdout.strip()=="/system.slice/"+unit
    assert "/system.slice/"+unit in pathlib.Path(f"/proc/{child}/cgroup").read_text()
    assert populated()
    # Kill only the actual main process, allowing systemd's real group
    # teardown to begin. The unprivileged child inherited no lock descriptors.
    os.kill(owner,9)
    wait(lambda:(root/"child-terminating").exists(),"did not observe real child during teardown")
    with m._deployment_lock_descriptor(root/"deploy.lock",False,blocking=False):
        with m._deployment_lock_descriptor(root/"rollout.lock",False,blocking=False):
            assert populated(),"old cgroup already vanished before successor check"
            state=systemctl("show",unit,"--property=ActiveState","--value").stdout.strip()
            busy=m.handoff_unit_is_active(unit,True)
            assert populated(),"old child exited during predicate check"
            print(f"real prior worker state={state} populated=1 locks_free=true predicate_busy={busy}",flush=True)
            assert busy,"existing exact handoff predicate permits successor/retirement while prior cgroup populated"
            # A known verified identity cannot allow a transfer merely
            # because the exact lock pair is free.
            try: m.require_quiescent_handoffs(True)
            except RuntimeError as error: assert "quiescence" in str(error),error
            else: raise AssertionError("transfer allowed while verified worker remained populated")
            assert populated(),"old child exited during transfer guard"
            assert (request/"result.json").read_bytes()==before
finally:
    (root/"finish").touch()
    systemctl("stop",unit)
    wait(lambda:not populated(),"fixture cgroup did not empty")
    wait(lambda:not listed(),"fixture unit did not collect")
    collected=systemctl("show",unit,"--property=LoadState","--property=ActiveState","--property=ControlGroup","--property=MainPID","--property=ControlPID")
    print(f"real collected worker show_exit={collected.returncode} properties={collected.stdout.splitlines()}",flush=True)
    assert not m.handoff_unit_is_active(unit,True),"collected empty worker was not quiescent"
    with m._deployment_lock_descriptor(root/"deploy.lock",False,blocking=False):
        with m._deployment_lock_descriptor(root/"rollout.lock",False,blocking=False):
            m.require_quiescent_handoffs(True)
            assert (request/"result.json").read_bytes()==before
    spool.cleanup()
print("exact handoff worker quiescence verified")
`;
    try {
      const result = spawnSync("sudo", ["-n", "/usr/bin/python3", "-c", python, root,
        join(process.cwd(), "scripts/agent-bridge-deploy.py"), String(process.getuid!())],
      { encoding: "utf8", timeout: 25_000 });
      if (result.stdout) console.info(result.stdout.trim());
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("populated=1 locks_free=true predicate_busy=True");
      expect(result.stdout).toContain("exact handoff worker quiescence verified");
    } finally {
      // Even if the Python harness times out, clean only the exact unit
      // derived from our fixture path and positively claimed after absence.
      const claim = join(root, "fixture-unit-owned");
      if (existsSync(claim) && /^agent-bridge-deploy-[1-9][0-9]*\.service$/.test(unit)
        && readFileSync(claim, "utf8") === unit) {
        spawnSync("sudo", ["-n", "/usr/bin/systemctl", "stop", unit], { stdio: "ignore", timeout: 8_000 });
      }
      execFileSync("sudo", ["-n", "/usr/bin/rm", "-rf", "--", root], { stdio: "ignore" });
    }
  }, 30_000,
);

it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "probes the configured managed Node version as the selected nonroot runtime user",
  () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-managed-node-version-"));
    roots.push(root);
    const node = join(root, "node");
    const evidence = join(root, "version-uid");
    const user = execFileSync("/usr/bin/id", ["-un"], { encoding: "utf8" }).trim();
    expect(process.getuid!()).not.toBe(0);
    writeFileSync(node, `#!/usr/bin/bash
set -euo pipefail
printf '%s\n' "$EUID" > "${evidence}"
(( EUID != 0 ))
[[ "$*" == '-p process.versions.node' && -z "\${VERSION_TEST_SECRET:-}" ]]
printf '24.22.1\n'
`, { mode: 0o700 });
    const result = spawnSync("sudo", ["-n", "/usr/bin/env", "VERSION_TEST_SECRET=fixture-value", "/usr/bin/bash", "-c",
      'set -Eeuo pipefail; source "$1"; managed_node_security_floor "$2" /usr/sbin/runuser "$3"',
      "bash", helper, node, user], { encoding: "utf8", timeout: 10_000 });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(evidence, "utf8").trim()).toBe(String(process.getuid!()));
  }, 15_000);
// The actual shared descriptor restore owner needs root to exercise the
// parent-write-disable and mode-000 source contract. Never run this fixture
// against host database paths or units; the dedicated hosted gate has sudo.
it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "restores the exact validated cohort and refuses failed restore or stale-sidecar cleanup", () => {
    const root = mkdtempSync(join("/tmp", "bridge-managed-restore-"));
    const python = String.raw`
import hashlib, importlib.util, os, pathlib, shutil, sqlite3, stat, subprocess, sys
root=pathlib.Path(sys.argv[1]); shell=pathlib.Path(sys.argv[2]); helper=pathlib.Path(sys.argv[3]); uid=int(sys.argv[4]); gid=int(sys.argv[5])
if root.resolve()!=root or root.parent!=pathlib.Path("/tmp") or not root.name.startswith("bridge-managed-restore-") or uid==0:
    raise SystemExit("unsafe restore fixture")
spec=importlib.util.spec_from_file_location("rollout_restore",helper)
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
source_dir=root/"db"; source_dir.mkdir(mode=0o750); os.chown(source_dir,uid,gid)
backup_dir=root/"backups"; backup_dir.mkdir(mode=0o700)
backup_set=backup_dir/"set"; backup_set.mkdir(mode=0o700)
artifact=root/"artifact"; artifact.mkdir(mode=0o700)
source=source_dir/"retained.sqlite"
conn=sqlite3.connect(source); conn.execute("create table retained(value text)"); conn.execute("insert into retained values ('original')"); conn.commit(); conn.close()
os.chown(source,uid,gid); source.chmod(0o640)
original=source.read_bytes(); digest=hashlib.sha256(original).hexdigest()
backup=backup_set/"01-retained.sqlite"; shutil.copyfile(source,backup); os.chown(backup,uid,gid); backup.chmod(0o640)
parent=source_dir.stat()
manifest=artifact/"backup-manifest.tsv"
manifest.write_text("\t".join(m.MANIFEST_COLUMNS)+"\n"+"\t".join(map(str,[0,source,backup,uid,gid,"640",len(original),digest,digest,parent.st_dev,parent.st_ino,uid,gid,"750"]))+"\n")
manifest.chmod(0o600)
manifest_sha=hashlib.sha256(manifest.read_bytes()).hexdigest()
conn=sqlite3.connect(source); conn.execute("update retained set value='migrated'"); conn.commit(); conn.close()
changed=source.read_bytes(); assert changed!=original
source.chmod(0)
wal=pathlib.Path(str(source)+"-wal"); shm=pathlib.Path(str(source)+"-shm")
wal.write_bytes(b"stale fixture WAL"); shm.write_bytes(b"stale fixture SHM")
source_dir.chmod(0o550)
try: m.validate_backup_set(str(manifest),str(backup_set),[str(source)],recover_parent_modes_with_manifest_sha256="0"*64)
except RuntimeError: pass
else: raise AssertionError("wrong receipt digest was accepted")
assert stat.S_IMODE(source_dir.stat().st_mode)==0o550 and source.read_bytes()==changed
validated=m.validate_backup_set(str(manifest),str(backup_set),[str(source)],recover_parent_modes_with_manifest_sha256=manifest_sha)
assert stat.S_IMODE(source_dir.stat().st_mode)==0o750
def restore(extra=None):
    env={"PATH":"/usr/bin:/bin","LC_ALL":"C",**(extra or {})}
    return subprocess.run(["/usr/bin/bash","-c",'source "$1"; shift; managed_restore_backup_rows "$@"',"bash",str(shell),str(helper),str(source)],input=validated+"\n",text=True,capture_output=True,env=env,timeout=15)
failed=restore({"AGENT_BRIDGE_RESTORE_TEST_MODE":"1","AGENT_BRIDGE_RESTORE_TEST_FAIL_STAGE":"after-write-disable"})
assert failed.returncode!=0 and source.read_bytes()==changed and wal.exists() and shm.exists()
assert stat.S_IMODE(source_dir.stat().st_mode)==0o750
# Simulate an invalid sidecar appearing after the contained readback. Its
# failed deletion cannot be mistaken for complete restoration.
wal.unlink(); wal.mkdir()
failed=restore()
assert failed.returncode!=0 and "stale SQLite sidecar removal failed" in failed.stderr
assert wal.is_dir()
wal.rmdir(); wal.write_bytes(b"remaining stale fixture WAL")
result=restore()
assert result.returncode==0,(result.stdout,result.stderr)
assert source.read_bytes()==original and not wal.exists() and not shm.exists()
metadata=source.stat()
assert (metadata.st_uid,metadata.st_gid,stat.S_IMODE(metadata.st_mode))==(uid,gid,0o640)
assert stat.S_IMODE(source_dir.stat().st_mode)==0o750
conn=sqlite3.connect(source.as_uri()+"?mode=ro&immutable=1",uri=True)
assert conn.execute("select value from retained").fetchone()==("original",)
conn.close()
print("actual descriptor restore and stale-sidecar refusal verified")
`;
    try {
      const result = spawnSync("sudo", ["-n", "/usr/bin/python3", "-B", "-c", python, root,
        join(process.cwd(), "scripts/rollout-agent-bridge.sh"), join(process.cwd(), "scripts/rollout-restore.py"),
        String(process.getuid!()), String(process.getgid!())], { encoding: "utf8", timeout: 25_000 });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("actual descriptor restore and stale-sidecar refusal verified");
      console.info(result.stdout.trim());
    } finally {
      spawnSync("sudo", ["-n", "/usr/bin/python3", "-c",
        "import pathlib,shutil,sys;p=pathlib.Path(sys.argv[1]);assert p.parent==pathlib.Path('/tmp') and p.name.startswith('bridge-managed-restore-') and p.resolve()==p;shutil.rmtree(p)",
        root], { stdio: "ignore", timeout: 8_000 });
    }
  }, 35_000);

it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "requires an existing nonzero UID for the fixed managed runtime profile",
  () => {
    const root = mkdtempSync(join("/tmp", "bridge-managed-runtime-identity-"));
    const program = String.raw`
import importlib.util, os, pathlib, pwd, sys, uuid
root=pathlib.Path(sys.argv[1]); runtime_uid=int(sys.argv[3])
assert root.resolve()==root and root.parent==pathlib.Path("/tmp") and root.name.startswith("bridge-managed-runtime-identity-")
assert os.geteuid()==0 and runtime_uid!=0
spec=importlib.util.spec_from_file_location("agent_bridge_deploy",sys.argv[2])
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
runtime=pwd.getpwuid(runtime_uid).pw_name
releases=root/"releases"; releases.mkdir(); previous=releases/("1"*40); previous.mkdir()
current=releases/"current"; current.symlink_to(previous.name)
backup=root/"backup"; backup.mkdir(); logs=root/"logs"; logs.mkdir(); db=root/"fixture.sqlite"; db.touch()
config=root/"rollout.conf"
values={"release_root":str(releases),"current_pointer":str(current),"environment":"fixture","runtime_user":runtime,"node_bin":str(pathlib.Path("/usr/bin/true").resolve()),"backup_dir":str(backup),"log_dir":str(logs),"release_stage_sha256":"0"*64}
values.update({pin:"0"*64 for _,_,pin in m.HELPER_REFRESH_MAP})
def write(user):
    values["runtime_user"]=user
    config.write_text("".join(f"{key}={value}"+chr(10) for key,value in values.items())+"unit=agent-bridge-interactive.service"+chr(10)+f"database={db}"+chr(10))
    config.chmod(0o600)
def refused(user):
    write(user)
    try: m.read_transaction_profile(config)
    except m.RolloutReceiptError as error: assert "managed runtime account must exist and be nonroot" in str(error)
    else: raise AssertionError("invalid managed runtime identity was accepted")
write(runtime)
assert m.read_transaction_profile(config)["values"]["runtime_user"]==runtime
refused("root")
absent="bridge-no-user-"+uuid.uuid4().hex[:8]
try: pwd.getpwnam(absent)
except KeyError: pass
else: raise AssertionError("generated missing account already exists")
refused(absent)
# Test a UID-zero alias without creating or editing a real host account.
lookup=m.pwd.getpwnam
try:
    m.pwd.getpwnam=lambda user: lookup("root") if user=="fixture-root-alias" else lookup(user)
    refused("fixture-root-alias")
finally: m.pwd.getpwnam=lookup
print("managed profile nonzero UID accepted; root, missing and UID-zero alias refused")
`;
    try {
      const result = spawnSync("sudo", ["-n", "/usr/bin/python3", "-B", "-c", program,
        root, join(process.cwd(), "scripts/agent-bridge-deploy.py"), String(process.getuid!())],
      { encoding: "utf8", timeout: 15_000 });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("managed profile nonzero UID accepted; root, missing and UID-zero alias refused");
      console.info(result.stdout.trim());
    } finally {
      spawnSync("sudo", ["-n", "/usr/bin/python3", "-B", "-c",
        "import pathlib,shutil,sys;p=pathlib.Path(sys.argv[1]);assert p.parent==pathlib.Path('/tmp') and p.name.startswith('bridge-managed-runtime-identity-') and p.resolve()==p;shutil.rmtree(p)",
        root], { stdio: "ignore", timeout: 8_000 });
    }
  }, 25_000);

// This qualification is intentionally bounded to entrypoint admission:
// the false runtime cannot initiate any build or host operation.
it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "requires a non-root account for source maintenance while preserving help", () => {
    for (const name of ["install.sh", "upgrade.sh"]) {
      const script = fileURLToPath(new URL("../scripts/" + name, import.meta.url));
      const help = spawnSync("sudo", ["-n", "/bin/bash", script, "--help"], { encoding: "utf8" });
      expect(help.status, help.stderr).toBe(0);
      expect(help.stdout).toContain("Usage:");
      const result = spawnSync("sudo", ["-n", "/usr/bin/env", "NODE_BIN=/usr/bin/false", "/bin/bash", script], { encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("non-root target account");
    }
  },
);

it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "qualifies accepted recovery runtime selection against an isolated immutable artifact", () => {
    const script = String.raw`
import hashlib, importlib.util, io, json, os, pathlib, shutil, stat, sys, tarfile, tempfile
repo=pathlib.Path(sys.argv[1])
spec=importlib.util.spec_from_file_location("deployer", repo/"scripts/agent-bridge-deploy.py")
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
with tempfile.TemporaryDirectory(prefix="bridge-recovery-test-", dir="/run") as directory:
    root=pathlib.Path(directory)
    # The test runner's explicitly installed fixture executable is copied
    # solely into this private test directory, never onto a system PATH.
    node=root/"node"; shutil.copyfile(sys.argv[2],node); node.chmod(0o555)
    alias=root/"node-alias"; alias.symlink_to(node)
    stage_path=root/"release-stage"; shutil.copyfile(repo/"scripts/release-stage.py",stage_path); stage_path.chmod(0o555)
    stage=m.staging_module(stage_path)
    releases=root/"releases"; releases.mkdir(mode=0o755)
    commit="a"*40
    marker=root/"observed"
    files={"package-lock.json":b"lock", "scripts/agent-bridge-install.py":(repo/"scripts/agent-bridge-install.py").read_bytes(),
           "scripts/idle-maintenance.ts":b"", "node_modules/tsx/dist/cli.mjs":(
               "import fs from 'node:fs'; if(process.getuid()!==0 || process.env.VERSION_TEST_SECRET)process.exit(7);"+
               "fs.writeFileSync("+json.dumps(str(marker))+",'observed'); console.error('idle_fence_recovered attempts=1 elapsed_ms=1');").encode()}
    entries=[{"path":p,"size":len(b),"sha256":hashlib.sha256(b).hexdigest()} for p,b in files.items()]
    files["manifest.json"]=json.dumps({"schema_version":1,"commit":commit,"tree":"b"*40,"files":entries,
       "package_lock_sha256":hashlib.sha256(files["package-lock.json"]).hexdigest()}).encode()
    archive=root/"release.tar.gz"
    with tarfile.open(archive,"w:gz") as bundle:
        for name, data in files.items():
            info=tarfile.TarInfo(name); info.size=len(data); info.mode=0o644; bundle.addfile(info,io.BytesIO(data))
    sha=m.digest(archive); stage.stage(archive,releases,commit,sha)
    m.ROLLOUT_CONFIG=root/"rollout.conf"; m.RELEASE_STAGE_HELPER=stage_path
    m.ROLLOUT_CONFIG.write_text("release_root="+str(releases)+"\nnode_bin="+str(root/"runtime-node")+"\nrelease_stage_sha256="+m.digest(stage_path)+"\n")
    m.ROLLOUT_CONFIG.chmod(0o600)
    absent=root/"absent"
    m.trusted_recovery_node=lambda: m.select_trusted_node((absent,alias))
    primary=root/"primary"; primary.symlink_to(root/"missing-target")
    try:
        m.select_trusted_node((primary,alias))
        raise AssertionError("present unverified primary fell through")
    except FileNotFoundError:
        pass
    primary.unlink()
    assert m.select_trusted_node((primary,alias)) == node

    record=root/"record"; record.write_text("fixture"); record.chmod(0o600)
    os.environ["VERSION_TEST_SECRET"]="test-only"
    assert m.run_fence_recovery_helper(commit,"0"*64,record)=="error" and not marker.exists()
    node.chmod(0o775)
    assert m.run_fence_recovery_helper(commit,sha,record)=="error" and not marker.exists()
    node.chmod(0o555)
    assert m.run_fence_recovery_helper(commit,sha,record) is None and marker.read_text()=="observed"
    marker.unlink()
    assert m.run_fence_recovery_helper(commit,sha,record) is None and marker.exists()
    print("verified isolated recovery runtime and exact artifact")
`;
    const result=spawnSync("sudo",["-n","/usr/bin/python3","-I","-c",script,process.cwd(),process.execPath],{encoding:"utf8",timeout:30_000});
    expect(result.status,result.stdout+result.stderr).toBe(0);
    expect(result.stdout).toContain("verified isolated recovery runtime and exact artifact");
  },40_000,
);

it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "keeps runtime tools scoped to the actual nonroot component child", () => {
    const script=String.raw`
import importlib.util,json,os,pathlib,pwd,sys,tempfile
repo=pathlib.Path(sys.argv[1]); account=pwd.getpwuid(int(sys.argv[2])); assert account.pw_uid!=0
spec=importlib.util.spec_from_file_location("activate",repo/"scripts/release-activate.py")
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
with tempfile.TemporaryDirectory(prefix="component-context-",dir="/run") as directory:
    root=pathlib.Path(directory); root.chmod(0o755)
    runtime=root/"runtime"; runtime.mkdir(); os.chown(runtime,account.pw_uid,account.pw_gid)
    node=runtime/"node"; marker=runtime/"runtime-uid"
    node.write_text("#!/bin/bash\nid -u > "+str(marker)+"\n")
    node.chmod(0o755); os.chown(node,account.pw_uid,account.pw_gid)
    release=root/"release"; release.mkdir()
    root_marker=root/"root-observed"
    root_script=release/"root.sh"
    root_script.write_text("#!/bin/bash\nset -e\n[[ -z $NODE_BIN && \":$PATH:\" != *\":"+str(runtime)+":\"* ]]\n[[ -z $NODE_OPTIONS ]]\nprintf '%s' \"$EUID\" > "+str(root_marker)+"\necho host_component_status=no_op\n")
    cursor=release/"cursor.sh"
    cursor.write_text("#!/bin/bash\nset -eu\n[[ \"$EUID\" != 0 && \"$NODE_BIN\" == "+str(node)+" ]]\nnode\necho host_component_status=no_op\n")
    (release/"manifest.json").write_text(json.dumps({"host_components":[{"id":"fixture","installer":"root.sh"},{"id":"cursor-acp","installer":"cursor.sh"}]}))
    os.environ["NODE_BIN"]=str(node); os.environ["PATH"]=str(runtime)+":"+os.environ["PATH"]
    os.environ["NODE_OPTIONS"]="fixture-only"
    os.environ["AGENT_BRIDGE_RUNTIME_USER"]=account.pw_name
    result=m.converge_release_host_components(release)
    assert result["status"]=="no_op" and root_marker.read_text()=="0" and marker.read_text().strip()==str(account.pw_uid)
    try: m._cursor_component_environment(os.environ.copy(),"root")
    except RuntimeError: pass
    else: raise AssertionError("root accepted as runtime component owner")
    print("isolated root and runtime component contexts verified")
`;
    const result=spawnSync("sudo",["-n","/usr/bin/python3","-I","-c",script,process.cwd(),String(process.getuid!())],{encoding:"utf8",timeout:20_000});
    expect(result.status,result.stdout+result.stderr).toBe(0);
    expect(result.stdout).toContain("isolated root and runtime component contexts verified");
  },30_000,
);

it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "requires existing current under the actual root deployment lock before upgrade effects", () => {
    const script=String.raw`
import fcntl,importlib.util,json,os,pathlib,shutil,sys,tempfile
repo=pathlib.Path(sys.argv[1])
spec=importlib.util.spec_from_file_location("deployer",repo/"scripts/agent-bridge-deploy.py")
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
with tempfile.TemporaryDirectory(prefix="existing-current-test-",dir="/run") as directory:
    root=pathlib.Path(directory); assert os.geteuid()==0
    m.DEPLOY_LOCK=root/"deploy.lock"; m.ROLLOUT_CONFIG=root/"rollout.conf"
    m.PROTECTED_APPLIANCE_ROOT=root/"absent-platform"; m.PROTECTED_CONTROL_UNIT=root/"absent-control.service"
    m.RELEASE_ACTIVATE_HELPER=root/"activation"; m.RELEASE_STAGE_HELPER=root/"stage"
    m.HANDOFF_ROOT=root/"handoffs"
    for path,source in [(m.RELEASE_ACTIVATE_HELPER,"release-activate.py"),(m.RELEASE_STAGE_HELPER,"release-stage.py")]:
        shutil.copyfile(repo/"scripts"/source,path); path.chmod(0o555)
    releases=root/"releases"; current=releases/"current"; prior="a"*40
    previous=releases/prior
    m.ROLLOUT_CONFIG.write_text("release_root="+str(releases)+"\ncurrent_pointer="+str(current)+
        "\nactivation_helper_sha256="+m.digest(m.RELEASE_ACTIVATE_HELPER)+"\nenvironment=fixture\n")
    m.ROLLOUT_CONFIG.chmod(0o600)
    fixture_archive=root/"archive"; fixture_archive.write_bytes(b"fixture")
    effects=[]
    def staged(*args):
        # This is the real existing lock owner, with only deployment effects
        # replaced by a marker. The same inode excludes another opener.
        fd=os.open(m.DEPLOY_LOCK,os.O_RDWR)
        try:
            try: fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
            except BlockingIOError: pass
            else: raise AssertionError("preflight ran outside deployment lock")
        finally: os.close(fd)
        effects.append("stage");return "fixture"
    m._run_deployment=staged
    m.validate_archive=lambda *a: ("b"*40,"c"*64,None)
    def refuse(operation):
        try: operation()
        except RuntimeError as error: assert "upgrade requires an existing verified current release" in str(error),error
        else: raise AssertionError("invalid current admitted")
    refuse(lambda:m.run_deployment(fixture_archive,None)); assert not releases.exists() and not effects
    releases.mkdir(); previous.mkdir()
    (previous/"manifest.json").write_text(json.dumps({"schema_version":1,"commit":prior}))
    (previous/"manifest.json").chmod(0o444); previous.chmod(0o555)
    refuse(lambda:m.accept_handoff(fixture_archive,None,None)); assert not m.HANDOFF_ROOT.exists() and not effects
    current.symlink_to(previous)
    refuse(lambda:m.run_deployment(fixture_archive,None)); assert not effects
    current.unlink(); current.symlink_to(prior)
    assert m.run_deployment(fixture_archive,None)=="fixture" and effects==["stage"]
    print("existing current and exact root deployment lock verified")
`;
    const result=spawnSync("sudo",["-n","/usr/bin/python3","-I","-c",script,process.cwd()],{encoding:"utf8",timeout:15_000});
    expect(result.status,result.stdout+result.stderr).toBe(0);
    expect(result.stdout).toContain("existing current and exact root deployment lock verified");
  },25_000,
);

it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "reads the exact protected release across physical root transfer using inherited locks", () => {
    const script=String.raw`
import hashlib,importlib.util,io,json,os,pathlib,pwd,shutil,subprocess,sys,tarfile,tempfile,uuid
repo=pathlib.Path(sys.argv[1]); account=pwd.getpwuid(int(sys.argv[2]))
spec=importlib.util.spec_from_file_location("deployer",repo/"scripts/agent-bridge-deploy.py")
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
with tempfile.TemporaryDirectory(prefix="protected-transfer-test-",dir="/run") as directory:
    root=pathlib.Path(directory); assert os.geteuid()==0 and account.pw_uid!=0
    m.DEPLOY_LOCK=root/"deploy.lock"; m.ROLLOUT_LOCK=root/"rollout.lock"; m.ROLLOUT_CONFIG=root/"rollout.conf"
    m.RELEASE_STAGE_HELPER=root/"stage"; m.RELEASE_ACTIVATE_HELPER=root/"activation"
    for path,source in [(m.RELEASE_STAGE_HELPER,"release-stage.py"),(m.RELEASE_ACTIVATE_HELPER,"release-activate.py")]:
        shutil.copyfile(repo/"scripts"/source,path); path.chmod(0o555)
    pair=[os.open(path,os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600) for path in (m.DEPLOY_LOCK,m.ROLLOUT_LOCK)]
    for fd in pair: subprocess.run(["/usr/bin/flock","--exclusive","--nonblock",str(fd)],pass_fds=(fd,),check=True)
    releases=root/"agent-bridge"/"releases"; releases.mkdir(parents=True)
    other=root/"agent-bridge.previous"/"releases"
    current=releases/"current"; prior="a"*40; candidate="b"*40
    stage=m.staging_module(m.RELEASE_STAGE_HELPER)
    def staged(commit):
        files={"package-lock.json":b"lock","dist/main.js":commit.encode()}
        entries=[{"path":p,"size":len(b),"sha256":hashlib.sha256(b).hexdigest()} for p,b in files.items()]
        files["manifest.json"]=json.dumps({"schema_version":1,"commit":commit,"tree":"c"*40,"files":entries,
            "package_lock_sha256":hashlib.sha256(files["package-lock.json"]).hexdigest()}).encode()
        archive=root/(commit+".tar.gz")
        with tarfile.open(archive,"w:gz") as bundle:
            for name,data in files.items():
                info=tarfile.TarInfo(name); info.size=len(data); info.mode=0o644; bundle.addfile(info,io.BytesIO(data))
        sha=m.digest(archive); stage.stage(archive,releases,commit,sha)
        return sha
    prior_sha=staged(prior); candidate_sha=staged(candidate)
    current.symlink_to(prior)
    config={"release_root":str(releases),"current_pointer":str(current),"release_stage_sha256":m.digest(m.RELEASE_STAGE_HELPER),
        "activation_helper_sha256":m.digest(m.RELEASE_ACTIVATE_HELPER),"environment":"fixture","log_dir":str(root/"var-log"/"logs")}
    # Ubuntu ships /var/log group-writable (root:syslog 0775).
    logs=root/"var-log"/"logs"; logs.parent.mkdir(); logs.parent.chmod(0o775); logs.mkdir(mode=0o700); sentinel=logs/".rollout-in-progress"
    def set_config(managed):
        values=dict(config)
        if managed:
            values.update({"runtime_user":account.pw_name,"node_bin":str(pathlib.Path("/usr/bin/true").resolve(strict=True)),"backup_dir":str(root/"backups"),
                "log_dir":str(logs),"unit":"agent-bridge-bot.service","database":str(root/"data.db")})
            for key in ("release_root","node_bin","backup_dir","log_dir","database"):
                assert os.path.realpath(values[key])==values[key],f"noncanonical fixture {key}"
            for _,_,pin in m.HELPER_REFRESH_MAP: values.setdefault(pin,"d"*64)
        else: values["project_dir"]=str(root/"legacy")
        m.ROLLOUT_CONFIG.write_text("".join(f"{k}={v}\n" for k,v in values.items())); m.ROLLOUT_CONFIG.chmod(0o600)
    # Actual separate Python invocation with the pair inherited from the
    # external flock owner, not a mocked lock or a reacquiring reader.
    child="""
import importlib.util,json,pathlib,sys
spec=importlib.util.spec_from_file_location("deployer",sys.argv[1]);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
root=pathlib.Path(sys.argv[2]);m.DEPLOY_LOCK=root/"deploy.lock";m.ROLLOUT_LOCK=root/"rollout.lock";m.ROLLOUT_CONFIG=root/"rollout.conf"
m.RELEASE_STAGE_HELPER=root/"stage";m.RELEASE_ACTIVATE_HELPER=root/"activation";m.HANDOFF_ROOT=root/"handoffs"
assert not hasattr(m,"read_protected_rollout_transfer"),"incomplete compatibility floor remains callable"
result=m.read_quiescent_protected_rollout_transfer(int(sys.argv[3]),int(sys.argv[4]));print(json.dumps(result))
"""
    def read(fds=pair,success=True):
        before=m.ROLLOUT_CONFIG.read_bytes()
        result=subprocess.run([sys.executable,"-I","-c",child,str(repo/"scripts/agent-bridge-deploy.py"),str(root),*map(str,fds)],
            pass_fds=tuple(fds),capture_output=True,text=True,timeout=10)
        assert m.ROLLOUT_CONFIG.read_bytes()==before
        if success:
            assert result.returncode==0,result.stderr
            return json.loads(result.stdout)
        assert result.returncode!=0 and not result.stdout,result.stdout+result.stderr
    receipt=root/"rollout-transaction"/"receipt.json"
    set_config(False)
    baseline=read(); assert baseline["activeCommit"]==prior and baseline["archiveSha256"]==prior_sha and baseline["mode"]=="legacy"
    assert all(set(baseline[key])=={"device","inode"} and all(isinstance(value,str) and value.isdecimal() for value in baseline[key].values())
        for key in ("releaseRootIdentity","currentIdentity","activeReleaseIdentity"))
    data=releases/prior/"dist/main.js"; original=data.read_bytes(); data.chmod(0o644); data.write_bytes(b"tampered"); data.chmod(0o444)
    read(success=False); data.chmod(0o644); data.write_bytes(original); data.chmod(0o444)
    assert read()==baseline
    assert not receipt.parent.exists() and not (root/"handoffs").exists()
    m.HANDOFF_ROOT=root/"handoffs"
    m.secure_handoff_directory(m.HANDOFF_ROOT,True)
    request=m.HANDOFF_ROOT/m.handoff_identity(prior,prior_sha); request.mkdir(mode=0o700)
    m.update_handoff_result(request,"accepted",prior,prior_sha)
    pending_handoff=(request/"result.json").read_bytes(); read(success=False)
    assert (request/"result.json").read_bytes()==pending_handoff
    m.update_handoff_result(request,"failed",prior,prior_sha); read(success=False)
    m.update_handoff_result(request,"verified",prior,prior_sha)
    legacy_handoff=(request/"result.json").read_bytes()
    assert read()==baseline and (request/"result.json").read_bytes()==legacy_handoff
    sentinel.write_text("pending"); read(success=False); sentinel.unlink()
    sentinel.symlink_to(logs/"absent"); read(success=False); sentinel.unlink()
    logs.rmdir(); read(success=False); logs.mkdir(mode=0o700)
    logs.chmod(0o770); read(success=False); logs.chmod(0o700)
    os.chown(logs,account.pw_uid,-1); read(success=False); os.chown(logs,0,-1)
    moved=logs.with_name("moved"); logs.rename(moved); logs.symlink_to(moved); read(success=False); logs.unlink(); moved.rename(logs)
    other.parent.mkdir(); missing=root/"temporarily-missing"; releases.rename(missing); read(success=False); missing.rename(other)
    assert read()==dict(baseline,releaseRoot=str(other))
    releases.mkdir(); read(success=False); releases.rmdir()
    other.rename(releases); other.parent.rmdir()
    other.parent.symlink_to(releases.parent); read(success=False); other.parent.unlink()
    fd=os.open(m.DEPLOY_LOCK,os.O_RDWR)
    try: read([fd,pair[1]],False); read(list(reversed(pair)),False)
    finally: os.close(fd)
    set_config(True); receipt.parent.mkdir(); read(success=False)
    record={"version":1,"transactionId":str(uuid.uuid4()),"phase":"accepted","previousCommit":prior,"candidateCommit":candidate,
       "artifactSha256":candidate_sha,"roles":[{"databaseIndex":0,"role":"interactive"}],"precontainmentManifestSha256":"e"*64,
       "backupManifestSha256":"f"*64,"activeCommit":candidate,"acceptedAt":"2026-12-27T00:00:00+00:00","outcome":"deployed"}
    def publish(value):
        receipt.write_text(json.dumps(value)); receipt.chmod(0o644)
    publish(record); read(success=False)
    current.unlink(); current.symlink_to(candidate)
    accepted=read(); assert accepted["activeCommit"]==candidate and accepted["archiveSha256"]==candidate_sha and accepted["mode"]=="accepted"
    sentinel.write_text("legacy pending"); read(success=False); sentinel.unlink()
    publish(dict(record,artifactSha256="0"*64)); read(success=False)
    publish(dict(record,phase="verifying",activeCommit=None,acceptedAt=None,outcome=None))
    pending=receipt.read_bytes(); read(success=False); assert receipt.read_bytes()==pending
    publish(dict(record,outcome="rolled_back",activeCommit=prior)); current.unlink(); current.symlink_to(prior)
    accepted=read(); assert accepted["activeCommit"]==prior and accepted["archiveSha256"]==prior_sha and accepted["mode"]=="accepted"
    other.parent.mkdir(); releases.rename(other)
    assert read()==dict(accepted,releaseRoot=str(other))
    releases.mkdir(); read(success=False); releases.rmdir()
    other.rename(releases)
    assert not (root/"rollout-transaction-private").exists() and (request/"result.json").read_bytes()==legacy_handoff
    for fd in pair: os.close(fd)
    print("exact inherited protected transfer identity verified")
`;
    const result=spawnSync("sudo",["-n","/usr/bin/python3","-I","-c",script,process.cwd(),String(process.getuid!())],{encoding:"utf8",timeout:35_000});
    expect(result.status,result.stdout+result.stderr).toBe(0);
    expect(result.stdout).toContain("exact inherited protected transfer identity verified");
  },45_000,
);

it.runIf(process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "executes exact pinned private projection bytes and binds effective nonsecret runtime inputs", () => {
    const script=String.raw`
import hashlib,importlib.util,json,os,pathlib,pwd,shutil,subprocess,sys,tempfile,types
repo=pathlib.Path(sys.argv[1]); account=pwd.getpwuid(int(sys.argv[2]))
spec=importlib.util.spec_from_file_location("deployer",repo/"scripts/agent-bridge-deploy.py")
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
with tempfile.TemporaryDirectory(prefix="protected-desk-projection-",dir="/run") as directory:
    root=pathlib.Path(directory); assert os.geteuid()==0 and account.pw_uid>0
    m.PROTECTED_APPLIANCE_ROOT=root/"appliance"
    source=m.PROTECTED_APPLIANCE_ROOT/"src/appliance/protected-desk-runtime.py"; source.parent.mkdir(parents=True)
    manifest=m.PROTECTED_APPLIANCE_ROOT/"PLATFORM-APPLIANCE-MANIFEST.json"
    release=root/"release"; helper=release/"scripts/rollout-agent-bridge.sh"; helper.parent.mkdir(parents=True)
    shutil.copyfile(repo/"scripts/rollout-agent-bridge.sh",helper); helper.chmod(0o555)
    helper.parent.chmod(0o555); release.chmod(0o555)
    old_release=root/"prior"; old_helper=old_release/"scripts/rollout-agent-bridge.sh"; old_helper.parent.mkdir(parents=True)
    old_source=helper.read_text()
    start=old_source.index("      # Only the private Desk input projection")
    end=old_source.index("      [[ -n \"$value\"",start)
    old_helper.write_text(old_source[:start]+old_source[end:])
    old_helper.chmod(0o555); old_helper.parent.chmod(0o555); old_release.chmod(0o555)
    project=root/"workspace"; project.mkdir(); db=root/"bridge.sqlite"; db.touch()
    current=root/"releases/current"; node=str(pathlib.Path("/usr/bin/true").resolve(strict=True))
    inputs={key:str(root/(key+".env")) for key in ("workspaceEnv","sharedEnv","interactiveEnv","releaseEnv","hostBotEnv")}
    for path in inputs.values(): pathlib.Path(path).touch()
    pathlib.Path(inputs["sharedEnv"]).write_text("AGENT_BRIDGE_INSTALLATION_ID=fixture-installation\n"+
        "AGENT_BRIDGE_MAX_CONCURRENT_EXECUTIONS=2\nAGENT_BRIDGE_EXECUTION_COORDINATION_DB_PATH="+str(db)+"\n"+
        "BRIDGE_EXECUTION_MODE=shared-value\nBRIDGE_PROVIDER_LOCK=\nCODEX_API_KEY=synthetic-ignored\n")
    pathlib.Path(inputs["releaseEnv"]).write_text("BRIDGE_CURRENT_RELEASE_DIR="+str(current)+"\n")
    selected={"BRIDGE_PROJECT_DIR":str(project),"BRIDGE_ACP_WORKSPACE_ROOT":str(project),"DB_PATH":str(db),"NODE_BIN":node,
        "INTERACTIVE_CLI_CHAIN":"codex,claude","INTERACTIVE_DEFAULT_CLI":"codex","BRIDGE_EXECUTION_MODE":"selected-value",
        "CODEX_API_KEY":"synthetic-not-exported"}
    def install_projection(selection):
        # Synthetic producer output, not a second Platform resolver. Verify
        # the exact generated fixed entry and manifest trust boundary here.
        data=("PROTECTED_DESK_RUNTIME_INPUTS="+repr(inputs)+"\ndef resolve_installed_protected_desk_runtime():\n    return "+repr(selection)+"\n").encode()
        source.write_bytes(data); source.chmod(0o600)
        pin=hashlib.sha256(data).hexdigest()
        manifest.write_text(json.dumps({"schemaVersion":1,"kind":"platform-appliance-component",
            "repository":"fixture/appliance","sourceCommitSha":"a"*40,
            "artifactId":"b"*64,"archiveSha256":"b"*64,"protectedDeskRuntimeProjectionSha256":pin}))
        manifest.chmod(0o600)
        return pin,data
    pin,data=install_projection(selected)
    m.DEPLOY_LOCK=root/"deploy.lock"; m.ROLLOUT_LOCK=root/"rollout.lock"
    profile={"config":root/"rollout.conf","current":current,"databases":[str(db)],
        "values":{"runtime_user":account.pw_name,"node_bin":node}}
    inventory={"primaryByUnit":{"agent-bridge-bot.service":str(db)}}
    actual_run=m.subprocess.run
    def fixture_run(argv,*args,**kwargs):
        if argv[:3]==["/usr/bin/systemctl","show","agent-bridge-bot.service"]:
            return types.SimpleNamespace(returncode=0,stdout="User="+account.pw_name+"\nGroup=\n")
        return actual_run(argv,*args,**kwargs)
    m.subprocess.run=fixture_run
    with m._deployment_lock_descriptor(m.DEPLOY_LOCK,True) as deploy_fd:
        with m._deployment_lock_descriptor(m.ROLLOUT_LOCK,True) as rollout_fd:
            owner=m.RolloutReceiptStore(profile,((m.DEPLOY_LOCK,deploy_fd),(m.ROLLOUT_LOCK,rollout_fd)))
            try: m.read_protected_desk_binding(owner,old_release,inventory)
            except RuntimeError as error: assert "inherited runtime unverified" in str(error),error
            else: raise AssertionError("prior parser unexpectedly accepts new empty-lock convention")
            binding=m.read_protected_desk_binding(owner,release,inventory)
            assert binding["projectionSha256"]==pin and binding["platformArtifact"]=="b"*64
            assert binding["uid"]==account.pw_uid and binding["gid"]==account.pw_gid
            env=binding["environment"]
            assert env["BRIDGE_EXECUTION_MODE"]=="selected-value" and env["AGENT_BRIDGE_INSTALLATION_ID"]=="fixture-installation"
            assert env["AGENT_BRIDGE_MAX_CONCURRENT_EXECUTIONS"]=="2" and env["AGENT_BRIDGE_EXECUTION_COORDINATION_DB_PATH"]==str(db)
            assert env["BRIDGE_CURRENT_RELEASE_DIR"]==str(current) and "CODEX_API_KEY" not in env and "synthetic" not in json.dumps(binding)
            def refuse():
                try: m.read_protected_desk_binding(owner,release,inventory)
                except RuntimeError: pass
                else: raise AssertionError("unverified protected projection admitted")
            source.write_bytes(data+b"# changed"); refuse(); source.write_bytes(data)
            source.chmod(0o644); refuse(); source.chmod(0o600)
            install_projection(dict(selected,DB_PATH=str(root/"other.sqlite"))); refuse()
            install_projection(selected)
            assert m.read_protected_desk_binding(owner,release,inventory)==binding
    m.subprocess.run=actual_run
    print("pinned protected projection and exact inherited runtime verified")
`;
    const result=spawnSync("sudo",["-n","/usr/bin/python3","-I","-B","-c",script,process.cwd(),String(process.getuid!())],{encoding:"utf8",timeout:25_000});
    expect(result.status,result.stdout+result.stderr).toBe(0);
    expect(result.stdout).toContain("pinned protected projection and exact inherited runtime verified");
  },35_000,
);


it("enables the existing supervised schedule capability in the fixed standalone ACP socket template", () => {
  const template = readFileSync(join(process.cwd(), "systemd/agent-bridge-desk-acp@.service"), "utf8");
  expect(template).toMatch(/^Environment=BRIDGE_OUTWARD_DEFERRED_CAPACITY_ENABLED=1$/m);
});

it("runs the socket service and env-node tool under the configured runtime Node PATH", () => {
  const root = mkdtempSync(join(tmpdir(), "desk-socket-node-path-"));
  roots.push(root);
  const nodeDir = join(root, "node-bin");
  const decoyDir = join(root, "decoy");
  mkdirSync(nodeDir);
  mkdirSync(decoyDir);
  mkdirSync(join(root, "dist/acpServer"), { recursive: true });
  const calls = join(root, "node-calls");
  writeFileSync(join(nodeDir, "node"), `#!/usr/bin/bash
printf '%s\\n' "$*" >> "${calls}"
exec "${process.execPath}" "$@"
`, { mode: 0o700 });
  writeFileSync(join(decoyDir, "node"), "#!/usr/bin/bash\nexit 67\n", { mode: 0o700 });
  writeFileSync(join(root, "provider"), "#!/usr/bin/env node\nconsole.log('fixture provider reached configured Node');\n", { mode: 0o700 });
  writeFileSync(join(root, "dist/acpServer/stdio.js"), `
const result = require("node:child_process").spawnSync("./provider", [], {stdio:"inherit"});
process.exit(result.status ?? 1);
`);
  // Interpret the actual machine-consumed ExecStart shell command, applying
  // systemd's literal-dollar escape. No service or privilege changes.
  const template = readFileSync(join(process.cwd(), "systemd/agent-bridge-desk-acp@.service"), "utf8");
  const shellCommand = /^ExecStart=\/usr\/bin\/bash -c '([^']+)'$/m.exec(template)?.[1];
  expect(shellCommand).toBeTruthy();
  const result = spawnSync("/usr/bin/bash", ["-c", shellCommand!.replaceAll("$$", "$")], {
    cwd: root, encoding: "utf8", timeout: 5_000,
    env: { PATH: decoyDir + ":/usr/bin:/bin", HOME: root, NODE_BIN: join(nodeDir, "node"), BRIDGE_ROOT_DIR: root },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("fixture provider reached configured Node");
  expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["./dist/acpServer/stdio.js", "./provider"]);
});
