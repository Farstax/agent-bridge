import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SafeMarkdown } from "./RichMarkdown";
import { DeskIcon } from "./DeskIcon";
import { AttachmentTile, ArtifactVisibilityContext } from "./DeskAttachments";
import { MemoMessage, ReplyQuote, type LocalSubmissionPreview } from "./DeskMessage";
import { trapTab, MenuList, NamePrompt, ActionSheet, SheetItem, CommandPalette } from "./DeskDialogs";
import type { SharedDeskAppProps } from "./DeskSharedHost";
import { forgetWorkspaceViews, recallWorkspaceView, rememberWorkspaceView } from "./workspaceViews";
import { findReadingRow, isAtBottom, latestReadingPosition, measureRetainedRows, placePosition, readingMessageId, readPosition } from "./readingPosition";
import "./style.css";
import { RotateSessionButton } from "./RotateSessionButton";
import { createDeskPromptDispatch, useDeskPendingSend, promptFingerprint, type EarlySend, type PromptOperation } from "./deskPromptDispatch";
import { createDeskConversationReads, clearSnapshotContext } from "./deskConversationReads";
import { createDeskTransport, deskApiPrefix, DESK_TRANSIENT_CONNECTION_CODES, isRecoverableDeskConnectionFailure, DeskTransportError } from "./transport";
import { deskVisibleCommands, effectiveCommandValue, isDeskStopIntent, QUICK_COMMANDS, runDeskSpecialCommand } from "./commands";
import { type SensorObservation } from "./sensors";
import { SensorReportCard } from "./SensorReportCard";
import { deskComposerSessionAction, isDeskPromptAdmitted, isHiddenCollaborationMessage, isWorkstreamRunActive, isDeskStopVisible, pendingDeskContinuations, readinessNotice, selectedConversationText, sortWorkstreamsByActivity } from "./workstreamState";
import { recordVoiceUntilSilence } from "./voiceRecording";
import type { OutwardReplyReference as DeskReplyReference } from "../../src/outwardReplyReferenceContract";
import { createDeskDraftStore } from "./deskDraftStorage";
import { hydrateReplyDraft, type ReplyDraftRecord } from "./replyDraft";
import { WORKSTREAM_SETUP_PROMPT, workstreamSetupUnavailableReason } from "./workstreamSetup";
import type { DeskScheduleAction, DeskRoutine, DeskCommand, DeskCommandResult, DeskMessage, DeskSnapshot, Provider, Workstream, WorkstreamStatus } from "./types";
import { formatActivityTime, formatMessageDate, messageDayKey, parseMessageDate } from "./messageTime";
import { createDeskLiveReceiver, useDeskLiveResume } from "./deskLiveUpdates";
import { cancelDeskHaptic, createDeskHapticEmitter, readDeskHaptics, saveDeskHaptics } from "./haptics";
import { DESK_TEXT_SIZES, readDeskTextSize, saveDeskTextSize, textSizeScale, type DeskTextSize } from "./textSize";
import { readDeskInterimMessages, saveDeskInterimMessages, type InterimState } from "./interimCommentary";
import { addValidAttachments } from "./attachmentLimits";
import { modelTierBadge } from "./modelTier";
import { ModelPicker } from "./ModelPicker";
import { shouldUseGroupedModelPicker } from "./modelPicker";

const CHOICE_CACHE_TTL_MS = 5 * 60_000;
const selectedChoiceToken = (result?: DeskCommandResult) => result?.options?.find(option => option.selected)?.token;

const savedTheme = localStorage.getItem("ab-theme");
document.documentElement.dataset.theme = savedTheme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute("content", document.documentElement.dataset.theme === "dark" ? "#111416" : "#efeee6");

const statusName: Record<WorkstreamStatus, string> = { running: "Run in progress", waiting: "Waiting", expired: "Run expired", attention: "Needs your attention", failed: "Run failed", cancelled: "Run cancelled", queued: "Queued", idle: "Idle" };

function StatusMark({ status, interrupted = false }: { status: WorkstreamStatus; interrupted?: boolean }) {
  const label = interrupted ? "Run interrupted" : statusName[status];
  return <span className={`status-mark status-${status}`} role="img" aria-label={label} title={label} />;
}




