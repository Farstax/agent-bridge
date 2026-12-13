/**
 * PURPOSE: Bounded read-only runtime/capability projection for provider agents.
 * INPUTS: Existing Agent Bridge SQLite/evidence/Skill state and non-secret env.
 * OUTPUTS: Machine-readable JSON only; no execution or mutation authority.
 * NEIGHBORS: src/workspaceContext.ts, src/scheduledRoutines.ts, src/providers/qualification.ts
 */
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadBotsConfig } from "./config.js";
import { CURRENT_SCHEMA_VERSION } from "./db/schema.js";
import { resolveProviderRuntime } from "./providers/acpRuntime.js";
import { isProviderRuntimeAuthDegraded } from "./providers/runtimeAvailability.js";
import { PROVIDER_CONTRACT_VERSION, qualificationEvidencePath, readQualificationEvidence } from "./providers/qualification.js";
import { getProviderAdapters } from "./providers/registry.js";
import { latestDueScheduledOccurrence, type ScheduledRoutine } from "./scheduledRoutines.js";
import { parseScheduledOccurrenceEvidence, SCHEDULED_OCCURRENCE_PREFIX } from "./scheduledRunCorrelation.js";
import { getSharedSkillsHomeDir, listLocalCatalog, resolveSkillPaths } from "./skills.js";
import { defaultSoulPath, normalizeSoulMode } from "./soul.js";

export const MAX_INSPECTION_OUTPUT_CHARS = 32_000;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROUTINE_PREFIX = "scheduled-routine:v1:";
const HOUR_MS = 60 * 60 * 1_000;
const WEEKLY_PROJECTION_HORIZON_MS = 8 * 24 * HOUR_MS;
type Env = Record<string, string | undefined>;
type Row = Record<string, unknown>;
type ProviderId = "codex" | "claude" | "agy" | "grok" | "cursor";

const text = (value: unknown, max = 160): string | null => typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
const pid = (value: unknown): ProviderId | null => value === "antigravity" || value === "agy" ? "agy" : value === "codex" || value === "claude" || value === "grok" || value === "cursor" ? value : null;
const hasTable = (db: Database.Database, name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
const openRo = (path: string) => new Database(path, { readonly: true, fileMustExist: true });
const laneRef = (surface: string | null, chat: string) => createHash("sha256").update(`${surface ?? "unknown"}\0${chat}`).digest("hex").slice(0, 16);
const code = (value: unknown, fallback: string) => {
  const candidate = text(value, 80)?.toLowerCase();
  return candidate && /^[a-z0-9_.:-]+$/.test(candidate) ? candidate : fallback;
};

function projectRoot(env: Env): string {
  return env.BRIDGE_PROJECT_DIR?.trim() || ROOT;
}

/**
 * Where installed runtime assets (helpers, release manifest, package identity) live. BRIDGE_PROJECT_DIR names the
 * state/workspace root and may differ from the install (a guest keeps its workspace under /apps while the runtime
 * is installed elsewhere, perhaps beside a repository with its own package.json), so the install this inspector runs
 * from is authoritative and the project root is only a fallback.
 */
function runtimeRoots(env: Env): string[] {
  return [...new Set([ROOT, projectRoot(env)])];
}

function releaseManifestCommit(root: string): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as Row;
    const commit = text(manifest.commit, 120);
    return commit && /^[0-9a-f]{40}$/.test(commit) ? commit : null;
  } catch {
    return null;
  }
}

function installedReleaseCommit(root: string): string | null {
  try {
    const commit = readFileSync(join(root, "VERSION"), "utf8").trim();
    if (/^[0-9a-f]{40}$/.test(commit)) return commit;
  } catch {
    // Standalone releases identify themselves through the manifest.
  }
  return releaseManifestCommit(root);
}

