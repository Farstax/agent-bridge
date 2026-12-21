import { afterEach, describe, expect, it, vi } from "vitest";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { retainDeskArtifacts, listDeskArtifacts, readDeskArtifact } from "../src/acpServer/artifacts.js";
import { BridgeEngine } from "../src/engine.js";
import { createSurfaceNeutralProviderRouter } from "../src/surfaceNeutralProviderRouter.js";
import { MissingAcpAnswerError } from "../src/providers/acpRuntime.js";
import { lookupProviderSession } from "../src/providers/sessionRuntime.js";
import { attachProviderFailureEvidence, readProviderFailureEvidence } from "../src/providers/failureEvidence.js";
import { openDb } from "../src/db.js";
import { MissingRunOutcomeError, RunOutcomeReconciliationError, requestAgentBridgeOutcome } from "../src/runOutcome.js";
import { listRunContinuations, RUN_CONTINUATION_PREFIX } from "../src/runContinuation.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture(mode: "complete-after-retry" | "continue-after-retry" | "blocked-after-retry" | "missing-twice" | "report-first" | "report-first-empty" | "report-on-reconcile-empty" | "continue-on-reconcile-empty" | "refusal-on-reconcile" | "report-continue" | "continue-no-wake" | "continue-cancelled-wake" | "continue-mismatched-wake" | "continue-mismatched-binding" | "retry-throws" | "refusal" | "continue-then-invalid-session" | "continue-then-model-fallback" | "continue-then-internal-retry", surfaceIdentity = "telegram:interactive", transportFailure: boolean | "ambiguous" | "transient" = false) {
  const dir = mkdtempSync(join(tmpdir(), "run-outcome-engine-")); dirs.push(dir);
  const path = join(dir, "bridge.sqlite");
  const db = openDb(path, { serviceId: "outcome-engine-test", runId: "process" });
  const identity = { surfaceIdentity, chatKey: "chat" };
  const provider = mode === "continue-then-model-fallback" ? "codex" : "claude";
  db.insertRun("run-one", identity, provider);
  const handle = db.acquireLock(identity.surfaceIdentity, identity.chatKey);
  if (!handle) throw new Error("missing fixture lane ownership");
  // A recovery attempt may discard a stale, mismatched wake, not a valid committed continuation.
  function mismatchWake() {
    const key = `${RUN_CONTINUATION_PREFIX}run-one`;
    const row = db.raw.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string };
    db.raw.prepare("UPDATE settings SET value = ? WHERE key = ?").run(JSON.stringify({ ...JSON.parse(row.value), chatKey: "stale-workstream" }), key);
  }
  const missingFinalAnswer = (sessionId: string) => transportFailure
    ? attachProviderFailureEvidence(new Error("ECONNRESET after durable outcome"), { promptSubmitted: true, sessionId })
    : new MissingAcpAnswerError("claude", "live text", sessionId, "end_turn");
  let calls = 0;
  const invocation = vi.fn(async (_provider: unknown, _invocation: unknown, _cwd: unknown, options: any, request: any) => {
    calls += 1;
    if (mode === "retry-throws" && calls === 1) writeFileSync(join(request.outputDir, "original.txt"), "original artifact");
    if (mode === "retry-throws" && calls === 2) throw transportFailure
      ? attachProviderFailureEvidence(new Error(transportFailure === "transient" ? "ECONNRESET" : "Individual quota reached"), { promptSubmitted: transportFailure === "ambiguous" })
      : new Error("provider quota exhausted after initial work");
    if (mode === "report-first-empty") {
      requestAgentBridgeOutcome(["complete", "--evidence", "verified"], options.contextEnv);
      throw missingFinalAnswer(transportFailure ? "submitted-native-session" : "same-acp-session");
    }
    if ((mode === "report-on-reconcile-empty" || mode === "continue-on-reconcile-empty") && calls === 2) {
      requestAgentBridgeOutcome(mode === "report-on-reconcile-empty"
        ? ["complete", "--evidence", "verified during reconciliation"]
        : ["continue", "--after-seconds", "60", "--reason", "work remains"], options.contextEnv);
      throw missingFinalAnswer("same-acp-session");
    }
    if (mode === "continue-then-invalid-session" && calls === 1) {
      requestAgentBridgeOutcome(["continue", "--after-seconds", "60", "--reason", "stale wake"], options.contextEnv);
      if (surfaceIdentity !== "acp:outward") mismatchWake();
      throw attachProviderFailureEvidence(new Error("No conversation found with session ID: stale-session"), { promptSubmitted: false });
    }
    if (mode === "continue-then-model-fallback" && calls === 1) {
      requestAgentBridgeOutcome(["continue", "--after-seconds", "60", "--reason", "stale model wake"], options.contextEnv);
      if (surfaceIdentity !== "acp:outward") mismatchWake();
      throw attachProviderFailureEvidence(new Error("usage limit reached"), { promptSubmitted: false });
    }
    if (mode === "continue-then-internal-retry") {
      requestAgentBridgeOutcome(["continue", "--after-seconds", "60", "--reason", "stale internal wake"], options.contextEnv);
      mismatchWake();
      await options.onProviderRetry();
    }
    if (mode === "report-first" || (mode === "complete-after-retry" && calls === 2) || (mode === "continue-then-invalid-session" && calls === 2) || (mode === "continue-then-model-fallback" && calls === 2) || mode === "continue-then-internal-retry") {
      requestAgentBridgeOutcome(["complete", "--evidence", "verified"], options.contextEnv);
    }
    if (mode === "report-continue" || mode === "continue-no-wake" || mode === "continue-cancelled-wake" || mode === "continue-mismatched-wake" || mode === "continue-mismatched-binding") {
      requestAgentBridgeOutcome(["continue", "--after-seconds", "60", "--reason", "finish pending verification"], options.contextEnv);
      const key = `${RUN_CONTINUATION_PREFIX}run-one`;
      if (mode === "report-continue" && transportFailure) throw missingFinalAnswer("submitted-native-session");
      if (mode === "continue-no-wake") {
        db.raw.prepare("DELETE FROM settings WHERE key = ?").run(key);
      } else if (mode !== "report-continue") {
        const row = db.raw.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string };
        const existing = JSON.parse(row.value) as Record<string, unknown>;
        const changed = mode === "continue-cancelled-wake"
          ? { ...existing, state: "cancelled" }
          : mode === "continue-mismatched-binding"
            ? { ...existing, outwardSessionId: "wrong-ws" }
            : { ...existing, chatKey: "some-other-workstream" };
        db.raw.prepare("UPDATE settings SET value = ? WHERE key = ?").run(JSON.stringify(changed), key);
      }
    }
    if (mode === "continue-after-retry" && calls === 2) {
      requestAgentBridgeOutcome(["continue", "--after-seconds", "60", "--reason", "CI pending, finish merge"], options.contextEnv);
    }
    if (mode === "blocked-after-retry" && calls === 2) {
      requestAgentBridgeOutcome(["blocked", "--reason", "Owner approval required"], options.contextEnv);
      if (transportFailure) throw missingFinalAnswer("same-acp-session");
    }
    return {
      text: calls === 1 ? "Original user-facing answer" : "Reconciliation was recorded",
      sessionId: "same-acp-session",
      stopReason: mode === "refusal" || (mode === "refusal-on-reconcile" && calls === 2) ? "refusal" : "end_turn",
      telemetry: { provider: "claude", inputTokens: calls === 1 ? 100 : 20, outputTokens: calls === 1 ? 30 : 5 },
    };
  });
  const engine = new BridgeEngine({
    surfaceIdentity: identity.surfaceIdentity,
    kind: provider,
    botConfig: { command: provider, modelPreference: mode === "continue-then-model-fallback" ? ["primary", "fallback"] : [] },
    allowedUserIds: new Set(["42"]),
    executionMode: "safe",
    pollIntervalMs: 1000,
    workingDir: dir,
    fullConfig: { dbPath: path } as any,
  }, db, {} as any, { runProviderInvocation: invocation } as any);
  return { db, engine, handle, invocation };
}

