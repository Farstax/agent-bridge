import type { TelegramMessage, TelegramUpdate } from "./types.js";
import type { InteractiveProviderRouting } from "./engine.js";

export interface InteractiveAttachment {
  fileId: string;
  fileName: string;
  mimeType?: string;
  fileSize?: number;
  kind?: "audio";
  durationSeconds?: number;
  remoteUrl?: string;
}

export interface InteractiveSurroundingContextMessage {
  actorId: string;
  actorLabel: string;
  messageId: string;
  text: string;
}

/** One durable queue key correlates a logical turn to its ingress receipt(s). */
export const EVENT_RECEIPT_CORRELATION_PREFIX = "event-receipt:";

export function eventReceiptIds(key: string): number[] {
  if (!key.startsWith(EVENT_RECEIPT_CORRELATION_PREFIX)) return [];
  const ids = key.slice(EVENT_RECEIPT_CORRELATION_PREFIX.length).split(",").map(Number);
  return ids.every(id => Number.isSafeInteger(id) && id > 0) ? ids : [];
}

export interface InteractiveTurnInput {
  surfaceIdentity: string;
  chatKey: string;
  actorId: string;
  messageId: string;
  /** A migrated Telegram address can reuse message IDs in one stable lane. */
  messageIdScope?: string;
  text: string;
  /** Optional parent scope such as a Discord guild; never used as authority. */
  conversationScopeId?: string;
  threadId?: string;
  delivery: { chatId: number | string; chatType: string };
  attachments: InteractiveAttachment[];
  mediaGroupId?: string;
  /** Passive, read-only evidence from the same immediate surface conversation. */
  surroundingContext?: InteractiveSurroundingContextMessage[];
  /** Internal authoritative correlation for ingress receipts, scheduled occurrences or continuations. */
  scheduledOccurrenceKey?: string;
  /** Original supervised ordinary wake claimant; never populated from transport input. */
  continuationClaimToken?: string;
  /** Trusted in-process route configuration, carried through media batching. */
  providerRouting?: InteractiveProviderRouting;
  /** Internal work that may run immediately on an idle lane but must never interrupt or augment an active lane. */
  queueOnly?: boolean;
  /** Mechanical execution mode override for the turn. */
  executionMode?: "safe" | "trusted";
  /** Whether the turn is strictly verification-only (suppressing execution contract). */
  verificationOnly?: boolean;
}

function safeAttachmentName(value: unknown, fallback: string): string {
  const candidate = String(value ?? "").trim();
  if (!candidate || candidate.includes("\0") || candidate.includes("/") || candidate.includes("\\")) return fallback;
  return candidate;
}

function telegramAttachments(message: TelegramMessage): InteractiveAttachment[] {
  const raw = message as any;
  if (raw.voice?.file_id) {
    return [{
      fileId: String(raw.voice.file_id),
      fileName: `voice_${String(raw.voice.file_id)}.ogg`,
      mimeType: String(raw.voice.mime_type || "audio/ogg"),
      ...(raw.voice.file_size === undefined ? {} : { fileSize: Number(raw.voice.file_size) }),
      ...(raw.voice.duration === undefined ? {} : { durationSeconds: Number(raw.voice.duration) }),
      kind: "audio",
    }];
  }
  if (raw.audio?.file_id) {
    return [{
      fileId: String(raw.audio.file_id),
      fileName: safeAttachmentName(raw.audio.file_name, `audio_${String(raw.audio.file_id)}`),
      ...(raw.audio.mime_type ? { mimeType: String(raw.audio.mime_type) } : {}),
      ...(raw.audio.file_size === undefined ? {} : { fileSize: Number(raw.audio.file_size) }),
      ...(raw.audio.duration === undefined ? {} : { durationSeconds: Number(raw.audio.duration) }),
      kind: "audio",
    }];
  }
  if (message.photo?.length) {
    const photo = message.photo[message.photo.length - 1];
    return [{ fileId: photo.file_id, fileName: `photo_${photo.file_id}.jpg`, mimeType: "image/jpeg", ...(photo.file_size === undefined ? {} : { fileSize: photo.file_size }) }];
  }
  if (message.document) {
    const document = message.document;
    return [{ fileId: document.file_id, fileName: safeAttachmentName(document.file_name, `document_${document.file_id}`), ...(document.mime_type ? { mimeType: document.mime_type } : {}), ...(document.file_size === undefined ? {} : { fileSize: document.file_size }) }];
  }
  return [];
}

