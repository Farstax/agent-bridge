import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openDb } from "../src/db.js";
import { buildCliInvocation, runProviderInvocation } from "../src/cli.js";
import { acpTurnResultToCliResult, runAcpProviderTurn } from "../src/providers/acpRuntime.js";
import { codexAcpChildAuthEnv, codexAcpPolicy, initialAgentMode } from "../src/providers/codexAcpPolicy.js";
import { createCodexAcpAnswerPreview } from "../src/providers/codexAcpAnswerPreview.js";
import { bridgeInitializeRequest, BRIDGE_ACP_CLIENT_CAPABILITIES } from "../src/acp/capabilities.js";
import { abortCliProcess, isChildRunning } from "../src/cliSupervisor.js";
import { liveDeliveryText } from "../src/acp/index.js";
import {
  isInvalidProviderSessionError,
  lookupEngineProviderSession,
  persistEngineProviderSession,
} from "../src/engine.js";
import { verifyProviderApiKey } from "../src/providers/apiKeyAuth.js";
import { discoverAcpProviderConfig } from "../src/providers/acpConfigDiscovery.js";
import { readProviderFailureEvidence } from "../src/providers/failureEvidence.js";

const fakeAgent = fileURLToPath(new URL("./support/fakeAcpAgent.ts", import.meta.url));

const runTurn = (
  request: Parameters<typeof runAcpProviderTurn>[1],
  cwd: string,
  options: Parameters<typeof runAcpProviderTurn>[3],
  identities: Parameters<typeof runAcpProviderTurn>[4],
) => runAcpProviderTurn("codex", request, cwd, options, identities);

const toCliResult = (result: Parameters<typeof acpTurnResultToCliResult>[1]) =>
  acpTurnResultToCliResult("codex", result, codexAcpPolicy);

describe("Codex ACP AIR phase negotiation", () => {
  it("advertises the minimal AIR extension only to Codex", () => {
    expect(bridgeInitializeRequest("codex").clientCapabilities).toEqual({
      ...BRIDGE_ACP_CLIENT_CAPABILITIES,
      _meta: { jetbrains: { air: { version: 1, capabilities: [] } } },
    });
    expect(bridgeInitializeRequest("claude").clientCapabilities).toEqual(BRIDGE_ACP_CLIENT_CAPABILITIES);
    expect(bridgeInitializeRequest("grok").clientCapabilities).toEqual(BRIDGE_ACP_CLIENT_CAPABILITIES);
    expect(bridgeInitializeRequest().clientCapabilities).toEqual(BRIDGE_ACP_CLIENT_CAPABILITIES);
  });
});

