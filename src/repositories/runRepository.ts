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

function parseRetainedTelemetry(json?: string | null): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch { return null; }
}

export class RunRepository {
  constructor(private readonly db: Database.Database) {}

  insertRun(runId: string, identity: ConversationIdentity, bot: string): void {
    const startedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO bridge_runs (run_id, surface_identity, chat_id, bot, status, started_at)
         VALUES (bridge_admit(?), ?, ?, ?, 'running', ?)`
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

  /** Completed telemetry from a contiguous span of this exact native binding.
   * Uncertain, foreign or incomplete evidence ends the cadence witness. */
  *contiguousSessionRunTelemetry(
    identity: ConversationIdentity,
    provider: string,
    sessionId: string,
  ): Iterable<Record<string, unknown> | null> {
    const candidates = this.db.prepare(`SELECT run_id, bot, status, session_id FROM bridge_runs
      WHERE surface_identity = ? AND chat_id = ? AND status <> 'running'
      ORDER BY started_at DESC, rowid DESC`).iterate(identity.surfaceIdentity, identity.chatKey);
    const terminalEvidence = this.completedSessionTelemetryQuery();
    for (const candidate of candidates as Iterable<{ run_id: string; bot: string; status: string; session_id: string | null }>) {
      if (candidate.bot !== provider || candidate.session_id !== sessionId || candidate.status !== "done") return;
      const row = terminalEvidence.get(candidate.run_id + ":", candidate.run_id + ";", candidate.run_id, sessionId) as
        { telemetry: string | null } | undefined;
      yield parseRetainedTelemetry(row?.telemetry);
    }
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

  /** Reuse the same exact binding lookup for completed measurement and cadence. */
  private completedSessionTelemetryQuery() {
    return this.db.prepare(`SELECT CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.telemetry') END AS telemetry
      FROM bridge_events WHERE id >= ? AND id < ? AND run_id = ? AND type = 'run.completed'
        AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.sessionId') END = ?
      ORDER BY seq DESC LIMIT 1`);
  }

  /** Newest retained usage of this already-authorised native root, including
   * live/failed Runs that have not produced final telemetry for their binding. */
  latestRunContext(identity: ConversationIdentity, provider: string, sessionId: string): RunContextOccupancy | null {
    const runs = this.db.prepare(`SELECT run_id, bot, status, session_id FROM bridge_runs
      WHERE surface_identity = ? AND chat_id = ?
      ORDER BY started_at DESC, rowid DESC`);
    const terminal = this.completedSessionTelemetryQuery();
    // The event PK is runId:seq. Restrict each read to this Run and decode
    // only the root's live usage numbers, not the retained conversation text.
    const live = this.db.prepare(`SELECT timestamp,
        json_extract(payload_json, '$.event.notification.update.used') AS used,
        json_extract(payload_json, '$.event.notification.update.size') AS size
      FROM bridge_events WHERE id >= ? AND id < ? AND run_id = ? AND type = 'acp.event'
        AND CASE WHEN json_valid(payload_json) THEN
          json_extract(payload_json, '$.bot') = ?
          AND json_extract(payload_json, '$.event.kind') = 'session_update'
          AND json_extract(payload_json, '$.event.channel') = 'live'
          AND json_extract(payload_json, '$.event.acpSessionId') = ?
          AND json_extract(payload_json, '$.event.notification.sessionId') = ?
          AND json_extract(payload_json, '$.event.notification.update.sessionUpdate') = 'usage_update'
          AND json_type(payload_json, '$.event.notification.update.used') = 'integer'
          AND json_type(payload_json, '$.event.notification.update.size') = 'integer'
          AND used BETWEEN 0 AND 9007199254740991 AND size BETWEEN 1 AND 9007199254740991
        END
      ORDER BY seq DESC LIMIT 1`);
    for (const row of runs.iterate(identity.surfaceIdentity, identity.chatKey) as Iterable<{
      run_id: string; bot: string; status: string; session_id: string | null;
    }>) {
      const args = [row.run_id + ":", row.run_id + ";", row.run_id];
      // Final measurements already use the last eligible retained update.
      // This also works after the detailed ACP trace has been pruned.
      if (row.status === "done" && row.bot === provider && row.session_id === sessionId) {
        const completed = terminal.get(...args, sessionId) as { telemetry: string | null } | undefined;
        const sample = parseRetainedTelemetry(completed?.telemetry);
        const used = sample?.contextEndTokens, size = sample?.contextWindowTokens, observedAt = sample?.contextObservedAtMs;
        if (typeof used === "number" && Number.isSafeInteger(used) && used >= 0
            && typeof size === "number" && Number.isSafeInteger(size) && size > 0
            && typeof observedAt === "number" && Number.isSafeInteger(observedAt) && observedAt > 0) {
          return { used, size, observedAt };
        }
      }
      const update = live.get(...args, provider, sessionId, sessionId) as { timestamp: string; used: number; size: number } | undefined;
      if (update) {
        const observedAt = Date.parse(update.timestamp);
        if (Number.isSafeInteger(observedAt) && observedAt > 0) return { used: update.used, size: update.size, observedAt };
      }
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