function dbPath(env: Env): string {
  const explicit = env.AGENT_BRIDGE_CONTEXT_DB?.trim() || env.DB_PATH?.trim();
  if (explicit) return explicit;
  const root = projectRoot(env);
  const candidates = [join(root, ".data", "bridge.sqlite"), join(root, ".data", "discord-interactive.sqlite")].filter(existsSync);
  if (candidates.length === 1) return candidates[0];
  const runId = env.AGENT_BRIDGE_RUN_ID?.trim();
  if (runId) for (const candidate of candidates) {
    try {
      const db = openRo(candidate);
      try { if (hasTable(db, "bridge_runs") && db.prepare("SELECT 1 FROM bridge_runs WHERE run_id=?").get(runId)) return candidate; }
      finally { db.close(); }
    } catch {}
  }
  throw new Error("runtime database path is unavailable or ambiguous");
}

function scope(db: Database.Database, env: Env) {
  const runId = text(env.AGENT_BRIDGE_RUN_ID, 120);
  let chatKey = text(env.AGENT_BRIDGE_CHAT_KEY, 240);
  let surface = text(env.AGENT_BRIDGE_SURFACE_IDENTITY, 160);
  let provider: ProviderId | null = null;
  if (runId && hasTable(db, "bridge_runs")) {
    const run = db.prepare("SELECT surface_identity,chat_id,bot FROM bridge_runs WHERE run_id=? AND status='running'").get(runId) as Row | undefined;
    chatKey ||= text(run?.chat_id, 240);
    surface ||= text(run?.surface_identity, 160);
    provider = pid(run?.bot);
  }
  if (runId && hasTable(db, "execution_locks")) {
    const lock = db.prepare("SELECT surface,chat_key FROM execution_locks WHERE run_id=? ORDER BY acquired_at DESC LIMIT 1").get(runId) as Row | undefined;
    surface ||= text(lock?.surface);
    chatKey ||= text(lock?.chat_key, 240);
  }
  return { runId, chatKey, surface, provider };
}

function runReason(db: Database.Database, runId: string, status: string) {
  if (!hasTable(db, "bridge_events")) return { reasonCode: `${status}:unclassified`, reconciled: false };
  const row = db.prepare("SELECT type,payload_json FROM bridge_events WHERE run_id=? AND type IN ('run.reconciled','run.failed','run.cancelled') ORDER BY seq DESC LIMIT 1").get(runId) as Row | undefined;
  if (!row) return { reasonCode: `${status}:unclassified`, reconciled: false };
  let payload: Row = {};
  try { payload = JSON.parse(String(row.payload_json ?? "{}")) as Row; } catch {}
  if (row.type === "run.reconciled") return { reasonCode: `reconciled:${code(payload.reason, "unclassified")}`, reconciled: true };
  if (row.type === "run.cancelled") return { reasonCode: `cancelled:${code(payload.reason, "unclassified")}`, reconciled: false };
  return { reasonCode: `failed:${code(payload.category, "unclassified")}`, reconciled: false };
}

function execution(db: Database.Database, s: ReturnType<typeof scope>) {
  if (!hasTable(db, "bridge_runs")) return { status: "unavailable", reasonCode: "run_store_unavailable", currentRunId: s.runId, activeRuns: [], recentTerminal: [], locks: [] };
  const active = db.prepare("SELECT run_id,chat_id,bot,started_at FROM bridge_runs WHERE status='running' ORDER BY started_at DESC LIMIT 12").all() as Row[];
  const terminal = db.prepare("SELECT run_id,chat_id,bot,status,started_at,ended_at FROM bridge_runs WHERE status IN ('failed','cancelled') ORDER BY ended_at DESC LIMIT 12").all() as Row[];
  const lockRows = hasTable(db, "execution_locks") ? db.prepare("SELECT surface,chat_key,run_id,acquired_at,lease_expires_at FROM execution_locks ORDER BY acquired_at DESC LIMIT 16").all() as Row[] : [];
  const surfaceFor = (runId: string) => text((lockRows.find((row) => row.run_id === runId))?.surface) ?? (runId === s.runId ? s.surface : null);
  const currentActive = !s.runId || active.some((row) => row.run_id === s.runId);
  return {
    status: currentActive ? "ready" : "unknown",
    reasonCode: currentActive ? null : "current_run_not_active",
    currentRunId: s.runId,
    activeRuns: active.map((row) => ({ runId: String(row.run_id), provider: pid(row.bot), status: "running", startedAt: text(row.started_at, 40), surface: surfaceFor(String(row.run_id)), conversationRef: laneRef(surfaceFor(String(row.run_id)), String(row.chat_id)), current: row.run_id === s.runId })),
    recentTerminal: terminal.map((row) => ({ runId: String(row.run_id), provider: pid(row.bot), status: row.status, startedAt: text(row.started_at, 40), endedAt: text(row.ended_at, 40), surface: surfaceFor(String(row.run_id)), conversationRef: laneRef(surfaceFor(String(row.run_id)), String(row.chat_id)), ...runReason(db, String(row.run_id), String(row.status)) })),
    locks: lockRows.map((row) => ({ runId: text(row.run_id, 120), surface: text(row.surface), laneRef: laneRef(text(row.surface), String(row.chat_key)), acquiredAt: text(row.acquired_at, 40), leaseExpiresAt: text(row.lease_expires_at, 40), state: Date.parse(String(row.lease_expires_at)) > Date.now() ? "active" : "expired" })),
  };
}

