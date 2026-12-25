import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { RunContextOccupancy } from "./runRepository.js";
import type { BotKind } from "../types.js";

export type RotateInitiator = "acp" | "desk_acp" | "mcp" | "auto";
export type AutoRotateReason = "context_red" | "context_amber_cold";

export const WORKSTREAM_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const WORKSTREAM_EVENT_NAMES = [
  "workstream.run.completed", "workstream.run.failed", "workstream.question.asked",
  "workstream.artifact.created", "workstream.state.changed",
] as const;
type EventName = typeof WORKSTREAM_EVENT_NAMES[number];
type State = "running" | "waiting" | "attention" | "failed" | "cancelled" | "expired" | "idle";
type Common = { workstreamId: string; runId?: string; state: State; historyRevision: string };
export type WorkstreamEvent =
  | { name: "workstream.run.completed"; data: Common & { runId: string; outcome: "complete" | "continue" | "blocked" | "unconfirmed" } }
  | { name: "workstream.run.failed"; data: Common & { runId: string; category: "interrupted" | "capacity" | "provider" | "unknown" } }
  | { name: "workstream.question.asked"; data: Common & { messageId: string; fromWorkstreamId: string } }
  | { name: "workstream.artifact.created"; data: Common & { artifactId: string; mimeType: string; size: number } }
  | { name: "workstream.state.changed"; data: Common & { from: State; to: State; queued: number } };

export interface WorkstreamEventPoll {
  cursor: string | null;
  name?: EventName;
  workstreamId?: string;
  maxEvents?: number;
  maxAgeMs?: number;
  incarnation?: string;
}

type Boundary = { seq: number; id: string | null };
type Head = { seq: number; event_id: string };
type Row = Head & { name: EventName; at_ms: number; data_json: string };
const prunedKey = (workspace: string) => `workstream-event-pruned:${workspace}`;

export class WorkstreamChangeLog {
  constructor(private readonly db: Database.Database) {}

  append(workspace: string, event: WorkstreamEvent, now = Date.now()): void {
    // Projection inputs, not Run/provider records. Explicit field selection
    // keeps output content and new upstream fields out of this read model.
    const { workstreamId, runId, state, historyRevision } = event.data;
    const common = { workstreamId, ...(runId ? { runId } : {}), state, historyRevision };
    const data = (() => {
      switch (event.name) {
        case "workstream.run.completed": return { ...common, outcome: event.data.outcome };
        case "workstream.run.failed": return { ...common, category: event.data.category };
        case "workstream.question.asked": return { ...common, messageId: event.data.messageId, fromWorkstreamId: event.data.fromWorkstreamId };
        case "workstream.artifact.created": return { ...common, artifactId: event.data.artifactId, mimeType: event.data.mimeType, size: event.data.size };
        case "workstream.state.changed": return { ...common, from: event.data.from, to: event.data.to, queued: event.data.queued };
      }
    })();
    this.appendRow(workspace, workstreamId, event.name, data, now);
  }

  recordRotation(
    workspace: string, workstreamId: string, initiator: RotateInitiator, provider: BotKind,
    context: RunContextOccupancy | null, reason?: AutoRotateReason, carriedPendingWakes = 0,
  ): void {
    // Public ACP polling uses a canonical absolute workspace path. This
    // separate namespace shares retention without affecting public cursors.
    this.appendRow(`audit:${workspace}`, workstreamId, "workstream.session.rotated", {
      workstreamId, initiator, provider,
      initiatorEvidence: initiator === "auto" ? "core" : initiator === "acp" ? "transport" : "adapter_report",
      ...(reason ? { reason } : {}),
      ...(carriedPendingWakes ? { carriedPendingWakes } : {}),
      context: context && { used: context.used, size: context.size, observedAt: context.observedAt },
    }, Date.now());
  }

  private appendRow(workspace: string, workstreamId: string, name: EventName | "workstream.session.rotated", data: object | undefined, now: number): void {
    this.db.prepare(`INSERT INTO workstream_change_events
      (workspace, seq, workstream_id, event_id, name, at_ms, data_json)
      SELECT ?, 1 + MAX(
        COALESCE((SELECT MAX(seq) FROM workstream_change_events WHERE workspace = ?), 0),
        COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = ?), 0)
      ), ?, ?, ?, ?, ?`)
      .run(workspace, workspace, prunedKey(workspace), workstreamId, randomUUID(), name, now, JSON.stringify(data));
  }

