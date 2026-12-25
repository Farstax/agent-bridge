import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const tsx = resolve("node_modules/.bin/tsx");
const entrypoint = resolve("scripts/provider-qualification.ts");

function run(stagedExecutable: string) {
  return spawnSync(tsx, [entrypoint, "--provider", "agy", "--staged-executable", stagedExecutable], {
    encoding: "utf8",
    env: { ...process.env, AGENT_BRIDGE_ENVIRONMENT_CLASS: "test" },
    timeout: 60_000,
  });
}

describe("explicit staged qualification entrypoint (issue 997)", () => {
  it("emits a verdict from a standalone transient-resume qualification process", () => {
    const root = mkdtempSync(join(tmpdir(), "qualification-entrypoint-verdict-"));
    const executable = join(root, "codex-acp");
    const evidence = join(root, "evidence.json");
    const fixture = resolve("test/support/fakeQualificationAcpAgent.ts");
    writeFileSync(executable, `#!/bin/sh
if [ "$1" = "--version" ]; then echo '@agentclientprotocol/codex-acp 2.16.1'; exit 0; fi
exec "${process.execPath}" "${resolve("node_modules/tsx/dist/cli.mjs")}" "${fixture}"
`);
    chmodSync(executable, 0o755);

    const result = spawnSync(tsx, [entrypoint, "--provider", "codex", "--expected-version", "2.16.1", "--evidence", evidence], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: root,
        CODEX_ACP_COMMAND: executable,
        FAKE_ACP_MODE: "resume_transient",
        FAKE_ACP_VERSION: "2.16.1",
        AGENT_BRIDGE_ENVIRONMENT_CLASS: "test",
      },
      timeout: 30_000,
    });

    expect(result.status).toBe(0);
    const verdict = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
    expect(verdict.overall).toBe("degraded");
    expect(verdict.checks.find((check: { name: string }) => check.name === "session_resume").status).toBe("transient");
    expect(JSON.parse(readFileSync(evidence, "utf8")).providers.codex.overall).toBe("degraded");

    const printEnv = spawnSync(tsx, [entrypoint, "--provider", "agy", "--print-env", "--runtime-env-dir", root], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: root, AGENT_BRIDGE_ENVIRONMENT_CLASS: "test" },
      timeout: 10_000,
    });
    expect(printEnv.status).toBe(0);
  }, 40_000);

  it("qualifies the explicitly requested model on fresh, resumed and repository-grounding turns", () => {
    const root = mkdtempSync(join(tmpdir(), "qualification-model-"));
    const executable = join(root, "codex-acp");
    const evidence = join(root, "evidence.json");
    const fixture = resolve("test/support/fakeQualificationAcpAgent.ts");
    const model = "requested-model";
    writeFileSync(executable, `#!/bin/sh
if [ "$1" = "--version" ]; then echo '@agentclientprotocol/codex-acp 2.16.1'; exit 0; fi
exec "${process.execPath}" "${resolve("node_modules/tsx/dist/cli.mjs")}" "${fixture}"
`);
    chmodSync(executable, 0o755);
    const result = spawnSync(tsx, [entrypoint, "--provider", "codex", "--model", model,
      "--expected-version", "2.16.1", "--evidence", evidence], {
      encoding: "utf8", timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: root, CODEX_ACP_COMMAND: executable,
        FAKE_ACP_REQUIRED_MODEL: model, AGENT_BRIDGE_ENVIRONMENT_CLASS: "test" },
    });
    expect(result.stderr).not.toContain("unknown argument");
    expect(result.status).toBe(0);
    const verdict = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
    expect(verdict.overall).toBe("pass");
    expect(verdict.model).toBe(model);
    expect(JSON.parse(readFileSync(evidence, "utf8")).providers.codex.model).toBe(model);
  }, 40_000);

  it("rejects a staged executable that is not absolute, executable or owner-only writable", () => {
    const root = mkdtempSync(join(tmpdir(), "staged-qualification-entrypoint-"));
    const plain = join(root, "plain");
    const writable = join(root, "writable");
    for (const path of [plain, writable]) writeFileSync(path, "#!/bin/sh\nexit 0\n");
    chmodSync(plain, 0o644);
    chmodSync(writable, 0o777);

    const relative = run("relative/agy");
    expect(relative.status).toBe(2);
    expect(relative.stderr).toMatch(/must be an absolute path/);

    const notExecutable = run(plain);
    expect(notExecutable.status).toBe(2);
    expect(notExecutable.stderr).toMatch(/not executable/);

    const printEnv = spawnSync(tsx, [entrypoint, "--provider", "agy", "--staged-executable", plain, "--print-env"], {
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(printEnv.status).toBe(2);
    expect(printEnv.stderr).toMatch(/--print-env cannot be combined with --staged-executable/);

    const unsafe = run(writable);
    expect(unsafe.status).toBe(2);
    expect(unsafe.stderr).toMatch(/group- or world-writable/);
  });

  it("refuses the active evidence path without leaking a qualification workspace", () => {
    const root = mkdtempSync(join(tmpdir(), "staged-entrypoint-active-evidence-"));
    try {
      const candidate = join(root, "agy");
      const scratch = join(root, "tmp");
      const evidence = join(root, ".agent-bridge", "provider-qualification.json");
      writeFileSync(candidate, "#!/bin/sh\nexit 99\n", { mode: 0o755 });
      mkdirSync(scratch);
      mkdirSync(join(root, ".agent-bridge"));
      writeFileSync(evidence, "existing evidence\n");

      const result = spawnSync(process.execPath, ["--import", "tsx", entrypoint, "--provider", "agy", "--staged-executable", candidate,
        "--evidence", evidence, "--runtime-env-dir", root], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: root, TMPDIR: scratch, AGENT_BRIDGE_ENVIRONMENT_CLASS: "test" },
        timeout: 10_000,
      });
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toMatch(/staged qualification cannot overwrite active production qualification evidence/);
      expect(readFileSync(evidence, "utf8")).toBe("existing evidence\n");
      expect(readdirSync(scratch).filter(name => name.startsWith("agent-bridge-qualify-"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects --staged-executable without explicit --evidence", () => {
    const root = mkdtempSync(join(tmpdir(), "staged-entrypoint-no-evidence-"));
    const candidate = join(root, "agy");
    writeFileSync(candidate, "#!/bin/sh\nexit 0\n");
    chmodSync(candidate, 0o755);

    const noEvidence = spawnSync(tsx, [entrypoint, "--provider", "agy", "--staged-executable", candidate], {
      encoding: "utf8",
      env: { ...process.env, AGENT_BRIDGE_ENVIRONMENT_CLASS: "test" },
      timeout: 60_000,
    });
    expect(noEvidence.status).toBe(2);
    expect(noEvidence.stderr).toMatch(/--staged-executable requires --evidence/);
  });
});
