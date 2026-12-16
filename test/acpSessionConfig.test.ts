import * as acp from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it, vi } from "vitest";
import { runAcpTurn } from "../src/acp/client.js";
import { buildAcpTelegramConfigCallbackData } from "../src/acp/telegramConfigCallback.js";
import {
  acpProviderDefaultSettingKey,
  acpSessionConfigIntents,
  clearAcpSessionConfigSnapshot,
  getAcpSessionConfigOption,
  hasAcpProviderDefaultIntent,
  planAcpSessionConfig,
  readPersistedAcpSessionConfigSnapshot,
  replaceAcpSessionConfigSnapshot,
  setAcpProviderDefaultIntent,
} from "../src/acp/sessionConfig.js";
import { buildModelKeyboard, buildModelsText, handleCommand } from "../src/bridge.js";
import { buildEffortKeyboard, buildEffortText, resolveEffort } from "../src/effort.js";
import { loadBotsConfig } from "../src/config.js";

const configOptions = [
  {
    id: "model-selector",
    name: "Model",
    description: "Choose the session model",
    category: "model",
    type: "select",
    currentValue: "sonnet",
    options: [
      { value: "default", name: "Default", description: "Provider-selected" },
      { value: "sonnet", name: "Sonnet", description: "Fast" },
      { value: "opus", name: "Opus", description: "Deep" },
    ],
  },
  {
    id: "reasoning",
    name: "Reasoning",
    description: "How deeply the agent should reason",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "low", name: "Low", description: "Faster" },
      { value: "high", name: "High", description: "Deeper" },
    ],
  },
] as const;

