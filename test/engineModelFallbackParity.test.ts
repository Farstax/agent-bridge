import { attachProviderFailureEvidence } from "../src/providers/failureEvidence.js";
import { describe, expect, it, vi } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { BridgeEngine } from "../src/engine.js";
import { applyModelSelection } from "../src/bridge.js";
import { storeEffortPreference } from "../src/effort.js";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { runAcpTurn } from "../src/acp/client.js";
import { acpTurnResultToCliResult } from "../src/providers/acpRuntime.js";
import { codexAcpPolicy } from "../src/providers/codexAcpPolicy.js";
import type { ProviderInvocationRequest } from "../src/providers/types.js";
import { TELEGRAM_SURFACE_CAPABILITIES } from "../src/platform.js";
import type { BridgeEvent } from "../src/events/types.js";

const CAPACITY = attachProviderFailureEvidence(new Error("usage limit reached"), { promptSubmitted: true });

function client() {
  return {
    capabilities: TELEGRAM_SURFACE_CAPABILITIES,
    sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }),
    sendChatAction: vi.fn().mockResolvedValue({ ok: true }),
    editMessageText: vi.fn().mockResolvedValue({ ok: true }),
    deleteMessage: vi.fn().mockResolvedValue({ ok: true }),
    sendPhoto: vi.fn().mockResolvedValue({ ok: true }),
    sendDocument: vi.fn().mockResolvedValue({ ok: true }),
  } as any;
}

function setup(runProviderInvocation: any, hooks: any = {}) {
  const db = openDb(":memory:");
  const telegram = client();
  const engine = new BridgeEngine({
    surfaceIdentity: "acp:model-fallback",
    kind: "codex",
    botConfig: { command: "codex", modelPreference: ["model-a", "model-b"] },
    allowedUserIds: new Set(["42"]),
    executionMode: "safe",
    pollIntervalMs: 1000,
    workingDir: process.cwd(),
    hooks,
  }, db, telegram, { runProviderInvocation } as any);
  const events: BridgeEvent[] = [];
  const run = async (laneHook?: (lane: any) => void) => {
    const lane = db.acquireLock("acp:model-fallback", "k");
    if (!lane) throw new Error("lane unavailable");
    laneHook?.(lane);
    return engine.executeSurfaceNeutralTurn({
      prompt: "task", sessionId: null, chatId: "chat-1", chatKey: "k", laneHandle: lane, runId: "run-1",
      eventContext: { runId: "run-1", bot: "codex", chatId: "chat-1", chatKey: "k" } as any,
      collect: (event) => events.push(event),
    });
  };
  // The messaging entry owner publishes generated files (publishArtifacts default).
  const runMessaging = async (laneHook?: (lane: any) => void, body: any = {}) => {
    const lane = db.acquireLock("acp:model-fallback", "k");
    if (!lane) throw new Error("lane unavailable");
    laneHook?.(lane);
    return engine.executePromptAsync(
      "task", null, 100, body, () => {}, [],
      { runId: "run-1", bot: "codex", chatId: "100", chatKey: "k" } as any,
      "run-1", (event) => events.push(event), "k", lane,
    );
  };
  return { db, telegram, engine, events, run, runMessaging };
}

