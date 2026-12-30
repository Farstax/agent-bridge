import { rolloutAllowsNativeDispatch, isRolloutAdmissionRefusal } from "./rolloutAdmissionGate.js";
/**
 * A polled Telegram update becomes durable before its getUpdates offset
 * advances. Reuse existing event receipts and the existing poll checkpoint;
 * the unique idempotency key remains after settled payload retention.
 */
import type { BridgeDb, EventReceipt } from "./db.js";
import type { BotKind, TelegramUpdate } from "./types.js";
import { EVENT_RECEIPT_CORRELATION_PREFIX, eventReceiptIds } from "./interactiveIngress.js";

export const INTERACTIVE_POLL_RECEIPT_SOURCE = "telegram";
export const TELEGRAM_RESTART_NOTICE = "Agent Bridge restarted while handling this message and could not confirm it finished. It was not re-run. Send it again if you still need it.";

export function admitInteractivePolledUpdate(
  db: BridgeDb,
  pollKind: BotKind,
  update: TelegramUpdate,
): { receipt: EventReceipt; created: boolean } {
  if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) {
    throw new Error("telegram_poll_update_id_invalid");
  }
  return db.runInTransaction(() => {
    const receivedAt = new Date().toISOString();
    const messageDate = update.message && "date" in update.message ? update.message.date : undefined;
    const identity = `telegram:interactive:${update.update_id}`;
    const admitted = db.admitEventReceipt({
      event_id: identity,
      source: INTERACTIVE_POLL_RECEIPT_SOURCE,
      event_kind: update.message ? "message" : update.callback_query ? "callback_query" : "update",
      idempotency_key: identity,
      received_at: receivedAt,
      occurred_at: typeof messageDate === "number" && Number.isSafeInteger(messageDate) && messageDate > 0
        ? new Date(messageDate * 1000).toISOString() : receivedAt,
      payload_json: JSON.stringify(update),
      authority_scope: "telegram:interactive",
    });
    // Both changes commit or roll back together; a retry can never advance
    // the polling offset without a reconstructible, once-claimable receipt.
    if (update.update_id > db.getLastUpdateId(pollKind)) {
      db.setLastUpdateId(pollKind, update.update_id);
    }
    return admitted;
  });
}

/** A claimed but uncorrelated receipt is unsafe to blindly replay after a crash. */
export async function dispatchInteractivePollReceipt(
  db: BridgeDb,
  receipt: Pick<EventReceipt, "id" | "payload_json">,
  processUpdate: (update: TelegramUpdate, onDeferred: (operation: Promise<unknown>) => void, receiptId: number) => Promise<void>,
): Promise<void> {
  try { if (!db.claimEventReceiptDispatch(receipt.id)) return; }
  catch (error) { if (isRolloutAdmissionRefusal(error)) return; throw error; }
  let handedOff = false;
  const finish = (status: "completed" | "failed" | "cancelled", errorClass?: string) => {
    db.finishEventReceipt(receipt.id, {
      status,
      ...(errorClass ? { error_class: errorClass } : {}),
    });
  };
  try {
    const update = JSON.parse(receipt.payload_json) as TelegramUpdate;
    await processUpdate(update, (operation) => {
      handedOff = true;
      void operation.then(
        (outcome) => {
          // Queue/Run ownership settles accepted work. A resolved dispatch is
          // not proof of successful execution or of an empty durable queue.
          if (outcome === "queued" || outcome === "deferred") return;
          if (outcome === "failed") finish("failed", "telegram_dispatch_failed");
          else if (outcome === "fenced") finish("cancelled", "telegram_dispatch_fenced");
          else finish("completed");
        },
        (error) => {
          console.error("[interactive] deferred Telegram dispatch failed", error);
          finish("failed", "telegram_dispatch_failed");
        },
      );
    }, receipt.id);
    if (!handedOff) finish("completed");
  } catch (error) {
    console.error("[interactive] Telegram receipt processing failed", error);
    if (!handedOff) finish("failed", "telegram_processing_failed");
  }
}


/** The existing poll loop owns received receipt recovery, at startup and
 * after an aborted maintenance drain. A claimed/linked receipt is never
 * replayed; a known-unadmitted receipt becomes received only after its
 * original local dispatch is fully joined. */
export async function recoverReceivedInteractivePollReceipts(
  db: BridgeDb,
  processUpdate: Parameters<typeof dispatchInteractivePollReceipt>[2],
): Promise<void> {
  if (!rolloutAllowsNativeDispatch(db.raw)) return;
  for (const receipt of db.listEventReceipts(INTERACTIVE_POLL_RECEIPT_SOURCE, ["received"])) {
    if (!rolloutAllowsNativeDispatch(db.raw)) return;
    await dispatchInteractivePollReceipt(db, receipt, processUpdate);
  }
}

/**
 * Startup only, before this process dispatches anything: a claimed receipt with
 * no Run and no queued row lost its owner mid hand-off. It may have had effects,
 * so it is never re-run; the sender is told. Linked or queued work is left to
 * its own Run and queue owners.
 */
export async function reportLostInteractivePollReceipts(
  db: BridgeDb,
  notify: (chatId: number, threadId: number | undefined, text: string) => Promise<unknown>,
  nowMs = Date.now(),
): Promise<void> {
  const queued = new Set((db.raw.prepare("SELECT scheduled_occurrence_key AS key FROM pending_messages WHERE scheduled_occurrence_key LIKE ?")
    .all(`${EVENT_RECEIPT_CORRELATION_PREFIX}%`) as Array<{ key: string }>).flatMap((row) => eventReceiptIds(row.key)));
  for (const receipt of db.listEventReceipts(INTERACTIVE_POLL_RECEIPT_SOURCE, ["dispatching"])) {
    if (receipt.run_id || queued.has(receipt.id)) continue;
    let message: TelegramUpdate["message"];
    try {
      const update = JSON.parse(receipt.payload_json) as TelegramUpdate;
      message = update.message ?? update.callback_query?.message;
    } catch { /* An unreadable update names nobody to tell. */ }
    // Leftovers older than a week are settled quietly.
    if (message?.chat?.id !== undefined && nowMs - Date.parse(receipt.received_at) <= 7 * 24 * 60 * 60_000) {
      try {
        await notify(message.chat.id, message.message_thread_id, TELEGRAM_RESTART_NOTICE);
      } catch (error) {
        // Still unsettled, so the next start tells them. Never lost silently.
        console.error("[interactive] restart notice failed", error);
        continue;
      }
    }
    // Settled only once told: a crash here can repeat the notice, not drop it.
    db.finishEventReceipt(receipt.id, { status: "ambiguous", error_class: "restart_interrupted" });
  }
}