describe("negotiated ACP session configuration", () => {
  it("selects exact advertised opaque values by semantic category", () => {
    expect(planAcpSessionConfig(configOptions, [
      { category: "model", explicitValue: "opus", preferredValues: ["sonnet"] },
      { category: "thought_level", preferredValues: ["medium", "low"] },
    ])).toEqual({
      selections: [
        { configId: "model-selector", value: "opus", category: "model" },
        { configId: "reasoning", value: "low", category: "thought_level" },
      ],
      stale: [],
    });
  });

  it("treats an advertised literal default as an opaque ACP value", () => {
    expect(planAcpSessionConfig(configOptions, [
      { category: "model", explicitValue: "default", preferredValues: ["opus"] },
    ])).toEqual({
      selections: [{ configId: "model-selector", value: "default", category: "model" }],
      stale: [],
    });
  });

  it("uses provider defaults when no override or matching preference exists", () => {
    expect(planAcpSessionConfig(configOptions, [])).toEqual({ selections: [], stale: [] });
    expect(planAcpSessionConfig(configOptions, [
      { category: "model", preferredValues: ["not-advertised"] },
      { category: "thought_level", preferredValues: ["not-advertised"] },
    ])).toEqual({ selections: [], stale: [] });
    expect(acpSessionConfigIntents("claude", { model: null, effort: null }, {})).toEqual([]);
    expect(acpSessionConfigIntents("codex", { model: null, effort: null }, {})).toEqual([]);
  });

  it("keeps explicit user effort stronger than an equal operator preference", () => {
    const persistedDb = {
      getSetting(key: string) {
        return key === "effort:claude" ? "high" : null;
      },
    } as any;
    const emptyDb = { getSetting: () => null } as any;

    expect(resolveEffort("claude", persistedDb, { CLAUDE_EFFORT: "high" } as any)).toBe("high");
    expect(resolveEffort("claude", emptyDb, { CLAUDE_EFFORT: "high" } as any)).toBeNull();
    expect(acpSessionConfigIntents("claude", { model: null, effort: "high" }, {
      thoughtLevel: ["high"],
    })).toEqual([{
      category: "thought_level",
      explicitValue: "high",
      preferredValues: ["high"],
    }]);
    expect(acpSessionConfigIntents("claude", { model: null, effort: null }, {
      thoughtLevel: ["high"],
    })).toEqual([{
      category: "thought_level",
      explicitValue: null,
      preferredValues: ["high"],
    }]);
  });

  it("stales unsupported explicit user values and leaves the provider default untouched", () => {
    expect(planAcpSessionConfig(configOptions, [
      { category: "model", explicitValue: "claude-sonnet-5", preferredValues: ["sonnet"] },
    ])).toEqual({
      selections: [],
      stale: [{ category: "model", value: "claude-sonnet-5" }],
    });
  });

  it("fails closed for a required caller target instead of translating it", () => {
    expect(() => planAcpSessionConfig(configOptions, [
      { category: "model", explicitValue: "claude-sonnet-5", required: true },
    ])).toThrow(/does not support value/);
  });

  it("keeps explicit provider-default policy out of the ACP value namespace", () => {
    expect(planAcpSessionConfig(configOptions, [
      { category: "model", explicitValue: "default", preferredValues: ["opus"], useProviderDefault: true },
    ])).toEqual({ selections: [], stale: [] });

    setAcpProviderDefaultIntent("claude", "thought_level", true);
    expect(acpSessionConfigIntents("claude", { model: null, effort: null }, {
      thoughtLevel: ["high"],
    })).toEqual([{
      category: "thought_level",
      explicitValue: null,
      preferredValues: [],
      useProviderDefault: true,
    }]);
    setAcpProviderDefaultIntent("claude", "thought_level", false);
  });

  it("negotiates a required task effort despite the permanent provider default", async () => {
    const calls: Array<[string, string]> = [];
    let prompts = 0;
    const agent = acp.agent({ name: "required-task-config" })
      .onRequest(acp.methods.agent.initialize, async () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: { loadSession: false },
      }))
      .onRequest(acp.methods.agent.session.new, async () => ({
        sessionId: "task-session",
        configOptions,
      }))
      .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
        calls.push([ctx.params.configId, String(ctx.params.value)]);
        return { configOptions: configOptions.map((option) =>
          option.id === ctx.params.configId ? { ...option, currentValue: String(ctx.params.value) } : option) };
      })
      .onRequest(acp.methods.agent.session.prompt, async () => {
        prompts++;
        return { stopReason: "end_turn" };
      });

    setAcpProviderDefaultIntent("claude", "thought_level", true);
    try {
      const run = (effort: string) => {
        const request = { model: null, effort, effortRequired: true };
        return runAcpTurn({
          peer: agent, cwd: process.cwd(), conversationId: "task", runId: "run-task",
          existingAcpSessionId: null, prompt: "review", executionMode: "safe",
          sessionConfig: acpSessionConfigIntents("claude", request),
        });
      };
      await run("low");
      expect(calls).toEqual([["reasoning", "low"]]);
      expect(prompts).toBe(1);
      await expect(run("unsupported")).rejects.toThrow(/does not support value/);
      expect(prompts).toBe(1);
      expect(hasAcpProviderDefaultIntent("claude", "thought_level")).toBe(true);
    } finally {
      setAcpProviderDefaultIntent("claude", "thought_level", false);
    }
  });

  it("rejects a silently substituted required model before any prompt", async () => {
    let prompts = 0;
    const agent = acp.agent({ name: "substituted-model" })
      .onRequest(acp.methods.agent.initialize, async () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: { loadSession: false } }))
      .onRequest(acp.methods.agent.session.new, async () => ({ sessionId: "session", configOptions }))
      .onRequest(acp.methods.agent.session.setConfigOption, async () => ({ configOptions }))
      .onRequest(acp.methods.agent.session.prompt, async () => { prompts++; return { stopReason: "end_turn" }; });
    await expect(runAcpTurn({
      peer: agent, cwd: process.cwd(), conversationId: "selection", runId: "run-selection",
      existingAcpSessionId: null, prompt: "review", executionMode: "safe",
      sessionConfig: [{ category: "model", explicitValue: "opus", required: true }],
    })).rejects.toThrow(/did not confirm required model/);
    expect(prompts).toBe(0);
  });

  it("degrades gracefully when an agent exposes no matching selector", () => {
    expect(planAcpSessionConfig([], [
      { category: "model", preferredValues: ["opus"] },
    ])).toEqual({ selections: [], stale: [] });
  });

  it("replaces cached config state as one complete ACP snapshot", () => {
    clearAcpSessionConfigSnapshot("claude");
    replaceAcpSessionConfigSnapshot("claude", configOptions);
    expect(getAcpSessionConfigOption("claude", "model")).toMatchObject({
      id: "model-selector",
      currentValue: "sonnet",
      options: expect.arrayContaining([
        { value: "default", name: "Default", description: "Provider-selected" },
        { value: "sonnet", name: "Sonnet", description: "Fast" },
        { value: "opus", name: "Opus", description: "Deep" },
      ]),
    });

    replaceAcpSessionConfigSnapshot("claude", [{
      ...configOptions[0],
      currentValue: "opus",
      options: [{ value: "opus", name: "Opus", description: "Deep" }],
    }]);
    expect(getAcpSessionConfigOption("claude", "model")).toMatchObject({
      currentValue: "opus",
      options: [{ value: "opus", name: "Opus", description: "Deep" }],
    });
    expect(getAcpSessionConfigOption("claude", "thought_level")).toBeNull();
  });

