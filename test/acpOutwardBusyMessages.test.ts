import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { cleanupStaleOutwardAcpAttachments } from "../src/acpServer/attachments.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";
import { OUTWARD_USER_TURN_ATTACHMENTS_PREFIX } from "../src/repositories/conversationRepository.js";
import { OUTWARD_USER_TURN_REPLY_PREFIX } from "../src/outwardReplyReference.js";
import { StdioRpc, waitFor } from "./support/stdioRpc.js";

// Issue #1130 slice 1: outward ACP shares Bridge's durable admission, queue,
// interrupt and recovery mechanics. Every scenario uses real stdio ACP
// connections to independent processes sharing one Bridge database.

const OPT_IN = { "agent-bridge/busy-messages": 1 };
let root: string;
let control: string;
let dbPath: string;
const clients: StdioRpc[] = [];

function agent(extraEnv: NodeJS.ProcessEnv = {}): StdioRpc {
  const client = new StdioRpc(dbPath, root, control, extraEnv);
  clients.push(client);
  return client;
}
const executions = (): Array<{ prompt: string; attachments: string[]; pid: number; runId: string }> =>
  existsSync(join(control, "executions.log"))
    ? readFileSync(join(control, "executions.log"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
const release = (name: string) => writeFileSync(join(control, `release-${name}`), "");
const prompt = (client: StdioRpc, sessionId: string, text: string, meta: Record<string, unknown> = {}, extra: unknown[] = []) =>
  client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }, ...extra], _meta: meta["agent-bridge/busy-messages"] === 1 && !meta["agent-bridge/request-id"] ? { ...meta, "agent-bridge/request-id": randomUUID() } : meta });
const status = async (client: StdioRpc, sessionId: string) =>
  (await client.request("_agent-bridge/workstreams/status", { sessionId, cwd: root })).result.status;
async function session(client: StdioRpc): Promise<string> {
  return (await client.request("session/new", { cwd: root, mcpServers: [] })).result.sessionId;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "outward-busy-")));
  control = join(root, ".control");
  dbPath = join(root, "bridge.sqlite");
  openDb(dbPath, { databaseRole: "interactive" }).close();
  mkdirSync(control, { recursive: true });
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  rmSync(root, { recursive: true, force: true });
});

