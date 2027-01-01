import { eventReceiptIds, EVENT_RECEIPT_CORRELATION_PREFIX } from "../interactiveIngress.js";
import Database from "better-sqlite3";
import type { EventReceipt } from "../db.js";

export interface CollaborationMessageFilter {
  receiptId?: number;
  unclaimedDeliveryPrefix?: string;
}

// A question is visible to its destination; a report to its source.
const recipient = "CASE WHEN event_kind = 'question' THEN '$.destination' ELSE '$.source' END";
const visibleMessage = `source = 'workstream-collaboration'
  AND json_extract(payload_json, '$.source.surfaceIdentity') = json_extract(payload_json, '$.destination.surfaceIdentity') AND (
  (event_kind IN ('task','reply') AND status IN ('completed','failed','cancelled','ambiguous'))
  OR (event_kind = 'question' AND status IN ('dispatching','completed','cancelled')))`;
const recipientField = (field: string) => `json_extract(payload_json, (${recipient}) || '.${field}')`;

export class EventReceiptRepository {
  constructor(private readonly db: Database.Database) {}

  /**
   * Insert-or-return-existing on idempotency_key. Duplicate delivery of the
   * same key must never create a second receipt row.
   */
  createReceipt(input: {
    event_id: string;
    source: string;
    event_kind: string;
    idempotency_key: string;
    received_at: string;
    occurred_at: string;
    payload_json: string;
    authority_scope: string;
  }): EventReceipt {
    // Reuse the same SQLite uniqueness/CAS boundary as delivery admission.
    // A pre-read followed by a plain INSERT could lose a cross-connection race.
    return this.admitReceipt(input).receipt;
  }

  /**
   * Atomic insert-or-report for surfaces that must know whether this delivery
   * is the first (a retry of an already admitted event must not redispatch).
   */
  admitReceipt(input: Parameters<EventReceiptRepository["createReceipt"]>[0]): { receipt: EventReceipt; created: boolean } {
    // Existing collaboration/goal settlement may create a pending wake. This
    // is retained intent, never dispatch authority: the exact claim is gated
    // below. New autonomous goals are independently guarded on their INSERT.
    const retainedWake = (input.source === "workstream-collaboration" && input.event_kind === "resume")
      || (input.source === "autonomous" && input.event_kind === "goal_wake");
    return this.db.transaction(() => {
      const inserted = this.db.prepare(
        `INSERT INTO event_receipts
           (event_id, source, event_kind, idempotency_key, received_at, occurred_at, payload_json, authority_scope)
         VALUES (${retainedWake ? "?" : "bridge_admit(?)"}, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(idempotency_key) DO NOTHING
         RETURNING *`
      ).get(
        input.event_id, input.source, input.event_kind, input.idempotency_key,
        input.received_at, input.occurred_at, input.payload_json, input.authority_scope,
      ) as EventReceipt | undefined;
      if (inserted) return { receipt: inserted, created: true };
      return { receipt: this.getByIdempotencyKey(input.idempotency_key)!, created: false };
    }).immediate();
  }

  /** Exactly one caller wins the right to dispatch a receipt. */
  claimDispatch(id: number): boolean {
    return this.db.prepare(
      `UPDATE event_receipts SET status = bridge_admit('dispatching') WHERE id = ? AND status = 'received'`
    ).run(id).changes === 1;
  }

  /** Only the live dispatch owner calls this after a proven rolled-back,
   * pre-Run admission (not crash recovery or a generic execution error).
   * Keep the entire native album/turn's receipt cohort or change none.
   */
  releaseUnadmittedNativeDispatch(surface: string, ids: readonly number[]): boolean {
    if (!ids.length || new Set(ids).size !== ids.length) return false;
    return this.db.transaction(() => {
      const eligible = this.db.prepare(`SELECT id FROM event_receipts
        WHERE id = ? AND authority_scope = ? AND source IN ('telegram','slack')
          AND status = 'dispatching' AND run_id IS NULL`);
      if (!ids.every(id => eligible.get(id, surface))) return false;
      const pending = this.db.prepare(`SELECT scheduled_occurrence_key AS key FROM pending_messages
        WHERE scheduled_occurrence_key LIKE ?`).all(EVENT_RECEIPT_CORRELATION_PREFIX + "%") as Array<{ key: string }>;
      if (pending.some(row => eventReceiptIds(row.key).some(id => ids.includes(id)))) return false;
      const release = this.db.prepare(`UPDATE event_receipts SET status = 'received',
        error_class = 'workspace_rollout_in_progress' WHERE id = ? AND authority_scope = ?
        AND status = 'dispatching' AND run_id IS NULL`);
      for (const id of ids) {
        if (release.run(id, surface).changes !== 1) throw new Error("native receipt dispatch ownership lost");
      }
      return true;
    }).immediate();
  }

