import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { BridgeEngine } from "../src/engine.js";
import { BridgeOutwardAcpPromptExecutor, OUTWARD_ACP_SURFACE } from "../src/acpServer/execution.js";
import { executionLaneCoordinator } from "../src/executionLaneCoordinator.js";
import { SAFE_SURFACE_CAPABILITIES, TELEGRAM_SURFACE_CAPABILITIES } from "../src/platform.js";
import { attachProviderFailureEvidence } from "../src/providers/failureEvidence.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";
import { setLaneBusyMessageMode } from "../src/busyMessageMode.js";
import { listRunContinuations } from "../src/runContinuation.js";

// The same failure on every surface, through its production admission path and
// a real BridgeEngine. Only the provider invocation and the wire are fakes.
const SURFACES = ["telegram:interactive", "discord:interactive", "slack:T1:A1", OUTWARD_ACP_SURFACE] as const;
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const gate = () => { let open!: () => void; const wait = new Promise<void>((resolve) => { open = resolve; }); return { open, wait }; };

interface Options { afterExecute?: () => Promise<void>; cap?: number; busy?: "queue" | "augment"; deliver?: (chat: string) => Promise<void>; codexReset?: () => Promise<string | null> }

function harness(surface: string, provider: (prompt: string, options: any) => Promise<{ text: string; sessionId: string }>, options: Options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cross-surface-")));
  const db = openDb(join(root, "bridge.sqlite"), { serviceId: surface, databaseRole: "interactive" });
  cleanups.push(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const notices: string[] = [];
  const exec = { runProviderInvocation: vi.fn(async (_bot: string, invocation: any, _cwd: string, opts: any) => provider(String(invocation.prompt), opts)) } as any;
  const common = {
    kind: "codex", surfaceIdentity: surface, botConfig: { command: "codex", modelPreference: ["m"] }, executionMode: "safe" as const,
    pollIntervalMs: 1_000, workingDir: root, maxConcurrentExecutions: options.cap ?? 0, executionCapacityDb: db,
  };
  if (surface !== OUTWARD_ACP_SURFACE) {
    const client = {
      capabilities: TELEGRAM_SURFACE_CAPABILITIES, sendChatAction: vi.fn().mockResolvedValue({ ok: true }),
      editMessageText: vi.fn().mockResolvedValue({ ok: true }),
      sendMessage: vi.fn(async (body: any) => {
        notices.push(String(body.text));
        if (String(body.text).startsWith("answer")) await options.deliver?.(String(body.chat_id));
        return { ok: true, result: { message_id: notices.length } };
      }),
    } as any;
    const engine: BridgeEngine = new BridgeEngine({ ...common, allowedUserIds: new Set(["42"]), busyMessageMode: options.busy ?? "queue", hooks: { onAfterExecute: options.afterExecute } }, db, client, exec);
    const routing = {
      providers: ["codex" as const], available: () => true, engineForProvider: () => engine, deferCapacity: true,
      notify: async (text: string) => { notices.push(text); }, onFallback: async () => undefined, fetchCodexCapacityResetAt: options.codexReset,
    };
    let message = 0;
    return {
      db, notices, chatKey: (chat: string) => chat, drain: (chat: string) => engine.recoverPendingQueue(chat),
      submit: (chat: string, text: string) => engine.handleInteractiveTurn({
        surfaceIdentity: surface, chatKey: chat, actorId: "42", messageId: `m${message += 1}`, text,
        delivery: { chatId: Number(chat), chatType: "private" }, attachments: [],
      } as any, routing),
    };
  }
  const sessions = new OutwardAcpSessionRepository(db.raw);
  const sessionOf = (chat: string) => sessions.get(`s${chat}`) ?? sessions.create({ sessionId: `s${chat}`, conversationId: `acp:${chat}`, cwd: root });
  let executor!: BridgeOutwardAcpPromptExecutor;
  const engine = new BridgeEngine({ ...common, allowedUserIds: new Set(), hooks: {
    onAfterExecute: options.afterExecute,
    onQueuedMessage: (message: any) => executor.executeQueuedMessage(sessions.get(String(message.chatId))!, message) as any,
    onQueueDisposition: (key: string, disposition: any) => (executor as any).projectQueueDisposition(key, disposition),
  } as any }, db, { capabilities: SAFE_SURFACE_CAPABILITIES, async sendMessage() { return {}; } } as any, exec);
  executor = new BridgeOutwardAcpPromptExecutor({
    db, providerChain: ["codex"] as const, lookupSession: (id) => sessions.get(id), enableDeferredCapacity: true,
    maxConcurrentExecutions: options.cap ?? 0, executionCapacityDb: db, fetchCodexCapacityResetAt: options.codexReset,
    createEngine: () => engine,
  } as any);
  let request = 0;
  return {
    db, notices, chatKey: (chat: string) => `acp:${chat}`, drain: (chat: string) => executor.drainQueued(sessionOf(chat)),
    submit: (chat: string, text: string) => {
      const session = sessionOf(chat);
      setLaneBusyMessageMode(db, surface, session.conversationId, options.busy ?? "queue", "queue");
      return executor.execute({
        session, prompt: text, signal: new AbortController().signal, busyMessages: true, deferCapacity: true, requestId: `r${request += 1}`,
        onUpdate: async (update: any) => { if (String(update.content?.text).startsWith("answer")) await options.deliver?.(chat); },
      });
    },
  };
}

describe.each(SURFACES)("shared Core lifecycle on %s", (surface) => {
  it("frees the host slot when the provider ends, not when slow delivery ends", async () => {
    const delivery = gate();
    const order: string[] = [];
    let active = 0; let peak = 0;
    const h = harness(surface, async (prompt) => {
      const task = prompt.includes("zeta-task") ? "zeta" : "alpha";
      order.push(`start:${task}`); peak = Math.max(peak, active += 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1; order.push(`end:${task}`);
      return { text: `answer ${task}`, sessionId: "native" };
    }, { cap: 1, deliver: async (chat) => { if (chat === "1") { order.push("delivering:alpha"); await delivery.wait; } } });
    const first = h.submit("1", "alpha-task");
    await vi.waitFor(() => expect(order).toContain("delivering:alpha"));
    const second = h.submit("2", "zeta-task");
    try {
      await vi.waitFor(() => expect(order).toContain("end:zeta"), { timeout: 3_000 });
      // The finished task keeps its own lane until delivery and settlement end.
      expect(h.db.hasExecutionLaneLock(surface, h.chatKey("1"))).toBe(true);
      expect(peak).toBe(1);
    } finally { delivery.open(); await Promise.all([first, second]); }
    expect(h.db.executionCapacityCount()).toBe(0);
  }, 10_000);

  it("frees host capacity before a slow post-execution hook while keeping the lane", async () => {
    const hook = gate();
    let hooks = 0;
    const started: string[] = [];
    const h = harness(surface, async (prompt) => {
      started.push(prompt);
      return { text: "answer", sessionId: "native" };
    }, { cap: 1, afterExecute: async () => { if (++hooks === 1) await hook.wait; } });
    const first = h.submit("1", "first task");
    await vi.waitFor(() => expect(hooks).toBe(1));
    const second = h.submit("2", "second task");
    try {
      await vi.waitFor(() => expect(started).toHaveLength(2), { timeout: 3_000 });
      expect(h.db.hasExecutionLaneLock(surface, h.chatKey("1"))).toBe(true);
    } finally { hook.open(); await Promise.all([first, second]); }
    expect(h.db.executionCapacityCount()).toBe(0);
  }, 10_000);

  it("never replays an augmentation whose acknowledgement was lost", async () => {
    const finish = gate();
    const started: string[] = []; const steered: string[] = [];
    const h = harness(surface, async (prompt, options) => {
      started.push(prompt);
      options.onSteerReady?.(async (text: string) => { steered.push(text); throw new Error("transport closed after submission"); });
      await finish.wait;
      return { text: "answer", sessionId: "native" };
    }, { busy: "augment" });
    const first = h.submit("1", "original task");
    await vi.waitFor(() => expect(started).toHaveLength(1));
    const second = h.submit("1", "delete the old table");
    await vi.waitFor(() => expect(steered).toEqual(["delete the old table"]));
    finish.open();
    const [, receipt] = await Promise.all([first, second]);
    await h.drain("1");
    expect(steered).toHaveLength(1);
    expect(started).toHaveLength(1);
    expect(h.db.pendingMsgCount(surface, h.chatKey("1"))).toBe(0);
    if (surface === OUTWARD_ACP_SURFACE) expect((receipt as any)._meta["agent-bridge"]).toMatchObject({ status: "uncertain" });
    else expect(h.notices.filter((text) => text.includes("could not confirm"))).toHaveLength(1);
  }, 10_000);

  it("retires an augmentation whose owner died after submission without executing it", async () => {
    const executed: string[] = [];
    const h = harness(surface, async (prompt) => { executed.push(prompt); return { text: "answer", sessionId: "native" }; }, { busy: "augment" });
    const chatKey = h.chatKey("1");
    if (surface === OUTWARD_ACP_SURFACE) await h.submit("1", "seed"); // creates the Workstream
    executed.length = 0;
    const lane = h.db.acquireLock(surface, chatKey)!;
    h.db.insertRun("dead-run", { surfaceIdentity: surface, chatKey }, "codex");
    const id = h.db.enqueueMsg(surface, chatKey, { prompt: "submitted once", chatId: surface === OUTWARD_ACP_SURFACE ? "s1" : 1, chatType: "private", userId: 42,
      scheduledOccurrenceKey: surface === OUTWARD_ACP_SURFACE ? "acp-request:s1:steered" : undefined });
    h.db.claimPendingMsgs(lane);
    expect(h.db.runInTransaction(() => h.db.markPendingSteered(lane, [id]))).toBe(true);
    // Owner death: the lane is recovered by process evidence.
    h.db.raw.prepare("UPDATE execution_locks SET lease_expires_at = ?, acquisition_id = ?")
      .run(new Date(0).toISOString(), "00000000-0000-4000-8000-000000000000/1/1/00000000-0000-4000-8000-000000000001");
    await h.drain("1");
    expect(executed).toEqual([]);
    expect(h.db.pendingMsgCount(surface, chatKey)).toBe(0);
    expect(h.db.getRun("dead-run").status).toBe("failed");
    if (surface === OUTWARD_ACP_SURFACE) {
      expect(JSON.parse(h.db.getSetting("outward-queue-receipt:acp-request:s1:steered")!)).toMatchObject({ status: "uncertain" });
    } else expect(h.notices.filter((text) => text.includes("could not confirm"))).toHaveLength(1);
  });

  it("chooses the same quota retry time from the same Codex evidence", async () => {
    const reset = new Date(Date.now() + 40 * 60_000).toISOString();
    const h = harness(surface, async () => {
      throw attachProviderFailureEvidence(new Error("MODEL_CAPACITY_EXHAUSTED"), { promptSubmitted: false });
    }, { codexReset: async () => reset });
    const before = Date.now();
    await h.submit("1", "quota task");
    const [wait] = listRunContinuations(h.db, surface);
    expect(wait).toMatchObject({ state: "pending", capacityWait: true });
    const delay = Date.parse(wait.dueAt) - before;
    expect(delay).toBeGreaterThan(39 * 60_000);
    expect(delay).toBeLessThan(41 * 60_000);
  });

  it("records one cancelled Run and never retries when Stop wins during execution", async () => {
    const finish = gate();
    let calls = 0;
    const h = harness(surface, async () => { calls += 1; await finish.wait; return { text: "answer", sessionId: "native" }; });
    const running = h.submit("1", "long task");
    await vi.waitFor(() => expect(calls).toBe(1));
    const lane = JSON.stringify([surface, h.chatKey("1")]);
    if (surface === OUTWARD_ACP_SURFACE) h.db.setSetting(`outward-stop-fence:${h.chatKey("1")}`, new Date().toISOString());
    else executionLaneCoordinator(h.db, surface).markAborted(lane);
    finish.open();
    await running;
    expect(h.db.raw.prepare("SELECT status FROM bridge_runs").all()).toEqual([{ status: "cancelled" }]);
    expect(h.db.getRecentConvTurns(h.chatKey("1"), 10).filter((turn) => turn.role === "assistant")).toEqual([]);
    executionLaneCoordinator(h.db, surface).clearAborted(lane);
    h.db.raw.prepare("DELETE FROM settings WHERE key LIKE 'outward-stop-fence:%'").run();
    await h.drain("1");
    expect(calls).toBe(1);
  });
});
