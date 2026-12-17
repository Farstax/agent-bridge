import { describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { BridgeEngine, type ProviderFallbackReason } from "../src/engine.js";
import { ProviderFallbackChain } from "../src/providerFallback.js";
import { dispatchClaimedInteractiveWithFallback, dispatchInteractiveWithFallback, setUserCliPreference } from "../src/interactiveBot.js";
import { attachProviderFailureEvidence } from "../src/providers/failureEvidence.js";
import { persistProviderSession } from "../src/providers/sessionRuntime.js";
import { recordRunOutcome, RunOutcomeReconciliationError } from "../src/runOutcome.js";
import { listRunContinuations, requestRunContinuation } from "../src/runContinuation.js";
import { createSurfaceNeutralProviderRouter } from "../src/surfaceNeutralProviderRouter.js";
import { TELEGRAM_SURFACE_CAPABILITIES } from "../src/platform.js";
import { CliTimeoutError, ProviderStallError } from "../src/cli.js";

function client() {
  return {
    capabilities: TELEGRAM_SURFACE_CAPABILITIES,
    getUpdates: vi.fn().mockResolvedValue({ result: [], ok: true }),
    sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }),
    sendChatAction: vi.fn().mockResolvedValue({ ok: true }),
    setMyCommands: vi.fn().mockResolvedValue({ ok: true }),
    answerCallbackQuery: vi.fn().mockResolvedValue({ ok: true }),
    editMessageText: vi.fn().mockResolvedValue({ ok: true }),
    deleteMessage: vi.fn().mockResolvedValue({ ok: true }),
    sendPhoto: vi.fn().mockResolvedValue({ ok: true }),
    sendDocument: vi.fn().mockResolvedValue({ ok: true }),
  } as any;
}

const submitted = (message: string, promptSubmitted: boolean) =>
  attachProviderFailureEvidence(new Error(message), { promptSubmitted });

async function runCodexThenClaude(sourceRun: ReturnType<typeof vi.fn>, sourceKind: "codex" | "claude" = "codex", locked = false, db = openDb(":memory:"), notify = async (_message: string) => {}, onCliSwitched?: () => Promise<void>) {
  const targetKind = sourceKind === "codex" ? "claude" : "codex";
  const chatKey = "946";
  const fallbackChain = new ProviderFallbackChain(locked ? [sourceKind] : [sourceKind, targetKind], db, "telegram:interactive", () => true);
  const telegram = client();
  const targetRun = vi.fn(async (..._args: unknown[]) => ({ text: "answer from fallback", sessionId: "claude-fresh", stopReason: "end_turn" }));
  const make = (kind: "codex" | "claude", runProviderInvocation: any) => new BridgeEngine({
    surfaceIdentity: "telegram:interactive",
    kind,
    botConfig: { command: kind, modelPreference: [] },
    allowedUserIds: new Set(["42"]),
    executionMode: "safe",
    busyMessageMode: "augment",
    pollIntervalMs: 1000,
    workingDir: process.cwd(),
  }, db, telegram, { runProviderInvocation } as any);
  const engines = { [sourceKind]: make(sourceKind, sourceRun), [targetKind]: make(targetKind, targetRun) } as Record<"codex" | "claude", BridgeEngine>;
  const notices: string[] = [];
  const deps = { engines, fallbackChain, db, notify: async (m: string) => { notices.push(m); await notify(m); }, onCliSwitched };
  for (const engine of Object.values(engines)) {
    engine.setQueuedMessageHandler(async (queued) => dispatchClaimedInteractiveWithFallback(queued, queued.chatKey, deps));
  }
  setUserCliPreference(db, { surfaceIdentity: "telegram:interactive", chatKey }, sourceKind);
  await dispatchInteractiveWithFallback({
    update_id: 946,
    message: { message_id: 1, chat: { id: 946, type: "private" }, from: { id: 42, first_name: "T" }, text: "do the task" },
  }, chatKey, deps);
  const texts = telegram.sendMessage.mock.calls.map(([body]: [any]) => String(body?.text ?? ""));
  return { db, targetRun, texts, notices };
}

