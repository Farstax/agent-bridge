import { useEffect, type RefObject } from "react";

/** Adds one history entry while `open`; Back (or closing via history.back) calls `onBack`. */
export function useBackEntry(open: boolean, flag: string, entry: RefObject<boolean>, pendingBack: RefObject<boolean>, onBack: () => void) {
  useEffect(() => {
    if (!open) return;
    let onPop: (() => void) | null = null;
    const push = () => {
      history.pushState({ ...(history.state || {}), [flag]: true }, "", location.href);
      entry.current = true;
      // A Back that lands on an outer entry carrying the same flag leaves this layer open.
      onPop = () => { if (history.state?.[flag]) return; entry.current = false; onBack(); };
      window.addEventListener("popstate", onPop);
    };
    if (pendingBack.current) window.addEventListener("popstate", push, { once: true }); else push();
    return () => { window.removeEventListener("popstate", push); if (onPop) window.removeEventListener("popstate", onPop); };
  }, [open]);
}
