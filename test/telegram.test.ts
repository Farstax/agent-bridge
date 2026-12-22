import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.js";
import { dispatchUnifiedTelegramUpdate, resolveAuthorizedTelegramChatKey } from "../src/interactiveBot.js";
import { TelegramChatDestinations } from "../src/telegramChatDestinations.js";
import { admitInteractivePolledUpdate } from "../src/telegramPollAdmission.js";
import { bindNativeCollaborationRun, nativeCollaborationRunEvidence, observeNativeCollaboration } from "../src/workstreamCollaboration.js";
import { sendMessageWithProgress, sendTelegramMessage } from "../src/messageDelivery.js";
import { TelegramClient } from "../src/telegram.js";

describe("TelegramClient", () => {
  it("redirects only the rejected text chunk and sends later chunks to the new chat", async () => {
    const oldId = -111111;
    const newId = -100222222;
    const calls: Array<{ chat_id: number; text: string; message_thread_id?: number }> = [];
    const fakeFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body)));
      return calls.length === 2
        ? Response.json({ ok: false, error_code: 400, description: "group chat was upgraded to a supergroup chat", parameters: { migrate_to_chat_id: newId } }, { status: 400 })
        : Response.json({ ok: true, result: { message_id: calls.length } });
    });
    let destination = oldId;
    const record = vi.fn((_old: number, replacement: number) => { destination = replacement; return true; });
    const client = new TelegramClient("token", fakeFetch, 45_000, {
      resolve: (id) => id === oldId ? destination : id,
      record,
    });
    await expect(sendTelegramMessage({
      client, kind: "interactive", chatId: oldId,
      body: { text: "one ".repeat(1024) + "two ".repeat(1024) + "three ".repeat(1024), message_thread_id: 19 },
    })).resolves.toBe(1);
    expect(calls.length).toBeGreaterThanOrEqual(4);
    expect(calls.map((call) => call.chat_id)).toEqual([oldId, oldId, ...calls.slice(2).map(() => newId)]);
    expect(calls[1].text).not.toEqual(calls[0].text);
    expect(calls[2]).toEqual({ ...calls[1], chat_id: newId });
    expect(calls.every((call) => call.message_thread_id === 19)).toBe(true);
    expect(record).toHaveBeenCalledExactlyOnceWith(oldId, newId);
  });

  it("finishes the recovered answer preview in its actual destination without rerunning execution", async () => {
    const oldId = -111;
    const newId = -100222;
    let current = oldId;
    const sends: { method: string; chat: number; message?: number }[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const method = String(url).split("/").at(-1)!;
      const body = JSON.parse(String(init?.body));
      if (method === "sendChatAction") return Response.json({ ok: true, result: true });
      sends.push({ method, chat: body.chat_id, message: body.message_id });
      if (body.chat_id === oldId) return Response.json({
        ok: false, error_code: 400, parameters: { migrate_to_chat_id: newId },
      }, { status: 400 });
      return Response.json({ ok: true, result: { message_id: 12, chat: { id: newId } } });
    });
    const client = new TelegramClient("token", fetchImpl, 45_000, {
      resolve: (id) => id === oldId ? current : id,
      record: (_, replacement) => { current = replacement; return true; },
    });
    const execution = vi.fn(async (_progress: unknown, delta?: (text: string) => void) => {
      delta?.("partial answer");
      return { text: "finished answer", sessionId: "provider-session" };
    });

    await expect(sendMessageWithProgress({ client, chatId: oldId, kind: "claude", execution }))
      .resolves.toMatchObject({ text: "finished answer" });
    expect(execution).toHaveBeenCalledTimes(1);
    expect(sends.slice(0, 2)).toEqual([
      { method: "sendMessage", chat: oldId, message: undefined },
      { method: "sendMessage", chat: newId, message: undefined },
    ]);
    expect(sends.length).toBeGreaterThan(2);
    expect(sends.slice(2)).toEqual(sends.slice(2).map(() => ({
      method: "editMessageText", chat: newId, message: 12,
    })));
  });

  it("persists the replacement address without rewriting the lane and reconciles only authorised flat ingress", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-telegram-address-"));
    const surface = "telegram:interactive";
    const oldId = -111;
    const newId = -100222;
    const filename = join(dir, "bridge.sqlite");
    let db = openDb(filename);
    try {
      db.addConvTurn(String(oldId), "user", "retained in the original lane", "codex", { surfaceIdentity: surface });
      const addresses = new TelegramChatDestinations(db, surface);
      const requests: { method: string; chatId: string }[] = [];
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const body = init?.body;
        const chatId = body instanceof FormData ? String(body.get("chat_id")) : String(JSON.parse(String(body)).chat_id);
        requests.push({ method: String(url).split("/").at(-1)!, chatId });
        return Number(chatId) === oldId
          ? Response.json({ ok: false, error_code: 400, parameters: { migrate_to_chat_id: newId } }, { status: 400 })
          : Response.json({ ok: true, result: { message_id: 9, chat: { id: newId } } });
      });
      const client = new TelegramClient("token", fetchImpl, 45_000, addresses);
      await client.sendDocumentBuffer({ chat_id: oldId, bytes: Buffer.from("attachment"), filename: "note.txt" });
      db.close();

      db = openDb(filename);
      const restored = new TelegramChatDestinations(db, surface);
      const restartedClient = new TelegramClient("token", fetchImpl, 45_000, restored);
      await restartedClient.sendMessage({ chat_id: oldId, text: "another reply" });
      expect(requests).toEqual([
        { method: "sendDocument", chatId: String(oldId) },
        { method: "sendDocument", chatId: String(newId) },
        { method: "sendMessage", chatId: String(newId) },
      ]);
      expect(db.getRecentConvTurns(String(oldId), 10, undefined, surface)).toHaveLength(1);
      expect(db.getRecentConvTurns(String(newId), 10, undefined, surface)).toHaveLength(0);

      const incoming = {
        update_id: 19,
        message: { chat: { id: newId, type: "supergroup" }, from: { id: 42, first_name: "Owner" }, message_id: 3, text: "follow-up" },
      };
      const authorized = new Set(["42"]);
      const key = resolveAuthorizedTelegramChatKey(incoming, authorized, restored);
      const dispatch = vi.fn(async (_turn: Parameters<typeof observeNativeCollaboration>[1]) => "committed" as const);
      await dispatchUnifiedTelegramUpdate(incoming, key!, surface, { client: restartedClient, kind: "codex", handleUpdate: vi.fn() }, dispatch);
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
        chatKey: String(oldId), delivery: { chatId: newId, chatType: "supergroup" }, actorId: "42",
      }));
      expect(resolveAuthorizedTelegramChatKey(incoming, new Set(["7"]), restored)).toBeUndefined();
      expect(resolveAuthorizedTelegramChatKey({ ...incoming, message: { ...incoming.message, message_thread_id: 25 } }, authorized, restored)).toBe(`${newId}:25`);
      expect(resolveAuthorizedTelegramChatKey(incoming, authorized, new TelegramChatDestinations(db, "telegram:other"))).toBe(String(newId));
      vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "42");
      vi.stubEnv("BRIDGE_TELEGRAM_ACTOR_FILES", undefined);
      vi.stubEnv("BRIDGE_CURRENT_RELEASE_DIR", undefined);
      vi.stubEnv("AGENT_BRIDGE_INSTALLATION_ID", undefined);
      try {
        const workspace = process.cwd();
        observeNativeCollaboration(db, dispatch.mock.calls[0][0], workspace);
        bindNativeCollaborationRun(db, surface, String(oldId), "run-one", workspace, "42", newId, "supergroup");
        expect(nativeCollaborationRunEvidence(db, surface, String(oldId), "run-one"))
          .toMatchObject({ chatId: String(newId), actorId: "42" });
        bindNativeCollaborationRun(db, surface, String(oldId), "wrong-destination", workspace, "42", -100999, "supergroup");
        expect(nativeCollaborationRunEvidence(db, surface, String(oldId), "wrong-destination")).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
      expect(restored.record(newId, -100333)).toBe(false);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["history", "admitted-update", "queued-message", "active-run"] as const)("refuses to merge a migrated chat into a destination with existing %s", async (fixture) => {
    const db = openDb(":memory:");
    const surface = "telegram:interactive";
    const oldId = -111;
    const newId = -100222;
    try {
      const addresses = new TelegramChatDestinations(db, surface);
      if (fixture === "history") {
        db.addConvTurn(String(newId), "user", "distinct history", "codex", { surfaceIdentity: surface });
      } else if (fixture === "queued-message") {
        db.enqueueMsg(surface, String(newId), { prompt: "already queued", chatId: newId, chatType: "supergroup", userId: 42 });
      } else if (fixture === "active-run") {
        db.insertRun("distinct-run", { surfaceIdentity: surface, chatKey: String(newId) }, "codex");
        db.acquireLock(surface, String(newId));
      } else {
        admitInteractivePolledUpdate(db, "codex", {
          update_id: 19,
          message: { chat: { id: newId, type: "supergroup" }, from: { id: 42, first_name: "Owner" }, message_id: 1, text: "queued before migration" },
        });
      }
      const api = vi.fn(async () => Response.json({
        ok: false, error_code: 400, parameters: { migrate_to_chat_id: newId },
      }, { status: 400 }));
      const client = new TelegramClient("token", api, 45_000, addresses);
      await expect(client.sendMessage({ chat_id: oldId, text: "hello" })).rejects.toMatchObject({ status: 400 });
      expect(api).toHaveBeenCalledTimes(1);
      expect(addresses.resolve(oldId)).toBe(oldId);
    } finally {
      db.close();
    }
  });

  it.each([
    { status: 400, error_code: 400, target: "-100222", redirects: 0 },
    { status: 500, error_code: 400, target: -100222, redirects: 0 },
    { status: 400, error_code: 400, target: -100222, redirects: 1 },
  ])("honours only a genuine numeric HTTP 400 migration and never follows a second rejection ($status, $target)", async ({
    status, error_code, target, redirects,
  }) => {
    const oldId = -111;
    const fetchImpl = vi.fn().mockResolvedValueOnce(Response.json({
      ok: false, error_code, parameters: { migrate_to_chat_id: target },
    }, { status })).mockResolvedValueOnce(Response.json({
      ok: false, error_code: 400, parameters: { migrate_to_chat_id: -100333 },
    }, { status: 400 }));
    const record = vi.fn(() => true);
    const client = new TelegramClient("token", fetchImpl, 45_000, { resolve: (id) => id, record });
    await expect(client.sendRichMessage({ chat_id: oldId, rich_message: { html: "<p>Hello</p>" } })).rejects.toBeInstanceOf(Error);
    expect(record).toHaveBeenCalledTimes(redirects);
    expect(fetchImpl).toHaveBeenCalledTimes(redirects + 1);
  });

  it("preserves retry_after metadata on 429 errors", async () => {
    const fakeFetch = (async () => ({
      ok: false,
      status: 429,
      json: async () => ({ ok: false, description: "Too Many Requests", parameters: { retry_after: 0.1 } }),
    })) as any;

    const client = new TelegramClient("token", fakeFetch);

    await expect(client.sendMessage({ chat_id: 1, text: "hi" })).rejects.toMatchObject({
      status: 429,
      retryAfter: 0.1,
    });
  });

  it("automatically retries on 429 errors if retry_after is provided", async () => {
    let callCount = 0;
    const fakeFetch = (async () => {
      callCount++;
      if (callCount === 1) {
        return {
          ok: false,
          status: 429,
          json: async () => ({ ok: false, description: "Too Many Requests", parameters: { retry_after: 1 } }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 123 } }),
      };
    }) as any;

    const client = new TelegramClient("token", fakeFetch);
    const start = Date.now();
    const result = await client.sendMessage({ chat_id: 1, text: "hi" });
    const duration = Date.now() - start;

    expect(callCount).toBe(2);
    expect(result.ok).toBe(true);
    // Date.now() millisecond granularity can round a genuine 1s wait to 999ms.
    expect(duration).toBeGreaterThanOrEqual(990);
  });

  it("keeps the Telegram description text on non-429 errors", async () => {
    const fakeFetch = (async () => ({
      ok: false,
      status: 400,
      json: async () => ({ ok: false, description: "Bad Request: chat not found" }),
    })) as any;

    const client = new TelegramClient("token", fakeFetch);

    await expect(client.sendMessage({ chat_id: 1, text: "hi" })).rejects.toThrow(/chat not found/);
  });

  it("supports chat actions for typing indicators", async () => {
    const calls: any[] = [];
    const fakeFetch = (async (url: string, options: any) => {
      calls.push({ url, options: JSON.parse(options.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: true }),
      };
    }) as any;

    const client = new TelegramClient("token", fakeFetch);

    await client.sendChatAction({ chat_id: 1, action: "typing" });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("/sendChatAction");
    expect(calls[0].options).toEqual({ chat_id: 1, action: "typing" });
  });


  // Step 1: download methods

  it("getFilePath calls GET /getFile?file_id and returns file_path", async () => {
    const calls: string[] = [];
    const fakeFetch = (async (url: string) => {
      calls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { file_path: "photos/file_0.jpg" } }),
      };
    }) as any;

    const client = new TelegramClient("mytoken", fakeFetch);
    const filePath = await client.getFilePath("abc123");

    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe("https://api.telegram.org/botmytoken/getFile?file_id=abc123");
    expect(filePath).toBe("photos/file_0.jpg");
  });

  it("getFilePath throws on non-2xx response", async () => {
    const fakeFetch = (async () => ({
      ok: false,
      status: 400,
      json: async () => ({ ok: false, description: "Bad Request: file not found" }),
    })) as any;

    const client = new TelegramClient("mytoken", fakeFetch);
    await expect(client.getFilePath("badid")).rejects.toThrow(/400/);
  });

  it("downloadFile fetches file bytes and writes them to destPath", async () => {
    const fileBytes = Buffer.from("PNG_BYTES_HERE");
    const fakeFetch = (async (url: string) => {
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => fileBytes.buffer.slice(fileBytes.byteOffset, fileBytes.byteOffset + fileBytes.byteLength),
      };
    }) as any;

    const client = new TelegramClient("mytoken", fakeFetch);
    const dir = await mkdtemp(join(tmpdir(), "bridge-test-"));
    const destPath = join(dir, "out.jpg");
    try {
      await client.downloadFile("photos/file_0.jpg", destPath);
      const written = await readFile(destPath);
      expect(written).toEqual(fileBytes);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("downloadFile calls the correct Telegram file URL", async () => {
    const calls: string[] = [];
    const fakeFetch = (async (url: string) => {
      calls.push(url);
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    }) as any;

    const client = new TelegramClient("mytoken", fakeFetch);
    const dir = await mkdtemp(join(tmpdir(), "bridge-test-"));
    const destPath = join(dir, "out.jpg");
    try {
      await client.downloadFile("photos/file_0.jpg", destPath);
      expect(calls[0]).toBe("https://api.telegram.org/file/botmytoken/photos/file_0.jpg");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("downloadFile throws on non-2xx response", async () => {
    const fakeFetch = (async () => ({
      ok: false,
      status: 404,
    })) as any;

    const client = new TelegramClient("mytoken", fakeFetch);
    await expect(client.downloadFile("bad/path.jpg", "/tmp/x.jpg")).rejects.toThrow(/404/);
  });

  // Step 6: sendDocument / sendPhoto

  it("sendDocument makes a multipart POST to /sendDocument", async () => {
    const calls: { url: string; body: FormData }[] = [];
    const fakeFetch = (async (url: string, opts: any) => {
      calls.push({ url, body: opts.body });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 99 } }),
      };
    }) as any;

    const dir = await mkdtemp(join(tmpdir(), "bridge-test-"));
    const filePath = join(dir, "report.pdf");
    await writeFile(filePath, "PDF content");
    try {
      const client = new TelegramClient("mytoken", fakeFetch);
      await client.sendDocument(42, filePath, "Here is your report");

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toContain("/sendDocument");
      const fd = calls[0].body as FormData;
      expect(fd.get("chat_id")).toBe("42");
      expect(fd.get("caption")).toBe("Here is your report");
      expect(fd.get("document")).toBeTruthy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sendDocument includes message_thread_id when provided", async () => {
    const calls: { url: string; body: FormData }[] = [];
    const fakeFetch = (async (url: string, opts: any) => {
      calls.push({ url, body: opts.body });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 99 } }),
      };
    }) as any;

    const dir = await mkdtemp(join(tmpdir(), "bridge-test-"));
    const filePath = join(dir, "report.pdf");
    await writeFile(filePath, "PDF content");
    try {
      const client = new TelegramClient("mytoken", fakeFetch);
      await client.sendDocument(42, filePath, undefined, { message_thread_id: 99 });

      expect(calls).toHaveLength(1);
      expect(calls[0].body.get("message_thread_id")).toBe("99");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sendDocumentBuffer makes an in-memory multipart POST to /sendDocument", async () => {
    const calls: { url: string; body: FormData }[] = [];
    const fakeFetch = (async (url: string, opts: any) => {
      calls.push({ url, body: opts.body });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 101 } }),
      };
    }) as any;

    const client = new TelegramClient("mytoken", fakeFetch);
    await client.sendDocumentBuffer({
      chat_id: 42,
      message_thread_id: 99,
      bytes: Buffer.from("hello"),
      filename: "response.md",
      mime_type: "text/markdown",
      caption: "Full response attached",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("/sendDocument");
    const fd = calls[0].body;
    expect(fd.get("chat_id")).toBe("42");
    expect(fd.get("message_thread_id")).toBe("99");
    expect(fd.get("caption")).toBe("Full response attached");
    const file = fd.get("document") as File;
    expect(file.name).toBe("response.md");
    expect(file.type).toBe("text/markdown");
    expect(await file.text()).toBe("hello");
  });

  it("sendPhoto makes a multipart POST to /sendPhoto", async () => {
    const calls: { url: string; body: FormData }[] = [];
    const fakeFetch = (async (url: string, opts: any) => {
      calls.push({ url, body: opts.body });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 100 } }),
      };
    }) as any;

    const dir = await mkdtemp(join(tmpdir(), "bridge-test-"));
    const filePath = join(dir, "chart.png");
    await writeFile(filePath, Buffer.from([137, 80, 78, 71])); // PNG magic bytes
    try {
      const client = new TelegramClient("mytoken", fakeFetch);
      await client.sendPhoto(42, filePath);

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toContain("/sendPhoto");
      const fd = calls[0].body as FormData;
      expect(fd.get("chat_id")).toBe("42");
      expect(fd.get("photo")).toBeTruthy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sendPhoto includes message_thread_id when provided", async () => {
    const calls: { url: string; body: FormData }[] = [];
    const fakeFetch = (async (url: string, opts: any) => {
      calls.push({ url, body: opts.body });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { message_id: 100 } }),
      };
    }) as any;

    const dir = await mkdtemp(join(tmpdir(), "bridge-test-"));
    const filePath = join(dir, "chart.png");
    await writeFile(filePath, Buffer.from([137, 80, 78, 71]));
    try {
      const client = new TelegramClient("mytoken", fakeFetch);
      await client.sendPhoto(42, filePath, undefined, { message_thread_id: 99 });

      expect(calls).toHaveLength(1);
      expect(calls[0].body.get("message_thread_id")).toBe("99");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sendDocument throws on non-2xx response", async () => {
    const fakeFetch = (async () => ({
      ok: false,
      status: 400,
      json: async () => ({ ok: false, description: "Bad Request" }),
    })) as any;

    const dir = await mkdtemp(join(tmpdir(), "bridge-test-"));
    const filePath = join(dir, "x.pdf");
    await writeFile(filePath, "data");
    try {
      const client = new TelegramClient("mytoken", fakeFetch);
      await expect(client.sendDocument(1, filePath)).rejects.toThrow(/400/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sendPhoto throws when Telegram returns HTTP 200 but ok:false", async () => {
    const fakeFetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: false, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" }),
    })) as any;

    const dir = await mkdtemp(join(tmpdir(), "bridge-test-"));
    const filePath = join(dir, "bad.jpg");
    await writeFile(filePath, Buffer.from([255, 216, 255]));
    try {
      const client = new TelegramClient("mytoken", fakeFetch);
      await expect(client.sendPhoto(1, filePath)).rejects.toThrow(/PHOTO_INVALID_DIMENSIONS/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sendDocument throws when Telegram returns HTTP 200 but ok:false", async () => {
    const fakeFetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: false, description: "Bad Request: file too large" }),
    })) as any;

    const dir = await mkdtemp(join(tmpdir(), "bridge-test-"));
    const filePath = join(dir, "big.pdf");
    await writeFile(filePath, "data");
    try {
      const client = new TelegramClient("mytoken", fakeFetch);
      await expect(client.sendDocument(1, filePath)).rejects.toThrow(/file too large/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sendPhoto sets correct MIME type on the Blob for .jpg files", async () => {
    let capturedBlob: Blob | null = null;
    const fakeFetch = (async (_url: string, opts: any) => {
      capturedBlob = (opts.body as FormData).get("photo") as Blob;
      return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) };
    }) as any;

    const dir = await mkdtemp(join(tmpdir(), "bridge-test-"));
    const filePath = join(dir, "photo.jpg");
    await writeFile(filePath, Buffer.from([255, 216, 255]));
    try {
      const client = new TelegramClient("mytoken", fakeFetch);
      await client.sendPhoto(1, filePath);
      expect(capturedBlob?.type).toBe("image/jpeg");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sendPhoto sets correct MIME type on the Blob for .png files", async () => {
    let capturedBlob: Blob | null = null;
    const fakeFetch = (async (_url: string, opts: any) => {
      capturedBlob = (opts.body as FormData).get("photo") as Blob;
      return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) };
    }) as any;

    const dir = await mkdtemp(join(tmpdir(), "bridge-test-"));
    const filePath = join(dir, "chart.png");
    await writeFile(filePath, Buffer.from([137, 80, 78, 71]));
    try {
      const client = new TelegramClient("mytoken", fakeFetch);
      await client.sendPhoto(1, filePath);
      expect(capturedBlob?.type).toBe("image/png");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError");
}

