import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const helper = readFileSync(new URL("../scripts/rollout-agent-bridge.sh", import.meta.url), "utf8");
// Execute the actual containment owner and its supporting functions, not a
// reimplementation. The existing separate SQLite-holder proof is represented
// only by a marker here; full rollout fixtures exercise that owner as before.
const owner = helper.slice(helper.indexOf("# Service-unit containment does not"), helper.indexOf("recontain_after_recovery_failure()"));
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
${owner}
contain_sqlite_writers() { printf '%s\\n' holder-proof >> "$artifact_dir/actions"; }
if stop_and_verify_all_services; then printf '%s\\n' backup-allowed >> "$artifact_dir/actions"; else exit 1; fi
`, "--", root, cgroups, manager, actual ? "real" : "fixture"], {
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