function isStaleTimestamp(value: unknown): boolean {
  const raw = text(value, 40);
  if (!raw) return false;
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T") + "Z";
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) && Date.now() - ms > 7 * 24 * HOUR_MS;
}

function projectAcpSession(db: Database.Database, surfaceIdentity: string, chatKey: string, provider: ProviderId) {
  let binding: Row | undefined;
  if (hasTable(db, "acp_session_bindings")) {
    binding = db.prepare(
      `SELECT created_at, updated_at FROM acp_session_bindings WHERE surface_identity=? AND conversation_id=? AND provider_id=?`,
    ).get(surfaceIdentity, chatKey, provider) as Row | undefined;
  }
  const stale = Boolean(binding && isStaleTimestamp(binding.updated_at));
  const active = Boolean(binding) && !stale;
  return {
    provider,
    runtime: "acp" as const,
    runtimeIdentity: resolveProviderRuntime(provider).runtimeIdentity,
    exists: active,
    createdAt: active ? text(binding?.created_at, 40) : null,
    updatedAt: active ? text(binding?.updated_at, 40) : null,
    source: "acp_session_bindings",
    ...(stale ? { reasonCode: "stale_binding" } : {}),
  };
}

function sessions(db: Database.Database, s: ReturnType<typeof scope>, env: Env) {
  if (!s.chatKey || !s.surface) return { status: "unknown", reasonCode: "conversation_scope_unavailable", providers: [] };
  if (!hasTable(db, "bridge_state")) return { status: "unavailable", reasonCode: "session_store_unavailable", providers: [] };
  const row = db.prepare("SELECT * FROM bridge_state WHERE surface_identity=? AND chat_id=?").get(s.surface, s.chatKey) as Row | undefined;
  const fields: Array<[ProviderId,string]> = [["codex","codex"],["claude","claude"],["agy","antigravity"],["grok","grok"],["cursor","cursor"]];
  return {
    status: "ready",
    reasonCode: null,
    providers: fields.map(([provider, key]) => resolveProviderRuntime(provider, env).transport === "acp-stdio"
      ? projectAcpSession(db, s.surface!, s.chatKey!, provider)
      : { provider, runtime: "native" as const, exists: Boolean(row?.[`${key}_session_id`]), createdAt: text(row?.[`${key}_session_created_at`], 40) }),
  };
}

