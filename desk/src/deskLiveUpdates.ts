import { useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import { DeskTransportError, type DeskTransport } from "./transport";
import { nextInterim, type InterimState } from "./interimCommentary";
import { FALLBACK_NOTICE_DURATION_MS, providerFallbackNotice } from "./providerFallbackNotice";
import { applyDeskStreamEvent, isHiddenCollaborationMessage } from "./workstreamState";
import type { LocalSubmissionPreview } from "./DeskMessage";
import type { DeskSnapshot, DeskStreamEvent, WorkstreamStatus } from "./types";

type RunNotice = { workstreamId: string; kind: "fallback" | "capacity"; text: string };
type LiveState = {
  selectedRef: RefObject<string>;
  interimOnRef: RefObject<boolean>;
  interimRef: RefObject<InterimState | null>;
  answerPreviewVisible: RefObject<boolean>;
  runNoticeTimer: RefObject<number | null>;
};
type LiveEffects = {
  onStreamEvent: (id: string, event: DeskStreamEvent) => void;
  updateInterim: (state: InterimState | null) => void;
  settleInterim: () => void;
  setRevealId: (id: string | null) => void;
  clearRunNoticeTimer: () => void;
  setRunNotice: Dispatch<SetStateAction<RunNotice | null>>;
  setLocalPreviews: Dispatch<SetStateAction<Record<string, LocalSubmissionPreview>>>;
  setSnapshot: Dispatch<SetStateAction<DeskSnapshot | null>>;
};

/** Live-only presentation and retained projection for the existing stream receiver. */
export function createDeskLiveReceiver(workspaceId: string,
  { selectedRef, interimOnRef, interimRef, answerPreviewVisible, runNoticeTimer }: LiveState,
  { onStreamEvent, updateInterim, settleInterim, setRevealId, clearRunNoticeTimer, setRunNotice, setLocalPreviews, setSnapshot }: LiveEffects,
) {
  const receiveStreamEvent = (workstreamId: string) => (event: DeskStreamEvent) => {
    onStreamEvent(workstreamId, event);
    if (event.type === "commentary" || event.type === "commentary_clear") {
      // Commentary is transient; suppress late updates after answer preview starts.
      if (selectedRef.current === workstreamId && interimOnRef.current
        && (event.type === "commentary_clear" || !answerPreviewVisible.current)) {
        updateInterim(nextInterim(interimRef.current, workstreamId, event));
      }
      return;
    }
    if (selectedRef.current === workstreamId) {
      if (event.type === "message" && event.message.role === "assistant" && !isHiddenCollaborationMessage(event.message)) {
        const visible = Boolean(event.message.text.trim()) || Boolean(event.message.artifacts?.length);
        if (visible && !answerPreviewVisible.current && interimRef.current?.workstreamId === workstreamId) {
          setRevealId(event.message.id);
        }
        answerPreviewVisible.current = visible; // Empty preview-reset permits later commentary.
        if (visible) settleInterim();
        else setRevealId(null);
      } else if (event.type === "message" && event.message.role === "user") {
        // A queued user prompt does not end the currently streaming assistant preview.
        setRevealId(null);
      } else if (event.type === "complete" || event.type === "error"
        || (event.type === "status" && event.status !== "running")) {
        answerPreviewVisible.current = false;
        settleInterim();
      }
    }
    if (event.type === "provider_fallback") {
      if (selectedRef.current !== workstreamId) return;
      clearRunNoticeTimer();
      setRunNotice({ workstreamId, kind: "fallback", text: providerFallbackNotice(event) });
      runNoticeTimer.current = window.setTimeout(() => {
        runNoticeTimer.current = null;
        setRunNotice((notice) => notice?.workstreamId === workstreamId && notice.kind === "fallback" ? null : notice);
      }, FALLBACK_NOTICE_DURATION_MS);
      return; // Live notification only: do not mutate the conversation snapshot.
    } else if (selectedRef.current === workstreamId && event.type === "status") {
      if (event.status === "waiting" && event.capacityDeferred === true) {
        clearRunNoticeTimer();
        setRunNotice({ workstreamId, kind: "capacity", text: "Waiting for AI provider capacity. All eligible fallbacks have been tried; your task will resume automatically." });
      } else if (event.status !== "running") {
        clearRunNoticeTimer();
        setRunNotice(null);
      } else {
        setRunNotice((notice) => notice?.kind === "capacity" ? null : notice);
      }
    }
    if (event.type === "message" && event.message.role === "user" && event.verifiedUser && event.operationId) {
      const optimisticId = `user-${event.operationId}`;
      setLocalPreviews((previous) => {
        const preview = previous[optimisticId];
        if (!preview || preview.workspaceId !== workspaceId || preview.workstreamId !== workstreamId) return previous;
        const next = { ...previous, [event.message.id]: preview };
        delete next[optimisticId];
        return next;
      });
    }
    setSnapshot(previous => applyDeskStreamEvent(previous, workstreamId, event));
  };

  return receiveStreamEvent;
}

/** Reattach only to the selected running Workstream without a local Send stream. */
export function useDeskLiveResume(id: string | undefined, status: WorkstreamStatus | undefined, sending: boolean,
  transport: Pick<DeskTransport, "resume">,
  { settleInterim, receiveStreamEvent, setResuming, loadHistory, refresh, handleFailure }: {
    settleInterim: () => void;
    receiveStreamEvent: (id: string) => (event: DeskStreamEvent) => void;
    setResuming: Dispatch<SetStateAction<AbortController | null>>;
    loadHistory: (id: string, force?: boolean) => Promise<void>;
    refresh: () => Promise<void>;
    handleFailure: (cause: unknown) => void;
  },
) {
  useEffect(() => {
    if (id === undefined || status !== "running" || sending) return;
    const controller = new AbortController();
    // A dropped connection retries a few times; the list and history then reconcile.
    const attach = async () => {
      for (let attempt = 0; attempt < 5 && !controller.signal.aborted; attempt += 1) {
        // Commentary is deliberately absent from SSE replay. Clear this tab's
        // last live-only text before attaching so a missed clear cannot linger.
        settleInterim();
        try {
          setResuming(controller);
          // Only an active HTTP resume attempt slows the list poll, not a detached Run.
          try { await transport.resume(id, receiveStreamEvent(id), controller.signal); return; }
          finally { setResuming(active => active === controller ? null : active); }
        } catch (cause) {
          if (!(cause instanceof DeskTransportError && cause.status === 0 && cause.code !== "prompt_outcome_unknown") || attempt === 4) throw cause;
          await new Promise((resolve) => window.setTimeout(resolve, 2000));
        }
      }
    };
    void attach()
      .then(() => { if (!controller.signal.aborted) return loadHistory(id, true).then(() => refresh()); })
      .catch((cause) => { if (!controller.signal.aborted) handleFailure(cause); });
    return () => {
      controller.abort();
      setResuming(active => active === controller ? null : active);
    };
  }, [id, status, sending, transport]);
}
