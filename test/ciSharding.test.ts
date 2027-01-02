import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// #1318: hosted PR CI runs the suite as four native Vitest shards with two
// workers each; the required "Test & Typecheck" check is a fail-closed fan-in.
const root = fileURLToPath(new URL("..", import.meta.url));
const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
const release = readFileSync(join(root, ".github/workflows/release-artifact.yml"), "utf8");
const qualifyLocal = join(root, "scripts/qualify-local.sh");

function jobBlock(id: string): string {
  const start = ci.indexOf(`\n  ${id}:\n`);
  if (start < 0) throw new Error(`job ${id} missing`);
  const next = ci.slice(start + 1).search(/\n  [a-z][\w-]*:\n/);
  return next < 0 ? ci.slice(start) : ci.slice(start, start + 1 + next);
}

function gateScript(): string {
  const block = jobBlock("test");
  const marker = "        run: |\n";
  const at = block.indexOf(marker);
  if (at < 0) throw new Error("gate script missing");
  const lines: string[] = [];
  for (const line of block.slice(at + marker.length).split("\n")) {
    if (line.trim() !== "" && !line.startsWith("          ")) break;
    lines.push(line.slice(10));
  }
  return lines.join("\n");
}

function runGate(needs: unknown) {
  return spawnSync("bash", ["-c", gateScript()], {
    encoding: "utf8",
    env: { ...process.env, NEEDS_JSON: JSON.stringify(needs) },
  });
}

