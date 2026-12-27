import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { IDLE_UPGRADE_FENCE_KEY } from "../src/rolloutAdmissionGate.js";
import { describeScheduledRoutineRoute, listScheduledRoutines, outwardRoutineOwnerKey } from "../src/scheduledRoutines.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";

const paths: string[] = [];
afterEach(() => {
  for (const path of paths.splice(0)) for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
});

function helper(surfaceIdentity: string, args: string[], dbPath: string, extraEnv: Record<string, string> = {}): string {
  return execFileSync(process.execPath, ["--import", "tsx", "scripts/agent-bridge-routines.ts", ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: {
      ...process.env,
      AGENT_BRIDGE_CONTEXT_DB: dbPath,
      AGENT_BRIDGE_SURFACE_IDENTITY: surfaceIdentity,
      AGENT_BRIDGE_CHAT_KEY: "-100:42",
      AGENT_BRIDGE_OWNER_KEY: "owner:test",
      ...extraEnv,
    },
  });
}

describe("scheduled routine route descriptor (#947)", () => {
  it("treats retired provider-locked Telegram surfaces as unrecognised", () => {
    for (const provider of ["claude", "codex", "antigravity", "grok"]) {
      const text = describeScheduledRoutineRoute(`telegram:${provider}`);
      expect(text).toMatch(/not asserted/i);
      expect(text).not.toMatch(/provider-locked/);
    }
  });

  it("describes the unified conversations as capable of fallback without guaranteeing it", () => {
    for (const surface of ["telegram:interactive", "discord:interactive"]) {
      const text = describeScheduledRoutineRoute(surface);
      expect(text).toMatch(/unified/i);
      expect(text).toMatch(/not guaranteed/i);
      expect(text).not.toMatch(/provider-locked/);
    }
  });

  it("asserts nothing for an unrecognised surface", () => {
    expect(describeScheduledRoutineRoute("slack:acme")).toMatch(/not asserted/i);
  });
});

