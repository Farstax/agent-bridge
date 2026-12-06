import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { BTW_PENDING_OCCURRENCE_KEY, openDb, type BridgeDb } from "../src/db.js";
import { BridgeEngine } from "../src/engine.js";
import { withExecutionCapacity } from "../src/executionCapacity.js";
import { acpEngineExec } from "./support/acpEngineExec.js";

describe("global provider execution capacity", () => {
  const dbs: BridgeDb[] = [];
  const paths: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const db of dbs.splice(0)) db.close();
    for (const path of paths.splice(0)) {
      rmSync(path, { force: true });
      rmSync(`${path}-wal`, { force: true });
      rmSync(`${path}-shm`, { force: true });
    }
  });

  it("atomically shares a cap across separate surface databases using one existing coordinator", () => {
    const coordinatorPath = join(tmpdir(), `execution-capacity-${Date.now()}-${Math.random()}.sqlite`);
    paths.push(coordinatorPath);
    const telegram = openDb(coordinatorPath, { serviceId: "telegram:interactive", runId: "telegram-process" });
    const discord = openDb(coordinatorPath, { serviceId: "discord:interactive", runId: "discord-process" });
    dbs.push(telegram, discord);

    const first = telegram.acquireExecutionCapacity(2, "telegram:chat-1", "telegram-lane-1");
    const second = discord.acquireExecutionCapacity(2, "discord:channel-1", "discord-lane-1");
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(telegram.executionCapacityCount()).toBe(2);
    expect(discord.acquireExecutionCapacity(2, "discord:channel-2", "discord-lane-2")).toBeNull();

    expect(telegram.releaseExecutionCapacity(first!)).toBe(true);
    expect(discord.acquireExecutionCapacity(2, "discord:channel-2", "discord-lane-2")).not.toBeNull();
  });

  it("reuses only the exact Run's live host-slot claim without double admission", async () => {
    const path = join(tmpdir(), `execution-capacity-reuse-${Date.now()}-${Math.random()}.sqlite`);
    paths.push(path);
    const db = openDb(path, { serviceId: "outward:interactive", runId: "owner-process" });
    dbs.push(db);
    const options = { maxConcurrentExecutions: 1, executionCapacityDb: db };
    const onLost = vi.fn();
    await withExecutionCapacity(options, "run-1", "lane-1", onLost, async (claim) => {
      expect(claim).toBeDefined();
      expect(db.executionCapacityCount()).toBe(1);
      await withExecutionCapacity(options, "run-1", "lane-1", onLost, async () => {
        expect(db.executionCapacityCount()).toBe(1);
        expect(db.acquireExecutionCapacity(1, "other-run", "other-lane")).toBeNull();
      }, claim);
      expect(db.executionCapacityCount()).toBe(1);
      const unrelated = vi.fn(async () => undefined);
      await expect(withExecutionCapacity(options, "run-2", "lane-2", onLost, unrelated, claim))
        .rejects.toThrow("execution capacity ownership lost");
      expect(unrelated).not.toHaveBeenCalled();
      expect(onLost).toHaveBeenCalledOnce();
    });
    expect(db.executionCapacityCount()).toBe(0);
  });

  it("does not reclaim an expired slot while a recorded provider survives its owner", async () => {
    const path = join(tmpdir(), `execution-capacity-process-${Date.now()}-${Math.random()}.sqlite`);
    paths.push(path);
    const start = Date.now();
    let now = start;
    const observer = openDb(path, { serviceId: "observer", runId: "observer-process", lockLeaseMs: 1000, clock: () => now });
    dbs.push(observer);
    const owner = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { openDb } from "./src/db.ts";
      import { spawn } from "node:child_process";
      import { readFileSync } from "node:fs";
      const db = openDb(process.argv[1], { serviceId: "owner", runId: "owner-process", lockLeaseMs: 1000, clock: () => Number(process.argv[2]) });
      if (!db.acquireExecutionCapacity(1, "native-capacity-test-run", "lane")) process.exit(2);
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        env: { ...process.env, AGENT_BRIDGE_RUN_ID: "native-capacity-test-run" },
        stdio: "ignore"
      });
      child.once("spawn", () => {
        const stat = readFileSync("/proc/" + child.pid + "/stat", "utf8");
        const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
        db.insertRun("native-capacity-test-run", { surfaceIdentity: "telegram:interactive", chatKey: "capacity-test" }, "codex");
        db.insertEvent("native-capacity-test-run", 1, "run.started", new Date().toISOString(), {
          type: "run.started", runId: "native-capacity-test-run", process: { pid: child.pid, startTicks },
        });
        process.send({ pid: child.pid });
      });
      setInterval(() => {}, 1000);
    `, path, String(start)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = once(owner, "exit");
    let nativePid: number | undefined;
    try {
      const [message] = await once(owner, "message") as [{ pid: number }];
      nativePid = message.pid;
      expect(observer.executionCapacityCount()).toBe(1);
      owner.kill("SIGSTOP");
      now += 1001;
      expect(observer.acquireExecutionCapacity(1, "contender", "other-lane")).toBeNull();
      expect(observer.executionCapacityCount()).toBe(1);
      owner.kill("SIGKILL");
      await exited;
      expect(observer.acquireExecutionCapacity(1, "contender", "other-lane")).toBeNull();
      expect(observer.executionCapacityCount()).toBe(1);
      try { process.kill(nativePid!, "SIGKILL"); } catch {}
      await new Promise((resolve) => setTimeout(resolve, 25));
      const claim = observer.acquireExecutionCapacity(1, "contender", "other-lane");
      expect(claim).not.toBeNull();
      expect(observer.releaseExecutionCapacity(claim!)).toBe(true);
      expect(() => process.kill(nativePid!, 0)).toThrow();
    } finally {
      owner.kill("SIGKILL");
      if (nativePid) { try { process.kill(nativePid, "SIGKILL"); } catch {} }
      await exited;
    }
  }, 15000);

  // Review 6176626919: an owner that stays alive must give its slot back by itself.
  it.each(["main Run", "/btw side execution"] as const)("recovers the only slot of a %s after every synchronous release write failed", async (kind) => {
    const path = join(tmpdir(), `execution-capacity-release-${Date.now()}-${Math.random()}.sqlite`);
    paths.push(path);
    const db = openDb(path, { serviceId: "telegram:interactive", runId: "live-owner", lockLeaseMs: 300 });
    dbs.push(db);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let active = 0; let peak = 0; let finishFirst!: () => void;
    const firstMayEnd = new Promise<void>((resolve) => { finishFirst = resolve; });
    const runCli = vi.fn(async () => {
      peak = Math.max(peak, active += 1);
      if (runCli.mock.calls.length === 1) await firstMayEnd;
      active -= 1;
      return JSON.stringify({ type: "text", data: "done" }) + "\n" + JSON.stringify({ type: "end", sessionId: "session" }) + "\n";
    });
    const client = {
      sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }), sendChatAction: vi.fn().mockResolvedValue({ ok: true }), editMessageText: vi.fn().mockResolvedValue({ ok: true }),
    } as any;
    const engine = new BridgeEngine({
      kind: "claude", surfaceIdentity: "telegram:interactive", botConfig: { command: "claude", modelPreference: [] }, allowedUserIds: new Set(["42"]), executionMode: "safe", busyMessageMode: "queue", pollIntervalMs: 1_000, workingDir: process.cwd(), maxConcurrentExecutions: 1, executionCapacityDb: db,
    }, db, client, acpEngineExec(runCli));
    const submit = (chat: number) => engine.handleMessages([{ message_id: chat, chat: { id: chat, type: "private" }, from: { id: 42, first_name: "operator" }, text: "run" }]);
    const first = kind === "main Run" ? submit(101) : (engine as any)._executeBtw("side question", 101, "101", undefined, 42);
    await vi.waitFor(() => expect(runCli).toHaveBeenCalledTimes(1));
    const second = submit(202);
    await vi.waitFor(() => expect(db.pendingMsgCount("telegram:interactive", "202")).toBe(1));
    // While the provider lives, an expired lease still never yields a second slot.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(runCli).toHaveBeenCalledTimes(1);

    const release = vi.spyOn(db, "releaseExecutionCapacity");
    db.raw.exec("CREATE TRIGGER fail_release BEFORE DELETE ON execution_capacity_claims BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    finishFirst();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(release.mock.results.length).toBeGreaterThan(0);
    expect(release.mock.results.every((result) => result.type === "throw")).toBe(true);
    expect(runCli).toHaveBeenCalledTimes(1);

    db.raw.exec("DROP TRIGGER fail_release");
    // No restart, no new message: the same live owner frees the slot and the queue moves.
    await vi.waitFor(() => expect(runCli).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    await second;
    await vi.waitFor(() => expect(db.pendingMsgCount("telegram:interactive", "202")).toBe(0));
    expect(peak).toBe(1);
    expect(db.executionCapacityCount()).toBe(0);
    // Proven release ends the retry.
    const settledCalls = release.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(release.mock.calls.length).toBe(settledCalls);
  }, 15_000);

  it("records the queued-capacity notice once per durable receipt", () => {
    const path = join(tmpdir(), `execution-capacity-notice-${Date.now()}-${Math.random()}.sqlite`);
    paths.push(path);
    const db = openDb(path, { serviceId: "telegram:interactive", runId: "process" });
    dbs.push(db);
    const id = db.enqueueMsg("telegram:interactive", "101", { prompt: "run", chatId: 101, chatType: "private" });
    expect(db.markExecutionCapacityNotified(id)).toBe(true);
    expect(db.markExecutionCapacityNotified(id)).toBe(false);
  });

  it("keeps the unrestricted default: three simultaneous chats all start without a coordinator", async () => {
    const path = join(tmpdir(), `execution-capacity-default-${Date.now()}-${Math.random()}.sqlite`);
    paths.push(path);
    const db = openDb(path, { serviceId: "telegram:interactive", runId: "process" });
    dbs.push(db);
    const pending: Array<() => void> = [];
    const runCli = vi.fn(() => new Promise<string>((resolve) => pending.push(() => resolve(JSON.stringify({ type: "text", data: "done" }) + "\n" + JSON.stringify({ type: "end", sessionId: "session" }) + "\n"))));
    const client = {
      capabilities: { maxMessageLength: 4096, editMessages: true, deleteMessages: true, previewStreaming: true, threads: true, attachments: true, typing: true, polling: true, remoteFileDownload: true, richMessages: true, passiveSurroundingContext: false, formatting: "telegram-html" },
      sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }), sendChatAction: vi.fn().mockResolvedValue({ ok: true }), setMyCommands: vi.fn().mockResolvedValue({ ok: true }), answerCallbackQuery: vi.fn().mockResolvedValue({ ok: true }), editMessageText: vi.fn().mockResolvedValue({ ok: true }), deleteMessage: vi.fn().mockResolvedValue({ ok: true }), sendPhoto: vi.fn().mockResolvedValue({ ok: true }), sendDocument: vi.fn().mockResolvedValue({ ok: true }), getUpdates: vi.fn().mockResolvedValue({ ok: true, result: [] }),
    } as any;
    const engine = new BridgeEngine({
      kind: "grok", surfaceIdentity: "telegram:interactive", botConfig: { command: "grok", modelPreference: [] }, allowedUserIds: new Set(["42"]), executionMode: "safe", busyMessageMode: "queue", pollIntervalMs: 1_000, workingDir: process.cwd(),
    }, db, client, acpEngineExec(runCli));
    const runs = [101, 202, 303].map((chatId, index) => engine.handleMessages([{ message_id: index + 1, chat: { id: chatId, type: "private" }, from: { id: 42, first_name: "operator" }, text: "run" }]));
    await vi.waitFor(() => expect(runCli).toHaveBeenCalledTimes(3));
    expect(client.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("All agents are currently busy") }));
    pending.splice(0).forEach((resolve) => resolve());
    await Promise.all(runs);
  });

  it("queues a third cross-surface provider invocation once and starts it after a shared slot releases", async () => {
    const coordinatorPath = join(tmpdir(), `execution-capacity-engine-${Date.now()}-${Math.random()}.sqlite`);
    const telegramPath = `${coordinatorPath}.telegram`;
    const discordPath = `${coordinatorPath}.discord`;
    const slackPath = `${coordinatorPath}.slack`;
    paths.push(coordinatorPath, telegramPath, discordPath, slackPath);
    const coordinatorA = openDb(coordinatorPath, { serviceId: "telegram:interactive", runId: "telegram-coordinator" });
    const coordinatorB = openDb(coordinatorPath, { serviceId: "discord:interactive", runId: "discord-coordinator" });
    const coordinatorC = openDb(coordinatorPath, { serviceId: "slack:interactive", runId: "slack-coordinator" });
    const telegramDb = openDb(telegramPath, { serviceId: "telegram:interactive", runId: "telegram-process" });
    const discordDb = openDb(discordPath, { serviceId: "discord:interactive", runId: "discord-process" });
    const slackDb = openDb(slackPath, { serviceId: "slack:interactive", runId: "slack-process" });
    dbs.push(coordinatorA, coordinatorB, coordinatorC, telegramDb, discordDb, slackDb);

    const createCli = () => {
      const pending: Array<{ resolve: () => void }> = [];
      const runCli = vi.fn(() => new Promise<string>((resolve) => pending.push({ resolve: () => resolve(JSON.stringify({ type: "text", data: "done" }) + "\n" + JSON.stringify({ type: "end", sessionId: "session" }) + "\n") })));
      return { runCli, pending };
    };
    const telegramCli = createCli();
    const discordCli = createCli();
    const slackCli = createCli();
    const client = () => ({
      capabilities: { maxMessageLength: 4096, editMessages: true, deleteMessages: true, previewStreaming: true, threads: true, attachments: true, typing: true, polling: true, remoteFileDownload: true, richMessages: true, passiveSurroundingContext: false, formatting: "telegram-html" },
      sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }), sendChatAction: vi.fn().mockResolvedValue({ ok: true }), setMyCommands: vi.fn().mockResolvedValue({ ok: true }), answerCallbackQuery: vi.fn().mockResolvedValue({ ok: true }), editMessageText: vi.fn().mockResolvedValue({ ok: true }), deleteMessage: vi.fn().mockResolvedValue({ ok: true }), sendPhoto: vi.fn().mockResolvedValue({ ok: true }), sendDocument: vi.fn().mockResolvedValue({ ok: true }), getUpdates: vi.fn().mockResolvedValue({ ok: true, result: [] }),
    } as any);
    const makeEngine = (surfaceIdentity: string, db: BridgeDb, coordinator: BridgeDb, clientInstance: any, runCli: ReturnType<typeof vi.fn>) => new BridgeEngine({
      kind: "grok", surfaceIdentity, botConfig: { command: "grok", modelPreference: [] }, allowedUserIds: new Set(["42"]), executionMode: "safe", busyMessageMode: "queue", pollIntervalMs: 1_000, workingDir: process.cwd(), maxConcurrentExecutions: 2, executionCapacityDb: coordinator,
    }, db, clientInstance, acpEngineExec(runCli));
    const telegramClient = client();
    const discordClient = client();
    const slackClient = client();
    const telegram = makeEngine("telegram:interactive", telegramDb, coordinatorA, telegramClient, telegramCli.runCli);
    const discord = makeEngine("discord:interactive", discordDb, coordinatorB, discordClient, discordCli.runCli);
    const slack = makeEngine("slack:interactive", slackDb, coordinatorC, slackClient, slackCli.runCli);
    const message = (id: number, chatId: number) => [{ message_id: id, chat: { id: chatId, type: "private" }, from: { id: 42, first_name: "operator" }, text: "run" }];

    const first = telegram.handleMessages(message(1, 101));
    const second = discord.handleMessages(message(2, 202));
    await vi.waitFor(() => {
      expect(telegramCli.runCli).toHaveBeenCalledTimes(1);
      expect(discordCli.runCli).toHaveBeenCalledTimes(1);
    });
    const slackFailures = vi.spyOn(slackDb, "incrementFailures");
    await expect(slack.handleMessages(message(3, 303))).resolves.toBe("queued");
    expect(slackFailures).not.toHaveBeenCalled();
    expect(slackCli.runCli).not.toHaveBeenCalled();
    expect(slackDb.pendingMsgCount("slack:interactive", "303")).toBe(1);
    expect(slackClient.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "All agents are currently busy. I've queued your request and will start automatically when capacity is available." }));

    telegramCli.pending.shift()!.resolve();
    await first;
    void slack.recoverPendingQueues();
    await vi.waitFor(() => expect(slackCli.runCli).toHaveBeenCalledTimes(1));
    discordCli.pending.shift()!.resolve();
    slackCli.pending.shift()!.resolve();
    await Promise.all([second, vi.waitFor(() => expect(slackDb.pendingMsgCount("slack:interactive", "303")).toBe(0))]);
  }, 15_000);

  it("never merges a queued /btw receipt with ordinary turns", () => {
    const path = join(tmpdir(), `execution-capacity-btw-merge-${Date.now()}-${Math.random()}.sqlite`);
    paths.push(path);
    const db = openDb(path, { serviceId: "telegram:interactive", runId: "process" });
    dbs.push(db);
    const msg = (prompt: string, key?: string) => ({ prompt, chatId: 101, chatType: "private", scheduledOccurrenceKey: key });
    db.enqueueMsg("telegram:interactive", "101", msg("first"));
    db.enqueueMsg("telegram:interactive", "101", msg("side", BTW_PENDING_OCCURRENCE_KEY));
    db.enqueueMsg("telegram:interactive", "101", msg("third"));
    const handle = db.acquireLock("telegram:interactive", "101")!;
    const batches: string[][] = [];
    for (;;) {
      const rows = db.claimPendingMsgs(handle);
      if (rows.length === 0) break;
      batches.push(rows.map((row) => row.prompt));
      expect(db.completePendingMsgs(handle, rows.map((row) => row.id))).toBe(true);
    }
    expect(batches).toEqual([["first"], ["side"], ["third"]]);
  });

  it("keeps /btw lock-free beside a running turn when unrestricted", async () => {
    const path = join(tmpdir(), `execution-capacity-btw-free-${Date.now()}-${Math.random()}.sqlite`);
    paths.push(path);
    const db = openDb(path, { serviceId: "telegram:interactive", runId: "process" });
    dbs.push(db);
    const pending: Array<() => void> = [];
    const runCli = vi.fn(() => new Promise<string>((resolve) => pending.push(() => resolve(JSON.stringify({ type: "text", data: "done" }) + "\n" + JSON.stringify({ type: "end", sessionId: "session" }) + "\n"))));
    const client = {
      capabilities: { maxMessageLength: 4096, editMessages: true, deleteMessages: true, previewStreaming: true, threads: true, attachments: true, typing: true, polling: true, remoteFileDownload: true, richMessages: true, passiveSurroundingContext: false, formatting: "telegram-html" },
      sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }), sendChatAction: vi.fn().mockResolvedValue({ ok: true }), setMyCommands: vi.fn().mockResolvedValue({ ok: true }), answerCallbackQuery: vi.fn().mockResolvedValue({ ok: true }), editMessageText: vi.fn().mockResolvedValue({ ok: true }), deleteMessage: vi.fn().mockResolvedValue({ ok: true }), sendPhoto: vi.fn().mockResolvedValue({ ok: true }), sendDocument: vi.fn().mockResolvedValue({ ok: true }), getUpdates: vi.fn().mockResolvedValue({ ok: true, result: [] }),
    } as any;
    const engine = new BridgeEngine({
      kind: "claude", surfaceIdentity: "telegram:interactive", botConfig: { command: "claude", modelPreference: [] }, allowedUserIds: new Set(["42"]), executionMode: "safe", busyMessageMode: "queue", pollIntervalMs: 1_000, workingDir: process.cwd(),
    }, db, client, acpEngineExec(runCli));
    const main = engine.handleMessages([{ message_id: 1, chat: { id: 101, type: "private" }, from: { id: 42, first_name: "operator" }, text: "run" }]);
    await vi.waitFor(() => expect(runCli).toHaveBeenCalledTimes(1));
    const side = (engine as any)._executeBtw("side question", 101, "101", undefined, 42);
    await vi.waitFor(() => expect(runCli).toHaveBeenCalledTimes(2));
    expect(db.pendingMsgCount("telegram:interactive", "101")).toBe(0);
    pending.splice(0).forEach((resolve) => resolve());
    await Promise.all([main, side]);
  });

  it("keeps a /btw side execution as a durable receipt when capacity is full", async () => {
    const coordinatorPath = join(tmpdir(), `execution-capacity-btw-${Date.now()}-${Math.random()}.sqlite`);
    const firstPath = `${coordinatorPath}.first`;
    const sidePath = `${coordinatorPath}.side`;
    paths.push(coordinatorPath, firstPath, sidePath);
    const coordinatorA = openDb(coordinatorPath, { serviceId: "telegram:interactive", runId: "first-coordinator" });
    const coordinatorB = openDb(coordinatorPath, { serviceId: "discord:interactive", runId: "side-coordinator" });
    const firstDb = openDb(firstPath, { serviceId: "telegram:interactive", runId: "first-process" });
    const sideDb = openDb(sidePath, { serviceId: "discord:interactive", runId: "side-process" });
    dbs.push(coordinatorA, coordinatorB, firstDb, sideDb);
    const pending: Array<{ resolve: () => void }> = [];
    const runCli = vi.fn(() => new Promise<string>((resolve) => pending.push({ resolve: () => resolve(JSON.stringify({ type: "text", data: "done" }) + "\n" + JSON.stringify({ type: "end", sessionId: "session" }) + "\n") })));
    const client = () => ({
      capabilities: { maxMessageLength: 4096, editMessages: true, deleteMessages: true, previewStreaming: true, threads: true, attachments: true, typing: true, polling: true, remoteFileDownload: true, richMessages: true, passiveSurroundingContext: false, formatting: "telegram-html" },
      sendMessage: vi.fn().mockResolvedValue({ ok: true, result: { message_id: 1 } }), sendChatAction: vi.fn().mockResolvedValue({ ok: true }), setMyCommands: vi.fn().mockResolvedValue({ ok: true }), answerCallbackQuery: vi.fn().mockResolvedValue({ ok: true }), editMessageText: vi.fn().mockResolvedValue({ ok: true }), deleteMessage: vi.fn().mockResolvedValue({ ok: true }), sendPhoto: vi.fn().mockResolvedValue({ ok: true }), sendDocument: vi.fn().mockResolvedValue({ ok: true }), getUpdates: vi.fn().mockResolvedValue({ ok: true, result: [] }),
    } as any);
    const makeEngine = (surfaceIdentity: string, db: BridgeDb, coordinator: BridgeDb, clientInstance: any) => new BridgeEngine({
      kind: "claude", surfaceIdentity, botConfig: { command: "claude", modelPreference: [] }, allowedUserIds: new Set(["42"]), executionMode: "safe", busyMessageMode: "queue", pollIntervalMs: 1_000, workingDir: process.cwd(), maxConcurrentExecutions: 1, executionCapacityDb: coordinator,
    }, db, clientInstance, acpEngineExec(runCli));
    const first = makeEngine("telegram:interactive", firstDb, coordinatorA, client());
    const sideClient = client();
    let releaseCapacityNotice!: () => void;
    const capacityNotice = new Promise<any>((resolve) => { releaseCapacityNotice = () => resolve({ ok: true, result: { message_id: 2 } }); });
    sideClient.sendMessage.mockImplementation((request: any) =>
      /All agents are currently busy|at capacity|agents are temporarily busy/i.test(String(request?.text ?? request?.body?.text ?? ""))
        ? capacityNotice
        : Promise.resolve({ ok: true, result: { message_id: 3 } }));
    const side = makeEngine("discord:interactive", sideDb, coordinatorB, sideClient);
    const firstRun = first.handleMessages([{ message_id: 1, chat: { id: 101, type: "private" }, from: { id: 42, first_name: "operator" }, text: "run" }]);
    await vi.waitFor(() => expect(runCli).toHaveBeenCalledTimes(1));

    await (side as any)._executeBtw("side question", 202, "202", undefined, 42);
    expect(sideDb.pendingMsgCount("discord:interactive", "202")).toBe(1);
    expect(sideClient.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: "All agents are currently busy. I've queued your request and will start automatically when capacity is available." }));

    await side.handleMessages([{ message_id: 2, chat: { id: 303, type: "private" }, from: { id: 42, first_name: "operator" }, text: "ordinary request" }]);
    expect(sideDb.pendingMsgCount("discord:interactive", "303")).toBe(1);
    expect(runCli).toHaveBeenCalledTimes(1);

    try {
      pending.shift()!.resolve();
      await firstRun;
      // The informational capacity notices are still unresolved. Accepted
      // ordinary and /btw work can nevertheless execute after capacity frees.
      const btwRecovery = side.recoverPendingQueue("202");
      await vi.waitFor(() => expect(runCli).toHaveBeenCalledTimes(2));
      pending.shift()!.resolve();
      await btwRecovery;
      const ordinaryRecovery = side.recoverPendingQueue("303");
      await vi.waitFor(() => expect(runCli).toHaveBeenCalledTimes(3));
      pending.shift()!.resolve();
      await ordinaryRecovery;
      expect(sideDb.pendingMsgCount("discord:interactive", "202")).toBe(0);
      expect(sideDb.pendingMsgCount("discord:interactive", "303")).toBe(0);
    } finally { releaseCapacityNotice(); }
  });
});
