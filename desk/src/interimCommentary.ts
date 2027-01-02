import type { DeskStreamEvent } from "./types";

/** Device-local presentation preference: no backend, Bridge or agent-execution ownership. */
export const DESK_INTERIM_MESSAGES_KEY = "desk-interim-messages";
/** A small recent selection, never a second transcript. */
export const INTERIM_VISIBLE = 2;

export interface InterimItem { key: string; text: string }
export interface InterimState { workstreamId: string; items: InterimItem[] }

export function readDeskInterimMessages(): boolean {
  try { return window.localStorage.getItem(DESK_INTERIM_MESSAGES_KEY) !== "off"; }
  catch { return true; }
}

export function saveDeskInterimMessages(enabled: boolean): void {
  try { window.localStorage.setItem(DESK_INTERIM_MESSAGES_KEY, enabled ? "on" : "off"); }
  catch { /* Storage may be unavailable; keep the in-memory preference. */ }
}

/** Live-only transitions for one active Run; commentary never enters the transcript. */
export function nextInterim(
  state: InterimState | null,
  workstreamId: string,
  event: Extract<DeskStreamEvent, { type: "commentary" | "commentary_clear" }>,
): InterimState | null {
  if (event.type === "commentary_clear") return null;
  const previous = state?.workstreamId === workstreamId ? state.items : [];
  const items = [...previous.filter((item) => item.key !== event.key), { key: event.key, text: event.text }];
  return { workstreamId, items: items.slice(-INTERIM_VISIBLE) };
}
