import type { BridgeDb, ExecutionLaneHandle } from "./db.js";

export const AUGMENT_FALLBACK_SETTING_PREFIX = "augment-fallback:v1:";

interface QueuedAugment { id: number; attachments: readonly string[] }

/** Persist one queued augment as the active objective's bounded continuation. */
export function persistAugmentFallback(
  db: BridgeDb,
  lane: ExecutionLaneHandle,
  activePrompt: string,
  queued: QueuedAugment,
  attachments: readonly string[] = [...queued.attachments],
): boolean {
  return db.attachAugmentContext(lane, queued.id, activePrompt, attachments);
}