it("uses config replayed during session/load when the load response omits configOptions", async () => {
  const calls: Array<[string, string]> = [];
  const agent = acp.agent({ name: "load-config-replay-fixture" })
    .onRequest(acp.methods.agent.initialize, async () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: true },
    }))
    .onRequest(acp.methods.agent.session.load, async (ctx) => {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: "config_option_update",
          configOptions,
        } as any,
      });
      return {} as any;
    })
    .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
      calls.push([ctx.params.configId, String(ctx.params.value)]);
      return {
        configOptions: configOptions.map((option) =>
          option.id === ctx.params.configId
            ? { ...option, currentValue: String(ctx.params.value) }
            : option,
        ),
      } as any;
    })
    .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "loaded" } },
      });
      return { stopReason: "end_turn" };
    });

  const result = await runAcpTurn({
    peer: agent,
    cwd: process.cwd(),
    conversationId: "bridge-load-replay",
    runId: "run-load-replay",
    existingAcpSessionId: "existing-acp-session",
    prompt: "again",
    executionMode: "safe",
    sessionConfig: [{ category: "model", explicitValue: "opus" }],
  });

  expect(result.sessionMode).toBe("load");
  expect(calls).toEqual([["model-selector", "opus"]]);
  expect(result.configOptions).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "model-selector", currentValue: "opus" }),
  ]));
});

  it("sends the literal default ACP value but sends nothing for Bridge provider-default policy", async () => {
    const calls: Array<[string, string]> = [];
    const agent = acp.agent({ name: "default-collision-fixture" })
      .onRequest(acp.methods.agent.initialize, async () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: { loadSession: false },
      }))
      .onRequest(acp.methods.agent.session.new, async () => ({
        sessionId: "session-default",
        configOptions: [{ ...configOptions[0], currentValue: "opus" }],
      }))
      .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
        calls.push([ctx.params.configId, String(ctx.params.value)]);
        return { configOptions: [{ ...configOptions[0], currentValue: String(ctx.params.value) }] };
      })
      .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } },
        });
        return { stopReason: "end_turn" };
      });

    await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "bridge-default-value",
      runId: "run-default-value",
      existingAcpSessionId: null,
      prompt: "hello",
      executionMode: "safe",
      sessionConfig: [{ category: "model", explicitValue: "default" }],
    });
    expect(calls).toEqual([["model-selector", "default"]]);

    calls.length = 0;
    await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "bridge-provider-default",
      runId: "run-provider-default",
      existingAcpSessionId: null,
      prompt: "hello",
      executionMode: "safe",
      sessionConfig: [{ category: "model", useProviderDefault: true }],
    });
    expect(calls).toEqual([]);
  });

  it("replaces dependent config after set_config_option and consumes agent config updates", async () => {
    const calls: Array<[string, string]> = [];
    const fullAfterModel = [
      { ...configOptions[0], currentValue: "opus" },
      {
        ...configOptions[1],
        currentValue: "high",
        options: [
          { value: "high", name: "High", description: "Deeper" },
          { value: "xhigh", name: "Extra high", description: "Deepest" },
        ],
      },
    ];
    const fullAfterReasoning = [
      fullAfterModel[0],
      { ...fullAfterModel[1], currentValue: "xhigh" },
    ];
    const agent = acp.agent({ name: "session-config-fixture" })
      .onRequest(acp.methods.agent.initialize, async () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      }))
      .onRequest(acp.methods.agent.session.new, async () => ({
        sessionId: "session-1",
        configOptions,
      }))
      .onRequest(acp.methods.agent.session.resume, async () => ({
        configOptions: fullAfterReasoning,
      }))
      .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
        calls.push([ctx.params.configId, String(ctx.params.value)]);
        return {
          configOptions: ctx.params.configId === "model-selector" ? fullAfterModel : fullAfterReasoning,
        };
      })
      .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [
              { ...fullAfterReasoning[0], currentValue: "sonnet" },
              fullAfterReasoning[1],
            ],
          } as any,
        });
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "done" },
          },
        });
        return { stopReason: "end_turn" };
      });

    const first = await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "bridge-conversation",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "hello",
      executionMode: "safe",
      sessionConfig: [
        { category: "model", preferredValues: ["opus"] },
        { category: "thought_level", preferredValues: ["xhigh"] },
      ],
    });
    expect(calls).toEqual([
      ["model-selector", "opus"],
      ["reasoning", "xhigh"],
    ]);
    expect(first.liveText).toBe("done");

    calls.length = 0;
    const resumed = await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "bridge-conversation",
      runId: "run-2",
      existingAcpSessionId: first.acpSessionId,
      prompt: "again",
      executionMode: "safe",
    });
    expect(resumed.sessionMode).toBe("resume");
    expect(resumed.acpSessionId).toBe("session-1");
    expect(calls).toEqual([]);
  });

  it("filters hidden OpenRouter models from live and persisted opencode snapshots", () => {
    const store = new Map<string, string>();
    const db = {
      getSetting: (k: string) => store.get(k) ?? null,
      setSetting: (k: string, v: string | null) => {
        if (v === null) store.delete(k);
        else store.set(k, v);
      },
    };
    const now = Date.now();
    // Simulate a pre-existing SQLite snapshot containing openrouter/scaledown/toolcall:free.
    store.set("$acp:config-snapshot:opencode", JSON.stringify({
      schemaVersion: 1,
      savedAt: now,
      options: [{
        id: "model",
        type: "select",
        category: "model",
        options: [
          { value: "openrouter/openrouter/free", name: "openrouter/Free Models Router" },
          { value: "openrouter/scaledown/toolcall:free", name: "openrouter/Toolcall (free)" },
        ],
      }],
    }));
    const hydrated = readPersistedAcpSessionConfigSnapshot(db, "opencode", now + 1000);
    expect(hydrated?.options[0]?.options?.map((o) => o.value)).toEqual(["openrouter/openrouter/free"]);

    replaceAcpSessionConfigSnapshot("opencode", [{
      id: "model",
      type: "select",
      category: "model",
      options: [
        { value: "openrouter/openrouter/free", name: "openrouter/Free Models Router" },
        { value: "openrouter/scaledown/toolcall:free", name: "openrouter/Toolcall (free)" },
      ],
    }]);
    expect(getAcpSessionConfigOption("opencode", "model")?.options?.map((o) => o.value)).toEqual(["openrouter/openrouter/free"]);
    clearAcpSessionConfigSnapshot("opencode");
  });
});

