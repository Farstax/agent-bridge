import type { Provider } from "./types";

/**
 * The only price information Desk can know without a catalogue: OpenRouter's own
 * naming convention for free models. Anything else is left unlabelled, never "free".
 */
export function modelTierBadge(provider: Provider | undefined, token: string, label = ""): "Free" | null {
  if (/\bfree\b/i.test(label)) return null; // the advertised label already says so
  if (provider !== "opencode") return null;
  const id = token.trim().toLowerCase();
  return id.endsWith(":free") || id === "openrouter/free" || id.endsWith("/openrouter/free") ? "Free" : null;
}
