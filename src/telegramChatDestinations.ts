import type { BridgeDb } from "./db.js";
import { isAuthorizedInteractiveUpdate, resolveUpdateChatKey } from "./interactiveBot.js";
import { listRunContinuations } from "./repositories/runContinuationRecord.js";
import { listScheduledRoutines } from "./scheduledRoutines.js";
import type { TelegramUpdate } from "./types.js";

/**
 * A Telegram address may change; the Bridge conversation, Run and queue keys
 * must not. Use a paired, surface-local settings entry rather than moving rows
 * across live Core owners. Only a definite Bot API migration can write it.
 */
export class TelegramChatDestinations {
  constructor(private readonly db: BridgeDb, private readonly surface: string) {}

  private key(direction: "from" | "to", id: number): string {
    return `$telegram-chat-migration:${JSON.stringify([this.surface, direction, id])}`;
  }

  resolve(chatId: number): number {
    const current = Number(this.db.getSetting(this.key("to", chatId)));
    return current < 0 && Number.isSafeInteger(current) &&
      this.db.getSetting(this.key("from", current)) === String(chatId) ? current : chatId;
  }

  /** undefined denotes an unauthorized actor; null is authorized without a chat. */
  inboundChatKey(update: TelegramUpdate, allowedUserIds: ReadonlySet<string>): string | null | undefined {
    if (!isAuthorizedInteractiveUpdate(update, allowedUserIds)) return undefined;
    const message = update.message ?? update.callback_query?.message;
    const direct = resolveUpdateChatKey(update);
    if (message?.chat.type !== "supergroup" || message.message_thread_id != null) return direct;
    const oldId = Number(this.db.getSetting(this.key("from", message.chat.id)));
    return oldId < 0 && Number.isSafeInteger(oldId) && this.resolve(oldId) === message.chat.id ? String(oldId) : direct;
  }

  record(oldId: number, newId: number): boolean {
    if (!Number.isSafeInteger(oldId) || !Number.isSafeInteger(newId) || oldId >= 0 || newId >= 0 || oldId === newId) {
      return false;
    }
    return this.db.runInTransaction(() => {
      if (this.resolve(oldId) === newId) return true; // concurrent rejection of the same migration
      if ([oldId, newId].some((id) => this.db.getSetting(this.key("from", id)) !== null ||
          this.db.getSetting(this.key("to", id)) !== null)) return false;
      const key = String(newId);
      // Never link a destination already owned by another conversation, even
      // if its only evidence is queued, awaiting dispatch, or retained history.
      const status = this.db.getConvStatus(key, this.surface);
      if (status.turnCount || status.pendingCount || status.latestSummaryAt) return false;
      const collision = this.db.raw.prepare(`
        SELECT 1 FROM bridge_state WHERE surface_identity = @surface AND chat_id = @key
        UNION ALL SELECT 1 FROM bridge_runs WHERE surface_identity = @surface AND chat_id = @key
        UNION ALL SELECT 1 FROM execution_locks WHERE surface = @surface AND chat_key = @key
        UNION ALL SELECT 1 FROM acp_session_bindings WHERE surface_identity = @surface AND conversation_id = @key
        UNION ALL SELECT 1 FROM event_receipts
          WHERE source = 'telegram' AND status IN ('received', 'dispatching')
            AND (json_extract(payload_json, '$.message.chat.id') = @newId OR
                 json_extract(payload_json, '$.callback_query.message.chat.id') = @newId)
        LIMIT 1
      `).get({ surface: this.surface, key, newId });
      if (collision || listScheduledRoutines(this.db, this.surface, key).length > 0 ||
          listRunContinuations(this.db, this.surface).some((continuation) => continuation.chatKey === key)) return false;
      this.db.setSetting(this.key("from", newId), String(oldId));
      this.db.setSetting(this.key("to", oldId), String(newId));
      return true;
    });
  }
}
