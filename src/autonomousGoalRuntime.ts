import { randomUUID } from "node:crypto";
import type { BridgeDb, ExecutionLaneHandle } from "./db.js";
import { openProductionDb } from "./db.js";
import { BridgeEngine, type SurfaceNeutralTurnInput } from "./engine.js";
import { EventStore } from "./events/store.js";
import { killRunOwnedDescendants } from "./runOwnedProcesses.js";
import { loadBotsConfig, resolveExecutionCapacityConfig, resolveExecutionMode } from "./config.js";
import { acquireRunExecutionCapacity, openExecutionCapacityCoordinator, ProviderExecutionCapacityError, type ExecutionCapacityOptions, type RunExecutionCapacity } from "./executionCapacity.js";
import { HOST_CAPACITY_RETRY_SECONDS } from "./providers/capacityRetryTiming.js";
import { executionLaneCoordinator } from "./executionLaneCoordinator.js";
import { abortCliProcess } from "./cli.js";
import { defaultSoulPath, loadSoulContext, normalizeSoulMode } from "./soul.js";
import { createAutonomyDispositionChannel, type AutonomyDisposition, type AutonomyDispositionRecord } from "./autonomyDisposition.js";
import { isShutdownRequested } from "./cliSupervisor.js";
import type { BotConfig, BotKind, BridgeConfig } from "./types.js";

export const AUTONOMOUS_EVENT_SOURCE = "autonomous" as const;
export const AUTONOMOUS_EVENT_KIND = "goal_wake" as const;
export const AUTONOMOUS_SUPERVISOR_INPUT_KIND = "supervisor_input" as const;
export const AUTONOMOUS_RUN_SURFACE = "autonomous" as const;
export const AUTONOMOUS_RUN_AUTHORITY_SCOPE = "goal-constraints-only" as const;
export const AUTONOMOUS_RUN_CHAT_KEY_PREFIX = "autonomous:";
const MAX_EVIDENCE_CHARS = 2_000;
const MAX_TOTAL_EVIDENCE_CHARS = 8_000;
const MAX_REASON_CHARS = 300;
const MAX_AUTONOMOUS_SUPERVISOR_INPUT_CHARS = 3_000;
const MAX_AUTONOMOUS_SUPERVISOR_INPUT_TOTAL_CHARS = 6_000;
const MAX_AUTONOMOUS_SUPERVISOR_INPUTS_PER_CYCLE = 8;
const MAX_AUTONOMOUS_SUPERVISOR_MESSAGE_IDS = 32;
const MAX_AUTONOMOUS_SUPERVISOR_ROUTE_FIELD_CHARS = 256;
const AUTONOMOUS_SUPERVISOR_SETTING_PREFIX = "autonomy:supervisor:";
const AUTONOMY_CONTINUE_WAKE_REASON = "provider requested continuation";
const AUTONOMY_RECOVERY_WAKE_REASON = "recoverable execution failure; inspect, repair, qualify, and resume the original goal";
const CARRIED_FORWARD_INPUT_PREFIX = "[repeated from a cycle that failed before reconciling; it may already have been acted upon, so observe current truth before acting on it again] ";

export type AutonomousGoalStatus = "active" | "complete" | "blocked" | "cancelled" | "budget_exhausted";

export interface AutonomousGoal {
  goalId: string;
  prompt: string;
  constraints: string[];
  bot: BotKind;
  maxCycles: number;
  cycle: number;
  status: AutonomousGoalStatus;
  evidence: string[];
}

export interface AutonomousSupervisorRoute {
  surface: string;
  address: string;
  identity?: string;
  thread?: string;
}

export interface AutonomousSupervisorState {
  route: AutonomousSupervisorRoute;
  messageIds: number[];
}

export interface CreateAutonomousGoalIfNoneActiveResult {
  goal: AutonomousGoal;
  created: boolean;
}

export class AutonomousGoalLaneUnavailableError extends Error {
  constructor(goalId: string) {
    super(`execution lane ${AUTONOMOUS_RUN_SURFACE}:${AUTONOMOUS_RUN_CHAT_KEY_PREFIX}${goalId} is already held`);
    this.name = "AutonomousGoalLaneUnavailableError";
  }
}

export class AutonomousGoalProgressError extends Error {
  constructor(goalId: string) {
    super(`active autonomous goal ${goalId} has no pending or recoverable autonomous wake`);
    this.name = "AutonomousGoalProgressError";
  }
}

function goalChatKey(goalId: string): string {
  return `${AUTONOMOUS_RUN_CHAT_KEY_PREFIX}${goalId}`;
}

function rowToGoal(row: any): AutonomousGoal {
  return {
    goalId: row.goal_id,
    prompt: row.prompt,
    constraints: JSON.parse(row.constraints_json),
    bot: row.bot,
    maxCycles: row.max_cycles,
    cycle: row.cycle,
    status: row.status,
    evidence: JSON.parse(row.evidence_json),
  };
}

export function getAutonomousGoal(db: BridgeDb, goalId: string): AutonomousGoal {
  const row = db.raw.prepare("SELECT * FROM autonomous_goals WHERE goal_id = ?").get(goalId);
  if (!row) throw new Error(`autonomous goal ${goalId} not found`);
  return rowToGoal(row);
}

function scheduleWake(db: BridgeDb, goalId: string, input: { key: string; reason: string; reconciliationUsed?: boolean }): boolean {
  const existing = db.getEventReceiptByIdempotencyKey(input.key);
  if (existing) return false;
  db.createEventReceipt({
    event_id: input.key,
    source: AUTONOMOUS_EVENT_SOURCE,
    event_kind: AUTONOMOUS_EVENT_KIND,
    idempotency_key: input.key,
    received_at: new Date().toISOString(),
    occurred_at: new Date().toISOString(),
    payload_json: JSON.stringify({ goalId, reason: input.reason.slice(0, MAX_REASON_CHARS), ...(input.reconciliationUsed ? { reconciliationUsed: true } : {}) }),
    authority_scope: AUTONOMOUS_RUN_AUTHORITY_SCOPE,
  });
  return true;
}

export class SqliteAutonomousGoalStore {
  constructor(private readonly db: BridgeDb) {}

  scheduleWake(goalId: string, input: { key: string; reason: string }): boolean {
    return scheduleWake(this.db, goalId, input);
  }
}

