import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const installer = resolve("scripts/agent-bridge-guest-install.py");

describe("small guest installer command boundary", () => {
  it.each([["--help"], ["-h"], ["install", "--help"], ["recover", "-h"], ["status", "--help"]])(
    "provides help without credentials or touching the filesystem: %s", (...args) => {
      const cwd = mkdtempSync(join(tmpdir(), "guest-install-help-"));
      try {
        const result = spawnSync("python3", ["-I", "-B", installer, ...args], {
          cwd, env: { PATH: "/usr/bin:/bin", HOME: cwd }, encoding: "utf8",
        });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("usage:");
        expect(result.stdout).toContain("agent-bridge-guest-install");
        expect(readdirSync(cwd)).toEqual([]);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );
});
