import type { DeskStreamEvent, FallbackProvider, ProviderFallbackReason } from "./types";

export const FALLBACK_NOTICE_DURATION_MS = 3000;

const providerName: Record<FallbackProvider, string> = {
  codex: "Codex", claude: "Claude", grok: "Grok",
  antigravity: "Antigravity", cursor: "Cursor", opencode: "OpenRouter",
};
const failureDescription: Record<ProviderFallbackReason, string> = {
  capacity: "at capacity",
  auth_required: "needs sign-in",
  provider_stall: "not responding",
  provider_unavailable: "unavailable",
  provider_transport_failure: "connection failed",
};

/** Bridge supplies only allowlisted provider IDs and classified reasons; never raw errors. */
export function providerFallbackNotice(event: Extract<DeskStreamEvent, { type: "provider_fallback" }>): string {
  return `${providerName[event.fromProvider]} ${failureDescription[event.reason]}. Switching to ${providerName[event.toProvider]}…`;
}
