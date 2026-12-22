import { isTelegramMigrationRejection } from "./telegram.js";
import { toTelegramEntitiesText } from "./render.js";
import { toUserMessage, CliTimeoutError } from "./cli.js";
import { surfaceCapabilities, type MessagingPlatform } from "./platform.js";
import type { CliResult } from "./types.js";
import { runActivityText, type ProgressReporter, type RunActivity } from "./runActivity.js";
import { type as eventType } from "./events/types.js";
import type { BridgeEvent } from "./events/types.js";
import { reduce as reduceEvents } from "./events/reducer.js";
import { runViewToTelegramText } from "./events/telegramAdapter.js";
import { buildMessageDeliveryFailureDiagnostic } from "./messageDeliveryFailureDiagnostic.js";
import {
  documentFallbackEnabled,
  routeNativeLayout,
} from "./nativeLayout.js";
import { isTelegramRichHtmlWithinLimits, markdownTableToRichHtml, markdownToTelegramHtmlChunks } from "./markdownIR.js";

const MAX_TELEGRAM_TEXT = 4096;
const ANSWER_PREVIEW_EDIT_INTERVAL_MS = 700;
const ANSWER_PREVIEW_ABORT_POLL_MS = 50;
const RUN_ACTIVITY_EDIT_INTERVAL_MS = 700;

const DEFAULT_FINAL_DELIVERY_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000];

/**
 * True only when the surface definitely refused the send (HTTP 4xx) and no part
 * of a multi-message answer was delivered. Timeouts, dropped connections and
 * 5xx responses may have been applied remotely and are never blindly resent.
 */
function deliveryRejectionStatus(error: unknown): number | null {
  const candidate = error as { status?: unknown; finalChunksDelivered?: unknown; message?: unknown } | null;
  if (typeof candidate?.finalChunksDelivered === "number" && candidate.finalChunksDelivered > 0) return null;
  const status = typeof candidate?.status === "number"
    ? candidate.status
    : Number(/HTTP (\d{3})/.exec(String(candidate?.message ?? ""))?.[1]);
  return Number.isInteger(status) && status >= 400 && status < 500 ? status : null;
}

function isDefiniteDeliveryRejection(error: unknown): boolean {
  return deliveryRejectionStatus(error) !== null;
}

/** Only rate limiting and request timeouts can succeed unchanged on a later attempt. */
function isRetryableDeliveryRejection(error: unknown): boolean {
  const status = deliveryRejectionStatus(error);
  return status === 429 || status === 408;
}

export class PreviewCleanupError extends Error {
  readonly cause: unknown;

  constructor(cause: unknown) {
    super("failed to remove an abandoned answer preview");
    this.name = "PreviewCleanupError";
    this.cause = cause;
  }
}

function truncate(text: string): string {
  return text.length > MAX_TELEGRAM_TEXT ? text.slice(-MAX_TELEGRAM_TEXT) : text;
}

function extractStatusProgress(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^STATUS:\s+\S/i.test(line))
    .map((line) => line.replace(/^STATUS:\s*/i, ""))
    .join("\n")
    .trim();
}

function isTelegramMessageNotModified(error: unknown): boolean {
  const message = String((error as any)?.message ?? error);
  return message.includes("message is not modified");
}

