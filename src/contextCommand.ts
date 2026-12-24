/**
 * PURPOSE: Read-only helper for agents to inspect retained Agent Bridge conversation turns.
 * INPUTS: AGENT_BRIDGE_CONTEXT_DB, AGENT_BRIDGE_CHAT_KEY, canonical surface/owner env, and CLI args.
 * OUTPUTS: Recent exact turns or explicitly authorized chronological search.
 * NEIGHBORS: src/engine.ts, bin/agent-bridge-context
 */

import Database from "better-sqlite3";
import { ConversationRepository, type ConvTurnRow } from "./repositories/conversationRepository.js";

type EnvLike = Record<string, string | undefined>;
type SearchScope = "conversation" | "owner";
export const MAX_SEARCH_OUTPUT_CHARS = 4_000;
const MAX_SEARCH_QUERY_CHARS = 240;

function normalizeSearchQuery(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_SEARCH_QUERY_CHARS);
}
function requireEnv(env: EnvLike, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`${key} is required`);
  return value;
}
function parseLimit(args: string[], flag: string, fallback: number): number {
  const idx = args.indexOf(flag);
  if (idx === -1) return fallback;
  const raw = Number(args[idx + 1]);
  if (!Number.isInteger(raw) || raw < 1) return fallback;
  return Math.min(raw, 100);
}
function parseSearchScope(args: string[]): SearchScope {
  const idx = args.indexOf("--scope");
  if (idx === -1) return "conversation";
  const scope = args[idx + 1];
  if (scope === "conversation" || scope === "owner") return scope;
  throw new Error('--scope must be "conversation" or "owner"');
}
function openReadonly(dbPath: string): Database.Database {
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}
function recentTurns(
  db: Database.Database,
  chatKey: string,
  limit: number,
  surfaceIdentity?: string,
): string {
  const rows = new ConversationRepository(db).getRecentConvTurns(chatKey, limit, undefined, surfaceIdentity);
  if (!rows.length) return "No recent conversation turns found.";
  return rows.map((row) => `${row.role === "user" ? "User" : "Assistant"}: ${row.text} (${row.created_at}${row.cli ? ` via ${row.cli}` : ""})`).join("\n");
}
function searchTurns(db: Database.Database, chatKey: string, query: string, args: string[], env: EnvLike): string {
  const trimmed = normalizeSearchQuery(query);
  if (!trimmed) return "No conversation turns found for that query.";
  const scope = parseSearchScope(args);
  const repository = new ConversationRepository(db);
  let rows: ConvTurnRow[];
  if (scope === "owner") {
    const ownerKey = env.AGENT_BRIDGE_OWNER_KEY?.trim();
    if (!ownerKey) return "Owner-wide search is unavailable: this runtime cannot mechanically prove one authenticated owner.";
    rows = repository.searchAuthorizedConvTurns({ scope: "owner", ownerKey }, trimmed);
  } else {
    const surfaceIdentity = env.AGENT_BRIDGE_SURFACE_IDENTITY?.trim();
    rows = surfaceIdentity
      ? repository.searchAuthorizedConvTurns({ scope: "conversation", surfaceIdentity, chatKey }, trimmed)
      : repository.searchConvTurns(chatKey, trimmed);
  }
  if (!rows.length) return "No conversation turns found matching that query.";
  const renderRows = (selectedRows: ConvTurnRow[]): string => selectedRows.map((r) => {
    const label = r.role === "user" ? "User" : "Assistant";
    const cli = r.cli ? ` via ${r.cli}` : "";
    const provenance = scope === "owner" ? ` [${r.surface_identity ?? "legacy"} ${r.chat_key ?? "unknown"}]` : "";
    return `#${r.id}${provenance} ${label}${cli} (${r.created_at}): ${r.text}`;
  }).join("\n");
  const header = (count: number): string => `${scope === "owner" ? "Authorized owner" : "Conversation"} turns matching "${trimmed}" (${count}, chronological):`;
  const rendered = `${header(rows.length)}\n${renderRows(rows)}`;
  if (rendered.length <= MAX_SEARCH_OUTPUT_CHARS) return rendered;
  const matches = rows.filter((row) => row.is_match);
  const matchesOnly = `${header(matches.length)}\n${renderRows(matches)}`;
  if (matchesOnly.length <= MAX_SEARCH_OUTPUT_CHARS) return matchesOnly;
  const omittedMarker = "\n…[older selected matches omitted]";
  const prefix = `${header(matches.length)}\n`;
  const rowBudget = MAX_SEARCH_OUTPUT_CHARS - prefix.length - omittedMarker.length;
  const newestRows: ConvTurnRow[] = [];
  let used = 0;
  for (let i = matches.length - 1; i >= 0; i--) {
    const line = renderRows([matches[i]]);
    if (used + line.length + (newestRows.length ? 1 : 0) > rowBudget) break;
    newestRows.unshift(matches[i]);
    used += line.length + (newestRows.length > 1 ? 1 : 0);
  }
  return `${prefix}${renderRows(newestRows)}${omittedMarker}`;
}

/** Read only retained settled answers under the exact active autonomous wake/lane.
 * The controller records the direct predecessor on the initial wake, never inferred
 * from the most recent goal. Missing historical receipts confer no authority. */
