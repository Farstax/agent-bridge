import { attachProviderFailureEvidence } from "../src/providers/failureEvidence.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { type as eventType } from "../src/events/types.js";
import { BridgeOutwardAcpPromptExecutor } from "../src/acpServer/execution.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";

describe("outward ACP Run provider attribution", () => {
  it("attributes a successful fallback Run to the provider that completed it", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-attribution-success-"));
    const db = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    try {
      const session = new OutwardAcpSessionRepository(db.raw).create({
        sessionId: "outward-session-success",
        conversationId: "acp:attribution-success",
        cwd: root,
      });
      const executor = new BridgeOutwardAcpPromptExecutor({
        db,
        providerChain: ["codex", "claude"] as const,
        runId: () => "run-attribution-success",
        createEngine: (_session, provider) => ({
          executeSurfaceNeutralTurn: async (input) => {
            input.collect(eventType.runStarted({
              runId: input.runId,
              bot: provider,
              chatId: String(input.chatId),
              chatKey: input.chatKey,
              command: `${provider}-acp`,
              cwd: root,
              model: null,
            }));
            if (provider === "codex") throw attachProviderFailureEvidence(new Error("usage limit"), { promptSubmitted: false });
            input.collect(eventType.runCompleted({
              runId: input.runId,
              bot: provider,
              chatId: String(input.chatId),
              chatKey: input.chatKey,
              text: "completed by claude",
              sessionId: "claude-session",
            }));
            return {
              text: "completed by claude",
              sessionId: "claude-session",
              stopReason: "end_turn",
            };
          },
        }),
      });

      const response = await executor.execute({
        session,
        prompt: "fallback once",
        signal: new AbortController().signal,
        onUpdate: () => {},
      });

      expect(response.stopReason).toBe("end_turn");
      expect(db.getRun("run-attribution-success")).toMatchObject({
        bot: "claude",
        status: "done",
        session_id: "claude-session",
      });
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves Claude quota and Antigravity authentication as distinct terminal causes", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-quota-"));
    const db = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    try {
      const session = new OutwardAcpSessionRepository(db.raw).create({
        sessionId: "outward-quota", conversationId: "acp:outward-quota", cwd: root,
      });
      const attempts: string[] = [];
      const executor = new BridgeOutwardAcpPromptExecutor({
        db, providerChain: ["claude", "antigravity"],
        createEngine: (_session, provider) => ({
          executeSurfaceNeutralTurn: async () => {
            attempts.push(provider);
            const error = new Error(provider === "claude"
              ? "You've hit your 5-hour limit · resets 11pm (UTC)"
              : "Authentication required");
            throw attachProviderFailureEvidence(error, { promptSubmitted: provider === "claude" });
          },
        }),
      });
      await expect(executor.execute({ session, prompt: "Run task", signal: new AbortController().signal, onUpdate: () => {} }))
        .rejects.toMatchObject({ code: -32001, data: { providerFailures: [
          { provider: "claude", reason: "provider_quota", resetHint: "11pm (UTC)" },
          { provider: "antigravity", reason: "provider_auth_required", promptSubmitted: false },
        ] } });
      expect(attempts).toEqual(["claude", "antigravity"]);
      const saved = db.raw.prepare("SELECT text FROM conversation_turns WHERE role = 'assistant'").all();
      expect(JSON.stringify(saved)).toMatch(/Claude.*quota.*11pm.*Antigravity.*authenticat.*did not receive.*Inspect prior.*Wait.*reconnect/i);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("delivers a verified Claude credential reason through outward ACP and durable history", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-claude-auth-"));
    const db = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    try {
      const session = new OutwardAcpSessionRepository(db.raw).create({
        sessionId: "outward-claude-auth", conversationId: "acp:outward-claude-auth", cwd: root,
      });
      const executor = new BridgeOutwardAcpPromptExecutor({
        db, providerChain: ["claude"],
        createEngine: () => ({
          executeSurfaceNeutralTurn: async () => {
            throw attachProviderFailureEvidence(new Error("Authentication required"), {
              promptSubmitted: false, claudeAuthDegradedReason: "credentials_unavailable",
            });
          },
        }),
      });
      await expect(executor.execute({ session, prompt: "Run task", signal: new AbortController().signal, onUpdate: () => {} }))
        .rejects.toMatchObject({ code: -32000, data: { providerFailures: [
          { provider: "claude", reason: "provider_auth_required", authDetail: "Claude credentials are missing or unreadable" },
        ] } });
      const saved = db.raw.prepare("SELECT text FROM conversation_turns WHERE role = 'assistant'").all();
      expect(JSON.stringify(saved)).toContain("Claude credentials are missing or unreadable");
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not present a quota as terminal when recovery bookkeeping throws", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-quota-handoff-"));
    const db = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    try {
      const session = new OutwardAcpSessionRepository(db.raw).create({
        sessionId: "outward-quota-handoff", conversationId: "acp:outward-quota-handoff", cwd: root,
      });
      let quotaFailed = false;
      const executor = new BridgeOutwardAcpPromptExecutor({
        db, providerChain: ["claude", "antigravity"],
        isProviderAvailable: () => {
          if (quotaFailed) throw new Error("Recovery handoff bookkeeping failed");
          return true;
        },
        createEngine: () => ({
          executeSurfaceNeutralTurn: async () => {
            quotaFailed = true;
            throw attachProviderFailureEvidence(new Error("You've hit your 5-hour limit · resets 11pm (UTC)"), { promptSubmitted: false });
          },
        }),
      });
      const result = executor.execute({ session, prompt: "Run task", signal: new AbortController().signal, onUpdate: () => {} });
      await expect(result).rejects.toThrow(/Recovery handoff bookkeeping failed/);
      await expect(result).rejects.not.toMatchObject({ data: { providerFailures: expect.anything() } });
      const saved = db.raw.prepare("SELECT text FROM conversation_turns WHERE role = 'assistant'").all();
      expect(JSON.stringify(saved)).toMatch(/Claude.*quota.*Recovery handoff bookkeeping failed/i);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["usage limit", "provider_quota"],
    ["Authentication required", "provider_auth_required"],
    ["Overloaded", undefined],
  ] as const)("reports only explicit actionable terminal evidence (%s)", async (reason, expected) => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-terminal-"));
    const db = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    try {
      const session = new OutwardAcpSessionRepository(db.raw).create({
        sessionId: "outward-terminal", conversationId: "acp:outward-terminal", cwd: root,
      });
      const executor = new BridgeOutwardAcpPromptExecutor({
        db, providerChain: ["claude"],
        createEngine: () => ({
          executeSurfaceNeutralTurn: async () => {
            throw attachProviderFailureEvidence(new Error(reason), { promptSubmitted: false });
          },
        }),
      });
      const result = executor.execute({ session, prompt: "Run task", signal: new AbortController().signal, onUpdate: () => {} });
      if (expected) {
        await expect(result).rejects.toMatchObject({ data: { providerFailures: [
          { provider: "claude", reason: expected, promptSubmitted: false },
        ] } });
      } else {
        await expect(result).rejects.not.toMatchObject({ data: { providerFailures: expect.anything() } });
      }
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("attributes a failed fallback Run to the provider whose attempt failed", async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bridge-outward-attribution-failure-"));
    const db = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    try {
      const session = new OutwardAcpSessionRepository(db.raw).create({
        sessionId: "outward-session-failure",
        conversationId: "acp:attribution-failure",
        cwd: root,
      });
      const executor = new BridgeOutwardAcpPromptExecutor({
        db,
        providerChain: ["codex", "claude"] as const,
        runId: () => "run-attribution-failure",
        createEngine: (_session, provider) => ({
          executeSurfaceNeutralTurn: async (input) => {
            input.collect(eventType.runStarted({
              runId: input.runId,
              bot: provider,
              chatId: String(input.chatId),
              chatKey: input.chatKey,
              command: `${provider}-acp`,
              cwd: root,
              model: null,
            }));
            if (provider === "codex") throw attachProviderFailureEvidence(new Error("usage limit"), { promptSubmitted: false });
            // The provider may fail before emitting its own terminal event.
            // Outward ACP must preserve the actionable, sanitised provider cause.
            throw Object.assign(new Error("Internal error"), {
              data: { details: "Cursor ACP session setup rejected" },
            });
          },
        }),
      });

      await expect(executor.execute({
        session,
        prompt: "fallback then fail",
        signal: new AbortController().signal,
        onUpdate: () => {},
      })).rejects.toThrow(/Cursor ACP session setup rejected/);

      expect(db.getRun("run-attribution-failure")).toMatchObject({
        bot: "claude",
        status: "failed",
        error: "Cursor ACP session setup rejected",
      });
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
