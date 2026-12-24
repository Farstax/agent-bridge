import { describe, expect, it } from "vitest";
import { autoRotationReason } from "../src/acpServer/workstreamLifecycle.js";

describe("outward ACP auto-rotation policy", () => {
  const now = 1_800_000_000_000;
  const context = (used: number, idleMs: number) => ({ used, size: 250_000, observedAt: now - idleMs });

  it.each([
    [99_999, 61 * 60_000, null],
    [100_000, 60 * 60_000, null],
    [100_000, 60 * 60_000 + 1, "context_amber_cold"],
    [149_999, 0, null],
    [149_999, 61 * 60_000, "context_amber_cold"],
    [150_000, 0, "context_red"],
    [150_000, 61 * 60_000, "context_red"],
  ] as const)("checks %i tokens after %i ms idle", (used, idleMs, expected) => {
    expect(autoRotationReason(context(used, idleMs), "codex", now)).toBe(expected);
  });

  it.each([
    ["antigravity", 30],
    ["claude", 60],
    ["codex", 60],
    ["cursor", 60],
  ] as const)("uses a %s cache window of %i minutes", (provider, minutes) => {
    expect(autoRotationReason(context(120_000, minutes * 60_000), provider, now)).toBeNull();
    expect(autoRotationReason(context(120_000, minutes * 60_000 + 1), provider, now)).toBe("context_amber_cold");
  });

  it("requires a context observation", () => {
    expect(autoRotationReason(null, "codex", now)).toBeNull();
  });
});
