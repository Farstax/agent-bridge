import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import { createLogicalPreviewTextStream } from "../acp/logicalMessages.js";
import type { AcpAnswerPreview } from "./acpRuntime.js";
import { createStreamingSecretRedactor } from "./streamingSecretRedactor.js";

/** One transient, per-attempt Working line. Policies select the sole safe input field;
 * the existing preview owner supplies only live root updates and clears on answer/finish. */
export function createToolActivityProjector(
  field: "description" | "toolSummary",
  secrets: readonly string[],
  onCommentary?: (text: string | null, messageKey?: string) => void,
) {
  let lastActivity: string | undefined;
  let activityAt = -Infinity;
  let finished = false;
  return {
    observe(update: SessionUpdate): void {
      if (finished || !onCommentary
        || (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")
        || (update.status !== "pending" && update.status !== "in_progress")) return;
      // Titles can contain the raw command. Never read titles, commands or any
      // other arguments. Missing/unsafe summaries simply produce no line.
      const raw = update.rawInput;
      const summary = raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)[field] : undefined;
      if (typeof summary !== "string" || summary.length > 280
        || /[\u0000-\u001f\u007f-\u009f\u2028\u2029/\\]/.test(summary)) return;
      const redactor = createStreamingSecretRedactor(secrets);
      const safe = (redactor.push(summary) + redactor.flush()).trim();
      const now = Date.now();
      if (!safe || safe.length > 280 || safe === lastActivity || now - activityAt < 1000) return;
      lastActivity = safe;
      activityAt = now;
      onCommentary(safe, "1");
    },
    finish(): void {
      finished = true;
      if (lastActivity === undefined) return;
      lastActivity = undefined;
      onCommentary?.(null);
    },
  };
}

export function createStandardAnswerPreview(
  onAnswerDelta: (text: string) => void,
  secrets: readonly string[],
  activity?: ReturnType<typeof createToolActivityProjector>,
): AcpAnswerPreview {
  const redactor = createStreamingSecretRedactor(secrets);
  const nextText = createLogicalPreviewTextStream();
  return {
    observe(event): void {
      if (event.presentationSuppressed) return;
      if (event.kind !== "session_update" || event.channel !== "live" || !event.notification) return;
      if (event.acpSessionId && event.notification.sessionId !== event.acpSessionId) return;
      activity?.observe(event.notification.update);
      const text = nextText(event.notification.update);
      if (!text) return;
      activity?.finish();
      const safe = redactor.push(text);
      if (safe) onAnswerDelta(safe);
    },
    finish(stopReason): void {
      activity?.finish();
      if (stopReason === "cancelled") return;
      const safe = redactor.flush();
      if (safe) onAnswerDelta(safe);
    },
  };
}
