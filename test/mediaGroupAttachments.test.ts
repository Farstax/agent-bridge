import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.js";
import { BridgeEngine } from "../src/engine.js";
import { dispatchUnifiedTelegramUpdate } from "../src/interactiveBot.js";
import { admitInteractivePolledUpdate } from "../src/telegramPollAdmission.js";
import { TELEGRAM_SURFACE_CAPABILITIES } from "../src/platform.js";

function providerResult(text = "done", sessionId = "11111111-1111-4111-8111-111111111111") {
  return { text, sessionId, stopReason: "end_turn" as const };
}

function client() {
  return {
    capabilities: TELEGRAM_SURFACE_CAPABILITIES,
    sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }),
    sendChatAction: vi.fn().mockResolvedValue({ ok: true }),
    sendPhoto: vi.fn(),
    sendDocument: vi.fn(),
    getUpdates: vi.fn(),
    setMyCommands: vi.fn(),
    answerCallbackQuery: vi.fn(),
    editMessageText: vi.fn(),
    getFilePath: vi.fn(async (fileId: string) => `remote/${fileId}`),
    downloadFile: vi.fn(async (remotePath: string, localPath: string) => {
      await writeFile(localPath, remotePath, "utf8");
    }),
  } as any;
}

function engine(db: any, c: any, runProviderInvocation: any, busyMessageMode: "augment" | "interrupt" | "queue" = "queue") {
  return new BridgeEngine({
    surfaceIdentity: "telegram:interactive",
    kind: "antigravity",
    botConfig: { command: "agy", modelPreference: [] },
    allowedUserIds: new Set(["42"]),
    executionMode: "safe",
    busyMessageMode,
    pollIntervalMs: 1, workingDir: process.cwd(),
  }, db, c, { runProviderInvocation });
}

function album(caption = "review album") {
  return [
    {
      message_id: 10,
      media_group_id: "album-1",
      chat: { id: 100, type: "private" },
      from: { id: 42 },
      message_thread_id: 7,
      photo: [{ file_id: "photo-id", file_unique_id: "photo-u", width: 100, height: 100 }],
    },
    {
      message_id: 11,
      media_group_id: "album-1",
      chat: { id: 100, type: "private" },
      from: { id: 42 },
      message_thread_id: 7,
      caption,
      document: {
        file_id: "doc-id",
        file_unique_id: "doc-u",
        file_name: "notes.txt",
        mime_type: "text/plain",
      },
    },
  ] as any[];
}

async function dispatchPolledAlbum(db: ReturnType<typeof openDb>, subject: BridgeEngine, caption?: string) {
  const receipts = album(caption).map((message, index) => {
    const update = { update_id: 100 + index, message };
    const { receipt } = admitInteractivePolledUpdate(db, "codex", update);
    expect(db.claimEventReceiptDispatch(receipt.id)).toBe(true);
    return { update, receipt };
  });
  await Promise.all(receipts.map(({ update, receipt }) => dispatchUnifiedTelegramUpdate(
    update, "100:7", "telegram:interactive", subject,
    async (turn) => { await subject.handleInteractiveTurn(turn); }, receipt.id,
  )));
  return receipts.map(({ receipt }) => receipt.id);
}

