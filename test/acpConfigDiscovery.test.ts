import { afterEach, describe, expect, it } from "vitest";
import { runAcpSessionSetup } from "../src/acp/index.js";
import {
  ACP_CONFIG_SNAPSHOT_MAX_AGE_MS,
  ACP_CONFIG_SNAPSHOT_REFRESH_MS,
  acpConfigSnapshotSettingKey,
  clearAcpSessionConfigSnapshot,
  getAcpSessionConfigOption,
  persistAcpSessionConfigSnapshot,
  readPersistedAcpSessionConfigSnapshot,
  replaceAcpSessionConfigSnapshot,
  type AcpSessionConfigOptionSnapshot,
} from "../src/acp/sessionConfig.js";
import { openDb } from "../src/db.js";
import { resolveExecutionMode } from "../src/config.js";
import {
  clearAcpConfigRefreshBackoffForTests,
  pendingAcpConfigBackgroundRefreshForTests,
  prepareInteractiveAcpConfigControl,
} from "../src/interactiveAcpConfig.js";
import { lookupProviderSession, persistProviderSession } from "../src/providers/sessionRuntime.js";
import { createFakeAcpAgent } from "./support/fakeAcpAgent.js";

const modelOptions: readonly AcpSessionConfigOptionSnapshot[] = [{
  id: "model",
  category: "model",
  type: "select",
  currentValue: "provider-default",
  options: [{ value: "provider-default", name: "Provider default" }],
}];

const effortOptions: readonly AcpSessionConfigOptionSnapshot[] = [{
  id: "effort",
  category: "thought_level",
  type: "select",
  currentValue: "medium",
  options: [{ value: "medium", name: "Medium" }],
}];

afterEach(() => {
  clearAcpSessionConfigSnapshot("codex");
  clearAcpConfigRefreshBackoffForTests();
});