export function createAutonomousGoal(db: BridgeDb, input: {
  goalId: string;
  prompt: string;
  constraints: string[];
  bot: BotKind;
  maxCycles: number;
  initialEvidence?: string[];
}): AutonomousGoal {
  if (!input.goalId || !input.prompt || !Number.isInteger(input.maxCycles) || input.maxCycles < 1) {
    throw new Error("goalId, prompt, and a positive integer maxCycles are required");
  }
  db.runInTransaction(() => {
    db.raw.prepare(`INSERT INTO autonomous_goals
      (goal_id, prompt, constraints_json, bot, max_cycles, evidence_json) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(input.goalId, input.prompt, JSON.stringify(input.constraints), input.bot, input.maxCycles, JSON.stringify((input.initialEvidence ?? []).slice(-8)));
    scheduleWake(db, input.goalId, { key: `${input.goalId}:wake:0`, reason: "initial" });
  });
  return getAutonomousGoal(db, input.goalId);
}

function supervisorSettingKey(goalId: string): string {
  return `${AUTONOMOUS_SUPERVISOR_SETTING_PREFIX}${goalId}`;
}

function boundedSupervisorRoute(route: AutonomousSupervisorRoute): AutonomousSupervisorRoute {
  const boundedField = (name: string, value: string | undefined, required = false): string | undefined => {
    if (value === undefined && !required) return undefined;
    if (typeof value !== "string" || !value.trim() || value.length > MAX_AUTONOMOUS_SUPERVISOR_ROUTE_FIELD_CHARS) {
      throw new Error(`invalid autonomous supervisor ${name}`);
    }
    return value;
  };
  return {
    surface: boundedField("surface", route.surface, true)!,
    address: boundedField("address", route.address, true)!,
    ...(route.identity === undefined ? {} : { identity: boundedField("identity", route.identity)! }),
    ...(route.thread === undefined ? {} : { thread: boundedField("thread", route.thread)! }),
  };
}

function parseSupervisorState(raw: string | null): AutonomousSupervisorState | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as AutonomousSupervisorState;
    if (!value || typeof value !== "object" || !Array.isArray(value.messageIds)) return null;
    return {
      route: boundedSupervisorRoute(value.route),
      messageIds: value.messageIds.filter((id) => Number.isSafeInteger(id) && id > 0).slice(-MAX_AUTONOMOUS_SUPERVISOR_MESSAGE_IDS),
    };
  } catch {
    return null;
  }
}

export function getAutonomousSupervisorState(db: BridgeDb, goalId: string): AutonomousSupervisorState | null {
  return parseSupervisorState(db.getSetting(supervisorSettingKey(goalId)));
}

export function recordAutonomousSupervisorMessageId(db: BridgeDb, goalId: string, messageId: number): void {
  if (!Number.isSafeInteger(messageId) || messageId <= 0) throw new Error("invalid autonomous supervisor message id");
  db.runInTransaction(() => {
    const state = getAutonomousSupervisorState(db, goalId);
    if (!state) return;
    const messageIds = [...state.messageIds.filter((id) => id !== messageId), messageId].slice(-MAX_AUTONOMOUS_SUPERVISOR_MESSAGE_IDS);
    db.setSetting(supervisorSettingKey(goalId), JSON.stringify({ ...state, messageIds }));
  });
}

export function createAutonomousGoalIfNoneActive(db: BridgeDb, input: {
  goalId: string;
  prompt: string;
  constraints: string[];
  bot: BotKind;
  maxCycles: number;
  initialEvidence?: string[];
  supervisorRoute?: AutonomousSupervisorRoute;
}): CreateAutonomousGoalIfNoneActiveResult {
  if (!input.goalId || !input.prompt || !Number.isInteger(input.maxCycles) || input.maxCycles < 1) {
    throw new Error("goalId, prompt, and a positive integer maxCycles are required");
  }
  let existingGoalId: string | null = null;
  let created = false;
  db.runInTransaction(() => {
    const active = db.raw.prepare("SELECT goal_id FROM autonomous_goals WHERE status = 'active' ORDER BY created_at DESC, goal_id DESC").all() as Array<{ goal_id: string }>;
    if (active.length > 1) throw new Error("multiple active autonomous Episodes; refusing ambiguous start");
    if (active.length === 1) {
      existingGoalId = active[0].goal_id;
      return;
    }
    const route = input.supervisorRoute ? boundedSupervisorRoute(input.supervisorRoute) : null;
    db.raw.prepare(`INSERT INTO autonomous_goals
      (goal_id, prompt, constraints_json, bot, max_cycles, evidence_json) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(input.goalId, input.prompt, JSON.stringify(input.constraints), input.bot, input.maxCycles, JSON.stringify((input.initialEvidence ?? []).slice(-8)));
    scheduleWake(db, input.goalId, { key: `${input.goalId}:wake:0`, reason: "initial" });
    if (route) {
      db.setSetting(supervisorSettingKey(input.goalId), JSON.stringify({ route, messageIds: [] } satisfies AutonomousSupervisorState));
    }
    created = true;
  });
  const goal = getAutonomousGoal(db, existingGoalId ?? input.goalId);
  return { goal, created };
}

export function recordAutonomousSupervisorInput(db: BridgeDb, input: {
  goalId: string;
  text: string;
  idempotencyKey: string;
}): boolean {
  const text = input.text.trim();
  if (!text || text.length > MAX_AUTONOMOUS_SUPERVISOR_INPUT_CHARS) throw new Error("autonomous supervisor input must be bounded and non-empty");
  if (!input.idempotencyKey || input.idempotencyKey.length > 512) throw new Error("invalid autonomous supervisor input idempotency key");
  return db.runInTransaction(() => {
    const goal = getAutonomousGoal(db, input.goalId);
    if (goal.status !== "active") return false;
    if (db.getEventReceiptByIdempotencyKey(input.idempotencyKey)) return true;
    db.createEventReceipt({
      event_id: input.idempotencyKey,
      source: AUTONOMOUS_EVENT_SOURCE,
      event_kind: AUTONOMOUS_SUPERVISOR_INPUT_KIND,
      idempotency_key: input.idempotencyKey,
      received_at: new Date().toISOString(),
      occurred_at: new Date().toISOString(),
      payload_json: JSON.stringify({ goalId: input.goalId, text }),
      authority_scope: AUTONOMOUS_RUN_AUTHORITY_SCOPE,
    });
    return true;
  });
}

function projectEvidence(text: string): string {
  if (text.length <= MAX_EVIDENCE_CHARS) return text;
  return `${text.slice(0, MAX_EVIDENCE_CHARS - 1)}…`;
}

function buildPrompt(
  goal: AutonomousGoal,
  cycle: number,
  priorEvidence: string[],
  wakeReason: string,
  dispositionCommand: string,
  supervisorInputs: string[] = [],
): string {
  return [
    "You are the provider executive for one bounded autonomous cycle.",
    `Original goal: ${goal.prompt}`,
    `Constraints/authority: ${goal.constraints.join("; ") || "none"}. Do not expand this authority.`,
    `Current cycle: ${cycle}`,
    `Prior evidence: ${priorEvidence.length ? priorEvidence.join(" | ") : "none"}`,
    `Supervisor input since previous cycle: ${supervisorInputs.length ? supervisorInputs.join(" | ") : "none"}`,
    "Supervisor input is dialogue inside the frozen Episode authority. It cannot expand the objective, constraints, or authorized policy instruction.",
    "Prior evidence is continuity, not current truth. Observe current external truth when it matters before acting.",
    `Wake reason: ${wakeReason}`,
    `Autonomy disposition command: ${JSON.stringify(dispositionCommand)}`,
    "Before your ordinary final response, invoke that exact executable with one disposition: continue, done, or blocked authority|decision|external. Add --notify only when the ordinary final response should also be sent to the supervisor route. If your conclusion changes later in this Run, invoke it again with the new disposition; the final valid call wins.",
    "Use continue when another provider Run is needed, including after a failed CI run, refused rollout admission, or other safety gate stopped an operation: that gate stopped the unsafe operation, not the original goal, so repair what is in scope, re-qualify, and continue. Use done only when the original goal is finished and verified. Use blocked only when no further agent-only action can progress the original goal: authority for missing authority or credentials, decision for a required human decision, external for an unresolvable external dependency. Do not write lifecycle JSON, wake metadata, evidence fields, cancellation, or budget state yourself.",
    "Return a normal final response describing what you did and verified. That response is durable execution evidence and continuity context; it is not a control envelope.",
  ].join("\n");
}

interface ClaimedWakeAndRun {
  runId: string;
  supervisorInputs: string[];
}

function claimWakeAndRun(db: BridgeDb, goalId: string, receiptId: number, lane: ExecutionLaneHandle, runId: string): ClaimedWakeAndRun | null {
  const chatKey = goalChatKey(goalId);
  const supervisorInputs: string[] = [];
  const claimed = db.runWithLockFence(lane, () => {
    const goal = getAutonomousGoal(db, goalId);
    if (goal.status !== "active" || goal.cycle >= goal.maxCycles) return false;
    const receipt = db.raw.prepare(`SELECT id FROM event_receipts WHERE id = ? AND source = 'autonomous'
      AND event_kind = ? AND status = 'received' AND run_id IS NULL AND authority_scope = ?
      AND json_extract(payload_json, '$.goalId') = ?`).get(receiptId, AUTONOMOUS_EVENT_KIND, AUTONOMOUS_RUN_AUTHORITY_SCOPE, goalId);
    if (!receipt) return false;
    db.insertRun(runId, { surfaceIdentity: AUTONOMOUS_RUN_SURFACE, chatKey }, goal.bot, lane);
    db.linkEventReceiptRun(receiptId, runId);

    const pending = db.raw.prepare(`SELECT id, payload_json, error_class FROM event_receipts
      WHERE source = 'autonomous' AND event_kind = ? AND status = 'received' AND run_id IS NULL AND authority_scope = ?
        AND json_extract(payload_json, '$.goalId') = ? ORDER BY id LIMIT ?`)
      .all(AUTONOMOUS_SUPERVISOR_INPUT_KIND, AUTONOMOUS_RUN_AUTHORITY_SCOPE, goalId, MAX_AUTONOMOUS_SUPERVISOR_INPUTS_PER_CYCLE) as Array<{ id: number; payload_json: string; error_class: string | null }>;
    let total = 0;
    for (const row of pending) {
      let text = "";
      try {
        const payload = JSON.parse(row.payload_json) as { text?: unknown };
        text = typeof payload.text === "string" ? payload.text.trim() : "";
      } catch {
        // handled below as malformed input
      }
      if (!text || text.length > MAX_AUTONOMOUS_SUPERVISOR_INPUT_CHARS) {
        db.raw.prepare("UPDATE event_receipts SET status = 'failed', error_class = 'malformed_supervisor_input' WHERE id = ? AND status = 'received'").run(row.id);
        continue;
      }
      if (total + text.length > MAX_AUTONOMOUS_SUPERVISOR_INPUT_TOTAL_CHARS) break;
      db.linkEventReceiptRun(row.id, runId);
      supervisorInputs.push(row.error_class === "carried_forward" ? CARRIED_FORWARD_INPUT_PREFIX + text : text);
      total += text.length;
    }
    return true;
  });
  return claimed ? { runId, supervisorInputs } : null;
}

function pendingWake(db: BridgeDb, goalId: string): any | null {
  return db.raw.prepare(`SELECT * FROM event_receipts
    WHERE source = 'autonomous' AND event_kind = 'goal_wake' AND status = 'received'
      AND json_extract(payload_json, '$.goalId') = ? ORDER BY id LIMIT 1`).get(goalId) ?? null;
}

function recoverableWake(db: BridgeDb, goalId: string): any | null {
  return db.raw.prepare(`SELECT * FROM event_receipts
    WHERE source = 'autonomous' AND event_kind = 'goal_wake' AND status = 'run_created'
      AND json_extract(payload_json, '$.goalId') = ? ORDER BY id LIMIT 1`).get(goalId) ?? null;
}

function settleSupervisorInputsForRun(db: BridgeDb, runId: string, status: "completed" | "failed" | "cancelled", errorClass?: string): void {
  db.raw.prepare(`UPDATE event_receipts SET status = ?, error_class = ?, result_reference = ?
    WHERE source = 'autonomous' AND event_kind = ? AND status = 'run_created' AND run_id = ?`)
    .run(status, errorClass ?? null, runId, AUTONOMOUS_SUPERVISOR_INPUT_KIND, runId);
}

/**
 * A recoverable failure keeps the goal active, so supervisor input claimed by
 * the failed Run must not vanish: steering such as "do not deploy yet" has to
 * reach the next cycle. Return it to the durable queue ahead of newer input;
 * the next prompt marks it as possibly already acted upon.
 */
function carrySupervisorInputsForward(db: BridgeDb, runId: string): void {
  db.raw.prepare(`UPDATE event_receipts SET status = 'received', run_id = NULL, error_class = 'carried_forward'
    WHERE source = 'autonomous' AND event_kind = ? AND status = 'run_created' AND run_id = ?`)
    .run(AUTONOMOUS_SUPERVISOR_INPUT_KIND, runId);
}

function retirePendingSupervisorInputs(db: BridgeDb, goalId: string, errorClass: string): void {
  db.raw.prepare(`UPDATE event_receipts SET status = 'cancelled', error_class = ?
    WHERE source = 'autonomous' AND event_kind = ? AND status = 'received'
      AND json_extract(payload_json, '$.goalId') = ?`)
    .run(errorClass, AUTONOMOUS_SUPERVISOR_INPUT_KIND, goalId);
}

/**
 * A recoverable failure that reaches the cycle bound ends the goal. Say so
 * explicitly in the supervisor-facing evidence instead of relaying a last
 * response that may still read as work in progress.
 */
function failureOutcomeEvidence(db: BridgeDb, goalId: string, cause: string, detail: string): string {
  const after = getAutonomousGoal(db, goalId);
  if (after.status === "active") return detail;
  return `Autonomous goal ended (${after.status}) after ${after.cycle} of ${after.maxCycles} cycles; the final cycle ${cause}.\n${detail}`;
}

function boundedEvidence(goal: AutonomousGoal, evidence: string): string[] {
  const nextEvidence: string[] = [];
  for (const item of [...goal.evidence, evidence].reverse()) {
    const candidate = [...nextEvidence, item];
    if (candidate.join("\n").length > MAX_TOTAL_EVIDENCE_CHARS) break;
    nextEvidence.unshift(item);
  }
  return nextEvidence;
}

/**
 * A claimed wake is deliberately never replayed after restart: the provider
 * boundary may already have been crossed before the process died. Reconcile
 * the orphaned ordinary Run and wake one fresh cycle with bounded evidence.
 */
function recoverUnreconciledWake(db: BridgeDb, lane: ExecutionLaneHandle, goal: AutonomousGoal, receipt: any): void {
  db.runInTransaction(() => {
    const run = receipt.run_id ? db.getRun(receipt.run_id) : null;
    const evidence = "recovered claimed autonomous wake without reconciliation; provider result not replayed";
    const status = run?.status === "cancelled"
      ? "cancelled"
      : goal.cycle + 1 >= goal.maxCycles ? "budget_exhausted" : "active";
    db.recoverUnreconciledAutonomousRun(lane, receipt.id, "autonomous wake orphaned during restart");
    db.recordEventReceiptResult(receipt.id, { status: status === "cancelled" ? "cancelled" : "failed", error_class: "restart_recovery", result_reference: receipt.run_id ?? null });
    db.raw.prepare("UPDATE autonomous_goals SET cycle = ?, status = ?, evidence_json = ?, updated_at = CURRENT_TIMESTAMP WHERE goal_id = ?")
      .run(goal.cycle + 1, status, JSON.stringify(boundedEvidence(goal, evidence)), goal.goalId);
    if (status === "active" && receipt.run_id) carrySupervisorInputsForward(db, receipt.run_id);
    settleSupervisorInputsForRun(db, receipt.run_id ?? "", status === "cancelled" ? "cancelled" : "failed", "restart_recovery");
    if (status === "active") {
      // The provider boundary may have been crossed before the crash. Never
      // replay that Run; wake a fresh cycle with durable evidence instead.
      scheduleWake(db, goal.goalId, { key: `${goal.goalId}:wake:${goal.cycle + 1}`, reason: AUTONOMY_RECOVERY_WAKE_REASON, reconciliationUsed: true });
    } else {
      retirePendingSupervisorInputs(db, goal.goalId, "episode_terminal");
    }
  });
}

interface ReconcileOutcome {
  goalStatus: AutonomousGoalStatus;
  disposition: AutonomyDisposition | null;
  evidence: string;
  notify: boolean;
}

function reconcile(
  db: BridgeDb,
  goal: AutonomousGoal,
  receipt: any,
  runId: string,
  status: "done" | "failed" | "cancelled",
  responseText: string | undefined,
  disposition: AutonomyDispositionRecord | null,
  error: string | undefined,
  reconciliationUsed: boolean,
): ReconcileOutcome {
  return db.runInTransaction(() => {
    const run = db.getRun(runId);
    const currentGoal = getAutonomousGoal(db, goal.goalId);
    const continuityEvidence = projectEvidence(responseText ?? error ?? "autonomous Run did not return evidence");
    const nextEvidence = boundedEvidence(currentGoal, continuityEvidence);

    if (status === "cancelled") {
      if (currentGoal.status === "active") {
        db.raw.prepare("UPDATE autonomous_goals SET cycle = ?, status = 'cancelled', evidence_json = ?, updated_at = CURRENT_TIMESTAMP WHERE goal_id = ?")
          .run(goal.cycle + 1, JSON.stringify(boundedEvidence(currentGoal, `cancelled: ${run.error ?? "owner stop"}`)), goal.goalId);
      }
      db.recordEventReceiptResult(receipt.id, { status: "cancelled", error_class: null, result_reference: runId });
      settleSupervisorInputsForRun(db, runId, "cancelled", "goal_cancelled");
      retirePendingSupervisorInputs(db, goal.goalId, "episode_terminal");
      return { goalStatus: getAutonomousGoal(db, goal.goalId).status, disposition: null, evidence: responseText ?? "", notify: false };
    }

    if (status === "failed") {
      const cause = error !== undefined ? "provider_failure" : "missing_autonomy_disposition";
      const exhausted = goal.cycle + 1 >= goal.maxCycles;
      if (currentGoal.status === "active") {
        db.raw.prepare("UPDATE autonomous_goals SET cycle = ?, status = ?, evidence_json = ?, updated_at = CURRENT_TIMESTAMP WHERE goal_id = ?")
          .run(goal.cycle + 1, exhausted ? "budget_exhausted" : "active", JSON.stringify(nextEvidence), goal.goalId);
        if (!exhausted) scheduleWake(db, goal.goalId, { key: `${goal.goalId}:wake:${goal.cycle + 1}`, reason: AUTONOMY_RECOVERY_WAKE_REASON, reconciliationUsed });
      }
      db.recordEventReceiptResult(receipt.id, { status: "failed", error_class: cause, result_reference: runId });
      if (getAutonomousGoal(db, goal.goalId).status === "active") carrySupervisorInputsForward(db, runId);
      settleSupervisorInputsForRun(db, runId, "failed", cause);
      if (getAutonomousGoal(db, goal.goalId).status !== "active") retirePendingSupervisorInputs(db, goal.goalId, "episode_terminal");
      const detail = error !== undefined ? (responseText ? `${error}\n${responseText}` : error) : responseText ?? "autonomous Run did not return evidence";
      return { goalStatus: getAutonomousGoal(db, goal.goalId).status, disposition: null,
        evidence: failureOutcomeEvidence(db, goal.goalId, error !== undefined ? "failed" : "ended without a disposition", detail), notify: false };
    }

    if (responseText === undefined || !disposition) throw new Error("successful autonomous Run lacks a disposition or answer");
    // The escalation class is the durable terminal classification of a
    // provider-declared blocked objective.
    const escalationClass = disposition.escalation ? `escalation_${disposition.escalation}` : null;
    db.recordEventReceiptResult(receipt.id, { status: "completed", error_class: escalationClass, result_reference: runId });
    settleSupervisorInputsForRun(db, runId, "completed");

    if (currentGoal.status !== "active") {
      retirePendingSupervisorInputs(db, goal.goalId, "episode_terminal");
      return { goalStatus: currentGoal.status, disposition: disposition.disposition, evidence: responseText, notify: disposition.notify };
    }

    let nextStatus: AutonomousGoalStatus;
    if (disposition.disposition === "blocked") {
      nextStatus = "blocked";
    } else if (disposition.disposition === "done") {
      nextStatus = "complete";
    } else {
      nextStatus = goal.cycle + 1 >= goal.maxCycles ? "budget_exhausted" : "active";
    }

    db.raw.prepare("UPDATE autonomous_goals SET cycle = ?, status = ?, evidence_json = ?, updated_at = CURRENT_TIMESTAMP WHERE goal_id = ?")
      .run(goal.cycle + 1, nextStatus, JSON.stringify(nextEvidence), goal.goalId);
    if (disposition.disposition === "continue" && nextStatus === "active") {
      scheduleWake(db, goal.goalId, { key: `${goal.goalId}:wake:${goal.cycle + 1}`, reason: AUTONOMY_CONTINUE_WAKE_REASON });
    } else if (nextStatus !== "active") {
      retirePendingSupervisorInputs(db, goal.goalId, "episode_terminal");
    }
    return { goalStatus: nextStatus, disposition: disposition.disposition, evidence: responseText, notify: disposition.notify };
  });
}

// Provider-neutral observation point after a cycle has reconciled. It carries
// only the ordinary final response plus controller-owned lifecycle projection;
// no raw stdout, transcript, hidden reasoning, tool logs, or model-authored
// event metadata cross this boundary.
export interface CycleReconciledEvent {
  type: "autonomous_cycle_reconciled";
  goalId: string;
  cycle: number;
  runId: string;
  goalStatus: AutonomousGoalStatus;
  disposition: AutonomyDisposition | null;
  evidence: string;
  notify: boolean;
}

export async function runNextAutonomousGoal(
  db: BridgeDb,
  goalId: string,
  engine: Pick<BridgeEngine, "executeSurfaceNeutralTurn">,
  onCycleReconciled?: (event: CycleReconciledEvent) => void,
  capacity: ExecutionCapacityOptions = {},
): Promise<boolean> {
  if (isShutdownRequested()) return false;
  const goal = getAutonomousGoal(db, goalId);
  if (goal.status !== "active") return false;
  const wake = pendingWake(db, goalId);
  const claimed = recoverableWake(db, goalId);
  if (!wake && !claimed) return false;
  const laneHandle: ExecutionLaneHandle | null = db.acquireLock(AUTONOMOUS_RUN_SURFACE, goalChatKey(goalId));
  if (!laneHandle) throw new AutonomousGoalLaneUnavailableError(goalId);
  const coordinator = executionLaneCoordinator(db, AUTONOMOUS_RUN_SURFACE);
  const executionLane = JSON.stringify([AUTONOMOUS_RUN_SURFACE, goalChatKey(goalId)]);
  let lease: RunExecutionCapacity | undefined;
  try {
    const current = getAutonomousGoal(db, goalId);
    const currentClaimed = recoverableWake(db, goalId);
    if (current.status !== "active") return false;
    if (currentClaimed) {
      db.runWithLockFence(laneHandle, () => {
        if (getAutonomousGoal(db, goalId).status === "active") recoverUnreconciledWake(db, laneHandle, current, currentClaimed);
      });
      const recovered = getAutonomousGoal(db, goalId);
      if (recovered.status !== "active" && onCycleReconciled) {
        // A non-terminal recovery stays quiet (the next cycle reports), but a
        // restart that ends the goal at its bound must reach the supervisor.
        try {
          onCycleReconciled({
            type: "autonomous_cycle_reconciled",
            goalId,
            cycle: recovered.cycle,
            runId: currentClaimed.run_id ?? "",
            goalStatus: recovered.status,
            disposition: null,
            evidence: recovered.status === "cancelled"
              ? "Autonomous goal cancelled; a restart interrupted its in-flight cycle, which was not replayed."
              : `Autonomous goal ended (${recovered.status}) after ${recovered.cycle} of ${recovered.maxCycles} cycles; a restart interrupted the final cycle, which was not replayed.`,
            notify: false,
          });
        } catch {
          // Observer failures never affect reconciled state.
        }
      }
      return true;
    }
    const currentWake = pendingWake(db, goalId);
    if (!currentWake) return false;
    if (current.cycle >= current.maxCycles) {
      // Re-check the budget at the one place a new Run is claimed so a
      // concurrent wake can never start a Run beyond maxCycles.
      db.runWithLockFence(laneHandle, () => {
        if (getAutonomousGoal(db, goalId).status !== "active") return;
        db.raw.prepare("UPDATE autonomous_goals SET status = 'budget_exhausted', updated_at = CURRENT_TIMESTAMP WHERE goal_id = ? AND status = 'active'").run(goalId);
        db.raw.prepare("UPDATE event_receipts SET status = 'cancelled', error_class = 'budget_exhausted' WHERE id = ? AND status = 'received' AND event_kind = ?").run(currentWake.id, AUTONOMOUS_EVENT_KIND);
        retirePendingSupervisorInputs(db, goalId, "budget_exhausted");
      });
      return false;
    }
    const runId = randomUUID();
    // Host refusal is pre-admission: the wake, goal budget and supervisor input stay untouched.
    lease = acquireRunExecutionCapacity(capacity, runId, laneHandle.acquisitionId, () => {
      coordinator.markAborted(executionLane);
      abortCliProcess(executionLane);
    });
    const claim = claimWakeAndRun(db, goalId, currentWake.id, laneHandle, runId);
    if (!claim) return false;
    const { supervisorInputs } = claim;
    const eventStore = new EventStore(db, { surfaceIdentity: AUTONOMOUS_RUN_SURFACE, chatKey: goalChatKey(goalId) }, runId);
    const dispositionChannel = createAutonomyDispositionChannel(runId);
    const mayContinueRecovery = () => db.ownsLock(laneHandle) &&
      db.getRun(runId)?.status === "running" && getAutonomousGoal(db, goalId).status === "active" &&
      !coordinator.isAborted(executionLane) && !isShutdownRequested();
    let responseText: string | undefined;
    let disposition: AutonomyDispositionRecord | null = null;
    let error: string | undefined;
    let providerCancelled = false;
    const wakePayload = JSON.parse(currentWake.payload_json);
    // A fresh bounded goal cycle is authorized by the Episode, not an extra
    // mechanical retry allowance. Retain a consumed inspection across failure.
    const reconciliation = { used: wakePayload.reconciliationUsed === true };
    try {
      const input: SurfaceNeutralTurnInput = {
        prompt: buildPrompt(current, current.cycle + 1, current.evidence, wakePayload.reason, dispositionChannel.commandPath, supervisorInputs),
        sessionId: null,
        chatId: 0,
        chatKey: goalChatKey(goalId),
        laneHandle,
        runId,
        eventContext: { runId, bot: current.bot, chatId: goalChatKey(goalId), chatKey: goalChatKey(goalId), threadId: undefined, serviceId: laneHandle.serviceId, acquisitionId: laneHandle.acquisitionId },
        collect: (event) => event.type === "run.completed" ? eventStore.queueCompleted(event) : eventStore.collect(event),
        mayContinueRecovery,
        reconciliation,
        executionCapacityClaim: lease.claim,
        onProviderExecutionSettled: lease.release,
        onProviderExecutionStarted: () => {
          if (!mayContinueRecovery()) throw new Error("autonomous Run authority lost");
          dispositionChannel.reset();
        },
      };
      try {
        if (!mayContinueRecovery()) throw new Error("autonomous Run authority lost");
        const result = await engine.executeSurfaceNeutralTurn(input);
        responseText = result.text;
        providerCancelled = result.stopReason === "cancelled";
        disposition = dispositionChannel.read();
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      lease.release();
      dispositionChannel.cleanup();
    }
    const failure = error !== undefined ? "provider_failure" : !disposition ? "missing_autonomy_disposition" : null;
    const terminal: Parameters<typeof EventStore.settleAcceptedRun>[1]["terminal"] = providerCancelled
      ? { status: "cancelled", reason: "provider", store: eventStore }
      : failure
        ? { status: "failed", reason: error ?? failure, text: responseText, store: eventStore }
        : { status: "done", text: responseText, sessionId: null, store: eventStore };
    const settled: { outcome?: ReconcileOutcome } = {};
    await EventStore.settleAcceptedRunToTerminal(db, laneHandle, runId, () => {
      let projected: ReconcileOutcome | undefined;
      const result = db.runWithLockFence(laneHandle, () => {
        // A legacy technical completion without objective settlement is the
        // only allowed done-to-failed correction. Normal Runs never do this.
        if (terminal.status === "failed" && db.getRun(runId)?.status === "done") {
          db.recoverUnreconciledAutonomousRun(laneHandle, currentWake.id, terminal.reason);
        }
        return EventStore.settleAcceptedRun(db, {
        lane: laneHandle, runId, pendingIds: [], correlationKeys: [], terminal,
        stopped: () => {
          const run = db.getRun(runId);
          return run?.status === "cancelled" ? run.error ?? "owner stop" : null;
        },
        projectTerminal: status => {
          projected = reconcile(db, current, currentWake, runId, status, responseText, disposition, error, reconciliation.used);
        },
        });
      });
      if (result.kind === "terminal") settled.outcome = projected;
      return result;
    }, (attempt, err) => console.error(`[autonomy] terminal settlement failed runId=${runId} attempt=${attempt}`, err),
    () => db.getEventReceiptByIdempotencyKey(currentWake.idempotency_key)?.status !== "run_created");
    const outcome = settled.outcome;
    if (!outcome) return false;
    await db.settleLaneRun(laneHandle, runId);
    if (onCycleReconciled) {
      try {
        const after = getAutonomousGoal(db, goalId);
        onCycleReconciled({
          type: "autonomous_cycle_reconciled",
          goalId,
          cycle: after.cycle,
          runId,
          goalStatus: outcome.goalStatus,
          disposition: outcome.disposition,
          evidence: outcome.evidence,
          notify: outcome.notify,
        });
      } catch {
        // Observer failures must never affect cycle ownership or reconciled
        // state — reconciliation above has already committed successfully.
      }
    }
    return true;
  } finally {
    lease?.release();
    if (db.ownsLock(laneHandle)) coordinator.clearAborted(executionLane);
    db.unlock(laneHandle);
  }
}

export async function drainAutonomousGoal(
  db: BridgeDb,
  goalId: string,
  engine: Pick<BridgeEngine, "executeSurfaceNeutralTurn">,
  onCycleReconciled?: (event: CycleReconciledEvent) => void,
  capacity: ExecutionCapacityOptions = {},
): Promise<void> {
  while (!isShutdownRequested() && getAutonomousGoal(db, goalId).status === "active") {
    try {
      const progressed = await runNextAutonomousGoal(db, goalId, engine, onCycleReconciled, capacity);
      if (!progressed && getAutonomousGoal(db, goalId).status === "active" && !isShutdownRequested()) throw new AutonomousGoalProgressError(goalId);
    } catch (error) {
      if (!(error instanceof ProviderExecutionCapacityError)) throw error;
      await new Promise(resolve => setTimeout(resolve, HOST_CAPACITY_RETRY_SECONDS * 1_000));
    }
  }
}

/**
 * Emergency stop for an active autonomous goal, through existing Agent
 * Bridge cancellation/fencing ownership rather than a new company executor
 * (#326). Idempotent: cancelling an already-terminal goal is a safe no-op.
 *
 * If a run is currently in flight, cancellation first claims the existing
 * durable Run fence with updateRunCancelled(). Only after that fence wins do
 * we terminate the cross-process descendants identified by AGENT_BRIDGE_RUN_ID.
 * This ordering matters: killing the provider can make the separate run
 * process settle immediately, so the durable cancellation must already be
 * visible before reconcile() gets a chance to persist progress or a successor.
 * The existing reconcile() cancellation-race path then finalizes the goal to
 * cancelled. If the fence loses, another terminal Run transition already won;
 * return current durable state rather than claiming a stop that did not win.
 * If no run is currently in flight, there is nothing to kill and the goal plus
 * any pending wake are cancelled directly.
 */
export async function cancelAutonomousGoal(
  db: BridgeDb,
  goalId: string,
  reason: string,
  options?: { killRunOwnedDescendants?: (runId: string) => Promise<unknown> },
): Promise<AutonomousGoal> {
  const runId = db.runInTransaction(() => {
    const goal = getAutonomousGoal(db, goalId);
    if (goal.status !== "active") return null;
    const wake = recoverableWake(db, goalId);
    const run = wake?.run_id ? db.getRun(wake.run_id) : null;
    if (run?.surface_identity === AUTONOMOUS_RUN_SURFACE && run.chat_id === goalChatKey(goalId) && run.status === "running") {
      return db.updateRunCancelled(run.run_id, reason) ? run.run_id as string : null;
    }
    if (run?.surface_identity === AUTONOMOUS_RUN_SURFACE && run.chat_id === goalChatKey(goalId) && run.status === "cancelled") return null;
    const nextEvidence = boundedEvidence(goal, `cancelled: ${reason}`);
    const result = db.raw.prepare("UPDATE autonomous_goals SET status = 'cancelled', evidence_json = ?, updated_at = CURRENT_TIMESTAMP WHERE goal_id = ? AND status = 'active'")
      .run(JSON.stringify(nextEvidence), goalId);
    if (result.changes === 1) {
      db.raw.prepare("UPDATE event_receipts SET status = 'cancelled', error_class = 'owner_stopped' WHERE source = 'autonomous' AND status = 'received' AND json_extract(payload_json, '$.goalId') = ?")
        .run(goalId);
    }
    return null;
  });
  if (runId) await (options?.killRunOwnedDescendants ?? killRunOwnedDescendants)(runId);
  return getAutonomousGoal(db, goalId);
}

export async function runAutonomousGoalOperator(
  db: BridgeDb,
  args: string[],
  engine?: Pick<BridgeEngine, "executeSurfaceNeutralTurn">,
  onCycleReconciled?: (event: CycleReconciledEvent) => void,
  capacity: ExecutionCapacityOptions = {},
): Promise<AutonomousGoal> {
  const [operation, goalId] = args;
  if (operation === "cancel") return cancelAutonomousGoal(db, goalId, args.slice(2).join(" ") || "owner stop");
  if (operation === "create") {
    const maxIndex = args.indexOf("--max-cycles");
    const constraintsIndex = args.indexOf("--constraints");
    const botIndex = args.indexOf("--bot");
    const promptEnd = Math.min(
      ...[maxIndex, constraintsIndex, botIndex].filter((index) => index !== -1),
      args.length,
    );
    const prompt = args.slice(2, promptEnd).join(" ");
    const maxCycles = Number(maxIndex === -1 ? 3 : args[maxIndex + 1]);
    // Default preserved exactly for backward compatibility. A caller with
    // its own durable constraints (e.g. a company operating contract) and
    // provider passes --constraints (pipe-delimited) / --bot explicitly
    // rather than being forced into the operator-approved default.
    const constraints = constraintsIndex === -1
      ? ["operator-approved goal authority"]
      : args[constraintsIndex + 1].split("|").map((constraint) => constraint.trim()).filter(Boolean);
    const bot: BotKind = botIndex === -1 ? "claude" : args[botIndex + 1] as BotKind;
    return createAutonomousGoal(db, { goalId, prompt, constraints, bot, maxCycles });
  }
  if (operation === "status") return getAutonomousGoal(db, goalId);
  if (operation === "run" && engine) {
    await drainAutonomousGoal(db, goalId, engine, onCycleReconciled, capacity);
    return getAutonomousGoal(db, goalId);
  }
  throw new Error("usage: create <goal-id> <prompt> [--constraints c1|c2] [--bot name] [--max-cycles N] | run <goal-id> | status <goal-id> | cancel <goal-id> [reason...]");
}

// Resolves a durable goal's bot to the same provider command/config the
// interactive bridge already uses (loadBotsConfig — CODEX_ACP_COMMAND,
// CLAUDE_ACP_COMMAND, AGY_ACP_COMMAND/ANTIGRAVITY_ACP_COMMAND env overrides) and the
// same execution-mode resolution (resolveExecutionMode — per-bot
// <BOT>_EXECUTION_MODE, then global BRIDGE_EXECUTION_MODE, then "safe").
// Throws rather than silently defaulting to Claude for a bot with no
// launchable command (e.g. "kimchi" is a valid BotKind but has no
// loadBotsConfig entry).
export function standaloneBotConfig(bot: BotKind): { executionKind: BotKind; botConfig: BotConfig; executionMode: "safe" | "trusted" } {
  const bots = loadBotsConfig(process.env);
  const botConfig = (bots as Record<string, BotConfig | undefined>)[bot];
  if (!botConfig) throw new Error(`no launchable provider command configured for bot "${bot}"`);
  return { executionKind: bot, botConfig, executionMode: resolveExecutionMode(bot, process.env) };
}

// Resolves Soul context exactly as index-interactive.ts does — same
// defaultSoulPath/normalizeSoulMode/loadSoulContext functions, same env
// vars (AGENT_BRIDGE_SOUL_PATH, AGENT_BRIDGE_SOUL_MODE) — so interactive
// and standalone execution receive the same configured Soul (#326). No new
// Soul loader; provider-neutral and content-free of any company identity.
export function standaloneSoulContext(env: NodeJS.ProcessEnv = process.env): string | null {
  return loadSoulContext({
    mode: normalizeSoulMode(env.AGENT_BRIDGE_SOUL_MODE),
    path: env.AGENT_BRIDGE_SOUL_PATH || defaultSoulPath(env.BRIDGE_PROJECT_DIR || process.cwd()),
  });
}

export function buildStandaloneEngine(db: BridgeDb, bot: BotKind, capacity: ExecutionCapacityOptions = {}): BridgeEngine {
  const { executionKind, botConfig, executionMode } = standaloneBotConfig(bot);
  const client = { getUpdates: async () => ({ result: [], ok: true }), sendMessage: async () => ({ ok: true }), sendChatAction: async () => ({ ok: true }) } as any;
  return new BridgeEngine({
    surfaceIdentity: AUTONOMOUS_RUN_SURFACE, kind: "autonomous", executionKind, botConfig,
    allowedUserIds: new Set(["operator"]), executionMode, pollIntervalMs: 1000,
    ...capacity, soulContext: standaloneSoulContext(),
    // Surface-neutral Runs use the same conversation-scoped helper as
    // interactive Runs. This is the existing config conduit, not a separate
    // autonomy scratch path.
    fullConfig: { dbPath: db.raw.name } as BridgeConfig,
  }, db, client);
}

/**
 * Genuinely runnable single-call operator seam over the existing
 * create/run/status machinery, for a caller (e.g. a company-owned goal
 * bootstrap script) that is not the interactive bridge process and has no
 * existing engine to hand in. Opens the given database and, only for "run"
 * (the only operation that needs one), constructs an engine for the durable
 * goal's own stored bot — never a hard-coded default — via the same
 * standalone construction runAutonomousGoalLiveSmoke used (or an injected
 * override for tests). Delegates to runAutonomousGoalOperator and closes
 * the database. Not a new executor — engineFactory just parameterizes the
 * existing live-smoke construction pattern.
 */
export async function runAutonomousGoalOperatorStandalone(
  databasePath: string,
  args: string[],
  options?: {
    engineFactory?: (db: BridgeDb, bot: BotKind, capacity: ExecutionCapacityOptions) => Pick<BridgeEngine, "executeSurfaceNeutralTurn">;
    onCycleReconciled?: (event: CycleReconciledEvent) => void;
  },
): Promise<AutonomousGoal> {
  const dbOptions = { serviceId: "autonomous-goal-operator", runId: randomUUID(),
    installationId: process.env.AGENT_BRIDGE_INSTALLATION_ID,
    requireInstallationIdentity: process.env.NODE_ENV === "production" && Boolean(process.env.AGENT_BRIDGE_INSTALLATION_ID?.trim()) };
  const db = openProductionDb(databasePath, dbOptions);
  let coordinator: BridgeDb | null = null;
  try {
    const [operation, goalId] = args;
    const config = operation === "run" ? resolveExecutionCapacityConfig(process.env) : { maxConcurrentExecutions: 0, coordinatorDbPath: null };
    coordinator = openExecutionCapacityCoordinator(config, databasePath, db, dbOptions);
    const capacity = { maxConcurrentExecutions: config.maxConcurrentExecutions, executionCapacityDb: coordinator ?? undefined };
    const engine = operation === "run"
      ? (options?.engineFactory ?? buildStandaloneEngine)(db, getAutonomousGoal(db, goalId).bot, capacity)
      : undefined;
    return await runAutonomousGoalOperator(db, args, engine, options?.onCycleReconciled, capacity);
  } finally {
    if (coordinator && coordinator !== db) coordinator.close();
    db.close();
  }
}

export async function runAutonomousGoalLiveSmoke(databasePath: string): Promise<{ providerBoundaryReached: boolean; status: AutonomousGoalStatus }> {
  const db = openProductionDb(databasePath, { serviceId: "autonomous-live-smoke", runId: randomUUID() });
  const command = process.env.AGENT_BRIDGE_AUTONOMOUS_PROVIDER_COMMAND ?? "claude";
  const client = { getUpdates: async () => ({ result: [], ok: true }), sendMessage: async () => ({ ok: true }), sendChatAction: async () => ({ ok: true }) } as any;
  const engine = new BridgeEngine({ surfaceIdentity: AUTONOMOUS_RUN_SURFACE, kind: "autonomous", executionKind: "claude", botConfig: { command, modelPreference: ["default"] }, allowedUserIds: new Set(["operator"]), executionMode: "safe", pollIntervalMs: 1000, fullConfig: { dbPath: databasePath } as BridgeConfig }, db, client);
  let providerBoundaryReached = false;
  const executeSurfaceNeutralTurn = engine.executeSurfaceNeutralTurn.bind(engine);
  engine.executeSurfaceNeutralTurn = async (input) => {
    providerBoundaryReached = true;
    return executeSurfaceNeutralTurn(input);
  };
  const goalId = `live-smoke-${randomUUID()}`;
  createAutonomousGoal(db, { goalId, prompt: "Perform a non-destructive smoke check, declare done with the run-scoped disposition helper, and return a concise ordinary final response. Do not modify files or contact external systems.", constraints: ["non-destructive smoke only"], bot: "claude", maxCycles: 1 });
  await drainAutonomousGoal(db, goalId, engine);
  const status = getAutonomousGoal(db, goalId).status;
  db.close();
  return { providerBoundaryReached, status };
}
