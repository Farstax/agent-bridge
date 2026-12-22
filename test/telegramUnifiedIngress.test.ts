import { describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { TelegramChatDestinations } from "../src/telegramChatDestinations.js";
import { BridgeEngine } from "../src/engine.js";
import { dispatchUnifiedTelegramUpdate, handleUnavailableCliUpdate, isAuthorizedInteractiveUpdate, resolveAuthorizedTelegramChatKey } from "../src/interactiveBot.js";
import { targetTelegramAbortUpdate } from "../src/telegramCommandTarget.js";
import { busyMessageModeSettingKey } from "../src/busyMessageMode.js";
import { TELEGRAM_SURFACE_CAPABILITIES } from "../src/platform.js";
import {
  clearAcpSessionConfigSnapshot,
  persistAcpSessionConfigSnapshot,
} from "../src/acp/sessionConfig.js";
import {
  buildAcpTelegramConfigCallbackData,
  buildAcpTelegramModelPageCallbackData,
} from "../src/acp/telegramConfigCallback.js";
import { readModelPreference } from "../src/bridge.js";

function client() {
  return {
    capabilities: TELEGRAM_SURFACE_CAPABILITIES,
    sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 20 } }),
    sendChatAction: vi.fn(),
    sendPhoto: vi.fn(),
    sendDocument: vi.fn(),
    getUpdates: vi.fn(),
    setMyCommands: vi.fn(),
    answerCallbackQuery: vi.fn().mockResolvedValue({ ok: true }),
    editMessageText: vi.fn().mockResolvedValue({ ok: true }),
    deleteMessage: vi.fn().mockResolvedValue({ ok: true }),
  } as any;
}

function callback(data: string, fromId = 42) {
  return {
    update_id: 1,
    callback_query: {
      id: `cb-${data}`,
      data,
      from: { id: fromId },
      message: { message_id: 12, chat: { id: 100, type: "private" }, message_thread_id: 7 },
    },
  } as any;
}

function message(text: string, updateId = 2) {
  return {
    update_id: updateId,
    message: {
      message_id: 13 + updateId,
      chat: { id: 100, type: "supergroup" },
      from: { id: 42, first_name: "Test" },
      message_thread_id: 7,
      text,
    },
  } as any;
}

function antigravityEngine(db: any, telegram: any, runCli: any) {
  return new BridgeEngine({
    surfaceIdentity: "telegram:antigravity",
    kind: "antigravity",
    botConfig: { command: "agy", modelPreference: ["gemini-3.8-flash", "gemini-3.7-flash"] },
    allowedUserIds: new Set(["42"]),
    executionMode: "trusted",
    pollIntervalMs: 1,
    fullConfig: { bots: { antigravity: { command: "agy", modelPreference: ["gemini-3.8-flash", "gemini-3.7-flash"] } } } as any,
  }, db, telegram, { runCli });
}

function codexEngine(db: any, telegram: any, runCli: any) {
  return new BridgeEngine({
    surfaceIdentity: "telegram:interactive",
    kind: "codex",
    botConfig: { command: "codex", modelPreference: ["gpt-5.6"] },
    allowedUserIds: new Set(["42"]),
    executionMode: "trusted",
    pollIntervalMs: 1,
    fullConfig: {
      bots: {
        codex: { command: "codex", modelPreference: ["gpt-5.6"] },
        antigravity: { command: "agy", modelPreference: ["gemini-3.8-flash", "gemini-3.7-flash"] },
      },
    } as any,
  }, db, telegram, { runCli });
}

