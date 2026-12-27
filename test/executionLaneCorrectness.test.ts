import * as cli from "../src/cli.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { openDb } from "../src/db.js";
import { admitInteractivePolledUpdate, dispatchInteractivePollReceipt, recoverReceivedInteractivePollReceipts } from "../src/telegramPollAdmission.js";
import { adaptTelegramUpdate, EVENT_RECEIPT_CORRELATION_PREFIX } from "../src/interactiveIngress.js";
import { readScratch, writeScratch } from "../src/scratchpad.js";
import { IDLE_UPGRADE_FENCE_KEY } from "../src/rolloutAdmissionGate.js";
import { BridgeEngine } from "../src/engine.js";
import { executionLaneCoordinator } from "../src/executionLaneCoordinator.js";
import { runCli, shutdownCliProcessesAndWait } from "../src/cli.js";
import { dispatchClaimedInteractiveWithFallback, setUserCliPreference } from "../src/interactiveBot.js";
import { ProviderFallbackChain } from "../src/providerFallback.js";
import * as fileOutput from "../src/fileOutput.js";
import { TELEGRAM_SURFACE_CAPABILITIES } from "../src/platform.js";

process.env.AGENT_BRIDGE_KILL_GRACE_MS = "100";

/**
 * Cursor is ACP-transport now -- its session state routes through
 * db.putAcpSessionBinding/getAcpSessionBinding, not the classic
 * db.setSession/getSession(chatKey, kind) native-CLI session pointer.
 */
function setCursorSession(database: ReturnType<typeof openDb>, chatKey: string, sessionId: string | null): void {
  if (sessionId === null) {
    database.clearAcpSessionBinding({ surfaceIdentity: "telegram:interactive", chatKey }, "cursor");
    return;
  }
  database.putAcpSessionBinding({ surfaceIdentity: "telegram:interactive", conversationId: chatKey, providerId: "cursor", acpSessionId: sessionId, runId: null });
}

function getCursorSession(database: ReturnType<typeof openDb>, chatKey: string): string | null {
  return database.getAcpSessionBinding({ surfaceIdentity: "telegram:interactive", chatKey }, "cursor")?.acpSessionId ?? null;
}

function message(text: string, threadId: number) {
  return { message_id: Math.random(), chat: { id: 100, type: "private" }, from: { id: 42, first_name: "T" }, message_thread_id: threadId, text } as any;
}

function client() {
  return {
    capabilities: TELEGRAM_SURFACE_CAPABILITIES,
    sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }), sendChatAction: vi.fn().mockResolvedValue({ ok: true }),
    sendPhoto: vi.fn(), sendDocument: vi.fn(), getUpdates: vi.fn(), setMyCommands: vi.fn(), answerCallbackQuery: vi.fn(), editMessageText: vi.fn(),
  } as any;
}

function cursorResult(text: string, sessionId = "cursor-session"): string {
  return JSON.stringify({ type: "result", result: text, session_id: sessionId });
}

function parseMockStdout(stdout: string): { text: string; sessionId: string | null } {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    try {
      const record = JSON.parse(line) as Record<string, unknown>;
      if (typeof record.result === "string" && record.result.trim()) {
        const sessionId = typeof record.session_id === "string" ? record.session_id : null;
        return { text: record.result.trim(), sessionId };
      }
    } catch {
      /* keep scanning */
    }
  }
  return { text: stdout.trim(), sessionId: null };
}

/**
 * Adapts a classic runCli-style mock (spawns a fake CLI, returns raw stdout)
 * into a runProviderInvocation-compatible executor for ACP-transport
 * providers (Cursor). Only valid for providers whose fixture stdout is
 * "cursor-agent -p ... --output-format json"-shaped, i.e. cursorResult()'s
 * `{ type: "result", result: <string>, session_id }` -- Agy's ACP tests use
 * runProviderInvocation directly instead, since its equivalent native-era
 * fixture shape nested a non-string result payload.
 */
function cliExec(runCliOrExec: any = {}) {
  const exec = typeof runCliOrExec === "function" ? { runCli: runCliOrExec } : { ...runCliOrExec };
  const run = exec.runCli;
  return {
    ...exec,
    runProviderInvocation: exec.runProviderInvocation ?? (async (_bot: string, invocation: any, cwd: string, options: any, request: any) => {
      const args = ["-p", request.prompt, "--output-format", "json"];
      if (request.sessionId) args.push("--resume", request.sessionId);
      const raw = await run(invocation.command, args, cwd, options);
      const stdout = typeof raw === "string" ? raw : raw?.text ?? "";
      return parseMockStdout(stdout);
    }),
  };
}

function options(kind: "codex" | "cursor" | "antigravity" | "grok", hooks: any = {}) {
  return { surfaceIdentity: "telegram:interactive", kind, botConfig: { command: kind === "antigravity" ? "agy" : kind, modelPreference: [] }, allowedUserIds: new Set(["42"]), executionMode: "safe" as const, busyMessageMode: "interrupt" as const,  pollIntervalMs: 1000, workingDir: process.cwd(), hooks };
}

