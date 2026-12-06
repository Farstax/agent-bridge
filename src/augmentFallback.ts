import type { BridgeDb, ExecutionLaneHandle } from "./db.js";
import { prependProviderFallbackContinuation } from "./promptWrapping.js";

interface QueuedAugment { id: number; prompt: string; attachments: readonly string[] }

/** Persist one queued augment as the active objective's bounded continuation. */
export function persistAugmentFallback(
  db: BridgeDb,
  lane: ExecutionLaneHandle,
  activePrompt: string,
  queued: QueuedAugment,
  attachments: readonly string[] = [...queued.attachments],
): boolean {
  const prompt = prependProviderFallbackContinuation(`${activePrompt}\n\n${queued.prompt}`);
  return db.prependQueuedMsg(lane, queued.id, prompt, attachments);
}
