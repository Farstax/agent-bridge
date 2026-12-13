import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { runAcpApiKeyProbe } from "../src/providers/acpAuthProbe.js";
import { readProcessStartTicks } from "../src/runOwnedProcesses.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROVIDER_API_KEY_AUTH,
  clearProviderApiKeyVerificationCache,
  filterProviderCredentialEnv,
  getProviderApiKeyCapability,
  isProviderApiKeyVerified,
  redactProviderApiKeySecrets,
  verifyConfiguredProviderApiKeys,
  verifyProviderApiKey,
  type ProviderApiKeyProbeExecutor,
} from "../src/providers/apiKeyAuth.js";
import type { ProviderId } from "../src/providers/types.js";
import { assertProviderId } from "../src/providers/registry.js";

// Every provider is ACP-backed now; no native-CLI provider remains to
// exercise the bounded native probe path.
const nativeProviderCases: Array<{ provider: ProviderId; envVar: string; commandEnv: string }> = [];

const tempDirs: string[] = [];

afterEach(() => {
  clearProviderApiKeyVerificationCache();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("provider API-key authentication", () => {
  it("selects a free model and finishes auth-probe process containment before returning", async () => {
    const root = mkdtempSync(join(tmpdir(), "acp-auth-probe-owned-"));
    tempDirs.push(root);
    const pidfile = join(root, "descendant.pid");
    const freeModel = "openrouter/example/model:free";
    try {
      await runAcpApiKeyProbe({
        label: "OpenRouter test",
        command: process.execPath,
        args: [resolve("node_modules/tsx/dist/cli.mjs"), resolve("test/support/fakeQualificationAcpAgent.ts")],
        env: { PATH: process.env.PATH, FAKE_ACP_MODE: "auth_probe_descendant",
          FAKE_ACP_REQUIRED_MODEL: freeModel, FAKE_ACP_DESCENDANT_PID_FILE: pidfile },
        selectModel: value => value.startsWith("openrouter/") && value.endsWith(":free"),
      });
      const { pid, startTicks } = JSON.parse(readFileSync(pidfile, "utf8"));
      expect(pid).toBeGreaterThan(0);
      expect(readProcessStartTicks(pid)).not.toBe(startTicks);
    } finally {
      if (existsSync(pidfile)) {
        const { pid, startTicks } = JSON.parse(readFileSync(pidfile, "utf8"));
        // Clean only the exact process incarnation observed by the fixture.
        if (startTicks && readProcessStartTicks(pid) === startTicks) {
          try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
        }
      }
    }
  }, 20_000);

  it("rejects an auth probe when the advertised catalogue has no free OpenRouter model", async () => {
    await expect(runAcpApiKeyProbe({
      label: "OpenRouter test",
      command: process.execPath,
      args: [resolve("node_modules/tsx/dist/cli.mjs"), resolve("test/support/fakeQualificationAcpAgent.ts")],
      env: { PATH: process.env.PATH, FAKE_ACP_REQUIRED_MODEL: "openrouter/example/paid-model" },
      selectModel: value => value.startsWith("openrouter/") && value.endsWith(":free"),
    })).rejects.toThrow(/no authorized model/);
  }, 20_000);

  it("classifies every supported provider and rejects unknown providers", () => {
    expect(Object.keys(PROVIDER_API_KEY_AUTH).sort()).toEqual(["agy", "claude", "codex", "cursor", "grok", "opencode"]);
    expect(getProviderApiKeyCapability("cursor")?.envVar).toBe("CURSOR_API_KEY");
    expect(getProviderApiKeyCapability("claude")?.verification).toBe("bounded_acp_turn");
    expect(getProviderApiKeyCapability("grok")?.verification).toBe("bounded_acp_turn");
    expect(getProviderApiKeyCapability("cursor")?.verification).toBe("bounded_acp_turn");
    expect(getProviderApiKeyCapability("future-provider")).toBeNull();
  });

  it.each(nativeProviderCases)("requires a successful bounded native probe for $provider", async ({ provider, envVar, commandEnv }) => {
    const homeDir = mkdtempSync(join(tmpdir(), `agent-bridge-${provider}-auth-test-`));
    tempDirs.push(homeDir);
    const apiKey = `secret-${provider}-572`;
    const env = {
      [envVar]: apiKey,
      [commandEnv]: `fake-${provider}`,
      TELEGRAM_BOT_TOKEN: "telegram-secret",
      ANTHROPIC_AUTH_TOKEN: "unrelated-provider-secret",
    };
    let call: { command: string; args: string[]; env: NodeJS.ProcessEnv; timeout: number } | null = null;
    const execFile: ProviderApiKeyProbeExecutor = async (command, args, options) => {
      call = { command, args, env: options.env, timeout: options.timeout };
      if (provider === "agy") {
        const isolatedHome = String(options.env.HOME);
        expect(isolatedHome).not.toBe(homeDir);
        const settings = JSON.parse(readFileSync(join(isolatedHome, ".gemini", "antigravity-cli", "settings.json"), "utf8"));
        expect(settings.modelProvider).toBe("gemini");
      }
    };

    await expect(verifyProviderApiKey(provider, { env, execFile, useCache: false })).resolves.toBe(true);
    expect(call).not.toBeNull();
    expect(call!.command).toBe(`fake-${provider}`);
    expect(call!.args.join(" ")).not.toContain(apiKey);
    expect(call!.env[envVar]).toBe(apiKey);
    expect(call!.env.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(call!.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(call!.timeout).toBe(15_000);
  });

  it("verifies Claude through the selected ACP probe and isolates unrelated credentials", async () => {
    const env = {
      ANTHROPIC_API_KEY: "claude-acp-secret",
      CLAUDE_COMMAND: "must-not-be-used",
      TELEGRAM_BOT_TOKEN_CLAUDE: "telegram-secret",
      CODEX_API_KEY: "unrelated-codex-secret",
    };
    let probeEnv: NodeJS.ProcessEnv | null = null;
    await expect(verifyProviderApiKey("claude", {
      env,
      useCache: false,
      acpProbe: async (_provider, candidateEnv) => { probeEnv = candidateEnv; },
      execFile: async () => { throw new Error("native Claude probe must not execute"); },
    })).resolves.toBe(true);
    expect(probeEnv).not.toBeNull();
    expect(probeEnv!.ANTHROPIC_API_KEY).toBe("claude-acp-secret");
    expect(probeEnv!.TELEGRAM_BOT_TOKEN_CLAUDE).toBeUndefined();
    expect(probeEnv!.CODEX_API_KEY).toBeUndefined();
  });

  it.each(nativeProviderCases)("does not treat a non-empty $envVar as proof for $provider", async ({ provider, envVar }) => {
    const env = { [envVar]: `invalid-${provider}-572` };
    const execFile: ProviderApiKeyProbeExecutor = async () => {
      throw new Error("provider rejected credential");
    };
    await expect(verifyProviderApiKey(provider, { env, execFile, useCache: false })).resolves.toBe(false);
    expect(isProviderApiKeyVerified(provider, env)).toBe(false);
  });

  it("verifies Grok through the selected ACP probe and isolates unrelated credentials", async () => {
    const env = {
      XAI_API_KEY: "grok-acp-secret",
      GROK_COMMAND: "must-not-be-used",
      TELEGRAM_BOT_TOKEN_GROK: "telegram-secret",
      ANTHROPIC_API_KEY: "unrelated-claude-secret",
    };
    let probeEnv: NodeJS.ProcessEnv | null = null;
    await expect(verifyProviderApiKey("grok", {
      env,
      useCache: false,
      acpProbe: async (_provider, candidateEnv) => { probeEnv = candidateEnv; },
      execFile: async () => { throw new Error("native Grok probe must not execute"); },
    })).resolves.toBe(true);
    expect(probeEnv).not.toBeNull();
    expect(probeEnv!.XAI_API_KEY).toBe("grok-acp-secret");
    expect(probeEnv!.TELEGRAM_BOT_TOKEN_GROK).toBeUndefined();
    expect(probeEnv!.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("verifies Cursor through the selected ACP probe and isolates unrelated credentials", async () => {
    const env = {
      CURSOR_API_KEY: "cursor-acp-secret",
      CURSOR_ACP_COMMAND: "must-not-be-used",
      TELEGRAM_BOT_TOKEN_CURSOR: "telegram-secret",
      ANTHROPIC_API_KEY: "unrelated-claude-secret",
    };
    let probeEnv: NodeJS.ProcessEnv | null = null;
    await expect(verifyProviderApiKey("cursor", {
      env,
      useCache: false,
      acpProbe: async (_provider, candidateEnv) => { probeEnv = candidateEnv; },
      execFile: async () => { throw new Error("native Cursor probe must not execute"); },
    })).resolves.toBe(true);
    expect(probeEnv).not.toBeNull();
    expect(probeEnv!.CURSOR_API_KEY).toBe("cursor-acp-secret");
    expect(probeEnv!.TELEGRAM_BOT_TOKEN_CURSOR).toBeUndefined();
    expect(probeEnv!.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("preserves opt-in custom ACP configuration independently of managed OpenCode", () => {
    const env = { OPENCODE_CONFIG: "/custom/opencode.json", OPENCODE_TEST_HOME: "/custom/home" };
    expect(filterProviderCredentialEnv("custom-acp", env)).toMatchObject(env);
  });

  it("isolates and redacts OpenRouter credentials in unrelated provider children", () => {
    const env = { OPENROUTER_API_KEY: "openrouter-test-secret-572" };
    for (const bot of ["codex", "claude", "antigravity", "grok", "cursor", "custom-acp"] as const) {
      expect(filterProviderCredentialEnv(bot, env).OPENROUTER_API_KEY).toBeUndefined();
    }
    expect(redactProviderApiKeySecrets("key=openrouter-test-secret-572", env))
      .toBe("key=[REDACTED_PROVIDER_CREDENTIAL]");
  });

  it("passes an OpenRouter key only to OpenCode after a successful ACP verification", async () => {
    const provider = assertProviderId("opencode");
    const env = {
      OPENROUTER_API_KEY: "openrouter-test-secret-572",
      OPENAI_API_KEY: "unrelated-openai-secret",
      CODEX_API_KEY: "unrelated-codex-secret",
    };
    expect(getProviderApiKeyCapability(provider)).toMatchObject({
      envVar: "OPENROUTER_API_KEY",
      verification: "bounded_acp_turn",
    });
    // Use the existing probe seam; this does not establish real upstream auth.
    const bot = "opencode" as Parameters<typeof filterProviderCredentialEnv>[0];
    expect(filterProviderCredentialEnv(bot, env).OPENROUTER_API_KEY).toBeUndefined();
    await expect(verifyProviderApiKey(provider, {
      env,
      acpProbe: async () => { throw new Error("authentication required"); },
      useCache: false,
    })).resolves.toBe(false);
    expect(filterProviderCredentialEnv(bot, env).OPENROUTER_API_KEY).toBeUndefined();
    let called = false;
    await expect(verifyProviderApiKey(provider, {
      env,
      acpProbe: async (id, probeEnv) => {
        called = true;
        expect(id).toBe("opencode");
        expect(probeEnv.OPENROUTER_API_KEY).toBe(env.OPENROUTER_API_KEY);
        expect(probeEnv.OPENAI_API_KEY).toBeUndefined();
        expect(probeEnv.CODEX_API_KEY).toBeUndefined();
      },
    })).resolves.toBe(true);
    expect(called).toBe(true);
    const child = filterProviderCredentialEnv(bot, env);
    expect(child.OPENROUTER_API_KEY).toBe(env.OPENROUTER_API_KEY);
    expect(child.OPENAI_API_KEY).toBeUndefined();
    expect(child.CODEX_API_KEY).toBeUndefined();
  });

  it("does not treat a non-empty ANTHROPIC_API_KEY as proof when the ACP adapter rejects it", async () => {
    const env = { ANTHROPIC_API_KEY: "invalid-claude-572" };
    await expect(verifyProviderApiKey("claude", {
      env,
      useCache: false,
      acpProbe: async () => { throw new Error("authentication required"); },
    })).resolves.toBe(false);
    expect(isProviderApiKeyVerified("claude", env)).toBe(false);
  });

  it("does not probe when the key is missing or blank", async () => {
    let calls = 0;
    const acpProbe = async () => { calls += 1; };
    await expect(verifyProviderApiKey("claude", { env: {}, acpProbe, useCache: false })).resolves.toBe(false);
    await expect(verifyProviderApiKey("claude", { env: { ANTHROPIC_API_KEY: "   " }, acpProbe, useCache: false })).resolves.toBe(false);
    expect(calls).toBe(0);
  });

  it("caches successful verification for the exact key fingerprint", async () => {
    let calls = 0;
    const acpProbe = async () => {
      calls += 1;
    };
    const env = { CURSOR_API_KEY: "cursor-cache-key" };

    await expect(verifyProviderApiKey("cursor", { env, acpProbe })).resolves.toBe(true);
    await expect(verifyProviderApiKey("cursor", { env, acpProbe })).resolves.toBe(true);
    expect(calls).toBe(1);
    expect(isProviderApiKeyVerified("cursor", env)).toBe(true);

    const changedEnv = { CURSOR_API_KEY: "cursor-cache-key-2" };
    expect(isProviderApiKeyVerified("cursor", changedEnv)).toBe(false);
    await expect(verifyProviderApiKey("cursor", { env: changedEnv, acpProbe })).resolves.toBe(true);
    expect(calls).toBe(2);
  });

  it("withholds an unverified candidate key and unrelated provider secrets from runtime children", async () => {
    const env = {
      CODEX_API_KEY: "codex-candidate",
      OPENAI_API_KEY: "legacy-codex-secret",
      ANTHROPIC_API_KEY: "unrelated-claude-secret",
    };
    const before = filterProviderCredentialEnv("codex", env);
    expect(before.CODEX_API_KEY).toBeUndefined();
    expect(before.OPENAI_API_KEY).toBe("legacy-codex-secret");
    expect(before.ANTHROPIC_API_KEY).toBeUndefined();

    await expect(verifyProviderApiKey("codex", {
      env,
      acpProbe: async () => undefined,
    })).resolves.toBe(true);
    const after = filterProviderCredentialEnv("codex", env);
    expect(after.CODEX_API_KEY).toBe("codex-candidate");
    expect(after.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("forces the temporary background-task mitigation only into Claude runtime children", () => {
    const env = {
      PATH: "/usr/bin",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "0",
    };

    const claude = filterProviderCredentialEnv("claude", env);
    expect(claude.PATH).toBe("/usr/bin");
    expect(claude.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");

    expect(filterProviderCredentialEnv("codex", env).CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBeUndefined();
    expect(filterProviderCredentialEnv("antigravity", env).CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBeUndefined();
    expect(filterProviderCredentialEnv(undefined, env).CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBeUndefined();
  });

  it("verifies configured providers in parallel without blocking on one probe", async () => {
    const env = { CODEX_API_KEY: "codex-key", ANTHROPIC_API_KEY: "claude-key" };
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const acpProbe = async (provider: ProviderId) => {
      started.push(`${provider}-acp-probe`);
      await gate;
    };

    const verification = verifyConfiguredProviderApiKeys({
      env,
      acpProbe,
      useCache: false,
    });
    await Promise.resolve();
    expect(started.sort()).toEqual(["claude-acp-probe", "codex-acp-probe"]);
    release();
    await verification;
  });

  it("does not invent Agy ACP API-key authentication", async () => {
    expect(getProviderApiKeyCapability("agy")?.verification).toBe("bounded_native_turn");
    await expect(verifyProviderApiKey("agy", {
      env: { GEMINI_API_KEY: "should-not-probe-native-agy" },
      useCache: false,
      execFile: async () => { throw new Error("native Agy probe must not execute"); },
    })).resolves.toBe(false);
  });

  it("redacts configured provider credentials without redacting ordinary text", () => {
    const env = { ANTHROPIC_API_KEY: "claude-secret-572", XAI_API_KEY: "grok-secret-572" };
    const input = "claude-secret-572 ordinary grok-secret-572";
    const output = redactProviderApiKeySecrets(input, env);
    expect(output).toBe("[REDACTED_PROVIDER_CREDENTIAL] ordinary [REDACTED_PROVIDER_CREDENTIAL]");
    expect(output).not.toContain("secret-572");
  });
});
