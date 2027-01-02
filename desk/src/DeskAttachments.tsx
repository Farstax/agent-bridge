import React, { useEffect, useRef, useState } from "react";
import type { DeskArtifact, DeskAttachment } from "./types";

export function AttachmentTile({ file, onRemove, compact = false, onPreview }: { file: File; onRemove?: () => void; compact?: boolean; onPreview?: (src: string, name: string) => void }) {
  const image = /\.(png|jpe?g)$/i.test(file.name);
  const [src, setSrc] = useState("");
  useEffect(() => {
    if (!image) return;
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file, image]);
  if (compact) return image
    ? <button type="button" className="message-image-thumb" aria-label={"View " + file.name}
        onClick={(event) => { event.stopPropagation(); if (src) onPreview?.(src, file.name); }} disabled={!src}>
        {src && <img src={src} alt="" />}
      </button>
    : <span className="message-document-thumb" role="img" aria-label={file.name} title={file.name}>▧</span>;
  return <span className="file-chip" aria-label={file.name}>
    {image && src ? <img className="file-thumbnail" src={src} alt={file.name} /> : <span aria-hidden="true">▧</span>}
    <span className="file-chip-name">{file.name}</span>
    {!image && <small>{(file.size / 1024).toFixed(0)} KB</small>}
    {onRemove && <button type="button" aria-label={`Remove ${file.name}`} onClick={onRemove}>×</button>}
  </span>;
}

function attachmentSize(size: number): string {
  if (size < 1000) return size + " B";
  const unit = size >= 1_000_000 ? " MB" : " KB";
  return (size / (unit === " MB" ? 1_000_000 : 1000)).toFixed(1).replace(/\.0$/, "") + unit;
}

export function HistoryAttachmentChip({ attachment }: { attachment: DeskAttachment }) {
  return <span className="message-file-chip">
    <span>{attachment.name} · {attachmentSize(attachment.size)}</span>
    <small>{attachment.mimeType}</small>
  </span>;
}

export const ArtifactVisibilityContext = React.createContext(0);

export type ArtifactShareActionsProps = { href: string; canPublish: boolean; name: string };
export type ArtifactShareActionsComponent = React.ComponentType<ArtifactShareActionsProps>;

export function GeneratedArtifact({ artifact, href, shareActions: ShareActions }: { artifact: DeskArtifact; href: string; shareActions?: ArtifactShareActionsComponent }) {
  const visibleAt = React.useContext(ArtifactVisibilityContext);
  const [unavailable, setUnavailable] = useState<"expired" | "evicted">();
  const [, setObservedAt] = useState(Date.now);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const image = /^image\/(?:svg\+xml|png|jpeg|gif|webp)$/.test(artifact.mimeType);
  const availability = () => {
    const expires = Date.parse(artifact.expiresAt);
    return artifact.availability ?? unavailable ?? (!Number.isFinite(expires) || expires <= Math.max(visibleAt, Date.now()) ? "expired" : undefined);
  };
  const gone = availability();
  function observeAvailability() {
    setObservedAt(Date.now());
    return availability();
  }
  useEffect(() => {
    const read = new AbortController();
    controller.current = read;
    return () => { read.abort(); };
  }, [href]);

  async function recordGone(response: Response, signal: AbortSignal) {
    if (response.status !== 410) return false;
    const error = await response.json().catch(() => null) as { error?: unknown } | null;
    if (!signal.aborted) setUnavailable(error?.error === "artifact_evicted" ? "evicted" : "expired");
    return true;
  }
  async function checkPreviewFailure() {
    setPreviewFailed(true);
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || observeAvailability()) return;
    try {
      // The image element cannot inspect its response status. Check only after
      // an actual preview failure; never save the error response or duplicate good previews.
      const response = await fetch(href + "?preview=1", { signal, cache: "no-store", redirect: "error" });
      if (!await recordGone(response, signal)) await response.body?.cancel();
    } catch { /* The existing preview-unavailable fallback is truthful. */ }
  }
  async function download() {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || downloading || observeAvailability()) return;
    setDownloading(true);
    setDownloadFailed(false);
    try {
      const response = await fetch(href, { signal, cache: "no-store", redirect: "error" });
      if (await recordGone(response, signal)) return;
      if (response.status !== 200 || !response.headers.get("Content-Disposition")?.startsWith("attachment;")) {
        await response.body?.cancel();
        throw new Error("Artifact download unavailable");
      }
      const blob = await response.blob();
      if (blob.size !== artifact.size) throw new Error("Artifact changed");
      if (signal.aborted || observeAvailability()) return;
      // Never navigate to executable uploaded/generated HTML via a same-origin
      // Blob URL. Save the verified response as binary only, then release it.
      const url = URL.createObjectURL(blob.slice(0, blob.size, "application/octet-stream"));
      const link = document.createElement("a");
      link.href = url;
      link.download = artifact.name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { if (!signal.aborted) setDownloadFailed(true); }
    finally { if (!signal.aborted) setDownloading(false); }
  }
  return <div className="desk-artifact">
    {gone ? <span role="status">{artifact.name} is no longer available ({gone === "evicted" ? "removed to free space" : "expired"}).</span> : <>
      {image && !previewFailed && <button type="button" className="desk-artifact-image" disabled={downloading} aria-label={"Download " + artifact.name} onClick={() => void download()}>
        <img src={href + "?preview=1"} loading="lazy" alt={artifact.name} onError={() => void checkPreviewFailure()} />
      </button>}
      {image && previewFailed && <span role="status">Preview unavailable for {artifact.name}.</span>}
      <button type="button" className="text-action" disabled={downloading} onClick={() => void download()}>Download {artifact.name}</button>
      {downloadFailed && <span role="alert">Could not download {artifact.name}. Try again.</span>}
    </>}
    {ShareActions && <ShareActions href={href} canPublish={!gone} name={artifact.name} />}
  </div>;
}
