import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createCiFixture } from "./support/ciFixture.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const ciFixture = createCiFixture(repoRoot);

function readFixtureFile(path: string): string {
  return readFileSync(ciFixture.path(path), "utf8");
}

afterAll(() => ciFixture.cleanup());

describe("CI qualification ownership policy", () => {
  it("runs full PR qualification only for a non-draft merge candidate", () => {
    const ci = readFixtureFile(".github/workflows/ci.yml");

    expect(ci).toContain("pull_request:");
    expect(ci).toContain("ready_for_review");
    expect(ci).toContain("converted_to_draft");
    expect(ci).toContain("github.event.pull_request.draft == false");
    expect(ci).toContain("group: ci-${{ github.event.pull_request.number || github.ref }}");
    expect(ci).toContain("cancel-in-progress: true");
    expect(ci).not.toContain("github.run_id");
    expect(ci).not.toContain("branches: [main]");
  });

  it("runs the PR and release qualification on the release Node version", () => {
    const ci = readFixtureFile(".github/workflows/ci.yml");
    const releaseArtifact = readFixtureFile(".github/workflows/release-artifact.yml");
    const packageJson = JSON.parse(readFixtureFile("package.json")) as { engines?: { node?: string } };

    expect(packageJson.engines?.node).toBe("^24.22.1 || ^26.12.1");
    expect(ci).toContain("node-version: 24.22.1");
    expect(releaseArtifact).toContain("node-version: 24.22.1");
  });

  it("has one owner for test, typecheck and architecture checks at each qualification boundary", () => {
    const ci = readFixtureFile(".github/workflows/ci.yml");
    const releaseArtifact = readFixtureFile(".github/workflows/release-artifact.yml");
    const qualifyLocal = readFixtureFile("scripts/qualify-local.sh");

    // Both boundaries delegate to the same local script rather than each
    // duplicating the test/typecheck/arch-lint commands, so local and hosted
    // CI cannot drift apart.
    for (const workflow of [ci, releaseArtifact]) {
      expect(workflow).toContain("npm run qualify:local");
    }
    expect(qualifyLocal).toContain("npm test");
    expect(qualifyLocal).toContain("npm run typecheck");
    expect(qualifyLocal).toContain("bash scripts/arch-lint.sh src");

    expect(releaseArtifact).toContain("push:");
    expect(releaseArtifact).toContain("branches: [main]");
    expect(releaseArtifact).not.toContain("pull_request:");
  });

  it("reuses the release archive smoke on the exact PR head without publishing or repeating qualification", () => {
    const ci = parse(readFixtureFile(".github/workflows/ci.yml"));
    const release = parse(readFixtureFile(".github/workflows/release-artifact.yml"));
    expect(ci.jobs["archive-smoke"]).toMatchObject({
      if: ci.jobs.static.if,
      uses: "./.github/workflows/release-artifact.yml",
      with: { smoke_only: true },
    });
    expect(release.on.workflow_call.inputs.smoke_only).toMatchObject({ type: "boolean", required: true });
    const steps = release.jobs.build.steps;
    const step = (name: string) => steps.find((candidate: { name?: string }) => candidate.name === name);
    expect(step("Checkout the exact event head").with.ref).toBe(ci.jobs.static.steps[0].with.ref);
    expect(step("Verify the exact event head").env.EXPECTED_SHA).toBe(ci.jobs.static.steps[1].env.EXPECTED_SHA);
    for (const name of ["Install offline recovery integration runtime", "Run real offline recovery isolation test",
      "Run repository qualification gate", "Reuse successful exact-commit main release qualification", "Reuse exact-tree successful PR qualification"]) {
      expect(step(name).if).toContain("!inputs.smoke_only");
    }
    for (const name of ["Compile runtime", "Export immutable host-component registry data", "Retain production dependencies only", "Assemble and hash release artifact"]) {
      expect(step(name).if).toBeUndefined();
    }
    expect(step("Upload qualified release artifact").if).toBe("${{ !inputs.smoke_only && github.event_name != 'pull_request' }}");
    expect(release.permissions).toEqual({ contents: "read", actions: "read", "pull-requests": "read" });
    expect(release.on.pull_request_target).toBeUndefined();
  });

  it("builds the opted-in Desk bundle for Chrome qualification and the immutable archive without installing frontend dependencies on ordinary test shards", () => {
    const ci = parse(readFixtureFile(".github/workflows/ci.yml"));
    const release = parse(readFixtureFile(".github/workflows/release-artifact.yml"));
    const ciBuild = ci.jobs.static.steps.find((step: { name: string }) => step.name === "Compile standalone Desk assets");
    const releaseSteps = release.jobs.build.steps;
    const releaseBuild = releaseSteps.find((step: { name: string }) => step.name === "Compile standalone Desk assets");
    expect(ciBuild.run).toContain("npm --prefix desk ci");
    expect(ciBuild.run).toContain("npm --prefix desk run build");
    expect(releaseBuild.run).toBe(ciBuild.run);
    expect(JSON.stringify(ci.jobs["test-shard"].steps)).not.toContain("npm --prefix desk ci");
    expect(JSON.stringify(ci.jobs["nspawn-qualification"].steps)).not.toContain("npm --prefix desk ci");
    const vitest = readFixtureFile("vitest.config.ts");
    expect(vitest).toMatch(/exclude:\s*\[\.\.\.configDefaults\.exclude,\s*"desk\/test\/\*\*"\]/);
    const staticBrowser = ci.jobs.static.steps.find((step: { name: string }) => step.name === "Qualify native local Desk pairing in Chrome");
    expect(staticBrowser.run).toContain("npm --prefix desk run test");
    const browser = releaseSteps.find((step: { name: string }) => step.name === "Qualify native local Desk pairing in Chrome");
    const gate = releaseSteps.find((step: { name: string }) => step.name === "Run repository qualification gate");
    expect(browser.if).toBe(gate.if);
    expect(browser.run).toContain("scripts/verify-desk-auth-browser.ts");
    const assemble = releaseSteps.find((step: { name: string }) => step.name === "Assemble and hash release artifact");
    expect(assemble.run).toContain('cp -a desk/dist "$root/desk/"');
    expect(assemble.run).toContain('test -f "$verify_root/desk/dist/index.html"');
    expect(assemble.run).toContain('test -s "$verify_root/desk/dist/THIRD-PARTY-NOTICES.txt"');
    expect(assemble.run).toContain('test ! -e "$verify_root/desk/node_modules"');
    expect(assemble.run).toContain('loadDeskAssets(root)');
  });

  it("keeps the disposable guest artifact on a separate non-publishing smoke boundary", () => {
    const release = parse(readFixtureFile(".github/workflows/release-artifact.yml"));
    const candidate = parse(readFileSync(join(repoRoot, ".github/workflows/guest-installer-candidate.yml"), "utf8"));
    expect(release.on.push.branches).toEqual(["main"]);
    expect(release.on.workflow_call.inputs.guest_qualification).toEqual({ type: "boolean", default: false });
    expect(candidate.on.push.branches).toEqual(["feature/small-guest-installer"]);
    expect(candidate.jobs.candidate.with).toEqual({ smoke_only: true, guest_qualification: true });
    const disposable = release.jobs.build.steps.find((step: { name: string }) => step.name === "Upload small guest installer qualification artifact");
    expect(disposable.if).toContain("inputs.smoke_only && inputs.guest_qualification");
    expect(disposable.if).toContain("refs/heads/feature/small-guest-installer");
    expect(disposable.with.name).toContain("agent-bridge-guest-qualification-");
  });

  it("keeps ordinary PR and full release CI at the two-worker default because four workers failed 2 of 5 exact-SHA runs (#1318)", () => {
    const ci = readFixtureFile(".github/workflows/ci.yml");
    const releaseArtifact = readFixtureFile(".github/workflows/release-artifact.yml");
    const vitest = readFixtureFile("vitest.config.ts");

    expect(ci).not.toContain("AGENT_BRIDGE_TEST_MAX_WORKERS");
    expect(releaseArtifact).not.toContain("AGENT_BRIDGE_TEST_MAX_WORKERS");
    // ciSharding.test.ts executes the shared gate and pins the exact npm
    // calls: ordinary/all retain this default; only the shared-systemd
    // nspawn scope serializes to one worker to isolate containment fixtures.
    expect(vitest).toMatch(/maxWorkers:\s*2,/);
  });

  it("qualifies test-runtime changes with bounded resource stress only when the PR is ready", () => {
    const ci = readFixtureFile(".github/workflows/ci.yml");
    const stress = readFixtureFile(".github/workflows/resource-stress.yml");
    const vitest = readFixtureFile("vitest.config.ts");
    const packageJson = JSON.parse(readFixtureFile("package.json")) as { scripts?: Record<string, string> };

    const workerMatch = vitest.match(/maxWorkers:\s*(\d+)/);
    expect(workerMatch).not.toBeNull();
    const maxWorkers = Number(workerMatch?.[1]);
    expect(maxWorkers).toBeGreaterThan(1);
    expect(maxWorkers).toBeLessThanOrEqual(4);

    for (const workflow of [ci, stress]) {
      const heapMatch = workflow.match(/--max-old-space-size=(\d+)/);
      expect(heapMatch).not.toBeNull();
      expect(Number(heapMatch?.[1])).toBeGreaterThan(0);
      expect(Number(heapMatch?.[1])).toBeLessThanOrEqual(4096);
    }

    expect(packageJson.scripts?.["test:resources"]).toContain("--detect-async-leaks");
    expect(stress).toContain("pull_request:");
    expect(stress).toContain("ready_for_review");
    expect(stress).toContain("converted_to_draft");
    expect(stress).toContain("github.event.pull_request.draft == false");
    expect(stress).toContain("vitest.config.ts");
    expect(stress).toContain(".github/workflows/ci.yml");
    expect(stress).toContain("package.json");
    expect(stress.match(/\/usr\/bin\/time -v npm /g)).toHaveLength(2);
    expect(stress).toContain("sample: [baseline, leak-detection]");
    expect(stress).toContain("if: matrix.sample == 'baseline'");
    expect(stress).toContain("if: matrix.sample == 'leak-detection'");
    expect(stress).toContain("fail-fast: false");
  });

  it("keeps release-artifact evidence truthful for the qualified main state", () => {
    const releaseArtifact = readFixtureFile(".github/workflows/release-artifact.yml");

    expect(releaseArtifact).toContain("checks_json='[\"test\",\"typecheck\",\"architecture-lint\",\"compile\",\"manifest\"]'");
    expect(releaseArtifact).toContain('"checks": ${checks_json}');
    expect(releaseArtifact).toContain("Upload qualified release artifact");
  });

  it("keeps fixture workflow mutations out of the repository checkout", () => {
    const liveWorkflow = join(repoRoot, ".github/workflows/ci.yml");
    const before = readFileSync(liveWorkflow, "utf8");
    const fixtureWorkflow = ciFixture.path(".github/workflows/ci.yml");

    writeFileSync(fixtureWorkflow, before.replace("cancel-in-progress: true", "cancel-in-progress: fixture-only"));

    expect(readFileSync(fixtureWorkflow, "utf8")).toContain("cancel-in-progress: fixture-only");
    expect(readFileSync(liveWorkflow, "utf8")).toBe(before);
  });
});
