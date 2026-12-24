import { attachProviderFailureEvidence } from "../src/providers/failureEvidence.js";
import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { openDb } from "../src/db.js";
import { renderAgentBridgeContext } from "../src/contextCommand.js";
import { BridgeEngine } from "../src/engine.js";
import {
  AUTONOMOUS_EVENT_SOURCE,
  AUTONOMOUS_RUN_SURFACE,
  AutonomousGoalLaneUnavailableError,
  SqliteAutonomousGoalStore,
  createAutonomousGoal,
  drainAutonomousGoal,
  getAutonomousGoal,
  runNextAutonomousGoal,
  runAutonomousGoalOperator,
  runAutonomousGoalOperatorStandalone,
  standaloneBotConfig,
  standaloneSoulContext,
  buildStandaloneEngine,
  cancelAutonomousGoal,
} from "../src/autonomousGoalRuntime.js";

function makeDb() {
  const dbPath = join(tmpdir(), `autonomous-goal-runtime-${Date.now()}-${Math.random()}.sqlite`);
  const db = openDb(dbPath, { serviceId: "test-autonomous", runId: `process-${Math.random()}` });
  return { db, dbPath };
}

function makeMockClient() {
  return {
    getUpdates: vi.fn().mockResolvedValue({ result: [], ok: true }),
    sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }),
    sendChatAction: vi.fn().mockResolvedValue({ ok: true }),
    setMyCommands: vi.fn().mockResolvedValue({ ok: true }),
    answerCallbackQuery: vi.fn().mockResolvedValue({ ok: true }),
    editMessageText: vi.fn().mockResolvedValue({ ok: true }),
    sendPhoto: vi.fn().mockResolvedValue({ ok: true }),
    sendDocument: vi.fn().mockResolvedValue({ ok: true }),
  } as any;
}

function claudeOutput(value: unknown, sessionId = "session-1"): string {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    result: typeof value === "string" ? value : JSON.stringify(value),
    session_id: sessionId,
  });
}


type TestDisposition = "continue" | "done" | "blocked";

type DispositionCliResult = {
  text: string;
  autonomyDisposition: TestDisposition;
  autonomyNotify?: boolean;
};

function dispositionCommand(prompt: string): string {
  const prefix = "Autonomy disposition command: ";
  const line = prompt.split("\n").find((candidate) => candidate.startsWith(prefix));
  if (!line) throw new Error("missing run-scoped autonomy disposition command");
  return JSON.parse(line.slice(prefix.length)) as string;
}

function invokeDisposition(prompt: string, disposition: TestDisposition, notify = false): void {
  execFileSync(dispositionCommand(prompt), [...(disposition === "blocked" ? ["blocked", "authority"] : [disposition]), ...(notify ? ["--notify"] : [])], { stdio: "pipe" });
}

function cycleOutput(disposition: TestDisposition, evidence: string, notify = false): DispositionCliResult {
  return {
    text: claudeOutput(evidence),
    autonomyDisposition: disposition,
    ...(notify ? { autonomyNotify: true } : {}),
  };
}

function adaptSurfaceResult(input: any, result: any): any {
  if (!result?.autonomyDisposition) return result;
  invokeDisposition(input.prompt, result.autonomyDisposition, result.autonomyNotify === true);
  const envelope = JSON.parse(result.text) as { result?: unknown };
  if (typeof envelope.result !== "string") throw new Error("invalid test provider result envelope");
  return { text: envelope.result } as any;
}

function mockSurfaceNeutral(engine: BridgeEngine, implementation: (input: any) => Promise<any>) {
  return vi.spyOn(engine, "executeSurfaceNeutralTurn").mockImplementation(async (input: any) =>
    adaptSurfaceResult(input, await implementation(input)));
}

function makeEngine(runCliAsync: (...args: any[]) => Promise<{ text: string }>, db: ReturnType<typeof openDb>, capacity = false, withContext = false) {
  const dispositionAwareRunCliAsync = async (...args: any[]) => {
    const result = await runCliAsync(...args) as { text: string; autonomyDisposition?: TestDisposition; autonomyNotify?: boolean };
    if (!result.autonomyDisposition) return result;
    const cliArgs = Array.isArray(args[1]) ? args[1] : [];
    const prompt = cliArgs.find((arg: unknown) => typeof arg === "string"
      && arg.split("\n").some((line) => line.startsWith("Autonomy disposition command: ")));
    if (typeof prompt !== "string") throw new Error("autonomous prompt not found in test CLI invocation");
    invokeDisposition(prompt, result.autonomyDisposition, result.autonomyNotify === true);
    return { text: result.text };
  };
  const dispositionAwareRunProviderInvocation = async (
    _kind: BotKind,
    invocation: any,
    cwd: string,
    options: any,
    request: any,
  ) => {
    const prompt = invocation.prompt ?? request?.prompt ?? "";
    const result = await runCliAsync("claude", [prompt], cwd, options) as {
      text: string;
      autonomyDisposition?: TestDisposition;
      autonomyNotify?: boolean;
    };
    if (result.autonomyDisposition) {
      invokeDisposition(prompt, result.autonomyDisposition, result.autonomyNotify === true);
    }
    const text = result.text.startsWith("{")
      ? (JSON.parse(result.text).result ?? result.text)
      : result.text;
    return { text, sessionId: null };
  };
  return new BridgeEngine(
    {
      ...(capacity ? { maxConcurrentExecutions: 1, executionCapacityDb: db } : {}),
      ...(withContext ? { fullConfig: { dbPath: db.raw.name } as any } : {}),
      surfaceIdentity: AUTONOMOUS_RUN_SURFACE,
      kind: "autonomous",
      executionKind: "claude",
      botConfig: { command: "claude", modelPreference: ["default-model"] },
      allowedUserIds: new Set(["42"]),
      executionMode: "safe",
      pollIntervalMs: 1000,
    },
    db,
    makeMockClient(),
    {
      runCliAsync: dispositionAwareRunCliAsync as any,
      runProviderInvocation: dispositionAwareRunProviderInvocation as any,
    },
  );
}

function removeDb(dbPath: string) {
  try { rmSync(dbPath); } catch {}
}

