import { describe, expect, it } from "vitest";
import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { runAcpTurn } from "../src/acp/client.js";
import { turnUsageFrom } from "../src/acp/tokenUsage.js";
import type { AcpObservedUpdate } from "../src/acp/replay.js";
import { createFakeAcpAgent } from "./support/fakeAcpAgent.js";

const turn = (options: Parameters<typeof createFakeAcpAgent>[0]) => runAcpTurn({
  peer: createFakeAcpAgent(options),
  cwd: process.cwd(),
  conversationId: "conv-usage",
  runId: "run-usage",
  existingAcpSessionId: null,
  prompt: "hello",
  executionMode: "trusted",
});

const tokenUsage = (totalTokens: number, inputTokens: number, outputTokens: number): SessionUpdate =>
  ({ sessionUpdate: "token_usage", usage: { totalTokens, inputTokens, outputTokens } }) as SessionUpdate;
const cumulative = (totalTokens: number, inputTokens: number, outputTokens: number): SessionUpdate =>
  ({ sessionUpdate: "usage_update", used: 1, size: 100_000, cumulativeUsage: { totalTokens, inputTokens, outputTokens } }) as SessionUpdate;

describe("ACP per-turn token usage", () => {
  it("sums every token_usage update of the turn", async () => {
    const result = await turn({ usageStream: [{ update: tokenUsage(10, 6, 4) }, { update: tokenUsage(25, 20, 5) }] });
    expect(result.usage).toEqual({ totalTokens: 35, inputTokens: 26, outputTokens: 9 });
  });

  it("falls back to the cumulativeUsage change when no token_usage arrives, and never adds cumulative values", async () => {
    const result = await turn({ usageStream: [{ update: cumulative(10, 6, 4) }, { update: cumulative(35, 26, 9) }] });
    expect(result.usage).toEqual({ totalTokens: 35, inputTokens: 26, outputTokens: 9 });
  });

  it("reports usage as unknown, not zero, when the agent supplies neither source", async () => {
    expect((await turn({ usageUpdateOnly: true })).usage).toBeUndefined();
  });

  // Shape Antigravity 1.6.4 and OpenCode 2.3.2 send: no token_usage, usage on the prompt response.
  it("records usage an agent puts on the prompt response", async () => {
    const usage = { totalTokens: 25773, inputTokens: 15094, outputTokens: 147, cachedReadTokens: 10532, cachedWriteTokens: 0, thoughtTokens: 108 };
    const result = await turn({ usageUpdateOnly: true, promptResponseUsage: usage });
    expect(result.usage).toEqual(usage);
  });

  it("includes subagent calls and keeps context occupancy separate", async () => {
    const result = await turn({ usageStream: [
      { update: tokenUsage(10, 6, 4) },
      { sessionId: "fixture-child-session", update: tokenUsage(7, 5, 2) },
    ] });
    expect(result.usage).toEqual({ totalTokens: 17, inputTokens: 11, outputTokens: 6 });
    expect(result.contextUsage).toEqual({ used: 12, size: 100_000 });
  });

  it("sends no token_usage to an agent that is not told the client supports it", async () => {
    const seen: unknown[] = [];
    const result = await turn({ onInitialize: (caps) => seen.push(caps.session?.tokenUsage) });
    expect(seen).toEqual([{}]);
    expect(result.usage).toMatchObject({ totalTokens: 12 });
  });
});