describe("ACP config discovery", () => {
  it("negotiates session configuration without dispatching a prompt", async () => {
    const result = await runAcpSessionSetup({
      peer: createFakeAcpAgent({ loadSession: true, close: true }),
      cwd: process.cwd(),
      conversationId: "config-control:codex:chat-1",
      runId: "config-control-run-1",
      existingAcpSessionId: null,
      executionMode: "safe",
    });

    expect(result.sessionMode).toBe("fresh");
    expect(result.acpSessionId).toMatch(/^acp-/);
    expect(result.liveText).toBe("");
    expect(result.events).toEqual([]);
    expect(result.updates).toEqual([]);
    expect(result.configOptions.some((option) => option.id === "effort")).toBe(true);
    expect(result.usage).toBeUndefined();
  });

  it("does not turn a config-only fresh session into the conversation session", async () => {
    const db = openDb(":memory:");
    try {
      await prepareInteractiveAcpConfigControl({
        kind: "codex",
        commandText: "/models",
        surfaceIdentity: "telegram:interactive",
        chatKey: "chat-fresh",
        db,
        executionMode: "safe",
        discover: async (input) => {
          expect(input.existingAcpSessionId).toBeNull();
          replaceAcpSessionConfigSnapshot("codex", modelOptions, []);
          return { sessionId: "config-only-session", configOptions: modelOptions };
        },
      });

      expect(lookupProviderSession(db, { surfaceIdentity: "telegram:interactive", chatKey: "chat-fresh" }, "codex")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("reuses provider execution mode and authorised Workstream cwd for outward config discovery", async () => {
    const db = openDb(":memory:");
    try {
      const executionMode = resolveExecutionMode("codex", {
        BRIDGE_EXECUTION_MODE: "safe",
        CODEX_EXECUTION_MODE: "trusted",
      });
      expect(executionMode).toBe("trusted");
      const received: Array<{ cwd: string; executionMode: string; conversationId: string; existingAcpSessionId: string | null }> = [];
      await prepareInteractiveAcpConfigControl({
        kind: "codex",
        commandText: "/models",
        surfaceIdentity: "acp:outward",
        chatKey: "acp:workstream-1",
        db,
        cwd: "/apps/workstream-1",
        executionMode,
        discover: async (input) => {
          received.push(input);
          replaceAcpSessionConfigSnapshot("codex", modelOptions, []);
          return { sessionId: "transient-catalogue-only", configOptions: modelOptions };
        },
      });

      expect(received).toEqual([expect.objectContaining({
        cwd: "/apps/workstream-1",
        executionMode: "trusted",
        conversationId: "acp:workstream-1",
        existingAcpSessionId: null,
      })]);
      expect(lookupProviderSession(db, { surfaceIdentity: "acp:outward", chatKey: "acp:workstream-1" }, "codex")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("falls back to a transient fresh probe when resume does not advertise the requested category", async () => {
    const db = openDb(":memory:");
    try {
      persistProviderSession(db, { surfaceIdentity: "telegram:interactive", chatKey: "chat-resume" }, "codex", "conversation-session");
      const attempts: Array<string | null> = [];

      await prepareInteractiveAcpConfigControl({
        kind: "codex",
        commandText: "/models",
        surfaceIdentity: "telegram:interactive",
        chatKey: "chat-resume",
        db,
        executionMode: "safe",
        discover: async (input) => {
          attempts.push(input.existingAcpSessionId);
          if (input.existingAcpSessionId) {
            replaceAcpSessionConfigSnapshot("codex", effortOptions, []);
            return { sessionId: input.existingAcpSessionId, configOptions: effortOptions };
          }
          replaceAcpSessionConfigSnapshot("codex", modelOptions, []);
          return { sessionId: "transient-config-session", configOptions: modelOptions };
        },
      });

      expect(attempts).toEqual(["conversation-session", null]);
      expect(lookupProviderSession(db, { surfaceIdentity: "telegram:interactive", chatKey: "chat-resume" }, "codex")).toBe("conversation-session");
    } finally {
      db.close();
    }
  });

  it("persists discovered snapshots in SQLite and hydrates cold processes without spawning discovery", async () => {
    const db = openDb(":memory:");
    try {
      let discoverCalls = 0;
      await prepareInteractiveAcpConfigControl({
        kind: "codex",
        commandText: "/models",
        surfaceIdentity: "acp:outward",
        chatKey: "acp:ws-1",
        db,
        executionMode: "safe",
        discover: async () => {
          discoverCalls += 1;
          replaceAcpSessionConfigSnapshot("codex", modelOptions, []);
          return { sessionId: "config-1", configOptions: modelOptions };
        },
      });
      expect(discoverCalls).toBe(1);

      // Simulate a cold control process restart (in-memory cache cleared, SQLite intact).
      clearAcpSessionConfigSnapshot("codex");
      await prepareInteractiveAcpConfigControl({
        kind: "codex",
        commandText: "/models",
        surfaceIdentity: "acp:outward",
        chatKey: "acp:ws-1",
        db,
        executionMode: "safe",
        discover: async () => {
          discoverCalls += 1;
          throw new Error("should not spawn live discovery when persisted snapshot is fresh");
        },
      });
      expect(discoverCalls).toBe(1);
      expect(getAcpSessionConfigOption("codex", "model")?.options?.map((o) => o.value)).toEqual(["provider-default"]);
    } finally {
      db.close();
    }
  });

  it("hydrates stale persisted snapshots immediately and coalesces a background refresh", async () => {
    const db = openDb(":memory:");
    try {
      const staleSavedAt = Date.now() - ACP_CONFIG_SNAPSHOT_REFRESH_MS - 1_000;
      persistAcpSessionConfigSnapshot(db, "codex", modelOptions, staleSavedAt);
      const updatedOptions: readonly AcpSessionConfigOptionSnapshot[] = [{
        id: "model",
        category: "model",
        type: "select",
        currentValue: "refreshed-model",
        options: [{ value: "refreshed-model", name: "Refreshed Model" }],
      }];
      let releaseRefresh!: () => void;
      const gate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
      let discoverCalls = 0;
      const discover = async () => {
        discoverCalls += 1;
        await gate;
        replaceAcpSessionConfigSnapshot("codex", updatedOptions, []);
        return { sessionId: "bg-1", configOptions: updatedOptions };
      };

      await prepareInteractiveAcpConfigControl({
        kind: "codex",
        commandText: "/models",
        surfaceIdentity: "acp:outward",
        chatKey: "acp:ws-stale",
        db,
        executionMode: "safe",
        discover,
      });
      // Returned immediately with the persisted snapshot while refresh is in flight.
      expect(getAcpSessionConfigOption("codex", "model")?.options?.map((o) => o.value)).toEqual(["provider-default"]);

      // A second request coalesces onto the same in-flight background refresh.
      await prepareInteractiveAcpConfigControl({
        kind: "codex",
        commandText: "/models",
        surfaceIdentity: "acp:outward",
        chatKey: "acp:ws-stale",
        db,
        executionMode: "safe",
        discover,
      });
      expect(discoverCalls).toBe(1);

      releaseRefresh();
      await pendingAcpConfigBackgroundRefreshForTests("codex");
      expect(getAcpSessionConfigOption("codex", "model")?.options?.map((o) => o.value)).toEqual(["refreshed-model"]);
    } finally {
      db.close();
    }
  });

  it("preserves the last-known snapshot and backs off when a background refresh fails or returns empty options", async () => {
    const db = openDb(":memory:");
    try {
      const staleSavedAt = Date.now() - ACP_CONFIG_SNAPSHOT_REFRESH_MS - 1_000;
      persistAcpSessionConfigSnapshot(db, "codex", modelOptions, staleSavedAt);
      // Persisted snapshot strips per-session currentValue so runtime selections never leak across chats.
      expect(readPersistedAcpSessionConfigSnapshot(db, "codex")?.options[0].currentValue).toBeUndefined();

      let discoverCalls = 0;
      // Simulate discover overwriting in-memory snapshot with empty options (like discoverAcpProviderConfig does).
      await prepareInteractiveAcpConfigControl({
        kind: "codex",
        commandText: "/models",
        surfaceIdentity: "acp:outward",
        chatKey: "acp:ws-empty-bg",
        db,
        executionMode: "safe",
        discover: async () => {
          discoverCalls += 1;
          replaceAcpSessionConfigSnapshot("codex", [], []);
          return { sessionId: "empty-bg", configOptions: [] };
        },
      });
      await pendingAcpConfigBackgroundRefreshForTests("codex");
      expect(discoverCalls).toBe(1);
      // Good snapshot was restored instead of leaving an empty catalogue.
      expect(getAcpSessionConfigOption("codex", "model")?.options?.map((o) => o.value)).toEqual(["provider-default"]);

      // Backoff prevents immediate retry storm on the next call.
      await prepareInteractiveAcpConfigControl({
        kind: "codex",
        commandText: "/models",
        surfaceIdentity: "acp:outward",
        chatKey: "acp:ws-empty-bg",
        db,
        executionMode: "safe",
        discover: async () => {
          discoverCalls += 1;
          throw new Error("should be skipped during failure backoff");
        },
      });
      expect(discoverCalls).toBe(1);

      // Once backoff clears, a throwing refresh still restores the previous snapshot cleanly.
      clearAcpConfigRefreshBackoffForTests("codex");
      await prepareInteractiveAcpConfigControl({
        kind: "codex",
        commandText: "/models",
        surfaceIdentity: "acp:outward",
        chatKey: "acp:ws-empty-bg",
        db,
        executionMode: "safe",
        discover: async () => {
          discoverCalls += 1;
          replaceAcpSessionConfigSnapshot("codex", effortOptions, []);
          throw new Error("transient failure");
        },
      });
      await pendingAcpConfigBackgroundRefreshForTests("codex");
      expect(discoverCalls).toBe(2);
      expect(getAcpSessionConfigOption("codex", "model")?.options?.map((o) => o.value)).toEqual(["provider-default"]);
    } finally {
      db.close();
    }
  });

  it("ignores persisted snapshots older than max age or with future timestamps", async () => {
    const db = openDb(":memory:");
    try {
      persistAcpSessionConfigSnapshot(db, "codex", modelOptions, Date.now() - ACP_CONFIG_SNAPSHOT_MAX_AGE_MS - 1_000);
      expect(readPersistedAcpSessionConfigSnapshot(db, "codex")).toBeNull();
      persistAcpSessionConfigSnapshot(db, "codex", modelOptions, Date.now() + 60_000);
      expect(readPersistedAcpSessionConfigSnapshot(db, "codex")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("falls back to synchronous discovery when persisted snapshot JSON is corrupt or misses the requested category", async () => {
    const db = openDb(":memory:");
    try {
      db.setSetting(acpConfigSnapshotSettingKey("codex"), "{not-valid-json");
      let discoverCalls = 0;
      await prepareInteractiveAcpConfigControl({
        kind: "codex",
        commandText: "/models",
        surfaceIdentity: "acp:outward",
        chatKey: "acp:ws-corrupt",
        db,
        executionMode: "safe",
        discover: async () => {
          discoverCalls += 1;
          replaceAcpSessionConfigSnapshot("codex", modelOptions, []);
          return { sessionId: "fresh-1", configOptions: modelOptions };
        },
      });
      expect(discoverCalls).toBe(1);

      // Persisted snapshot has only models; requesting /effort falls back to synchronous discovery.
      clearAcpSessionConfigSnapshot("codex");
      await prepareInteractiveAcpConfigControl({
        kind: "codex",
        commandText: "/effort",
        surfaceIdentity: "acp:outward",
        chatKey: "acp:ws-corrupt",
        db,
        executionMode: "safe",
        discover: async () => {
          discoverCalls += 1;
          replaceAcpSessionConfigSnapshot("codex", [...modelOptions, ...effortOptions], []);
          return { sessionId: "fresh-2", configOptions: [...modelOptions, ...effortOptions] };
        },
      });
      expect(discoverCalls).toBe(2);
    } finally {
      db.close();
    }
  });
});