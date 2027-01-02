import type { OutwardReplyReference as DeskReplyReference } from "../outwardReplyReferenceContract.js";

export type WorkstreamStatus = "running" | "waiting" | "attention" | "failed" | "cancelled" | "expired" | "queued" | "idle";
export type Provider = "codex" | "claude" | "grok" | "antigravity" | "opencode" | "cursor";
export type FallbackProvider = Provider;
export type ProviderFallbackReason = "capacity" | "auth_required" | "provider_stall" | "provider_unavailable" | "provider_transport_failure";
export type MessageRole = "user" | "assistant" | "activity" | "approval";

export interface DeskArtifact {
  id: string;
  runId: string;
  turnIndex: number;
  name: string;
  mimeType: string;
  size: number;
  expiresAt: string;
  availability?: "expired" | "evicted";
}

export interface DeskAttachment {
  name: string;
  mimeType: string;
  size: number;
}

export interface CollaborationPromptOrigin {
  kind: "delegated" | "resumption" | "mcp" | "routine";
  sessionId?: string;
  title: string | null;
}

export interface DeskMessage {
  id: string;
  role: MessageRole;
  text: string;
  createdAt: string;
  state?: "pending" | "complete" | "failed" | "cancelled";
  permission?: { id: string; options: Array<{ optionId: string; name: string; kind: string }> };
  artifacts?: DeskArtifact[];
  /** Accepted attachment metadata only; no retained upload bytes. */
  attachments?: DeskAttachment[];
  /** Optimistic-only fields; Bridge remains the durable message owner. */
  submittedAttachments?: number;
  admitted?: boolean;
  /** Bridge-authoritative correlation of an executed user turn with one Send. */
  operationId?: string;
  /** Bridge-authoritative display origin of an agent-submitted turn. */
  collaborationOrigin?: CollaborationPromptOrigin;
  /** Bridge-owned reply identity and immutable display snapshot. */
  replyTarget?: DeskReplyReference;
  replyTo?: DeskReplyReference;
  /** Server-owned display snapshot, returned only on the newest page. */
  displayOnly?: true;
}

export interface ProviderContext { used: number; size: number; observedAt: number }

export interface Workstream {
  id: string;
  title: string;
  provider: Provider;
  status: WorkstreamStatus;
  /** True only for Bridge-proven process shutdown, never user Stop. */
  interrupted?: boolean;
  queuedCount?: number;
  updatedAt: string;
  historyRevision?: string;
  context?: ProviderContext | null;
  archived?: boolean;
  messages: DeskMessage[];
}

export interface DeskCommand {
  name: string;
  description: string;
  available: boolean;
  disabledReason?: string;
  confirmationRequired?: boolean;
}

export interface SensorCheck { name: string; status: "green" | "amber" | "red"; message: string; value?: string | number }
export interface SensorReport { sensorId: string; label: string; status: SensorCheck["status"]; checks: SensorCheck[]; summary: string; timestamp: string }

export interface DeskCommandOption {
  label: string;
  selected: boolean;
  token: string;
  displayName?: string;
  group?: string;
  tier?: "free" | "paid";
  router?: boolean;
}

/** Negotiated cache-only observation; unavailable is not a supported empty chooser. */
export interface DeskChoiceContext {
  provider: Provider;
  model: string | null;
  status: "observed" | "unavailable";
  observedAt: number | null;
}
export interface DeskCommandResult {
  choiceContext?: DeskChoiceContext;
  session?: { state: "fresh_on_next_run"; provider: Provider };
  text: string;
  sensorReports?: SensorReport[];
  effectiveValue?: string;
  options?: DeskCommandOption[];
}

export type DeskStreamEvent = (
  | { type: "message"; message: DeskMessage; verifiedUser?: boolean; appendFrom?: number }
  | { type: "status"; status: WorkstreamStatus; queueAccepted?: boolean; capacityDeferred?: boolean }
  | { type: "provider_fallback"; fromProvider: FallbackProvider; toProvider: FallbackProvider; reason: ProviderFallbackReason }
  /** Live-only, bounded agent commentary; never part of messages, replay or history. */
  | { type: "commentary"; key: string; text: string }
  | { type: "commentary_clear" }
  | { type: "complete" }
  | { type: "error"; message: string; code?: "history_unavailable" | "prompt_outcome_unknown" | "reply_reference_unavailable" }
  | { type: "approval"; permission: { id: string; sessionId: string; toolCall: { title?: string }; options: Array<{ optionId: string; name: string; kind: string }> } }
  | { type: "approval_resolved"; permissionId: string }
) & { id?: number; operationId?: string };

/** Passive Desk admission from the gateway; it never claims a provider is signed in. */
export interface DeskAccess {
  canStart: boolean;
  canManage: boolean;
  status: string;
}

export interface DeskContinuation {
  id: string; sessionId: string; title: string | null; reason: string; dueAt: string; expiresAt: string;
  state: "pending" | "claimed"; capacityWait: boolean; cancellable: boolean;
}
export interface DeskRoutine {
  id: string; sessionId: string; title: string | null; name: string;
  schedule: { type: "once"; localDateTime: string } | { type: "weekly"; weekdays: number[]; time: string };
  timezone: string; enabled: boolean; nextAt: string | null; archived: boolean; resumable: boolean;
}
export interface DeskSchedules {
  continuations: DeskContinuation[];
  routines: DeskRoutine[];
}
export type DeskScheduleAction = { kind: "continuation"; id: string; action: "cancel" }
  | { kind: "routine"; id: string; action: "run" | "pause" | "resume" | "delete" };

export interface DeskSnapshot {
  /** Browser read selection: false means the archive has not been requested. */
  includesArchived?: boolean;
  /** Present only on a negotiated provider-choice-capable control connection. */
  providerChoiceReads?: true;
  /** Present only when the connected Bridge advertises schedule management. */
  schedules?: DeskSchedules;
  schedulesUnavailable?: boolean;
  workstreams: Workstream[];
  access?: DeskAccess;
  providers: Array<{ id: Provider; label: string; available: boolean; reason?: string }>;
  commands: DeskCommand[];
}

/** Read-only proof of one exact Send, never a task outcome. */
export interface DeskRequestEvidence { operationId: string; admission: "accepted" | "unknown" }
