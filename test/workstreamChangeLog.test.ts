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