describe("evidence-based provider recovery through the interactive route owner", () => {
  it("continues provider fallback while an informational notice is still pending", async () => {
    let releaseNotice!: () => void;
    const stalledNotice = new Promise<void>((resolve) => { releaseNotice = resolve; });
    const sourceRun = vi.fn(async () => { throw submitted("provider unavailable", false); });
    const { db, targetRun, texts } = await runCodexThenClaude(sourceRun, "codex", false, openDb(":memory:"), () => stalledNotice);
    try {
      expect(sourceRun).toHaveBeenCalledTimes(2);
      expect(targetRun).toHaveBeenCalledTimes(1);
      expect(texts.filter((text: string) => text === "answer from fallback")).toHaveLength(1);
    } finally { releaseNotice(); db.close(); }
  });

  it("continues provider fallback while command-menu refresh is still pending", async () => {
    let releaseMenu!: () => void;
    const stalledMenu = new Promise<void>((resolve) => { releaseMenu = resolve; });
    const sourceRun = vi.fn(async () => { throw submitted("provider unavailable", false); });
    const { db, targetRun } = await runCodexThenClaude(
      sourceRun, "codex", false, openDb(":memory:"), undefined, () => stalledMenu,
    );
    try {
      expect(sourceRun).toHaveBeenCalledTimes(2);
      expect(targetRun).toHaveBeenCalledTimes(1);
    } finally { releaseMenu(); db.close(); }
  });

  it("settles a committed continue outcome after transport loss with the actual submitted native session", async () => {
    const db = openDb(":memory:");
    const identity = { surfaceIdentity: "acp:outward", chatKey: "acp:committed-native-wake" };
    const runId = "committed-native-wake";
    db.insertRun(runId, identity, "codex");
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey, false)!;
    const runProviderInvocation = vi.fn(async () => {
      recordRunOutcome(db, {
        ...identity, runId, provider: "codex", status: "continue", detail: "verify the result",
        lock: { serviceId: lane.serviceId, runId: lane.runId, acquisitionId: lane.acquisitionId },
      });
      requestRunContinuation(db, {
        ...identity, originRunId: runId, provider: "codex", reason: "verify the result",
        afterSeconds: 60, outwardSessionId: "workstream",
      });
      throw attachProviderFailureEvidence(new Error("ECONNRESET after outcome"), {
        promptSubmitted: true, sessionId: "native-session-from-failed-attempt",
      });
    });
    const engine = new BridgeEngine({
      surfaceIdentity: identity.surfaceIdentity, kind: "codex",
      botConfig: { command: "codex", modelPreference: [] },
      allowedUserIds: new Set(["42"]), executionMode: "safe", busyMessageMode: "augment",
      pollIntervalMs: 1000, workingDir: process.cwd(),
    }, db, client(), { runProviderInvocation } as any);
    const successor = vi.fn(async () => ({ text: "must not run", sessionId: "other" }));
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: identity.surfaceIdentity, initialProvider: "codex", providerChain: ["codex", "claude"],
      engineForProvider: provider => provider === "codex" ? engine : { executeSurfaceNeutralTurn: successor } as any,
    });
    try {
      const result = await router.executeSurfaceNeutralTurn({
        prompt: "inspect task", sessionId: null, chatId: "workstream", chatKey: identity.chatKey,
        runId, laneHandle: lane, ordinaryWorkstreamId: "workstream",
        eventContext: { runId, bot: "codex", chatId: "workstream", chatKey: identity.chatKey,
          serviceId: lane.serviceId, acquisitionId: lane.acquisitionId },
        collect: vi.fn(),
      });
      expect(result.sessionId).toBe("native-session-from-failed-attempt");
      expect(result.text).toContain("The agent recorded continue");
      expect(runProviderInvocation).toHaveBeenCalledTimes(1);
      expect(successor).not.toHaveBeenCalled();
      expect(db.getRun(runId).outcome_status).toBe("continue");
      expect(listRunContinuations(db, identity.surfaceIdentity)).toEqual([
        expect.objectContaining({ state: "pending", outwardSessionId: "workstream" }),
      ]);
    } finally { db.unlock(lane); db.close(); }
  });
  it("reports a recorded continuation when its native session cannot be verified, without replay", async () => {
    const db = openDb(":memory:");
    const identity = { surfaceIdentity: "telegram:interactive", chatKey: "946" };
    const sourceRun = vi.fn(async (_cmd: string, _args: string[], _cwd: string, options: any) => {
      const runId = options.eventContext.runId;
      if (!db.getRun(runId)) db.insertRun(runId, identity, "codex");
      const lock = db.raw.prepare("SELECT service_id, run_id, acquisition_id FROM execution_locks WHERE surface = ? AND chat_key = ?")
        .get(identity.surfaceIdentity, identity.chatKey) as { service_id: string; run_id: string; acquisition_id: string };
      recordRunOutcome(db, {
        ...identity, runId, provider: "codex", status: "continue", detail: "verify the result",
        lock: { serviceId: lock.service_id, runId: lock.run_id, acquisitionId: lock.acquisition_id },
      });
      requestRunContinuation(db, {
        ...identity, originRunId: runId, provider: "codex", reason: "verify the result", afterSeconds: 60,
      });
      throw submitted("ECONNRESET after recording continuation", true);
    });
    try {
      const { targetRun, texts } = await runCodexThenClaude(sourceRun, "codex", false, db);
      expect(sourceRun).toHaveBeenCalledTimes(1);
      expect(targetRun).not.toHaveBeenCalled();
      expect(texts.join("\n")).toContain("The agent recorded continue: verify the result");
      expect(texts.join("\n")).toContain("Automatic continuation is not confirmed");
      expect(listRunContinuations(db, identity.surfaceIdentity)).toEqual([
        expect.objectContaining({ state: "cancelled", reason: "verify the result" }),
      ]);
    } finally { db.close(); }
  });

  it("retains one admitted Run and one logical provider route across messaging fallback", async () => {
    const db = openDb(":memory:");
    let firstRunId: string | undefined;
    const sourceRun = vi.fn(async (_bot: unknown, _invocation: unknown, _cwd: unknown, options: any) => {
      firstRunId = options.eventContext.runId;
      expect(db.getRun(firstRunId!)?.status).toBe("running");
      throw submitted("MODEL_CAPACITY_EXHAUSTED", false);
    });
    try {
      const result = await runCodexThenClaude(sourceRun, "codex", false, db);
      expect(sourceRun).toHaveBeenCalledTimes(1);
      expect(result.targetRun).toHaveBeenCalledTimes(1);
      const options = result.targetRun.mock.calls[0][3] as { eventContext: { runId: string } };
      expect(options.eventContext.runId).toBe(firstRunId);
      expect(db.getRun(firstRunId!)).toMatchObject({ status: "done", bot: "claude" });
      expect(result.texts.filter(t => t === "answer from fallback")).toHaveLength(1);
    } finally { db.close(); }
  });

  it("attempts same-provider recovery before fallback for evidenced unclassified failure", async () => {
    const sourceRun = vi.fn(async () => { throw submitted("Internal error: could not initialise", false); });
    const { db, targetRun, texts } = await runCodexThenClaude(sourceRun);
    try {
      expect(sourceRun).toHaveBeenCalledTimes(2);
      expect(targetRun).toHaveBeenCalledTimes(1);
      expect(texts.filter((t: string) => t === "answer from fallback")).toHaveLength(1);
    } finally { db.close(); }
  });

  it("shares the same-provider retry between invalid-session and transient failures", async () => {
    const db = openDb(":memory:");
    persistProviderSession(db, { surfaceIdentity: "telegram:interactive", chatKey: "946" }, "codex", "stale-session");
    const sourceRun = vi.fn()
      .mockRejectedValueOnce(submitted("No conversation found with session ID: stale-session", false))
      .mockRejectedValueOnce(submitted("socket hang up", false))
      .mockResolvedValue({ text: "unexpected third attempt", sessionId: "wrong" });
    try {
      const result = await runCodexThenClaude(sourceRun, "codex", false, db);
      expect(sourceRun).toHaveBeenCalledTimes(2);
      expect(sourceRun.mock.calls[1][4].sessionId).toBeNull();
      expect(result.targetRun).toHaveBeenCalledTimes(1);
      expect(result.texts).toContain("answer from fallback");
    } finally { db.close(); }
  });

  it("same-provider inspection-first recovery succeeds without unnecessary provider fallback", async () => {
    let attempt = 0;
    let recoveredPrompt = "";
    const sourceRun = vi.fn(async (_cmd: string, _args: string[], _cwd: string, _opts: unknown, request: any) => {
      if (++attempt === 1) throw submitted("AcpSystemError: prior tools may have run", true);
      recoveredPrompt = String(request?.prompt ?? "");
      return { text: "Recovered existing task", sessionId: "codex-fresh", stopReason: "end_turn" };
    });
    const { db, targetRun, texts } = await runCodexThenClaude(sourceRun);
    try {
      expect(sourceRun).toHaveBeenCalledTimes(2);
      expect(targetRun).not.toHaveBeenCalled();
      expect(recoveredPrompt).toContain("Sanitised original error");
      expect(recoveredPrompt).toContain("Inspect earlier tool effects");
      expect(texts).toContain("Recovered existing task");
    } finally { db.close(); }
  });

  it("proves the sole authorised successor inspects seeded partial work and completes remaining work", async () => {
    const db = openDb(":memory:");
    const chatKey = "946";
    const fallbackChain = new ProviderFallbackChain(["codex", "claude"], db, "telegram:interactive", () => true);
    const telegram = client();

    const partialWork = { step1Executed: false, step2Executed: false };
    let capturedPrompt = "";

    const codexRun = vi.fn(async (_cmd: string, _args: string[], _cwd: string, _opts: any, acpRequest: any) => {
      if (partialWork.step1Executed) {
        expect(acpRequest?.prompt).toContain("Inspect earlier tool effects");
        throw submitted("Internal error: provider unavailable after reconciliation", true);
      }
      partialWork.step1Executed = true;
      throw submitted("MODEL_CAPACITY_EXHAUSTED", true);
    });

    const claudeRun = vi.fn(async (_cmd: string, _args: string[], _cwd: string, _opts: any, acpRequest: any) => {
      capturedPrompt = acpRequest?.prompt ?? "";
      expect(partialWork.step1Executed).toBe(true);
      partialWork.step2Executed = true;
      return {
        text: "Inspected partial work: Step 1 already complete. Completed Step 2 successfully.",
        sessionId: "claude-fresh",
        stopReason: "end_turn",
      };
    });

    const make = (kind: "codex" | "claude", runProviderInvocation: any) => new BridgeEngine({
      surfaceIdentity: "telegram:interactive",
      kind,
      botConfig: { command: kind, modelPreference: [] },
      allowedUserIds: new Set(["42"]),
      executionMode: "safe",
      busyMessageMode: "augment",
      pollIntervalMs: 1000,
      workingDir: process.cwd(),
    }, db, telegram, { runProviderInvocation } as any);

    const engines = {
      codex: make("codex", codexRun),
      claude: make("claude", claudeRun),
    };
    const deps = { engines, fallbackChain, db, notify: async () => {} };
    for (const engine of Object.values(engines)) {
      engine.setQueuedMessageHandler(async (queued) => dispatchClaimedInteractiveWithFallback(queued, queued.chatKey, deps));
    }
    setUserCliPreference(db, { surfaceIdentity: "telegram:interactive", chatKey }, "codex");

    await dispatchInteractiveWithFallback({
      update_id: 946,
      message: { message_id: 1, chat: { id: 946, type: "private" }, from: { id: 42, first_name: "T" }, text: "Execute two-step migration" },
    }, chatKey, deps);

    expect(codexRun).toHaveBeenCalledTimes(1);
    expect(claudeRun).toHaveBeenCalledTimes(1);
    expect(partialWork.step1Executed).toBe(true);
    expect(partialWork.step2Executed).toBe(true);
    expect(capturedPrompt).toContain("[Agent Bridge handoff]");
    expect(capturedPrompt).toContain("Execute two-step migration");

    const texts = telegram.sendMessage.mock.calls.map(([body]: [any]) => String(body?.text ?? ""));
    expect(texts.filter((t) => t.includes("Completed Step 2 successfully"))).toHaveLength(1);
    db.close();
  });

  it("reports an unresolved post-submission failure after one recovery", async () => {
    const sourceRun = vi.fn(async () => { throw submitted("Internal error: connection lost mid-task", true); });
    const { db, targetRun, texts } = await runCodexThenClaude(sourceRun);
    try {
      expect(sourceRun).toHaveBeenCalledTimes(2);
      expect(targetRun).not.toHaveBeenCalled();
      expect(texts.join("\n")).toMatch(/intent remains unresolved/i);
    } finally { db.close(); }
  });

  it("stops after failed outcome reconciliation instead of routing the objective again", async () => {
    const sourceRun = vi.fn(async () => {
      throw new RunOutcomeReconciliationError("provider failed during outcome reconciliation", {
        cause: submitted("AcpSystemError: provider disconnected after tools", true),
      });
    });
    const { db, targetRun, texts } = await runCodexThenClaude(sourceRun);
    try {
      expect(sourceRun).toHaveBeenCalledTimes(1);
      expect(targetRun).not.toHaveBeenCalled();
      expect(texts.some(text => text.includes("original intent remains unresolved"))).toBe(true);
    } finally { db.close(); }
  });

  it("keeps an untagged unknown error (ordinary task/repository failure) on the in-place error path", async () => {
    const sourceRun = vi.fn(async () => { throw new Error("Internal error: something in the repo"); });
    const { db, targetRun } = await runCodexThenClaude(sourceRun);
    try {
      expect(targetRun).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("does not spend inspection recovery on a known pre-prompt fresh-session failure", async () => {
    let calls = 0;
    const sourceRun = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw submitted("socket hang up", true);
      throw submitted("Internal error: could not initialise", false);
    });
    const { db, targetRun } = await runCodexThenClaude(sourceRun);
    try {
      expect(sourceRun).toHaveBeenCalledTimes(2);
      expect(targetRun).toHaveBeenCalledTimes(1);
      expect(String((targetRun.mock.calls[0] as any)[4]?.prompt)).toContain("Inspect earlier tool effects");
    } finally { db.close(); }
  });

  it("treats a later local error after a pre-prompt transient first attempt as possibly submitted", async () => {
    let calls = 0;
    const sourceRun = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw submitted("ECONNREFUSED at spawn", false);
      // The silent retry ran the task, then a local post-provider step failed.
      throw new Error("ECONNRESET writing local upload receipt");
    });
    const { db, targetRun } = await runCodexThenClaude(sourceRun);
    try {
      expect(sourceRun).toHaveBeenCalledTimes(2);
      expect(targetRun).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("uses a classified transient route without treating an untagged unknown as provider-origin", async () => {
    let calls = 0;
    const sourceRun = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw submitted("socket hang up", false);
      throw submitted("Internal error: could not initialise", false);
    });
    const { db, targetRun } = await runCodexThenClaude(sourceRun);
    try {
      expect(targetRun).toHaveBeenCalledTimes(1);
    } finally { db.close(); }
  });
});

