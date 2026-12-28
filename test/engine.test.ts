import { attachProviderFailureEvidence } from "../src/providers/failureEvidence.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rmSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { existsSync } from "node:fs";
import Database from "better-sqlite3";
import { openDb } from "../src/db.js";
import type { BridgeConfig, RouteableBotKind, TelegramMessage } from "../src/types.js";
import { type as eventType } from "../src/events/types.js";
import { markHandoffRequired, isHandoffRequired } from "../src/handoffState.js";
import { requestAgentBridgeOutcome } from "../src/runOutcome.js";
import { acpEngineExec } from "./support/acpEngineExec.js";
import { BridgeEngine } from "../src/engine.js";
import { runCli, shutdownCliProcessesAndWait } from "../src/cli.js";

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Grok is ACP-transport now -- its session state routes through
 * db.putAcpSessionBinding/getAcpSessionBinding, not the classic
 * db.setSession/getSession(chatKey, kind) native-CLI session pointer.
 */
function setGrokSession(database: ReturnType<typeof openDb>, chatKey: string, sessionId: string | null): void {
  if (sessionId === null) {
    database.clearAcpSessionBinding({ surfaceIdentity: "test", chatKey }, "grok");
    return;
  }
  database.putAcpSessionBinding({ surfaceIdentity: "test", conversationId: chatKey, providerId: "grok", acpSessionId: sessionId, runId: null });
}

function getGrokSession(database: ReturnType<typeof openDb>, chatKey: string): string | null {
  return database.getAcpSessionBinding({ surfaceIdentity: "test", chatKey }, "grok")?.acpSessionId ?? null;
}

function makeMessage(text: string, userId = 42, chatId = 100): TelegramMessage {
  return {
    message_id: Math.floor(Math.random() * 10000),
    chat: { id: chatId, type: "private" },
    from: { id: userId, first_name: "Test" },
    text,
  };
}

function makePrivateTopicMessage(text: string, threadId: number, userId = 42, chatId = 100): TelegramMessage {
  return {
    ...makeMessage(text, userId, chatId),
    message_thread_id: threadId,
  };
}

