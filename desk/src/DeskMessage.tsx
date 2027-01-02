import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { SafeMarkdown } from "./RichMarkdown";
import { DeskIcon } from "./DeskIcon";
import { AttachmentTile, HistoryAttachmentChip, GeneratedArtifact, type ArtifactShareActionsComponent } from "./DeskAttachments";
import { readingMessageId } from "./readingPosition";
import { delegatedPromptLabel, routineDisplayText } from "./workstreamState";
import { formatMessageTime, parseMessageDate } from "./messageTime";
import type { OutwardReplyReference as DeskReplyReference } from "../../src/outwardReplyReferenceContract";
import type { DeskMessage } from "./types";

export type LocalSubmissionPreview = { workspaceId: string; workstreamId: string; text: string; files: File[] };
function userDisplayText(message: DeskMessage): string {
  const text = routineDisplayText(message);
  if (!message.attachments?.length) return text;
  // The authoritative ordered metadata identifies the exact Bridge-generated
  // suffix. Never strip arbitrary user text, historical markers, or the default sentence.
  const suffix = "\n\n" + message.attachments.map((file, index) =>
    "[Attached file: " + String(index + 1).padStart(2, "0") + "-" + file.name + "]").join("\n");
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}

export function ReplyQuote({ reference, onRemove }: { reference: DeskReplyReference; onRemove?: () => void }) {
  return <div className={`reply-quote${onRemove ? " reply-draft" : ""}`}>
    <div className="reply-quote-copy"><strong>{reference.excerpt ? (onRemove ? "Replying to:" : "In reply to:") : (onRemove ? "Replying to earlier message" : "In reply to earlier message")}</strong>{reference.excerpt && <span>{reference.excerpt}</span>}</div>
    {onRemove && <button type="button" className="icon-button" aria-label="Remove reply" title="Remove reply" onClick={onRemove}><DeskIcon name="close" /></button>}
  </div>;
}

