import * as acp from "@agentclientprotocol/sdk/unstable";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildCliInvocation, toUserMessage } from "../src/cli.js";
import { runAcpTurn } from "../src/acp/client.js";
import { getLockedAcpRegistryEntry } from "../src/providers/acpRegistry.js";
import { resolveProviderRuntime, runAcpProviderTurn } from "../src/providers/acpRuntime.js";
import { claudeAcpPolicy } from "../src/providers/claudeAcpPolicy.js";
import { getAcpProviderPolicy, supportsToolFreeMode } from "../src/providers/registry.js";
import { claudeCredentialLockFile, claudeCredentialsFile, isProviderRuntimeAuthDegraded } from "../src/providers/runtimeAvailability.js";
import { getAvailableCliKinds } from "../src/interactiveCliAuth.js";
import type { ProviderInvocationRequest } from "../src/providers/types.js";

function request(overrides: Partial<ProviderInvocationRequest> = {}): ProviderInvocationRequest {
  return {
    prompt: "hello",
    sessionId: null,
    command: "claude",
    model: null,
    executionMode: "safe",
    outputFormat: "stream-json",
    soulContext: null,
    attachments: [],
    outputDir: null,
    effort: null,
    toolMode: "default",
    ...overrides,
  };
}

describe("Claude ACP provider", () => {
  it.each([
    ["THROW_PROVIDER_PERMISSION_ERROR", true, null],
    ["THROW_PROVIDER_AUTH_REQUIRED", true, null],
    ["THROW_PROVIDER_AUTH_REQUIRED", false, "credentials_unavailable"],
    ["THROW_CLAUDE_REFRESH_FAILURE", true, "oauth_refresh_failed"],
  ] as const)("uses credential-specific evidence before degrading availability (%s, file=%s)", async (prompt, hasCredentials, reason) => {
    const home = mkdtempSync(join(tmpdir(), "claude-auth-evidence-"));
    try {
      mkdirSync(join(home, ".claude"), { recursive: true });
      if (hasCredentials) writeFileSync(claudeCredentialsFile(home), "{}");
      const env = {
        HOME: home,
        CLAUDE_CONFIG_DIR: undefined,
        ANTHROPIC_API_KEY: undefined,
        CREDENTIALS_DIRECTORY: undefined,
        CLAUDE_ACP_COMMAND: process.execPath,
        CLAUDE_ACP_ARGS: `--import tsx ${fileURLToPath(new URL("./support/fakeAcpAgent.ts", import.meta.url))}`,
      };
      const invoke = (text: string) => runAcpProviderTurn("claude", request({ prompt: text }), process.cwd(), {
        timeoutMs: 5_000, idleTimeoutMs: 5_000, contextEnv: env,
      }, { conversationId: "claude-auth-evidence", runId: "claude-auth-evidence" });
      const failure = await invoke(prompt).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toMatch(/Internal error|Authentication required/i);
      if (prompt === "THROW_PROVIDER_PERMISSION_ERROR") expect(toUserMessage(failure as Error)).toBe("MCP tool permission denied: unauthorized");
      if (reason === "credentials_unavailable") expect(toUserMessage(failure as Error)).toContain("credentials are missing or unreadable");
      if (reason === "oauth_refresh_failed") expect(toUserMessage(failure as Error)).toContain("OAuth token refresh failed");
      expect(isProviderRuntimeAuthDegraded("claude", home)).toBe(reason !== null);
      if (hasCredentials) {
        expect(getAvailableCliKinds({
          homeDir: home, env, commandExists: () => true, agyRuntimeReady: () => false,
          readCursorStatus: () => ({ isAuthenticated: false }),
        }).has("claude")).toBe(reason === null);
      }
      if (reason) {
        const before = JSON.parse(readFileSync(claudeCredentialLockFile(home), "utf8"));
        expect(before).toMatchObject({ reason, state: "runtime-auth-degraded", markedAt: expect.any(String) });
        if (!hasCredentials) writeFileSync(claudeCredentialsFile(home), "{}");
        await expect(invoke("hello")).resolves.toMatchObject({ text: expect.any(String) });
        expect(isProviderRuntimeAuthDegraded("claude", home)).toBe(false);
        expect(JSON.parse(readFileSync(claudeCredentialLockFile(home), "utf8"))).toMatchObject({
          reason, markedAt: before.markedAt, clearedAt: expect.any(String),
        });
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);

  it.each(["claude", "agy"] as const)("projects %s activity independently of answer preview over the real ACP boundary", async (provider) => {
    const home = mkdtempSync(join(tmpdir(), "claude-interim-"));
    try {
      const updates: Array<[string | null, string | undefined]> = [];
      const fixture = fileURLToPath(new URL("./support/fakeAcpAgent.ts", import.meta.url));
      const command = join(home, "fake-agy");
      writeFileSync(command, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "agy 1.6.1"; exit 0; fi
exec "${process.execPath}" --import tsx "${fixture}"
`, { mode: 0o700 });
      const result = await runAcpProviderTurn(provider, request({ prompt: provider === "agy" ? "AGY_INTERIM_FIXTURE" : "CLAUDE_INTERIM_FIXTURE" }), process.cwd(), {
        timeoutMs: 5000,
        idleTimeoutMs: 5000,
        contextEnv: { HOME: home, CLAUDE_CONFIG_DIR: undefined, ANTHROPIC_API_KEY: "secret-fixture-value", AGY_ACP_COMMAND: command,
          CREDENTIALS_DIRECTORY: undefined, CLAUDE_ACP_COMMAND: process.execPath,
          CLAUDE_ACP_ARGS: `--import tsx ${fileURLToPath(new URL("./support/fakeAcpAgent.ts", import.meta.url))}` },
        onInterimCommentary: (text, key) => updates.push([text, key]),
      }, { conversationId: "claude-interim", runId: "claude-interim" });
      expect(updates).toEqual([["Inspecting [REDACTED_PROVIDER_CREDENTIAL]", "1"], [null, undefined]]);
      expect(result.text).not.toContain("raw-command-argument");
      expect(result.text).not.toContain("Inspecting");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  it("locks the official Registry distribution and selects it for execution", () => {
    expect(getLockedAcpRegistryEntry("claude")).toEqual(expect.objectContaining({
      id: "claude-acp",
      version: "0.118.1",
      distribution: {
        npx: { package: "@agentclientprotocol/claude-agent-acp@0.118.1" },
      },
    }));
    expect(getAcpProviderPolicy("claude")).toBe(claudeAcpPolicy);
    expect(resolveProviderRuntime("claude", { BRIDGE_CURRENT_RELEASE_DIR: "/opt/agent-bridge" })).toEqual(expect.objectContaining({
      providerId: "claude",
      transport: "acp-stdio",
      executable: "/opt/agent-bridge/node_modules/.bin/claude-agent-acp",
      args: [],
      versionArgs: ["--version"],
      runtimeIdentity: expect.stringMatching(/^acp:claude-acp@0\.118\.1:[a-f0-9]{64}$/),
      toolFree: true,
      provisionalAnswers: true,
    }));

    const invocation = buildCliInvocation({
      bot: "claude",
      prompt: "hello",
      sessionId: null,
      command: "claude",
      model: null,
    });
    // Issue #903: the delegation/execution contract is an explicit opt-in
    // (includeExecutionContract), so a plain buildCliInvocation call keeps
    // the bare prompt.
    expect(invocation).toEqual({
      command: expect.stringMatching(/node_modules\/\.bin\/claude-agent-acp$/),
      args: [],
      nativeSessionMode: "fresh",
      prompt: "hello",
      transport: "acp-stdio",
    });
  });

  it("keeps Bridge permission authority in Claude manual mode for safe and trusted Runs", () => {
    const safe = claudeAcpPolicy.sessionSettings?.(request({ executionMode: "safe" }), {});
    const trusted = claudeAcpPolicy.sessionSettings?.(request({ executionMode: "trusted" }), {});
    expect(safe).toMatchObject({
      modeId: "default",
      meta: {
        systemPrompt: { append: expect.any(String) },
        claudeCode: { options: { settingSources: [] } },
      },
    });
    expect((safe?.meta as any).claudeCode.options.tools).toBeUndefined();
    expect(trusted).toMatchObject({
      modeId: "default",
      meta: {
        systemPrompt: { append: expect.any(String) },
        claudeCode: { options: { settingSources: [] } },
      },
    });
    expect((trusted?.meta as any).claudeCode.options.tools).toBeUndefined();
    expect((claudeAcpPolicy.sessionSettings?.(request({ toolMode: "none" }), {})?.meta as any).claudeCode.options.tools).toEqual([]);
  });

  it("scopes Claude Plan permissions to fresh side questions while preserving ordinary Runs", () => {
    const side = claudeAcpPolicy.sessionSettings?.(request({ readOnlySideQuestion: true }), {});
    expect(side).toMatchObject({
      modeId: "plan",
      meta: {
        systemPrompt: { append: expect.any(String) },
        claudeCode: { options: {
          mcpServers: {}, settingSources: [], strictMcpConfig: true, allowDangerouslySkipPermissions: false,
        } },
      },
    });
    expect((side?.meta as any).claudeCode.options.tools).toBeUndefined();
    expect(claudeAcpPolicy.sessionSettings?.(request({ executionMode: "safe" }), {})?.modeId).toBe("default");
    expect(claudeAcpPolicy.sessionSettings?.(request({ executionMode: "trusted" }), {})?.modeId).toBe("default");
    expect(() => claudeAcpPolicy.sessionSettings?.(request({ readOnlySideQuestion: true, executionMode: "trusted" }), {})).toThrow(/fresh, safe/);
    expect(() => claudeAcpPolicy.sessionSettings?.(request({ readOnlySideQuestion: true, sessionId: "existing" }), {})).toThrow(/fresh, safe/);
    expect(() => claudeAcpPolicy.sessionSettings?.(request({ readOnlySideQuestion: true, toolMode: "none" }), {})).toThrow(/fresh, safe/);
  });

  it("preserves Bridge-managed MCP tools for ordinary safe and trusted Runs", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-managed-mcp-"));
    writeFileSync(join(home, ".claude.json"), JSON.stringify({
      mcpServers: {
        managed: {
          command: "node",
          args: ["/usr/local/bin/agent-bridge-mcp-adapter.cjs", "--socket", "/run/agent-bridge/managed-mcp/conn_1.sock"],
        },
      },
    }));

    for (const executionMode of ["safe", "trusted"] as const) {
      const ordinary = claudeAcpPolicy.sessionSettings?.(request({ executionMode }), { HOME: home });
      expect((ordinary?.meta as any).claudeCode.options.mcpServers).toHaveProperty("managed");
      expect((ordinary?.meta as any).claudeCode.options.tools).toBeUndefined();
    }
    const toolFree = claudeAcpPolicy.sessionSettings?.(request({ toolMode: "none" }), { HOME: home });
    expect((toolFree?.meta as any).claudeCode.options.mcpServers).toEqual({});
    expect((toolFree?.meta as any).claudeCode.options.tools).toEqual([]);
  });

  it("expresses model and effort as semantic ACP intents without provider-id translation", () => {
    expect(claudeAcpPolicy.sessionSettings?.(request({
      model: null,
      effort: "xhigh",
      toolMode: "none",
    }), {
      CLAUDE_MODEL_PREFERENCE: "sonnet,opus",
      CLAUDE_EFFORT: "xhigh",
    })).toEqual({
      modeId: "default",
      config: [
        { category: "model", explicitValue: null, preferredValues: ["sonnet", "opus"] },
        { category: "thought_level", explicitValue: "xhigh", preferredValues: ["xhigh"] },
      ],
      meta: {
        disableBuiltInTools: true,
        claudeCode: {
          options: {
            tools: [],
            mcpServers: {},
            strictMcpConfig: true,
            settingSources: [],
          },
        },
      },
    });
    expect(claudeAcpPolicy.sessionSettings?.(request({ model: "sonnet" }), {})?.config).toEqual([
      { category: "model", explicitValue: "sonnet", preferredValues: [] },
    ]);
    expect(claudeAcpPolicy.sessionSettings?.(request({ model: "claude-sonnet-5" }), {})?.config).toEqual([
      { category: "model", explicitValue: "claude-sonnet-5", preferredValues: [] },
    ]);
    expect(claudeAcpPolicy.sessionSettings?.(request(), { HOME: mkdtempSync(join(tmpdir(), "claude-mcp-empty-")) }).meta).toEqual({
      systemPrompt: { append: expect.any(String) },
      claudeCode: {
        options: {
          settingSources: [],
          strictMcpConfig: true,
          mcpServers: {},
        },
      },
    });
    expect(supportsToolFreeMode("claude")).toBe(true);
  });

  it("negotiates opaque config ids/values and re-reads reasoning choices after model change", async () => {
    const calls: Array<{ kind: string; value: unknown }> = [];
    const sessions = new Set<string>();
    const agent = acp.agent({ name: "claude-policy-fixture" })
      .onRequest(acp.methods.agent.initialize, async () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      }))
      .onRequest(acp.methods.agent.session.new, async (ctx) => {
        calls.push({ kind: "new-meta", value: ctx.params._meta });
        sessions.add("claude-session");
        return {
          sessionId: "claude-session",
          modes: {
            currentModeId: "plan",
            availableModes: [
              { id: "default", name: "Manual" },
              { id: "plan", name: "Plan" },
            ],
          },
          configOptions: [
            {
              id: "model-selector",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "claude-a",
              options: [
                { value: "claude-a", name: "Claude A" },
                { value: "claude-b", name: "Claude B" },
              ],
            },
            {
              id: "reasoning",
              name: "Effort",
              category: "thought_level",
              type: "select",
              currentValue: "low",
              options: [{ value: "low", name: "Low" }],
            },
          ],
        };
      })
      .onRequest(acp.methods.agent.session.setMode, async (ctx) => {
        calls.push({ kind: "mode", value: ctx.params.modeId });
        return {};
      })
      .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
        calls.push({ kind: ctx.params.configId, value: ctx.params.value });
        if (ctx.params.configId === "model-selector") {
          return {
            configOptions: [
              {
                id: "model-selector",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: ctx.params.value,
                options: [
                  { value: "claude-a", name: "Claude A" },
                  { value: "claude-b", name: "Claude B" },
                ],
              },
              {
                id: "reasoning",
                name: "Effort",
                category: "thought_level",
                type: "select",
                currentValue: "high",
                options: [
                  { value: "high", name: "High" },
                  { value: "xhigh", name: "Extra high" },
                ],
              },
            ],
          };
        }
        return {
          configOptions: [
            {
              id: "model-selector",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "claude-b",
              options: [
                { value: "claude-a", name: "Claude A" },
                { value: "claude-b", name: "Claude B" },
              ],
            },
            {
              id: "reasoning",
              name: "Effort",
              category: "thought_level",
              type: "select",
              currentValue: ctx.params.value,
              options: [
                { value: "high", name: "High" },
                { value: "xhigh", name: "Extra high" },
              ],
            },
          ],
        };
      })
      .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
        expect(sessions.has(ctx.params.sessionId)).toBe(true);
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "configured" },
          },
        });
        return { stopReason: "end_turn" };
      });

    const settings = claudeAcpPolicy.sessionSettings?.(request({
      model: "claude-b",
      effort: "xhigh",
      toolMode: "none",
    }), {});
    const result = await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "bridge-conversation",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "hello",
      executionMode: "trusted",
      sessionMeta: settings?.meta,
      sessionModeId: settings?.modeId,
      sessionConfig: settings?.config,
    });

    expect(result.liveText).toBe("configured");
    expect(calls.map((call) => call.kind)).toEqual(["new-meta", "mode", "model-selector", "reasoning"]);
    expect(calls[0]?.value).toEqual(expect.objectContaining({
      disableBuiltInTools: true,
      claudeCode: { options: expect.objectContaining({ settingSources: [] }) },
    }));
    expect(calls.slice(1)).toEqual([
      { kind: "mode", value: "default" },
      { kind: "model-selector", value: "claude-b" },
      { kind: "reasoning", value: "xhigh" },
    ]);
    expect(result.configOptions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "model-selector", currentValue: "claude-b" }),
      expect.objectContaining({ id: "reasoning", currentValue: "xhigh" }),
    ]));
  });

  it("fails closed instead of silently ignoring an unadvertised exact config value", async () => {
    const agent = acp.agent({ name: "config-fixture" })
      .onRequest(acp.methods.agent.initialize, async () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: { loadSession: false },
      }))
      .onRequest(acp.methods.agent.session.new, async () => ({
        sessionId: "session",
        modes: {
          currentModeId: "default",
          availableModes: [{ id: "default", name: "Manual" }],
        },
        configOptions: [{
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "claude-a",
          options: [{ value: "claude-a", name: "Claude A" }],
        }],
      }));

    await expect(runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "bridge-conversation",
      runId: "run-invalid",
      existingAcpSessionId: null,
      prompt: "hello",
      executionMode: "safe",
      sessionModeId: "default",
      sessionConfig: [{ configId: "model", value: "not-advertised" }],
    })).rejects.toThrow(/does not support value/);
  });
});
