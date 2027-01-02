/** Device-local optional feedback: no backend or Bridge ownership. */
export const DESK_HAPTICS_KEY = "desk-haptics";

export function readDeskHaptics(): boolean {
  try { return window.localStorage.getItem(DESK_HAPTICS_KEY) !== "off"; }
  catch { return true; }
}

export function saveDeskHaptics(enabled: boolean): void {
  try { window.localStorage.setItem(DESK_HAPTICS_KEY, enabled ? "on" : "off"); }
  catch { /* Storage may be unavailable; keep the in-memory preference. */ }
}

type HapticKind = "enable" | "send" | "stream" | "complete" | "error";
const patterns: Record<HapticKind, number | number[]> = {
  enable: [50, 60, 80],
  send: 12,
  stream: 9,
  complete: [24, 50, 36],
  error: [32, 60, 32],
};

/** A short tap for incoming live text, at most once per 950 ms, for the whole reply. */
export function createDeskHapticEmitter() {
  let lastStreamAt = -Infinity;

  return (kind: HapticKind, enabled: boolean): void => {
    if (!enabled || typeof document === "undefined" || document.visibilityState !== "visible"
      || typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;

    const now = Date.now();
    if (kind === "send") lastStreamAt = -Infinity;
    if (kind === "stream" && now - lastStreamAt < 950) return;

    try {
      navigator.vibrate(patterns[kind]);
      if (kind === "stream") lastStreamAt = now;
    } catch { /* A blocked device should never fail a chat. */ }
  };
}

export function cancelDeskHaptic(): void {
  try { if (typeof navigator !== "undefined") navigator.vibrate?.(0); }
  catch { /* No supported haptic hardware. */ }
}
