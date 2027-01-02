import { parseReplyTarget, readReplyReference as readDeskReplyReference, type OutwardReplyReference as DeskReplyReference } from "../../src/outwardReplyReferenceContract.ts";
const isDeskReplyTargetId = (value: unknown): value is string => typeof value === "string" && parseReplyTarget(value) !== null;
import type { DeskMessage } from "./types";

export type StoredReplyOperation = { fingerprint: string; id: string; text: string; replyTarget: DeskReplyReference; fileCount: number };
export type ReplyDraftRecord = { target?: DeskReplyReference; operation?: StoredReplyOperation };

const placeholder = (id: string): DeskReplyReference => ({ id, excerpt: "", truncated: false });

/** Draft text is already device-local; assistant conversation content is not.
 * Persist only the opaque target, never the quote's text or display snapshot. */
export function encodeReplyDraft(record: ReplyDraftRecord): string {
  const op = record.operation;
  return JSON.stringify({
    ...(record.target ? { targetId: record.target.id } : {}),
    ...(op ? { operation: { id: op.id, fingerprint: op.fingerprint, text: op.text,
      replyTargetId: op.replyTarget.id, fileCount: op.fileCount } } : {}),
  });
}

export function decodeReplyDraft(raw: string): ReplyDraftRecord {
  try {
    const saved = JSON.parse(raw) as { targetId?: unknown; operation?: { id?: unknown; fingerprint?: unknown; text?: unknown; replyTargetId?: unknown; fileCount?: unknown } };
    const target = isDeskReplyTargetId(saved.targetId) ? placeholder(saved.targetId) : undefined;
    const op = saved.operation;
    const operation = op && isDeskReplyTargetId(op.replyTargetId) && typeof op.id === "string" && /^[a-zA-Z0-9_-]{16,128}$/.test(op.id)
      && typeof op.fingerprint === "string" && typeof op.text === "string"
      && typeof op.fileCount === "number" && Number.isSafeInteger(op.fileCount) && op.fileCount >= 0 && op.fileCount <= 16
      ? { id: op.id, fingerprint: op.fingerprint, text: op.text, replyTarget: placeholder(op.replyTargetId), fileCount: op.fileCount } : undefined;
    return { target, operation };
  } catch { return {}; }
}

/** Only the already-authorised page for this Workstream can hydrate its draft.
 * Absence from the current page is not absence of the target. */
export function hydrateReplyDraft(record: ReplyDraftRecord, messages: DeskMessage[]): ReplyDraftRecord {
  const hydrate = (reference?: DeskReplyReference) => {
    if (!reference || reference.excerpt) return reference;
    const message = messages.find(item => item.role === "assistant" && item.state === "complete" && !item.displayOnly && item.replyTarget?.id === reference.id);
    return readDeskReplyReference(message?.replyTarget) ?? reference;
  };
  const target = hydrate(record.target);
  const prior = record.operation?.replyTarget;
  const resolved = hydrate(prior);
  const operation = record.operation && resolved && resolved !== prior ? { ...record.operation, replyTarget: resolved } : record.operation;
  return target === record.target && operation === record.operation ? record : { target, operation };
}
