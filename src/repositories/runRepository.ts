import Database from "better-sqlite3";
import type { ConversationIdentity } from "../conversationIdentity.js";

export interface LatestConversationRun {
  run_id: string;
  bot: string;
  status: string;
  started_at: string;
  ended_at: string | null;
  outcome_status: "complete" | "continue" | "blocked" | null;
  error: string | null;
}

/** Last observed native provider context window, with a Unix-ms timestamp. */
export interface RunContextOccupancy {
  used: number;
  size: number;
  observedAt: number;
}

export interface RunningRun {
  run_id: string;
  surface_identity?: string | null;
  chat_id: string;
  bot: string;
  started_at: string;
}

export interface ReconciliationEvidence {
  reason: string;
  errorMessage?: string;
  reconciledAt: string;
  processState: "absent";
  lockState: "absent";
}

export class RunRepository {
  constructor(private readonly db: Database.Database) {}

  insertRun(runId: string, identity: ConversationIdentity, bot: string): void {
    const startedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO bridge_runs (run_id, surface_identity, chat_id, bot, status, started_at)
         VALUES (?, ?, ?, ?, 'running', ?)`
      )
      .run(runId, identity.surfaceIdentity, identity.chatKey, bot, startedAt);
  }

  getRun(runId: string): any {
    return this.db
      .prepare(`SELECT * FROM bridge_runs WHERE run_id = ?`)
      .get(runId);
  }

  updateRunningRunBot(runId: string, bot: string): boolean {
    const { changes } = this.db
      .prepare(`UPDATE bridge_runs SET bot = ? WHERE run_id = ? AND status = 'running'`)
      .run(bot, runId);
    return changes === 1;
  }

  /**
   * All three terminal writers are compare-and-swapped on status = 'running'
   * (the same guard reconcileOrphanedRun already used below for its own
   * terminal write) so that whichever terminal transition lands first wins
   * and a late/racing writer's update is a documented no-op instead of
   * silently clobbering an already-terminal Run. Callers that need to know
   * whether their write actually applied (e.g. a fence-losing execution
   * must not report false success) can check the returned boolean.
   */
  updateRunCompleted(runId: string, text: string, sessionId: string | null): boolean {
    const endedAt = new Date().toISOString();
    const { changes } = this.db
      .prepare(
        `UPDATE bridge_runs
         SET status = 'done', ended_at = ?, final_text_preview = ?, session_id = ?
         WHERE run_id = ? AND status = 'running'`
      )
      .run(endedAt, text, sessionId, runId);
    return changes === 1;
  }

  updateRunFailed(runId: string, error: string, text?: string): boolean {
    const endedAt = new Date().toISOString();
    const { changes } = this.db
      .prepare(
        `UPDATE bridge_runs
         SET status = 'failed', ended_at = ?, error = ?, final_text_preview = COALESCE(?, final_text_preview)
         WHERE run_id = ? AND status = 'running'`
      )
      .run(endedAt, error, text ?? null, runId);
    return changes === 1;
  }

  updateRunCancelled(runId: string, reason: string): boolean {
    const endedAt = new Date().toISOString();
    const { changes } = this.db
      .prepare(
        `UPDATE bridge_runs
         SET status = 'cancelled', ended_at = ?, error = ?
         WHERE run_id = ? AND status = 'running'`
      )
      .run(endedAt, reason, runId);
    return changes === 1;
  }

  insertEvent(runId: string, seq: number, type: string, timestamp: string, payload: any): void {
    const id = `${runId}:${seq}`;
    const payloadJson = JSON.stringify(payload);
    this.db
      .prepare(
        `INSERT INTO bridge_events (id, run_id, seq, type, timestamp, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, runId, seq, type, timestamp, payloadJson);
  }

  getEventsForRun(runId: string): any[] {
    return this.db
      .prepare(`SELECT * FROM bridge_events WHERE run_id = ? ORDER BY seq ASC`)
      .all(runId);
  }

  /** Most recent Run of one conversation, for read-only status projection. */
  getLatestRunForConversation(identity: ConversationIdentity): LatestConversationRun | null {
    const row = this.db
      .prepare(`SELECT run_id, bot, status, started_at, ended_at, outcome_status, error FROM bridge_runs
        WHERE surface_identity = ? AND chat_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1`)
      .get(identity.surfaceIdentity, identity.chatKey) as LatestConversationRun | undefined;
    return row ?? null;
  }