describe("ACP Telegram controls", () => {
  it("renders /models from advertised labels/descriptions and keeps literal default selectable", () => {
    replaceAcpSessionConfigSnapshot("claude", configOptions);
    const config = { bots: loadBotsConfig({}) } as any;
    const db = { getSetting: (key: string) => key === "claude" ? "default" : null } as any;

    const text = buildModelsText("claude", { db, config });
    expect(text).toContain("Current: default");
    expect(text).toContain("Default (default): Provider-selected");

    const keyboard = buildModelKeyboard("claude", [], "default", false);
    expect(keyboard.inline_keyboard).toContainEqual([
      { text: "✓ Default", callback_data: buildAcpTelegramConfigCallbackData("claude", "model", "default") },
    ]);
    expect(keyboard.inline_keyboard.at(-1)).toEqual([
      { text: "Use provider default", callback_data: buildAcpTelegramConfigCallbackData("claude", "model", null) },
    ]);
  });

  it("renders provider-controlled state when no model selector is exposed", () => {
    clearAcpSessionConfigSnapshot("codex");
    const config = { bots: loadBotsConfig({}) } as any;
    const db = { getSetting: () => null } as any;
    expect(buildModelsText("codex", { db, config })).toContain("provider-controlled");
  });

  it("renders /effort from advertised thought_level options and honours provider-default reset", () => {
    replaceAcpSessionConfigSnapshot("claude", configOptions);
    setAcpProviderDefaultIntent("claude", "thought_level", true);
    const marker = acpProviderDefaultSettingKey("claude", "thought_level");
    expect(resolveEffort("claude", {
      getSetting: (key: string) => key === marker ? "1" : null,
    } as any, { CLAUDE_EFFORT: "low" } as any)).toBeNull();
    expect(hasAcpProviderDefaultIntent("claude", "thought_level")).toBe(true);
    expect(buildEffortText("claude", null, true)).toContain("provider default (high)");
    expect(buildEffortKeyboard("claude", null, true).inline_keyboard.at(-1)).toEqual([
      { text: "✓ Use provider default", callback_data: buildAcpTelegramConfigCallbackData("claude", "thought_level", null) },
    ]);
    setAcpProviderDefaultIntent("claude", "thought_level", false);
  });

  it("paginates, enriches, and filters large OpenRouter /models catalogues for Telegram while preserving outward ACP fullness", () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    const openRouterOptions = [
      { value: "openrouter/openrouter/auto", name: "openrouter/Auto Router" },
      { value: "openrouter/openrouter/free", name: "openrouter/Free Models Router" },
      { value: "openrouter/scaledown/toolcall:free", name: "openrouter/Toolcall (free)" },
      { value: "openrouter/google/gemma-4-26b-a4b-it:free", name: "openrouter/Gemma 4 26B A4B (free)" },
      { value: "openrouter/nvidia/nemotron-3.5-lightning:free", name: "openrouter/Nemotron 3.5 Lightning (free)" },
      { value: "openrouter/~anthropic/claude-opus-4.6", name: "openrouter/Claude Opus 4.6" },
      { value: "openai/native-account-model", name: "Native Account Model" },
      ...Array.from({ length: 330 }, (_, index) => ({
        value: `openrouter/vendor-${String(index % 15).padStart(2, "0")}/model-${String(index).padStart(3, "0")}`,
        name: `openrouter/Model ${String(index).padStart(3, "0")}`,
      })),
    ];
    replaceAcpSessionConfigSnapshot("opencode", [{
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      options: openRouterOptions,
    }]);

    try {
      const config = { bots: loadBotsConfig({}) } as any;
      const db = { getSetting: () => null } as any;

      const firstPage = handleCommand("opencode", "/models", {
        db,
        chatId: "-1001:2",
        config,
        surfaceIdentity: "telegram:interactive",
      });
      expect(firstPage?.kind).toBe("keyboard_message");
      if (firstPage?.kind !== "keyboard_message") return;

      expect(firstPage.text.length).toBeLessThan(4096);
      const markupBytes = Buffer.byteLength(JSON.stringify(firstPage.reply_markup), "utf8");
      expect(markupBytes).toBeLessThan(4096);
      const rows = firstPage.reply_markup.inline_keyboard as Array<Array<{ text: string; callback_data: string }>>;
      expect(rows.length).toBeLessThanOrEqual(11);
      expect(rows.flat().every((button) => Buffer.byteLength(button.callback_data, "utf8") <= 64)).toBe(true);
      expect(rows[0][0].text).toBe("Free Models Router (Free)");
      expect(rows[1][0].text).toBe("Auto Router (Check pricing)");
      expect(rows[2][0].text).toBe("Gemma 4 26B A4B (Free)");
      expect(rows[3][0].text).toBe("Nemotron 3.5 Lightning (Free)");
      expect(rows.flat().some((button) => button.text.includes("Use provider default"))).toBe(false);
      expect(rows.flat().some((button) => button.text.includes("Native Account"))).toBe(false);
      expect(rows.flat().some((button) => button.text.includes("Toolcall"))).toBe(false);
      expect(rows.at(-1)?.some((button) => button.callback_data.startsWith("acpmp:opencode:1"))).toBe(true);

      const filtered = handleCommand("opencode", "/models anthropic", {
        db,
        chatId: "-1001:2",
        config,
        surfaceIdentity: "telegram:interactive",
      });
      expect(filtered?.kind).toBe("keyboard_message");
      if (filtered?.kind !== "keyboard_message") return;
      const filteredButtons = (filtered.reply_markup.inline_keyboard as Array<Array<{ text: string }>>).flat();
      expect(filteredButtons.map((b) => b.text)).toEqual(["Claude Opus 4.6 (Check pricing)"]);

      const freeOnly = handleCommand("opencode", "/models :free", {
        db,
        chatId: "-1001:2",
        config,
        surfaceIdentity: "telegram:interactive",
      });
      expect(freeOnly?.kind).toBe("keyboard_message");
      if (freeOnly?.kind !== "keyboard_message") return;
      const freeButtons = (freeOnly.reply_markup.inline_keyboard as Array<Array<{ text: string }>>).flat();
      expect(freeButtons.map((b) => b.text)).toEqual([
        "Gemma 4 26B A4B (Free)",
        "Nemotron 3.5 Lightning (Free)",
      ]);

      const noMatch = handleCommand("opencode", "/models nonexistent-xyz", {
        db,
        chatId: "-1001:2",
        config,
        surfaceIdentity: "telegram:interactive",
      });
      expect(noMatch?.kind).toBe("message");
      if (noMatch?.kind === "message") {
        expect(noMatch.text).toContain("No models match");
      }

      const outward = handleCommand("opencode", "/models", {
        db,
        chatId: "acp:c1",
        config,
        surfaceIdentity: "acp:outward",
      });
      expect(outward?.kind).toBe("keyboard_message");
      if (outward?.kind !== "keyboard_message") return;
      expect(outward.reply_markup.inline_keyboard.length).toBeGreaterThan(300);
    } finally {
      clearAcpSessionConfigSnapshot("opencode");
      vi.unstubAllEnvs();
    }
  });
});