describe("Codex ACP provisional answer classification", () => {
  function event({
    channel = "live",
    sessionUpdate = "agent_message_chunk",
    text = "",
    messageId,
    acpSessionId = "acp-1",
    sessionId = "acp-1",
    presentationSuppressed = false,
    updateMeta,
    notificationMeta,
  }: {
    channel?: "live" | "replay";
    sessionUpdate?: string;
    text?: string;
    messageId?: string;
    acpSessionId?: string;
    sessionId?: string;
    presentationSuppressed?: boolean;
    updateMeta?: unknown;
    notificationMeta?: unknown;
  }) {
    const update: any = sessionUpdate === "agent_message_chunk" || sessionUpdate === "agent_thought_chunk"
      ? { sessionUpdate, content: { type: "text", text } }
      : { sessionUpdate, text };
    if (messageId !== undefined) update.messageId = messageId;
    if (updateMeta !== undefined) update._meta = updateMeta;
    const notification: any = { sessionId, update };
    if (notificationMeta !== undefined) notification._meta = notificationMeta;
    return { kind: "session_update" as const, channel, acpSessionId, presentationSuppressed, notification } as any;
  }

  function previewCollector(secrets: string[] = []) {
    const chunks: string[] = [];
    const commentary: string[] = [];
    const records: Array<{ text: string; key?: string }> = [];
    const preview = createCodexAcpAnswerPreview((text) => chunks.push(text), secrets, (text, key) => {
      commentary.push(text);
      records.push({ text, key });
    });
    return { chunks, commentary, records, preview };
  }

  it("previews unphased live agent messages", () => {
    const { chunks, preview } = previewCollector();
    preview.observe(event({ text: "hello" }));
    preview.finish("end_turn");
    expect(chunks.join("")).toBe("hello");
  });

  it("previews explicit final_answer chunks", () => {
    const { chunks, preview } = previewCollector();
    preview.observe(event({ text: "answer", updateMeta: { codex: { phase: "final_answer" } } }));
    preview.finish("end_turn");
    expect(chunks.join("")).toBe("answer");
  });

  it("emits only explicitly classified commentary separately from final answers", () => {
    const { chunks, commentary, preview } = previewCollector();
    preview.observe(event({ text: "Reading the router configuration.", updateMeta: { codex: { phase: "commentary" } } }));
    preview.observe(event({ text: "private thought", sessionUpdate: "agent_thought_chunk" }));
    preview.observe(event({ text: "unclassified" }));
    preview.observe(event({ text: "final answer", updateMeta: { codex: { phase: "final_answer" } } }));
    preview.finish("end_turn");
    expect(commentary.join("\n")).toBe("Reading the router configuration.");
    expect(chunks.join("" )).toBe("final answer");
  });

  it("classifies adapter-shaped AIR commentary across tool boundaries without previewing tools", () => {
    const { chunks, commentary, preview } = previewCollector();
    const air = (phase: string) => ({ jetbrains: { air: { version: 1, phase } } });
    preview.observe(event({ text: "Checking workspace.", updateMeta: air("commentary") }));
    preview.observe(event({ sessionUpdate: "tool_call", text: "sensitive tool input" }));
    preview.observe(event({ text: "Confirming result.", updateMeta: air("commentary") }));
    preview.observe(event({ text: "Verified result.", updateMeta: air("final_answer") }));
    preview.finish("end_turn");
    expect(commentary.at(-1)).toBe("Confirming result.");
    expect(chunks.join("")).toBe("Verified result.");
    expect(commentary.join(" ")).not.toContain("sensitive tool input");
  });

  it("streams seven independent, individually keyed Codex progress messages before one final", () => {
    const { chunks, records, preview } = previewCollector();
    const air = (phase: string) => ({ jetbrains: { air: { version: 1, phase } } });
    const messages = [
      "Checking UTC time.", "Listing workspace entries.", "Counting directories.",
      "Finding the README.", "Reading the README.", "Checking file totals.",
      "Preparing the summary.",
    ];
    for (const [i, message] of messages.entries()) {
      const messageId = "codex-progress-" + (i + 1);
      const mid = Math.floor(message.length / 2);
      preview.observe(event({ messageId, text: message.slice(0, mid), updateMeta: air("commentary") }));
      preview.observe(event({ messageId, text: message.slice(mid), updateMeta: air("commentary") }));
      preview.observe(event({ sessionUpdate: "tool_call", text: "tool output must never appear" }));
    }
    preview.observe(event({ messageId: "codex-final", text: "Verified summary.", updateMeta: air("final_answer") }));
    preview.finish("end_turn");

    const lastByKey = new Map(records.map(({ text, key }) => [key, text]));
    expect([...lastByKey.values()]).toEqual(messages);
    expect([...lastByKey.keys()]).toHaveLength(7);
    expect(records.every(({ text }) => text.length > 0 && text.length <= 280
      && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(text))).toBe(true);
    expect(records.some(({ text }) => text.includes("tool output"))).toBe(false);
    expect(chunks.join("")).toBe("Verified summary.");
  });

  it("does not flush partial secret prefixes across commentary message boundaries", () => {
    const { records, preview } = previewCollector(["secret-credential-123"]);
    const air = { jetbrains: { air: { version: 1, phase: "commentary" } } };
    preview.observe(event({ messageId: "one", text: "Preparing secret-", updateMeta: air }));
    preview.observe(event({ sessionUpdate: "tool_call", text: "tool" }));
    preview.observe(event({ messageId: "two", text: "Next safe update.", updateMeta: air }));
    preview.finish("end_turn");
    expect(records.at(-1)?.text).toBe("Next safe update.");
    expect(records.map(({ text }) => text).join(" ")).not.toContain("secret-");
  });

  it("fails closed for malformed or conflicting AIR phase metadata", () => {
    for (const meta of [
      { jetbrains: { air: { version: 2, phase: "commentary" } } },
      { jetbrains: { air: { version: 1, phase: "unknown" } } },
      { jetbrains: { air: "malformed" } },
      { jetbrains: "malformed" },
      { jetbrains: { air: { version: 1, phase: "commentary" } }, codex: { phase: "commentary" } },
    ]) {
      const { chunks, commentary, preview } = previewCollector();
      preview.observe(event({ text: "untrusted", updateMeta: meta }));
      preview.observe(event({ text: "unphased after marker" }));
      preview.finish("end_turn");
      expect(commentary).toEqual([]);
      expect(chunks.join("")).toBe("");
    }
  });

  it("rejects commentary outside the unsuppressed root live session", () => {
    const { commentary, preview } = previewCollector();
    const meta = { codex: { phase: "commentary" } };
    preview.observe(event({ text: "replay", channel: "replay", updateMeta: meta }));
    preview.observe(event({ text: "child", sessionId: "acp-child", updateMeta: meta }));
    preview.observe(event({ text: "suppressed", presentationSuppressed: true, updateMeta: meta }));
    preview.finish("end_turn");
    expect(commentary).toEqual([]);
  });

  it("redacts secrets from commentary across chunk boundaries and drops it on cancellation", () => {
    const secret = "commentary-split-secret-123";
    const { commentary, preview } = previewCollector([secret]);
    preview.observe(event({ text: "Safe commentary-split-", updateMeta: { codex: { phase: "commentary" } } }));
    preview.observe(event({ text: "secret-", updateMeta: { codex: { phase: "commentary" } } }));
    preview.observe(event({ text: "123 end", updateMeta: { codex: { phase: "commentary" } } }));
    preview.finish("end_turn");
    expect(commentary.at(-1)).toBe("Safe [REDACTED_PROVIDER_CREDENTIAL] end");
    expect(commentary.join(" ")).not.toContain(secret);

    const cancelled = previewCollector(["secret"]);
    cancelled.preview.observe(event({ text: "sec", updateMeta: { codex: { phase: "commentary" } } }));
    cancelled.preview.finish("cancelled");
    expect(cancelled.commentary).toEqual([]);
  });

  it("suppresses commentary and unphased chunks after phase semantics begin", () => {
    const { chunks, preview } = previewCollector();
    preview.observe(event({ text: "thinking", updateMeta: { codex: { phase: "commentary" } } }));
    preview.observe(event({ text: "ambiguous" }));
    preview.observe(event({ text: "answer", updateMeta: { codex: { phase: "final_answer" } } }));
    preview.finish("end_turn");
    expect(chunks.join("")).toBe("answer");
  });

  it("fails closed for malformed scalar, null, and misplaced Codex markers", () => {
    for (const marked of [
      event({ text: "scalar", updateMeta: { codex: "bad" } }),
      event({ text: "null", updateMeta: { codex: null } }),
      event({ text: "null-phase", updateMeta: { codex: { phase: null } } }),
      event({ text: "scalar-phase", updateMeta: { codex: { phase: 7 } } }),
      event({ text: "unknown-phase", updateMeta: { codex: { phase: "unknown" } } }),
      event({ text: "misplaced", notificationMeta: { codex: { phase: "final_answer" } } }),
    ]) {
      const { chunks, preview } = previewCollector();
      preview.observe(marked);
      preview.observe(event({ text: "later-unphased" }));
      preview.finish("end_turn");
      expect(chunks.join("")).toBe("");
    }
  });

  it("never previews thought, replay, tool, status, or progress events", () => {
    const { chunks, preview } = previewCollector();
    preview.observe(event({ sessionUpdate: "agent_thought_chunk", text: "secret thought" }));
    preview.observe(event({ channel: "replay", text: "old answer" }));
    preview.observe(event({ sessionUpdate: "tool_call", text: "tool output" }));
    preview.observe(event({ sessionUpdate: "plan", text: "status" }));
    preview.finish("end_turn");
    expect(chunks.join("")).toBe("");
  });

  it("suppresses unphased messages after a phase marker on a non-answer update", () => {
    const { chunks, preview } = previewCollector();
    preview.observe(event({
      sessionUpdate: "agent_thought_chunk",
      text: "thought",
      updateMeta: { codex: { phase: "commentary" } },
    }));
    preview.observe(event({ text: "ambiguous unphased message" }));
    preview.finish("end_turn");
    expect(chunks.join("")).toBe("");
  });

  it("does not suppress unphased answers after unrelated Codex session metadata", () => {
    const { chunks, preview } = previewCollector();
    preview.observe(event({ sessionUpdate: "session_info_update", updateMeta: { codex: { threadId: "metadata-only" } } }));
    preview.observe(event({ text: "visible answer" }));
    preview.finish("end_turn");
    expect(chunks.join("")).toBe("visible answer");
  });

  it("redacts secrets split across multiple answer deltas", () => {
    const secret = "split-secret-123";
    const { chunks, preview } = previewCollector([secret]);
    preview.observe(event({ text: "safe split-" }));
    preview.observe(event({ text: "secret-" }));
    preview.observe(event({ text: "123 done" }));
    preview.finish("end_turn");
    expect(chunks.join("")).toBe("safe [REDACTED_PROVIDER_CREDENTIAL] done");
    expect(chunks.join("")).not.toContain(secret);
  });

  it("does not flush buffered provisional text on provider cancellation", () => {
    const { chunks, preview } = previewCollector(["secret"]);
    preview.observe(event({ text: "sec" }));
    preview.finish("cancelled");
    expect(chunks.join("")).toBe("");
  });
});

