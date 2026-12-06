import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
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
  it("does not replay an admitted queued prompt after its process dies and the Run is reconciled", async () => {
    const root = mkdtempSync(join(tmpdir(), "queue-owner-death-"));
    const dbPath = join(root, "bridge.sqlite");
    let db: ReturnType<typeof openDb> | undefined;
    try {
      // A real process exits at provider entry, bypassing all engine finally
      // blocks. The new owner sees only durable SQLite evidence.
      const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
        import { openDb } from "./src/db.ts";
        import { BridgeEngine } from "./src/engine.ts";
        import { TELEGRAM_SURFACE_CAPABILITIES } from "./src/platform.ts";
        import { acpEngineExec } from "./test/support/acpEngineExec.ts";
        const db = openDb(process.argv[1]);
        const send = async () => ({ ok: true, result: { message_id: 1 } });
        const client = { capabilities: TELEGRAM_SURFACE_CAPABILITIES, sendMessage: send,
          sendChatAction: send, editMessageText: send, sendPhoto: send, sendDocument: send };
        const engine = new BridgeEngine({
          kind: "codex", surfaceIdentity: "telegram:interactive",
          botConfig: { command: "codex", modelPreference: ["test-model"] },
          allowedUserIds: new Set(["42"]), executionMode: "safe",
          busyMessageMode: "augment", pollIntervalMs: 1000, workingDir: process.cwd(),
        }, db, client, acpEngineExec(async () => process.exit(73)));
        db.enqueueMsg("telegram:interactive", "100", {
          prompt: "interrupted objective", chatId: 100, chatType: "private", userId: 42,
        });
        await engine.recoverPendingQueue("100");
      `, dbPath], { cwd: process.cwd(), encoding: "utf8", timeout: 15_000 });
      expect(child.status, child.stderr).toBe(73);
      db = openDb(dbPath);
      const [interrupted] = db.listRunningRuns(SURFACE);
      expect(interrupted).toBeDefined();
      expect(db.pendingMsgCount(SURFACE, "100")).toBe(1);
      // The child has exited and was the only writer. Exercise the existing
      // controlled recovery boundary before starting the replacement owner.
      const recovered = db.reconcileControlledRollout({ reason: "interrupted test owner" });
      expect(recovered.reconciledRunIds).toContain(interrupted.run_id);
      const client = makeMockClient();
      const run = vi.fn().mockResolvedValue(claudeResult("new work", "new-session"));
      const engine = makeEngine("codex", db, client, run);
      await engine.recoverPendingQueue("100");
      expect(run).not.toHaveBeenCalled();
      expect(db.pendingMsgCount(SURFACE, "100")).toBe(0);
      expect(db.getRun(interrupted.run_id)?.status).toBe("failed");
      db.enqueueMsg(SURFACE, "100", { prompt: "new objective", chatId: 100, chatType: "private", userId: 42 });
      await engine.recoverPendingQueue("100");
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0][1][1]).toContain("new objective");
      expect(run.mock.calls[0][1][1]).not.toContain("interrupted objective");
    } finally {
      db?.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 25_000);

  it("recovers a dead lane owner without waiting for its detached provider descendant", async () => {
    const db = openDb(":memory:", {
      lockLeaseMs: 300,
      ownerProcess: "00000000-0000-4000-8000-000000000000/1/1",
    });
    const run = vi.fn().mockResolvedValue(claudeResult("new work", "new-session"));
    const engine = makeEngine("codex", db, makeMockClient(), run);
    // Model an exited lane owner with an observable provider descendant. The
    // accepted limitation is that the descendant does not retain the lane.
    const provider = spawn("sleep", ["30"], { env: { AGENT_BRIDGE_RUN_ID: "interrupted" }, stdio: "ignore" });
    try {
      const chatKey = "100";
      const id = db.enqueueMsg(SURFACE, chatKey, { prompt: "interrupted objective", chatId: 100, chatType: "private" });
      const handle = db.acquireLock(SURFACE, chatKey)!;
      db.claimPendingMsgs(handle);
      db.runInTransaction(() => {
        db.insertRun("interrupted", { surfaceIdentity: SURFACE, chatKey }, "codex");
        db.linkPendingMsgsToRun(handle, [id], "interrupted");
        db.releasePendingClaim(handle, id);
        db.unlock(handle);
      });
      db.enqueueMsg(SURFACE, chatKey, { prompt: "new objective", chatId: 100, chatType: "private" });
      await engine.recoverPendingQueue(chatKey);
      expect(run).toHaveBeenCalledTimes(1);
      expect(db.pendingMsgCount(SURFACE, chatKey)).toBe(0);
      expect(db.getRun("interrupted")).toMatchObject({ status: "failed" });
      expect(provider.exitCode).toBeNull();
      expect(provider.signalCode).toBeNull();
      provider.kill("SIGKILL");
      await vi.waitFor(() => expect(provider.exitCode ?? provider.signalCode).not.toBeNull());
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0][1][1]).toContain("new objective");
      expect(run.mock.calls[0][1][1]).not.toContain("interrupted objective");
    } finally {
      provider.kill("SIGKILL");
      db.close();
    }
  });

  it("retains accepted work when Run admission rolls back and retries without losing the request", async () => {
    const root = mkdtempSync(join(tmpdir(), "queue-admission-"));
    const db = openDb(join(root, "bridge.sqlite"));
    const client = makeMockClient();
    const run = vi.fn().mockResolvedValue(claudeResult("recovered", "session-recovered"));
    const engine = makeEngine("codex", db, client, run);
    db.raw.exec(`CREATE TEMP TRIGGER fail_admitted_link BEFORE UPDATE OF admitted_run_id ON pending_messages
      BEGIN SELECT RAISE(ABORT, 'injected admission rollback'); END`);
    try {
      db.enqueueMsg(SURFACE, "100", { prompt: "accepted work", chatId: 100, chatType: "private", userId: 42 });
      await engine.recoverPendingQueue("100");
      expect(run).not.toHaveBeenCalled();
      expect(db.pendingMsgCount(SURFACE, "100")).toBe(1);
      expect(db.raw.prepare("SELECT run_id FROM bridge_runs").all()).toEqual([]);
      db.raw.exec("DROP TRIGGER fail_admitted_link");
      await engine.recoverPendingQueue("100");
      expect(run).toHaveBeenCalledTimes(1);
      expect(db.pendingMsgCount(SURFACE, "100")).toBe(0);
    } finally {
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
      .mockResolvedValueOnce(claudeResult("queued successor", "session-successor"));
    const engines = {
      codex: makeEngine("codex", db, client, recoveryRun),
      grok: makeEngine("grok", db, client, preferredRun),
    };
    const deps = {
      engines,
      fallbackChain: new ProviderFallbackChain(["codex", "grok"], db, "telegram:interactive",
         () => true),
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
      finishFirst(claudeResult("completed recovered result", "session-first"));

      await Promise.all([recovery, live]);

      expect(preferredRun).toHaveBeenCalledTimes(2);
      const providerPrompts = preferredRun.mock.calls.map(([, args]) => {
        const argv = args as string[];
        return argv[1] ?? "";
      });
      expect(providerPrompts).toHaveLength(2);
      expect(providerPrompts[0]).toContain("recovered work");
      expect(providerPrompts[1]).toContain("augment this work");
      expect(providerPrompts[1]).toContain("recovered work");
      expect(providerPrompts[1]).toContain("inspect");
      expect(db.raw.prepare("SELECT status FROM bridge_runs ORDER BY started_at").all()).toEqual([{ status: "cancelled" }, { status: "done" }]);
      expect(db.pendingMsgCount(SURFACE, "100")).toBe(0);
    } finally {
      db.close();
    }
  });
});
