import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rmSync } from "node:fs";
import { openDb } from "../src/db.js";
import type { BridgeDb } from "../src/db.js";
import type { TelegramMessage } from "../src/types.js";

// Exercise the actual ACP runtime and Core router with only the process and wire exchange mocked.
const runSupervisedStdioSessionMock = vi.fn(
  async (_executable: string, _args: string[], _cwd: string, _options: unknown, callback: (io: unknown) => unknown) =>
    callback({ stdin: new PassThrough(), stdout: new PassThrough(), signal: undefined }),
);
vi.mock("../src/cliSupervisor.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/cliSupervisor.js")>();
  return { ...actual, runSupervisedStdioSession: runSupervisedStdioSessionMock };
});

const runAcpTurnMock = vi.fn();
vi.mock("../src/acp/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/acp/client.js")>();
  return { ...actual, runAcpTurn: runAcpTurnMock };
});

function makeMessage(text: string, userId = 42, chatId = 100): TelegramMessage {
  return {
    message_id: Math.floor(Math.random() * 10000),
    chat: { id: chatId, type: "private" },
    from: { id: userId, first_name: "Test" },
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

describe("end-to-end bounded Core recovery", () => {
  let dbPath: string;
  let db: BridgeDb;

  beforeEach(() => {
    dbPath = join(tmpdir(), `transient-ladder-e2e-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
    db = openDb(dbPath);
    process.env.CODEX_ACP_COMMAND = process.execPath;
    runSupervisedStdioSessionMock.mockClear();
    runAcpTurnMock.mockReset();
  });

  afterEach(() => {
    db.close();
    try { rmSync(dbPath); } catch {}
    delete process.env.CODEX_ACP_COMMAND;
  });

  it("a persistent transient failure spends only one same-provider recovery retry", async () => {
    runAcpTurnMock.mockRejectedValue(new Error("Selected model is at capacity. Please try a different model."));

    const client = makeMockClient();
    const { BridgeEngine } = await import("../src/engine.js");
    const engine = new BridgeEngine(
      {
        surfaceIdentity: "test",
        kind: "codex",
        botConfig: { command: "codex", modelPreference: [] },
        allowedUserIds: new Set(["42"]),
        executionMode: "safe",
        pollIntervalMs: 1000,
      },
      db, client, {},
    );

    await engine.handleMessages([makeMessage("hello")]);

    expect(runAcpTurnMock).toHaveBeenCalledTimes(2);
    expect(db.raw.prepare("SELECT status FROM bridge_runs").all()).toEqual([{ status: "failed" }]);
  }, 15_000);
});
