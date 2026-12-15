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
} from "../src/providers/apiKeyAuth.js";
import type { ProviderId } from "../src/providers/types.js";
import { assertProviderId } from "../src/providers/registry.js";

const tempDirs: string[] = [];

afterEach(() => {
  clearProviderApiKeyVerificationCache();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("provider API-key authentication", () => {
  it("isolates the actual probe subprocess from credential directories and other provider keys", async () => {
    const root = mkdtempSync(join(tmpdir(), "probe-env-"));
    tempDirs.push(root);
    const capture = join(root, "env.json");
    await runAcpApiKeyProbe({
      label: "isolation", command: process.execPath,
      args: [resolve("node_modules/tsx/dist/cli.mjs"), resolve("test/support/fakeQualificationAcpAgent.ts")],
      credentialEnvVar: "ANTHROPIC_API_KEY",
      env: { PATH: process.env.PATH, CREDENTIALS_DIRECTORY: root, ANTHROPIC_API_KEY: "candidate", CODEX_API_KEY: "other", ANTHROPIC_AUTH_TOKEN: "cached", OPENROUTER_API_KEY: "other", FAKE_ACP_CAPTURE_ENV: capture },
    });
    const child = JSON.parse(readFileSync(capture, "utf8"));
    expect(child.ANTHROPIC_API_KEY).toBe("candidate");
    for (const key of ["CREDENTIALS_DIRECTORY", "CODEX_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENROUTER_API_KEY"]) expect(child[key]).toBeUndefined();
    expect(child.HOME).not.toBe(process.env.HOME);
  }, 20000);

  it.each([
    { answer: "Authentication required", stop: "end_turn" },
    { answer: "", stop: "end_turn" },
    { answer: "OK", stop: "max_tokens" },
  ])("rejects unverified ACP answer $answer / $stop without a model selector", async ({ answer, stop }) => {
    await expect(runAcpApiKeyProbe({
      label: "test", command: process.execPath,
      args: [resolve("node_modules/tsx/dist/cli.mjs"), resolve("test/support/fakeQualificationAcpAgent.ts")],
      env: { PATH: process.env.PATH, FAKE_ACP_PROBE_ANSWER: answer, FAKE_ACP_PROBE_STOP: stop },
    })).rejects.toThrow(/verified answer/);
  }, 20_000);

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

  describe("bounded model-attempt retries", () => {
    const fakeArgs = [resolve("node_modules/tsx/dist/cli.mjs"), resolve("test/support/fakeQualificationAcpAgent.ts")];
    const free = (name: string) => `openrouter/example/${name}:free`;
    const probe = (results: Record<string, string>, extra: Record<string, unknown> = {}, log?: string) => runAcpApiKeyProbe({
      label: "OpenRouter test", command: process.execPath, args: fakeArgs,
      env: { PATH: process.env.PATH, FAKE_ACP_MODEL_RESULTS: JSON.stringify(results),
        ...(log ? { FAKE_ACP_EVENT_LOG: log } : {}) },
      selectModel: value => value.startsWith("openrouter/") && value.endsWith(":free"),
      ...extra,
    });
    const logPath = () => {
      const root = mkdtempSync(join(tmpdir(), "acp-probe-log-"));
      tempDirs.push(root);
      return join(root, "events.log");
    };

    it("honours a caller-supplied timeoutMs instead of the 15s default", async () => {
      const started = Date.now();
      await expect(runAcpApiKeyProbe({
        label: "OpenRouter test", command: process.execPath, args: fakeArgs,
        env: { PATH: process.env.PATH, FAKE_ACP_PROMPT_DELAY_MS: "10000" },
        timeoutMs: 400,
      })).rejects.toThrow(/timed out after 400ms/);
      expect(Date.now() - started).toBeLessThan(8_000);
    }, 20_000);

    it("retries the next free model inside the same ACP session after a rate limit", async () => {
      const log = logPath();
      await probe({ [free("a")]: "error:429 rate limit exceeded, retry later", [free("b")]: "OK." },
        { maxModelAttempts: 3 }, log);
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
        "session.new", `prompt:${free("a")}`, `prompt:${free("b")}`,
      ]);
    }, 20_000);

    it("retries after a non-OK answer and accepts a later exact OK", async () => {
      await expect(probe({ [free("a")]: "Sure, here you go", [free("b")]: "OK" }, { maxModelAttempts: 3 })).resolves.toBeUndefined();
    }, 20_000);

    it("tries only the first model by default", async () => {
      const log = logPath();
      await expect(probe({ [free("a")]: "error:429 rate limit", [free("b")]: "OK" }, {}, log)).rejects.toThrow();
      expect(readFileSync(log, "utf8")).not.toContain(free("b"));
    }, 20_000);

    it.each(["401 Unauthorized", "Invalid API key", "403 Forbidden", "invalid_api_key", "authentication failed"])(
      "fails fast without trying further models on auth failure (%s)", async (message) => {
        const log = logPath();
        await expect(probe({ [free("a")]: `error:${message}`, [free("b")]: "OK" }, { maxModelAttempts: 3 }, log)).rejects.toThrow();
        expect(readFileSync(log, "utf8")).not.toContain(free("b"));
      }, 20_000);

    it("accepts trivial trailing punctuation only on an exact OK answer", async () => {
      await expect(probe({ [free("a")]: "ok!" })).resolves.toBeUndefined();
      for (const answer of ["OK, done", "OK OK", "", "Not OK"]) {
        await expect(probe({ [free("a")]: answer })).rejects.toThrow(/verified answer/);
      }
    }, 40_000);

    it("rejects a non-end_turn stop reason even with an OK answer", async () => {
      await expect(runAcpApiKeyProbe({
        label: "test", command: process.execPath, args: fakeArgs,
        env: { PATH: process.env.PATH, FAKE_ACP_PROBE_ANSWER: "OK.", FAKE_ACP_PROBE_STOP: "max_tokens" },
        maxModelAttempts: 3,
      })).rejects.toThrow(/verified answer/);
    }, 20_000);

    it("exhausts the attempt budget and reports the failure", async () => {
      const log = logPath();
      await expect(probe({ [free("a")]: "error:429 rate limit", [free("b")]: "error:503 overloaded",
        [free("c")]: "error:429 rate limit", [free("d")]: "OK" }, { maxModelAttempts: 3 }, log)).rejects.toThrow();
      expect(readFileSync(log, "utf8")).not.toContain(free("d"));
    }, 20_000);
  });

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
    expect(getProviderApiKeyCapability("cursor")).toBeNull();
    expect(getProviderApiKeyCapability("claude")?.verification).toBe("bounded_acp_turn");
    expect(getProviderApiKeyCapability("grok")?.verification).toBe("bounded_acp_turn");
    expect(getProviderApiKeyCapability("future-provider")).toBeNull();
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
    })).resolves.toBe(true);
    expect(probeEnv).not.toBeNull();
    expect(probeEnv!.ANTHROPIC_API_KEY).toBe("claude-acp-secret");
    expect(probeEnv!.TELEGRAM_BOT_TOKEN_CLAUDE).toBeUndefined();
    expect(probeEnv!.CODEX_API_KEY).toBeUndefined();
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
    })).resolves.toBe(true);
    expect(probeEnv).not.toBeNull();
    expect(probeEnv!.XAI_API_KEY).toBe("grok-acp-secret");
    expect(probeEnv!.TELEGRAM_BOT_TOKEN_GROK).toBeUndefined();
    expect(probeEnv!.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("fails closed for Cursor without an advertised key-only auth method", async () => {
    await expect(verifyProviderApiKey("cursor", { env: { CURSOR_API_KEY: "candidate" }, acpProbe: async () => { throw new Error("must not probe"); } })).resolves.toBe(false);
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
    const env = { ANTHROPIC_API_KEY: "cursor-cache-key" };

    await expect(verifyProviderApiKey("claude", { env, acpProbe })).resolves.toBe(true);
    await expect(verifyProviderApiKey("claude", { env, acpProbe })).resolves.toBe(true);
    expect(calls).toBe(1);
    expect(isProviderApiKeyVerified("claude", env)).toBe(true);

    const changedEnv = { ANTHROPIC_API_KEY: "cursor-cache-key-2" };
    expect(isProviderApiKeyVerified("claude", changedEnv)).toBe(false);
    await expect(verifyProviderApiKey("claude", { env: changedEnv, acpProbe })).resolves.toBe(true);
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
    expect(before.OPENAI_API_KEY).toBeUndefined();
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
    expect(getProviderApiKeyCapability("agy")).toBeNull();
    await expect(verifyProviderApiKey("agy", {
      env: { GEMINI_API_KEY: "should-not-probe-native-agy" },
      useCache: false,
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
