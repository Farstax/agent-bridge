import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { actions, cleanupRoots, createFixture, executable, prepareImmutableRelease, rewriteConfig, runRollout } from "./support/rolloutFixture";

afterEach(cleanupRoots);

it.each(["enabled", "disabled", "override"])("guarded rollout contains the optional remote MCP writer (%s)", (mode) => {
  const fixture = createFixture();
  const parent = "agent-bridge-interactive.service", remote = "agent-bridge-remote-mcp.service";
  const template = readFileSync(new URL("../systemd/agent-bridge-remote-mcp.service", import.meta.url), "utf8");
  const source = join(fixture.project, "src/mcp/http.ts");
  mkdirSync(dirname(source), { recursive: true });
  writeFileSync(source, "// optional remote MCP host fixture\n");
  writeFileSync(join(fixture.project, "systemd", remote), template);
  const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
  rewriteConfig(fixture, lines => [...lines.filter(line => !line.startsWith("unit=") && !line.startsWith("database=")), "unit=" + parent, "database=" + fixture.dbPaths[3]]);
  const fragment = join(fixture.root, "systemd", remote);
  mkdirSync(dirname(fragment), { recursive: true });
  writeFileSync(fragment, template.replaceAll("BRIDGE_MCP_PARENT_UNIT", parent).replaceAll("BRIDGE_MCP_PARENT_DEFAULTS", parent.replace(".service", "")).replaceAll("BRIDGE_MCP_CURRENT_POINTER", currentPointer).replaceAll("BRIDGE_USER", "rollout-test"), { mode: 0o644 });
  const defaults = join(fixture.envDir, "agent-bridge-remote-mcp");
  writeFileSync(defaults, "BRIDGE_MCP_HTTP_CONFIG=" + join(fixture.root, "remote.json") + "\nBRIDGE_ACP_WORKSPACE_ROOT=" + fixture.root + "\n" + (mode === "override" ? "DB_PATH=" + fixture.dbPaths[0] + "\n" : ""), { mode: 0o600 });
  const cgroup = join(fixture.cgroupRoot, "agent-bridge-test", remote);
  mkdirSync(cgroup, { recursive: true });
  writeFileSync(join(cgroup, "cgroup.procs"), "");
  writeFileSync(fixture.stateFile, parent + "\n" + remote + "\n");

  // Extend the shared fake systemd only for the new auxiliary dependency.
  const systemctl = join(fixture.root, "bin/systemctl");
  renameSync(systemctl, systemctl + ".base");
  executable(systemctl, `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == show && "$2" == ${remote} ]]; then
  case "$3" in
    --property=PartOf) echo ${parent}; exit 0 ;;
    --property=User) echo rollout-test; exit 0 ;;
    --property=EnvironmentFiles)
      printf '%s\\n' '${fixture.envDir}/agent-bridge-shared (ignore_errors=yes)' '${fixture.envDir}/agent-bridge-release (ignore_errors=no)' '${fixture.envDir}/agent-bridge-interactive (ignore_errors=no)' '${defaults} (ignore_errors=no)'
      exit 0 ;;
  esac
fi
if [[ "$1" == is-enabled && "${mode}" == enabled ]]; then
  if [[ "$*" == 'is-enabled --quiet ${remote}' ]]; then exit 0; fi
fi
"${systemctl}.base" "$@"
if [[ "$1" == start && "$*" == "start ${parent}" && "${mode}" == enabled ]]; then printf '%s\\n' "${remote}" >> "${fixture.stateFile}"; fi
`);
  const result = runRollout(fixture);
  const output = result.stdout + "\n" + result.stderr;
  if (mode === "override") {
    expect(result.status, output).not.toBe(0);
    expect(output).toContain("unsupported remote MCP defaults assignment");
    expect(actions(fixture)).not.toContain("systemctl:stop");
  } else {
    expect(result.status, output).toBe(0);
    expect(actions(fixture)).toContain("systemctl:stop " + parent + " " + remote);
    const artifacts = readFileSync(join(fixture.logDir, "latest"), "utf8").trim();
    const evidence = JSON.parse(readFileSync(join(artifacts, "containment-evidence.json"), "utf8"));
    expect(evidence.units.map((entry: { unit: string }) => entry.unit)).toContain(remote);
    const postStart = JSON.parse(readFileSync(join(artifacts, "post-start-evidence.json"), "utf8"));
    expect(postStart.databases).toHaveLength(1);
    expect(readFileSync(fixture.stateFile, "utf8").includes(remote)).toBe(mode === "enabled");
  }
}, 30_000);
