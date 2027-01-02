import type { DeskMessage } from "./types";

/** Tab-local presentation only. Keep identity and geometry, not message text. */
export type ReadingPosition =
  | { kind: "latest" }
  | { kind: "anchor"; messageId: string; offset: number; order: string[] };

export const latestReadingPosition: ReadingPosition = { kind: "latest" };

/** The existing exact user operation correlation survives optimistic-to-
 * durable replacement. Keep semantic/history IDs independent of presentation. */
export function readingMessageId(message: Pick<DeskMessage, "id" | "role" | "operationId" | "collaborationOrigin">): string {
  const operation = message.role === "user" && !message.collaborationOrigin
    ? (message.operationId || (message.id.startsWith("user-") ? message.id.slice(5) : undefined))
    : undefined;
  return operation ? `operation:${operation}` : `message:${message.id}`;
}

export function findReadingRow(scroller: HTMLElement, id: string): HTMLElement | null {
  return scroller.querySelector<HTMLElement>(`[data-reading-id="${CSS.escape(id)}"]`);
}

export function isAtBottom(scroller: HTMLElement, threshold = 24): boolean {
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= threshold;
}

export function readPosition(scroller: HTMLElement): ReadingPosition {
  const messages = [...scroller.querySelectorAll<HTMLElement>("[data-reading-id]")];
  const top = scroller.getBoundingClientRect().top;
  // Conversation rows are vertical and ordered; don't measure every offscreen
  // row during an ordinary scroll.
  let low = 0, high = messages.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (messages[middle].getBoundingClientRect().bottom > top) high = middle;
    else low = middle + 1;
  }
  // An unanchored sensor/setup card can extend beyond the final message.
  // Retain its offset from that row rather than re-arming latest.
  const message = messages[low] ?? messages.at(-1);
  if (!message?.dataset.readingId) return latestReadingPosition;
  return {
    kind: "anchor", messageId: message.dataset.readingId,
    offset: message.getBoundingClientRect().top - top,
    order: messages.map(node => node.dataset.readingId!),
  };
}

/** A new DOM (or older page) must not use the old generic 120px estimates
 * for its first placement. Measure the newly mounted retained rows once,
 * then let content-visibility keep its remembered size and skip offscreen
 * layout on subsequent updates. */
export function measureRetainedRows(scroller: HTMLElement): void {
  const rows = [...scroller.querySelectorAll<HTMLElement>(".message-retained:not([data-reading-size])")];
  if (!rows.length) return;
  for (const row of rows) row.style.contentVisibility = "visible";
  const sizes = rows.map(row => row.offsetHeight);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (sizes[i] > 0) {
      row.style.containIntrinsicSize = `auto ${sizes[i]}px`;
      row.dataset.readingSize = "";
    }
    row.style.removeProperty("content-visibility");
  }
}

/** Place relative to the transcript viewport, including after a prepend or
 * lazy render. Missing anchors use the nearest still-present former row. */
export function placePosition(scroller: HTMLElement, position: ReadingPosition): ReadingPosition {
  if (position.kind === "anchor") {
    const find = (id: string) => findReadingRow(scroller, id);
    let message = find(position.messageId);
    if (!message) {
      const index = position.order.indexOf(position.messageId);
      for (let distance = 1; index >= 0 && distance < position.order.length && !message; distance++) {
        const before = position.order[index - distance], after = position.order[index + distance];
        message = (before ? find(before) : null) ?? (after ? find(after) : null);
      }
      if (message?.dataset.readingId) position = { ...position, messageId: message.dataset.readingId,
        offset: Math.max(position.offset, 1 - message.getBoundingClientRect().height) };
    }
    if (message) {
      scroller.scrollTop += message.getBoundingClientRect().top - scroller.getBoundingClientRect().top - position.offset;
      return position;
    }
  }
  scroller.scrollTop = scroller.scrollHeight;
  return readPosition(scroller);
}
