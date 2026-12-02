import { describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { BridgeEngine } from "../src/engine.js";
import { ProviderFallbackChain } from "../src/providerFallback.js";
import * as interactiveBot from "../src/interactiveBot.js";
import { attachProviderFailureEvidence } from "../src/providers/failureEvidence.js";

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

function resetUpdate(messageId: number, chatId = 100) {
  return {
    update_id: messageId,
    message: {
      message_id: messageId,
      chat: { id: chatId, type: "private" },
      from: { id: 42, first_name: "Operator" },
      text: "/reset",
    },
  } as any;
}

function makeResetEngine(db: ReturnType<typeof openDb>, client: ReturnType<typeof makeMockClient>) {
  return new BridgeEngine(
    {
      kind: "codex",
      surfaceIdentity: "telegram:interactive",
      botConfig: { command: "codex", modelPreference: [] },
      allowedUserIds: new Set(["42"]),
      executionMode: "safe",
      busyMessageMode: "augment",
      pollIntervalMs: 1000,
      fullConfig: { allowedUserIds: new Set(["42"]), bots: {} } as any,
    },
    db,
    client,
  );
}

describe("/reset queue escape hatch", () => {
  it("clears only the current lane and resets its session", async () => {
    const db = openDb(":memory:");
    const client = makeMockClient();
    const engine = makeResetEngine(db, client);
    const fallbackChain = new ProviderFallbackChain(["codex"], db, "telegram:interactive",
         () => true);

    db.setSession( { surfaceIdentity: "telegram:interactive", chatKey: "100" }, "codex", "stuck-session");
    db.setSession( { surfaceIdentity: "telegram:interactive", chatKey: "200" }, "codex", "other-session");
    db.enqueueMsg("telegram:interactive", "100", {
      prompt: "stuck work",
      chatId: 100,
      chatType: "private",
      userId: 42,
    });
    db.enqueueMsg("telegram:interactive", "200", {
      prompt: "unrelated work",
      chatId: 200,
      chatType: "private",
      userId: 42,
    });

    try {
      interactiveBot.setUserCliPreference(db, { surfaceIdentity: "telegram:interactive", chatKey: "100" }, "codex");
      await interactiveBot.dispatchInteractiveWithFallback(resetUpdate(1), "100", {
        engines: { codex: engine },
        fallbackChain,
        exhaustedChats: new Set(),
        db,
        notify: vi.fn(),
      } as any);

      expect(db.pendingMsgCount("telegram:interactive", "100")).toBe(0);
      expect(db.pendingMsgCount("telegram:interactive", "200")).toBe(1);
      expect(db.getSession( { surfaceIdentity: "telegram:interactive", chatKey: "100" }, "codex")).toBeNull();
      expect(db.getSession( { surfaceIdentity: "telegram:interactive", chatKey: "200" }, "codex")).toBe("other-session");
      expect(client.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        text: "codex session reset. Pending work and working notes cleared. Conversation history retained.",
      }));
    } finally {
      db.close();
    }
  });

  it("retires a capacity-held task on reset and starts a later claimed task with a fresh provider budget", async () => {
    const db = openDb(":memory:");
    const client = makeMockClient();
    const fallbackChain = new ProviderFallbackChain(["codex", "claude"], db, "telegram:interactive", () => true);
    const identity = { surfaceIdentity: "telegram:interactive", chatKey: "100" };
    const capacity = () => attachProviderFailureEvidence(new Error("MODEL_CAPACITY_EXHAUSTED"), { promptSubmitted: false });
    const codex = vi.fn(async () => { throw capacity(); });
    const claude = vi.fn(async () => { throw capacity(); });
    const makeEngine = (kind: "codex" | "claude", run: any) => new BridgeEngine({
      ...identity, kind, botConfig: { command: kind, modelPreference: [] },
      allowedUserIds: new Set(["42"]), executionMode: "safe", busyMessageMode: "augment",
      pollIntervalMs: 1000, workingDir: process.cwd(),
      fullConfig: { allowedUserIds: new Set(["42"]), bots: {} } as any,
    }, db, client, { runProviderInvocation: run } as any);
    const engines = { codex: makeEngine("codex", codex), claude: makeEngine("claude", claude) };
    const deps = { ...identity, engines, fallbackChain, deferCapacity: true, db, notify: vi.fn() };
    for (const engine of Object.values(engines)) engine.setQueuedMessageHandler(queued =>
      interactiveBot.dispatchClaimedInteractiveWithFallback(queued, queued.chatKey, deps));
    try {
      interactiveBot.setUserCliPreference(db, identity, "codex");
      await interactiveBot.dispatchInteractiveWithFallback({
        update_id: 10,
        message: { message_id: 10, chat: { id: 100, type: "private" }, from: { id: 42, first_name: "Operator" }, text: "stuck task" },
      }, "100", deps);
      expect(codex).toHaveBeenCalledTimes(1);
      expect(claude).toHaveBeenCalledTimes(1);
      expect(db.pendingMsgCount(identity.surfaceIdentity, identity.chatKey)).toBe(1);
      await interactiveBot.dispatchInteractiveWithFallback(resetUpdate(11), "100", deps);
      expect(db.pendingMsgCount(identity.surfaceIdentity, identity.chatKey)).toBe(0);
      claude.mockImplementation(async () => ({ text: "fresh answer", sessionId: "fresh", stopReason: "end_turn" }) as never);
      db.enqueueMsg(identity.surfaceIdentity, identity.chatKey, { prompt: "next task", chatId: 100, chatType: "private", userId: 42 });
      await engines.codex.recoverPendingQueue(identity.chatKey);
      expect(codex).toHaveBeenCalledTimes(2);
      expect(claude).toHaveBeenCalledTimes(2);
      expect(db.pendingMsgCount(identity.surfaceIdentity, identity.chatKey)).toBe(0);
    } finally { db.close(); }
  });
});
