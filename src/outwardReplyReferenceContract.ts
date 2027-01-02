/** Shared wire shape and validation only; safe to import in a browser. */
export const REPLY_EXCERPT_MAX_CHARS = 1000;
const ID_PATTERN = /^(\d{1,16})\.(\d{1,16})\.([a-f0-9]{64})$/;

export interface OutwardReplyReference {
  id: string;
  excerpt: string;
  truncated: boolean;
}

export function parseReplyTarget(id: unknown): { firstId: number; lastId: number } | null {
  if (typeof id !== "string") return null;
  const match = ID_PATTERN.exec(id);
  if (!match) return null;
  const firstId = Number(match[1]), lastId = Number(match[2]);
  return Number.isSafeInteger(firstId) && Number.isSafeInteger(lastId) && firstId > 0 && lastId >= firstId
    ? { firstId, lastId } : null;
}

export function readReplyReference(value: unknown): OutwardReplyReference | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { id, excerpt, truncated } = value as OutwardReplyReference;
  if (!parseReplyTarget(id) || typeof excerpt !== "string" || !excerpt.trim() ||
      excerpt.length > REPLY_EXCERPT_MAX_CHARS || typeof truncated !== "boolean") return undefined;
  return { id, excerpt, truncated };
}