describe("autonomous goal production runtime", () => {
  it("recovers omitted prior cycle evidence through the scoped context helper without replay", async () => {
    const { db, dbPath } = makeDb();
    const goalId = "bounded-evidence";
    try {
      createAutonomousGoal(db, { goalId: "other", prompt: "Other goal", constraints: [], bot: "claude", maxCycles: 1 });
      await drainAutonomousGoal(db, "other", makeEngine(async () => cycleOutput("done", "foreign secret"), db));
      const foreignRun = (db.raw.prepare("SELECT run_id FROM bridge_runs WHERE chat_id = 'autonomous:other'").get() as { run_id: string }).run_id;
      createAutonomousGoal(db, { goalId, prompt: "Goal", constraints: [], bot: "claude", maxCycles: 6 });
      let firstRun = "";
      let nulRun = "";
      let nulResult = "";
      let cycles = 0;
      let prompt = "";
      let list = "";
      let recovered = "";
      let foreign = "";
      let stale = "";
      let foreignResult = "";
      let firstPage = "";
      let helperPath = "";
      const engine = makeEngine(async (_command, args, _cwd, options) => {
        cycles++;
        const env = options.contextEnv;
        if (cycles === 1) firstRun = env.AGENT_BRIDGE_RUN_ID;
        if (cycles === 2) nulRun = env.AGENT_BRIDGE_RUN_ID;
        if (cycles === 6) {
          prompt = args[0];
          helperPath = env.AGENT_BRIDGE_CONTEXT_COMMAND;
          firstPage = renderAgentBridgeContext(["--evidence", firstRun], env);
          foreignResult = renderAgentBridgeContext(["--evidence", foreignRun], env);
          nulResult = renderAgentBridgeContext(["--evidence", nulRun], env);
          list = renderAgentBridgeContext(["--evidence"], env);
          recovered = renderAgentBridgeContext(["--evidence", firstRun, "--offset", "4000"], env);
          foreign = renderAgentBridgeContext(["--evidence", firstRun], { ...env, AGENT_BRIDGE_CHAT_KEY: "autonomous:other" });
          stale = renderAgentBridgeContext(["--evidence", firstRun], { ...env, AGENT_BRIDGE_LOCK_ACQUISITION_ID: "stale" });
        }
        return cycleOutput(cycles === 6 ? "done" : "continue", cycles === 1 ? "x".repeat(1799) + "😀" + "x".repeat(2300) + "unique omitted tail" : cycles === 2 ? "before\u0000after" : "y".repeat(1999));
      }, db, false, true);
      await drainAutonomousGoal(db, goalId, engine);
      expect(cycles).toBe(6);
      expect(prompt).not.toContain("unique omitted tail");
      expect(prompt).toContain("--evidence");
      expect(helperPath).toMatch(/bin\/agent-bridge-context$/);
      expect(list).toContain(firstRun);
      expect(list).not.toContain(foreignRun);
      expect(foreignResult).toContain("unavailable");
      expect(nulResult).toContain("embedded NUL");
      expect(firstPage).toContain("😀");
      expect(firstPage).toContain("--offset 1800");
      expect(firstPage.length).toBeLessThanOrEqual(4000);
      expect(recovered).toContain("unique omitted tail");
      expect(foreign).toContain("unavailable");
      expect(stale).toContain("unavailable");
      expect(getAutonomousGoal(db, goalId).status).toBe("complete");
    } finally { db.close(); removeDb(dbPath); }
  });

  it.each(["goal projection", "terminal event"])("retries a rolled-back %s without executing the provider again", async (boundary) => {
    const { db, dbPath } = makeDb();
    try {
      createAutonomousGoal(db, { goalId: "settlement-retry", prompt: "Goal", constraints: [], bot: "claude", maxCycles: 2 });
      let projectionAttempts = 0;
      db.raw.function("fail_autonomous_projection_once", () => {
        if (++projectionAttempts === 1) throw new Error("injected settlement write failure");
        return 0;
      });
      db.raw.exec(boundary === "goal projection"
        ? `CREATE TRIGGER fail_autonomous_projection BEFORE UPDATE OF cycle ON autonomous_goals
          WHEN OLD.goal_id = 'settlement-retry' BEGIN SELECT fail_autonomous_projection_once(); END`
        : `CREATE TRIGGER fail_autonomous_projection BEFORE INSERT ON bridge_events
          WHEN NEW.type = 'run.completed' BEGIN SELECT fail_autonomous_projection_once(); END`);
      const provider = vi.fn().mockResolvedValue(cycleOutput("done", "verified"));
      const engine = makeEngine(provider, db);
      await expect(runNextAutonomousGoal(db, "settlement-retry", engine)).resolves.toBe(true);
      expect(projectionAttempts).toBe(2);
      expect(provider).toHaveBeenCalledTimes(1);
      expect(getAutonomousGoal(db, "settlement-retry")).toMatchObject({ status: "complete", cycle: 1 });
      expect(db.getEventReceiptByIdempotencyKey("settlement-retry:wake:0")).toMatchObject({ status: "completed" });
      expect(db.raw.prepare("SELECT status, final_text_preview FROM bridge_runs").all()).toEqual([{ status: "done", final_text_preview: "verified" }]);
      expect(db.raw.prepare("SELECT COUNT(*) AS count FROM bridge_events WHERE type = 'run.completed'").get()).toEqual({ count: 1 });
      expect(db.hasExecutionLaneLock(AUTONOMOUS_RUN_SURFACE, "autonomous:settlement-retry")).toBe(false);
    } finally {
      db.close();
      removeDb(dbPath);
    }
  });

  it("carries a consumed mechanical inspection through a failed cycle but not a declared continue", async () => {
    const { db, dbPath } = makeDb();
    try {
      createAutonomousGoal(db, { goalId: "inspection-bound", prompt: "Goal", constraints: [], bot: "claude", maxCycles: 3 });
      const engine = makeEngine(vi.fn(), db);
      const observed: boolean[] = [];
      mockSurfaceNeutral(engine, async (input: any) => {
        observed.push(input.reconciliation.used);
        if (observed.length === 1) {
          input.reconciliation.used = true;
          throw new Error("inspection attempt failed");
        }
        return cycleOutput(observed.length === 2 ? "continue" : "done", "observed current state");
      });
      await runNextAutonomousGoal(db, "inspection-bound", engine);
      const recovery = db.getEventReceiptByIdempotencyKey("inspection-bound:wake:1")!;
      expect(JSON.parse(recovery.payload_json).reconciliationUsed).toBe(true);
      await drainAutonomousGoal(db, "inspection-bound", engine);
      expect(observed).toEqual([false, true, false]);
      expect(getAutonomousGoal(db, "inspection-bound")).toMatchObject({ status: "complete", cycle: 3 });
    } finally { db.close(); removeDb(dbPath); }
  });

  it("commits the exact admitted Run lane and wake receipt before provider execution", async () => {
    const { db, dbPath } = makeDb();
    try {
      createAutonomousGoal(db, { goalId: "fenced-admission", prompt: "Goal", constraints: [], bot: "claude", maxCycles: 1 });
      const engine = makeEngine(vi.fn(), db);
      let observed: unknown;
      let expected: unknown;
      mockSurfaceNeutral(engine, async (input: any) => {
        const other = openDb(dbPath, { serviceId: "admission-reader", runId: "reader" });
        try {
          observed = other.raw.prepare(`SELECT l.admitted_run_id, l.acquisition_id, r.status, e.run_id AS receipt_run_id, e.status AS receipt_status
            FROM execution_locks l JOIN bridge_runs r ON r.chat_id = l.chat_key
            JOIN event_receipts e ON e.run_id = r.run_id
            WHERE l.surface = 'autonomous' AND r.run_id = ? AND e.event_kind = 'goal_wake'`).get(input.runId);
          expected = { admitted_run_id: input.runId, acquisition_id: input.laneHandle.acquisitionId, status: "running", receipt_run_id: input.runId, receipt_status: "run_created" };
        } finally { other.close(); }
        return cycleOutput("done", "finished");
      });
      await runNextAutonomousGoal(db, "fenced-admission", engine);
      expect(expected).toBeDefined();
      expect(observed).toEqual(expected);
      expect(db.hasExecutionLaneLock(AUTONOMOUS_RUN_SURFACE, "autonomous:fenced-admission")).toBe(false);
      expect(getAutonomousGoal(db, "fenced-admission").status).toBe("complete");
    } finally { db.close(); removeDb(dbPath); }
  });

  it("inherits the complete bounded goal context into every execution seam input", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, {
      goalId: "context",
      prompt: "Original goal",
      constraints: ["no deploy", "read-only evidence"],
      bot: "claude",
      maxCycles: 2,
    });
    const inputs: any[] = [];
    const engine = makeEngine(vi.fn(), db);
    mockSurfaceNeutral(engine, async (input: any) => {
      inputs.push(input);
      return cycleOutput(inputs.length === 1 ? "continue" : "done", `cycle-${inputs.length}`) as any;
    });

    await drainAutonomousGoal(db, "context", engine);

    expect(inputs).toHaveLength(2);
    expect(inputs.map((input) => input.prompt)).toEqual([
      expect.stringContaining("Original goal"),
      expect.stringContaining("Original goal"),
    ]);
    for (const [index, input] of inputs.entries()) {
      expect(input.prompt).toContain("no deploy");
      expect(input.prompt).toContain("read-only evidence");
      expect(input.prompt).toContain(`Current cycle: ${index + 1}`);
      expect(input.prompt).toContain(index === 0 ? "Prior evidence: none" : "cycle-1");
      expect(input.prompt).toContain(index === 0 ? "Wake reason: initial" : "Wake reason: provider requested continuation");
      expect(input.prompt).toContain("Autonomy disposition command: ");
      expect(input.prompt).toContain("continue, done, or blocked");
      expect(input.prompt).not.toContain("Return JSON only");
      expect(input.prompt).not.toContain("exactly once");
      expect(input.prompt).toContain("final valid call wins");
      expect(input.prompt).toContain("authority");
    }

    db.close();
    removeDb(dbPath);
  });

  // Issue #903 follow-up: the operator delegation/execution contract must
  // not leak into autonomous Episode cycles -- they already own their own
  // Goal/Episode/Cycle authority contract (the "Autonomy disposition
  // command:" block asserted above). This exercises the real,
  // non-mocked BridgeEngine.executeSurfaceNeutralTurn -> buildCliInvocation
  // path, not a stubbed seam.
  it("does not inject the operator delegation contract into an autonomous cycle's provider prompt", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, {
      goalId: "no-delegation-leak",
      prompt: "Bounded autonomous work",
      constraints: [],
      bot: "claude",
      maxCycles: 1,
    });
    const capturedPrompts: string[] = [];
    const runCliAsync = vi.fn();
    const engine = new BridgeEngine(
      {
        surfaceIdentity: AUTONOMOUS_RUN_SURFACE,
        kind: "autonomous",
        executionKind: "claude",
        botConfig: { command: "claude", modelPreference: ["default-model"] },
        allowedUserIds: new Set(["42"]),
        executionMode: "safe",
        pollIntervalMs: 1000,
      },
      db,
      makeMockClient(),
      {
        runCliAsync,
        runProviderInvocation: async (_kind: BotKind, invocation: any, _cwd: string, _options: any, request: any) => {
          const prompt = invocation.prompt ?? request?.prompt ?? "";
          capturedPrompts.push(prompt);
          return { text: JSON.stringify({ disposition: "done" }), sessionId: null };
        },
      },
    );

    await drainAutonomousGoal(db, "no-delegation-leak", engine);

    expect(capturedPrompts).toHaveLength(1);
    expect(capturedPrompts[0]).toContain("Bounded autonomous work");
    expect(capturedPrompts[0]).toContain("Autonomy disposition command: ");
    expect(capturedPrompts[0]).not.toContain("Agent Bridge execution contract:");

    db.close();
    removeDb(dbPath);
  });

  it.each([
    ["done", "complete"],
    ["blocked", "blocked"],
  ] as const)("treats a valid %s disposition as terminal", async (providerDisposition, expectedStatus) => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: `terminal-${providerDisposition}`, prompt: "Stop", constraints: [], bot: "claude", maxCycles: 3 });
    const runCliAsync = vi.fn().mockResolvedValue(cycleOutput(providerDisposition, providerDisposition));

    await runNextAutonomousGoal(db, `terminal-${providerDisposition}`, makeEngine(runCliAsync, db));

    expect(getAutonomousGoal(db, `terminal-${providerDisposition}`)).toMatchObject({ status: expectedStatus, cycle: 1, evidence: [providerDisposition] });
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM event_receipts WHERE source = ?").get(AUTONOMOUS_EVENT_SOURCE)).toEqual({ count: 1 });
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM event_receipts WHERE source = ? AND status = 'received'").get(AUTONOMOUS_EVENT_SOURCE)).toEqual({ count: 0 });

    db.close();
    removeDb(dbPath);
  });

  it("invokes an optional onCycleReconciled observer after each cycle reconciles, exposing only existing bounded fields (#326)", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: "observed", prompt: "Do work", constraints: [], bot: "claude", maxCycles: 3 });
    const runCliAsync = vi.fn()
      .mockResolvedValueOnce(cycleOutput("continue", "cycle one"))
      .mockResolvedValueOnce(cycleOutput("done", "cycle two done"));
    const events: any[] = [];

    await drainAutonomousGoal(db, "observed", makeEngine(runCliAsync, db), (event) => events.push(event));

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: "autonomous_cycle_reconciled", goalId: "observed", cycle: 1, goalStatus: "active", disposition: "continue", evidence: "cycle one", notify: false });
    expect(events[1]).toMatchObject({ type: "autonomous_cycle_reconciled", goalId: "observed", cycle: 2, goalStatus: "complete", disposition: "done", evidence: "cycle two done", notify: false });
    expect(typeof events[0].runId).toBe("string");
    // No raw provider stdout, transcript, hidden reasoning, or tool logs.
    expect(Object.keys(events[0]).sort()).toEqual(["cycle", "disposition", "evidence", "goalId", "goalStatus", "notify", "runId", "type"]);

    db.close();
    removeDb(dbPath);
  });

  it("observer absence does not change cycle ownership or outcome", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: "unobserved", prompt: "Do work", constraints: [], bot: "claude", maxCycles: 1 });
    const runCliAsync = vi.fn().mockResolvedValue(cycleOutput("done", "done"));

    await drainAutonomousGoal(db, "unobserved", makeEngine(runCliAsync, db));

    expect(getAutonomousGoal(db, "unobserved")).toMatchObject({ status: "complete" });
    db.close();
    removeDb(dbPath);
  });

  it("an observer that throws does not break cycle reconciliation or goal state", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: "observer-throws", prompt: "Do work", constraints: [], bot: "claude", maxCycles: 1 });
    const runCliAsync = vi.fn().mockResolvedValue(cycleOutput("done", "done"));

    await drainAutonomousGoal(db, "observer-throws", makeEngine(runCliAsync, db), () => { throw new Error("observer boom"); });

    expect(getAutonomousGoal(db, "observer-throws")).toMatchObject({ status: "complete" });
    db.close();
    removeDb(dbPath);
  });

  it("does not persist a successor after authoritative cancellation wins a provider race", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: "cancel-race", prompt: "Do not revive", constraints: [], bot: "claude", maxCycles: 3 });
    let started!: (value: unknown) => void;
    const providerFinished = new Promise<unknown>((resolve) => { started = resolve; });
    const engine = makeEngine(vi.fn(), db);
    mockSurfaceNeutral(engine, async (input: any) => {
      expect(input.executionCapacityClaim.executionId).toBe(input.runId);
      expect(db.executionCapacityCount()).toBe(1);
      expect(db.acquireExecutionCapacity(1, "competitor", "competitor")).toBeNull();
      await providerFinished;
      expect(db.executionCapacityCount()).toBe(1);
      return cycleOutput("continue", "late progress") as any;
    });

    const attempt = runNextAutonomousGoal(db, "cancel-race", engine, undefined, { maxConcurrentExecutions: 1, executionCapacityDb: db });
    while (db.raw.prepare("SELECT COUNT(*) AS count FROM bridge_runs WHERE chat_id = ?").get("autonomous:cancel-race").count !== 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const run = db.raw.prepare("SELECT run_id FROM bridge_runs WHERE chat_id = ?").get("autonomous:cancel-race") as { run_id: string };
    expect(db.updateRunCancelled(run.run_id, "operator fence")).toBe(true);
    expect(db.executionCapacityCount()).toBe(1);
    started(undefined);
    await attempt;

    expect(getAutonomousGoal(db, "cancel-race")).toMatchObject({ status: "cancelled", cycle: 1 });
    expect(getAutonomousGoal(db, "cancel-race").evidence.at(-1)).toContain("operator fence");
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM event_receipts WHERE source = ?").get(AUTONOMOUS_EVENT_SOURCE)).toEqual({ count: 1 });
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM event_receipts WHERE source = ? AND status = 'received'").get(AUTONOMOUS_EVENT_SOURCE)).toEqual({ count: 0 });

    expect(db.executionCapacityCount()).toBe(0);
    db.close();
    removeDb(dbPath);
  });

  it("cancels an idle active goal directly (no in-flight run) and cancels its pending wake, through existing cancellation ownership (#326)", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: "idle-cancel", prompt: "Stop me", constraints: [], bot: "claude", maxCycles: 3 });

    const cancelled = await cancelAutonomousGoal(db, "idle-cancel", "owner stop");

    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.evidence.at(-1)).toContain("owner stop");
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM event_receipts WHERE source = ? AND status = 'received'").get(AUTONOMOUS_EVENT_SOURCE)).toEqual({ count: 0 });

    db.close();
    removeDb(dbPath);
  });

  it("is idempotent — cancelling an already-terminal goal is a safe no-op", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: "already-done", prompt: "Finish", constraints: [], bot: "claude", maxCycles: 1 });
    await runNextAutonomousGoal(db, "already-done", makeEngine(vi.fn().mockResolvedValue(cycleOutput("done", "finished")), db));
    expect(getAutonomousGoal(db, "already-done").status).toBe("complete");

    const result = await cancelAutonomousGoal(db, "already-done", "owner stop");

    expect(result.status).toBe("complete");
    expect(result.evidence).toEqual(["finished"]);

    db.close();
    removeDb(dbPath);
  });

  it("fences an in-flight run through existing cancellation ownership so late provider completion never becomes authoritative", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: "inflight-cancel", prompt: "Keep going", constraints: [], bot: "claude", maxCycles: 3 });
    let started!: (value: unknown) => void;
    const providerFinished = new Promise<unknown>((resolve) => { started = resolve; });
    const engine = makeEngine(vi.fn(), db);
    mockSurfaceNeutral(engine, async () => {
      await providerFinished;
      return cycleOutput("continue", "late progress") as any;
    });

    const attempt = runNextAutonomousGoal(db, "inflight-cancel", engine);
    while (db.raw.prepare("SELECT COUNT(*) AS count FROM bridge_runs WHERE chat_id = ?").get("autonomous:inflight-cancel").count !== 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    const cancelled = await cancelAutonomousGoal(db, "inflight-cancel", "emergency stop", { killRunOwnedDescendants: async () => {} });
    // Cancellation of an in-flight run defers finalization to the existing
    // reconcile() cancellation-race path — Platform must not overwrite goal
    // state directly while a provider call is still outstanding.
    expect(cancelled.status).toBe("active");

    started(undefined);
    await attempt;

    expect(getAutonomousGoal(db, "inflight-cancel").status).toBe("cancelled");
    expect(getAutonomousGoal(db, "inflight-cancel").evidence.at(-1)).toContain("emergency stop");

    db.close();
    removeDb(dbPath);
  });

  it("kills the run's actual OS-owned processes via the cross-process AGENT_BRIDGE_RUN_ID primitive, not the process-local abort map (#439 review)", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: "cross-process-cancel", prompt: "Keep going", constraints: [], bot: "claude", maxCycles: 3 });
    let started!: (value: unknown) => void;
    const providerFinished = new Promise<unknown>((resolve) => { started = resolve; });
    const engine = makeEngine(vi.fn(), db);
    mockSurfaceNeutral(engine, async () => {
      await providerFinished;
      return cycleOutput("continue", "late") as any;
    });
    const attempt = runNextAutonomousGoal(db, "cross-process-cancel", engine);
    while (db.raw.prepare("SELECT COUNT(*) AS count FROM bridge_runs WHERE chat_id = ?").get("autonomous:cross-process-cancel").count !== 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const run = db.raw.prepare("SELECT run_id FROM bridge_runs WHERE chat_id = ?").get("autonomous:cross-process-cancel") as { run_id: string };
    const killCalls: string[] = [];

    await cancelAutonomousGoal(db, "cross-process-cancel", "emergency stop", {
      killRunOwnedDescendants: async (runId) => { killCalls.push(runId); },
    });

    expect(killCalls).toEqual([run.run_id]);

    started(undefined);
    await attempt;
    db.close();
    removeDb(dbPath);
  });

  it("exposes cancel through the operator seam", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: "operator-cancel", prompt: "Stop via operator", constraints: [], bot: "claude", maxCycles: 3 });

    const result = await runAutonomousGoalOperator(db, ["cancel", "operator-cancel", "owner", "requested", "stop"]);

    expect(result.status).toBe("cancelled");
    expect(result.evidence.at(-1)).toContain("owner requested stop");

    db.close();
    removeDb(dbPath);
  });

  it("forwards onCycleReconciled through runAutonomousGoalOperator's run operation (#326)", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: "operator-observed", prompt: "Do work", constraints: [], bot: "claude", maxCycles: 1 });
    const runCliAsync = vi.fn().mockResolvedValue(cycleOutput("done", "done via operator"));
    const events: any[] = [];

    await runAutonomousGoalOperator(db, ["run", "operator-observed"], makeEngine(runCliAsync, db), (event) => events.push(event));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ goalId: "operator-observed", evidence: "done via operator" });

    db.close();
    removeDb(dbPath);
  });

  it("forwards onCycleReconciled through the standalone operator seam (#326)", async () => {
    const dbPath = join(tmpdir(), `autonomous-goal-standalone-observed-${Date.now()}-${Math.random()}.sqlite`);
    openDb(dbPath, { serviceId: "test-standalone-observed-seed", runId: `seed-${Math.random()}` }).close();
    const events: any[] = [];
    const engineFactory = (db: any) => {
      const engine = makeEngine(vi.fn(), db);
      mockSurfaceNeutral(engine, async () => cycleOutput("done", "standalone observed") as any);
      return engine;
    };

    await runAutonomousGoalOperatorStandalone(dbPath, ["create", "standalone-observed", "Do work", "--max-cycles", "1"], { engineFactory });
    await runAutonomousGoalOperatorStandalone(dbPath, ["run", "standalone-observed"], { engineFactory, onCycleReconciled: (event) => events.push(event) });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ goalId: "standalone-observed", evidence: "standalone observed" });

    removeDb(dbPath);
  });

  it("lets two real concurrent attempts race and only one owns a Run and reaches the provider", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: "concurrent", prompt: "One run", constraints: [], bot: "claude", maxCycles: 1 });
    const runCliAsync = vi.fn().mockResolvedValue(cycleOutput("done", "done"));

    const results = await Promise.allSettled([
      runNextAutonomousGoal(db, "concurrent", makeEngine(runCliAsync, db)),
      runNextAutonomousGoal(db, "concurrent", makeEngine(runCliAsync, db)),
    ]);

    expect(results).toHaveLength(2);
    expect(results.some((result) => result.status === "fulfilled")).toBe(true);
    expect(runCliAsync).toHaveBeenCalledTimes(1);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM bridge_runs WHERE chat_id = ?").get("autonomous:concurrent")).toEqual({ count: 1 });

    db.close();
    removeDb(dbPath);
  });

  it("mechanically invokes only BridgeEngine.executeSurfaceNeutralTurn", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: "seam", prompt: "Use the seam", constraints: [], bot: "claude", maxCycles: 1 });
    const directCli = vi.fn().mockRejectedValue(new Error("direct provider invocation is forbidden"));
    const engine = makeEngine(directCli, db);
    const surfaceNeutral = mockSurfaceNeutral(engine, async () => cycleOutput("done", "seam reached") as any);

    await runNextAutonomousGoal(db, "seam", engine);

    expect(surfaceNeutral).toHaveBeenCalledTimes(1);
    expect(directCli).not.toHaveBeenCalled();

    db.close();
    removeDb(dbPath);
  });

  it("provides a controlled create, drain, and status operator surface", async () => {
    const { db, dbPath } = makeDb();
    const runCliAsync = vi.fn().mockResolvedValue(cycleOutput("done", "operator done"));
    const engine = makeEngine(runCliAsync, db);

    expect(await runAutonomousGoalOperator(db, ["create", "operator-goal", "Operator goal", "--max-cycles", "1"])).toMatchObject({ goalId: "operator-goal", status: "active" });
    expect(await runAutonomousGoalOperator(db, ["run", "operator-goal"], engine)).toMatchObject({ goalId: "operator-goal", status: "complete" });
    expect(await runAutonomousGoalOperator(db, ["status", "operator-goal"])).toMatchObject({ goalId: "operator-goal", status: "complete" });

    db.close();
    removeDb(dbPath);
  });

  it("defaults to operator-approved constraints and the claude bot when --constraints/--bot are not given (backward compatible)", async () => {
    const { db, dbPath } = makeDb();
    const goal = await runAutonomousGoalOperator(db, ["create", "default-goal", "Default goal", "--max-cycles", "1"]);
    expect(goal).toMatchObject({ goalId: "default-goal", bot: "claude", constraints: ["operator-approved goal authority"] });
    db.close();
    removeDb(dbPath);
  });

  it("accepts explicit --constraints (pipe-delimited) and --bot so a caller can create a goal under its own durable constraints and provider", async () => {
    const { db, dbPath } = makeDb();
    const goal = await runAutonomousGoalOperator(db, [
      "create", "company-goal", "Determine the highest-value obstacle and make progress",
      "--constraints", "preserve production reliability|no new external trust without owner authorisation",
      "--bot", "codex",
      "--max-cycles", "2",
    ]);
    expect(goal).toMatchObject({
      goalId: "company-goal",
      prompt: "Determine the highest-value obstacle and make progress",
      bot: "codex",
      maxCycles: 2,
      constraints: ["preserve production reliability", "no new external trust without owner authorisation"],
    });
    db.close();
    removeDb(dbPath);
  });

  it("carries the operator-created prompt and durable constraints through to the existing executeSurfaceNeutralTurn owner", async () => {
    const { db, dbPath } = makeDb();
    await runAutonomousGoalOperator(db, [
      "create", "company-goal-run", "Grow the beta activation outcome",
      "--constraints", "preserve production reliability|no new external trust without owner authorisation",
      "--bot", "codex",
      "--max-cycles", "1",
    ]);
    const inputs: any[] = [];
    const engine = makeEngine(vi.fn(), db);
    mockSurfaceNeutral(engine, async (input: any) => {
      inputs.push(input);
      return cycleOutput("done", "done") as any;
    });

    const result = await runAutonomousGoalOperator(db, ["run", "company-goal-run"], engine);

    expect(result).toMatchObject({ goalId: "company-goal-run", status: "complete", bot: "codex" });
    expect(inputs).toHaveLength(1);
    expect(inputs[0].prompt).toContain("Grow the beta activation outcome");
    expect(inputs[0].prompt).toContain("preserve production reliability");
    expect(inputs[0].prompt).toContain("no new external trust without owner authorisation");
    db.close();
    removeDb(dbPath);
  });

  it("persists one goal and drives three real surface-neutral Runs from the original instruction", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, {
      goalId: "release-readiness",
      prompt: "Improve release readiness",
      constraints: ["stay inside the repository"],
      bot: "claude",
      maxCycles: 3,
    });
    db.close();

    const reopened = openDb(dbPath, { serviceId: "test-autonomous", runId: "process-restarted" });
    const runCliAsync = vi.fn()
      .mockResolvedValueOnce(cycleOutput("continue", "cycle one"))
      .mockResolvedValueOnce(cycleOutput("continue", "cycle two"))
      .mockResolvedValueOnce(cycleOutput("done", "release ready"));

    await drainAutonomousGoal(reopened, "release-readiness", makeEngine(runCliAsync, reopened));

    expect(runCliAsync).toHaveBeenCalledTimes(3);
    expect(getAutonomousGoal(reopened, "release-readiness")).toMatchObject({
      status: "complete",
      cycle: 3,
      evidence: ["cycle one", "cycle two", "release ready"],
      bot: "claude",
      maxCycles: 3,
    });
    expect(reopened.raw.prepare("SELECT COUNT(*) AS count FROM event_receipts WHERE source = ?").get(AUTONOMOUS_EVENT_SOURCE)).toEqual({ count: 3 });
    expect(reopened.raw.prepare("SELECT COUNT(*) AS count FROM bridge_runs WHERE chat_id = ?").get("autonomous:release-readiness")).toEqual({ count: 3 });
    expect(reopened.raw.prepare("SELECT DISTINCT status FROM bridge_runs WHERE chat_id = ?").all("autonomous:release-readiness")).toEqual([{ status: "done" }]);

    reopened.close();
    removeDb(dbPath);
  });

  it("deduplicates the same durable wake and creates at most one owning Run", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, {
      goalId: "dedupe",
      prompt: "Make progress",
      constraints: [],
      bot: "claude",
      maxCycles: 1,
    });
    const store = new SqliteAutonomousGoalStore(db);
    expect(store.scheduleWake("dedupe", { key: "dedupe:wake:0", reason: "duplicate" })).toBe(false);

    const runCliAsync = vi.fn().mockResolvedValue(cycleOutput("done", "done"));
    await runNextAutonomousGoal(db, "dedupe", makeEngine(runCliAsync, db));
    await runNextAutonomousGoal(db, "dedupe", makeEngine(runCliAsync, db));

    expect(runCliAsync).toHaveBeenCalledTimes(1);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM event_receipts WHERE source = ?").get(AUTONOMOUS_EVENT_SOURCE)).toEqual({ count: 1 });
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM bridge_runs WHERE chat_id = ?").get("autonomous:dedupe")).toEqual({ count: 1 });

    db.close();
    removeDb(dbPath);
  });

  it("survives restart after successor persistence without duplicating the first Run", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, {
      goalId: "restart",
      prompt: "Finish in two cycles",
      constraints: [],
      bot: "claude",
      maxCycles: 2,
    });
    const firstCli = vi.fn().mockResolvedValue(cycleOutput("continue", "first"));
    await runNextAutonomousGoal(db, "restart", makeEngine(firstCli, db));
    expect(getAutonomousGoal(db, "restart").cycle).toBe(1);
    db.close();

    const reopened = openDb(dbPath, { serviceId: "test-autonomous", runId: "process-after-successor" });
    const secondCli = vi.fn().mockResolvedValue(cycleOutput("done", "second"));
    await drainAutonomousGoal(reopened, "restart", makeEngine(secondCli, reopened));

    expect(firstCli).toHaveBeenCalledTimes(1);
    expect(secondCli).toHaveBeenCalledTimes(1);
    expect(getAutonomousGoal(reopened, "restart")).toMatchObject({ status: "complete", cycle: 2, evidence: ["first", "second"] });
    expect(reopened.raw.prepare("SELECT COUNT(*) AS count FROM bridge_runs WHERE chat_id = ?").get("autonomous:restart")).toEqual({ count: 2 });

    reopened.close();
    removeDb(dbPath);
  });

  it("keeps the exact host claim across native provider attempts", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: "attempt-capacity", prompt: "Goal", constraints: [], bot: "claude", maxCycles: 1 });
    const claims: any[] = [];
    const provider = vi.fn(async () => {
      const rows = db.raw.prepare("SELECT claim_id, execution_id FROM execution_capacity_claims").all();
      expect(rows).toHaveLength(1);
      expect(db.acquireExecutionCapacity(1, "competitor", "competitor")).toBeNull();
      claims.push(rows[0]);
      if (claims.length === 1) throw attachProviderFailureEvidence(new Error("Selected model is at capacity. Please try a different model."), { promptSubmitted: false });
      return cycleOutput("done", "verified");
    });
    try {
      await runNextAutonomousGoal(db, "attempt-capacity", makeEngine(provider, db, true), undefined,
        { maxConcurrentExecutions: 1, executionCapacityDb: db });
      expect(claims).toHaveLength(2);
      expect(claims[1]).toEqual(claims[0]);
      expect(getAutonomousGoal(db, "attempt-capacity").status).toBe("complete");
      expect(db.executionCapacityCount()).toBe(0);
    } finally { db.close(); removeDb(dbPath); }
  });

  it("does not replay an unknown provider attempt after restart, and resumes the original goal in a fresh cycle", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, {
      goalId: "claimed-crash",
      prompt: "Do not replay an unknown provider attempt",
      constraints: [],
      bot: "claude",
      maxCycles: 3,
    });
    const wake = db.raw.prepare("SELECT id FROM event_receipts WHERE source = ?").get(AUTONOMOUS_EVENT_SOURCE) as { id: number };
    const runId = "crashed-autonomous-run";
    db.insertRun(runId, { surfaceIdentity: AUTONOMOUS_RUN_SURFACE, chatKey: "autonomous:claimed-crash" }, "claude");
    db.linkEventReceiptRun(wake.id, runId);
    db.close();

    const reopened = openDb(dbPath, { serviceId: "test-autonomous", runId: "process-after-claim-crash" });
    const provider = vi.fn();
    await runNextAutonomousGoal(reopened, "claimed-crash", makeEngine(provider, reopened));

    expect(provider).not.toHaveBeenCalled();
    expect(getAutonomousGoal(reopened, "claimed-crash")).toMatchObject({ status: "active", cycle: 1 });
    expect(reopened.raw.prepare("SELECT status FROM event_receipts WHERE id = ?").get(wake.id)).toEqual({ status: "failed" });
    expect(reopened.raw.prepare("SELECT status FROM bridge_runs WHERE run_id = ?").get(runId)).toEqual({ status: "failed" });

    const claims: unknown[] = [];
    const recovered = makeEngine(vi.fn(async () => {
      const rows = reopened.raw.prepare("SELECT claim_id, execution_id FROM execution_capacity_claims").all() as any[];
      expect(rows).toHaveLength(1);
      expect(rows[0].execution_id).not.toBe(runId);
      expect(reopened.raw.prepare("SELECT status FROM bridge_runs WHERE run_id = ?").get(rows[0].execution_id)).toEqual({ status: "running" });
      expect(reopened.acquireExecutionCapacity(1, "competitor", "competitor")).toBeNull();
      claims.push(rows[0]);
      return cycleOutput("done", "fresh recovery completed");
    }), reopened, true);
    await runNextAutonomousGoal(reopened, "claimed-crash", recovered, undefined, { maxConcurrentExecutions: 1, executionCapacityDb: reopened });
    expect(getAutonomousGoal(reopened, "claimed-crash")).toMatchObject({ status: "complete", cycle: 2 });

    expect(claims).toHaveLength(1);
    expect(reopened.executionCapacityCount()).toBe(0);
    reopened.close();
    removeDb(dbPath);
  });

  it("detects an active goal with no pending or recoverable wake instead of spinning", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, { goalId: "missing-wake", prompt: "Missing wake", constraints: [], bot: "claude", maxCycles: 2 });
    db.raw.prepare("DELETE FROM event_receipts WHERE source = ?").run(AUTONOMOUS_EVENT_SOURCE);

    await expect(drainAutonomousGoal(db, "missing-wake", makeEngine(vi.fn(), db))).rejects.toThrow(/no pending or recoverable autonomous wake/i);

    db.close();
    removeDb(dbPath);
  });

  it("fences concurrent execution of the same goal on one dedicated lane", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, {
      goalId: "fenced",
      prompt: "Do one thing",
      constraints: [],
      bot: "claude",
      maxCycles: 1,
    });
    const held = db.acquireLock(AUTONOMOUS_RUN_SURFACE, "autonomous:fenced");
    expect(held).not.toBeNull();
    const runCliAsync = vi.fn().mockResolvedValue(cycleOutput("done", "done"));

    await expect(runNextAutonomousGoal(db, "fenced", makeEngine(runCliAsync, db))).rejects.toBeInstanceOf(AutonomousGoalLaneUnavailableError);
    expect(runCliAsync).not.toHaveBeenCalled();

    db.unlock(held!);
    await runNextAutonomousGoal(db, "fenced", makeEngine(runCliAsync, db));
    expect(runCliAsync).toHaveBeenCalledTimes(1);
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM bridge_runs WHERE chat_id = ?").get("autonomous:fenced")).toEqual({ count: 1 });

    db.close();
    removeDb(dbPath);
  });

  it("fails a successful provider response with no disposition closed and wakes one fresh recovery cycle", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, {
      goalId: "malformed",
      prompt: "Do one thing",
      constraints: [],
      bot: "claude",
      maxCycles: 3,
    });
    const runCliAsync = vi.fn().mockResolvedValue({ text: claudeOutput("ordinary response without a disposition") });

    await runNextAutonomousGoal(db, "malformed", makeEngine(runCliAsync, db));

    expect(getAutonomousGoal(db, "malformed")).toMatchObject({ status: "active", cycle: 1 });
    expect(db.raw.prepare("SELECT status FROM event_receipts WHERE source = ? ORDER BY id").all(AUTONOMOUS_EVENT_SOURCE)).toEqual([{ status: "failed" }, { status: "received" }]);
    expect(db.raw.prepare("SELECT status FROM bridge_runs WHERE chat_id = ?").get("autonomous:malformed")).toEqual({ status: "failed" });

    db.close();
    removeDb(dbPath);
  });

  it("stops mechanically at the persisted cycle budget", async () => {
    const { db, dbPath } = makeDb();
    createAutonomousGoal(db, {
      goalId: "budget",
      prompt: "Keep working",
      constraints: [],
      bot: "claude",
      maxCycles: 2,
    });
    const runCliAsync = vi.fn().mockResolvedValue(cycleOutput("continue", "still working"));

    await drainAutonomousGoal(db, "budget", makeEngine(runCliAsync, db));

    expect(runCliAsync).toHaveBeenCalledTimes(2);
    expect(getAutonomousGoal(db, "budget")).toMatchObject({ status: "budget_exhausted", cycle: 2 });
    expect(db.raw.prepare("SELECT COUNT(*) AS count FROM event_receipts WHERE source = ?").get(AUTONOMOUS_EVENT_SOURCE)).toEqual({ count: 2 });

    db.close();
    removeDb(dbPath);
  });
});

