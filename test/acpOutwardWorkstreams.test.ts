import { attachProviderFailureEvidence } from "../src/providers/failureEvidence.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { connectWithAcpInitialization } from "./support/initializedAcpClient.js";
import { openDb, type BridgeDb } from "../src/db.js";
import { IDLE_UPGRADE_FENCE_KEY, RolloutAdmissionError } from "../src/rolloutAdmissionGate.js";
import { type as eventType } from "../src/events/types.js";
import { getHandoffReason } from "../src/handoffState.js";
import { lookupProviderSession, persistProviderSession } from "../src/providers/sessionRuntime.js";
import { claimDueRunContinuation, linkRunContinuationRun, listRunContinuations, requestRunContinuation, settleRunContinuation } from "../src/runContinuation.js";
import { createScheduledRoutine, listScheduledRoutines, outwardRoutineOwnerKey, scanScheduledRoutines } from "../src/scheduledRoutines.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";
import { OUTWARD_USER_TURN_OPERATION_PREFIX } from "../src/repositories/conversationRepository.js";
import { replyReference, type OutwardReplyReference } from "../src/outwardReplyReference.js";
import { createOutwardAcpAgent, WORKSTREAM_METHODS, type OutwardAcpAgentOptions, type OutwardAcpSessionStore } from "../src/acpServer/app.js";
import { BridgeOutwardAcpPromptExecutor, OUTWARD_ACP_SURFACE } from "../src/acpServer/execution.js";
import type { BotKind } from "../src/types.js";

type Fixture = {
  root: string;
  dbPath: string;
  db: BridgeDb;
  repo: OutwardAcpSessionRepository;
  sessions: OutwardAcpSessionStore;
};

const opened: Fixture[] = [];

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "agent-bridge-workstreams-"));
  const dbPath = join(root, "bridge.sqlite");
  const db = openDb(dbPath, { databaseRole: "interactive" });
  const repo = new OutwardAcpSessionRepository(db.raw);
  const f: Fixture = { root, dbPath, db, repo, sessions: {} as OutwardAcpSessionStore };
  const makeSessions = (): OutwardAcpSessionStore => ({
    create: (session) => f.repo.create(session),
    get: (id) => f.repo.get(id),
    list: (cwd, options) => f.repo.list(cwd, options),
    update: (id, change) => f.repo.update(id, change),
    history: (conversationId) => f.db.getRecentConvTurns(conversationId, 200, undefined, OUTWARD_ACP_SURFACE)
      .map((turn) => ({ role: turn.role as "user" | "assistant", text: turn.text })),
  });
  f.sessions = makeSessions();
  opened.push(f);
  return f;
}

afterEach(() => {
  for (const f of opened.splice(0)) {
    try { f.db.close(); } catch { /* already closed */ }
    rmSync(f.root, { recursive: true, force: true });
  }
});

type Attempt = { provider: BotKind; release?: Promise<void>; fail?: boolean };

function executor(db: BridgeDb, attempts: Attempt[], options: {
  available?: (p: BotKind) => boolean;
  availableProviders?: () => ReadonlySet<BotKind>;
  failCapacityOnce?: BotKind;
  onContextWorkstreamId?: (value: string | undefined) => void;
  onPrompt?: (prompt: string) => void;
} = {}) {
  let n = 0;
  let capacityPending = options.failCapacityOnce;
  const prefix = `run-${++executors}`;
  return new BridgeOutwardAcpPromptExecutor({
    db,
    providerChain: ["codex", "claude"] as const,
    isProviderAvailable: options.available,
    getAvailableProviders: options.availableProviders,
    runId: () => `${prefix}-${++n}`,
    createEngine: (_session, attemptProvider) => ({
      executeSurfaceNeutralTurn: async (input) => {
        options.onContextWorkstreamId?.(input.contextWorkstreamId);
        options.onPrompt?.(input.prompt);
        const attempt: Attempt = { provider: attemptProvider };
        attempts.push(attempt);
        input.collect(eventType.runStarted({
          runId: input.runId,
          bot: attemptProvider,
          chatId: String(input.chatId),
          chatKey: input.chatKey,
          command: `${attemptProvider}-acp`,
          cwd: "/",
          model: null,
        }));
        const gate = pendingGates.shift();
        if (gate) await gate;
        if (failNext) {
          failNext = false;
          throw new Error("provider failed");
        }
        if (capacityPending === attemptProvider) {
          capacityPending = undefined;
          throw attachProviderFailureEvidence(new Error("MODEL_CAPACITY_EXHAUSTED"), { promptSubmitted: false });
        }
        return { text: `answer from ${attemptProvider}`, sessionId: `${attemptProvider}-session`, stopReason: "end_turn" };
      },
    }),
  });
}

function agent(f: Fixture, options: Omit<OutwardAcpAgentOptions, "sessions" | "workspaceRoot"> = {}) {
  return createOutwardAcpAgent({ sessions: f.sessions, workspaceRoot: f.root, ...options });
}

let executors = 0;
let pendingGates: Promise<void>[] = [];
let failNext = false;

async function call<T>(app: ReturnType<typeof createOutwardAcpAgent>, method: string, params: unknown): Promise<T> {
  return connectWithAcpInitialization(acp.client({ name: "desk-test" }), app, (agent) => agent.request<T>(method, params));
}

