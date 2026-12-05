import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { BridgeEngine } from "../src/engine.js";
import { BridgeOutwardAcpPromptExecutor, OUTWARD_ACP_SURFACE } from "../src/acpServer/execution.js";
import { type as eventType } from "../src/events/types.js";
import { SAFE_SURFACE_CAPABILITIES, TELEGRAM_SURFACE_CAPABILITIES } from "../src/platform.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";
import { setLaneBusyMessageMode } from "../src/busyMessageMode.js";
import { withOwnerLimit } from "../src/runOwnedProcesses.js";

const LEASE_MS = 400;
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

async function startOwner(dbPath: string, surface: string, chatKey: string, shape = "queued"): Promise<ChildProcess> {
  const owner = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "support/laneOwner.ts"),
    dbPath, surface, chatKey, String(LEASE_MS), shape], { stdio: ["ignore", "pipe", "inherit"] });
  cleanups.push(() => { if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL"); });
  await once(owner.stdout!, "data");
  return owner;
}

/** One surface under test: submit new input, run its recovery, and report provider prompts. */
function surfaceHarness(surface: string, chatKey: string, root: string, dbPath: string) {
  const db = openDb(dbPath, { serviceId: surface, lockLeaseMs: LEASE_MS, databaseRole: "interactive" });
  cleanups.push(() => db.close());
  const prompts: string[] = [];
  if (surface !== OUTWARD_ACP_SURFACE) {
    const client = {
      capabilities: TELEGRAM_SURFACE_CAPABILITIES,
      sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }),
      sendChatAction: vi.fn().mockResolvedValue({ ok: true }), editMessageText: vi.fn().mockResolvedValue({ ok: true }),
    } as any;
    const engine = new BridgeEngine({
      kind: "codex", surfaceIdentity: surface, botConfig: { command: "codex", modelPreference: ["m"] },
      allowedUserIds: new Set(["42"]), executionMode: "safe", busyMessageMode: "queue", pollIntervalMs: 1_000, workingDir: root,
    }, db, client, { runProviderInvocation: vi.fn(async (_bot: string, invocation: any) => {
      prompts.push(["admitted before crash", "accepted not admitted", "new request"].find((text) => invocation.prompt.trimEnd().endsWith(text)) ?? invocation.prompt);
      return { text: "ok", sessionId: "native" };
    }) } as any);
    return {
      db, prompts,
      submit: () => engine.handleInteractiveTurn({
        surfaceIdentity: surface, chatKey, actorId: "42", messageId: "new", text: "new request",
        delivery: { chatId: 100, chatType: "private" }, attachments: [],
      } as any),
      recover: () => engine.recoverPendingQueues(),
      notices: () => client.sendMessage.mock.calls.map((call: any[]) => String(call[0].text)),
    };
  }
  const sessions = new OutwardAcpSessionRepository(db.raw);
  const session = sessions.create({ sessionId: "s1", conversationId: chatKey, cwd: root });
  setLaneBusyMessageMode(db, surface, chatKey, "queue", "queue");
  let executor!: BridgeOutwardAcpPromptExecutor;
  const core = new BridgeEngine({
    kind: "codex", surfaceIdentity: surface, botConfig: { command: "", modelPreference: [] }, allowedUserIds: new Set(),
    executionMode: "safe", pollIntervalMs: 1_000, hooks: {
      onQueuedMessage: (message) => executor.executeQueuedMessage(session, message),
      onQueueDisposition: (key: string, disposition: any) => (executor as any).projectQueueDisposition(key, disposition),
    } as any,
  }, db, { capabilities: SAFE_SURFACE_CAPABILITIES, async sendMessage() { return {}; } } as any);
  executor = new BridgeOutwardAcpPromptExecutor({
    db, providerChain: ["codex"] as const, lookupSession: (id) => sessions.get(id),
    createEngine: () => ({
      executeSurfaceNeutralTurn: async (input) => {
        prompts.push(input.prompt);
        input.collect(eventType.runCompleted({ runId: input.runId, bot: "codex", chatId: "s1", chatKey, text: "ok", sessionId: "native" }));
        return { text: "ok", sessionId: "native", stopReason: "end_turn" };
      },
      recoverPendingQueue: (key) => core.recoverPendingQueue(key),
    }),
  });
  return {
    db, prompts,
    submit: () => executor.execute({ session, prompt: "new request", signal: new AbortController().signal,
      onUpdate: () => undefined, busyMessages: true, requestId: "new" }),
    recover: () => executor.drainAllQueued(),
    notices: () => [] as string[],
  };
}

