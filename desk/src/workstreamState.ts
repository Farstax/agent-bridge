import type { DeskMessage, DeskSnapshot, DeskStreamEvent, Workstream, DeskSchedules } from "./types";
import { parseMessageDate } from "./messageTime";

/** Order only the menu presentation; never change snapshot or selection order. */
export function sortWorkstreamsByActivity(workstreams: readonly Workstream[]): Workstream[] {
  const time = (item: Workstream) => parseMessageDate(item.updatedAt)?.getTime() ?? -Infinity;
  return [...workstreams].sort((a, b) => time(b) - time(a));
}

/** Admission belongs to the current prompt stream, not a passive Workstream queue status. */
export function isDeskPromptAdmitted(event: DeskStreamEvent): boolean {
  return (event.type === "status" && event.queueAccepted === true)
    || (event.type === "message" && event.verifiedUser === true && event.message.role === "user" && !event.message.collaborationOrigin);
}

/** Deferred rollout/restart retries wait for a newer successful snapshot instead of spin-looping. */
export function isPendingSendReadyForRetry(waitForSnapshotVersion: number | undefined, snapshotVersion: number): boolean {
  return waitForSnapshotVersion === undefined || snapshotVersion >= waitForSnapshotVersion;
}

/**
 * Merges a lightweight Workstream list into the current view (#1385). Bridge
 * status is authoritative, except for a Workstream whose live stream this tab
 * owns. Retained messages are kept; `stale` lists other Workstreams whose transcript
 * must reload, and `settled` reports that the selected Workstream's status or
 * activity time or retained history changed, so its transcript must reload.
 */
export function mergeWorkstreamList(previous: DeskSnapshot | null, data: DeskSnapshot, selectedId: string, sending: ReadonlySet<string>) {
  const stale: string[] = [];
  let settled = false;
  const workstreams = data.workstreams.map((item) => {
    const old = previous?.workstreams.find((candidate) => candidate.id === item.id);
    if (!old) return item;
    // The open HTTP stream does not own Run truth. Preserve live presentation
    // only against a stale poll; a newer Bridge Run start/end is authoritative.
    if (sending.has(item.id) && !(Date.parse(item.updatedAt) > Date.parse(old.updatedAt))) {
      return { ...item, status: old.status, updatedAt: old.updatedAt, historyRevision: old.historyRevision, messages: old.messages };
    }
    if (old.status !== item.status || old.updatedAt !== item.updatedAt || old.historyRevision !== item.historyRevision || ((old.queuedCount ?? 0) > 0 && (item.queuedCount ?? 0) === 0)) {
      if (item.id !== selectedId) stale.push(item.id);
      else settled = true; // includes a Run another tab started and finished between polls
    }
    return { ...item, messages: old.messages };
  });
  const selected = workstreams.some((item) => item.id === selectedId && !item.archived)
    ? selectedId : workstreams.find((item) => !item.archived)?.id || "";
  return { snapshot: { ...data, workstreams }, selected, stale, settled: settled && selected === selectedId };
}

/** An open HTTP request alone must not keep Stop visible after a Run settles. */
export function isWorkstreamRunActive(workstream: Workstream | null | undefined): boolean {
  return Boolean(workstream && (workstream.status === "running" || workstream.status === "waiting"
    || workstream.status === "queued" || (workstream.queuedCount ?? 0) > 0));
}

/** A linked successor is already admitted; it belongs to active Run/Stop, not the schedule. */
export function pendingDeskContinuations(schedules: DeskSchedules | undefined, workstreamId: string | undefined) {
  return schedules?.continuations.filter((item) => item.sessionId === workstreamId && item.cancellable) ?? [];
}

/** Older appliances have no separate schedule control; retain their Stop escape hatch. */
export function isDeskStopVisible(workstream: Workstream | null | undefined, schedules: DeskSchedules | undefined): boolean {
  return schedules === undefined ? isWorkstreamRunActive(workstream) : workstream?.status === "running";
}

/** Composer session slot: Stop replaces Rotate during an active Run and restores Rotate when it settles. */
export function deskComposerSessionAction(
  workstream: Workstream | null | undefined,
  schedules: DeskSchedules | undefined,
  hasRotate: boolean,
): "stop" | "rotate" | "none" {
  if (isDeskStopVisible(workstream, schedules)) return "stop";
  return workstream && hasRotate ? "rotate" : "none";
}

