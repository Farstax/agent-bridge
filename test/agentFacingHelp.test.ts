import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";

const entries = [
  ["scripts/agent-bridge-context.ts", [], "--search"],
  ["scripts/agent-bridge-inspect.ts", ["capabilities"], "--json"],
  ["scripts/agent-bridge-outcome.ts", ["continue"], "--after-seconds"],
  ["scripts/agent-bridge-outcome.ts", ["list-continuations"], "list-continuations"],
  ["scripts/agent-bridge-outcome.ts", ["cancel-continuation"], "cancel-continuation"],
  ["scripts/agent-bridge-wait.ts", [], "--reason"],
  ["scripts/agent-bridge-workstream.ts", ["delegate"], "EXECUTION_JSON"],
  ["scripts/agent-bridge-scratch.ts", ["write"], "--if-revision"],
  ["scripts/agent-bridge-routines.ts", ["create"], "--timezone"],
  ["scripts/agent-bridge-sensors.ts", ["run"], "--all"],
  ["scripts/verify-provider-api-key.ts", [], "provider"],
  ["scripts/autonomous-goal-operator.ts", ["missing.db", "create"], "--max-cycles"],
  ["scripts/skill-manager.ts", ["collections", "install"], "--catalogue"],
  ["src/setupCli.ts", [], "--surface"],
  ["src/doctorCli.ts", [], "doctor"],
  ["scripts/provider-qualification.ts", [], "--provider"],
  ["scripts/qualify-logical-messages.ts", [], "--provider"],
  ["scripts/optimize-prompt-loop.ts", [], "--passes"],
  ["scripts/rollout-db.ts", ["bootstrap"], "--confirm-new-role"],
  ["scripts/idle-maintenance.ts", ["status"], "--db"],
] as const;

function run(script: string, args: readonly string[], cwd: string, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ["--import", resolve("node_modules/tsx/dist/loader.mjs"), resolve(script), ...args], {
    cwd, env: { PATH: cwd, HOME: cwd, ...env },
    encoding: "utf8", timeout: 10000,
  });
}

describe("agent-facing help at real CLI entry points", () => {
  it.each(entries)("%s accepts help without context or side effects", (script, subcommands, example) => {
    const root = mkdtempSync(join(tmpdir(), "bridge-help-"));
    try {
      for (const flag of ["--help", "-h"]) {
        for (const prefix of subcommands.length ? [[], subcommands] : [[]]) {
          const result = run(script, [...prefix, flag], root);
          expect(result.error, result.stderr).toBeUndefined();
          expect(result.stderr).toBe("");
          expect(result.status).toBe(0);
          expect(result.stdout).toContain("Usage:");
          expect(result.stdout).toContain(example);
          expect(readdirSync(root)).toEqual([]);
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30000);

  it.each([
    "scripts/install.sh", "scripts/upgrade.sh", "scripts/restart-agent-bridge.sh",
    "scripts/restore-agent-bridge-sudo.sh", "scripts/rollout-agent-bridge.sh", "scripts/qualify-local.sh",
  ])("%s prints help before inspecting host state or launching processes", (script) => {
    const root = mkdtempSync(join(tmpdir(), "bridge-host-help-"));
    try {
      for (const flag of ["--help", "-h"]) {
        const result = spawnSync("/bin/bash", [resolve(script), flag], {
          cwd: root, env: { PATH: root, HOME: root }, encoding: "utf8", timeout: 5000,
        });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(0);
        expect(result.stdout).toContain("Usage:");
        expect(result.stderr).toBe("");
        expect(readdirSync(root)).toEqual([]);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not interpret a retained-search argument as help or open the database for a help request", () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-help-search-"));
    try {
      const path = join(root, "context.sqlite");
      const db = openDb(path);
      db.addConvTurn("chat:1", "user", "literal --help value", "codex");
      db.close();
      const search = run("scripts/agent-bridge-context.ts", ["--search", "--help"], root, {
        AGENT_BRIDGE_CONTEXT_DB: path, AGENT_BRIDGE_CHAT_KEY: "chat:1",
      });
      expect(search.status).toBe(0);
      expect(search.stdout).toContain("literal --help value");
      const help = run("scripts/agent-bridge-context.ts", ["--help"], root, {
        AGENT_BRIDGE_CONTEXT_DB: join(root, "absent.sqlite"),
      });
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("Usage:");
      expect(readdirSync(root)).not.toContain("absent.sqlite");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("supports help through an installed-style bin launcher with no Run context", () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-bin-help-"));
    try {
      const result = spawnSync(resolve("bin/agent-bridge-outcome"), ["--help"], {
        cwd: root, env: { PATH: process.env.PATH, HOME: root }, encoding: "utf8", timeout: 10000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("--evidence");
      expect(result.stderr).toBe("");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 15000);

  it("does not convert malformed operation or literal Workstream prompt arguments into successful help", () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-help-error-"));
    try {
      for (const args of [["unknown", "--help"], ["delegate", "operation", "target", "--help"]]) {
        const result = run("scripts/agent-bridge-workstream.ts", args, root);
        expect(result.error, result.stderr).toBeUndefined();
        expect(result.status).not.toBe(0);
        expect(result.stdout).not.toContain("Usage:");
      }
      expect(readdirSync(root)).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
