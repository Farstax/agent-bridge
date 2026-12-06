import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("Run ownership for provider invocations", () => {
  it("marks executables resolved relative to the child working directory", () => {
    const cwd = mkdtempSync(join(tmpdir(), "owner-path-"));
    try {
      writeFileSync(join(cwd, "provider"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      expect(spawnSync("provider", [], { cwd, env: { PATH: "." } }).status).toBe(0);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
});