describe("agent-bridge-routines route output (#947)", () => {
  it("prints help without requiring a conversation scope", () => {
    const help = execFileSync(process.execPath, ["--import", "tsx", "scripts/agent-bridge-routines.ts", "--help"], {
      cwd: process.cwd(), encoding: "utf8",
      env: { ...process.env, AGENT_BRIDGE_CONTEXT_DB: "", AGENT_BRIDGE_SURFACE_IDENTITY: "", AGENT_BRIDGE_CHAT_KEY: "", AGENT_BRIDGE_OWNER_KEY: "" },
    });
    expect(help).toMatch(/Usage: agent-bridge-routines/);
    for (const command of ["list", "create", "update", "run", "disable", "delete"]) expect(help).toMatch(new RegExp("\\b" + command + "\\b"));
    for (const flag of ["--name", "--instruction", "--timezone", "--kind", "--once", "--weekly", "--time", "--enable", "--disable"]) expect(help).toContain(flag);
    expect(help).toContain("scheduled-routines");
  });

  it("binds ACP routines to the supervised Workstream rather than an account-wide owner key", () => {
    const dbPath = join(tmpdir(), `routine-acp-${Date.now()}-${Math.random()}.sqlite`);
    paths.push(dbPath);
    const db = openDb(dbPath, { databaseRole: "interactive" });
    try {
      const repo = new OutwardAcpSessionRepository(db.raw);
      repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: tmpdir() });
      repo.create({ sessionId: "s2", conversationId: "acp:c2", cwd: tmpdir() });
      const scope = { AGENT_BRIDGE_CHAT_KEY: "acp:c1", AGENT_BRIDGE_ROUTINE_WORKSTREAM_ID: "s1" };
      expect(helper("acp:outward", ["create", "--name", "Nightly", "--instruction", "Check.",
        "--timezone", "UTC", "--weekly", "mon", "--time", "04:00"], dbPath, scope)).toContain("Created scheduled routine");
      const [routine] = listScheduledRoutines(db, "acp:outward", "acp:c1", outwardRoutineOwnerKey("s1"));
      expect(routine).toMatchObject({ ownerKey: outwardRoutineOwnerKey("s1"), delivery: { chatId: "s1", chatType: "acp" } });
      expect(() => helper("acp:outward", ["list"], dbPath, { ...scope, AGENT_BRIDGE_ROUTINE_WORKSTREAM_ID: "s2" })).toThrow();
      expect(helper("acp:outward", ["list"], dbPath, { AGENT_BRIDGE_CHAT_KEY: "acp:c2", AGENT_BRIDGE_ROUTINE_WORKSTREAM_ID: "s2" })).toContain("No scheduled routines");
      expect(() => helper("acp:outward", ["list"], dbPath, { ...scope, AGENT_BRIDGE_ROUTINE_WORKSTREAM_ID: "" })).toThrow();
    } finally { db.close(); }
  }, 30_000);

  it("shows the route on create and list without leaking routines across surfaces", () => {
    const dbPath = join(tmpdir(), `routine-route-${Date.now()}-${Math.random()}.sqlite`);
    paths.push(dbPath);
    openDb(dbPath, { serviceId: "route-test", runId: "route-run" }).close();

    const created = helper("discord:interactive", [
      "create", "--name", "Nightly", "--instruction", "Check things.", "--timezone", "Europe/London",
      "--weekly", "mon", "--time", "04:00",
    ], dbPath);
    expect(created).toMatch(/Created scheduled routine/);
    expect(created).toMatch(/unified/i);

    const listed = helper("discord:interactive", ["list"], dbPath);
    expect(listed).toMatch(/unified/i);
    expect(listed).toContain("Nightly");

    const telegram = helper("telegram:interactive", ["list"], dbPath);
    expect(telegram).toMatch(/No scheduled routines/);
    expect(telegram).toMatch(/unified/i);
  }, 30_000);

  it("does not let one surface's routines appear in, or be changed from, another surface", () => {
    const dbPath = join(tmpdir(), `routine-route-scope-${Date.now()}-${Math.random()}.sqlite`);
    paths.push(dbPath);
    openDb(dbPath, { serviceId: "route-test", runId: "route-run" }).close();
    const created = helper("discord:interactive", [
      "create", "--name", "Nightly", "--instruction", "Check things.", "--timezone", "Europe/London",
      "--weekly", "mon", "--time", "04:00",
    ], dbPath);
    const id = /Created scheduled routine ([0-9a-f-]{36})/.exec(created)?.[1];
    expect(id).toBeTruthy();
    expect(() => helper("telegram:interactive", ["disable", id!], dbPath)).toThrow();
    expect(helper("discord:interactive", ["list"], dbPath)).toContain("active");
  }, 30_000);

  it("refuses a scoped CLI create while the legacy rollout fence exists, without hiding the read command", () => {
    const dbPath = join(tmpdir(), `routine-route-rollout-${Date.now()}-${Math.random()}.sqlite`);
    paths.push(dbPath);
    const db = openDb(dbPath);
    try {
      db.setSetting(IDLE_UPGRADE_FENCE_KEY, "closed");
      const create = () => helper("telegram:interactive", ["create", "--name", "Nightly", "--instruction", "Check.",
        "--timezone", "UTC", "--weekly", "mon", "--time", "04:00"], dbPath);
      expect(() => create()).toThrow("workspace_rollout_in_progress");
      expect(helper("telegram:interactive", ["list"], dbPath)).toContain("No scheduled routines");
      expect(listScheduledRoutines(db)).toEqual([]);
      db.raw.prepare("DELETE FROM settings WHERE key = ?").run(IDLE_UPGRADE_FENCE_KEY);
      expect(create()).toContain("Created scheduled routine");
      expect(listScheduledRoutines(db)).toHaveLength(1);
    } finally { db.close(); }
  }, 30_000);

  it("keeps scheduled autonomy unavailable outside the Telegram interactive surface", () => {
    const dbPath = join(tmpdir(), `routine-route-auto-${Date.now()}-${Math.random()}.sqlite`);
    paths.push(dbPath);
    openDb(dbPath, { serviceId: "route-test", runId: "route-run" }).close();
    expect(() => helper("discord:interactive", [
      "create", "--name", "Auto", "--instruction", "Work.", "--kind", "autonomous", "--timezone", "Europe/London",
      "--weekly", "mon", "--time", "04:00",
    ], dbPath)).toThrow();
  }, 30_000);
});
