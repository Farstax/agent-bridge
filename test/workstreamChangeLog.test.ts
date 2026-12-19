import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { WorkstreamChangeLog, WORKSTREAM_EVENT_RETENTION_MS } from "../src/repositories/workstreamChangeLog.js";

const day = 86_400_000;
const start = Date.parse("2026-12-19T12:00:00Z");
const sample = (runId: string) => ({
  name: "workstream.run.completed" as const,
  data: { workstreamId: "workstream-a", runId, state: "idle" as const, outcome: "unconfirmed" as const, historyRevision: "revision" },
});

it("starts from now, and replays saved cursors stably and without duplicate entries in a paged walk", () => {
  const db = openDb(":memory:", { databaseRole: "interactive" });
  try {
    const log = new WorkstreamChangeLog(db.raw);
    log.append("/a", sample("before"), start);
    const head = log.poll("/a", { cursor: null }, start);
    expect(head.events).toEqual([]);
    log.append("/a", sample("one"), start + 1);
    log.append("/b", sample("other-workspace"), start + 1);
    log.append("/a", sample("two"), start + 2);
    const first = log.poll("/a", { cursor: head.cursor, maxEvents: 1 }, start + 2);
    expect(first.events.map(event => event.data.runId)).toEqual(["one"]);
    expect(first).toMatchObject({ hasMore: true, truncated: false, nextPollMs: 0 });
    const second = log.poll("/a", { cursor: first.cursor, maxEvents: 1 }, start + 2);
    expect(second.events.map(event => event.data.runId)).toEqual(["two"]);
    expect(second.nextPollMs).toBeGreaterThan(first.nextPollMs);
    expect(log.poll("/a", { cursor: head.cursor, maxEvents: 1 }, start + 2)).toEqual(first);
    expect(new Set([...first.events, ...second.events].map(event => event.eventId)).size).toBe(2);
    expect(log.poll("/a", { cursor: "0" }, start + 2).events.map(e => e.data.runId)).toEqual(["before", "one", "two"]);
    expect(log.poll("/a", { cursor: second.cursor }, start + 2)).toMatchObject({ events: [], truncated: false, hasMore: false });
    expect(log.poll("/b", { cursor: first.cursor }, start + 2)).toMatchObject({ events: [], truncated: true });
  } finally { db.close(); }
});

it("retains events for seven full days, and reports a gap after pruning", () => {
  const db = openDb(":memory:", { databaseRole: "interactive" });
  try {
    const log = new WorkstreamChangeLog(db.raw);
    const head = log.poll("/a", { cursor: null }, start);
    log.append("/a", sample("old"), start);
    log.append("/a", sample("recent"), start + day);
    expect(WORKSTREAM_EVENT_RETENTION_MS).toBe(7 * day);
    log.prune(start + 7 * day);
    expect(log.poll("/a", { cursor: head.cursor }, start + 7 * day).events).toHaveLength(2);
    log.prune(start + 7 * day + 1);
    const result = log.poll("/a", { cursor: head.cursor }, start + 7 * day + 1);
    expect(result).toMatchObject({ events: [], truncated: true, hasMore: false });
    expect(log.poll("/a", { cursor: result.cursor }, start + 7 * day + 1)).toMatchObject({ events: [], truncated: false });
  } finally { db.close(); }
});

it("does not reuse event IDs after branch restore or accept a previous hosting incarnation", () => {
  const db = openDb(":memory:", { databaseRole: "interactive" });
  try {
    const log = new WorkstreamChangeLog(db.raw);
    const oldHost = log.poll("/a", { cursor: null, incarnation: "old-host" }, start);
    log.append("/a", sample("one"), start);
    const sameHost = log.poll("/a", { cursor: oldHost.cursor, incarnation: "old-host" }, start);
    expect(sameHost.events).toHaveLength(1);
    expect(log.poll("/a", { cursor: sameHost.cursor, incarnation: "new-host" }, start)).toMatchObject({ events: [], truncated: true });

    const beforeFork = log.poll("/a", { cursor: null }, start);
    log.append("/a", sample("abandoned"), start + 1);
    const abandoned = log.poll("/a", { cursor: beforeFork.cursor }, start + 1);
    db.raw.exec("DELETE FROM workstream_change_events WHERE seq = 2");
    log.append("/a", sample("replacement"), start + 1);
    expect(log.poll("/a", { cursor: abandoned.cursor }, start + 1)).toMatchObject({ events: [], truncated: true });
    const after = log.poll("/a", { cursor: beforeFork.cursor }, start + 1);
    expect(after.events[0].eventId).not.toBe(abandoned.events[0].eventId);
  } finally { db.close(); }
});

it("keeps log writes atomic with the source owner and starts existing Workspaces without fabricated history", () => {
  const db = openDb(":memory:", { databaseRole: "interactive" });
  try {
    // Existing migrated Workstreams and Runs are not backfilled.
    db.raw.prepare("INSERT INTO outward_acp_sessions(session_id, conversation_id, cwd) VALUES ('workstream-a','conversation-a','/a')").run();
    db.insertRun("historical-run", { surfaceIdentity: "acp:outward", chatKey: "conversation-a" }, "codex");
    expect(new WorkstreamChangeLog(db.raw).poll("/a", { cursor: "0" }, start).events).toEqual([]);
    expect(() => db.runInTransaction(() => {
      db.updateRunCompleted("historical-run", "private output", "provider-session");
      new WorkstreamChangeLog(db.raw).append("/a", sample("historical-run"), start);
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(db.getRun("historical-run").status).toBe("running");
    expect(new WorkstreamChangeLog(db.raw).poll("/a", { cursor: "0" }, start).events).toEqual([]);
  } finally { db.close(); }
});

it("never prunes a replay past an in-retention entry when wall time moves backwards", () => {
  const db = openDb(":memory:", { databaseRole: "interactive" });
  try {
    const log = new WorkstreamChangeLog(db.raw);
    const cursor = log.poll("/a", { cursor: null }, start).cursor;
    log.append("/a", sample("retained-first"), start + day);
    log.append("/a", sample("older-timestamp-next"), start);
    log.prune(start + 7 * day + 1);
    const page = log.poll("/a", { cursor }, start + 7 * day + 1);
    expect(page.truncated).toBe(false);
    expect(page.events.map(event => event.data.runId)).toEqual(["retained-first", "older-timestamp-next"]);
  } finally { db.close(); }
});

it("signals an explicit max-age gap without dropping newer eligible entries", () => {
  const db = openDb(":memory:", { databaseRole: "interactive" });
  try {
    const log = new WorkstreamChangeLog(db.raw);
    log.append("/a", sample("older"), start);
    log.append("/a", sample("newer"), start + 1_000);
    log.append("/a", sample("newest"), start + 1_001);
    const time = start + 1_002;
    const first = log.poll("/a", { cursor: "0", maxAgeMs: 50, maxEvents: 1 }, time);
    expect(first.events.map(event => event.data.runId)).toEqual(["newer"]);
    expect(first).toMatchObject({ truncated: true, hasMore: true, nextPollMs: 0 });
    const next = log.poll("/a", { cursor: first.cursor, maxAgeMs: 50, maxEvents: 1 }, time);
    expect(next.events.map(event => event.data.runId)).toEqual(["newest"]);
    expect(next).toMatchObject({ truncated: false, hasMore: false, nextPollMs: 1_000 });
  } finally { db.close(); }
});