describe("ordinary Run objective settlement", () => {
  it("preserves earlier retained output when a later retention update fails", async () => {
    const { db, engine, handle } = fixture("missing-twice");
    let output = "";
    try {
      await engine.executePromptAsync(
        "Report the completed work", null, "chat",
        { publishArtifacts: false, onOutputArtifacts: async (dir: string) => {
          output = dir;
          writeFileSync(join(dir, "earlier.txt"), "retained evidence");
          throw new Error("manifest update failed");
        } },
        () => {}, [], undefined, "run-one", null, "chat", handle,
      );
      expect(existsSync(join(output, "earlier.txt"))).toBe(true);
    } finally {
      if (output) rmSync(output, { recursive: true, force: true });
      db.close();
    }
  });

  it("does not grant a second reconciliation after provider recovery and preserves the answer", async () => {
    const { db, engine, handle, invocation } = fixture("missing-twice");
    try {
      const result = await engine.executePromptAsync(
        "Complete the task", null, "chat", { reconciliation: { used: true } },
        () => {}, [], undefined, "run-one", null, "chat", handle,
      );
      expect(invocation).toHaveBeenCalledTimes(1);
      expect(result.text).toContain("Original user-facing answer");
      expect(result.text).toMatch(/completion is unconfirmed/i);
      expect(db.getRun("run-one").outcome_status).toBeNull();
    } finally { db.close(); }
  });

  it("preserves the answer and does not start a successor provider after missing-outcome reconciliation", async () => {
    const { db, engine, handle, invocation } = fixture("missing-twice", "acp:outward");
    const successor = vi.fn(async () => ({ text: "must not run", sessionId: "other" }));
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: "acp:outward", initialProvider: "claude", providerChain: ["claude", "codex", "grok"],
      engineForProvider: provider => provider === "claude" ? engine : { executeSurfaceNeutralTurn: successor },
    });
    try {
      const result = await router.executeSurfaceNeutralTurn({
        prompt: "Perform the original work", sessionId: null, chatId: 0, chatKey: "chat",
        runId: "run-one", laneHandle: handle, ordinaryWorkstreamId: "chat", collect: vi.fn(),
        eventContext: { runId: "run-one", bot: "claude", chatId: "chat", serviceId: handle.serviceId, acquisitionId: handle.acquisitionId },
      });
      expect(invocation).toHaveBeenCalledTimes(2);
      expect(successor).not.toHaveBeenCalled();
      expect(result.text).toMatch(/completion is unconfirmed/i);
    } finally { db.close(); }
  });

  it.each([true, "ambiguous"] as const)("preserves a staged result and routes only proven unsubmitted reporting failures (%s)", async transportFailure => {
    const { db, engine, handle, invocation } = fixture("retry-throws", "acp:outward", transportFailure);
    const successor = vi.fn(async () => ({ text: "Inspected previous results", sessionId: "codex-session" }));
    let output = "";
    const retainFiles = vi.fn(async (dir: string) => {
      output = dir;
      return retainDeskArtifacts(dir, "chat", "run-one", 0);
    });
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: "acp:outward", initialProvider: "claude", providerChain: ["claude", "codex"],
      engineForProvider: provider => provider === "claude" ? engine : { executeSurfaceNeutralTurn: successor },
    });
    try {
      const result = await router.executeSurfaceNeutralTurn({
        prompt: "Perform the original work", sessionId: null, chatId: 0, chatKey: "chat",
        runId: "run-one", laneHandle: handle, ordinaryWorkstreamId: "chat", collect: vi.fn(), onOutputArtifacts: retainFiles,
        eventContext: { runId: "run-one", bot: "claude", chatId: "chat", serviceId: handle.serviceId, acquisitionId: handle.acquisitionId },
      });
      expect(invocation).toHaveBeenCalledTimes(2);
      expect(retainFiles).toHaveBeenCalledTimes(1);
      expect(successor).toHaveBeenCalledTimes(transportFailure === true ? 1 : 0);
      if (transportFailure === true) expect(lookupProviderSession(db, { surfaceIdentity: "acp:outward", chatKey: "chat" }, "claude")).toBe("same-acp-session");
      expect(result.text).toContain("Original user-facing answer");
      const files = await listDeskArtifacts("chat");
      expect(files).toHaveLength(1);
      expect(await readDeskArtifact("chat", files[0]!.id)).toMatchObject({
        status: "found", base64: Buffer.from("original artifact").toString("base64"),
      });
    } finally {
      if (output) rmSync(output, { recursive: true, force: true });
      db.close();
    }
  });

  it.each(["acp:outward", "telegram:interactive"])("keeps a native generated image and one final warning through recovery (%s)", async surfaceIdentity => {
    const { db, engine, handle, invocation } = fixture("retry-throws", surfaceIdentity, "transient");
    const collect = vi.fn();
    let output = "";
    let original: Awaited<ReturnType<typeof listDeskArtifacts>> = [];
    const nativeDir = mkdtempSync(join(tmpdir(), "native-generated-image-"));
    dirs.push(nativeDir);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8XcAAAAASUVORK5CYII=", "base64");
    const invoke = invocation.getMockImplementation()!;
    let generations = 0;
    invocation.mockImplementation(async (...args: any[]) => {
      if (generations === 0) {
        generations++;
        const nativeResult = { rawOutput: { savedPath: join(nativeDir, "generated.png") },
          content: [{ type: "image", mimeType: "image/png", data: png.toString("base64") }] };
        writeFileSync(nativeResult.rawOutput.savedPath, png);
        copyFileSync(nativeResult.rawOutput.savedPath, join(args[4].outputDir, "generated.png"));
      }
      return invoke(...args as Parameters<typeof invoke>);
    });
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity, initialProvider: "claude", providerChain: ["claude"],
      engineForProvider: () => engine,
    });
    try {
      const result = await router.executeSurfaceNeutralTurn({
        prompt: "Deliver generated output", sessionId: null, chatId: 0, chatKey: "chat",
        runId: "run-one", laneHandle: handle, ordinaryWorkstreamId: "chat", collect,
        onOutputArtifacts: async dir => {
          output = dir;
          const result = await retainDeskArtifacts(dir, "chat", "run-one", 0);
          if (!original.length) original = await listDeskArtifacts("chat");
          return result;
        },
        eventContext: { runId: "run-one", bot: "claude", chatId: "chat", serviceId: handle.serviceId, acquisitionId: handle.acquisitionId },
      });
      expect(invocation.mock.calls.length).toBeGreaterThan(2);
      expect(generations).toBe(1);
      const completed = collect.mock.calls.map(([event]) => event).filter(event => event.type === "run.completed");
      expect(completed).toHaveLength(1);
      expect(completed[0].text).toBe(result.text);
      expect(result.text.match(/Objective completion is unconfirmed/g)).toHaveLength(1);
      expect(original).toHaveLength(2);
      const retainedAfterRecovery = await listDeskArtifacts("chat");
      expect(retainedAfterRecovery).toEqual(original);
      const text = original.find(artifact => artifact.name === "original.txt")!;
      expect(await readDeskArtifact("chat", text.id)).toMatchObject({
        status: "found", base64: Buffer.from("original artifact").toString("base64"),
      });
      const imageArtifact = retainedAfterRecovery.find(artifact => artifact.name === "generated.png");
      expect(imageArtifact).toBeDefined();
      expect(await readDeskArtifact("chat", imageArtifact!.id)).toMatchObject({
        status: "found", base64: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8XcAAAAASUVORK5CYII=", "base64").toString("base64"),
      });
    } finally {
      if (output) rmSync(output, { recursive: true, force: true });
      db.close();
    }
  });

  it.each([
    { mode: "missing-twice", nextSession: "same-acp-session", outcome: null, start: 8, end: 20, window: 100_000, observedAt: 200, writes: 5 },
    { mode: "complete-after-retry", nextSession: "new-acp-session", outcome: "complete", start: null, end: 20, window: 200_000, observedAt: 200, writes: 5 },
    { mode: "missing-twice", nextSession: "new-acp-session", outcome: null, start: 8, end: 12, window: 100_000, observedAt: 100, writes: 3 },
    { mode: "missing-twice", nextSession: "same-acp-session", outcome: null, start: 8, end: null, window: 100_000, observedAt: null, writes: null, throws: true },
  ] as const)("keeps timing and occupancy attached to the retained native session ($mode / $nextSession)", async scenario => {
    const { db, engine, handle, invocation } = fixture(scenario.mode);
    const invoke = invocation.getMockImplementation()!;
    invocation.mockImplementation(async (...args) => {
      const result = await invoke(...args);
      const first = invocation.mock.calls.length === 1;
      if (!first && "throws" in scenario) {
        throw attachProviderFailureEvidence(new Error("ECONNRESET after submitted prompt"), {
          promptSubmitted: true, sessionId: scenario.nextSession,
        });
      }
      return {
        ...result, sessionId: first ? "same-acp-session" : scenario.nextSession,
        telemetry: { ...result.telemetry, contextStartTokens: first ? 8 : 12, contextEndTokens: first ? 12 : 20,
          contextWindowTokens: first || scenario.nextSession === "same-acp-session" ? 100_000 : 200_000,
          contextObservedAtMs: first ? 100 : 200, cacheCreationInputTokens: first ? 3 : 2 },
      };
    });
    try {
      const result = await engine.executePromptAsync("Fix and verify", null, "chat", {}, () => {}, [],
        undefined, "run-one", null, "chat", handle);
      expect(invocation).toHaveBeenCalledTimes(2);
      expect(db.getRun("run-one").outcome_status).toBe(scenario.outcome);
      expect(result.sessionId).toBe(scenario.outcome ? scenario.nextSession : "same-acp-session");
      expect(result.telemetry).toMatchObject({ contextStartTokens: scenario.start, contextEndTokens: scenario.end,
        contextWindowTokens: scenario.window, contextObservedAtMs: scenario.observedAt, cacheCreationInputTokens: scenario.writes });
      if (!scenario.outcome) expect(result.text).toMatch(/completion is unconfirmed/i);
    } finally { db.close(); }
  });

  it("performs one same-session reconciliation without losing the original answer", async () => {
    const { db, engine, handle, invocation } = fixture("complete-after-retry");
    const result = await engine.executePromptAsync(
      "Fix and verify", null, "chat", {}, () => {}, [],
      undefined, "run-one", null, "chat", handle,
    );
    expect(invocation).toHaveBeenCalledTimes(2);
    expect(invocation.mock.calls[1][4].sessionId).toBe("same-acp-session");
    expect(invocation.mock.calls[1][4].outputDir).toBe(invocation.mock.calls[0][4].outputDir);
    expect(result.text).toBe("Reconciliation was recorded");
    expect(result.telemetry).toEqual(expect.objectContaining({ inputTokens: 120, outputTokens: 35 }));
    expect(db.getRun("run-one").outcome_status).toBe("complete");
    db.close();
  });

  it.each([undefined, { model: "negotiated-final", effort: "low" }])("records only confirmed configuration after reconciliation (%j)", async finalConfig => {
    const { db, engine, handle, invocation } = fixture("complete-after-retry");
    try {
      db.setSetting("claude", "requested-model");
      db.setSetting("effort:claude", "high");
      const invoke = invocation.getMockImplementation()!;
      invocation.mockImplementation(async (...args) => {
        const result = await invoke(...args);
        return { ...result, effectiveConfig: invocation.mock.calls.length === 1
          ? { model: "negotiated-first", effort: "medium" } : finalConfig };
      });
      const result = await engine.executePromptAsync("Fix and verify", null, "chat", {}, () => {}, [],
        undefined, "run-one", null, "chat", handle);
      expect(invocation).toHaveBeenCalledTimes(2);
      expect(result.effectiveConfig).toEqual(finalConfig);
      expect((result as { requestedConfig?: unknown }).requestedConfig).toEqual({ model: "requested-model", effort: "high" });
    } finally { db.close(); }
  });

  it("preserves a recorded disposition when the provider returns no final answer", async () => {
    const { db, engine, handle, invocation } = fixture("report-first-empty", "acp:outward");
    const result = await engine.executePromptAsync(
      "Implement and verify", null, "chat",
      { publishArtifacts: false, ordinaryWorkstreamId: "chat" },
      () => {}, [], undefined, "run-one", null, "chat", handle,
    );
    expect(invocation).toHaveBeenCalledTimes(1);
    expect(result.text).toContain("Recorded details: verified");
    expect(db.getRun("run-one").outcome_status).toBe("complete");
    db.close();
  });

  it.each([
    ["complete", "report-on-reconcile-empty"],
    ["continue", "continue-on-reconcile-empty"],
  ] as const)("preserves %s recorded by reconciliation even if its final answer is empty", async (status, mode) => {
    const { db, engine, handle, invocation } = fixture(mode, "acp:outward");
    const result = await engine.executePromptAsync(
      "Check and report the original task", null, "chat",
      { publishArtifacts: false, ordinaryWorkstreamId: "chat" },
      () => {}, [], undefined, "run-one", null, "chat", handle,
    );
    expect(invocation).toHaveBeenCalledTimes(2);
    expect(result.text).toContain("The agent recorded " + status);
    expect(db.getRun("run-one").outcome_status).toBe(status);
    if (status === "continue") {
      expect(listRunContinuations(db, "acp:outward")).toEqual([
        expect.objectContaining({ state: "pending", outwardSessionId: "chat", originRunId: "run-one" }),
      ]);
    }
    db.close();
  });

  it.each([
    ["complete", "report-first-empty", 1, "submitted-native-session"],
    ["continue", "report-continue", 1, "submitted-native-session"],
    ["complete", "report-on-reconcile-empty", 2, "same-acp-session"],
    ["continue", "continue-on-reconcile-empty", 2, "same-acp-session"],
    ["blocked", "blocked-after-retry", 2, "same-acp-session"],
  ] as const)("reconciles committed %s after provider transport failure (%s)", async (status, mode, calls, sessionId) => {
    const { db, engine, handle, invocation } = fixture(mode, "acp:outward", true);
    try {
      const result = await engine.executePromptAsync(
        "Check and report the original task", null, "chat",
        { publishArtifacts: false, ordinaryWorkstreamId: "chat" },
        () => {}, [], undefined, "run-one", null, "chat", handle,
      );
      expect(invocation).toHaveBeenCalledTimes(calls);
      expect(result.text).toContain("The agent recorded " + status);
      expect(result.sessionId).toBe(sessionId);
      expect(db.getRun("run-one").outcome_status).toBe(status);
      if (status === "continue") {
        expect(listRunContinuations(db, "acp:outward")).toEqual([
          expect.objectContaining({ state: "pending", outwardSessionId: "chat", originRunId: "run-one" }),
        ]);
      } else {
        expect(listRunContinuations(db, "acp:outward")).toEqual([]);
      }
    } finally { db.close(); }
  });

  it("reconciles eligible neutral Run outcomes even when messaging artifact delivery is disabled", async () => {
    const { db, engine, handle, invocation } = fixture("complete-after-retry");
    const result = await engine.executePromptAsync(
      "Complete the original task", null, "chat",
      { publishArtifacts: false, onOutputArtifacts: async () => ({ retained: 0, discarded: 0 }) },
      () => {}, [], undefined, "run-one", null, "chat", handle,
    );
    expect(invocation).toHaveBeenCalledTimes(2);
    expect(result.text).toBe("Reconciliation was recorded");
    expect(db.getRun("run-one").outcome_status).toBe("complete");
    db.close();
  });

  it("exposes the existing outcome/wait helpers only to authorised ordinary Desk Runs", async () => {
    // This is the actual outward ACP pipeline: it does not supply the optional
    // generated-artifact callback, but opted-in Runs still require outcomes.
    const options = { publishArtifacts: false };
    const eligible = fixture("continue-after-retry", "acp:outward");
    const result = await eligible.engine.executePromptAsync(
      "Continue verified work", null, "chat",
      { ...options, ordinaryWorkstreamId: "ws-trusted" },
      () => {}, [], undefined, "run-one", null, "chat", eligible.handle,
    );
    expect(result.text).toBe("Reconciliation was recorded");
    expect(eligible.invocation).toHaveBeenCalledTimes(2);
    expect(eligible.invocation.mock.calls[0][3].contextEnv).toMatchObject({
      AGENT_BRIDGE_OUTCOME_COMMAND: expect.any(String),
      AGENT_BRIDGE_WAIT_COMMAND: expect.any(String),
      AGENT_BRIDGE_OUTWARD_SESSION_ID: "ws-trusted",
    });
    expect(eligible.db.getRun("run-one").outcome_status).toBe("continue");
    expect(listRunContinuations(eligible.db, "acp:outward")).toEqual([
      expect.objectContaining({ outwardSessionId: "ws-trusted", state: "pending" }),
    ]);
    eligible.db.close();

    const legacy = fixture("missing-twice", "acp:outward");
    await legacy.engine.executePromptAsync(
      "Legacy ACP response", null, "chat", options,
      () => {}, [], undefined, "run-one", null, "chat", legacy.handle,
    );
    expect(legacy.invocation).toHaveBeenCalledTimes(1);
    expect(legacy.invocation.mock.calls[0][3].contextEnv?.AGENT_BRIDGE_OUTCOME_COMMAND).toBeUndefined();
    expect(legacy.invocation.mock.calls[0][3].contextEnv?.AGENT_BRIDGE_WAIT_COMMAND).toBeUndefined();
    expect(listRunContinuations(legacy.db, "acp:outward")).toHaveLength(0);
    legacy.db.close();
  });

  it("schedules unfinished work after one missing-outcome reconciliation", async () => {
    const { db, engine, handle, invocation } = fixture("continue-after-retry");
    const result = await engine.executePromptAsync("Ship both PRs", null, "chat", {}, () => {}, [], undefined, "run-one", null, "chat", handle);
    expect(invocation).toHaveBeenCalledTimes(2);
    const firstPrompt = invocation.mock.calls[0][4].prompt;
    const retryPrompt = invocation.mock.calls[1][4].prompt;
    expect.soft(firstPrompt.match(/continue only for (?:a )?bounded external or timed wait/gi)).toHaveLength(1);
    expect.soft(firstPrompt.match(/never .+checkpoint between local reads, edits, builds or tests/gi)).toHaveLength(1);
    expect(retryPrompt).toContain("[Agent Bridge missing outcome reconciliation]");
    expect(retryPrompt).toContain("Do not repeat earlier work or side effects");
    expect(retryPrompt).toContain("Before claiming complete, verify EVERY action");
    expect.soft(retryPrompt.match(/continue only for (?:a )?bounded external or timed wait/gi)).toHaveLength(1);
    expect(db.getRun("run-one").outcome_status).toBe("continue");
    expect(listRunContinuations(db)).toEqual([expect.objectContaining({
      originRunId: "run-one", state: "pending", reason: "CI pending, finish merge",
    })]);
    expect(result.text).toBe("Reconciliation was recorded");
    db.close();
  });

  it("keeps a genuine blocker terminal after one missing-outcome reconciliation", async () => {
    const { db, engine, handle, invocation } = fixture("blocked-after-retry");
    const result = await engine.executePromptAsync("Deploy", null, "chat", {}, () => {}, [], undefined, "run-one", null, "chat", handle);
    expect(invocation).toHaveBeenCalledTimes(2);
    expect(db.getRun("run-one").outcome_status).toBe("blocked");
    expect(listRunContinuations(db)).toHaveLength(0);
    expect(result.text).toBe("Reconciliation was recorded");
    db.close();
  });

  it("asks the agent to verify every original requested step without a second turn", async () => {
    const { db, engine, handle, invocation } = fixture("report-first");
    await engine.executePromptAsync("Implement, test, review and deploy", null, "chat", {}, () => {}, [], undefined, "run-one", null, "chat", handle);
    expect(invocation).toHaveBeenCalledTimes(1);
    expect(invocation.mock.calls[0][4].prompt).toMatch(/choose complete only after verifying each action in the original request/i);
    db.close();
  });

  it("verifies a normal continued Run has a matching durable pending wake", async () => {
    const { db, engine, handle, invocation } = fixture("report-continue");
    await engine.executePromptAsync("Finish later", null, "chat", {}, () => {}, [], undefined, "run-one", null, "chat", handle);
    expect(invocation).toHaveBeenCalledTimes(1);
    expect(db.getRun("run-one").outcome_status).toBe("continue");
    expect(listRunContinuations(db)).toEqual([expect.objectContaining({
      id: "run-one", originRunId: "run-one", chatKey: "chat", state: "pending",
    })]);
    db.close();
  });

  it.each([
    ["missing", "continue-no-wake"],
    ["cancelled", "continue-cancelled-wake"],
    ["wrong Workstream", "continue-mismatched-wake"],
  ] as const)("preserves the answer and warns when continue has a %s durable wake", async (_reason, mode) => {
    const { db, engine, handle, invocation } = fixture(mode);
    const result = await engine.executePromptAsync("Finish later", null, "chat", {}, () => {}, [], undefined, "run-one", null, "chat", handle);
    expect(result.text).toMatch(/completion is unconfirmed/i);
    expect(invocation).toHaveBeenCalledTimes(1);
    expect(db.getRun("run-one").outcome_status).toBe("continue");
    db.close();
  });

  it("does not settle a Desk continuation for the wrong outward Workstream", async () => {
    const { db, engine, handle, invocation } = fixture("continue-mismatched-binding", "acp:outward");
    const result = await engine.executePromptAsync(
      "Resume this Workstream", null, "chat",
      { publishArtifacts: false, ordinaryWorkstreamId: "ws-trusted" },
      () => {}, [], undefined, "run-one", null, "chat", handle,
    );
    expect(result.text).toMatch(/completion is unconfirmed/i);
    expect(invocation).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("does not retry after a present complete outcome", async () => {
    const { db, engine, handle, invocation } = fixture("report-first");
    const result = await engine.executePromptAsync("Answer", null, "chat", {}, () => {}, [], undefined, "run-one", null, "chat", handle);
    expect(invocation).toHaveBeenCalledTimes(1);
    expect(result.text).toBe("Original user-facing answer");
    db.close();
  });

  it("keeps the useful answer after exactly one unsuccessful reconciliation", async () => {
    const { db, engine, handle, invocation } = fixture("missing-twice");
    const result = await engine.executePromptAsync("Fix", null, "chat", {}, () => {}, [], undefined, "run-one", null, "chat", handle);
    expect(result.text).toContain("Original user-facing answer");
    expect(result.text).toMatch(/completion is unconfirmed/i);
    expect(invocation).toHaveBeenCalledTimes(2);
    expect(db.getRun("run-one").outcome_status).toBeNull();
    db.close();
  });
  it("does not fall back when outcome reconciliation explicitly refuses", async () => {
    const { db, engine, handle, invocation } = fixture("refusal-on-reconcile");
    const result = await engine.executePromptAsync(
      "Original request", null, "chat", {}, () => {}, [], undefined, "run-one", null, "chat", handle,
    );
    expect(result.text).toContain("Original user-facing answer");
    expect(result.text).toMatch(/completion is unconfirmed/i);
    expect(invocation).toHaveBeenCalledTimes(2);
    db.close();
  });

  it("does not re-prompt a structural ACP refusal solely to obtain an outcome helper call", async () => {
    const { db, engine, handle, invocation } = fixture("refusal");
    const result = await engine.executePromptAsync(
      "Request provider-refused operation", null, "chat", {},
      () => {}, [], undefined, "run-one", null, "chat", handle,
    );
    expect(result.stopReason).toBe("refusal");
    expect(invocation).toHaveBeenCalledTimes(1);
    expect(db.getRun("run-one").outcome_status).toBeNull();
    db.close();
  });

  it("preserves the answer if the reporting-only reconciliation provider fails", async () => {
    const { db, engine, handle, invocation } = fixture("retry-throws");
    const result = await engine.executePromptAsync("Ship and deploy", null, "chat", {}, () => {}, [], undefined, "run-one", null, "chat", handle);
    expect(invocation).toHaveBeenCalledTimes(2);
    expect(invocation.mock.calls[1][4].sessionId).toBe("same-acp-session");
    expect(result.text).toContain("Original user-facing answer");
    expect(result.text).toMatch(/completion is unconfirmed/i);
    db.close();
  });

  it("does not replace a bound ordinary Desk wake's original native session after a rejected resume", async () => {
    const { db, engine, handle, invocation } = fixture("continue-then-invalid-session", "acp:outward");
    await expect(engine.executePromptAsync(
      "Continue the existing objective", "bound-native-session", "chat",
      { publishArtifacts: false, ordinaryWorkstreamId: "trusted-ws", requireBoundProviderSession: true },
      () => {}, [], undefined, "run-one", null, "chat", handle,
    )).rejects.toThrow("No conversation found with session ID");
    expect(invocation).toHaveBeenCalledTimes(1);
    expect(listRunContinuations(db, "acp:outward")).toEqual([
      expect.objectContaining({ state: "pending", originRunId: "run-one" }),
    ]);
    db.close();
  });

  it("does not substitute a fresh native session via model fallback for a bound Desk wake", async () => {
    const { db, engine, handle, invocation } = fixture("continue-then-model-fallback", "acp:outward");
    await expect(engine.executePromptAsync(
      "Check original task state", "bound-native-session", "chat",
      { publishArtifacts: false, ordinaryWorkstreamId: "trusted-ws", requireBoundProviderSession: true },
      () => {}, [], undefined, "run-one", null, "chat", handle,
    )).rejects.toThrow("usage limit reached");
    expect(invocation).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("discards an abandoned attempt's continue disposition before retrying an invalid provider session", async () => {
    const { db, engine, handle, invocation } = fixture("continue-then-invalid-session");
    await engine.executePromptAsync("Finish release", "stale-session", "chat", {}, () => {}, [], undefined, "run-one", null, "chat", handle);
    expect(invocation).toHaveBeenCalledTimes(2);
    expect(db.getRun("run-one").outcome_status).toBe("complete");
    expect(listRunContinuations(db)).toHaveLength(1);
    expect(listRunContinuations(db)[0]).toEqual(expect.objectContaining({ state: "cancelled", reason: "stale wake" }));
    db.close();
  });

  it("discards an abandoned attempt's continue disposition before retrying another model", async () => {
    const { db, engine, handle, invocation } = fixture("continue-then-model-fallback");
    await engine.executePromptAsync("Finish release", null, "chat", {}, () => {}, [], undefined, "run-one", null, "chat", handle);
    expect(invocation).toHaveBeenCalledTimes(2);
    expect(db.getRun("run-one").outcome_status).toBe("complete");
    expect(listRunContinuations(db)).toEqual([expect.objectContaining({ state: "cancelled", reason: "stale model wake" })]);
    db.close();
  });

  it("fences an outcome before an ACP-internal retry successor begins", async () => {
    const { db, engine, handle } = fixture("continue-then-internal-retry");
    await engine.executePromptAsync("Finish release", null, "chat", {}, () => {}, [], undefined, "run-one", null, "chat", handle);
    expect(db.getRun("run-one").outcome_status).toBe("complete");
    expect(listRunContinuations(db)).toEqual([expect.objectContaining({ state: "cancelled", reason: "stale internal wake" })]);
    db.close();
  });

});