function nextRoutineOccurrence(routine: Row) {
  if (routine.enabled !== true) return { nextIntendedAt: null, nextIntendedReasonCode: "routine_disabled" };
  const projected = routine as unknown as ScheduledRoutine;
  const nowMs = Date.now();
  try {
    if (projected.schedule?.type === "once") {
      const roughMs = Date.parse(`${projected.schedule.localDateTime}:00Z`);
      if (!Number.isFinite(roughMs)) return { nextIntendedAt: null, nextIntendedReasonCode: "schedule_projection_unavailable" };
      const occurrence = latestDueScheduledOccurrence(projected, Math.max(nowMs, roughMs + 36 * HOUR_MS), Number.MAX_SAFE_INTEGER);
      if (occurrence && Date.parse(occurrence.intendedAt) > nowMs) return { nextIntendedAt: occurrence.intendedAt, nextIntendedReasonCode: null };
      return { nextIntendedAt: null, nextIntendedReasonCode: "no_future_occurrence" };
    }
    if (projected.schedule?.type === "weekly") {
      for (let probeMs = nowMs; probeMs <= nowMs + WEEKLY_PROJECTION_HORIZON_MS; probeMs += HOUR_MS) {
        const occurrence = latestDueScheduledOccurrence(projected, probeMs, Number.MAX_SAFE_INTEGER);
        if (occurrence && Date.parse(occurrence.intendedAt) > nowMs) return { nextIntendedAt: occurrence.intendedAt, nextIntendedReasonCode: null };
      }
      return { nextIntendedAt: null, nextIntendedReasonCode: "no_future_occurrence" };
    }
  } catch {}
  return { nextIntendedAt: null, nextIntendedReasonCode: "schedule_projection_unavailable" };
}

type RoutineOccurrenceRow = {
  row: Row;
  intendedAt: string;
  intendedAtMs: number;
};

function latestRoutineOccurrence(db: Database.Database, occurrencePrefix: string): RoutineOccurrenceRow | null {
  // Scheduled keys end with the intended ISO timestamp; manual runs insert
  // one stable discriminator before that timestamp. Do not order whole keys:
  // `manual:` sorts after the year in a scheduled key regardless of age.
  const rows = db.prepare("SELECT key,value FROM settings WHERE key LIKE ?").all(`${occurrencePrefix}%`) as Row[];
  let latest: RoutineOccurrenceRow | null = null;
  for (const row of rows) {
    const key = typeof row.key === "string" ? row.key : "";
    const suffix = key.slice(occurrencePrefix.length);
    const rawIntendedAt = suffix.startsWith("manual:") ? suffix.slice("manual:".length) : suffix;
    const intendedAtMs = Date.parse(rawIntendedAt);
    if (!Number.isFinite(intendedAtMs)) continue;
    const candidate: RoutineOccurrenceRow = { row, intendedAt: new Date(intendedAtMs).toISOString(), intendedAtMs };
    if (!latest || candidate.intendedAtMs > latest.intendedAtMs
      || (candidate.intendedAtMs === latest.intendedAtMs && key > String(latest.row.key))) latest = candidate;
  }
  return latest;
}

function routines(db: Database.Database, s: ReturnType<typeof scope>, env: Env) {
  if (!s.chatKey || !s.surface || !hasTable(db, "settings")) return [];
  const owner = text(env.AGENT_BRIDGE_OWNER_KEY, 240);
  const rows = db.prepare("SELECT value FROM settings WHERE key LIKE ? ORDER BY key LIMIT 48").all(`${ROUTINE_PREFIX}%`) as Row[];
  const out: Row[] = [];
  for (const row of rows) {
    if (out.length >= 12) break;
    let r: Row;
    try { r = JSON.parse(String(row.value)) as Row; } catch { continue; }
    if (r.surfaceIdentity !== s.surface || r.chatKey !== s.chatKey || (owner && r.ownerKey !== owner)) continue;
    const id = text(r.id, 100);
    if (!id) continue;
    const occurrencePrefix = `${SCHEDULED_OCCURRENCE_PREFIX}${id}:`;
    const occurrence = latestRoutineOccurrence(db, occurrencePrefix);
    const evidence = parseScheduledOccurrenceEvidence(occurrence?.row.value);
    const claimedAt = evidence?.claimedAt ?? null;
    let correlatedRun: Row | null = null;
    let correlationReasonCode: string | null = occurrence
      ? evidence
        ? evidence.runId
          ? "linked_run_unavailable"
          : evidence.version === 0 ? "run_correlation_legacy_unavailable" : (evidence.status === "failed" ? (evidence.error ?? "pre_admission_failed") : "run_not_created")
        : "occurrence_evidence_invalid"
      : null;
    if (evidence?.runId && hasTable(db, "bridge_runs")) {
      correlatedRun = db.prepare(`SELECT run_id,status,bot,started_at,ended_at FROM bridge_runs
        WHERE run_id=? AND surface_identity=? AND chat_id=? LIMIT 1`).get(evidence.runId, s.surface, s.chatKey) as Row | undefined ?? null;
      if (correlatedRun) correlationReasonCode = null;
    }
    const schedule = r.schedule && typeof r.schedule === "object" ? r.schedule as Row : null;
    const next = nextRoutineOccurrence(r);
    out.push({ id, name: text(r.name, 120), kind: r.kind === "autonomous" ? "autonomous" : "companion", enabled: r.enabled === true, schedule: schedule?.type === "once" ? { type: "once", localDateTime: text(schedule.localDateTime, 40) } : schedule?.type === "weekly" ? { type: "weekly", weekdays: Array.isArray(schedule.weekdays) ? schedule.weekdays.slice(0,7) : [], time: text(schedule.time, 20) } : null, timezone: text(r.timezone, 100), ...next, recentOccurrence: occurrence ? { intendedAt: occurrence.intendedAt, claimedAt, runId: text(correlatedRun?.run_id, 120), runStatus: text(correlatedRun?.status, 40), provider: pid(correlatedRun?.bot), reasonCode: correlationReasonCode } : null });
  }
  return out;
}