export function adaptTelegramMessage(message: TelegramMessage, surfaceIdentity: string, chatKey: string): InteractiveTurnInput | null {
  if (!message.chat || !message.from) return null;
  return {
    surfaceIdentity,
    chatKey,
    actorId: String(message.from.id),
    messageId: String(message.message_id),
    ...(message.chat.type === "supergroup" && message.message_thread_id == null &&
      chatKey !== String(message.chat.id) ? { messageIdScope: String(message.chat.id) } : {}),
    text: String(message.text ?? message.caption ?? "").trim(),
    ...(message.message_thread_id === undefined ? {} : { threadId: String(message.message_thread_id) }),
    delivery: { chatId: message.chat.id, chatType: message.chat.type ?? "private" },
    attachments: telegramAttachments(message),
    ...(message.media_group_id ? { mediaGroupId: message.media_group_id } : {}),
  };
}

export function adaptTelegramUpdate(update: TelegramUpdate, surfaceIdentity: string, chatKey: string): InteractiveTurnInput | null {
  const message = update.message;
  return message ? adaptTelegramMessage(message, surfaceIdentity, chatKey) : null;
}

function discordAttachments(data: any): InteractiveAttachment[] {
  if (!Array.isArray(data?.attachments)) return [];
  return data.attachments.flatMap((raw: any, index: number) => {
    const fileId = String(raw?.id ?? "");
    const remoteUrl = String(raw?.url ?? raw?.proxy_url ?? "");
    const fileName = safeAttachmentName(raw?.filename, `attachment_${fileId || index + 1}`);
    if (!fileId || !remoteUrl) return [];
    const mimeType = String(raw?.content_type ?? "").trim();
    const audio = mimeType.startsWith("audio/") || /\.(?:ogg|oga|opus|mp3|m4a|wav|webm)$/i.test(fileName);
    return [{
      fileId,
      fileName,
      ...(mimeType ? { mimeType } : {}),
      ...(raw?.size === undefined ? {} : { fileSize: Number(raw.size) }),
      ...(raw?.duration_secs === undefined ? {} : { durationSeconds: Number(raw.duration_secs) }),
      remoteUrl,
      ...(audio ? { kind: "audio" as const } : {}),
    }];
  });
}

export function adaptDiscordMessage(data: any, surfaceIdentity = "discord:interactive"): InteractiveTurnInput | null {
  const chatKey = String(data?.channel_id ?? "");
  const actorId = String(data?.author?.id ?? "");
  const messageId = String(data?.id ?? "");
  const text = String(data?.content ?? "").trim();
  const attachments = discordAttachments(data);
  if (!chatKey || !actorId || !messageId || (!text && attachments.length === 0)) return null;
  return {
    surfaceIdentity,
    chatKey,
    actorId,
    messageId,
    text,
    ...(data?.guild_id == null ? {} : { conversationScopeId: String(data.guild_id) }),
    delivery: { chatId: chatKey, chatType: data?.guild_id ? "supergroup" : "private" },
    attachments,
  };
}

type FlushFn<T = any> = (groupId: string | null, turns: InteractiveTurnInput[]) => Promise<T> | T;
interface BufferEntry<T = any> { timer?: NodeJS.Timeout; turns: InteractiveTurnInput[]; flushing: boolean; resolves: Array<(value: T) => void>; }

export class InteractiveTurnBuffer<T = any> {
  private readonly groups = new Map<string, BufferEntry<T>>();
  constructor(
    private readonly onFlush: FlushFn<T>,
    private readonly timeoutMs = 1500,
  ) {}

  private async flush(groupId: string | null, turns: InteractiveTurnInput[]): Promise<T> {
    return await this.onFlush(groupId, turns);
  }

  push(turn: InteractiveTurnInput): Promise<T> {
    if (!turn.mediaGroupId) return this.flush(null, [turn]);
    const key = `${turn.surfaceIdentity}:${turn.chatKey}:${turn.mediaGroupId}`;
    let entry = this.groups.get(key);
    if (entry && !entry.flushing) clearTimeout(entry.timer);
    else { entry = { turns: [], flushing: false, resolves: [] }; this.groups.set(key, entry); }
    entry.turns.push(turn);
    const pending = new Promise<T>((resolve) => entry!.resolves.push(resolve));
    entry.timer = setTimeout(() => {
      entry!.flushing = true;
      const turns = [...entry!.turns];
      const resolves = [...entry!.resolves];
      this.groups.delete(key);
      this.flush(turn.mediaGroupId!, turns)
        .then((result) => resolves.forEach((resolve) => resolve(result)))
        .catch((error) => {
          console.error("[InteractiveTurnBuffer] onFlush error", error);
          resolves.forEach((resolve) => resolve("failed" as unknown as T));
        });
    }, this.timeoutMs);
    return pending;
  }
}