  /** Terminal transition for an in-flight receipt, with or without a Run. */
  finish(id: number, input: { status: "completed" | "failed" | "cancelled" | "ambiguous"; result_reference?: string | null; error_class?: string | null; preservePayload?: boolean }): void {
    this.db.prepare(input.preservePayload
      ? `UPDATE event_receipts SET status = ?, result_reference = ?, error_class = ?
         WHERE id = ? AND status IN ('dispatching', 'run_created')`
      : `UPDATE event_receipts SET status = ?, result_reference = ?, error_class = ?, payload_json = '{}'
         WHERE id = ? AND status IN ('dispatching', 'run_created')`
    ).run(input.status, input.result_reference ?? null, input.error_class ?? null, id);
  }

  /** Retire an exact observed report wake without claiming a new dispatch.
   * Caller holds the existing terminal Run settlement transaction. */
  retireShownReportWakes(runId: string, surface: string, chatKey: string): void {
    this.db.prepare(`UPDATE event_receipts SET status = 'cancelled', result_reference = ?, error_class = 'report shown to normally settled Run'
      WHERE source = 'workstream-collaboration' AND event_kind = 'resume' AND status = 'received' AND run_id IS NULL
        AND json_extract(payload_json, '$.shownRunId') = ?
        AND json_extract(payload_json, '$.destination.surfaceIdentity') = ?
        AND json_extract(payload_json, '$.destination.chatKey') = ?`).run(runId, runId, surface, chatKey);
  }

  /** Retire questions and their unstarted replies when the asking context is lost. */
  cancelCollaborationQuestions(scope: "originRunId" | "taskId", id: string | number): void {
    this.db.prepare(`UPDATE event_receipts AS reply SET status = 'cancelled', error_class = 'asking context unavailable'
      WHERE reply.source = 'workstream-collaboration' AND reply.event_kind = 'reply' AND reply.status = 'dispatching'
        AND EXISTS (SELECT 1 FROM event_receipts AS question
          WHERE question.id = json_extract(reply.payload_json, '$.questionId')
            AND question.source = reply.source AND question.authority_scope = reply.authority_scope
            AND question.event_kind = 'question' AND question.status = 'completed'
            AND question.result_reference = CAST(reply.id AS TEXT)
            AND json_extract(question.payload_json, ?) = ?)`).run("$." + scope, id);
    this.db.prepare(`UPDATE event_receipts SET status = 'cancelled', result_reference = NULL, error_class = 'asking task unavailable'
      WHERE source = 'workstream-collaboration' AND event_kind = 'question' AND status = 'dispatching'
        AND json_extract(payload_json, ?) = ?`).run("$." + scope, id);
  }

  /** Retention for settled receipts; returns the number removed. */
  pruneSettled(source: string, olderThanIso: string): number {
    // Collaboration receipts are durable task/operation identity and history,
    // not transient ingress delivery deduplication records. Ordinary receipt
    // expiry must not remove their reply, resumption or management authority.
    if (source === "workstream-collaboration") return 0;
    return this.db.prepare(
      `DELETE FROM event_receipts
       WHERE source = ? AND status IN ('completed','failed','cancelled','ambiguous') AND received_at < ?`
    ).run(source, olderThanIso).changes;
  }

  listBySourceAndStatus(source: string, statuses: readonly string[]): EventReceipt[] {
    if (statuses.length === 0) return [];
    return this.db.prepare(
      `SELECT * FROM event_receipts WHERE source = ? AND status IN (${statuses.map(() => "?").join(",")}) ORDER BY id ASC`
    ).all(source, ...statuses) as EventReceipt[];
  }

  countBySourceAndStatus(source: string, status: string): number {
    return Number((this.db.prepare(
      `SELECT COUNT(*) AS n FROM event_receipts WHERE source = ? AND status = ?`
    ).get(source, status) as { n: number }).n);
  }