function withOptionalDb<T>(path: string | null, mainPath: string, main: Database.Database, unavailable: T, read: (db: Database.Database) => T): T {
  if (!path || path === mainPath) return read(main);
  if (!existsSync(path)) return unavailable;
  try {
    const db = openRo(path);
    try { return read(db); } finally { db.close(); }
  } catch { return unavailable; }
}

function autonomy(main: Database.Database, mainPath: string, env: Env) {
  return withOptionalDb(text(env.AGENT_BRIDGE_AUTONOMY_DB_PATH, 500), mainPath, main, { status: "unknown", reasonCode: "autonomy_db_unavailable", goals: [] as Row[] }, (db) => {
    if (!hasTable(db, "autonomous_goals")) return { status: "unavailable", reasonCode: "autonomy_store_unavailable", goals: [] as Row[] };
    const goals = db.prepare("SELECT goal_id,bot,max_cycles,cycle,status FROM autonomous_goals ORDER BY rowid DESC LIMIT 8").all() as Row[];
    const receipts = hasTable(db, "event_receipts") ? db.prepare("SELECT id,status,occurred_at,run_id,payload_json FROM event_receipts WHERE source='autonomous' AND event_kind='goal_wake' AND status IN ('received','run_created') ORDER BY id LIMIT 32").all() as Row[] : [];
    return { status: "ready", reasonCode: null, goals: goals.map((goal) => {
      const goalId = String(goal.goal_id);
      const wake = receipts.find((item) => { try { return (JSON.parse(String(item.payload_json ?? "{}")) as Row).goalId === goalId; } catch { return false; } });
      let wakeReason: string | null = null;
      if (wake) try { wakeReason = code((JSON.parse(String(wake.payload_json ?? "{}")) as Row).reason, "unclassified"); } catch {}
      return { goalId: text(goalId, 120), provider: pid(goal.bot), status: text(goal.status, 40), cycle: Number(goal.cycle)||0, maxCycles: Number(goal.max_cycles)||0, nextWake: wake ? { receiptId: Number(wake.id), status: text(wake.status,40), occurredAt: text(wake.occurred_at,60), runId: text(wake.run_id,120), reasonCode: wakeReason } : null };
    }) };
  });
}

