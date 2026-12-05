import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { release, promise };
}

function turn(chatKey: string, messageId: string, text: string) {
  return {
    surfaceIdentity: "telegram:interactive",
    chatKey,
    actorId: "42",
    messageId,
    text,
    delivery: { chatId: Number(chatKey), chatType: "private" },
    attachments: [],
  } as any;
}

describe("messaging service shutdown admission", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.resetModules(); });

  it("retains queued work and refuses a different conversation arriving at Run admission", async () => {
    const root = mkdtempSync(join(tmpdir(), "messaging-shutdown-admission-"));
    const dbPath = join(root, "bridge.sqlite");
    let db = openDb(dbPath, { serviceId: "telegram:interactive", databaseRole: "interactive", lockLeaseMs: 40 });
    const active = gate();
    const otherAdmission = gate();
    const admissionEntered = gate();
    const btwAdmission = gate();
    const btwAdmissionEntered = gate();
    const cancelledAdmission = gate();
    const cancelledAdmissionEntered = gate();
    const calls: string[] = [];
    let engine: any;
    let activeRequest: Promise<unknown> | undefined;
    let lateRequest: Promise<unknown> | undefined;
    let btwRequest: Promise<unknown> | undefined;
    let cancelledRequest: Promise<unknown> | undefined;
    let shutdown: Promise<unknown> | undefined;
    const exec = {
      runProviderInvocation: vi.fn(async (_bot: string, _invocation: unknown, _cwd: string, _options: unknown, request: any) => {
        const prompt = String(request.prompt);
        const marker = ["shutdown-A", "shutdown-B", "shutdown-C", "late-D", "late-BTW", "cancelled-E"].find((value) => prompt.includes(value));
        if (marker) calls.push(marker);
        if (marker === "shutdown-A") await active.promise;
        return { text: `answer ${marker}`, sessionId: `session-${marker}` };
      }),
    };
    const makeEngine = async (beforeExecute?: (prompt: string) => Promise<void>) => {
      const { BridgeEngine } = await import("../src/engine.js");
      const client = {
        capabilities: { maxMessageLength: 4096, editMessages: true, deleteMessages: true, previewStreaming: true,
          threads: true, attachments: true, typing: true, polling: true, remoteFileDownload: true,
          richMessages: true, passiveSurroundingContext: false, formatting: "telegram-html" },
        sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }),
        sendChatAction: vi.fn().mockResolvedValue({ ok: true }),
        editMessageText: vi.fn().mockResolvedValue({ ok: true }),
      } as any;
      const instance = new BridgeEngine({ surfaceIdentity: "telegram:interactive", kind: "codex",
        botConfig: { command: "codex", modelPreference: [] }, allowedUserIds: new Set(["42"]),
        executionMode: "safe", busyMessageMode: "queue", pollIntervalMs: 1000, workingDir: root,
        hooks: { onBeforeExecute: beforeExecute } }, db, client, exec as any);
      return instance;
    };

    try {
      engine = await makeEngine(async (prompt) => {
        if (prompt === "late-D") { admissionEntered.release(); await otherAdmission.promise; }
        if (prompt === "cancelled-E") { cancelledAdmissionEntered.release(); await cancelledAdmission.promise; }
      });
      const a = activeRequest = engine.handleInteractiveTurn(turn("1", "a", "shutdown-A"));
      await vi.waitFor(() => expect(calls).toContain("shutdown-A"));
      await engine.handleInteractiveTurn(turn("1", "b", "shutdown-B"));
      await engine.handleInteractiveTurn(turn("1", "c", "shutdown-C"));
      const late = lateRequest = engine.handleInteractiveTurn(turn("2", "d", "late-D"));
      await admissionEntered.promise;
      cancelledRequest = engine.handleInteractiveTurn(turn("3", "e", "cancelled-E"));
      await cancelledAdmissionEntered.promise;
      await engine.handleInteractiveTurn(turn("3", "f", "/stop"));
      const runBtw = (engine as any)._executeBtwClaimed.bind(engine);
      vi.spyOn(engine as any, "_executeBtwClaimed").mockImplementation(async (...args: any[]) => {
        btwAdmissionEntered.release();
        await btwAdmission.promise;
        return runBtw(...args);
      });
      btwRequest = (engine as any)._executeBtw("late-BTW", 1, "1");
      await btwAdmissionEntered.promise;

      const supervisor = await import("../src/cliSupervisor.js");
      supervisor.requestServiceShutdown();
      const stopping = shutdown = supervisor.shutdownCliProcessesAndWait();
      otherAdmission.release();
      cancelledAdmission.release();
      btwAdmission.release();
      await late;
      await cancelledRequest;
      await btwRequest;
      expect(calls).toEqual(["shutdown-A"]);
      await vi.waitFor(() => expect(db.pendingMsgCount("telegram:interactive", "1")).toBe(3));
      await vi.waitFor(() => expect(db.pendingMsgCount("telegram:interactive", "2")).toBe(1));
      expect(db.pendingMsgCount("telegram:interactive", "3")).toBe(0);
      active.release();
      await Promise.all([a, late, stopping]);

      expect(calls).toEqual(["shutdown-A"]);
      expect(db.pendingMsgCount("telegram:interactive", "1")).toBe(3);
      expect(db.pendingMsgCount("telegram:interactive", "2")).toBe(1);

      // A fresh module context represents the next messaging service process.
      vi.resetModules();
      db.close();
      db = openDb(dbPath, { serviceId: "telegram:interactive", databaseRole: "interactive", lockLeaseMs: 40 });
      await new Promise((resolve) => setTimeout(resolve, 60));
      const { BridgeEngine: RestartedEngine } = await import("../src/engine.js");
      const restarted = new RestartedEngine({ surfaceIdentity: "telegram:interactive", kind: "codex",
        botConfig: { command: "codex", modelPreference: [] }, allowedUserIds: new Set(["42"]),
        executionMode: "safe", busyMessageMode: "queue", pollIntervalMs: 1000, workingDir: root }, db,
      { capabilities: { maxMessageLength: 4096, editMessages: true, deleteMessages: true, previewStreaming: true,
        threads: true, attachments: true, typing: true, polling: true, remoteFileDownload: true,
        richMessages: true, passiveSurroundingContext: false, formatting: "telegram-html" },
        sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 2 } }),
        sendChatAction: vi.fn().mockResolvedValue({ ok: true }), editMessageText: vi.fn().mockResolvedValue({ ok: true }) } as any,
      { runProviderInvocation: vi.fn(async (_bot: string, _invocation: unknown, _cwd: string, _options: unknown, request: any) => {
        const prompt = String(request.prompt);
        const marker = ["shutdown-B", "shutdown-C", "late-D", "late-BTW", "cancelled-E"].find((value) => prompt.includes(value));
        if (marker) calls.push(marker);
        return { text: `answer ${marker}`, sessionId: `restart-${marker}` };
      }) } as any);
      await restarted.recoverPendingQueues();
      expect(calls[0]).toBe("shutdown-A");
      expect(calls.slice(1).sort()).toEqual(["late-D", "late-BTW", "shutdown-B", "shutdown-C"].sort());
      expect(db.pendingMsgCount("telegram:interactive", "1")).toBe(0);
      expect(db.pendingMsgCount("telegram:interactive", "2")).toBe(0);
      expect(db.pendingMsgCount("telegram:interactive", "3")).toBe(0);
      expect(db.raw.prepare("SELECT status, COUNT(*) AS n FROM bridge_runs GROUP BY status ORDER BY status").all())
        .toEqual([{ status: "done", n: 4 }]);
    } finally {
      active.release();
      otherAdmission.release();
      btwAdmission.release();
      cancelledAdmission.release();
      await Promise.allSettled([activeRequest, lateRequest, btwRequest, cancelledRequest, shutdown].filter((promise): promise is Promise<unknown> => Boolean(promise)));
      try { db.close(); } finally { rmSync(root, { recursive: true, force: true }); }
    }
  }, 20_000);
});