describe("unified Telegram callback ingress", () => {
  it("rejects raw legacy Antigravity model/effort callbacks as expired now that Agy is ACP-backed, while still routing queue callbacks", async () => {
    const db = openDb(":memory:");
    const telegram = client();
    const runCli = vi.fn();
    const engine = antigravityEngine(db, telegram, runCli);
    const messageDispatch = vi.fn();

    // ACP-backed providers (Agy included) only accept the bounded ACP config
    // callback token, not raw legacy "model:<bot>:<value>" callback data —
    // see engine.ts's isAcpBackedBot(this.kind) guard.
    await dispatchUnifiedTelegramUpdate(callback("model:antigravity:gemini-3.8-flash"), "100:7", "telegram:antigravity", engine, messageDispatch);
    expect(db.getSetting("antigravity")).toBeNull();
    expect(telegram.answerCallbackQuery).toHaveBeenCalledWith({
      callback_query_id: "cb-model:antigravity:gemini-3.8-flash",
      text: "This settings button has expired. Open the settings again.",
    });
    expect(telegram.editMessageText).not.toHaveBeenCalled();
    expect(messageDispatch).not.toHaveBeenCalled();
    expect(runCli).not.toHaveBeenCalled();

    await dispatchUnifiedTelegramUpdate(callback("effort:antigravity:high"), "100:7", "telegram:antigravity", engine, messageDispatch);
    expect(db.getSetting("effort:antigravity")).toBeNull();
    expect(telegram.answerCallbackQuery).toHaveBeenCalledWith({
      callback_query_id: "cb-effort:antigravity:high",
      text: "This settings button has expired. Open the settings again.",
    });
    expect(telegram.editMessageText).not.toHaveBeenCalled();
    expect(runCli).not.toHaveBeenCalled();

    await dispatchUnifiedTelegramUpdate(callback("queue_mode:queue"), "100:7", "telegram:antigravity", engine, messageDispatch);
    expect(db.getSetting(busyMessageModeSettingKey("telegram:antigravity", "100:7"))).toBe("queue");
    expect(telegram.answerCallbackQuery).toHaveBeenCalledWith({ callback_query_id: "cb-queue_mode:queue", text: "Busy-message mode: queue" });
    expect(telegram.editMessageText).toHaveBeenCalledTimes(1);
    expect(runCli).not.toHaveBeenCalled();
    db.close();
  });

  it("acknowledges stale model and effort callbacks after the active provider changes", async () => {
    const db = openDb(":memory:");
    const telegram = client();
    const runCli = vi.fn();
    const engine = codexEngine(db, telegram, runCli);
    const messageDispatch = vi.fn();
    db.setSetting("antigravity", "gemini-3.7-flash");
    db.setSetting("effort:antigravity", "medium");

    await dispatchUnifiedTelegramUpdate(callback("model:antigravity:gemini-3.8-flash"), "100:7", "telegram:interactive", engine, messageDispatch);
    expect(db.getSetting("antigravity")).toBe("gemini-3.7-flash");
    expect(telegram.answerCallbackQuery).toHaveBeenCalledWith({
      callback_query_id: "cb-model:antigravity:gemini-3.8-flash",
      text: "Stale model menu: active provider is codex. Reopen /models.",
    });
    expect(telegram.editMessageText).not.toHaveBeenCalled();

    await dispatchUnifiedTelegramUpdate(callback("effort:antigravity:high"), "100:7", "telegram:interactive", engine, messageDispatch);
    expect(db.getSetting("effort:antigravity")).toBe("medium");
    expect(telegram.answerCallbackQuery).toHaveBeenCalledWith({
      callback_query_id: "cb-effort:antigravity:high",
      text: "Stale effort menu: active provider is codex. Reopen /effort.",
    });
    expect(messageDispatch).not.toHaveBeenCalled();
    expect(runCli).not.toHaveBeenCalled();
    db.close();
  });

  it("keeps unauthorized stale callbacks behind the unified ingress authorization gate", async () => {
    const db = openDb(":memory:");
    const telegram = client();
    const runCli = vi.fn();
    const engine = codexEngine(db, telegram, runCli);
    const messageDispatch = vi.fn();
    const update = callback("model:antigravity:gemini-3.8-flash", 999);
    const allowedUserIds = new Set(["42"]);

    if (isAuthorizedInteractiveUpdate(update, allowedUserIds)) {
      await dispatchUnifiedTelegramUpdate(update, "100:7", "telegram:interactive", engine, messageDispatch);
    }

    expect(telegram.answerCallbackQuery).not.toHaveBeenCalled();
    expect(telegram.editMessageText).not.toHaveBeenCalled();
    expect(messageDispatch).not.toHaveBeenCalled();
    expect(runCli).not.toHaveBeenCalled();
    db.close();
  });

  it("completes callback and ordinary-message handling when no CLI is available", async () => {
    const telegram = client();
    const sendUnavailableMessage = vi.fn().mockResolvedValue(undefined);

    expect(await handleUnavailableCliUpdate(callback("model:antigravity:gemini-3.8-flash"), telegram, sendUnavailableMessage)).toBe(true);
    expect(telegram.answerCallbackQuery).toHaveBeenCalledWith({
      callback_query_id: "cb-model:antigravity:gemini-3.8-flash",
      text: "No CLI is currently available. Authenticate or install a CLI, then run /cli again.",
    });
    expect(sendUnavailableMessage).not.toHaveBeenCalled();

    const noChatCallback = callback("effort:antigravity:high");
    delete noChatCallback.callback_query.message;
    expect(await handleUnavailableCliUpdate(noChatCallback, telegram, sendUnavailableMessage)).toBe(true);
    expect(telegram.answerCallbackQuery).toHaveBeenCalledWith({
      callback_query_id: "cb-effort:antigravity:high",
      text: "No CLI is currently available. Authenticate or install a CLI, then run /cli again.",
    });

    const ordinaryUpdate = {
      update_id: 3,
      message: { message_id: 14, chat: { id: 100, type: "private" }, from: { id: 42 }, text: "hello" },
    } as any;
    expect(await handleUnavailableCliUpdate(ordinaryUpdate, telegram, sendUnavailableMessage)).toBe(true);
    expect(sendUnavailableMessage).toHaveBeenCalledWith(100, undefined);
    expect(telegram.answerCallbackQuery).toHaveBeenCalledTimes(2);
  });

  it("keeps ordinary messages on the neutral-turn dispatch path", async () => {
    const db = openDb(":memory:");
    const telegram = client();
    const engine = antigravityEngine(db, telegram, vi.fn());
    const messageDispatch = vi.fn().mockResolvedValue(undefined);
    const update = {
      update_id: 2,
      message: { message_id: 13, chat: { id: 100, type: "private" }, from: { id: 42 }, text: "hello" },
    } as any;

    await dispatchUnifiedTelegramUpdate(update, "100", "telegram:antigravity", engine, messageDispatch);
    expect(messageDispatch).toHaveBeenCalledOnce();
    expect(messageDispatch.mock.calls[0][0].text).toBe("hello");
    expect(messageDispatch.mock.calls[0][0].surfaceIdentity).toBe("telegram:antigravity");
    expect(telegram.answerCallbackQuery).not.toHaveBeenCalled();
    db.close();
  });

  it("does not drop a migrated-chat update that reuses an old message ID in the same lane", async () => {
    const db = openDb(":memory:");
    try {
      const surface = "telegram:interactive";
      const oldId = -111;
      const newId = -100222;
      const telegram = client();
      const engine = codexEngine(db, telegram, vi.fn());
      const addresses = new TelegramChatDestinations(db, surface);
      const stop = async (updateId: number, id: number, type: string) => {
        const update = {
          update_id: updateId,
          message: { message_id: 4, chat: { id, type }, from: { id: 42, first_name: "Owner" }, text: "/stop" },
        };
        const key = resolveAuthorizedTelegramChatKey(update, new Set(["42"]), addresses);
        expect(key).toBe(String(oldId));
        await dispatchUnifiedTelegramUpdate(update, key!, surface, engine, (turn) => engine.handleInteractiveTurn(turn));
      };

      await stop(1, oldId, "group");
      expect(addresses.record(oldId, newId)).toBe(true);
      await stop(2, newId, "supergroup");
      await stop(2, newId, "supergroup");
      expect(telegram.sendMessage.mock.calls.map(([body]: [{ chat_id: number }]) => body.chat_id)).toEqual([oldId, newId]);
    } finally {
      db.close();
    }
  });

  it("routes bot-qualified stop and cancel for the current Telegram bot through the canonical cancellation path", async () => {
    for (const [text, expected, updateId] of [
      ["/stop@CrawlerInteractiveBot", "/stop", 10],
      ["/cancel@crawlerinteractivebot", "/cancel", 11],
    ] as const) {
      const db = openDb(":memory:");
      const telegram = client();
      const runCli = vi.fn();
      const engine = codexEngine(db, telegram, runCli);
      const targetedUpdate = targetTelegramAbortUpdate(message(text, updateId), "crawlerinteractivebot");

      expect(targetedUpdate?.message?.text).toBe(expected);
      await dispatchUnifiedTelegramUpdate(
        targetedUpdate!,
        "100:7",
        "telegram:interactive",
        engine,
        async (turn: any) => engine.handleInteractiveTurn(turn),
      );

      expect(telegram.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        text: expect.stringContaining("aborted"),
        message_thread_id: "7",
      }));
      expect(runCli).not.toHaveBeenCalled();
      db.close();
    }
  });

  it("ignores qualified stop and cancel commands not proven to target this Telegram bot", () => {
    for (const [text, botUsername, updateId] of [
      ["/stop@SomeOtherBot", "crawlerinteractivebot", 12],
      ["/cancel@SomeOtherBot", "crawlerinteractivebot", 13],
      ["/stop@CrawlerInteractiveBot", undefined, 14],
      // #972: /reset aborts the active Run, so another bot's reset must not reach this one.
      ["/reset@OtherBot", "crawlerinteractivebot", 15],
    ] as const) {
      expect(targetTelegramAbortUpdate(message(text, updateId), botUsername)).toBeNull();
    }
    expect(targetTelegramAbortUpdate(message("/reset@CrawlerInteractiveBot", 16), "crawlerinteractivebot")?.message?.text).toBe("/reset");
  });

  it("paginates and selects OpenRouter models over Telegram callbacks after hydrating persisted snapshot", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    clearAcpSessionConfigSnapshot("opencode");
    const db = openDb(":memory:");
    const telegram = client();
    const runCli = vi.fn();
    const engine = new BridgeEngine({
      surfaceIdentity: "telegram:interactive",
      kind: "opencode",
      botConfig: { command: "opencode", modelPreference: [] },
      allowedUserIds: new Set(["42"]),
      executionMode: "trusted",
      pollIntervalMs: 1,
      fullConfig: { bots: { opencode: { command: "opencode", modelPreference: [] } } } as any,
    }, db, telegram, { runCli });
    const messageDispatch = vi.fn();

    try {
      const options = [
        { value: "openrouter/openrouter/free", name: "openrouter/Free Models Router" },
        { value: "openrouter/openrouter/auto", name: "openrouter/Auto Router" },
        { value: "openai/native-model", name: "Native Model" },
        ...Array.from({ length: 23 }, (_, i) => ({
          value: `openrouter/anthropic/claude-model-${String(i).padStart(2, "0")}`,
          name: `openrouter/Claude Model ${String(i).padStart(2, "0")}`,
        })),
      ];
      // Persist only in SQLite (simulating a cold process restart with empty in-memory cache).
      persistAcpSessionConfigSnapshot(db, "opencode", [{
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        options,
      }]);

      const page2Cb = buildAcpTelegramModelPageCallbackData("opencode", 1)!;
      await dispatchUnifiedTelegramUpdate(callback(page2Cb), "100:7", "telegram:interactive", engine, messageDispatch);

      expect(telegram.answerCallbackQuery).toHaveBeenCalledWith({ callback_query_id: `cb-${page2Cb}` });
      expect(telegram.editMessageText).toHaveBeenCalledTimes(1);
      const page2Edit = telegram.editMessageText.mock.calls[0][0];
      expect(page2Edit.text).toContain("page 2/3");
      expect(page2Edit.text.length).toBeLessThan(4096);
      const page2Rows = page2Edit.reply_markup.inline_keyboard as Array<Array<{ text: string; callback_data: string }>>;
      expect(page2Rows.length).toBeLessThanOrEqual(11);
      expect(page2Rows.at(-1)?.map((b) => b.callback_data)).toEqual(["acpmp:opencode:0", "acpmp:opencode:2"]);

      // Select a model from page 2.
      const chosenValue = "openrouter/anthropic/claude-model-10";
      const selectCb = buildAcpTelegramConfigCallbackData("opencode", "model", chosenValue);
      await dispatchUnifiedTelegramUpdate(callback(selectCb), "100:7", "telegram:interactive", engine, messageDispatch);

      expect(readModelPreference(db, "opencode", { surfaceIdentity: "telegram:interactive", chatKey: "100:7" }).value).toBe(chosenValue);
      expect(telegram.editMessageText).toHaveBeenCalledTimes(2);
      const selectEdit = telegram.editMessageText.mock.calls[1][0];
      expect(selectEdit.text).toContain("page 2/3");
      expect(selectEdit.text.length).toBeLessThan(4096);
      const selectButtons = (selectEdit.reply_markup.inline_keyboard as Array<Array<{ text: string }>>).flat();
      expect(selectButtons.some((b) => b.text === "✓ Claude Model 10 (Check pricing)")).toBe(true);
      expect(telegram.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        text: expect.stringContaining(chosenValue),
      }));

      // Reject provider-default and non-OpenRouter callbacks in OpenRouter mode.
      for (const forbiddenCb of [
        buildAcpTelegramConfigCallbackData("opencode", "model", null),
        buildAcpTelegramConfigCallbackData("opencode", "model", "openai/native-model"),
      ]) {
        await dispatchUnifiedTelegramUpdate(callback(forbiddenCb), "100:7", "telegram:interactive", engine, messageDispatch);
        expect(telegram.answerCallbackQuery).toHaveBeenLastCalledWith({
          callback_query_id: `cb-${forbiddenCb}`,
          text: "OpenRouter requires selecting an advertised OpenRouter model. Run /models again.",
        });
      }
      expect(readModelPreference(db, "opencode", { surfaceIdentity: "telegram:interactive", chatKey: "100:7" }).value).toBe(chosenValue);

      // Switching active provider makes old OpenCode ACP pagination/model buttons stale.
      const otherEngine = codexEngine(db, telegram, runCli);
      await dispatchUnifiedTelegramUpdate(callback(page2Cb), "100:7", "telegram:interactive", otherEngine, messageDispatch);
      expect(telegram.answerCallbackQuery).toHaveBeenLastCalledWith({
        callback_query_id: `cb-${page2Cb}`,
        text: "Stale model menu: active provider is codex. Reopen /models.",
      });
    } finally {
      clearAcpSessionConfigSnapshot("opencode");
      vi.unstubAllEnvs();
      db.close();
    }
  });
});
