import { describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import {
  applyManualCliSwitchHandoff,
  getUserCliPreference,
  setUserCliPreference,
  switchManualCli,
} from "../src/interactiveBot.js";
import { isHandoffRequired } from "../src/handoffState.js";
import { IDLE_UPGRADE_FENCE_KEY, RolloutAdmissionError } from "../src/rolloutAdmissionGate.js";
import { lookupProviderSession, persistProviderSession } from "../src/providers/sessionRuntime.js";
import { clearRunTelemetry, consumePendingRunFallback, finalizeRunTelemetry, notePendingRunFallback } from "../src/runTelemetry.js";

describe("manual CLI switch handoff", () => {
  it.each(["receipt", "legacy marker"])("refuses an explicit switch under %s without clearing session, preference, handoff or fallback provenance", gate => {
    const db = openDb(":memory:");
    const identity = { surfaceIdentity: "telegram:interactive", chatKey: "managed-switch-" + gate };
    const owned = { ...identity, chatKey: "owned-fallback-" + gate };
    const inherited = { fromProvider: "codex" as const, toProvider: "claude" as const, fromModel: null, toModel: null, attempt: 1 };
    const activeChain = { setActiveCli: vi.fn() };
    try {
      persistProviderSession(db, identity, "claude", "target-session");
      db.setSession(identity, "claude", "compat-target-session");
      setUserCliPreference(db, identity, "codex");
      db.insertRun("owned", owned, "codex");
      notePendingRunFallback(identity.chatKey, inherited);
      let closed = true;
      if (gate === "receipt") {
        db.raw.function("bridge_admit", { directOnly: true }, value => {
          expect(db.raw.inTransaction).toBe(true);
          if (closed) throw new RolloutAdmissionError();
          return value;
        });
      } else {
        db.setSetting(IDLE_UPGRADE_FENCE_KEY, "malformed-fence-is-closed");
      }
      expect(() => switchManualCli(db, identity, "claude", activeChain)).toThrow("workspace_rollout_in_progress");
      expect(lookupProviderSession(db, identity, "claude")).toBe("target-session");
      expect(db.getSession(identity, "claude")).toBe("compat-target-session");
      expect(getUserCliPreference(db, identity)).toBe("codex");
      expect(isHandoffRequired(db, identity.surfaceIdentity, identity.chatKey, "claude")).toBe(false);
      expect(activeChain.setActiveCli).not.toHaveBeenCalled();
      consumePendingRunFallback("verify-fallback-" + gate, identity.chatKey, "claude");
      expect(finalizeRunTelemetry("verify-fallback-" + gate, "claude").fallback).toEqual(inherited);

      // An admitted fallback may settle its resulting provider selection while
      // the gate is closed. The management fence must not block this writer.
      db.runInTransaction(() => {
        setUserCliPreference(db, owned, "claude");
        expect(db.updateRunCompleted("owned", "settled", null)).toBe(true);
      });
      expect(getUserCliPreference(db, owned)).toBe("claude");
      expect(db.getRun("owned")?.status).toBe("done");

      closed = false;
      db.raw.prepare("DELETE FROM settings WHERE key = ?").run(IDLE_UPGRADE_FENCE_KEY);
      switchManualCli(db, identity, "claude", activeChain);
      expect(lookupProviderSession(db, identity, "claude")).toBeNull();
      expect(db.getSession(identity, "claude")).toBeNull();
      expect(getUserCliPreference(db, identity)).toBe("claude");
      expect(isHandoffRequired(db, identity.surfaceIdentity, identity.chatKey, "claude")).toBe(true);
      expect(activeChain.setActiveCli).toHaveBeenCalledExactlyOnceWith(identity.chatKey, "claude");
    } finally {
      clearRunTelemetry("verify-fallback-" + gate);
      notePendingRunFallback(identity.chatKey, null);
      db.close();
    }
  });


  it("atomically prepares handoff and persists the new preference", () => {
    const db = openDb(":memory:");
    try {
      db.setSession( { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" }, "claude", "stale-session");
      setUserCliPreference(db, { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" }, "codex");
      applyManualCliSwitchHandoff(db, { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" }, "claude");
      expect(db.getSession( { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" }, "claude")).toBeNull();
      expect(isHandoffRequired(db, "telegram:interactive", "chat:1", "claude")).toBe(true);
      expect(getUserCliPreference(db, { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" } )).toBe("claude");
    } finally { db.close(); }
  });

  it("keeps the old preference if destination session preparation fails", () => {
    const db = openDb(":memory:");
    try {
      db.setSession( { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" }, "claude", "stale-session");
      setUserCliPreference(db, { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" }, "codex");
      vi.spyOn(db, "setSession").mockImplementation(() => { throw new Error("simulated session write failure"); });
      expect(() => applyManualCliSwitchHandoff(db, { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" }, "claude")).toThrow("simulated session write failure");
      expect(db.getSession( { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" }, "claude")).toBe("stale-session");
      expect(isHandoffRequired(db, "telegram:interactive", "chat:1", "claude")).toBe(false);
      expect(getUserCliPreference(db, { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" } )).toBe("codex");
    } finally { db.close(); }
  });

  it("rolls back the cleared session when persisting the handoff marker fails", () => {
    const db = openDb(":memory:");
    try {
      db.setSession( { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" }, "claude", "stale-session");
      setUserCliPreference(db, { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" }, "codex");
      const setSetting = db.setSetting.bind(db);
      vi.spyOn(db, "setSetting").mockImplementation((key, value) => {
        if (key.startsWith("handoff_required:")) throw new Error("simulated handoff marker write failure");
        setSetting(key, value);
      });
      expect(() => applyManualCliSwitchHandoff(db, { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" }, "claude")).toThrow("simulated handoff marker write failure");
      expect(db.getSession( { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" }, "claude")).toBe("stale-session");
      expect(isHandoffRequired(db, "telegram:interactive", "chat:1", "claude")).toBe(false);
      expect(getUserCliPreference(db, { surfaceIdentity: "telegram:interactive", chatKey: "chat:1" } )).toBe("codex");
    } finally { db.close(); }
  });
});