describe("Claude weekly limit incident", () => {
  it("routes a configured claude -> codex chain to one final answer without a generic same-session retry", async () => {
    const claudeRun = vi.fn(async () => { throw submitted("You've hit your weekly limit · resets 11am (Europe/London)", true); });
    const { db, targetRun, texts } = await runCodexThenClaude(claudeRun, "claude");
    try {
      expect(claudeRun).toHaveBeenCalledTimes(1);
      expect(targetRun).toHaveBeenCalledTimes(1);
      expect(texts.filter((t: string) => t === "answer from fallback")).toHaveLength(1);
      expect(texts.some((t: string) => t.includes("weekly limit"))).toBe(false);
    } finally { db.close(); }
  });
});

describe("provider-locked surface", () => {
  it("never acquires another provider even when the weekly limit is recognised as capacity", async () => {
    const claudeRun = vi.fn(async () => { throw submitted("You've hit your weekly limit · resets 11am (Europe/London)", true); });
    const { db, targetRun } = await runCodexThenClaude(claudeRun, "claude", true);
    try {
      expect(claudeRun).toHaveBeenCalledTimes(1);
      expect(targetRun).not.toHaveBeenCalled();
    } finally { db.close(); }
  });
});

describe("the surface-neutral route owner consumes the same verdict", () => {
  function routerOver(codexError: Error) {
    const db = openDb(":memory:");
    const codex = vi.fn(async () => { throw codexError; });
    const claude = vi.fn(async () => ({ text: "claude answer", sessionId: "s", stopReason: "end_turn" }));
    const router = createSurfaceNeutralProviderRouter({
      db,
      surfaceIdentity: "acp:test",
      initialProvider: "codex",
      providerChain: ["codex", "claude"],
      engineForProvider: (provider) => ({
        executeSurfaceNeutralTurn: provider === "codex" ? codex : claude,
      }) as any,
    });
    const input = {
      prompt: "p", sessionId: null, chatId: "c", chatKey: "k", laneHandle: {} as any, runId: "r",
      eventContext: { runId: "r", bot: "codex", chatId: "c", chatKey: "k" } as any,
      collect: vi.fn(),
    };
    return { db, codex, claude, router, input };
  }

  it("advances on a proven pre-prompt unclassified failure", async () => {
    const { db, claude, router, input } = routerOver(submitted("Internal error: init", false));
    try {
      await router.executeSurfaceNeutralTurn(input as any);
      expect(claude).toHaveBeenCalledTimes(1);
    } finally { db.close(); }
  });

  it("advances an authorised surface-neutral chain for evidenced provider failures", async () => {
    const advancing = [
      submitted("usage limit reached", true),
      submitted("Failed to authenticate", false),
      submitted("socket hang up", false),
      attachProviderFailureEvidence(new CliTimeoutError("pre-prompt timeout", "hard"), { promptSubmitted: false }),
    ];
    for (const error of advancing) {
      const { db, claude, router, input } = routerOver(error);
      try {
        await router.executeSurfaceNeutralTurn(input as any);
        expect(claude).toHaveBeenCalledTimes(1);
      } finally { db.close(); }
    }
  });

  it("does not advance an unclassified failure without provider evidence", async () => {
    for (const error of [new Error("Internal error: lost"), new Error("ECONNRESET storing receipt"), new Error("permission denied"), new Error("ENOENT"), new Error("usage limit reached")]) {
      const { db, claude, router, input } = routerOver(error);
      try {
        await expect(router.executeSurfaceNeutralTurn(input as any)).rejects.toThrow();
        expect(claude).not.toHaveBeenCalled();
      } finally { db.close(); }
    }
  });

  it("retains pre-prompt diagnostics from an abandoned attempt while suppressing its terminal result", async () => {
    const db = openDb(":memory:");
    const diagnostics: BridgeEvent[] = [];
    const router = createSurfaceNeutralProviderRouter({
      db,
      surfaceIdentity: "acp:test",
      initialProvider: "codex",
      providerChain: ["codex", "claude"],
      engineForProvider: (provider) => provider === "codex"
        ? {
          executeSurfaceNeutralTurn: async (input: any) => {
            input.collect({ type: "run.diagnostic", runId: "r", bot: "codex", promptSubmitted: false });
            input.collect({ type: "run.failed", runId: "r", bot: "codex" });
            throw submitted("ACP setup transport failed", false);
          },
        } as any
        : { executeSurfaceNeutralTurn: async () => ({ text: "fallback answer", sessionId: "s", stopReason: "end_turn" }) } as any,
    });
    try {
      await router.executeSurfaceNeutralTurn({
        prompt: "p", sessionId: null, chatId: "c", chatKey: "k", laneHandle: {} as any, runId: "r",
        eventContext: { runId: "r", bot: "codex", chatId: "c", chatKey: "k" } as any,
        collect: (event) => diagnostics.push(event),
      });
      expect(diagnostics.map((event) => event.type)).toEqual(["run.diagnostic", "run.diagnostic"]);
      expect((diagnostics[0] as any).promptSubmitted).toBe(false);
    } finally { db.close(); }
  });
});

