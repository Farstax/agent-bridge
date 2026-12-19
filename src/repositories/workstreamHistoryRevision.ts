import { createHash } from "node:crypto";
import { EventReceiptRepository } from "./eventReceiptRepository.js";
import type { BridgeDb } from "../db.js";

export const QUEUED_DISPLAY_PREFIX = "outward-queued-display:";
export const queuedDisplaySessionPrefix = (sessionId: string) => `${QUEUED_DISPLAY_PREFIX}acp-request:${sessionId}:`;

/** Status polls need only display row identities and states, never report bodies. */
export function queuedHistoryRevisions(db: BridgeDb, sessions: readonly { sessionId: string; conversationId: string; cwd: string }[]): string[] {
  const receipts = new EventReceiptRepository(db.raw).collaborationMessageRevisions(sessions);
  const queued = db.raw.prepare("SELECT key, json_extract(value, '$.state') AS state FROM settings WHERE key >= ? AND key < ? ORDER BY key");
  return sessions.map((session, index) => {
    const prefix = queuedDisplaySessionPrefix(session.sessionId);
    return createHash("sha256").update(JSON.stringify([queued.all(prefix, `${prefix}\uffff`), receipts[index]])).digest("hex");
  });
}