function expectAlbumReceiptsCompleted(db: ReturnType<typeof openDb>, ids: number[]) {
  const receipts = ids.map(id => db.getEventReceipt(id));
  expect(receipts.map(row => row?.status)).toEqual(["completed", "completed"]);
  expect(receipts[0]?.run_id).toBeTruthy();
  expect(receipts[1]?.run_id).toBe(receipts[0]?.run_id);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Telegram media group attachment ownership", () => {
  it("passes every supported album attachment to execution in message order and cleans the run directory", async () => {
    const db = openDb(":memory:");
    const c = client();
    const runProviderInvocation = vi.fn().mockResolvedValue(providerResult());
    const subject = engine(db, c, runProviderInvocation);

    const receiptIds = await dispatchPolledAlbum(db, subject);

    expect(c.getFilePath.mock.calls.map((call: any[]) => call[0])).toEqual(["photo-id", "doc-id"]);
    expect(runProviderInvocation).toHaveBeenCalledOnce();
    const paths = c.downloadFile.mock.calls.map((call: any[]) => call[1] as string);
    expect(paths.map((value) => basename(value).replace(/^attachment-\d+-/, ""))).toEqual([
      "photo_photo-id.jpg",
      "notes.txt",
    ]);
    expect(paths).toHaveLength(2);
    expect(paths.every((value) => !existsSync(value))).toBe(true);
    expectAlbumReceiptsCompleted(db, receiptIds);
    expect(db.getRecentConvTurns("100:7", 10).filter(turn => turn.role === "user").map(turn => turn.text)).toEqual(["review album"]);
    db.close();
  });

  it("fails the whole album instead of executing with an incomplete attachment set", async () => {
    const db = openDb(":memory:");
    const c = client();
    c.downloadFile.mockImplementation(async (remotePath: string, localPath: string) => {
      if (remotePath.endsWith("doc-id")) throw new Error("download failed");
      await writeFile(localPath, remotePath, "utf8");
    });
    const runProviderInvocation = vi.fn().mockResolvedValue(providerResult());
    const subject = engine(db, c, runProviderInvocation);

    await subject.handleMessages(album());

    expect(c.getFilePath.mock.calls.map((call: any[]) => call[0])).toEqual(["photo-id", "doc-id"]);
    expect(runProviderInvocation).not.toHaveBeenCalled();
    expect(c.sendMessage.mock.calls.some((call: any[]) => /could not download all attachments/i.test(call[0]?.text ?? ""))).toBe(true);
    db.close();
  });

  it("keeps every queued album file until the queued execution owns and completes it", async () => {
    const db = openDb(":memory:");
    const c = client();
    let releaseFirst!: (value: string) => void;
    const firstResult = new Promise<string>((resolve) => { releaseFirst = resolve; });
    const runProviderInvocation = vi.fn()
      .mockImplementationOnce(() => firstResult)
      .mockResolvedValueOnce(providerResult("album done", "22222222-2222-4222-8222-222222222222"));
    const subject = engine(db, c, runProviderInvocation, "queue");

    const first = subject.handleMessages([{
      message_id: 1,
      chat: { id: 100, type: "private" },
      from: { id: 42 },
      message_thread_id: 7,
      text: "first",
    } as any]);
    await vi.waitFor(() => expect(runProviderInvocation).toHaveBeenCalledOnce());

    const receiptIds = await dispatchPolledAlbum(db, subject, "queued album");
    expect(runProviderInvocation).toHaveBeenCalledOnce();
    const queued = db.dequeueMsgs("telegram:interactive", "100:7").find((row) => row.prompt === "queued album");
    expect(queued).toBeDefined();
    expect(queued!.attachments).toHaveLength(2);
    expect(queued!.attachments.every((value) => existsSync(value))).toBe(true);

    const retainedPaths = [...queued!.attachments];
    releaseFirst(providerResult("first done"));
    await first;

    expect(runProviderInvocation).toHaveBeenCalledTimes(2);
    expect(retainedPaths.every((value) => !existsSync(value))).toBe(true);
    expectAlbumReceiptsCompleted(db, receiptIds);
    db.close();
  });

  it("does not delete a legacy queued attachment path outside a run-owned upload directory", async () => {
    const db = openDb(":memory:");
    const c = client();
    const runProviderInvocation = vi.fn();
    const subject = engine(db, c, runProviderInvocation);
    const sentinelDir = await mkdtemp(join(tmpdir(), "bridge-cleanup-sentinel-"));
    const sentinelPath = join(sentinelDir, "outside.txt");
    await writeFile(sentinelPath, "keep", "utf8");

    try {
      db.enqueueMsg("telegram:interactive", "100:7", {
        prompt: "legacy queued upload",
        chatId: 100,
        threadId: 7,
        chatType: "private",
        attachments: [sentinelPath],
      });

      await subject.handleMessages([{
        message_id: 20,
        chat: { id: 100, type: "private" },
        from: { id: 42 },
        message_thread_id: 7,
        text: "/reset",
      } as any]);

      expect(existsSync(sentinelPath)).toBe(true);
      expect(db.pendingMsgCount("telegram:interactive", "100:7")).toBe(0);
      expect(runProviderInvocation).not.toHaveBeenCalled();
    } finally {
      db.close();
      await rm(sentinelDir, { recursive: true, force: true });
    }
  });
});