describe("turnUsageFrom", () => {
  const live = (update: SessionUpdate, sessionId = "root"): AcpObservedUpdate =>
    ({ channel: "live", notification: { sessionId, update } });

  it("uses the last cumulative value before the prompt as the baseline of a resumed session", () => {
    const updates = [live(cumulative(100, 60, 40)), live(cumulative(130, 80, 50))];
    expect(turnUsageFrom(updates, "root", 1, false)).toEqual({ totalTokens: 30, inputTokens: 20, outputTokens: 10 });
  });

  it("is unknown for a resumed session without a baseline", () => {
    expect(turnUsageFrom([live(cumulative(130, 80, 50))], "root", 0, false)).toBeUndefined();
  });

  it("treats a lower cumulative value as a reset and falls back to token_usage, else unknown", () => {
    const reset = [live(cumulative(100, 60, 40)), live(cumulative(20, 12, 8))];
    expect(turnUsageFrom(reset, "root", 1, false)).toBeUndefined();
    expect(turnUsageFrom([...reset, live(tokenUsage(20, 12, 8))], "root", 1, false))
      .toEqual({ totalTokens: 20, inputTokens: 12, outputTokens: 8 });
  });

  it("prefers token_usage over a cumulative delta and ignores a child's cumulative total", () => {
    const updates = [
      live(tokenUsage(10, 6, 4)),
      live(cumulative(500, 300, 200)),
      live(cumulative(900, 900, 0), "child"),
    ];
    expect(turnUsageFrom(updates, "root", 0, true)).toEqual({ totalTokens: 10, inputTokens: 6, outputTokens: 4 });
    expect(turnUsageFrom(updates.slice(1), "root", 0, true)).toEqual({ totalTokens: 500, inputTokens: 300, outputTokens: 200 });
  });

  // ACP counts cached tokens inside inputTokens; Bridge records uncached input, with cache counts apart.
  const cached = (inputTokens: number, cachedReadTokens: number, cachedWriteTokens: number) =>
    ({ totalTokens: inputTokens + 5, inputTokens, outputTokens: 5, cachedReadTokens, cachedWriteTokens });

  it("excludes cached tokens from inputTokens of token_usage updates", () => {
    const updates = [
      live({ sessionUpdate: "token_usage", usage: cached(1000, 900, 60) } as SessionUpdate),
      live({ sessionUpdate: "token_usage", usage: cached(200, 150, 0) } as SessionUpdate),
    ];
    expect(turnUsageFrom(updates, "root", 0, true)).toMatchObject({ inputTokens: 90, cachedReadTokens: 1050, cachedWriteTokens: 60 });
  });

  it("excludes cached tokens from inputTokens of a cumulativeUsage change", () => {
    const at = (usage: object) => live({ sessionUpdate: "usage_update", used: 1, size: 100_000, cumulativeUsage: usage } as SessionUpdate);
    const updates = [at(cached(1000, 900, 60)), at(cached(1500, 1300, 80))];
    expect(turnUsageFrom(updates, "root", 1, false)).toMatchObject({ inputTokens: 80, cachedReadTokens: 400, cachedWriteTokens: 20 });
  });

  it("reports inputTokens as unknown when the cache counts exceed it", () => {
    const updates = [live({ sessionUpdate: "token_usage", usage: cached(10, 900, 0) } as SessionUpdate)];
    const usage = turnUsageFrom(updates, "root", 0, true);
    expect(usage?.inputTokens).toBeUndefined();
    expect(usage).toMatchObject({ outputTokens: 5, cachedReadTokens: 900 });
  });

  it("drops malformed prompt response counts and is unknown without a valid total", () => {
    expect(turnUsageFrom([], "root", 0, true, { totalTokens: 9, inputTokens: -1, outputTokens: 4 })).toEqual({ totalTokens: 9, outputTokens: 4 });
    expect(turnUsageFrom([], "root", 0, true, { inputTokens: 3 })).toBeUndefined();
  });

  it("omits a count that some update did not report and ignores replayed or pre-prompt token_usage", () => {
    const updates: AcpObservedUpdate[] = [
      { channel: "replay", notification: { sessionId: "root", update: tokenUsage(999, 1, 1) } },
      live(tokenUsage(7, 5, 2)),
      live(tokenUsage(3, 3, 0)),
      live({ sessionUpdate: "token_usage", usage: { totalTokens: 4 } } as SessionUpdate),
    ];
    expect(turnUsageFrom(updates, "root", 1, false)).toEqual({ totalTokens: 14 });
    expect(turnUsageFrom(updates, "root", 3, false)).toEqual({ totalTokens: 4 });
  });
});
