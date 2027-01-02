import { useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { OutwardReplyReference as DeskReplyReference } from "../../src/outwardReplyReferenceContract";
import type { LocalSubmissionPreview } from "./DeskMessage";
import type { ReplyDraftRecord } from "./replyDraft";
import type { DeskSnapshot, DeskStreamEvent } from "./types";
import { DeskTransportError, isPreAdmissionRetryableDeskFailure, isRecoverableDeskConnectionFailure, type DeskTransport } from "./transport";
import { isDeskPromptAdmitted, isPendingSendReadyForRetry } from "./workstreamState";
import type { createDeskHapticEmitter } from "./haptics";

export const promptFingerprint = (text: string, files: File[], contextId?: string, replyId?: string) =>
  JSON.stringify([text, files.map((file) => [file.name, file.size, file.lastModified, file.type]), contextId, replyId]);
export type PromptOperation = { fingerprint: string; id: string; text: string; draftSourceId: string; editVersion: number; outcomeUnknown?: boolean; evidenceReading?: boolean; replyTarget?: DeskReplyReference; files?: File[]; fileCount?: number };

export type EarlySend = { workspaceId: string; targetId: string; text: string; files: File[]; operationId: string; contextId?: string; replyTarget?: DeskReplyReference; waitForSnapshotVersion?: number };

type PromptDispatchState = {
  promptOperations: RefObject<Map<string, PromptOperation>>;
  inflight: RefObject<Map<string, number>>;
  draftEdits: RefObject<Map<string, number>>;
  sendingRef: RefObject<Set<string>>;
  stoppedHapticRuns: RefObject<Map<string, number>>;
  hapticsRef: RefObject<boolean>;
  selectedRef: RefObject<string>;
  reloadPending: RefObject<Set<string>>;
  uncertainPromptOutcome: RefObject<Set<string>>;
  transientFailureSince: RefObject<number | null>;
  snapshotVersionRef: RefObject<number>;
  earlySendRef: RefObject<EarlySend | null>;
};
type PromptDispatchEffects = {
  hydrateReplyOperation: (id: string) => PromptOperation | undefined;
  reconcileReplyEvidence: (id: string) => void;
  storeReplyDraft: (id: string, record: ReplyDraftRecord) => void;
  readReplyDraft: (id: string) => ReplyDraftRecord;
  clearReplyOperation: (id: string, operationId: string) => void;
  acknowledgeReply: (id: string, operation: PromptOperation) => void;
  readDraft: (id: string) => string;
  storeDraft: (id: string, value: string) => void;
  clearVisibleSubmission: (text: string, files: File[]) => void;
  setError: (value: string) => void;
  setLocalPreviews: Dispatch<SetStateAction<Record<string, LocalSubmissionPreview>>>;
  setSending: (value: Set<string>) => void;
  setErrorCode: (value: string) => void;
  setRolloutNotice: (value: null) => void;
  setEarlySend: (value: EarlySend) => void;
  setSnapshot: Dispatch<SetStateAction<DeskSnapshot | null>>;
  setDraft: Dispatch<SetStateAction<string>>;
  setFiles: Dispatch<SetStateAction<File[]>>;
  setRejectedSubmission: (value: { workstreamId: string; text: string; files: File[]; replyTarget?: DeskReplyReference }) => void;
  receiveStreamEvent: (id: string) => (event: DeskStreamEvent) => void;
  vibrate: ReturnType<typeof createDeskHapticEmitter>;
  handleFailure: (cause: unknown) => void;
  loadHistory: (id: string, force?: boolean) => Promise<void>;
  refresh: () => Promise<void>;
};

/** Existing admission, acknowledgement, retry and settlement of one explicit local Send. */
export function createDeskPromptDispatch(workspaceId: string, transport: Pick<DeskTransport, "prompt" | "readRequestEvidence">,
  { promptOperations, inflight, draftEdits, sendingRef, stoppedHapticRuns, hapticsRef, selectedRef, reloadPending,
    uncertainPromptOutcome, transientFailureSince, snapshotVersionRef, earlySendRef }: PromptDispatchState,
  { hydrateReplyOperation, reconcileReplyEvidence, storeReplyDraft, readReplyDraft, clearReplyOperation, acknowledgeReply, readDraft, storeDraft,
    clearVisibleSubmission, setError, setLocalPreviews, setSending, setErrorCode, setRolloutNotice, setEarlySend, setSnapshot,
    setDraft, setFiles, setRejectedSubmission, receiveStreamEvent, vibrate, handleFailure, loadHistory, refresh }: PromptDispatchEffects,
) {
  const submitPrompt = (workstreamId: string, text: string, selectedFiles: File[], pendingOperationId?: string, draftSourceId = workstreamId, clearOnDispatch = true, contextId?: string, selectedReply?: DeskReplyReference) => {
    hydrateReplyOperation(workstreamId);
    let operation = promptOperations.current.get(workstreamId);
    // A restored or interrupted local operation may outlive Core's retained
    // receipt. Even an identical draft (or removed quote) can never replay it.
    if (transport.readRequestEvidence && operation?.replyTarget && operation.outcomeUnknown) {
      reconcileReplyEvidence(workstreamId);
      return;
    }
    const fingerprint = promptFingerprint(text, selectedFiles, contextId, selectedReply?.id);
    // A second click on an unchanged draft is not a new request.
    if (operation?.replyTarget && operation.outcomeUnknown && operation.fileCount && !operation.files && selectedFiles.length === 0) {
      setError("The earlier reply may already have been accepted. Its attachment bytes are not kept after reload; inspect the retained history before reattaching or retrying."); return;
    }
    if (operation?.replyTarget && operation.fingerprint !== fingerprint) {
      setError("The previous reply may already have been accepted. Refresh its history before sending a different message; the draft is preserved."); return;
    }
    if (operation?.replyTarget && inflight.current.has(workstreamId)) return;
    if (operation?.fingerprint === fingerprint && !pendingOperationId
      && (!operation.replyTarget || !operation.outcomeUnknown)) return;
    if (!operation || operation.fingerprint !== fingerprint) {
      operation = { fingerprint, id: pendingOperationId ?? crypto.randomUUID(), text,
        draftSourceId, editVersion: draftEdits.current.get(draftSourceId) ?? 0,
        ...(selectedReply ? { replyTarget: selectedReply, files: selectedFiles, fileCount: selectedFiles.length } : {}) };
      promptOperations.current.set(workstreamId, operation);
      if (selectedReply) storeReplyDraft(workstreamId, { ...readReplyDraft(workstreamId), operation: { id: operation.id, fingerprint, text, replyTarget: selectedReply, fileCount: selectedFiles.length } });
    }
    if (operation.replyTarget) { operation.outcomeUnknown = false; operation.files = selectedFiles; }
    if (selectedFiles.length) setLocalPreviews((previous) => Object.fromEntries(
      Object.entries({ ...previous, [`user-${operation.id}`]: { workspaceId, workstreamId, text, files: selectedFiles } }).slice(-10)));
    const draftEditVersion = draftEdits.current.get(draftSourceId) ?? 0;
    if (clearOnDispatch && !selectedReply) clearVisibleSubmission(text, selectedFiles);
    inflight.current.set(workstreamId, (inflight.current.get(workstreamId) ?? 0) + 1);
    sendingRef.current = new Set(sendingRef.current).add(workstreamId);
    setSending(sendingRef.current); setError(""); setErrorCode("");
    // An acknowledgement retires only the *saved* submitted draft. Never clear
    // a newer draft, even if the user retyped exactly the same text.
    const clearSubmitted = () => {
      if (operation!.replyTarget) { acknowledgeReply(workstreamId, operation!); return; }
      if ((draftEdits.current.get(draftSourceId) ?? 0) === draftEditVersion
        && readDraft(draftSourceId).trim() === text) storeDraft(draftSourceId, "");
    };
    let accepted = false;
    let queuedAcceptance = false;
    let verifiedFinalReply = false;
    let cancelled = false;
    let failed = false;
    const assistantLengths = new Map<string, number>();
    const stopToken = stoppedHapticRuns.current.get(workstreamId) ?? 0;
    const canHaptic = () => hapticsRef.current && selectedRef.current === workstreamId
      && (stoppedHapticRuns.current.get(workstreamId) ?? 0) === stopToken;
    const listen = receiveStreamEvent(workstreamId);
    const onEvent = (event: DeskStreamEvent) => {
      listen(event);
      if (event.type === "status" && event.queueAccepted && event.status !== "running") queuedAcceptance = true;
      if (event.type === "status" && (event.status === "cancelled" || event.status === "expired")) cancelled = true;
      if (event.type === "status" && event.status === "failed") failed = true;
      if (event.type === "message" && event.message.role === "assistant") {
        const { id, text: reply, state } = event.message;
        const previous = assistantLengths.get(id) ?? 0;
        if (reply.length > previous && state !== "complete" && state !== "failed" && state !== "cancelled" && !cancelled && !failed && canHaptic()) vibrate("stream", true);
        assistantLengths.set(id, Math.max(previous, reply.length));
        if (state === "complete" && (reply.length > 0 || Boolean(event.message.artifacts?.length))) verifiedFinalReply = true;
      }
      if (!accepted && isDeskPromptAdmitted(event) && (!operation!.replyTarget || event.type !== "message" || event.message.replyTo?.id === operation!.replyTarget.id)) {
        accepted = true;
        // The duplicate-click guard covers only an unadmitted submission. An
        // admitted prompt's stream stays open for the whole Run, so an identical
        // follow-up (e.g. a second "Done") is a new request for Bridge's busy mode.
        clearSubmitted();
        if (!operation!.replyTarget && promptOperations.current.get(workstreamId)?.id === operation!.id) promptOperations.current.delete(workstreamId);
        if (canHaptic()) vibrate("send", true);
      }
    };
    receiveStreamEvent(workstreamId)({ type: "message", message: { id: `user-${operation.id}`, role: "user", text: text || selectedFiles.map((file) => file.name).join(", "), createdAt: new Date().toISOString(), state: "pending", submittedAttachments: selectedFiles.length, ...(selectedReply ? { replyTo: selectedReply } : {}) } });
    void transport.prompt(workstreamId, text, selectedFiles, operation.id, onEvent, contextId, selectedReply?.id)
      .then(() => {
        // Successful stream termination, a live assistant reply, and local admission
        // together establish completion; a bare SSE "complete" or history does not.
        if (accepted && verifiedFinalReply && !queuedAcceptance && !cancelled && !failed && canHaptic()) vibrate("complete", true);
        if (accepted) {
          if (promptOperations.current.get(workstreamId)?.id === operation!.id) promptOperations.current.delete(workstreamId);
          return;
        }
        // An SSE close or a completed HTTP request isn't a Bridge receipt.
        // Keep the submitted draft and ID until history proves the outcome.
        reloadPending.current.add(workstreamId);
        uncertainPromptOutcome.current.add(workstreamId);
        if (operation!.replyTarget) operation!.outcomeUnknown = true;
      })
      .catch((cause) => {
        // Unknown delivery and interrupted transports are not confirmed failures.
        const incomplete = isRecoverableDeskConnectionFailure(cause)
          || (cause instanceof DeskTransportError
            && (cause.code === "prompt_already_accepted_refresh_history" || cause.code === "prompt_outcome_unknown"));
        if (!incomplete && !isPreAdmissionRetryableDeskFailure(cause) && !cancelled && canHaptic()) vibrate("error", true);
        // Bridge may hold this prompt: a reload must not offer it as unsent.
        if (cause instanceof DeskTransportError && cause.code === "prompt_outcome_unknown") {
          if (!operation!.replyTarget) clearSubmitted();
          operation!.outcomeUnknown = true;
        }
        // A stream error after acknowledgement must still reconcile unknown
        // delivery, but must never restore an already accepted prompt.
        if (!accepted && isPreAdmissionRetryableDeskFailure(cause)) {
          // Explicitly before admission: safe to retry the exact operation ID
          // through the one existing local pending-send slot once the next
          // live status poll succeeds. This is distinct from a severed
          // connection after admission, which must reconcile history and must
          // never be blindly replayed.
          transientFailureSince.current ??= Date.now();
          if (cause instanceof DeskTransportError && cause.code === "workspace_rollout_in_progress") handleFailure(cause);
          else setRolloutNotice(null);
          const pending: EarlySend = {
            workspaceId, targetId: workstreamId, text, files: selectedFiles, operationId: operation!.id,
            ...(contextId ? { contextId } : {}),
            ...(selectedReply ? { replyTarget: selectedReply } : {}),
            waitForSnapshotVersion: snapshotVersionRef.current + 1,
          };
          if (!earlySendRef.current) {
            earlySendRef.current = pending;
            setEarlySend(pending);
          }
          setSnapshot((previous) => previous && ({ ...previous, workstreams: previous.workstreams.map((item) =>
            item.id === workstreamId ? { ...item, messages: item.messages.filter((message) => message.id !== `user-${operation!.id}`) } : item) }));
          setLocalPreviews((previous) => { const next = { ...previous }; delete next[`user-${operation!.id}`]; return next; });
          return;
        }
        if (accepted && !incomplete) { handleFailure(cause); return; }
        if (incomplete) {
          // An interrupted HTTP/SSE request cannot prove that Bridge rejected
          // the operation. Keep the stable ID and pending turn until the
          // authoritative history and status resolve it; never replay blindly.
          reloadPending.current.add(workstreamId);
          uncertainPromptOutcome.current.add(workstreamId);
          if (operation!.replyTarget) operation!.outcomeUnknown = true;
        }
        if (!incomplete && operation!.replyTarget) clearReplyOperation(workstreamId, operation!.id);
        if (!incomplete && promptOperations.current.get(workstreamId)?.id === operation!.id) promptOperations.current.delete(workstreamId);
        if (!incomplete) {
          setLocalPreviews((previous) => { const next = { ...previous }; delete next[`user-${operation!.id}`]; return next; });
          // Rejection is definitive: drop the optimistic turn and restore the
          // captured submission without overwriting a message typed since Send.
          setSnapshot((previous) => previous && ({ ...previous, workstreams: previous.workstreams.map((item) => item.id === workstreamId ? { ...item, messages: item.messages.filter((message) => message.id !== `user-${operation!.id}`) } : item) }));
          const unchanged = (draftEdits.current.get(draftSourceId) ?? 0) === draftEditVersion;
          if (unchanged && (!readDraft(draftSourceId) || readDraft(draftSourceId).trim() === text)) {
            const restoreId = draftSourceId || workstreamId;
            storeDraft(restoreId, text);
            if (restoreId !== draftSourceId && readDraft(draftSourceId).trim() === text) storeDraft(draftSourceId, "");
            if (selectedRef.current === workstreamId) {
              setDraft((value) => value || text);
              setFiles((value) => value.length ? value : selectedFiles);
            }
          } else {
            setRejectedSubmission({ workstreamId, text, files: selectedFiles, replyTarget: selectedReply });
          }
        }
        handleFailure(cause);
      })
      .finally(() => {
        // Another accepted follow-up may still be streaming on this Workstream.
        const remaining = (inflight.current.get(workstreamId) ?? 1) - 1;
        if (remaining > 0) { inflight.current.set(workstreamId, remaining); return; }
        inflight.current.delete(workstreamId);
        const next = new Set(sendingRef.current); next.delete(workstreamId);
        sendingRef.current = next; setSending(next);
        const refreshAfterAcceptance = queuedAcceptance ? refresh() : loadHistory(workstreamId, true).then(() => refresh());
        void refreshAfterAcceptance.catch(handleFailure);
      });
  };
  return submitPrompt;
}

/** Dispatch the existing single held submission once the snapshot makes it eligible. */
export function useDeskPendingSend(snapshot: DeskSnapshot | null, snapshotVersion: number, earlySend: EarlySend | null, busy: boolean, firstUse: boolean, workspaceId: string,
  { earlySendRef, unresolvedDraft, createdId, selectedRef, cancelEarlySend, setError, submitPrompt, perform, createdWorkstream, storeDraft, setDraft, changeDraft }: {
    earlySendRef: RefObject<EarlySend | null>; unresolvedDraft: RefObject<boolean>; createdId: RefObject<string>; selectedRef: RefObject<string>;
    cancelEarlySend: (preserve?: boolean) => void; setError: (value: string) => void;
    submitPrompt: ReturnType<typeof createDeskPromptDispatch>;
    perform: (work: () => Promise<string>, action: { doing: string; done: string }) => Promise<string | undefined>;
    createdWorkstream: () => Promise<string>; storeDraft: (id: string, value: string) => void;
    setDraft: Dispatch<SetStateAction<string>>; changeDraft: (value: string, id?: string) => void;
  },
) {
  useEffect(() => {
    const pending = earlySendRef.current;
    if (!pending || !snapshot || firstUse || busy) return;
    if (pending.workspaceId !== workspaceId) { cancelEarlySend(); return; }
    if (!isPendingSendReadyForRetry(pending.waitForSnapshotVersion, snapshotVersion)) return;
    if (!snapshot.access?.canStart) {
      cancelEarlySend(true); setError("Message not sent: this workspace cannot start a Run. Your draft is preserved."); return;
    }
    if (pending.targetId && !snapshot.workstreams.some((item) => item.id === pending.targetId && !item.archived)) {
      cancelEarlySend(true); setError("Message not sent: the intended Workstream is unavailable. Your draft is preserved."); return;
    }
    // An empty saved selection means it was not yet resolved, not an explicit
    // request to create a new Workstream. Match the warm Desk fallback.
    const targetId = pending.targetId || snapshot.workstreams.find((item) => !item.archived)?.id || "";
    if (!targetId && !snapshot.access.canManage) {
      cancelEarlySend(true); setError("Message not sent: you cannot create a Workstream. Your draft is preserved."); return;
    }
    // Clear before dispatch; only submitPrompt owns the stable operation and recovery.
    cancelEarlySend();
    if (targetId) {
      if (!pending.targetId) unresolvedDraft.current = false;
      submitPrompt(targetId, pending.text, pending.files, pending.operationId, pending.targetId || "", true, pending.contextId, pending.replyTarget);
    } else {
      createdId.current = "";
      void perform(createdWorkstream, { doing: "Creating Workstream", done: "Workstream created" }).then((id) => {
        if (id) {
          storeDraft("", ""); storeDraft(id, pending.text);
          if (selectedRef.current === id) setDraft(pending.text);
          submitPrompt(id, pending.text, pending.files, pending.operationId, id, true, pending.contextId, pending.replyTarget);
        } else if (createdId.current) {
          storeDraft("", ""); changeDraft(pending.text, createdId.current);
        }
      });
    }
  }, [snapshot, snapshotVersion, earlySend, busy, firstUse, workspaceId]);
}