/** Multipart FormData may persist CRLF while the optimistic draft keeps LF. Compare only; never alter content. */
function sameUserText(a: string, b: string | undefined): boolean {
  return b !== undefined && a.replace(/\r\n?/g, "\n") === b.replace(/\r\n?/g, "\n");
}

/** Only accepted attachment submissions can match Bridge-generated file markers. */
function matchesRetainedUser(local: Workstream["messages"][number], saved: string | undefined, settled: boolean): boolean {
  if (sameUserText(local.text, saved)) return true;
  if (!settled || !local.admitted || !local.submittedAttachments || saved === undefined) return false;
  const base = (local.text || "Please review the attached files.").replace(/\r\n?/g, "\n");
  const actual = saved.replace(/\r\n?/g, "\n");
  if (!actual.startsWith(`${base}\n\n`)) return false;
  const suffix = actual.slice(base.length + 2).split("\n");
  return suffix.length === local.submittedAttachments && suffix.every((line) => /^\[Attached file: [^\]\n]+\]$/.test(line));
}

/** Older history may omit a correlation already verified on this exact
 * durable user row. Preserve it, never infer one from message text. */
function keepKnownOperation(message: Workstream["messages"][number], local?: Workstream["messages"][number]): Workstream["messages"][number] {
  return message.role === "user" && !message.collaborationOrigin && !message.operationId
    && local?.id === message.id && local.role === "user" && !local.collaborationOrigin && local.operationId
    && local.replyTo?.id === message.replyTo?.id
    ? { ...message, operationId: local.operationId } : message;
}

/**
 * Retained history is authoritative, but a live stream may already hold a
 * longer copy of the same message or a newer one; keep those by stable ID.
 */
const replyOperationKey = (id: string | undefined, replyId?: string) => `${id ?? ""}\0${replyId ?? ""}`;

export function mergeMessages(retained: Workstream["messages"], local: Workstream["messages"], settled = false, cancelled = false): Workstream["messages"] {
  const byId = new Map(local.map((message) => [message.id, message]));
  const merged = retained.map((message) => {
    const live = byId.get(message.id);
    // While a Run is active, history may lag behind the live preview. Once the
    // Run has settled, retained Bridge content is authoritative even if shorter.
    return !settled && live && live.role !== "user" && live.text.length > message.text.length ? live : keepKnownOperation(message, live);
  });
  const retainedIds = new Set(retained.map((message) => message.id));
  const retainedOperations = new Set(retained.filter((message) => message.role === "user" && !message.collaborationOrigin && message.operationId).map((message) => replyOperationKey(message.operationId, message.replyTo?.id)));
  // Only the newest retained turn can be this tab's optimistic prompt.
  // Only an executed transcript turn may deduplicate a local submission by text.
  // Guest-owned queued messages already have stable operation IDs.
  const retainedUsers = retained.filter((message) => message.role === "user" && !message.id.startsWith("user-"));
  const latestRetainedUser = retainedUsers.at(-1);
  const latestUserText = latestRetainedUser?.operationId || latestRetainedUser?.collaborationOrigin || latestRetainedUser?.replyTo ? undefined : latestRetainedUser?.text;
  const matched = new Set<string>();
  // One-to-one, ordered fallback for an interrupted SSE; verified operation IDs are preferred.
  return [...merged, ...local.filter((message) => {
    if (retainedIds.has(message.id)) return false;
    if (message.role === "user" && message.id.startsWith("user-") && retainedOperations.has(replyOperationKey(message.id.slice(5), message.replyTo?.id))) return false;
    // A Run being cancelled does not prove the user's message was cancelled;
    // Augment can carry it into a replacement Run. Only drop assistant previews.
    if (settled && (message.state === "cancelled" || (cancelled && message.state === "pending"))
      && message.role === "assistant") return false;
    if (message.role !== "user" || !message.id.startsWith("user-")) return true;
    if (settled && message.state === "failed") return false;
    if (message.replyTo) return true; // A quoted submission is correlated by operation, never by text.
    if (message.admitted && sameUserText(message.text, latestUserText) && !message.submittedAttachments) return false;
    const match = settled && message.admitted && retainedUsers.find((saved) => !saved.operationId && !saved.collaborationOrigin && !saved.replyTo && !matched.has(saved.id)
      && matchesRetainedUser(message, saved.text, true));
    if (match) { matched.add(match.id); return false; }
    return true;
  })];
}

