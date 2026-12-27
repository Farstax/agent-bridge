import type { CumulativeUsage, Usage } from "@agentclientprotocol/sdk/unstable";
import type { AcpObservedUpdate } from "./replay.js";

const OPTIONAL_COUNTS = ["inputTokens", "outputTokens", "thoughtTokens", "cachedReadTokens", "cachedWriteTokens"] as const;

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Sum per-call usage. An optional count is reported only when every call reported it. */
function sumUsage(parts: readonly Usage[]): Usage | undefined {
  if (parts.length === 0 || parts.some((part) => !isCount(part.totalTokens))) return undefined;
  const total: { -readonly [K in keyof Usage]: Usage[K] } = { totalTokens: 0 };
  for (const part of parts) total.totalTokens += part.totalTokens;
  for (const key of OPTIONAL_COUNTS) {
    if (parts.every((part) => isCount(part[key]))) total[key] = parts.reduce((sum, part) => sum + (part[key] as number), 0);
  }
  return total;
}

/** Difference of two running totals, or undefined when the later one is lower (the agent reset its total). */
function usageDelta(before: CumulativeUsage, after: CumulativeUsage): Usage | undefined {
  if (!isCount(before.totalTokens) || !isCount(after.totalTokens) || after.totalTokens < before.totalTokens) return undefined;
  const delta: { -readonly [K in keyof Usage]: Usage[K] } = { totalTokens: after.totalTokens - before.totalTokens };
  for (const key of OPTIONAL_COUNTS) {
    const was = before[key];
    const now = after[key];
    if (isCount(was) && isCount(now)) {
      if (now < was) return undefined;
      delta[key] = now - was;
    }
  }
  return delta;
}

const ZERO_TOTAL: CumulativeUsage = { totalTokens: 0, inputTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 };

/**
 * Actual consumption of one prompt turn, or undefined when the agent supplied none (never zero).
 *
 * Primary: the sum of `token_usage` updates, covering the root session and any subagent
 * sessions (an agent reports each session's own calls on that session). Fallback when none
 * arrived: the change in the root session's `usage_update.cumulativeUsage`, which already
 * includes its subagents. Cumulative values replace each other, so they are only ever
 * subtracted, never added; a lower value means a reset and makes the delta unusable.
 * `usage_update.used/size` is context occupancy and is not read here.
 */
export function turnUsageFrom(
  updates: readonly AcpObservedUpdate[],
  rootSessionId: string,
  promptStartIndex: number,
  freshSession: boolean,
): Usage | undefined {
  const calls: Usage[] = [];
  const totals: CumulativeUsage[] = [];
  let baseline: CumulativeUsage | undefined = freshSession ? ZERO_TOTAL : undefined;
  updates.forEach((observed, index) => {
    if (observed.channel !== "live") return;
    const { sessionId, update } = observed.notification;
    if (index >= promptStartIndex && update.sessionUpdate === "token_usage") {
      calls.push(update.usage);
    } else if (sessionId === rootSessionId && update.sessionUpdate === "usage_update" && update.cumulativeUsage) {
      if (index < promptStartIndex) baseline = update.cumulativeUsage;
      else totals.push(update.cumulativeUsage);
    }
  });
  const summed = sumUsage(calls);
  if (summed) return summed;
  if (!baseline || totals.length === 0) return undefined;
  let previous = baseline;
  for (const total of totals) {
    if (!usageDelta(previous, total)) return undefined;
    previous = total;
  }
  return usageDelta(baseline, previous);
}
