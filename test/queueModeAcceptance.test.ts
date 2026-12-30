import { describe, expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../src/db.js";
import { BridgeEngine } from "../src/engine.js";
import { IDLE_UPGRADE_FENCE_KEY, RolloutAdmissionError } from "../src/rolloutAdmissionGate.js";
import { busyMessageModeSettingKey } from "../src/busyMessageMode.js";
import { runCli as realRunCli, shutdownCliProcessesAndWait } from "../src/cli.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acpEngineExec } from "./support/acpEngineExec.js";

function client() {
  return { sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }), sendChatAction: vi.fn(), sendPhoto: vi.fn(), sendDocument: vi.fn(), getUpdates: vi.fn(), setMyCommands: vi.fn(), answerCallbackQuery: vi.fn(), editMessageText: vi.fn() } as any;
}

function engine(db: any, c: any, runCli = vi.fn(), busyMessageMode: "augment" | "interrupt" | "queue" = "augment", workingDir = process.cwd()) {
  return new BridgeEngine({ surfaceIdentity: "telegram:interactive", kind: "grok", botConfig: { command: "grok", modelPreference: [] }, allowedUserIds: new Set(["42"]), executionMode: "safe", busyMessageMode, pollIntervalMs: 1, workingDir, fullConfig: { bots: { claude: { command: "cursor", modelPreference: [] } } } as any }, db, c, acpEngineExec(runCli));
}

function callback(data: string, from = 42, threadId = 7) {
  return { id: `cb-${data}`, data, from: { id: from }, message: { message_id: 12, chat: { id: 100, type: "private" }, message_thread_id: threadId } } as any;
}

async function waitForFile(path: string): Promise<void> {
  await vi.waitFor(() => expect(existsSync(path)).toBe(true), { timeout: 2_000 });
}

// A real child takes the workspace lock of its working directory. Sharing this
// checkout would queue it behind other test files' children, so give it its own.
function privateWorkspace(): string {
  const workspace = mkdtempSync(join(tmpdir(), "queue-mode-"));
  mkdirSync(join(workspace, ".git"));
  return workspace;
}

// Runs after a failed assertion too, so no child is left holding or awaiting a lock.
function cleanUpRealRun(run: Promise<unknown>, db: ReturnType<typeof openDb>, workspace: string): void {
  onTestFinished(async () => {
    await shutdownCliProcessesAndWait();
    await run.catch(() => {});
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  });
}

