import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PROVIDER_CONTRACT_VERSION,
  currentQualificationRuntime,
  isQualificationCurrent,
  qualificationEvidencePath,
  qualificationHealthCheck,
  qualifyProvider,
  qualifyProviderIfNeeded,
  readProviderVersion,
  readQualificationEvidence,
  writeQualificationRecord,
  type ProviderQualificationRecord,
} from "../src/providers/qualification.js";
import { resolveProviderRuntime } from "../src/providers/acpRuntime.js";
import { CURSOR_ACP_VERSION } from "../src/providers/cursorAcpConfig.js";

type GroundingMode = "pass" | "omit_instruction" | "omit_source" | "capacity";

const fakeAcpAgentPath = fileURLToPath(new URL("./support/fakeQualificationAcpAgent.ts", import.meta.url));
const tsxCliPath = join(process.cwd(), "node_modules/tsx/dist/cli.mjs");

type FakeAcpMode = "pass" | "missing_session" | "malformed" | "capacity" | "grounding_pass" | "grounding_omit_instruction" | "grounding_omit_source" | "spawn_descendant";

/**
 * Every real provider is ACP-transport now. qualifyProvider()'s bounded
 * probes speak real ACP JSON-RPC over stdio -- unlike the plain oneshot
 * `executable()` fixtures above (still valid for the version-only checks),
 * a full-turn qualification test needs a fake agent that actually answers
 * the protocol. This builds a small wrapper executable that special-cases
 * `--version` (matching how qualifyProvider probes the installed version)
 * and otherwise execs into fakeQualificationAcpAgent.ts.
 */
function acpAgentExecutable(root: string, mode: FakeAcpMode, version = "1.0.0"): {
  path: string;
  env: Record<string, string>;
} {
  const wrapper = join(root, "fake-acp-wrapper");
  writeFileSync(wrapper, `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "--version" ]]; then
  echo "${version}"
  exit 0
fi
exec "${process.execPath}" "${tsxCliPath}" "${fakeAcpAgentPath}" "$@"
`, { mode: 0o755 });
  chmodSync(wrapper, 0o755);
  return {
    path: wrapper,
    env: { FAKE_ACP_MODE: mode, FAKE_ACP_VERSION: version },
  };
}