describe("runAutonomousGoalOperatorStandalone", () => {
  it("retains the standalone wake and cycle budget while the shared host slot is occupied", async () => {
    const { db, dbPath } = makeDb();
    const held = db.acquireExecutionCapacity(1, "other-surface", "other-acquisition")!;
    const observations: Array<{ runId: string; claim: unknown; count: number }> = [];
    vi.stubEnv("AGENT_BRIDGE_MAX_CONCURRENT_EXECUTIONS", "1");
    vi.stubEnv("AGENT_BRIDGE_EXECUTION_COORDINATION_DB_PATH", dbPath);
    vi.useFakeTimers();
    try {
      createAutonomousGoal(db, { goalId: "standalone-capacity", prompt: "Goal", constraints: [], bot: "claude", maxCycles: 1 });
      const engineFactory = (runtimeDb: ReturnType<typeof openDb>) => {
        const engine = makeEngine(vi.fn(), runtimeDb);
        mockSurfaceNeutral(engine, async (input: any) => {
          observations.push({ runId: input.runId, claim: input.executionCapacityClaim, count: db.executionCapacityCount() });
          return cycleOutput("done", "verified");
        });
        return engine;
      };
      const run = runAutonomousGoalOperatorStandalone(dbPath, ["run", "standalone-capacity"], { engineFactory });
      const before = { calls: observations.length, cycle: getAutonomousGoal(db, "standalone-capacity").cycle,
        runs: db.raw.prepare("SELECT COUNT(*) AS n FROM bridge_runs").get(),
        wake: db.getEventReceiptByIdempotencyKey("standalone-capacity:wake:0")?.status };
      db.releaseExecutionCapacity(held);
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await run;
      expect(before).toEqual({ calls: 0, cycle: 0, runs: { n: 0 }, wake: "received" });
      expect(result).toMatchObject({ status: "complete", cycle: 1 });
      expect(observations).toHaveLength(1);
      expect(observations[0]).toMatchObject({ claim: { executionId: observations[0].runId }, count: 1 });
      expect(db.executionCapacityCount()).toBe(0);
    } finally {
      db.releaseExecutionCapacity(held);
      vi.useRealTimers();
      vi.unstubAllEnvs();
      db.close();
      removeDb(dbPath);
    }
  });

  it("is a genuinely runnable single-call seam: opens its own db, creates under custom constraints/bot, and drains via a real (injectable) engine", async () => {
    const dbPath = join(tmpdir(), `autonomous-goal-standalone-${Date.now()}-${Math.random()}.sqlite`);
    // runAutonomousGoalOperatorStandalone uses openProductionDb, which fails
    // closed on a missing file rather than silently creating one — the
    // database must already exist (as it would on a real running bridge).
    openDb(dbPath, { serviceId: "test-autonomous-standalone-seed", runId: `seed-${Math.random()}` }).close();
    const inputs: any[] = [];
    const factoryBotArgs: string[] = [];
    const engineFactory = (db: any, bot: string) => {
      factoryBotArgs.push(bot);
      const engine = makeEngine(vi.fn(), db);
      mockSurfaceNeutral(engine, async (input: any) => {
        inputs.push(input);
        return cycleOutput("done", "done") as any;
      });
      return engine;
    };

    const created = await runAutonomousGoalOperatorStandalone(dbPath, [
      "create", "standalone-goal", "Do the standalone thing",
      "--constraints", "preserve production reliability",
      "--bot", "codex",
      "--max-cycles", "1",
    ], { engineFactory });
    expect(created).toMatchObject({ goalId: "standalone-goal", bot: "codex", status: "active" });

    const drained = await runAutonomousGoalOperatorStandalone(dbPath, ["run", "standalone-goal"], { engineFactory });
    expect(drained).toMatchObject({ goalId: "standalone-goal", status: "complete" });
    expect(inputs).toHaveLength(1);
    expect(inputs[0].prompt).toContain("Do the standalone thing");
    expect(inputs[0].prompt).toContain("preserve production reliability");
    // The durable goal's stored bot ("codex") must reach engine
    // construction, not just goal metadata.
    expect(factoryBotArgs).toEqual(["codex"]);

    const status = await runAutonomousGoalOperatorStandalone(dbPath, ["status", "standalone-goal"], { engineFactory });
    expect(status).toMatchObject({ goalId: "standalone-goal", status: "complete" });
    // "create" and "status" don't drain anything, so they must not
    // construct an engine at all.
    expect(factoryBotArgs).toEqual(["codex"]);

    removeDb(dbPath);
  });

  it("resolves the real (non-injected) standalone engine's provider from the durable goal's bot, not a hard-coded Claude default", () => {
    const overrideKeys = ["CODEX_ACP_COMMAND", "CLAUDE_ACP_COMMAND", "AGY_ACP_COMMAND", "ANTIGRAVITY_ACP_COMMAND"] as const;
    const previous = Object.fromEntries(overrideKeys.map((key) => [key, process.env[key]]));
    for (const key of overrideKeys) delete process.env[key];
    try {
      expect(standaloneBotConfig("codex").executionKind).toBe("codex");
      expect(standaloneBotConfig("codex").botConfig.command).toContain("node_modules/.bin/codex-acp");
      expect(standaloneBotConfig("claude").executionKind).toBe("claude");
      expect(standaloneBotConfig("claude").botConfig.command).toContain("node_modules/.bin/claude-agent-acp");
      expect(standaloneBotConfig("antigravity").executionKind).toBe("antigravity");
      expect(standaloneBotConfig("antigravity").botConfig.command).toBe("/usr/local/bin/agy");
    } finally {
      for (const key of overrideKeys) {
        if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key] as string;
      }
    }
  });

  it("honors the same per-bot command env overrides the interactive bridge already uses", () => {
    const previous = process.env.CODEX_ACP_COMMAND;
    process.env.CODEX_ACP_COMMAND = "/opt/custom/codex-acp";
    try {
      expect(standaloneBotConfig("codex").botConfig.command).toBe("/opt/custom/codex-acp");
    } finally {
      if (previous === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previous;
    }
  });

  it("resolves executionMode the same way the interactive bridge does (per-bot override, then global, then safe default) rather than hard-coding safe", () => {
    const keys = ["CODEX_EXECUTION_MODE", "CLAUDE_EXECUTION_MODE", "BRIDGE_EXECUTION_MODE"] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    try {
      // Default: safe.
      expect(standaloneBotConfig("claude").executionMode).toBe("safe");

      // Global override applies to every bot.
      process.env.BRIDGE_EXECUTION_MODE = "trusted";
      expect(standaloneBotConfig("claude").executionMode).toBe("trusted");
      expect(standaloneBotConfig("codex").executionMode).toBe("trusted");

      // Per-bot override wins over the global one.
      process.env.CODEX_EXECUTION_MODE = "safe";
      expect(standaloneBotConfig("codex").executionMode).toBe("safe");
      expect(standaloneBotConfig("claude").executionMode).toBe("trusted");
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key] as string;
      }
    }
  });

  it("rejects a bot with no launchable provider command rather than silently defaulting to Claude", () => {
    expect(() => standaloneBotConfig("kimchi" as any)).toThrow(/kimchi/i);
  });

  it("loads the configured Soul exactly as the interactive bridge does — same functions, same env vars (#326)", () => {
    const dir = mkdtempSync(join(tmpdir(), "standalone-soul-"));
    const soulPath = join(dir, "company-soul.md");
    writeFileSync(soulPath, [
      "# SOUL.md — Company Agent",
      "",
      "## Identity",
      "",
      "Do smart things.",
      "",
      "## Values",
      "",
      "Outcome over activity.",
      "",
      "## Boundaries",
      "",
      "Initiative is not new authority.",
    ].join("\n"));
    try {
      const context = standaloneSoulContext({ AGENT_BRIDGE_SOUL_PATH: soulPath, AGENT_BRIDGE_SOUL_MODE: "summary" } as any);
      expect(context).toContain("Do smart things.");
      expect(context).toContain("Outcome over activity.");
      expect(context).toContain("Initiative is not new authority.");
      expect(context).not.toContain("[truncated]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null when the configured Soul path does not exist, matching loadSoulContext's own fail-open behavior", () => {
    expect(standaloneSoulContext({ AGENT_BRIDGE_SOUL_PATH: "/nonexistent/company-soul.md" } as any)).toBeNull();
  });

  it("passes the resolved Soul context into the real (non-injected) standalone engine construction", () => {
    const dir = mkdtempSync(join(tmpdir(), "standalone-soul-engine-"));
    const soulPath = join(dir, "company-soul.md");
    writeFileSync(soulPath, ["# SOUL.md", "", "## Identity", "", "Do smart things."].join("\n"));
    const dbPath = join(dir, "standalone-soul.sqlite");
    const db = openDb(dbPath, { serviceId: "test-standalone-soul-seed", runId: `seed-${Math.random()}` });
    const previous = { AGENT_BRIDGE_SOUL_PATH: process.env.AGENT_BRIDGE_SOUL_PATH, AGENT_BRIDGE_SOUL_MODE: process.env.AGENT_BRIDGE_SOUL_MODE };
    process.env.AGENT_BRIDGE_SOUL_PATH = soulPath;
    process.env.AGENT_BRIDGE_SOUL_MODE = "summary";
    try {
      const engine = buildStandaloneEngine(db, "claude");
      expect((engine as any).opts.soulContext).toContain("Do smart things.");
      expect((engine as any).opts.fullConfig.dbPath).toBe(dbPath);
    } finally {
      if (previous.AGENT_BRIDGE_SOUL_PATH === undefined) delete process.env.AGENT_BRIDGE_SOUL_PATH; else process.env.AGENT_BRIDGE_SOUL_PATH = previous.AGENT_BRIDGE_SOUL_PATH;
      if (previous.AGENT_BRIDGE_SOUL_MODE === undefined) delete process.env.AGENT_BRIDGE_SOUL_MODE; else process.env.AGENT_BRIDGE_SOUL_MODE = previous.AGENT_BRIDGE_SOUL_MODE;
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