function providers(s: ReturnType<typeof scope>, env: Env, commit: string | null) {
  const bots = loadBotsConfig(env);
  const path = env.AGENT_BRIDGE_PROVIDER_QUALIFICATION_PATH?.trim() || qualificationEvidencePath(env.HOME?.trim() || homedir());
  let evidence: ReturnType<typeof readQualificationEvidence> | null = null;
  let evidenceReason: string | null = null;
  try { evidence = readQualificationEvidence(path); } catch { evidenceReason = "qualification_evidence_unreadable"; }
  return getProviderAdapters().map((adapter) => {
    const runtime = resolveProviderRuntime(adapter.id, env);
    const record = evidence?.providers[adapter.id];
    const key = (adapter.id === "agy" ? "antigravity" : adapter.id) as keyof typeof bots;
    const selected = s.provider === adapter.id;
    let availability: "available" | "unknown" | "unavailable" = selected ? "available" : "unknown";
    let availabilityReasonCode: string | null = selected ? null : "not_live_probed";
    if (isProviderRuntimeAuthDegraded(adapter.id, env.HOME?.trim() || homedir())) {
      availability = "unavailable";
      availabilityReasonCode = "runtime_auth_degraded";
    } else if (runtime.transport === "acp-stdio" && !isExecutable(resolveCommandPath(runtime.executable, env.PATH))) {
      availability = "unavailable";
      availabilityReasonCode = "acp_adapter_missing";
    }
    const qualification = !record
      ? { status: "unknown", reasonCode: evidenceReason ?? "no_qualification_evidence" }
      : record.contractVersion !== PROVIDER_CONTRACT_VERSION
        ? { status: "unqualified", reasonCode: "provider_contract_changed", lastResult: record.overall, providerVersion: text(record.providerVersion,80), contractVersion: record.contractVersion, qualifiedAt: text(record.qualifiedAt,60), executionRuntime: text(record.executionRuntime,120) }
        : record.executionRuntime !== runtime.runtimeIdentity
          ? { status: "unqualified", reasonCode: "runtime_identity_changed", lastResult: record.overall, providerVersion: text(record.providerVersion,80), contractVersion: record.contractVersion, qualifiedAt: text(record.qualifiedAt,60), executionRuntime: text(record.executionRuntime,120) }
          : { status: "unknown", reasonCode: "runtime_version_unobserved", lastResult: record.overall, providerVersion: text(record.providerVersion,80), contractVersion: record.contractVersion, qualifiedAt: text(record.qualifiedAt,60), bridgeCommitMatches: Boolean(commit && record.bridgeCommit===commit), executionRuntime: text(record.executionRuntime,120) };
    return {
      id: adapter.id,
      displayName: adapter.displayName,
      selected,
      runtime: runtime.transport === "acp-stdio" ? "acp" : "native",
      runtimeIdentity: runtime.runtimeIdentity,
      registryAgentId: runtime.registryAgentId,
      selectedVersion: runtime.selectedVersion,
      availability,
      availabilityReasonCode,
      authentication: "unknown",
      defaultModel: bots[key].modelPreference[0] ?? null,
      qualification,
    };
  });
}

function skills(env: Env) {
  const home = getSharedSkillsHomeDir({HOME:env.HOME,SHARED_MEMORY_HOME:env.SHARED_MEMORY_HOME}, homedir());
  const paths = resolveSkillPaths(home);
  let installed: string[] = [];
  let installedStatus: "ready"|"unknown"|"unavailable" = "unavailable";
  let installedReasonCode: string|null = "skill_index_missing";
  if (existsSync(paths.lockfilePath)) try {
    const value = JSON.parse(readFileSync(paths.lockfilePath,"utf8")) as {skills?:Record<string,unknown>};
    installed = Object.keys(value.skills??{}).sort().slice(0,24);
    installedStatus="ready";
    installedReasonCode=null;
  } catch {
    installedStatus="unknown";
    installedReasonCode="skill_index_unreadable";
  }
  let bundled: string[] = [];
  for (const root of runtimeRoots(env)) { try { bundled = listLocalCatalog(root).map((x)=>x.name).slice(0,24); } catch {} if (bundled.length) break; }
  return { installedStatus, installedReasonCode, installed, bundled, root: paths.agentsSkillsDir };
}

function runtimeCommand(env: Env, name: string, configured?: string): string {
  const requested = configured?.trim();
  if (requested) return requested;
  const roots = runtimeRoots(env);
  return join(roots.find((root) => existsSync(join(root, "bin", name))) ?? roots[roots.length - 1]!, "bin", name);
}

