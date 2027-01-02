import * as cli from "../src/cli.js";
import { ChildProcess } from "node:child_process";
import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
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
import { listRunContinuations, requestRunContinuation } from "../src/runContinuation.js";
import { resumeOutwardCapacityWait } from "../src/acpServer/continuationWorker.js";
import { scanRunContinuations } from "../src/runContinuation.js";
import { stageOutwardAcpAttachments } from "../src/acpServer/attachments.js";
import { recordRunOutcome } from "../src/runOutcome.js";
import { MissingAcpAnswerError } from "../src/providers/acpRuntime.js";

// The same failure on every surface, through its production admission path and
// a real BridgeEngine. Only the provider invocation and the wire are fakes.
const SURFACES = ["telegram:interactive", "discord:interactive", "slack:T1:A1", OUTWARD_ACP_SURFACE] as const;
const cleanups: Array<() => void> = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

const gate = () => { let open!: () => void; const wait = new Promise<void>((resolve) => { open = resolve; }); return { open, wait }; };
const settleFor = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Options {
  afterExecute?: () => Promise<void>;
  cap?: number;
  busy?: "queue" | "augment";
  deliver?: (chat: string, text?: string) => Promise<void>;
  codexReset?: () => Promise<string | null>;
  leaseMs?: number;
  sharedRoot?: string;
}