function autonomousEvidence(db: Database.Database, chatKey: string, args: string[], env: EnvLike): string {
  const unavailable = "Autonomous continuity evidence unavailable for this Run.";
  if (env.AGENT_BRIDGE_SURFACE_IDENTITY !== "autonomous" || !chatKey.startsWith("autonomous:")) return unavailable;
  const goalId = chatKey.slice("autonomous:".length);
  const active = db.prepare(`SELECT 1 FROM bridge_runs r
    JOIN execution_locks l ON l.admitted_run_id = r.run_id AND l.surface = r.surface_identity AND l.chat_key = r.chat_id
    JOIN event_receipts w ON w.run_id = r.run_id
    JOIN autonomous_goals g ON g.goal_id = ?
    WHERE r.run_id = ? AND r.surface_identity = 'autonomous' AND r.chat_id = ? AND r.status = 'running'
    AND l.service_id = ? AND l.run_id = ? AND l.acquisition_id = ?
    AND w.source = 'autonomous' AND w.event_kind = 'goal_wake' AND w.status = 'run_created'
    AND w.authority_scope = 'goal-constraints-only' AND json_extract(w.payload_json, '$.goalId') = g.goal_id
    AND g.status = 'active'`).get(goalId, env.AGENT_BRIDGE_RUN_ID ?? "", chatKey,
      env.AGENT_BRIDGE_LOCK_SERVICE_ID ?? "", env.AGENT_BRIDGE_LOCK_RUN_ID ?? "", env.AGENT_BRIDGE_LOCK_ACQUISITION_ID ?? "");
  if (!active) return unavailable;
  const predecessor = db.prepare(`SELECT p.goal_id AS id FROM event_receipts w
    JOIN autonomous_goals p ON p.goal_id = json_extract(w.payload_json, '$.predecessorGoalId')
    WHERE w.idempotency_key = ? AND w.source = 'autonomous' AND w.event_kind = 'goal_wake'
    AND w.authority_scope = 'goal-constraints-only' AND json_extract(w.payload_json, '$.goalId') = ?
    AND p.status <> 'active'`).get(`${goalId}:wake:0`, goalId) as { id: string } | undefined;
  const scope = [chatKey, predecessor ? `autonomous:${predecessor.id}` : chatKey];
  // Use the receipt's exact terminal correlation, not a plausible provider result.
  const from = `FROM bridge_runs r JOIN event_receipts w ON w.run_id = r.run_id AND w.result_reference = r.run_id
    WHERE r.surface_identity = 'autonomous' AND r.chat_id IN (?, ?) AND r.status = 'done'
    AND r.final_text_preview IS NOT NULL AND w.source = 'autonomous' AND w.event_kind = 'goal_wake'
    AND w.status = 'completed' AND w.authority_scope = 'goal-constraints-only'
    AND 'autonomous:' || json_extract(w.payload_json, '$.goalId') = r.chat_id`;
  const rest = args.slice(1);
  const runId = rest[0] && !rest[0].startsWith("--") ? rest.shift() : undefined;
  const offset = rest.length === 0 ? 0 : rest.length === 2 && rest[0] === "--offset" && /^\d+$/.test(rest[1]) ? Number(rest[1]) : NaN;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Use --evidence [RUN_ID] --offset N with a nonnegative integer offset.");
  if (!runId) {
    const rows = db.prepare(`SELECT r.run_id AS runId ${from} GROUP BY r.run_id
       ORDER BY r.started_at, r.rowid LIMIT 21 OFFSET ?`).all(...scope, offset) as Array<{ runId: string }>;
    if (!rows.length) return "No retained completed-cycle evidence at this offset.";
    return ["Completed-cycle evidence (prior results, not current authority):", ...rows.slice(0, 20).map(row => row.runId),
      ...(rows.length > 20 ? [`More results: --evidence --offset ${offset + 20}`] : [])].join("\n");
  }
  // SQLite character offsets preserve code points. At most 1,800 code points
  // (3,600 UTF-16 units), leaving room for the reference and continuation.
  const page = db.prepare(`SELECT substr(r.final_text_preview, ?, 1800) AS text, length(r.final_text_preview) AS total, instr(r.final_text_preview, char(0)) AS embeddedNul
    ${from} AND r.run_id = ? LIMIT 1`).get(offset + 1, ...scope, runId) as { text: string; total: number; embeddedNul: number } | undefined;
  if (!page) return unavailable;
  if (page.embeddedNul) return "Retained evidence contains embedded NUL; scoped text paging is unavailable. Ask the operator to inspect the retained Run source.";
  const next = offset + Array.from(page.text).length;
  return [`Run ${runId} (prior result; offset ${offset} of ${page.total}):`, page.text,
    ...(next < page.total ? [`More evidence: --evidence ${runId} --offset ${next}`] : [])].join("\n");
}

export function renderAgentBridgeContext(args: string[], env: EnvLike = process.env): string {
  const dbPath = requireEnv(env, "AGENT_BRIDGE_CONTEXT_DB");
  const chatKey = requireEnv(env, "AGENT_BRIDGE_CHAT_KEY");
  const db = openReadonly(dbPath);
  try {
    if (args[0] === "--evidence") return db.transaction(() => autonomousEvidence(db, chatKey, args, env))();
    if (args.includes("--search")) {
      const idx = args.indexOf("--search");
      return searchTurns(db, chatKey, args[idx + 1] ?? "", args, env);
    }
    if (args.includes("--recent")) return recentTurns(db, chatKey, parseLimit(args, "--recent", 20), env.AGENT_BRIDGE_SURFACE_IDENTITY?.trim());
    return [
      "Agent Bridge context exposes retained conversation turns only.",
      'Use --recent 20 or --search "<terms>".',
      'Use --search "<terms>" --scope owner only when owner-wide search is available.',
    ].join("\n");
  } finally {
    db.close();
  }
}
