import type { BridgeDb } from "../db.js";
import { OUTWARD_USER_TURN_REPLY_PREFIX, readReplyReference, projectReplyText, type OutwardReplyReference } from "../outwardReplyReference.js";
import { projectOutwardAttachmentMetadata, type OutwardAttachmentMetadata } from "../outwardAttachmentMetadata.js";
import { OutwardAcpSessionRepository } from "../repositories/outwardAcpSessionRepository.js";
import { listCollaborationMessages, type CollaborationQuestionView } from "../workstreamCollaboration.js";
import { OUTWARD_USER_TURN_COLLABORATION_PREFIX, type CollaborationPromptOrigin } from "../repositories/conversationRepository.js";

import { QUEUED_DISPLAY_PREFIX as PREFIX, queuedDisplaySessionPrefix as sessionPrefix } from "../repositories/workstreamHistoryRevision.js";

// Display-only submitted prompts live in settings and are never claimable queue work.
const keyFor = (correlationKey: string) => `${PREFIX}${correlationKey}`;

const REPLY_BINDING_PREFIX = "outward-queue-reply:";
export const queueReplyTargetKey = (correlationKey: string) => REPLY_BINDING_PREFIX + correlationKey;

/** Called only inside a genuinely fresh queue/Run acceptance transaction. */
export function bindOutwardReplyRequest(db: BridgeDb, key: string, reply: OutwardReplyReference | undefined): void {
  const binding = queueReplyTargetKey(key);
  if (reply) db.setSetting(binding, reply.id);
  else if (db.getSetting(binding) !== null) db.raw.prepare("DELETE FROM settings WHERE key = ?").run(binding);
}

/** A receipt, Run link or correlated pending row can still prove acceptance.
 * Retire metadata only after all three existing replay authorities are absent. */
export function pruneOutwardReplyBindings(db: BridgeDb): void {
  const start = REPLY_BINDING_PREFIX.length + 1;
  db.raw.prepare(`DELETE FROM settings WHERE key >= ? AND key < ?
    AND NOT EXISTS (SELECT 1 FROM settings AS evidence
      WHERE evidence.key IN ('outward-queue-receipt:' || substr(settings.key, ?),
        'outward-queue-run:' || substr(settings.key, ?))
        AND evidence.value IS NOT NULL AND evidence.value <> '')
    AND NOT EXISTS (SELECT 1 FROM pending_messages
      WHERE surface = 'acp:outward' AND scheduled_occurrence_key = substr(settings.key, ?))`)
    .run(REPLY_BINDING_PREFIX, REPLY_BINDING_PREFIX + "\uffff", start, start, start);
}

type DisplayRecord = {
  text: string;
  createdAt: string;
  state: "pending" | "cancelled" | "failed";
  attachments: number;
  attachmentMetadata?: OutwardAttachmentMetadata[];
  mcpOrigin?: string;
  replyTo?: OutwardReplyReference;
};

function promptOrigin(kind: "mcp" | "routine", title: string | null): CollaborationPromptOrigin {
  return { kind, title: title || null };
}

/** Display evidence follows the existing queue snapshot, not a second admission record. */
export function readQueuedPromptMetadata(db: BridgeDb, correlationKey: string): { mcpOrigin?: string; attachments?: OutwardAttachmentMetadata[]; replyTo?: OutwardReplyReference } {
  const raw = db.getSetting(keyFor(correlationKey));
  if (raw === null) return {};
  try {
    const record = JSON.parse(raw) as DisplayRecord;
    return { mcpOrigin: typeof record?.mcpOrigin === "string" ? record.mcpOrigin : undefined,
      attachments: projectOutwardAttachmentMetadata(record?.attachmentMetadata), replyTo: readReplyReference(record?.replyTo) };
  } catch { return {}; }
}

/** Called within the existing accepted-turn or injected-turn transaction. */
export function recordOutwardPromptOrigin(db: BridgeDb, turnId: number, kind: "mcp" | "routine", title: string | null | undefined): void {
  if (title !== undefined) db.setSetting(OUTWARD_USER_TURN_COLLABORATION_PREFIX + turnId, JSON.stringify(promptOrigin(kind, title)));
}

/** Same transaction as accepted or injected conversation turn, not a new queue owner. */
export function recordOutwardReply(db: BridgeDb, turnId: number, replyTo: OutwardReplyReference | undefined): void {
  if (replyTo) db.setSetting(OUTWARD_USER_TURN_REPLY_PREFIX + turnId, JSON.stringify(replyTo));
}

export function rememberQueuedDisplay(
  db: BridgeDb, sessionId: string, requestId: string, text: string, attachments: number, mcpOrigin?: string, attachmentMetadata?: OutwardAttachmentMetadata[], replyTo?: OutwardReplyReference,
): void {
  const key = keyFor(`acp-request:${sessionId}:${requestId}`);
  // Called inside the same immediate transaction as queue admission.
  if (db.getSetting(key) !== null) return;
  db.setSetting(key, JSON.stringify({
    text: projectReplyText(text, replyTo), createdAt: new Date().toISOString(), state: "pending", attachments, mcpOrigin,
    attachmentMetadata: projectOutwardAttachmentMetadata(attachmentMetadata), replyTo,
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
  attachments?: OutwardAttachmentMetadata[];
  replyTo?: OutwardReplyReference;
}> {
  const prefix = sessionPrefix(sessionId);
  const rows = db.raw.prepare(
    "SELECT key, value FROM settings WHERE key >= ? AND key < ?",
  ).all(prefix, `${prefix}\uffff`) as Array<{ key: string; value: string }>;
  const queued = rows.map(({ key, value }) => {
    const record = JSON.parse(value) as DisplayRecord;
    const attachments = projectOutwardAttachmentMetadata(record.attachmentMetadata);
    const replyTo = readReplyReference(record.replyTo);
    return {
      id: `user-${key.slice(prefix.length)}`,
      role: "user" as const,
      text: record.text || (record.attachments ? "Attachment (no longer available after cancellation)" : ""),
      createdAt: record.createdAt,
      state: record.state,
      admitted: true as const,
      ...(typeof record.mcpOrigin === "string" ? { collaborationOrigin: promptOrigin("mcp", record.mcpOrigin) } : {}),
      ...(attachments ? { attachments } : {}),
      ...(replyTo ? { replyTo } : {}),
    };
  });
  // Shared-role database fixtures and installations have no outward sessions.
  const session = db.raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'outward_acp_sessions'").get()
    ? new OutwardAcpSessionRepository(db.raw).get(sessionId) : null;
  return [...queued, ...(session ? listCollaborationMessages(db, session) : [])]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}
