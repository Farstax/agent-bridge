import { useEffect, useState } from "react";
import type { ProviderContext } from "./types";

const STALE_AFTER_MS = 30 * 60_000;

export function RotateSessionButton({ context, unavailableReason, onClick }: {
  context?: ProviderContext | null;
  unavailableReason?: string;
  onClick: () => void;
}) {
  const [, setClock] = useState(0);
  const observedAt = context?.observedAt;
  useEffect(() => {
    if (!observedAt) return;
    const delay = observedAt + STALE_AFTER_MS + 1 - Date.now();
    if (delay <= 0) return;
    const timer = window.setTimeout(() => setClock(Date.now()), Math.min(delay, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [observedAt]);

  const fresh = context && Number.isFinite(context.observedAt) && Date.now() - context.observedAt <= STALE_AFTER_MS;
  const tone = fresh ? context.used >= 150_000 ? "red" : context.used >= 100_000 ? "amber" : "green" : undefined;
  const status = tone === "red" ? "Long session" : tone === "amber" ? "Context growing" : tone === "green" ? "Low context usage"
    : context ? "Context reading out of date" : "Context not yet measured";
  return <button type="button" className="rotate-button" data-context-tone={tone} disabled={Boolean(unavailableReason)}
    aria-label="Rotate session" aria-description={status} title={unavailableReason || `Rotate session · ${status}`} onClick={onClick}>
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M3 8V3h5" /><path d="M3.5 8a9 9 0 1 1-1 7" />
    </svg>
  </button>;
}
