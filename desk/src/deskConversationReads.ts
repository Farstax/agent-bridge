import type { Dispatch, RefObject, SetStateAction } from "react";
import { DeskTransportError, type DeskTransport } from "./transport";
import { applyHistory, applyPagedHistory, mergeWorkstreamList } from "./workstreamState";
import type { DeskMessage, DeskSnapshot, Provider } from "./types";

export function clearSnapshotContext(snapshot: DeskSnapshot, targets: ReadonlyArray<{ id: string; provider?: Provider }>): DeskSnapshot {
  if (!targets.length) return snapshot;
  return { ...snapshot, workstreams: snapshot.workstreams.map(item => targets.some(target =>
    target.id === item.id && (!target.provider || target.provider === item.provider)) ? { ...item, context: null } : item) };
}

type HistoryPage = { cursor: number | null; hasMore: boolean; paged: boolean; turnCount?: number };

// These are the App's existing read leases and transcript cache. Keep request
// reconciliation here; the App still owns visible state, admission/creation
// bookkeeping and presentation-specific responses to authoritative readback.
type DeskReadState = {
  mounted: RefObject<boolean>;
  selectedRef: RefObject<string>;
  sendingRef: RefObject<Set<string>>;
  snapshotRef: RefObject<DeskSnapshot | null>;
  loadedHistory: RefObject<Set<string>>;
  historyRequest: RefObject<Map<string, Promise<void>>>;
  historyPages: RefObject<Map<string, HistoryPage>>;
  olderRequests: RefObject<Set<string>>;
  reloadPending: RefObject<Set<string>>;
  refreshing: RefObject<Promise<void> | null>;
  includeArchivedRef: RefObject<boolean>;
  pendingContextRead: RefObject<Array<{ id: string; provider?: Provider }> | null>;
};
type DeskReadCallbacks = {
  setSnapshot: Dispatch<SetStateAction<DeskSnapshot | null>>;
  setSelectedId: (id: string) => void;
  noteReadFailure: (cause: unknown) => void;
  handleFailure: (cause: unknown) => void;
  onHistoryDenied: (id: string) => void;
  onWorkspaceDenied: () => void;
  reconcileReplyReadback: (id: string, messages: DeskMessage[]) => void;
  capturePendingReadingInput: () => void;
  onReadback: (data: DeskSnapshot) => void;
};
export function createDeskConversationReads(transport: Pick<DeskTransport, "history" | "snapshot">, firstUse: boolean,
  { mounted, selectedRef, sendingRef, snapshotRef, loadedHistory, historyRequest, historyPages, olderRequests,
    reloadPending, refreshing, includeArchivedRef, pendingContextRead }: DeskReadState,
  { setSnapshot, setSelectedId, noteReadFailure, handleFailure, onHistoryDenied, onWorkspaceDenied, reconcileReplyReadback,
    capturePendingReadingInput, onReadback }: DeskReadCallbacks,
) {
  const readAccessDenied = (cause: unknown) => cause instanceof DeskTransportError && (cause.status === 403 || cause.status === 404);
  const forgetDeniedHistory = (workstreamId: string) => {
    // A known denied/missing Workstream is not a transient read failure.
    // Discard its view (including reply excerpt); only a fresh authorized list
    // may reintroduce the item. An old paged/stream response cannot paint it.
    historyRequest.current.delete(workstreamId); loadedHistory.current.delete(workstreamId);
    historyPages.current.delete(workstreamId); reloadPending.current.delete(workstreamId);
    onHistoryDenied(workstreamId);
    setSnapshot(previous => previous && { ...previous, workstreams: previous.workstreams.filter(item => item.id !== workstreamId) });
  };

  /** Loads one retained transcript; a tab streaming that Workstream keeps its live view. */
  const loadHistory = (workstreamId: string, force = false, admitted?: Promise<boolean>): Promise<void> => {
    if (!mounted.current) return Promise.resolve();
    const pending = historyRequest.current.get(workstreamId);
    if (pending && !force) return pending;
    // The initial read can overlap discovery, but cannot enter the view until
    // the authoritative snapshot confirms the selected Workstream.
    // 20 complete exchanges are about 40 messages; refresh and older reads retain 50.
    const limit = historyPages.current.has(workstreamId) ? undefined : 20;
    const response = transport.history(workstreamId, undefined, limit).then(data => ({ data }), cause => ({ cause }));
    const request: Promise<void> = response.then(async (result) => {
      // A known denial must not wait behind initial discovery or a live stream.
      // A superseded/expired response cannot revoke or replace newer evidence.
      if (mounted.current && historyRequest.current.get(workstreamId) === request && "cause" in result) {
        if (result.cause instanceof DeskTransportError && result.cause.status === 401) throw result.cause;
        if (readAccessDenied(result.cause)) {
          if (selectedRef.current === workstreamId) noteReadFailure(result.cause);
          forgetDeniedHistory(workstreamId); throw result.cause;
        }
      }
      if (admitted && !await admitted) return;
      // A newer read, lost access, navigation or this tab's stream supersedes this response.
      if (!mounted.current || historyRequest.current.get(workstreamId) !== request || sendingRef.current.has(workstreamId)) return;
      if ("cause" in result) {
        if (admitted || selectedRef.current === workstreamId) reloadPending.current.add(workstreamId);
        if (selectedRef.current === workstreamId) noteReadFailure(result.cause);
        throw result.cause;
      }
      const data = result.data;
      reconcileReplyReadback(workstreamId, data.messages);
      // Only an accepted read can resolve a pending retry; superseded reads cannot.
      reloadPending.current.delete(workstreamId);
      loadedHistory.current.add(workstreamId);
      const paged = Number.isSafeInteger(data.turnCount);
      const cached = historyPages.current.get(workstreamId);
      const modeChanged = cached !== undefined && cached.paged !== paged;
      const reset = paged && cached?.paged && cached.turnCount !== undefined
        && data.turnCount! < cached.turnCount;
      if (!cached || modeChanged || reset) {
        historyPages.current.set(workstreamId, { cursor: data.nextCursor, hasMore: data.hasMore, paged, turnCount: data.turnCount });
      } else if (paged) {
        historyPages.current.set(workstreamId, { ...cached, turnCount: data.turnCount });
      }
      setSnapshot((previous) => {
        if (reset || modeChanged) return previous && { ...previous, workstreams: previous.workstreams.map((item) =>
          item.id === workstreamId ? { ...item, messages: data.messages } : item) };
        return paged
          ? applyPagedHistory(previous, workstreamId, data.messages, true, data.status)
          : applyHistory(previous, workstreamId, data.messages, data.status);
      });
    });
    historyRequest.current.set(workstreamId, request);
    const clear = () => { if (historyRequest.current.get(workstreamId) === request) historyRequest.current.delete(workstreamId); };
    void request.then(clear, clear);
    return request;
  };

  const loadOlderHistory = async (workstreamId: string) => {
    const currentPage = historyPages.current.get(workstreamId);
    if (!currentPage?.hasMore || currentPage.cursor === null || olderRequests.current.has(workstreamId)) return;
    const cursor = currentPage.cursor;
    olderRequests.current.add(workstreamId);
    try {
      const page = await transport.history(workstreamId, cursor);
      if (historyPages.current.get(workstreamId)?.cursor !== cursor
        || !Number.isSafeInteger(page.turnCount)) return;
      reconcileReplyReadback(workstreamId, page.messages);
      if (selectedRef.current === workstreamId) capturePendingReadingInput();
      historyPages.current.set(workstreamId, { cursor: page.nextCursor, hasMore: page.hasMore, paged: true, turnCount: page.turnCount });
      setSnapshot((previous) => applyPagedHistory(previous, workstreamId, page.messages, false));
    } catch (cause) {
      if (!mounted.current || historyPages.current.get(workstreamId)?.cursor !== cursor) return;
      if (readAccessDenied(cause)) forgetDeniedHistory(workstreamId);
      if (selectedRef.current === workstreamId) noteReadFailure(cause);
      if (selectedRef.current === workstreamId || (cause instanceof DeskTransportError && cause.status === 401)) handleFailure(cause);
    } finally {
      olderRequests.current.delete(workstreamId);
    }
  };

  // Lightweight status poll (#1385). Bridge status is authoritative unless this
  // tab owns the live stream; transcripts reload only for the selected
  // Workstream when its Run settles.
  const refresh = () => {
    refreshing.current ??= (async () => {
      let admitHistory: ((admitted: boolean) => void) | undefined;
      let initialRead: Promise<void> | undefined;
      let initialAdmitted = false;
      const initialId = !snapshotRef.current && !firstUse
        ? new URL(location.href).searchParams.get("workstream") || selectedRef.current : "";
      try {
        const clearedDuringRead: Array<{ id: string; provider?: Provider }> = [];
        pendingContextRead.current = clearedDuringRead;
        const snapshotRequest = transport.snapshot(includeArchivedRef.current).catch((cause: unknown) => {
          if (mounted.current) noteReadFailure(cause);
          // Access to this Workspace is gone: never keep showing its retained transcripts.
          if (mounted.current && cause instanceof DeskTransportError && (cause.status === 403 || cause.status === 404)) {
            historyRequest.current.clear(); loadedHistory.current.clear(); historyPages.current.clear(); reloadPending.current.clear();
            onWorkspaceDenied();
          }
          throw cause;
        });
        if (initialId) {
          const admitted = new Promise<boolean>(resolve => { admitHistory = resolve; });
          initialRead = loadHistory(initialId, false, admitted);
          void initialRead.catch(handleFailure);
        }
        const data = clearSnapshotContext(await snapshotRequest, clearedDuringRead);
        pendingContextRead.current = null;
        if (!mounted.current) return;
        const merged = mergeWorkstreamList(snapshotRef.current, data, selectedRef.current, sendingRef.current);
        const url = new URL(location.href);
        const returnedId = url.searchParams.get("workstream");
        const redirectTarget = returnedId && data.workstreams.find((item) => item.id === returnedId && !item.archived);
        const selected = redirectTarget ? redirectTarget.id : merged.selected;
        if (redirectTarget) {
          url.searchParams.delete("workstream");
          history.replaceState(history.state, "", url.pathname + url.search + url.hash);
        }
        for (const id of merged.stale) {
          loadedHistory.current.delete(id); historyRequest.current.delete(id);
        }
        // An active-only list omits archived records. If one is restored later,
        // reload its transcript instead of relying on a dropped snapshot's cache.
        const present = new Set(data.workstreams.map(item => item.id));
        for (const item of snapshotRef.current?.workstreams ?? []) {
          if (present.has(item.id)) continue;
          loadedHistory.current.delete(item.id); historyRequest.current.delete(item.id);
          historyPages.current.delete(item.id); reloadPending.current.delete(item.id);
        }
        // Merge again inside the updater so stream events queued meanwhile are kept.
        setSnapshot((previous) => mergeWorkstreamList(previous, data, selectedRef.current, sendingRef.current).snapshot);
        setSelectedId(selected);
        initialAdmitted = selected === initialId && Boolean(selected);
        admitHistory?.(initialAdmitted);
        // A failed reload stays pending, so the next poll retries it.
        if (merged.settled) reloadPending.current.add(merged.selected);
        if (redirectTarget || reloadPending.current.has(selected)) {
          await loadHistory(selected, merged.settled || reloadPending.current.has(selected));
        }
        onReadback(data);
      } finally {
        admitHistory?.(false);
        if (initialRead && !initialAdmitted && historyRequest.current.get(initialId) === initialRead) historyRequest.current.delete(initialId);
        pendingContextRead.current = null;
        refreshing.current = null;
      }
    })();
    return refreshing.current;
  };
  return { loadHistory, loadOlderHistory, refresh };
}