/**
 * Truthful copy for the passive admission status (#1387). Only a confirmed
 * `provider_auth_required` response or `provider_reauth_required` status
 * implies a lost sign-in; setup, provisioning and unknown states never do.
 */
export function readinessNotice(status: string | undefined, errorCode = ""): { title: string; body: string; kind: "provider-auth" | "provisioning" | "setup" | "unavailable" } {
  if (errorCode === "provider_auth_required" || status === "provider_reauth_required") {
    return { title: "Reconnect your AI provider", body: "Your AI provider needs signing in again before a new Run can start.", kind: "provider-auth" };
  }
  if (status === "provisioning") {
    return { title: "Your workspace is being set up", body: "New work can start when setup finishes.", kind: "provisioning" };
  }
  if (status === "authentication_pending" || status === "ready_to_authenticate") {
    return { title: "Finish provider setup", body: "Configure and sign in to an AI provider to start new work.", kind: "setup" };
  }
  return { title: "Workspace temporarily unavailable", body: "New work cannot start right now. Try again shortly.", kind: "unavailable" };
}

/** A submitted prompt can still be queued/running even when no durable user turn is visible yet. */
function isSettledStatus(status: Workstream["status"]): boolean {
  return status === "idle" || status === "failed" || status === "cancelled" || status === "expired";
}

/** Applies a retained transcript to one Workstream. History never writes status; the list and live stream own it. */
export function applyHistory(snapshot: DeskSnapshot | null, id: string, retained: Workstream["messages"], historyStatus?: Workstream["status"]): DeskSnapshot | null {
  return snapshot && { ...snapshot, workstreams: snapshot.workstreams.map((item) => item.id === id ? { ...item, messages: mergeMessages(retained, item.messages, isSettledStatus(historyStatus ?? item.status), (historyStatus ?? item.status) === "cancelled") } : item) };
}

/** Durable turns and live tool/plan rows share the same absolute turn index. */
function historyOrder(message: Workstream["messages"][number]): number | null {
  const retained = /:(user|assistant):(\d+)$/.exec(message.id);
  if (retained) return Number(retained[2]) * 3 + (retained[1] === "assistant" ? 2 : 0);
  // messageFromUpdate uses <session>:<turn>:<kind>:<toolId> for live activity.
  // Keep those rows between the corresponding prompt and final answer when history lands.
  const activity = message.role === "activity"
    ? /:(\d+):(tool_call|tool_call_update|plan):/.exec(message.id) : null;
  return activity ? Number(activity[1]) * 3 + 1 : null;
}