  private saved(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value?: string } | undefined)?.value;
  }

  poll(workspace: string, input: WorkstreamEventPoll, now = Date.now()) {
    return this.db.transaction(() => {
      const epoch = createHash("sha256").update(JSON.stringify([this.saved("workstream-event-epoch"), workspace, input.incarnation ?? null])).digest("base64url");
      const encode = (seq: number, id: string | null) => Buffer.from(JSON.stringify([epoch, seq, id,
        input.name ?? null, input.workstreamId ?? null])).toString("base64url");
      const head = this.db.prepare("SELECT seq, event_id FROM workstream_change_events WHERE workspace = ? ORDER BY seq DESC LIMIT 1")
        .get(workspace) as Head | undefined;
      const floor = Number(this.saved(prunedKey(workspace)) ?? 0);
      const latest = Math.max(floor, head?.seq ?? 0);
      const atHead = (truncated: boolean) => ({
        events: [], cursor: encode(latest, head?.seq === latest ? head.event_id : null), truncated, hasMore: false, nextPollMs: 5_000,
      });
      if (input.cursor === null) return atHead(false);

      let boundary: Boundary = { seq: 0, id: null };
      if (input.cursor !== "0") {
        try {
          const [ownEpoch, seq, id, name, workstreamId] = JSON.parse(Buffer.from(input.cursor, "base64url").toString());
          if (ownEpoch !== epoch || !Number.isSafeInteger(seq) || seq < 0 || seq > latest
            || name !== (input.name ?? null) || workstreamId !== (input.workstreamId ?? null)
            || (id !== null && typeof id !== "string")) return atHead(true);
          boundary = { seq, id };
        } catch { return atHead(true); }
      }
      if (boundary.seq < floor || (boundary.seq > floor && (
        this.db.prepare("SELECT event_id FROM workstream_change_events WHERE workspace = ? AND seq = ?")
          .pluck().get(workspace, boundary.seq) !== boundary.id))) return atHead(true);
      const limit = input.maxEvents ?? 100;
      const where = (input.name ? " AND name = ?" : "") + (input.workstreamId ? " AND workstream_id = ?" : "");
      const params = [...(input.name ? [input.name] : []), ...(input.workstreamId ? [input.workstreamId] : [])];
      const cutoff = input.maxAgeMs === undefined ? undefined : now - input.maxAgeMs;
      const rows = this.db.prepare(`SELECT seq, event_id, name, at_ms, data_json FROM workstream_change_events
        WHERE workspace = ? AND seq > ?${where}${cutoff === undefined ? "" : " AND at_ms >= ?"}
        ORDER BY seq LIMIT ?`)
        .all(workspace, boundary.seq, ...params, ...(cutoff === undefined ? [] : [cutoff]), limit + 1) as Row[];
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit);
      const tail = page.at(-1);
      const watermark = hasMore && tail ? tail.seq : latest;
      const truncated = cutoff !== undefined && Boolean(this.db.prepare(`SELECT 1 FROM workstream_change_events
        WHERE workspace = ? AND seq > ? AND seq <= ?${where} AND at_ms < ? LIMIT 1`)
        .get(workspace, boundary.seq, watermark, ...params, cutoff));
      return {
        events: page.map(row => ({ eventId: row.event_id, name: row.name,
          timestamp: new Date(row.at_ms).toISOString(), data: JSON.parse(row.data_json) })),
        cursor: hasMore && tail ? encode(tail.seq, tail.event_id) : atHead(false).cursor,
        truncated, hasMore, nextPollMs: hasMore ? 0 : page.length ? 1_000 : 5_000,
      };
    })();
  }

  prune(now = Date.now()): void {
    const cutoff = now - WORKSTREAM_EVENT_RETENTION_MS;
    this.db.transaction(() => {
      // Only advance the floor through an expired prefix: a time correction
      // may put an older timestamp after an event still within retention.
      this.db.prepare(`WITH first_retained AS (
          SELECT workspace, MIN(seq) AS seq FROM workstream_change_events WHERE at_ms >= ? GROUP BY workspace
        )
        INSERT INTO settings(key, value)
        SELECT 'workstream-event-pruned:' || events.workspace, CAST(MAX(events.seq) AS TEXT)
         FROM workstream_change_events events LEFT JOIN first_retained retained ON retained.workspace = events.workspace
         WHERE events.at_ms < ? AND (retained.seq IS NULL OR events.seq < retained.seq)
         GROUP BY events.workspace
        ON CONFLICT(key) DO UPDATE SET value = CAST(MAX(CAST(settings.value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)`).run(cutoff, cutoff);
      this.db.prepare(`DELETE FROM workstream_change_events AS event
        WHERE event.at_ms < ? AND event.seq <= COALESCE((
          SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'workstream-event-pruned:' || event.workspace
        ), 0)`).run(cutoff);
    }).immediate();
  }
}