function makeMockClient() {
  return {
    capabilities: {
      maxMessageLength: 4096,
      editMessages: true,
      deleteMessages: true,
      previewStreaming: true,
      threads: true,
      attachments: true,
      typing: true,
      polling: true,
      remoteFileDownload: true,
      richMessages: true,
      passiveSurroundingContext: false,
      formatting: "telegram-html",
    },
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

function agyStreamJsonResult(responseText: string, sessionId = "11111111-1111-4111-8111-111111111111"): string {
  return JSON.stringify({ event: "result", result: { conversation_id: sessionId, status: "SUCCESS", response: responseText } });
}

function cursorResult(text: string, sessionId = "cursor-session"): string {
  return [
    JSON.stringify({ type: "text", data: text }),
    JSON.stringify({ type: "end", sessionId, stopReason: "end_turn" }),
  ].join("\n") + "\n";
}

function makeFullConfig(dbPath: string): BridgeConfig {
  return {
    allowedUserIds: new Set(["42"]),
    serviceEnvFile: null,
    serviceKind: null,
    pollIntervalMs: 1000, workingDir: process.cwd(),
    executionMode: "safe",
    dbPath,
    bots: {
      codex: { token: undefined, command: "codex", modelPreference: [] },
      claude: { token: undefined, command: "cursor", modelPreference: [] },
      antigravity: { token: undefined, command: "agy", modelPreference: [] },
      grok: { token: undefined, command: "grok", modelPreference: [] },
    },
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("BridgeEngine", () => {
  let dbPath: string;
  let db: ReturnType<typeof openDb>;

  beforeEach(() => {
    dbPath = join(tmpdir(), `engine-test-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
    db = openDb(dbPath);
  });

  afterEach(() => {
    delete process.env.BRIDGE_ADVISOR_ENABLED;
    delete process.env.BRIDGE_ADVISOR_CHAIN;
    db.close();
    try { rmSync(dbPath); } catch {}
  });

  it("requires an explicit runtime surface identity", async () => {
    const { BridgeEngine } = await import("../src/engine.js");
    expect(() => new BridgeEngine({
      kind: "grok",
      botConfig: { command: "grok", modelPreference: [] },
      allowedUserIds: new Set(["42"]),
      executionMode: "safe",
      pollIntervalMs: 1000, workingDir: process.cwd(),
    } as any, db, makeMockClient(), {})).toThrow("BridgeEngine surfaceIdentity is required");
  });

  describe("execution contract at the provider boundary", () => {
    async function exerciseContract(turns: Array<{
      session?: string; resultSession?: string; workstream?: string; used?: number;
      ambiguousRunBefore?: boolean; unobservedCompletionBefore?: boolean; rejectResume?: boolean;
      compactSetting?: string; delegated?: boolean; omitOutcome?: boolean; nativeSeed?: boolean; cancelled?: boolean;
    }>, withHelpers = false, provider: RouteableBotKind = "grok"): Promise<string[]> {
      const captured: string[] = [];
      let observation = turns[0];
      let rejectResume = false;
      const runProviderInvocation = vi.fn(async (_bot, _invocation, _cwd, options, request) => {
        captured.push(request.prompt);
        if (rejectResume) {
          rejectResume = false;
          throw attachProviderFailureEvidence(new Error("CLI exited with code 1: No conversation found with session ID: native-pilot"), { promptSubmitted: false });
        }
        if (observation.cancelled) return { text: "", sessionId: observation.resultSession ?? observation.session ?? "native-pilot", stopReason: "cancelled" };
        if (withHelpers && !observation.omitOutcome) requestAgentBridgeOutcome(["complete", "--evidence", "verified"], options.contextEnv);
        return {
          text: "done",
          sessionId: observation.resultSession ?? observation.session ?? "native-pilot",
          telemetry: { provider, contextEndTokens: observation.used, ...(observation.nativeSeed ? { executionContractReusable: false } : {}) },
        };
      });
      const buildEngine = () => new BridgeEngine({
        surfaceIdentity: "acp:outward", kind: provider, botConfig: { command: provider, modelPreference: [] },
        allowedUserIds: new Set(["42"]), executionMode: "safe", pollIntervalMs: 1000,
        workingDir: process.cwd(),
        ...(withHelpers ? { fullConfig: makeFullConfig(dbPath), outwardRoutineWorkstreamId: "pilot" } : {}),
      }, db, makeMockClient(), { runProviderInvocation });
      const { EventStore } = await import("../src/events/store.js");
      if (provider === "custom-acp") vi.stubEnv("CUSTOM_ACP_COMMAND", "/bin/true");
      try {
        for (const [index, turn] of turns.entries()) {
          vi.stubEnv("AGENT_BRIDGE_EXECUTION_CONTRACT_COMPACT", turn.compactSetting);
          observation = turn;
          rejectResume = turn.rejectResume === true;
          const ordinaryWorkstreamId = turn.workstream ?? "pilot";
          const chatKey = "conversation-" + ordinaryWorkstreamId;
          const lane = db.acquireLock("acp:outward", chatKey)!;
          try {
            const runId = "fixture-run-" + index;
            if (turn.ambiguousRunBefore) {
              db.insertRun(runId + "-unknown", { surfaceIdentity: "acp:outward", chatKey }, provider);
              db.updateRunFailed(runId + "-unknown", "provider did not confirm its native session");
            }
            if (turn.unobservedCompletionBefore) {
              db.insertRun(runId + "-done", { surfaceIdentity: "acp:outward", chatKey }, provider);
              db.updateRunCompleted(runId + "-done", "provider finished", turn.session!);
            }
            const eventContext = { runId, bot: provider, chatId: ordinaryWorkstreamId, chatKey };
            const events = new EventStore(db, { surfaceIdentity: "acp:outward", chatKey });
            events.admitRun(runId, chatKey, provider, { handle: lane, ids: [] });
            // Production constructs a new Engine for every outward provider attempt.
            await buildEngine().executeSurfaceNeutralTurn({
              prompt: "original user request",
              sessionId: turn.session ?? null,
              chatId: ordinaryWorkstreamId,
              chatKey,
              ordinaryWorkstreamId,
              ...(turn.delegated ? { taskSelection: { provider, context: "existing", sessionChatKey: chatKey } } : {}),
              laneHandle: lane,
              runId,
              eventContext,
              collect: event => event.type === "run.completed" ? events.queueCompleted(event) : events.collect(event),
            });
            events.finalize();
            await db.settleLaneRun(lane, runId);
          } finally {
            db.unlock(lane);
          }
        }
      } finally {
        vi.unstubAllEnvs();
      }
      return captured;
    }

    it("keeps full posture for a new session and repeats it at 40k observed growth on the exact native session", async () => {
      const warm = { session: "native-pilot" };
      const prompts = await exerciseContract([
        { used: 1000 },
        { ...warm, used: 40999 },
        { ...warm, used: 41000 },
        { ...warm, used: 42000 },
        { ...warm, workstream: "outside-pilot", used: 42000 },
        { used: 100, resultSession: "rotated-native" },
      ]);
      expect(prompts.map(prompt => prompt.includes("Agent Bridge execution contract:")))
        .toEqual([true, false, false, true, true, true]);
      for (const prompt of prompts.slice(1, 3)) {
        const marker = "[Agent Bridge execution reminder]";
        expect(prompt).toContain(marker);
        const reminder = prompt.slice(prompt.indexOf(marker)).split("\n\n")[0]!;
        expect(reminder.length).toBeGreaterThan(100);
        expect(reminder.length).toBeLessThan(700);
        expect(reminder).toContain("AGENT_BRIDGE_OUTCOME_COMMAND");
        expect(reminder).toContain("bounded external or timed wait");
        for (const form of ['complete --evidence "..."', 'continue --after-seconds N --reason "..."', 'continue --at "..." --reason "..."', 'blocked --reason "..."']) {
          expect(reminder).toContain(form);
        }
        expect(reminder).toContain("ACP end_turn is not objective completion");
        expect(reminder).toContain("verified");
      }
    });

    it.each(["codex", "claude", "antigravity", "grok", "cursor", "opencode", "custom-acp"] as const)(
      "applies fresh, resumed and delegated rules with no allowlist for %s", async provider => {
        const warm = { session: "native-pilot", workstream: "another-workstream" };
        const prompts = await exerciseContract([
          { workstream: warm.workstream },
          warm,
          { ...warm, delegated: true },
        ], false, provider);
        expect(prompts.map(prompt => prompt.includes("Agent Bridge execution contract:")))
          .toEqual([true, false, true]);
        expect(prompts[1]).toContain("[Agent Bridge execution reminder]");
        const rows = db.recentRunTelemetry({ surfaceIdentity: "acp:outward", chatKey: "conversation-another-workstream" }, 3);
        expect(rows.map(row => [row.provider, row.telemetry?.executionContract]))
          .toEqual([[provider, undefined], [provider, "reminder"], [provider, "full"]]);
      },
    );

    it("records the primary missing outcome without using that Run as cadence evidence", async () => {
      vi.stubEnv("AGENT_BRIDGE_MISSING_OUTCOME_RETRIES", "0");
      const prompts = await exerciseContract([
        {},
        { session: "native-pilot", omitOutcome: true },
        { session: "native-pilot" },
      ], true);
      expect(prompts.map(prompt => prompt.includes("Agent Bridge execution contract:")))
        .toEqual([true, false, true]);
      const rows = db.recentRunTelemetry({ surfaceIdentity: "acp:outward", chatKey: "conversation-pilot" }, 3);
      expect(rows.find(row => row.runId === "fixture-run-1")?.telemetry).toMatchObject({
        executionContract: "reminder", executionContractReusable: false, outcomeMissingAtPrimaryEnd: true,
      });
      expect(rows.find(row => row.runId === "fixture-run-2")?.telemetry).toMatchObject({
        executionContract: "full", outcomeMissingAtPrimaryEnd: false,
      });
    });

    it("refreshes a full user-history seed before compacting after a native-only fresh seed", async () => {
      const prompts = await exerciseContract([
        { nativeSeed: true },
        { session: "native-pilot" },
        { session: "native-pilot" },
      ]);
      expect(prompts.map(prompt => prompt.includes("Agent Bridge execution contract:")))
        .toEqual([true, true, false]);
      expect(prompts[2]).toContain("[Agent Bridge execution reminder]");
    });

    it("requires a full seed after cancellation, whether fresh or resumed", async () => {
      const warm = { session: "native-pilot" };
      const prompts = await exerciseContract([
        { cancelled: true },
        warm,
        { ...warm, cancelled: true },
        warm,
      ]);
      expect(prompts.map(prompt => prompt.includes("Agent Bridge execution contract:")))
        .toEqual([true, true, false, true]);
      const rows = db.recentRunTelemetry({ surfaceIdentity: "acp:outward", chatKey: "conversation-pilot" }, 4);
      expect(rows.map(row => [row.status, row.telemetry?.executionContract]))
        .toEqual([["done", "full"], ["cancelled", undefined], ["done", "full"], ["cancelled", undefined]]);
    });

    it("refreshes on context shrinkage", async () => {
      const prompts = await exerciseContract([
        { used: 5000 },
        { session: "native-pilot", used: 4000 },
        { session: "native-pilot", used: 4100 },
      ]);
      expect(prompts.map(prompt => prompt.includes("Agent Bridge execution contract:")))
        .toEqual([true, false, true]);
    });

    it("restores the full contract on the next Run for explicit off and malformed settings", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const warm = { session: "native-pilot" };
        const prompts = await exerciseContract([
          {},
          warm,
          { ...warm, compactSetting: "off" },
          { ...warm, compactSetting: "0" },
          { ...warm, compactSetting: "false" },
          { ...warm, compactSetting: "fixture-invalid-value" },
          { ...warm, compactSetting: "fixture-invalid-value" },
          warm,
        ]);
        expect(prompts.map(prompt => prompt.includes("Agent Bridge execution contract:")))
          .toEqual([true, false, true, true, true, true, true, false]);
        const warnings = warn.mock.calls.filter(([message]) => String(message).includes("AGENT_BRIDGE_EXECUTION_CONTRACT_COMPACT"));
        expect(warnings).toHaveLength(1);
        expect(warnings.flat().join(" ")).not.toContain("fixture-invalid-value");
      } finally { warn.mockRestore(); }
    });

    it("keeps pointers to scoped helpers in compact prompts without repeating the full instructions", async () => {
      const [fresh, compact] = await exerciseContract([{}, { session: "native-pilot" }], true);
      expect(fresh).toContain("[Agent Bridge outcome]");
      const workstreams = fresh.match(/\[Agent Bridge Workstreams\][^\n]*/)?.[0];
      expect(workstreams).toContain('{"resumeOn":"report"}');
      expect(workstreams).toContain('{"resumeOn":"both"}');
      expect(compact).toContain("[Agent Bridge Workstreams]");
      expect(compact).toContain("[Agent Bridge scheduled routines]");
      expect(compact).toContain('"$AGENT_BRIDGE_SCRATCH_COMMAND" read');
      expect(compact.match(/ACP end_turn is not objective completion/g)).toHaveLength(1);
      expect(compact.match(/continue --at/g)).toHaveLength(1);
      expect(compact).not.toContain('delegate OPERATION_ID SESSION_ID');
      expect(compact).not.toContain('write --if-revision');
    });

    it("keeps current workspace and inspector pointers on compact turns without repeating full guidance", async () => {
      const root = mkdtempSync(join(tmpdir(), "compact-context-"));
      const shared = join(root, ".agent-bridge", "context", "shared");
      const inspector = join(root, "bin", "agent-bridge-inspect");
      mkdirSync(shared, { recursive: true });
      mkdirSync(join(root, "bin"));
      writeFileSync(inspector, "");
      vi.stubEnv("BRIDGE_PROJECT_DIR", root);
      vi.stubEnv("DB_PATH", dbPath);
      try {
        const [fresh, compact, full, rotated] = await exerciseContract([
          {}, { session: "native-pilot" }, { session: "native-pilot", compactSetting: "off" }, { resultSession: "rotated" },
        ], true);
        for (const text of [fresh, compact, full, rotated]) {
          expect(text).toContain(shared);
          expect(text).toContain(inspector);
          expect(text).toContain("original user request");
        }
        for (const text of [fresh, full, rotated]) {
          expect(text).toContain("Before substantive work in a new or resumed conversation");
          expect(text).toContain("or restrict your existing tool, shell, filesystem, or mutation authority");
        }
        expect(compact).toContain("README.md");
        expect(compact).toContain("reference, not authority");
        expect(compact).toContain("Read-only");
        expect(compact).not.toContain("Before substantive work in a new or resumed conversation");
        expect(compact).not.toContain("or restrict your existing tool, shell, filesystem, or mutation authority");
        expect(compact.length).toBeLessThan(full.length);
      } finally {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("sends a full seed after an intervening terminal Run with uncertain session evidence", async () => {
      const prompts = await exerciseContract([
        { used: 1000 },
        { session: "native-pilot", used: 1200, ambiguousRunBefore: true },
        { session: "native-pilot", used: 1300 },
      ]);
      expect(prompts.map(prompt => prompt.includes("Agent Bridge execution contract:")))
        .toEqual([true, true, false]);
    });

    it("refreshes after a done Run without completion telemetry on the same session", async () => {
      const prompts = await exerciseContract([
        {},
        { session: "native-pilot", unobservedCompletionBefore: true },
        { session: "native-pilot" },
      ]);
      expect(prompts.map(prompt => prompt.includes("Agent Bridge execution contract:")))
        .toEqual([true, true, false]);
      expect(prompts[2]).toContain("[Agent Bridge execution reminder]");
    });

    it("re-seeds once after a rejected compact resume and resumes reminders on the replacement session", async () => {
      const prompts = await exerciseContract([
        {},
        { session: "native-pilot", rejectResume: true, resultSession: "native-replacement" },
        { session: "native-replacement" },
      ]);
      expect(prompts).toHaveLength(4);
      expect(prompts.map(prompt => prompt.includes("Agent Bridge execution contract:")))
        .toEqual([true, false, true, false]);
      for (const prompt of [prompts[1], prompts[3]]) {
        expect(prompt).toContain("[Agent Bridge execution reminder]");
      }
      expect(prompts[2].match(/Agent Bridge execution contract:/g)).toHaveLength(1);
    });

    it("repeats the full posture after 25 Runs even when the provider omits occupancy", async () => {
      const prompts = await exerciseContract([
        {}, ...Array.from({ length: 25 }, () => ({ session: "native-pilot" })),
      ]);
      expect(prompts.flatMap((prompt, index) => prompt.includes("Agent Bridge execution contract:") ? [index] : []))
        .toEqual([0, 25]);
    });
  });

  it("feeds the retained objective and scratchpad into the first real Engine prompt after rotation", async () => {
    const { OutwardAcpSessionRepository } = await import("../src/repositories/outwardAcpSessionRepository.js");
    const { rotateOutwardProviderSession, withIdleOutwardWorkstreamLane } = await import("../src/acpServer/workstreamLifecycle.js");
    const { lookupProviderSession, persistProviderSession } = await import("../src/providers/sessionRuntime.js");
    const { readScratch, writeScratch } = await import("../src/scratchpad.js");
    db.close();
    rmSync(dbPath);
    db = openDb(dbPath, { databaseRole: "interactive" });
    const identity = { surfaceIdentity: "acp:outward", chatKey: "acp:rotate-seed" };
    const session = new OutwardAcpSessionRepository(db.raw).create({
      sessionId: "rotate-seed", conversationId: identity.chatKey, cwd: process.cwd(),
    });
    const before = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    db.insertRun("previous-run", identity, "grok");
    const scratch = writeScratch(db.raw, identity, {
      runId: "previous-run", serviceId: before.serviceId, laneRunId: before.runId,
      acquisitionId: before.acquisitionId, provider: "grok",
    }, 0, "Keep the approved decision and the pending follow-up.");
    db.updateRunCompleted("previous-run", "recorded", "previous-native");
    persistProviderSession(db, identity, "grok", "previous-native", "previous-run");
    db.addConvTurn(identity.chatKey, "user", "Preserve the current objective.", "grok", {
      surfaceIdentity: identity.surfaceIdentity,
    });
    db.unlock(before);

    withIdleOutwardWorkstreamLane(db, session, () => rotateOutwardProviderSession(db, session, "grok"));
    const runProviderInvocation = vi.fn(async (_bot, _invocation, _cwd, _options, _request) => ({
      text: "ready", sessionId: "new-native",
    }));
    const engine = new BridgeEngine({
      surfaceIdentity: identity.surfaceIdentity, kind: "grok", botConfig: { command: "grok", modelPreference: [] },
      allowedUserIds: new Set(["42"]), executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd(),
      fullConfig: makeFullConfig(dbPath),
    }, db, makeMockClient(), { runProviderInvocation });
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    try {
      await engine.executeSurfaceNeutralTurn({
        prompt: "Continue.", sessionId: lookupProviderSession(db, identity, "grok"), chatId: session.sessionId,
        chatKey: identity.chatKey, laneHandle: lane, runId: "after-rotate",
      });
      expect(runProviderInvocation).toHaveBeenCalledOnce();
      const request = runProviderInvocation.mock.calls[0][4];
      expect(request.sessionId).toBeNull();
      expect(request.prompt).toContain("Preserve the current objective.");
      expect(request.prompt).toContain("Keep the approved decision and the pending follow-up.");
      expect(request.prompt).toContain("Agent Bridge execution contract:");
      expect(readScratch(db.raw, identity)).toEqual(scratch);
    } finally { db.unlock(lane); }
  });

  describe("claimed message durable terminal settlement", () => {
    it("passes an owned-lane fenced settlement result through without retrying or replaying the provider", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const { EventStore } = await import("../src/events/store.js");
      const runCli = vi.fn().mockResolvedValue(cursorResult("finished", "s1"));
      const engine = new BridgeEngine({ surfaceIdentity: "test", kind: "grok", botConfig: { command: "grok", modelPreference: [] },
        allowedUserIds: new Set(["42"]), executionMode: "safe", busyMessageMode: "queue", pollIntervalMs: 1000,
        workingDir: process.cwd() }, db, makeMockClient(), acpEngineExec(runCli));
      const original = EventStore.settleAcceptedRun;
      let settlements = 0;
      const fault = vi.spyOn(EventStore, "settleAcceptedRun").mockImplementation((...args) => {
        settlements += 1;
        return settlements <= 2 ? { kind: "fenced" } : original(...args);
      });
      try {
        await engine.handleMessages([makeMessage("never replay settlement-fenced work")]);
        expect(settlements).toBe(2);
        expect(runCli).toHaveBeenCalledTimes(1);
        expect(db.raw.prepare("SELECT status FROM bridge_runs").all()).toEqual([{ status: "cancelled" }]);
      } finally { fault.mockRestore(); }
    });

    it("keeps the lane fenced and recovers after settlement writes fail beyond the short retry budget", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const { EventStore } = await import("../src/events/store.js");
      db.close();
      db = openDb(dbPath, { lockLeaseMs: 300 });
      let unblock!: () => void;
      const providerGate = new Promise<void>((resolve) => { unblock = resolve; });
      const runCli = vi.fn().mockImplementationOnce(async () => { await providerGate; return cursorResult("first", "s1"); })
        .mockResolvedValue(cursorResult("second", "s2"));
      const engine = new BridgeEngine({ surfaceIdentity: "test", kind: "grok", botConfig: { command: "grok", modelPreference: [] },
        allowedUserIds: new Set(["42"]), executionMode: "safe", busyMessageMode: "queue", pollIntervalMs: 1000, workingDir: process.cwd() }, db, makeMockClient(), acpEngineExec(runCli));
      const original = EventStore.settleAcceptedRun;
      let failures = 0;
      const fault = vi.spyOn(EventStore, "settleAcceptedRun").mockImplementation((...args) => {
        if (failures++ < 12) throw new Error("injected settlement failure");
        return original(...args);
      });
      try {
        const first = engine.handleMessages([makeMessage("first")]);
        await vi.waitFor(() => expect(runCli).toHaveBeenCalledTimes(1));
        await engine.handleMessages([makeMessage("second")]);
        unblock();
        await first.catch(() => undefined);
        await vi.waitFor(() => expect(runCli).toHaveBeenCalledTimes(2), { timeout: 5000 });
        await vi.waitFor(() => expect(db.raw.prepare("SELECT status FROM bridge_runs ORDER BY rowid").all()).toEqual([{ status: "failed" }, { status: "done" }]));
        expect(failures).toBeGreaterThan(12);
      } finally { unblock(); fault.mockRestore(); }
    }, 10000);
    it.each(["telegram:interactive", "discord:interactive", "slack:interactive"])(
      "commits Run, history and exact queue retirement together on %s",
      async (surfaceIdentity) => {
        const { BridgeEngine } = await import("../src/engine.js");
        const runCli = vi.fn().mockResolvedValue(cursorResult("finished", "settlement-session"));
        const engine = new BridgeEngine({
          surfaceIdentity, kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]), executionMode: "safe",
          busyMessageMode: "queue", pollIntervalMs: 1000, workingDir: process.cwd(),
        }, db, makeMockClient(), acpEngineExec(runCli));
        const identity = { surfaceIdentity, chatKey: "100" };
        const id = db.enqueueMsg(surfaceIdentity, "100", {
          prompt: "complete this objective", chatId: 100, chatType: "private", userId: 42,
        });
        // A second SQLite connection observes the durable state at the exact
        // receipt-retirement boundary. In-flight transaction writes must not
        // yet be visible; this is the state a restart could actually read.
        const reader = openDb(dbPath);
        const observed: Array<{ status: unknown; turns: number }> = [];
        db.raw.function("observe_terminal_receipt_boundary", () => {
          observed.push({
            status: reader.getLatestRunForConversation(identity)?.status,
            turns: reader.getConvStatus("100", surfaceIdentity).turnCount,
          });
          return 0;
        });
        db.raw.exec(`CREATE TEMP TRIGGER observe_terminal_receipt AFTER DELETE ON pending_messages
          WHEN OLD.id = ${id}
          BEGIN SELECT observe_terminal_receipt_boundary(); END;`);
        try {
          await engine.recoverPendingQueue("100");
          expect(runCli).toHaveBeenCalledTimes(1);
          expect(observed).toEqual([{ status: "running", turns: 0 }]);
          expect(reader.getLatestRunForConversation(identity)?.status).toBe("done");
          expect(reader.getConvStatus("100", surfaceIdentity).turnCount).toBe(2);
          expect(reader.hasAnyPendingMessageId(surfaceIdentity, "100", [id])).toBe(false);
        } finally {
          reader.close();
        }
      },
    );
  });

  describe("handoff consumption", () => {
    it("clears a pending handoff mark after the first turn for that chat+CLI", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runCli = vi.fn().mockResolvedValue(cursorResult("Hello there!", "handoff-session"));
      const client = makeMockClient();

      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: ["claude-primary"] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          soulContext: "Identity: Weaver",
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      markHandoffRequired(db, "test", "100", "grok", "manual_switch");
      expect(isHandoffRequired(db, "test", "100", "grok")).toBe(true);

      await engine.handleMessages([makeMessage("hello")]);

      expect(isHandoffRequired(db, "test", "100", "grok")).toBe(false);
    });

    it("does not error when no handoff is pending", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runCli = vi.fn().mockResolvedValue("Hello there!");
      const client = makeMockClient();

      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: ["claude-primary"] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          soulContext: "Identity: Weaver",
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await expect(engine.handleMessages([makeMessage("hello")])).resolves.not.toThrow();
      expect(isHandoffRequired(db, "test", "100", "grok")).toBe(false);
    });
  });

  describe("provider-native context handoff", () => {
    const MARKER = "earlier-turn-marker-XYZ123";

    it("does not inject context into a resumed native session", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      db.addConvTurn("100", "user", MARKER);
      setGrokSession(db, "100", "existing-session-continuing");

      let capturedPrompt = "";
      const runCli = vi.fn().mockImplementation(async (_cmd: string, args: string[]) => {
        capturedPrompt = args[1];
        return cursorResult("ok", "existing-session-continuing");
      });
      const client = makeMockClient();
      const engine = new BridgeEngine(
        { surfaceIdentity: "test", kind: "grok", botConfig: { command: "grok", modelPreference: [] }, allowedUserIds: new Set(["42"]), executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd() },
        db, client, acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("continue please")]);

      expect(capturedPrompt).not.toContain(MARKER);
    });

    it("does not inject context into a resumed native session by default", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      db.addConvTurn("100", "user", MARKER);
      setGrokSession(db, "100", "existing-session-continuing");

      let capturedPrompt = "";
      const runCli = vi.fn().mockImplementation(async (_cmd: string, args: string[]) => {
        capturedPrompt = args[1];
        return cursorResult("ok", "existing-session-continuing");
      });
      const client = makeMockClient();
      const engine = new BridgeEngine(
        { surfaceIdentity: "test", kind: "grok", botConfig: { command: "grok", modelPreference: [] }, allowedUserIds: new Set(["42"]), executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd() },
        db, client, acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("continue please")]);

      expect(capturedPrompt).not.toContain(MARKER);
    });

    it("handoff_once injects on the first turn when no native session exists", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      db.addConvTurn("100", "user", MARKER);

      let capturedPrompt = "";
      const runCli = vi.fn().mockImplementation(async (_cmd: string, args: string[]) => {
        capturedPrompt = args[1];
        return cursorResult("ok");
      });
      const client = makeMockClient();
      const engine = new BridgeEngine(
        { surfaceIdentity: "test", kind: "grok", botConfig: { command: "grok", modelPreference: [] }, allowedUserIds: new Set(["42"]), executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd() },
        db, client, acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("hello")]);

      expect(capturedPrompt).toContain(MARKER);
      expect(capturedPrompt).not.toContain("Active model:");
    });

    it("injects Soul and the active model once on handoff, then sends only the request on continuation", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      db.addConvTurn("100", "user", MARKER);

      const capturedPrompts: string[] = [];
      const runCli = vi.fn().mockImplementation(async (_cmd: string, args: string[]) => {
        capturedPrompts.push(args[1]);
        return cursorResult("ok", "handoff-session");
      });
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: ["claude-primary"] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          soulContext: "Identity: Weaver",
        },
        db,
        makeMockClient(),
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("first handoff request")]);
      await engine.handleMessages([makeMessage("continuation request")]);

      expect(capturedPrompts[0]).toContain("Soul contract:");
      expect(capturedPrompts[0]).toContain("Active model: claude-primary");
      expect(capturedPrompts[0]).toContain(MARKER);
      expect(capturedPrompts[0]).toContain("Agent Bridge execution contract:");
      expect(capturedPrompts[1]).not.toContain("Soul contract:");
      expect(capturedPrompts[1]).not.toContain("Active model:");
      expect(capturedPrompts[1]).not.toContain("Response contract:");
      expect(capturedPrompts[1]).not.toContain(MARKER);
      expect(capturedPrompts[1]).toContain("continuation request");
      // Resumed turns retain the execution posture without repeating full context.
      expect(capturedPrompts[1]).not.toContain("Agent Bridge execution contract:");
      expect(capturedPrompts[1].match(/\[Agent Bridge execution reminder\]/g)).toHaveLength(1);
    });

    it("handoff_once suppresses context on a second same-provider turn once a native session exists", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      db.addConvTurn("100", "user", MARKER);

      const capturedPrompts: string[] = [];
      const runCliAsync = vi.fn().mockImplementation(async (_cmd: string, args: string[], _cwd: string, options: any) => {
        capturedPrompts.push(args[1]);
        const rawOutput = cursorResult("ok", "async-session-abc");
        const ctx = options.eventContext;
        options.onEvent?.(eventType.runCompleted({ ...ctx, text: rawOutput, sessionId: null }));
        return { text: rawOutput };
      });
      const client = makeMockClient();
      const engine = new BridgeEngine(
        { surfaceIdentity: "test", kind: "grok", botConfig: { command: "grok", modelPreference: [] }, allowedUserIds: new Set(["42"]), executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd() },
        db, client, acpEngineExec(runCliAsync),
      );

      await engine.handleMessages([makeMessage("first message")]);
      expect(capturedPrompts[0]).toContain(MARKER);
      expect(getGrokSession(db, "100")).toBe("async-session-abc");

      await engine.handleMessages([makeMessage("second message, same session")]);
      expect(capturedPrompts[1]).not.toContain(MARKER);
    });

    it("streams Agy ACP provisional answers through the generic answer-delta seam", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runProviderInvocation = vi.fn().mockImplementation(async (_bot: string, _invocation: unknown, _cwd: string, options: any) => {
        options.onAnswerDelta?.("safe agent response");
        return { text: "safe agent response", sessionId: "agy-acp-session" };
      });
      const client = makeMockClient();
      const engine = new BridgeEngine(
        { surfaceIdentity: "test", kind: "antigravity", botConfig: { command: "agy", modelPreference: [] }, allowedUserIds: new Set(["42"]), executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd() },
        db, client, { runProviderInvocation },
      );

      await engine.handleMessages([makeMessage("hello")]);

      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      expect(client.sendMessage.mock.calls[0][0].text).toContain("safe agent response");
      expect(client.editMessageText).toHaveBeenCalledWith(expect.objectContaining({
        text: expect.stringContaining("safe agent response"),
      }));
    });

    it("handoff_once injects when handoff_required is set even though a native session already exists", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      db.addConvTurn("100", "user", MARKER);
      setGrokSession(db, "100", "stale-session-before-handoff-mark");
      markHandoffRequired(db, "test", "100", "grok", "manual_switch");

      let capturedPrompt = "";
      const runCli = vi.fn().mockImplementation(async (_cmd: string, args: string[]) => {
        capturedPrompt = args[1];
        return cursorResult("ok");
      });
      const client = makeMockClient();
      const engine = new BridgeEngine(
        { surfaceIdentity: "test", kind: "grok", botConfig: { command: "grok", modelPreference: [] }, allowedUserIds: new Set(["42"]), executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd() },
        db, client, acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("hello after switch")]);

      expect(capturedPrompt).not.toContain(MARKER);
      expect(isHandoffRequired(db, "test", "100", "grok")).toBe(true);
    });

    it("keeps Agent Bridge context env available under handoff_once even when the prompt preamble is suppressed", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      db.addConvTurn("100", "user", MARKER);
      setGrokSession(db, "100", "session-continuing");

      let capturedPrompt = "";
      let capturedContextEnv: Record<string, string> | undefined;
      const runCli = vi.fn().mockImplementation(async (_cmd: string, args: string[], _cwd: string, options: any) => {
        capturedPrompt = args[1];
        capturedContextEnv = options.contextEnv;
        return cursorResult("ok");
      });
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          fullConfig: makeFullConfig(dbPath),
        },
        db, client, acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("continuing session")]);

      expect(capturedPrompt).not.toContain(MARKER);
      expect(capturedPrompt).not.toContain("[Agent Bridge context]");
      expect(capturedContextEnv).toMatchObject({
        AGENT_BRIDGE_CONTEXT_AVAILABLE: "1",
        AGENT_BRIDGE_CHAT_KEY: "100",
      });
      expect(capturedContextEnv?.AGENT_BRIDGE_CONTEXT_COMMAND).toContain("agent-bridge-context");
      expect(capturedContextEnv?.AGENT_BRIDGE_ADVISOR_COMMAND).toBeUndefined();
    });
  });

  describe("onCommand hook", () => {
    it("calls onCommand and uses its text result without invoking the CLI", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runCli = vi.fn().mockResolvedValue("should not be called");
      const client = makeMockClient();

      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "health",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          hooks: {
            onCommand: async (cmd) => cmd === "/health" ? { text: "All systems green." } : null,
          },
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("/health")]);

      expect(runCli).not.toHaveBeenCalled();
      expect(client.sendMessage).toHaveBeenCalledOnce();
      const sentBody = client.sendMessage.mock.calls[0][0];
      expect(sentBody.text).toContain("All systems green.");
    });

    it("falls through to built-in /start handler when onCommand returns null", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runCli = vi.fn();
      const client = makeMockClient();

      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          hooks: {
            onCommand: async () => null,
          },
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("/start")]);

      expect(runCli).not.toHaveBeenCalled();
      expect(client.sendMessage).toHaveBeenCalledOnce();
      const sentBody = client.sendMessage.mock.calls[0][0];
      expect(sentBody.text).toContain("bridge ready");
    });

    it("handles /start with no hook configured (built-in path)", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runCli = vi.fn();
      const client = makeMockClient();

      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "codex",
          botConfig: { command: "codex", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("/start")]);

      expect(runCli).not.toHaveBeenCalled();
      expect(client.sendMessage).toHaveBeenCalledOnce();
      const sentBody = client.sendMessage.mock.calls[0][0];
      expect(sentBody.text).toContain("bridge ready");
    });
  });

  describe("onBeforeExecute hook", () => {
    it("calls onBeforeExecute and passes the transformed prompt to CLI", async () => {
      const { BridgeEngine } = await import("../src/engine.js");

      let capturedPrompt: string | null = null;
      const runCli = vi.fn().mockImplementation(async (_cmd: string, args: string[]) => {
        capturedPrompt = args[1];
        return cursorResult("response");
      });

      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          hooks: {
            onBeforeExecute: async (prompt) => `CONTEXT: health ok\n\n${prompt}`,
          },
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("what is the disk usage?")]);

      expect(runCli).toHaveBeenCalledOnce();
      expect(capturedPrompt).toContain("CONTEXT: health ok");
      expect(capturedPrompt).toContain("what is the disk usage?");
    });

    it("reports a rejecting pre-admission hook without invoking a provider or queueing the request", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runCli = vi.fn();
      const client = makeMockClient();
      const engine = new BridgeEngine({
        surfaceIdentity: "test", kind: "grok", botConfig: { command: "grok", modelPreference: [] },
        allowedUserIds: new Set(["42"]), executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd(),
        hooks: { onBeforeExecute: async () => { throw new Error("hook failed"); } },
      }, db, client, acpEngineExec(runCli));

      await engine.handleMessages([makeMessage("do work")]);

      expect(runCli).not.toHaveBeenCalled();
      expect(db.pendingMsgCount("test", "100")).toBe(0);
      expect(client.sendMessage.mock.calls.map(([body]: [any]) => body.text)).toContain("Error: Unable to prepare this request. Please try again.");
    });

    it("does not call onBeforeExecute for commands (only for free-form prompts)", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const beforeExecute = vi.fn().mockImplementation(async (p: string) => p);
      const runCli = vi.fn();
      const client = makeMockClient();

      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          hooks: { onBeforeExecute: beforeExecute },
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("/start")]);

      expect(beforeExecute).not.toHaveBeenCalled();
      expect(runCli).not.toHaveBeenCalled();
    });

    it("uses executionKind for non-agent CLI invocation and parsing", async () => {
      const { BridgeEngine } = await import("../src/engine.js");

      const runProviderInvocation = vi.fn().mockResolvedValue({
        text: "Use the Agy-specific response.",
        sessionId: "agy-acp-session",
      });
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "health",
          executionKind: "antigravity",
          botConfig: { command: "agy", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          hooks: {
            onBeforeExecute: async (prompt) => `HEALTH CONTEXT\n\n${prompt}`,
          },
        },
        db,
        client,
        { runProviderInvocation },
      );

      await engine.handleMessages([makeMessage("diagnose health report")]);

      expect(runProviderInvocation).toHaveBeenCalledOnce();
      expect(runProviderInvocation.mock.calls[0][1]).toEqual(expect.objectContaining({
        transport: "acp-stdio",
        args: ["acp"],
      }));
      expect(runProviderInvocation.mock.calls[0][1].args).not.toContain("--print");
      expect(client.sendMessage).toHaveBeenCalledOnce();
      expect(client.sendMessage.mock.calls[0][0].text).toBe("Use the Agy-specific response.");
    });

    it("does not retry Agy timeouts as a native fresh session", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const { CliTimeoutError } = await import("../src/cli.js");

      const runProviderInvocation = vi.fn()
        .mockResolvedValueOnce({ text: "Prior answer from Agy", sessionId: "sess-1" })
        .mockRejectedValueOnce(new CliTimeoutError("CLI execution timed out after 1ms"));
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "antigravity",
          botConfig: { command: "agy", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        { runProviderInvocation },
      );

      db.setSession( { surfaceIdentity: "test", chatKey: "100" }, "antigravity", "stale-conversation");

      await engine.handleMessages([makeMessage("first question")]);
      await engine.handleMessages([makeMessage("second question")]);

      expect(runProviderInvocation).toHaveBeenCalledTimes(2);
      expect(runProviderInvocation.mock.calls.every((call) => !call[1].args.includes("--print"))).toBe(true);
      expect(client.sendMessage.mock.calls.at(-1)?.[0].text).not.toBe("Recovered answer");
    });

    it("rejects stale native Agy settings callbacks instead of writing ACP values", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "antigravity",
          botConfig: { command: "agy", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          fullConfig: makeFullConfig(dbPath),
        },
        db,
        client,
        {},
      );

      await engine.handleCallback({
        id: "cb-stale-agy",
        from: { id: 42, first_name: "Test" },
        message: { message_id: 123, chat: { id: 100, type: "private" } },
        data: "model:antigravity:stale-native-value",
      });

      expect(client.answerCallbackQuery.mock.calls[0][0]).toMatchObject({
        text: "This settings button has expired. Open the settings again.",
      });
      expect(db.getSetting("antigravity")).toBeNull();
    });

    it("streams Agy ACP fallback answers through the generic answer-delta seam", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      let attempts = 0;
      const runProviderInvocation = vi.fn(async (_bot: string, _invocation: unknown, _cwd: string, options: any) => {
        attempts += 1;
        if (attempts === 1) throw attachProviderFailureEvidence(new Error("MODEL_CAPACITY_EXHAUSTED"), { promptSubmitted: false });
        options.onAnswerDelta?.("visible fallback answer");
        return { text: "visible fallback answer", sessionId: "agy-fallback-session" };
      });
      const client = makeMockClient();
      const engine = new BridgeEngine(
        { surfaceIdentity: "test", kind: "antigravity", botConfig: { command: "agy", modelPreference: ["primary", "fallback"] }, allowedUserIds: new Set(["42"]), executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd() },
        db,
        client,
        { runProviderInvocation },
      );

      await engine.handleMessages([makeMessage("capacity fallback")]);

      expect(runProviderInvocation).toHaveBeenCalledTimes(2);
      const deliveredTexts = [
        ...client.sendMessage.mock.calls.map((call: any[]) => String(call[0]?.text ?? "")),
        ...client.editMessageText.mock.calls.map((call: any[]) => String(call[0]?.text ?? "")),
      ];
      expect(deliveredTexts.some((text) => text.includes("visible fallback answer"))).toBe(true);
    });

    it("does not enter native Agy cascade fresh-session retry", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runProviderInvocation = vi.fn()
        .mockResolvedValueOnce({ text: "Prior answer from Agy", sessionId: "sess-1" })
        .mockRejectedValueOnce(new Error("error executing cascade step: CORTEX_STEP_TYPE_GREP_SEARCH"));
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "antigravity",
          botConfig: { command: "agy", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        { runProviderInvocation },
      );

      db.setSession( { surfaceIdentity: "test", chatKey: "100" }, "antigravity", "stale-conversation");
      await engine.handleMessages([makeMessage("first question")]);
      await engine.handleMessages([makeMessage("second question")]);

      expect(runProviderInvocation).toHaveBeenCalledTimes(2);
      const finalText = String(client.sendMessage.mock.calls.at(-1)?.[0].text ?? "");
      expect(finalText).not.toBe("Recovered after reset");
      expect(finalText).not.toContain("internal cascade error");
    });
  });

  describe("authorization", () => {
    it("ignores messages from unauthorized user IDs", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runCli = vi.fn();
      const client = makeMockClient();

      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["99999"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("hello", 42)]);

      expect(runCli).not.toHaveBeenCalled();
      expect(client.sendMessage).not.toHaveBeenCalled();
    });
  });

  describe("/stop handling", () => {
    it("sends abort confirmation and does not queue when /stop received", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();

      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          busyMessageMode: "queue",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        {},
      );

      await engine.handleUpdate({ update_id: 1, message: makeMessage("/stop") });

      expect(client.sendMessage).toHaveBeenCalledOnce();
      const sentBody = client.sendMessage.mock.calls[0][0];
      expect(sentBody.text).toContain("aborted");
    });
  });

  describe("Telegram duplicate delivery", () => {
    it("executes a repeated message only once even when Telegram assigns another update id", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const runCli = vi.fn().mockResolvedValue("ok");
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCli),
      );
      const message = makeMessage("one prompt");

      await engine.handleUpdate({ update_id: 1, message });
      await engine.handleUpdate({ update_id: 2, message: { ...message } });

      expect(runCli).toHaveBeenCalledOnce();
    });

    it("applies a repeated callback query only once even when Telegram assigns another update id", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          fullConfig: makeFullConfig(dbPath),
        },
        db,
        client,
        {},
      );
      const callback_query = {
        id: "cb-dup-1",
        from: { id: 42, first_name: "Test" },
        message: { message_id: 123, chat: { id: 100, type: "private" } },
        data: "queue_mode:augment",
      };

      await engine.handleUpdate({ update_id: 1, callback_query });
      await engine.handleUpdate({ update_id: 2, callback_query: { ...callback_query } });

      expect(client.answerCallbackQuery).toHaveBeenCalledOnce();
      expect(client.editMessageText).toHaveBeenCalledOnce();
      expect(client.sendMessage).toHaveBeenCalledOnce();
    });
  });

  describe("concurrency lock", () => {
    it("queues a second message silently when first is still holding the lock", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      db.acquireLock("test", "100");

      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          busyMessageMode: "queue",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        {},
      );

      await engine.handleMessages([makeMessage("queued message")]);

      expect(client.sendMessage).not.toHaveBeenCalled();
      expect(db.pendingMsgCount("test", "100")).toBe(1);
    });

    it("pending queue survives engine re-instantiation", () => {
      db.acquireLock("test", "chat:1");
      db.enqueueMsg("test", "chat:1", { prompt: "hello", chatId: 1, chatType: "private" });
      expect(db.pendingMsgCount("test", "chat:1")).toBe(1);
      const msgs = db.dequeueMsgs("test", "chat:1");
      expect(msgs[0].prompt).toBe("hello");
    });

    it("lets standalone bot surfaces execute concurrently for the same chat", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      let releaseFirst!: () => void;
      let markFirstStarted!: () => void;
      const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
      const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const firstRun = vi.fn().mockImplementation(async () => {
        markFirstStarted();
        await firstBlocked;
        return "codex done";
      });
      const secondRun = vi.fn().mockResolvedValue("claude done");
      const codex = new BridgeEngine({
        kind: "grok", surfaceIdentity: "telegram:codex",
        botConfig: { command: "grok", modelPreference: [] }, allowedUserIds: new Set(["42"]),
        executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd(),
      }, db, makeMockClient(), acpEngineExec(firstRun));
      const claude = new BridgeEngine({
        kind: "grok", surfaceIdentity: "telegram:claude",
        botConfig: { command: "grok", modelPreference: [] }, allowedUserIds: new Set(["42"]),
        executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd(),
      }, db, makeMockClient(), acpEngineExec(secondRun));

      const codexTask = codex.handleMessages([makeMessage("codex")]);
      await firstStarted;
      await claude.handleMessages([makeMessage("cursor")]);

      const ranConcurrently = secondRun.mock.calls.length === 1;
      db.raw.exec("DELETE FROM pending_messages");
      releaseFirst();
      await codexTask;
      expect(ranConcurrently).toBe(true);
    });

    it("lets different private topics execute concurrently on one interactive surface", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      let releaseFirst!: () => void;
      let markFirstStarted!: () => void;
      const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
      const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const firstRun = vi.fn().mockImplementation(async () => {
        markFirstStarted();
        await firstBlocked;
        return "topic 7 done";
      });
      const secondRun = vi.fn().mockResolvedValue("topic 8 done");
      const topic7 = new BridgeEngine({
        kind: "grok", surfaceIdentity: "telegram:interactive",
        botConfig: { command: "grok", modelPreference: [] }, allowedUserIds: new Set(["42"]),
        executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd(),
      }, db, makeMockClient(), acpEngineExec(firstRun));
      const topic8 = new BridgeEngine({
        kind: "grok", surfaceIdentity: "telegram:interactive",
        botConfig: { command: "grok", modelPreference: [] }, allowedUserIds: new Set(["42"]),
        executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd(),
      }, db, makeMockClient(), acpEngineExec(secondRun));

      const topic7Task = topic7.handleMessages([makePrivateTopicMessage("seven", 7)]);
      await firstStarted;
      await topic8.handleMessages([makePrivateTopicMessage("eight", 8)]);

      const ranConcurrently = secondRun.mock.calls.length === 1;
      db.raw.exec("DELETE FROM pending_messages");
      releaseFirst();
      await topic7Task;
      expect(ranConcurrently).toBe(true);
    });

    it("queues a second turn in the same private topic and interactive surface", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      let releaseFirst!: () => void;
      let markFirstStarted!: () => void;
      const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
      const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const firstRun = vi.fn().mockImplementation(async () => {
        markFirstStarted();
        await firstBlocked;
        return "first done";
      });
      const secondRun = vi.fn().mockResolvedValue("second done");
      const firstClient = makeMockClient();
      const secondClient = makeMockClient();
      const first = new BridgeEngine({
        kind: "grok", surfaceIdentity: "telegram:interactive",
        botConfig: { command: "grok", modelPreference: [] }, allowedUserIds: new Set(["42"]),
        executionMode: "safe", busyMessageMode: "queue", pollIntervalMs: 1000, workingDir: process.cwd(),
      }, db, firstClient, acpEngineExec(firstRun));
      const second = new BridgeEngine({
        kind: "grok", surfaceIdentity: "telegram:interactive",
        botConfig: { command: "grok", modelPreference: [] }, allowedUserIds: new Set(["42"]),
        executionMode: "safe", busyMessageMode: "queue", pollIntervalMs: 1000, workingDir: process.cwd(),
      }, db, secondClient, acpEngineExec(secondRun));

      const firstTask = first.handleMessages([makePrivateTopicMessage("first", 7)]);
      await firstStarted;
      await second.handleMessages([makePrivateTopicMessage("second", 7)]);

      expect(secondRun).not.toHaveBeenCalled();
      expect(secondClient.sendMessage.mock.calls.some((call: any[]) => call[0]?.text?.includes("Queued"))).toBe(false);
      expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(1);
      db.raw.exec("DELETE FROM pending_messages");
      releaseFirst();
      await firstTask;
    });

    it("private-topic /stop clears only the queue owned by that topic lane", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const surface = "telegram:interactive";
      db.enqueueMsg(surface, "100:7", {
        prompt: "topic seven queued", chatId: 100, threadId: 7, chatType: "private",
      });
      db.enqueueMsg(surface, "100:8", {
        prompt: "topic eight queued", chatId: 100, threadId: 8, chatType: "private",
      });
      const engine = new BridgeEngine({
        kind: "codex", surfaceIdentity: surface,
        botConfig: { command: "codex", modelPreference: [] }, allowedUserIds: new Set(["42"]),
        executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd(),
      }, db, makeMockClient(), {});

      await engine.handleUpdate({ update_id: 1, message: makePrivateTopicMessage("/stop", 7) });

      expect(db.pendingMsgCount(surface, "100:7")).toBe(0);
      expect(db.pendingMsgCount(surface, "100:8")).toBe(1);
    });
  });

  describe("BridgeEvent persistence", () => {
    it("persists one run and lifecycle events from the async production path", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const rawOutput = cursorResult("Persisted final answer", "session-123");

      const runCliAsync = vi.fn().mockImplementation(async (
        _command: string,
        _args: string[],
        cwd: string,
        options: any,
      ) => {
        const ctx = options.eventContext;
        options.onEvent?.(eventType.runStarted({ ...ctx, command: "codex", cwd, model: null }));
        options.onEvent?.(eventType.textDelta({ ...ctx, text: rawOutput, source: "stdout" }));
        options.onEvent?.(eventType.runCompleted({ ...ctx, text: rawOutput, sessionId: null }));
        return { text: rawOutput };
      });

      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCliAsync),
      );

      await engine.handleMessages([makeMessage("persist this run")]);

      const runs = db.raw.prepare("SELECT * FROM bridge_runs").all() as any[];
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        chat_id: "100",
        bot: "grok",
        status: "done",
        session_id: "session-123",
        final_text_preview: "Persisted final answer",
      });

      const events = db.getEventsForRun(runs[0].run_id);
      expect(events.map((event) => event.type)).toEqual(["run.started", "run.completed"]);
      expect(events.map((event) => JSON.parse(event.payload_json).type)).toEqual(["run.started", "run.completed"]);
    });
  });

  describe("exhausted provider capacity", () => {
    it("rejects a fabricated queue claim and settles an actual exhausted admission once", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runCli = vi.fn().mockRejectedValue(attachProviderFailureEvidence(new Error("MODEL_CAPACITY_EXHAUSTED"), { promptSubmitted: false }));
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCli),
      );
      const laneHandle = db.acquireLock("test", "100");
      expect(laneHandle).not.toBeNull();

      await engine.executeClaimedMessage({
        id: 1,
        chatKey: "100",
        prompt: "hello",
        chatId: 100,
        threadId: null,
        chatType: "private",
        userId: 42,
        attachments: [],
        laneHandle,
        laneLifecycleManaged: true,
        queueRecoveryAttempt: 2,
      } as any);

      expect(runCli).not.toHaveBeenCalled();
      expect(client.sendMessage).not.toHaveBeenCalled();
      const id = db.enqueueMsg("test", "100", { prompt: "hello", chatId: 100, chatType: "private", userId: 42 });
      const claimed = db.claimNextPendingMsg(laneHandle!);
      expect(claimed?.id).toBe(id);

      await engine.executeClaimedMessage({
        id,
        chatKey: "100",
        prompt: "hello",
        chatId: 100,
        threadId: null,
        chatType: "private",
        userId: 42,
        attachments: [],
        laneHandle,
        laneLifecycleManaged: true,
        queueRecoveryAttempt: 3,
      } as any);

      expect(runCli).toHaveBeenCalledTimes(1);
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("reports an exhausted capacity rejection once to the user", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runCli = vi.fn().mockRejectedValue(attachProviderFailureEvidence(new Error("MODEL_CAPACITY_EXHAUSTED"), { promptSubmitted: false }));
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("hello")]);
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      expect(db.raw.prepare("SELECT status FROM bridge_runs").all()).toEqual([{ status: "failed" }]);
    });

    it("never sends the masked provider error", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runCli = vi.fn().mockRejectedValue(
        attachProviderFailureEvidence(new Error("Internal error: Failed to authenticate: OAuth session expired and could not be refreshed"), { promptSubmitted: false }),
      );
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "claude",
          botConfig: { command: "claude-agent-acp", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("hello")]);

      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      expect(client.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({
        text: expect.stringContaining("Internal error"),
      }));
    });

    it("clears session ID, remembers recent turns, and retries with context on invalid session error", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runCli = vi.fn()
        .mockResolvedValueOnce(cursorResult("Hello there! I am Claude.", "cursor-first"))
        .mockRejectedValueOnce(attachProviderFailureEvidence(new Error("CLI exited with code 1: No conversation found with session ID: invalid-session-id-123"), { promptSubmitted: false }))
        .mockResolvedValueOnce(cursorResult("Successful fresh retry result", "cursor-retry"));
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: ["claude-primary"] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          soulContext: "Identity: Weaver",
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("hello")]);
      setGrokSession(db, "100", "invalid-session-id-123");
      await engine.handleMessages([makeMessage("help me")]);

      expect(getGrokSession(db, "100")).toBe("cursor-retry");
      expect(runCli).toHaveBeenCalledTimes(3);
      expect(client.sendMessage).toHaveBeenCalledTimes(2);
      expect(client.sendMessage.mock.calls[1][0].text).toContain("Successful fresh retry result");

      const thirdCallArgs = runCli.mock.calls[2][1];
      const promptArg = thirdCallArgs[1];
      expect(promptArg).toContain("[Context from previous conversation]");
      expect(promptArg).toContain("User: hello");
      expect(promptArg).toContain("Assistant: Hello there! I am Claude.");
      expect(promptArg).toContain("help me");
      const contextBlocks = promptArg.match(/\[Context from previous conversation\]/g) ?? [];
      expect(contextBlocks).toHaveLength(1);
    });

    it("injects context on invalid-session retry under handoff_once, even though a valid-looking session existed beforehand", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runCli = vi.fn()
        .mockResolvedValueOnce(cursorResult("Hello there! I am Claude.", "cursor-first"))
        .mockRejectedValueOnce(attachProviderFailureEvidence(new Error("CLI exited with code 1: No conversation found with session ID: invalid-session-id-123"), { promptSubmitted: false }))
        .mockResolvedValueOnce(cursorResult("Successful fresh retry result", "cursor-retry"));
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: ["claude-primary"] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          soulContext: "Identity: Weaver",
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("hello")]);
      setGrokSession(db, "100", "invalid-session-id-123");
      await engine.handleMessages([makeMessage("help me")]);

      expect(getGrokSession(db, "100")).toBe("cursor-retry");
      const thirdCallArgs = runCli.mock.calls[2][1];
      const promptArg = thirdCallArgs[1];
      expect(promptArg).toContain("[Context from previous conversation]");
      expect(promptArg).toContain("help me");
      expect(promptArg.match(/Soul contract:/g) ?? []).toHaveLength(1);
      expect(promptArg.match(/Active model: claude-primary/g) ?? []).toHaveLength(1);
      // Issue #903: invalid-session fresh retry must not duplicate the delegation contract.
      expect(promptArg.match(/Agent Bridge execution contract:/g) ?? []).toHaveLength(1);
    });

    it("falls back to the next model in preference list and retries with context and null sessionId on capacity error", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const runCli = vi.fn()
        .mockResolvedValueOnce(cursorResult("Hello there! I am Claude Sonnet.", "cursor-first"))
        .mockRejectedValueOnce(attachProviderFailureEvidence(new Error("CLI exited with code 1: You've hit your session limit · resets 1pm (Europe/London)"), { promptSubmitted: false }))
        .mockResolvedValueOnce(cursorResult("Successful fallback model retry result", "fallback-session"))
        .mockResolvedValueOnce(cursorResult("Native continuation result", "fallback-session"));
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: ["claude-sonnet-4-6", "claude-opus-4-7"] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          soulContext: "Identity: Weaver",
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("hello")]);
      setGrokSession(db, "100", "session-sonnet-123");
      await engine.handleMessages([makeMessage("do something")]);

      expect(runCli).toHaveBeenCalledTimes(3);
      const thirdCallArgs = runCli.mock.calls[2][1];
      const modelIdx = thirdCallArgs.indexOf("--model");
      expect(modelIdx).not.toBe(-1);
      expect(thirdCallArgs[modelIdx + 1]).toBe("claude-opus-4-7");
      expect(thirdCallArgs.indexOf("--resume")).toBe(-1);
      const promptArg = thirdCallArgs[1];
      expect(promptArg).toContain("[Context from previous conversation]");
      expect(promptArg).toContain("User: hello");
      expect(promptArg).toContain("Assistant: Hello there! I am Claude Sonnet.");
      expect(promptArg).toContain("do something");
      expect(promptArg.match(/Soul contract:/g) ?? []).toHaveLength(1);
      expect(promptArg.match(/Active model: claude-opus-4-7/g) ?? []).toHaveLength(1);

      await engine.handleMessages([makeMessage("continue after fallback")]);
      const continuationArgs = runCli.mock.calls[3][1];
      const continuationPrompt = continuationArgs[1];
      expect(continuationPrompt).not.toContain("Soul contract:");
      expect(continuationPrompt).not.toContain("Active model:");
      expect(continuationPrompt).not.toContain("[Context from previous conversation]");
      expect(continuationPrompt).toContain("continue after fallback");
    });
  });

  function makeGroupMessage(text: string, userId = 42, chatId = 100, threadId = 7): TelegramMessage {
    return {
      message_id: Math.floor(Math.random() * 10000),
      chat: { id: chatId, type: "supergroup" },
      from: { id: userId, first_name: "Test" },
      message_thread_id: threadId,
      text,
    };
  }

  describe("topic-routed generated files and callbacks", () => {
    it("uses the topic-aware chatKey for output dirs and uploads files back to the originating thread", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      let runOutputDir = "";
      const runCli = vi.fn().mockImplementation(async (_command: string, args: string[]) => {
        const promptArg = args[1];
        const match = String(promptArg).match(/save it to (\/tmp\/bridge-out\/\S+)/);
        expect(match?.[1]).toMatch(/^\/tmp\/bridge-out\/cursor-100:7-[0-9a-f-]+$/);
        runOutputDir = match![1];
        await import("node:fs/promises").then(({ writeFile }) => writeFile(join(match![1], "chart.png"), "PNG"));
        return cursorResult("done");
      });
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "cursor",
          botConfig: { command: "cursor", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeGroupMessage("make a chart")]);
      expect(client.sendPhoto).toHaveBeenCalledOnce();
      expect(client.sendPhoto.mock.calls[0][0]).toBe(100);
      expect(client.sendPhoto.mock.calls[0][1]).toBe(join(runOutputDir, "chart.png"));
      expect(client.sendPhoto.mock.calls[0][3]).toEqual({ message_thread_id: "7" });
    });

    it("sends callback confirmation messages to the callback's source thread", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const { replaceAcpSessionConfigSnapshot, clearAcpSessionConfigSnapshot } = await import("../src/acp/sessionConfig.js");
      const { buildAcpTelegramConfigCallbackData } = await import("../src/acp/telegramConfigCallback.js");
      replaceAcpSessionConfigSnapshot("codex", [{
        id: "model",
        category: "model",
        type: "select",
        currentValue: "gpt-5.5",
        options: [{ value: "gpt-5.5", name: "GPT-5.5" }],
      }]);
      try {
        const client = makeMockClient();
        const engine = new BridgeEngine(
          {
            surfaceIdentity: "test",
            kind: "codex",
            botConfig: { command: "codex", modelPreference: ["gpt-5.5"] },
            allowedUserIds: new Set(["42"]),
            executionMode: "safe",
            pollIntervalMs: 1000, workingDir: process.cwd(),
            fullConfig: makeFullConfig(dbPath),
          },
          db,
          client,
          {},
        );

        await engine.handleCallback({
          id: "cb-1",
          from: { id: 42, first_name: "Test" },
          message: { message_id: 123, chat: { id: 100, type: "supergroup" }, message_thread_id: 7 },
          data: buildAcpTelegramConfigCallbackData("codex", "model", "gpt-5.5"),
        });

        const confirmation = client.sendMessage.mock.calls.find((call: any[]) => call[0]?.text?.includes("Model set"));
        expect(confirmation?.[0]).toMatchObject({ chat_id: 100, message_thread_id: 7 });
      } finally {
        clearAcpSessionConfigSnapshot("codex");
      }
    });

    it("rejects stale native Grok settings callbacks instead of writing ACP values", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          fullConfig: makeFullConfig(dbPath),
        },
        db,
        client,
        {},
      );

      await engine.handleCallback({
        id: "cb-stale-grok",
        from: { id: 42, first_name: "Test" },
        message: { message_id: 123, chat: { id: 100, type: "private" } },
        data: "model:grok:stale-native-value",
      });

      expect(client.answerCallbackQuery.mock.calls[0][0]).toMatchObject({
        text: "This settings button has expired. Open the settings again.",
      });
      expect(db.getSetting("grok")).toBeNull();
    });

    it("rejects stale native Cursor settings callbacks instead of writing ACP values", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "cursor",
          botConfig: { command: "cursor-agent", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          fullConfig: makeFullConfig(dbPath),
        },
        db,
        client,
        {},
      );

      await engine.handleCallback({
        id: "cb-stale-cursor",
        from: { id: 42, first_name: "Test" },
        message: { message_id: 123, chat: { id: 100, type: "private" } },
        data: "model:cursor:stale-native-value",
      });

      expect(client.answerCallbackQuery.mock.calls[0][0]).toMatchObject({
        text: "This settings button has expired. Open the settings again.",
      });
      expect(db.getSetting("cursor")).toBeNull();
    });
  });

  describe("/stop in a supergroup thread", () => {
    it("clears the pending queue for the thread-aware key so the next queued message gets position 1", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const threadKey = "100:7";
      db.acquireLock("test", threadKey);
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          busyMessageMode: "queue",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        {},
      );

      await engine.handleMessages([makeGroupMessage("first message")]);
      expect(db.pendingMsgCount("test", threadKey)).toBe(1);
      client.sendMessage.mockClear();
      await engine.handleUpdate({ update_id: 2, message: makeGroupMessage("/stop") });
      expect(db.pendingMsgCount("test", threadKey)).toBe(0);
      client.sendMessage.mockClear();
      await engine.handleMessages([makeGroupMessage("second message")]);
      expect(db.pendingMsgCount("test", threadKey)).toBe(1);
      expect(client.sendMessage.mock.calls.some((c: any[]) => c[0]?.text?.includes("Queued"))).toBe(false);
    });

    it("sends the abort confirmation into the correct thread", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          busyMessageMode: "queue",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        {},
      );

      await engine.handleUpdate({ update_id: 1, message: makeGroupMessage("/stop") });
      expect(client.sendMessage).toHaveBeenCalledOnce();
      const body = client.sendMessage.mock.calls[0][0];
      expect(body.text).toContain("aborted");
      expect(body.message_thread_id).toBe("7");
    });
  });

  describe("thread vs non-thread parity", () => {
    it("replaces a current Agy CLI conversation only under the originating topic key", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const staleId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      const replacementId = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
      const topicKey = "100:7";
      db.putAcpSessionBinding({
        surfaceIdentity: "test",
        conversationId: topicKey,
        providerId: "agy@cli:1.6.4",
        acpSessionId: staleId,
        runId: null,
      });
      const runProviderInvocation = vi.fn().mockResolvedValue({
        text: "native topic response",
        sessionId: replacementId,
      });
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "antigravity",
          botConfig: { command: "agy", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        { runProviderInvocation },
      );

      await engine.handleMessages([makePrivateTopicMessage("resume topic", 7)]);
      expect(runProviderInvocation.mock.calls[0][4].sessionId).toBe(staleId);
      expect(db.getAcpSessionBinding({ surfaceIdentity: "test", chatKey: topicKey }, "agy@cli:1.6.4")?.acpSessionId).toBe(replacementId);
      expect(db.getAcpSessionBinding({ surfaceIdentity: "test", chatKey: "100" }, "agy@cli:1.6.4")).toBeNull();
      expect(client.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        chat_id: 100,
        message_thread_id: "7",
        text: expect.stringContaining("native topic response"),
      }));
    });

    it("stores session under flat chatId for private chat messages", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const rawOutput = cursorResult("done", "private-session-xyz");
      const runCliAsync = vi.fn().mockImplementation(async (_command: string, _args: string[], _cwd: string, options: any) => {
        const ctx = options.eventContext;
        options.onEvent?.(eventType.runStarted({ ...ctx, command: "grok", cwd: "/", model: null }));
        options.onEvent?.(eventType.textDelta({ ...ctx, text: rawOutput, source: "stdout" }));
        options.onEvent?.(eventType.runCompleted({ ...ctx, text: rawOutput, sessionId: null }));
        return { text: rawOutput };
      });
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCliAsync),
      );

      await engine.handleMessages([makeMessage("hello from private")]);
      const flatKey = "100";
      expect(getGrokSession(db, flatKey)).toBe("private-session-xyz");
      expect(getGrokSession(db, "100:undefined:42")).toBeNull();
    });

    it("private chat /stop clears the queue for the flat chat key", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const flatKey = "100";
      db.acquireLock("test", flatKey);
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          busyMessageMode: "queue",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        {},
      );

      await engine.handleMessages([makeMessage("first message")]);
      expect(db.pendingMsgCount("test", flatKey)).toBe(1);
      client.sendMessage.mockClear();
      await engine.handleUpdate({ update_id: 2, message: makeMessage("/stop") });
      expect(db.pendingMsgCount("test", flatKey)).toBe(0);
      client.sendMessage.mockClear();
      await engine.handleMessages([makeMessage("second message")]);
      expect(db.pendingMsgCount("test", flatKey)).toBe(1);
      expect(client.sendMessage.mock.calls.some((c: any[]) => c[0]?.text?.includes("Queued"))).toBe(false);
    });

    it("two messages in the same thread queue behind each other", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const threadKey = "100:7";
      db.acquireLock("test", threadKey);
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          busyMessageMode: "queue",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        {},
      );

      await engine.handleMessages([makeGroupMessage("msg one", 42, 100, 7)]);
      expect(db.pendingMsgCount("test", threadKey)).toBe(1);
      await engine.handleMessages([makeGroupMessage("msg two", 42, 100, 7)]);
      expect(db.pendingMsgCount("test", threadKey)).toBe(2);
      expect(client.sendMessage.mock.calls.some((c: any[]) => c[0]?.text?.includes("Queued"))).toBe(false);
    });

    it("a message in a different thread is not blocked by a lock held in thread 7", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const thread7Key = "100:7";
      db.acquireLock("test", thread7Key);
      const runCliAsync = vi.fn().mockImplementation(async (_command: string, _args: string[], _cwd: string, options: any) => {
        const ctx = options.eventContext;
        options.onEvent?.(eventType.runStarted({ ...ctx, command: "grok", cwd: "/", model: null }));
        options.onEvent?.(eventType.textDelta({ ...ctx, text: "hi", source: "stdout" }));
        options.onEvent?.(eventType.runCompleted({ ...ctx, text: "hi", sessionId: null }));
        return { text: "hi" };
      });
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCliAsync),
      );

      await engine.handleMessages([makeGroupMessage("msg in thread 8", 42, 100, 8)]);
      expect(runCliAsync).toHaveBeenCalledOnce();
      const queuedMsg = client.sendMessage.mock.calls.find((c: any[]) => c[0]?.text?.includes("Queued"));
      expect(queuedMsg).toBeUndefined();
    });
  });

  describe("session stored under topic-aware key after execution", () => {
    it("stores session under chatId:threadId for supergroup topic messages", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const rawOutput = cursorResult("done", "thread-session-abc");
      const runCliAsync = vi.fn().mockImplementation(async (_command: string, _args: string[], _cwd: string, options: any) => {
        const ctx = options.eventContext;
        options.onEvent?.(eventType.runStarted({ ...ctx, command: "grok", cwd: "/", model: null }));
        options.onEvent?.(eventType.textDelta({ ...ctx, text: rawOutput, source: "stdout" }));
        options.onEvent?.(eventType.runCompleted({ ...ctx, text: rawOutput, sessionId: null }));
        return { text: rawOutput };
      });
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCliAsync),
      );

      await engine.handleMessages([makeGroupMessage("hello from thread")]);
      const threadKey = "100:7";
      const flatKey = "100";
      expect(getGrokSession(db, threadKey)).toBe("thread-session-abc");
      expect(getGrokSession(db, flatKey)).toBeNull();
    });

    it("drains queued supergroup topic messages with the original topic key", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const rawOutput = cursorResult("done", "queued-topic-session");
      const runCliAsync = vi.fn().mockImplementation(async (_command: string, _args: string[], _cwd: string, options: any) => {
        const ctx = options.eventContext;
        options.onEvent?.(eventType.runStarted({ ...ctx, command: "grok", cwd: "/", model: null }));
        options.onEvent?.(eventType.textDelta({ ...ctx, text: rawOutput, source: "stdout" }));
        options.onEvent?.(eventType.runCompleted({ ...ctx, text: rawOutput, sessionId: null }));
        return { text: rawOutput };
      });
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCliAsync),
      );

      const topicKey = "100:7";
      const blockingHandle = db.acquireLock("test", topicKey)!;
      await engine.handleMessages([makeGroupMessage("queued topic message", 42, 100, 7)]);
      db.unlock(blockingHandle);
      await engine.recoverPendingQueues();

      expect(runCliAsync).toHaveBeenCalledOnce();
      expect(getGrokSession(db, topicKey)).toBe("queued-topic-session");
      expect(getGrokSession(db, "100")).toBeNull();
    });

    it("calls onAfterExecute hook with correct parameters on successful prompt execution", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const runCli = vi.fn().mockResolvedValue(cursorResult("CLI execution output"));
      const afterExecute = vi.fn();
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          hooks: { onAfterExecute: afterExecute },
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("run testing command")]);
      expect(runCli).toHaveBeenCalledOnce();
      expect(afterExecute).toHaveBeenCalledOnce();
      expect(afterExecute.mock.calls[0][0]).toBe("run testing command");
      expect(afterExecute.mock.calls[0][1]).toBe("CLI execution output");
      expect(afterExecute.mock.calls[0][2]).toEqual({ chatId: 100, chatKey: "100", threadId: undefined });
    });
  });

  describe("Agent Bridge context helper affordance", () => {
    it("injects helper env and prompt affordance when retained turns exist", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      db.addConvTurn("100", "user", "remember work item #16", "grok");

      let capturedPrompt = "";
      let capturedContextEnv: Record<string, string> | undefined;
      const runCli = vi.fn().mockImplementation(async (_cmd: string, args: string[], _cwd: string, options: any) => {
        capturedPrompt = args[1];
        capturedContextEnv = options.contextEnv;
        requestAgentBridgeOutcome(["complete", "--evidence", "context inspected"], options.contextEnv);
        return cursorResult("done");
      });
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          fullConfig: makeFullConfig(dbPath),
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("what was the work item?")]);
      expect(capturedContextEnv).toMatchObject({
        AGENT_BRIDGE_CONTEXT_AVAILABLE: "1",
        AGENT_BRIDGE_CHAT_KEY: "100",
      });
      expect(capturedContextEnv?.AGENT_BRIDGE_CONTEXT_COMMAND).toContain("agent-bridge-context");
      expect(capturedPrompt).toContain("[Agent Bridge context]");
      expect(capturedPrompt).toContain("$AGENT_BRIDGE_CONTEXT_COMMAND");
      expect(capturedPrompt).toContain("--recent 20");
      expect(capturedPrompt).toContain("--search");
      expect(capturedPrompt).toContain("remember work item #16");
      expect(capturedPrompt).not.toContain("Current objective:");
    });

    it("exposes the outcome command on fresh and resumed ordinary turns", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const capturedPrompts: string[] = [];
      const capturedContextEnvs: Array<Record<string, string> | undefined> = [];
      const runCli = vi.fn().mockImplementation(async (_cmd: string, args: string[], _cwd: string, options: any) => {
        capturedPrompts.push(args[1]);
        capturedContextEnvs.push(options.contextEnv);
        requestAgentBridgeOutcome(["complete", "--evidence", "turn complete"], options.contextEnv);
        return cursorResult("done", "continuation-session");
      });
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          fullConfig: makeFullConfig(dbPath),
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("hello")]);
      await engine.handleMessages([makeMessage("continue")]);

      expect(capturedContextEnvs).toHaveLength(2);
      for (const capturedContextEnv of capturedContextEnvs) expect(capturedContextEnv).toMatchObject({
        AGENT_BRIDGE_CHAT_KEY: "100",
        AGENT_BRIDGE_PROVIDER: "grok",
      });
      for (const capturedContextEnv of capturedContextEnvs) {
        expect(capturedContextEnv?.AGENT_BRIDGE_RUN_ID).toBeTruthy();
        expect(capturedContextEnv?.AGENT_BRIDGE_OUTCOME_COMMAND).toContain("bin/agent-bridge-outcome");
        expect(capturedContextEnv?.AGENT_BRIDGE_WAIT_SCRIPT).toBeUndefined();
      }
      const [fresh, resumed] = capturedPrompts;
      expect(fresh.match(/\[Agent Bridge outcome\]/g)).toHaveLength(1);
      expect(fresh.match(/Agent Bridge execution contract:/g)).toHaveLength(1);
      expect(resumed.match(/\[Agent Bridge execution reminder\]/g)).toHaveLength(1);
      expect(resumed).not.toContain("[Agent Bridge outcome]");
      expect(fresh).toContain("$AGENT_BRIDGE_OUTCOME_COMMAND");
      for (const obligation of ["MUST call the outcome command", "Working scratchpad (when AGENT_BRIDGE_SCRATCH_COMMAND"]) {
        expect(fresh.split(obligation)).toHaveLength(2);
      }
      expect(fresh.indexOf("MUST call the outcome command")).toBeLessThan(fresh.indexOf("external audience"));
      expect(fresh.indexOf("external audience")).toBeLessThan(fresh.indexOf("Summarize outcomes"));
      for (const capturedPrompt of capturedPrompts) {
        expect(capturedPrompt).toContain("AGENT_BRIDGE_OUTCOME_COMMAND");
        expect(capturedPrompt).toContain("continue --after-seconds N");
        expect(capturedPrompt).toContain("list-continuations");
        expect(capturedPrompt).toContain("cancel-continuation ID --reason");
        for (const obligation of ["Use continue only for a bounded external or timed wait", "ACP end_turn is not objective completion", "continue --at"]) {
          expect(capturedPrompt.split(obligation)).toHaveLength(2);
        }
        expect(capturedPrompt).not.toContain("AGENT_BRIDGE_WAIT_SCRIPT");
        expect(capturedPrompt).not.toContain("node_modules/.bin/tsx");
      }
      expect(capturedPrompts[0]).not.toContain("[Agent Bridge context]");
      expect(capturedPrompts[1]).not.toContain("[Agent Bridge context]");
    });

    it.each([[false, false, false, false], [true, false, false, false], [false, true, false, false], [false, false, true, false], [false, false, false, true]])("binds genuine topic messages and their ordinary wake to current native authority (queued=%s revoked=%s queuedWake=%s workspaceChanged=%s)", async (queued, revoked, queuedWake, workspaceChanged) => {
      const { buildTelegramRunContinuationTurn, claimDueRunContinuation, listRunContinuations } = await import("../src/runContinuation.js");
      const { requestWorkstreamCollaboration } = await import("../src/workstreamCollaboration.js");
      const surfaceIdentity = "telegram:interactive", chatKey = "-100:17";
      const advertised: boolean[] = [];
      const accepted: boolean[] = [];
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const runCli = vi.fn().mockImplementation(async (_cmd: string, _args: string[], _cwd: string, options: any) => {
        const index = advertised.length;
        const env = options.contextEnv;
        advertised.push(Boolean(env?.AGENT_BRIDGE_WORKSTREAM_COMMAND));
        if (index === 2 && (revoked || workspaceChanged)) {
          expect(() => requestWorkstreamCollaboration(["list"], env)).toThrow();
          accepted.push(false);
        } else {
          requestWorkstreamCollaboration(["list"], env);
          accepted.push(true);
        }
        if (index === 0 && queued) await gate;
        if (index === 1) {
          requestAgentBridgeOutcome(["continue", "--after-seconds", "5", "--reason", "finish pending work"], env);
        } else {
          requestAgentBridgeOutcome(["complete", "--evidence", "turn complete"], env);
        }
        return cursorResult("done", "native-topic-session");
      });
      const createEngine = (workingDir = process.cwd()) => new BridgeEngine({
        surfaceIdentity, kind: "grok", botConfig: { command: "grok", modelPreference: [] },
        allowedUserIds: new Set(["42", "43"]), busyMessageMode: "queue",
        executionMode: "safe", pollIntervalMs: 1000, workingDir,
        fullConfig: makeFullConfig(dbPath),
      }, db, makeMockClient(), acpEngineExec(runCli));
      const engine = createEngine();
      const turn = { surfaceIdentity, chatKey, actorId: "42", messageId: "native-1", text: "first",
        delivery: { chatId: -100, chatType: "supergroup" }, threadId: "17", attachments: [] };
      const actorDir = mkdtempSync(join(tmpdir(), "native-actors-"));
      const actorFile = join(actorDir, "actors.env");
      writeFileSync(actorFile, "TELEGRAM_ALLOWED_USER_IDS=43,42\n");
      vi.stubEnv("BRIDGE_TELEGRAM_ACTOR_FILES", actorFile);
      vi.stubEnv("BRIDGE_CURRENT_RELEASE_DIR", process.cwd());
      vi.stubEnv("AGENT_BRIDGE_INSTALLATION_ID", undefined);
      vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "43,42");
      try {
        const first = engine.handleInteractiveTurn(turn);
        await vi.waitFor(() => expect(advertised).toHaveLength(1));
        if (queued) {
          await expect(engine.handleInteractiveTurn({ ...turn, messageId: "native-2", text: "second" })).resolves.toBe("queued");
          release();
          await first;
          await engine.recoverPendingQueues();
        } else {
          await first;
          await engine.handleInteractiveTurn({ ...turn, messageId: "native-2", text: "second" });
        }
        expect(advertised).toEqual([true, true]);
        const wake = listRunContinuations(db, surfaceIdentity).find(w => w.state === "pending")!;
        expect(wake.nativeActor).toEqual({ actorId: "42", workspace: process.cwd() });
        expect(wake.delivery).toMatchObject({ chatId: "-100", chatType: "supergroup", threadId: "17" });
        const claim = claimDueRunContinuation(db, wake.id, Date.parse(wake.dueAt) + 1)!;
        expect(claim).toBeTruthy();
        const successor = buildTelegramRunContinuationTurn(claim, "43");
        expect(successor.actorId).toBe("42");
        if (revoked) writeFileSync(actorFile, "TELEGRAM_ALLOWED_USER_IDS=43\n");
        const successorEngine = workspaceChanged ? createEngine(actorDir) : engine;
        if (queuedWake) {
          const lock = db.acquireLock(surfaceIdentity, chatKey)!;
          expect(await engine.handleInteractiveTurn(successor)).toBe("queued");
          db.unlock(lock);
        } else {
          await successorEngine.handleInteractiveTurn(successor);
        }
        await engine.recoverPendingQueues();
        expect(advertised).toEqual([true, true, !revoked && !workspaceChanged]);
        expect(accepted).toEqual([true, true, !revoked && !workspaceChanged]);
      } finally {
        release();
        vi.unstubAllEnvs();
        rmSync(actorDir, { recursive: true, force: true });
      }
    });

    it.each([[false, false], [true, false], [false, true]])("preserves admitted native actor across provider capacity recovery (revoked=%s workspaceChanged=%s)", async (revoked, workspaceChanged) => {
      const { claimDueRunContinuation, listRunContinuations } = await import("../src/runContinuation.js");
      const { requestWorkstreamCollaboration } = await import("../src/workstreamCollaboration.js");
      const surfaceIdentity = "telegram:interactive", chatKey = "-100:17";
      const actorDir = mkdtempSync(join(tmpdir(), "capacity-actors-"));
      const actorFile = join(actorDir, "actors.env");
      writeFileSync(actorFile, "TELEGRAM_ALLOWED_USER_IDS=43,42\n");
      vi.stubEnv("BRIDGE_TELEGRAM_ACTOR_FILES", actorFile);
      vi.stubEnv("BRIDGE_CURRENT_RELEASE_DIR", process.cwd());
      vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "43,42");
      const advertised: boolean[] = [];
      const runCli = vi.fn().mockImplementation(async (_cmd: string, _args: string[], _cwd: string, options: any) => {
        const env = options.contextEnv;
        advertised.push(Boolean(env?.AGENT_BRIDGE_WORKSTREAM_COMMAND));
        if (advertised.length === 1) {
          requestWorkstreamCollaboration(["list"], env);
          throw attachProviderFailureEvidence(new Error("MODEL_CAPACITY_EXHAUSTED"), { promptSubmitted: false });
        }
        if (revoked || workspaceChanged) expect(() => requestWorkstreamCollaboration(["list"], env)).toThrow();
        else requestWorkstreamCollaboration(["list"], env);
        requestAgentBridgeOutcome(["complete", "--evidence", "turn complete"], env);
        return cursorResult("done", "capacity-native-session");
      });
      const createEngine = (workingDir = process.cwd()) => new BridgeEngine({
        surfaceIdentity, kind: "grok", botConfig: { command: "grok", modelPreference: [] },
        allowedUserIds: new Set(["43", "42"]), busyMessageMode: "queue",
        executionMode: "safe", pollIntervalMs: 1000, workingDir,
        fullConfig: makeFullConfig(dbPath),
      }, db, makeMockClient(), acpEngineExec(runCli));
      const engine = createEngine();
      try {
        const result = await engine.handleInteractiveTurn({
          surfaceIdentity, chatKey, actorId: "42", messageId: "capacity-native-1", text: "work",
          delivery: { chatId: -100, chatType: "supergroup" }, threadId: "17", attachments: [],
        }, {
          providers: ["grok"], available: () => true, engineForProvider: () => engine,
          deferCapacity: true, notify: () => {}, onFallback: () => {},
        });
        expect(result).toBe("queued");
        const wake = listRunContinuations(db, surfaceIdentity).find(w => w.capacityWait && w.state === "pending")!;
        expect(wake.nativeActor).toEqual({ actorId: "42", workspace: process.cwd() });
        expect(wake.delivery).toMatchObject({ chatId: "-100", chatType: "supergroup", threadId: "17" });
        const claim = claimDueRunContinuation(db, wake.id, Date.parse(wake.dueAt) + 1)!;
        expect(claim.claimToken).toBeTruthy();
        if (revoked) writeFileSync(actorFile, "TELEGRAM_ALLOWED_USER_IDS=43\n");
        await (workspaceChanged ? createEngine(actorDir) : engine).recoverPendingQueue(chatKey, claim.id, claim.claimToken);
        expect(advertised).toEqual([true, !revoked && !workspaceChanged]);
      } finally {
        vi.unstubAllEnvs();
        rmSync(actorDir, { recursive: true, force: true });
      }
    });

    it("does not offer ordinary continuation to outward ACP without an unattended owner", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const capturedPrompts: string[] = [];
      const capturedContextEnvs: Array<Record<string, string> | undefined> = [];
      const runCli = vi.fn().mockImplementation(async (_cmd: string, args: string[], _cwd: string, options: any) => {
        capturedPrompts.push(args[1]);
        capturedContextEnvs.push(options.contextEnv);
        return cursorResult("done", "outward-session");
      });
      const engine = new BridgeEngine({
        surfaceIdentity: "acp:outward",
        kind: "grok",
        botConfig: { command: "grok", modelPreference: [] },
        allowedUserIds: new Set(["42"]),
        executionMode: "safe",
        pollIntervalMs: 1000,
        workingDir: process.cwd(),
        fullConfig: makeFullConfig(dbPath),
        allowRunContinuations: false,
      }, db, makeMockClient(), acpEngineExec(runCli));

      await engine.handleMessages([makeMessage("hello")]);

      expect(capturedContextEnvs.length).toBeGreaterThan(0);
      expect(capturedContextEnvs.every((env) => env?.AGENT_BRIDGE_WAIT_COMMAND === undefined)).toBe(true);
      expect(capturedContextEnvs.every((env) => env?.AGENT_BRIDGE_OUTCOME_COMMAND === undefined)).toBe(true);
      expect(capturedPrompts.every((prompt) => !prompt.includes("[Agent Bridge continuation]"))).toBe(true);
      expect(capturedPrompts.every((prompt) => !prompt.includes("[Agent Bridge outcome]"))).toBe(true);
    });
  });

  describe("/reset command", () => {
    it("restarts only the scoped session and preserves retained turns and retired summaries", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();

      db.addConvTurn("100", "user", "important context");
      db.addConvSummary("100", 1, 1, "Current objective:\n- important work");
      db.addConvTurn("200", "user", "other conversation context");
      db.addConvSummary("200", 2, 2, "Current objective:\n- other work");
      setGrokSession(db, "100", "existing-session");
      setGrokSession(db, "200", "other-session");

      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
      );

      await engine.handleMessages([makeMessage("/reset")]);
      expect(db.getRecentConvTurns("100", 10, undefined, "test").map((turn) => turn.text)).toEqual(["important context"]);
      expect(db.getConvStatus("100", "test").latestSummaryAt).toBeNull();
      expect(db.getLatestConvSummary("100")?.summary_md).toContain("important work");
      expect(getGrokSession(db, "100")).toBeNull();
      expect(db.getConvStatus("200", "test").turnCount).toBe(1);
      expect(db.getLatestConvSummary("200")?.summary_md).toContain("other work");
      expect(getGrokSession(db, "200")).toBe("other-session");
    });

    it("resumes the old session before reset, then starts and resumes a fresh session with retained context", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      db.addConvTurn("100", "user", "prior context");
      db.addConvSummary("100", 1, 1, "Current objective:\n- prior work");
      setGrokSession(db, "100", "existing-session");

      const invocations: string[][] = [];
      const runCli = vi.fn().mockImplementation(async (_cmd: string, args: string[]) => {
        invocations.push(args);
        const resumeAt = args.indexOf("--resume");
        return cursorResult("done", resumeAt >= 0 ? args[resumeAt + 1] : "new-session");
      });
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: ["claude-primary"] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
          soulContext: "Identity: Weaver",
          workspaceContext: "Role: Farstax control-plane agent",
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("hello before reset")]);
      expect(invocations[0]).toContain("--resume");
      expect(invocations[0][invocations[0].indexOf("--resume") + 1]).toBe("existing-session");
      const before = db.getRecentConvTurns("100", 20, undefined, "test");
      await engine.handleMessages([makeMessage("/reset")]);
      expect(getGrokSession(db, "100")).toBeNull();
      expect(db.getRecentConvTurns("100", 20, undefined, "test")).toEqual(before);
      await engine.handleMessages([makeMessage("hello after reset")]);
      expect(invocations[1]).not.toContain("--resume");
      expect(getGrokSession(db, "100")).toBe("new-session");
      const capturedPrompt = invocations[1][1];
      expect(capturedPrompt).toContain("prior context");
      expect(capturedPrompt).not.toContain("Current objective:");
      expect(capturedPrompt).toContain("[Managed workspace context]");
      expect(capturedPrompt).toContain("Role: Farstax control-plane agent");
      expect(capturedPrompt).toContain("Soul contract:");
      expect(capturedPrompt).toContain("Active model: claude-primary");
      expect(capturedPrompt).toContain("Response contract:");
      expect(capturedPrompt).toContain("hello after reset");
      await engine.handleMessages([makeMessage("next ordinary turn")]);
      expect(invocations[2]).toContain("--resume");
      expect(invocations[2][invocations[2].indexOf("--resume") + 1]).toBe("new-session");
      expect(db.getRecentConvTurns("100", 20, undefined, "test").slice(0, before.length)).toEqual(before);
    });
  });

  describe("group/topic chat run persistence", () => {
    function makeSupergroupTopicMessage(text: string, chatId: number, threadId: number, userId = 42): TelegramMessage {
      return {
        message_id: Math.floor(Math.random() * 10000),
        chat: { id: chatId, type: "supergroup" },
        from: { id: userId, first_name: "Test" },
        text,
        message_thread_id: threadId,
      };
    }

    it("persists bridge_runs, bridge_events, and conversation_turns for a supergroup forum-topic run", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const chatId = -1004366290625;
      const threadId = 1458;
      const chatKey = `${chatId}:${threadId}`;
      // Faithfully mirror cliSupervisor.runSupervisedProcess(), which emits
      // run.started via options.onEvent before the process resolves.
      const runCli = vi.fn().mockImplementation(async (_cmd: string, _args: string[], _cwd: string, options: any) => {
        if (options?.eventContext) {
          options.onEvent?.(eventType.runStarted({ ...options.eventContext, command: "grok", cwd: "/", model: null }));
        }
        return cursorResult("topic answer", "topic-session");
      });
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeSupergroupTopicMessage("hello from the topic", chatId, threadId)]);

      const runs = db.raw.prepare("SELECT run_id, chat_id, bot, status, final_text_preview FROM bridge_runs WHERE chat_id = ?").all(chatKey) as Array<{ run_id: string; chat_id: string; bot: string; status: string; final_text_preview: string }>;
      expect(runs).toHaveLength(1);
      expect(runs[0].status).toBe("done");
      expect(runs[0].final_text_preview).toBe("topic answer");

      const events = db.raw.prepare("SELECT type FROM bridge_events WHERE run_id = ? ORDER BY seq ASC").all(runs[0].run_id) as Array<{ type: string }>;
      expect(events.map((e) => e.type)).toEqual(["run.started", "run.completed"]);

      const turns = db.raw.prepare("SELECT role, text FROM conversation_turns WHERE chat_key = ? ORDER BY id ASC").all(chatKey) as Array<{ role: string; text: string }>;
      expect(turns).toHaveLength(2);
      expect(turns[0]).toMatchObject({ role: "user", text: "hello from the topic" });
      expect(turns[1]).toMatchObject({ role: "assistant", text: "topic answer" });

      expect(client.sendMessage.mock.calls.at(-1)?.[0].text).toBe("topic answer");
    });

    it("does not regress private DM persistence alongside a topic run", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const runCli = vi.fn().mockResolvedValue(cursorResult("dm answer", "dm-session"));
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("hello from DM")]);

      const runs = db.raw.prepare("SELECT run_id, status, final_text_preview FROM bridge_runs WHERE chat_id = ?").all("100") as Array<{ run_id: string; status: string; final_text_preview: string }>;
      expect(runs).toHaveLength(1);
      expect(runs[0].status).toBe("done");
      expect(runs[0].final_text_preview).toBe("dm answer");

      const turns = db.raw.prepare("SELECT role, text FROM conversation_turns WHERE chat_key = ? ORDER BY id ASC").all("100") as Array<{ role: string; text: string }>;
      expect(turns).toHaveLength(2);
    });
  });

  describe("conversation-turn write failure handling", () => {
    it("does not deliver a second error message when persisting the turn fails after the real answer was already sent", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const runCli = vi.fn().mockResolvedValue(cursorResult("the real answer", "real-session"));
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000, workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const addConvTurnSpy = vi.spyOn(db, "addConvTurn").mockImplementationOnce(() => {
        throw new Error("simulated conversation_turns write failure");
      });

      await engine.handleMessages([makeMessage("hello")]);

      // Exactly one delivery: the real answer. No follow-up "❌ ..." message
      // caused by the turn-write failure leaking out as an execution error.
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      expect(client.sendMessage.mock.calls[0][0].text).toBe("the real answer");

      const turnFailureWarnings = warn.mock.calls.filter(([msg]) => String(msg).includes("conversation-turn write"));
      expect(turnFailureWarnings).toHaveLength(1);
      const [message] = turnFailureWarnings[0];
      expect(message).toContain("100");
      expect(message).not.toContain("hello");
      expect(message).not.toContain("the real answer");

      addConvTurnSpy.mockRestore();
      warn.mockRestore();
    });
  });

  describe("post-execution hook and fallback reporting boundaries", () => {
    it("does not re-execute or fall back to an alternate model when post-execution hook throws capacity-shaped error", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      let executionCount = 0;
      const runCli = vi.fn().mockImplementation(async () => {
        executionCount++;
        return cursorResult("executed side effect");
      });
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: ["model-1", "model-2"] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000,
          workingDir: process.cwd(),
          hooks: {
            onAfterExecute: async () => {
              throw new Error("rate limit capacity exhausted");
            },
          },
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      await engine.handleMessages([makeMessage("do work")]);
      expect(executionCount).toBe(1);
      expect(client.sendMessage).toHaveBeenCalled();
      const sentText = client.sendMessage.mock.calls.map(([b]: [any]) => b?.text).join(" ");
      expect(sentText).toContain("Error:");
      expect(sentText).not.toContain("model-2");
    });

    it("settles Run as failed and does not strand running state when the failure notice rejects", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const runCli = vi.fn().mockRejectedValue(attachProviderFailureEvidence(new Error("rate limit reached"), { promptSubmitted: false }));
      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000,
          workingDir: process.cwd(),
        },
        db,
        client,
        acpEngineExec(runCli),
      );

      client.sendMessage.mockRejectedValue(new Error("network partition during failure notice"));
      await engine.handleMessages([makeMessage("do work")]);
      const runs = db.raw.prepare("SELECT * FROM bridge_runs").all() as any[];
      expect(runs).toHaveLength(1);
      expect(runs[0].status).toBe("failed");
    });

    it("settles correlated event receipt as failed when pre-admission hook throws", async () => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = makeMockClient();
      const receipt = db.createEventReceipt({
        event_id: "evt-pre-admission-fail",
        source: "slack",
        event_kind: "message",
        idempotency_key: "test:pre-admission-failure",
        received_at: new Date().toISOString(),
        occurred_at: new Date().toISOString(),
        payload_json: "{}",
        authority_scope: "slack:team:app",
      });
      db.claimEventReceiptDispatch(receipt.id);

      const engine = new BridgeEngine(
        {
          surfaceIdentity: "test",
          kind: "grok",
          botConfig: { command: "grok", modelPreference: [] },
          allowedUserIds: new Set(["42"]),
          executionMode: "safe",
          pollIntervalMs: 1000,
          workingDir: process.cwd(),
          hooks: {
            onBeforeExecute: async () => {
              throw new Error("pre-admission hook validation failed");
            },
          },
        },
        db,
        client,
      );

      const outcome = await engine.handleInteractiveTurn({
        surfaceIdentity: "test",
        chatKey: "100",
        actorId: "42",
        messageId: "991",
        text: "hello",
        scheduledOccurrenceKey: `event-receipt:${receipt.id}`,
        delivery: { chatId: 100, chatType: "private" },
        attachments: [],
      });

      expect(outcome).toBe("failed");
      const settled = db.getEventReceipt(receipt.id);
      expect(settled?.status).toBe("failed");
      expect(settled?.error_class).toBe("pre_admission_failed");
    });
  });
});

function message(text: string) {
  return {
    message_id: Math.random(),
    chat: { id: 100, type: "private" },
    from: { id: 42, first_name: "T" },
    message_thread_id: 7,
    text,
  } as any;
}

function client() {
  return {
    sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }),
    sendChatAction: vi.fn().mockResolvedValue({ ok: true }),
    sendPhoto: vi.fn(),
    sendDocument: vi.fn(),
    getUpdates: vi.fn(),
    setMyCommands: vi.fn(),
    answerCallbackQuery: vi.fn(),
    editMessageText: vi.fn(),
  } as any;
}

function options(mode: "augment" | "interrupt", hooks: any = {}) {
  return {
    surfaceIdentity: "telegram:interactive",
    kind: "cursor",
    botConfig: { command: "cursor", modelPreference: [] },
    allowedUserIds: new Set(["42"]),
    executionMode: "safe" as const,
    busyMessageMode: mode,
    pollIntervalMs: 1000, workingDir: process.cwd(),
    hooks,
  };
}

function signal() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function waitForFile(path: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  await shutdownCliProcessesAndWait();
  vi.restoreAllMocks();
});

describe("augment lifecycle review regressions", () => {
  it("explicit interrupt runs only the interrupting prompt", async () => {
    const dbPath = join(tmpdir(), `interrupt-latest-${Date.now()}-${Math.random()}.sqlite`);
    const ready = join(tmpdir(), `interrupt-latest-ready-${Date.now()}-${Math.random()}`);
    const db = openDb(dbPath);
    const c = client();
    const prompts: string[] = [];
    const mockRunCli = vi.fn()
      .mockImplementationOnce((_command, _args, cwd, cliOptions) => runCli(
        process.execPath,
        ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(()=>{},10000)", ready],
        cwd,
        cliOptions,
      ))
      .mockResolvedValueOnce('{"type":"result","result":"latest result","session_id":"latest-session"}');
    const engine = new BridgeEngine(
      options("interrupt", { onBeforeExecute: async (prompt: string) => { prompts.push(prompt); return prompt; } }),
      db,
      c,
      acpEngineExec(mockRunCli),
    );

    const original = engine.handleMessages([message("cancelled original")]);
    await waitForFile(ready);
    const interrupt = engine.handleMessages([message("latest instruction")]);
    await Promise.all([original, interrupt]);

    // Queued successors pass through the hook at admission and again at claim.
    expect(prompts).toEqual(["cancelled original", "latest instruction", "latest instruction"]);
    expect(mockRunCli).toHaveBeenCalledTimes(2);
    expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
    expect(c.sendMessage.mock.calls.filter((call: any[]) => call[0]?.text === "latest result")).toHaveLength(1);
    db.close();
    rmSync(dbPath, { force: true });
    rmSync(ready, { force: true });
  }, 8_000);

  it("creates no cancellation when augment admission races final delivery", async () => {
    const db = openDb(":memory:");
    const c = client();
    const noticeEntered = signal();
    const noticeGate = signal();
    const finalEntered = signal();
    const finalGate = signal();
    const firstCliStarted = signal();
    let resolveFirstCli!: (value: string) => void;
    const firstCli = new Promise<string>((resolve) => { resolveFirstCli = resolve; });

    c.sendMessage.mockImplementation(async (body: any) => {
      if (body.text === "first final") {
        finalEntered.release();
        await finalGate.promise;
      }
      return { ok: true, result: { message_id: 1 } };
    });

    const prompts: string[] = [];
    const mockRunCli = vi.fn()
      .mockImplementationOnce(async () => {
        firstCliStarted.release();
        return firstCli;
      })
      .mockResolvedValueOnce('{"type":"result","result":"second final","session_id":"second-session"}')
      .mockResolvedValueOnce('{"type":"result","result":"third final","session_id":"third-session"}');
    const engine = new BridgeEngine(
      options("augment", { onBeforeExecute: async (prompt: string) => { prompts.push(prompt); return prompt; } }),
      db,
      c,
      acpEngineExec(mockRunCli),
    );

    // Hold the augment between its admission and its steering attempt until the
    // active turn has reached final delivery.
    const steerQueued = (engine as any)._steerQueued.bind(engine);
    vi.spyOn(engine as any, "_steerQueued").mockImplementation(async (...args: any[]) => {
      noticeEntered.release();
      await noticeGate.promise;
      return steerQueued(...args);
    });

    const first = engine.handleMessages([message("first request")]);
    await firstCliStarted.promise;
    const second = engine.handleMessages([message("second request")]);
    await noticeEntered.promise;
    resolveFirstCli('{"type":"result","result":"first final","session_id":"first-session"}');
    await finalEntered.promise;
    noticeGate.release();
    await second;
    expect((engine as any).laneCoordinator.cancellationCount()).toBe(0);
    finalGate.release();
    await Promise.all([first, second]);

    expect(prompts).toEqual(["first request", "second request", "second request"]);
    expect((engine as any).laneCoordinator.cancellationCount()).toBe(0);
    expect(c.sendMessage.mock.calls.some((call: any[]) => call[0]?.text === "🔄 Updating the active task...")).toBe(false);

    await engine.handleMessages([message("third request")]);
    expect(prompts).toEqual(["first request", "second request", "second request", "third request"]);
    expect(mockRunCli).toHaveBeenCalledTimes(3);
    expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
    db.close();
  }, 8_000);
});
