import { describe, expect, it, vi } from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { PassThrough } from "node:stream";
import { AcpSessionMap, liveDeliveryText, nodeStdioStream, runAcpTurn } from "../src/acp/index.js";
import { createFakeAcpAgent } from "./support/fakeAcpAgent.js";

describe("ACP core client", () => {
  it("creates a fresh session and keeps Bridge identity distinct from the ACP session id", async () => {
    const map = new AcpSessionMap();
    const result = await runAcpTurn({
      peer: createFakeAcpAgent({ loadSession: true, close: true }),
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "hello",
      executionMode: "trusted",
    });

    map.bind({
      surfaceIdentity: "telegram:interactive",
      conversationId: result.conversationId,
      runId: result.runId,
      providerId: "codex",
      acpSessionId: result.acpSessionId,
    });

    expect(result.sessionMode).toBe("fresh");
    expect(result.stopReason).toBe("end_turn");
    expect(result.liveText).toBe("live:hello");
    expect(result.acpSessionId).toMatch(/^acp-/);
    expect(result.acpSessionId).not.toBe("conv-bridge-1");
    expect(map.lookup("telegram:interactive", "conv-bridge-1", "codex")?.conversationId).toBe("conv-bridge-1");
    expect(result.events.some((event) => event.kind === "session_update" && event.notification?.update.sessionUpdate === "tool_call")).toBe(true);
    expect(result.usage?.outputTokens).toBe(8);
  });

  it.each([true, false])("negotiates stable append instructions on fresh and %s resumed turns, preserving the fallback on resume", async (resume) => {
    const received: unknown[] = [];
    const peer = createFakeAcpAgent({ resume, systemPrompt: {}, onSessionSystemPrompt: value => received.push(value) });
    const base = {
      peer, cwd: process.cwd(), conversationId: "conv-bridge-native", runId: "run-native",
      executionMode: "safe" as const, prompt: "full fallback + current objective",
      systemInstructions: { text: "stable Bridge instructions", freshPrompt: "current objective" },
    };
    const first = await runAcpTurn({ ...base, existingAcpSessionId: null });
    expect(received).toEqual([{ mode: "append", content: [{ type: "text", text: "stable Bridge instructions" }] }]);
    expect(first.liveText).toBe("live:current objective");
    expect(first.nativePromptUsed).toBe(true);
    const next = await runAcpTurn({ ...base, existingAcpSessionId: first.acpSessionId });
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual(received[0]);
    expect(next.liveText).toBe("live:full fallback + current objective");
    expect(next.nativePromptUsed).not.toBe(true);
  });

  it("does not claim a native-only prompt was used when cancelled before submission", async () => {
    let cancelled = false;
    const submitted = vi.fn();
    const result = await runAcpTurn({
      peer: createFakeAcpAgent({ systemPrompt: {}, onSessionSystemPrompt: () => { cancelled = true; } }),
      cwd: process.cwd(), conversationId: "conv-bridge-native", runId: "run-native",
      existingAcpSessionId: null, executionMode: "safe", prompt: "full fallback",
      systemInstructions: { text: "stable Bridge instructions", freshPrompt: "current objective" },
      abortRequested: () => cancelled,
      onPromptSubmitted: submitted,
    });
    expect(result.stopReason).toBe("cancelled");
    expect(submitted).not.toHaveBeenCalled();
    expect(result.nativePromptUsed).toBeUndefined();
  });

  it.each([undefined, null])("keeps user-channel instructions when the advertised capability is %s", async (systemPrompt) => {
    const received: unknown[] = [];
    const result = await runAcpTurn({
      peer: createFakeAcpAgent({ systemPrompt, onSessionSystemPrompt: value => received.push(value) }),
      cwd: process.cwd(), conversationId: "conv-bridge-native", runId: "run-native",
      existingAcpSessionId: null, executionMode: "safe",
      prompt: "full fallback + current objective",
      systemInstructions: { text: "stable Bridge instructions", freshPrompt: "current objective" },
    });
    expect(received).toEqual([undefined]);
    expect(result.liveText).toBe("live:full fallback + current objective");
    expect(result.nativePromptUsed).not.toBe(true);
  });

  it("never submits the task if the advertised native append setup rejects", async () => {
    const submitted = vi.fn();
    await expect(runAcpTurn({
      peer: createFakeAcpAgent({ systemPrompt: {}, onSessionSystemPrompt: value => {
        if (value) throw acp.RequestError.invalidParams({}, "unsupported system prompt");
      } }),
      cwd: process.cwd(), conversationId: "conv-bridge-native", runId: "run-native",
      existingAcpSessionId: null, executionMode: "safe", prompt: "full fallback",
      systemInstructions: { text: "stable Bridge instructions", freshPrompt: "current objective" },
      onPromptSubmitted: submitted,
    })).rejects.toThrow(/unsupported system prompt/);
    expect(submitted).not.toHaveBeenCalled();
  });

  it.each([false, true])("does not silently retry or submit a prompt when native append setup is rejected (resume=%s)", async (resume) => {
    const received: unknown[] = [];
    let rejectSetup = false;
    const peer = createFakeAcpAgent({
      resume, systemPrompt: {},
      onSessionSystemPrompt: value => {
        received.push(value);
        if (rejectSetup && value) throw acp.RequestError.invalidParams({}, "cannot apply system prompt to existing session");
      },
    });
    const base = {
      peer, cwd: process.cwd(), conversationId: "conv-native-rejected-resume", runId: "initial",
      executionMode: "safe" as const, prompt: "full fallback",
      systemInstructions: { text: "stable Bridge instructions", freshPrompt: "current objective" },
    };
    const first = await runAcpTurn({ ...base, existingAcpSessionId: null });
    rejectSetup = true;
    const submitted = vi.fn();
    await expect(runAcpTurn({
      ...base, runId: "resume", existingAcpSessionId: first.acpSessionId, onPromptSubmitted: submitted,
    })).rejects.toThrow(/cannot apply system prompt to existing session/);
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual(received[0]);
    expect(submitted).not.toHaveBeenCalled();
  });

  it("replays history on session/load without treating it as live delivery", async () => {
    const agent = createFakeAcpAgent({ loadSession: true, resume: false, close: true });
    const first = await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "first",
      executionMode: "trusted",
    });

    const second = await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-2",
      existingAcpSessionId: first.acpSessionId,
      prompt: "second",
      executionMode: "trusted",
    });

    expect(second.sessionMode).toBe("load");
    expect(second.acpSessionId).toBe(first.acpSessionId);
    expect(liveDeliveryText(second.updates)).toBe("live:second");
    expect(second.liveText).toBe("live:second");
    expect(second.updates.some((update) => update.channel === "replay" && liveTextOf(update) === "live:first")).toBe(true);
    expect(second.liveText).not.toContain("first");
  });

  it("does not emit replayed history through onLiveText used by Telegram/Discord progress", async () => {
    const agent = createFakeAcpAgent({ loadSession: true, resume: false, close: true });
    const first = await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "first",
      executionMode: "trusted",
    });
    const liveChunks: string[] = [];
    const second = await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-2",
      existingAcpSessionId: first.acpSessionId,
      prompt: "second",
      executionMode: "trusted",
      onLiveText: (text) => liveChunks.push(text),
    });
    expect(liveChunks.join("")).toBe("live:second");
    expect(liveChunks.join("")).not.toContain("first");
    expect(second.liveText).toBe("live:second");
  });


  it("negotiates typed session notices and keeps repeated advisories out of live and retained answers", async () => {
    const capabilities: acp.ClientCapabilities[] = [];
    const originalWarning = "Warning: This session was recorded with model gpt-6.1-terra but is resuming with gpt-6.1-sol.";
    const agent = createFakeAcpAgent({
      resume: true,
      onInitialize: (value) => capabilities.push(value),
      notices: [
        { severity: "warning", title: originalWarning, description: "Authorization: Bearer notice-secret" },
        { severity: "info", title: "Context compacted", description: "Internal details not intended as assistant output" },
      ],
    });
    let existingAcpSessionId: string | null = null;
    for (const [index, prompt] of ["first", "second", originalWarning].entries()) {
      const progress: string[] = [];
      const result = await runAcpTurn({
        peer: agent,
        cwd: process.cwd(),
        conversationId: "notice-conversation",
        runId: `notice-run-${index}`,
        existingAcpSessionId,
        prompt,
        executionMode: "trusted",
        onLiveText: (chunk) => progress.push(chunk),
      });
      expect(result.sessionMode).toBe(index === 0 ? "fresh" : "resume");
      expect(result.liveText).toBe(`live:${prompt}`);
      expect(progress.join("")).toBe(`live:${prompt}`);
      const notices = result.events.filter((event) =>
        event.kind === "session_update" && event.notification?.update.sessionUpdate === "notice");
      expect(notices).toHaveLength(2);
      expect(notices.map((event) => event.notification?.update)).toEqual([
        { sessionUpdate: "notice", severity: "warning", title: "Provider notice" },
        { sessionUpdate: "notice", severity: "info", title: "Provider notice" },
      ]);
      expect(JSON.stringify(notices)).not.toContain("notice-secret");
      expect(JSON.stringify(notices)).not.toContain("notice-update-secret");
      expect(JSON.stringify(notices)).not.toContain("notice-envelope-secret");
      expect(JSON.stringify(notices)).not.toContain("gpt-6.1-terra");
      expect(JSON.stringify(result.updates.filter((event) => event.notification.update.sessionUpdate === "notice")))
        .not.toContain("Authorization");
      existingAcpSessionId = result.acpSessionId;
    }
    expect(capabilities).toHaveLength(3);
    expect(capabilities.every((item) =>
      (item as { session?: { notices?: object } }).session?.notices !== undefined)).toBe(true);
  });

  it("prefers session/resume when advertised so history is not replayed", async () => {
    const agent = createFakeAcpAgent({ loadSession: true, resume: true, close: true });
    const first = await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "first",
      executionMode: "trusted",
    });
    const second = await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-2",
      existingAcpSessionId: first.acpSessionId,
      prompt: "second",
      executionMode: "trusted",
    });
    expect(second.sessionMode).toBe("resume");
    expect(second.liveText).toBe("live:second");
    expect(second.liveText).not.toContain("first");
  });

  it("does not close a durable ACP session after a successful prompt", async () => {
    let closed = 0;
    const agent = createFakeAcpAgent({
      loadSession: true,
      resume: true,
      close: true,
      onClose: () => { closed += 1; },
    });
    const first = await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "first",
      executionMode: "trusted",
    });
    const second = await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-2",
      existingAcpSessionId: first.acpSessionId,
      prompt: "second",
      executionMode: "trusted",
    });
    expect(closed).toBe(0);
    expect(second.sessionMode).toBe("resume");
    expect(second.liveText).toBe("live:second");
  });

  it("treats session/resume as a live continuation, per ACP v1: resume does not replay history", async () => {
    const agent = createFakeAcpAgent({ loadSession: false, resume: true });
    const first = await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "first",
      executionMode: "trusted",
    });
    const second = await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-2",
      existingAcpSessionId: first.acpSessionId,
      prompt: "second",
      executionMode: "trusted",
    });
    expect(second.sessionMode).toBe("resume");
    // No replay channel exists for resume — every observed update is live.
    expect(second.updates.every((update) => update.channel === "live")).toBe(true);
    expect(second.liveText).toBe("live:second");
    expect(second.liveText).not.toContain("first");
  });

  it("fails closed when an existing ACP session cannot be resumed or loaded", async () => {
    await expect(runAcpTurn({
      peer: createFakeAcpAgent({ loadSession: false, resume: false }),
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-2",
      existingAcpSessionId: "acp-existing-1",
      prompt: "second",
      executionMode: "trusted",
    })).rejects.toThrow(/does not support resume or load/i);
  });

  it("fails closed on a malformed initialize response", async () => {
    await expect(runAcpTurn({
      peer: createFakeAcpAgent({ initializeError: new Error("initialize exploded") }),
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "hello",
      executionMode: "trusted",
    })).rejects.toThrow();
  });

  it("maps permission requests through Bridge authority and retains the event", async () => {
    const trusted = await runAcpTurn({
      peer: createFakeAcpAgent({ permissionOn: "PERM" }),
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "PERM please",
      executionMode: "trusted",
    });
    const trustedPermission = trusted.events.find((event) => event.kind === "permission");
    expect(trustedPermission?.permissionRequest?.toolCall.kind).toBe("edit");
    expect(trustedPermission?.permissionResponse?.outcome.outcome).toBe("selected");

    const safe = await runAcpTurn({
      peer: createFakeAcpAgent({ permissionOn: "PERM" }),
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-2",
      existingAcpSessionId: null,
      prompt: "PERM please",
      executionMode: "safe",
    });
    const safePermission = safe.events.find((event) => event.kind === "permission");
    expect(safePermission?.permissionRequest?.toolCall.kind).toBe("edit");
    expect(safePermission?.permissionResponse?.outcome).toEqual({ outcome: "selected", optionId: "reject" });
    expect(safe.stopReason).toBe("end_turn");
  });

  it("cancels an in-flight prompt via session/cancel", async () => {
    const abort = new AbortController();
    const hung = runAcpTurn({
      peer: createFakeAcpAgent(),
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "HANG",
      executionMode: "trusted",
      signal: abort.signal,
    });
    setTimeout(() => abort.abort(), 20);
    const result = await hung;
    expect(result.stopReason).toBe("cancelled");
  });

  it("rejects an abort that arrives before ACP initialization so supervision can recover a pre-prompt failure", async () => {
    const abort = new AbortController();
    const peer = acp.agent({ name: "never-initializes" })
      .onRequest(acp.methods.agent.initialize, async () => new Promise<never>(() => {}));
    const pending = runAcpTurn({
      peer,
      cwd: process.cwd(),
      conversationId: "conv-pre-prompt-abort",
      runId: "run-pre-prompt-abort",
      existingAcpSessionId: null,
      prompt: "must never submit",
      executionMode: "safe",
      signal: abort.signal,
    });
    const cause = new Error("pre-prompt supervisor fence");
    abort.abort(cause);
    await expect(Promise.race([
      pending,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("ACP did not settle after pre-prompt abort")), 100)),
    ])).rejects.toBe(cause);
  });

  it("rejects an abort while an ACP stdio peer is silent before initialization", async () => {
    const abort = new AbortController();
    const pending = runAcpTurn({
      stream: nodeStdioStream(new PassThrough(), new PassThrough()),
      cwd: process.cwd(),
      conversationId: "conv-silent-stream",
      runId: "run-silent-stream",
      existingAcpSessionId: null,
      prompt: "must never submit",
      executionMode: "safe",
      signal: abort.signal,
    });
    const cause = new Error("stdio pre-prompt supervisor fence");
    abort.abort(cause);
    await expect(Promise.race([
      pending,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("silent ACP stdio did not settle after abort")), 100)),
    ])).rejects.toBe(cause);
  });

  it("takes turn consumption from PromptResponse.usage and keeps context usage separate", async () => {
    const result = await runAcpTurn({
      peer: createFakeAcpAgent(),
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "hello",
      executionMode: "trusted",
    });
    expect(result.usage).toEqual({ totalTokens: 12, inputTokens: 4, outputTokens: 8, thoughtTokens: 1 });
    expect(result.contextUsage).toEqual({ used: 12, size: 100_000 });
  });

  it("leaves turn consumption unknown when the agent supplies only usage_update", async () => {
    const result = await runAcpTurn({
      peer: createFakeAcpAgent({ usageUpdateOnly: true }),
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "hello",
      executionMode: "trusted",
    });
    expect(result.usage).toBeUndefined();
    expect(result.contextUsage).toEqual({ used: 12, size: 100_000 });
  });

  it("delivers retained events incrementally through onEvent, tagged with the ACP session as soon as it is known", async () => {
    const agent = createFakeAcpAgent({ loadSession: true, resume: false, close: true });
    const observedLive: Array<{ kind: string; acpSessionId?: string; sessionMode?: string }> = [];
    const first = await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "first",
      executionMode: "trusted",
      onEvent: (event) => observedLive.push(event),
    });
    // Delivered as each protocol message arrives, not batched at the end.
    expect(observedLive.length).toBeGreaterThan(1);
    for (const event of observedLive) {
      expect(event.acpSessionId).toBe(first.acpSessionId);
      expect(event.sessionMode).toBe("fresh");
    }

    const observedReplay: Array<{ channel: string; acpSessionId?: string; sessionMode?: string }> = [];
    await runAcpTurn({
      peer: agent,
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-2",
      existingAcpSessionId: first.acpSessionId,
      prompt: "second",
      executionMode: "trusted",
      onEvent: (event) => observedReplay.push(event),
    });
    // Session id/mode are known even for events fired during session/load replay, before the prompt call.
    const replayed = observedReplay.filter((e) => e.channel === "replay");
    expect(replayed.length).toBeGreaterThan(0);
    for (const event of observedReplay) {
      expect(event.acpSessionId).toBe(first.acpSessionId);
      expect(event.sessionMode).toBe("load");
    }
  });

  it("dispatches an image prompt block when the agent negotiates image support", async () => {
    const result = await runAcpTurn({
      peer: createFakeAcpAgent({ promptCapabilities: { image: true } }),
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: [
        { type: "text", text: "look at this" },
        { type: "image", data: "base64data", mimeType: "image/png", uri: "file:///tmp/a.png" },
      ],
      executionMode: "trusted",
    });
    expect(result.stopReason).toBe("end_turn");
  });

  it("fails closed before dispatch when an image prompt block is not negotiated", async () => {
    await expect(runAcpTurn({
      peer: createFakeAcpAgent(),
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: [
        { type: "text", text: "look at this" },
        { type: "image", data: "base64data", mimeType: "image/png", uri: "file:///tmp/a.png" },
      ],
      executionMode: "trusted",
    })).rejects.toThrow(/does not support prompt content block type "image"/);
  });

  it("keeps working for a text-only agent that negotiates no optional prompt capabilities", async () => {
    const result = await runAcpTurn({
      peer: createFakeAcpAgent(),
      cwd: process.cwd(),
      conversationId: "conv-bridge-1",
      runId: "run-1",
      existingAcpSessionId: null,
      prompt: "plain text only",
      executionMode: "trusted",
    });
    expect(result.stopReason).toBe("end_turn");
    expect(result.liveText).toBe("live:plain text only");
  });
});

function liveTextOf(update: { notification: { update: { sessionUpdate: string; content?: { type: string; text?: string } } } }): string | undefined {
  const payload = update.notification.update;
  if (payload.sessionUpdate !== "agent_message_chunk") return undefined;
  if (payload.content?.type !== "text") return undefined;
  return payload.content.text;
}
