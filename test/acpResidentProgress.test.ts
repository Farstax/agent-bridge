import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";
import { persistProviderSession } from "../src/providers/sessionRuntime.js";
import { resolveRuntimeForBotName } from "../src/providers/acpRuntime.js";
import { listRunContinuations, ordinaryWakeBindingAuthorised, requestRunContinuation } from "../src/runContinuation.js";
import { lookupProviderSession } from "../src/providers/sessionRuntime.js";
import { readProcessStartTicks } from "../src/runOwnedProcesses.js";
import { recordFixtureOutcome } from "./support/fakeAcpOutcome.js";

async function until(test: () => boolean, message: string, ms = 14000) {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("resident outward worker", () => {
  it("records fake provider outcomes through the isolated fixture command", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "resident-outcome-")));
    const dbPath = join(root, "bridge.sqlite");
    const db = openDb(dbPath, { databaseRole: "interactive" });
    const identity = { surfaceIdentity: "acp:outward", chatKey: "acp:outcome-fixture" };
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    try {
      db.insertRun("fixture-outcome-run", identity, "codex", lane);
      recordFixtureOutcome({
        AGENT_BRIDGE_CONTEXT_DB: dbPath, AGENT_BRIDGE_RUN_ID: "fixture-outcome-run",
        AGENT_BRIDGE_SURFACE_IDENTITY: identity.surfaceIdentity, AGENT_BRIDGE_CHAT_KEY: identity.chatKey,
        AGENT_BRIDGE_PROVIDER: "codex", AGENT_BRIDGE_LOCK_SERVICE_ID: lane.serviceId,
        AGENT_BRIDGE_LOCK_RUN_ID: lane.runId, AGENT_BRIDGE_LOCK_ACQUISITION_ID: lane.acquisitionId,
      });
      expect(db.getRun("fixture-outcome-run")).toMatchObject({ outcome_status: "complete", outcome_detail: "fixture provider completed" });
    } finally {
      if (db.ownsLock(lane)) db.unlock(lane);
      db.close(); rmSync(root, { recursive: true, force: true });
    }
  });

  it("settles an admitted due wake and preserves inbound queueing during shutdown", async () => {
    const repo = realpathSync(process.cwd());
    const root = realpathSync(mkdtempSync(join(tmpdir(), "resident-wake-shutdown-")));
    const dbPath = join(root, "bridge.sqlite");
    const db = openDb(dbPath, { databaseRole: "interactive" });
    const sessionId = "wake-workstream";
    const chatKey = `acp:${sessionId}`;
    const sessions = new OutwardAcpSessionRepository(db.raw);
    sessions.create({ sessionId, conversationId: chatKey, cwd: root });
    const identity = { surfaceIdentity: "acp:outward", chatKey };
    const workerEnv = { ...process.env, CODEX_ACP_COMMAND: process.execPath,
      CODEX_ACP_ARGS: `${join(repo, "node_modules/tsx/dist/cli.mjs")} ${join(repo, "test/support/fakeAcpAgent.ts")}` };
    const resolveWorkerRuntime = (provider: string) => resolveRuntimeForBotName(provider, workerEnv);
    db.insertRun("wake-origin", identity, "codex");
    persistProviderSession(db, identity, "codex", "native-session", "wake-origin", resolveWorkerRuntime);
    const wake = requestRunContinuation(db, {
      originRunId: "wake-origin", ...identity, provider: "codex", afterSeconds: 5,
      reason: "WAIT_FOR_RELEASE shutdown race fixture", outwardSessionId: sessionId,
    }, Date.now() - 60_000);
    expect(db.updateRunCompleted("wake-origin", "accepted fixture objective", "native-session")).toBe(true);
    expect(Date.parse(wake.dueAt)).toBeLessThan(Date.now());
    expect(ordinaryWakeBindingAuthorised(db, wake, db.getRun("wake-origin")?.session_id,
      lookupProviderSession(db, identity, "codex", resolveWorkerRuntime))).toBe(true);

    const home = join(root, "home"); mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "auth.json"), "{}");
    const bin = join(root, "bin"); mkdirSync(bin);
    const outcomeCommand = join(bin, "agent-bridge-outcome");
    const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    writeFileSync(outcomeCommand, `#!/bin/sh\nexec ${shellQuote(process.execPath)} --import ${shellQuote(join(repo, "node_modules/tsx/dist/loader.mjs"))} ${shellQuote(join(repo, "test/support/fakeAcpOutcome.ts"))} "$@"\n`);
    chmodSync(outcomeCommand, 0o755);
    const started = join(root, "provider-started");
    const release = join(root, "provider-release");
    const executionLog = join(root, "execution.log");
    const store = join(root, "acp-store.json");
    writeFileSync(store, JSON.stringify([["native-session", { history: [] }]]));
    const worker = spawn(process.execPath, ["--import", join(repo, "node_modules/tsx/dist/loader.mjs"),
      "--import", join(repo, "test/support/denyDetachedSignal.mjs"), join(repo, "src/acpServer/continuationWorker.ts")], {
      cwd: root,
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AGENT_BRIDGE_"))),
        HOME: home, DB_PATH: dbPath, NODE_ENV: "test", AGENT_BRIDGE_INSTALLATION_ID: "", AGENT_BRIDGE_OUTCOME_COMMAND: outcomeCommand,
        BRIDGE_PROJECT_DIR: root, BRIDGE_PROVIDER_LOCK: "codex", INTERACTIVE_CLI_CHAIN: "codex",
        CODEX_ACP_COMMAND: process.execPath,
        CODEX_ACP_ARGS: `${join(repo, "node_modules/tsx/dist/cli.mjs")} ${join(repo, "test/support/fakeAcpAgent.ts")}`,
        AGENT_BRIDGE_MAX_CONCURRENT_EXECUTIONS: "1", AGENT_BRIDGE_EXECUTION_COORDINATION_DB_PATH: dbPath,
        FAKE_ACP_REPORT_OUTCOME: "1", FAKE_ACP_STARTED_FILE: started, FAKE_ACP_RELEASE_FILE: release,
        FAKE_ACP_EXECUTION_LOG: executionLog, FAKE_ACP_STORE: store }, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    worker.stdout.on("data", (data) => { output += String(data); });
    worker.stderr.on("data", (data) => { output += String(data); });
    try {
      await until(() => existsSync(started), `due wake did not reach the real provider child: ${output}`);
      worker.kill("SIGTERM");
      db.enqueueMsg("acp:outward", chatKey, { prompt: "inbound while worker shuts down", chatId: sessionId, chatType: "acp" });
      await until(() => worker.exitCode !== null || worker.signalCode !== null, `worker did not finish shutdown: ${output}`, 10_000);
      expect(worker.exitCode).toBe(0);
      const [settledWake] = listRunContinuations(db, "acp:outward");
      expect(settledWake).toMatchObject({ id: wake.id, state: "cancelled" });
      expect(settledWake.successorRunId).toBeTruthy();
      expect(db.getRun(settledWake.successorRunId!)).toMatchObject({ status: "cancelled" });
      expect(db.pendingMsgCount("acp:outward", chatKey)).toBe(1);
      expect(readFileSync(executionLog, "utf8").trim().split("\n").filter((line) =>
        (JSON.parse(line) as string).includes("WAIT_FOR_RELEASE shutdown race fixture"))).toHaveLength(1);
      expect(output).not.toContain("fatal");
    } catch (error) {
      throw new Error(`${String(error)} output=${output} continuations=${JSON.stringify(listRunContinuations(db, "acp:outward"))} pending=${JSON.stringify(db.raw.prepare("SELECT * FROM pending_messages").all())} runs=${JSON.stringify(db.listRunningRuns("acp:outward"))} exit=${worker.exitCode} signal=${worker.signalCode}`);
    } finally {
      writeFileSync(release, "release");
      if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGTERM");
      if (worker.exitCode === null && worker.signalCode === null) await Promise.race([
        new Promise<void>((resolve) => worker.once("exit", () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 12_000)),
      ]);
      if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
      db.close(); rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("discovers independent work after a Run settles while its detached tool survives", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "resident-progress-")));
    const dbPath = join(root, "bridge.sqlite");
    const db = openDb(dbPath, { databaseRole: "interactive" });
    const sessions = new OutwardAcpSessionRepository(db.raw);
    for (const id of ["a", "b", "c"]) sessions.create({ sessionId: id, conversationId: `acp:${id}`, cwd: root });
    const enqueue = (id: string, prompt: string) => db.enqueueMsg("acp:outward", `acp:${id}`, { chatId: id, chatType: "acp", prompt, scheduledOccurrenceKey: `acp-queue:${id}` });
    enqueue("a", "DETACHED_CONTAINMENT_FIXTURE");
    enqueue("b", "work B");
    const home = join(root, "home"); mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "auth.json"), "{}");
    const started = join(root, "detached.pid"); const executionLog = join(root, "execution.log");
    const child = spawn(process.execPath, ["--import", "tsx", "src/acpServer/continuationWorker.ts"], {
      cwd: process.cwd(), env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AGENT_BRIDGE_"))), HOME: home, DB_PATH: dbPath, NODE_ENV: "test", AGENT_BRIDGE_INSTALLATION_ID: "",
        BRIDGE_PROJECT_DIR: root, BRIDGE_PROVIDER_LOCK: "codex", INTERACTIVE_CLI_CHAIN: "codex",
        CODEX_ACP_COMMAND: process.execPath, CODEX_ACP_ARGS: `${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")} ${join(process.cwd(), "test/support/fakeAcpAgent.ts")}`,
        AGENT_BRIDGE_MAX_CONCURRENT_EXECUTIONS: "2", AGENT_BRIDGE_EXECUTION_COORDINATION_DB_PATH: dbPath, FAKE_ACP_DETACHED_PID: started, FAKE_ACP_EXECUTION_LOG: executionLog,
        FAKE_ACP_STORE: join(root, "store.json") }, stdio: ["ignore", "pipe", "pipe"],
    });
    let errors = ""; child.stdout.on("data", (data) => { errors += String(data); }); child.stderr.on("data", (data) => { errors += String(data); });
    let peak = 0;
    let detachedPid = 0;
    let detachedStart: string | null = null;
    const detachedExecuting = () => {
      if (!detachedStart || readProcessStartTicks(detachedPid) !== detachedStart) return false;
      try {
        const stat = readFileSync(`/proc/${detachedPid}/stat`, "utf8");
        const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
        return state !== "Z" && state !== "X";
      } catch { return false; }
    };
    const monitor = setInterval(() => {
      peak = Math.max(peak, db.executionCapacityCount());
    }, 20);
    try {
      await until(() => existsSync(started), `A did not start`);
      detachedPid = Number(readFileSync(started, "utf8"));
      detachedStart = readProcessStartTicks(detachedPid);
      expect(detachedStart).not.toBeNull();
      await until(() => db.raw.prepare("SELECT 1 FROM bridge_runs WHERE surface_identity = ? AND chat_id = ? AND status = 'done'").get("acp:outward", "acp:a") !== undefined,
        `A Run did not settle: ${errors}`);
      // Terminal Run persistence precedes asynchronous lane settlement in the
      // outward executor. Wait for the actual release, not just status=done.
      await until(() => (db.raw.prepare("SELECT COUNT(*) AS n FROM execution_locks WHERE surface = ? AND chat_key = ?").get("acp:outward", "acp:a") as { n: number }).n === 0,
        "A's settled Run did not release its lane");
      // B can claim its own slot as soon as A releases its lease.
      expect(db.raw.prepare(`SELECT claims.execution_id FROM execution_capacity_claims AS claims
        JOIN bridge_runs AS runs ON runs.run_id = claims.execution_id
        WHERE runs.surface_identity = ? AND runs.chat_id = ?`).get("acp:outward", "acp:a")).toBeUndefined();
      expect(detachedExecuting(), "the detached tool should still be executing after A settles").toBe(true);
      await until(() => db.pendingMsgCount("acp:outward", "acp:b") === 0, `B was starved: ${errors}`);
      enqueue("c", "work C");
      await until(() => db.pendingMsgCount("acp:outward", "acp:c") === 0, `C was starved: ${errors}`);
      expect(peak).toBeLessThanOrEqual(2);
      expect(detachedExecuting(), "the detached tool should survive while B and C complete").toBe(true);
      const runs = db.raw.prepare("SELECT chat_id, status FROM bridge_runs WHERE surface_identity = ? ORDER BY chat_id").all("acp:outward");
      expect(runs).toHaveLength(3);
      expect(runs).toEqual(expect.arrayContaining([{ chat_id: "acp:b", status: "done" }, { chat_id: "acp:c", status: "done" }, expect.objectContaining({ chat_id: "acp:a" })]));
      const log = readFileSync(executionLog, "utf8");
      for (const prompt of ["DETACHED_CONTAINMENT_FIXTURE", "work B", "work C"]) expect(log.trim().split("\n").map((line) => JSON.parse(line) as string).filter((text) => text.includes(prompt))).toHaveLength(1);
      await until(() => db.pendingMsgCount("acp:outward", "acp:a") === 0, `A did not settle: ${errors}`);
      expect(db.executionCapacityCount()).toBe(0);
      expect(child.exitCode).toBeNull();
      child.kill("SIGTERM");
      await until(() => child.exitCode !== null || child.signalCode !== null, "worker did not shut down", 5000);
      expect(child.exitCode).toBe(0);
    } catch (error) { throw new Error(`${String(error)} logs=${errors} rows=${JSON.stringify(db.raw.prepare("SELECT * FROM pending_messages").all())} runs=${JSON.stringify(db.listRunningRuns("acp:outward"))} exit=${child.exitCode}`); } finally {
      clearInterval(monitor);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      if (child.exitCode === null && child.signalCode === null) await Promise.race([new Promise<void>((resolve) => child.once("exit", () => resolve())), new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      if (detachedStart && readProcessStartTicks(detachedPid) === detachedStart) {
        try { process.kill(detachedPid, "SIGKILL"); } catch {}
      }
      db.close(); rmSync(root, { recursive: true, force: true });
    }
  }, 40000);
});