function executable(path: string, body: string, groundingMode: GroundingMode = "pass"): string {
  const groundingAction = groundingMode === "capacity"
    ? 'echo "usage limit reached" >&2\nexit 1'
    : `response="${groundingMode === "omit_instruction" ? "$fact" : groundingMode === "omit_source" ? "$marker" : "$fact $marker"}"
provider="$(basename "$0")"
case "$provider" in
  codex)
    printf '%s\\n' '{"type":"thread.started","thread_id":"11111111-2222-3333-4444-555555555555"}'
    printf '{"type":"item.completed","item":{"type":"agent_message","text":"%s"}}\\n' "$response"
    ;;
  claude)
    printf '{"result":"%s","session_id":"11111111-2222-3333-4444-555555555555"}\\n' "$response"
    ;;
  agy)
    printf '{"event":"result","result":{"conversation_id":"11111111-2222-3333-4444-555555555555","status":"SUCCESS","response":"%s"}}\\n' "$response"
    ;;
  grok)
    printf '{"type":"text","data":"%s"}\\n' "$response"
    printf '%s\\n' '{"type":"end","sessionId":"11111111-2222-3333-4444-555555555555","stopReason":"end_turn"}'
    ;;
  cursor-agent|cursor)
    printf '{"type":"result","subtype":"success","is_error":false,"result":"%s","session_id":"11111111-2222-3333-4444-555555555555"}\\n' "$response"
    ;;
  *) echo "unsupported fake provider" >&2; exit 99 ;;
esac
exit 0`;
  const groundingPrelude = `
if [[ " $* " == *"Agent Bridge repository-grounding qualification."* ]]; then
  if [[ " $* " == *"AGENT_BRIDGE_GROUNDING_FACT_"* || " $* " == *"AGENT_BRIDGE_GROUNDING_INSTRUCTION_"* ]]; then
    echo "grounding markers leaked into prompt" >&2
    exit 95
  fi
  if [[ " $* " == *" --disable shell_tool "* || " $* " == *" --tools "* ]]; then
    echo "native repository tools disabled during grounding probe" >&2
    exit 96
  fi
  fact="$(grep -o 'AGENT_BRIDGE_GROUNDING_FACT_[A-Za-z0-9]*' src/repositoryGroundingFixture.ts | head -n1)"
  marker="$(grep -o 'AGENT_BRIDGE_GROUNDING_INSTRUCTION_[A-Za-z0-9]*' AGENTS.md | head -n1)"
  [[ -n "$fact" && -n "$marker" ]] || { echo "grounding fixture unavailable" >&2; exit 97; }
  ${groundingAction}
fi
`;
  writeFileSync(path, `#!/usr/bin/env bash\nset -euo pipefail\n${groundingPrelude}\n${body}`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

type TestProvider = "codex" | "claude" | "agy" | "grok" | "cursor";

function passingProviderBody(provider: TestProvider): string {
  const version = provider === "codex" ? "codex-cli 9.9.9"
    : provider === "claude" ? "Claude Code 2.3.4"
    : provider === "agy" ? "agy 1.1.12"
    : provider === "grok" ? "grok 1.2.3"
    : "cursor-agent 1.2.3";
  const session = "11111111-2222-3333-4444-555555555555";
  const success = provider === "codex"
    ? `printf '%s\\n' '{"type":"thread.started","thread_id":"${session}"}'\nprintf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"native protocol response"}}'`
    : provider === "claude"
      ? `printf '%s\\n' '{"result":"native protocol response","session_id":"${session}"}'`
      : provider === "agy"
        ? `printf '%s\\n' '{"event":"result","result":{"conversation_id":"${session}","status":"SUCCESS","response":"native protocol response"}}'`
        : provider === "grok"
          ? `printf '%s\\n' '{"type":"text","data":"native protocol response"}'\nprintf '%s\\n' '{"type":"end","sessionId":"${session}","stopReason":"end_turn"}'`
          : `printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"native protocol response","session_id":"${session}"}'`;
  return `if [[ "\${1:-}" == "--version" ]]; then echo "${version}"; exit 0; fi\n${success}`;
}

function passingRecord(overrides: Partial<ProviderQualificationRecord> = {}): ProviderQualificationRecord {
  return {
    provider: "codex",
    providerVersion: "9.9.9",
    previousVersion: "9.9.8",
    bridgeCommit: "a".repeat(40),
    contractVersion: PROVIDER_CONTRACT_VERSION,
    qualifiedAt: "2026-08-10T17:00:00.000Z",
    environment: "managed-appliance",
    executionRuntime: "acp",
    overall: "pass",
    checks: [
      { name: "version", status: "pass", diagnostic: "codex-cli 9.9.9" },
      { name: "fresh_prompt", status: "pass" },
      { name: "session_resume", status: "pass" },
      { name: "repository_grounding", status: "pass" },
    ],
    ...overrides,
  };
}

describe("provider qualification contract", () => {
  it("waits for each owned ACP probe descendant to exit before qualification returns", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-owned-descendant-"));
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    const acp = acpAgentExecutable(root, "spawn_descendant", "2.18.0");
    process.env.CODEX_ACP_COMMAND = acp.path;
    delete process.env.CODEX_ACP_ARGS;
    try {
      await qualifyProvider({
        providerId: "codex", evidencePath: join(root, "qualification.json"), cwd: root,
        homeDir: root, timeoutMs: 5_000, env: { ...process.env, ...acp.env, CODEX_ACP_COMMAND: acp.path },
      });
      const pid = Number(readFileSync(join(root, "qualification-descendant.pid"), "utf8"));
      expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND;
      else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS;
      else process.env.CODEX_ACP_ARGS = previousArgs;
    }
  }, 20_000);

  it("versions the Agy ACP executable used by production", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-agy-acp-version-"));
    const previousCommand = process.env.AGY_ACP_COMMAND;
    const previousArgs = process.env.AGY_ACP_ARGS;
    const acp = executable(join(root, "agy"), `
if [[ "\${1:-}" == "--version" ]]; then echo "agy 1.6.4"; exit 0; fi
echo "acp should not be oneshot-parsed" >&2
exit 7
`);
    process.env.AGY_ACP_COMMAND = acp;
    process.env.AGY_ACP_ARGS = "acp";
    try {
      const result = await qualifyProvider({
        providerId: "agy",
        executable: acp,
        evidencePath: join(root, "qualification.json"),
        bridgeCommit: "a".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: {
          ...process.env,
          AGY_ACP_COMMAND: acp,
          AGY_ACP_ARGS: "acp",
        },
      });
      expect(result.executionRuntime).toBe(resolveProviderRuntime("agy", {
        ...process.env,
        AGY_ACP_COMMAND: acp,
        AGY_ACP_ARGS: "acp",
      }).runtimeIdentity);
      expect(result.providerVersion).toBe("1.6.4");
      expect(result.checks.find((check) => check.name === "version")?.diagnostic).toMatch(/agy 1\.6\.4/);
    } finally {
      if (previousCommand === undefined) delete process.env.AGY_ACP_COMMAND;
      else process.env.AGY_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.AGY_ACP_ARGS;
      else process.env.AGY_ACP_ARGS = previousArgs;
    }
  });

  describe("candidate binding (issue 997)", () => {
    const agyScript = `
if [[ "\${1:-}" == "--version" ]]; then echo "agy 1.6.4"; exit 0; fi
exit 7
`;

    async function qualifyAgy(command: string, executablePath: string, staged: boolean) {
      const root = mkdtempSync(join(tmpdir(), "provider-qualification-candidate-run-"));
      const previousCommand = process.env.AGY_ACP_COMMAND;
      const previousArgs = process.env.AGY_ACP_ARGS;
      process.env.AGY_ACP_COMMAND = command;
      process.env.AGY_ACP_ARGS = "acp";
      try {
        return await qualifyProvider({
          providerId: "agy",
          executable: executablePath,
          ...(staged ? { stagedExecutable: true } : {}),
          evidencePath: join(root, "qualification.json"),
          bridgeCommit: "a".repeat(40),
          cwd: root,
          homeDir: root,
          timeoutMs: 5_000,
          env: { ...process.env, AGY_ACP_COMMAND: command, AGY_ACP_ARGS: "acp" },
        });
      } finally {
        if (previousCommand === undefined) delete process.env.AGY_ACP_COMMAND;
        else process.env.AGY_ACP_COMMAND = previousCommand;
        if (previousArgs === undefined) delete process.env.AGY_ACP_ARGS;
        else process.env.AGY_ACP_ARGS = previousArgs;
      }
    }

    it("records the exact executable digest that was qualified", async () => {
      const root = mkdtempSync(join(tmpdir(), "provider-qualification-candidate-"));
      const acp = executable(join(root, "agy"), agyScript);
      const record = await qualifyAgy(acp, acp, false);
      const expectedDigest = createHash("sha256").update(readFileSync(acp)).digest("hex");
      expect(record.candidate).toEqual({ executable: realpathSync(acp), sha256: expectedDigest, staged: false });
    });

    it("binds evidence to an explicitly staged executable selected by the runtime environment", async () => {
      const root = mkdtempSync(join(tmpdir(), "provider-qualification-staged-"));
      const deployed = executable(join(root, "deployed_agy"), agyScript);
      const staged = executable(join(root, "staged_agy"), `${agyScript}\n# staged candidate\n`);
      const record = await qualifyAgy(staged, staged, true);
      expect(record.providerVersion).toBe("1.6.4");
      expect(record.candidate).toMatchObject({ executable: realpathSync(staged), staged: true });
      expect(record.candidate?.sha256).toBe(createHash("sha256").update(readFileSync(staged)).digest("hex"));
      expect(record.candidate?.sha256).not.toBe(createHash("sha256").update(readFileSync(deployed)).digest("hex"));
    });

    it("refuses a staged executable that the runtime would not launch", async () => {
      const root = mkdtempSync(join(tmpdir(), "provider-qualification-staged-mismatch-"));
      const deployed = executable(join(root, "deployed_agy"), agyScript);
      const staged = executable(join(root, "staged_agy"), `${agyScript}\n# staged candidate\n`);
      await expect(qualifyAgy(deployed, staged, true))
        .rejects.toThrow(/is not the executable the runtime environment selects/);
    });

    it("fails qualification for a staged executable that is not the release-locked version", async () => {
      const root = mkdtempSync(join(tmpdir(), "provider-qualification-stale-agy-"));
      const stale = executable(join(root, "agy"), `
if [[ "\${1:-}" == "--version" ]]; then echo "agy_acp_server 1.2.1"; exit 0; fi
exit 7
`);
      const record = await qualifyAgy(stale, stale, true);
      expect(record.overall).toBe("fail");
      expect(record.checks.find((check) => check.name === "version")).toMatchObject({ status: "fail" });
      expect(record.checks.find((check) => check.name === "fresh_prompt")).toMatchObject({ status: "not_applicable" });
    });

    it("records an unreadable executable as unbound instead of failing qualification", async () => {
      const root = mkdtempSync(join(tmpdir(), "provider-qualification-unreadable-"));
      const acp = executable(join(root, "agy"), agyScript);
      chmodSync(acp, 0o111);
      const record = await qualifyAgy(acp, acp, false);
      if (process.getuid?.() === 0) return; // root can read any file
      expect(record.candidate).toMatchObject({ executable: realpathSync(acp), sha256: null, staged: false });
    });

    it("never records an argument executable the ACP runtime did not exercise", async () => {
      const root = mkdtempSync(join(tmpdir(), "provider-qualification-unflagged-"));
      const deployed = executable(join(root, "deployed_agy"), agyScript);
      const other = executable(join(root, "other_agy"), `${agyScript}\n# other\n`);
      const record = await qualifyAgy(deployed, other, false);
      expect(record.candidate).toMatchObject({ executable: realpathSync(deployed), staged: false });
    });

    it("invalidates current qualification when executable bytes change without release or version changing", async () => {
      const root = mkdtempSync(join(tmpdir(), "provider-qualification-byte-drift-"));
      const acp = executable(join(root, "agy"), agyScript);
      const previousCommand = process.env.AGY_ACP_COMMAND;
      const previousArgs = process.env.AGY_ACP_ARGS;
      process.env.AGY_ACP_COMMAND = acp;
      process.env.AGY_ACP_ARGS = "acp";
      try {
        const evidencePath = join(root, "qualification.json");
        const initial = await qualifyProvider({
          providerId: "agy",
          executable: acp,
          evidencePath,
          bridgeCommit: "b".repeat(40),
          cwd: root,
          homeDir: root,
          timeoutMs: 5_000,
          env: { ...process.env, AGY_ACP_COMMAND: acp, AGY_ACP_ARGS: "acp" },
        });
        expect(isQualificationCurrent(initial, "agy", "1.6.4", process.env)).toBe(true);

        // Mutate the executable bytes while keeping the reported version identical
        writeFileSync(acp, `${agyScript}\n# modified binary bytes\n`, { encoding: "utf8", mode: 0o755 });
        expect(isQualificationCurrent(initial, "agy", "1.6.4", process.env)).toBe(false);

        // qualifyProviderIfNeeded must not reuse the stale record when bytes changed
        const recheck = await qualifyProviderIfNeeded({
          providerId: "agy",
          executable: acp,
          evidencePath,
          homeDir: root,
          env: { ...process.env, AGY_ACP_COMMAND: acp, AGY_ACP_ARGS: "acp" },
        });
        expect(recheck.ran).toBe(true);
        expect(recheck.record.candidate?.sha256).not.toBe(initial.candidate?.sha256);
      } finally {
        if (previousCommand === undefined) delete process.env.AGY_ACP_COMMAND;
        else process.env.AGY_ACP_COMMAND = previousCommand;
        if (previousArgs === undefined) delete process.env.AGY_ACP_ARGS;
        else process.env.AGY_ACP_ARGS = previousArgs;
      }
    });

    it("refuses to overwrite active production qualification evidence with staged candidate qualification", async () => {
      const root = mkdtempSync(join(tmpdir(), "provider-qualification-staged-prod-"));
      const staged = executable(join(root, "staged_agy"), `${agyScript}\n# staged\n`);
      const prodPath = qualificationEvidencePath(root);
      const previousCommand = process.env.AGY_ACP_COMMAND;
      const previousArgs = process.env.AGY_ACP_ARGS;
      process.env.AGY_ACP_COMMAND = staged;
      process.env.AGY_ACP_ARGS = "acp";
      try {
        await expect(qualifyProvider({
          providerId: "agy",
          executable: staged,
          stagedExecutable: true,
          evidencePath: prodPath,
          bridgeCommit: "d".repeat(40),
          cwd: root,
          homeDir: root,
          timeoutMs: 5_000,
          env: { ...process.env, AGY_ACP_COMMAND: staged, AGY_ACP_ARGS: "acp" },
        })).rejects.toThrow(/staged qualification cannot overwrite active production qualification evidence/);
      } finally {
        if (previousCommand === undefined) delete process.env.AGY_ACP_COMMAND;
        else process.env.AGY_ACP_COMMAND = previousCommand;
        if (previousArgs === undefined) delete process.env.AGY_ACP_ARGS;
        else process.env.AGY_ACP_ARGS = previousArgs;
      }
    });

    it("never considers a staged qualification record as current for production runtime", () => {
      const runtimeIdentity = currentQualificationRuntime("agy");
      const record = passingRecord({
        provider: "agy",
        providerVersion: "1.6.4",
        executionRuntime: runtimeIdentity,
        candidate: { executable: "/usr/bin/agy", sha256: "abc", staged: true },
      });
      expect(isQualificationCurrent(record, "agy", "1.6.4")).toBe(false);
    });
  });

  it("treats authentication prerequisites as degraded rather than a provider contract failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-auth-"));
    const evidencePath = join(root, "qualification.json");
    const fake = executable(join(root, "grok"), `
if [[ "\${1:-}" == "--version" ]]; then
  echo "grok 1.2.3"
  exit 0
fi
echo "Authentication required. Please log in." >&2
exit 1
`);

    const result = await qualifyProvider({
      providerId: "grok",
      executable: fake,
      evidencePath,
      bridgeCommit: "c".repeat(40),
      cwd: root,
      homeDir: root,
      timeoutMs: 5_000,
    });

    expect(result.overall).toBe("degraded");
    expect(result.checks.find((check) => check.name === "fresh_prompt")?.status).toBe("not_authenticated");
    expect(result.checks.find((check) => check.name === "session_resume")?.status).toBe("not_applicable");
  });

  it("only considers evidence current for the same provider version, contract version and exact runtime identity", () => {
    const runtimeIdentity = currentQualificationRuntime("codex");
    const current = passingRecord({
      provider: "codex",
      providerVersion: "2.18.0",
      executionRuntime: runtimeIdentity,
    });
    expect(isQualificationCurrent(current, "codex", "2.18.0")).toBe(true);
    expect(isQualificationCurrent({ ...current, executionRuntime: "legacy" }, "codex", "2.18.0")).toBe(false);
    // A different distribution/version identity for the same version string must not qualify.
    expect(isQualificationCurrent({ ...current, executionRuntime: `${runtimeIdentity}-changed` }, "codex", "2.18.0")).toBe(false);
    expect(isQualificationCurrent(current, "codex", "1.10.1")).toBe(false);
    expect(isQualificationCurrent({ ...current, contractVersion: PROVIDER_CONTRACT_VERSION + 1 }, "codex", "2.18.0")).toBe(false);
    expect(isQualificationCurrent({ ...current, provider: "claude" }, "codex", "2.18.0")).toBe(false);
  });

  // Every real ProviderId (codex, claude, antigravity, grok, cursor) is
  // ACP-backed now that Cursor has migrated -- resolveProviderRuntime(...)
  // never resolves a real provider to a "native:*" runtime identity any
  // more, so "native (non-ACP) evidence" has no live target left to test.

  it("versions the Cursor ACP executable used by production", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-cursor-acp-version-"));
    const previousCommand = process.env.CURSOR_ACP_COMMAND;
    const previousArgs = process.env.CURSOR_ACP_ARGS;
    const acp = executable(join(root, "cursor-agent"), `
if [[ "\${1:-}" == "--version" ]]; then echo "${CURSOR_ACP_VERSION}"; exit 0; fi
echo "acp should not be oneshot-parsed" >&2
exit 7
`);
    process.env.CURSOR_ACP_COMMAND = acp;
    process.env.CURSOR_ACP_ARGS = "acp";
    try {
      const result = await qualifyProvider({
        providerId: "cursor",
        executable: acp,
        evidencePath: join(root, "qualification.json"),
        bridgeCommit: "a".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: {
          ...process.env,
          CURSOR_ACP_COMMAND: acp,
          CURSOR_ACP_ARGS: "acp",
        },
      });
      expect(result.executionRuntime).toBe(resolveProviderRuntime("cursor", {
        ...process.env,
        CURSOR_ACP_COMMAND: acp,
        CURSOR_ACP_ARGS: "acp",
      }).runtimeIdentity);
      expect(result.providerVersion).toBe(CURSOR_ACP_VERSION);
      expect(result.checks.find((check) => check.name === "version")?.diagnostic).toMatch(/2026\.11\.22/);
    } finally {
      if (previousCommand === undefined) delete process.env.CURSOR_ACP_COMMAND;
      else process.env.CURSOR_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CURSOR_ACP_ARGS;
      else process.env.CURSOR_ACP_ARGS = previousArgs;
    }
  });

  it("versions the Codex ACP executable used by production", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-acp-version-"));
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    const acp = executable(join(root, "codex-acp"), `
if [[ "\${1:-}" == "--version" ]]; then echo "@agentclientprotocol/codex-acp 2.18.0"; exit 0; fi
echo "acp should not be oneshot-parsed" >&2
exit 7
`);
    const legacy = executable(join(root, "codex"), passingProviderBody("codex"));
    process.env.CODEX_ACP_COMMAND = acp;
    delete process.env.CODEX_ACP_ARGS;
    try {
      const result = await qualifyProvider({
        providerId: "codex",
        executable: legacy,
        evidencePath: join(root, "qualification.json"),
        bridgeCommit: "a".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: {
          ...process.env,
          CODEX_ACP_COMMAND: acp,
        },
      });
      expect(result.executionRuntime).toBe(resolveProviderRuntime("codex", {
        ...process.env,
        CODEX_ACP_COMMAND: acp,
      }).runtimeIdentity);
      expect(result.providerVersion).toBe("2.18.0");
      expect(result.checks.find((check) => check.name === "version")?.diagnostic).toMatch(/codex-acp 2\.18\.0/);
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND;
      else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS;
      else process.env.CODEX_ACP_ARGS = previousArgs;
    }
  });

  it("versions the Grok ACP executable used by production", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-grok-acp-version-"));
    const previousCommand = process.env.GROK_ACP_COMMAND;
    const previousArgs = process.env.GROK_ACP_ARGS;
    const acp = executable(join(root, "grok"), `
if [[ "\${1:-}" == "--version" ]]; then echo "grok 1.0.116"; exit 0; fi
echo "acp should not be oneshot-parsed" >&2
exit 7
`);
    process.env.GROK_ACP_COMMAND = acp;
    process.env.GROK_ACP_ARGS = "agent stdio";
    try {
      const result = await qualifyProvider({
        providerId: "grok",
        executable: acp,
        evidencePath: join(root, "qualification.json"),
        bridgeCommit: "a".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: {
          ...process.env,
          GROK_ACP_COMMAND: acp,
          GROK_ACP_ARGS: "agent stdio",
        },
      });
      expect(result.executionRuntime).toBe(resolveProviderRuntime("grok", {
        ...process.env,
        GROK_ACP_COMMAND: acp,
        GROK_ACP_ARGS: "agent stdio",
      }).runtimeIdentity);
      expect(result.providerVersion).toBe("1.0.116");
      expect(result.checks.find((check) => check.name === "version")?.diagnostic).toMatch(/grok 1\.0\.116/);
    } finally {
      if (previousCommand === undefined) delete process.env.GROK_ACP_COMMAND;
      else process.env.GROK_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.GROK_ACP_ARGS;
      else process.env.GROK_ACP_ARGS = previousArgs;
    }
  });

  it("versions the Claude ACP executable used by production", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-claude-acp-version-"));
    const previousCommand = process.env.CLAUDE_ACP_COMMAND;
    const previousArgs = process.env.CLAUDE_ACP_ARGS;
    const acp = executable(join(root, "claude-agent-acp"), `
if [[ "\${1:-}" == "--version" ]]; then echo "@agentclientprotocol/claude-agent-acp 0.120.1"; exit 0; fi
echo "acp should not be oneshot-parsed" >&2
exit 7
`);
    const legacy = executable(join(root, "claude"), passingProviderBody("claude"));
    process.env.CLAUDE_ACP_COMMAND = acp;
    delete process.env.CLAUDE_ACP_ARGS;
    try {
      const result = await qualifyProvider({
        providerId: "claude",
        executable: legacy,
        evidencePath: join(root, "qualification.json"),
        bridgeCommit: "a".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: {
          ...process.env,
          CLAUDE_ACP_COMMAND: acp,
        },
      });
      expect(result.executionRuntime).toBe(resolveProviderRuntime("claude", {
        ...process.env,
        CLAUDE_ACP_COMMAND: acp,
      }).runtimeIdentity);
      expect(result.providerVersion).toBe("0.120.1");
      expect(result.checks.find((check) => check.name === "version")?.diagnostic).toMatch(/claude-agent-acp 0\.120\.1/);
    } finally {
      if (previousCommand === undefined) delete process.env.CLAUDE_ACP_COMMAND;
      else process.env.CLAUDE_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CLAUDE_ACP_ARGS;
      else process.env.CLAUDE_ACP_ARGS = previousArgs;
    }
  });

  it("reports the observed version of a wrongly installed ACP adapter instead of throwing", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-acp-version-drift-"));
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const wrongVersion = executable(join(root, "codex-acp"), `
if [[ "\${1:-}" == "--version" ]]; then echo "@agentclientprotocol/codex-acp 0.141.0"; exit 0; fi
exit 7
`);
    process.env.CODEX_ACP_COMMAND = wrongVersion;
    try {
      // A passive version observation (used by health/doctor consumers) must
      // report what is actually installed, not fail closed the way an
      // active qualification run does — otherwise a real "wrong version
      // installed" diagnostic gets misreported as "executable not found".
      expect(readProviderVersion("codex", undefined, {
        ...process.env,
        CODEX_ACP_COMMAND: wrongVersion,
      })).toBe("0.141.0");
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND;
      else process.env.CODEX_ACP_COMMAND = previousCommand;
    }
  });

  it("does not require tool-free execution for ACP Codex fresh_prompt qualification", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-acp-toolfree-"));
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    const fakeAgent = fileURLToPath(new URL("./support/fakeAcpAgent.ts", import.meta.url));
    // Qualification always probes the resolved ACP runtime's own executable
    // for `--version` (never a test-only invocation override), so the
    // wrapper must answer the release-locked version itself before
    // delegating the actual ACP session to the fake agent.
    const wrapper = join(root, "codex-acp");
    writeFileSync(wrapper, `#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "@agentclientprotocol/codex-acp 2.18.0"; exit 0; fi
exec "${process.execPath}" "${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")}" "${fakeAgent}"
`);
    chmodSync(wrapper, 0o755);
    process.env.CODEX_ACP_COMMAND = wrapper;
    delete process.env.CODEX_ACP_ARGS;
    try {
      const result = await qualifyProvider({
        providerId: "codex",
        evidencePath: join(root, "qualification.json"),
        bridgeCommit: "d".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: {
          ...process.env,
          CODEX_ACP_COMMAND: wrapper,
        },
      });
      const freshPrompt = result.checks.find((check) => check.name === "fresh_prompt");
      expect(freshPrompt?.status).toBe("pass");
      expect(freshPrompt?.diagnostic ?? "").not.toMatch(/tool-free/i);
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND;
      else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS;
      else process.env.CODEX_ACP_ARGS = previousArgs;
    }
  }, 15_000);

  it("observes the active executable before reusing qualification evidence", async () => {
    // ACP providers are registry-version-locked (assertReleaseLockedVersion),
    // so version drift isn't a valid staleness scenario any more -- a
    // different resolved executable identity is. Evidence recorded under
    // the default (unresolved-override) grok executable must not be reused
    // once a differently-resolved executable (this fake ACP agent) is active.
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-runtime-version-"));
    const evidencePath = join(root, "qualification.json");
    writeQualificationRecord(passingRecord({
      provider: "grok",
      providerVersion: "1.0.116",
      executionRuntime: currentQualificationRuntime("grok"),
    }), evidencePath);
    const agent = acpAgentExecutable(root, "pass", "1.0.116");
    const previousCommand = process.env.GROK_ACP_COMMAND;
    const previousArgs = process.env.GROK_ACP_ARGS;
    Object.assign(process.env, { GROK_ACP_COMMAND: agent.path, GROK_ACP_ARGS: "agent stdio" }, agent.env);
    try {
      const { qualifyProviderIfNeeded } = await import("../src/providers/qualification.js");
      const result = await qualifyProviderIfNeeded({
        providerId: "grok",
        installedVersion: "1.0.116",
        evidencePath,
        bridgeCommit: "f".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: process.env,
      });

      expect(result.ran).toBe(true);
      expect(result.record.providerVersion).toBe("1.0.116");
      expect(result.record.executionRuntime).toBe(currentQualificationRuntime("grok", process.env));
      expect(readQualificationEvidence(evidencePath).providers.grok?.executionRuntime)
        .toBe(currentQualificationRuntime("grok", process.env));
    } finally {
      if (previousCommand === undefined) delete process.env.GROK_ACP_COMMAND;
      else process.env.GROK_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.GROK_ACP_ARGS;
      else process.env.GROK_ACP_ARGS = previousArgs;
    }
  });

  it("reuses cached evidence only when the active executable version agrees", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-runtime-cache-"));
    const evidencePath = join(root, "qualification.json");
    const agent = acpAgentExecutable(root, "pass", "1.0.116");
    const previousCommand = process.env.GROK_ACP_COMMAND;
    const previousArgs = process.env.GROK_ACP_ARGS;
    Object.assign(process.env, { GROK_ACP_COMMAND: agent.path, GROK_ACP_ARGS: "agent stdio" }, agent.env);
    try {
      const cached = passingRecord({
        provider: "grok",
        providerVersion: "1.0.116",
        executionRuntime: currentQualificationRuntime("grok", process.env),
      });
      writeQualificationRecord(cached, evidencePath);

      const { qualifyProviderIfNeeded } = await import("../src/providers/qualification.js");
      const result = await qualifyProviderIfNeeded({
        providerId: "grok",
        installedVersion: "1.0.116",
        evidencePath,
        bridgeCommit: "f".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: process.env,
      });

      expect(result.ran).toBe(false);
      expect(result.record).toEqual(cached);
    } finally {
      if (previousCommand === undefined) delete process.env.GROK_ACP_COMMAND;
      else process.env.GROK_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.GROK_ACP_ARGS;
      else process.env.GROK_ACP_ARGS = previousArgs;
    }
  });

  it("surfaces persistent pass, degraded and unqualified states for health without rerunning tests", () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-health-"));
    const evidencePath = join(root, "qualification.json");
    // Grok is registry-version-locked (assertReleaseLockedVersion) -- unlike
    // native cursor previously, an arbitrary fabricated version can never be
    // "current" for it, so the matching-version case must use the real lock.
    const nativeRecord = (overrides: Partial<ProviderQualificationRecord> = {}) => passingRecord({
      provider: "grok",
      providerVersion: "1.0.116",
      executionRuntime: currentQualificationRuntime("grok"),
      ...overrides,
    });
    writeQualificationRecord(nativeRecord(), evidencePath);

    expect(qualificationHealthCheck("grok", "1.0.116", evidencePath)).toMatchObject({
      status: "green",
      message: expect.stringContaining("qualified"),
    });

    writeQualificationRecord(nativeRecord({
      overall: "fail",
      checks: [
        { name: "version", status: "pass" },
        { name: "fresh_prompt", status: "fail", diagnostic: "JSON envelope drift" },
        { name: "session_resume", status: "not_applicable" },
      ],
    }), evidencePath);
    expect(qualificationHealthCheck("grok", "1.0.116", evidencePath)).toMatchObject({
      status: "red",
      message: expect.stringMatching(/degraded.*fresh_prompt/i),
    });

    expect(qualificationHealthCheck("grok", "9.9.10", evidencePath)).toMatchObject({
      status: "amber",
      message: expect.stringMatching(/9\.9\.10.*unqualified/i),
    });
  });

  it("accepts native Grok result/session evidence without semantic marker prose", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-native-grok-"));
    const agent = acpAgentExecutable(root, "pass", "1.0.116");
    const previousCommand = process.env.GROK_ACP_COMMAND;
    const previousArgs = process.env.GROK_ACP_ARGS;
    Object.assign(process.env, { GROK_ACP_COMMAND: agent.path, GROK_ACP_ARGS: "agent stdio" }, agent.env);
    try {
      const result = await qualifyProvider({
        providerId: "grok",
        evidencePath: join(root, "qualification.json"),
        bridgeCommit: "4".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: process.env,
      });

      expect(result.overall).toBe("pass");
      expect(result.checks.find((check) => check.name === "session_resume")?.status).toBe("pass");
    } finally {
      if (previousCommand === undefined) delete process.env.GROK_ACP_COMMAND;
      else process.env.GROK_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.GROK_ACP_ARGS;
      else process.env.GROK_ACP_ARGS = previousArgs;
    }
  });

  it("accepts strict Cursor conversation evidence without semantic marker prose", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-native-cursor-"));
    const agent = acpAgentExecutable(root, "pass", CURSOR_ACP_VERSION);
    const previousCommand = process.env.CURSOR_ACP_COMMAND;
    const previousArgs = process.env.CURSOR_ACP_ARGS;
    Object.assign(process.env, { CURSOR_ACP_COMMAND: agent.path, CURSOR_ACP_ARGS: "acp" }, agent.env);
    try {
      const result = await qualifyProvider({
        providerId: "cursor",
        evidencePath: join(root, "qualification.json"),
        bridgeCommit: "4".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: process.env,
      });

      expect(result.overall).toBe("pass");
      expect(result.checks.find((check) => check.name === "session_resume")?.status).toBe("pass");
    } finally {
      if (previousCommand === undefined) delete process.env.CURSOR_ACP_COMMAND;
      else process.env.CURSOR_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CURSOR_ACP_ARGS;
      else process.env.CURSOR_ACP_ARGS = previousArgs;
    }
  });

  it("fails closed when a required native session identity is missing", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-native-missing-session-"));
    const agent = acpAgentExecutable(root, "missing_session", "1.0.116");
    const previousCommand = process.env.GROK_ACP_COMMAND;
    const previousArgs = process.env.GROK_ACP_ARGS;
    Object.assign(process.env, { GROK_ACP_COMMAND: agent.path, GROK_ACP_ARGS: "agent stdio" }, agent.env);
    try {
      const result = await qualifyProvider({
        providerId: "grok",
        evidencePath: join(root, "qualification.json"),
        bridgeCommit: "4".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: process.env,
      });

      expect(result.overall).toBe("fail");
      expect(result.checks.find((check) => check.name === "fresh_prompt")).toMatchObject({
        status: "fail",
        diagnostic: expect.stringMatching(/session|stopped before confirming completion/i),
      });
      expect(result.checks.find((check) => check.name === "session_resume")?.status).toBe("not_applicable");
    } finally {
      if (previousCommand === undefined) delete process.env.GROK_ACP_COMMAND;
      else process.env.GROK_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.GROK_ACP_ARGS;
      else process.env.GROK_ACP_ARGS = previousArgs;
    }
  });

  it("fails closed on malformed provider-native envelopes", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-qualification-native-malformed-"));
    const agent = acpAgentExecutable(root, "malformed", CURSOR_ACP_VERSION);
    const previousCommand = process.env.CURSOR_ACP_COMMAND;
    const previousArgs = process.env.CURSOR_ACP_ARGS;
    Object.assign(process.env, { CURSOR_ACP_COMMAND: agent.path, CURSOR_ACP_ARGS: "acp" }, agent.env);
    try {
      const result = await qualifyProvider({
        providerId: "cursor",
        evidencePath: join(root, "qualification.json"),
        bridgeCommit: "4".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: process.env,
      });

      expect(result.overall).toBe("fail");
      expect(result.checks.find((check) => check.name === "fresh_prompt")).toMatchObject({
        status: "fail",
        // "provider native result parsing failed" is native-transport wording
        // (qualifyProvider rethrows ACP errors verbatim); a corrupted ACP
        // wire response surfaces as a dropped connection instead.
        diagnostic: expect.stringMatching(/native result parsing|JSON|connection closed/i),
      });
    } finally {
      if (previousCommand === undefined) delete process.env.CURSOR_ACP_COMMAND;
      else process.env.CURSOR_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CURSOR_ACP_ARGS;
      else process.env.CURSOR_ACP_ARGS = previousArgs;
    }
  });

  it("runs repository-grounding qualification with native tools for cursor", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-grounding-cursor-"));
    const agent = acpAgentExecutable(root, "grounding_pass", CURSOR_ACP_VERSION);
    const previousCommand = process.env.CURSOR_ACP_COMMAND;
    const previousArgs = process.env.CURSOR_ACP_ARGS;
    Object.assign(process.env, { CURSOR_ACP_COMMAND: agent.path, CURSOR_ACP_ARGS: "acp" }, agent.env);
    try {
      const result = await qualifyProvider({
        providerId: "cursor",
        evidencePath: join(root, "qualification.json"),
        bridgeCommit: "6".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: process.env,
      });
      expect(result.overall).toBe("pass");
      expect(result.checks.find((check) => check.name === "repository_grounding")).toEqual({
        name: "repository_grounding",
        status: "pass",
      });
    } finally {
      if (previousCommand === undefined) delete process.env.CURSOR_ACP_COMMAND;
      else process.env.CURSOR_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CURSOR_ACP_ARGS;
      else process.env.CURSOR_ACP_ARGS = previousArgs;
    }
  });

  it("fails repository grounding when the native answer omits the repository instruction marker", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-grounding-omission-"));
    const agent = acpAgentExecutable(root, "grounding_omit_instruction", "1.0.116");
    const previousCommand = process.env.GROK_ACP_COMMAND;
    const previousArgs = process.env.GROK_ACP_ARGS;
    Object.assign(process.env, { GROK_ACP_COMMAND: agent.path, GROK_ACP_ARGS: "agent stdio" }, agent.env);
    try {
      const result = await qualifyProvider({
        providerId: "grok",
        evidencePath: join(root, "qualification.json"),
        bridgeCommit: "7".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: process.env,
      });
      expect(result.overall).toBe("fail");
      expect(result.checks.find((check) => check.name === "repository_grounding")).toMatchObject({
        status: "fail",
        diagnostic: expect.stringMatching(/repository instruction marker/i),
      });
    } finally {
      if (previousCommand === undefined) delete process.env.GROK_ACP_COMMAND;
      else process.env.GROK_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.GROK_ACP_ARGS;
      else process.env.GROK_ACP_ARGS = previousArgs;
    }
  });

  it("fails repository grounding when the native answer returns the wrong source fact", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-grounding-wrong-source-"));
    const agent = acpAgentExecutable(root, "grounding_omit_source", "1.0.116");
    const previousCommand = process.env.GROK_ACP_COMMAND;
    const previousArgs = process.env.GROK_ACP_ARGS;
    Object.assign(process.env, { GROK_ACP_COMMAND: agent.path, GROK_ACP_ARGS: "agent stdio" }, agent.env);
    try {
      const result = await qualifyProvider({
        providerId: "grok",
        evidencePath: join(root, "qualification.json"),
        bridgeCommit: "9".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: process.env,
      });
      expect(result.overall).toBe("fail");
      expect(result.checks.find((check) => check.name === "repository_grounding")).toMatchObject({
        status: "fail",
        diagnostic: expect.stringMatching(/source fact/i),
      });
    } finally {
      if (previousCommand === undefined) delete process.env.GROK_ACP_COMMAND;
      else process.env.GROK_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.GROK_ACP_ARGS;
      else process.env.GROK_ACP_ARGS = previousArgs;
    }
  });

  it("keeps provider capacity exhaustion distinct from a deterministic grounding failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-grounding-capacity-"));
    const agent = acpAgentExecutable(root, "capacity", "1.0.116");
    const previousCommand = process.env.GROK_ACP_COMMAND;
    const previousArgs = process.env.GROK_ACP_ARGS;
    Object.assign(process.env, { GROK_ACP_COMMAND: agent.path, GROK_ACP_ARGS: "agent stdio" }, agent.env);
    try {
      const result = await qualifyProvider({
        providerId: "grok",
        evidencePath: join(root, "qualification.json"),
        bridgeCommit: "8".repeat(40),
        cwd: root,
        homeDir: root,
        timeoutMs: 5_000,
        env: process.env,
      });
      expect(result.overall).toBe("degraded");
      expect(result.checks.find((check) => check.name === "repository_grounding")).toMatchObject({
        status: "capacity_exhausted",
        diagnostic: expect.stringMatching(/usage limit/i),
      });
    } finally {
      if (previousCommand === undefined) delete process.env.GROK_ACP_COMMAND;
      else process.env.GROK_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.GROK_ACP_ARGS;
      else process.env.GROK_ACP_ARGS = previousArgs;
    }
  });

});