const tmp = mkdtempSync(join(tmpdir(), "ci-sharding-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function runQualify(env: Record<string, string>) {
  const bin = join(tmp, "bin");
  spawnSync("mkdir", ["-p", bin]);
  const log = join(tmp, `npm-${Math.random()}.log`);
  writeFileSync(join(bin, "npm"), `#!/bin/sh\necho "npm $*" >> "${log}"\n`);
  chmodSync(join(bin, "npm"), 0o755);
  const result = spawnSync("bash", [qualifyLocal], {
    encoding: "utf8",
    // Hosted shard jobs export these variables; never inherit them here.
    env: { ...process.env, AGENT_BRIDGE_QUALIFY_SCOPE: "", AGENT_BRIDGE_TEST_SHARD: "", RUN_NSPAWN_QUALIFICATION: "", AGENT_BRIDGE_TEST_REPORT: "", GITHUB_ACTIONS: "", RUNNER_ENVIRONMENT: "", GITHUB_REPOSITORY: "", PATH: `${bin}:${process.env.PATH}`, ...env },
  });
  let calls: string[] = [];
  try { calls = readFileSync(log, "utf8").trim().split("\n"); } catch { /* no npm calls */ }
  return { result, calls };
}

describe("sharded hosted PR CI (#1318, #1531)", () => {
  it("runs four ordinary native Vitest shards with the default two workers", () => {
    const shard = jobBlock("test-shard");
    expect(shard).toContain("shard: [1, 2, 3, 4]");
    expect(shard).toContain("fail-fast: false");
    expect(shard).toContain('AGENT_BRIDGE_TEST_SHARD: "${{ matrix.shard }}/4"');
    expect(shard).toContain("AGENT_BRIDGE_QUALIFY_SCOPE: tests");
    expect(shard).not.toContain("RUN_NSPAWN_QUALIFICATION");
    expect(shard).not.toContain("systemd-container");
    expect(shard).toContain('test "$(git rev-parse HEAD)" = "${EXPECTED_SHA}"');
    expect(shard).toContain("github.event.pull_request.draft == false");
    expect(ci).not.toContain("AGENT_BRIDGE_TEST_MAX_WORKERS");
  });

  it("runs real nspawn/OOM qualification once at the exact head through the shared gate", () => {
    const nspawn = jobBlock("nspawn-qualification");
    expect(nspawn).toContain('RUN_NSPAWN_QUALIFICATION: "1"');
    expect(nspawn).toContain("AGENT_BRIDGE_QUALIFY_SCOPE: nspawn");
    expect(nspawn).toContain("systemd-container");
    expect(nspawn).toContain("npm run qualify:local");
    expect(nspawn).toContain('test "$(git rev-parse HEAD)" = "${EXPECTED_SHA}"');
    expect(nspawn).toContain("github.event.pull_request.draft == false");
  });

  it("runs typecheck and architecture lint once at the exact head", () => {
    const stat = jobBlock("static");
    expect(stat).toContain("AGENT_BRIDGE_QUALIFY_SCOPE: static");
    expect(stat).toContain("npm run qualify:local");
    expect(stat).toContain('test "$(git rev-parse HEAD)" = "${EXPECTED_SHA}"');
    expect(stat).toContain("github.event.pull_request.draft == false");
  });

  it("keeps the required Test & Typecheck check as an always-run fan-in of every qualification job", () => {
    const gate = jobBlock("test");
    expect(gate).toContain("name: Test & Typecheck");
    expect(gate).toContain("needs: [test-shard, nspawn-qualification, static, archive-smoke]");
    expect(gate).toMatch(/if: always\(\) && \(github\.event_name != 'pull_request' \|\| github\.event\.pull_request\.draft == false\)/);
    expect(gate).toContain("NEEDS_JSON: ${{ toJSON(needs) }}");
    expect(ci).toContain("cancel-in-progress: true");
  });

  it("passes the gate only when every qualification job succeeded", () => {
    expect(runGate({ "test-shard": { result: "success" }, "nspawn-qualification": { result: "success" }, static: { result: "success" }, "archive-smoke": { result: "success" } }).status).toBe(0);
  });

  it.each(["failure", "cancelled", "skipped"])("fails the gate closed when a qualification job is %s", (bad) => {
    expect(runGate({ "test-shard": { result: bad }, "nspawn-qualification": { result: "success" }, static: { result: "success" }, "archive-smoke": { result: "success" } }).status).not.toBe(0);
    expect(runGate({ "test-shard": { result: "success" }, "nspawn-qualification": { result: "success" }, static: { result: bad }, "archive-smoke": { result: "success" } }).status).not.toBe(0);
    expect(runGate({ "test-shard": { result: "success" }, "nspawn-qualification": { result: "success" }, static: { result: "success" }, "archive-smoke": { result: bad } }).status).not.toBe(0);
    expect(runGate({ "test-shard": { result: "success" }, "nspawn-qualification": { result: bad }, static: { result: "success" }, "archive-smoke": { result: "success" } }).status).not.toBe(0);
  });

  it("fails the gate closed when an expected job is missing", () => {
    expect(runGate({ "test-shard": { result: "success" }, "nspawn-qualification": { result: "success" }, static: { result: "success" } }).status).not.toBe(0);
    expect(runGate({ "test-shard": { result: "success" }, static: { result: "success" } }).status).not.toBe(0);
    expect(runGate({ static: { result: "success" } }).status).not.toBe(0);
    expect(runGate({}).status).not.toBe(0);
  });

  it("keeps release qualification unsharded and evaluated by the same check name", () => {
    expect(release).toContain("npm run qualify:local");
    expect(release).not.toContain("AGENT_BRIDGE_TEST_SHARD");
    expect(release).not.toContain("AGENT_BRIDGE_QUALIFY_SCOPE");
    expect(release).toContain('job.name === "Test & Typecheck"');
  });
});

describe("qualify-local scopes (#1318)", () => {
  it("runs only the requested Vitest shard for the tests scope", () => {
    const { result, calls } = runQualify({ AGENT_BRIDGE_QUALIFY_SCOPE: "tests", AGENT_BRIDGE_TEST_SHARD: "2/4" });
    expect(result.status, result.stderr).toBe(0);
    expect(calls).toEqual(["npm test -- --shard=2/4 --exclude test/recoveryCopyIsolation.test.ts --exclude test/cliSupervisorOom.test.ts --exclude test/rolloutDeskContainment.test.ts --exclude test/guestRolloutExclusion.test.ts --exclude test/guestRolloutHolderVisibility.test.ts --exclude test/acpOutwardServer.test.ts"]);
  });

  it.each(["", "github-hosted", "self-hosted"])("runs all dedicated nspawn files once, serially with one report (%s)", (runner) => {
    const { result, calls } = runQualify({
      AGENT_BRIDGE_QUALIFY_SCOPE: "nspawn", RUN_NSPAWN_QUALIFICATION: "1", AGENT_BRIDGE_TEST_REPORT: "/tmp/timings.json",
      GITHUB_ACTIONS: runner ? "true" : "", RUNNER_ENVIRONMENT: runner, GITHUB_REPOSITORY: "Farstax/agent-bridge",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(calls).toEqual(["npm test -- --maxWorkers=1 test/recoveryCopyIsolation.test.ts test/cliSupervisorOom.test.ts test/rolloutDeskContainment.test.ts test/guestRolloutExclusion.test.ts test/guestRolloutHolderVisibility.test.ts test/acpOutwardServer.test.ts --reporter=default --reporter=json --outputFile.json=/tmp/timings.json"]);
    expect(runQualify({ AGENT_BRIDGE_QUALIFY_SCOPE: "nspawn" }).result.status).not.toBe(0);
  });

  it("refuses a tests scope without a shard and a malformed shard", () => {
    expect(runQualify({ AGENT_BRIDGE_QUALIFY_SCOPE: "tests" }).result.status).not.toBe(0);
    expect(runQualify({ AGENT_BRIDGE_QUALIFY_SCOPE: "tests", AGENT_BRIDGE_TEST_SHARD: "3/2" }).result.status).not.toBe(0);
    expect(runQualify({ AGENT_BRIDGE_QUALIFY_SCOPE: "tests", AGENT_BRIDGE_TEST_SHARD: "x" }).result.status).not.toBe(0);
  });

  it("refuses an unknown scope", () => {
    expect(runQualify({ AGENT_BRIDGE_QUALIFY_SCOPE: "bogus" }).result.status).not.toBe(0);
  });

  it("runs the full unsharded suite plus static checks by default", () => {
    const { result, calls } = runQualify({ AGENT_BRIDGE_QUALIFY_SCOPE: "", AGENT_BRIDGE_TEST_SHARD: "" });
    expect(result.status, result.stderr).toBe(0);
    expect(calls).toEqual(["npm test", "npm run typecheck"]);
  });

  it("runs typecheck without tests for the static scope", () => {
    const { result, calls } = runQualify({ AGENT_BRIDGE_QUALIFY_SCOPE: "static" });
    expect(result.status, result.stderr).toBe(0);
    expect(calls).toEqual(["npm run typecheck"]);
  });
});
