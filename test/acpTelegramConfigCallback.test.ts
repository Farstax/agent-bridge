import { afterEach, describe, expect, it } from "vitest";
import {
  clearAcpSessionConfigSnapshot,
  replaceAcpSessionConfigSnapshot,
} from "../src/acp/sessionConfig.js";
import { buildModelKeyboard, applyInteractiveModelControl, readModelPreference } from "../src/bridge.js";
import { discordModelComponents, resolveDiscordModelControl } from "../src/discord.js";
import { openDb } from "../src/db.js";
import { buildEffortKeyboard } from "../src/effort.js";
import {
  buildAcpTelegramConfigCallbackData,
  buildAcpTelegramModelPageCallbackData,
  resolveAcpTelegramConfigCallback,
  resolveAcpTelegramModelPageCallback,
} from "../src/acp/telegramConfigCallback.js";

describe("ACP Telegram config callbacks", () => {
  afterEach(() => {
    clearAcpSessionConfigSnapshot("claude");
    clearAcpSessionConfigSnapshot("codex");
  });

  it("fits opaque value, default and longest supported page/filter IDs into Discord's component limit", () => {
    const encoded = [
      buildAcpTelegramConfigCallbackData("custom-acp", "model", "opaque:" + "x".repeat(400)),
      buildAcpTelegramConfigCallbackData("custom-acp", "model", null),
      buildAcpTelegramModelPageCallbackData("custom-acp", 123, "x".repeat(43))!,
    ];
    const rows = discordModelComponents({ inline_keyboard: encoded.map(callback_data => [{ text: "x".repeat(150), callback_data }]) }, "fixture", "a", "c");
    const controls = rows.flatMap(row => row.components);
    expect(controls.every(control => control.custom_id.length <= 100 && control.label.length <= 80)).toBe(true);
    expect(controls.map(control => resolveDiscordModelControl(control.custom_id, "fixture", "a", "c"))).toEqual(encoded);
  });

  it("shares current Claude catalogue selection with scoped Discord controls and rejects stale/provider/actor choices", () => {
    const db = openDb(":memory:");
    const identity = { surfaceIdentity: "discord:interactive", chatKey: "123" };
    const option = { id: "model", category: "model", type: "select" as const, currentValue: "first", options: [{ value: "first", name: "First" }, { value: "second", name: "Second" }] };
    try {
      replaceAcpSessionConfigSnapshot("claude", [option]);
      const controls = discordModelComponents(buildModelKeyboard("claude", []), "test", "actor", "123").flatMap(row => row.components);
      const button = controls.find(item => item.label === "Second")!;
      expect(resolveDiscordModelControl(button.custom_id, "test", "other", "123")).toBeNull();
      const data = resolveDiscordModelControl(button.custom_id, "test", "actor", "123")!;
      expect(applyInteractiveModelControl(db, "codex", identity, data)).toHaveProperty("error");
      expect(applyInteractiveModelControl(db, "claude", identity, data)).toMatchObject({ selected: "second" });
      expect(readModelPreference(db, "claude", identity).value).toBe("second");
      expect(readModelPreference(db, "claude", { ...identity, chatKey: "456" }).value).toBeNull();
      replaceAcpSessionConfigSnapshot("claude", [{ ...option, options: [option.options[0]] }]);
      expect(applyInteractiveModelControl(db, "claude", identity, data)).toHaveProperty("error");
      expect(readModelPreference(db, "claude", identity).value).toBe("second");
      const reset = controls.find(item => item.label.includes("Use provider default"))!;
      expect(applyInteractiveModelControl(db, "claude", identity, resolveDiscordModelControl(reset.custom_id, "test", "actor", "123")!)).toMatchObject({ selected: null });
      expect(readModelPreference(db, "claude", identity).providerDefault).toBe(true);
    } finally { db.close(); }
  });

  it("keeps opaque reset-like and long model values out of callback_data", () => {
    const longValue = `provider:${"x".repeat(200)}:reset`;
    replaceAcpSessionConfigSnapshot("claude", [{
      id: "model",
      category: "model",
      type: "select",
      currentValue: "reset",
      options: [
        { value: "reset", name: "Literal reset" },
        { value: longValue, name: "Long value" },
      ],
    }]);

    const keyboard = buildModelKeyboard("claude", [], "reset");
    const callbacks = keyboard.inline_keyboard.flat()
      .map((button: { callback_data: string }) => button.callback_data);

    expect(callbacks.every((value: string) => Buffer.byteLength(value, "utf8") <= 64)).toBe(true);
    expect(callbacks.every((value: string) => !value.includes(longValue))).toBe(true);

    const literalReset = buildAcpTelegramConfigCallbackData("claude", "model", "reset");
    const providerDefault = buildAcpTelegramConfigCallbackData("claude", "model", null);
    expect(literalReset).not.toBe(providerDefault);
    expect(resolveAcpTelegramConfigCallback(literalReset)).toMatchObject({
      providerId: "claude",
      category: "model",
      useProviderDefault: false,
      value: "reset",
    });
    expect(resolveAcpTelegramConfigCallback(
      buildAcpTelegramConfigCallbackData("claude", "model", longValue),
    )?.value).toBe(longValue);
  });

  it("resolves effort values only from the encoded provider live catalogue", () => {
    replaceAcpSessionConfigSnapshot("claude", [{
      id: "effort",
      category: "thought_level",
      type: "select",
      currentValue: "adaptive",
      options: [{ value: "adaptive", name: "Adaptive" }],
    }]);
    replaceAcpSessionConfigSnapshot("codex", [{
      id: "effort",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: [{ value: "high", name: "High" }],
    }]);

    const claudeCallback = buildAcpTelegramConfigCallbackData("claude", "thought_level", "adaptive");
    expect(resolveAcpTelegramConfigCallback(claudeCallback)).toMatchObject({
      providerId: "claude",
      category: "thought_level",
      useProviderDefault: false,
      value: "adaptive",
    });

    const token = claudeCallback.split(":").at(-1);
    expect(resolveAcpTelegramConfigCallback(`acpe:codex:${token}`)).toMatchObject({
      providerId: "codex",
      category: "thought_level",
      useProviderDefault: false,
      value: null,
    });

    const keyboard = buildEffortKeyboard("claude", "adaptive");
    for (const button of keyboard.inline_keyboard.flat()) {
      expect(Buffer.byteLength(button.callback_data, "utf8")).toBeLessThanOrEqual(64);
    }
  });

  it("fails stale value callbacks closed while provider-default remains available", () => {
    replaceAcpSessionConfigSnapshot("claude", [{
      id: "model",
      category: "model",
      type: "select",
      currentValue: "sonnet",
      options: [{ value: "sonnet", name: "Sonnet" }],
    }]);
    const staleCallback = buildAcpTelegramConfigCallbackData("claude", "model", "sonnet");

    replaceAcpSessionConfigSnapshot("claude", [{
      id: "model",
      category: "model",
      type: "select",
      currentValue: "opus",
      options: [{ value: "opus", name: "Opus" }],
    }]);

    expect(resolveAcpTelegramConfigCallback(staleCallback)).toMatchObject({
      providerId: "claude",
      category: "model",
      useProviderDefault: false,
      value: null,
    });
    expect(resolveAcpTelegramConfigCallback(
      buildAcpTelegramConfigCallbackData("claude", "model", null),
    )).toEqual({
      providerId: "claude",
      category: "model",
      useProviderDefault: true,
      value: null,
    });
  });

  it("encodes and decodes bounded /models pagination callbacks including filters with colons", () => {
    const plain = buildAcpTelegramModelPageCallbackData("opencode", 2);
    expect(plain).toBe("acpmp:opencode:2");
    expect(resolveAcpTelegramModelPageCallback(plain!)).toEqual({
      providerId: "opencode",
      page: 2,
      filter: "",
    });

    const filtered = buildAcpTelegramModelPageCallbackData("opencode", 1, "  google   :free ");
    expect(filtered).toBe("acpmp:opencode:1:google :free");
    expect(Buffer.byteLength(filtered!, "utf8")).toBeLessThanOrEqual(64);
    expect(resolveAcpTelegramModelPageCallback(filtered!)).toEqual({
      providerId: "opencode",
      page: 1,
      filter: "google :free",
    });

    expect(buildAcpTelegramModelPageCallbackData("opencode", 1, "x".repeat(60))).toBeNull();
    expect(buildAcpTelegramModelPageCallbackData("opencode", -1)).toBeNull();
    expect(resolveAcpTelegramModelPageCallback("acpmp:opencode:notanumber")).toBeNull();
    expect(resolveAcpTelegramModelPageCallback("acpmp::1")).toBeNull();
  });
});