describe("same-provider model fallback uses the normal provider-attempt success path", () => {
  it("emits one run.completed, publishes the generated file once and runs hooks once", async () => {
    const requests: any[] = [];
    const runProviderInvocation = vi.fn(async (_k: string, _i: any, _cwd: string, _o: any, request: any) => {
      requests.push(request);
      if (requests.length === 1) throw CAPACITY;
      writeFileSync(join(request.outputDir, "report.txt"), "generated");
      return { text: "fallback answer", sessionId: "model-b-session", stopReason: "end_turn" };
    });
    const onAfterExecute = vi.fn();
    const { db, telegram, events, runMessaging } = setup(runProviderInvocation, { onAfterExecute });
    try {
      const result = await runMessaging();
      expect(runProviderInvocation).toHaveBeenCalledTimes(2);
      expect(requests[0].model).toBe("model-a");
      expect(requests[1].model).toBe("model-b");
      expect(requests[1].sessionId).toBeNull();
      expect(requests[1].prompt).toContain("inspect durable conversation/Run evidence");
      expect(requests[1].prompt).toContain("task");
      expect(result.text).toContain("Fell back to model-b");
      expect(result.text).toContain("fallback answer");
      expect(result.sessionId).toBe("model-b-session");
      const completed = events.filter((event) => event.type === "run.completed");
      expect(completed).toHaveLength(1);
      expect((completed[0] as any).text).toContain("fallback answer");
      expect(telegram.sendDocument).toHaveBeenCalledTimes(1);
      expect(onAfterExecute).toHaveBeenCalledTimes(1);
    } finally { db.close(); }
  });

  it("does not fall back a second time when the alternate model also fails", async () => {
    const runProviderInvocation = vi.fn(async () => { throw CAPACITY; });
    const { db, events, run } = setup(runProviderInvocation);
    try {
      await expect(run()).rejects.toThrow(/usage limit/);
      expect(runProviderInvocation).toHaveBeenCalledTimes(2);
      expect(events.some((event) => event.type === "run.completed")).toBe(false);
    } finally { db.close(); }
  });

  it("does not consume inspection recovery when an alternate model fails before prompt submission", async () => {
    const preSubmit = attachProviderFailureEvidence(new Error("alternate model could not start"), { promptSubmitted: false });
    const runProviderInvocation = vi.fn()
      .mockRejectedValueOnce(CAPACITY)
      .mockRejectedValue(preSubmit);
    const { db, runMessaging } = setup(runProviderInvocation);
    const reconciliation = { used: false };
    try {
      await expect(runMessaging(undefined, { reconciliation })).rejects.toThrow("alternate model could not start");
      expect(runProviderInvocation).toHaveBeenCalledTimes(3);
      expect(reconciliation.used).toBe(false);
    } finally { db.close(); }
  });

  it("publishes and completes nothing when ownership is lost during the alternate attempt", async () => {
    let outputDir = "";
    let laneHandle: any;
    let calls = 0;
    const runProviderInvocation = vi.fn(async (_k: string, _i: any, _cwd: string, _o: any, request: any) => {
      calls += 1;
      if (calls === 1) throw CAPACITY;
      outputDir = request.outputDir;
      writeFileSync(join(request.outputDir, "late.txt"), "must not publish");
      db.unlock(laneHandle);
      return { text: "late answer", sessionId: "s", stopReason: "end_turn" };
    });
    const { db, telegram, events, runMessaging } = setup(runProviderInvocation);
    try {
      await expect(runMessaging((lane) => { laneHandle = lane; })).rejects.toThrow();
      expect(telegram.sendDocument).not.toHaveBeenCalled();
      expect(events.some((event) => event.type === "run.completed")).toBe(false);
      expect(outputDir).not.toBe("");
      expect(existsSync(outputDir)).toBe(false);
    } finally { db.close(); }
  });

  it("treats a provider-cancelled alternate attempt as cancelled, not completed", async () => {
    let calls = 0;
    const runProviderInvocation = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw CAPACITY;
      return { text: "partial", sessionId: "s", stopReason: "cancelled" };
    });
    const onAfterExecute = vi.fn();
    const { db, events, run } = setup(runProviderInvocation, { onAfterExecute });
    try {
      const result = await run();
      expect(result.stopReason).toBe("cancelled");
      expect(events.some((event) => event.type === "run.completed")).toBe(false);
      expect(events.some((event) => event.type === "run.cancelled")).toBe(true);
      expect(onAfterExecute).not.toHaveBeenCalled();
    } finally { db.close(); }
  });
});