/** Merge a bounded history page without discarding older pages or a concurrent live Run. */
export function applyPagedHistory(
  snapshot: DeskSnapshot | null,
  id: string,
  page: Workstream["messages"],
  newest: boolean,
  historyStatus?: Workstream["status"],
): DeskSnapshot | null {
  if (!snapshot) return null;
  return { ...snapshot, workstreams: snapshot.workstreams.map((workstream) => {
    if (workstream.id !== id) return workstream;
    const byId = new Map(workstream.messages.map((message) => [message.id, message]));
    for (const message of page) {
      const local = byId.get(message.id);
      // Retained finals replace provisional previews after settlement, including
      // shorter retry results. During an active Run preserve newer live progress.
      if (!local || message.displayOnly || local.role === "user" || isSettledStatus(historyStatus ?? workstream.status)
        || local.text.length <= message.text.length) byId.set(message.id, keepKnownOperation(message, local));
    }
    const retainedUsers = newest ? page.filter((message) => message.role === "user" && !message.id.startsWith("user-")) : [];
    const retainedOperations = new Set(page.filter((message) => message.role === "user" && !message.collaborationOrigin && message.operationId).map((message) => replyOperationKey(message.operationId, message.replyTo?.id)));
    const newestRetainedUser = retainedUsers.at(-1);
    const newestUser = newestRetainedUser?.operationId || newestRetainedUser?.collaborationOrigin || newestRetainedUser?.replyTo ? undefined : newestRetainedUser?.text;
    const matched = new Set<string>();
    const settled = isSettledStatus(historyStatus ?? workstream.status);
    const merged = [...byId.values()].filter((message) => {
      if (newest && message.displayOnly && !page.some(saved => saved.id === message.id)) return false;
      if (newest && settled && (message.state === "cancelled" || ((historyStatus ?? workstream.status) === "cancelled" && message.state === "pending"))
        && message.role === "assistant"
        && !page.some((saved) => saved.id === message.id)) return false;
      // Exact operation reconciliation also applies to older history pages.
      // A newer page may have arrived first while the local Send was uncertain.
      if (message.role === "user" && message.id.startsWith("user-")
        && retainedOperations.has(replyOperationKey(message.id.slice(5), message.replyTo?.id))) return false;
      if (!newest || !message.id.startsWith("user-") || message.role !== "user") return true;
      // An operation-ID message returned by the guest is already authoritative;
      // never match it against itself and discard its cancelled/uncertain text.
      if (page.some((saved) => saved.id === message.id)) return true;
      if (settled && message.state === "failed") return false;
      if (message.replyTo) return true;
      if (message.admitted && !message.submittedAttachments && sameUserText(message.text, newestUser)) return false;
      const match = settled && message.admitted && retainedUsers.find((saved) => !saved.operationId && !saved.collaborationOrigin && !saved.replyTo && !matched.has(saved.id)
        && matchesRetainedUser(message, saved.text, true));
      if (match) { matched.add(match.id); return false; }
      return true;
    });
    // Sort ordinary turns by their authoritative ordinal, then merge the
    // unindexed rows by actual instant. Mixing both comparisons in one sort
    // is not transitive when retained clocks disagree with turn order.
    const ordered = merged.filter(message => historyOrder(message) !== null)
      .sort((a, b) => historyOrder(a)! - historyOrder(b)!);
    const time = (message: Workstream["messages"][number]) => parseMessageDate(message.createdAt)?.getTime() ?? Infinity;
    const unindexed = merged.filter(message => historyOrder(message) === null)
      .sort((a, b) => time(a) - time(b) || a.id.localeCompare(b.id));
    merged.length = 0;
    let index = 0;
    for (const message of ordered) {
      const at = parseMessageDate(message.createdAt)?.getTime();
      while (at !== undefined && index < unindexed.length && time(unindexed[index]) < at) merged.push(unindexed[index++]);
      merged.push(message);
    }
    merged.push(...unindexed.slice(index));
    return { ...workstream, messages: merged };
  }) };
}

/** Passive receipt projections and internal resumption prompts are not conversation messages. */
export function isHiddenCollaborationMessage(message: Workstream["messages"][number]): boolean {
  return (message.role === "user" && message.collaborationOrigin?.kind === "resumption")
    || (message.displayOnly === true && message.role === "assistant" && message.id.startsWith("collaboration-report:"));
}

export function delegatedPromptLabel(message: Workstream["messages"][number]): string | undefined {
  if (message.role !== "user") return undefined;
  const origin = message.collaborationOrigin;
  if (origin?.kind === "mcp") return origin.title?.trim() ? `From ${origin.title.trim()} (MCP)` : "From MCP";
  if (origin?.kind === "routine") return origin.title?.trim() ? `Scheduled routine: ${origin.title.trim()}` : "Scheduled routine";
  return origin?.kind === "delegated" ? "From " + (origin.title?.trim() || "another Workstream") : undefined;
}