describe("stopped lane", () => {
  it("never advances the chain when /stop lands while a pre-prompt provider failure is being reported", async () => {
    const db = openDb(":memory:");
    try {
      const engine: BridgeEngine = new BridgeEngine({
        surfaceIdentity: "acp:test",
        kind: "codex",
        botConfig: { command: "codex", modelPreference: [] },
        allowedUserIds: new Set(["42"]),
        executionMode: "safe",
        pollIntervalMs: 1000,
        workingDir: process.cwd(),
      }, db, client(), {
        runProviderInvocation: async () => {
          (engine as any).laneCoordinator.markAborted((engine as any)._executionLane("k"));
          throw attachProviderFailureEvidence(new Error("Internal error: spawn killed"), { promptSubmitted: false });
        },
      } as any);
      const claude = vi.fn(async () => ({ text: "must not run", sessionId: "s", stopReason: "end_turn" }));
      const router = createSurfaceNeutralProviderRouter({
        db,
        surfaceIdentity: "acp:test",
        initialProvider: "codex",
        providerChain: ["codex", "claude"],
        engineForProvider: (provider) => (provider === "codex" ? engine : { executeSurfaceNeutralTurn: claude }) as any,
      });
      const laneHandle = db.acquireLock("acp:test", "k");
      expect(laneHandle).not.toBeNull();
      await expect(router.executeSurfaceNeutralTurn({
        prompt: "p", sessionId: null, chatId: "c", chatKey: "k", laneHandle: laneHandle as any, runId: "r-stop",
        eventContext: { runId: "r-stop", bot: "codex", chatId: "c", chatKey: "k" } as any,
        collect: () => {},
      })).rejects.toThrow();
      expect(claude).not.toHaveBeenCalled();
    } finally { db.close(); }
  });
});