describe("outward ACP Workstreams (#1101)", () => {
  it("preserves the exact selected quote after a continuation appends to the assistant group", async () => {
    const f = fixture();
    const session = f.repo.create({ sessionId: "reply-growing", conversationId: "acp:reply-growing", cwd: f.root });
    const other = f.repo.create({ sessionId: "reply-foreign", conversationId: "acp:reply-foreign", cwd: f.root });
    f.sessions.historyPage = (conversationId, beforeId, limit = 50) =>
      f.db.getConvHistoryPage(conversationId, limit, beforeId, OUTWARD_ACP_SURFACE);
    const prompts: string[] = [], attempts: Attempt[] = [];
    const exec = executor(f.db, attempts, { onPrompt: prompt => prompts.push(prompt) });
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    const provenance = { surfaceIdentity: OUTWARD_ACP_SURFACE };
    const chat = session.conversationId;
    const user = f.db.addConvTurn(chat, "user", "earlier question", "codex", provenance);
    const first = f.db.addConvTurn(chat, "assistant", "original first", "codex", provenance);
    const second = f.db.addConvTurn(chat, "assistant", "original second", "codex", provenance);
    const history = () => call<{ messages: Array<{ role: string; text: string; replyTarget?: OutwardReplyReference; replyTo?: OutwardReplyReference; operationId?: string }> }>(
      app, WORKSTREAM_METHODS.historyPage, { sessionId: session.sessionId, cwd: f.root });
    const old = (await history()).messages.find(m => m.role === "assistant")!.replyTarget!;
    expect(old.excerpt).toContain("original second");
    const continuation = f.db.addConvTurn(chat, "assistant", "later continuation", "codex", provenance);
    const current = (await history()).messages.find(m => m.role === "assistant")!.replyTarget!;
    expect(current.id).not.toBe(old.id);
    expect(current.excerpt).toContain("later continuation");
    const send = (requestId: string, target: string, sessionId = session.sessionId) =>
      connectWithAcpInitialization(acp.client({ name: "quote-growth" }), app, peer =>
        peer.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: requestId }],
          _meta: { "agent-bridge/busy-messages": 1, "agent-bridge/request-id": requestId, "agent-bridge/reply-target": target } }));
    const refuse = (requestId: string, target: string, sessionId = session.sessionId) =>
      expect(send(requestId, target, sessionId)).rejects.toMatchObject({ code: -32602,
        data: { field: "_meta.agent-bridge/reply-target" } });

    // A hash for a suffix, fabricated range, altered digest or another
    // Workstream cannot acquire the selected source's authority.
    const suffix = replyReference(user, [{ id: second, text: "original second" }])!;
    await refuse("suffix", suffix.id);
    await refuse("range", old.id.replace(first + "." + second + ".", first + "." + continuation + "."));
    await refuse("digest", old.id.slice(0, -64) + "0".repeat(64));
    await refuse("foreign", old.id, other.sessionId);
    const nextUser = f.db.addConvTurn(chat, "user", "another question", "codex", provenance);
    const ambiguous = f.db.addConvTurn(chat, "assistant", "legacy ambiguous row", "codex");
    const strictTail = f.db.addConvTurn(chat, "assistant", "strict tail", "codex", provenance);
    const cross = replyReference(user, [{ id: first, text: "original first" }, { id: second, text: "original second" },
      { id: continuation, text: "later continuation" }, { id: nextUser, text: "another question" }])!;
    await refuse("cross-user", cross.id);
    const ambiguousRef = replyReference(nextUser, [{ id: ambiguous, text: "legacy ambiguous row" }, { id: strictTail, text: "strict tail" }])!;
    await refuse("ambiguous", ambiguousRef.id);
    expect(attempts).toHaveLength(0);

    // Both projections refer to the retained text actually selected. The old
    // ID must never silently bind the expanded group.
    await send("old-selection", old.id);
    await send("new-selection", current.id);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain(JSON.stringify(old));
    expect(prompts[0]).not.toContain("later continuation");
    expect(prompts[1]).toContain(JSON.stringify(current));
    expect((await history()).messages.filter(m => m.operationId === "old-selection" || m.operationId === "new-selection")
      .map(m => m.replyTo)).toEqual([old, current]);

    f.db.raw.prepare("UPDATE conversation_turns SET text = ? WHERE id = ?").run("mutated", second);
    await refuse("mutated", old.id);
    f.db.raw.prepare("UPDATE conversation_turns SET text = ? WHERE id = ?").run("original second", second);
    f.db.raw.prepare("DELETE FROM conversation_turns WHERE id = ?").run(second);
    await refuse("pruned", old.id);
    await refuse("pruned-current", current.id);
    expect(attempts).toHaveLength(2);
  });

  it("reads the exact durable reply-target ID from accepted request evidence without readmitting work", async () => {
    const f = fixture();
    const session = f.repo.create({ sessionId: "reply-owner", conversationId: "acp:reply-owner", cwd: f.root });
    const other = f.repo.create({ sessionId: "reply-other", conversationId: "acp:reply-other", cwd: f.root });
    const nested = join(f.root, "foreign");
    mkdirSync(nested);
    const attempts: Attempt[] = [];
    const exec = executor(f.db, attempts);
    f.sessions.historyPage = (conversationId, beforeId, limit = 50) =>
      f.db.getConvHistoryPage(conversationId, limit, beforeId, OUTWARD_ACP_SURFACE);
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    const provenance = { surfaceIdentity: OUTWARD_ACP_SURFACE };
    const user = f.db.addConvTurn(session.conversationId, "user", "earlier question", "codex", provenance);
    const excerpt = "private quoted reference, not request evidence";
    const assistant = f.db.addConvTurn(session.conversationId, "assistant", excerpt, "codex", provenance);
    const target = replyReference(user, [{ id: assistant, text: excerpt }])!;
    expect(f.db.resolveOutwardReply(session.conversationId, target.id)).toEqual(target);

    const requestId = "accepted-reply";
    const key = `acp-request:${session.sessionId}:${requestId}`;
    const bindingKey = "outward-queue-reply:" + key;
    const receiptKey = "outward-queue-receipt:" + key;
    const send = (id: string, reply?: string) => connectWithAcpInitialization(acp.client({ name: "reply-evidence-test" }), app, peer =>
      peer.request(acp.methods.agent.session.prompt, { sessionId: session.sessionId, prompt: [{ type: "text", text: "new question" }],
        _meta: { "agent-bridge/busy-messages": 1, "agent-bridge/request-id": id,
          ...(reply ? { "agent-bridge/reply-target": reply } : {}) } }));
    const read = async (sessionId = session.sessionId, cwd = f.root) =>
      (await call<{ requestEvidence: Record<string, unknown> }>(app, WORKSTREAM_METHODS.status, { sessionId, cwd, requestId })).requestEvidence;
    await send(requestId, target.id);
    expect(attempts).toHaveLength(1);
    expect(f.db.getSetting(bindingKey)).toBe(target.id);
    const receipt = f.db.getSetting(receiptKey)!;
    expect(receipt).toBeTruthy();
    expect(await read()).toMatchObject({ requestId, status: "done", objectiveDisposition: "unknown", replyTargetId: target.id });
    expect(JSON.stringify(await read())).not.toContain(excerpt);

    // The original source may be gone while the durable acceptance survives.
    // No source reconstruction, replay or additional Run may occur.
    f.db.raw.prepare("DELETE FROM conversation_turns WHERE id IN (?, ?)").run(user, assistant);
    expect(f.db.resolveOutwardReply(session.conversationId, target.id)).toBeUndefined();
    expect(await read()).toMatchObject({ status: "done", objectiveDisposition: "unknown", replyTargetId: target.id });
    expect(f.db.getSetting(receiptKey)).toBe(receipt);
    expect(attempts).toHaveLength(1);

    // Retention can remove the receipt while a durable Run link survives.
    // Project the exact same accepted binding through that existing evidence.
    const linkKey = "outward-queue-run:" + key;
    const runId = JSON.parse(receipt).runId;
    f.db.setSetting(linkKey, runId);
    f.db.raw.prepare("DELETE FROM settings WHERE key = ?").run(receiptKey);
    expect(await read()).toMatchObject({ status: "done", runId, objectiveDisposition: "unknown", replyTargetId: target.id });
    expect(f.db.getSetting(receiptKey)).toBeNull();
    expect(f.db.getSetting(linkKey)).toBe(runId);
    f.db.setSetting(receiptKey, receipt);
    f.db.raw.prepare("DELETE FROM settings WHERE key = ?").run(linkKey);

    expect(await read(other.sessionId)).toEqual({ requestId, status: "unavailable", objectiveDisposition: "unknown" });
    await expect(read(session.sessionId, nested)).rejects.toMatchObject({ code: -32602 });
    for (const status of ["steered", "uncertain"]) {
      f.db.setSetting(receiptKey, JSON.stringify({ ...JSON.parse(receipt), status }));
      expect(await read()).toMatchObject({ status, objectiveDisposition: "unknown", replyTargetId: target.id });
    }
    f.db.setSetting(receiptKey, receipt);

    f.db.setSetting(bindingKey, "malformed-or-private-excerpt");
    expect(await read()).not.toHaveProperty("replyTargetId");
    f.db.raw.prepare("DELETE FROM settings WHERE key = ?").run(bindingKey);
    expect(await read()).not.toHaveProperty("replyTargetId");

    // Expiration uses the existing receipt-retention owner, not a second
    // independent TTL or a change in replay/admission behavior.
    f.db.setSetting(bindingKey, target.id);
    f.db.setSetting(receiptKey, JSON.stringify({ ...JSON.parse(receipt), at: "2000-01-01T00:00:00.000Z" }));
    await send("ordinary-request");
    expect(attempts).toHaveLength(2);
    expect(f.db.getSetting(receiptKey)).toBeNull();
    expect(f.db.getSetting("outward-queue-run:" + key)).toBeNull();
    expect(f.db.getSetting(bindingKey)).toBeNull();
    // Even if an orphan binding remains, a read is not an admission or repair.
    f.db.setSetting(bindingKey, target.id);
    expect(await read()).toEqual({ requestId, status: "unavailable", objectiveDisposition: "unknown" });
    expect(f.db.getSetting(bindingKey)).toBe(target.id);
    expect(f.db.getSetting(receiptKey)).toBeNull();
    expect(attempts).toHaveLength(2);
  });

  it("exposes schedules only within the requested workspace and manages one bound schedule without stopping other work", async () => {
    const f = fixture();
    const nested = join(f.root, "other");
    mkdirSync(nested);
    const a = f.repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: f.root, });
    const b = f.repo.create({ sessionId: "s2", conversationId: "acp:c2", cwd: f.root });
    const c = f.repo.create({ sessionId: "s3", conversationId: "acp:c3", cwd: nested });
    const control = new BridgeOutwardAcpPromptExecutor({
      db: f.db, providerChain: ["codex"], enableDeferredCapacity: true,
      lookupSession: (id) => f.repo.get(id),
      createEngine: () => { throw new Error("schedule management must not execute a provider"); },
    });
    const app = agent(f, { workstreams: control, promptExecutor: control });
    const init = await connectWithAcpInitialization(acp.client({ name: "desk" }), app, (peer) =>
      peer.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} }));
    expect(init.agentCapabilities?._meta).toMatchObject({ "agent-bridge": { schedules: 1 } });
    for (const s of [a, b, c]) {
      f.db.insertRun("origin-" + s.sessionId, { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: s.conversationId }, "codex");
      requestRunContinuation(f.db, { originRunId: "origin-" + s.sessionId,
        surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: s.conversationId, provider: "codex",
        outwardSessionId: s.sessionId, afterSeconds: 600, reason: "Later check" });
      createScheduledRoutine(f.db, { id: "routine-" + s.sessionId, name: "Report", instruction: "Report.",
        kind: "companion", surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: s.conversationId,
        ownerKey: outwardRoutineOwnerKey(s.sessionId), timezone: "UTC", enabled: true,
        createdAt: new Date().toISOString(), schedule: { type: "weekly", weekdays: [1], time: "08:00" },
        delivery: { chatId: s.sessionId, chatType: "acp" } });
    }
    const list = () => call<{ continuations: Array<{ id: string; sessionId: string }>; routines: Array<{ id: string; sessionId: string; enabled: boolean; nextAt: string | null }> }>(
      app, WORKSTREAM_METHODS.listSchedules, { cwd: f.root });
    const manage = (sessionId: string, kind: string, id: string, action: string) => call(
      app, WORKSTREAM_METHODS.manageSchedule, { cwd: f.root, sessionId, kind, id, action });
    const initial = await list();
    expect(initial.continuations.map((x) => x.sessionId).sort()).toEqual(["s1", "s2"]);
    expect(initial.routines.map((x) => x.sessionId).sort()).toEqual(["s1", "s2"]);
    expect(initial.routines.every((x) => x.enabled && x.nextAt)).toBe(true);
    await expect(manage("s1", "routine", "routine-s2", "pause")).rejects.toMatchObject({ code: -32602 });
    await expect(manage("s3", "routine", "routine-s3", "pause")).rejects.toMatchObject({ code: -32602 });
    await expect(manage("s1", "continuation", "origin-s2", "cancel")).rejects.toMatchObject({ code: -32602 });
    await manage("s1", "continuation", "origin-s1", "cancel");
    expect((await list()).continuations.map((x) => x.id)).toEqual(["origin-s2"]);
    expect(f.db.getRun("origin-s1")?.status).toBe("running");
    expect(f.db.getRun("origin-s2")?.status).toBe("running");
    await manage("s1", "routine", "routine-s1", "pause");
    expect((await list()).routines.find((x) => x.id === "routine-s1")).toMatchObject({ enabled: false, nextAt: null });
    await manage("s1", "routine", "routine-s1", "resume");
    expect((await list()).routines.find((x) => x.id === "routine-s1")?.enabled).toBe(true);
    await manage("s1", "routine", "routine-s1", "run");
    const triggered: string[] = [];
    await scanScheduledRoutines(f.db, OUTWARD_ACP_SURFACE, async (routine, _at, key) => {
      if (key.includes(":manual:")) triggered.push(routine.id);
    });
    expect(triggered).toEqual(["routine-s1"]);
    await manage("s1", "routine", "routine-s1", "delete");
    expect(listScheduledRoutines(f.db, OUTWARD_ACP_SURFACE).map((x) => x.id).sort()).toEqual(["routine-s2", "routine-s3"]);
    f.repo.update(b.sessionId, { archived: true });
    expect((await list()).routines[0]).toMatchObject({ id: "routine-s2", archived: true, nextAt: null, resumable: false });
    await expect(manage("s2", "routine", "routine-s2", "run")).rejects.toMatchObject({ code: -32002 });
    await manage("s2", "routine", "routine-s2", "pause");
    await expect(manage("s2", "routine", "routine-s2", "resume")).rejects.toMatchObject({ code: -32002 });
    f.repo.update(b.sessionId, { archived: false });
    await manage("s2", "routine", "routine-s2", "resume");

    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: b.conversationId };
    persistProviderSession(f.db, identity, "codex", "native", "origin-s2");
    expect(f.db.updateRunCompleted("origin-s2", "partial", "native")).toBe(true);
    const wake = listRunContinuations(f.db, OUTWARD_ACP_SURFACE).find((w) => w.id === "origin-s2")!;
    const claim = claimDueRunContinuation(f.db, wake.id, Date.parse(wake.dueAt) + 1, {
      runId: "schedule-test-worker", claimToken: "schedule-test-token",
    })!;
    expect(claim).toBeTruthy();
    const lane = f.db.acquireLock(OUTWARD_ACP_SURFACE, b.conversationId)!;
    try {
      f.db.insertRun("successor-s2", identity, "codex");
      expect(linkRunContinuationRun(f.db, wake.id, "successor-s2", claim.claimToken, "codex", lane)).toBe(true);
      expect((await list()).continuations[0]).toMatchObject({ id: wake.id, cancellable: false });
      await expect(manage("s2", "continuation", wake.id, "cancel")).rejects.toMatchObject({ code: -32002 });
      expect(f.db.getRun("successor-s2")?.status).toBe("running");
    } finally { f.db.unlock(lane); }

    createScheduledRoutine(f.db, { id: "spent", name: "One-shot", instruction: "Report.",
      kind: "companion", surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: a.conversationId,
      ownerKey: outwardRoutineOwnerKey(a.sessionId), timezone: "UTC", enabled: false,
      createdAt: "2000-01-01T00:00:00.000Z", schedule: { type: "once", localDateTime: "2000-01-02T08:00" },
      delivery: { chatId: a.sessionId, chatType: "acp" } });
    expect((await list()).routines.find((x) => x.id === "spent")).toMatchObject({ enabled: false, resumable: false, nextAt: null });
    await expect(manage("s1", "routine", "spent", "resume")).rejects.toMatchObject({ code: -32002 });
    await manage("s1", "routine", "spent", "run");
  });

  it("refuses a Desk routine mutation during rollout while keeping schedule readback and ordinary continuation cancellation", async () => {
    const f = fixture();
    const s = f.repo.create({ sessionId: "schedule", conversationId: "acp:schedule", cwd: f.root });
    const control = new BridgeOutwardAcpPromptExecutor({
      db: f.db, providerChain: ["codex"], enableDeferredCapacity: true, lookupSession: id => f.repo.get(id),
      createEngine: () => { throw new Error("schedule management must not execute a provider"); },
    });
    const app = agent(f, { workstreams: control, promptExecutor: control });
    createScheduledRoutine(f.db, { id: "manual", name: "Report", instruction: "Report.", kind: "companion",
      surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: s.conversationId, ownerKey: outwardRoutineOwnerKey(s.sessionId),
      timezone: "UTC", enabled: true, createdAt: new Date().toISOString(), schedule: { type: "weekly", weekdays: [1], time: "08:00" },
      delivery: { chatId: s.sessionId, chatType: "acp" } });
    f.db.insertRun("origin", { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: s.conversationId }, "codex");
    requestRunContinuation(f.db, { originRunId: "origin", surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: s.conversationId,
      provider: "codex", outwardSessionId: s.sessionId, afterSeconds: 600, reason: "Later check" });
    const manage = (kind: string, id: string, action: string) => call(app, WORKSTREAM_METHODS.manageSchedule,
      { cwd: f.root, sessionId: s.sessionId, kind, id, action });
    const list = () => call<{ routines: Array<{ id: string; enabled: boolean }>; continuations: unknown[] }>(
      app, WORKSTREAM_METHODS.listSchedules, { cwd: f.root });
    f.db.setSetting(IDLE_UPGRADE_FENCE_KEY, "closed");
    for (const action of ["pause", "resume", "run", "delete"]) {
      await expect(manage("routine", "manual", action)).rejects.toMatchObject({ code: -32002, data: { reason: "workspace_rollout_in_progress" } });
      expect((await list()).routines).toMatchObject([{ id: "manual", enabled: true }]);
    }
    await manage("continuation", "origin", "cancel");
    expect((await list()).continuations).toEqual([]);
    expect(f.db.getRun("origin")?.status).toBe("running");
    f.db.raw.prepare("DELETE FROM settings WHERE key = ?").run(IDLE_UPGRADE_FENCE_KEY);
    await manage("routine", "manual", "pause");
    expect((await list()).routines).toMatchObject([{ id: "manual", enabled: false }]);
  });

  it("rejects archive if a routine has been resumed since the client's pause readback", async () => {
    const f = fixture();
    const session = f.repo.create({ sessionId: "archive-routine", conversationId: "acp:archive-routine", cwd: f.root });
    const control = new BridgeOutwardAcpPromptExecutor({
      db: f.db, providerChain: ["codex"], enableDeferredCapacity: true,
      lookupSession: (id) => f.repo.get(id),
      createEngine: () => { throw new Error("archive must not execute a provider"); },
    });
    const app = agent(f, { workstreams: control, promptExecutor: control });
    createScheduledRoutine(f.db, { id: "archive-report", name: "Report", instruction: "Report.",
      kind: "companion", surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId,
      ownerKey: outwardRoutineOwnerKey(session.sessionId), timezone: "UTC", enabled: true,
      createdAt: new Date().toISOString(), schedule: { type: "weekly", weekdays: [1], time: "08:00" },
      delivery: { chatId: session.sessionId, chatType: "acp" } });
    const params = { cwd: f.root, sessionId: session.sessionId };
    const manage = (action: string) => call(app, WORKSTREAM_METHODS.manageSchedule,
      { ...params, kind: "routine", id: "archive-report", action });
    await manage("pause");
    await manage("resume");
    await expect(call(app, WORKSTREAM_METHODS.update, { ...params, archived: true })).rejects.toMatchObject({ code: -32002 });
    expect(f.repo.get(session.sessionId)?.archivedAt).toBeNull();
    await manage("pause");
    await call(app, WORKSTREAM_METHODS.update, { ...params, archived: true });
    expect(f.repo.get(session.sessionId)?.archivedAt).toBeTruthy();
    await call(app, WORKSTREAM_METHODS.update, { ...params, archived: false });
    expect(listScheduledRoutines(f.db, OUTWARD_ACP_SURFACE)[0].enabled).toBe(false);
  });

  it("preserves optional context across Workstream archive/restore and passes stable identity to the Run", async () => {
    const f = fixture();
    const seen: Array<string | undefined> = [];
    const exec = executor(f.db, [], { onContextWorkstreamId: (id) => seen.push(id) });
    const app = agent(f, { workstreams: exec, promptExecutor: exec });
    const created = await call<{ sessionId: string }>(app, acp.methods.agent.session.new, { cwd: f.root, mcpServers: [] });
    const folder = join(f.root, ".agent-bridge/context/workstreams", created.sessionId);
    mkdirSync(folder, { recursive: true });
    const contextFile = join(folder, "README.md");
    writeFileSync(contextFile, "durable context outside resettable conversation");

    await call(app, acp.methods.agent.session.prompt, { sessionId: created.sessionId, prompt: [{ type: "text", text: "First Run" }] });
    expect(seen).toEqual([created.sessionId]);
    const taskIdentity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "workstream-task:" + JSON.stringify([f.repo.get(created.sessionId)!.conversationId, 1]) };
    persistProviderSession(f.db, taskIdentity, "codex", "isolated-task-session");
    expect(lookupProviderSession(f.db, taskIdentity, "codex")).toBe("isolated-task-session");
    await call(app, WORKSTREAM_METHODS.update, { sessionId: created.sessionId, cwd: f.root, archived: true });
    expect(lookupProviderSession(f.db, taskIdentity, "codex")).toBeNull();
    expect(existsSync(contextFile)).toBe(true);
    await call(app, WORKSTREAM_METHODS.update, { sessionId: created.sessionId, cwd: f.root, archived: false });
    await call(app, acp.methods.agent.session.prompt, { sessionId: created.sessionId, prompt: [{ type: "text", text: "Second Run" }] });
    expect(seen).toEqual([created.sessionId, created.sessionId]);
    expect(existsSync(contextFile)).toBe(true);
  });


  it("reads durable continuation state once for a Workstream list", async () => {
    const f = fixture();
    for (let index = 0; index < 60; index += 1) {
      f.repo.create({ sessionId: `list-${index}`, conversationId: `acp:list-${index}`, cwd: f.root });
    }
    const requestedAt = new Date().toISOString();
    const insertContinuation = f.db.raw.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
    for (let index = 0; index < 5_000; index += 1) {
      const continuation = {
        version: 1, id: `synthetic-${index}`, originRunId: `run-${index}`,
        surfaceIdentity: "telegram:codex", chatKey: String(index + 1), provider: "codex",
        reason: "synthetic performance fixture", requestedAt, dueAt: requestedAt, expiresAt: requestedAt,
        state: "completed",
      };
      insertContinuation.run(`run-continuation:v1:${continuation.id}`, JSON.stringify(continuation));
    }
    const exec = executor(f.db, []);
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    const prepare = vi.spyOn(f.db.raw, "prepare");

    const listed = await call<{ workstreams: unknown[] }>(app, WORKSTREAM_METHODS.list, { cwd: f.root });

    expect(listed.workstreams).toHaveLength(60);
    expect(prepare.mock.calls.filter(([sql]) => sql === "SELECT value FROM settings WHERE key LIKE ? ORDER BY key ASC")).toHaveLength(1);
    prepare.mockRestore();
  });

  it("takes one fresh provider-availability snapshot for a Workstream list", () => {
    const f = fixture();
    const first = f.repo.create({ sessionId: "availability-1", conversationId: "acp:availability-1", cwd: f.root });
    const second = f.repo.create({ sessionId: "availability-2", conversationId: "acp:availability-2", cwd: f.root });
    const getAvailableProviders = vi.fn()
      .mockReturnValueOnce(new Set<BotKind>(["codex"]))
      .mockReturnValueOnce(new Set<BotKind>(["claude"]));
    const isProviderAvailable = vi.fn(() => { throw new Error("per-provider probe should not run with a snapshot"); });
    const exec = new BridgeOutwardAcpPromptExecutor({
      db: f.db,
      providerChain: ["codex", "claude"],
      getAvailableProviders,
      isProviderAvailable,
      createEngine: () => ({ executeSurfaceNeutralTurn: async () => ({ text: "unused", sessionId: "unused", stopReason: "end_turn" }) }),
    });

    const statuses = exec.statusMany([first, second]);

    expect(getAvailableProviders).toHaveBeenCalledTimes(1);
    expect(isProviderAvailable).not.toHaveBeenCalled();
    expect(statuses).toHaveLength(2);
    expect(statuses[0]?.providers).toEqual([{ id: "codex", available: true }, { id: "claude", available: false }]);
    expect(exec.status(first).providers).toEqual([{ id: "codex", available: false }, { id: "claude", available: true }]);
    expect(getAvailableProviders).toHaveBeenCalledTimes(2);
  });

  it("discovers configured provider availability without requiring a Workstream", async () => {
    const f = fixture();
    const getAvailableProviders = vi.fn()
      .mockReturnValueOnce(new Set<BotKind>(["codex"]))
      .mockReturnValueOnce(new Set<BotKind>())
      .mockReturnValueOnce(new Set<BotKind>(["claude"]));
    const exec = executor(f.db, [], { availableProviders: getAvailableProviders });
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    const list = (includeProviders?: boolean) => call<{
      workstreams: Array<{ status: { providers: Array<{ id: BotKind; available: boolean }> } }>;
      providers?: Array<{ id: BotKind; available: boolean }>;
    }>(app, WORKSTREAM_METHODS.list, {
      cwd: f.root, ...(includeProviders === undefined ? {} : { includeProviders }),
    });

    // Legacy callers neither request nor pay for empty-list discovery.
    expect(await list()).toEqual({ workstreams: [] });
    expect(await list(false)).toEqual({ workstreams: [] });
    await expect(call(app, WORKSTREAM_METHODS.list, { cwd: f.root, includeProviders: "true" })).rejects.toMatchObject({ code: -32602 });
    expect(getAvailableProviders).not.toHaveBeenCalled();

    expect(await list(true)).toEqual({
      workstreams: [],
      providers: [{ id: "codex", available: true }, { id: "claude", available: false }],
    });
    expect(await list(true)).toEqual({
      workstreams: [],
      providers: [{ id: "codex", available: false }, { id: "claude", available: false }],
    });
    expect(getAvailableProviders).toHaveBeenCalledTimes(2);

    f.repo.create({ sessionId: "availability-list", conversationId: "acp:availability-list", cwd: f.root });
    const populated = await list(true);
    expect(populated.providers).toEqual([{ id: "codex", available: false }, { id: "claude", available: true }]);
    expect(populated.workstreams[0]?.status.providers).toEqual(populated.providers);
    expect(getAvailableProviders).toHaveBeenCalledTimes(3);
  });

  it("does not probe providers or scan continuations for an empty Workstream list", () => {
    const f = fixture();
    const getAvailableProviders = vi.fn(() => new Set<BotKind>());
    const exec = executor(f.db, [], { availableProviders: getAvailableProviders });
    const prepare = vi.spyOn(f.db.raw, "prepare");

    expect(exec.statusMany([])).toEqual([]);

    expect(getAvailableProviders).not.toHaveBeenCalled();
    expect(prepare.mock.calls.filter(([sql]) => sql === "SELECT value FROM settings WHERE key LIKE ? ORDER BY key ASC")).toHaveLength(0);
    prepare.mockRestore();
  });

  it("does not steal an expired lane that has not passed crash reconciliation", async () => {
    const f = fixture();
    f.repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: f.root });
    expect(f.db.acquireLock(OUTWARD_ACP_SURFACE, "acp:c1")).not.toBeNull();
    // The owner is alive and its admitted Run may still be executing.
    f.db.insertRun("unreconciled", { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" }, "codex");
    f.db.raw.prepare("UPDATE execution_locks SET lease_expires_at = ? WHERE surface = ? AND chat_key = ?")
      .run(new Date(0).toISOString(), OUTWARD_ACP_SURFACE, "acp:c1");
    const attempts: Attempt[] = [];
    const exec = executor(f.db, attempts);
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    await expect(connectWithAcpInitialization(acp.client({ name: "generic" }), app, (peer) =>
      peer.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "do not replay" }] })))
      .rejects.toMatchObject({ code: -32002 });
    await expect(call(app, WORKSTREAM_METHODS.selectProvider, { sessionId: "s1", cwd: f.root, provider: "claude" }))
      .rejects.toMatchObject({ code: -32002 });
    expect(attempts).toEqual([]);
  });

  it("does not start a new prompt while an older Run remains unresolved", async () => {
    const f = fixture();
    f.repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: f.root });
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" };
    f.db.insertRun("unresolved", identity, "codex");
    f.db.insertRun("later-terminal", identity, "codex");
    f.db.raw.prepare("UPDATE bridge_runs SET status = 'done', started_at = ? WHERE run_id = ?").run(new Date(Date.now() + 10_000).toISOString(), "later-terminal");
    const attempts: Attempt[] = [];
    const exec = executor(f.db, attempts);
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    await expect(connectWithAcpInitialization(acp.client({ name: "generic" }), app, (peer) =>
      peer.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "do not replay" }] })))
      .rejects.toMatchObject({ code: -32002 });
    expect(attempts).toEqual([]);
  });

  it("persists actual request IDs with direct executed user turns for exact history reconciliation", async () => {
    const f = fixture();
    f.sessions.historyPage = (conversationId, beforeId, limit = 50) =>
      f.db.getConvHistoryPage(conversationId, limit, beforeId, OUTWARD_ACP_SURFACE);
    f.repo.create({ sessionId: "correlated", conversationId: "acp:correlated", cwd: f.root });
    const exec = executor(f.db, []);
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    const submit = (requestId: string) => connectWithAcpInitialization(
      acp.client({ name: "desk-correlation-test" }), app, (peer) => peer.request(
        acp.methods.agent.session.prompt,
        { sessionId: "correlated", prompt: [{ type: "text", text: "identical prompt" }],
          _meta: { "agent-bridge/request-id": requestId } },
      ),
    );
    await submit("operation-one");
    await submit("operation-two");
    const history = await call<{ messages: Array<{ id: string; text: string; role: string; operationId?: string }> }>(
      app, WORKSTREAM_METHODS.historyPage, { sessionId: "correlated", cwd: f.root },
    );
    const users = history.messages.filter((row) => row.role === "user");
    expect(users.map((row) => row.operationId)).toEqual(["operation-one", "operation-two"]);
    expect(users.map((row) => row.text)).toEqual(["identical prompt", "identical prompt"]);
    expect(f.db.getRecentConvTurns("acp:correlated", 10, undefined, OUTWARD_ACP_SURFACE)
      .filter((turn) => turn.role === "user").map((turn) => turn.text)).toEqual(["identical prompt", "identical prompt"]);
  });

  it("uses the last retained assistant completion time for combined responses", async () => {
    const f = fixture();
    f.sessions.historyPage = (conversationId, beforeId, limit = 50) =>
      f.db.getConvHistoryPage(conversationId, limit, beforeId, OUTWARD_ACP_SURFACE);
    f.repo.create({ sessionId: "history-time", conversationId: "acp:history-time", cwd: f.root });
    const add = (role: "user" | "assistant", text: string, time: string) =>
      f.db.addConvTurn("acp:history-time", role, text, undefined, { surfaceIdentity: OUTWARD_ACP_SURFACE }, time);
    const submitted = "2026-11-27T07:32:00Z";
    const first = "2026-11-27T07:34:00Z";
    const final = "2026-11-27T08:47:00Z";
    const next = "2026-11-27T08:49:00Z";
    add("user", "Finish the work", submitted);
    add("assistant", "Progress.", first);
    add("assistant", "Completed.", final);
    // Move the combined exchange to an older page; it must still retain its final time.
    for (let i = 0; i < 50; i++) {
      add("user", "Next " + i, next);
      add("assistant", "Answer " + i, next);
    }
    const app = agent(f, { workstreams: executor(f.db, []) });
    type Page = { messages: Array<{ id: string; text: string; createdAt: string }>; nextCursor: number | null };
    const params = { sessionId: "history-time", cwd: f.root };
    const page = await call<Page>(app, WORKSTREAM_METHODS.historyPage, params);
    expect(page.messages[1]).toMatchObject({ id: "history-time:assistant:1", text: "Answer 0", createdAt: next });
    expect(page.nextCursor).not.toBeNull();
    const previous = await call<Page>(app, WORKSTREAM_METHODS.historyPage, { ...params, beforeId: page.nextCursor });
    expect(previous.messages).toEqual([
      { id: "history-time:user:0", role: "user", text: "Finish the work", createdAt: submitted, state: "complete" },
      { id: "history-time:assistant:0", role: "assistant", text: "Progress.\n\nCompleted.", createdAt: final, state: "complete" },
    ]);
    expect(await call<Page>(app, WORKSTREAM_METHODS.historyPage, { ...params, beforeId: page.nextCursor })).toEqual(previous);
  });

  it("authorizes and serves complete 50-turn pages through the outward ACP extension", async () => {
    const f = fixture();
    f.sessions.historyPage = (conversationId, beforeId, limit = 50) =>
      f.db.getConvHistoryPage(conversationId, limit, beforeId, OUTWARD_ACP_SURFACE);
    f.repo.create({ sessionId: "history-1", conversationId: "acp:history-1", cwd: f.root });
    for (let i = 0; i < 105; i++) {
      const id = f.db.addConvTurn("acp:history-1", "user", `question ${i}`, undefined, { surfaceIdentity: OUTWARD_ACP_SURFACE });
      if (i === 55) f.db.setSetting(OUTWARD_USER_TURN_OPERATION_PREFIX + id, "op-known-55");
      f.db.addConvTurn("acp:history-1", "assistant", `answer ${i}`, undefined, { surfaceIdentity: OUTWARD_ACP_SURFACE });
    }
    const notice = { id: "display:notice", role: "assistant" as const, text: "Retained notice", createdAt: new Date().toISOString(), state: "complete" as const };
    f.sessions.queuedDisplay = () => [notice];
    const originalHistoryPage = f.sessions.historyPage!;
    f.sessions.historyPage = (conversationId, beforeId, limit) => {
      const page = originalHistoryPage(conversationId, beforeId, limit);
      return { ...page, turns: page.turns.map(turn => turn.ordinal === 55 && turn.role === "user"
        ? { ...turn, collaborationOrigin: { kind: "delegated" as const, sessionId: "source", title: "Chief Agent" } } : turn) };
    };
    const app = agent(f, { workstreams: executor(f.db, []) });
    const init = await connectWithAcpInitialization(acp.client({ name: "desk" }), app, (peer) =>
      peer.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} }));
    expect(init.agentCapabilities?._meta).toEqual({ "agent-bridge": { workstreams: 1, workstreamObservation: 1, historyPages: 1 } });
    const first = await call<{ messages: Array<{ id: string; text: string }>; nextCursor: number | null; turnCount: number }>(
      app, WORKSTREAM_METHODS.historyPage, { sessionId: "history-1", cwd: f.root },
    );
    expect(first.messages).toHaveLength(101);
    expect(first.messages.at(-1)).toEqual({ ...notice, displayOnly: true });
    expect(first.messages[0]).toMatchObject({ id: "history-1:user:55", text: "question 55", operationId: "op-known-55", collaborationOrigin: { kind: "delegated", sessionId: "source", title: "Chief Agent" } });
    expect(first.messages[1]).not.toHaveProperty("operationId");
    expect(first.messages.at(-2)).toMatchObject({ id: "history-1:assistant:104", text: "answer 104" });
    expect(first.turnCount).toBe(105);
    const compact = await call<typeof first>(app, WORKSTREAM_METHODS.historyPage,
      { sessionId: "history-1", cwd: f.root, limit: 20 });
    expect(compact.messages).toHaveLength(41); // 20 complete exchanges and display-only notice.
    expect(compact.messages[0]?.id).toBe("history-1:user:85");
    expect(compact.messages.at(-2)?.id).toBe("history-1:assistant:104");
    expect(compact.turnCount).toBe(105);
    const compactPrevious = await call<typeof first>(app, WORKSTREAM_METHODS.historyPage,
      { sessionId: "history-1", cwd: f.root, beforeId: compact.nextCursor });
    expect(compactPrevious.messages).toHaveLength(100);
    expect(compactPrevious.messages[0]?.id).toBe("history-1:user:35");
    expect(compactPrevious.messages.at(-1)?.id).toBe("history-1:assistant:84");
    for (const limit of [0, -1, 51, 1.5, "20", null]) {
      await expect(call(app, WORKSTREAM_METHODS.historyPage,
        { sessionId: "history-1", cwd: f.root, limit })).rejects.toMatchObject({ code: -32602 });
    }
    const second = await call<typeof first>(app, WORKSTREAM_METHODS.historyPage,
      { sessionId: "history-1", cwd: f.root, beforeId: first.nextCursor });
    expect(second.messages[0]?.id).toBe("history-1:user:5");
    expect(second.messages.some(message => message.id === notice.id)).toBe(false);
    await expect(call(app, WORKSTREAM_METHODS.historyPage,
      { sessionId: "history-1", cwd: "/not-this-workspace" })).rejects.toMatchObject({ code: -32602 });
    await expect(call(app, WORKSTREAM_METHODS.historyPage,
      { sessionId: "missing", cwd: f.root })).rejects.toMatchObject({ code: -32602 });
    await expect(call(app, WORKSTREAM_METHODS.historyPage,
      { sessionId: "history-1", cwd: f.root, beforeId: 0 })).rejects.toMatchObject({ code: -32602 });
  });

  it("advertises Workstream controls only when wired", async () => {
    const f = fixture();
    const wired = agent(f, { workstreams: executor(f.db, []) });
    const init = await connectWithAcpInitialization(acp.client({ name: "t" }), wired, (agent) =>
      agent.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} }));
    expect(init.agentCapabilities?._meta).toEqual({ "agent-bridge": { workstreams: 1, workstreamObservation: 1 } });
    await expect(call(wired, WORKSTREAM_METHODS.listSchedules, { cwd: f.root })).rejects.toMatchObject({ code: -32601 });

    const plain = agent(f);
    const plainInit = await connectWithAcpInitialization(acp.client({ name: "t" }), plain, (agent) =>
      agent.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} }));
    expect(plainInit.agentCapabilities?._meta).toBeUndefined();
    await expect(call(plain, WORKSTREAM_METHODS.list, { cwd: f.root })).rejects.toMatchObject({ code: -32601 });
  });

  it("lists, renames, archives and restores Workstreams bound to stable conversation IDs across restart", async () => {
    const f = fixture();
    const app = agent(f, { workstreams: executor(f.db, []) });
    const a = await connectWithAcpInitialization(acp.client({ name: "t" }), app, (agent) =>
      agent.request(acp.methods.agent.session.new, { cwd: f.root, mcpServers: [] }));
    const b = await connectWithAcpInitialization(acp.client({ name: "t" }), app, (agent) =>
      agent.request(acp.methods.agent.session.new, { cwd: f.root, mcpServers: [] }));
    const other = mkdtempSync(join(tmpdir(), "agent-bridge-workstreams-other-"));
    const link = join(f.root, "outside-link");
    symlinkSync(other, link);
    try {
      await expect(connectWithAcpInitialization(acp.client({ name: "t" }), app, (agent) =>
        agent.request(acp.methods.agent.session.new, { cwd: other, mcpServers: [] })))
        .rejects.toMatchObject({ code: -32602 });
      await expect(connectWithAcpInitialization(acp.client({ name: "t" }), app, (agent) =>
        agent.request(acp.methods.agent.session.new, { cwd: link, mcpServers: [] })))
        .rejects.toMatchObject({ code: -32602 });
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
    const conversationA = f.repo.get(a.sessionId)!.conversationId;
    const ownedB = f.repo.get(b.sessionId)!.executionCwd!;
    expect(existsSync(ownedB)).toBe(true);
    writeFileSync(join(ownedB, "uncommitted.txt"), "temporary work");

    await call(app, WORKSTREAM_METHODS.update, { sessionId: a.sessionId, cwd: f.root, title: "  Release notes  " });
    await call(app, WORKSTREAM_METHODS.update, { sessionId: b.sessionId, cwd: f.root, archived: true });
    expect(existsSync(ownedB)).toBe(false);

    const visible = await call<{ workstreams: Array<{ sessionId: string; title: string | null; conversationId: string; status: { state: string } }> }>(
      app, WORKSTREAM_METHODS.list, { cwd: f.root });
    expect(visible.workstreams.map((w) => w.sessionId)).toEqual([a.sessionId]);
    expect(visible.workstreams[0]).toMatchObject({ title: "Release notes", conversationId: conversationA, status: { state: "idle" } });

    const all = await call<{ workstreams: Array<{ sessionId: string; archived: boolean }> }>(
      app, WORKSTREAM_METHODS.list, { cwd: f.root, includeArchived: true });
    expect(all.workstreams.map((w) => [w.sessionId, w.archived]).sort()).toEqual(
      [[a.sessionId, false], [b.sessionId, true]].sort());

    await call(app, WORKSTREAM_METHODS.update, { sessionId: b.sessionId, cwd: f.root, archived: false });
    expect(existsSync(ownedB)).toBe(true);
    expect(existsSync(join(ownedB, "uncommitted.txt"))).toBe(false);

    // Reopen: identity and metadata are durable, not process memory.
    f.db.close();
    const db = openDb(f.dbPath, { databaseRole: "interactive" });
    f.db = db;
    const repo = new OutwardAcpSessionRepository(db.raw);
    expect(repo.get(a.sessionId)).toMatchObject({ conversationId: conversationA, title: "Release notes", archivedAt: null });
    expect(repo.list(f.root).map((s) => s.sessionId).sort()).toEqual([a.sessionId, b.sessionId].sort());
  });

  it("cannot archive or delete a directory beneath an unresolved Run", async () => {
    const f = fixture();
    const exec = executor(f.db, []);
    const app = agent(f, { workstreams: exec });
    const created = await connectWithAcpInitialization(acp.client({ name: "t" }), app, (agent) =>
      agent.request(acp.methods.agent.session.new, { cwd: f.root, mcpServers: [] }));
    const session = f.repo.get(created.sessionId)!;
    const owned = session.executionCwd!;
    f.db.insertRun("archive-busy", { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId }, "codex");

    await expect(call(app, WORKSTREAM_METHODS.update,
      { sessionId: session.sessionId, cwd: f.root, archived: true }))
      .rejects.toMatchObject({ code: -32002 });
    expect(existsSync(owned)).toBe(true);
    expect(f.repo.get(session.sessionId)?.archivedAt).toBeNull();
  });

  it("fails closed for unknown sessions, cwd mismatch and invalid input", async () => {
    const f = fixture();
    f.repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: f.root });
    const app = agent(f, { workstreams: executor(f.db, []) });
    await expect(call(app, WORKSTREAM_METHODS.status, { sessionId: "missing", cwd: f.root })).rejects.toMatchObject({ code: -32602 });
    await expect(call(app, WORKSTREAM_METHODS.status, { sessionId: "s1", cwd: "/elsewhere" })).rejects.toMatchObject({ code: -32602 });
    await expect(call(app, WORKSTREAM_METHODS.list, { cwd: "relative" })).rejects.toMatchObject({ code: -32602 });
    for (const title of ["", "   ", "a\nb", "x".repeat(201), 5]) {
      await expect(call(app, WORKSTREAM_METHODS.update, { sessionId: "s1", cwd: f.root, title })).rejects.toMatchObject({ code: -32602 });
    }
    await expect(call(app, WORKSTREAM_METHODS.update, { sessionId: "s1", cwd: f.root })).rejects.toMatchObject({ code: -32602 });
    expect(f.repo.get("s1")!.title).toBeNull();
  });

  it("switches the provider per Workstream durably, with handoff, without touching other Workstreams", async () => {
    const f = fixture();
    f.repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: f.root });
    f.repo.create({ sessionId: "s2", conversationId: "acp:c2", cwd: f.root });
    const attempts: Attempt[] = [];
    const exec = executor(f.db, attempts);
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    const prompt = (sessionId: string) => connectWithAcpInitialization(acp.client({ name: "t" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "hi" }] }));

    await prompt("s1");
    expect(attempts.at(-1)?.provider).toBe("codex");

    const switched = await call<{ status: { selectedProvider: string } }>(
      app, WORKSTREAM_METHODS.selectProvider, { sessionId: "s1", cwd: f.root, provider: "claude" });
    expect(switched.status.selectedProvider).toBe("claude");
    expect(getHandoffReason(f.db, OUTWARD_ACP_SURFACE, "acp:c1", "claude")).toBe("manual_switch");

    await prompt("s1");
    expect(attempts.at(-1)?.provider).toBe("claude");
    await prompt("s2");
    expect(attempts.at(-1)?.provider).toBe("codex");

    // Same conversation ID; the Run is attributed to the selected provider.
    const run = f.db.getLatestRunForConversation({ surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" });
    expect(run).toMatchObject({ bot: "claude", status: "done" });

    // A restarted executor reads the durable selection.
    const restarted: Attempt[] = [];
    const exec2 = executor(f.db, restarted);
    const app2 = agent(f, { promptExecutor: exec2, workstreams: exec2 });
    await connectWithAcpInitialization(acp.client({ name: "t" }), app2, (agent) =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "again" }] }));
    expect(restarted.at(-1)?.provider).toBe("claude");
  });

  it("rejects unconfigured providers, permits durable selection before runtime availability, and never retargets an in-flight Run", async () => {
    const f = fixture();
    f.repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: f.root });
    const attempts: Attempt[] = [];
    const exec = executor(f.db, attempts, { available: (p) => p === "codex" });
    const app = agent(f, { promptExecutor: exec, workstreams: exec });

    await expect(call(app, WORKSTREAM_METHODS.selectProvider, { sessionId: "s1", cwd: f.root, provider: "grok" }))
      .rejects.toMatchObject({ code: -32602 });
    const first = exec.status(f.repo.get("s1")!);
    expect(first.hasProviderPreference).toBe(false);
    const selected = await call<{ status: { selectedProvider: string; hasProviderPreference: boolean } }>(
      app, WORKSTREAM_METHODS.selectProvider, { sessionId: "s1", cwd: f.root, provider: "claude" });
    expect(selected.status).toMatchObject({ selectedProvider: "claude", hasProviderPreference: true });
    expect(getHandoffReason(f.db, OUTWARD_ACP_SURFACE, "acp:c1", "claude")).toBeNull();
    // Restoring Codex while idle preserves the in-flight provider-lock test below.
    await call(app, WORKSTREAM_METHODS.selectProvider, { sessionId: "s1", cwd: f.root, provider: "codex" });

    let release!: () => void;
    pendingGates = [new Promise<void>((resolve) => { release = resolve; })];
    const client = acp.client({ name: "t" });
    const inFlight = connectWithAcpInitialization(client, app, async (agent) => {
      const pending = agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "long" }] });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const status = await agent.request<{ status: { state: string } }>(WORKSTREAM_METHODS.status, { sessionId: "s1", cwd: f.root });
      expect(status.status.state).toBe("running");
      await expect(agent.request(WORKSTREAM_METHODS.selectProvider, { sessionId: "s1", cwd: f.root, provider: "codex" }))
        .rejects.toMatchObject({ code: -32002 });
      release();
      return pending;
    });
    await inFlight;
    expect(attempts.map((a) => a.provider)).toEqual(["codex"]);
    const status = await call<{ status: { state: string; lastRun: { status: string } } }>(
      app, WORKSTREAM_METHODS.status, { sessionId: "s1", cwd: f.root });
    expect(status.status).toMatchObject({ state: "idle", lastRun: { status: "done" } });
  });

  it("returns an opt-in ACP v1 deferred response only after persisting a real capacity wait", async () => {
    const f = fixture();
    const session = f.repo.create({ sessionId: "deferred-1", conversationId: "acp:deferred-1", cwd: f.root });
    const create = () => new BridgeOutwardAcpPromptExecutor({
      db: f.db, providerChain: ["codex"] as const, enableDeferredCapacity: true,
      createEngine: () => ({
        executeSurfaceNeutralTurn: async (input) => {
          input.collect(eventType.runStarted({
            runId: input.runId, bot: "codex", chatId: String(input.chatId), chatKey: input.chatKey,
            command: "codex-acp", cwd: f.root, model: null,
          }));
          throw attachProviderFailureEvidence(new Error("MODEL_CAPACITY_EXHAUSTED"), { promptSubmitted: false });
        },
      }),
    });
    const execution = create();
    const app = agent(f, { promptExecutor: execution, workstreams: execution });
    const init = await connectWithAcpInitialization(acp.client({ name: "t" }), app, (agent) =>
      agent.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} }));
    expect(init.agentCapabilities?._meta).toMatchObject({ "agent-bridge": { deferredCapacity: 1 } });
    const result = await call<acp.PromptResponse>(app, acp.methods.agent.session.prompt, {
      sessionId: session.sessionId, prompt: [{ type: "text", text: "resume this task later" }],
      _meta: { "agent-bridge/defer-capacity": 1 },
    });
    const meta = (result._meta as Record<string, unknown>)["agent-bridge"] as Record<string, unknown>;
    expect(result.stopReason).toBe("end_turn");
    expect(meta.outcome).toBe("deferred");
    expect(typeof meta.runId).toBe("string");
    expect(execution.status(session)).toMatchObject({ state: "waiting", lastRun: { runId: meta.runId } });
    expect(execution.statusMany([session])[0]).toEqual(execution.status(session));
    expect(f.sessions.history!(session.conversationId)).toEqual([{ role: "user", text: "resume this task later" }]);
    await expect(call(app, acp.methods.agent.session.prompt, {
      sessionId: session.sessionId, prompt: [{ type: "text", text: "do not duplicate" }],
    })).rejects.toMatchObject({ code: -32002 });
    await expect(call(app, WORKSTREAM_METHODS.selectProvider, {
      sessionId: session.sessionId, cwd: f.root, provider: "codex",
    })).rejects.toMatchObject({ code: -32002 });
    const cancelled = await call<{ status: { state: string } }>(app, WORKSTREAM_METHODS.cancelDeferred, {
      sessionId: session.sessionId, cwd: f.root,
    });
    expect(cancelled.status.state).toBe("cancelled");
  });

  it("waits for mixed capacity/auth exhaustion, but not for authentication alone", async () => {
    for (const [chain, shouldWait] of [
      [["codex", "claude"], true],
      [["claude"], false],
    ] as const) {
      const f = fixture();
      const session = f.repo.create({
        sessionId: shouldWait ? "mixed-capacity" : "auth-only",
        conversationId: shouldWait ? "acp:mixed-capacity" : "acp:auth-only",
        cwd: f.root,
      });
      const attempted: BotKind[] = [];
      const execution = new BridgeOutwardAcpPromptExecutor({
        db: f.db, providerChain: chain, enableDeferredCapacity: true,
        createEngine: (_session, provider) => ({
          executeSurfaceNeutralTurn: async (input) => {
            attempted.push(provider);
            input.collect(eventType.runStarted({
              runId: input.runId, bot: provider, chatId: String(input.chatId),
              chatKey: input.chatKey, command: provider, cwd: f.root, model: null,
            }));
            throw attachProviderFailureEvidence(new Error(provider === "codex" ? "MODEL_CAPACITY_EXHAUSTED" : "login required"), { promptSubmitted: false });
          },
        }),
      });
      const app = agent(f, { promptExecutor: execution, workstreams: execution });
      const prompt = () => call<acp.PromptResponse>(app, acp.methods.agent.session.prompt, {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "resume only if capacity can recover" }],
        _meta: { "agent-bridge/defer-capacity": 1 },
      });
      if (shouldWait) {
        const result = await prompt();
        expect(result.stopReason).toBe("end_turn");
        expect(result._meta).toMatchObject({ "agent-bridge": { outcome: "deferred" } });
        expect(execution.status(session).state).toBe("waiting");
        expect(listRunContinuations(f.db, OUTWARD_ACP_SURFACE)[0].provider).toBe("claude");
        expect(attempted).toEqual(["codex", "claude"]);
      } else {
        await expect(prompt()).rejects.toThrow();
        expect(listRunContinuations(f.db, OUTWARD_ACP_SURFACE)).toEqual([]);
      }
    }
  });

  it("shows an expired deferred Workstream distinctly from an ordinary failed Run", () => {
    const f = fixture();
    const session = f.repo.create({ sessionId: "expired-1", conversationId: "acp:expired-1", cwd: f.root });
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
    f.db.insertRun("expired-origin", identity, "codex");
    f.db.updateRunFailed("expired-origin", "MODEL_CAPACITY_EXHAUSTED");
    const wait = requestRunContinuation(f.db, {
      originRunId: "expired-origin", surfaceIdentity: OUTWARD_ACP_SURFACE,
      chatKey: session.conversationId, provider: "codex",
      reason: "provider capacity", afterSeconds: 5, capacityWait: true,
      outward: { sessionId: session.sessionId, prompt: "resume later", attachmentCount: 0 },
    });
    const status = new BridgeOutwardAcpPromptExecutor({
      db: f.db, providerChain: ["codex"], createEngine: () => {
        throw new Error("status must not invoke a provider");
      },
    });
    expect(status.status(session).state).toBe("waiting");
    settleRunContinuation(f.db, wait.id, "expired");
    expect(status.status(session).state).toBe("expired");
  });

  it("reports an available next provider before the first turn, or null when none are available", () => {
    const f = fixture();
    const session = f.repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: f.root });
    let available: BotKind[] = ["claude"];
    const exec = executor(f.db, [], { available: (p) => available.includes(p) });
    expect(exec.status(session)).toMatchObject({ selectedProvider: "codex", nextProvider: "claude" });
    available = [];
    expect(exec.status(session)).toMatchObject({ selectedProvider: "codex", nextProvider: null });
  });

  it("uses the available chain member when no Workstream provider has been selected (#1489)", async () => {
    const f = fixture();
    const session = f.repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: f.root });
    const attempts: Attempt[] = [];
    const exec = executor(f.db, attempts, { available: (provider) => provider === "claude" });
    expect(exec.status(session)).toMatchObject({
      selectedProvider: "codex", nextProvider: "claude", hasProviderPreference: false,
    });
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    await connectWithAcpInitialization(acp.client({ name: "t" }), app, (client) =>
      client.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "hi" }] }));
    expect(attempts.map((attempt) => attempt.provider)).toEqual(["claude"]);
    expect(exec.status(session)).toMatchObject({
      selectedProvider: "claude", nextProvider: "claude", hasProviderPreference: true,
    });
  });

  it("settles the actual provider selection of an already-admitted fallback Run after receipt closure", async () => {
    const f = fixture();
    const session = f.repo.create({ sessionId: "settling", conversationId: "acp:settling", cwd: f.root });
    const attempts: Attempt[] = [];
    const exec = executor(f.db, attempts, { available: provider => provider === "claude" });
    let closed = false;
    f.db.raw.function("bridge_admit", { directOnly: true }, value => {
      if (closed) throw new RolloutAdmissionError();
      return value;
    });
    let release!: () => void;
    pendingGates = [new Promise<void>(resolve => { release = resolve; })];
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    const prompt = connectWithAcpInitialization(acp.client({ name: "fallback-settlement" }), app, client =>
      client.request(acp.methods.agent.session.prompt, { sessionId: session.sessionId, prompt: [{ type: "text", text: "hi" }] }));
    try {
      await vi.waitFor(() => expect(attempts.map(a => a.provider)).toEqual(["claude"]));
      closed = true;
      release();
      await prompt;
      expect(f.db.getLatestRunForConversation({ surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId })).toMatchObject({ status: "done", bot: "claude" });
      expect(exec.status(session)).toMatchObject({ selectedProvider: "claude", hasProviderPreference: true });
    } finally {
      release();
      pendingGates = [];
      await prompt.catch(() => undefined);
    }
  });

  it("attempts a durably selected provider despite stale runtime availability (#1489)", async () => {
    const f = fixture();
    const session = f.repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: f.root });
    const attempts: Attempt[] = [];
    const exec = executor(f.db, attempts, { available: (provider) => provider === "codex" });
    exec.selectProvider(session, "claude");
    expect(exec.status(session)).toMatchObject({ selectedProvider: "claude", nextProvider: "claude" });
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    await connectWithAcpInitialization(acp.client({ name: "t" }), app, (client) =>
      client.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "hi" }] }));
    expect(attempts.map((attempt) => attempt.provider)).toEqual(["claude"]);
  });

  it.each(["selected", "intermediate"] as const)("reconsiders a recovered %s provider on the next user Turn", async (scenario) => {
    const f = fixture();
    const session = f.repo.create({ sessionId: "retry", conversationId: "acp:retry", cwd: f.root });
    const recovered = scenario === "selected" ? "codex" : "claude";
    const available = new Set<BotKind>(scenario === "selected" ? ["codex", "grok"] : ["grok"]);
    const attempted: BotKind[] = [];
    let healthy = false;
    const execution = new BridgeOutwardAcpPromptExecutor({
      db: f.db, providerChain: ["codex", "claude", "grok"],
      isProviderAvailable: (provider) => available.has(provider),
      createEngine: (_session, provider) => ({
        executeSurfaceNeutralTurn: async (turn) => {
          attempted.push(provider);
          turn.collect(eventType.runStarted({
            runId: turn.runId, bot: provider, chatId: String(turn.chatId),
            chatKey: turn.chatKey, command: "fake", cwd: f.root, model: null,
          }));
          if (!healthy || provider !== recovered) {
            throw attachProviderFailureEvidence(new Error("MODEL_CAPACITY_EXHAUSTED"), { promptSubmitted: false });
          }
          return { text: "recovered answer", sessionId: "recovered-native", stopReason: "end_turn" };
        },
      }),
    });
    try {
      if (scenario === "selected") execution.selectProvider(session, "codex");
      const app = agent(f, { promptExecutor: execution, workstreams: execution });
      const prompt = (text: string) => call<acp.PromptResponse>(app, acp.methods.agent.session.prompt, {
        sessionId: session.sessionId, prompt: [{ type: "text", text }],
      });
      await expect(prompt("first")).rejects.toThrow();
      const initial = scenario === "selected" ? ["codex", "grok"] : ["grok"];
      expect(attempted).toEqual(initial);
      expect(execution.status(session).selectedProvider).toBe("codex");
      available.add(recovered);
      healthy = true;
      expect(execution.status(session).nextProvider).toBe(recovered);
      await expect(prompt("second")).resolves.toMatchObject({ stopReason: "end_turn" });
      expect(attempted).toEqual([...initial, recovered]);
      expect(execution.status(session)).toMatchObject({ selectedProvider: recovered, nextProvider: recovered });
    } finally { await execution.shutdown(); }
  });

  it("persists a successful capacity fallback for subsequent Runs and restarts (#1489)", async () => {
    const f = fixture();
    f.repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: f.root });
    const attempts: Attempt[] = [];
    let codexUp = true;
    const exec = executor(f.db, attempts, { available: (p) => p === "claude" || codexUp, failCapacityOnce: "codex" });
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    const prompt = () => connectWithAcpInitialization(acp.client({ name: "t" }), app, (client) =>
      client.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "hi" }] }));

    expect(exec.status(f.repo.get("s1")!)).toMatchObject({ selectedProvider: "codex", nextProvider: "codex" });
    await prompt();
    expect(attempts.map((a) => a.provider)).toEqual(["codex", "claude"]);
    expect(exec.status(f.repo.get("s1")!)).toMatchObject({ selectedProvider: "claude", nextProvider: "claude", hasProviderPreference: true });

    codexUp = false;
    const degraded = exec.status(f.repo.get("s1")!);
    expect(degraded).toMatchObject({ selectedProvider: "claude", nextProvider: "claude" });
    expect(degraded.providers).toEqual([{ id: "codex", available: false }, { id: "claude", available: true }]);

    const restarted = executor(f.db, []);
    expect(restarted.status(f.repo.get("s1")!)).toMatchObject({ selectedProvider: "claude", nextProvider: "claude" });
    codexUp = true;
    exec.selectProvider(f.repo.get("s1")!, "codex");
    expect(exec.status(f.repo.get("s1")!)).toMatchObject({ selectedProvider: "codex", nextProvider: "codex" });
    await prompt();
    expect(attempts.at(-1)?.provider).toBe("codex");
  });

  it("distinguishes service shutdown from an explicit user Stop in durable Workstream status", () => {
    const f = fixture();
    const session = f.repo.create({ sessionId: "interrupted", conversationId: "acp:interrupted", cwd: f.root });
    f.db.insertRun("run-for-shutdown", { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:interrupted" }, "codex");
    const update = f.db.raw.prepare("UPDATE bridge_runs SET status = 'cancelled', error = ? WHERE run_id = ?");
    const exec = executor(f.db, []);
    update.run("shutdown", "run-for-shutdown");
    expect(exec.status(session)).toMatchObject({
      state: "cancelled", lastRun: { interrupted: true, error: "Run interrupted by service shutdown." },
    });
    update.run("user", "run-for-shutdown");
    expect(exec.status(session)).toMatchObject({
      state: "cancelled", lastRun: { interrupted: false, error: "Run cancelled by user." },
    });
  });

  it("reports failed and attention states only from durable Run records", async () => {
    const f = fixture();
    f.repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: f.root });
    const exec = executor(f.db, []);
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    failNext = true;
    await expect(connectWithAcpInitialization(acp.client({ name: "t" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "x" }] })))
      .rejects.toMatchObject({ code: -32001 });
    expect(exec.status(f.repo.get("s1")!).state).toBe("failed");

    await connectWithAcpInitialization(acp.client({ name: "t" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "y" }] }));
    expect(exec.status(f.repo.get("s1")!).state).toBe("idle");
    // A provider-recorded "blocked" disposition is the explicit attention signal.
    const runId = f.db.getLatestRunForConversation({ surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" })!.run_id;
    f.db.raw.prepare("UPDATE bridge_runs SET outcome_status = 'blocked' WHERE run_id = ?").run(runId);
    expect(exec.status(f.repo.get("s1")!)).toMatchObject({ state: "attention", lastRun: { outcome: "blocked" } });
  });

  it("recovers an accepted failed prompt and a safe reason after database restart", async () => {
    const f = fixture();
    f.repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: f.root });
    const exec = executor(f.db, []);
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    failNext = true;
    await expect(connectWithAcpInitialization(acp.client({ name: "t" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "accepted before failure" }] })))
      .rejects.toMatchObject({ code: -32001 });

    const retainedHistory = f.sessions.history!("acp:c1");
    expect(retainedHistory[0]).toEqual({ role: "user", text: "accepted before failure" });
    expect(retainedHistory[1]).toMatchObject({
      role: "assistant", text: expect.stringContaining("could not finish this Run"),
    });
    expect(exec.status(f.repo.get("s1")!).lastRun).toMatchObject({ status: "failed", error: expect.any(String) });

    f.db.close();
    f.db = openDb(f.dbPath, { databaseRole: "interactive" });
    f.repo = new OutwardAcpSessionRepository(f.db.raw);
    f.sessions = {
      create: (session) => f.repo.create(session),
      get: (id) => f.repo.get(id),
      list: (cwd, options) => f.repo.list(cwd, options),
      update: (id, change) => f.repo.update(id, change),
      history: (conversationId) => f.db.getRecentConvTurns(conversationId, 200, undefined, OUTWARD_ACP_SURFACE)
        .map((turn) => ({ role: turn.role as "user" | "assistant", text: turn.text })),
    };
    const restarted = executor(f.db, []);
    expect(restarted.status(f.repo.get("s1")!)).toMatchObject({
      state: "failed",
      lastRun: { status: "failed", error: "provider failed" },
    });
    expect(f.sessions.history!("acp:c1")).toEqual(retainedHistory);
  });

  it("does not replay an assistant answer when its terminal Run update fails", async () => {
    const f = fixture();
    const session = f.repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: f.root });
    const exec = executor(f.db, []);
    const app = agent(f, { promptExecutor: exec, workstreams: exec });
    const updateRunCompleted = f.db.updateRunCompleted.bind(f.db);
    f.db.updateRunCompleted = () => false;
    try {
      await expect(connectWithAcpInitialization(acp.client({ name: "t" }), app, (agent) =>
        agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "do not mark complete" }] })))
        .rejects.toMatchObject({ code: -32001 });
    } finally {
      f.db.updateRunCompleted = updateRunCompleted;
    }
    const history = f.sessions.history!(session.conversationId);
    expect(history[0]).toEqual({ role: "user", text: "do not mark complete" });
    expect(history[1]).toMatchObject({
      role: "assistant", text: expect.stringContaining("could not finish this Run"),
    });
    expect(history[1]!.text).not.toContain("Task completed");
    expect(exec.status(session)).toMatchObject({ state: "failed", lastRun: { status: "failed" } });
  });
});