function resolveCommandPath(command: string, pathEnv: string | undefined): string {
  if (command.includes("/")) return command;
  for (const dir of (pathEnv ?? "").split(delimiter)) {
    if (dir && isExecutable(join(dir, command))) return join(dir, command);
  }
  return command;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function capabilityIndex(s: ReturnType<typeof scope>, env: Env, sk: ReturnType<typeof skills>, a: ReturnType<typeof autonomy>, ps: ReturnType<typeof providers>) {
  const inspect = runtimeCommand(env, "agent-bridge-inspect");
  const context = runtimeCommand(env, "agent-bridge-context");
  const routine = runtimeCommand(env, "agent-bridge-routines", env.AGENT_BRIDGE_ROUTINES_COMMAND);
  const routineExecutable = isExecutable(routine);
  const sensors = runtimeCommand(env, "agent-bridge-sensors", env.AGENT_BRIDGE_SENSORS_COMMAND);
  const sensorsAvailable = existsSync(sensors);
  const scoped=Boolean(s.chatKey&&s.surface);
  const soulConfigured = normalizeSoulMode(env.AGENT_BRIDGE_SOUL_MODE) !== "off"
    && existsSync(env.AGENT_BRIDGE_SOUL_PATH || defaultSoulPath(env.BRIDGE_PROJECT_DIR || process.cwd()));
  const cap=(id:string,status:string,reasonCode:string|null,scope:string,risk:string,authorityRequired:string,iface:string)=>({id,owner:"agent-bridge",status,reasonCode,scope,risk,authorityRequired,interface:iface});
  return [
    cap("runtime-inspection","ready",null,"runtime","read-only","none",`${inspect} --json`),
    cap("retained-context",scoped?"ready":"unavailable",scoped?null:"conversation_scope_unavailable","conversation","read-only","current conversation or proved owner",context),
    cap("scheduled-routines",scoped&&routineExecutable?"ready":"unavailable",!scoped?"conversation_scope_unavailable":routineExecutable?null:"routine_command_unavailable","conversation","state-change","authenticated owner",routine),
    cap("autonomous-work",s.surface==="telegram:interactive"&&a.status==="ready"?"ready":"unavailable",s.surface!=="telegram:interactive"?"surface_not_supported":a.status==="ready"?null:a.reasonCode,"goal","execution","authenticated owner","first-class autonomy"),
    cap("sensors",sensorsAvailable?"ready":"unavailable",sensorsAvailable?null:"sensor_command_unavailable","runtime","read-only","none",`bash ${sensors}`),
    cap("installed-skills",sk.installedStatus,sk.installedReasonCode,"runtime","read-only","none",sk.root),
    cap("soul", soulConfigured ? "ready" : "unconfigured", soulConfigured ? null : "soul_not_configured", "runtime", "read-only", "none", "SOUL.md"),
    // The engine advertises these helpers per Run, only to Runs that hold the authority. Absent from the environment
    // while the helper exists means "not granted for this Run", which is not the same as not installed.
    ...([["workstream-collaboration", "AGENT_BRIDGE_WORKSTREAM_COMMAND", "agent-bridge-workstream", "state-change"],
        ["run-outcome", "AGENT_BRIDGE_OUTCOME_COMMAND", "agent-bridge-outcome", "state-change"],
        ["run-wait", "AGENT_BRIDGE_WAIT_COMMAND", "agent-bridge-wait", "state-change"],
        ["scratchpad", "AGENT_BRIDGE_SCRATCH_COMMAND", "agent-bridge-scratch", "state-change"]] as const).map(([id, variable, helper, risk]) => {
      const granted = env[variable]?.trim();
      const installed = isExecutable(runtimeCommand(env, helper));
      return cap(id, granted && isExecutable(granted) ? "ready" : "unavailable",
        granted ? (isExecutable(granted) ? null : "helper_not_executable") : installed ? "not_granted_for_run" : "helper_not_installed",
        "run", risk, "current Run authority", granted || runtimeCommand(env, helper));
    }),
    cap("chat-surfaces","ready",null,"runtime","read-only","none","telegram,discord"),
    cap("provider-execution",ps.some((p)=>p.selected)?"ready":"unknown",ps.some((p)=>p.selected)?null:"no_current_run_context","run","execution","existing bridge authority","resolved provider runtime"),
  ];
}

export function buildAgentBridgeInspection(env: Env = process.env) {
  const mainPath = dbPath(env);
  const db = openRo(mainPath);
  try {
    const schema = Number(db.pragma("user_version",{simple:true}));
    const s=scope(db,env);
    const commit=installedReleaseCommit(ROOT) ?? releaseManifestCommit(projectRoot(env)) ?? text(env.AGENT_BRIDGE_COMMIT??env.BRIDGE_COMMIT??env.BRIDGE_RELEASE_COMMIT,120);
    const ex=execution(db,s);
    const ss=sessions(db,s,env);
    const rs=routines(db,s,env);
    const a=autonomy(db,mainPath,env);
    const sk=skills(env);
    const ps=providers(s,env,commit);
    const caps=capabilityIndex(s,env,sk,a,ps);
    let version: string|null=null;
    for (const root of runtimeRoots(env)) { try { version=text((JSON.parse(readFileSync(join(root,"package.json"),"utf8")) as Row).version,40); } catch {} if (version) break; }
    const currentSurface=s.surface?.startsWith("telegram:")?"telegram":s.surface?.startsWith("discord:")?"discord":null;
    const serviceStatus = !s.runId ? { status: "unknown", reasonCode: "no_current_run_context" } : ex.activeRuns.some((r)=>r.runId===s.runId) ? { status: "ready", reasonCode: null } : { status: "unknown", reasonCode: "current_run_not_active" };
    return {
      schemaVersion:1,
      generatedAt:new Date().toISOString(),
      runtime:{
        packageVersion:version,
        commit,
        service:serviceStatus,
        database:{status:schema===CURRENT_SCHEMA_VERSION?"ready":"unavailable",schemaVersion:schema,expectedSchemaVersion:CURRENT_SCHEMA_VERSION},
        degradations:[schema===CURRENT_SCHEMA_VERSION?null:"database_schema_mismatch",sk.installedStatus==="unknown"?"skill_index_unreadable":null].filter(Boolean),
      },
      providers:ps,
      execution:ex,
      sessions:ss,
      scheduledRoutines:rs,
      autonomy:a,
      surfaces:["telegram","discord"].map((id)=>({id,status:currentSurface===id?"ready":"unknown",reasonCode:currentSurface===id?null:"not_current_surface",current:currentSurface===id})),
      knowledge:{
        skills:{installedStatus:sk.installedStatus,installedReasonCode:sk.installedReasonCode,installed:sk.installed,bundled:sk.bundled},
        retainedContext:{interface:runtimeCommand(env,"agent-bridge-context"),scopeKnown:Boolean(s.chatKey&&s.surface)},
        scheduledRoutines:{interface:runtimeCommand(env,"agent-bridge-routines",env.AGENT_BRIDGE_ROUTINES_COMMAND)},
        supportedProviders:getProviderAdapters().map((x)=>x.id),
        supportedChatSurfaces:["telegram","discord"],
      },
      capabilities:caps,
    };
  } finally { db.close(); }
}

export function renderAgentBridgeInspection(args: string[], env: Env = process.env): string {
  if (!args.includes("--json")) throw new Error("usage: agent-bridge-inspect [capabilities] --json");
  const full=buildAgentBridgeInspection(env);
  const view=args[0]==="capabilities"?{schemaVersion:full.schemaVersion,generatedAt:full.generatedAt,runtime:{packageVersion:full.runtime.packageVersion,commit:full.runtime.commit},capabilities:full.capabilities}:full;
  const out=JSON.stringify(view);
  if(out.length>MAX_INSPECTION_OUTPUT_CHARS) throw new Error(`runtime inspector output exceeded ${MAX_INSPECTION_OUTPUT_CHARS} characters`);
  return out;
}