export function SharedDeskApp({ workspaceId, readingPositions, apiBaseHref, onSessionEnded, artifactShareActions, navigation, host }: SharedDeskAppProps) {
  const { commandResult, setCommandResult, commandResultRef, sidebarOpen, setSidebarOpen, menu, setMenu,
    menuRef, closeDrawer, closeMenu, closeCommandResult, toggleMenu } = navigation;
  const brandName = host.brandName ?? "Agent Bridge";
  const BrandMark = host.BrandMark;
  const preset = host.preset;
  const transport = useMemo(() => createDeskTransport(workspaceId, apiBaseHref, brandName, host.transportOptions), [workspaceId, apiBaseHref, brandName, host.transportOptions]);
  const firstUse = Boolean(host.setupPending);
  const [snapshot, setSnapshot] = useState<DeskSnapshot | null>(() => recallWorkspaceView(workspaceId)?.snapshot ?? null);
  useEffect(() => {
    // A Workspace with nothing to show (never loaded, or access lost) is revalidated by the server on re-entry.
    if (!snapshot && !firstUse) forgetWorkspaceViews(workspaceId);
    else rememberWorkspaceView(workspaceId, { deskStatus: firstUse ? "ready_to_authenticate" : "ready", snapshot });
  }, [workspaceId, firstUse, snapshot]);
  // Refreshed with every list poll; the gateway and Bridge still decide each request.
  // `canStart` admits new Runs; owner management of Workstreams needs only `canManage`.
  const deskReady = snapshot?.access?.canStart ?? false;
  const canManage = snapshot?.access?.canManage ?? false;
  // Command availability belongs to the selected Workstream/provider, never the prior selection.
  const [commandState, setCommandState] = useState<{ key: string; commands: DeskCommand[]; loading: boolean } | null>(null);
  const choiceCache = useRef(new Map<string, { result: DeskCommandResult; at: number; modelToken?: string }>());
  const choiceGeneration = useRef(0);
  const [, showChoiceChange] = useState(0);
  const choiceRequests = useRef(new Map<string, Promise<DeskCommandResult>>());
  const selectionKey = `desk-workstream:${workspaceId}`;
  const [selectedId, setSelectedId] = useState(() => localStorage.getItem(selectionKey) || "");
  const filesKey = `desk-files:${workspaceId}`;
  const [draft, setDraft] = useState("");
  const [replySelection, setReplySelection] = useState<{ id: string; target?: DeskReplyReference }>();
  const replyDrafts = useRef(new Map<string, ReplyDraftRecord>());
  const { readDraft, storeDraft, replyKeyFor, readReplyDraft, storeReplyDraft } = createDeskDraftStore(workspaceId, replyDrafts.current,
    (id, target) => { if (currentIdRef.current === id) setReplySelection({ id, target }); });
  const [files, setFiles] = useState<File[]>([]);
  const filesRef = useRef(files); filesRef.current = files;
  // At most ten recent in-tab attachment messages; never stored on disk.
  const [localPreviews, setLocalPreviews] = useState<Record<string, LocalSubmissionPreview>>({});
  useEffect(() => { setLocalPreviews({}); }, [workspaceId]);
  // One locally held, unadmitted submission; never a second backend queue.
  const [earlySend, setEarlySend] = useState<EarlySend | null>(null);
  const earlySendRef = useRef<EarlySend | null>(null);
  const [snapshotVersion, setSnapshotVersion] = useState(0);
  const snapshotVersionRef = useRef(0);
  // Text typed before the first snapshot has no resolved Workstream yet.
  const unresolvedDraft = useRef(!selectedId && Boolean(readDraft("")));
  const cancelEarlySend = (restoreComposer = false) => {
    const pending = earlySendRef.current;
    earlySendRef.current = null;
    setEarlySend(null);
    if (pending?.targetId) {
      if (promptOperations.current.get(pending.targetId)?.id === pending.operationId && (!pending.replyTarget || restoreComposer)) promptOperations.current.delete(pending.targetId);
      if (restoreComposer && pending.replyTarget) clearReplyOperation(pending.targetId, pending.operationId);
      setSnapshot((previous) => previous && ({ ...previous, workstreams: previous.workstreams.map((item) =>
        item.id === pending.targetId ? { ...item, messages: item.messages.filter((message) => message.id !== `user-${pending.operationId}`) } : item) }));
      if (restoreComposer && pending.waitForSnapshotVersion !== undefined && selectedRef.current === pending.targetId) {
        if (!draft.trim() && pending.text) changeDraft(pending.text, pending.targetId);
        if (!files.length && pending.files.length) setFiles(pending.files);
      }
    }
  };
  const [lostFiles, setLostFiles] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem(filesKey) || "[]") as string[]; } catch { return []; } });
  const [chosenProvider, setChosenProvider] = useState<Provider | "">("");
  const [note, setNote] = useState<{ kind: "pending" | "ok"; text: string; feedbackWorkstreamId?: string; feedbackProvider?: Provider } | null>(null);
  const copiedNoteTimer = useRef<number | null>(null);
  useEffect(() => () => { if (copiedNoteTimer.current !== null) window.clearTimeout(copiedNoteTimer.current); }, []);
  const [showLatest, setShowLatest] = useState(false);
  const promptOperations = useRef(new Map<string, PromptOperation>());
  const [busy, setBusy] = useState(false);
  const [sessionActionPending, setSessionActionPending] = useState(false);
  const sessionActionInFlight = useRef(false);
  const [sending, setSending] = useState<Set<string>>(() => new Set());
  const [artifactVisibleAt, setArtifactVisibleAt] = useState(Date.now);
  const [resuming, setResuming] = useState<AbortController | null>(null);
  // A rejected Send must remain recoverable when the user has already typed a newer draft.
  const [rejectedSubmission, setRejectedSubmission] = useState<{ workstreamId: string; text: string; files: File[]; replyTarget?: DeskReplyReference } | null>(null);
  const sendingRef = useRef(sending);
  sendingRef.current = sending;
  const [error, setError] = useState("");
  const [errorCode, setErrorCode] = useState("");
  const errorCodeRef = useRef(errorCode);
  errorCodeRef.current = errorCode;
  const transientFailureSince = useRef<number | null>(null);
  const [rolloutNotice, setRolloutNotice] = useState<{ message: string; delayed: boolean } | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const snapshotRef = useRef(snapshot);
  const pendingContextRead = useRef<Array<{ id: string; provider?: Provider }> | null>(null);
  const clearContext = (id: string, provider?: Provider) => {
    const target = { id, provider };
    // Only the poll already in flight can predate this acknowledgement.
    // Later polls are authoritative even if the browser clock is ahead.
    pendingContextRead.current?.push(target);
    setSnapshot(previous => previous && clearSnapshotContext(previous, [target]));
  };
  snapshotRef.current = snapshot;
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  // Live presentation only: neither provider transitions nor capacity labels enter history.
  const [runNotice, setRunNotice] = useState<{ workstreamId: string; kind: "fallback" | "capacity"; text: string } | null>(null);
  const runNoticeTimer = useRef<number | null>(null);
  const clearRunNoticeTimer = () => {
    if (runNoticeTimer.current !== null) window.clearTimeout(runNoticeTimer.current);
    runNoticeTimer.current = null;
  };
  useEffect(() => () => { clearRunNoticeTimer(); }, []);
  useEffect(() => {
    clearRunNoticeTimer();
    setRunNotice(null);
  }, [workspaceId, selectedId]);
  const loadedHistory = useRef(new Set<string>());
  const createdId = useRef("");
  const historyRequest = useRef(new Map<string, Promise<void>>());
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const historyPages = useRef(new Map<string, { cursor: number | null; hasMore: boolean; paged: boolean; turnCount?: number }>());
  const olderRequests = useRef(new Set<string>());
  const displayedWorkstream = useRef("");
  const lastReadingGeometry = useRef<{ top: number; anchor?: { messageId: string; offset: number; height: number } }>({ top: 0 });
  const reloadPending = useRef(new Set<string>());
  // Network loss after admission cannot determine the Run outcome. Only a
  // fresh authoritative status/history readback may classify it as failed.
  const uncertainPromptOutcome = useRef(new Set<string>());
  const refreshing = useRef<Promise<void> | null>(null);

  // Local presentation only: these reports never enter the Bridge conversation or model context.
  const [sensorEvents, setSensorEvents] = useState<Record<string, SensorObservation[]>>({});
  const [sensorMenuState, setSensorMenuState] = useState<{ workstreamId: string; loading: boolean; options: NonNullable<DeskCommandResult["options"]>; error: string } | null>(null);


  const [dark, setDark] = useState(() => localStorage.getItem("ab-theme") === "dark" || (!localStorage.getItem("ab-theme") && matchMedia("(prefers-color-scheme: dark)").matches));
  const [interimOn, setInterimOn] = useState(readDeskInterimMessages);
  const interimOnRef = useRef(interimOn);
  interimOnRef.current = interimOn;
  const [interim, setInterim] = useState<InterimState | null>(null);
  const interimRef = useRef<InterimState | null>(null);
  const answerPreviewVisible = useRef(false);
  const [revealId, setRevealId] = useState<string | null>(null);
  const updateInterim = (next: InterimState | null) => { interimRef.current = next; setInterim(next); };
  const settleInterim = () => updateInterim(null);
  const changeInterim = (enabled: boolean) => {
    interimOnRef.current = enabled;
    setInterimOn(enabled);
    saveDeskInterimMessages(enabled);
    if (!enabled) settleInterim();
  };
  const [textSize, setTextSize] = useState<DeskTextSize>(readDeskTextSize);
  const changeTextSize = (id: DeskTextSize) => { setTextSize(id); saveDeskTextSize(id); };
  const [haptics, setHaptics] = useState(readDeskHaptics);
  const hapticsRef = useRef(haptics);
  hapticsRef.current = haptics;
  const vibrate = useMemo(createDeskHapticEmitter, []);
  const stoppedHapticRuns = useRef(new Map<string, number>());
  const suppressRunHaptics = (id: string) => {
    stoppedHapticRuns.current.set(id, (stoppedHapticRuns.current.get(id) ?? 0) + 1);
    cancelDeskHaptic();
  };
  const changeHaptics = (enabled: boolean) => {
    hapticsRef.current = enabled;
    setHaptics(enabled);
    saveDeskHaptics(enabled);
    if (enabled) vibrate("enable", true);
    else cancelDeskHaptic();
  };
  const [palette, setPalette] = useState(false);
  const [naming, setNaming] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const inflight = useRef(new Map<string, number>());

  const [archiveOpen, setArchiveOpen] = useState(false);
  const showWorkstreamMenu = menu === "workstreams" || Boolean(menu?.startsWith("row:"));
  useEffect(() => { if (!showWorkstreamMenu) setArchiveOpen(false); }, [showWorkstreamMenu]);
  const [scheduleTab, setScheduleTab] = useState<"continuations" | "routines">("continuations");
  const [scheduleError, setScheduleError] = useState("");

  const [renaming, setRenaming] = useState<Workstream | null>(null);
  const settingsOpen = host.settingsOpen;
  const includeArchived = (showWorkstreamMenu && archiveOpen) || Boolean(host.includeArchived);
  const includeArchivedRef = useRef(includeArchived);
  includeArchivedRef.current = includeArchived;
  const [dragging, setDragging] = useState(false);
  const [voiceStatus, setVoiceStatus] = useState<"idle" | "recording" | "transcribing">("idle");
  const voiceController = useRef<AbortController | null>(null);
  const voiceTargetId = useRef<string | null>(null);

  const drawerTrigger = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const workstreams = snapshot?.workstreams.filter((item) => !item.archived) ?? [];
  const archivedWorkstreams = snapshot?.workstreams.filter((item) => item.archived) ?? [];
  const current = workstreams.find((item) => item.id === selectedId) || workstreams[0];
  const artifactBaseHref = current ? `${deskApiPrefix(apiBaseHref)}/api/workstreams/${encodeURIComponent(current.id)}/artifacts` : "";
  // Presentation only: keep receipt projections in authoritative history and reconciliation.
  const visibleMessages = useMemo(() => (current?.messages ?? []).filter((message) => !isHiddenCollaborationMessage(message)), [current?.messages]);
  useEffect(() => {
    // Switching back into a running Workstream must not resurrect commentary over its preview.
    answerPreviewVisible.current = Boolean(current?.status === "running" && visibleMessages.some(
      (message) => message.role === "assistant" && message.state === "pending" && Boolean(message.text.trim()),
    ));
    settleInterim();
    setRevealId(null);
  }, [current?.id]);
  // Show a separator only at actual local-day changes in visible conversation turns.
  const dateDividers = new Map<string, string>();
  let previousDay: string | null = null;
  for (const message of visibleMessages) {
    if (message.role !== "user" && (message.role !== "assistant" || message.state !== "complete")) continue;
    const day = messageDayKey(message.createdAt);
    if (!day || day === previousDay) continue;
    const label = formatMessageDate(message.createdAt);
    if (label) dateDividers.set(message.id, label);
    previousDay = day;
  }
  const sensorEventsForCurrent = sensorEvents[current?.id ?? ""] ?? [];
  const currentProviderAvailable = snapshot?.providers.find((item) => item.id === current?.provider)?.available;
  const commandsKey = current ? `${current.id}:${current.provider}:${current.status}:${currentProviderAvailable === true}` : "";
  const commands = commandState?.key === commandsKey ? commandState.commands : [];
  const commandsLoading = Boolean(current) && (commandState?.key !== commandsKey || commandState.loading);
  // A targeted observation is useful only for its requested Workstream/provider.
  // Effort is additionally fenced to the selected model's opaque option token.
  const cachedChoice = (id: string, provider: Provider, command: string) => {
    const entry = choiceCache.current.get(`${id}:${provider}:${command}`);
    if (!entry?.result.choiceContext) return entry;
    if (!snapshotRef.current?.providerChoiceReads || !snapshotRef.current.providers.some(item => item.id === provider && item.available)
      || Date.now() - entry.at >= CHOICE_CACHE_TTL_MS) return undefined;
    if (command === "/effort") {
      const model = choiceCache.current.get(`${id}:${provider}:/models`);
      if (!model || Date.now() - model.at >= CHOICE_CACHE_TTL_MS || !entry.modelToken || selectedChoiceToken(model.result) !== entry.modelToken
        || (model?.result.choiceContext && model.result.choiceContext.model !== entry.result.choiceContext.model)) return undefined;
    }
    return entry;
  };
  const choiceRequestKey = (id: string, provider: Provider, command: string, targeted: boolean) =>
    `${choiceGeneration.current}:${id}:${provider}:${command}:${targeted ? "observed" : "selected"}`;
  // Reuse the same choice cache. A speculative miss can never satisfy a
  // foreground selected-provider request, even while the read is in flight.
  const requestChoice = (id: string, provider: Provider, command: string, revalidate = false, targeted = false): Promise<DeskCommandResult> => {
    const generation = choiceGeneration.current;
    const key = `${id}:${provider}:${command}`;
    const initialEntry = choiceCache.current.get(key);
    const cached = cachedChoice(id, provider, command);
    const staleChoice = !targeted && (command === "/models" || command === "/effort") ? cached : undefined;
    if (cached && Date.now() - cached.at < CHOICE_CACHE_TTL_MS && (!targeted || cached.result.choiceContext)) return Promise.resolve(cached.result);
    const requestKey = choiceRequestKey(id, provider, command, targeted);
    const inFlight = choiceRequests.current.get(requestKey);
    if (inFlight) return staleChoice && !revalidate ? Promise.resolve(staleChoice.result) : inFlight;
    const observedModel = targeted && command === "/effort" ? cachedChoice(id, provider, "/models")?.result : undefined;
    const modelToken = selectedChoiceToken(observedModel);
    const request = transport.runCommand(id, command, {}, targeted ? provider : undefined).then((result) => {
      const latest = snapshotRef.current;
      const workstream = latest?.workstreams.find(item => item.id === id);
      if (!mounted.current || generation !== choiceGeneration.current || !workstream) return result;
      if (targeted) {
        const context = result.choiceContext;
        if (choiceCache.current.get(key) !== initialEntry || !latest?.providerChoiceReads || !latest.providers.some(item => item.id === provider && item.available)
          || context?.provider !== provider || context.status !== "observed" || !result.options?.length
          || typeof context.observedAt !== "number" || !Number.isSafeInteger(context.observedAt) || context.observedAt <= 0
          || (context.model !== null && (typeof context.model !== "string" || !context.model))) return result;
        if (command === "/effort" && (!modelToken || !context.model || context.model !== observedModel?.choiceContext?.model
          || selectedChoiceToken(cachedChoice(id, provider, "/models")?.result) !== modelToken
          || cachedChoice(id, provider, "/models")?.result.choiceContext?.model !== context.model)) return result;
        choiceCache.current.set(key, { result, at: Date.now(), ...(command === "/effort" ? { modelToken } : {}) });
      } else if (workstream.provider === provider) {
        if (result.options?.length || result.effectiveValue) choiceCache.current.set(key, { result, at: Date.now() });
        else choiceCache.current.delete(key);
        if (staleChoice) setCommandResult(previous => previous && previous.result === staleChoice.result
          && selectedRef.current === id ? { ...previous, result } : previous);
      } else return result;
      if (command === "/models" && cached
        && (selectedChoiceToken(cached.result) !== selectedChoiceToken(result)
          || (cached.result.choiceContext && result.choiceContext && cached.result.choiceContext.model !== result.choiceContext.model))) {
        choiceCache.current.delete(`${id}:${provider}:/effort`);
      }
      showChoiceChange((value) => value + 1);
      return result;
    }).finally(() => { choiceRequests.current.delete(requestKey); });
    choiceRequests.current.set(requestKey, request);
    if (staleChoice && !revalidate) {
      void request.catch(cause => {
        if (cause instanceof DeskTransportError && cause.status === 401) handleFailure(cause);
        // Otherwise keep the last read; selections are validated by Bridge.
      });
      return Promise.resolve(staleChoice.result);
    }
    return request;
  };
  const currentSending = Boolean(current && sending.has(current.id));
  // Linear-time retry context avoids a quadratic scan over long Workstreams.
  const retryTexts = useMemo(() => {
    let lastUser = "";
    const texts: string[] = [];
    for (const message of current?.messages ?? []) {
      if (!isHiddenCollaborationMessage(message)) texts.push(lastUser);
      if (message.role === "user") lastUser = message.collaborationOrigin ? "" : message.text;
    }
    return texts;
  }, [current?.messages]);
  useEffect(() => { if (voiceTargetId.current && voiceTargetId.current !== current?.id) voiceController.current?.abort(); }, [current?.id]);
  useEffect(() => () => voiceController.current?.abort(), []);
  const [messageSelection, setMessageSelection] = useState<Set<string>>(() => new Set());
  const toggleMessageSelection = (id: string) => {
    setMessageSelection((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };
  useEffect(() => { setMessageSelection(new Set()); }, [current?.id]);
  const selectedText = selectedConversationText(current?.messages ?? [], messageSelection, brandName);
  const selectedCount = visibleMessages.filter((message) => messageSelection.has(message.id)
    && (message.role === "user" || message.role === "assistant")).length;
  const selectionMode = selectedCount > 0;
  const copySelectedMessages = async () => {
    if (!selectedText) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard access unavailable");
      await navigator.clipboard.writeText(selectedText);
      setMessageSelection(new Set());
      const text = `Copied ${selectedCount} messages`;
      if (copiedNoteTimer.current !== null) window.clearTimeout(copiedNoteTimer.current);
      setNote({ kind: "ok", text });
      copiedNoteTimer.current = window.setTimeout(() => {
        setNote((value) => value?.kind === "ok" && value.text === text ? null : value);
        copiedNoteTimer.current = null;
      }, 2500);
    } catch {
      setError("Could not copy the selected messages. Check clipboard permissions.");
    }
  };

  const receiveStreamEvent = createDeskLiveReceiver(workspaceId,
    { selectedRef, interimOnRef, interimRef, answerPreviewVisible, runNoticeTimer },
    { onStreamEvent: (workstreamId, event) => {
        const pendingReply = hydrateReplyOperation(workstreamId);
        if (pendingReply?.replyTarget && event.operationId === pendingReply.id && isDeskPromptAdmitted(event)
          && (event.type !== "message" || event.message.replyTo?.id === pendingReply.replyTarget.id)
          // A restored local reply needs exact target evidence, not a passive
          // status event. Fresh submission acknowledgements retain their path.
          && (!transport.readRequestEvidence || !pendingReply.outcomeUnknown || event.type === "message")) acknowledgeReply(workstreamId, pendingReply);
      },
      updateInterim, settleInterim, setRevealId, clearRunNoticeTimer, setRunNotice, setLocalPreviews, setSnapshot });

  useEffect(() => {
    if (!runNotice || (current && runNotice.workstreamId === current.id
      && (runNotice.kind === "fallback" ? current.status === "running" : current.status === "waiting"))) return;
    clearRunNoticeTimer();
    setRunNotice(null);
  }, [current?.id, current?.status, runNotice]);

  const handleFailure = (cause: unknown) => {
    if (!mounted.current) return;
    if (cause instanceof DeskTransportError && cause.status === 401) {
      mounted.current = false;
      setReconnecting(false);
      historyRequest.current.clear(); loadedHistory.current.clear(); historyPages.current.clear();
      cancelEarlySend(); forgetWorkspaceViews(); setSnapshot(null); setSelectedId(""); setError("");
      onSessionEnded();
      return;
    }
    if (cause instanceof DeskTransportError && cause.status === 503 && cause.code === "workspace_rollout_in_progress") {
      // This is evidence of an update blocking ACP, not evidence the deployer is
      // still alive. The existing coalesced status/history poll owns recovery.
      transientFailureSince.current ??= Date.now();
      setReconnecting(false);
      setRolloutNotice({ message: cause.message, delayed: Date.now() - transientFailureSince.current >= 5 * 60 * 1000 });
      if (!snapshotRef.current || DESK_TRANSIENT_CONNECTION_CODES.includes(errorCodeRef.current)) { setError(""); setErrorCode(""); }
      return;
    }
    // A newer failure is not evidence of a workspace update. The existing
    // error/reconciliation path keeps its own evidence and owns later recovery.
    setRolloutNotice(null);
    if ((snapshotRef.current !== null || (cause instanceof DeskTransportError && cause.code === "read_timeout")) && isRecoverableDeskConnectionFailure(cause)) {
      // Keep an established Workstream visible through a transient restart.
      // Existing status/history reconciliation resolves the interruption;
      // initial connection errors and confirmed Run failures remain visible.
      transientFailureSince.current ??= Date.now();
      return;
    } else transientFailureSince.current = null;
    setErrorCode(cause instanceof DeskTransportError ? cause.code || "" : "");
    setError(cause instanceof Error ? cause.message : "The request could not be completed.");
  };

  // Only the authoritative foreground reads own this notice. Unrelated
  // command/stream failures and successful speculative reads cannot clear it.
  const noteReadFailure = (cause: unknown) => {
    setReconnecting(isRecoverableDeskConnectionFailure(cause)
      && (snapshotRef.current !== null || (cause instanceof DeskTransportError && cause.code === "read_timeout"))
      && !(cause instanceof DeskTransportError && cause.code === "workspace_rollout_in_progress"));
  };
  const { loadHistory, loadOlderHistory, refresh } = createDeskConversationReads(transport, firstUse,
    { mounted, selectedRef, sendingRef, snapshotRef, loadedHistory, historyRequest, historyPages, olderRequests,
      reloadPending, refreshing, includeArchivedRef, pendingContextRead },
    { setSnapshot, setSelectedId, noteReadFailure, handleFailure,
      onHistoryDenied: (workstreamId) => {
        replyDrafts.current.delete(replyKeyFor(workstreamId));
        setReplySelection(previous => previous?.id === workstreamId ? undefined : previous);
        forgetWorkspaceViews(workspaceId);
      },
      onWorkspaceDenied: () => {
        replyDrafts.current.clear(); setReplySelection(undefined);
        forgetWorkspaceViews(workspaceId); setSnapshot(null); setRolloutNotice(null); setReconnecting(false);
      },
      reconcileReplyReadback: (id, messages) => reconcileReplyReadback(id, messages),
      capturePendingReadingInput: () => capturePendingReadingInput(),
      onReadback: (data) => {
        // A successful status/history readback ends the temporary reconnect.
        if (transientFailureSince.current !== null || DESK_TRANSIENT_CONNECTION_CODES.includes(errorCodeRef.current)) {
          transientFailureSince.current = null;
          // An unrelated confirmed Run error or uncertain prompt outcome is
          // not a temporary reconnect notice.
          if (!errorCodeRef.current || DESK_TRANSIENT_CONNECTION_CODES.includes(errorCodeRef.current)) { setError(""); setErrorCode(""); }
        }
        setRolloutNotice(null);
        setReconnecting(false);
        snapshotVersionRef.current += 1;
        setSnapshotVersion(snapshotVersionRef.current);
        for (const item of data.workstreams) {
          // History and status are back on screen: retyping an unknown prompt is a deliberate new send.
          if (promptOperations.current.get(item.id)?.outcomeUnknown && !promptOperations.current.get(item.id)?.replyTarget && !reloadPending.current.has(item.id)) promptOperations.current.delete(item.id);
          if (!uncertainPromptOutcome.current.has(item.id)) continue;
          if (item.status === "failed" || item.status === "expired") {
            uncertainPromptOutcome.current.delete(item.id);
            setErrorCode("run_failed");
            setError(`The Run did not complete. ${brandName} recovered the authoritative Workstream history.`);
          } else if ((item.status === "idle" || item.status === "cancelled") && !reloadPending.current.has(item.id)) {
            // A confirmed Stop remains a cancellation, not a transport error.
            uncertainPromptOutcome.current.delete(item.id);
          }
        }
      },
    });
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    if (firstUse) return;
    const tick = () => { if (!document.hidden) { setArtifactVisibleAt(Date.now()); void refreshRef.current().catch(handleFailure); } };
    void refreshRef.current().catch(handleFailure);
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("online", tick);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (menuRef.current) closeMenu();
        else if (commandResultRef.current) closeCommandResult();
        else { setPalette(false); closeDrawer(); }
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); setPalette(true); }
    };
    window.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("visibilitychange", tick); window.removeEventListener("online", tick); window.removeEventListener("keydown", onKey); };
  }, [transport, firstUse]);
  const streamOpen = sending.size > 0 || resuming !== null;
  useEffect(() => {
    if (firstUse) return;
    // Re-arm as soon as the stream opens or closes. Visibility and terminal
    // reconciliation still refresh immediately rather than waiting for a poll.
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshRef.current().catch(handleFailure);
    }, streamOpen ? 15000 : 5000);
    return () => window.clearInterval(timer);
  }, [transport, firstUse, streamOpen]);
  useEffect(() => {
    if (firstUse || !includeArchived) return;
    let active = true;
    // Finish any in-flight active-only snapshot before asking for the full list.
    // refresh() remains the sole coalescing/reconciliation owner.
    const pending = refreshing.current;
    void (async () => {
      await pending?.catch(() => undefined);
      if (active) await refreshRef.current();
    })().catch(handleFailure);
    return () => { active = false; };
  }, [transport, firstUse, includeArchived]);
  useEffect(() => {
    if (!current || loadedHistory.current.has(current.id) || sending.has(current.id)) return;
    void loadHistory(current.id).catch(handleFailure);
  }, [current?.id, transport]);
  const selectedHistoryReady = Boolean(current && loadedHistory.current.has(current.id));
  const preloadInput = useRef(0);
  const workspaceIdle = !workstreams.some(isWorkstreamRunActive);
  const historyIntent = useRef<string | null>(null);
  const canPreload = (selected: string, input: number) => {
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    const latest = snapshotRef.current;
    return mounted.current && !document.hidden && preloadInput.current === input
      && selectedRef.current === selected && !connection?.saveData
      && !["slow-2g", "2g", "3g"].includes(connection?.effectiveType ?? "")
      && latest?.access?.canManage === true && !latest.workstreams.some(item => !item.archived && isWorkstreamRunActive(item))
      && !sendingRef.current.size && !earlySendRef.current && !sessionActionInFlight.current
      && transientFailureSince.current === null;
  };
  const warmHistory = (item: Workstream) => {
    if (!current || item.id === current.id || loadedHistory.current.has(item.id)
      || item.archived || isWorkstreamRunActive(item) || !historyPages.current.get(current.id)?.paged) return;
    if (busy || !canPreload(current.id, preloadInput.current)) return;
    historyIntent.current = item.id;
    if (historyRequest.current.size || olderRequests.current.size || refreshing.current) return;
    void loadHistory(item.id).catch(cause => {
      if (cause instanceof DeskTransportError && cause.status === 401) handleFailure(cause);
    });
  };
  const historyUnknown = Boolean(current && !selectedHistoryReady && visibleMessages.length === 0);
  const [loadingHistoryId, setLoadingHistoryId] = useState("");
  useEffect(() => {
    setLoadingHistoryId("");
    if (!historyUnknown || !current) return;
    const timer = window.setTimeout(() => setLoadingHistoryId(current.id), 200);
    return () => window.clearTimeout(timer);
  }, [current?.id, historyUnknown]);
  useEffect(() => {
    // Legacy session/load serialises on the control channel; only paged reads
    // can be speculated without queuing foreground history behind a replay.
    if (firstUse || !current || !selectedHistoryReady || isWorkstreamRunActive(current)
      || !historyPages.current.get(current.id)?.paged) return;
    const selected = current.id;
    const input = preloadInput.current;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      // Only the visible Workspace, one read at a time, after the foreground history.
      for (let reads = 0; reads < 3; reads++) {
        if (cancelled || !canPreload(selected, input) || refreshing.current
          || historyRequest.current.size || olderRequests.current.size) break;
        const candidates = sortWorkstreamsByActivity(snapshotRef.current?.workstreams ?? [])
          .filter(item => !item.archived && item.id !== selected && !isWorkstreamRunActive(item)
            && !loadedHistory.current.has(item.id));
        const item = candidates.find(candidate => candidate.id === historyIntent.current) ?? candidates[0];
        if (!item) break;
        try { await loadHistory(item.id); }
        catch (cause) {
          if (cause instanceof DeskTransportError && cause.status === 401) handleFailure(cause);
          break;
        }
      }
    }, 150);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [current?.id, selectedHistoryReady, current?.status, workspaceIdle, firstUse, transport]);
  // One writer keeps the visible draft and its stored copy together.
  const currentIdRef = useRef("");
  currentIdRef.current = current?.id ?? (!snapshot ? selectedId : "");
  const replyTarget = replySelection?.id === currentIdRef.current ? replySelection?.target : readReplyDraft(currentIdRef.current).target;
  const draftEdits = useRef(new Map<string, number>());
  const changeReplyTarget = (id: string, target: DeskReplyReference | undefined) => {
    if (!id) return;
    preloadInput.current++;
    draftEdits.current.set(id, (draftEdits.current.get(id) ?? 0) + 1);
    storeReplyDraft(id, { ...readReplyDraft(id), target });
  };
  const hydrateReplyOperation = (id: string): PromptOperation | undefined => {
    const current = promptOperations.current.get(id);
    if (current) return current.replyTarget ? current : undefined;
    const saved = readReplyDraft(id).operation;
    if (!saved) return;
    const operation = { ...saved, draftSourceId: id, editVersion: draftEdits.current.get(id) ?? 0, outcomeUnknown: true };
    promptOperations.current.set(id, operation);
    return operation;
  };
  const reconcileReplyEvidence = (id: string) => {
    if (!mounted.current || !transport.readRequestEvidence) return;
    const operation = hydrateReplyOperation(id);
    if (!operation?.replyTarget || !operation.outcomeUnknown || operation.evidenceReading) return;
    operation.evidenceReading = true;
    const targetId = operation.replyTarget.id;
    void transport.readRequestEvidence(id, operation.id, targetId).then(evidence => {
      const saved = readReplyDraft(id).operation;
      if (mounted.current && evidence.operationId === operation.id && evidence.admission === "accepted"
        && saved?.id === operation.id && saved.replyTarget.id === targetId) {
        acknowledgeReply(id, operation);
        if (selectedRef.current === id && errorCodeRef.current === "prompt_outcome_unknown") {
          setError(""); setErrorCode("");
        }
      }
    }).catch(cause => {
      // Missing, expired, malformed or unavailable evidence is still unknown.
      // An expired owner session follows the existing sign-out path.
      if (cause instanceof DeskTransportError && cause.status === 401) handleFailure(cause);
    }).finally(() => { operation.evidenceReading = false; });
  };
  const reconcileReplyReadback = (id: string, messages: DeskMessage[]) => {
    const record = readReplyDraft(id);
    const hydrated = hydrateReplyDraft(record, messages);
    if (hydrated !== record) storeReplyDraft(id, hydrated);
    const pending = hydrateReplyOperation(id);
    if (pending?.replyTarget && messages.some(message => message.role === "user" && !message.collaborationOrigin
      && message.replyTo?.id === pending.replyTarget!.id
      && (message.operationId === pending.id || (message.id === `user-${pending.id}` && message.admitted === true)))) acknowledgeReply(id, pending);
    else reconcileReplyEvidence(id);
  };
  const clearReplyOperation = (id: string, operationId: string) => {
    const record = readReplyDraft(id);
    if (record.operation?.id === operationId) storeReplyDraft(id, { target: record.target });
    if (promptOperations.current.get(id)?.id === operationId) promptOperations.current.delete(id);
  };
  const acknowledgeReply = (id: string, operation: PromptOperation) => {
    if (!operation.replyTarget || readReplyDraft(id).operation?.id !== operation.id) return;
    const currentFiles = filesRef.current;
    const sameFiles = operation.files ? currentFiles.length === operation.files.length && currentFiles.every((file, index) => file === operation.files![index])
      : currentFiles.length === 0 || promptFingerprint(operation.text, currentFiles, undefined, operation.replyTarget.id) === operation.fingerprint;
    const unchanged = (draftEdits.current.get(id) ?? 0) === operation.editVersion
      && readDraft(id).trim() === operation.text && readReplyDraft(id).target?.id === operation.replyTarget.id
      && (currentIdRef.current !== id || sameFiles);
    clearReplyOperation(id, operation.id);
    if (!unchanged) return;
    storeDraft(id, "");
    storeReplyDraft(id, {});
    if (currentIdRef.current === id) {
      setDraft(value => value.trim() === operation.text ? "" : value);
      if (operation.fileCount) setLostFiles([]);
      const sent = operation.files ?? currentFiles;
      setFiles(value => value.length === sent.length && value.every((file, index) => file === sent[index]) ? [] : value);
      setExpanded(false);
      if (editor.current) editor.current.style.height = "auto";
    }
  };
  const changeDraft = (value: string, id = currentIdRef.current) => {
    preloadInput.current++;
    draftEdits.current.set(id, (draftEdits.current.get(id) ?? 0) + 1);
    if (!snapshotRef.current && !selectedRef.current && !id) unresolvedDraft.current = Boolean(value);
    storeDraft(id, value);
    if (id === currentIdRef.current) setDraft(value);
  };
  useEffect(() => {
    if (earlySendRef.current) return;
    if (current?.id && unresolvedDraft.current) {
      unresolvedDraft.current = false;
      const held = readDraft("");
      if (held) {
        // Resolve an initial draft to the same Workstream as the normal warm view.
        // A pre-existing Workstream draft must not be overwritten.
        if (!readDraft(current.id)) { storeDraft(current.id, held); storeDraft("", ""); }
        else setError("This Workstream already has a saved draft. Your earlier message has not been sent.");
        setDraft(held);
        return;
      }
    }
    const target = current?.id ?? (!snapshot ? selectedId : "");
    const saved = readDraft(target);
    setReplySelection({ id: target, target: readReplyDraft(target).target });
    const outstanding = hydrateReplyOperation(target) ?? promptOperations.current.get(target);
    // A Workstream switch must not put the submitted, still-recoverable draft back in the composer.
    const unchangedSubmission = outstanding?.draftSourceId === target && saved.trim() === outstanding.text
      && (draftEdits.current.get(target) ?? 0) === outstanding.editVersion;
    setDraft(unchangedSubmission && !outstanding?.replyTarget ? "" : saved);
  }, [current?.id]);
  useEffect(() => {
    // Attachment bytes are never stored; only names, so a reload can say what was lost.
    try { if (files.length) localStorage.setItem(filesKey, JSON.stringify(files.map((file) => file.name))); else if (lostFiles.length === 0) localStorage.removeItem(filesKey); } catch { /* storage may be disabled */ }
  }, [files, lostFiles.length]);
  useEffect(() => {
    if (!sidebarOpen) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const drawer = document.querySelector<HTMLElement>(".sidebar");
    drawer?.querySelector<HTMLElement>(".close-sidebar")?.focus();
    return () => {
      if (previousFocus?.isConnected) previousFocus.focus();
      else drawerTrigger.current?.focus();
    };
  }, [sidebarOpen]);
  useEffect(() => {
    if (!sidebarOpen || settingsOpen) return;
    const drawer = document.querySelector<HTMLElement>(".sidebar");
    if (!drawer?.contains(document.activeElement)) drawer?.querySelector<HTMLElement>(".close-sidebar")?.focus();
  }, [sidebarOpen, settingsOpen]);

  useEffect(() => {
    // A row or header menu closes on any tap outside it.
    if (!menu || ["sheet", "providers", "ai", "queue", "sensors", "schedule"].includes(menu)) return;
    const onDown = (event: PointerEvent) => { if (!(event.target as Element).closest?.(".actions-menu-wrap")) closeMenu(); };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [menu]);
  useEffect(() => {
    // Clicking or tapping outside a command chooser/result panel dismisses it cleanly.
    if (!commandResult || (menu === "queue" && commandResult.command === "/queue_mode")) return;
    const onDown = (event: PointerEvent) => {
      if (!(event.target as Element).closest?.(".command-result")) closeCommandResult();
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [commandResult, menu]);
  useEffect(() => {
    let active = true;
    if (!current || !deskReady) { setCommandState(null); return; }
    const key = commandsKey;
    setCommandState({ key, commands: [], loading: true });
    void transport.commands(current.id)
      .then((value) => { if (active) setCommandState({ key, commands: value, loading: false }); })
      .catch((cause) => {
        if (!active) return;
        setCommandState({ key, commands: [], loading: false });
        handleFailure(cause);
      });
    return () => { active = false; };
  }, [current?.id, current?.provider, current?.status, currentProviderAvailable, commandsKey, transport, deskReady]);
  useEffect(() => {
    if (!current || current.status === "idle") return;
    // Once a Run starts, a later idle read must refresh its observed choices.
    choiceGeneration.current++;
    for (const { name } of QUICK_COMMANDS) {
      const entry = choiceCache.current.get(`${current.id}:${current.provider}:${name}`);
      if (entry) entry.at = 0;
    }
  }, [current?.id, current?.provider, current?.status]);
  const providerChoiceReads = snapshot?.providerChoiceReads === true;
  const availableChoiceProviders = snapshot?.providers.filter(item => item.available).map(item => item.id).join(",") ?? "";
  useEffect(() => {
    if (firstUse || !current || !deskReady || !selectedHistoryReady || current.status !== "idle"
      || (!providerChoiceReads && !currentProviderAvailable)) return;
    const id = current.id;
    const provider = current.provider;
    const input = preloadInput.current;
    let active = true;
    const targets = providerChoiceReads
      ? [...new Set([provider, ...availableChoiceProviders.split(",") as Provider[]])].filter(target =>
        snapshotRef.current?.providers.some(item => item.id === target && item.available))
      : [provider];
    const warm = async () => {
      // One speculative provider read at a time, priority on the current provider.
      // Older Bridges retain the original selected-provider prefetch.
      for (const target of targets) {
        for (const { name } of QUICK_COMMANDS) {
          if (!active || !canPreload(id, input) || busy || settingsOpen) return;
          if (snapshotRef.current?.workstreams.find(item => item.id === id)?.provider !== provider) return;
          if (providerChoiceReads && (!snapshotRef.current?.providerChoiceReads
            || !snapshotRef.current.providers.some(item => item.id === target && item.available))) break;
          if (providerChoiceReads && name === "/effort") {
            const model = cachedChoice(id, target, "/models")?.result;
            if (!model?.choiceContext?.model || !selectedChoiceToken(model)) break;
          }
          if (choiceRequests.current.size && !choiceRequests.current.has(choiceRequestKey(id, target, name, providerChoiceReads))) return;
          try { await requestChoice(id, target, name, true, providerChoiceReads); }
          catch (cause) {
            if (cause instanceof DeskTransportError && cause.status === 401) { handleFailure(cause); return; }
            // A normal menu open can retry; no unsolicited connection error.
          }
        }
      }
    };
    const timer = window.setTimeout(() => void warm(), menu === "sheet" || menu === "ai" || menu === "providers" ? 0 : 50);
    return () => { active = false; window.clearTimeout(timer); };
  }, [current?.id, current?.provider, current?.status, currentProviderAvailable, selectedHistoryReady, deskReady, workspaceIdle, transport, menu, busy, settingsOpen, firstUse, providerChoiceReads, availableChoiceProviders]);
  useDeskLiveResume(current?.id, current?.status, currentSending, transport,
    { settleInterim, receiveStreamEvent, setResuming, loadHistory, refresh, handleFailure });
  useEffect(() => {
    // A mobile keyboard or focus can scroll the page itself. Fit the app to the visible
    // viewport and put the page back at the top, so the header stays reachable.
    const viewport = window.visualViewport;
    const fit = () => {
      document.documentElement.style.setProperty("--desk-height", `${viewport?.height ?? window.innerHeight}px`);
      if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
      const main = document.querySelector<HTMLElement>(".desk-main");
      if (main && main.scrollTop) main.scrollTop = 0;
    };
    fit();
    viewport?.addEventListener("resize", fit); viewport?.addEventListener("scroll", fit);
    window.addEventListener("scroll", fit);
    return () => { viewport?.removeEventListener("resize", fit); viewport?.removeEventListener("scroll", fit); window.removeEventListener("scroll", fit); };
  }, []);
  useEffect(() => { document.documentElement.dataset.theme = dark ? "dark" : "light"; document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute("content", dark ? "#111416" : "#efeee6"); localStorage.setItem("ab-theme", dark ? "dark" : "light"); }, [dark]);
  useEffect(() => {
    if (selectedId) localStorage.setItem(selectionKey, selectedId);
    else localStorage.removeItem(selectionKey);
  }, [selectedId, selectionKey]);
  // One placement owner for switches, older pages and asynchronous layout.
  // Native row anchoring can compensate for growth above the viewport before
  // paint. It may choose a later row when the reader's row is partly visible.
  const readingIdentity = `${workspaceId}:${current?.id ?? ""}`;
  const readingGeometry = (node: HTMLElement) => {
    const saved = readingPositions.get(readingIdentity);
    const row = saved?.kind === "anchor" ? findReadingRow(node, saved.messageId) : null;
    const rect = row?.getBoundingClientRect();
    return { top: node.scrollTop, anchor: row && rect ? {
      messageId: row.dataset.readingId!, offset: rect.top - node.getBoundingClientRect().top, height: rect.height,
    } : undefined };
  };
  const readerMoved = (node: HTMLElement) => {
    const before = lastReadingGeometry.current;
    if (Math.abs(node.scrollTop - before.top) <= 1
      || (before.top > node.scrollHeight - node.clientHeight + 1 && isAtBottom(node, 1))) return false;
    const after = readingGeometry(node);
    if (before.anchor && !after.anchor) return false; // Keep the nearest-row fallback.
    if (before.anchor && after.anchor && before.anchor.messageId === after.anchor.messageId) {
      const heightChange = after.anchor.height - before.anchor.height;
      const offsetChange = after.anchor.offset - before.anchor.offset;
      // With message descendants excluded from native anchoring, a browser
      // compensating for this row's resize against a later row moves our
      // anchor by exactly its opposite height change. All other actual
      // reader movements win, with no time-based input gate.
      if (Math.abs(heightChange) > 1 && Math.abs(offsetChange + heightChange) <= 1) return false;
    }
    return true;
  };
  const capturePendingReadingInput = useCallback(() => {
    const scroller = list.current;
    if (!scroller || displayedWorkstream.current !== readingIdentity || !readerMoved(scroller)) return;
    readingPositions.set(readingIdentity, readPosition(scroller));
    lastReadingGeometry.current = readingGeometry(scroller);
  }, [readingIdentity, readingPositions]);
  const applyReadingPosition = useCallback((scroller: HTMLDivElement) => {
    if (list.current !== scroller || displayedWorkstream.current !== readingIdentity) return;
    const saved = readingPositions.get(readingIdentity) ?? latestReadingPosition;
    const placed = placePosition(scroller, saved);
    if (placed !== saved) readingPositions.set(readingIdentity, placed);
    lastReadingGeometry.current = readingGeometry(scroller);
    setShowLatest(!isAtBottom(scroller));
  }, [readingIdentity, readingPositions]);
  useLayoutEffect(() => {
    const scroller = list.current;
    if (!scroller) return;
    if (displayedWorkstream.current !== readingIdentity) {
      displayedWorkstream.current = readingIdentity;
      lastReadingGeometry.current = { top: scroller.scrollTop };
      setShowLatest(false);
    } else if (!historyUnknown) {
      // A discrete history/stream commit may precede the reader's native
      // scroll event. Capture their new anchor before applying the old one.
      capturePendingReadingInput();
    }
    if (historyUnknown) return;
    measureRetainedRows(scroller);
    // Compatibility with settings round-trips: convert the former pixel
    // readback to a message anchor before displaying it, once history is ready.
    if (!readingPositions.has(readingIdentity)) {
      try {
        const key = `desk-scroll:${readingIdentity}`;
        const saved = Number(sessionStorage.getItem(key));
        if (saved > 0 && scroller.scrollHeight - scroller.clientHeight >= saved) {
          scroller.scrollTop = saved;
          readingPositions.set(readingIdentity, readPosition(scroller));
          sessionStorage.removeItem(key);
        }
      } catch { /* storage may be unavailable */ }
    }
    applyReadingPosition(scroller);
  }, [readingIdentity, readingPositions, historyUnknown, visibleMessages, sensorEventsForCurrent.length, sensorEventsForCurrent.at(-1)?.state, interim?.items.length, interim?.items.at(-1)?.key, applyReadingPosition, capturePendingReadingInput]);
  useLayoutEffect(() => {
    const scroller = list.current;
    const conversation = scroller?.firstElementChild;
    if (!scroller || !conversation || historyUnknown) return;
    const observer = new ResizeObserver(() => {
      if (list.current !== scroller || displayedWorkstream.current !== readingIdentity) return;
      // A native scroll event may still be pending. Let the reader own the
      // position before any resize correction, regardless of input timing.
      if (readerMoved(scroller)) {
        setShowLatest(!isAtBottom(scroller));
        return;
      }
      applyReadingPosition(scroller);
    });
    observer.observe(scroller);
    observer.observe(conversation);
    return () => observer.disconnect();
  }, [readingIdentity, historyUnknown, applyReadingPosition]);
  useEffect(() => {
    if ("serviceWorker" in navigator && location.protocol === "https:") void navigator.serviceWorker.register("/desk-service-worker.js").catch(() => undefined);
  }, []);

  const perform = async <T,>(work: () => Promise<T>, action?: { doing: string; done: string; feedbackWorkstreamId?: string; feedbackProvider?: Provider; readOnly?: boolean }): Promise<T | undefined> => {
    preloadInput.current++;
    setError(""); setErrorCode(""); setBusy(true);
    const pending = action && { kind: "pending" as const, text: `${action.doing}…`, feedbackWorkstreamId: action.feedbackWorkstreamId, feedbackProvider: action.feedbackProvider };
    if (pending) setNote(pending);
    let result: T | undefined;
    try { result = await work(); }
    catch (cause) {
      if (!action?.feedbackProvider || (action.feedbackWorkstreamId === selectedRef.current
        && snapshotRef.current?.workstreams.find((item) => item.id === selectedRef.current)?.provider === action.feedbackProvider)
        || (cause instanceof DeskTransportError && cause.status === 401)) handleFailure(cause);
      if (pending) setNote((value) => value === pending ? null : value);
      setBusy(false);
      return undefined;
    }
    if (action) {
      const done = { kind: "ok" as const, text: action.done, feedbackWorkstreamId: action.feedbackWorkstreamId, feedbackProvider: action.feedbackProvider };
      setNote((value) => value === pending ? done : value);
      window.setTimeout(() => setNote((value) => value === done ? null : value), 3000);
    }
    setBusy(false);
    if (!action?.readOnly) await refresh().catch(() => undefined);
    return result;
  };
  const stopWorkstream = (id: string) => {
    suppressRunHaptics(id);
    clearRunNoticeTimer();
    setRunNotice(null);
    return transport.stop(id);
  };
  const stopAction = (id: string) => ({ doing: "Stopping", done: "Stopped", feedbackWorkstreamId: id });
  const stopCurrent = () => { if (current) void perform(() => stopWorkstream(current.id), stopAction(current.id)); };
  const createdWorkstream = async () => {
    const item = await transport.createWorkstream();
    // Show and select the Workstream first, so a failed provider switch cannot orphan it.
    createdId.current = item.id;
    setSnapshot((previous) => previous && ({ ...previous, workstreams: [item, ...previous.workstreams.filter((entry) => entry.id !== item.id)] }));
    loadedHistory.current.add(item.id);
    setSelectedId(item.id);
    if (chosenProvider && chosenProvider !== item.provider) {
      await transport.switchProvider(item.id, chosenProvider);
      setSnapshot((previous) => previous && ({ ...previous, workstreams: previous.workstreams.map((entry) => entry.id === item.id ? { ...entry, provider: chosenProvider } : entry) }));
    }
    return item.id;
  };
  // Explicit creation asks for a name first; cancelling creates nothing.
  const create = () => { if (canManage) setNaming(true); };
  const createNamed = (title: string) => {
    setNaming(false);
    void perform(async () => {
      const id = await createdWorkstream();
      if (title) {
        await transport.renameWorkstream(id, title);
        setSnapshot((previous) => previous && ({ ...previous, workstreams: previous.workstreams.map((item) => item.id === id ? { ...item, title } : item) }));
      }
    }, { doing: "Creating Workstream", done: "Workstream created" });
  };
  const runActive = isWorkstreamRunActive(current);
  const stopVisible = isDeskStopVisible(current, snapshot?.schedules);
  const scheduled = pendingDeskContinuations(snapshot?.schedules, current?.id);
  // Sending still blocks unsafe mutations, even when no active Run is reported.
  const promptBusy = runActive || currentSending;
  const stopIntent = runActive && isDeskStopIntent(draft, files.length);
  const connecting = !snapshot && !firstUse;
  const sendBlockedReason = earlySend ? "One message is waiting for the workspace connection."
    : stopIntent && !busy ? ""
    : !deskReady && !connecting ? "New Runs are unavailable right now."
    : busy ? "Please wait for the current action to finish."
      : !draft.trim() && !files.length ? "Type a message to send." : "";
  // Presentation only: Bridge admission still owns acceptance, and the submitted
  // payload stays in the existing in-flight closure / stored draft until acknowledged.
  const clearVisibleSubmission = (text: string, selectedFiles: File[]) => {
    setDraft((value) => value.trim() === text ? "" : value);
    setFiles((value) => value.length === selectedFiles.length
      && value.every((file, index) => file === selectedFiles[index]) ? [] : value);
    setExpanded(false);
    if (editor.current) editor.current.style.height = "auto";
  };
  const send = (preset?: string) => {
    preloadInput.current++;
    const isPreset = typeof preset === "string";
    if (isPreset ? (!deskReady || busy) : Boolean(sendBlockedReason)) return;
    // Stop is an owner control on an existing Run; it never needs new-work admission.
    if (!isPreset && stopIntent && current) {
      const id = current.id, edit = draftEdits.current.get(id);
      void perform(async () => { await stopWorkstream(id); return true; }, stopAction(id))
        .then((stopped) => { if (stopped && draftEdits.current.get(id) === edit) changeDraft("", id); });
      return;
    }
    const text = isPreset ? preset.trim() : draft.trim();
    const selectedFiles = isPreset ? [] : files.slice();
    if (!text && !selectedFiles.length) return;
    const commandInput = !selectedFiles.length ? /^\/([a-z][a-z0-9_-]*)(?:\s+(.+))?$/i.exec(text) : null;
    const requestedCommand = commandInput ? `/${commandInput[1].toLowerCase()}` : "";
    if (connecting && !isPreset) {
      if (!selectedFiles.length && text.startsWith("/")) { setError("Wait for the workspace connection before using commands."); return; }
      if (earlySendRef.current) return;
      const selectedReply = !isPreset ? replyTarget : undefined;
      // Cold Send must not place an unknown reply in the retry slot, even
      // when the visible quote was removed or changed since submission.
      if (transport.readRequestEvidence && hydrateReplyOperation(selectedRef.current)?.outcomeUnknown) {
        reconcileReplyEvidence(selectedRef.current); return;
      }
      const prior = selectedReply ? hydrateReplyOperation(selectedRef.current) : undefined;
      const pending: EarlySend = { workspaceId, targetId: selectedRef.current, text, files: selectedFiles, operationId: prior?.id ?? crypto.randomUUID(), ...(selectedReply ? { replyTarget: selectedReply } : {}) };
      earlySendRef.current = pending;
      setEarlySend(pending);
      return;
    }
    if (requestedCommand === "/new") {
      const title = commandInput?.[2]?.trim();
      changeDraft("");
      if (title && canManage) createNamed(title); else create();
      return;
    }
    if (!current) {
      // A draft written before any Workstream exists creates one on Send.
      if (commandInput && requestedCommand !== "/new") { setError(`Create a Workstream before running ${requestedCommand}.`); return; }
      createdId.current = "";
      // Clear immediately; do not wait for session/new or prompt admission.
      // The "new" draft remains stored until the original operation is admitted.
      unresolvedDraft.current = false;
      clearVisibleSubmission(text, selectedFiles);
      void perform(createdWorkstream, { doing: "Creating Workstream", done: "Workstream created" }
      ).then((id) => {
        if (id) submitPrompt(id, text, selectedFiles, undefined, "", false);
        else if (createdId.current) {
          if (!readDraft(createdId.current)) storeDraft(createdId.current, text);
          if (readDraft("") === text) storeDraft("", "");
          if (selectedRef.current === createdId.current) setDraft((value) => value || text);
          setFiles((value) => value.length ? value : selectedFiles);
        } else {
          setDraft((value) => value || text);
          setFiles((value) => value.length ? value : selectedFiles);
        }
      });
      return;
    }
    const workstreamId = current.id;
    if (requestedCommand === "/rotate") {
      if (rotateUnavailableReason) { setError(rotateUnavailableReason); return; }
      rotateCurrent();
      return;
    }
    const selectedCommand = commands.find((item) => item.name === requestedCommand);
    if (commandInput && (!selectedCommand || !selectedCommand.available)) {
      setError(selectedCommand?.disabledReason || `${requestedCommand} is not available in this workspace.`);
      return;
    }
    if (selectedCommand?.available) {
      const argument = commandInput?.[2]?.trim();
      if (selectedCommand.confirmationRequired && !window.confirm(`Run ${requestedCommand}? This action may reset the current conversation.`)) return;
      setCommandResult(null);
      const stop = requestedCommand === "/stop";
      const edit = draftEdits.current.get(workstreamId);
      void perform(async () => {
        const special = await runDeskSpecialCommand(requestedCommand, {
          create: async () => { await createdWorkstream(); closeDrawer(); },
          stop: () => stopWorkstream(workstreamId),
        });
        if (special) return { special: true as const };
        const initial = await transport.runCommand(workstreamId, requestedCommand, {
          ...(argument && !["/cli", "/switch"].includes(requestedCommand) ? { argument } : {}),
          ...(selectedCommand.confirmationRequired ? { confirm: true } : {}),
        });
        if (requestedCommand === "/reset") clearContext(workstreamId);
        if (argument && ["/cli", "/switch"].includes(requestedCommand)) {
          const wanted = argument.toLowerCase();
          const option = initial.options?.find((item) => item.label.toLowerCase() === wanted || item.label.toLowerCase().includes(wanted));
          if (option) return { special: false as const, result: await transport.runCommand(workstreamId, requestedCommand, { select: option.token }) };
        }
        return { special: false as const, result: initial };
      }, stop ? stopAction(workstreamId) : undefined).then((outcome) => {
        if (!outcome) return;
        if (!stop) changeDraft("");
        else if (draftEdits.current.get(workstreamId) === edit) changeDraft("", workstreamId);
        if (!outcome.special) setCommandResult({ command: requestedCommand, result: outcome.result });
      });
      return;
    }
    submitPrompt(workstreamId, text, selectedFiles, undefined, workstreamId, true, undefined, isPreset ? undefined : replyTarget);
  };
  const submitPrompt = createDeskPromptDispatch(workspaceId, transport,
    { promptOperations, inflight, draftEdits, sendingRef, stoppedHapticRuns, hapticsRef, selectedRef, reloadPending,
      uncertainPromptOutcome, transientFailureSince, snapshotVersionRef, earlySendRef },
    { hydrateReplyOperation, reconcileReplyEvidence, storeReplyDraft, readReplyDraft, clearReplyOperation, acknowledgeReply, readDraft, storeDraft,
      clearVisibleSubmission, setError, setLocalPreviews, setSending, setErrorCode, setRolloutNotice, setEarlySend, setSnapshot,
      setDraft, setFiles, setRejectedSubmission, receiveStreamEvent, vibrate, handleFailure, loadHistory, refresh });


  useDeskPendingSend(snapshot, snapshotVersion, earlySend, busy, firstUse, workspaceId,
    { earlySendRef, unresolvedDraft, createdId, selectedRef, cancelEarlySend, setError, submitPrompt, perform,
      createdWorkstream, storeDraft, setDraft, changeDraft });

  const cancelVoice = () => {
    voiceController.current?.abort();
    voiceController.current = null;
    voiceTargetId.current = null;
    setVoiceStatus("idle");
  };
  const startVoice = () => {
    if (voiceStatus !== "idle") { cancelVoice(); return; }
    if (!deskReady || busy || voiceController.current) return;
    const controller = new AbortController();
    voiceController.current = controller;
    voiceTargetId.current = current?.id ?? null;
    setError(""); setVoiceStatus("recording");
    void (async () => {
      const audio = await recordVoiceUntilSilence(controller.signal);
      if (controller.signal.aborted) return;
      setVoiceStatus("transcribing");
      const id = voiceTargetId.current ?? await createdWorkstream();
      if (controller.signal.aborted) return;
      const text = await transport.transcribeVoice(id, audio, controller.signal);
      if (controller.signal.aborted) return;
      if (!snapshotRef.current?.access?.canStart) throw new Error("New Runs are unavailable right now.");
      // This is the same idempotent Desk prompt path typed messages use.
      submitPrompt(id, text, []);
    })().catch((cause) => {
      if (!controller.signal.aborted && !(cause instanceof Error && cause.name === "AbortError")) {
        setError(cause instanceof Error ? cause.message : "Voice recording failed.");
      }
    }).finally(() => {
      if (voiceController.current === controller) {
        voiceController.current = null;
        voiceTargetId.current = null;
        setVoiceStatus("idle");
      }
    });
  };
  const addFiles = (incoming: FileList | File[]) => {
    if (earlySendRef.current) return;
    const result = addValidAttachments(files, Array.from(incoming));
    setFiles(result.files);
    if (result.error) setError(result.error);
  };
  const chooseCommand = (name: string) => {
    setPalette(false);
    if (!deskReady) return;
    if (name === "/new") { create(); return; }
    if (!current) { setError(`Create a Workstream before running ${name}.`); return; }
    if (name === "/stop") { stopCurrent(); return; }
    if (name === "/rotate") {
      if (rotateUnavailableReason) { setError(rotateUnavailableReason); return; }
      rotateCurrent();
      return;
    }
    const command = commands.find((item) => item.name === name);
    if (commandsLoading) { setError("Commands are still loading. Try again shortly."); return; }
    if (!command?.available) { setError(command?.disabledReason || `${name} is not available in this workspace.`); return; }
    // Commands that take text continue in the composer, which is always visible.
    if (name === "/narration" || name === "/btw") {
      changeDraft(`${name} `); (expanded ? document.getElementById("expanded-prompt") : editor.current)?.focus();
      setNote({ kind: "ok", text: name === "/btw" ? "Type your side question after /btw, then send." : "Add on, off or status after /narration, then send." });
      return;
    }
    if (command.confirmationRequired && !window.confirm(`Run ${name}? This action may reset the current conversation.`)) return;
    setCommandResult(null);
    const choice = name === "/models" || name === "/effort";
    const targetId = current.id;
    const targetProvider = current.provider;
    void perform(async () => {
      if (choice) return requestChoice(current.id, current.provider, name);
      const result = await transport.runCommand(current.id, name, command.confirmationRequired ? { confirm: true } : {});
      if (name === "/reset") clearContext(current.id);
      return result;
    }, { doing: `Running ${name}`, done: `${name} complete`, readOnly: choice })
      .then((result) => {
        if (result && (!choice || (selectedRef.current === targetId
          && snapshotRef.current?.workstreams.find(item => item.id === targetId)?.provider === targetProvider))) {
          const latest = choice ? cachedChoice(targetId, targetProvider, name)?.result : undefined;
          setCommandResult({ command: name, result: latest ?? result });
        }
      });
  };
  const runCommandSelection = (command: string, token: string) => {
    if (!deskReady || !current) return;
    const id = current.id;
    const provider = current.provider;
    // A provider switch from AI Configuration continues model, then effort; dismissing the panel ends it.
    const guidedModel = command === "/models" && commandResultRef.current?.guided === true;
    choiceGeneration.current++;
    void perform(() => transport.runCommand(id, command, { select: token }), { doing: "Applying choice", done: "Choice applied" })
      .then((result) => {
        if (!result) return;
        // A model change can also change supported effort choices; ignore older prefetches.
        if (command === "/models") {
          const effortKey = `${id}:${provider}:/effort`;
          const effort = cachedChoice(id, provider, "/effort");
          // Choosing the already-configured model may still write an explicit
          // preference. Preserve exactly matching observed effort, not its alternatives.
          if (!effort?.modelToken || effort.modelToken !== token || selectedChoiceToken(result) !== token) {
            choiceCache.current.delete(effortKey);
          }
        }
        choiceCache.current.set(`${id}:${provider}:${command}`, { result, at: Date.now() });
        showChoiceChange((value) => value + 1);
        if (menuRef.current === "queue") {
          setCommandResult(null);
          closeMenu();
        } else if (guidedModel && selectedRef.current === id) {
          void showGuidedChoice(id, provider, "/effort");
        } else {
          closeCommandResult();
        }
      });
  };
  // Opens a model/effort chooser as part of the guided provider flow; skips choosers the provider lacks.
  const showGuidedChoice = async (id: string, provider: Provider, command: "/models" | "/effort") => {
    // A cache hit may resolve before React commits the acknowledged provider
    // switch. The existing generation fences a subsequent user choice.
    const generation = choiceGeneration.current;
    try {
      const result = await requestChoice(id, provider, command);
      if (selectedRef.current !== id || generation !== choiceGeneration.current) return;
      if (result.options?.length) setCommandResult({ command, result, guided: true });
      else if (command === "/models") await showGuidedChoice(id, provider, "/effort");
      else closeCommandResult();
    } catch (cause) { closeCommandResult(); handleFailure(cause); }
  };
  const select = (item: Workstream) => {
    if (earlySendRef.current && earlySendRef.current.targetId !== item.id) {
      cancelEarlySend(); setError("Pending message not sent after changing Workstreams. Your draft is saved.");
    }
    historyIntent.current = null;
    // Capture a just-completed user scroll even if its event has not fired.
    capturePendingReadingInput();
    setSelectedId(item.id); closeMenu();
  };
  const rename = (id: string, title: string) => {
    setRenaming(null);
    if (title) void perform(async () => { await transport.renameWorkstream(id, title); setSnapshot((previous) => previous && ({ ...previous, workstreams: previous.workstreams.map((item) => item.id === id ? { ...item, title } : item) })); }, { doing: "Renaming", done: "Renamed" });
  };
  const archive = (target: Workstream) => {
    if (!window.confirm(`Archive “${target.title}”? Pending continuations will be cancelled and routines paused. Its conversation working directory and any uncommitted files will be permanently deleted (if managed by ${brandName}). You can restore the conversation history, but not deleted files.`)) return;
    const id = target.id;
    void perform(async () => { await transport.setArchived(id, true); setSnapshot((previous) => previous && ({ ...previous, workstreams: previous.workstreams.map((item) => item.id === id ? { ...item, archived: true } : item) })); }, { doing: "Archiving", done: "Archived" });
  };

  const resetCommand = commands.find((item) => item.name === "/reset");
  const resetUnavailableReason = !current ? "Select a Workstream first."
    : !deskReady ? "Reset is unavailable until Desk is connected."
    : commandsLoading ? "Loading Reset availability…"
    : !resetCommand?.available ? resetCommand?.disabledReason || "Reset is unavailable for this Workstream."
    : promptBusy || current.status === "queued" || (current.queuedCount ?? 0) > 0 ? "Stop or finish the current Run before resetting."
    : busy || sessionActionPending || earlySend ? "Finish the current action before resetting."
    : "";
  const setupUnavailableReason = workstreamSetupUnavailableReason({
    current,
    deskReady,
    busy,
    sessionActionPending,
    earlySend: Boolean(earlySend),
    currentSending,
    draft,
    fileCount: files.length,
  });
  const startWorkstreamSetup = () => {
    if (setupUnavailableReason) return;
    send(WORKSTREAM_SETUP_PROMPT);
  };
  const resetCurrent = () => {
    const id = current?.id;
    if (!id || resetUnavailableReason || sessionActionInFlight.current) return;
    if (!window.confirm("Reset this Workstream's provider session and clear its working notes? Existing messages remain visible.")) return;
    if (sessionActionInFlight.current || selectedRef.current !== id) return;
    sessionActionInFlight.current = true;
    setSessionActionPending(true);
    setCommandResult(null);
    void perform(async () => {
      const result = await transport.runCommand(id, "/reset", { confirm: true });
      clearContext(id);
      return result;
    }, {
      doing: "Resetting provider session", done: "Provider session reset", feedbackWorkstreamId: id,
    }).finally(() => { sessionActionInFlight.current = false; setSessionActionPending(false); });
  };
  const rotateCommand = commands.find((item) => item.name === "/rotate");
  const rotateUnavailableReason = !deskReady ? "Rotate is unavailable until Desk is connected."
    : stopVisible || current?.status === "running" || currentSending ? "Stop or finish the current Run before rotating."
    : commandsLoading ? "Checking Rotate availability."
    : !rotateCommand?.available ? rotateCommand?.disabledReason || "Rotate is unavailable for this Workstream."
    : busy || sessionActionPending || earlySend ? "Finish the current action before rotating."
    : "";
  const rotateCurrent = () => {
    if (!current || sessionActionInFlight.current || rotateUnavailableReason) return;
    const { id, provider } = current;
    if (!window.confirm("Rotate this provider session? The next Run with this provider starts a fresh session. History and working notes are kept.")) return;
    const latest = snapshotRef.current?.workstreams.find((item) => item.id === id);
    if (sessionActionInFlight.current || selectedRef.current !== id
      || latest?.provider !== provider
      || latest.status === "running" || sendingRef.current.has(id)
      || isDeskStopVisible(latest, snapshotRef.current?.schedules)) return;
    sessionActionInFlight.current = true;
    setSessionActionPending(true);
    setCommandResult(null);
    void perform(async () => {
      try {
        const result = await transport.runCommand(id, "/rotate", { confirm: true, provider });
        if (result.session?.state === "fresh_on_next_run" && result.session.provider === provider) {
          clearContext(id, provider);
          return result;
        }
      } catch (cause) {
        if (cause instanceof DeskTransportError && cause.status > 0 && cause.status < 500) throw cause;
      }
      throw new DeskTransportError(409, "Rotation could not be confirmed. Check the Workstream before trying again.", "rotate_unconfirmed");
    }, {
      doing: "Rotating provider session", done: "Next Run starts a fresh session", feedbackWorkstreamId: id, feedbackProvider: provider,
    }).finally(() => { sessionActionInFlight.current = false; setSessionActionPending(false); });
  };
  const switchProvider = (value: Provider, guided = false) => {
    if (current) {
      const id = current.id;
      choiceGeneration.current++;
      void perform(async () => {
        await transport.switchProvider(id, value);
        setCommandResult(null);
        // Update only after Bridge confirms the switch, so command discovery follows the actual provider.
        setSnapshot((previous) => previous && ({ ...previous, workstreams: previous.workstreams.map((item) =>
          item.id === id ? { ...item, provider: value } : item) }));
        return true;
      }, { doing: "Switching provider", done: "Provider switched" })
        .then((switched) => { if (switched && guided) void showGuidedChoice(id, value, "/models"); });
    } else setChosenProvider(value);
  };
  // Keep contextual Workstream actions inside the selector's scrollable menu.
  const workstreamMenu = (item: Workstream, name: string, label: string) => <div className="workstream-actions-wrap">
    <button type="button" className="icon-button more-button" aria-label={label} aria-expanded={menu === name} onClick={(event) => { event.stopPropagation(); toggleMenu(name); }}>•••</button>
    {menu === name && <div className="workstream-row-actions" role="group" aria-label={label}>
      <button type="button" disabled={!canManage} onClick={() => { closeMenu(); setRenaming(item); }}>Rename</button>
      {current?.id === item.id && <button type="button" disabled={Boolean(setupUnavailableReason)} title={setupUnavailableReason || undefined} onClick={() => { closeMenu(); startWorkstreamSetup(); }}>Set up</button>}
      {current?.id === item.id && <button type="button" disabled={Boolean(resetUnavailableReason)} title={resetUnavailableReason || undefined} onClick={() => { closeMenu(); resetCurrent(); }}>Reset session…</button>}
      <button type="button" className="archive-action" disabled={!canManage} onClick={() => { closeMenu(); archive(item); }}>Archive</button>
    </div>}
  </div>;
  const respondToPermission = (workstreamId: string, permissionId: string, optionId: string) => {
    void transport.respondPermission(workstreamId, permissionId, optionId)
      .then(() => receiveStreamEvent(workstreamId)({ type: "approval_resolved", permissionId }))
      .catch((cause) => {
        // An expired or already answered request must not stay actionable.
        if (cause instanceof DeskTransportError && cause.code === "permission_request_expired") {
          receiveStreamEvent(workstreamId)({ type: "approval_resolved", permissionId });
          setError("That approval request expired or was already answered.");
        } else handleFailure(cause);
      });
  };


  const storedReplyOperation = transport.readRequestEvidence ? readReplyDraft(currentIdRef.current).operation : undefined;
  const replyOperationInMemory = storedReplyOperation && promptOperations.current.get(currentIdRef.current);
  const previousReplyUnknown = storedReplyOperation && (replyOperationInMemory?.id !== storedReplyOperation.id || replyOperationInMemory.outcomeUnknown);
  const explicitNewReplyReady = Boolean(current && deskReady && !busy && !earlySend && !stopIntent
    && (draft.trim() || files.length) && !(lostFiles.length && !files.length) && !/^\//.test(draft.trim()));
  const sendAsNewReply = () => {
    const id = current?.id;
    if (!id || !explicitNewReplyReady || !transport.readRequestEvidence) return;
    const prior = hydrateReplyOperation(id);
    if (!prior?.replyTarget || !prior.outcomeUnknown || readReplyDraft(id).operation?.id !== prior.id) return;
    if (!window.confirm("The earlier reply may already have reached the agent. Send the current draft and attachments as a new request anyway?")) return;
    if (readReplyDraft(id).operation?.id !== prior.id) return;
    // Compare and retire only the previous browser operation. Explicit owner
    // intent creates a new UUID through the ordinary submission path.
    clearReplyOperation(id, prior.id);
    preloadInput.current++;
    submitPrompt(id, draft.trim(), files.slice(), undefined, id, true, undefined, replyTarget);
  };
  const pendingReplyWarning = previousReplyUnknown && <div className="inline-error reply-outcome-warning" role="alert">
    <span>The previous reply may already have reached the agent. Its outcome is not confirmed; your draft is preserved.</span>
    <div className="reply-outcome-actions">
      <button type="button" onClick={() => reconcileReplyEvidence(currentIdRef.current)}>Check previous request</button>
      <button type="button" disabled={!explicitNewReplyReady} onClick={sendAsNewReply}>Send again as new request</button>
    </div>
  </div>;
  const sendLabel = promptBusy ? "Send follow-up" : "Send message";
  const voiceButton = <button type="button" className={`voice-button ${voiceStatus !== "idle" ? "voice-active" : ""}`}
    disabled={!deskReady || busy}
    aria-label={voiceStatus === "idle" ? "Record voice message" : "Cancel recording"}
    aria-pressed={voiceStatus !== "idle"}
    title={voiceStatus === "idle" ? "Record voice message" : "Cancel recording"} onClick={startVoice}>
    {voiceStatus !== "idle" ? "■" : <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="12" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8" /></svg>}
  </button>;
  const composerSessionAction = deskComposerSessionAction(current, snapshot?.schedules, Boolean(rotateCommand));
  const rotateButton = current && rotateCommand && <RotateSessionButton context={current.context}
    unavailableReason={rotateUnavailableReason} onClick={rotateCurrent} />;
  const stopToast = <div className="desk-stop-toast" role="status">{note?.feedbackWorkstreamId && note.feedbackWorkstreamId === current?.id && (!note.feedbackProvider || note.feedbackProvider === current?.provider) ? note.text : null}</div>;
  const stopButton = <button type="button" className="stop-button" aria-label="Stop active Run" title="Stop active Run" onClick={stopCurrent}><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" /></svg></button>;
  const sessionActionButton = composerSessionAction === "stop" ? stopButton : composerSessionAction === "rotate" ? rotateButton : null;
  const sendButton = <button type="button" className="send-button" disabled={Boolean(sendBlockedReason)} title={sendBlockedReason || sendLabel} onClick={() => send()} aria-label={sendLabel}>{currentSending && !runActive ? <span className="send-spinner" /> : <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path d="M5 12h14M13 6l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>}</button>;
  const notice = readinessNotice(snapshot?.access?.status, errorCode);
  const noticeCopy = host.readinessCopy?.(notice) ?? notice;
  const recoveryLink = host.recoveryAction?.(errorCode);
  if (host.terminal) return host.terminal.content;
  const firstUsePanel = host.blockingPanel?.({
    hasSnapshot: Boolean(snapshot), refresh: () => { void refreshRef.current().catch(handleFailure); },
  });
  if (firstUsePanel) return firstUsePanel;

  const providerBlocked = !deskReady ? "New Runs are unavailable right now." : busy ? "Please wait for the current action to finish." : promptBusy ? "Switch provider after this Run." : "";
  const activeProvider = current?.provider || chosenProvider || snapshot?.providers.find((provider) => provider.available)?.id || snapshot?.providers[0]?.id;
  // The + sheet offers only the agreed actions (#1399); Bridge decides availability.
  const quickCommand = (name: string) => commands.find((item) => item.name === name);
  const commandDetail = (item: DeskCommand) => !deskReady ? "New Runs are unavailable right now." : item.available ? undefined : item.disabledReason || "Not available in this workspace.";
  const activeCommandValue = (name: string) => {
    if (!current) return "Default";
    const cached = cachedChoice(current.id, current.provider, name);
    return effectiveCommandValue(cached && (name === "/models" || name === "/effort"
      || Date.now() - cached.at < CHOICE_CACHE_TTL_MS) ? cached.result : undefined);
  };
  const sideQuestion = quickCommand("/btw");
  const visibleCommands = deskVisibleCommands(commands);
  const settingChoices = Boolean(commandResult?.result.options?.length && (commandResult.command === "/models" || commandResult.command === "/effort"));
  const groupedModelPicker = Boolean(commandResult?.command === "/models" && commandResult.result.options?.length && shouldUseGroupedModelPicker(activeProvider, commandResult.result.options));
  const commandResultPanel = !(menu === "queue" && commandResult?.command === "/queue_mode") && commandResult && <section className={`command-result${groupedModelPicker ? " command-result-models" : ""}`} aria-label={`${commandResult.command} result`}><div className="command-result-heading"><strong>{commandResult.command === "/models" ? "Choose model" : commandResult.command === "/effort" ? "Reasoning effort" : commandResult.command}</strong><button type="button" aria-label="Dismiss command result" onClick={closeCommandResult}>×</button></div>{!settingChoices && <div className="markdown"><SafeMarkdown text={commandResult.result.text} theme={dark ? "dark" : "light"} /></div>}{groupedModelPicker ? <ModelPicker provider={activeProvider} options={commandResult.result.options!} onSelect={(token) => runCommandSelection(commandResult.command, token)} /> : <div className={settingChoices ? "command-choice-list" : ""}>{commandResult.result.options?.map((option) => <button type="button" key={option.token} className="command-option" aria-pressed={option.selected} onClick={() => runCommandSelection(commandResult.command, option.token)}>{option.selected ? "✓ " : ""}{option.label}{modelTierBadge(activeProvider, option.token, option.label) && <span className="command-option-tier"> · Free</span>}</button>)}</div>}</section>;
  const rolloutPanel = rolloutNotice && <div className="pending-send-notice workspace-update-notice" role="status">
    <span>{rolloutNotice.message}{rolloutNotice.delayed && <> The update is still blocking the connection and may need recovery. {host.recoveryAction?.("workspace_acp_unavailable")}</>}</span>
  </div>;
  const reconnectPanel = reconnecting && !rolloutNotice && <div className="connection-progress" role="status">Reconnecting…</div>;
  const errorPanel = error && <div className="inline-error" role="alert"><span>{error} {recoveryLink}</span>{rejectedSubmission && current?.id === rejectedSubmission.workstreamId && <button type="button" aria-label="Recover rejected message" onClick={() => {
    const prior = readDraft(current.id);
    changeDraft(prior ? prior + "\n\n" + rejectedSubmission.text : rejectedSubmission.text);
    setFiles((value) => [...value, ...rejectedSubmission.files.filter((file) => !value.includes(file))]);
    if (rejectedSubmission.replyTarget) changeReplyTarget(current.id, rejectedSubmission.replyTarget);
    setRejectedSubmission(null);
  }}>Recover rejected message</button>}{!snapshot && <button type="button" onClick={() => { setError(""); setErrorCode(""); void refresh().catch(handleFailure); }}>Retry connection</button>}{snapshot && current && !loadedHistory.current.has(current.id) && <button type="button" onClick={() => { setError(""); setErrorCode(""); void loadHistory(current.id).catch(handleFailure); }}>Retry history</button>}<button aria-label="Dismiss error" onClick={() => { setError(""); setErrorCode(""); }}>×</button></div>;
  const openQueueMenu = () => {
    if (!current) return;
    const id = current.id;
    setMenu("queue");
    setCommandResult(null);
    void requestChoice(id, current.provider, "/queue_mode")
      .then((result) => {
        if (selectedRef.current === id && menuRef.current === "queue") setCommandResult({ command: "/queue_mode", result });
      })
      .catch(handleFailure);
  };
  /** Run a registered sensor directly through Bridge, even if no AI provider is available. */
  const runSensor = (workstreamId: string, token: string, label: string) => {
    const afterMessageId = snapshotRef.current?.workstreams.find((item) => item.id === workstreamId)?.messages.filter((message) => !isHiddenCollaborationMessage(message)).at(-1)?.id ?? null;
    const observation: SensorObservation = {
      id: crypto.randomUUID(), label, selectionToken: token, afterMessageId,
      startedAt: new Date().toISOString(), state: "running", reports: [],
    };
    const update = (changes: Partial<SensorObservation>) => setSensorEvents((previous) => ({
      ...previous,
      [workstreamId]: (previous[workstreamId] ?? []).map((item) => item.id === observation.id ? { ...item, ...changes } : item),
    }));
    setSensorEvents((previous) => ({
      ...previous,
      [workstreamId]: [...(previous[workstreamId] ?? []), observation].slice(-20),
    }));
    void transport.runCommand(workstreamId, "/sensors", { select: token }).then((result) => {
      if (!result.sensorReports?.length) throw new Error("This workspace release does not return structured sensor results. Update Agent Bridge to use Sensors in Desk.");
      update({ state: "complete", reports: result.sensorReports });
    }).catch((cause: unknown) => {
      update({ state: "failed", error: cause instanceof Error ? cause.message : "The sensor check failed." });
    });
  };
  const openSensorsMenu = () => {
    if (!current) return;
    const id = current.id;
    setMenu("sensors");
    setSensorMenuState({ workstreamId: id, loading: true, options: [], error: "" });
    void transport.runCommand(id, "/sensors")
      .then((result) => {
        if (!result.options?.length) throw new Error("No sensors were returned by this workspace. Update its Agent Bridge runtime.");
        setSensorMenuState((state) => state?.workstreamId === id ? { workstreamId: id, loading: false, options: result.options ?? [], error: "" } : state);
      }).catch((cause: unknown) => {
        setSensorMenuState((state) => state?.workstreamId === id ? {
          workstreamId: id, loading: false, options: [],
          error: cause instanceof Error ? cause.message : "Sensor discovery failed.",
        } : state);
      });
  };
  const sensorCards = (observations: SensorObservation[]) => observations.map((observation) =>
    <SensorReportCard key={observation.id} observation={observation}
      onRetry={() => runSensor(current!.id, observation.selectionToken, observation.label)} />);
  const sensorCardsAt = (anchor: string) => sensorCards(sensorEventsForCurrent.filter((item) => item.afterMessageId === anchor));
  const sensorCardsUnanchored = sensorCards(sensorEventsForCurrent.filter((item) =>
    !item.afterMessageId || !visibleMessages.some((message) => message.id === item.afterMessageId)));
  const commandTrigger = <button type="button" className="attach-button" aria-label="Quick actions" title="Quick actions" aria-haspopup="dialog" aria-expanded={["sheet", "providers", "ai", "queue", "sensors"].includes(menu || "")} onClick={() => toggleMenu("sheet")}>＋</button>;
  const attachmentTrigger = <button type="button" className="icon-button paperclip-button" aria-label="Attach files" title="Attach files" disabled={Boolean(earlySend) || (!deskReady && !connecting)} onClick={() => fileInput.current?.click()}><DeskIcon name="paperclip" /></button>;
  const scheduleTrigger = (snapshot?.schedules || snapshot?.schedulesUnavailable) && transport.manageSchedule && current ? <button type="button"
    className={`icon-button schedule-button ${scheduled.length ? "schedule-pending" : ""}`}
    aria-label={scheduled.length ? `Schedule, ${scheduled.length} pending continuations` : "Schedule"}
    title="Schedule" aria-haspopup="dialog" aria-expanded={menu === "schedule"}
    onClick={() => { setScheduleError(""); setScheduleTab("continuations"); toggleMenu("schedule"); }}><DeskIcon name="schedule" /></button> : null;
  const scheduleChange = (sessionId: string, change: DeskScheduleAction) => {
    if (!transport.manageSchedule || busy || !canManage) return;
    if (change.action === "delete" && !window.confirm("Delete this routine?")) return;
    setScheduleError("");
    void perform(async () => {
      try { await transport.manageSchedule!(sessionId, change); }
      catch (cause) {
        setScheduleError(cause instanceof Error ? cause.message : "Schedule action could not be confirmed.");
        throw cause;
      }
    }).finally(() => { void refresh().catch(() => undefined); });
  };
  const routineGroups = new Map<string, DeskRoutine[]>();
  for (const routine of snapshot?.schedules?.routines ?? []) {
    const group = routineGroups.get(routine.sessionId) ?? [];
    group.push(routine); routineGroups.set(routine.sessionId, group);
  }
  const scheduleTime = (at: string) => {
    const date = new Date(at);
    return Number.isFinite(date.getTime()) ? date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "Unavailable";
  };
  const routineTiming = (routine: DeskRoutine) => routine.schedule.type === "once"
    ? `${routine.schedule.localDateTime.replace("T", " ")} · ${routine.timezone}`
    : `${routine.schedule.weekdays.map((day) => ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][day - 1]).join(", ")} · ${routine.schedule.time} · ${routine.timezone}`;
  return <div className="desk" onDragOver={(event) => { event.preventDefault(); setDragging(true); }} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false); }} onDrop={(event) => { event.preventDefault(); setDragging(false); addFiles(event.dataTransfer.files); }}>
    <aside className={`sidebar ${sidebarOpen ? "sidebar-open" : ""}`} aria-label={host.drawerLabel ?? "Settings"} role={sidebarOpen ? "dialog" : undefined} aria-modal={sidebarOpen && !settingsOpen || undefined} inert={!sidebarOpen || settingsOpen} onKeyDown={(event) => { if (sidebarOpen && !settingsOpen) trapTab(event); }}>
      <div className="sidebar-top">{host.homeHref ? <a href={host.homeHref} className="brand-lockup" aria-label={`${brandName} home`}>{BrandMark && <BrandMark />}<span className="brand-name">{brandName}</span></a> : <span className="brand-lockup"><span className="brand-name">{brandName}</span></span>}<button type="button" className="icon-button close-sidebar" aria-label={host.closeDrawerLabel ?? "Close settings"} onClick={closeDrawer}>×</button></div>
      {host.drawerContent}
      <div className="sidebar-bottom">{host.settingsLinks}</div>
    </aside>
    {sidebarOpen && <button className="drawer-scrim" aria-label={host.closeDrawerLabel ?? "Close settings"} inert={settingsOpen} onClick={closeDrawer} />}
    <main className="desk-main" inert={sidebarOpen}>
      <header className="desk-header">
        <div className="header-leading"><button ref={drawerTrigger} type="button" className="icon-button drawer-button" aria-label={host.openDrawerLabel ?? "Open settings"} aria-expanded={sidebarOpen} onClick={() => { if (menuRef.current) closeMenu(); setSidebarOpen(true); }}>☰</button></div>
        <div className="workstream-switcher actions-menu-wrap">
          <button type="button" className="workstream-switcher-trigger" aria-label={`Switch Workstream, current: ${current?.title || "No Workstream"}`} aria-haspopup="menu" aria-expanded={menu === "workstreams" || Boolean(menu?.startsWith("row:"))} onClick={() => toggleMenu("workstreams")}>
            <span className="workstream-switcher-name" title={current?.title || "New Workstream"}>{current?.title || "New Workstream"}</span><span className="workstream-switcher-chevron" aria-hidden="true" />
          </button>
          {(menu === "workstreams" || menu?.startsWith("row:")) && <MenuList>
            <button type="button" role="menuitem" className="workstream-switcher-add" disabled={!canManage || busy} onClick={() => { closeMenu(); create(); }}>＋ New Workstream</button>
            <div className="workstream-switcher-list" role="group" aria-label="Workstreams">
              {sortWorkstreamsByActivity(workstreams).map((item) => {
                const activityDate = parseMessageDate(item.updatedAt);
                return <div key={item.id} className={`workstream ${current?.id === item.id ? "selected" : ""}`}>
                  <button type="button" role="menuitem" className="workstream-select" aria-current={current?.id === item.id ? "true" : undefined} onMouseEnter={() => warmHistory(item)} onFocus={() => warmHistory(item)} onClick={() => select(item)} title={item.title}>
                    <StatusMark status={item.status} interrupted={item.interrupted} /><span className="workstream-title">{item.title}</span>{(item.queuedCount ?? 0) > 0 && <span className="queued-label">{item.queuedCount} queued</span>}{item.status === "waiting" && <span className="queued-label">Waiting</span>}
                    {activityDate && <time className="workstream-activity" dateTime={activityDate.toISOString()} title={`Last activity: ${activityDate.toLocaleString("en-GB")}`} aria-label={`Last activity: ${activityDate.toLocaleString("en-GB")}`}>{formatActivityTime(item.updatedAt)}</time>}
                  </button>
                  {workstreamMenu(item, `row:${item.id}`, `Actions for ${item.title}`)}
                </div>;
              })}
              {workstreams.length === 0 && <p className="sidebar-empty">No Workstreams yet. Create one to start.</p>}
              <details className="archived-list" open={archiveOpen} onToggle={(event) => setArchiveOpen(event.currentTarget.open)}>
                <summary>Archived {archiveOpen && snapshot?.includesArchived && <span>{archivedWorkstreams.length}</span>}</summary>
                {archiveOpen && !snapshot?.includesArchived && <p className="sidebar-empty" role="status">Loading archived Workstreams…</p>}
                {archiveOpen && snapshot?.includesArchived && archivedWorkstreams.length === 0 && <p className="sidebar-empty">No archived Workstreams.</p>}
                {snapshot?.includesArchived && archivedWorkstreams.map((item) => <div className="archived-item" key={item.id}><span title={item.title}>{item.title}</span><button type="button" disabled={!canManage} aria-label={`Restore ${item.title}`} onClick={() => { closeMenu(); void perform(async () => { const id = item.id; await transport.setArchived(id, false); setSnapshot((previous) => previous && ({ ...previous, workstreams: previous.workstreams.map((entry) => entry.id === id ? { ...entry, archived: false } : entry) })); }, { doing: "Restoring", done: "Restored" }); }}>Restore</button></div>)}
              </details>
            </div>
          </MenuList>}
        </div>
        <div className="header-trailing"><button className="icon-button theme-button" aria-label="Switch appearance" onClick={() => setDark((value) => !value)}>{dark ? "☼" : "◐"}</button></div>
      </header>
      {note && !note.feedbackWorkstreamId && <div className={`action-note action-${note.kind} desk-action-note`} role="status">{note.text}</div>}
      <div className="chat-scroll" key={`${workspaceId}:${current?.id ?? ""}`} ref={list}
        onScroll={(event) => {
        const node = event.currentTarget;
        if (historyUnknown || displayedWorkstream.current !== readingIdentity) return;
        setShowLatest(!isAtBottom(node));
        if (!readerMoved(node)) {
          if (Math.abs(node.scrollTop - lastReadingGeometry.current.top) > 1) applyReadingPosition(node);
          return;
        }
        const movingUp = node.scrollTop < lastReadingGeometry.current.top;
        readingPositions.set(readingIdentity, readPosition(node));
        lastReadingGeometry.current = readingGeometry(node);
        if (movingUp && current && node.scrollTop < node.clientHeight * 2) void loadOlderHistory(current.id);
      }}>
        <div className="conversation" style={{ "--desk-text-scale": textSizeScale(textSize) } as React.CSSProperties}>
          {selectionMode && <div className="message-selection-toolbar" role="toolbar" aria-label="Message selection">
            <strong className="selection-count">{selectedCount} selected</strong>
            <button type="button" className="message-selection-copy" aria-label="Copy selected messages" onClick={() => void copySelectedMessages()} disabled={!selectedText}><DeskIcon name="copy" />Copy</button>
            <button type="button" className="message-selection-cancel" onClick={() => setMessageSelection(new Set())}>Cancel</button>
          </div>}
          {snapshot && !deskReady && <div className="inline-error" role="status">{noticeCopy.body} You can still read Workstreams, stop a Run and answer a pending request. {host.readinessAction?.(notice)}</div>}
          {current?.interrupted && <div className="inline-error" role="status">The Run was interrupted by a service shutdown. Earlier messages are preserved; this task was not automatically restarted.</div>}
          {!snapshot && !error && !rolloutNotice && !reconnecting && <div className="connection-progress" role="status"><span className="loading-dot" /> Connecting to your workspace…</div>}
          {!snapshot ? null
          : historyUnknown ? (loadingHistoryId === current?.id ? <div className="connection-progress" role="status"><span className="loading-dot" /> Loading conversation…</div> : null)
          : snapshot && !deskReady && (!current || visibleMessages.length === 0) ? <section className="welcome"><h1>{noticeCopy.title}</h1><p className="welcome-copy">You can still read existing conversations. {noticeCopy.body}</p>{host.readinessAction?.(notice)}</section>
          : !current ? <section className="welcome">{BrandMark && <BrandMark welcome />}<p className="eyebrow">YOUR WORKSPACE IS READY</p><h1>What would you like to build?</h1><p className="welcome-copy">{host.welcomeCopy ?? "Start chatting with your agent below."}</p></section>
            : visibleMessages.length === 0 && sensorEventsForCurrent.length === 0 ? <section className="welcome">{BrandMark && <BrandMark welcome />}<p className="eyebrow">NEW WORKSTREAM</p><h1>What would you like to work on?</h1><p className="welcome-copy">A Workstream keeps this objective and its conversation together. You can switch providers at any time between Runs.</p><div className="suggestions">{preset && <button type="button" disabled={!deskReady || busy || Boolean(draft.trim()) || files.length > 0} onClick={() => send(preset.prompt)}>{preset.label}<span>↗</span></button>}{["Set up my company profile", "Find a small issue worth fixing", "Review my latest changes"].map((task) => <button key={task} onClick={() => { changeDraft(task); editor.current?.focus(); }}>{task}<span>↗</span></button>)}<button type="button" className="suggestion-wide" disabled={Boolean(setupUnavailableReason)} title={setupUnavailableReason || undefined} onClick={startWorkstreamSetup}>Set up this Workstream<span>↗</span></button></div></section>
              : <ArtifactVisibilityContext.Provider value={artifactVisibleAt}>{visibleMessages.map((message, index) => <React.Fragment key={readingMessageId(message)}>{dateDividers.has(message.id) && <div className="message-date-divider" role="separator"><span>{dateDividers.get(message.id)}</span></div>}<MemoMessage reveal={revealId === message.id} message={message} localPreview={message.role === "user" && localPreviews[message.id]?.workspaceId === workspaceId && localPreviews[message.id]?.workstreamId === current.id ? localPreviews[message.id] : undefined} artifactBaseHref={artifactBaseHref} shareActions={artifactShareActions} theme={dark ? "dark" : "light"} retryText={retryTexts[index]} onRetry={(text) => { changeDraft(text); editor.current?.focus(); }} onReply={(reference) => { changeReplyTarget(current.id, reference); editor.current?.focus(); }} onPermission={(id, optionId) => respondToPermission(current.id, id, optionId)} selected={messageSelection.has(message.id)} selectionMode={selectionMode} onToggleSelection={toggleMessageSelection} />{sensorCardsAt(message.id)}</React.Fragment>)}{sensorCardsUnanchored}</ArtifactVisibilityContext.Provider>}
          {current && loadedHistory.current.has(current.id) && host.inlineSetup?.({
            id: current.id, status: current.status,
            canContinue: deskReady && current.status === "idle" && !busy && !sending.has(current.id) && !earlySend,
            submit: (operationId, outcome) => submitPrompt(current.id, outcome, [], operationId, current.id, false),
          })}
          {current?.status === "running" && interim?.workstreamId === current.id
            && !answerPreviewVisible.current && interim.items.length > 0
            && <div className="interim-commentary" role="status" aria-live="polite">
              <div className="interim-label">Working</div>
              <div className="markdown">{interim.items.map((item) => <p key={item.key}>{item.text}</p>)}</div>
            </div>}
          {current?.status === "running" && <div className="running-indicator" role="status">{runNotice?.workstreamId === current.id && runNotice.kind === "fallback"
            ? runNotice.text
            : <><span className="sr-only">Agent working</span><span className="typing-dots" aria-hidden="true"><span /><span /><span /></span></>}</div>}
          {current?.status === "waiting" && runNotice?.workstreamId === current.id && runNotice.kind === "capacity"
            && <div className="running-indicator" role="status">{runNotice.text}</div>}
        </div>
      </div>
      {showLatest && <button className="jump-latest" onClick={() => {
        readingPositions.set(readingIdentity, latestReadingPosition);
        if (list.current) applyReadingPosition(list.current);
      }}>↓ Latest</button>}
      <div className="composer-area">{!expanded && stopToast}{earlySend && <div className="pending-send-notice" role="status"><span>Message waiting to send — not yet admitted.</span><button type="button" onClick={() => cancelEarlySend(true)}>Cancel pending message</button></div>}{voiceStatus !== "idle" && <p className="voice-status" role="status">{voiceStatus === "recording" ? "Recording — pause for 1 second to send" : "Transcribing locally…"}</p>}{!expanded && commandResultPanel}{!expanded && rolloutPanel}{!expanded && reconnectPanel}{!expanded && errorPanel}{!expanded && pendingReplyWarning}{lostFiles.length > 0 && files.length === 0 && <div className="inline-error" role="status"><span>Attachments are not kept after a reload: add {lostFiles.join(", ")} again.</span><button aria-label="Dismiss" onClick={() => { setLostFiles([]); try { localStorage.removeItem(filesKey); } catch { /* ignore */ } }}>×</button></div>}<div className={`composer ${dragging ? "composer-dragging" : ""}`}>
        {files.length > 0 && <div className="file-chips" aria-label="Attachments">{files.map((file, index) => <AttachmentTile key={index} file={file} onRemove={earlySend ? undefined : () => setFiles((items) => items.filter((_, itemIndex) => itemIndex !== index))} />)}</div>}
        {!expanded && replyTarget && <ReplyQuote reference={replyTarget} onRemove={() => changeReplyTarget(currentIdRef.current, undefined)} />}
        <div className="composer-input-row"><label className="sr-only" htmlFor="prompt-box">Message your agent</label><textarea id="prompt-box" ref={editor} rows={1} value={draft} readOnly={Boolean(earlySend)} aria-describedby="send-status" placeholder={current ? "Message your agent…" : "Describe a task to start a Workstream…"} onChange={(event) => { changeDraft(event.target.value); event.target.style.height = "auto"; event.target.style.height = `${Math.min(event.target.scrollHeight, 180)}px`; }} enterKeyHint="enter" /></div>
         <div className="composer-tools"><div className="composer-actions">{commandTrigger}{attachmentTrigger}<input ref={fileInput} className="sr-only" type="file" multiple tabIndex={-1} accept=".txt,.md,.markdown,.json,.csv,.log,.xml,.yaml,.yml,.toml,.js,.jsx,.ts,.tsx,.py,.go,.rs,.java,.c,.h,.cpp,.sh,.sql,.html,.css,.png,.jpg,.jpeg,.pdf" onChange={(event) => { if (event.target.files) addFiles(event.target.files); event.target.value = ""; }} /><button type="button" className="icon-button expand-button" aria-label="Expand editor" title="Expand editor" onClick={() => setExpanded(true)}><DeskIcon name="expand" /></button>{scheduleTrigger}</div><div className="composer-primary-actions"><span className="send-hint" id="send-status">{sendBlockedReason && (draft.trim() || files.length) ? sendBlockedReason : ""}</span>{sessionActionButton}{voiceButton}{sendButton}</div></div>
      </div></div>
    </main>
    {dragging && <div className="drop-overlay" aria-live="polite">Drop files to attach</div>}
    {menu === "schedule" && <ActionSheet label="Schedule" onClose={closeMenu}>
      <div className="schedule-heading"><strong>Schedule</strong><button type="button" className="icon-button" aria-label="Close Schedule" onClick={closeMenu}><DeskIcon name="close" /></button></div>
      <div className="schedule-tabs" role="group" aria-label="Schedule view">
        <button type="button" aria-pressed={scheduleTab === "continuations"} onClick={() => setScheduleTab("continuations")}>Continuations{scheduled.length ? ` (${scheduled.length})` : ""}</button>
        <button type="button" aria-pressed={scheduleTab === "routines"} onClick={() => setScheduleTab("routines")}>Routines</button>
      </div>
      {scheduleError && <p className="inline-error" role="alert">{scheduleError}</p>}
      {!snapshot?.schedules ? <p className="schedule-empty" role="status">Schedules are temporarily unavailable. Refreshing automatically.</p>
        : scheduleTab === "continuations" ? <div className="schedule-list">
        <h3>{current?.title || "Current Workstream"}</h3>
        {!scheduled.length && <p className="schedule-empty">No pending continuations.</p>}
        {scheduled.map((wake) => {
          const reason = wake.reason.trim().replace(/\s+/g, " ");
          const title = wake.capacityWait ? "Provider capacity wait" : reason.length > 72
            ? reason.slice(0, 72).replace(/\s+\S*$/, "") + "…" : reason || "Continuation";
          return <details className="schedule-row schedule-continuation" key={wake.id}>
            <summary><span><strong>{title}</strong><small>{scheduleTime(wake.dueAt)}</small></span></summary>
            <div className="schedule-continuation-details">
              <p>{wake.reason}</p>
              <button type="button" disabled={busy || !canManage} onClick={() => scheduleChange(wake.sessionId, { kind: "continuation", id: wake.id, action: "cancel" })}>Cancel</button>
            </div>
          </details>;
        })}
      </div> : <div className="schedule-list">
        {!routineGroups.size && <p className="schedule-empty">No routines. Ask your agent to schedule one.</p>}
        {[...routineGroups].map(([sessionId, routines]) => <section key={sessionId}>
          <h3>{routines[0].title || snapshot.workstreams.find((item) => item.id === sessionId)?.title || "Workstream"}{routines[0].archived ? " · Archived" : ""}</h3>
          {routines.map((routine) => <div className="schedule-row schedule-routine" key={routine.id}>
            <div><strong>{routine.name}</strong><small>{routineTiming(routine)}</small><small>{routine.archived || !routine.enabled ? "Paused" : routine.nextAt ? `Next: ${scheduleTime(routine.nextAt)}` : "No upcoming execution"}</small></div>
            <div className="schedule-controls">
              <button type="button" disabled={busy || !canManage || routine.archived} onClick={() => scheduleChange(sessionId, { kind: "routine", id: routine.id, action: "run" })}>Run now</button>
              {routine.enabled && !routine.archived ? <button type="button" disabled={busy || !canManage} onClick={() => scheduleChange(sessionId, { kind: "routine", id: routine.id, action: "pause" })}>Pause</button>
                : <button type="button" disabled={busy || !canManage || !routine.resumable} onClick={() => scheduleChange(sessionId, { kind: "routine", id: routine.id, action: "resume" })}>Resume</button>}
              <button type="button" disabled={busy || !canManage} onClick={() => scheduleChange(sessionId, { kind: "routine", id: routine.id, action: "delete" })}>Delete</button>
            </div>
          </div>)}
        </section>)}
      </div>}
    </ActionSheet>}
    {menu === "sheet" && <ActionSheet label="Quick actions" onClose={closeMenu}>
      {stopVisible && <SheetItem icon="■" label="Stop" danger onClick={() => { closeMenu(); stopCurrent(); }} />}
      <SheetItem icon="◇" label="AI Configuration"
        detail={`${snapshot?.providers.find((provider) => provider.id === activeProvider)?.label || "Default"} · ${activeCommandValue("/models")} · ${activeCommandValue("/effort")}`}
        disabled={!deskReady} onClick={() => setMenu("ai")} />
      {current && <SheetItem icon="☷" label="Queue Mode" detail={quickCommand("/queue_mode")?.disabledReason || activeCommandValue("/queue_mode")}
        disabled={!deskReady || commandsLoading || !quickCommand("/queue_mode")?.available || Boolean(quickCommand("/queue_mode")?.disabledReason)}
        onClick={openQueueMenu} />}
      {current && <SheetItem icon="◉" label="Sensors" detail={quickCommand("/sensors")?.disabledReason || "Read-only workspace checks · no AI provider"}
        disabled={commandsLoading || !quickCommand("/sensors")?.available} onClick={openSensorsMenu} />}
      {current && deskReady && !commandsLoading && sideQuestion?.available && <SheetItem icon="?" label="Side question" onClick={() => { closeMenu(); chooseCommand("/btw"); }} />}
    </ActionSheet>}
    {menu === "ai" && <ActionSheet label="AI Configuration" onClose={closeMenu}>
      {(snapshot?.providers.length ?? 0) > 0 && <SheetItem icon="⇄" label="Switch provider" detail={providerBlocked || snapshot?.providers.find((provider) => provider.id === activeProvider)?.label} disabled={Boolean(providerBlocked)} onClick={() => setMenu("providers")} />}
      {current && QUICK_COMMANDS.map(({ name, label }) => {
        const item = quickCommand(name);
        const detail = !deskReady ? "New Runs are unavailable right now." : commandsLoading ? "Loading options…" : item && item.available ? activeCommandValue(name) : item ? commandDetail(item) : "Not supported by this provider.";
        const blocked = !deskReady || commandsLoading || !item?.available;
        return <SheetItem key={name} icon={name === "/models" ? "◇" : "◔"} label={label}
          disabled={blocked} detail={detail}
          onClick={() => { closeMenu(); chooseCommand(name); }} />;
      })}
    </ActionSheet>}
    {menu === "queue" && <ActionSheet label="Queue Mode" onClose={closeMenu}>
      {commandResult?.command === "/queue_mode" && commandResult.result.options?.length
        ? commandResult.result.options.map((option) =>
          <SheetItem key={option.token} icon={option.selected ? "✓" : "○"} label={option.label}
            onClick={() => runCommandSelection("/queue_mode", option.token)} />)
        : <p className="sidebar-empty">Loading queue choices…</p>}
    </ActionSheet>}
    {menu === "sensors" && <ActionSheet label="Sensors" onClose={closeMenu}>
      {sensorMenuState?.workstreamId !== current?.id || sensorMenuState.loading
        ? <p className="sidebar-empty" role="status">Loading registered sensors…</p>
        : sensorMenuState.error
          ? <p className="sidebar-empty" role="alert">{sensorMenuState.error}</p>
          : sensorMenuState.options.map((option) => <SheetItem key={option.token} icon="◉" label={option.label}
            onClick={() => { const id = current!.id; closeMenu(); runSensor(id, option.token, option.label); }} />)}
    </ActionSheet>}
    {menu === "providers" && <ActionSheet label="Switch provider" onClose={closeMenu}>
      {snapshot?.providers.map((provider) => <SheetItem key={provider.id} icon={provider.id === activeProvider ? "✓" : ""} label={provider.label} disabled={!provider.available || Boolean(providerBlocked)} detail={provider.available ? undefined : provider.reason || "Unavailable"} onClick={() => { closeMenu(); if (provider.id !== activeProvider) switchProvider(provider.id, true); }} />)}
    </ActionSheet>}
    {host.settings({
      includesArchived: snapshot?.includesArchived,
      workstreams: () => (snapshot?.workstreams ?? []).map((item) => loadedHistory.current.has(item.id) ? item : { ...item, messages: undefined }),
      openWorkstream: async (id) => {
            const archived = snapshot?.workstreams.find((item) => item.id === id && item.archived);
            if (archived) {
              await transport.setArchived(id, false);
              setSnapshot((previous) => previous && ({ ...previous, workstreams: previous.workstreams.map((item) =>
                item.id === id ? { ...item, archived: false } : item) }));
            }
            setSelectedId(id); host.closeSettings();
      },
      setup: {
        ready: deskReady && canManage && !busy,
        hasVisibleDraft: Boolean(draft.trim() || files.length),
        // Reuse only a genuinely empty, unmodified Workstream; never overwrite a draft.
        reusableWorkstream: () => current && loadedHistory.current.has(current.id)
          && current.title === "New Workstream" && !current.archived
          && current.status === "idle" && current.messages.length === 0
          && !draft.trim() && files.length === 0 && !readDraft(current.id).trim() ? current.id : undefined,
        hasStoredDraft: (id) => Boolean(readDraft(id).trim()),
        history: (id) => transport.history(id),
        createWorkstream: createdWorkstream,
        selectWorkstream: (id) => { selectedRef.current = id; setSelectedId(id); },
        archiveWorkstream: (id) => transport.setArchived(id, true),
        renameWorkstream: async (id, title) => {
          await transport.renameWorkstream(id, title);
          setSnapshot((previous) => previous && ({ ...previous, workstreams: previous.workstreams.map((item) =>
            item.id === id ? { ...item, title } : item) }));
        },
        perform,
        submit: (id, text, operationId, contextId) => submitPrompt(id, text, [], operationId, id, true, contextId),
      },
      appearance:
        <div className="native-settings settings-stack appearance-settings">
            <p className="settings-intro">Choose how Desk looks and feels on this device.</p>
            <fieldset className="settings-stack appearance-theme">
              <legend>Theme</legend>
              <label><input type="radio" name="desk-theme" value="light" checked={!dark} onChange={() => setDark(false)} />Light</label>
              <label><input type="radio" name="desk-theme" value="dark" checked={dark} onChange={() => setDark(true)} />Dark</label>
            </fieldset>
            <fieldset className="settings-stack appearance-theme appearance-text-size">
              <legend>Text size</legend>
              <p className="settings-muted">Changes the size of the conversation only. The header and message box stay the same.</p>
              {DESK_TEXT_SIZES.map((size) => (
                <label key={size.id}><input type="radio" name="desk-text-size" value={size.id} checked={textSize === size.id} onChange={() => changeTextSize(size.id)} />{size.label}</label>
              ))}
            </fieldset>
            <div className="settings-item appearance-haptics">
              <div>
                <label htmlFor="desk-haptic-feedback"><strong>Haptic feedback</strong></label>
                <p className="settings-muted">Subtle vibrations while the AI responds and when it finishes, on supported devices.</p>
              </div>
              <input id="desk-haptic-feedback" type="checkbox" role="switch" checked={haptics} onChange={(event) => changeHaptics(event.target.checked)} />
            </div>
            <div className="settings-item appearance-interim">
              <div>
                <label htmlFor="desk-interim-messages"><strong>Interim messages</strong></label>
                <p className="settings-muted">Show short updates from the agent while it works. They disappear when the final answer arrives.</p>
              </div>
              <input id="desk-interim-messages" type="checkbox" role="switch" checked={interimOn} onChange={(event) => changeInterim(event.target.checked)} />
            </div>
          </div>
    })}
    {host.dialogs}
    {naming && <NamePrompt label="Name this Workstream" submitLabel="Create" onSubmit={createNamed} onCancel={() => setNaming(false)} />}
    {renaming && <NamePrompt label="Rename Workstream" initial={renaming.title} submitLabel="Rename" onSubmit={(title) => rename(renaming.id, title)} onCancel={() => setRenaming(null)} />}
    {expanded && <div className="editor-overlay" role="dialog" aria-modal="true" aria-label="Message editor" onKeyDown={(event) => { if (event.key === "Escape") setExpanded(false); }}>
      <header><strong>{current?.title || "New message"}</strong><button type="button" className="icon-button editor-close-button" aria-label="Close editor" title="Close editor" onClick={() => setExpanded(false)}><DeskIcon name="close" /></button></header>
      {files.length > 0 && <div className="file-chips" aria-label="Attachments">{files.map((file, index) => <AttachmentTile key={index} file={file} onRemove={earlySend ? undefined : () => setFiles((items) => items.filter((_, itemIndex) => itemIndex !== index))} />)}</div>}
      {replyTarget && <ReplyQuote reference={replyTarget} onRemove={() => changeReplyTarget(currentIdRef.current, undefined)} />}
      <label className="sr-only" htmlFor="expanded-prompt">Message your agent</label>
      <textarea id="expanded-prompt" autoFocus value={draft} readOnly={Boolean(earlySend)} placeholder="Message your agent…" enterKeyHint="enter" onChange={(event) => changeDraft(event.target.value)} />
      {commandResultPanel}
      {rolloutPanel}
      {reconnectPanel}
      {errorPanel}
      {pendingReplyWarning}
      {stopToast}
      <footer><div className="editor-actions">{commandTrigger}{attachmentTrigger}{scheduleTrigger}</div><div className="composer-primary-actions"><span className="send-hint">{sendBlockedReason && (draft.trim() || files.length) ? sendBlockedReason : ""}</span>{sessionActionButton}{voiceButton}{sendButton}</div></footer>
    </div>}
    {deskReady && palette && <CommandPalette commands={visibleCommands} onChoose={chooseCommand} onDismiss={() => setPalette(false)} />}
  </div>;
}
