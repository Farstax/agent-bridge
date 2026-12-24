import { execFileSync, spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { createAutonomyDispositionChannel } from "../src/autonomyDisposition.js";

describe("autonomy disposition overwrite", () => {
  it("lets the final valid disposition win when the provider calls the helper multiple times", () => {
    const channel = createAutonomyDispositionChannel(`overwrite-${Date.now()}-${Math.random()}`);
    try {
      execFileSync(channel.commandPath, ["continue"]);
      execFileSync(channel.commandPath, ["done", "--notify"]);

      expect(channel.read()).toEqual({ disposition: "done", notify: true });
    } finally {
      channel.cleanup();
    }
  });

  it("prints top-level and operation help without recording or replacing a disposition", () => {
    const channel = createAutonomyDispositionChannel("help-" + Date.now());
    try {
      for (const prefix of [[], ["continue"], ["done"], ["blocked"]]) {
        for (const flag of ["--help", "-h"]) {
          const result = spawnSync(channel.commandPath, [...prefix, flag], { encoding: "utf8", env: { PATH: process.env.PATH } });
          expect(result.status).toBe(0);
          expect(result.stdout).toContain("Usage:");
          expect(result.stdout).toContain("--notify");
          expect(result.stderr).toBe("");
        }
      }
      expect(channel.read()).toBeNull();
      execFileSync(channel.commandPath, ["done"]);
      execFileSync(channel.commandPath, ["--help"]);
      expect(channel.read()).toEqual({ disposition: "done", notify: false });
    } finally { channel.cleanup(); }
  });

  it("does not let an invalid later call destroy the last valid disposition", () => {
    const channel = createAutonomyDispositionChannel(`overwrite-invalid-${Date.now()}-${Math.random()}`);
    try {
      execFileSync(channel.commandPath, ["done"]);
      expect(() => execFileSync(channel.commandPath, ["bogus"])).toThrow();

      expect(channel.read()).toEqual({ disposition: "done", notify: false });
    } finally {
      channel.cleanup();
    }
  });
});
