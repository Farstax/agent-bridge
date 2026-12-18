import { createHash } from "node:crypto";
import { EventReceiptRepository } from "../repositories/eventReceiptRepository.js";
import type { BridgeDb } from "../db.js";
import { OutwardAcpSessionRepository } from "../repositories/outwardAcpSessionRepository.js";
import { listCollaborationMessages, type CollaborationQuestionView } from "../workstreamCollaboration.js";
import { OUTWARD_USER_TURN_COLLABORATION_PREFIX, type CollaborationPromptOrigin } from "../repositories/conversationRepository.js";

// Display-only submitted prompts. These live in the guest's existing SQLite
// settings table; they are never claimable queue work or provider context.
const PREFIX = "outward-queued-display:";
const keyFor = (correlationKey: string) => `${PREFIX}${correlationKey}`;
const sessionPrefix = (sessionId: string) => `${PREFIX}acp-request:${sessionId}:`;

type DisplayRecord = {
  text: string;
  createdAt: string;
  state: "pending" | "cancelled" | "failed";
  attachments: number;
  mcpOrigin?: string;
};

function mcpPromptOrigin(name: string): CollaborationPromptOrigin {
  return { kind: "mcp", title: name || null };
}

/** Display evidence follows the existing queue snapshot, not a second admission record. */
export function readQueuedMcpOrigin(db: BridgeDb, correlationKey: string): string | undefined {
  const raw = db.getSetting(keyFor(correlationKey));
  if (raw === null) return undefined;
  try {
    const name = (JSON.parse(raw) as DisplayRecord)?.mcpOrigin;
    return typeof name === "string" ? name : undefined;
  } catch { return undefined; }
}

/** Called within the existing accepted-turn or injected-turn transaction. */
export function recordOutwardMcpTurn(db: BridgeDb, turnId: number, name: string | undefined): void {
  if (name !== undefined) db.setSetting(OUTWARD_USER_TURN_COLLABORATION_PREFIX + turnId, JSON.stringify(mcpPromptOrigin(name)));
}

export function rememberQueuedDisplay(
  db: BridgeDb, sessionId: string, requestId: string, text: string, attachments: number, mcpOrigin?: string,
): void {
  const key = keyFor(`acp-request:${sessionId}:${requestId}`);
  // Called inside the same immediate transaction as queue admission.
  if (db.getSetting(key) !== null) return;
  db.setSetting(key, JSON.stringify({
    text, createdAt: new Date().toISOString(), state: "pending", attachments, mcpOrigin,
  } satisfies DisplayRecord));
}

export function settleQueuedDisplay(
  db: BridgeDb, correlationKey: string, state: "cancelled" | "failed" | "pending",
): void {
  const key = keyFor(correlationKey);
  const raw = db.getSetting(key);
  if (raw === null) return;
  const previous = JSON.parse(raw) as DisplayRecord;
  db.setSetting(key, JSON.stringify({ ...previous, state }));
}

export function retireQueuedDisplay(db: BridgeDb, correlationKey: string): void {
  db.raw.prepare("DELETE FROM settings WHERE key = ?").run(keyFor(correlationKey));
}

export function clearQueuedDisplay(db: BridgeDb, sessionId: string): void {
  const prefix = sessionPrefix(sessionId);
  db.raw.prepare("DELETE FROM settings WHERE key >= ? AND key < ?")
    .run(prefix, `${prefix}\uffff`);
}

/** Scoped readback for Desk history only, including passive collaboration reports.
 * Neither queued projections nor reports enter provider replay. */
export function listQueuedDisplay(db: BridgeDb, sessionId: string): Array<{
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  state: DisplayRecord["state"] | "complete";
  admitted?: true;
  question?: CollaborationQuestionView;
  collaborationOrigin?: CollaborationPromptOrigin;
}> {
  const prefix = sessionPrefix(sessionId);
  const rows = db.raw.prepare(
    "SELECT key, value FROM settings WHERE key >= ? AND key < ?",
  ).all(prefix, `${prefix}\uffff`) as Array<{ key: string; value: string }>;
  const queued = rows.map(({ key, value }) => {
    const record = JSON.parse(value) as DisplayRecord;
    return {
      id: `user-${key.slice(prefix.length)}`,
      role: "user" as const,
      text: record.text || (record.attachments ? "Attachment (no longer available after cancellation)" : ""),
      createdAt: record.createdAt,
      state: record.state,
      admitted: true as const,
      ...(typeof record.mcpOrigin === "string" ? { collaborationOrigin: mcpPromptOrigin(record.mcpOrigin) } : {}),
    };
  });
  // Shared-role database fixtures and installations have no outward sessions.
  const session = db.raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outward_acp_sessions'").get()
    ? new OutwardAcpSessionRepository(db.raw).get(sessionId) : null;
  return [...queued, ...(session ? listCollaborationMessages(db, session) : [])]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** Status polls need only immutable display row identities and mutable states.
 * Do not load report bodies, reconstruct evidence or fetch each settled Run. */
export function queuedHistoryRevisions(db: BridgeDb, sessions: readonly { sessionId: string; conversationId: string; cwd: string }[]): string[] {
  const receipts = new EventReceiptRepository(db.raw).collaborationMessageRevisions(sessions);
  const queued = db.raw.prepare("SELECT key, json_extract(value, '$.state') AS state FROM settings WHERE key >= ? AND key < ? ORDER BY key");
  return sessions.map((session, index) => {
    const prefix = sessionPrefix(session.sessionId);
    return createHash("sha256").update(JSON.stringify([queued.all(prefix, `${prefix}\uffff`), receipts[index]])).digest("hex");
  });
}