describe.each(["telegram:interactive", "discord:interactive", "slack:T1:A1", OUTWARD_ACP_SURFACE])(
  "one abandoned-lane policy on %s", (surface) => {
    const chatKey = surface === OUTWARD_ACP_SURFACE ? "acp:lane" : "100";

    it("never starts a second provider beside a paused live owner's direct Run", async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-direct-")));
      cleanups.unshift(() => rmSync(root, { recursive: true, force: true }));
      const dbPath = join(root, "bridge.sqlite");
      const owner = await startOwner(dbPath, surface, chatKey, "direct");
      const h = surfaceHarness(surface, chatKey, root, dbPath);
      owner.kill("SIGSTOP");
      await settle(LEASE_MS * 2);
      await h.submit();
      await settle(LEASE_MS * 2);
      expect(h.prompts).toEqual([]);
      expect(h.db.getRun("interrupted-run").status).toBe("running");
      owner.kill("SIGKILL");
      await once(owner, "exit");
      // No restart and no new input: the accepted request progresses by itself.
      await vi.waitFor(() => expect(h.prompts).toEqual(["new request"]), { timeout: 8_000 });
      expect(h.db.getRun("interrupted-run").status).toBe("failed");
    }, 40_000);

    it("keeps a terminal Run's acquisition fenced while its exact owner is paused, then recovers after owner exit", async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-terminal-owner-")));
      cleanups.unshift(() => rmSync(root, { recursive: true, force: true }));
      const dbPath = join(root, "bridge.sqlite");
      const owner = await startOwner(dbPath, surface, chatKey, "terminal");
      const h = surfaceHarness(surface, chatKey, root, dbPath);
      owner.kill("SIGSTOP");
      try {
        await settle(LEASE_MS * 2);
        expect(h.db.getRun("interrupted-run").status).toBe("done");
        expect(h.db.acquireLock(surface, chatKey)).toBeNull();
        await h.submit();
        expect(h.prompts).toEqual([]);
      } finally {
        owner.kill("SIGKILL");
        await once(owner, "exit");
      }
      await h.recover();
      await vi.waitFor(() => expect(h.prompts).toEqual(["new request"]), { timeout: 8_000 });
      expect(h.db.getRun("interrupted-run").status).toBe("done");
    }, 40_000);

    it("keeps a paused live owner's lane, then recovers the dead owner without replay or loss", async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-recovery-")));
      cleanups.unshift(() => rmSync(root, { recursive: true, force: true }));
      const dbPath = join(root, "bridge.sqlite");
      const owner = await startOwner(dbPath, surface, chatKey);
      const h = surfaceHarness(surface, chatKey, root, dbPath);
      const lockOwner = () => (h.db.raw.prepare("SELECT run_id FROM execution_locks WHERE surface = ? AND chat_key = ?")
        .get(surface, chatKey) as { run_id: string } | undefined)?.run_id;

      owner.kill("SIGSTOP");
      await settle(LEASE_MS * 2);
      await h.submit();
      await h.recover();
      await settle(LEASE_MS * 2);
      // The lease has lapsed but the owner is alive: no second provider execution.
      expect(h.prompts).toEqual([]);
      expect(lockOwner()).toBe("owner-process");
      expect(h.db.getRun("interrupted-run").status).toBe("running");

      owner.kill("SIGKILL");
      await once(owner, "exit");
      await h.recover();
      await vi.waitFor(() => expect(h.db.pendingMsgCount(surface, chatKey)).toBe(0), { timeout: 8_000 });
      expect(h.db.getRun("interrupted-run")).toMatchObject({ status: "failed" });
      expect(h.prompts).toEqual(["accepted not admitted", "new request"]);
      expect(h.db.hasExecutionLaneLock(surface, chatKey)).toBe(false);
      if (surface === OUTWARD_ACP_SURFACE) {
        expect(JSON.parse(h.db.getSetting("outward-queue-receipt:acp-request:s1:admitted-before-crash")!))
          .toMatchObject({ status: "failed", runId: "interrupted-run" });
      } else expect(h.notices().filter((text) => text.includes("interrupted"))).toHaveLength(1);
    }, 40_000);
  });

describe("abandoned lane whose Run already has a terminal row", () => {
  it("stays fenced while a process of that exact acquisition survives, then recovers", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-survivor-")));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const db = openDb(join(root, "bridge.sqlite"), { serviceId: "telegram:interactive", lockLeaseMs: LEASE_MS });
    cleanups.push(() => db.close());
    const lane = db.acquireLock("telegram:interactive", "1")!;
    db.insertRun("settled-run", { surfaceIdentity: "telegram:interactive", chatKey: "1" }, "codex");
    db.updateRunCancelled("settled-run", "user");
    const owned = withOwnerLimit({ command: process.execPath, args: ["-e", "console.log('ready');setTimeout(()=>{},20000)"] },
      { runId: "settled-run", acquisitionId: lane.acquisitionId }, root, {});
    const tool = spawn(owned.command, owned.args, { stdio: ["ignore", "pipe", "ignore"], env: {} });
    cleanups.push(() => { tool.kill("SIGKILL"); });
    await once(tool.stdout!, "data");
    await settle(LEASE_MS + 100);
    expect(db.acquireLock("telegram:interactive", "1")).toBeNull();
    expect(db.ownsLock(lane)).toBe(true);
    tool.kill("SIGKILL"); await once(tool, "exit");
    expect(db.acquireLock("telegram:interactive", "1")).not.toBeNull();
  });
});
