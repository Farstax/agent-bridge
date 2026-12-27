import { describe, expect, it, vi } from "vitest";
import { RolloutAdmissionError } from "../src/rolloutAdmissionGate.js";
import { BTW_PENDING_OCCURRENCE_KEY, openDb } from "../src/db.js";
import { BridgeEngine } from "../src/engine.js";
import { TELEGRAM_SURFACE_CAPABILITIES } from "../src/platform.js";
import type { BotKind } from "../src/types.js";
import type { ProviderInvocationRequest } from "../src/providers/types.js";
import { codexAcpPolicy } from "../src/providers/codexAcpPolicy.js";
import { applyModelSelection } from "../src/bridge.js";
import { storeEffortPreference } from "../src/effort.js";

describe("isolated read-only /btw invocation (#1159)", () => {
  it.each(["codex", "cursor", "claude"] as const)("uses fresh safe ACP read-only intent for %s without mutating the main conversation", async (kind) => {
    const db = openDb(":memory:");
    const invocation = vi.fn(async (..._args: any[]) => ({ text: "read answer", sessionId: "side-session", stopReason: "end_turn" }));
    const client = { capabilities: TELEGRAM_SURFACE_CAPABILITIES } as any;
    const engine = new BridgeEngine({
      surfaceIdentity: "test:btw",
      kind,
      botConfig: { command: kind, modelPreference: [] },
      allowedUserIds: new Set(["42"]),
      executionMode: "trusted",
      pollIntervalMs: 1000,
      workingDir: process.cwd(),
    }, db, client, { runProviderInvocation: invocation } as any);
    db.addConvTurn("chat1", "user", "main conversation", kind, { surfaceIdentity: "test:btw" });
    try {
      expect(await engine.executeSurfaceNeutralBtw("inspect sources", "chat1")).toBe("read answer");
      expect(invocation).toHaveBeenCalledOnce();
      const [provider, built, cwd, options, request, identities] = invocation.mock.calls[0]!;
      expect(provider).toBe(kind);
      expect(built).toMatchObject({ transport: "acp-stdio", nativeSessionMode: "fresh" });
      expect(cwd).toBe(process.cwd());
      expect(options).toMatchObject({ bypassWorkspaceLock: true });
      expect(request).toMatchObject({
        sessionId: null,
        executionMode: "safe",
        toolMode: "default",
        readOnlySideQuestion: true,
        attachments: [],
        outputDir: null,
      });
      expect(request.prompt).toContain("This is a fresh, read-only side question.");
      expect(request.prompt).not.toContain("Agent Bridge execution contract:");
      expect(identities).toMatchObject({ conversationId: "chat1:btw" });
      expect(db.getRecentConvTurns("chat1", 10, undefined, "test:btw").map((turn) => turn.text)).toEqual(["main conversation"]);
      expect(db.getSession({ surfaceIdentity: "test:btw", chatKey: "chat1" }, kind)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("uses the same Workstream defaults and overrides for a side question as an ordinary Run", async () => {
    const db = openDb(":memory:");
    const requests: ProviderInvocationRequest[] = [];
    const engine = new BridgeEngine({
      surfaceIdentity: "acp:outward", kind: "codex",
      botConfig: { command: "codex", modelPreference: [] },
      allowedUserIds: new Set(["42"]), executionMode: "safe",
      pollIntervalMs: 1000, workingDir: process.cwd(),
    }, db, { capabilities: TELEGRAM_SURFACE_CAPABILITIES } as any, {
      runProviderInvocation: async (_k, _i, _cwd, _o, request) => {
        requests.push(request);
        return { text: "answer", sessionId: "side", stopReason: "end_turn" };
      },
    });
    try {
      await engine.executeSurfaceNeutralBtw("inspect", "a");
      const env = { CODEX_MODEL_PREFERENCE: "operator-model", CODEX_EFFORT: "high" };
      expect(codexAcpPolicy.sessionSettings!(requests[0]!, env).config ?? []).toEqual([]);
      const identity = { surfaceIdentity: "acp:outward", chatKey: "a" };
      applyModelSelection(db, "codex", "selected-model", identity);
      storeEffortPreference(db, "codex", "low", identity);
      await engine.executeSurfaceNeutralBtw("inspect", "a");
      expect(codexAcpPolicy.sessionSettings!(requests[1]!, env).config).toEqual([
        expect.objectContaining({ category: "model", explicitValue: "selected-model", preferredValues: [] }),
        expect.objectContaining({ category: "thought_level", explicitValue: "low", preferredValues: [] }),
      ]);
    } finally { db.close(); }
  });

  it.each(["grok", "antigravity"] as BotKind[])("rejects unsupported %s before invoking ACP", async (kind) => {
    const db = openDb(":memory:");
    const invocation = vi.fn();
    const engine = new BridgeEngine({
      surfaceIdentity: "test:btw", kind,
      botConfig: { command: kind, modelPreference: [] },
      allowedUserIds: new Set(["42"]),
      executionMode: "safe",
      pollIntervalMs: 1000,
      workingDir: process.cwd(),
    }, db, { capabilities: TELEGRAM_SURFACE_CAPABILITIES } as any, { runProviderInvocation: invocation } as any);
    try {
      await expect(engine.executeSurfaceNeutralBtw("inspect", "chat1")).rejects.toThrow(/unavailable/);
      expect(invocation).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

it("retains a claimed side question when the deployment admission closes before provider capacity claim", async () => {
    const db = openDb(":memory:");
    const invocation = vi.fn(async () => ({ text: "read answer", sessionId: "side", stopReason: "end_turn" }));
    const sendMessage = vi.fn(async () => ({}));
    const engine = new BridgeEngine({
      surfaceIdentity: "test:btw", kind: "codex",
      botConfig: { command: "codex", modelPreference: [] }, allowedUserIds: new Set(["42"]),
      executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd(),
      maxConcurrentExecutions: 1, executionCapacityDb: db,
    }, db, { capabilities: TELEGRAM_SURFACE_CAPABILITIES, sendMessage } as any, { runProviderInvocation: invocation });
    try {
      const lane = db.acquireLock("test:btw", "42")!;
      const id = db.enqueueMsg("test:btw", "42", { prompt: "inspect", chatId: 42, chatType: "private", scheduledOccurrenceKey: BTW_PENDING_OCCURRENCE_KEY });
      const message = db.claimNextPendingMsg(lane)!;
      db.raw.function("bridge_admit", { directOnly: true }, (_value) => { throw new RolloutAdmissionError(); });
      expect(await engine.executeClaimedMessage({ ...message, laneHandle: lane })).toBe("deferred");
      expect(invocation).not.toHaveBeenCalled();
      expect(sendMessage).not.toHaveBeenCalled();
      expect(db.ownsPendingClaim(lane, id)).toBe(true);
    } finally { db.close(); }
  });

  it("does not admit a surface-neutral side Run after service shutdown", async () => {
    const db = openDb(":memory:");
    const invocation = vi.fn();
    const engine = new BridgeEngine({
      surfaceIdentity: "test:btw", kind: "codex",
      botConfig: { command: "codex", modelPreference: [] },
      allowedUserIds: new Set(["42"]), executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd(),
    }, db, { capabilities: TELEGRAM_SURFACE_CAPABILITIES } as any, { runProviderInvocation: invocation } as any);
    try {
      const supervisor = await import("../src/cliSupervisor.js");
      supervisor.requestServiceShutdown();
      await expect(engine.executeSurfaceNeutralBtw("inspect", "chat1")).rejects.toThrow(/shutdown/);
      expect(invocation).not.toHaveBeenCalled();
    } finally { db.close(); }
  });
});
