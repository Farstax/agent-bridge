import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";
import { readProcessStartTicks } from "../src/runOwnedProcesses.js";

async function until(test: () => boolean, message: string, ms = 14000) {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("resident outward worker", () => {
  it("discovers independent work while a lane is busy", async () => {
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
    const started = join(root, "detached.pid"); const release = join(root, "release"); const executionLog = join(root, "execution.log");
    const child = spawn(process.execPath, ["--import", "tsx", "--import", "./test/support/denyDetachedSignal.mjs", "src/acpServer/continuationWorker.ts"], {
      cwd: process.cwd(), env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AGENT_BRIDGE_"))), HOME: home, DB_PATH: dbPath, NODE_ENV: "test", AGENT_BRIDGE_INSTALLATION_ID: "",
        BRIDGE_PROJECT_DIR: root, BRIDGE_PROVIDER_LOCK: "codex", INTERACTIVE_CLI_CHAIN: "codex",
        CODEX_ACP_COMMAND: process.execPath, CODEX_ACP_ARGS: `${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")} ${join(process.cwd(), "test/support/fakeAcpAgent.ts")}`,
        AGENT_BRIDGE_MAX_CONCURRENT_EXECUTIONS: "2", AGENT_BRIDGE_EXECUTION_COORDINATION_DB_PATH: dbPath, FAKE_ACP_DETACHED_PID: started, FAKE_ACP_CONTAINMENT_RELEASE: release, FAKE_ACP_EXECUTION_LOG: executionLog,
        FAKE_ACP_STORE: join(root, "store.json") }, stdio: ["ignore", "pipe", "pipe"],
    });
    let errors = ""; child.stdout.on("data", (data) => { errors += String(data); }); child.stderr.on("data", (data) => { errors += String(data); });
    let peak = 0;
    let detachedPid = 0;
    let detachedStart: string | null = null;
    let lostFence = false;
    let checkFence = false;
    const monitor = setInterval(() => {
      peak = Math.max(peak, db.executionCapacityCount());
      if (checkFence && !(db.raw.prepare("SELECT 1 FROM execution_locks WHERE surface = ? AND chat_key = ?").get("acp:outward", "acp:a"))) lostFence = true;
    }, 20);
    try {
      await until(() => existsSync(started), `A did not start`);
      detachedPid = Number(readFileSync(started, "utf8"));
      detachedStart = readProcessStartTicks(detachedPid);
      expect(detachedStart).not.toBeNull();
      checkFence = true;
      await until(() => db.pendingMsgCount("acp:outward", "acp:b") === 0, `B was starved: ${errors}`);
      enqueue("c", "work C");
      await until(() => db.pendingMsgCount("acp:outward", "acp:c") === 0, `C was starved: ${errors}`);
      expect(db.raw.prepare("SELECT COUNT(*) AS n FROM execution_locks WHERE surface = ? AND chat_key = ?").get("acp:outward", "acp:a")).toMatchObject({ n: 1 });
      expect(db.executionCapacityCount()).toBe(1);
      expect(peak).toBeLessThanOrEqual(2);
      expect(lostFence).toBe(false);
      expect(readProcessStartTicks(detachedPid)).toBe(detachedStart);
      expect(() => process.kill(detachedPid, 0)).not.toThrow();
      const runs = db.raw.prepare("SELECT chat_id, status FROM bridge_runs WHERE surface_identity = ? ORDER BY chat_id").all("acp:outward");
      expect(runs).toHaveLength(3);
      expect(runs).toEqual(expect.arrayContaining([{ chat_id: "acp:b", status: "done" }, { chat_id: "acp:c", status: "done" }, expect.objectContaining({ chat_id: "acp:a" })]));
      const log = readFileSync(executionLog, "utf8");
      for (const prompt of ["DETACHED_CONTAINMENT_FIXTURE", "work B", "work C"]) expect(log.trim().split("\n").map((line) => JSON.parse(line) as string).filter((text) => text.includes(prompt))).toHaveLength(1);
      checkFence = false;
      writeFileSync(release, "release");
      await until(() => db.pendingMsgCount("acp:outward", "acp:a") === 0, `A did not settle: ${errors}`);
      expect(child.exitCode).toBeNull();
      child.kill("SIGTERM");
      await until(() => child.exitCode !== null || child.signalCode !== null, "worker did not shut down", 5000);
      expect(child.exitCode).toBe(0);
    } catch (error) { throw new Error(`${String(error)} logs=${errors} rows=${JSON.stringify(db.raw.prepare("SELECT * FROM pending_messages").all())} runs=${JSON.stringify(db.listRunningRuns("acp:outward"))} exit=${child.exitCode}`); } finally {
      clearInterval(monitor);
      writeFileSync(release, "release");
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