describe("Codex ACP invocation", () => {
  it("auto-authenticates the ACP adapter from a workspace-local CODEX_API_KEY", () => {
    expect(codexAcpChildAuthEnv({ CODEX_API_KEY: "sk-test" })).toEqual({
      DEFAULT_AUTH_REQUEST: JSON.stringify({ methodId: "api-key" }),
    });
    expect(codexAcpChildAuthEnv({
      CODEX_API_KEY: "sk-test",
      DEFAULT_AUTH_REQUEST: JSON.stringify({ methodId: "chatgpt" }),
    })).toEqual({});
    expect(codexAcpChildAuthEnv({})).toEqual({});
  });

  it("builds an ACP stdio invocation instead of codex exec JSONL", () => {
    process.env.CODEX_ACP_COMMAND = "codex-acp";
    try {
      const inv = buildCliInvocation({
        bot: "codex",
        prompt: "hi",
        sessionId: "acp-sess-1",
        command: "codex",
        model: "gpt-5.6-luna",
        executionMode: "trusted",
      });
      expect(inv.transport).toBe("acp-stdio");
      expect(inv.command).toBe("codex-acp");
      expect(inv.args).toEqual([]);
      expect(inv.nativeSessionMode).toBe("resume");
      expect(inv.args.join(" ")).not.toContain("exec");
    } finally {
      delete process.env.CODEX_ACP_COMMAND;
    }
  });

  it("fails closed on toolMode \"none\" instead of weakening to ACP read-only", () => {
    process.env.CODEX_ACP_COMMAND = "codex-acp";
    try {
      expect(() => buildCliInvocation({
        bot: "codex",
        prompt: "hi",
        sessionId: null,
        command: "codex",
        toolMode: "none",
      })).toThrow(/tool-free/i);
    } finally {
      delete process.env.CODEX_ACP_COMMAND;
    }
  });
});

describe("Codex ACP phase-aware final delivery", () => {
  function fixture(
    updates: Array<{ channel: "live" | "replay"; phase?: "commentary" | "final_answer" | "bogus"; metaStyle?: "air" | "legacy"; omitMeta?: boolean; text: string }>,
    stopReason = "end_turn",
  ): Parameters<typeof toCliResult>[0] {
    const observed = updates.map((u) => ({
      channel: u.channel,
      notification: {
        sessionId: "acp-sess-1",
        update: {
          sessionUpdate: "agent_message_chunk" as const,
          content: { type: "text" as const, text: u.text },
          ...(u.phase !== undefined ? {
            _meta: u.metaStyle === "air"
              ? { jetbrains: { air: { version: 1, phase: u.phase } } }
              : { codex: { phase: u.phase } },
          } : {}),
        },
      },
    }));
    const liveText = observed.filter((u) => u.channel === "live").map((u) => u.notification.update.content.text).join("");
    return {
      conversationId: "conv-1",
      runId: "run-1",
      acpSessionId: "acp-sess-1",
      sessionMode: "fresh",
      stopReason,
      liveText,
      events: [],
      updates: observed,
      initialize: { protocolVersion: 1, agentCapabilities: {} } as any,
    } as any;
  }

  it("selects only the final answer for real adapter-shaped AIR metadata", () => {
    const result = fixture([
      { channel: "live", phase: "commentary", text: "Checking...", metaStyle: "air" },
      { channel: "live", phase: "final_answer", text: "Verified.", metaStyle: "air" },
    ]);
    expect(toCliResult(result).text).toBe("Verified.");
  });

  it("fails closed when AIR metadata is malformed and no final_answer follows", () => {
    const invalid = fixture([{ channel: "live", text: "preliminary update" }]) as any;
    invalid.updates[0].notification.update._meta = { jetbrains: { air: { version: 9, phase: "commentary" } } };
    expect(() => toCliResult(invalid)).toThrow(/final_answer/);
  });

  it("excludes commentary-phase chunks from the final delivered answer", () => {
    const result = toCliResult(fixture([
      { channel: "live", phase: "commentary", text: "thinking out loud..." },
      { channel: "live", phase: "final_answer", text: "the real answer" },
    ]));
    expect(result.text).toBe("the real answer");
    expect(result.text).not.toContain("thinking out loud");
  });

  it("preserves order and separates final_answer chunks across a commentary phase change", () => {
    const result = toCliResult(fixture([
      { channel: "live", phase: "commentary", text: "planning..." },
      { channel: "live", phase: "final_answer", text: "part one. " },
      { channel: "live", phase: "commentary", text: "more thinking..." },
      { channel: "live", phase: "final_answer", text: "part two." },
    ]));
    expect(result.text).toBe("part one. \n\npart two.");
  });

  it("concatenates adjacent final_answer fragments byte-for-byte", () => {
    const result = toCliResult(fixture([
      { channel: "live", phase: "final_answer", text: "Hel" },
      { channel: "live", phase: "final_answer", text: "lo, world." },
    ]));
    expect(result.text).toBe("Hello, world.");
  });

  it("keeps concatenating all live text when the agent supplies no Codex phase metadata", () => {
    const result = toCliResult(fixture([
      { channel: "live", text: "part one " },
      { channel: "live", text: "part two" },
    ]));
    expect(result.text).toBe("part one part two");
  });

  it("fails closed instead of leaking commentary when a phase-aware turn never emits a final_answer chunk", () => {
    expect(() => toCliResult(fixture([
      { channel: "live", phase: "commentary", text: "only commentary, no final_answer phase" },
    ]))).toThrow(/final_answer/);
  });

  it("fails closed on a malformed phase value within an otherwise phase-aware turn", () => {
    expect(() => toCliResult(fixture([
      { channel: "live", phase: "bogus" as any, text: "unrecognized phase value" },
    ]))).toThrow(/final_answer/);
  });

  it("fails closed when update._meta.codex is a malformed scalar", () => {
    const malformed = fixture([{ channel: "live", text: "commentary that must not be promoted" }]) as any;
    malformed.updates[0].notification.update._meta = { codex: "malformed" };
    expect(() => toCliResult(malformed)).toThrow(/final_answer/);
  });

  it("fails closed when update._meta.codex is explicitly null", () => {
    const malformed = fixture([{ channel: "live", text: "commentary that must not be promoted" }]) as any;
    malformed.updates[0].notification.update._meta = { codex: null };
    expect(() => toCliResult(malformed)).toThrow(/final_answer/);
  });

  it("fails closed when Codex phase metadata is misplaced on the notification envelope", () => {
    const malformed = fixture([{ channel: "live", text: "commentary that must not be promoted" }]) as any;
    malformed.updates[0].notification._meta = { codex: { phase: "commentary" } };
    expect(() => toCliResult(malformed)).toThrow(/final_answer/);
  });

  it("excludes a chunk with no phase metadata inside an otherwise phase-aware turn", () => {
    const result = toCliResult(fixture([
      { channel: "live", omitMeta: true, text: "no phase tag on this one" },
      { channel: "live", phase: "final_answer", text: "the real answer" },
    ]));
    expect(result.text).toBe("the real answer");
  });

  it("still excludes replayed history regardless of phase metadata", () => {
    const result = toCliResult(fixture([
      { channel: "replay", phase: "final_answer", text: "replayed old answer" },
      { channel: "live", phase: "final_answer", text: "current answer" },
    ]));
    expect(result.text).toBe("current answer");
  });

  it("resolves without throwing on ACP semantic cancellation even with no valid final_answer, and propagates stopReason", () => {
    const result = toCliResult(fixture([
      { channel: "live", phase: "commentary", text: "cut off mid-thought" },
    ], "cancelled"));
    expect(result.text).toBe("");
    expect(result.stopReason).toBe("cancelled");
  });

  it("propagates a non-cancelled stopReason onto the CliResult", () => {
    const result = toCliResult(fixture([{ channel: "live", text: "hi" }], "max_tokens"));
    expect(result.stopReason).toBe("max_tokens");
  });
});