export async function sendTelegramMessage({
  client,
  kind,
  chatId,
  body,
}: {
  client: MessagingPlatform;
  kind: string;
  chatId: number | string;
  body: any;
}): Promise<number | null> {
  const text = String(body.text || "");
  const { text: _ignored, ...rest } = body;
  const route = routeNativeLayout(text, {
    documentEnabled: documentFallbackEnabled(),
  });

  if (route.kind === "document" && typeof client.sendDocumentBuffer === "function") {
    await client.sendDocumentBuffer({
      chat_id: chatId,
      ...rest,
      bytes: Buffer.from(text, "utf8"),
      filename: "response.md",
      mime_type: "text/markdown",
      caption: `Full response attached as response.md (${route.reason})`,
    });
    return null;
  }

  // Tables route through sendRichMessage (Telegram Bot API 10.1+) which accepts <table> HTML.
  // Falls back to card-style entity messages when sendRichMessage isn't available.
  if (route.kind === "html" && typeof client.sendRichMessage === "function") {
    const richHtml = markdownTableToRichHtml(text);
    // Rich messages have independent text, block, and nesting limits. Check
    // before a remote send so a definite oversize condition takes the existing
    // structure-aware HTML path without risking a duplicate fallback delivery.
    if (isTelegramRichHtmlWithinLimits(richHtml)) {
      try {
        await client.sendRichMessage({ chat_id: chatId, ...rest, rich_message: { html: richHtml } });
        return null;
      } catch (error) {
        // Only a definite HTTP rejection (unsupported/invalid rich message) may
        // fall through to card-style delivery; an ambiguous failure could have
        // been applied remotely and a second send would duplicate the answer.
        if (!isDefiniteDeliveryRejection(error) || isTelegramMigrationRejection(error)) throw error;
      }
    }
  }

  return sendEntityMessages({ client, chatId, body: { ...rest, text } });
}

export async function sendSurfaceMessage({ client, kind, chatId, body }: { client: MessagingPlatform; kind: string; chatId: number | string; body: any }): Promise<number | string | null> {
  const capabilities = surfaceCapabilities(client);
  if (capabilities.formatting === "telegram-html") {
    const numericChatId = typeof chatId === "number" ? chatId : Number(chatId);
    if (!Number.isSafeInteger(numericChatId)) throw new Error("Telegram delivery requires a numeric chat id");
    return sendTelegramMessage({ client, kind, chatId: numericChatId, body });
  }
  const response = await client.sendMessage({ chat_id: chatId, ...body });
  return response?.result?.message_id ?? response?.id ?? null;
}

async function sendEntityMessages({
  client,
  chatId,
  body,
}: {
  client: MessagingPlatform;
  chatId: number | string;
  body: any;
}): Promise<number | null> {
  const chunks = markdownToTelegramHtmlChunks(String(body.text || ""));
  const { text: _ignored, ...rest } = body;
  let firstMessageId: number | null = null;

  for (let i = 0; i < chunks.length; i += 1) {
    const chunkText = chunks[i];
    const chunkBody: any = {
      chat_id: chatId,
      ...rest,
      text: chunkText,
    };

    if (i > 0) delete chunkBody.reply_markup;
    chunkBody.text = chunkText;
    chunkBody.parse_mode = "HTML";
    let response: any;
    try {
      response = await client.sendMessage(chunkBody);
    } catch (error) {
      if (i > 0 && error && typeof error === "object") (error as { finalChunksDelivered?: number }).finalChunksDelivered = i;
      throw error;
    }
    if (i === 0 && typeof response?.result?.message_id === "number") firstMessageId = response.result.message_id;
  }
  return firstMessageId;
}

function validateParity({
  kind,
  chatId,
  runId,
  finalText,
  errorText,
  sessionId,
}: {
  kind: string;
  chatId: number | string;
  runId?: string;
  finalText?: string;
  errorText?: string;
  sessionId?: string | null;
}) {
  try {
    const valRunId = runId || `val-${Math.random().toString(36).substring(2)}`;
    const events: BridgeEvent[] = [
      eventType.runStarted({
        runId: valRunId,
        bot: kind as any,
        chatId: String(chatId),
        chatKey: String(chatId),
        command: "validation",
        cwd: process.cwd(),
        model: null,
      }),
    ];

    let expectedText = "";
    if (errorText) {
      expectedText = errorText;
      events.push(
        eventType.runFailed({
          runId: valRunId,
          bot: kind as any,
          chatId: String(chatId),
          chatKey: String(chatId),
          error: errorText.startsWith("❌ ") ? errorText.slice(2) : errorText,
          category: "cli",
        })
      );
    } else {
      expectedText = finalText || "";
      events.push(
        eventType.runCompleted({
          runId: valRunId,
          bot: kind as any,
          chatId: String(chatId),
          chatKey: String(chatId),
          text: expectedText,
          sessionId: sessionId || null,
        })
      );
    }

    const view = reduceEvents(events);
    const eventText = runViewToTelegramText(view);

    const cleanExpected = toTelegramEntitiesText(expectedText).text;
    const cleanEvent = eventText;

    if (cleanEvent !== cleanExpected) {
      console.warn(
        `[validation] Output mismatch for run ${valRunId}: legacy="${cleanExpected}" vs event="${cleanEvent}"`
      );
    }
  } catch (valErr) {
    console.warn(`[validation] Parity check failed to execute`, valErr);
  }
}