describe("Workstream ACP configuration at the Core boundary", () => {
  it("negotiates independent model and effort choices, including native default and task overrides", async () => {
    const db = openDb(":memory:");
    const surfaceIdentity = "acp:outward";
    const identity = (chatKey: string) => ({ surfaceIdentity, chatKey });
    const observations = new Map<string, string[]>();
    const engine = new BridgeEngine({
      surfaceIdentity, kind: "codex",
      botConfig: { command: "codex", modelPreference: [] },
      allowedUserIds: new Set(["42"]), executionMode: "safe",
      pollIntervalMs: 1000, workingDir: process.cwd(),
    }, db, client(), { runProviderInvocation: async (_k, _i, cwd, _o, request, ids) => {
      const option = (id: string, category: "model" | "thought_level", values: string[]) => ({
        id, name: id, category, type: "select" as const, currentValue: values[0],
        options: values.map(value => ({ value, name: value })),
      });
      let options = [option("m", "model", ["native", "fast", "deep"]), option("e", "thought_level", ["medium", "low", "high"])];
      const peer = acp.agent({ name: "workstream-config-fixture" })
        .onRequest(acp.methods.agent.initialize, async () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: {} }))
        .onRequest(acp.methods.agent.session.new, async () => ({ sessionId: ids.runId, configOptions: options }))
        .onRequest(acp.methods.agent.session.setConfigOption, async ({ params }) => {
          options = options.map(o => o.id === params.configId ? { ...o, currentValue: String(params.value) } : o);
          return { configOptions: options };
        })
        .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
          observations.set(ids.runId, options.map(o => o.currentValue));
          await ctx.client.notify(acp.methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } },
          });
          await ctx.client.notify(acp.methods.client.session.update, {
            sessionId: ctx.params.sessionId,
            update: { sessionUpdate: "token_usage", usage: { totalTokens: 18, inputTokens: 11, outputTokens: 7 } },
          });
          return { stopReason: "end_turn" };
        });
      const result = await runAcpTurn({
        peer, cwd, ...ids, existingAcpSessionId: null, prompt: request.prompt,
        executionMode: request.executionMode,
        sessionConfig: codexAcpPolicy.sessionSettings!(request, {}).config,
      });
      return acpTurnResultToCliResult("codex", result, codexAcpPolicy);
    } });
    const run = async (chatKey: string, runId: string, taskSelection?: { provider: "codex"; model: string; effort: string }) => {
      const lane = db.acquireLock(surfaceIdentity, chatKey)!;
      const events: BridgeEvent[] = [];
      try {
        await engine.executeSurfaceNeutralTurn({
          prompt: "task", sessionId: null, chatId: chatKey, chatKey, laneHandle: lane, runId, taskSelection,
          eventContext: { runId, bot: "codex", chatId: chatKey, chatKey },
          collect: event => events.push(event),
        });
        expect(events.find(event => event.type === "run.completed")).toMatchObject({
          telemetry: { provider: "codex", inputTokens: 11, outputTokens: 7 },
        });
      } finally { db.unlock(lane); }
    };
    try {
      applyModelSelection(db, "codex", null);
      storeEffortPreference(db, "codex", null);
      applyModelSelection(db, "codex", "deep", identity("a"));
      storeEffortPreference(db, "codex", "high", identity("a"));
      applyModelSelection(db, "codex", "fast", identity("b"));
      storeEffortPreference(db, "codex", "low", identity("b"));
      await Promise.all([run("a", "run-a"), run("b", "run-b")]);
      expect(observations.get("run-a")).toEqual(["deep", "high"]);
      expect(observations.get("run-b")).toEqual(["fast", "low"]);
      applyModelSelection(db, "codex", null, identity("a"));
      await Promise.all([run("a", "native-a"), run("b", "still-b")]);
      expect(observations.get("native-a")).toEqual(["native", "high"]);
      expect(observations.get("still-b")).toEqual(["fast", "low"]);
      await run("a", "task-a", { provider: "codex", model: "fast", effort: "low" });
      expect(observations.get("task-a")).toEqual(["fast", "low"]);
      await run("a", "after-task");
      expect(observations.get("after-task")).toEqual(["native", "high"]);
    } finally {
      db.close();
    }
  });
});

describe("OpenCode explicit model authority", () => {
  it("uses each conversation's own model at the actual shared engine invocation boundary", async () => {
    const db = openDb(":memory:");
    const surfaceIdentity = "acp:outward";
    const models = ["openrouter/example/model:free", "openrouter/example/paid-model", null];
    const requests: ProviderInvocationRequest[] = [];
    const engine = new BridgeEngine({
      surfaceIdentity, kind: "opencode",
      botConfig: { command: "opencode", modelPreference: ["openrouter/example/paid-model"] },
      allowedUserIds: new Set(["42"]), executionMode: "safe",
      pollIntervalMs: 1000, workingDir: process.cwd(),
    }, db, client(), { runProviderInvocation: vi.fn(async (_k, _i, _cwd, _o, request) => {
      requests.push(request);
      return { text: "answer", sessionId: "native-session", stopReason: "end_turn" };
    }) } as any);
    try {
      for (let i = 0; i < 2; i++) applyModelSelection(db, "opencode", models[i], { surfaceIdentity, chatKey: "chat-" + i });
      for (let i = 0; i < models.length; i++) {
        const chatKey = "chat-" + i;
        const lane = db.acquireLock(surfaceIdentity, chatKey);
        if (!lane) throw new Error("lane unavailable");
        try {
          await engine.executeSurfaceNeutralTurn({
            prompt: "task", sessionId: null, chatId: chatKey, chatKey, laneHandle: lane, runId: "run-" + i,
            eventContext: { runId: "run-" + i, bot: "opencode", chatId: chatKey, chatKey } as any,
            collect: () => undefined,
          });
        } finally { db.unlock(lane); }
      }
      expect(requests.map(request => request.model)).toEqual(models);
    } finally { db.close(); }
  });
});

describe("non-messaging Run artifact boundary (#954 C)", () => {
  it("never sends generated files to the messaging client for a surface-neutral Run and removes the staged output", async () => {
    let outputDir = "";
    const runProviderInvocation = vi.fn(async (_k: string, _i: any, _cwd: string, _o: any, request: any) => {
      outputDir = request.outputDir;
      writeFileSync(join(request.outputDir, "artifact.txt"), "generated by an autonomous cycle");
      return { text: "cycle done", sessionId: "s", stopReason: "end_turn" };
    });
    const { db, telegram, run } = setup(runProviderInvocation);
    try {
      await run();
      expect(telegram.sendDocument).not.toHaveBeenCalled();
      expect(telegram.sendPhoto).not.toHaveBeenCalled();
      expect(existsSync(outputDir)).toBe(false);
    } finally { db.close(); }
  });
});
