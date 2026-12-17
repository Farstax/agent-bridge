import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import {
  beginExecutionLifecycle,
  completeExecutionLifecycle,
  isAbortRequested,
} from "../src/cli.js";
import { lookupProviderSession } from "../src/providers/sessionRuntime.js";
import { markHandoffRequired, isHandoffRequired } from "../src/handoffState.js";
import { type as eventType } from "../src/events/types.js";
import { setLaneBusyMessageMode } from "../src/busyMessageMode.js";
import { BridgeEngine } from "../src/engine.js";
import { SAFE_SURFACE_CAPABILITIES } from "../src/platform.js";
import { openDb } from "../src/db.js";
import {
  BridgeOutwardAcpPromptExecutor,
  OUTWARD_ACP_SURFACE,
} from "../src/acpServer/execution.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";

describe("outward ACP cancellation ownership", () => {
  it("retains durable Augment admission and cancellation when containment rejects before unwinding", async () => {
    const root = mkdtempSync(join(tmpdir(), "outward-augment-race-"));
    const db = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    const session = new OutwardAcpSessionRepository(db.raw).create({ sessionId: "augment", conversationId: "acp:augment", cwd: root });
    setLaneBusyMessageMode(db, OUTWARD_ACP_SURFACE, session.conversationId, "augment", "queue");
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const containment = vi.fn().mockRejectedValue(new Error("containment failed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const executor = new BridgeOutwardAcpPromptExecutor({
      db, providerChain: ["codex"], runId: () => "superseded",
      createEngine: () => ({
        async executeSurfaceNeutralTurn() {
          entered();
          await gate;
          throw new Error("execution lane ownership lost");
        },
        resumeAmendedObjective: containment,
        recoverPendingQueue: async () => false,
      }),
    });
    const submit = (prompt: string, requestId: string) => executor.execute({
      session, prompt, requestId, busyMessages: true, signal: new AbortController().signal, onUpdate: () => undefined,
    });
    const first = submit("original objective", "first");
    try {
      await ready;
      const receipt = await submit("additional instruction", "amendment");
      const metadata = receipt._meta?.["agent-bridge"];
      expect(metadata).toMatchObject({ outcome: "queued", mode: "augment", requestId: "amendment", queueId: expect.any(Number) });
      expect(containment).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("augment cancellation containment failed"), expect.any(Error));
      const [row] = db.dequeueMsgs(OUTWARD_ACP_SURFACE, session.conversationId);
      expect(row.prompt).toBe("additional instruction");
      expect(db.getAugmentContext(row.id)).toEqual({ activePrompt: "original objective" });
      release();
      await expect(first).resolves.toMatchObject({ stopReason: "cancelled" });
      expect(db.getRun("superseded")?.status).toBe("cancelled");
      expect(db.getRecentConvTurns(session.conversationId, 20, undefined, OUTWARD_ACP_SURFACE))
        .toEqual([expect.objectContaining({ role: "user", text: "original objective" })]);
      await expect(executor.cancel(session)).resolves.toBe("confirmed");
      expect(db.raw.prepare("SELECT key FROM settings WHERE key GLOB 'augment-fallback:v1:*'").all()).toEqual([]);
    } finally {
      release();
      await first.catch(() => undefined);
      await executor.shutdown();
      warn.mockRestore();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not publish a late successful provider response after Stop wins", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-late-success-"));
    const db = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    try {
      const session = new OutwardAcpSessionRepository(db.raw).create({ sessionId: "late-success", conversationId: "acp:late-success", cwd: root });
      markHandoffRequired(db, OUTWARD_ACP_SURFACE, session.conversationId, "codex", "manual_switch");
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => { entered = resolve; });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const updates: unknown[] = [];
      const executor = new BridgeOutwardAcpPromptExecutor({
        db, providerChain: ["codex"] as const, runId: () => "late-success-run",
        createEngine: () => ({ executeSurfaceNeutralTurn: async () => {
          entered();
          await gate;
          return { text: "late response", sessionId: "late-session", nativeSessionMode: "fresh" as const, stopReason: "end_turn" as const };
        } }),
      });
      const execution = executor.execute({ session, prompt: "work", signal: new AbortController().signal, onUpdate: (update) => { updates.push(update); } });
      await ready;
      const cancellation = executor.cancel(session);
      release();
      const [result] = await Promise.all([execution, cancellation]);
      expect(result.stopReason).toBe("cancelled");
      expect(db.getRun("late-success-run").status).toBe("cancelled");
      expect(isHandoffRequired(db, OUTWARD_ACP_SURFACE, session.conversationId, "codex")).toBe(true);
      expect(lookupProviderSession(db, { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId }, "codex")).toBeNull();
      expect(db.getRecentConvTurns(session.conversationId, 20, undefined, OUTWARD_ACP_SURFACE).filter((turn) => turn.role === "assistant")).toEqual([]);
      expect(JSON.stringify(updates)).not.toContain("late response");
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("settles a provider result before update delivery and ignores a later Stop", async () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-cancel-update-"));
    const db = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    const session = new OutwardAcpSessionRepository(db.raw).create({ sessionId: "update-ws", conversationId: "acp:update-ws", cwd: root });
    let entered!: () => void; const ready = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const executor = new BridgeOutwardAcpPromptExecutor({ db, providerChain: ["codex"], runId: () => "update-run",
      createEngine: () => ({ executeSurfaceNeutralTurn: async (input) => {
        input.collect(eventType.runStarted({ runId: input.runId, bot: "codex", chatId: String(input.chatId),
          chatKey: input.chatKey, command: "fake", cwd: root, model: null }));
        input.onInterimCommentary?.("progress", "1");
        return { text: "late", sessionId: "late-session", nativeSessionMode: "fresh" as const, stopReason: "end_turn" as const };
      } }) });
    try {
      const execution = executor.execute({ session, prompt: "work", interimCommentary: true, signal: new AbortController().signal,
        onUpdate: async () => { entered(); await gate; } });
      await ready;
      await vi.waitFor(() => expect(db.getRun("update-run")?.status).toBe("done"));
      const cancellation = executor.cancel(session);
      release();
      const [response] = await Promise.all([execution, cancellation]);
      expect(response.stopReason).toBe("end_turn");
      expect(db.getRun("update-run").status).toBe("done");
      expect(lookupProviderSession(db, { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId }, "codex")).toBe("late-session");
    } finally { release(); await executor.shutdown(); db.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it("honours a different process Stop committed immediately before terminal settlement", async () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-cross-stop-"));
    const path = join(root, "bridge.sqlite");
    const db = openDb(path, { databaseRole: "interactive" });
    const other = openDb(path, { databaseRole: "interactive" });
    const session = new OutwardAcpSessionRepository(db.raw).create({ sessionId: "cross-ws", conversationId: "acp:cross-ws", cwd: root });
    let providerReturned = false; let injected = false;
    const original = db.runWithLockFence.bind(db);
    vi.spyOn(db, "runWithLockFence").mockImplementation((lane, operation) => {
      if (providerReturned && !injected) {
        injected = true;
        other.setSetting(`outward-stop-fence:${session.conversationId}`, new Date().toISOString());
      }
      return original(lane, operation);
    });
    const executor = new BridgeOutwardAcpPromptExecutor({ db, providerChain: ["codex"], runId: () => "cross-run",
      createEngine: () => ({ executeSurfaceNeutralTurn: async () => {
        providerReturned = true;
        return { text: "late", sessionId: "late-session", nativeSessionMode: "fresh" as const, stopReason: "end_turn" as const };
      } }) });
    try {
      const response = await executor.execute({ session, prompt: "work", signal: new AbortController().signal, onUpdate: () => undefined });
      expect(injected).toBe(true);
      expect(response.stopReason).toBe("cancelled");
      expect(db.getRun("cross-run").status).toBe("cancelled");
      expect(lookupProviderSession(db, { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId }, "codex")).toBeNull();
    } finally { await executor.shutdown(); other.close(); db.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it.each([false, true])("keeps cancellation asserted before lifecycle registration (existing augment: %s)", async (augment) => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-cancel-race-"));
    const db = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    try {
      const session = new OutwardAcpSessionRepository(db.raw).create({
        sessionId: "outward-race",
        conversationId: "acp:cancel-race",
        cwd: root,
      });

      let enteredEngine!: () => void;
      const engineEntered = new Promise<void>((resolve) => { enteredEngine = resolve; });
      let releaseLifecycle!: () => void;
      const lifecycleGate = new Promise<void>((resolve) => { releaseLifecycle = resolve; });
      let enteredAugment!: () => void;
      const augmentStarted = new Promise<void>((resolve) => { enteredAugment = resolve; });
      let observedAbort = false;
      const engine = new BridgeEngine({
        kind: "codex", surfaceIdentity: OUTWARD_ACP_SURFACE,
        botConfig: { command: "codex", modelPreference: [] }, allowedUserIds: new Set(),
        executionMode: "safe", pollIntervalMs: 1000, workingDir: root,
      }, db, { capabilities: SAFE_SURFACE_CAPABILITIES } as any);
      if (augment) setLaneBusyMessageMode(db, OUTWARD_ACP_SURFACE, session.conversationId, "augment", "queue");

      const executor = new BridgeOutwardAcpPromptExecutor({
        db,
        providerChain: ["codex"] as const,
        runId: () => "run-cancel-race",
        remoteStopWaitMs: 2_000,
        createEngine: () => ({
          resumeAmendedObjective: (...args) => {
            const pending = engine.resumeAmendedObjective(...args);
            enteredAugment();
            return pending;
          },
          recoverPendingQueue: async () => false,
          executeSurfaceNeutralTurn: async (input) => {
            enteredEngine();
            await lifecycleGate;

            const lane = JSON.stringify([OUTWARD_ACP_SURFACE, input.chatKey]);
            const lifecycleToken = beginExecutionLifecycle(lane, input.laneHandle);
            try {
              const deadline = Date.now() + 500;
              while (!isAbortRequested(lane) && Date.now() < deadline) {
                await delay(1);
              }
              observedAbort = isAbortRequested(lane);
              return {
                text: "cancelled work must not escape",
                sessionId: null,
                stopReason: "cancelled" as const,
              };
            } finally {
              completeExecutionLifecycle(lane, lifecycleToken);
            }
          },
        }),
      });

      const execution = executor.execute({
        session,
        prompt: "cancel during lifecycle handoff",
        signal: new AbortController().signal,
        onUpdate: () => undefined,
      });
      await engineEntered;

      const amendment = augment ? executor.execute({
        session, prompt: "amend before registration", requestId: "amendment", busyMessages: true,
        signal: new AbortController().signal, onUpdate: () => undefined,
      }) : Promise.resolve();
      if (augment) await augmentStarted;
      const cancellation = executor.cancel(session);
      releaseLifecycle();

      const [response, confirmation] = await Promise.all([execution, cancellation, amendment]);
      expect(observedAbort).toBe(true);
      expect(confirmation).toBe("confirmed");
      expect(response.stopReason).toBe("cancelled");
      expect(db.getRun("run-cancel-race")?.status).toBe("cancelled");
      expect(db.pendingMsgCount(OUTWARD_ACP_SURFACE, session.conversationId)).toBe(0);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("records shutdown cancellation without attributing it to the user", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-shutdown-reason-"));
    const db = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    try {
      const session = new OutwardAcpSessionRepository(db.raw).create({
        sessionId: "outward-shutdown", conversationId: "acp:shutdown", cwd: root,
      });
      let entered!: () => void;
      const enteredEngine = new Promise<void>((resolve) => { entered = resolve; });
      let resume!: () => void;
      const settled = new Promise<void>((resolve) => { resume = resolve; });
      const executor = new BridgeOutwardAcpPromptExecutor({
        db,
        providerChain: ["codex"] as const,
        runId: () => "run-shutdown",
        createEngine: () => ({
          executeSurfaceNeutralTurn: async () => {
            entered();
            await settled;
            return { text: "", sessionId: null, stopReason: "cancelled" as const };
          },
        }),
      });
      const running = executor.execute({
        session, prompt: "work", signal: new AbortController().signal, onUpdate: () => undefined,
      });
      await enteredEngine;
      const shutdown = executor.shutdown();
      resume();
      const [result] = await Promise.all([running, shutdown]);
      expect(result.stopReason).toBe("cancelled");
      expect(db.getRun("run-shutdown")).toMatchObject({ status: "cancelled", error: "shutdown" });
      expect(executor.status(session).lastRun).toMatchObject({ interrupted: true, error: "Run interrupted by service shutdown." });
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
