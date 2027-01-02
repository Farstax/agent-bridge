/** Device-local presentation preference for the conversation only: no backend, Bridge or agent ownership. */
export const DESK_TEXT_SIZE_KEY = "desk-text-size";

export const DESK_TEXT_SIZES = [
  { id: "small", label: "Small", scale: 0.9 },
  { id: "default", label: "Default", scale: 1 },
  { id: "large", label: "Large", scale: 1.15 },
  { id: "larger", label: "Larger", scale: 1.3 },
  { id: "largest", label: "Largest", scale: 1.5 },
] as const;

export type DeskTextSize = (typeof DESK_TEXT_SIZES)[number]["id"];

const isTextSize = (value: unknown): value is DeskTextSize => DESK_TEXT_SIZES.some((size) => size.id === value);

export function textSizeScale(id: DeskTextSize): number {
  return DESK_TEXT_SIZES.find((size) => size.id === id)?.scale ?? 1;
}

export function readDeskTextSize(): DeskTextSize {
  try {
    const stored = window.localStorage.getItem(DESK_TEXT_SIZE_KEY);
    return isTextSize(stored) ? stored : "default";
  } catch { return "default"; }
}

export function saveDeskTextSize(id: DeskTextSize): void {
  try { window.localStorage.setItem(DESK_TEXT_SIZE_KEY, id); }
  catch { /* Storage may be unavailable; keep the in-memory preference. */ }
}