describe("Codex ACP authority mapping", () => {
  it("maps Bridge safe authority to Codex ACP read-only, never the self-approving \"agent\" mode", () => {
    expect(initialAgentMode({ executionMode: "safe", toolMode: "default" })).toBe("read-only");
  });

  it("maps Bridge trusted authority to Codex ACP full access", () => {
    expect(initialAgentMode({ executionMode: "trusted", toolMode: "default" })).toBe("agent-full-access");
  });

  it("fails closed for toolMode \"none\" in either execution mode", () => {
    expect(() => initialAgentMode({ executionMode: "safe", toolMode: "none" })).toThrow(/tool-free/i);
    expect(() => initialAgentMode({ executionMode: "trusted", toolMode: "none" })).toThrow(/tool-free/i);
  });
});

describe("ACP session persistence", () => {
  it("round-trips the mapping through SQLite and a reopened database", () => {
    const db = openDb(":memory:");
    db.putAcpSessionBinding({ surfaceIdentity: "telegram:interactive", conversationId: "conv-1", providerId: "codex", acpSessionId: "acp-zzz", runId: "run-1" });
    expect(db.getAcpSessionBinding( { surfaceIdentity: "telegram:interactive", chatKey: "conv-1" }, "codex")?.acpSessionId).toBe("acp-zzz");
    expect(db.getAcpSessionBinding( { surfaceIdentity: "telegram:interactive", chatKey: "conv-1" }, "codex")?.conversationId).toBe("conv-1");
    expect(db.getAcpSessionBinding( { surfaceIdentity: "telegram:interactive", chatKey: "conv-1" }, "codex")?.runId).toBe("run-1");
    expect(db.getAcpSessionBinding( { surfaceIdentity: "telegram:interactive", chatKey: "conv-1" }, "codex")?.acpSessionId).not.toBe("conv-1");
    db.clearAcpSessionBinding( { surfaceIdentity: "telegram:interactive", chatKey: "conv-1" }, "codex");
    expect(db.getAcpSessionBinding( { surfaceIdentity: "telegram:interactive", chatKey: "conv-1" }, "codex")).toBeNull();
    db.close();
  });

  it("expires stale ACP session bindings after seven days on open, without disturbing conversation identity", () => {
    const storeDir = mkdtempSync(join(tmpdir(), "acp-binding-expiry-"));
    const dbPath = join(storeDir, "bridge.sqlite");
    try {
      const first = openDb(dbPath);
      first.putAcpSessionBinding({ surfaceIdentity: "telegram:interactive", conversationId: "conv-stale-1", providerId: "codex", acpSessionId: "acp-stale-sess", runId: "run-1" });
      first.raw.prepare(`UPDATE acp_session_bindings SET updated_at = datetime('now', '-8 days') WHERE conversation_id = ?`).run("conv-stale-1");
      first.close();
      const second = openDb(dbPath);
      expect(second.getAcpSessionBinding( { surfaceIdentity: "telegram:interactive", chatKey: "conv-stale-1" }, "codex")).toBeNull();
      second.close();
    } finally {
      rmSync(storeDir, { recursive: true, force: true });
    }
  });

  it("keeps an ACP session binding updated within the last seven days across reopen", () => {
    const storeDir = mkdtempSync(join(tmpdir(), "acp-binding-fresh-"));
    const dbPath = join(storeDir, "bridge.sqlite");
    try {
      const first = openDb(dbPath);
      first.putAcpSessionBinding({ surfaceIdentity: "telegram:interactive", conversationId: "conv-fresh-1", providerId: "codex", acpSessionId: "acp-fresh-sess", runId: "run-1" });
      first.close();
      const second = openDb(dbPath);
      expect(second.getAcpSessionBinding( { surfaceIdentity: "telegram:interactive", chatKey: "conv-fresh-1" }, "codex")?.acpSessionId).toBe("acp-fresh-sess");
      second.close();
    } finally {
      rmSync(storeDir, { recursive: true, force: true });
    }
  });

  it("refuses to persist an ACP session id that equals the Bridge conversation id", () => {
    const db = openDb(":memory:");
    expect(() => db.putAcpSessionBinding({ surfaceIdentity: "telegram:interactive", conversationId: "conv-1", providerId: "codex", acpSessionId: "conv-1", runId: "run-1" })).toThrow(/must not equal/);
    db.close();
  });

  it("stores ACP bindings beside Bridge conversation identity without writing the sessions table", () => {
    const db = openDb(":memory:");
    try {
      const identity = { surfaceIdentity: "telegram:interactive", chatKey: "conv-bridge-1" };
      persistEngineProviderSession(db, identity, "codex", "acp-sess-aaa", "run-9");
      expect(lookupEngineProviderSession(db, identity, "codex")).toBe("acp-sess-aaa");
      expect(db.getAcpSessionBinding( { surfaceIdentity: "telegram:interactive", chatKey: "conv-bridge-1" }, "codex")).toEqual({
        surfaceIdentity: "telegram:interactive",
        conversationId: "conv-bridge-1",
        providerId: "codex",
        acpSessionId: "acp-sess-aaa",
        runId: "run-9",
      });
      expect(db.getSession( { surfaceIdentity: "telegram:interactive", chatKey: "conv-bridge-1" }, "codex")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("treats ACP unknown-session and unresumable-session errors as recoverable invalid ids", () => {
    expect(isInvalidProviderSessionError("Unknown session: acp-sess-1")).toBe(true);
    expect(isInvalidProviderSessionError("ACP agent does not support resume or load for an existing session")).toBe(true);
    expect(isInvalidProviderSessionError("No conversation found with session ID: abc")).toBe(true);
    expect(isInvalidProviderSessionError("CLI exited with code 1")).toBe(false);
    const wrapped = Object.assign(new Error("Internal error"), { data: { details: "thread not found" } });
    expect(isInvalidProviderSessionError(wrapped)).toBe(true);
    expect(isInvalidProviderSessionError(new Error("Internal error"))).toBe(false);
  });
});

describe("Codex ACP supervised stdio turn", () => {
  it("retains provider provenance when a settled turn has no final answer", async () => {
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    process.env.CODEX_ACP_COMMAND = process.execPath;
    process.env.CODEX_ACP_ARGS = `${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")} ${fakeAgent}`;
    try {
      await expect(runTurn({
        prompt: "EMPTY_END_TURN", sessionId: null, command: "codex-acp", model: null, executionMode: "trusted", outputFormat: "json",
        soulContext: null, attachments: [], outputDir: null, effort: null, toolMode: "default",
      }, process.cwd(), { timeoutMs: 5_000, idleTimeoutMs: 5_000, chatId: `acp-empty-${Date.now()}` }, { conversationId: "empty", runId: "empty-run" }))
        .rejects.toSatisfy((error: unknown) => readProviderFailureEvidence(error)?.promptSubmitted === true);
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS; else process.env.CODEX_ACP_ARGS = previousArgs;
    }
  }, 15_000);

  it("runs a fake ACP agent under the supervisor and suppresses replayed delivery text", async () => {
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    process.env.CODEX_ACP_COMMAND = process.execPath;
    process.env.CODEX_ACP_ARGS = `${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")} ${fakeAgent}`;
    const storeDir = mkdtempSync(join(tmpdir(), "fake-acp-store-"));
    process.env.FAKE_ACP_STORE = join(storeDir, "sessions.json");
    try {
      const first = await runTurn({
        prompt: "first", sessionId: null, command: "codex-acp", model: null, executionMode: "trusted", outputFormat: "json",
        soulContext: null, attachments: [], outputDir: null, effort: null, toolMode: "default",
      }, process.cwd(), { timeoutMs: 5_000, idleTimeoutMs: 5_000, chatId: `acp-test-${Date.now()}` }, { conversationId: "conv-bridge-1", runId: "run-1" });
      expect(first.text).toContain("User request:\nfirst");
      expect(first.sessionId).toMatch(/^acp-/);
      expect(first.sessionId).not.toBe("conv-bridge-1");
      expect(first.telemetry?.outputTokens).toBe(8);

      const second = await runTurn({
        prompt: "second", sessionId: first.sessionId, command: "codex-acp", model: null, executionMode: "trusted", outputFormat: "json",
        soulContext: null, attachments: [], outputDir: null, effort: null, toolMode: "default",
      }, process.cwd(), { timeoutMs: 5_000, idleTimeoutMs: 5_000, chatId: `acp-test-${Date.now()}-2` }, { conversationId: "conv-bridge-1", runId: "run-2" });
      expect(second.text).toContain("User request:\nsecond");
      expect(second.text).not.toMatch(/User request:\nfirst/);
      expect(liveDeliveryText([])).toBe("");
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS; else process.env.CODEX_ACP_ARGS = previousArgs;
      delete process.env.FAKE_ACP_STORE;
      rmSync(storeDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("retains rich ACP events incrementally through the real Bridge event sink, distinct from delivered text", async () => {
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    process.env.CODEX_ACP_COMMAND = process.execPath;
    process.env.CODEX_ACP_ARGS = `${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")} ${fakeAgent}`;
    const storeDir = mkdtempSync(join(tmpdir(), "fake-acp-store-"));
    process.env.FAKE_ACP_STORE = join(storeDir, "sessions.json");
    const { EventStore } = await import("../src/events/store.js");
    const db = openDb(":memory:");
    try {
      const firstStore = new EventStore(db);
      const first = await runTurn({
        prompt: "first", sessionId: null, command: "codex-acp", model: null, executionMode: "trusted", outputFormat: "json",
        soulContext: null, attachments: [], outputDir: null, effort: null, toolMode: "default",
      }, process.cwd(), {
        timeoutMs: 5_000, idleTimeoutMs: 5_000, chatId: "acp-events-1",
        eventContext: { runId: "run-events-1", bot: "codex", chatId: "acp-events-1", chatKey: "acp-events-1" },
        onEvent: (e) => firstStore.collect(e),
      }, { conversationId: "conv-events-1", runId: "run-events-1" });
      const secondStore = new EventStore(db);
      const second = await runTurn({
        prompt: "second", sessionId: first.sessionId, command: "codex-acp", model: null, executionMode: "trusted", outputFormat: "json",
        soulContext: null, attachments: [], outputDir: null, effort: null, toolMode: "default",
      }, process.cwd(), {
        timeoutMs: 5_000, idleTimeoutMs: 5_000, chatId: "acp-events-2",
        eventContext: { runId: "run-events-2", bot: "codex", chatId: "acp-events-2", chatKey: "acp-events-2" },
        onEvent: (e) => secondStore.collect(e),
      }, { conversationId: "conv-events-1", runId: "run-events-2" });
      const secondEvents = db.getEventsForRun("run-events-2").filter((e) => e.type === "acp.event");
      expect(secondEvents.length).toBeGreaterThan(1);
      const retained = secondEvents.map((e) => JSON.parse(e.payload_json));
      for (const r of retained) expect(r.sessionMode).toBe("load");
      expect(retained.some((r) => r.event.kind === "session_update" && r.event.notification?.update?.sessionUpdate === "tool_call")).toBe(true);
      expect(retained.some((r) => r.event.channel === "replay" && r.event.notification?.update?.sessionUpdate === "agent_message_chunk")).toBe(true);
      expect(second.text).toContain("User request:\nsecond");
      expect(second.text).not.toMatch(/User request:\nfirst/);
    } finally {
      db.close();
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS; else process.env.CODEX_ACP_ARGS = previousArgs;
      delete process.env.FAKE_ACP_STORE;
      rmSync(storeDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("redacts provider credentials from raw ACP tool payloads before they are persisted", async () => {
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    process.env.CODEX_ACP_COMMAND = process.execPath;
    process.env.CODEX_ACP_ARGS = `${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")} ${fakeAgent}`;
    process.env.FAKE_ACP_SECRET_PROBE = "sk-test-secret-value";
    const storeDir = mkdtempSync(join(tmpdir(), "fake-acp-store-"));
    process.env.FAKE_ACP_STORE = join(storeDir, "sessions.json");
    const { EventStore } = await import("../src/events/store.js");
    const db = openDb(":memory:");
    try {
      const store = new EventStore(db);
      await runTurn({
        prompt: "first", sessionId: null, command: "codex-acp", model: null, executionMode: "trusted", outputFormat: "json",
        soulContext: null, attachments: [], outputDir: null, effort: null, toolMode: "default",
      }, process.cwd(), {
        timeoutMs: 5_000, idleTimeoutMs: 5_000, chatId: "acp-secret-1", contextEnv: { CODEX_API_KEY: "sk-test-secret-value" },
        eventContext: { runId: "run-secret-1", bot: "codex", chatId: "acp-secret-1", chatKey: "acp-secret-1" },
        onEvent: (e) => store.collect(e),
      }, { conversationId: "conv-secret-1", runId: "run-secret-1" });
      const events = db.getEventsForRun("run-secret-1").filter((e) => e.type === "acp.event");
      expect(events.length).toBeGreaterThan(0);
      for (const row of events) expect(row.payload_json).not.toContain("sk-test-secret-value");
      const toolCallRow = events.find((e) => e.payload_json.includes("rawInput"));
      expect(toolCallRow).toBeDefined();
      expect(toolCallRow!.payload_json).toContain("REDACTED_PROVIDER_CREDENTIAL");
    } finally {
      db.close();
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS; else process.env.CODEX_ACP_ARGS = previousArgs;
      delete process.env.FAKE_ACP_STORE;
      delete process.env.FAKE_ACP_SECRET_PROBE;
      rmSync(storeDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("aborts a supervised ACP child through abortCliProcess", async () => {
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    process.env.CODEX_ACP_COMMAND = process.execPath;
    process.env.CODEX_ACP_ARGS = `${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")} ${fakeAgent}`;
    const chatId = `acp-stop-${Date.now()}`;
    try {
      const hung = runTurn({
        prompt: "HANG", sessionId: null, command: "codex-acp", model: null, executionMode: "trusted", outputFormat: "json",
        soulContext: null, attachments: [], outputDir: null, effort: null, toolMode: "default",
      }, process.cwd(), { timeoutMs: 8_000, idleTimeoutMs: 8_000, chatId }, { conversationId: "conv-stop", runId: "run-stop" });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(abortCliProcess(chatId)).toBe(true);
      await hung.catch(() => undefined);
      expect(isChildRunning(chatId)).toBe(false);
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS; else process.env.CODEX_ACP_ARGS = previousArgs;
    }
  }, 15_000);

  it("wraps soul and output-dir instructions into the ACP prompt", async () => {
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    process.env.CODEX_ACP_COMMAND = process.execPath;
    process.env.CODEX_ACP_ARGS = `${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")} ${fakeAgent}`;
    try {
      const result = await runTurn({
        prompt: "hello-soul", sessionId: null, command: "codex-acp", model: null, executionMode: "trusted", outputFormat: "json",
        soulContext: "SOUL_MARKER_FOR_ACP", includeResponseContract: true, attachments: [], outputDir: "/tmp/bridge-acp-out", effort: null, toolMode: "default",
      }, process.cwd(), { timeoutMs: 5_000, idleTimeoutMs: 5_000, chatId: `acp-soul-${Date.now()}` }, { conversationId: "conv-soul", runId: "run-soul" });
      expect(result.text).toContain("SOUL_MARKER_FOR_ACP");
      expect(result.text).toContain("/tmp/bridge-acp-out");
      expect(result.text).toContain("hello-soul");
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS; else process.env.CODEX_ACP_ARGS = previousArgs;
    }
  }, 15_000);

  it("redacts provider secrets from live ACP delivery text", async () => {
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    const apiKey = "codex-acp-secret-do-not-leak";
    process.env.CODEX_ACP_COMMAND = process.execPath;
    process.env.CODEX_ACP_ARGS = `${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")} ${fakeAgent}`;
    await verifyProviderApiKey("codex", { env: { ...process.env, CODEX_API_KEY: apiKey }, acpProbe: async () => undefined });
    const progress: string[] = [];
    try {
      const result = await runTurn({
        prompt: `echo ${apiKey}`, sessionId: null, command: "codex-acp", model: null, executionMode: "trusted", outputFormat: "json",
        soulContext: null, attachments: [], outputDir: null, effort: null, toolMode: "default",
      }, process.cwd(), {
        timeoutMs: 5_000, idleTimeoutMs: 5_000, chatId: `acp-redact-${Date.now()}`, contextEnv: { CODEX_API_KEY: apiKey }, onProgress: (chunk) => progress.push(chunk),
      }, { conversationId: "conv-redact", runId: "run-redact" });
      expect(result.text).not.toContain(apiKey);
      expect(result.text).toContain("[REDACTED_PROVIDER_CREDENTIAL]");
      expect(progress.join("")).not.toContain(apiKey);
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS; else process.env.CODEX_ACP_ARGS = previousArgs;
    }
  }, 15_000);

  it("redacts provider credentials from a thrown ACP turn error before it propagates", async () => {
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    const apiKey = "codex-acp-error-secret-do-not-leak";
    process.env.CODEX_ACP_COMMAND = process.execPath;
    process.env.CODEX_ACP_ARGS = `${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")} ${fakeAgent}`;
    await verifyProviderApiKey("codex", { env: { ...process.env, CODEX_API_KEY: apiKey }, acpProbe: async () => undefined });
    try {
      let caught: (Error & { data?: { additionalDetails?: string } }) | undefined;
      try {
        await runTurn({
          prompt: "THROW_CREDENTIAL_ERROR", sessionId: null, command: "codex-acp", model: null, executionMode: "trusted", outputFormat: "json",
          soulContext: null, attachments: [], outputDir: null, effort: null, toolMode: "default",
        }, process.cwd(), { timeoutMs: 5_000, idleTimeoutMs: 5_000, chatId: `acp-error-redact-${Date.now()}`, contextEnv: { CODEX_API_KEY: apiKey } }, { conversationId: "conv-error-redact", runId: "run-error-redact" });
      } catch (error) {
        caught = error as Error & { data?: { additionalDetails?: string } };
      }
      expect(caught).toBeDefined();
      expect(caught?.message).not.toContain(apiKey);
      expect(JSON.stringify(caught?.data ?? {})).not.toContain(apiKey);
      expect(JSON.stringify(caught?.data ?? {})).toContain("[REDACTED_PROVIDER_CREDENTIAL]");
      expect(caught?.data?.additionalDetails).toContain("[REDACTED_PROVIDER_CREDENTIAL]");
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS; else process.env.CODEX_ACP_ARGS = previousArgs;
    }
  }, 15_000);

  it("times out a hung ACP stdio child", async () => {
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    process.env.CODEX_ACP_COMMAND = process.execPath;
    process.env.CODEX_ACP_ARGS = `${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")} ${fakeAgent}`;
    try {
      await expect(runTurn({
        prompt: "HANG", sessionId: null, command: "codex-acp", model: null, executionMode: "trusted", outputFormat: "json",
        soulContext: null, attachments: [], outputDir: null, effort: null, toolMode: "default",
      }, process.cwd(), { timeoutMs: 200, idleTimeoutMs: 200, chatId: `acp-timeout-${Date.now()}` }, { conversationId: "conv-timeout", runId: "run-timeout" })).rejects.toThrow(/timeout/i);
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS; else process.env.CODEX_ACP_ARGS = previousArgs;
    }
  }, 15_000);

  it("fails closed when the ACP child dies before initialize", async () => {
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    process.env.CODEX_ACP_COMMAND = process.execPath;
    process.env.CODEX_ACP_ARGS = "-e process.exit(1)";
    try {
      await expect(runTurn({
        prompt: "hello", sessionId: null, command: "codex-acp", model: null, executionMode: "trusted", outputFormat: "json",
        soulContext: null, attachments: [], outputDir: null, effort: null, toolMode: "default",
      }, process.cwd(), { timeoutMs: 3_000, idleTimeoutMs: 3_000, chatId: `acp-dead-${Date.now()}` }, { conversationId: "conv-dead", runId: "run-dead" })).rejects.toThrow();
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS; else process.env.CODEX_ACP_ARGS = previousArgs;
    }
  }, 15_000);

  it("fails closed quickly when codex-acp is not installed, without falling back to legacy codex exec", async () => {
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    process.env.CODEX_ACP_COMMAND = "agent-bridge-test-nonexistent-codex-acp-binary";
    const startedAt = Date.now();
    try {
      await expect(runTurn({
        prompt: "hello", sessionId: null, command: "codex-acp", model: null, executionMode: "trusted", outputFormat: "json",
        soulContext: null, attachments: [], outputDir: null, effort: null, toolMode: "default",
      }, process.cwd(), { timeoutMs: 8_000, idleTimeoutMs: 8_000, chatId: `acp-missing-${Date.now()}` }, { conversationId: "conv-missing", runId: "run-missing" })).rejects.toThrow();
      expect(Date.now() - startedAt).toBeLessThan(4_000);
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previousCommand;
    }
  }, 15_000);

  it("fails closed on malformed ACP stdio", async () => {
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    process.env.CODEX_ACP_COMMAND = process.execPath;
    process.env.CODEX_ACP_ARGS = "-e console.log('not-json')";
    try {
      await expect(runTurn({
        prompt: "hello", sessionId: null, command: "codex-acp", model: null, executionMode: "trusted", outputFormat: "json",
        soulContext: null, attachments: [], outputDir: null, effort: null, toolMode: "default",
      }, process.cwd(), { timeoutMs: 3_000, idleTimeoutMs: 3_000, chatId: `acp-malformed-${Date.now()}` }, { conversationId: "conv-malformed", runId: "run-malformed" })).rejects.toThrow();
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS; else process.env.CODEX_ACP_ARGS = previousArgs;
    }
  }, 15_000);

  it.each([false, true])("keeps stable native instructions separate from current authority and opaque context across actual ACP turns (resume=%s)", async (resume) => {
    const root = mkdtempSync(join(tmpdir(), "acp-system-prompt-"));
    const systemLog = join(root, "system.jsonl");
    const turnLog = join(root, "turns.jsonl");
    const doc = join(root, "attachment.txt");
    const image = join(root, "photo.PNG");
    const imageData = Buffer.from([1, 2, 3]);
    const blocksLog = join(root, "blocks.jsonl");
    writeFileSync(image, imageData);
    writeFileSync(doc, "opaque attachment body");
    const previous = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    process.env.CODEX_ACP_COMMAND = process.execPath;
    process.env.CODEX_ACP_ARGS = `--import tsx ${fakeAgent}`;
    try {
      const contextEnv = {
        FAKE_ACP_SYSTEM_PROMPT_LOG: systemLog,
        FAKE_ACP_RESUME: resume ? "1" : "0",
        FAKE_ACP_EXECUTION_LOG: turnLog,
        FAKE_ACP_BLOCKS_LOG: blocksLog,
        FAKE_ACP_IMAGE_CAPABILITY: "1",
        FAKE_ACP_STORE: join(root, "sessions.json"),
      };
      const turn = async (sessionId: string | null, ordinary: boolean, rewrite = false, compact = false, capability = true) => {
        const invocation = buildCliInvocation({
          bot: "codex", prompt: "current objective; opaque managed workspace/history/scratch content", sessionId,
          command: "codex", model: null, includeExecutionContract: ordinary, includeResponseContract: true, compactExecutionContract: compact,
          soulContext: "opaque user SOUL", attachments: [doc, image], outputDir: root,
        });
        return runProviderInvocation("codex", invocation, process.cwd(), {
          timeoutMs: 5_000, idleTimeoutMs: 5_000, bot: "codex", chatId: `acp-system-${sessionId ?? Date.now()}`,
          contextEnv: capability ? contextEnv : { ...contextEnv, FAKE_ACP_SYSTEM_PROMPT_LOG: "" },
        }, {
          prompt: rewrite ? invocation.prompt! + "\nCaller-rewritten current turn." : invocation.prompt!, sessionId, command: invocation.command, model: null, executionMode: "safe",
          outputFormat: "json", soulContext: "opaque user SOUL", attachments: [doc, image], outputDir: root,
          effort: null, toolMode: "default",
        });
      };
      const first = await turn(null, true);
      const resumed = await turn(first.sessionId, false);
      expect(resumed.sessionId).toBe(first.sessionId);
      const rewritten = await turn(first.sessionId, true, true);
      expect(rewritten.sessionId).toBe(first.sessionId);
      const rewrittenFresh = await turn(null, true, true);
      const excludedFresh = await turn(null, false);
      const compact = await turn(first.sessionId, true, false, true);
      const compactRewrite = await turn(first.sessionId, true, true, true);
      const noCapability = await turn(first.sessionId, true, false, true, false);
      const setup = await discoverAcpProviderConfig({
        bot: "codex", cwd: process.cwd(), conversationId: "conv-native-config",
        existingAcpSessionId: first.sessionId, executionMode: "safe", env: contextEnv,
      });
      expect(setup.sessionId).toBe(first.sessionId);
      const requests = readFileSync(systemLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(requests).toHaveLength(8);
      expect(requests.slice(1)).toEqual(Array(7).fill(requests[0]));
      expect(requests[0]).toMatchObject({ mode: "append", content: [{ type: "text" }] });
      const stable = requests[0].content[0].text;
      const turnTexts = readFileSync(turnLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(turnTexts).toHaveLength(8);
      const blockTurns = readFileSync(blocksLog, "utf8").trim().split("\n").map(line => JSON.parse(line) as Array<{ type: string }>);
      expect(blockTurns).toHaveLength(turnTexts.length);
      for (const blocks of blockTurns) {
        expect(blocks.filter(block => block.type !== "text")).toEqual([
          { type: "resource_link", name: "attachment.txt", uri: pathToFileURL(doc).href, mimeType: "text/plain" },
          { type: "image", data: imageData.toString("base64"), mimeType: "image/png", uri: pathToFileURL(image).href },
        ]);
      }
      const [ordinary, excluded, rewrittenResumeText, rewrittenFreshText, excludedFreshText, compactText, compactRewriteText, noCapabilityText] = turnTexts;
      expect(stable).toContain("Do not claim work was completed or verified unless it was");
      expect(stable).not.toMatch(/opaque |attachment.txt|AGENT_BRIDGE_OUTCOME_COMMAND|Treat an operator request as an objective/);
      expect(ordinary).toContain("Agent Bridge execution contract:");
      expect(ordinary).toContain("AGENT_BRIDGE_OUTCOME_COMMAND");
      expect(ordinary).not.toContain("Do not claim work was completed or verified unless it was");
      for (const text of [ordinary, excluded, rewrittenResumeText, rewrittenFreshText, excludedFreshText]) {
        expect(text).toContain("opaque user SOUL");
        expect(text).toContain("opaque managed workspace/history/scratch content");
        expect(text).toContain(`[Attached file saved at: ${doc}]`);
        expect(text).not.toContain(`[Attached file saved at: ${image}]`);
        expect(text).toContain(root);
      }
      for (const text of [excluded, excludedFreshText]) {
        expect(text).not.toMatch(/Agent Bridge execution contract:|AGENT_BRIDGE_OUTCOME_COMMAND|Treat an operator request as an objective/);
        expect(text).toContain("Response contract:");
      }
      for (const text of [rewrittenResumeText, rewrittenFreshText]) {
        expect(text).toContain("Caller-rewritten current turn.");
        expect(text).toContain("Agent Bridge execution contract:");
        expect(text).toContain("Do not claim work was completed or verified unless it was");
      }
      const deliveryRule = "A generated image or tool result is not a delivery receipt";
      for (const text of [excluded, rewrittenResumeText, rewrittenFreshText, excludedFreshText, compactRewriteText, noCapabilityText]) expect(text).toContain(deliveryRule);
      expect(ordinary).not.toContain(deliveryRule);
      expect(compactText).not.toContain(deliveryRule);
      expect(compactText).toContain("(the Bridge delivery folder for this Run).");
      expect(compactText).toContain("[Agent Bridge execution reminder]");
      expect(compactText).toContain("Response contract:");
      expect(compactText).toContain(root);
      expect(compactText).toContain(`[Attached file saved at: ${doc}]`);
      expect(compactText.length).toBeLessThan(noCapabilityText.length);
      expect(stable).toContain(deliveryRule);
      for (const turn of [compact, compactRewrite, noCapability]) expect(turn.telemetry?.executionContractReusable).toBeUndefined();
      // Do not let compact cadence infer a full user-history seed from a
      // native-only fresh prompt; the next ordinary resume can refresh.
      expect(first.telemetry?.executionContractReusable).toBe(false);
      expect(resumed.telemetry?.executionContractReusable).toBeUndefined();
      expect(rewritten.telemetry?.executionContractReusable).toBeUndefined();
      expect(rewrittenFresh.telemetry?.executionContractReusable).toBeUndefined();
      expect(excludedFresh.telemetry?.executionContractReusable).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previous;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS; else process.env.CODEX_ACP_ARGS = previousArgs;
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("runs ACP transport through runProviderInvocation instead of oneshot parse", async () => {
    const previousCommand = process.env.CODEX_ACP_COMMAND;
    const previousArgs = process.env.CODEX_ACP_ARGS;
    process.env.CODEX_ACP_COMMAND = process.execPath;
    process.env.CODEX_ACP_ARGS = `${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")} ${fakeAgent}`;
    try {
      const invocation = buildCliInvocation({ bot: "codex", prompt: "qualify", sessionId: null, command: "codex" });
      expect(invocation.transport).toBe("acp-stdio");
      const result = await runProviderInvocation("codex", invocation, process.cwd(), {
        timeoutMs: 5_000, idleTimeoutMs: 5_000, bot: "codex", chatId: `acp-qualify-${Date.now()}`,
      }, {
        prompt: "qualify", sessionId: null, command: invocation.command, model: null, executionMode: "safe", outputFormat: "json",
        soulContext: null, attachments: [], outputDir: null, effort: null, toolMode: "default",
      });
      expect(result.text).toContain("User request:\nqualify");
      expect(result.sessionId).toMatch(/^acp-/);
    } finally {
      if (previousCommand === undefined) delete process.env.CODEX_ACP_COMMAND; else process.env.CODEX_ACP_COMMAND = previousCommand;
      if (previousArgs === undefined) delete process.env.CODEX_ACP_ARGS; else process.env.CODEX_ACP_ARGS = previousArgs;
    }
  }, 15_000);
});
