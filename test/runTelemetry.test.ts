import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { runAcpTurn } from "../src/acp/index.js";
import { createFakeAcpAgent } from "./support/fakeAcpAgent.js";
import { parseCliResult } from "../src/cli.js";
import { openDb } from "../src/db.js";
import { EventStore } from "../src/events/store.js";
import { type as eventType } from "../src/events/types.js";
import { acpTurnResultToCliResult } from "../src/providers/acpRuntime.js";
import {
  captureParsedProviderOutput,
  combineSequentialTurnTelemetry,
  consumePendingRunFallback,
  finalizeRunTelemetry,
  notePendingRunFallback,
  noteRunProviderAttempt,
  registerProviderOutput,
} from "../src/runTelemetry.js";

const AGY_SESSION = "c107dfbd-181e-4cf0-a840-894662adee43";

describe("normalized provider run telemetry", () => {
  it("extracts Claude ACP usage into normalized telemetry", () => {
    const parsed = acpTurnResultToCliResult("claude", {
      liveText: "done",
      acpSessionId: "session-1",
      stopReason: "end_turn",
      usage: {
        inputTokens: 100,
        outputTokens: 25,
        cachedReadTokens: 45,
        cachedWriteTokens: 0,
        thoughtTokens: 10,
      },
    });

    expect(parsed).toEqual({
      text: "done",
      sessionId: "session-1",
      stopReason: "end_turn",
      telemetry: {
        provider: "claude",
        inputTokens: 100,
        outputTokens: 25,
        cachedInputTokens: 45,
        cacheCreationInputTokens: 0,
        reasoningTokens: 10,
      },
    });
  });

  it("extracts Agy ACP usage into normalized telemetry", () => {
    const parsed = acpTurnResultToCliResult("agy", {
      liveText: "done",
      acpSessionId: AGY_SESSION,
      stopReason: "end_turn",
      usage: {
        inputTokens: 90,
        outputTokens: 20,
        cachedReadTokens: 30,
        thoughtTokens: 6,
      },
    });
    expect(parsed).toEqual({
      text: "done",
      sessionId: AGY_SESSION,
      stopReason: "end_turn",
      telemetry: {
        provider: "antigravity",
        inputTokens: 90,
        outputTokens: 20,
        cachedInputTokens: 30,
        reasoningTokens: 6,
      },
    });
  });

  it("ignores leftover native Agy stream-json telemetry after ACP migration", () => {
    const stdout = JSON.stringify({
      event: "result",
      result: {
        conversation_id: AGY_SESSION,
        status: "SUCCESS",
        response: "done",
        model: "Gemini 3.5 Flash (High)",
        duration_ms: 1400,
        stop_reason: "completed",
        usage: {
          input_tokens: 90,
          cache_read_tokens: 30,
          output_tokens: 20,
          thinking_tokens: 6,
          prompt_text: "must-not-survive",
        },
      },
    });

    expect(() => parseCliResult({ bot: "antigravity", stdout, outputFormat: "stream-json" }))
      .toThrow(/ACP structured results/);
  });

  it("preserves legacy parser shapes when telemetry is absent", () => {
    expect(acpTurnResultToCliResult("claude", {
      liveText: "done",
      acpSessionId: "legacy-session",
      stopReason: "end_turn",
    })).toEqual({ text: "done", sessionId: "legacy-session", stopReason: "end_turn" });

    expect(() => parseCliResult({
      bot: "antigravity",
      outputFormat: "stream-json",
      stdout: JSON.stringify({
        event: "result",
        result: { conversation_id: AGY_SESSION, status: "SUCCESS", response: "done" },
      }),
    })).toThrow(/ACP structured results/);
  });

  it("keeps provider-reported actual model authoritative", () => {
    noteRunProviderAttempt("actual-model-run", "codex", "requested-model", 1_000);
    expect(finalizeRunTelemetry(
      "actual-model-run",
      "codex",
      { provider: "codex", model: "actual-model", inputTokens: 1 },
      1_100,
    )).toMatchObject({
      provider: "codex",
      model: "actual-model",
      inputTokens: 1,
      durationMs: 100,
    });
  });

  it.each(["resume", "load"] as const)("records numeric ACP setup durations for fresh and %s before prompt submission", async (resumption) => {
    const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    const peer = createFakeAcpAgent({ resume: resumption === "resume", loadSession: resumption === "load", onInitialize: pause, onSessionSystemPrompt: pause });
    const base = { peer, cwd: process.cwd(), conversationId: "timing-private-id", prompt: "secret-prompt", executionMode: "trusted" as const };
    const fresh = await runAcpTurn({ ...base, runId: "timing-fresh", existingAcpSessionId: null });
    const turn = await runAcpTurn({ ...base, runId: "timing-resume", existingAcpSessionId: fresh.acpSessionId });
    for (const [result, sessionMode] of [[fresh, "fresh"], [turn, resumption]] as const) {
      const timing = acpTurnResultToCliResult("claude", result).telemetry?.acpSetupTiming;
      expect(timing).toEqual({ sessionMode, initializeMs: expect.any(Number), sessionOpenMs: expect.any(Number), prePromptMs: expect.any(Number) });
      expect(timing!.initializeMs).toBeGreaterThanOrEqual(20);
      expect(timing!.sessionOpenMs).toBeGreaterThanOrEqual(20);
      expect(timing!.prePromptMs).toBeGreaterThanOrEqual(timing!.initializeMs + timing!.sessionOpenMs - 1);
      expect(JSON.stringify(timing)).not.toMatch(/secret-prompt|timing-private-id|acp-/);
    }
  });

  it("does not report submitted-prompt setup timing on setup-only or early-cancelled turns", async () => {
    const peer = createFakeAcpAgent();
    const base = { peer, cwd: process.cwd(), conversationId: "setup-only", existingAcpSessionId: null,
      prompt: "hello", executionMode: "trusted" as const };
    const setup = await runAcpTurn({ ...base, runId: "setup", setupOnly: true });
    expect(setup.setupTiming).toBeUndefined();
    const cancelled = await runAcpTurn({ ...base, runId: "cancelled", abortRequested: () => true });
    expect(cancelled.stopReason).toBe("cancelled");
    expect(cancelled.setupTiming).toBeUndefined();
  });

  it("persists actual pre-prompt and post-prompt context, observation time and cache writes on run.completed", async () => {
    const peer = createFakeAcpAgent({ resume: true, contextOnResume: { used: 8, size: 100_000 }, cachedWriteTokens: 3 });
    const base = { peer, cwd: process.cwd(), conversationId: "conv-usage", prompt: "hello", executionMode: "trusted" as const };
    const initial = await runAcpTurn({ ...base, runId: "fresh-run", existingAcpSessionId: null });
    const runId = "durable-acp-telemetry-run";
    const before = Date.now();
    const turn = await runAcpTurn({ ...base, runId, existingAcpSessionId: initial.acpSessionId });
    const after = Date.now();
    const parsed = acpTurnResultToCliResult("codex", turn);

    const dbPath = join(tmpdir(), `run-telemetry-acp-${Date.now()}-${Math.random()}.sqlite`);
    const db = openDb(dbPath);
    try {
      const store = new EventStore(db);
      const identity = { runId, bot: "codex" as const, chatId: "100", chatKey: "100" };
      store.collect(eventType.runStarted({ ...identity, command: "codex-acp", cwd: "/repo", model: null }));
      store.queueCompleted(eventType.runCompleted({ ...identity, text: parsed.text, sessionId: parsed.sessionId, telemetry: parsed.telemetry }));
      store.finalize();
      const payload = JSON.parse(db.getEventsForRun(runId)[1].payload_json);
      expect(payload.telemetry).toMatchObject({
        acpSetupTiming: { sessionMode: "resume", initializeMs: expect.any(Number), sessionOpenMs: expect.any(Number), prePromptMs: expect.any(Number) },
        contextStartTokens: 8,
        contextEndTokens: 12,
        contextWindowTokens: 100_000,
        cacheCreationInputTokens: 3,
      });
      expect(payload.telemetry.contextObservedAtMs).toBeGreaterThanOrEqual(before);
      expect(payload.telemetry.contextObservedAtMs).toBeLessThanOrEqual(after);
      expect(db.getRun(runId)?.session_id).toBe(turn.acpSessionId);
    } finally {
      db.close();
      try { rmSync(dbPath); } catch {}
    }
  });

  it("doesn't infer start occupancy or cache writes from a post-prompt context update", async () => {
    const turn = await runAcpTurn({
      peer: createFakeAcpAgent({ usageUpdateOnly: true }),
      cwd: process.cwd(), conversationId: "post-only", runId: "post-only-run",
      existingAcpSessionId: null, prompt: "hello", executionMode: "trusted",
    });
    const parsed = acpTurnResultToCliResult("claude", turn);
    const telemetry = finalizeRunTelemetry(undefined, "claude", parsed.telemetry);
    expect(telemetry).toMatchObject({ contextStartTokens: null, contextEndTokens: 12, contextWindowTokens: 100_000,
      cacheCreationInputTokens: null, contextObservedAtMs: expect.any(Number) });
    expect(telemetry).not.toHaveProperty("inputTokens");
    expect(finalizeRunTelemetry(undefined, "claude")).toMatchObject({
      contextStartTokens: null, contextEndTokens: null, contextWindowTokens: null, contextObservedAtMs: null, cacheCreationInputTokens: null,
    });
  });

  it("excludes same-session load history and child updates from current Run occupancy", async () => {
    const peer = createFakeAcpAgent({
      loadSession: true, contextOnLoad: { used: 81, size: 500_000 },
      childContextDuringPrompt: { used: 91, size: 600_000 },
    });
    const base = { peer, cwd: process.cwd(), conversationId: "load-usage", prompt: "hello", executionMode: "trusted" as const };
    const initial = await runAcpTurn({ ...base, runId: "fresh-for-load", existingAcpSessionId: null });
    const turn = await runAcpTurn({ ...base, runId: "load", existingAcpSessionId: initial.acpSessionId });
    const observations = turn.updates.filter(item => item.notification.update.sessionUpdate === "usage_update");
    expect(observations.map(item => [item.channel, item.notification.sessionId])).toEqual([
      ["replay", initial.acpSessionId], ["live", initial.acpSessionId], ["live", "fixture-child-session"],
    ]);
    const telemetry = finalizeRunTelemetry(undefined, "claude", acpTurnResultToCliResult("claude", turn).telemetry);
    expect(telemetry).toMatchObject({ contextStartTokens: null, contextEndTokens: 12, contextWindowTokens: 100_000,
      contextObservedAtMs: expect.any(Number) });
  });

  it("keeps the start/end of a sequential Run and refuses to invent a missing cache write total", () => {
    const telemetry = combineSequentialTurnTelemetry(
      { provider: "claude", contextStartTokens: 8, contextEndTokens: 12, contextWindowTokens: 100_000, contextObservedAtMs: 100, cacheCreationInputTokens: 3 },
      { provider: "claude", contextStartTokens: 12, contextEndTokens: 20, contextWindowTokens: 100_000, contextObservedAtMs: 200 },
    );
    expect(telemetry).toMatchObject({ contextStartTokens: 8, contextEndTokens: 20, contextWindowTokens: 100_000,
      contextObservedAtMs: 200, cacheCreationInputTokens: null });
  });

  it("persists ACP usage telemetry on the durable run.completed event", () => {
    const dbPath = join(tmpdir(), `run-telemetry-acp-${Date.now()}-${Math.random()}.sqlite`);
    const db = openDb(dbPath);
    try {
      const runId = "durable-acp-telemetry-run";
      const text = "ACP live answer";
      noteRunProviderAttempt(runId, "codex", "gpt-5.6-luna");
      registerProviderOutput(runId, "codex", text);
      captureParsedProviderOutput("codex", text, {
        provider: "codex",
        inputTokens: 9,
        outputTokens: 4,
        reasoningTokens: 2,
      });

      const store = new EventStore(db);
      store.collect(eventType.runStarted({
        runId,
        bot: "codex",
        chatId: "100",
        chatKey: "100",
        command: "codex-acp",
        cwd: "/repo",
        model: null,
      }));
      store.queueCompleted(eventType.runCompleted({
        runId,
        bot: "codex",
        chatId: "100",
        chatKey: "100",
        text,
        sessionId: "acp-session",
        telemetry: { provider: "codex", inputTokens: 9, outputTokens: 4, reasoningTokens: 2 },
      }));
      store.finalize();

      const rows = db.getEventsForRun(runId);
      const payload = JSON.parse(rows[1].payload_json);
      expect(payload.telemetry).toMatchObject({
        provider: "codex",
        model: "gpt-5.6-luna",
        inputTokens: 9,
        outputTokens: 4,
        reasoningTokens: 2,
      });
    } finally {
      db.close();
      try { rmSync(dbPath); } catch {}
    }
  });

  it("persists correlated parser telemetry on the durable run.completed event", () => {
    const dbPath = join(tmpdir(), `run-telemetry-${Date.now()}-${Math.random()}.sqlite`);
    const db = openDb(dbPath);
    try {
      const runId = "durable-telemetry-run";
      const stdout = JSON.stringify({
        event: "result",
        result: {
          conversation_id: AGY_SESSION,
          status: "SUCCESS",
          response: "done",
          usage: { input_tokens: 12, output_tokens: 4 },
        },
      });
      noteRunProviderAttempt(runId, "antigravity", "requested-antigravity");
      registerProviderOutput(runId, "antigravity", stdout);
      const parsed = acpTurnResultToCliResult("agy", {
        liveText: "done",
        acpSessionId: AGY_SESSION,
        stopReason: "end_turn",
        usage: { totalTokens: 16, inputTokens: 12, outputTokens: 4 },
      });
      captureParsedProviderOutput("antigravity", stdout, parsed.telemetry);

      const store = new EventStore(db);
      store.collect(eventType.runStarted({
        runId,
        bot: "antigravity",
        chatId: "100",
        chatKey: "100",
        command: "agy",
        cwd: "/repo",
        model: null,
      }));
      store.queueCompleted(eventType.runCompleted({
        runId,
        bot: "antigravity",
        chatId: "100",
        chatKey: "100",
        text: parsed.text,
        sessionId: parsed.sessionId,
      }));
      store.finalize();

      const rows = db.getEventsForRun(runId);
      expect(rows.map((row: any) => row.type)).toEqual(["run.started", "run.completed"]);
      const payload = JSON.parse(rows[1].payload_json);
      expect(payload.telemetry).toMatchObject({
        provider: "antigravity",
        model: "requested-antigravity",
        inputTokens: 12,
        outputTokens: 4,
      });
      expect(payload.telemetry).not.toHaveProperty("totalTokens");
    } finally {
      db.close();
      try { rmSync(dbPath); } catch {}
    }
  });

  it("records interactive fallback and successful actual model", () => {
    notePendingRunFallback("fallback-chat", {
      fromProvider: "claude",
      toProvider: "codex",
      fromModel: null,
      toModel: null,
      attempt: 1,
    });
    consumePendingRunFallback("fallback-run", "fallback-chat", "codex");
    noteRunProviderAttempt("fallback-run", "codex", "requested-codex", 1_000);

    expect(finalizeRunTelemetry(
      "fallback-run",
      "codex",
      { provider: "codex", model: "actual-codex", outputTokens: 4 },
      1_300,
    )).toEqual({
      provider: "codex",
      model: "actual-codex",
      outputTokens: 4,
      contextStartTokens: null,
      contextEndTokens: null,
      contextWindowTokens: null,
      contextObservedAtMs: null,
      cacheCreationInputTokens: null,
      durationMs: 300,
      retryCount: 1,
      fallback: {
        fromProvider: "claude",
        toProvider: "codex",
        fromModel: null,
        toModel: "actual-codex",
        attempt: 1,
      },
    });
  });

  it("chains multi-provider fallback and drops stale provenance", () => {
    notePendingRunFallback("multi-hop-chat", {
      fromProvider: "codex",
      toProvider: "claude",
      fromModel: null,
      toModel: null,
      attempt: 1,
    });
    consumePendingRunFallback("abandoned-run", "multi-hop-chat", "claude");
    notePendingRunFallback("multi-hop-chat", {
      fromProvider: "claude",
      toProvider: "antigravity",
      fromModel: null,
      toModel: null,
      attempt: 1,
    });
    consumePendingRunFallback("successful-run", "multi-hop-chat", "antigravity");
    noteRunProviderAttempt("successful-run", "antigravity", "agy-model", 2_000);
    expect(finalizeRunTelemetry("successful-run", "antigravity", undefined, 2_100).fallback).toEqual({
      fromProvider: "codex",
      toProvider: "antigravity",
      fromModel: null,
      toModel: "agy-model",
      attempt: 2,
    });

    notePendingRunFallback("stale-chat", {
      fromProvider: "claude",
      toProvider: "codex",
      fromModel: null,
      toModel: null,
      attempt: 1,
    });
    consumePendingRunFallback("reset-run", "stale-chat", "claude");
    noteRunProviderAttempt("reset-run", "claude", "claude-model", 3_000);
    expect(finalizeRunTelemetry("reset-run", "claude", undefined, 3_100)).not.toHaveProperty("fallback");
  });
});