  listCollaborationMessages(workspace: string, sessionId: string, chatKey: string, surface = "acp:outward", filter?: CollaborationMessageFilter): EventReceipt[] {
    return this.db.prepare(`SELECT * FROM event_receipts
      WHERE ${visibleMessage} AND authority_scope = ?
        AND ${recipientField("sessionId")} = ? AND ${recipientField("chatKey")} = ? AND ${recipientField("surfaceIdentity")} = ?
      ${filter?.receiptId !== undefined ? "AND id = ?" : ""}
      ${filter?.unclaimedDeliveryPrefix ? `AND NOT EXISTS (SELECT 1 FROM event_receipts sent
        WHERE sent.idempotency_key = ? || json_array('delivery', ?, 'collaboration-' || CASE event_receipts.event_kind
          WHEN 'question' THEN 'question:' ELSE 'report:' END || event_receipts.id))` : ""}
      ORDER BY id`).all(workspace, sessionId, chatKey, surface,
        ...(filter?.receiptId !== undefined ? [filter.receiptId] : []),
        ...(filter?.unclaimedDeliveryPrefix ? [filter.unclaimedDeliveryPrefix, sessionId] : [])) as EventReceipt[];
  }

  collaborationMessageRevisions(sessions: readonly { sessionId: string; conversationId: string; cwd: string }[]): unknown[][] {
    // One scan for the requested list, projecting only revision evidence and
    // recipient identity; do not return receipt payloads or Run evidence.
    const scopeKey = (cwd: string, sessionId: string, chatKey: string) => JSON.stringify([cwd, sessionId, chatKey]);
    const revisions = new Map(sessions.map(session => [scopeKey(session.cwd, session.sessionId, session.conversationId), [] as unknown[]]));
    const workspaces = JSON.stringify([...new Set(sessions.map(session => session.cwd))]);
    const rows = this.db.prepare(`SELECT authority_scope AS cwd, ${recipientField("sessionId")} AS sessionId,
      ${recipientField("chatKey")} AS chatKey, id, status, result_reference FROM event_receipts
      WHERE ${visibleMessage} AND authority_scope IN (SELECT value FROM json_each(?))
        AND ${recipientField("surfaceIdentity")} = 'acp:outward'
        AND ${recipientField("sessionId")} IN (SELECT value FROM json_each(?)) ORDER BY id`).all(workspaces, JSON.stringify(sessions.map(session => session.sessionId))) as Array<{
          cwd: string; sessionId: string; chatKey: string; id: number; status: string; result_reference: string | null;
        }>;
    for (const { cwd, sessionId, chatKey, ...revision } of rows) revisions.get(scopeKey(cwd, sessionId, chatKey))?.push(revision);
    return sessions.map(session => revisions.get(scopeKey(session.cwd, session.sessionId, session.conversationId))!);
  }

  getActiveCollaborationForRun(runId: string): EventReceipt | null {
    return (this.db.prepare("SELECT * FROM event_receipts WHERE source = 'workstream-collaboration' AND status = 'run_created' AND run_id = ?")
      .get(runId) as EventReceipt | undefined) ?? null;
  }

  /** Only an accepted successor may move the existing logical task receipt. */
  advanceCollaborationRun(id: number, previousRunId: string, runId: string): boolean {
    return this.db.prepare("UPDATE event_receipts SET run_id = ? WHERE id = ? AND source = 'workstream-collaboration' AND status = 'run_created' AND run_id = ?")
      .run(runId, id, previousRunId).changes === 1;
  }

  getById(id: number): EventReceipt | null {
    return (this.db.prepare(`SELECT * FROM event_receipts WHERE id = ?`).get(id) as EventReceipt | undefined) ?? null;
  }

  getByIdempotencyKey(idempotencyKey: string): EventReceipt | null {
    return (this.db.prepare(
      `SELECT * FROM event_receipts WHERE idempotency_key = ?`
    ).get(idempotencyKey) as EventReceipt | undefined) ?? null;
  }

  listPending(): EventReceipt[] {
    return this.db.prepare(
      `SELECT * FROM event_receipts WHERE status IN ('received', 'run_created') ORDER BY id ASC`,
    ).all() as EventReceipt[];
  }

  /**
   * Compare-and-swapped on status = 'received' | 'dispatching' so a racing linker (e.g. two
   * processes both replaying the same interrupted event) can only ever link
   * one Run to a given receipt.
   */
  linkRun(id: number, runId: string): void {
    this.db.prepare(
      `UPDATE event_receipts
         SET run_id = ?,
             status = CASE WHEN status IN ('received', 'dispatching') THEN bridge_admit('run_created') ELSE status END
       WHERE id = ? AND run_id IS NULL AND status IN ('received', 'dispatching', 'completed')`
    ).run(runId, id);
  }

  recordResult(id: number, input: { status: "completed" | "failed" | "cancelled"; result_reference: string | null; error_class: string | null }): void {
    this.db.prepare(
      `UPDATE event_receipts SET status = ?, result_reference = ?, error_class = ? WHERE id = ? AND status = 'run_created'`
    ).run(input.status, input.result_reference, input.error_class, id);
  }
}