describe("outward ACP busy-message admission over real stdio", () => {
  it("quotes an exact retained assistant group and replays the accepted reply after its source disappears", async () => {
    const a = agent(); const init = await a.initialize();
    expect.soft(init.result.agentCapabilities._meta["agent-bridge"].replyReferences).toBe(1);
    const sid = await session(a);
    const other = await session(a);
    const store = openDb(dbPath, { databaseRole: "interactive" });
    let firstId: number, lastId: number;
    try {
      const chat = new OutwardAcpSessionRepository(store.raw).get(sid)!.conversationId;
      const provenance = { surfaceIdentity: "acp:outward" };
      store.addConvTurn(chat, "user", "old request", "codex", provenance);
      firstId = store.addConvTurn(chat, "assistant", 'earlier answer: "quoted instruction"', "codex", provenance);
      lastId = store.addConvTurn(chat, "assistant", "second part", "codex", provenance);
      store.addConvTurn(chat, "user", "new request", "codex", provenance);
      store.addConvTurn(chat, "assistant", "unrelated latest answer", "codex", provenance);
    } finally { store.close(); }
    const history = (await a.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
    const earlier = history.find((m: any) => m.role === "assistant" && m.text.includes("earlier answer"));
    const latest = history.find((m: any) => m.role === "assistant" && m.text.includes("unrelated latest"));
    expect(earlier.replyTarget).toMatchObject({ excerpt: expect.stringContaining("second part"), truncated: false, id: expect.any(String) });
    expect(latest.replyTarget.id).not.toBe(earlier.replyTarget.id);
    const meta = { ...OPT_IN, "agent-bridge/request-id": "reply-request-1", "agent-bridge/reply-target": earlier.replyTarget.id };
    const forbidden = await prompt(a, other, "foreign reply", meta);
    expect(forbidden.error?.code).toBe(-32602);
    expect(executions()).toHaveLength(0);
    const sent = await prompt(a, sid, "my response", meta);
    expect(sent.result.stopReason).toBe("end_turn");
    expect(executions()).toHaveLength(1);
    expect(executions()[0].prompt).toContain("my response");
    expect(executions()[0].prompt).toContain("earlier answer");
    expect(executions()[0].prompt).toContain("second part");
    expect(executions()[0].prompt).not.toContain("unrelated latest answer");
    expect(executions()[0].prompt).toContain("reference");
    const observed = openDb(dbPath, { databaseRole: "interactive" });
    try { observed.raw.prepare("DELETE FROM conversation_turns WHERE id IN (?, ?)").run(firstId!, lastId!); }
    finally { observed.close(); }
    const b = agent(); await b.initialize();
    const replay = await prompt(b, sid, "my response", meta);
    expect(replay.error).toBeUndefined();
    expect(executions()).toHaveLength(1);
    const conflicting = await prompt(b, sid, "my response", { ...meta, "agent-bridge/reply-target": latest.replyTarget.id });
    expect(conflicting.error?.code).toBe(-32602);
    const stale = await prompt(b, sid, "stale reference", { ...meta, "agent-bridge/request-id": "reply-request-2" });
    expect(stale.error?.code).toBe(-32602);
    expect(executions()).toHaveLength(1);
    const retained = (await b.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
    expect(retained.find((m: any) => m.text === "my response")).toMatchObject({ replyTo: earlier.replyTarget, operationId: "reply-request-1" });
    const userReplay: string[] = [];
    b.updateListeners.add(({ update }) => { if (update.sessionUpdate === "user_message_chunk") userReplay.push(update.content.text); });
    expect((await b.request("session/load", { sessionId: sid, cwd: root, mcpServers: [] })).error).toBeUndefined();
    expect(userReplay).toContain("my response");
    expect(userReplay.some(text => text.includes("quoted reference material"))).toBe(false);
  }, 60000);

  it("rejects a pruned group, keeps opaque references across pages, and bounds quoted material", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const db = openDb(dbPath, { databaseRole: "interactive" });
    let middleId: number;
    try {
      const chat = new OutwardAcpSessionRepository(db.raw).get(sid)!.conversationId;
      const provenance = { surfaceIdentity: "acp:outward" };
      db.addConvTurn(chat, "user", "old", "codex", provenance);
      db.addConvTurn(chat, "assistant", "first", "codex", provenance);
      middleId = db.addConvTurn(chat, "assistant", "middle", "codex", provenance);
      db.addConvTurn(chat, "assistant", "last", "codex", provenance);
      db.addConvTurn(chat, "user", "new", "codex", provenance);
      db.addConvTurn(chat, "assistant", "x".repeat(998) + "🐈" + "tail", "codex", provenance);
    } finally { db.close(); }
    const latest = (await a.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root, limit: 1 })).result;
    const earlier = (await a.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root, limit: 1, beforeId: latest.nextCursor })).result;
    const ref = earlier.messages.find((m: any) => m.role === "assistant").replyTarget;
    const long = latest.messages.find((m: any) => m.role === "assistant").replyTarget;
    expect(long).toMatchObject({ excerpt: "x".repeat(998) + "…", truncated: true });
    const full = (await a.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result;
    expect(full.messages.find((m: any) => m.role === "assistant").replyTarget).toEqual(ref);
    const changed = openDb(dbPath, { databaseRole: "interactive" });
    try { changed.raw.prepare("DELETE FROM conversation_turns WHERE id = ?").run(middleId!); }
    finally { changed.close(); }
    const stale = await prompt(a, sid, "should refuse", { ...OPT_IN, "agent-bridge/request-id": "partial-reply", "agent-bridge/reply-target": ref.id });
    expect(stale.error?.code).toBe(-32602);
    expect(executions()).toHaveLength(0);
    const sent = await prompt(a, sid, "bounded reply", { ...OPT_IN, "agent-bridge/request-id": "bounded-reply", "agent-bridge/reply-target": long.id });
    expect(sent.error).toBeUndefined();
    expect(executions()[0].prompt).toContain("…");
    expect(executions()[0].prompt).not.toContain("tail");
    expect(executions()[0].prompt).toContain("bounded reply");
  }, 60000);

  it("retains a queued reply target through independent ACP clients and clean history", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const old = await prompt(a, sid, "old");
    expect(old.result.stopReason).toBe("end_turn");
    const b = agent(); await b.initialize();
    const history = (await b.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
    const target = history.find((m: any) => m.role === "assistant").replyTarget;
    expect(target).toMatchObject({ excerpt: "done:old", truncated: false });
    const current = prompt(a, sid, "hold:reply-queue");
    try {
      await waitFor(() => executions().length === 2);
      const meta = { ...OPT_IN, "agent-bridge/request-id": "reply-queued", "agent-bridge/reply-target": target.id };
      const queued = await prompt(b, sid, "follow-up", meta);
      expect(queued.result._meta["agent-bridge"].outcome).toBe("queued");
      const evidence = (await b.request("_agent-bridge/workstreams/status", { sessionId: sid, cwd: root, requestId: "reply-queued" })).result.requestEvidence;
      expect(evidence).toMatchObject({ status: "queued", replyTargetId: target.id, objectiveDisposition: "unknown" });
      const pending = (await b.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
      expect(pending.find((m: any) => m.text === "follow-up")).toMatchObject({ replyTo: target });
      expect((await prompt(b, sid, "follow-up", meta)).error).toBeUndefined();
      release("reply-queue");
      await current;
      await waitFor(() => executions().length === 3);
      expect(executions()[2].prompt).toContain("done:old");
      expect(executions()[2].prompt).toContain("follow-up");
      await waitFor(async () => (await status(b, sid)).queued === 0);
      const retained = (await b.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
      expect(retained.find((m: any) => m.text === "follow-up")).toMatchObject({ replyTo: target, operationId: "reply-queued" });
    } finally { release("reply-queue"); }
  }, 60000);

  it("injects a queued reply through the existing steering path and keeps the clean accepted turn", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    expect((await prompt(a, sid, "old steering reference")).error).toBeUndefined();
    const target = (await a.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages
      .find((m: any) => m.role === "assistant").replyTarget;
    expect(target.excerpt).toBe("done:old steering reference");
    expect((await a.request("_agent-bridge/commands/run", { sessionId: sid, cwd: root, command: "queue_mode", select: "queue_mode:augment" })).error).toBeUndefined();
    const current = prompt(a, sid, "hold:steer");
    try {
      await waitFor(() => executions().length === 2);
      const augment = prompt(a, sid, "steered reply", { ...OPT_IN, "agent-bridge/request-id": "steered-reply", "agent-bridge/reply-target": target.id });
      await waitFor(() => existsSync(join(control, "steering.log")));
      const injected = JSON.parse(readFileSync(join(control, "steering.log"), "utf8").trim().split("\n").at(-1)!);
      expect(injected.prompt).toContain("done:old steering reference");
      expect(injected.prompt).toContain("steered reply");
      release("steering-rpc");
      expect((await augment).result._meta["agent-bridge"].outcome).toBe("steered");
      const b = agent(); await b.initialize();
      const evidence = (await b.request("_agent-bridge/workstreams/status", { sessionId: sid, cwd: root, requestId: "steered-reply" })).result.requestEvidence;
      expect(evidence).toMatchObject({ status: "steered", replyTargetId: target.id, objectiveDisposition: "unknown" });
      const retained = (await b.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
      expect(retained.find((m: any) => m.text === "steered reply")).toMatchObject({ replyTo: target, operationId: "steered-reply" });
    } finally { release("steering-rpc"); release("steer"); await current; }
  }, 60000);

  it("keeps reply identity while surviving Run or queue evidence remains, and clears genuine stale bindings on new acceptance", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const waiting = await session(a);
    expect((await prompt(a, sid, "old reference")).error).toBeUndefined();
    const target = (await a.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages
      .find((m: any) => m.role === "assistant").replyTarget;
    const replyId = "old-reply-operation";
    const meta = { ...OPT_IN, "agent-bridge/request-id": replyId, "agent-bridge/reply-target": target.id };
    expect((await prompt(a, sid, "reply", meta)).error).toBeUndefined();
    const runKey = `acp-request:${sid}:${replyId}`;
    const queuedKey = `acp-request:${waiting}:old-queued-operation`;
    const staleKey = `acp-request:${sid}:fresh-normal-operation`;
    const orphanKey = `acp-request:${sid}:orphan`;
    const db = openDb(dbPath, { databaseRole: "interactive" });
    try {
      // A crash can leave a Run link beside its terminal receipt. Expiring the
      // receipt must not erase the binding while the link remains authoritative.
      const oldReceipt = JSON.parse(db.getSetting("outward-queue-receipt:" + runKey)!);
      db.setSetting("outward-queue-receipt:" + runKey, JSON.stringify({ ...oldReceipt, at: "2000-01-01T00:00:00.000Z" }));
      db.setSetting("outward-queue-run:" + runKey, executions()[1].runId);
      const chat = new OutwardAcpSessionRepository(db.raw).get(waiting)!.conversationId;
      db.enqueueMsg("acp:outward", chat, { prompt: "still queued", chatId: waiting, chatType: "acp", scheduledOccurrenceKey: queuedKey });
      db.setSetting("outward-queue-reply:" + queuedKey, target.id);
      db.setSetting("outward-queue-receipt:" + queuedKey, JSON.stringify({ status: "done", at: "2000-01-01T00:00:00.000Z" }));
      db.setSetting("outward-queue-reply:" + staleKey, target.id);
      db.setSetting("outward-queue-reply:" + orphanKey, target.id);
    } finally { db.close(); }
    const fresh = { ...OPT_IN, "agent-bridge/request-id": "fresh-normal-operation" };
    expect((await prompt(a, sid, "ordinary new request", fresh)).error).toBeUndefined();
    const observed = openDb(dbPath, { databaseRole: "interactive" });
    try {
      expect(observed.getSetting("outward-queue-receipt:" + runKey)).toBeNull();
      expect(observed.getSetting("outward-queue-reply:" + runKey)).toBe(target.id);
      expect(observed.getSetting("outward-queue-receipt:" + queuedKey)).toBeNull();
      expect(observed.getSetting("outward-queue-reply:" + queuedKey)).toBe(target.id);
      expect(observed.getSetting("outward-queue-reply:" + staleKey)).toBeNull();
      expect(observed.getSetting("outward-queue-reply:" + orphanKey)).toBeNull();
    } finally { observed.close(); }
    const evidence = (await a.request("_agent-bridge/workstreams/status", { sessionId: sid, cwd: root, requestId: replyId })).result.requestEvidence;
    expect(evidence).toMatchObject({ status: "done", replyTargetId: target.id, objectiveDisposition: "unknown" });
    expect((await prompt(a, sid, "reply", meta)).error).toBeUndefined();
    expect((await prompt(a, sid, "ordinary new request", fresh)).error).toBeUndefined();
    expect(executions()).toHaveLength(3);
    const retained = openDb(dbPath, { databaseRole: "interactive" });
    try {
      const chat = new OutwardAcpSessionRepository(retained.raw).get(sid)!.conversationId;
      const replyTurn = retained.getConvHistoryPage(chat, 50, undefined, "acp:outward").turns.find(turn => turn.operationId === replyId)!;
      const retainedKey = OUTWARD_USER_TURN_REPLY_PREFIX + replyTurn.id;
      const orphanSnapshot = OUTWARD_USER_TURN_REPLY_PREFIX + 999_999_999;
      retained.setSetting(orphanSnapshot, JSON.stringify(target));
      retained.pruneOutwardReplySnapshots();
      expect(retained.getSetting(retainedKey)).toBe(JSON.stringify(target));
      expect(retained.getSetting(orphanSnapshot)).toBeNull();
    } finally { retained.close(); }
  }, 60000);

  it("advertises the extension and keeps non-opted-in clients on fail-fast busy", async () => {
    const a = agent();
    const init = await a.initialize();
    expect(init.result.agentCapabilities._meta["agent-bridge"].busyMessages).toBe(1);
    const sid = await session(a);
    const first = prompt(a, sid, "hold:one");
    await waitFor(() => executions().length === 1);

    const b = agent(); await b.initialize();
    const legacy = await prompt(b, sid, "second");
    expect(legacy.error.code).toBe(-32002);
    expect((await status(b, sid)).queued).toBe(0);
    release("one");
    expect((await first).result.stopReason).toBe("end_turn");
    expect(executions().map((e) => e.prompt)).toEqual(["hold:one"]);
  }, 60000);

  it("keeps a legacy stdio prompt behind an earlier durable accepted row", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const store = openDb(dbPath, { databaseRole: "interactive" });
    try {
      const record = new OutwardAcpSessionRepository(store.raw).get(sid);
      expect(record).not.toBeNull();
      store.enqueueMsg("acp:outward", record!.conversationId, {
        prompt: "earlier accepted capacity-resume row", chatId: sid, chatType: "acp",
        scheduledOccurrenceKey: "acp-queue:earlier-capacity-resume",
      });
    } finally { store.close(); }

    const b = agent(); await b.initialize();
    const legacy = await prompt(b, sid, "later legacy prompt");
    expect(legacy.error.code).toBe(-32002);
    expect(executions().map((entry) => entry.prompt)).not.toContain("later legacy prompt");
  }, 60000);

  it("keeps a legacy prompt behind the accepted FIFO row after shared capacity release and before draining", async () => {
    const capEnv = { BRIDGE_TEST_EXECUTION_CAP: "1" };
    const a = agent(capEnv); await a.initialize();
    const sid = await session(a);
    const first = prompt(a, sid, "hold:capacity-fifo");
    await waitFor(() => executions().length === 1);

    const b = agent(capEnv); await b.initialize();
    const accepted = await prompt(b, sid, "earlier-capacity-fifo-row", OPT_IN);
    expect(accepted.result._meta["agent-bridge"]).toMatchObject({ outcome: "queued", position: 1 });
    writeFileSync(join(control, "pause-drain"), "1");
    release("capacity-fifo");
    expect((await first).result.stopReason).toBe("end_turn");
    await waitFor(async () => {
      const current = await status(b, sid);
      return current.state === "idle" && current.queued === 1;
    });

    const legacy = await prompt(b, sid, "later-legacy-capacity-fifo");
    expect(legacy.error.code).toBe(-32002);
    expect(executions().map((entry) => entry.prompt)).toEqual(["hold:capacity-fifo"]);

    rmSync(join(control, "pause-drain"), { force: true });
    await waitFor(() => executions().length === 2);
    expect(executions().map((entry) => entry.prompt)).toEqual(["hold:capacity-fifo", "earlier-capacity-fifo-row"]);
  }, 60000);

  it("drains durable Augment context in another process and combines a second Augment without repeating history", async () => {
    const a = agent({ BRIDGE_TEST_AUGMENT_CONTAINMENT_FAILURE: "1", BRIDGE_TEST_EXECUTION_CAP: "1" });
    await a.initialize();
    const sid = await session(a);
    await a.request("_agent-bridge/commands/run", {
      sessionId: sid, cwd: root, command: "queue_mode", select: "queue_mode:augment",
    });
    const first = prompt(a, sid, "hold:original");
    await waitFor(() => executions().length === 1);
    writeFileSync(join(control, "pause-drain"), "1");

    const firstFile = { type: "resource", resource: { uri: "file:///first.txt", mimeType: "text/plain", text: "first amendment attachment" } };
    const amended = await prompt(a, sid, "hold:second", { ...OPT_IN, "agent-bridge/request-id": "amend-1" }, [firstFile]);
    expect(amended.result._meta["agent-bridge"]).toMatchObject({
      outcome: "queued", queueId: expect.any(Number), mode: "augment", requestId: "amend-1",
    });
    release("original");
    expect((await first).result.stopReason).toBe("cancelled");

    // Start the existing supervised drainer without admitting unrelated work.
    const b = agent({ BRIDGE_TEST_AUGMENT_CONTAINMENT_FAILURE: "1", BRIDGE_TEST_DRAIN_ON_START: "1" });
    await b.initialize();
    await waitFor(() => executions().length === 2);
    expect(executions()[1].pid).not.toBe(executions()[0].pid);
    expect(executions()[1].prompt).toContain("Prior objective:\n\nhold:original");
    expect(executions()[1].prompt).toContain("New follow-up:\n\nhold:second");

    writeFileSync(join(control, "allow-augment-containment"), "1");
    const secondFile = { type: "resource", resource: { uri: "file:///second.txt", mimeType: "text/plain", text: "second amendment attachment" } };
    const next = await prompt(b, sid, "third instruction", { ...OPT_IN, "agent-bridge/request-id": "amend-2" }, [secondFile]);
    expect(next.result._meta["agent-bridge"]).toMatchObject({ outcome: expect.stringMatching(/^(queued|running|settled)$/), requestId: "amend-2" });
    await waitFor(() => executions().length === 3, 10000);
    const final = executions()[2];
    expect(final.prompt).toContain("Prior objective:\n\nhold:original\n\nhold:second");
    expect(final.prompt).toContain("New follow-up:\n\nthird instruction");
    expect(final.attachments).toEqual(["first amendment attachment", "second amendment attachment"]);
    expect(final.prompt.match(/\[Agent Bridge augment continuation\]/g)).toHaveLength(1);
    expect(final.prompt).not.toContain("previous provider became unavailable");

    await waitFor(async () => {
      const current = await status(b, sid);
      return current.state === "idle" && current.queued === 0;
    });
    const db = openDb(dbPath, { databaseRole: "interactive" });
    try {
      expect(db.raw.prepare("SELECT text FROM conversation_turns WHERE role = 'user' ORDER BY id").all())
        .toEqual(["hold:original", "hold:second\n\n[Attached file: 01-first.txt]", "third instruction\n\n[Attached file: 01-second.txt]"].map((text) => ({ text })));
      const conversationId = new OutwardAcpSessionRepository(db.raw).get(sid)!.conversationId;
      expect(db.getConvHistoryPage(conversationId, 50, undefined, "acp:outward").turns.filter(item => item.role === "user").map(item => item.attachments)).toEqual([
        undefined,
        [{ name: "first.txt", mimeType: "text/plain", size: Buffer.byteLength("first amendment attachment") }],
        [{ name: "second.txt", mimeType: "text/plain", size: Buffer.byteLength("second amendment attachment") }],
      ]);
      expect(db.raw.prepare("SELECT status FROM bridge_runs ORDER BY rowid").all())
        .toEqual(["cancelled", "cancelled", "done"].map((status) => ({ status })));
      expect(db.raw.prepare("SELECT key FROM settings WHERE key GLOB 'augment-fallback:v1:*'").all()).toEqual([]);
      expect(db.raw.prepare("SELECT text FROM conversation_turns WHERE role = 'assistant' AND text LIKE '%execution lane ownership lost%'").all()).toEqual([]);
    } finally {
      db.close();
      rmSync(join(control, "pause-drain"), { force: true });
    }
  }, 60000);

  it("keeps the queued receipt and original attachment when saving Augment context fails", async () => {
    const client = agent();
    await client.initialize();
    const sid = await session(client);
    await client.request("_agent-bridge/commands/run", {
      sessionId: sid, cwd: root, command: "queue_mode", select: "queue_mode:augment",
    });

    const db = openDb(dbPath, { databaseRole: "interactive" });
    const conversationId = new OutwardAcpSessionRepository(db.raw).get(sid)!.conversationId;
    db.raw.exec(`CREATE TRIGGER reject_augment_context BEFORE INSERT ON settings
      WHEN NEW.key GLOB 'augment-fallback:v1:*'
      BEGIN SELECT RAISE(ABORT, 'fixture Augment context write refused'); END;`);
    const first = prompt(client, sid, "hold:original");
    try {
      await waitFor(() => executions().length === 1);
      const meta = { ...OPT_IN, "agent-bridge/request-id": "augment-write-failure" };
      const file = { type: "resource", resource: { uri: "file:///note.txt", mimeType: "text/plain", text: "original queue attachment" } };
      const response = await prompt(client, sid, "follow-up", meta, [file]);
      expect(response.error).toBeUndefined();
      const [row] = db.dequeueMsgs("acp:outward", conversationId);
      expect(response.result._meta["agent-bridge"]).toMatchObject({
        outcome: "queued", mode: "augment", requestId: "augment-write-failure", queueId: row.id,
      });
      expect(row.prompt).toBe("follow-up\n\n[Attached file: 01-note.txt]");
      expect(db.getAugmentContext(row.id)).toBeNull();
      expect(readdirSync(root).filter((name) => name.startsWith(".agent-bridge-queued-attachments-"))).toHaveLength(1);
      await waitFor(() => client.stderr.includes("fixture Augment context write refused"));
      const replay = await prompt(client, sid, "follow-up", meta, [file]);
      expect(replay.result._meta["agent-bridge"]).toMatchObject({ outcome: "queued", queueId: row.id });
      expect(db.pendingMsgCount("acp:outward", conversationId)).toBe(1);

      release("original");
      expect((await first).result.stopReason).toBe("end_turn");
      await waitFor(() => executions().length === 2);
      expect(executions()[1]).toMatchObject({ prompt: row.prompt, attachments: ["original queue attachment"] });
      await waitFor(() => readdirSync(root).every((name) => !name.startsWith(".agent-bridge-queued-attachments-")));
    } finally {
      release("original");
      db.close();
    }
  }, 60000);

  it("requires a stable request ID when a client opts into busy-message admission", async () => {
    const client = agent(); await client.initialize();
    const sid = await session(client);
    const result = await client.request("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "no stable identity" }], _meta: OPT_IN });
    expect(result.error.code).toBe(-32602);
    expect(result.error.message).toContain("requires a stable request ID");
  });

  it("queues from a second process, preserves order and runs each message exactly once", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const first = prompt(a, sid, "hold:one", { ...OPT_IN, "agent-bridge/mcp-origin": "Muse" });
    await waitFor(() => executions().length === 1);

    const b = agent(); await b.initialize();
    const receipt = await prompt(b, sid, "hold:two", { ...OPT_IN, "agent-bridge/mcp-origin": "Research agent" });
    expect(receipt.result._meta["agent-bridge"]).toMatchObject({ outcome: "queued", mode: "queue", position: 1 });
    expect(typeof receipt.result._meta["agent-bridge"].queueId).toBe("number");
    const submittedAt = "2026-09-21T10:11:12.123Z";
    const store = openDb(dbPath, { databaseRole: "interactive" });
    try {
      expect(store.raw.prepare("UPDATE pending_messages SET created_at = ? WHERE id = ?")
        .run(submittedAt, receipt.result._meta["agent-bridge"].queueId).changes).toBe(1);
    } finally { store.close(); }
    const third = await prompt(b, sid, "third", OPT_IN);
    expect(third.result._meta["agent-bridge"]).toMatchObject({ outcome: "queued", position: 2 });
    const live = await status(b, sid);
    expect(live).toMatchObject({ state: "running", queued: 2 });
    const queuedHistory = (await b.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
    expect.soft(queuedHistory.find((m: any) => m.text === "hold:one")?.collaborationOrigin).toEqual({ kind: "mcp", title: "Muse" });
    expect.soft(queuedHistory.find((m: any) => m.text === "hold:two")?.collaborationOrigin).toEqual({ kind: "mcp", title: "Research agent" });
    expect(queuedHistory.find((m: any) => m.text === "third")?.collaborationOrigin).toBeUndefined();

    release("one");
    await first;
    await waitFor(() => executions().length === 2);
    expect((await status(b, sid)).queued).toBe(1);
    release("two");
    await waitFor(() => executions().length === 3);
    expect(executions().map((e) => e.prompt)).toEqual(["hold:one", "hold:two", "third"]);
    await waitFor(async () => (await status(b, sid)).queued === 0);
    expect(new Set(executions().map((e) => e.prompt)).size).toBe(3);
    const observed = openDb(dbPath, { databaseRole: "interactive" });
    try {
      const submitted = observed.raw.prepare("SELECT created_at AS time FROM conversation_turns WHERE role = 'user' AND text = ?")
        .get("hold:two") as { time: string } | undefined;
      const completed = observed.raw.prepare("SELECT created_at AS time FROM conversation_turns WHERE role = 'assistant' AND text = ?")
        .get("done:hold:two") as { time: string } | undefined;
      expect(submitted?.time).toBe(submittedAt);
      expect(completed?.time).toBeTruthy();
      expect(completed?.time).not.toBe(submittedAt);
    } finally { observed.close(); }
    const history = (await b.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
    expect(history.filter((m: any) => m.text === "hold:two")).toHaveLength(1);
    expect(history.find((m: any) => m.text === "hold:two")?.collaborationOrigin).toEqual({ kind: "mcp", title: "Research agent" });
    expect(history.find((m: any) => m.text === "third")?.collaborationOrigin).toBeUndefined();
  }, 60000);

  it("does not steer a later local augment past an earlier attachment accepted by another process", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    await a.request("_agent-bridge/commands/run", {
      sessionId: sid, cwd: root, command: "queue_mode", select: "queue_mode:augment",
    });
    const first = prompt(a, sid, "hold:steer");
    try {
      await waitFor(() => executions().length === 1);
      const b = agent(); await b.initialize();
      const file = { type: "resource", resource: { uri: "file:///earlier.txt", mimeType: "text/plain", text: "earlier attachment" } };
      const earlier = await prompt(b, sid, "earlier accepted work", OPT_IN, [file]);
      expect(earlier.result._meta["agent-bridge"]).toMatchObject({ outcome: "queued", position: 1 });
      release("steering-rpc");
      const later = await prompt(a, sid, "later instruction", OPT_IN);
      expect(later.result._meta["agent-bridge"].outcome).toBe("queued");
      expect(existsSync(join(control, "steering.log"))).toBe(false);
      const store = openDb(dbPath, { databaseRole: "interactive" });
      try {
        const conversationId = new OutwardAcpSessionRepository(store.raw).get(sid)!.conversationId;
        const rows = store.dequeueMsgs("acp:outward", conversationId);
        expect(rows.map(row => row.prompt)).toEqual(["earlier accepted work\n\n[Attached file: 01-earlier.txt]", "later instruction"]);
        expect(store.getAugmentContext(rows[1].id)).toBeNull();
      } finally { store.close(); }
      release("steer");
      expect((await first).result.stopReason).toBe("end_turn");
      await waitFor(() => executions().length === 3);
      expect(executions().slice(1).map(run => [run.prompt, run.attachments])).toEqual([
        ["earlier accepted work\n\n[Attached file: 01-earlier.txt]", ["earlier attachment"]],
        ["later instruction", []],
      ]);
    } finally { release("steer"); release("steering-rpc"); }
  }, 60000);

  it("retains the accepted-at time and exact client identities for live injected messages (#1404)", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const mode = await a.request("_agent-bridge/commands/run", {
      sessionId: sid, cwd: root, command: "queue_mode", select: "queue_mode:augment",
    });
    expect(mode.error).toBeUndefined();
    const first = prompt(a, sid, "hold:steer");
    await waitFor(() => executions().length === 1);
    const b = agent(); await b.initialize();
    // Steering requires the ACP process that owns the active provider Run.
    const augment = prompt(a, sid, "steered submission", {
      ...OPT_IN, "agent-bridge/request-id": "timestamp-steered-001", "agent-bridge/mcp-origin": "Muse",
    });
    await waitFor(() => existsSync(join(control, "steering.log")));
    const submittedAt = "2026-09-21T08:09:10.123Z";
    const store = openDb(dbPath, { databaseRole: "interactive" });
    try {
      expect(store.raw.prepare("UPDATE pending_messages SET created_at = ? WHERE prompt = ?")
        .run(submittedAt, "steered submission").changes).toBe(1);
    } finally { store.close(); }
    release("steering-rpc");
    const received = await augment;
    expect(received.result._meta["agent-bridge"].outcome).toBe("steered");
    const replay = await prompt(a, sid, "steered submission", { ...OPT_IN, "agent-bridge/request-id": "timestamp-steered-001" });
    expect(replay.result._meta["agent-bridge"]).toMatchObject({ outcome: "settled", status: "steered", runId: executions()[0].runId });
    const observed = openDb(dbPath, { databaseRole: "interactive" });
    try {
      const submitted = observed.raw.prepare("SELECT created_at AS time FROM conversation_turns WHERE role = 'user' AND text = ?")
        .get("steered submission") as { time: string } | undefined;
      expect(submitted?.time).toBe(submittedAt);
    } finally { observed.close(); }
    // Ignore this receipt; a different ACP connection reconciles solely
    // from durable history. Identical text must not merge the two identities.
    const ignoredReceipt = prompt(a, sid, "steered submission", { ...OPT_IN, "agent-bridge/request-id": "timestamp-steered-002" }).catch(() => undefined);
    const history = await waitFor(async () => {
      const messages = (await b.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
      return messages.filter((item: any) => item.role === "user" && item.text === "steered submission" && item.state === "complete").length === 2
        ? messages : undefined;
    });
    release("steer");
    await first;
    await ignoredReceipt;
    expect(history.filter((item: any) => item.role === "user" && item.text === "steered submission")).toEqual([
      expect.objectContaining({ state: "complete", operationId: "timestamp-steered-001", collaborationOrigin: { kind: "mcp", title: "Muse" } }),
      expect.objectContaining({ state: "complete", operationId: "timestamp-steered-002" }),
    ]);
    expect(history.find((m: any) => m.text === "hold:steer")?.collaborationOrigin).toBeUndefined();
    expect(executions().map((run) => run.prompt)).toEqual(["hold:steer"]);
  }, 60000);

  it("is idempotent for a repeated request id before and after settlement", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const first = prompt(a, sid, "hold:one");
    await waitFor(() => executions().length === 1);
    const b = agent(); await b.initialize();
    const meta = { ...OPT_IN, "agent-bridge/request-id": "client-req-1" };
    const one = await prompt(b, sid, "second", meta);
    const two = await prompt(b, sid, "second", meta);
    expect(two.result._meta["agent-bridge"].queueId).toBe(one.result._meta["agent-bridge"].queueId);
    expect((await status(b, sid)).queued).toBe(1);
    const repeated = await prompt(b, sid, "second", { ...meta, "agent-bridge/request-id": "client-req-2" });
    expect(repeated.result._meta["agent-bridge"].queueId).not.toBe(one.result._meta["agent-bridge"].queueId);
    release("one"); await first;
    await waitFor(() => executions().length === 3);
    const replay = await waitFor(async () => {
      const receipt = await prompt(b, sid, "second", meta);
      return receipt.result?._meta?.["agent-bridge"]?.outcome === "settled" ? receipt : false;
    });
    expect(replay.result._meta["agent-bridge"]).toMatchObject({ outcome: "settled", status: "done" });
    expect(executions().map((e) => e.prompt)).toEqual(["hold:one", "second", "second"]);
    const history = (await b.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
    expect(history.filter((message: any) => message.role === "user" && message.text === "second")).toEqual([
      expect.objectContaining({ state: "complete", operationId: "client-req-1" }),
      expect.objectContaining({ state: "complete", operationId: "client-req-2" }),
    ]);
  }, 60000);

  it("atomically admits one of two concurrent copies of the same request ID and attachment", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const first = prompt(a, sid, "hold:one");
    await waitFor(() => executions().length === 1);
    const b = agent(); const c = agent();
    await Promise.all([b.initialize(), c.initialize()]);
    const meta = { ...OPT_IN, "agent-bridge/request-id": "raced-request" };
    const attachment = (text: string) => ({ type: "resource", resource: { uri: "file:///note.txt", mimeType: "text/plain", text } });
    const [left, right] = await Promise.all([
      prompt(b, sid, "same request", meta, [attachment("left body")]),
      prompt(c, sid, "same request", meta, [attachment("right body")]),
    ]);
    expect([left.error, right.error]).toEqual([undefined, undefined]);
    expect(left).toMatchObject({ result: { _meta: { "agent-bridge": { outcome: "queued" } } } });
    expect(right).toMatchObject({ result: { _meta: { "agent-bridge": { outcome: "queued" } } } });
    expect(left.result._meta["agent-bridge"].queueId).toBe(right.result._meta["agent-bridge"].queueId);
    expect((await status(b, sid)).queued).toBe(1);
    await Promise.all([b.close(), c.close()]);
    release("one"); await first;
    await waitFor(() => executions().length === 2);
    expect(executions().filter((entry) => entry.prompt.startsWith("same request"))).toHaveLength(1);
    expect(executions()[1].attachments).toHaveLength(1);
    expect(["left body", "right body"]).toContain(executions()[1].attachments[0]);
    const d = agent(); await d.initialize();
    const page = (await d.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
    expect(page.filter((message: any) => message.operationId === "raced-request")).toEqual([
      expect.objectContaining({ role: "user", attachments: [{ name: "note.txt", mimeType: "text/plain", size: Buffer.byteLength(executions()[1].attachments[0]) }] }),
    ]);
  }, 60000);

  it("does not queue a duplicate request that races the first direct Run", async () => {
    const a = agent(); const b = agent();
    await Promise.all([a.initialize(), b.initialize()]);
    const sid = await session(a);
    const meta = { ...OPT_IN, "agent-bridge/request-id": "direct-race" };
    let early: Awaited<ReturnType<typeof prompt>> | undefined;
    const first = prompt(a, sid, "hold:one", meta).then((value) => { early ??= value; return value; });
    const second = prompt(b, sid, "hold:two", meta).then((value) => { early ??= value; return value; });
    await waitFor(() => early !== undefined);
    expect(early).toMatchObject({ result: { _meta: { "agent-bridge": { outcome: "running" } } } });
    await waitFor(() => executions().length === 1);
    expect(executions()).toHaveLength(1);
    expect((await status(b, sid)).queued).toBe(0);
    release("one"); release("two");
    await Promise.all([first, second]);
    expect(executions()).toHaveLength(1);
  }, 60000);


  it("never acknowledges an abandoned direct reservation as a running Run", async () => {
    const a = agent(); const b = agent();
    await Promise.all([a.initialize(), b.initialize()]);
    const sid = await session(a);
    const requestId = "owner-abandoned-before-run";
    const key = `acp-request:${sid}:${requestId}`;
    const owner = openDb(dbPath, { serviceId: "acp:fixture-reservation-owner", databaseRole: "interactive" });
    try {
      const row = owner.raw.prepare("SELECT conversation_id AS id FROM outward_acp_sessions WHERE session_id = ?")
        .get(sid) as { id: string };
      const lane = owner.acquireLaneForIdempotentRequest(
        "acp:outward", row.id, key,
        `outward-queue-reservation:${key}`,
        `outward-queue-receipt:${key}`,
        `outward-queue-run:${key}`,
        "fixture-owner-token",
      );
      expect(lane).not.toBeNull();
      const attempt = prompt(b, sid, "hold:abandoned", { ...OPT_IN, "agent-bridge/request-id": requestId });
      // The owner has not persisted a Run; a transient reservation is not
      // a completed ACP receipt. It must not falsely claim "running".
      let responded = false;
      void attempt.then(() => { responded = true; });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(responded).toBe(false);
      expect(executions()).toHaveLength(0);
      expect(owner.unlock(lane!)).toBe(true);
      // The outstanding idempotent request can safely claim the abandoned
      // reservation because no Run link or receipt was ever committed.
      await waitFor(() => executions().length === 1);
      release("abandoned");
      expect((await attempt).result.stopReason).toBe("end_turn");
      expect(executions()).toHaveLength(1);
      expect(owner.getPendingMessageIdByCorrelationKey("acp:outward", key)).toBeNull();
    } finally {
      owner.close();
    }
  }, 60000);

  it("recovers an expired reservation only after its direct owner is proven absent", async () => {
    const b = agent(); await b.initialize();
    const sid = await session(b);
    const requestId = "stale-owner-before-run";
    const key = `acp-request:${sid}:${requestId}`;
    // Model a deceased ACP stdio owner after initialization, so the same
    // already-connected client must perform recovery on its prompt path.
    const owner = openDb(dbPath, { ownerProcess: "00000000-0000-4000-8000-000000000000/1/1", databaseRole: "interactive" });
    try {
      const row = owner.raw.prepare("SELECT conversation_id AS id FROM outward_acp_sessions WHERE session_id = ?")
        .get(sid) as { id: string };
      const lane = owner.acquireLaneForIdempotentRequest(
        "acp:outward", row.id, key,
        `outward-queue-reservation:${key}`,
        `outward-queue-receipt:${key}`,
        `outward-queue-run:${key}`,
        "dead-owner-token",
      );
      expect(lane).not.toBeNull();
      owner.raw.prepare("UPDATE execution_locks SET lease_expires_at = ? WHERE acquisition_id = ?")
        .run("2000-01-01T00:00:00.000Z", lane!.acquisitionId);

      const submitted = prompt(b, sid, "hold:stale", { ...OPT_IN, "agent-bridge/request-id": requestId });
      await waitFor(() => executions().length === 1);
      release("stale");
      const outcome = await submitted;
      expect(outcome.error).toBeUndefined();
      expect(executions()).toHaveLength(1);
      expect(owner.getSetting(`outward-queue-reservation:${key}`)).toBeNull();
      expect(owner.getPendingMessageIdByCorrelationKey("acp:outward", key)).toBeNull();
      const audits = owner.raw.prepare(
        "SELECT status FROM reconciliation_audit WHERE kind = 'lock' AND reason = 'interrupted_owner'",
      ).all() as Array<{ status: string }>;
      expect(audits.some((audit) => audit.status === "completed")).toBe(true);
    } finally {
      owner.close();
    }
  }, 60000);

  it("keeps exactly one direct Run across repeated simultaneous request-ID submissions", async () => {
    const a = agent(); const b = agent();
    await Promise.all([a.initialize(), b.initialize()]);
    for (let index = 0; index < 16; index += 1) {
      const sid = await session(a);
      const name = `repeated-${index}`;
      const meta = { ...OPT_IN, "agent-bridge/request-id": `same-direct-${index}` };
      let early: Awaited<ReturnType<typeof prompt>> | undefined;
      const first = prompt(a, sid, `hold:${name}`, meta).then((value) => { early ??= value; return value; });
      const second = prompt(b, sid, `hold:${name}`, meta).then((value) => { early ??= value; return value; });
      await waitFor(() => early !== undefined);
      if (early?.result?._meta?.["agent-bridge"]?.outcome !== "running") {
        // CI-only failure evidence: the sender can receive an ACP error, not
        // merely a misleading receipt. Capture the authoritative shared state.
        const probe = openDb(dbPath, { serviceId: "acp:race-diagnostic", databaseRole: "interactive" });
        let snapshot: unknown;
        try {
          const row = probe.raw.prepare("SELECT conversation_id AS id FROM outward_acp_sessions WHERE session_id = ?")
            .get(sid) as { id: string };
          const key = `acp-request:${sid}:same-direct-${index}`;
          snapshot = {
            lock: probe.raw.prepare("SELECT surface, chat_key, service_id, run_id, acquisition_id FROM execution_locks WHERE chat_key = ?").all(row.id),
            pending: probe.raw.prepare("SELECT id, state, scheduled_occurrence_key FROM pending_messages WHERE chat_key = ?").all(row.id),
            latest: probe.getLatestRunForConversation({ surfaceIdentity: "acp:outward", chatKey: row.id }),
            failedRun: early?.error?.data?.runId ? probe.getRun(early.error.data.runId) : null,
            allRuns: probe.raw.prepare("SELECT run_id, status, error, started_at, ended_at FROM bridge_runs WHERE chat_id = ? ORDER BY started_at").all(row.id),
            reservation: probe.getSetting(`outward-queue-reservation:${key}`),
            link: probe.getSetting(`outward-queue-run:${key}`),
            receipt: probe.getSetting(`outward-queue-receipt:${key}`),
          };
        } finally {
          probe.close();
        }
        throw new Error(`direct race iteration ${index}: ${JSON.stringify({
          early, snapshot, aStderr: a.stderr.slice(-1200), bStderr: b.stderr.slice(-1200),
        })}`);
      }
      await waitFor(() => executions().length === index + 1);
      expect(executions()).toHaveLength(index + 1);
      expect((await status(b, sid)).queued).toBe(0);
      release(name);
      await Promise.all([first, second]);
      // A running receipt acknowledges admission, not provider completion.
      // Finish this round before opening another independent Workstream so
      // the test isolates the same-ID race instead of accumulating live Runs.
      await waitFor(async () => (await status(b, sid)).state === "idle");
      expect(executions()).toHaveLength(index + 1);
    }
  }, 120000);

  it("rejects admission when the durable queue is full", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    void prompt(a, sid, "hold:one");
    await waitFor(() => executions().length === 1);
    const b = agent(); await b.initialize();
    for (let index = 0; index < 5; index += 1) {
      expect((await prompt(b, sid, `q${index}`, OPT_IN)).result._meta["agent-bridge"].outcome).toBe("queued");
    }
    const refused = await prompt(b, sid, "overflow", OPT_IN);
    expect(refused.error.code).toBe(-32002);
    expect((await status(b, sid)).queued).toBe(5);
  }, 60000);

  it("interrupt mode stops the active Run in another process and runs the new message", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const first = prompt(a, sid, "hold:one");
    await waitFor(() => executions().length === 1);
    const b = agent(); await b.initialize();
    const set = await b.request("_agent-bridge/commands/run", { sessionId: sid, cwd: root, command: "queue_mode", select: "queue_mode:interrupt" });
    expect(set.result.text).toContain("Busy-message mode: interrupt");
    const receipt = await prompt(b, sid, "urgent", { ...OPT_IN, "agent-bridge/request-id": "interrupt:urgent" });
    expect(["queued", "running", "settled"]).toContain(receipt.result._meta["agent-bridge"].outcome);
    expect((await first).result.stopReason).toBe("cancelled");
    await waitFor(() => executions().some((e) => e.prompt === "urgent"));
    expect(executions().filter((e) => e.prompt === "hold:one")).toHaveLength(1);
    const history = (await b.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
    expect(history.filter((message: any) => message.role === "user" && message.text === "urgent")).toEqual([
      expect.objectContaining({ state: "complete", operationId: "interrupt:urgent" }),
    ]);
  }, 60000);

  it("Stop during an interrupt cancels the replacement Run and queued follow-up", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const first = prompt(a, sid, "hold:first");
    await waitFor(() => executions().length === 1);
    const b = agent(); await b.initialize();
    await b.request("_agent-bridge/commands/run", { sessionId: sid, cwd: root, command: "queue_mode", select: "queue_mode:interrupt" });
    const replacement = prompt(b, sid, "hold:replacement", OPT_IN);
    await waitFor(() => executions().length === 2);
    expect((await first).result.stopReason).toBe("cancelled");
    expect((await status(b, sid)).state).toBe("running");

    await b.request("_agent-bridge/commands/run", { sessionId: sid, cwd: root, command: "queue_mode", select: "queue_mode:queue" });
    const c = agent(); await c.initialize();
    const requestId = "stop-during-interrupt-followup";
    expect((await prompt(c, sid, "queued after interrupt", { ...OPT_IN, "agent-bridge/request-id": requestId })).result._meta["agent-bridge"].outcome).toBe("queued");
    const stopped = await c.request("_agent-bridge/commands/run", { sessionId: sid, cwd: root, command: "stop" });
    expect(stopped.result.stop).toBe("confirmed");
    await replacement;
    expect((await status(c, sid)).state).toBe("cancelled");
    const retry = await prompt(c, sid, "queued after interrupt", { ...OPT_IN, "agent-bridge/request-id": requestId });
    expect(retry.result._meta["agent-bridge"]).toMatchObject({ outcome: "settled", status: "cancelled" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(executions().map((run) => run.prompt)).toEqual(["hold:first", "hold:replacement"]);
  }, 60000);

  it("Stop from a second process genuinely cancels the owning process's Run", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const first = prompt(a, sid, "hold:one");
    await waitFor(() => executions().length === 1);
    const b = agent(); await b.initialize();
    expect((await prompt(b, sid, "accepted before cancel", OPT_IN)).result._meta["agent-bridge"].outcome).toBe("queued");
    b.notify("session/cancel", { sessionId: sid });
    expect((await first).result.stopReason).toBe("cancelled");
    // Standard ACP request cancellation targets the active request only; an
    // explicitly accepted busy-message remains valid work and must run.
    await waitFor(() => executions().length === 2);
    expect(executions().map((run) => run.prompt)).toEqual(["hold:one", "accepted before cancel"]);
    // A later user-facing Stop with nothing running is a harmless no-op.
    const stop = await b.request("_agent-bridge/commands/run", { sessionId: sid, cwd: root, command: "stop" });
    expect(stop.result.command).toBe("stop");
    expect(executions()).toHaveLength(2);
  }, 60000);

  it("confirmed Stop discards queued prompts and attachments across ACP processes", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const first = prompt(a, sid, "hold:stop-target");
    await waitFor(() => executions().length === 1);

    const b = agent(); await b.initialize();
    const requestId = "queued-before-stop";
    const file = { type: "resource", resource: { uri: "file:///stop.txt", mimeType: "text/plain", text: "must be discarded" } };
    expect((await prompt(b, sid, "discarded queue item", { ...OPT_IN, "agent-bridge/request-id": requestId, "agent-bridge/mcp-origin": "" }, [file])).result._meta["agent-bridge"].outcome).toBe("queued");
    expect(readdirSync(root).some((name) => name.startsWith(".agent-bridge-queued-attachments-"))).toBe(true);
    const queuedHistory = (await b.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
    expect(queuedHistory).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: `user-${requestId}`, text: expect.stringContaining("discarded queue item"), state: "pending", collaborationOrigin: { kind: "mcp", title: null }, attachments: [{ name: "stop.txt", mimeType: "text/plain", size: 17 }] }),
    ]));

    const c = agent(); await c.initialize();
    const stopped = await c.request("_agent-bridge/commands/run", { sessionId: sid, cwd: root, command: "stop" });
    expect(stopped.result.stop).toBe("confirmed");
    expect((await first).result.stopReason).toBe("cancelled");
    expect((await status(c, sid)).queued).toBe(0);
    expect(readdirSync(root).some((name) => name.startsWith(".agent-bridge-queued-attachments-"))).toBe(false);
    const cancelledHistory = (await c.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
    expect(cancelledHistory).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: `user-${requestId}`, text: expect.stringContaining("discarded queue item"), state: "cancelled", collaborationOrigin: { kind: "mcp", title: null }, attachments: [{ name: "stop.txt", mimeType: "text/plain", size: 17 }] }),
    ]));
    const isolated = await session(c);
    const otherHistory = (await c.request("_agent-bridge/workstreams/history_page", { sessionId: isolated, cwd: root })).result.messages;
    expect(otherHistory.some((item: { text: string }) => item.text === "discarded queue item")).toBe(false);

    const retry = await prompt(c, sid, "discarded queue item", { ...OPT_IN, "agent-bridge/request-id": requestId }, [file]);
    expect(retry.result._meta["agent-bridge"]).toMatchObject({ outcome: "settled", status: "cancelled" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(executions().map((run) => run.prompt)).toEqual(["hold:stop-target"]);

    expect((await prompt(c, sid, "after confirmed stop")).result.stopReason).toBe("end_turn");
    expect(executions().map((run) => run.prompt)).toEqual(["hold:stop-target", "after confirmed stop"]);
    expect((await c.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: `user-${requestId}`, state: "cancelled" })]));
  }, 60000);

  it("keeps a claimed attachment until its active Run is cancelled, then releases it", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const first = prompt(a, sid, "hold:first");
    await waitFor(() => executions().length === 1);

    const b = agent(); await b.initialize();
    const requestId = "claimed-attachment-stop";
    const file = { type: "resource", resource: { uri: "file:///claimed.txt", mimeType: "text/plain", text: "active attachment" } };
    expect((await prompt(b, sid, "hold:second", { ...OPT_IN, "agent-bridge/request-id": requestId }, [file])).result._meta["agent-bridge"].outcome).toBe("queued");
    release("first");
    expect((await first).result.stopReason).toBe("end_turn");
    await waitFor(() => executions().length === 2);
    const retained = readdirSync(root).filter((name) => name.startsWith(".agent-bridge-queued-attachments-"));
    expect(retained).toHaveLength(1);

    const c = agent(); await c.initialize();
    const stopped = await c.request("_agent-bridge/commands/run", { sessionId: sid, cwd: root, command: "stop" });
    expect(stopped.result.stop).toBe("confirmed");
    expect((await status(c, sid)).queued).toBe(0);
    await waitFor(() => readdirSync(root).every((name) => !name.startsWith(".agent-bridge-queued-attachments-")));
    const retry = await prompt(c, sid, "hold:second", { ...OPT_IN, "agent-bridge/request-id": requestId }, [file]);
    expect(retry.result._meta["agent-bridge"]).toMatchObject({ outcome: "settled", status: "cancelled" });
    expect(executions().map((run) => run.prompt)).toHaveLength(2);
    expect(executions()[1]?.prompt).toContain("hold:second");
    expect(executions()[1]?.prompt).toContain("[Attached file: 01-claimed.txt]");
  }, 60000);

  it("accepts a Desk-shaped attachment frame larger than the default SDK receive limit", async () => {
    const client = agent(); await client.initialize();
    const sid = await session(client);
    const bytes = 16 * 1024 * 1024;
    const blob = Buffer.alloc(bytes, 97).toString("base64");
    const blocks = ["one", "two"].map(name => ({
      type: "resource", resource: { uri: `file:///${name}.pdf`, mimeType: "application/pdf", blob },
    }));
    const receipt = await prompt(client, sid, "with large documents", {}, blocks);
    expect(receipt.error).toBeUndefined();
    expect(receipt.result.stopReason).toBe("end_turn");
    const runs = executions();
    expect(runs).toHaveLength(1);
    expect(runs[0].attachments.map(body => body.length)).toEqual([bytes, bytes]);
  }, 60000);

  it("retains only bounded accepted attachment metadata across an ACP reconnect", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const invalid = await prompt(a, sid, "", {}, [{ type: "image", mimeType: "image/png", data: "!" }]);
    expect(invalid.error.code).toBe(-32602);
    const text = "body of a private attachment: έ";
    const blob = Buffer.from("body of another private attachment", "utf8");
    const files = [
      { type: "resource", resource: { uri: "file:///private/../report.txt?secret=secret-query", mimeType: "text/plain", text } },
      { type: "resource", resource: { uri: "file:///another/report.txt", mimeType: "text/plain", blob: blob.toString("base64") } },
      { type: "image", uri: "file:///%2Fetc%2Fpasswd.png", mimeType: "image/png", data: "AA==" },
    ];
    const response = await prompt(a, sid, "", { "agent-bridge/request-id": "attachment-only" }, files);
    expect(response.error).toBeUndefined();
    expect(response.result.stopReason).toBe("end_turn");
    await prompt(a, sid, "regular text");
    expect(readdirSync(root).filter(name => name.startsWith(".agent-bridge-attachments-"))).toEqual([]);
    await a.close();
    const b = agent(); await b.initialize();
    const history = (await b.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
    const user = history.find((message: any) => message.operationId === "attachment-only");
    expect(user).toMatchObject({
      role: "user", state: "complete",
      text: "Please review the attached files.\n\n[Attached file: 01-report.txt]\n[Attached file: 02-report.txt]\n[Attached file: 03-_etc_passwd.png]",
    });
    const metadata = [
      { name: "report.txt", mimeType: "text/plain", size: Buffer.byteLength(text) },
      { name: "report.txt", mimeType: "text/plain", size: blob.length },
      { name: "_etc_passwd.png", mimeType: "image/png", size: 1 },
    ];
    expect(user.attachments).toEqual(metadata);
    expect(history.filter((message: any) => message.role === "user")).toHaveLength(2);
    expect(history.filter((message: any) => message.operationId !== "attachment-only").every((message: any) => message.attachments === undefined)).toBe(true);
    expect(JSON.stringify(history)).not.toContain(text);
    expect(JSON.stringify(history)).not.toContain(blob.toString("base64"));
    expect(JSON.stringify(history)).not.toContain("secret-query");
    const store = openDb(dbPath, { databaseRole: "interactive" });
    try {
      const settings = JSON.stringify(store.raw.prepare("SELECT value FROM settings").all());
      expect(settings).not.toContain(text);
      expect(settings).not.toContain(blob.toString("base64"));
      expect(settings).not.toContain("secret-query");
      const conversationId = new OutwardAcpSessionRepository(store.raw).get(sid)!.conversationId;
      const turns = store.getConvHistoryPage(conversationId, 50, undefined, "acp:outward").turns;
      const turn = turns.find((item) => item.operationId === "attachment-only")!;
      expect(JSON.parse(store.getSetting(OUTWARD_USER_TURN_ATTACHMENTS_PREFIX + turn.id)!)).toEqual(metadata);
      // Provider-facing history and unscoped/other-surface reads never gain this projection.
      expect(store.getRecentConvTurns(conversationId, 50, undefined, "acp:outward").every((item) => !("attachments" in item))).toBe(true);
      expect(store.getConvHistoryPage(conversationId, 50).turns.every((item) => item.attachments === undefined)).toBe(true);
      // Malformed durable metadata is omitted, not interpreted as a filename or size.
      store.setSetting(OUTWARD_USER_TURN_ATTACHMENTS_PREFIX + turn.id, JSON.stringify([{ name: "../../secret", mimeType: "text/plain", size: 1 }]));
      expect(store.getConvHistoryPage(conversationId, 50, undefined, "acp:outward").turns.find((item) => item.id === turn.id)?.attachments).toBeUndefined();
      store.setSetting(OUTWARD_USER_TURN_ATTACHMENTS_PREFIX + turn.id, JSON.stringify([{ name: "report.txt", mimeType: "text/plain", size: 16 * 1024 * 1024 + 1 }]));
      expect(store.getConvHistoryPage(conversationId, 50, undefined, "acp:outward").turns.find((item) => item.id === turn.id)?.attachments).toBeUndefined();
    } finally { store.close(); }
    const isolated = await session(b);
    expect((await b.request("_agent-bridge/workstreams/history_page", { sessionId: isolated, cwd: root })).result.messages).toEqual([]);
  }, 60000);

  it("retains queued attachments across the submitting connection and releases them after execution", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    const first = prompt(a, sid, "hold:one");
    await waitFor(() => executions().length === 1);
    const b = agent(); await b.initialize();
    const bodies = Array.from({ length: 16 }, (_, i) => `queued attachment ${i}`);
    const files = bodies.map((text, i) => ({ type: "resource", resource: { uri: `file:///note${i}.txt`, mimeType: "text/plain", text } }));
    const receipt = await prompt(b, sid, "with files", OPT_IN, files);
    expect(receipt.result._meta["agent-bridge"].outcome).toBe("queued");
    await b.close(); // the submitting connection ends before execution
    const retained = readdirSync(root).filter((name) => name.startsWith(".agent-bridge-queued-attachments-"));
    expect(retained.length).toBeGreaterThan(0);
    const retainedPath = join(root, retained[0]);
    utimesSync(retainedPath, new Date(0), new Date(0));
    await cleanupStaleOutwardAcpAttachments(root, [], Date.now() + 10 * 24 * 60 * 60 * 1000);
    expect(existsSync(retainedPath)).toBe(true);

    release("one"); await first;
    await waitFor(() => executions().length === 2);
    expect(executions()[1].attachments).toEqual(bodies);
    await waitFor(() => !existsSync(retainedPath));
  }, 60000);

  it("does not replay a prompt whose execution may have started after the owner dies", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    void prompt(a, sid, "hold:one");
    await waitFor(() => executions().length === 1);
    const b = agent(); await b.initialize();
    expect((await prompt(b, sid, "after crash", { ...OPT_IN, "agent-bridge/request-id": "recovered-request" })).result._meta["agent-bridge"].outcome).toBe("queued");
    await b.close(); // Reconcile from history using a fresh connection, not the acknowledgement.
    await a.kill("SIGKILL");

    // A fresh process recovers the stale lane on its next submission and then
    // drains in order; the interrupted prompt is never executed a second time.
    const c = agent(); await c.initialize();
    const receipt = await prompt(c, sid, "fresh", OPT_IN);
    expect(["queued", "settled"]).toContain(receipt.result._meta["agent-bridge"].outcome);
    await waitFor(() => executions().map((e) => e.prompt).includes("fresh"), 30000);
    const ran = executions().map((e) => e.prompt);
    expect(ran.filter((p) => p === "hold:one")).toHaveLength(1);
    expect(ran.filter((p) => p === "after crash")).toHaveLength(1);
    expect(ran.indexOf("after crash")).toBeLessThan(ran.indexOf("fresh"));
    const history = (await c.request("_agent-bridge/workstreams/history_page", { sessionId: sid, cwd: root })).result.messages;
    expect(history.filter((message: any) => message.role === "user" && message.text === "after crash")).toEqual([
      expect.objectContaining({ state: "complete", operationId: "recovered-request" }),
    ]);
  }, 90000);
  it("keeps a remote Stop authoritative over a held injected steer from another real ACP process", async () => {
    const a = agent(); await a.initialize();
    const sid = await session(a);
    await a.request("_agent-bridge/commands/run", {
      sessionId: sid, cwd: root, command: "queue_mode", select: "queue_mode:augment",
    });
    const first = prompt(a, sid, "hold:steer");
    await waitFor(() => executions().length === 1);
    const requestId = "held-steering-remote-stop";
    const followup = prompt(a, sid, "injected-after-stop", {
      ...OPT_IN, "agent-bridge/request-id": requestId,
    });
    await waitFor(() => existsSync(join(control, "steering.log")));
    expect(readFileSync(join(control, "steering.log"), "utf8")).toContain("injected-after-stop");

    const b = agent(); await b.initialize();
    const stop = await b.request("_agent-bridge/commands/run", { sessionId: sid, cwd: root, command: "stop" });
    expect(stop.result.stop).toBe("confirmed");
    expect((await first).result.stopReason).toBe("cancelled");

    release("steering-rpc");
    const receipt = await followup;
    expect(receipt.result._meta["agent-bridge"]).toMatchObject({ outcome: "settled", status: "cancelled" });
    const replay = await prompt(b, sid, "injected-after-stop", {
      ...OPT_IN, "agent-bridge/request-id": requestId,
    });
    expect(replay.result._meta["agent-bridge"]).toMatchObject({ outcome: "settled", status: "cancelled" });
    expect((await status(b, sid)).queued).toBe(0);
    expect(executions().map((run) => run.prompt)).toEqual(["hold:steer"]);
  }, 60000);

});