function Message({ message, artifactBaseHref, shareActions, retryText, onRetry, onReply, onPermission, selected, selectionMode, onToggleSelection, theme, localPreview, reveal }: {
  message: DeskMessage; artifactBaseHref: string; shareActions?: ArtifactShareActionsComponent; retryText?: string; onRetry: (text: string) => void; onReply: (reference: DeskReplyReference) => void; reveal?: boolean;
  onPermission?: (id: string, optionId: string) => void;
  selected: boolean; selectionMode: boolean; onToggleSelection: (id: string) => void;
  theme: "dark" | "light"; localPreview?: LocalSubmissionPreview;
}) {
  const longPress = useRef<number | null>(null);
  const touchOrigin = useRef<{ x: number; y: number } | null>(null);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [openedImage, setOpenedImage] = useState<{ src: string; name: string } | null>(null);
  useEffect(() => { if (!localPreview) setOpenedImage(null); }, [localPreview]);
  const copyReset = useRef<number | null>(null);
  const mounted = useRef(true);
  const user = message.role === "user";
  const delegatedLabel = delegatedPromptLabel(message);
  const visibleText = user ? localPreview?.text ?? userDisplayText(message) : message.text;
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [previewOverflows, setPreviewOverflows] = useState(false);
  const markdownRef = useRef<HTMLDivElement>(null);
  const messageBodyRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!user || !visibleText.trim()) return;
    const markdown = markdownRef.current, body = messageBodyRef.current;
    if (!markdown || !body) return;
    const measure = () => {
      const alreadyClamped = markdown.classList.contains("message-preview-collapsed");
      if (!alreadyClamped) markdown.classList.add("message-preview-collapsed");
      const overflows = markdown.scrollHeight > markdown.clientHeight + 2;
      if (!alreadyClamped) markdown.classList.remove("message-preview-collapsed");
      setPreviewOverflows(overflows);
    };
    let width = body.getBoundingClientRect().width;
    measure();
    const observer = new ResizeObserver(() => {
      const nextWidth = body.getBoundingClientRect().width;
      if (Math.abs(nextWidth - width) > 1) {
        width = nextWidth;
        measure();
      }
    });
    observer.observe(body);
    return () => observer.disconnect();
  }, [user, visibleText]);
  const copyAnswer = async (button: HTMLButtonElement) => {
    const markdown = button.closest(".message-body")?.querySelector(".markdown")?.cloneNode(true) as HTMLElement | undefined;
    markdown?.querySelector(".message-tail")?.remove();
    const text = markdown?.textContent || "";
    if (!navigator.clipboard?.writeText) { setCopyStatus("failed"); return; }
    try {
      await navigator.clipboard.writeText(text);
      if (!mounted.current) return;
      if (copyReset.current !== null) window.clearTimeout(copyReset.current);
      setCopyStatus("copied");
      copyReset.current = window.setTimeout(() => { copyReset.current = null; setCopyStatus("idle"); }, 1500);
    } catch { if (mounted.current) setCopyStatus("failed"); }
  };
  const clearLongPress = () => {
    if (longPress.current !== null) window.clearTimeout(longPress.current);
    longPress.current = null;
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (longPress.current !== null) window.clearTimeout(longPress.current);
      if (copyReset.current !== null) window.clearTimeout(copyReset.current);
    };
  }, []);
  const selectable = message.role === "user" || message.role === "assistant";
  const beginLongPress = (event: React.TouchEvent<HTMLElement>) => {
    if (!selectable || selectionMode || event.touches.length !== 1) return;
    if ((event.target as HTMLElement).closest("button, a, input, textarea, select, pre")) return;
    clearLongPress();
    touchOrigin.current = { x: event.touches[0].clientX, y: event.touches[0].clientY };
    longPress.current = window.setTimeout(() => { longPress.current = null; onToggleSelection(message.id); }, 550);
  };
  const moving = (event: React.TouchEvent<HTMLElement>) => {
    if (!touchOrigin.current || !event.touches[0]) return;
    if (Math.hypot(event.touches[0].clientX - touchOrigin.current.x, event.touches[0].clientY - touchOrigin.current.y) > 12) clearLongPress();
  };
  if (message.role === "activity") return null; // Retain audited tool activity in history, not in conversation.
  if (message.role === "approval") return <section className="approval" aria-label="Approval needed"><p>{message.text}</p><div className="approval-actions">{message.permission?.options.map((option) => <button key={option.optionId} type="button" className={option.kind.startsWith("allow") ? "primary" : "secondary"} onClick={() => onPermission?.(message.permission!.id, option.optionId)}>{option.name}</button>)}</div></section>;
  // Only a finished agent reply has a completion time; a pending/failed partial does not.
  const hasVisibleText = Boolean(visibleText.trim());
  // User submission time and verified agent completion time are already set by history.
  const timestamp = user || message.state === "complete" ? formatMessageTime(message.createdAt) : null;
  const messageTime = timestamp ? <time className="message-time"
    dateTime={parseMessageDate(message.createdAt)!.toISOString()}>{timestamp}</time> : null;
  // A check is submission only; two checks require Bridge-owned acceptance.
  const delivered = message.admitted === true || (message.state !== "pending" && message.id.includes(":user:"));
  const delivery = user && !delegatedLabel && message.state !== "failed" && message.state !== "cancelled"
    ? <span className={`message-delivery ${delivered ? "message-delivery-accepted" : "message-delivery-unconfirmed"}`}
        role="img" aria-label={delivered ? "Accepted by agent" : "Sending, not yet accepted"}
        title={delivered ? "Accepted by agent" : "Sending"}>
        <DeskIcon name="check" />{delivered && <DeskIcon name="check" />}
      </span> : null;
  const timeAndDelivery = user && messageTime
    ? <span className={`message-time-delivery${hasVisibleText ? "" : " message-time-no-text"}`}>{messageTime}{delivery}</span>
    : !user && message.state === "complete" && hasVisibleText
      ? <span className="message-time-copy">{messageTime}
        <button className="message-copy" type="button"
        aria-label={copyStatus === "copied" ? "Answer copied" : copyStatus === "failed" ? "Copy failed; try again" : "Copy answer"}
        title={copyStatus === "copied" ? "Copied" : copyStatus === "failed" ? "Copy failed" : "Copy answer"}
        onClick={(event) => void copyAnswer(event.currentTarget)}>
        <DeskIcon name={copyStatus === "copied" ? "check" : "copy"} />
        </button>
        {message.replyTarget && !message.displayOnly && <button className="message-reply" type="button" aria-label="Reply to message" title="Reply to message" onClick={() => onReply(message.replyTarget!)}><DeskIcon name="reply" /></button>}
      </span>
      : messageTime;
  return <article data-history-id={message.id} data-reading-id={readingMessageId(message)} className={`message ${user ? "message-user" : "message-agent"} ${selected ? "message-selected" : ""} ${selectionMode ? "message-selection-active" : ""}${reveal ? " message-reveal" : ""}${delegatedLabel ? " message-delegated" : ""}${!user && message.state === "complete" && !message.artifacts?.length ? " message-retained" : ""}`}
    onTouchStart={beginLongPress} onTouchMove={moving} onTouchEnd={clearLongPress} onTouchCancel={clearLongPress}
    onDoubleClick={(event) => {
      if (!(event.target as HTMLElement).closest("button, a, input, textarea, select, pre")) onToggleSelection(message.id);
    }}>
    <div className={`message-selection-row${selectionMode ? " is-selecting" : ""}`}>
    {selectable && <button type="button" className={selectionMode ? "message-select" : "message-select message-select-entry"}
      aria-label={selected ? "Deselect message" : "Select message"} aria-pressed={selected}
      title={selected ? "Deselect message" : "Select message"} onClick={() => onToggleSelection(message.id)}>
      {selectionMode ? <span className="message-selection-checkbox" aria-hidden="true">{selected ? <DeskIcon name="check" /> : null}</span> : "Select"}
    </button>}
    <div className="message-body" ref={messageBodyRef}>
      {delegatedLabel && <div className="message-origin">{delegatedLabel}</div>}
      {user && message.replyTo && <ReplyQuote reference={message.replyTo} />}
      {message.state === "failed" && <div className="message-meta" role="alert"><span>{user ? "Not confirmed. Check the history before sending again." : "Response failed."}</span></div>}
      {message.state === "cancelled" && <div className="message-meta" role="status"><span>{user ? "Cancelled — not run." : message.text ? "Response stopped. Partial reply." : "Response stopped."}</span></div>}
      {user && localPreview && <div className="message-files" aria-label="Attached files">{localPreview.files.map((file, index) => <AttachmentTile key={index} file={file} compact onPreview={(src, name) => setOpenedImage({ src, name })} />)}</div>}
      {user && !localPreview && Boolean(message.attachments?.length) && <div className="message-files" aria-label="Attached files">{message.attachments!.map((file, index) => <HistoryAttachmentChip key={index} attachment={file} />)}</div>}
      {hasVisibleText && <div className="message-text-time">
        <div ref={user ? markdownRef : undefined} className={`markdown${user && previewOverflows ? " message-preview-long" : ""}${user && previewOverflows && !previewExpanded ? " message-preview-collapsed" : ""}`}><SafeMarkdown text={visibleText} theme={theme} trailing={user && previewOverflows ? undefined : timeAndDelivery} /></div>
        {user && previewOverflows && <button type="button" className="message-preview-toggle" aria-expanded={previewExpanded} onClick={() => setPreviewExpanded((value) => !value)}>{previewExpanded ? "Show less" : "Show more"}</button>}
        {user && previewOverflows && timeAndDelivery && <span className="message-tail">{timeAndDelivery}</span>}
      </div>}
      {user && !hasVisibleText && timeAndDelivery}
      {!user && message.artifacts?.length ? <div className="desk-artifacts" aria-label="Generated files">
        {message.artifacts.map((artifact) => {
          const href = `${artifactBaseHref}/${encodeURIComponent(artifact.id)}`;
          return <GeneratedArtifact key={href} href={href} artifact={artifact} shareActions={shareActions} />;
        })}
      </div> : null}
      {!user && !hasVisibleText && timeAndDelivery}
      {!user && message.state === "failed" && retryText && <button type="button" className="text-action" onClick={() => onRetry(retryText)}>Try again</button>}
    </div>
    </div>
    {openedImage && <div className="message-image-viewer" role="dialog" aria-modal="true" aria-label={"Preview " + openedImage.name}
      onClick={() => setOpenedImage(null)} onDoubleClick={(event) => event.stopPropagation()}
      onTouchStart={(event) => event.stopPropagation()} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setOpenedImage(null); } }}>
      <button type="button" className="message-image-viewer-close" aria-label="Close image preview" autoFocus onClick={() => setOpenedImage(null)}><DeskIcon name="close" /></button>
      <img src={openedImage.src} alt={openedImage.name} onClick={(event) => event.stopPropagation()} />
    </div>}
  </article>;
}

// Retained history is immutable by message ID; avoid re-rendering thousands of
// unchanged Markdown messages when one streamed answer advances.
export const MemoMessage = React.memo(Message, (a, b) =>
  a.message === b.message && a.artifactBaseHref === b.artifactBaseHref && a.shareActions === b.shareActions && a.retryText === b.retryText
  && a.selected === b.selected && a.selectionMode === b.selectionMode
  && a.theme === b.theme && a.localPreview === b.localPreview && a.reveal === b.reveal);