/** The Bridge-authoritative origin permits display-only removal of its exact preamble. */
export function routineDisplayText(message: Workstream["messages"][number]): string {
  const { text, collaborationOrigin: origin } = message;
  if (message.role !== "user" || origin?.kind !== "routine") return text;
  // Preserve the literal name (including internal newlines/punctuation). Older
  // accepted queue entries may prove routine origin but have no name snapshot;
  // only an unambiguous single-line header can be recognised in that case.
  const header = origin.title?.trim() ? "[Scheduled routine: " + origin.title + "]\n"
    : /^\[Scheduled routine: [^\r\n]+\]\n/.exec(text)?.[0];
  if (!header || !text.startsWith(header)) return text;
  const preamble = /^This instruction was explicitly authorised earlier and was scheduled for (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\.\nCarry out the stored instruction now using the current conversation context\.\nDo not create, edit, disable, or delete scheduled routines from this triggered Run\.\n\n/.exec(text.slice(header.length));
  if (!preamble || parseMessageDate(preamble[1])?.toISOString() !== preamble[1]) return text;
  return text.slice(header.length + preamble[0].length);
}

/** Copy only the chosen conversational turns, once, in retained chronological order. */
export function selectedConversationText(messages: Workstream["messages"], selected: ReadonlySet<string>, assistantLabel = "Agent Bridge"): string {
  return messages
    .filter((message) => selected.has(message.id) && !isHiddenCollaborationMessage(message) && (message.role === "user" || message.role === "assistant"))
    .map((message) => {
      const author = message.role === "user" ? delegatedPromptLabel(message) ?? "You" : assistantLabel;
      const note = message.role !== "assistant" ? "" : message.state === "failed" ? "\n[Incomplete response]" : message.state === "cancelled" ? "\n[Stopped — partial response]" : "";
      return `${author}:\n${routineDisplayText(message)}${note}`;
    })
    .join("\n\n");
}

/** Apply one streamed conversation projection; notices and transient commentary are not retained. */
export function applyDeskStreamEvent(previous: DeskSnapshot | null, workstreamId: string, event: DeskStreamEvent): DeskSnapshot | null {
  if (!previous) return previous;
  return { ...previous, workstreams: previous.workstreams.map((item) => {
    if (item.id !== workstreamId) return item;
    if (event.type === "message") {
      // This is the same verified operation that authorizes replacing the
      // optimistic row. Retain it on the durable user projection so its
      // presentation identity (and row DOM) need not change.
      const message = event.verifiedUser && event.operationId && event.message.role === "user" && !event.message.collaborationOrigin
        ? { ...event.message, operationId: event.operationId } : event.message;
      if (message.role === "user" && !event.verifiedUser && !message.id.startsWith("user-")) return item;
      // Only the verified durable turn replaces this operation's optimistic bubble.
      const optimisticId = event.verifiedUser && event.operationId ? `user-${event.operationId}` : "";
      const withoutOptimistic = optimisticId && optimisticId !== message.id
        ? item.messages.filter((row) => row.id !== optimisticId) : item.messages;
      const exists = withoutOptimistic.some((row) => row.id === message.id);
      if (exists) return { ...item, messages: withoutOptimistic.map((row) => row.id === message.id ? message : row) };
      // The verified user turn arrives after answer streaming: preserve its original position.
      if (event.verifiedUser && optimisticId && item.messages.some((row) => row.id === optimisticId)) {
        return { ...item, messages: item.messages.map((row) => row.id === optimisticId ? message : row) };
      }
      if (event.verifiedUser) {
        const answerIndex = withoutOptimistic.findIndex((row) => row.id === message.id.replace(":user:", ":assistant:"));
        if (answerIndex >= 0) {
          const ordered = [...withoutOptimistic];
          ordered.splice(answerIndex, 0, message);
          return { ...item, messages: ordered };
        }
      }
      return { ...item, messages: [...withoutOptimistic, message] };
    }
    if (event.type === "status") return { ...item, status: event.status,
      messages: event.operationId && isDeskPromptAdmitted(event)
        ? item.messages.map((message) => message.id === `user-${event.operationId}` ? { ...message, admitted: true } : message)
        : item.messages };
    if (event.type === "approval") {
      const message: DeskMessage = { id: `approval-${event.permission.id}`, role: "approval", text: event.permission.toolCall.title || "The agent requests permission to perform an action.", createdAt: new Date().toISOString(), permission: { id: event.permission.id, options: event.permission.options } };
      return { ...item, messages: [...item.messages.filter((entry) => entry.id !== message.id), message] };
    }
    if (event.type === "approval_resolved") return { ...item, messages: item.messages.filter((message) => message.permission?.id !== event.permissionId) };
    return item;
  }) };
}