describe("TelegramClient request deadlines", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the request deadline active while consuming the response body", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;

    const fakeFetch = (async (_url: string, options: any) => {
      signal = options.signal;
      return {
        ok: true,
        status: 200,
        json: () => new Promise((_, reject) => {
          options.signal.addEventListener("abort", () => reject(abortError()), { once: true });
        }),
      };
    }) as any;

    const client = new TelegramClient("token", fakeFetch, 50);
    const request = client.sendMessage({ chat_id: 1, text: "hi" });
    const outcome = request.then(() => "resolved", (error) => error?.name);

    await vi.advanceTimersByTimeAsync(50);

    expect(signal?.aborted).toBe(true);
    await expect(outcome).resolves.toBe("AbortError");
  });

  it("keeps the getFile deadline active while consuming JSON", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;

    const fakeFetch = (async (_url: string, options: any) => {
      signal = options.signal;
      return {
        ok: true,
        status: 200,
        json: () => new Promise((_, reject) => {
          options.signal.addEventListener("abort", () => reject(abortError()), { once: true });
        }),
      };
    }) as any;

    const client = new TelegramClient("token", fakeFetch, 50);
    const request = client.getFilePath("file-id");
    const outcome = request.then(() => "resolved", (error) => error?.name);

    await vi.advanceTimersByTimeAsync(50);

    expect(signal?.aborted).toBe(true);
    await expect(outcome).resolves.toBe("AbortError");
  });

  it("keeps the download deadline active while consuming file bytes", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;

    const fakeFetch = (async (_url: string, options: any) => {
      signal = options.signal;
      return {
        ok: true,
        status: 200,
        arrayBuffer: () => new Promise((_, reject) => {
          options.signal.addEventListener("abort", () => reject(abortError()), { once: true });
        }),
      };
    }) as any;

    const client = new TelegramClient("token", fakeFetch, 50);
    const request = client.downloadFile("photos/file.jpg", "/tmp/agent-bridge-timeout-never-written");
    const outcome = request.then(() => "resolved", (error) => error?.name);

    await vi.advanceTimersByTimeAsync(50);

    expect(signal?.aborted).toBe(true);
    await expect(outcome).resolves.toBe("AbortError");
  });

  it("keeps multipart upload deadlines active while consuming JSON", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;

    const fakeFetch = (async (_url: string, options: any) => {
      signal = options.signal;
      return {
        ok: true,
        status: 200,
        json: () => new Promise((_, reject) => {
          options.signal.addEventListener("abort", () => reject(abortError()), { once: true });
        }),
      };
    }) as any;

    const dir = await mkdtemp(join(tmpdir(), "bridge-telegram-timeout-"));
    const filePath = join(dir, "report.pdf");
    await writeFile(filePath, "pdf");

    try {
      const client = new TelegramClient("token", fakeFetch, 50);
      const request = client.sendDocument(1, filePath);
      const outcome = request.then(() => "resolved", (error) => error?.name);

      await vi.advanceTimersByTimeAsync(50);

      expect(signal?.aborted).toBe(true);
      await expect(outcome).resolves.toBe("AbortError");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps buffered document upload deadlines active while consuming JSON", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;

    const fakeFetch = (async (_url: string, options: any) => {
      signal = options.signal;
      return {
        ok: true,
        status: 200,
        json: () => new Promise((_, reject) => {
          options.signal.addEventListener("abort", () => reject(abortError()), { once: true });
        }),
      };
    }) as any;

    const client = new TelegramClient("token", fakeFetch, 50);
    const request = client.sendDocumentBuffer({
      chat_id: 1,
      bytes: Buffer.from("hello"),
      filename: "response.txt",
      mime_type: "text/plain",
    });
    const outcome = request.then(() => "resolved", (error) => error?.name);

    await vi.advanceTimersByTimeAsync(50);

    expect(signal?.aborted).toBe(true);
    await expect(outcome).resolves.toBe("AbortError");
  });

  it("gives long polls 30 seconds of transport headroom", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;

    const fakeFetch = ((_url: string, options: any) => {
      signal = options.signal;
      return new Promise((_, reject) => {
        options.signal.addEventListener("abort", () => reject(abortError()), { once: true });
      });
    }) as any;

    const client = new TelegramClient("token", fakeFetch, 45_000);
    const request = client.getUpdates({ timeout: 30 });
    const outcome = request.then(() => "resolved", (error) => error?.name);

    await vi.advanceTimersByTimeAsync(45_000);
    expect(signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(signal?.aborted).toBe(true);
    await expect(outcome).resolves.toBe("AbortError");
  });

  it("creates a fresh request after consecutive aborts and can recover", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const initiallyAborted: boolean[] = [];
    let callCount = 0;

    const fakeFetch = ((_url: string, options: any) => {
      callCount += 1;
      signals.push(options.signal);
      initiallyAborted.push(options.signal.aborted);

      if (callCount <= 2) {
        return new Promise((_, reject) => {
          options.signal.addEventListener("abort", () => reject(abortError()), { once: true });
        });
      }

      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: [{ update_id: 123 }] }),
      });
    }) as any;

    const client = new TelegramClient("token", fakeFetch, 20);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const request = client.getUpdates({});
      const outcome = request.then(() => "resolved", (error) => error?.name);
      await vi.advanceTimersByTimeAsync(20);
      await expect(outcome).resolves.toBe("AbortError");
    }

    const recovered = await client.getUpdates({});

    expect(recovered.result).toEqual([{ update_id: 123 }]);
    expect(initiallyAborted).toEqual([false, false, false]);
    expect(new Set(signals).size).toBe(3);
  });
});