describe("queue mode callback acceptance", () => {
  it.each(["receipt", "legacy marker"])("declines busy-mode set and null reset truthfully under %s without touching the existing value", async gate => {
    const db = openDb(":memory:"); const c = client(); const runCli = vi.fn(); const subject = engine(db, c, runCli);
    try {
      await subject.handleCallback(callback("queue_mode:queue"));
      const key = busyMessageModeSettingKey("telegram:interactive", "100:7");
      expect(db.getSetting(key)).toBe("queue");
      c.answerCallbackQuery.mockClear();
      c.editMessageText.mockClear();
      c.sendMessage.mockClear();
      let closed = true;
      if (gate === "receipt") db.raw.function("bridge_admit", { directOnly: true }, value => {
        expect(db.raw.inTransaction).toBe(true);
        if (closed) throw new RolloutAdmissionError();
        return value;
      });
      else db.setSetting(IDLE_UPGRADE_FENCE_KEY, "closed");
      for (const mode of ["interrupt", "reset"]) {
        await subject.handleCallback(callback("queue_mode:" + mode));
        expect(db.getSetting(key)).toBe("queue");
        expect(c.answerCallbackQuery).toHaveBeenLastCalledWith(expect.objectContaining({ text: expect.stringMatching(/update in progress/i) }));
        expect(c.editMessageText).not.toHaveBeenCalled();
        expect(c.sendMessage).not.toHaveBeenCalled();
      }
      expect(runCli).not.toHaveBeenCalled();
      closed = false;
      db.raw.prepare("DELETE FROM settings WHERE key = ?").run(IDLE_UPGRADE_FENCE_KEY);
      await subject.handleCallback(callback("queue_mode:interrupt"));
      expect(db.getSetting(key)).toBe("interrupt");
      await subject.handleCallback(callback("queue_mode:reset"));
      expect(db.getSetting(key)).toBeNull();
    } finally { db.close(); }
  });


  it.each(["augment", "interrupt", "queue"])("persists an authorised %s selection and reset at the callback boundary", async (mode) => {
    const db = openDb(":memory:"); const c = client(); const runCli = vi.fn(); const subject = engine(db, c, runCli);
    await subject.handleCallback(callback(`queue_mode:${mode}`));
    const key = busyMessageModeSettingKey("telegram:interactive", "100:7");
    expect(db.getSetting(key)).toBe(mode);
    expect(runCli).not.toHaveBeenCalled();
    await subject.handleCallback(callback("queue_mode:reset"));
    expect(db.getSetting(key)).toBeNull();
    db.close();
  });

  it("rejects unauthorised and malformed callbacks without changing another topic or surface", async () => {
    const db = openDb(":memory:"); const c = client(); const subject = engine(db, c);
    const topicKey = busyMessageModeSettingKey("telegram:interactive", "100:8");
    const discordKey = busyMessageModeSettingKey("discord:interactive", "100:7");
    db.setSetting(topicKey, "queue"); db.setSetting(discordKey, "interrupt");
    await subject.handleCallback(callback("queue_mode:interrupt", 99));
    await subject.handleCallback(callback("queue_mode:not-a-mode"));
    expect(db.getSetting(topicKey)).toBe("queue");
    expect(db.getSetting(discordKey)).toBe("interrupt");
    expect(db.getSetting(busyMessageModeSettingKey("telegram:interactive", "100:7"))).toBeNull();
    db.close();
  });

  it("keeps an active run untouched and queues the next ordinary message after switching to queue", async () => {
    const db = openDb(":memory:"); const c = client();
    let release!: (value: string) => void;
    const runCli = vi.fn()
      .mockImplementationOnce(() => new Promise<string>((resolve) => { release = resolve; }))
      .mockResolvedValue([JSON.stringify({ type: "text", data: "second complete" }), JSON.stringify({ type: "end", sessionId: "cursor-second", stopReason: "end_turn" })].join("\n") + "\n");
    const subject = engine(db, c, runCli);
    const first = subject.handleMessages([{ message_id: 1, chat: { id: 100, type: "private" }, from: { id: 42 }, message_thread_id: 7, text: "first" } as any]);
    await vi.waitFor(() => expect(runCli).toHaveBeenCalledOnce());

    await subject.handleCallback(callback("queue_mode:queue"));
    await subject.handleMessages([{ message_id: 2, chat: { id: 100, type: "private" }, from: { id: 42 }, message_thread_id: 7, text: "second" } as any]);

    expect(runCli).toHaveBeenCalledOnce();
    // The active turn is its Run; only the new turn waits in the queue, neither
    // merged nor cancelled.
    expect(db.raw.prepare("SELECT status FROM bridge_runs").all()).toEqual([{ status: "running" }]);
    expect(db.dequeueMsgs("telegram:interactive", "100:7").map((row) => row.prompt)).toEqual(["second"]);
    release([JSON.stringify({ type: "text", data: "first complete" }), JSON.stringify({ type: "end", sessionId: "cursor-first", stopReason: "end_turn" })].join("\n") + "\n");
    await first;
    db.close();
  });

  it("leaves the active run alone until the next interrupt-mode message cancels it", async () => {
    const db = openDb(":memory:"); const c = client(); const workspace = privateWorkspace(); const ready = join(workspace, "ready");
    const successor = vi.fn().mockResolvedValue([JSON.stringify({ type: "text", data: "second complete" }), JSON.stringify({ type: "end", sessionId: "cursor-second", stopReason: "end_turn" })].join("\n") + "\n");
    const run = vi.fn().mockImplementationOnce((_command, _args, cwd, options) => realRunCli(process.execPath,
      ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(()=>{},10000)", ready], cwd, options)).mockImplementationOnce(successor);
    const subject = engine(db, c, run, "augment", workspace);
    const first = subject.handleMessages([{ message_id: 1, chat: { id: 100, type: "private" }, from: { id: 42 }, message_thread_id: 7, text: "first" } as any]);
    cleanUpRealRun(first, db, workspace);
    await waitForFile(ready);
    await subject.handleCallback(callback("queue_mode:interrupt"));
    expect(run).toHaveBeenCalledOnce();
    await subject.handleMessages([{ message_id: 2, chat: { id: 100, type: "private" }, from: { id: 42 }, message_thread_id: 7, text: "second" } as any]);
    await first;
    expect(successor).toHaveBeenCalledOnce();
  }, 8_000);

  it("stops an unsteerable active augment and resumes the original instruction with the addition", async () => {
    const db = openDb(":memory:"); const c = client(); const workspace = privateWorkspace(); const ready = join(workspace, "ready");
    const successor = vi.fn().mockResolvedValue([JSON.stringify({ type: "text", data: "combined complete" }), JSON.stringify({ type: "end", sessionId: "cursor-combined", stopReason: "end_turn" })].join("\n") + "\n");
    const run = vi.fn().mockImplementationOnce((_command, _args, cwd, options) => realRunCli(process.execPath,
      ["-e", "const fs=require('node:fs');fs.writeFileSync(process.argv[1],'ready');setTimeout(()=>process.exit(71),5000);setInterval(()=>{if(fs.existsSync(process.argv[1]+'.finish')){console.log(JSON.stringify({type:'text',data:'first complete'}));console.log(JSON.stringify({type:'end',sessionId:'cursor-first',stopReason:'end_turn'}));process.exit(0)}},10)", ready], cwd, options)).mockImplementationOnce(successor);
    const subject = engine(db, c, run, "augment", workspace);
    const first = subject.handleMessages([{ message_id: 1, chat: { id: 100, type: "private" }, from: { id: 42 }, message_thread_id: 7, text: "first" } as any]);
    cleanUpRealRun(first, db, workspace);
    await waitForFile(ready);
    await subject.handleMessages([{ message_id: 2, chat: { id: 100, type: "private" }, from: { id: 42 }, message_thread_id: 7, text: "second" } as any]);
    writeFileSync(`${ready}.finish`, "finish");
    await first;
    expect(successor).toHaveBeenCalledOnce();
    expect(successor.mock.calls[0][1][1]).toContain("first");
    expect(successor.mock.calls[0][1][1]).toContain("second");
    expect(successor.mock.calls[0][1][1]).toContain("inspect");
    expect(successor.mock.calls[0][1][1]).toContain("[Agent Bridge augment continuation]");
    expect(successor.mock.calls[0][1][1]).not.toContain("previous provider became unavailable");
    expect(db.raw.prepare("SELECT text FROM conversation_turns WHERE role = 'user' ORDER BY id").all())
      .toEqual([{ text: "second" }]);
    expect(db.raw.prepare("SELECT key FROM settings WHERE key GLOB 'augment-fallback:v1:*'").all()).toEqual([]);
    expect(db.raw.prepare("SELECT status FROM bridge_runs ORDER BY started_at").all()).toEqual([{ status: "cancelled" }, { status: "done" }]);
  }, 8_000);
});
