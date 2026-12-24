import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { BridgeEngine } from "../src/engine.js";
import { acpEngineExec } from "./support/acpEngineExec.js";
import type { TelegramMessage } from "../src/types.js";
import { withPassiveSurroundingContext } from "../src/workspaceContext.js";

function makeMessage(text: string): TelegramMessage {
  return {
    message_id: Math.floor(Math.random() * 10_000),
    chat: { id: 100, type: "private" },
    from: { id: 42, first_name: "Test" },
    text,
  };
}

function makeMockClient() {
  return {
    capabilities: {
      maxMessageLength: 4096,
      editMessages: true,
      deleteMessages: true,
      previewStreaming: true,
      threads: true,
      attachments: true,
      typing: true,
      polling: true,
      remoteFileDownload: true,
      richMessages: true,
      passiveSurroundingContext: false,
      formatting: "telegram-html",
    },
    getUpdates: vi.fn().mockResolvedValue({ result: [], ok: true }),
    sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }),
    sendChatAction: vi.fn().mockResolvedValue({ ok: true }),
    setMyCommands: vi.fn().mockResolvedValue({ ok: true }),
    answerCallbackQuery: vi.fn().mockResolvedValue({ ok: true }),
    editMessageText: vi.fn().mockResolvedValue({ ok: true }),
    deleteMessage: vi.fn().mockResolvedValue({ ok: true }),
    sendPhoto: vi.fn().mockResolvedValue({ ok: true }),
    sendDocument: vi.fn().mockResolvedValue({ ok: true }),
  } as any;
}

describe("provider-native context lifecycle", () => {
  it("injects managed workspace context only on fresh sessions while preserving passive per-turn evidence", async () => {
    const database = openDb(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "workspace-context-lifecycle-"));
    const file = join(dir, "workspace-context.md");
    const workspaceMarker = "managed-workspace-marker-706";
    writeFileSync(file, `${workspaceMarker}\n${"x".repeat(20_000)}\nOMITTED_TAIL`);
    const previousWorkspaceFile = process.env.AGENT_BRIDGE_WORKSPACE_CONTEXT_FILE;
    const previousProjectDir = process.env.BRIDGE_PROJECT_DIR;
    const sharedDir = join(dir, ".agent-bridge/context/shared");
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(join(sharedDir, "README.md"), "not-to-be-injected-company-details");
    process.env.AGENT_BRIDGE_WORKSPACE_CONTEXT_FILE = file;
    process.env.BRIDGE_PROJECT_DIR = dir;

    try {
      const capturedPrompts: string[] = [];
      const runCli = vi.fn().mockImplementation(async (_command: string, args: string[]) => {
        capturedPrompts.push(args[1]);
        return [JSON.stringify({ type: "text", data: "ok" }), JSON.stringify({ type: "end", sessionId: "native-session-706", stopReason: "end_turn" })].join("\n") + "\n";
      });
      const engine = new BridgeEngine({
        surfaceIdentity: "test",
        kind: "cursor",
        botConfig: { command: "cursor", modelPreference: [] },
        allowedUserIds: new Set(["42"]),
        executionMode: "safe",
        pollIntervalMs: 1000, workingDir: process.cwd(),
      }, database, makeMockClient(), acpEngineExec(runCli));

      await withPassiveSurroundingContext([
        { actorId: "guest", actorLabel: "Guest", messageId: "prior-1", text: "fresh passive evidence" },
      ], () => engine.handleMessages([makeMessage("first request")]));

      await withPassiveSurroundingContext([
        { actorId: "guest", actorLabel: "Guest", messageId: "prior-2", text: "resumed passive evidence" },
      ], () => engine.handleMessages([makeMessage("second request")]));

      expect(capturedPrompts).toHaveLength(2);
      expect(capturedPrompts[0]).toContain(workspaceMarker);
      expect(capturedPrompts[0]).toContain("truncated");
      expect(capturedPrompts[0]).toContain(JSON.stringify(file));
      expect(capturedPrompts[0]).not.toContain("OMITTED_TAIL");
      expect(capturedPrompts[0]).toContain(sharedDir);
      expect(capturedPrompts[0]).not.toContain("not-to-be-injected-company-details");
      expect(capturedPrompts[0]).toContain("fresh passive evidence");
      expect(capturedPrompts[0]).toContain("Agent Bridge execution contract:");
      expect(capturedPrompts[1]).not.toContain(workspaceMarker);
      expect(capturedPrompts[1]).not.toContain(JSON.stringify(file));
      expect(capturedPrompts[1]).not.toContain("truncated");
      expect(capturedPrompts[1]).toContain(sharedDir);
      expect(capturedPrompts[1]).not.toContain("not-to-be-injected-company-details");
      expect(capturedPrompts[1]).toContain("[Passive Discord surrounding context]");
      expect(capturedPrompts[1]).toContain("resumed passive evidence");
      expect(capturedPrompts[1]).toContain("[Current authenticated request]\nsecond request");
      // A resumed provider turn retains the execution posture without repeating
      // the fresh-only Soul/workspace/handoff context.
      expect(capturedPrompts[1]).toContain("[Agent Bridge execution reminder]");
      expect(capturedPrompts[1]).not.toContain("Agent Bridge execution contract:");
      expect(capturedPrompts[1]).not.toContain("first request");
    } finally {
      if (previousWorkspaceFile === undefined) delete process.env.AGENT_BRIDGE_WORKSPACE_CONTEXT_FILE;
      else process.env.AGENT_BRIDGE_WORKSPACE_CONTEXT_FILE = previousWorkspaceFile;
      if (previousProjectDir === undefined) delete process.env.BRIDGE_PROJECT_DIR;
      else process.env.BRIDGE_PROJECT_DIR = previousProjectDir;
      database.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
