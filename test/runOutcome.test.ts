import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.js";
import { missingOutcomeRetries, readRunOutcome, requestAgentBridgeOutcome, requestAgentBridgeWait, clearRunOutcomeForProviderRetry } from "../src/runOutcome.js";
import { listRunContinuations } from "../src/runContinuation.js";

const dirs: string[] = [];
const scope = { surfaceIdentity: "telegram:interactive", chatKey: "chat-1" };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "run-outcome-test-")); dirs.push(dir);
  const path = join(dir, "bridge.sqlite");
  const db = openDb(path, { serviceId: "outcome-test", runId: "process" });
  db.insertRun("run-1", scope, "codex");
  const lock = db.acquireLock(scope.surfaceIdentity, scope.chatKey);
  if (!lock) throw new Error("missing fixture lane lock");
  const env = {
    AGENT_BRIDGE_LOCK_SERVICE_ID: lock.serviceId,
    AGENT_BRIDGE_LOCK_RUN_ID: lock.runId,
    AGENT_BRIDGE_LOCK_ACQUISITION_ID: lock.acquisitionId,
    AGENT_BRIDGE_CONTEXT_DB: path,
    AGENT_BRIDGE_RUN_ID: "run-1",
    AGENT_BRIDGE_SURFACE_IDENTITY: scope.surfaceIdentity,
    AGENT_BRIDGE_CHAT_KEY: scope.chatKey,
    AGENT_BRIDGE_PROVIDER: "codex",
    AGENT_BRIDGE_DELIVERY_CHAT_ID: "chat-1",
    AGENT_BRIDGE_DELIVERY_CHAT_TYPE: "private",
  };
  return { db, env, path };
}

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("Run-scoped provider outcomes", () => {
  it("defaults to one missing-outcome retry, optionally disabled", () => {
    expect(missingOutcomeRetries({})).toBe(1);
    expect(missingOutcomeRetries({ AGENT_BRIDGE_MISSING_OUTCOME_RETRIES: "0" })).toBe(0);
    expect(() => missingOutcomeRetries({ AGENT_BRIDGE_MISSING_OUTCOME_RETRIES: "2" })).toThrow();
  });

  it("records completion durably in the owning Run rather than interpreting final text", () => {
    const { db, env, path } = setup();
    expect(readRunOutcome(db, "run-1")).toBeNull();
    expect(requestAgentBridgeOutcome(["complete", "--evidence", "verified tests"], env)).toMatch(/complete/);
    expect(readRunOutcome(db, "run-1")).toEqual({ status: "complete", detail: "verified tests" });
    db.close();
    const reopened = openDb(path, { serviceId: "outcome-test-restart", runId: "process-restart" });
    expect(readRunOutcome(reopened, "run-1")).toEqual({ status: "complete", detail: "verified tests" });
    reopened.close();
  });

  it("waits for a short competing writer and records a single outcome and matching wake", async () => {
    const { db, env, path } = setup();
    // Use another process to release the WAL write lock while the real helper
    // is synchronously waiting in better-sqlite3.
    const writer = spawn(process.execPath, ["-e", `
      const Database = require("better-sqlite3");
      const db = new Database(process.argv[1], { fileMustExist: true });
      db.exec("BEGIN IMMEDIATE");
      process.stdout.write("locked");
      setTimeout(() => { db.exec("COMMIT"); db.close(); }, 2000);
    `, path], { cwd: process.cwd(), stdio: ["ignore", "pipe", "inherit"] });
    const finished = once(writer, "exit");
    try {
      const [locked] = await once(writer.stdout!, "data");
      expect(String(locked)).toBe("locked");
      const args = ["continue", "--after-seconds", "60", "--reason", "waiting for result"];
      expect(requestAgentBridgeOutcome(args, env)).toMatch(/Continuation scheduled/);
      expect(await finished).toEqual([0, null]);
      expect(readRunOutcome(db, "run-1")).toEqual({ status: "continue", detail: "waiting for result" });
      const wakes = listRunContinuations(db);
      expect(wakes).toHaveLength(1);
      expect(requestAgentBridgeOutcome(args, env)).toMatch(/already scheduled/);
      expect(listRunContinuations(db)).toEqual(wakes);
    } finally {
      if (writer.exitCode === null && writer.signalCode === null) writer.kill();
      await finished;
      db.close();
    }
  }, 15_000);

  it("fails a persistently busy outcome helper with retry guidance and no partial disposition", () => {
    const { db, env } = setup();
    const args = ["continue", "--after-seconds", "60", "--reason", "waiting for result"];
    db.raw.exec("BEGIN IMMEDIATE");
    try {
      const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/agent-bridge-outcome.ts", ...args], {
        cwd: process.cwd(), env: { ...process.env, ...env }, encoding: "utf8", timeout: 15_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/SQLITE_BUSY.*retry the helper/i);
      expect(readRunOutcome(db, "run-1")).toBeNull();
      expect(listRunContinuations(db)).toEqual([]);
    } finally {
      db.raw.exec("ROLLBACK");
      db.close();
    }
  }, 20_000);

  it("persists an unfinished disposition and schedules an existing bounded wake atomically", () => {
    const { db, env } = setup();
    expect(requestAgentBridgeOutcome(["continue", "--after-seconds", "60", "--reason", "CI pending; re-check"], env))
      .toMatch(/Continuation scheduled/);
    expect(readRunOutcome(db, "run-1")).toEqual({ status: "continue", detail: "CI pending; re-check" });
    expect(listRunContinuations(db)).toEqual([expect.objectContaining({
      originRunId: "run-1", provider: "codex", reason: "CI pending; re-check", state: "pending",
    })]);
    db.close();
  });

  it("schedules an explicit offset-aware future wake beyond thirty minutes", () => {
    const { db, env } = setup();
    const at = new Date(Date.now() + 26 * 60 * 60 * 1000);
    const iso = at.toISOString().replace(/\.\d{3}Z$/, "Z");
    expect(requestAgentBridgeOutcome(["continue", "--at", iso, "--reason", "recheck qualification"], env))
      .toMatch(/Continuation scheduled for /);
    expect(readRunOutcome(db, "run-1")).toEqual({ status: "continue", detail: "recheck qualification" });
    const [wake] = listRunContinuations(db);
    expect(wake.dueAt).toBe(at.toISOString().replace(/\.\d{3}Z$/, ".000Z"));
    expect(Date.parse(wake.expiresAt)).toBeGreaterThan(Date.parse(wake.dueAt));
    db.close();
  });

  it("accepts a numeric UTC offset and normalises it to the same instant", () => {
    const { db, env } = setup();
    const at = new Date(Date.now() + 3 * 60 * 60 * 1000);
    const local = new Date(at.getTime() + 2 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "+02:00");
    requestAgentBridgeOutcome(["continue", "--at", local, "--reason", "offset wake"], env);
    expect(Date.parse(listRunContinuations(db)[0].dueAt)).toBe(Math.floor(at.getTime() / 1000) * 1000);
    db.close();
  });

  it.each([
    ["no offset", () => new Date(Date.now() + 3_600_000).toISOString().slice(0, 19)],
    ["date only", () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)],
    ["impossible calendar day", () => "2099-02-30T00:00:00Z"],
    ["past instant", () => new Date(Date.now() - 3_600_000).toISOString()],
    ["beyond seven days", () => new Date(Date.now() + 8 * 86_400_000).toISOString()],
    ["free text", () => "tomorrow morning"],
  ])("rejects %s before recording any outcome so the Run can still report a valid disposition", (_label, value) => {
    const { db, env } = setup();
    expect(() => requestAgentBridgeOutcome(["continue", "--at", value(), "--reason", "bad"], env)).toThrow();
    expect(readRunOutcome(db, "run-1")).toBeNull();
    expect(listRunContinuations(db)).toEqual([]);
    expect(requestAgentBridgeOutcome(["complete", "--evidence", "finished anyway"], env)).toMatch(/complete/);
    db.close();
  });

  it("rejects conflicting or misplaced wake flags", () => {
    const { db, env } = setup();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    expect(() => requestAgentBridgeOutcome(["continue", "--at", future, "--after-seconds", "60", "--reason", "x"], env)).toThrow(/either/);
    expect(() => requestAgentBridgeOutcome(["continue", "--reason", "x"], env)).toThrow(/either/);
    expect(() => requestAgentBridgeOutcome(["blocked", "--at", future, "--reason", "x"], env)).toThrow(/only valid for continue/);
    expect(readRunOutcome(db, "run-1")).toBeNull();
    db.close();
  });

  it("does not push the wake later when the identical future call is repeated", () => {
    const { db, env } = setup();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    requestAgentBridgeOutcome(["continue", "--at", future, "--reason", "same"], env);
    const first = listRunContinuations(db)[0];
    expect(requestAgentBridgeOutcome(["continue", "--at", future, "--reason", "same"], env)).toMatch(/already scheduled/);
    expect(listRunContinuations(db)).toEqual([first]);
    db.close();
  });

  it("keeps the legacy wait helper usable without lane credentials", () => {
    const { db, env } = setup();
    const {
      AGENT_BRIDGE_LOCK_SERVICE_ID: _service,
      AGENT_BRIDGE_LOCK_RUN_ID: _lockRun,
      AGENT_BRIDGE_LOCK_ACQUISITION_ID: _acquisition,
      ...legacyEnv
    } = env;
    expect(requestAgentBridgeWait(["--after-seconds", "60", "--reason", "legacy wake"], legacyEnv))
      .toMatch(/Continuation scheduled/);
    expect(listRunContinuations(db)).toEqual([expect.objectContaining({ reason: "legacy wake" })]);
    // The legacy helper did not require the newer explicit disposition.
    expect(readRunOutcome(db, "run-1")).toBeNull();
    db.close();
  });

  it("keeps a legacy wait caller on its original path when it inherits only a partial lane environment", () => {
    const { db, env } = setup();
    const { AGENT_BRIDGE_LOCK_RUN_ID: _lockRun, AGENT_BRIDGE_LOCK_ACQUISITION_ID: _acquisition, ...legacyEnv } = env;
    expect(requestAgentBridgeWait(["--after-seconds", "60", "--reason", "legacy partial environment"], legacyEnv))
      .toMatch(/Continuation scheduled/);
    expect(readRunOutcome(db, "run-1")).toBeNull();
    expect(listRunContinuations(db)).toEqual([expect.objectContaining({ reason: "legacy partial environment" })]);
    db.close();
  });

  it("uses the same outcome path for a wait call made by a new ordinary Run", () => {
    const { db, env } = setup();
    requestAgentBridgeWait(["--after-seconds", "60", "--reason", "CI pending"], env);
    expect(readRunOutcome(db, "run-1")).toEqual({ status: "continue", detail: "CI pending" });
    expect(listRunContinuations(db)).toHaveLength(1);
    db.close();
  });

  it("does not postpone an existing wake when a matching continue command is retried", () => {
    const { db, env } = setup();
    requestAgentBridgeOutcome(["continue", "--after-seconds", "60", "--reason", "CI pending"], env);
    const first = listRunContinuations(db)[0];
    expect(first).toBeDefined();
    expect(requestAgentBridgeOutcome([
      "continue", "--after-seconds", "300", "--reason", "CI pending",
    ], env)).toMatch(/already scheduled/);
    const after = listRunContinuations(db)[0];
    expect(after).toEqual(first);
    db.close();
  });

  it("reports an explicit blocker without scheduling another Run", () => {
    const { db, env } = setup();
    requestAgentBridgeOutcome(["blocked", "--reason", "Owner approval is required"], env);
    expect(readRunOutcome(db, "run-1")).toEqual({ status: "blocked", detail: "Owner approval is required" });
    expect(listRunContinuations(db)).toHaveLength(0);
    db.close();
  });

  it("rejects conflicting outcomes and foreign Run identities without altering the first", () => {
    const { db, env } = setup();
    requestAgentBridgeOutcome(["complete", "--evidence", "verified"], env);
    expect(() => requestAgentBridgeOutcome(["blocked", "--reason", "approval"], env)).toThrow(/already recorded/);
    expect(() => requestAgentBridgeOutcome(["complete", "--evidence", "verified"], {
      ...env, AGENT_BRIDGE_CHAT_KEY: "other-chat",
    })).toThrow(/identity/);
    expect(readRunOutcome(db, "run-1")).toEqual({ status: "complete", detail: "verified" });
    db.close();
  });

  it("refuses terminal or cancelled Runs and never schedules a wake for them", () => {
    const { db, env } = setup();
    expect(db.updateRunCancelled("run-1", "operator")).toBe(true);
    expect(() => requestAgentBridgeOutcome(["continue", "--after-seconds", "60", "--reason", "retry"], env))
      .toThrow(/not active/);
    expect(listRunContinuations(db)).toHaveLength(0);
    db.close();
  });

  it("clears a failed provider attempt outcome under the owning lane fence before retry", () => {
    const { db, env } = setup();
    requestAgentBridgeOutcome(["complete", "--evidence", "first attempt claim"], env);
    expect(readRunOutcome(db, "run-1")?.status).toBe("complete");
    const handle = {
      serviceId: env.AGENT_BRIDGE_LOCK_SERVICE_ID,
      runId: env.AGENT_BRIDGE_LOCK_RUN_ID,
      acquisitionId: env.AGENT_BRIDGE_LOCK_ACQUISITION_ID,
      surface: scope.surfaceIdentity,
      chatKey: scope.chatKey,
    };
    // Caller holds the real lane lock; this helper is not advertised as a shell command.
    db.runWithLockFence(handle as Parameters<typeof db.runWithLockFence>[0], () =>
      clearRunOutcomeForProviderRetry(db, "run-1"));
    expect(readRunOutcome(db, "run-1")).toBeNull();
    requestAgentBridgeOutcome(["blocked", "--reason", "Owner approval"], env);
    expect(readRunOutcome(db, "run-1")?.status).toBe("blocked");
    db.close();
  });

  it("rejects a stale execution acquisition even if the Run row remains running", () => {
    const { db, env } = setup();
    expect(() => requestAgentBridgeOutcome(["complete", "--evidence", "verified"], {
      ...env, AGENT_BRIDGE_LOCK_ACQUISITION_ID: "stale",
    })).toThrow(/ownership/);
    expect(readRunOutcome(db, "run-1")).toBeNull();
    db.close();
  });

  it("preserves the unscoped legacy wait command outside an outcome-enabled lane", () => {
    const { db, env } = setup();
    const legacyEnv = { ...process.env, ...env };
    delete legacyEnv.AGENT_BRIDGE_LOCK_SERVICE_ID;
    delete legacyEnv.AGENT_BRIDGE_LOCK_RUN_ID;
    delete legacyEnv.AGENT_BRIDGE_LOCK_ACQUISITION_ID;
    const output = execFileSync(join(process.cwd(), "bin", "agent-bridge-wait"), [
      "--after-seconds", "60", "--reason", "previously supported legacy caller",
    ], { env: legacyEnv, encoding: "utf8" });
    expect(output).toMatch(/Continuation scheduled/);
    expect(readRunOutcome(db, "run-1")).toBeNull();
    expect(listRunContinuations(db)).toHaveLength(1);
    db.close();
  });

  it("makes a legacy wait call count as continue on an outcome-enabled Run", () => {
    const { db, env } = setup();
    const output = execFileSync(join(process.cwd(), "bin", "agent-bridge-wait"), [
      "--after-seconds", "60", "--reason", "CI pending",
    ], { env: { ...process.env, ...env }, encoding: "utf8" });
    expect(output).toMatch(/Continuation scheduled/);
    expect(readRunOutcome(db, "run-1")).toEqual({ status: "continue", detail: "CI pending" });
    db.close();
  });

  it("fails atomically if continuation delay is invalid", () => {
    const { db, env } = setup();
    expect(() => requestAgentBridgeOutcome(["continue", "--after-seconds", "0", "--reason", "retry"], env)).toThrow();
    expect(readRunOutcome(db, "run-1")).toBeNull();
    db.close();
  });
});