export async function sendMessageWithProgress({
  client,
  kind,
  chatId,
  execution,
  onProgress = () => {},
  body = {},
  showProgressNarration = false,
  allowAnswerPreview,
  isAborted,
  beforeFinalDelivery,
  afterFinalDelivery,
  propagateExecutionErrors = false,
  propagateExecutionError,
  propagateTimeoutErrors = false,
  runId,
  onEvent,
  finalDeliveryRetryDelaysMs = DEFAULT_FINAL_DELIVERY_RETRY_DELAYS_MS,
}: {
  client: MessagingPlatform;
  kind: string;
  chatId: number | string;
  execution: ((onProgress: ProgressReporter, onAnswerDelta: (text: string) => void, abandonAttempt: () => Promise<void>) => Promise<CliResult>) | Promise<CliResult>;
  onProgress?: ProgressReporter;
  body?: any;
  showProgressNarration?: boolean;
  /** Provider-neutral opt-in for safe provisional answer deltas. */
  allowAnswerPreview?: boolean;
  isAborted?: () => boolean;
  beforeFinalDelivery?: () => boolean;
  afterFinalDelivery?: () => void | Promise<void>;
  propagateExecutionErrors?: boolean;
  /** Selectively propagate provider execution failures while preserving ordinary error delivery. */
  propagateExecutionError?: (error: Error) => boolean;
  propagateTimeoutErrors?: boolean;
  runId?: string;
  onEvent?: (event: BridgeEvent) => void;
  /** Bounded pauses before re-sending an answer the surface definitely rejected. */
  finalDeliveryRetryDelaysMs?: readonly number[];
}): Promise<CliResult | null> {
  const { text: _ignored, ...rest } = body;
  const capabilities = surfaceCapabilities(client);

  const sendTyping = async () => {
    if (isAborted?.() || !capabilities.typing) return;
    try {
      await client.sendChatAction({ chat_id: chatId, ...rest, action: "typing" });
    } catch {
      /* ignore */
    }
  };

  await sendTyping();
  const typingInterval = setInterval(sendTyping, 4500);

  // For antigravity: raw reasoning/progress should keep Telegram's typing
  // indicator alive. Visible narration is opt-in and only shows sanitized
  // STATUS lines, never generic thinking notes or raw pre-final narration.
  const streamingEnabled = kind === "antigravity";
  // Abandoned previews must be removable before fallback can publish the
  // authoritative answer. Clients without deletion support stay final-only.
  let answerPreviewEnabled = (allowAnswerPreview ?? (kind === "claude" || kind === "antigravity"))
    && capabilities.previewStreaming && capabilities.editMessages && capabilities.deleteMessages
    && typeof client.deleteMessage === "function";
  let answerPreviewMessageId: number | null = null;
  let answerPreviewChatId = chatId;
  let answerPreviewText = "";
  let answerPreviewDirty = false;
  let answerPreviewPending = false;
  let answerPreviewTimer: NodeJS.Timeout | null = null;
  let answerPreviewChain = Promise.resolve();
  let lastAnswerPreviewEditMs = 0;
  const answerPreviewUpdates: Promise<unknown>[] = [];

  let progressMsgId: number | string | null = null;
  let progressChatId = chatId;
  let progressPublishPending = false;
  let progressTimer: NodeJS.Timeout | null = null;
  let pendingProgressText: string | null = null;
  let pendingProgressIntervalMs = RUN_ACTIVITY_EDIT_INTERVAL_MS;
  let progressStopped = false;
  let progressCleanup: Promise<void> | null = null;
  let progressChain = Promise.resolve();
  const progressUpdates: Promise<unknown>[] = [];

  let currentText = "";
  let lastProgressEditMs = 0;
  let lastSentPreviewText = "";
  let lastTypingSentMs = Date.now();
  const PROGRESS_EDIT_INTERVAL_MS = 5_000;
  const TYPING_REFRESH_INTERVAL_MS = 4_000;
  const originalOnProgress = onProgress;

  const renderAnswerPreview = (text: string): any => {
    const maxLength = capabilities.maxMessageLength;
    const bounded = text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
    if (capabilities.formatting !== "telegram-html") return { text: bounded };
    // The first structural chunk is always within the limit, also when a table expands into cards.
    try { return { text: markdownToTelegramHtmlChunks(bounded, maxLength)[0], parse_mode: "HTML" }; } catch { return { text: bounded }; }
  };

  const publishProgressText = async (text: string): Promise<void> => {
    if (progressStopped || isAborted?.() || !text || text === lastSentPreviewText) return;
    try {
      if (progressMsgId == null) {
        const sent = await client.sendMessage({ chat_id: chatId, ...body, text });
        const messageId = sent?.result?.message_id ?? sent?.id;
        if (typeof messageId !== "number" && typeof messageId !== "string") return;
        progressMsgId = messageId;
        progressChatId = sent?.result?.chat?.id ?? chatId;
      } else {
        await client.editMessageText({
          ...body,
          chat_id: progressChatId,
          message_id: progressMsgId,
          text,
        });
      }
      lastSentPreviewText = text;
      lastProgressEditMs = Date.now();
    } catch (error) {
      if (isTelegramMessageNotModified(error)) {
        lastSentPreviewText = text;
        lastProgressEditMs = Date.now();
      }
      // Transient activity must never fail the Run.
    }
  };

  const startProgressPublish = (): void => {
    if (progressPublishPending || progressStopped || !pendingProgressText) return;
    const text = pendingProgressText;
    pendingProgressText = null;
    progressPublishPending = true;
    progressChain = progressChain
      .then(() => publishProgressText(text))
      .finally(() => {
        progressPublishPending = false;
        if (pendingProgressText && !progressStopped && !isAborted?.()) {
          const elapsed = Date.now() - lastProgressEditMs;
          const delay = progressMsgId == null ? 0 : Math.max(0, pendingProgressIntervalMs - elapsed);
          if (delay === 0) startProgressPublish();
          else if (!progressTimer) {
            progressTimer = setTimeout(() => {
              progressTimer = null;
              startProgressPublish();
            }, delay);
            progressTimer.unref();
          }
        }
      });
    progressUpdates.push(progressChain);
  };

  const queueProgressText = (text: string, minIntervalMs: number): void => {
    if (progressStopped || isAborted?.() || !text) return;
    if (text === lastSentPreviewText || text === pendingProgressText) return;
    pendingProgressText = text;
    pendingProgressIntervalMs = minIntervalMs;
    if (progressPublishPending) return;
    const elapsed = Date.now() - lastProgressEditMs;
    const delay = progressMsgId == null ? 0 : Math.max(0, minIntervalMs - elapsed);
    if (delay === 0) {
      startProgressPublish();
      return;
    }
    if (!progressTimer) {
      progressTimer = setTimeout(() => {
        progressTimer = null;
        startProgressPublish();
      }, delay);
      progressTimer.unref();
    }
  };

  const discardProgress = async (): Promise<void> => {
    progressStopped = true;
    pendingProgressText = null;
    if (progressTimer) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
    await Promise.allSettled([...progressUpdates, progressChain]);
    if (progressMsgId == null) return;
    const messageId = progressMsgId;
    if (typeof client.deleteMessage === "function" && capabilities.deleteMessages) {
      try {
        await client.deleteMessage({ chat_id: progressChatId, message_id: messageId });
        if (progressMsgId === messageId) progressMsgId = null;
        return;
      } catch {
        /* fall through to a neutral terminal edit when supported */
      }
    }
    if (!capabilities.editMessages) return;
    try {
      await client.editMessageText({ ...body, chat_id: progressChatId, message_id: messageId, text: "Stopped." });
      lastSentPreviewText = "Stopped.";
    } catch {
      /* transient cleanup failure must not fail the Run */
    }
  };

  const beginProgressCleanup = (): Promise<void> => {
    progressStopped = true;
    if (!progressCleanup) progressCleanup = discardProgress();
    return progressCleanup;
  };

  const publishAnswerPreview = async (): Promise<void> => {
    // A delta already queued before this publish began running is allowed to
    // finish (so a visible preview has a message id the abort path can
    // delete); capture abort state up front rather than after awaiting
    // progressCleanup, otherwise abort flipping mid-await would wrongly
    // cancel a publish that already committed to running.
    const abortedAtStart = isAborted?.() === true;
    if (progressCleanup) await progressCleanup;
    if (abortedAtStart) {
      answerPreviewDirty = false;
      return;
    }
    if (!answerPreviewEnabled || !answerPreviewDirty || !answerPreviewText.trim()) return;
    answerPreviewDirty = false;
    const previewBody = { chat_id: chatId, ...body, ...renderAnswerPreview(answerPreviewText) };
    try {
      if (answerPreviewMessageId == null) {
        const sent = await client.sendMessage(previewBody);
        const messageId = sent?.result?.message_id;
        if (typeof messageId !== "number") throw new Error("Telegram preview message ID missing");
        answerPreviewMessageId = messageId;
        answerPreviewChatId = sent?.result?.chat?.id ?? chatId;
      } else {
        await client.editMessageText({
          ...previewBody,
          chat_id: answerPreviewChatId,
          message_id: answerPreviewMessageId,
        });
      }
      lastAnswerPreviewEditMs = Date.now();
    } catch (error) {
      if (isTelegramMessageNotModified(error)) {
        lastAnswerPreviewEditMs = Date.now();
        return;
      }
      answerPreviewEnabled = false;
      answerPreviewDirty = false;
    }
  };

  const queueAnswerPreview = (immediate = false): void => {
    if (isAborted?.()) {
      answerPreviewDirty = false;
      return;
    }
    if (!answerPreviewEnabled || !answerPreviewText.trim()) return;
    answerPreviewDirty = true;
    const elapsed = Date.now() - lastAnswerPreviewEditMs;
    if (!immediate && answerPreviewMessageId != null && elapsed < ANSWER_PREVIEW_EDIT_INTERVAL_MS) {
      if (!answerPreviewTimer) {
        answerPreviewTimer = setTimeout(() => {
          answerPreviewTimer = null;
          queueAnswerPreview(true);
        }, ANSWER_PREVIEW_EDIT_INTERVAL_MS - elapsed);
      }
      return;
    }
    if (answerPreviewPending) return;
    answerPreviewPending = true;
    answerPreviewChain = answerPreviewChain
      .then(publishAnswerPreview)
      .finally(() => {
        answerPreviewPending = false;
        if (answerPreviewEnabled && answerPreviewDirty && !isAborted?.()) queueAnswerPreview(true);
      });
    answerPreviewUpdates.push(answerPreviewChain);
  };

  const waitForAnswerPreview = async (): Promise<void> => {
    while (answerPreviewEnabled && (answerPreviewPending || answerPreviewDirty)) {
      if (isAborted?.()) {
        answerPreviewDirty = false;
        answerPreviewEnabled = false;
        return;
      }
      if (!answerPreviewPending && answerPreviewDirty) queueAnswerPreview(true);
      let fenceTimer: NodeJS.Timeout | null = null;
      const fencePoll = new Promise<void>((resolve) => {
        fenceTimer = setTimeout(resolve, ANSWER_PREVIEW_ABORT_POLL_MS);
        fenceTimer.unref();
      });
      await Promise.race([
        Promise.allSettled([...answerPreviewUpdates]),
        fencePoll,
      ]);
      if (fenceTimer) clearTimeout(fenceTimer);
    }
  };

  const deleteAnswerPreview = async (strict: boolean): Promise<void> => {
    if (answerPreviewMessageId == null || typeof client.deleteMessage !== "function") return;
    const messageId = answerPreviewMessageId;
    try {
      await client.deleteMessage({ chat_id: answerPreviewChatId, message_id: messageId });
    } catch (error) {
      if (strict) throw new PreviewCleanupError(error);
      console.warn(`[${kind}] failed to remove a late abandoned answer preview`, error);
      return;
    }
    if (answerPreviewMessageId === messageId) answerPreviewMessageId = null;
  };

  const discardAnswerPreview = async (): Promise<void> => {
    if (answerPreviewTimer) {
      clearTimeout(answerPreviewTimer);
      answerPreviewTimer = null;
    }
    const aborted = isAborted?.() === true;
    const pendingUpdates = [...answerPreviewUpdates];
    // Any already-queued publish must be allowed to finish (so a sent
    // preview has a message id to delete) before this turn's provisional
    // text is cleared out from under it, or before this turn's preview is
    // disabled from under it.
    const finalizeAbandonedState = () => {
      if (aborted) answerPreviewEnabled = false;
      answerPreviewDirty = false;
      // Once a preview is abandoned, its provisional text must not be reused
      // by later error/fallback/fence delivery in this turn.
      answerPreviewText = "";
    };
    if (aborted) {
      void Promise.allSettled(pendingUpdates)
        .then(() => {
          finalizeAbandonedState();
          return deleteAnswerPreview(false);
        })
        .catch(() => {});
      return;
    }
    await Promise.allSettled(pendingUpdates);
    finalizeAbandonedState();
    await deleteAnswerPreview(true);
  };

  const onAnswerDelta = (delta: string): void => {
    if (!answerPreviewEnabled || !delta || isAborted?.()) return;
    void beginProgressCleanup();
    answerPreviewText += delta;
    queueAnswerPreview(answerPreviewMessageId == null);
  };

  const wrappedOnProgress = ((chunk: string) => {
    currentText += chunk;
    originalOnProgress?.(chunk);

    if (streamingEnabled) {
      // Throttle typing refreshes: Telegram's typing status lasts ~5s and the
      // background typingInterval already refreshes it, so per-chunk sends
      // would only spam the API on chatty streams.
      const nowTyping = Date.now();
      if (nowTyping - lastTypingSentMs >= TYPING_REFRESH_INTERVAL_MS) {
        lastTypingSentMs = nowTyping;
        void sendTyping();
      }
      if (!showProgressNarration) return;
      const previewText = truncate(extractStatusProgress(currentText));
      if (!previewText) return;
      queueProgressText(previewText, PROGRESS_EDIT_INTERVAL_MS);
    }
  }) as ProgressReporter;

  wrappedOnProgress.activity = (activity: RunActivity): void => {
    originalOnProgress.activity?.(activity);
    // Internal activity is retained for observers; publishing it to chat is opt-in.
    if (!showProgressNarration || progressStopped || isAborted?.()) return;
    queueProgressText(truncate(runActivityText(activity)), RUN_ACTIVITY_EDIT_INTERVAL_MS);
  };

  async function deliverFinal(text: string): Promise<void> {
    progressStopped = true;
    pendingProgressText = null;
    if (progressTimer) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
    await Promise.allSettled([...progressUpdates, progressChain]);
    if (progressCleanup) await progressCleanup;
    if (answerPreviewTimer) {
      clearTimeout(answerPreviewTimer);
      answerPreviewTimer = null;
    }
    if (answerPreviewEnabled && answerPreviewText.trim()) {
      answerPreviewDirty = true;
      queueAnswerPreview(true);
    }
    await waitForAnswerPreview();
    if (isAborted?.()) throw new Error("answer delivery aborted");
    if (answerPreviewEnabled && answerPreviewMessageId != null
      && capabilities.editMessages
      && text.length <= capabilities.maxMessageLength
      && routeNativeLayout(text, { documentEnabled: documentFallbackEnabled() }).kind === "plain") {
      try {
        await client.editMessageText({
          ...body,
          chat_id: answerPreviewChatId,
          message_id: answerPreviewMessageId,
          ...renderAnswerPreview(text),
        });
        return;
      } catch (editErr: any) {
        if (isTelegramMessageNotModified(editErr)) return;
        answerPreviewEnabled = false;
      }
    }
    if (answerPreviewMessageId != null) {
      await deleteAnswerPreview(true);
      answerPreviewEnabled = false;
    }
    if (capabilities.editMessages && progressMsgId != null
      && text.length <= capabilities.maxMessageLength
      && routeNativeLayout(text, { documentEnabled: documentFallbackEnabled() }).kind === "plain") {
      try {
        await client.editMessageText({
          chat_id: chatId,
          message_id: progressMsgId,
          ...body,
          ...renderAnswerPreview(text),
        });
        return;
      } catch (editErr: any) {
        if (isTelegramMessageNotModified(editErr)) return;
        /* fall through to cleanup + normal final delivery */
      }
    }
    if (progressMsgId != null && typeof client.deleteMessage === "function" && capabilities.deleteMessages) {
      try {
        await client.deleteMessage({ chat_id: progressChatId, message_id: progressMsgId });
        progressMsgId = null;
      } catch {
        /* stale transient cleanup is best-effort before normal final delivery */
      }
    }
    await sendSurfaceMessage({ client, kind, chatId, body: { ...body, text } });
  }

  async function recoverFinalDelivery(failure: unknown): Promise<CliResult | null> {
    const commit = async (): Promise<void> => {
      try {
        await afterFinalDelivery?.();
      } catch (commitError) {
        console.error(`[${kind}] final delivery commit failed`, commitError);
      }
    };
    if (finalDeliveryCompleted) {
      // The answer is visible; only the post-delivery commit step failed.
      console.error(`[${kind}] post-delivery step failed after the answer was delivered`, failure);
      return stagedCliResult as CliResult | null;
    }
    console.error(`[${kind}] final answer delivery failed`, failure);
    let delivered = false;
    let definite = isDefiniteDeliveryRejection(failure);
    let retryable = isRetryableDeliveryRejection(failure);
    for (const delayMs of retryable ? finalDeliveryRetryDelaysMs : []) {
      if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      if (isAborted?.()) {
        await beginProgressCleanup();
        return null;
      }
      try {
        await deliverFinal(stagedFinalText);
        delivered = true;
        break;
      } catch (retryFailure) {
        definite = isDefiniteDeliveryRejection(retryFailure);
        retryable = isRetryableDeliveryRejection(retryFailure);
        if (!retryable) break;
      }
    }
    // Ownership may have been lost (or the user stopped the Run) while a retry
    // was in flight; a stopped worker publishes and commits nothing.
    if (isAborted?.()) {
      await beginProgressCleanup();
      return null;
    }
    if (delivered) {
      finalDeliveryCompleted = true;
      await commit();
      return stagedCliResult as CliResult | null;
    }
    await beginProgressCleanup();
    if (isAborted?.()) return null;
    try {
      const notice = definite
        ? "⚠️ The answer was generated but could not be delivered to this chat. Ask me to repeat it."
        : "⚠️ The answer was generated but its delivery could not be confirmed. If it did not arrive, ask me to repeat it.";
      await sendSurfaceMessage({ client, kind, chatId, body: { ...body, text: notice } });
    } catch {
      /* the surface is still unavailable; the answer remains in the Run record */
    }
    await commit();
    return stagedCliResult as CliResult | null;
  }

  let finalDeliveryPreparationFailed = false;
  let finalDeliveryCompleted = false;
  let executionCompleted = false;
  let stagedFinalText = "";
  let stagedCliResult: { text: any; sessionId: any } | null = null;
  try {
    let result: any;
    if (typeof execution === "function") {
      result = await execution(wrappedOnProgress, onAnswerDelta, async () => {
        // A replacement attempt must not inherit an abandoned answer preview.
        await discardAnswerPreview();
        currentText = "";
      });
    } else {
      result = await execution;
    }
    executionCompleted = true;

    const finalText = result?.text || currentText || "";
    const cliResult = result == null
      ? null
      : { text: result.text, sessionId: result.sessionId ?? null };
    stagedFinalText = finalText;
    stagedCliResult = cliResult;

    if (isAborted?.()) {
      clearInterval(typingInterval);
      await Promise.all([discardAnswerPreview(), beginProgressCleanup()]);
      return null;
    }

    validateParity({
      kind,
      chatId,
      runId,
      finalText,
      sessionId: result?.sessionId,
    });

    try {
      if (beforeFinalDelivery?.() === false) {
        clearInterval(typingInterval);
        await Promise.all([discardAnswerPreview(), beginProgressCleanup()]);
        return null;
      }
    } catch (err) {
      finalDeliveryPreparationFailed = true;
      throw err;
    }
    await deliverFinal(finalText);
    finalDeliveryCompleted = true;
    await afterFinalDelivery?.();

    clearInterval(typingInterval);
    return cliResult;
  } catch (err: any) {
    clearInterval(typingInterval);
    const diagnostic = buildMessageDeliveryFailureDiagnostic({
      kind,
      chatId,
      body,
      runId,
      error: err,
      boundary: !executionCompleted
        ? "provider_execution"
        : finalDeliveryPreparationFailed
          ? "final_delivery_authority"
          : "final_delivery",
    });
    if (diagnostic) onEvent?.(diagnostic);
    let previewCleanupFailure: unknown = null;
    if (!finalDeliveryCompleted) {
      try {
        await discardAnswerPreview();
      } catch (cleanupError) {
        // A failed strict preview delete must not skip final-delivery recovery
        // after execution succeeded; it only rules out an immediate resend.
        if (!(executionCompleted && !finalDeliveryPreparationFailed)) throw cleanupError;
        previewCleanupFailure = cleanupError;
      }
    }
    if (isAborted?.()) {
      await beginProgressCleanup();
      return null;
    }
    if (executionCompleted && !finalDeliveryPreparationFailed) {
      // Provider execution already succeeded exactly once. A failure from here
      // on is a delivery failure: it never reaches provider recovery and never
      // replaces the authoritative answer with an error message.
      return recoverFinalDelivery(previewCleanupFailure ?? err);
    }
    if (propagateTimeoutErrors && err instanceof CliTimeoutError) {
      await beginProgressCleanup();
      throw err;
    }
    const executionError = err instanceof Error ? err : new Error(String(err));
    if (!finalDeliveryPreparationFailed && (propagateExecutionErrors || propagateExecutionError?.(executionError))) {
      await beginProgressCleanup();
      throw err;
    }
    if (finalDeliveryPreparationFailed) {
      await beginProgressCleanup();
      throw err;
    }
    const errorText = `❌ ${toUserMessage(err instanceof Error ? err : new Error(String(err)))}`;
    validateParity({
      kind,
      chatId,
      runId,
      errorText,
    });
    await deliverFinal(errorText);
    console.error(`[${kind}] execution error`, err);
    return null;
  }
}
