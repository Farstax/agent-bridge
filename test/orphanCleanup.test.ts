import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = new URL("..", import.meta.url).pathname;

function readSource(path: string): string {
  return readFileSync(join(repoRoot, path), "utf8");
}

describe("startup orphan reconciliation", () => {
  it("uses guarded reconciliation in every interactive entrypoint", () => {
    const entrypoints = [
      "src/index-interactive.ts",
      "src/index-discord-interactive.ts",
      "src/index-slack-interactive.ts",
    ];

    for (const entrypoint of entrypoints) {
      const source = readSource(entrypoint);
      expect(source, `${entrypoint} should rely on service-scoped cleanup`).not.toContain("pkill");
      expect(source, `${entrypoint} should not kill CLI processes by global pattern`).not.toContain("killOrphanedCli");
      expect(source, `${entrypoint} should start from the shared lane recovery`).toContain("recoverPendingQueues()");
      expect(source, `${entrypoint} should report interrupted direct Runs`).toContain("onRunInterrupted");
      expect(source, `${entrypoint} must not choose its own reconciliation policy`).not.toMatch(/recoverLane|recoverSurfaceLanes|lease_expires_at/);
    }
  });
});
