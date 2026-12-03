import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { BridgeEngine, type BridgeEngineHooks } from "../src/engine.js";
import { isAbortRequested } from "../src/cliSupervisor.js";
import {
  dispatchClaimedInteractiveWithFallback,
  dispatchInteractiveWithFallback,
  setUserCliPreference,
} from "../src/interactiveBot.js";
import { ProviderFallbackChain } from "../src/providerFallback.js";
import { TELEGRAM_SURFACE_CAPABILITIES } from "../src/platform.js";
import { acpEngineExec } from "./support/acpEngineExec.js";

const SURFACE = "telegram:interactive";

function makeMockClient() {
  return {
    capabilities: TELEGRAM_SURFACE_CAPABILITIES,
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

function makeEngine(
  kind: "codex" | "grok",
  db: ReturnType<typeof openDb>,
  client: ReturnType<typeof makeMockClient>,
  runCli: ReturnType<typeof vi.fn>,
  hooks?: BridgeEngineHooks,
) {
  return new BridgeEngine(
    {
      kind,
      surfaceIdentity: SURFACE,
      botConfig: { command: kind, modelPreference: ["test-model"] },
      allowedUserIds: new Set(["42"]),
      executionMode: "safe",
      busyMessageMode: "augment",
      pollIntervalMs: 1000, workingDir: process.cwd(), hooks,
    },
    db,
    client,
    acpEngineExec(runCli as any),
  );
}

function update(messageId: number, text: string) {
  return {
    update_id: messageId,
    message: {
      message_id: messageId,
      chat: { id: 100, type: "private" },
      from: { id: 42, first_name: "Operator" },
      text,
    },
  } as any;
}

function claudeResult(text: string, sessionId: string) {
  return [
    JSON.stringify({ type: "text", data: text }),
    JSON.stringify({ type: "end", sessionId, stopReason: "end_turn" }),
  ].join("\n") + "\n";
}

function wireInteractiveQueue(
  engines: Record<"codex" | "grok", BridgeEngine>,
  deps: any,
) {
  for (const engine of Object.values(engines)) {
    engine.setQueuedMessageHandler(async (queued) =>
      dispatchClaimedInteractiveWithFallback(queued, queued.chatKey, deps));
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("timed out waiting for test condition");
}

describe("cross-engine queue recovery", () => {
  it("retains accepted work when Run admission rolls back and retries without losing the request", async () => {
    const root = mkdtempSync(join(tmpdir(), "queue-admission-"));
    const db = openDb(join(root, "bridge.sqlite"));
    const client = makeMockClient();
    const run = vi.fn().mockResolvedValue(claudeResult("recovered", "session-recovered"));
    const engine = makeEngine("codex", db, client, run);
    const insert = vi.spyOn(db, "insertRun").mockImplementationOnce(() => {
      throw new Error("database is locked");
    });
    try {
      db.enqueueMsg(SURFACE, "100", { prompt: "accepted work", chatId: 100, chatType: "private", userId: 42 });
      await engine.recoverPendingQueue("100");
      expect(run).not.toHaveBeenCalled();
      expect(db.pendingMsgCount(SURFACE, "100")).toBe(1);
      await engine.recoverPendingQueue("100");
      expect(run).toHaveBeenCalledTimes(1);
      expect(db.pendingMsgCount(SURFACE, "100")).toBe(0);
    } finally {
      insert.mockRestore();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not execute consumed queued work again after a post-execution hook fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "queue-post-execution-"));
    const db = openDb(join(root, "bridge.sqlite"));
    const client = makeMockClient();
    const run = vi.fn().mockResolvedValue(claudeResult("completed work", "session-completed"));
    const engine = makeEngine("codex", db, client, run, {
      onAfterExecute: () => { throw new Error("post-execution hook failed"); },
    });
    try {
      db.enqueueMsg(SURFACE, "100", { prompt: "perform work", chatId: 100, chatType: "private", userId: 42 });
      await engine.recoverPendingQueue("100");
      await engine.recoverPendingQueue("100");
      expect(run).toHaveBeenCalledTimes(1);
      expect(db.pendingMsgCount(SURFACE, "100")).toBe(0);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not poison the next live message after default-engine recovery executes on the preferred engine", async () => {
    const db = openDb(":memory:");
    const client = makeMockClient();
    const recoveryRun = vi.fn().mockRejectedValue(new Error("default recovery engine must not execute the claimed turn"));
    const preferredRun = vi.fn()
      .mockResolvedValueOnce(claudeResult("recovered", "session-recovered"))
      .mockResolvedValueOnce(claudeResult("live", "session-live"));
    const engines = {
      codex: makeEngine("codex", db, client, recoveryRun),
      grok: makeEngine("grok", db, client, preferredRun),
    };
    const deps = {
      engines,
      fallbackChain: new ProviderFallbackChain(["codex", "grok"], db, "telegram:interactive",
         () => true),
      exhaustedChats: new Set<string>(),
      db,
      notify: vi.fn(),
    };
    wireInteractiveQueue(engines, deps);

    try {
      setUserCliPreference(db, { surfaceIdentity: "telegram:interactive", chatKey: "100" }, "grok");
      db.enqueueMsg(SURFACE, "100", {
        prompt: "recovered work",
        chatId: 100,
        chatType: "private",
        userId: 42,
      });

      await engines.codex.recoverPendingQueues();

      expect(recoveryRun).not.toHaveBeenCalled();
      expect(preferredRun).toHaveBeenCalledTimes(1);
      expect(db.pendingMsgCount(SURFACE, "100")).toBe(0);

      await dispatchInteractiveWithFallback(update(2, "new live work"), "100", deps);

      expect(preferredRun).toHaveBeenCalledTimes(2);
      expect(db.pendingMsgCount(SURFACE, "100")).toBe(0);
    } finally {
      db.close();
    }
  });

  it("preserves augment progress when a live message arrives during cross-engine recovered execution", async () => {
    const db = openDb(":memory:");
    const client = makeMockClient();
    const recoveryRun = vi.fn().mockRejectedValue(new Error("default recovery engine must not execute the claimed turn"));
    let markStarted!: () => void;
    let finishFirst!: (value: string) => void;
    const firstStarted = new Promise<void>((resolve) => { markStarted = resolve; });
    const firstResult = new Promise<string>((resolve) => { finishFirst = resolve; });
    const preferredRun = vi.fn()
      .mockImplementationOnce(async () => {
        markStarted();
        return firstResult;
      })
      .mockResolvedValueOnce(claudeResult("combined successor", "session-successor"));
    const engines = {
      codex: makeEngine("codex", db, client, recoveryRun),
      grok: makeEngine("grok", db, client, preferredRun),
    };
    const deps = {
      engines,
      fallbackChain: new ProviderFallbackChain(["codex", "grok"], db, "telegram:interactive",
         () => true),
      exhaustedChats: new Set<string>(),
      db,
      notify: vi.fn(),
    };
    wireInteractiveQueue(engines, deps);

    try {
      setUserCliPreference(db, { surfaceIdentity: "telegram:interactive", chatKey: "100" }, "grok");
      db.enqueueMsg(SURFACE, "100", {
        prompt: "recovered work",
        chatId: 100,
        chatType: "private",
        userId: 42,
      });

      const recovery = engines.codex.recoverPendingQueues();
      await firstStarted;

      const live = dispatchInteractiveWithFallback(update(3, "augment this work"), "100", deps);
      const executionLane = JSON.stringify([SURFACE, "100"]);
      await waitFor(() => isAbortRequested(executionLane));
      finishFirst(claudeResult("superseded recovered result", "session-first"));

      await Promise.all([recovery, live]);

      expect(preferredRun).toHaveBeenCalledTimes(2);
      const providerPrompts = preferredRun.mock.calls.map(([, args]) => {
        const argv = args as string[];
        return argv[1] ?? "";
      });
      expect(providerPrompts).toHaveLength(2);
      expect(providerPrompts[0]).toContain("recovered work");
      expect(providerPrompts[1]).toContain("recovered work\n\naugment this work");
      expect(db.pendingMsgCount(SURFACE, "100")).toBe(0);
    } finally {
      db.close();
    }
  });
});