  /** Retrieve at most a bounded recent window of scoped terminal telemetry. */
  recentRunTelemetry(identity: ConversationIdentity, limit: number): Array<{
    runId: string; provider: string; status: string; telemetry: Record<string, unknown> | null;
  }> {
    const rows = this.db.prepare(`SELECT r.run_id AS runId, r.bot AS provider, r.status,
      (SELECT json_extract(e.payload_json, '$.telemetry') FROM bridge_events e
       WHERE e.run_id = r.run_id AND e.type IN ('run.completed', 'run.failed')
       AND json_valid(e.payload_json) ORDER BY e.seq DESC LIMIT 1) AS telemetryJson
      FROM bridge_runs r WHERE r.surface_identity = ? AND r.chat_id = ?
      ORDER BY r.started_at DESC, r.rowid DESC LIMIT ?`).all(identity.surfaceIdentity, identity.chatKey, limit) as
      Array<{ runId: string; provider: string; status: string; telemetryJson: string | null }>;
    return rows.map(({ telemetryJson, ...row }) => {
      const telemetry = telemetryJson ? JSON.parse(telemetryJson) : null;
      return { ...row, telemetry: telemetry && typeof telemetry === "object" && !Array.isArray(telemetry) ? telemetry : null };
    });
  }

  /** Find the newest reported occupancy of this exact, already-authorised native session. */
  latestRunContext(identity: ConversationIdentity, provider: string, sessionId: string): RunContextOccupancy | null {
    const runs = this.db.prepare(`SELECT run_id FROM bridge_runs
      WHERE surface_identity = ? AND chat_id = ? AND bot = ? AND status = 'done' AND session_id = ?
      ORDER BY started_at DESC, rowid DESC`);
    // Events use the primary key "${runId}:${seq}". Restrict each lookup to
    // that key range instead of scanning the workspace's retained trace rows.
    const observation = this.db.prepare(`SELECT
      json_extract(payload_json, '$.telemetry.contextEndTokens') AS used,
      json_extract(payload_json, '$.telemetry.contextWindowTokens') AS size,
      json_extract(payload_json, '$.telemetry.contextObservedAtMs') AS observedAt
      FROM bridge_events
      WHERE id >= ? AND id < ? AND run_id = ? AND type = 'run.completed'
        AND CASE WHEN json_valid(payload_json) THEN
          json_extract(payload_json, '$.sessionId') = ?
          AND json_type(payload_json, '$.telemetry.contextEndTokens') = 'integer'
          AND json_type(payload_json, '$.telemetry.contextWindowTokens') = 'integer'
          AND json_type(payload_json, '$.telemetry.contextObservedAtMs') = 'integer'
          AND used BETWEEN 0 AND 9007199254740991
          AND size BETWEEN 1 AND 9007199254740991
          AND observedAt BETWEEN 1 AND 9007199254740991 END
      ORDER BY seq DESC LIMIT 1`);
    for (const { run_id: id } of runs.iterate(identity.surfaceIdentity, identity.chatKey, provider, sessionId) as Iterable<{ run_id: string }>) {
      const sample = observation.get(id + ":", id + ";", id, sessionId) as RunContextOccupancy | undefined;
      if (sample) return sample;
    }
    return null;
  }

  listRunningRuns(surfaceIdentity?: string): RunningRun[] {
    if (surfaceIdentity !== undefined) {
      return this.db
        .prepare(`SELECT run_id, surface_identity, chat_id, bot, started_at FROM bridge_runs
          WHERE status = 'running' AND surface_identity = ? ORDER BY started_at ASC`)
        .all(surfaceIdentity) as RunningRun[];
    }
    return this.db
      .prepare(`SELECT run_id, surface_identity, chat_id, bot, started_at FROM bridge_runs WHERE status = 'running' ORDER BY started_at ASC`)
      .all() as RunningRun[];
  }

  reconcileOrphanedRun(runId: string, endedAt: string, evidence: ReconciliationEvidence, expectedStatus: "running" | "done" = "running"): boolean {
    const nextSeq = (this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM bridge_events WHERE run_id = ?`
    ).get(runId) as { next_seq: number }).next_seq;
    const timestamp = evidence.reconciledAt;
    const insert = this.db.prepare(
      `INSERT INTO bridge_events (id, run_id, seq, type, timestamp, payload_json)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    const result = this.db.prepare(
      `UPDATE bridge_runs
       SET status = 'failed', ended_at = ?, error = ?
       WHERE run_id = ? AND status = ?`
    ).run(endedAt, evidence.errorMessage ?? evidence.reason, runId, expectedStatus);
    if (result.changes !== 1) return false;
    insert.run(`${runId}:${nextSeq}`, runId, nextSeq, "reconciliation.started", timestamp, JSON.stringify(evidence));

    insert.run(`${runId}:${nextSeq + 1}`, runId, nextSeq + 1, "run.reconciled", timestamp, JSON.stringify(evidence));
    insert.run(`${runId}:${nextSeq + 2}`, runId, nextSeq + 2, "reconciliation.completed", timestamp, JSON.stringify({
      reason: evidence.reason,
      before: { status: expectedStatus, processState: evidence.processState, lockState: evidence.lockState },
      after: { status: "failed", endedAt },
    }));
    return true;
  }
}