async function waitForFile(path: string, timeoutMs = 10_000): Promise<void> {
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
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("execution lane correctness", { timeout: 30_000 }, () => {
  it("fences delayed work from a previous acquisition by the same process run", () => {
    const db = openDb(":memory:", { serviceId: "telegram:interactive", runId: "same-process" });
    const acquisitionA = db.acquireLock("telegram:interactive", "100:7");
    expect(acquisitionA).not.toBeNull();
    db.enqueueMsg("telegram:interactive", "100:7", { prompt: "claimed by A", chatId: 100, threadId: 7, chatType: "private" });
    const claimedByA = db.claimNextPendingMsg(acquisitionA!);
    expect(claimedByA?.prompt).toBe("claimed by A");

    expect(db.unlock(acquisitionA!)).toBe(true);
    const acquisitionB = db.acquireLock("telegram:interactive", "100:7");
    expect(acquisitionB).not.toBeNull();
    expect(acquisitionB!.acquisitionId).not.toBe(acquisitionA!.acquisitionId);

    expect(() => db.runWithLockFence(acquisitionA!, () => db.setSetting("stale-commit", "bad")))
      .toThrow("execution lock ownership lost");
    expect(db.completePendingMsg(acquisitionA!, claimedByA!.id)).toBe(false);
    expect(db.heartbeatLock(acquisitionA!)).toBe(false);
    expect(db.unlock(acquisitionA!)).toBe(false);
    expect(db.ownsLock(acquisitionB!)).toBe(true);

    db.runWithLockFence(acquisitionB!, () => db.setSetting("current-commit", "good"));
    expect(db.getSetting("stale-commit")).toBeNull();
    expect(db.getSetting("current-commit")).toBe("good");
    expect(db.unlock(acquisitionB!)).toBe(true);
    db.close();
  });

  it("claims FIFO queue rows only for the run that owns the lane and retains them until completion", () => {
    const db = openDb(":memory:", { serviceId: "telegram:interactive", runId: "run-a" });
    const handle = db.acquireLock("telegram:interactive", "100:7")!;
    db.enqueueMsg("telegram:interactive", "100:7", { prompt: "oldest", chatId: 100, threadId: 7, chatType: "private" });
    db.enqueueMsg("telegram:interactive", "100:7", { prompt: "newest", chatId: 100, threadId: 7, chatType: "private" });
    const first = db.claimNextPendingMsg(handle);
    expect(first?.prompt).toBe("oldest");
    expect(db.claimNextPendingMsg(handle)).toBeNull();
    expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(2);
    expect(db.unlockIfQueueEmpty(handle)).toBe(false);
    expect(db.completePendingMsg(handle, first!.id)).toBe(true);
    expect(db.claimNextPendingMsg(handle)?.prompt).toBe("newest");
    db.close();
  });

  it("recovers a claimed row after stale takeover instead of losing it", () => {
    const path = join(tmpdir(), `pending-claim-${Date.now()}-${Math.random()}.sqlite`);
    let now = Date.parse("2026-07-15T10:00:00.000Z");
    const clock = () => now;
    const runA = openDb(path, { serviceId: "telegram:interactive", runId: "run-a", lockLeaseMs: 500, clock });
    const handleA = runA.acquireLock("telegram:interactive", "100:7")!;
    runA.enqueueMsg("telegram:interactive", "100:7", { prompt: "durable", chatId: 100, threadId: 7, chatType: "private" });
    const claimed = runA.claimNextPendingMsg(handleA);
    expect(claimed?.prompt).toBe("durable");
    const earlyRunB = openDb(path, { serviceId: "telegram:interactive", runId: "run-b", lockLeaseMs: 500, clock });
    expect(earlyRunB.completePendingMsg(handleA, claimed!.id)).toBe(false);
    earlyRunB.close(); runA.close(); now += 501;
    const runB = openDb(path, { serviceId: "telegram:interactive", runId: "run-b", lockLeaseMs: 500, clock });
    const handleB = runB.acquireLock("telegram:interactive", "100:7")!;
    expect(handleB).not.toBeNull();
    expect(runB.claimNextPendingMsg(handleB)?.prompt).toBe("durable");
    runB.close(); rmSync(path, { force: true });
  });

  it("routes a claimed interactive message through the current provider while retaining lane ownership", async () => {
    const path = join(tmpdir(), `route-claim-${Date.now()}-${Math.random()}.sqlite`);
    const db = openDb(path, { serviceId: "telegram:interactive", runId: "live-run" });
    const c = client();
    const codexRun = vi.fn().mockImplementationOnce((_command, _args, cwd, cliOptions) => runCli(
      process.execPath,
      ["-e", `setTimeout(()=>console.log(${JSON.stringify(cursorResult("codex done"))}),200)`],
      cwd,
      cliOptions,
    ));
    const claudeRun = vi.fn().mockResolvedValue(cursorResult("claude done"));
    const fallbackChain = new ProviderFallbackChain(["cursor"], db, "telegram:interactive");
    const engines = {} as Record<string, BridgeEngine>;
    // This test is about durable FIFO routing across providers, not busy-mode
    // admission — pin busyMessageMode explicitly so a default flip elsewhere
    // can't change this test's meaning.
    const codex = new BridgeEngine({
      ...options("cursor", {
        onQueuedMessage: (queued: any) => dispatchClaimedInteractiveWithFallback(queued, queued.chatKey, {
          engines, fallbackChain, db, notify: vi.fn(),
        }),
      }),
      busyMessageMode: "queue",
    }, db, c, cliExec(codexRun));
    const claude = new BridgeEngine({ ...options("cursor"), busyMessageMode: "queue" }, db, c, cliExec(claudeRun));
    engines.codex = codex; engines.cursor = claude;
    const active = codex.handleMessages([message("first", 7)]);
    await new Promise((r) => setTimeout(r, 20));
    setUserCliPreference(db, { surfaceIdentity: "telegram:interactive", chatKey: "100:7" }, "cursor");
    await claude.handleMessages([message("queued for current Claude", 7)]);
    await active;
    expect(codexRun).toHaveBeenCalledOnce();
    expect(claudeRun).toHaveBeenCalledOnce();
    expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
    db.close(); rmSync(path, { force: true });
  });

  it("queues a message in an active topic lane while another topic remains independent", async () => {
    const path = join(tmpdir(), `busy-lane-${Date.now()}-${Math.random()}.sqlite`);
    const db = openDb(path);
    const c = client();
    const engine = new BridgeEngine(options("cursor"), db, c, cliExec(vi.fn().mockResolvedValue(cursorResult("topic eight done", "s8"))));
    db.addConvTurn("100", "user", "quarantined flat history");
    db.addConvTurn("100:7", "user", "topic seven"); db.addConvTurn("100:8", "user", "topic eight");
    db.acquireLock("telegram:interactive", "100:7");
    await engine.handleMessages([message("busy check", 7)]);
    expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(1);
    await engine.handleMessages([message("independent action", 8)]);
    expect(db.getRecentConvTurns("100:8", 10)).toHaveLength(3);
    expect(db.getRecentConvTurns("100:7", 10)).toHaveLength(1);
    expect(db.getRecentConvTurns("100", 10).map((turn) => turn.text)).toEqual(["quarantined flat history"]);
    db.close(); rmSync(path, { force: true });
  });

  it("keeps the lane owned until a TERM-resistant child exits after SIGKILL", async () => {
    const path = join(tmpdir(), `stop-grace-${Date.now()}-${Math.random()}.sqlite`);
    const childReady = join(tmpdir(), `stop-grace-ready-${Date.now()}-${Math.random()}`);
    const db = openDb(path);
    const c = client();
    const engine = new BridgeEngine(options("cursor"), db, c, cliExec({
      runCli: (_command, _args, cwd, cliOptions) => runCli(
        process.execPath,
        ["-e", "process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(()=>{},10000)", childReady],
        cwd,
        cliOptions,
      ),
    }));
    const active = engine.handleMessages([message("long run", 7)]);
    await waitForFile(childReady);
    const stopping = engine.handleUpdate({ update_id: 2, message: message("/stop", 7) });
    await new Promise((r) => setTimeout(r, 100));
    expect(db.acquireLock("telegram:interactive", "100:7")).toBeNull();
    await stopping; await active;
    await waitForCondition(() => db.acquireLock("telegram:interactive", "100:7") !== null, 8_000);
    db.close(); rmSync(path, { force: true }); rmSync(childReady, { force: true });
  }, 30_000);

  it("keeps the lane owned during /reset until a TERM-resistant child exits after SIGKILL", async () => {
    const path = join(tmpdir(), `reset-grace-${Date.now()}-${Math.random()}.sqlite`);
    const childReady = join(tmpdir(), `reset-grace-ready-${Date.now()}-${Math.random()}`);
    const db = openDb(path);
    const c = client();
    const engine = new BridgeEngine(options("cursor"), db, c, cliExec({
      runCli: (_command, _args, cwd, cliOptions) => runCli(
        process.execPath,
        ["-e", "process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(()=>{},10000)", childReady],
        cwd,
        cliOptions,
      ),
    }));
    const active = engine.handleMessages([message("long reset run", 7)]);
    await waitForFile(childReady);
    const resetting = engine.handleMessages([message("/reset", 7)]);
    await new Promise((r) => setTimeout(r, 100));
    expect(db.acquireLock("telegram:interactive", "100:7")).toBeNull();
    await resetting; await active;
    expect(db.acquireLock("telegram:interactive", "100:7")).not.toBeNull();
    db.close(); rmSync(path, { force: true }); rmSync(childReady, { force: true });
  }, 30_000);

  it("treats /reset@bot as a reset: aborts the active Run and releases the lane (#972)", async () => {
    const path = join(tmpdir(), `reset-mention-${Date.now()}-${Math.random()}.sqlite`);
    const childReady = join(tmpdir(), `reset-mention-ready-${Date.now()}-${Math.random()}`);
    const db = openDb(path);
    const engine = new BridgeEngine(options("cursor"), db, client(), cliExec({
      runCli: (_command, _args, cwd, cliOptions) => runCli(
        process.execPath,
        ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(()=>{},20000)", childReady],
        cwd,
        cliOptions,
      ),
    }));
    const active = engine.handleMessages([message("long reset run", 7)]);
    await waitForFile(childReady);
    const started = Date.now();
    await engine.handleMessages([message("/reset@SomeBot", 7)]);
    await active;
    // Without the abort the child would hold the lane for its full 20 s.
    expect(Date.now() - started).toBeLessThan(10_000);
    const next = db.acquireLock("telegram:interactive", "100:7");
    expect(next).not.toBeNull();
    // The lane generation that reset revoked is gone, so the next Run's handle is not fenced.
    const tombstone = db.raw.prepare("SELECT value FROM settings WHERE key LIKE 'conversation-scratch:v1:%'").get() as { value: string };
    expect(JSON.parse(tombstone.value).revokedAcquisitionId).not.toBe(next!.acquisitionId);
    db.close(); rmSync(path, { force: true }); rmSync(childReady, { force: true });
  }, 30_000);

  it("does not reset a native session while a foreign Run owns its lane", async () => {
    const root = mkdtempSync(join(tmpdir(), "foreign-reset-"));
    const path = join(root, "bridge.sqlite");
    const surface = "telegram:interactive";
    const chatKey = "100:7";
    const db = openDb(path, { serviceId: surface, runId: "reset-requester" });
    const owner = openDb(path, { serviceId: surface, runId: "reset-owner" });
    try {
      const c = client();
      const engine = new BridgeEngine(options("cursor"), db, c, cliExec());
      setCursorSession(db, chatKey, "foreign-session");
      const lane = owner.acquireLock(surface, chatKey)!;
      owner.insertRun("foreign-reset-run", { surfaceIdentity: surface, chatKey }, "cursor", lane);

      await engine.handleMessages([message("/reset", 7)]);
      expect(getCursorSession(db, chatKey)).toBe("foreign-session");
      expect(db.getRun("foreign-reset-run")?.status).toBe("running");
      expect(db.acquireLock(surface, chatKey)).toBeNull();

      owner.updateRunCancelled("foreign-reset-run", "user");
      await owner.settleLaneRun(lane, "foreign-reset-run");
      expect(owner.unlock(lane)).toBe(true);
      await engine.handleMessages([message("/reset", 7)]);
      expect(getCursorSession(db, chatKey)).toBeNull();
      const next = db.acquireLock(surface, chatKey);
      expect(next).not.toBeNull();
      db.unlock(next!);
    } finally {
      owner.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("interrupt mode aborts the active turn and admits the next message immediately instead of waiting in FIFO (Issue #177)", async () => {
    const path = join(tmpdir(), `interrupt-${Date.now()}-${Math.random()}.sqlite`);
    const childReady = join(tmpdir(), `interrupt-ready-${Date.now()}-${Math.random()}`);
    const db = openDb(path);
    const c = client();
    const secondTurnRun = vi.fn().mockResolvedValue('{"type":"result","result":"second turn done","session_id":"s2"}');
    const engine = new BridgeEngine({ ...options("cursor"), busyMessageMode: "interrupt" }, db, c, cliExec({
      runCli: vi.fn()
        .mockImplementationOnce((_command, _args, cwd, cliOptions) => runCli(
          process.execPath,
          ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(()=>{},10000)", childReady],
          cwd,
          cliOptions,
        ))
        .mockImplementationOnce(secondTurnRun),
    }));
    const startedAt = Date.now();
    const first = engine.handleMessages([message("long first turn", 7)]);
    await waitForFile(childReady);
    const second = engine.handleMessages([message("interrupt with this", 7)]);
    await Promise.all([first, second]);
    const elapsedMs = Date.now() - startedAt;

    // Proves the second turn did not wait for the first turn's natural 10s completion.
    // The child honours SIGTERM (no ignore handler), so abort should land in well under 1s.
    expect(elapsedMs).toBeLessThan(3_000);
    expect(secondTurnRun).toHaveBeenCalledOnce();
    // The killed first turn must never commit a session — only the second turn's session lands.
    expect(getCursorSession(db, "100:7")).toBe("s2");
    // Exactly one assistant reply was delivered (the second turn's) — the interrupted
    // first turn must not send a committed final response.
    const finalReplies = c.sendMessage.mock.calls.filter((call: any[]) => call[0].text === "second turn done");
    expect(finalReplies).toHaveLength(1);
    expect(db.acquireLock("telegram:interactive", "100:7")).not.toBeNull();
    db.close(); rmSync(path, { force: true }); rmSync(childReady, { force: true });
  }, 30_000);

  it("coalesces two simultaneous interrupt requests into one cancellation and one drainer", async () => {
    const path = join(tmpdir(), `interrupt-coalesce-${Date.now()}-${Math.random()}.sqlite`);
    const childReady = join(tmpdir(), `interrupt-coalesce-ready-${Date.now()}-${Math.random()}`);
    const db = openDb(path);
    const c = client();
    const secondRun = vi.fn().mockResolvedValue('{"type":"result","result":"second done","session_id":"s2"}');
    const thirdRun = vi.fn().mockResolvedValue('{"type":"result","result":"third done","session_id":"s3"}');
    const engine = new BridgeEngine({ ...options("cursor"), busyMessageMode: "interrupt" }, db, c, cliExec({
      runCli: vi.fn()
        .mockImplementationOnce((_command, _args, cwd, cliOptions) => runCli(
          process.execPath,
          ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(()=>{},10000)", childReady],
          cwd,
          cliOptions,
        ))
        .mockImplementationOnce(secondRun)
        .mockImplementationOnce(thirdRun),
    }));

    const first = engine.handleMessages([message("long first turn", 7)]);
    await waitForFile(childReady);
    const second = engine.handleMessages([message("second interrupt", 7)]);
    await waitForCondition(() => c.sendMessage.mock.calls.some((call: any[]) => call[0]?.text === "⏹️ Interrupting current work..."));
    const third = engine.handleMessages([message("third interrupt", 7)]);

    await Promise.all([first, second, third]);

    expect(secondRun).toHaveBeenCalledOnce();
    expect(thirdRun).toHaveBeenCalledOnce();
    expect(getCursorSession(db, "100:7")).toBe("s3");
    expect(c.sendMessage.mock.calls.filter((call: any[]) => ["second done", "third done"].includes(call[0]?.text))).toHaveLength(2);
    expect(db.acquireLock("telegram:interactive", "100:7")).not.toBeNull();
    db.close(); rmSync(path, { force: true }); rmSync(childReady, { force: true });
  }, 30_000);

  it("upgrades an in-flight interrupt to /stop and discards the queued successor", async () => {
    const path = join(tmpdir(), `interrupt-stop-upgrade-${Date.now()}-${Math.random()}.sqlite`);
    const childReady = join(tmpdir(), `interrupt-stop-upgrade-ready-${Date.now()}-${Math.random()}`);
    const db = openDb(path);
    const c = client();
    const successorRun = vi.fn().mockResolvedValue('{"result":"must be discarded","session_id":"bad"}');
    const engine = new BridgeEngine({ ...options("cursor"), busyMessageMode: "interrupt" }, db, c, cliExec({
      runCli: vi.fn().mockImplementationOnce((_command, _args, cwd, cliOptions) => runCli(
        process.execPath,
        ["-e", "process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(()=>{},10000)", childReady],
        cwd,
        cliOptions,
      )).mockImplementationOnce(successorRun),
    }));

    const first = engine.handleMessages([message("long first turn", 7)]);
    await waitForFile(childReady);
    const interrupting = engine.handleMessages([message("queued successor", 7)]);
    await waitForCondition(() => c.sendMessage.mock.calls.some((call: any[]) => call[0]?.text === "⏹️ Interrupting current work..."));
    const stopping = engine.handleUpdate({ update_id: 2, message: message("/stop", 7) });

    await Promise.all([first, interrupting, stopping]);

    expect(successorRun).not.toHaveBeenCalled();
    expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
    expect(getCursorSession(db, "100:7")).toBeNull();
    db.close(); rmSync(path, { force: true }); rmSync(childReady, { force: true });
  }, 12_000);

  it("allows a new interrupt to terminate a successor while it is running", async () => {
    const path = join(tmpdir(), `successor-interrupt-${Date.now()}-${Math.random()}.sqlite`);
    const firstReady = join(tmpdir(), `successor-interrupt-first-${Date.now()}-${Math.random()}`);
    const successorReady = join(tmpdir(), `successor-interrupt-successor-${Date.now()}-${Math.random()}`);
    const db = openDb(path);
    const c = client();
    const newestRun = vi.fn().mockResolvedValue('{"type":"result","result":"newest done","session_id":"newest"}');
    const engine = new BridgeEngine({ ...options("cursor"), busyMessageMode: "interrupt" }, db, c, cliExec({
      runCli: vi.fn()
        .mockImplementationOnce((_command, _args, cwd, cliOptions) => runCli(
          process.execPath,
          ["-e", "process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(()=>{},10000)", firstReady],
          cwd,
          cliOptions,
        ))
        .mockImplementationOnce((_command, _args, cwd, cliOptions) => runCli(
          process.execPath,
          ["-e", "process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(()=>{},10000)", successorReady],
          cwd,
          cliOptions,
        ))
        .mockImplementationOnce(newestRun),
    }));

    const first = engine.handleMessages([message("long first turn", 7)]);
    await waitForFile(firstReady);
    const successor = engine.handleMessages([message("successor", 7)]);
    await waitForFile(successorReady, 8_000);
    const newest = engine.handleMessages([message("newest", 7)]);

    await Promise.all([first, successor, newest]);

    expect(newestRun).toHaveBeenCalledOnce();
    expect(getCursorSession(db, "100:7")).toBe("newest");
    expect(c.sendMessage.mock.calls.filter((call: any[]) => call[0]?.text === "newest done")).toHaveLength(1);
    db.close(); rmSync(path, { force: true }); rmSync(firstReady, { force: true }); rmSync(successorReady, { force: true });
  }, 18_000);

  it("cancels a running successor and pending work when /stop arrives", async () => {
    const path = join(tmpdir(), `successor-stop-${Date.now()}-${Math.random()}.sqlite`);
    const firstReady = join(tmpdir(), `successor-stop-first-${Date.now()}-${Math.random()}`);
    const successorReady = join(tmpdir(), `successor-stop-successor-${Date.now()}-${Math.random()}`);
    const db = openDb(path);
    const c = client();
    const successorRun = vi.fn();
    const engine = new BridgeEngine({ ...options("cursor"), busyMessageMode: "interrupt" }, db, c, cliExec({
      runCli: vi.fn()
        .mockImplementationOnce((_command, _args, cwd, cliOptions) => runCli(
          process.execPath,
          ["-e", "process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(()=>{},10000)", firstReady],
          cwd,
          cliOptions,
        ))
        .mockImplementationOnce((_command, _args, cwd, cliOptions) => runCli(
          process.execPath,
          ["-e", "process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(()=>{},10000)", successorReady],
          cwd,
          cliOptions,
        ))
        .mockImplementationOnce(successorRun),
    }));

    const first = engine.handleMessages([message("long first turn", 7)]);
    await waitForFile(firstReady);
    const successor = engine.handleMessages([message("successor", 7)]);
    await waitForFile(successorReady, 8_000);
    db.enqueueMsg("telegram:interactive", "100:7", { prompt: "pending", chatId: 100, threadId: 7, chatType: "private" });
    const stopping = engine.handleUpdate({ update_id: 2, message: message("/stop", 7) });

    await Promise.all([first, successor, stopping]);

    expect(successorRun).not.toHaveBeenCalled();
    expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
    expect(getCursorSession(db, "100:7")).toBeNull();
    db.close(); rmSync(path, { force: true }); rmSync(firstReady, { force: true }); rmSync(successorReady, { force: true });
  }, 18_000);

  it("does not clear /stop cancellation while process-tree finalization is waiting", async () => {
    const path = join(tmpdir(), `stop-race-${Date.now()}-${Math.random()}.sqlite`);
    const childReady = join(tmpdir(), `stop-race-ready-${Date.now()}-${Math.random()}`);
    const db = openDb(path);
    const c = client();
    const afterStop = vi.fn().mockResolvedValue('{"type":"result","result":"after stop","session_id":"after-stop"}');
    const engine = new BridgeEngine({ ...options("cursor"), busyMessageMode: "interrupt" }, db, c, cliExec({
      runCli: vi.fn()
        .mockImplementationOnce((_command, _args, cwd, cliOptions) => runCli(
          process.execPath,
          ["-e", "process.on('SIGTERM',()=>{}); require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(()=>{},10000)", childReady],
          cwd,
          cliOptions,
        ))
        .mockImplementationOnce(afterStop),
    }));

    const first = engine.handleMessages([message("long first turn", 7)]);
    await waitForFile(childReady);
    const stopping = engine.handleUpdate({ update_id: 2, message: message("/stop", 7) });
    await waitForCondition(() => db.acquireLock("telegram:interactive", "100:7") === null);
    const next = engine.handleMessages([message("after stop", 7)]);

    await Promise.all([first, stopping, next]);

    expect(afterStop).toHaveBeenCalledOnce();
    expect(getCursorSession(db, "100:7")).toBe("after-stop");
    expect(c.sendMessage.mock.calls.filter((call: any[]) => call[0]?.text === "after stop")).toHaveLength(1);
    expect(db.acquireLock("telegram:interactive", "100:7")).not.toBeNull();
    db.close(); rmSync(path, { force: true }); rmSync(childReady, { force: true });
  }, 12_000);

  it("runs Codex ACP /btw in an independent read-only side invocation", async () => {
    const path = join(tmpdir(), `btw-acp-${Date.now()}-${Math.random()}.sqlite`);
    const db = openDb(path);
    const c = client();
    const runCli = vi.fn().mockResolvedValue(JSON.stringify({ type: "result", result: "side answer", session_id: "isolated-side" }));
    const engine = new BridgeEngine({
      surfaceIdentity: "telegram:interactive", kind: "codex", botConfig: { command: "codex", modelPreference: ["gpt-5.6-luna"] },
      allowedUserIds: new Set(["42"]), executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd(),
    }, db, c, cliExec({ runCli }));
    try {
      await engine.handleMessages([message("/btw inspect without changing anything", 7)]);
      expect(runCli).toHaveBeenCalledOnce();
      expect(runCli.mock.calls[0]?.[3]).toMatchObject({ bypassWorkspaceLock: true });
      expect(c.sendMessage.mock.calls.some((call: any[]) => call[0]?.text === "side answer")).toBe(true);
      expect(db.getAcpSessionBinding({ surfaceIdentity: "telegram:interactive", chatKey: "100:7" }, "codex")).toBeNull();
    } finally {
      db.close(); rmSync(path, { force: true });
    }
  });

  it("fails closed for Antigravity /btw without changing provider settings", async () => {
    const path = join(tmpdir(), `btw-agy-${Date.now()}-${Math.random()}.sqlite`);
    const home = mkdtempSync(join(tmpdir(), "btw-agy-home-"));
    const settingsDir = join(home, ".gemini", "antigravity-cli");
    const settingsPath = join(settingsDir, "settings.json");
    const original = Buffer.from('{"model":"Gemini 3.5 Flash (High)","theme":"dark"}\n');
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(settingsPath, original);
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const db = openDb(path);
    const c = client();
    const runCli = vi.fn().mockResolvedValue('{"result":"must not run"}');
    const engine = new BridgeEngine({
      surfaceIdentity: "telegram:interactive", kind: "antigravity", botConfig: { command: "agy", modelPreference: ["gemini-3.5-flash-high"] },
      allowedUserIds: new Set(["42"]), executionMode: "safe",  pollIntervalMs: 1000, workingDir: process.cwd(),
    }, db, c, cliExec({ runCli }));

    try {
      await engine.handleMessages([message("/btw inspect without changing anything", 7)]);
      expect(runCli).not.toHaveBeenCalled();
      expect(readFileSync(settingsPath)).toEqual(original);
      expect(c.sendMessage.mock.calls.some((call: any[]) => /unavailable/i.test(call[0]?.text))).toBe(true);
    } finally {
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      db.close(); rmSync(path, { force: true }); rmSync(home, { recursive: true, force: true });
    }
  });

  it("a configured hard timeout preserves separately queued work for normal settlement", async () => {
    const path = join(tmpdir(), `timeout-cancel-${Date.now()}-${Math.random()}.sqlite`);
    const db = openDb(path);
    const c = client();
    const savedTimeout = process.env.CURSOR_CLI_TIMEOUT_MS;
    const savedIdle = process.env.CURSOR_CLI_IDLE_TIMEOUT_MS;
    process.env.CURSOR_CLI_TIMEOUT_MS = "300";
    process.env.CURSOR_CLI_IDLE_TIMEOUT_MS = "0";
    const secondRun = vi.fn().mockResolvedValue(cursorResult("queued work completed"));
    const engine = new BridgeEngine({ ...options("cursor"), busyMessageMode: "queue" }, db, c, cliExec({
      runCli: vi.fn()
        .mockImplementationOnce((_command, _args, cwd, cliOptions) => runCli(
          process.execPath,
          ["-e", "setTimeout(()=>{},10000)"],
          cwd,
          cliOptions,
        ))
        .mockImplementationOnce(secondRun),
    }));
    try {
      const first = engine.handleMessages([message("times out", 7)]);
      await new Promise((r) => setTimeout(r, 50));
      const second = engine.handleMessages([message("queued behind the timeout", 7)]);
      await Promise.all([first, second]);

      // Timeout of one attempt does not own or discard the separately admitted
      // request behind it.
      expect(secondRun).toHaveBeenCalledOnce();
      expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
      // The later, separately admitted turn may establish its own session.
      expect(getCursorSession(db, "100:7")).toBe("cursor-session");
      // The lane is released, not stuck.
      expect(db.acquireLock("telegram:interactive", "100:7")).not.toBeNull();
    } finally {
      if (savedTimeout === undefined) delete process.env.CURSOR_CLI_TIMEOUT_MS; else process.env.CURSOR_CLI_TIMEOUT_MS = savedTimeout;
      if (savedIdle === undefined) delete process.env.CURSOR_CLI_IDLE_TIMEOUT_MS; else process.env.CURSOR_CLI_IDLE_TIMEOUT_MS = savedIdle;
      db.close(); rmSync(path, { force: true });
    }
  }, 8_000);

  it("queue mode (explicit) still waits for the active turn's natural completion before running the next message", async () => {
    const path = join(tmpdir(), `queue-mode-${Date.now()}-${Math.random()}.sqlite`);
    const db = openDb(path);
    const c = client();
    const codexRun = vi.fn().mockImplementationOnce((_command, _args, cwd, cliOptions) => runCli(
      process.execPath,
      ["-e", `setTimeout(()=>console.log(${JSON.stringify(cursorResult("first done"))}),150)`],
      cwd,
      cliOptions,
    ));
    const secondRun = vi.fn().mockResolvedValue(cursorResult("second done"));
    const engine = new BridgeEngine({ ...options("cursor"), busyMessageMode: "queue" }, db, c, cliExec({
      runCli: vi.fn().mockImplementationOnce(codexRun).mockImplementationOnce(secondRun),
    }));
    const first = engine.handleMessages([message("first", 7)]);
    await new Promise((r) => setTimeout(r, 20));
    const second = engine.handleMessages([message("second", 7)]);
    await Promise.all([first, second]);
    expect(codexRun).toHaveBeenCalledOnce();
    expect(secondRun).toHaveBeenCalledOnce();
    expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
    db.close(); rmSync(path, { force: true });
  });

  it("claims an ordered augmented batch with every attachment under one lane fence", () => {
    const db = openDb(":memory:", { serviceId: "telegram:interactive", runId: "augment-batch" });
    const handle = db.acquireLock("telegram:interactive", "100:7")!;
    db.enqueueMsg("telegram:interactive", "100:7", { prompt: "original request", chatId: 100, threadId: 7, chatType: "private", attachments: ["/tmp/original"] });
    db.enqueueMsg("telegram:interactive", "100:7", { prompt: "first addition", chatId: 100, threadId: 7, chatType: "private", attachments: ["/tmp/first"] });
    db.enqueueMsg("telegram:interactive", "100:7", { prompt: "second addition", chatId: 100, threadId: 7, chatType: "private", attachments: ["/tmp/second"] });

    const claimed = db.claimPendingMsgs(handle);
    expect(claimed.map((row) => row.prompt)).toEqual(["original request", "first addition", "second addition"]);
    expect(claimed.flatMap((row) => row.attachments)).toEqual(["/tmp/original", "/tmp/first", "/tmp/second"]);
    expect(db.completePendingMsgs(handle, claimed.map((row) => row.id))).toBe(true);
    expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
    db.close();
  });

  it("recovers the complete augmented task after a service restart", async () => {
    const path = join(tmpdir(), `augment-restart-${Date.now()}-${Math.random()}.sqlite`);
    let now = Date.parse("2026-07-30T16:30:00.000Z");
    writeFileSync("/tmp/original-after-restart", "original attachment");
    writeFileSync("/tmp/addition-after-restart", "addition attachment");
    const oldDb = openDb(path, { serviceId: "telegram:interactive", runId: "before-restart", lockLeaseMs: 100, clock: () => now });
    const oldHandle = oldDb.acquireLock("telegram:interactive", "100:7")!;
    oldDb.enqueueMsg("telegram:interactive", "100:7", { prompt: "original after restart", chatId: 100, threadId: 7, chatType: "private", attachments: ["/tmp/original-after-restart"] });
    oldDb.enqueueMsg("telegram:interactive", "100:7", { prompt: "addition after restart", chatId: 100, threadId: 7, chatType: "private", attachments: ["/tmp/addition-after-restart"] });
    expect(oldDb.claimNextPendingMsg(oldHandle)?.prompt).toBe("original after restart");
    oldDb.close();
    now += 101;

    const db = openDb(path, { serviceId: "telegram:interactive", runId: "after-restart", lockLeaseMs: 100, clock: () => now });
    const prompts: string[] = [];
    const engine = new BridgeEngine({
      ...options("antigravity"), busyMessageMode: "augment",
      hooks: { onAfterExecute: async (prompt: string) => { prompts.push(prompt); } },
    }, db, client(), {
      runProviderInvocation: vi.fn().mockResolvedValue({ text: "recovered", sessionId: "agy-acp-session", stopReason: "end_turn" }),
    });
    await engine.recoverPendingQueues();
    expect(prompts).toEqual(["original after restart\n\naddition after restart"]);
    expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
    db.close(); rmSync(path, { force: true }); rmSync("/tmp/original-after-restart", { force: true }); rmSync("/tmp/addition-after-restart", { force: true });
  });

  it.each([false,true])("reset gate closure (after admission=%s) preserves exact pending/session authority", async (afterAdmission) => {
    const db = openDb(":memory:", { serviceId: "telegram:interactive", runId: "rollout-reset" });
    const c = client(); const chatKey = "100:7", lane = JSON.stringify(["telegram:interactive",chatKey]);
    setCursorSession(db,chatKey,"prior-session");
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(r=>{release=r;});const ready=new Promise<void>(r=>{entered=r;});
    const runCli = vi.fn().mockResolvedValueOnce(cursorResult("already accepted", "prior-session")).mockResolvedValueOnce(cursorResult("successor", "successor-session"));
    const engine = new BridgeEngine(options("cursor", { onAfterExecute: async () => { entered(); await held; } }), db,c,cliExec({runCli}));
    const active = engine.handleMessages([message("accepted",7)]);
    let reset: Promise<unknown> | undefined;
    try {
      await ready;
      const identity = { surfaceIdentity: "telegram:interactive", chatKey };
      const lock = db.raw.prepare("SELECT service_id,run_id,acquisition_id,admitted_run_id FROM execution_locks WHERE surface=? AND chat_key=?").get(identity.surfaceIdentity,chatKey) as {service_id:string;run_id:string;acquisition_id:string;admitted_run_id:string};
      const notes = writeScratch(db.raw, identity, {runId:lock.admitted_run_id, serviceId:lock.service_id, laneRunId:lock.run_id, acquisitionId:lock.acquisition_id, provider:"cursor"},0,"Retain this working note.");
      if (afterAdmission) db.enqueueMsg("telegram:interactive",chatKey,{prompt:"retained pending",chatId:100,chatType:"private",threadId:7});
      const coordinator=executionLaneCoordinator(db,"telegram:interactive");
      const update={update_id:17,message:{...message("/reset",7),message_id:17}};
      const receipt=admitInteractivePolledUpdate(db,"codex",update).receipt;
      reset=dispatchInteractivePollReceipt(db,receipt,async (accepted,onDeferred,id)=>{
        if(!afterAdmission) db.setSetting(IDLE_UPGRADE_FENCE_KEY,"closed"); // after exact dispatch claim
        const turn=adaptTelegramUpdate(accepted,identity.surfaceIdentity,chatKey)!;
        const operation=engine.handleInteractiveTurn({...turn,scheduledOccurrenceKey:EVENT_RECEIPT_CORRELATION_PREFIX+id});
        onDeferred(operation); await operation;
      });
      if(afterAdmission){
        await waitForCondition(()=>coordinator.isResetting(lane));
        db.setSetting(IDLE_UPGRADE_FENCE_KEY,"closed");
      } else {
        await waitForCondition(()=>coordinator.isResetting(lane)||c.sendMessage.mock.calls.some((call:any[])=>String(call[0].text).includes("update")));
        expect(coordinator.isResetting(lane)).toBe(false);
      }
      release(); await active; await reset;
      expect(db.pendingMsgCount("telegram:interactive",chatKey)).toBe(afterAdmission?1:0);
      expect(getCursorSession(db,chatKey)).toBe("prior-session");
      expect(readScratch(db.raw,identity)).toEqual(notes);
      expect(c.sendMessage.mock.calls.some((call:any[])=>/update/i.test(String(call[0].text))&&/reset|not started/i.test(String(call[0].text)))).toBe(true);
      expect(c.sendMessage.mock.calls.some((call:any[])=>String(call[0].text).includes("session reset."))).toBe(false);
      expect(runCli).toHaveBeenCalledTimes(1);
      expect(db.getEventReceipt(receipt.id)?.status).toBe("failed");
      db.raw.prepare("DELETE FROM settings WHERE key = ?").run(IDLE_UPGRADE_FENCE_KEY);
      const replay = vi.fn(async()=>undefined);
      await recoverReceivedInteractivePollReceipts(db,replay);
      expect(replay).not.toHaveBeenCalled();
      if(afterAdmission){
        expect(await engine.recoverPendingQueue(chatKey)).toBe(true);
        expect(runCli).toHaveBeenCalledTimes(2);
        expect(db.pendingMsgCount("telegram:interactive",chatKey)).toBe(0);
        expect(getCursorSession(db,chatKey)).toBe("successor-session");
        expect(readScratch(db.raw,identity)).toEqual(notes);
      }
    }finally{release();await active.catch(()=>undefined);await reset?.catch(()=>undefined);db.close();}
  });

  it.each(["before", "commit-failure", "after", "open"] as const)("reset existing interrupt: %s escalation admission", async (closure) => {
    const db=openDb(":memory:",{serviceId:"telegram:interactive",runId:"reset-escalation"});
    const c=client(), chatKey="100:7", surface="telegram:interactive", lane=JSON.stringify([surface,chatKey]);
    const attachmentDir=mkdtempSync(join(tmpdir(),"bridge-uploads-reset-")), attachment=join(attachmentDir,"retained.txt");
    writeFileSync(attachment,"fixture");setCursorSession(db,chatKey,"prior-session");
    let release!:()=>void, entered!:()=>void;
    const held=new Promise<void>(r=>{release=r;});const ready=new Promise<void>(r=>{entered=r;});
    let boundary=false;
    const transaction=db.runInTransaction.bind(db);
    const close=()=>db.setSetting(IDLE_UPGRADE_FENCE_KEY,"closed");
    const runCli=vi.fn().mockResolvedValueOnce(cursorResult("first","prior-session")).mockResolvedValue(cursorResult("successor","successor-session"));
    const engine=new BridgeEngine(options("cursor",{
      onAfterExecute:async (prompt:string)=>{if(prompt==="first"){entered();await held;}},
      onCommand:async (command:string)=>{
        if(command==="/reset"&&closure!=="open"){
          vi.spyOn(db,"runInTransaction").mockImplementationOnce(<T>(operation:()=>T):T=>{
            boundary=true;
            if(closure==="before")close();
            const result=transaction(operation);
            if(closure==="after")close();
            if(closure==="commit-failure")throw new Error("fixture failed writer completion");
            return result;
          });
        }
        return null;
      },
    }),db,c,cliExec({runCli}));
    const first=engine.handleMessages([message("first",7)]);
    let interrupted:Promise<unknown>|undefined, reset:Promise<unknown>|undefined;
    try{
      await ready;
      const identity={surfaceIdentity:surface,chatKey};
      const lock=db.raw.prepare("SELECT service_id,run_id,acquisition_id,admitted_run_id FROM execution_locks WHERE surface=? AND chat_key=?").get(surface,chatKey) as {service_id:string;run_id:string;acquisition_id:string;admitted_run_id:string};
      const notes=writeScratch(db.raw,identity,{runId:lock.admitted_run_id,serviceId:lock.service_id,laneRunId:lock.run_id,acquisitionId:lock.acquisition_id,provider:"cursor"},0,"Retain prior notes.");
      interrupted=engine.handleMessages([message("replacement",7)]);
      const coordinator=executionLaneCoordinator(db,surface);
      await waitForCondition(()=>coordinator.getCancellation(lane)?.mode==="interrupt");
      const existing=coordinator.getCancellation(lane)!;
      const queued=db.enqueueMsg(surface,chatKey,{prompt:"accepted attachment",chatId:100,chatType:"private",threadId:7,attachments:[attachment]});
      const update={update_id:18,message:{...message("/reset",7),message_id:18}};
      const receipt=admitInteractivePolledUpdate(db,"codex",update).receipt;
      reset=dispatchInteractivePollReceipt(db,receipt,async (accepted,onDeferred,id)=>{
        const turn=adaptTelegramUpdate(accepted,surface,chatKey)!;
        const operation=engine.handleInteractiveTurn({...turn,scheduledOccurrenceKey:EVENT_RECEIPT_CORRELATION_PREFIX+id});
        onDeferred(operation);await operation;
      });
      await waitForCondition(()=>boundary||existing.mode==="stop");
      if(closure==="before"||closure==="commit-failure"){
        expect(existing.mode).toBe("interrupt");
        expect(coordinator.getCancellation(lane)).toBe(existing);
        expect(existsSync(attachment)).toBe(true);
        expect(db.raw.prepare("SELECT 1 FROM pending_messages WHERE id=?").get(queued)).toBeTruthy();
        await reset;
        expect(db.getEventReceipt(receipt.id)?.status).toBe("failed");
        db.raw.prepare("DELETE FROM settings WHERE key=?").run(IDLE_UPGRADE_FENCE_KEY);
      } else {
        expect(existing.mode).toBe("stop");
        expect(existsSync(attachment)).toBe(false);
        expect(db.raw.prepare("SELECT 1 FROM pending_messages WHERE id=?").get(queued)).toBeUndefined();
      }
      release();await first;await interrupted;await reset;
      if(closure==="after"){
        expect(getCursorSession(db,chatKey)).toBe("prior-session");expect(readScratch(db.raw,identity)).toEqual(notes);
        expect(c.sendMessage.mock.calls.some((call:any[])=>/reset did not complete/i.test(String(call[0].text))&&/queued work/i.test(String(call[0].text))&&/notes/i.test(String(call[0].text)))).toBe(true);
        expect(db.getEventReceipt(receipt.id)?.status).toBe("failed");
        db.raw.prepare("DELETE FROM settings WHERE key=?").run(IDLE_UPGRADE_FENCE_KEY);
      } else if(closure==="open"){
        expect(getCursorSession(db,chatKey)).toBeNull();expect(readScratch(db.raw,identity)).toBeNull();
        expect(db.getEventReceipt(receipt.id)?.status).toBe("completed");
      } else expect(getCursorSession(db,chatKey)).toBe("successor-session");
      const replay=vi.fn(async()=>undefined);await recoverReceivedInteractivePollReceipts(db,replay);expect(replay).not.toHaveBeenCalled();
      expect(runCli.mock.calls.length).toBe(closure==="before"||closure==="commit-failure"?3:1);
    }finally{
      release();await first.catch(()=>undefined);await interrupted?.catch(()=>undefined);await reset?.catch(()=>undefined);
      db.close();rmSync(attachmentDir,{recursive:true,force:true});
    }
  });

  it("reset joining an interrupt never initiates containment of an exact successor acquired after the join", async()=>{
    const db=openDb(":memory:",{serviceId:"telegram:interactive",runId:"reset-successor"});
    const c=client(),surface="telegram:interactive",chatKey="100:7",lane=JSON.stringify([surface,chatKey]);
    let release!:()=>void,entered!:()=>void;
    const held=new Promise<void>(r=>{release=r;});const ready=new Promise<void>(r=>{entered=r;});
    const engine=new BridgeEngine(options("cursor",{onAfterExecute:async()=>{entered();await held;}}),db,c,cliExec({runCli:vi.fn().mockResolvedValue(cursorResult("old","old"))}));
    const first=engine.handleMessages([message("first",7)]);let interrupting:Promise<unknown>|undefined, reset:Promise<unknown>|undefined;
    let successorHandle:ReturnType<typeof db.acquireLock>=null, successorToken:string|undefined;
    try{
      await ready;interrupting=engine.handleMessages([message("replacement",7)]);
      const coordinator=executionLaneCoordinator(db,surface);
      await waitForCondition(()=>coordinator.getCancellation(lane)?.mode==="interrupt");
      const existing=coordinator.getCancellation(lane)!;
      // This competing exact acquisition is scheduled before Reset's join
      // continuation. It must never become the target of another containment.
      const successor=existing.promise.then(()=>{
        successorHandle=db.acquireLock(surface,chatKey);expect(successorHandle).not.toBeNull();
        successorToken=cli.beginExecutionLifecycle(lane,successorHandle!);
      });
      reset=engine.handleMessages([message("/reset",7)]);
      await waitForCondition(()=>existing.mode==="stop");release();await first;await interrupting;await successor;
      await waitForCondition(()=>coordinator.isAborted(lane)||c.sendMessage.mock.calls.some((call:any[])=>/reset cannot proceed/i.test(String(call[0].text))));
      expect(coordinator.isAborted(lane)).toBe(false);
      expect(cli.getActiveLaneHandle(lane)).toEqual(successorHandle);
      expect(db.ownsLock(successorHandle!)).toBe(true);
      await reset;
    }finally{
      release();if(successorToken)cli.completeExecutionLifecycle(lane,successorToken);if(successorHandle)db.unlock(successorHandle);
      await first.catch(()=>undefined);await interrupting?.catch(()=>undefined);await reset?.catch(()=>undefined);db.close();
    }
  });

  it("keeps /reset fenced through delayed finalisation before allowing a new acquisition", async () => {
    const db = openDb(":memory:", { serviceId: "telegram:interactive", runId: "same-process" });
    const c = client();
    let resumeFinalisation!: () => void;
    const delayedFinalisation = new Promise<void>((resolve) => { resumeFinalisation = resolve; });
    let hookCalls = 0;
    const runCli = vi.fn().mockResolvedValueOnce(cursorResult("old result", "cursor-old")).mockResolvedValueOnce(cursorResult("new result", "cursor-new"));
    const engine = new BridgeEngine(options("cursor", {
      onAfterExecute: async () => {
        hookCalls += 1;
        if (hookCalls === 1) await delayedFinalisation;
      },
    }), db, c, cliExec({ runCli }));

    const oldRun = engine.handleMessages([message("old request", 7)]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const reset = engine.handleMessages([message("/reset", 7)]);
    const lane = JSON.stringify(["telegram:interactive", "100:7"]);
    await waitForCondition(() => executionLaneCoordinator(db, "telegram:interactive").isResetting(lane));
    expect(db.acquireLock("telegram:interactive", "100:7")).toBeNull();

    resumeFinalisation();
    await oldRun;
    await reset;
    await engine.handleMessages([message("new request", 7)]);

    expect(c.sendMessage.mock.calls.some((call: any[]) => call[0].text === "old result")).toBe(false);
    expect(c.sendMessage.mock.calls.some((call: any[]) => call[0].text === "new result")).toBe(true);
    expect(getCursorSession(db, "100:7")).not.toBe("old result");
    expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
    db.close();
  });

  it.each([
    { mode: "canonical" },
  ])("does not persist a cancelled result during $mode finalisation", async ({ mode }) => {
    const db = openDb(":memory:", { serviceId: "telegram:interactive", runId: `cancelled-finalisation-${mode}` });
    const c = client();
    const chatKey = "100:7";
    const oldSession = "previous-session";
    const nextSession = "next-session";
    const oldTurns = [
      ["user", "previous request"],
      ["assistant", "previous answer"],
    ] as const;
    for (const [role, text] of oldTurns) db.addConvTurn(chatKey, role, text, "cursor");
    setCursorSession(db, chatKey, oldSession);
    const turnsBefore = db.getRecentConvTurns(chatKey, 100).map(({ role, text, cli }) => ({ role, text, cli }));
    let releaseFinalisation!: () => void;
    let finalisationEntered!: () => void;
    const finalisation = new Promise<void>((resolve) => { releaseFinalisation = resolve; });
    const entered = new Promise<void>((resolve) => { finalisationEntered = resolve; });
    const cancelledResult = JSON.stringify({
      result: `cancelled ${mode} result`,
      session_id: nextSession,
    });
    const nextRun = vi.fn().mockResolvedValue(cursorResult("next result", "after-cancel"));
    const hooks = {
      onAfterExecute: async (prompt: string) => {
        if (prompt === `cancelled ${mode}`) {
          finalisationEntered();
          await finalisation;
        }
      },
    };
    const engine = new BridgeEngine({ ...options("cursor", hooks), busyMessageMode: "interrupt" }, db, c, cliExec({
      runCli: vi.fn().mockResolvedValueOnce(cancelledResult).mockImplementationOnce(nextRun),
      runCliAsync: vi.fn().mockResolvedValueOnce({ text: cancelledResult }).mockImplementationOnce(async () => ({ text: await nextRun() })),
    }));

    const cancelled = engine.handleMessages([message(`cancelled ${mode}`, 7)]);
    await entered;
    const stopping = engine.handleUpdate({ update_id: 700, message: message("/stop", 7) });
    await waitForCondition(() => db.acquireLock("telegram:interactive", chatKey) === null);
    releaseFinalisation();
    await Promise.all([cancelled, stopping]);

    expect(getCursorSession(db, chatKey)).toBe(oldSession);
    expect(db.getRecentConvTurns(chatKey, 100).map(({ role, text, cli }) => ({ role, text, cli }))).toEqual(turnsBefore);
    expect(c.sendMessage.mock.calls.some((call: any[]) => call[0]?.text?.includes(`cancelled ${mode} result`))).toBe(false);

    await engine.handleMessages([message("resume after cancellation", 7)]);
    expect(nextRun).toHaveBeenCalled();
    expect(getCursorSession(db, chatKey)).toBe("after-cancel");
    db.close();
  });

  it.each([
    { mode: "canonical" },
  ])("fences /stop before a claimed $mode final-delivery phase settles", async ({ mode }) => {
    const db = openDb(":memory:", { serviceId: "telegram:interactive", runId: `delivery-phase-${mode}` });
    let releaseDelivery!: () => void;
    let deliveryEntered!: () => void;
    const delivery = new Promise<void>((resolve) => { releaseDelivery = resolve; });
    const entered = new Promise<void>((resolve) => { deliveryEntered = resolve; });
    const c = client();
    c.sendMessage.mockImplementation(async (body: any) => {
      if (String(body.text).includes(`delivery winner ${mode}`)) {
        deliveryEntered();
        await delivery;
      }
      return { ok: true, result: { message_id: 1 } };
    });
    setCursorSession(db, "100:7", "previous-session");
    const result = cursorResult(`delivery winner ${mode}`, "delivered-session");
    const engine = new BridgeEngine({ ...options("cursor") }, db, c, cliExec({
      runCli: vi.fn().mockResolvedValue(result),
      runCliAsync: vi.fn().mockResolvedValue({ text: result }),
    }));

    const execution = engine.handleMessages([message(`delivery ${mode}`, 7)]);
    await entered;
    const stopping = engine.handleUpdate({ update_id: 701, message: message("/stop", 7) });
    const executionLane = JSON.stringify(["telegram:interactive", "100:7"]);
    expect((engine as any).laneCoordinator.isAborted(executionLane)).toBe(true);
    await stopping;
    expect(c.sendMessage.mock.calls.some((call: any[]) => call[0]?.text === "🛑 Execution aborted by user.")).toBe(true);

    releaseDelivery();
    await execution;
    await waitForCondition(() => !(engine as any).laneCoordinator.hasCancellation(executionLane));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(getCursorSession(db, "100:7")).toBe("previous-session");
    expect(c.sendMessage.mock.calls.some((call: any[]) => call[0]?.text === `delivery winner ${mode}`)).toBe(true);
    db.close();
  });

  it("reports Stop as requested until the provider is proven gone", async () => {
    const db = openDb(":memory:", { serviceId: "telegram:interactive", runId: "stop-truth" });
    const c = client();
    const engine = new BridgeEngine(options("cursor"), db, c);
    let contain!: () => void;
    vi.spyOn(cli, "abortExecutionAndWait").mockImplementation(async (_lane, onContained) => {
      await new Promise<void>((resolve) => { contain = resolve; });
      onContained?.();
      return null;
    });
    const texts = () => c.sendMessage.mock.calls.map((call: any[]) => String(call[0]?.text));
    await engine.handleUpdate({ update_id: 900, message: message("/stop", 7) });
    expect(texts()).toEqual([expect.stringContaining("Stop requested")]);
    contain();
    await vi.waitFor(() => expect(texts()).toContain("🛑 Execution aborted by user."));
    db.close();
  }, 12_000);

  it.each(["interrupt", "augment"] as const)("lets Stop start containment at once when it upgrades %s behind final delivery", async (mode) => {
    const db = openDb(":memory:", { serviceId: "telegram:interactive", runId: `upgrade-${mode}` });
    const engine = new BridgeEngine(options("cursor"), db, client());
    const chatKey = "100:7";
    const executionLane = JSON.stringify(["telegram:interactive", chatKey]);
    let release!: () => void;
    const delivery = new Promise<void>((resolve) => { release = resolve; });
    (engine as any).laneCoordinator.setFinalDelivery(executionLane, { promise: delivery, release });
    db.enqueueMsg("telegram:interactive", chatKey, { prompt: "discard me", chatId: 100, threadId: 7, chatType: "private" });

    const firstCancellation = (engine as any)._cancelLane(chatKey, mode).promise;
    const stopCancellation = (engine as any)._cancelLane(chatKey, "stop").promise;

    expect((engine as any).laneCoordinator.isAborted(executionLane)).toBe(true);
    expect(db.pendingMsgCount("telegram:interactive", chatKey)).toBe(0);

    // Stop does not wait for the delivery that the interrupt let finish.
    await Promise.all([firstCancellation, stopCancellation]);
    release();
    db.close();
  });

  it.each([
    { mode: "canonical" },
  ])("starts a separate turn for a message admitted after $mode final delivery begins", async ({ mode }) => {
    const db = openDb(":memory:", { serviceId: "telegram:interactive", runId: `augment-final-fence-${mode}` });
    const c = client();
    let releaseDelivery!: () => void;
    let deliveryEntered!: () => void;
    const delivery = new Promise<void>((resolve) => { releaseDelivery = resolve; });
    const entered = new Promise<void>((resolve) => { deliveryEntered = resolve; });
    c.sendMessage.mockImplementation(async (body: any) => {
      if (body.text === `first final ${mode}`) { deliveryEntered(); await delivery; }
      return { ok: true, result: { message_id: 1 } };
    });
    const executed: string[] = [];
    const firstResult = cursorResult(`first final ${mode}`, "first-final");
    const secondResult = cursorResult(`second turn ${mode}`, "second-turn");
    const engine = new BridgeEngine({
      ...options("cursor"), busyMessageMode: "augment",
      hooks: { onAfterExecute: async (prompt: string) => { executed.push(prompt); } },
    }, db, c, cliExec({
      runCli: vi.fn().mockResolvedValueOnce(firstResult).mockResolvedValueOnce(secondResult),
      runCliAsync: vi.fn().mockResolvedValueOnce({ text: firstResult }).mockResolvedValueOnce({ text: secondResult }),
    }));

    const execution = engine.handleMessages([message(`first request ${mode}`, 7)]);
    await entered;
    const separate = engine.handleMessages([message(`new turn ${mode}`, 7)]);
    releaseDelivery();
    await Promise.all([execution, separate]);

    expect(executed).toEqual([`first request ${mode}`, `new turn ${mode}`]);
    expect(c.sendMessage.mock.calls.filter((call: any[]) => call[0]?.text === `first final ${mode}`)).toHaveLength(1);
    expect(c.sendMessage.mock.calls.filter((call: any[]) => call[0]?.text === `second turn ${mode}`)).toHaveLength(1);
    db.close();
  });

  it("does not interrupt a finished turn when final delivery begins during the next input's preparation", async () => {
    const db = openDb(":memory:", { serviceId: "telegram:interactive", runId: "delivery-admission-race" });
    const c = client();
    let releaseProvider!: (value: string) => void;
    let releaseHook!: () => void;
    let releaseDelivery!: () => void;
    let hookEntered!: () => void;
    let deliveryEntered!: () => void;
    const provider = new Promise<string>(resolve => { releaseProvider = resolve; });
    const hook = new Promise<void>(resolve => { releaseHook = resolve; });
    const delivery = new Promise<void>(resolve => { releaseDelivery = resolve; });
    const enteredHook = new Promise<void>(resolve => { hookEntered = resolve; });
    const enteredDelivery = new Promise<void>(resolve => { deliveryEntered = resolve; });
    const run = vi.fn().mockImplementationOnce(() => provider)
      .mockResolvedValueOnce(cursorResult("second answer", "second-session"));
    c.sendMessage.mockImplementation(async (body: any) => {
      if (body.text === "first answer") { deliveryEntered(); await delivery; }
      return { ok: true, result: { message_id: 1 } };
    });
    const engine = new BridgeEngine({
      ...options("cursor"), busyMessageMode: "interrupt",
      hooks: { onBeforeExecute: async (prompt: string) => {
        if (prompt === "second request") { hookEntered(); await hook; }
        return prompt;
      } },
    }, db, c, cliExec(run));
    const first = engine.handleMessages([message("first request", 7)]);
    let second: ReturnType<typeof engine.handleMessages> | undefined;
    try {
      await waitForCondition(() => run.mock.calls.length === 1);
      second = engine.handleMessages([message("second request", 7)]);
      await enteredHook;
      releaseProvider(cursorResult("first answer", "first-session"));
      await enteredDelivery;
      releaseHook();
      await waitForCondition(() => db.pendingMsgCount("telegram:interactive", "100:7") === 1);
    } finally {
      releaseProvider(cursorResult("first answer", "first-session"));
      releaseHook();
      releaseDelivery();
      await Promise.all([first, second]);
    }
    try {
      expect(c.sendMessage.mock.calls.map(([body]: [any]) => body.text))
        .not.toContain("⏹️ Interrupting current work...");
      expect(run).toHaveBeenCalledTimes(2);
      expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
      expect(db.getRecentConvTurns("100:7", 10).filter(turn => turn.role === "assistant").map(turn => turn.text))
        .toEqual(["first answer", "second answer"]);
    } finally { db.close(); }
  });

  it("does not finalize an async run when cancellation wins during output upload", async () => {
    const db = openDb(":memory:", { serviceId: "telegram:interactive", runId: "upload-cancel" });
    const c = client();
    const chatKey = "100:7";
    setCursorSession(db, chatKey, "previous-session");
    db.addConvTurn(chatKey, "user", "previous request", "cursor");
    db.addConvTurn(chatKey, "assistant", "previous answer", "cursor");
    const turnsBefore = db.getRecentConvTurns(chatKey, 100).map(({ role, text, cli }) => ({ role, text, cli }));
    let releaseUpload!: () => void;
    let uploadEntered!: () => void;
    const uploadBarrier = new Promise<void>((resolve) => { releaseUpload = resolve; });
    const uploadStarted = new Promise<void>((resolve) => { uploadEntered = resolve; });
    const uploadSpy = vi.spyOn(fileOutput, "uploadOutputFiles").mockImplementation(async () => {
      uploadEntered();
      await uploadBarrier;
    });
    const firstResult = cursorResult("cancelled during upload", "cancelled-session");
    const nextRun = vi.fn().mockResolvedValue(cursorResult("resumed", "resumed-session"));
    const engine = new BridgeEngine({ ...options("cursor"), }, db, c, cliExec({
      runCli: vi.fn().mockResolvedValueOnce(firstResult).mockImplementationOnce(nextRun),
    }));

    const execution = engine.handleMessages([message("first upload turn", 7)]);
    await uploadStarted;
    const stopping = engine.handleUpdate({ update_id: 702, message: message("/stop", 7) });
    await waitForCondition(() => (engine as any).laneCoordinator.hasCancellation(JSON.stringify(["telegram:interactive", chatKey])));
    releaseUpload();
    await Promise.all([execution, stopping]);

    expect(c.sendMessage.mock.calls.some((call: any[]) => call[0]?.text === "cancelled during upload")).toBe(false);
    expect(getCursorSession(db, chatKey)).toBe("previous-session");
    expect(db.getRecentConvTurns(chatKey, 100).map(({ role, text, cli }) => ({ role, text, cli }))).toEqual(turnsBefore);
    const runs = db.raw.prepare("SELECT run_id, status FROM bridge_runs").all() as Array<{ run_id: string; status: string }>;
    expect(runs.every((run) => run.status !== "done")).toBe(true);
    expect(runs.flatMap((run) => db.getEventsForRun(run.run_id)).some((event) => event.type === "run.completed")).toBe(false);

    uploadSpy.mockResolvedValue(undefined);
    await engine.handleMessages([message("resume after upload cancellation", 7)]);
    expect(nextRun).toHaveBeenCalled();
    expect(getCursorSession(db, chatKey)).toBe("resumed-session");
    db.close();
  });

  it("does not let a displaced run delete its claimed row before the successor reclaims it", () => {
    const path = join(tmpdir(), `claim-fence-${Date.now()}-${Math.random()}.sqlite`);
    let now = Date.parse("2026-07-15T10:00:00.000Z");
    const runA = openDb(path, { serviceId: "telegram:interactive", runId: "a", lockLeaseMs: 100, clock: () => now });
    const runB = openDb(path, { serviceId: "telegram:interactive", runId: "b", lockLeaseMs: 100, clock: () => now });
    const handleA = runA.acquireLock("telegram:interactive", "100:7")!;
    runA.enqueueMsg("telegram:interactive", "100:7", { prompt: "must survive", chatId: 100, threadId: 7, chatType: "private" });
    const claimed = runA.claimNextPendingMsg(handleA)!;
    now += 101;
    const handleB = runB.acquireLock("telegram:interactive", "100:7")!;
    expect(handleB).not.toBeNull();
    expect(runA.completePendingMsg(handleA, claimed.id)).toBe(false);
    expect(runB.pendingMsgCount("telegram:interactive", "100:7")).toBe(1);
    expect(runB.claimNextPendingMsg(handleB)?.prompt).toBe("must survive");
    runA.close(); runB.close(); rmSync(path, { force: true });
  });

  it("returns a fenced queued outcome and preserves the row until successor recovery", async () => {
    const path = join(tmpdir(), `queued-outcome-${Date.now()}-${Math.random()}.sqlite`);
    let now = Date.parse("2026-07-15T10:00:00.000Z");
    const runA = openDb(path, { serviceId: "telegram:interactive", runId: "a", lockLeaseMs: 100, ownerProcess: "00000000-0000-4000-8000-000000000000/1/1", clock: () => now });
    const runB = openDb(path, { serviceId: "telegram:interactive", runId: "b", lockLeaseMs: 100, clock: () => now });
    const handleA = runA.acquireLock("telegram:interactive", "100:7")!;
    runA.enqueueMsg("telegram:interactive", "100:7", { prompt: "claimed work", chatId: 100, threadId: 7, chatType: "private" });
    const claimed = runA.claimNextPendingMsg(handleA)!;
    let resume!: (value: string) => void;
    const paused = new Promise<string>((resolve) => { resume = resolve; });
    const engine = new BridgeEngine(options("cursor"), runA, client(), cliExec(() => paused));
    const execution = engine.executeClaimedMessage({ ...claimed, laneHandle: handleA });
    await new Promise((r) => setTimeout(r, 20)); now += 101;
    expect(runB.acquireLock("telegram:interactive", "100:7")).not.toBeNull();
    resume(JSON.stringify({ result: "stale", session_id: "stale" }));
    await expect(execution).resolves.toBe("fenced");
    expect(runB.pendingMsgCount("telegram:interactive", "100:7")).toBe(1);
    runA.close(); runB.close(); rmSync(path, { force: true });
  });

  it("executes a recovered durable row before a new arrival and preserves its attachment", async () => {
    const path = join(tmpdir(), `restart-fifo-${Date.now()}-${Math.random()}.sqlite`);
    const uploadDir = mkdtempSync(join(tmpdir(), "bridge-uploads-"));
    const attachment = join(uploadDir, `queued-attachment-${Date.now()}.txt`);
    writeFileSync(attachment, "durable attachment");
    const db = openDb(path);
    db.enqueueMsg("telegram:interactive", "100:7", {
      prompt: "oldest after restart", chatId: 100, threadId: 7, chatType: "private", attachments: [attachment],
    });
    const seen: Array<{ prompt: string; hasAttachment: boolean }> = [];
    const engine = new BridgeEngine(options("antigravity"), db, client(), {
      runProviderInvocation: vi.fn().mockImplementation(async (
        _bot: unknown, _invocation: unknown, _cwd: string, _options: unknown,
        request: { prompt: string; attachments: string[] },
      ) => {
        seen.push({ prompt: request.prompt, hasAttachment: request.attachments.some((a) => a.includes("queued-attachment-")) });
        return { text: "ok", sessionId: "agy-acp-session", stopReason: "end_turn" };
      }),
    });
    await engine.handleMessages([message("new arrival", 7)]);
    expect(seen.map((entry) => entry.prompt.includes("oldest after restart") ? "oldest" : "new")).toEqual(["oldest", "new"]);
    expect(seen[0].hasAttachment).toBe(true);
    expect(existsSync(attachment)).toBe(false);
    db.close(); rmSync(path, { force: true }); rmSync(uploadDir, { recursive: true, force: true });
  });

  it("persists a downloaded busy-lane attachment and delivers it after the lane becomes free", async () => {
    const path = join(tmpdir(), `busy-attachment-${Date.now()}-${Math.random()}.sqlite`);
    const db = openDb(path);
    const blockingHandle = db.acquireLock("telegram:interactive", "100:7")!;
    const c = client();
    c.getFilePath = vi.fn().mockResolvedValue("documents/queued.txt");
    c.downloadFile = vi.fn().mockImplementation(async (_remote: string, destination: string) => {
      writeFileSync(destination, "queued document payload");
    });
    let cliInput = "";
    const runProviderInvocation = vi.fn().mockImplementation(async (
      _bot: unknown, _invocation: unknown, _cwd: string, _options: unknown,
      request: { prompt: string; attachments: string[] },
    ) => {
      cliInput = `${request.prompt} ${request.attachments.join(" ")}`;
      return { text: "processed attachment", sessionId: "agy-acp-session", stopReason: "end_turn" };
    });
    const engine = new BridgeEngine(options("antigravity"), db, c, { runProviderInvocation });
    const attached = message("inspect this document", 7);
    attached.document = { file_id: "queued-file", file_name: "queued.txt", mime_type: "text/plain", file_size: 23 };

    await engine.handleMessages([attached]);
    const queued = db.dequeueMsgs("telegram:interactive", "100:7");
    expect(queued).toHaveLength(1);
    expect(queued[0].attachments).toHaveLength(1);
    const queuedPath = queued[0].attachments[0];
    expect(existsSync(queuedPath)).toBe(true);
    expect(runProviderInvocation).not.toHaveBeenCalled();

    db.unlock(blockingHandle);
    await engine.recoverPendingQueues();
    expect(runProviderInvocation).toHaveBeenCalledOnce();
    expect(cliInput).toContain("queued.txt");
    expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
    expect(existsSync(queuedPath)).toBe(false);
    db.close(); rmSync(path, { force: true });
  });

  it("retries the oldest row before later arrivals after a queue handoff failure", async () => {
    const path = join(tmpdir(), `handoff-retry-${Date.now()}-${Math.random()}.sqlite`);
    const db = openDb(path);
    db.enqueueMsg("telegram:interactive", "100:7", { prompt: "oldest", chatId: 100, threadId: 7, chatType: "private" });
    const order: string[] = [];
    let failOnce = true;
    let engine!: BridgeEngine;
    engine = new BridgeEngine(options("cursor", {
      onQueuedMessage: async (queued: any) => {
        if (failOnce) { failOnce = false; throw new Error("router unavailable"); }
        return engine.executeClaimedMessage(queued);
      },
    }), db, client(), cliExec({
      runCli: vi.fn().mockImplementation(async (_command: string, args: string[]) => {
        const prompt = String(args[1]);
        order.push(prompt.includes("oldest") ? "oldest" : prompt.includes("arrival one") ? "one" : "two");
        return cursorResult("ok");
      }),
    }));
    await engine.handleMessages([message("arrival one", 7)]);
    expect(order).toEqual([]);
    await engine.handleMessages([message("arrival two", 7)]);
    expect(order).toEqual(["oldest", "one", "two"]);
    db.close(); rmSync(path, { force: true });
  });

  it("automatically resumes durable queued work on startup without a new message", async () => {
    const path = join(tmpdir(), `startup-recovery-${Date.now()}-${Math.random()}.sqlite`);
    const db = openDb(path);
    db.enqueueMsg("telegram:interactive", "100:7", { prompt: "recover on startup", chatId: 100, threadId: 7, chatType: "private" });
    const runCli = vi.fn().mockResolvedValue(cursorResult("recovered"));
    const engine = new BridgeEngine(options("cursor"), db, client(), cliExec({ runCli }));
    await engine.recoverPendingQueues();
    expect(runCli).toHaveBeenCalledOnce();
    expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
    db.close(); rmSync(path, { force: true });
  });

  it("automatically retries a transient queue-router failure without a new message", async () => {
    const path = join(tmpdir(), `router-retry-${Date.now()}-${Math.random()}.sqlite`);
    const db = openDb(path);
    db.enqueueMsg("telegram:interactive", "100:7", { prompt: "retry automatically", chatId: 100, threadId: 7, chatType: "private" });
    const runCli = vi.fn().mockResolvedValue(cursorResult("recovered"));
    let failOnce = true;
    let engine!: BridgeEngine;
    engine = new BridgeEngine(options("cursor", {
      onQueuedMessage: async (queued: any) => {
        if (failOnce) { failOnce = false; throw new Error("transient router failure"); }
        return engine.executeClaimedMessage(queued);
      },
    }), db, client(), cliExec({ runCli }));
    await engine.recoverPendingQueues();
    await waitForCondition(() => runCli.mock.calls.length === 1 && db.pendingMsgCount("telegram:interactive", "100:7") === 0, 4_000);
    expect(runCli).toHaveBeenCalledOnce();
    expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
    db.close(); rmSync(path, { force: true });
  });

  it("renews and fences atomically after parsing before the first state mutation", async () => {
    const path = join(tmpdir(), `commit-fence-${Date.now()}-${Math.random()}.sqlite`);
    let now = Date.parse("2026-07-15T10:00:00.000Z");
    const runA = openDb(path, { serviceId: "telegram:interactive", runId: "a", lockLeaseMs: 100, clock: () => now });
    const runB = openDb(path, { serviceId: "telegram:interactive", runId: "b", lockLeaseMs: 100, clock: () => now });
    const c = client();
    const original = (runA as any).runWithLockFence?.bind(runA);
    (runA as any).runWithLockFence = (handle: any, operation: () => unknown) => {
      now += 101;
      expect(runB.acquireLock(handle.surface, handle.chatKey)).not.toBeNull();
      return original(handle, operation);
    };
    const engine = new BridgeEngine(options("cursor"), runA, c, cliExec({
      runCli: vi.fn().mockResolvedValue(JSON.stringify({ result: "parsed but fenced", session_id: "must-not-store" })),
    }));
    await engine.handleMessages([message("race commit", 7)]);
    expect(runB.getSession( { surfaceIdentity: "telegram:interactive", chatKey: "100:7" }, "cursor")).toBeNull();
    expect(runB.getRecentConvTurns("100:7", 10)).toHaveLength(0);
    expect(c.sendMessage.mock.calls.some((call: any[]) => String(call[0].text).includes("parsed but fenced"))).toBe(false);
    runA.close(); runB.close(); rmSync(path, { force: true });
  });

  it("fences a displaced run before it publishes or commits conversation state", async () => {
    const path = join(tmpdir(), `fence-${Date.now()}-${Math.random()}.sqlite`);
    let now = Date.parse("2026-07-15T10:00:00.000Z");
    const runA = openDb(path, { serviceId: "telegram:interactive", runId: "a", lockLeaseMs: 100, ownerProcess: "00000000-0000-4000-8000-000000000000/1/1", clock: () => now });
    const runB = openDb(path, { serviceId: "telegram:interactive", runId: "b", lockLeaseMs: 100, clock: () => now });
    const c = client(); let resume!: (value: string) => void;
    const paused = new Promise<string>((resolve) => { resume = resolve; });
    const engineA = new BridgeEngine(options("cursor"), runA, c, cliExec(() => paused));
    const active = engineA.handleMessages([message("old run", 7)]);
    await new Promise((r) => setTimeout(r, 20)); now += 101;
    const handleB = runB.acquireLock("telegram:interactive", "100:7")!;
    expect(handleB).not.toBeNull();
    resume(JSON.stringify({ result: "stale output", session_id: "stale-session" })); await active;
    expect(c.sendMessage.mock.calls.some((call: any[]) => call[0].text === "stale output")).toBe(false);
    expect(runB.getSession( { surfaceIdentity: "telegram:interactive", chatKey: "100:7" }, "cursor")).toBeNull();
    expect(runB.ownsLock(handleB)).toBe(true);
    runA.close(); runB.close(); rmSync(path, { force: true });
  });

  it("documents guarded rollout and quarantine", () => {
    const doc = readFileSync(join(process.cwd(), "docs", "execution-lane-rollout.md"), "utf8");
    expect(doc).toMatch(/stop-all.*migrate.*start-all/is);
    expect(doc).toMatch(/legacy queue count/i); expect(doc).toMatch(/explicit discard decision/i);
    expect(doc).toMatch(/flat private-chat history.*quarantin/is); expect(doc).toMatch(/separate approval/i);
    expect(doc).toMatch(/BRIDGE_WORKSPACE_LOCK_MODE=off/is);
    expect(doc).toMatch(/isolated per-job worktrees/is);
  });
});