function harness(
  surface: string,
  provider: (prompt: string, options: any, invocation?: any) => Promise<{ text: string; sessionId: string; stopReason?: string }>,
  options: Options = {},
) {
  const root = options.sharedRoot ?? realpathSync(mkdtempSync(join(tmpdir(), "cross-surface-")));
  const dbPath = join(root, "bridge.sqlite");
  const db = openDb(dbPath, { serviceId: surface, databaseRole: "interactive", ...(options.leaseMs ? { lockLeaseMs: options.leaseMs } : {}) });
  cleanups.push(() => { db.close(); if (!options.sharedRoot) rmSync(root, { recursive: true, force: true }); });
  const notices: string[] = [];
  const uploadedFiles = new Map<string, string>();
  const exec = { runProviderInvocation: vi.fn(async (_bot: string, invocation: any, _cwd: string, opts: any, request: any) => provider(String(invocation.prompt).split("[End context").pop()!.replace(/^.*?\]\n/s, ""), opts, request)) } as any;
  const common = {
    kind: "codex", surfaceIdentity: surface, botConfig: { command: "codex", modelPreference: ["m"] }, executionMode: "safe" as const,
    pollIntervalMs: 1_000, workingDir: root, maxConcurrentExecutions: options.cap ?? 0, executionCapacityDb: db,
  };
  if (surface !== OUTWARD_ACP_SURFACE) {
    const client = {
      capabilities: TELEGRAM_SURFACE_CAPABILITIES, sendChatAction: vi.fn().mockResolvedValue({ ok: true }),
      editMessageText: vi.fn().mockResolvedValue({ ok: true }),
      getFilePath: vi.fn(async (fileId: string) => fileId),
      downloadFile: vi.fn(async (filePath: string, localPath: string) => {
        writeFileSync(localPath, uploadedFiles.get(filePath) ?? "default-bytes");
      }),
      sendMessage: vi.fn(async (body: any) => {
        const text = String(body.text);
        notices.push(text);
        if (text.startsWith("answer") || text.startsWith("Error:") || text.startsWith("⏹️") || text.includes("could not confirm")) await options.deliver?.(String(body.chat_id), text);
        return { ok: true, result: { message_id: notices.length } };
      }),
    } as any;
    const engine: BridgeEngine = new BridgeEngine({ ...common, allowedUserIds: new Set(["42"]), busyMessageMode: options.busy ?? "queue", hooks: { onAfterExecute: options.afterExecute } }, db, client, exec);
    const routing = {
      providers: ["codex" as const], available: () => true, engineForProvider: () => engine, deferCapacity: true,
      notify: async (text: string) => { notices.push(text); await options.deliver?.("notify", text); }, onFallback: async () => undefined, fetchCodexCapacityResetAt: options.codexReset,
    };
    let message = 0;
    return {
      db, dbPath, root, notices, engine, chatKey: (chat: string) => chat, drain: (chat: string) => engine.recoverPendingQueue(chat),
      stop: (chat: string) => engine.discardPendingMessages(chat),
      setBusy: (chat: string, mode: "interrupt" | "augment") => setLaneBusyMessageMode(db, surface, chat, mode, "queue"),
      userStop: (chat: string): Promise<unknown> => engine.handleInteractiveTurn({
        surfaceIdentity: surface, chatKey: chat, actorId: "42", messageId: `m${message += 1}`, text: "/stop",
        delivery: { chatId: Number(chat), chatType: "private" }, attachments: [],
      } as any, routing),
      submit: (chat: string, text: string, attachment?: { name: string; content: string }) => {
        const fileId = attachment ? `file-${message + 1}` : undefined;
        if (fileId && attachment) uploadedFiles.set(fileId, attachment.content);
        return engine.handleInteractiveTurn({
          surfaceIdentity: surface, chatKey: chat, actorId: "42", messageId: `m${message += 1}`, text,
          delivery: { chatId: Number(chat), chatType: "private" },
          attachments: fileId && attachment ? [{ fileId, fileName: attachment.name, mimeType: "text/plain" }] : [],
        } as any, routing);
      },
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
  let busy = options.busy;
  return {
    db, dbPath, root, notices, engine, executor, chatKey: (chat: string) => `acp:${chat}`, drain: async (chat: string) => {
      const wait = listRunContinuations(db, surface).find((w) => w.capacityWait && w.state === "pending");
      if (wait) await scanRunContinuations(db, surface,
        (claimed) => resumeOutwardCapacityWait(db, (id) => sessions.get(id), executor, claimed), Date.parse(wait.dueAt) + 1);
      await executor.drainQueued(sessionOf(chat));
    },
    stop: (chat: string) => executor.cancel(sessionOf(chat)),
    setBusy: (_chat: string, mode: "interrupt" | "augment") => { busy = mode as any; },
    userStop: (chat: string): Promise<unknown> => executor.cancel(sessionOf(chat)),
    submit: async (chat: string, text: string, attachment?: { name: string; content: string }) => {
      const session = sessionOf(chat);
      setLaneBusyMessageMode(db, surface, session.conversationId, busy ?? "queue", "queue");
      return stageOutwardAcpAttachments(root, attachment ? [{
        type: "resource", resource: { uri: `file:///${attachment.name}`, mimeType: "text/plain", text: attachment.content },
      }] : [], async (attachments) => executor.execute({
        session, prompt: text, attachments, signal: new AbortController().signal, busyMessages: true, deferCapacity: true,
        ordinaryContinuations: true, answerPreview: true, requestId: `r${request += 1}`,
        onUpdate: async (update: any) => {
          const chunk = String(update.content?.text ?? "");
          if (chunk.startsWith("answer") || update._meta?.["agent-bridge/preview-reset"]) {
            await options.deliver?.(chat, chunk || "preview-reset");
          }
        },
      }));
    },
  };
}

it("shares one capacity owner and durable database across simultaneous Desk and native turns without sharing Stop or history authority", async () => {
  const nativeGate = gate(), deskGate = gate();
  const started: string[] = [];
  const telegram = harness("telegram:interactive", async () => {
    started.push("telegram");
    await nativeGate.wait;
    return {text:"answer telegram private",sessionId:"native-private"};
  },{cap:2});
  const discord = harness("discord:interactive", async () => {
    started.push("discord");
    return {text:"answer discord private",sessionId:"discord-private"};
  },{cap:2,sharedRoot:telegram.root});
  const desk = harness(OUTWARD_ACP_SURFACE, async () => {
    started.push("desk");
    await deskGate.wait;
    return {text:"answer desk private",sessionId:"desk-private"};
  },{cap:2,sharedRoot:telegram.root});
  expect(desk.dbPath).toBe(discord.dbPath);
  const nativeRun = telegram.submit("1","telegram objective");
  let deskRun: Promise<unknown> | undefined;
  try {
    await vi.waitFor(()=>expect(started).toEqual(["telegram"]));
    deskRun=desk.submit("1","desk objective");
    await vi.waitFor(()=>expect(started).toEqual(["telegram","desk"]));
    expect(telegram.db.executionCapacityCount()).toBe(2);
    expect(await discord.submit("1","discord objective")).not.toBe("failed");
    expect(started).not.toContain("discord");
    const stop=Promise.resolve(telegram.userStop("1"));
    nativeGate.open();
    await Promise.all([nativeRun,stop]);
    expect(desk.db.hasExecutionLaneLock(OUTWARD_ACP_SURFACE,desk.chatKey("1"))).toBe(true);
    await discord.drain("1");
    expect(started).toEqual(["telegram","desk","discord"]);
    deskGate.open();
    await deskRun;
    const outcomes=telegram.db.raw.prepare("SELECT surface_identity,status FROM bridge_runs ORDER BY surface_identity").all();
    expect(outcomes).toEqual([{surface_identity:OUTWARD_ACP_SURFACE,status:"done"},
      {surface_identity:"discord:interactive",status:"done"},{surface_identity:"telegram:interactive",status:"cancelled"}]);
    const histories=telegram.db.raw.prepare("SELECT surface_identity,role,text FROM conversation_turns WHERE role='assistant' ORDER BY surface_identity").all();
    expect(histories).toEqual([
      expect.objectContaining({surface_identity:OUTWARD_ACP_SURFACE,text:"answer desk private"}),
      expect.objectContaining({surface_identity:"discord:interactive",text:"answer discord private"}),
    ]);
    expect(telegram.db.executionCapacityCount()).toBe(0);
  } finally {
    nativeGate.open();deskGate.open();
    await Promise.allSettled([nativeRun,...(deskRun ? [deskRun] : [])]);
  }
},20_000);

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
      // ACP settles and releases Core lane ownership before its final wire
      // notification; messaging still owns the delivery phase.
      expect(h.db.hasExecutionLaneLock(surface, h.chatKey("1"))).toBe(surface !== OUTWARD_ACP_SURFACE);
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
    if (surface === OUTWARD_ACP_SURFACE) {
      expect((receipt as any)._meta["agent-bridge"]).toMatchObject({ status: "uncertain" });
      expect(JSON.parse(h.db.getSetting("outward-queue-receipt:acp-request:s1:r2")!)).toMatchObject({ status: "uncertain", prompt: "delete the old table" });
    }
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
      expect(JSON.parse(h.db.getSetting("outward-queue-receipt:acp-request:s1:steered")!)).toMatchObject({ status: "uncertain", prompt: "submitted once" });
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

  // Finding 1 (P1): accepted attachments survive direct deferral & admission fault
  it("retains accepted attachment bytes across host-capacity deferral in augment mode and cleans after retirement", async () => {
    const lane1 = gate();
    const seenAttachments: Array<{ prompt: string; path: string; content: string }> = [];
    let lane1Started = false;
    const h = harness(surface, async (prompt, _opts, invocation) => {
      if (prompt.includes("blocker-task")) {
        lane1Started = true;
        await lane1.wait;
        return { text: "answer blocker", sessionId: "s1" };
      }
      const files: string[] = invocation?.attachments ?? [];
      for (const file of files) {
        seenAttachments.push({ prompt, path: file, content: readFileSync(file, "utf8") });
      }
      return { text: "answer payload", sessionId: "s2" };
    }, { cap: 1, busy: "augment" });

    const first = h.submit("1", "blocker-task");
    await vi.waitFor(() => expect(lane1Started).toBe(true));
    await h.submit("2", "inspect file", { name: "note.txt", content: "accepted-payload-bytes" });
    expect(h.db.pendingMsgCount(surface, h.chatKey("2"))).toBe(1);

    lane1.open();
    await first;
    await h.drain("2");

    await vi.waitFor(() => expect(h.db.pendingMsgCount(surface, h.chatKey("2"))).toBe(0));
    expect(seenAttachments).toHaveLength(1);
    expect(seenAttachments[0].content).toBe("accepted-payload-bytes");
    expect(h.db.pendingMsgCount(surface, h.chatKey("2"))).toBe(0);
    await vi.waitFor(() => expect(existsSync(seenAttachments[0].path)).toBe(false));
  }, 10_000);

  it.each(["augment", "queue"] as const)("retains accepted attachment bytes across a pre-admission fault in %s mode and cleans them on retirement", async (busy) => {
    const seen: Array<{ path: string; content: string }> = [];
    const h = harness(surface, async (_prompt, _opts, invocation) => {
      for (const file of (invocation?.attachments ?? [])) {
        seen.push({ path: file, content: readFileSync(file, "utf8") });
      }
      return { text: "answer recovered", sessionId: "s1" };
    }, { busy });

    const origInsertRun = h.db.insertRun.bind(h.db);
    let failOnce = true;
    vi.spyOn(h.db, "insertRun").mockImplementation((...args: Parameters<typeof origInsertRun>) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("SQLITE_BUSY: database is locked");
      }
      return origInsertRun(...args);
    });

    if (surface === OUTWARD_ACP_SURFACE) {
      // Queue behind an active lock, then fail admission once during drain.
      const blocker = h.db.acquireLock(surface, h.chatKey("1"))!;
      await h.submit("1", "faulted attachment", { name: "doc.txt", content: "survives-admission-fault" });
      h.db.unlock(blocker);
      await h.drain("1").catch(() => undefined);
    } else {
      await h.submit("1", "faulted attachment", { name: "doc.txt", content: "survives-admission-fault" });
    }
    if (h.db.pendingMsgCount(surface, h.chatKey("1")) > 0) {
      await h.drain("1");
    }
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0].content).toBe("survives-admission-fault");
    expect(existsSync(seen[0].path)).toBe(false);
    expect(h.db.pendingMsgCount(surface, h.chatKey("1"))).toBe(0);
  }, 10_000);

  // Authorized augment fallback: stop the active invocation, then resume its
  // durable original input together with only definitively unsubmitted additions.
  it.each(["promptRequired", "unavailable", "attachment", "uncertain-then-unsteerable"] as const)(
    "resumes an amended objective after %s steering cannot continue",
    async (scenario) => {
      const finishFirst = gate();
      const firstStarted = gate();
      let originalEffects = 0;
      let additionEffects = 0;
      let steerCalls = 0;
      let amendedRunFinished = false;
      const seenAttachments: string[] = [];
      const amendedPrompts: string[] = [];

      const h = harness(surface, async (prompt, opts, invocation) => {
        if (prompt.includes("original-effect") && prompt.includes("follow-up-addition")) amendedPrompts.push(prompt);
        if (prompt.includes("original-effect") && !prompt.includes("follow-up-addition")) {
          originalEffects += 1;
          if (scenario !== "unavailable") {
            opts.onSteerReady?.(async () => {
              steerCalls += 1;
              if (scenario === "promptRequired") return { outcome: "promptRequired", reason: "noRunningTurn" };
              if (scenario === "uncertain-then-unsteerable" && steerCalls === 1) throw new Error("transport dropped");
              return { outcome: "promptRequired", reason: "noRunningTurn" };
            });
          }
          firstStarted.open();
          await finishFirst.wait;
          return { text: "", sessionId: "native-1", stopReason: "cancelled" };
        }
        if (prompt.includes("follow-up-addition")) {
          additionEffects += 1;
          for (const file of (invocation?.attachments ?? [])) {
            seenAttachments.push(readFileSync(file, "utf8"));
          }
          amendedRunFinished = true;
        }
        return { text: "answer addition", sessionId: "native-2" };
      }, { busy: "augment", cap: 1 });

      const first = scenario === "attachment"
        ? h.submit("1", "original-effect", { name: "original.txt", content: "original-content" })
        : h.submit("1", "original-effect");
      await firstStarted.wait;

      let second: Promise<unknown>;
      let third: Promise<unknown> | undefined;
      if (scenario === "attachment") {
        second = h.submit("1", "follow-up-addition", { name: "extra.txt", content: "attached-content" });
      } else if (scenario === "uncertain-then-unsteerable") {
        second = h.submit("1", "uncertain-middle");
        await second;
        third = h.submit("1", "follow-up-addition");
      } else {
        second = h.submit("1", "follow-up-addition");
      }

      if (scenario === "promptRequired") await vi.waitFor(() => expect(steerCalls).toBe(1));
      if (scenario === "uncertain-then-unsteerable") await vi.waitFor(() => expect(steerCalls).toBe(2));
      await new Promise(resolve => setTimeout(resolve, 100));
      finishFirst.open();
      await Promise.all([first, second, ...(third ? [third] : [])]);
      await h.drain("1");
      await vi.waitFor(() => expect(amendedRunFinished).toBe(true), { timeout: 3_000 });

      expect(originalEffects).toBe(1);
      expect(amendedPrompts).toHaveLength(1);
      expect(amendedPrompts[0]).toContain("original-effect");
      expect(amendedPrompts[0]).toContain("follow-up-addition");
      expect(amendedPrompts[0]).toContain("inspect");
      expect(amendedPrompts[0]).not.toContain("uncertain-middle");
      if (scenario === "attachment") expect(seenAttachments).toEqual(["original-content", "attached-content"]);
      expect(h.db.pendingMsgCount(surface, h.chatKey("1"))).toBe(0);
    },
    10_000,
  );

  // Finding 3 (P1): provider cancellation settles Run, queue, and originating continue wake atomically
  it("settles provider cancellation atomically with originating continue wake across SQLite connections", async () => {
    let observedBeforeSettle: { status: string; wakeState: string } | null = null;
    const h = harness(surface, async (_prompt, opts) => {
      const runId = opts.eventContext.runId as string;
      const chatKey = h.chatKey("1");
      const lock = h.db.raw.prepare("SELECT service_id, run_id, acquisition_id FROM execution_locks WHERE surface = ? AND chat_key = ?")
        .get(surface, chatKey) as { service_id: string; run_id: string; acquisition_id: string };
      recordRunOutcome(h.db, {
        runId, surfaceIdentity: surface, chatKey, provider: "codex", status: "continue", detail: "more work pending",
        lock: { serviceId: lock.service_id, runId: lock.run_id, acquisitionId: lock.acquisition_id },
      });
      requestRunContinuation(h.db, {
        originRunId: runId, surfaceIdentity: surface, chatKey, provider: "codex",
        afterSeconds: 60, reason: "more work pending",
        ...(surface === OUTWARD_ACP_SURFACE ? { outwardSessionId: "s1" } : { delivery: { chatId: 1, chatType: "private" } }),
      });
      return { text: "", sessionId: "native-cancelled", stopReason: "cancelled" };
    });

    const secondConn = new Database(h.dbPath, { readonly: true });
    cleanups.push(() => secondConn.close());
    const origSettle = (await import("../src/events/store.js")).EventStore.settleAcceptedRun;
    vi.spyOn((await import("../src/events/store.js")).EventStore, "settleAcceptedRun").mockImplementation((db, input) => {
      const runRow = secondConn.prepare("SELECT status FROM bridge_runs WHERE run_id = ?").get(input.runId) as { status: string } | undefined;
      const wakes = listRunContinuations(h.db, surface);
      observedBeforeSettle = { status: runRow?.status ?? "missing", wakeState: wakes[0]?.state ?? "missing" };
      return origSettle(db, input);
    });

    await h.submit("1", "continue then cancel");

    // Before settleAcceptedRun commits, the Run must still be 'running' on a second connection.
    expect(observedBeforeSettle).toEqual({ status: "running", wakeState: "pending" });
    const [run] = h.db.raw.prepare("SELECT run_id, status FROM bridge_runs").all() as Array<{ run_id: string; status: string }>;
    expect(run.status).toBe("cancelled");
    expect(h.db.getEventsForRun(run.run_id).some((e) => e.type === "run.cancelled")).toBe(true);
    // Originating ordinary continuation must be cancelled atomically without running any scanner.
    const wakes = listRunContinuations(h.db, surface);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].state).toBe("cancelled");
    expect(h.db.pendingMsgCount(surface, h.chatKey("1"))).toBe(0);
  }, 10_000);

  it("frees the host slot on provider cancellation before slow output cleanup", async () => {
    const cleanup = gate();
    const cleanupStarted = gate();
    let calls = 0;
    const h = harness(surface, async () => {
      if (++calls === 1) return { text: "", sessionId: "native", stopReason: "cancelled" };
      return { text: "answer second", sessionId: "native" };
    }, { cap: 1 });
    const original = (h.engine as any)._cleanTerminalOutputDir.bind(h.engine);
    vi.spyOn(h.engine as any, "_cleanTerminalOutputDir").mockImplementation(async (...args: any[]) => {
      if (args[1] === "provider cancellation") { cleanupStarted.open(); await cleanup.wait; }
      return original(...args);
    });
    const first = h.submit("1", "cancel-first");
    await cleanupStarted.wait;
    const second = h.submit("2", "second-task");
    try {
      await vi.waitFor(() => expect(calls).toBe(2));
      expect(h.db.hasExecutionLaneLock(surface, h.chatKey("1"))).toBe(true);
    } finally { cleanup.open(); await Promise.all([first, second]); }
    expect(h.db.executionCapacityCount()).toBe(0);
  }, 10_000);

  // Review 6176626919: containment never waits for steering or for a notice. The
  // provider is a real process with an observable effect; gates open only at the end.
  it.each([
    ["stop", "rpc"], ["interrupt", "rpc"],
    ...(surface === OUTWARD_ACP_SURFACE ? [] : [["stop", "notice"], ["interrupt", "notice"]]),
  ] as Array<["stop" | "interrupt", "rpc" | "notice"]>)(
    "starts %s containment while a steering %s is still blocked", async (mode, blocked) => {
      const late = gate(); const entered = gate();
      const executed: string[] = []; const steered: string[] = [];
      let effects = "";
      const h = harness(surface, async (prompt, opts) => {
        executed.push(prompt);
        if (executed.length > 1) {
          opts.onSteerReady?.(async (text: string) => { steered.push(`replacement:${text}`); return { outcome: "injected" }; });
          return { text: "answer replacement", sessionId: "native-2" };
        }
        opts.onSteerReady?.(async (text: string) => {
          steered.push(text);
          if (blocked === "notice") throw new Error("ambiguous acknowledgement");
          entered.open(); await late.wait;
          return { outcome: "injected" };
        });
        await cli.runCli(process.execPath, ["-e",
          "const fs=require('node:fs');setInterval(()=>fs.appendFileSync(process.argv[1],'x'),10)", effects], h.root, opts);
        return { text: "answer original", sessionId: "native-1" };
      }, { busy: "augment", deliver: async (_chat, text) => {
        if (blocked === "notice" && text?.includes("could not confirm")) { entered.open(); await late.wait; }
        if (text?.startsWith("⏹️")) await late.wait;
      } });
      effects = join(h.root, "effects");
      const size = () => existsSync(effects) ? statSync(effects).size : 0;
      const work: Array<Promise<unknown>> = [h.submit("1", "original work").catch(() => undefined)];
      await vi.waitFor(() => expect(size()).toBeGreaterThan(0));
      work.push(h.submit("1", "added instruction").catch(() => undefined));
      await entered.wait;
      try {
        if (mode === "stop") {
          work.push(Promise.resolve(h.userStop("1")));
          // Effects cease and new input runs with both gates still closed.
          await vi.waitFor(() => expect(h.db.raw.prepare("SELECT status FROM bridge_runs").all()).toEqual([{ status: "cancelled" }]), { timeout: 8_000 });
        } else {
          h.setBusy("1", "interrupt");
        }
        work.push(h.submit("1", "replacement work").catch(() => undefined));
        await vi.waitFor(() => expect(executed).toHaveLength(2), { timeout: 8_000 });
        const stoppedAt = size();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(size()).toBe(stoppedAt);
      } finally { late.open(); await Promise.all(work); }
      await h.drain("1");
      // A late acknowledgement neither replays input nor touches the new Run.
      expect(executed[1]).toContain("replacement work");
      expect(executed).toHaveLength(2);
      expect(steered).toEqual(["added instruction"]);
      expect(h.db.raw.prepare("SELECT status FROM bridge_runs ORDER BY rowid").all()).toEqual([{ status: "cancelled" }, { status: "done" }]);
      expect(h.db.pendingMsgCount(surface, h.chatKey("1"))).toBe(0);
      expect(h.db.hasExecutionLaneLock(surface, h.chatKey("1"))).toBe(false);
    }, 20_000);

  it("steers for a conversation that selected augment over a queue default", async () => {
    const finish = gate(); const started = gate();
    const executed: string[] = []; const steered: string[] = [];
    const h = harness(surface, async (prompt, opts) => {
      executed.push(prompt);
      opts.onSteerReady?.(async (text: string) => { steered.push(text); return { outcome: "injected" }; });
      started.open(); await finish.wait;
      return { text: "answer", sessionId: "native" };
    }, { busy: "queue" });
    const first = h.submit("1", "original work"); await started.wait;
    h.setBusy("1", "augment");
    const second = h.submit("1", "added instruction");
    try { await vi.waitFor(() => expect(steered).toEqual(["added instruction"])); }
    finally { finish.open(); await Promise.all([first, second]); }
    expect(executed).toHaveLength(1);
    expect(h.db.getRecentConvTurns(h.chatKey("1"), 10).map((turn) => [turn.role, turn.text]))
      .toEqual([["user", "original work"], ["user", "added instruction"], ["assistant", "answer"]]);
  });

  it("keeps the conversation moving when the write that records a steering result fails", async () => {
    const finish = gate(); const started = gate();
    const executed: string[] = []; const steered: string[] = [];
    const h = harness(surface, async (prompt, opts) => {
      executed.push(prompt);
      opts.onSteerReady?.(async (text: string) => { steered.push(text); return { outcome: "injected" }; });
      if (executed.length === 1) { started.open(); await finish.wait; }
      return { text: "answer", sessionId: "native" };
    }, { busy: "augment" });
    const first = h.submit("1", "original work"); await started.wait;
    vi.spyOn(h.db, "retireSteeredMsgs").mockImplementationOnce(() => { throw new Error("database is locked"); });
    await h.submit("1", "added instruction").catch(() => undefined);
    finish.open(); await first;
    await vi.waitFor(() => expect(h.db.hasExecutionLaneLock(surface, h.chatKey("1"))).toBe(false), { timeout: 3_000 });
    await h.submit("1", "next task"); await h.drain("1");
    // The submitted instruction is retired as uncertain; it never runs a second time.
    await vi.waitFor(() => expect(h.db.pendingMsgCount(surface, h.chatKey("1"))).toBe(0));
    expect(steered).toEqual(["added instruction"]);
    expect(executed).toHaveLength(2);
    expect(executed[1]).toContain("next task");
  }, 10_000);

  it("preserves queued work when shutdown fences an admitted Run", async () => {
    vi.stubEnv("AGENT_BRIDGE_KILL_GRACE_MS", "100");
    const started = join(tmpdir(), `bridge-shutdown-${process.pid}-${Math.random()}`);
    cleanups.push(() => rmSync(started, { force: true }));
    const executed: string[] = [];
    const h = harness(surface, async (prompt, opts) => {
      executed.push(prompt);
      if (executed.length === 1) await cli.runCli(process.execPath, ["-e", `require('node:fs').writeFileSync(${JSON.stringify(started)},'1');setInterval(()=>{},1000)`], h.root, opts);
      return { text: "answer", sessionId: "native" };
    }, { cap: 1, busy: "queue", leaseMs: 300 });
    const first = h.submit("1", "shutdown-original").catch(() => undefined);
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 5000 });
    const queued = h.submit("1", "shutdown-successor").catch(() => undefined);
    await vi.waitFor(() => expect(h.db.raw.prepare("SELECT COUNT(*) AS n FROM pending_messages").get()).toEqual({ n: 1 }));
    if (surface === OUTWARD_ACP_SURFACE) await h.executor!.shutdown();
    else await cli.shutdownCliProcessesAndWait();
    await Promise.all([first, queued]);
    expect(executed).toHaveLength(1);
    expect(h.db.raw.prepare("SELECT COUNT(*) AS n FROM pending_messages").get()).toEqual({ n: 1 });
  }, 15_000);

  it.runIf(surface !== OUTWARD_ACP_SURFACE)("settles an active queue item on shutdown and leaves its successor for recovery", async () => {
    vi.stubEnv("AGENT_BRIDGE_KILL_GRACE_MS", "100");
    const bStarted = join(tmpdir(), `bridge-shutdown-b-${process.pid}-${Math.random()}`);
    cleanups.push(() => rmSync(bStarted, { force: true }));
    const first = gate();
    const executed: string[] = [];
    const h = harness(surface, async (prompt, opts) => {
      const item = ["shutdown-A", "shutdown-B", "shutdown-C"].find((value) => prompt.includes(value));
      if (item) executed.push(item);
      if (item === "shutdown-A") await first.wait;
      if (item === "shutdown-B") await cli.runCli(process.execPath, ["-e", `require('node:fs').writeFileSync(${JSON.stringify(bStarted)},'1');setInterval(()=>{},1000)`], h.root, opts);
      return { text: `answer ${item}`, sessionId: "native" };
    }, { busy: "queue", leaseMs: 300 });
    const a = h.submit("1", "shutdown-A").catch(() => undefined);
    await vi.waitFor(() => expect(executed).toContain("shutdown-A"));
    const b = h.submit("1", "shutdown-B").catch(() => undefined);
    const c = h.submit("1", "shutdown-C").catch(() => undefined);
    await vi.waitFor(() => expect(h.db.pendingMsgCount(surface, h.chatKey("1"))).toBe(2));
    first.open();
    await vi.waitFor(() => expect(executed).toContain("shutdown-B"), { timeout: 5_000 });
    await vi.waitFor(() => expect(existsSync(bStarted)).toBe(true), { timeout: 5_000 });
    await cli.shutdownCliProcessesAndWait();
    await Promise.all([a, b, c]);
    expect(executed).toEqual(["shutdown-A", "shutdown-B"]);
    expect(h.db.raw.prepare("SELECT status, COUNT(*) AS n FROM bridge_runs GROUP BY status ORDER BY status").all())
      .toEqual([{ status: "done", n: 2 }]);
    expect(h.db.pendingMsgCount(surface, h.chatKey("1"))).toBe(1);
    await h.drain("1");
    expect(executed).toEqual(["shutdown-A", "shutdown-B", "shutdown-C"]);
    expect(h.db.pendingMsgCount(surface, h.chatKey("1"))).toBe(0);
  }, 15_000);

  it("keeps the lane and slot until a supervised child recovers from signal denial", async () => {
    vi.stubEnv("AGENT_BRIDGE_KILL_GRACE_MS", "100");
    const executed: string[] = [];
    const pidFile = join(tmpdir(), `bridge-signal-${process.pid}-${Math.random()}`);
    cleanups.push(() => { try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* gone */ } rmSync(pidFile, { force: true }); });
    const h = harness(surface, async (prompt, opts) => {
      executed.push(prompt);
      if (executed.length === 1) await cli.runCli(process.execPath, ["-e", `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000)`], h.root, opts);
      return { text: "answer", sessionId: "native" };
    }, { cap: 1, busy: "queue", leaseMs: 300 });
    const first = h.submit("1", "original work").catch(() => undefined);
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 5000 });
    const pid = Number(readFileSync(pidFile, "utf8"));
    const realKill = process.kill.bind(process);
    const originalChildKill = ChildProcess.prototype.kill;
    let denied = true;
    vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: NodeJS.Signals | number) => {
      if (denied && target === -pid) throw Object.assign(new Error("denied"), { code: "EPERM" });
      return realKill(target, signal);
    }) as typeof process.kill);
    vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(function (this: ChildProcess, signal) {
      if (denied && this.pid === pid) { this.emit("error", Object.assign(new Error("denied"), { code: "EPERM" })); return false; }
      return originalChildKill.call(this, signal);
    });
    const stop = Promise.resolve(h.userStop("1"));
    const replacement = h.submit("1", "replacement work").catch(() => undefined);
    const other = h.submit("2", "other lane").catch(() => undefined);
    try {
      await settleFor(1600);
      expect(executed).toHaveLength(1);
      expect(h.db.hasExecutionLaneLock(surface, h.chatKey("1"))).toBe(true);
      expect(h.db.executionCapacityCount()).toBe(1);
      denied = false;
      await vi.waitFor(() => expect(executed).toHaveLength(3), { timeout: 10_000 });
      await Promise.all([first, stop, replacement, other]);
      expect(executed.filter((p) => p.includes("original work"))).toHaveLength(1);
      expect(executed.filter((p) => p.includes("replacement work"))).toHaveLength(1);
      expect(executed.filter((p) => p.includes("other lane"))).toHaveLength(1);
      await vi.waitFor(() => expect(h.db.executionCapacityCount()).toBe(0), { timeout: 5000 });
      await vi.waitFor(() => expect(h.db.raw.prepare("SELECT status, COUNT(*) AS n FROM bridge_runs GROUP BY status ORDER BY status").all())
        .toEqual([{ status: "cancelled", n: 1 }, { status: "done", n: 2 }]), { timeout: 5000 });
    } finally { denied = false; try { realKill(-pid, "SIGKILL"); } catch { /* gone */ } await Promise.all([first, stop, replacement, other]); }
  }, 25_000);

  it("frees a conversation whose final cleanup met a transient database failure", async () => {
    const executed: string[] = []; let failing = false;
    const h = harness(surface, async (prompt) => { executed.push(prompt); return { text: `answer ${executed.length}`, sessionId: "native" }; },
      { leaseMs: 300, deliver: async (_chat, text) => { if (text === "answer 1") { failing = true; setTimeout(() => { failing = false; }, 150); } } });
    const ownsLock = h.db.ownsLock.bind(h.db);
    vi.spyOn(h.db, "ownsLock").mockImplementation((lane) => { if (failing) throw new Error("SQLITE_IOERR: disk I/O error"); return ownsLock(lane); });
    await h.submit("1", "original work").catch(() => undefined);
    await vi.waitFor(() => expect(failing).toBe(false));
    await h.submit("1", "next task").catch(() => undefined);
    await vi.waitFor(() => expect(executed).toHaveLength(2), { timeout: 5_000 });
    expect(executed[1]).toContain("next task");
    await vi.waitFor(() => expect(h.db.hasExecutionLaneLock(surface, h.chatKey("1"))).toBe(false), { timeout: 5_000 });
  }, 15_000);

  // An augmentation in flight is never abort authority for the original Run.
  it.each([
    ["none", "quota"], ["rpc", "quota"], ["none", "outcome"], ["rpc", "outcome"], ["stop", "quota"], ["stop", "outcome"],
    ...(surface === OUTWARD_ACP_SURFACE ? [] : [["notice", "quota"], ["notice", "outcome"]]),
  ] as Array<["none" | "rpc" | "notice" | "stop", "quota" | "outcome"]>)(
    "settles the original Run by its own evidence: pending augmentation %s, provider ends with %s", async (pending, ending) => {
      const late = gate(); const entered = gate(); const finish = gate(); const started = gate();
      const h = harness(surface, async (_prompt, opts) => {
        opts.onSteerReady?.(async () => {
          if (pending === "notice") throw new Error("ambiguous acknowledgement");
          entered.open(); await late.wait;
          return { outcome: "injected" };
        });
        started.open(); await finish.wait;
        if (ending === "quota") throw attachProviderFailureEvidence(new Error("MODEL_CAPACITY_EXHAUSTED"), { promptSubmitted: false });
        const lock = h.db.raw.prepare("SELECT service_id, run_id, acquisition_id FROM execution_locks WHERE surface = ?")
          .get(surface) as { service_id: string; run_id: string; acquisition_id: string };
        recordRunOutcome(h.db, {
          runId: opts.eventContext.runId, surfaceIdentity: surface, chatKey: h.chatKey("1"), provider: "codex", status: "complete", detail: "verified",
          lock: { serviceId: lock.service_id, runId: lock.run_id, acquisitionId: lock.acquisition_id },
        });
        throw attachProviderFailureEvidence(new MissingAcpAnswerError("codex", "live text", "native-answerless", "end_turn"), { promptSubmitted: true, sessionId: "native-answerless" });
      }, { busy: "augment", deliver: async (_chat, text) => {
        if (pending === "notice" && text?.includes("could not confirm")) { entered.open(); await late.wait; }
      } });
      const work: Array<Promise<unknown>> = [h.submit("1", "original work").catch(() => undefined)];
      await started.wait;
      if (pending !== "none") { work.push(h.submit("1", "added instruction").catch(() => undefined)); await entered.wait; }
      try {
        if (pending === "stop") work.push(Promise.resolve(h.userStop("1")));
        finish.open();
        await work[0];
        const [run] = h.db.raw.prepare("SELECT status FROM bridge_runs").all() as Array<{ status: string }>;
        const waits = listRunContinuations(h.db, surface).filter((item) => item.capacityWait && item.state === "pending");
        if (pending === "stop") {
          expect(run.status).toBe("cancelled");
          expect(waits).toHaveLength(0);
        } else if (ending === "outcome") expect(run.status).toBe("done");
        else {
          expect(run.status).toBe("failed");
          expect(waits).toHaveLength(1);
        }
      } finally { late.open(); await Promise.all(work); }
    }, 15_000);

  it("frees the host slot on a thrown contained attempt before slow cleanup", async () => {
    const cleanup = gate(); const cleanupStarted = gate();
    let calls = 0;
    const lane = JSON.stringify([surface, surface === OUTWARD_ACP_SURFACE ? "acp:1" : "1"]);
    const h = harness(surface, async () => {
      if (++calls === 1) {
        executionLaneCoordinator(h.db, surface).markAborted(lane);
        throw new Error("contained provider abort");
      }
      return { text: "answer second", sessionId: "native" };
    }, { cap: 1 });
    const original = (h.engine as any)._cleanTerminalOutputDir.bind(h.engine);
    vi.spyOn(h.engine as any, "_cleanTerminalOutputDir").mockImplementation(async (...args: any[]) => {
      if (args[1] === "fenced provider attempt") { cleanupStarted.open(); await cleanup.wait; }
      return original(...args);
    });
    const first = h.submit("1", "first").catch(() => undefined); await cleanupStarted.wait;
    const second = h.submit("2", "second");
    try { await vi.waitFor(() => expect(calls).toBe(2)); }
    finally { cleanup.open(); await Promise.all([first, second]); executionLaneCoordinator(h.db, surface).clearAborted(lane); }
    expect(h.db.executionCapacityCount()).toBe(0);
  }, 10_000);

  it("releases the final slot before a slow quota-reset telemetry lookup", async () => {
    const lookup = gate(); const lookupStarted = gate();
    let calls = 0;
    const h = harness(surface, async () => {
      if (++calls === 1) throw attachProviderFailureEvidence(new Error("MODEL_CAPACITY_EXHAUSTED"), { promptSubmitted: false });
      return { text: "answer second", sessionId: "native" };
    }, { cap: 1, codexReset: async () => { lookupStarted.open(); await lookup.wait; return null; } });
    const first = h.submit("1", "quota-first"); await lookupStarted.wait;
    const second = h.submit("2", "second");
    try { await vi.waitFor(() => expect(calls).toBe(2)); }
    finally { lookup.open(); await Promise.all([first, second]); }
    expect(h.db.executionCapacityCount()).toBe(0);
  }, 10_000);

  // Finding 5 (P2): host capacity slot released before slow failure or cancellation presentation
  it("frees the host slot on terminal failure before slow error presentation", async () => {
    const presentation = gate();
    const order: string[] = [];
    let active = 0; let peak = 0;
    const h = harness(surface, async (prompt, opts) => {
      const task = prompt.includes("zeta-task") ? "zeta" : "alpha";
      order.push(`start:${task}`); peak = Math.max(peak, active += 1);
      if (task === "alpha") {
        opts.onAnswerDelta?.("partial preview");
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1; order.push("fail:alpha");
        throw new Error("terminal provider failure");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1; order.push("end:zeta");
      return { text: "answer zeta", sessionId: "native" };
    }, {
      cap: 1,
      deliver: async (chat, text) => {
        if (chat === "1" && (text?.startsWith("Error:") || text === "preview-reset")) {
          order.push("presenting:alpha-failure");
          await presentation.wait;
        }
      },
    });

    const first = h.submit("1", "alpha-task").catch(() => undefined);
    await vi.waitFor(() => expect(order).toContain("presenting:alpha-failure"));
    const second = h.submit("2", "zeta-task");
    try {
      await vi.waitFor(() => expect(order).toContain("end:zeta"), { timeout: 3_000 });
      expect(peak).toBe(1);
    } finally { presentation.open(); await Promise.all([first, second]); }
    expect(h.db.executionCapacityCount()).toBe(0);
  }, 10_000);
});
