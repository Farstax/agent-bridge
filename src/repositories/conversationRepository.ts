import type Database from "better-sqlite3";
import { OUTWARD_USER_TURN_REPLY_PREFIX, parseReplyTarget, projectReplyText, readReplyReference, replyReference, type OutwardReplyReference } from "../outwardReplyReference.js";
import { projectOutwardAttachmentMetadata, type OutwardAttachmentMetadata } from "../outwardAttachmentMetadata.js";

export const OUTWARD_USER_TURN_OPERATION_PREFIX = "outward-user-turn-operation:v1:";
export const OUTWARD_USER_TURN_ATTACHMENTS_PREFIX = "outward-user-turn-attachments:v1:";
export const OUTWARD_USER_TURN_COLLABORATION_PREFIX = "outward-user-turn-collaboration:v1:";

/** Presentation-only provenance of an independently accepted agent prompt. */
export interface CollaborationPromptOrigin {
  kind: "delegated" | "resumption" | "mcp" | "routine";
  sessionId?: string;
  title: string | null;
}

export interface AcceptedCollaborationTurn {
  receiptId: number;
  kind: "delegated" | "resumption";
  sourceSessionId: string;
  sourceChatKey: string;
  destinationSessionId: string;
  workspace: string;
}

export const DEFAULT_CONTEXT_MAX_CHARS = 20_000;
const CONTEXT_USER_MAX_CHARS = 3_000;
const CONTEXT_OLDER_ASSISTANT_MAX_CHARS = 600;
const CONTEXT_FULL_ASSISTANT_TURNS = 2;
const CONTEXT_TRUNCATED_MARKER = " … [truncated]";

function contextPrefix(text: string, maxChars: number): string {
  // The prompt budget counts UTF-16 units, but never emit half a code point.
  const last = text.charCodeAt(maxChars - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars);
}
export const DEFAULT_CONTEXT_RECENT_TURN_LIMIT = 200;

// Issue #350: bounds for scoped chronological search over conversation_turns.
// Kept intentionally small — search results are inlined directly into
// agent-facing prompt text (contextCommand.ts, handoff guidance), so both
// the result count and the per-turn snippet length must stay prompt-safe
// regardless of how large a match's source turn is.
export const DEFAULT_SEARCH_TURN_LIMIT = 5;
export const MAX_SEARCH_TURN_LIMIT = 20;
export const MAX_SEARCH_CONTEXT_TURNS = 20;
export const MAX_SEARCH_SNIPPET_CHARS = 300;

const SEARCH_STOPWORDS = new Set([
  "about",
  "am",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "been",
  "being",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "doing",
  "for",
  "from",
  "had",
  "has",
  "have",
  "having",
  "how",
  "in",
  "is",
  "it",
  "me",
  "my",
  "of",
  "on",
  "or",
  "our",
  "please",
  "should",
  "that",
  "the",
  "their",
  "them",
  "they",
  "this",
  "those",
  "to",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

function recentTurnCandidateLimit(): number {
  const raw = process.env.BRIDGE_CONTEXT_RECENT_TURN_LIMIT;
  if (!raw) return DEFAULT_CONTEXT_RECENT_TURN_LIMIT;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CONTEXT_RECENT_TURN_LIMIT;
}

function tokenizeSearchQuery(raw: string): string[] {
  const words = raw.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const tokens = [...new Set(words.filter((word) => word.length > 1 || /[^\x00-\x7F]/u.test(word)))];
  const distinctiveTokens = tokens.filter((token) => !SEARCH_STOPWORDS.has(token));
  return (distinctiveTokens.length > 0 ? distinctiveTokens : tokens).slice(0, 8);
}

// Escapes SQLite LIKE metacharacters (% _ and the escape character itself)
// so search terms are matched literally.
function escapeLikeTerm(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function searchSnippet(text: string, tokens: string[], isMatch: boolean): string {
  if (text.length <= MAX_SEARCH_SNIPPET_CHARS) return text;

  let start = 0;
  if (isMatch) {
    const lowerText = text.toLowerCase();
    let matchIndex = -1;
    let matchLength = 0;
    for (const token of tokens) {
      const index = lowerText.indexOf(token);
      if (index >= 0 && (matchIndex < 0 || index < matchIndex)) {
        matchIndex = index;
        matchLength = token.length;
      }
    }
    if (matchIndex >= 0) {
      const beforeMatch = Math.floor((MAX_SEARCH_SNIPPET_CHARS - Math.min(matchLength, MAX_SEARCH_SNIPPET_CHARS)) / 2);
      start = Math.max(0, matchIndex - beforeMatch);
      start = Math.min(start, text.length - MAX_SEARCH_SNIPPET_CHARS);
    }
  }

  const end = start + MAX_SEARCH_SNIPPET_CHARS;
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

export interface ConversationTurnProvenance {
  surfaceIdentity: string;
  ownerKey?: string;
}

export type AuthorizedConversationSearchScope =
  | { scope: "conversation"; surfaceIdentity: string; chatKey: string }
  | { scope: "owner"; ownerKey: string };

type SearchAdjacencyScope =
  | { scope: "legacy" }
  | { scope: "conversation"; surfaceIdentity: string }
  | { scope: "owner" };

export interface ConvTurnRow {
  id: number;
  role: string;
  text: string;
  cli: string | null;
  created_at: string;
  chat_key?: string;
  surface_identity?: string | null;
  owner_key?: string | null;
  /** True when this row was a selected search hit rather than adjacent context. */
  is_match?: boolean;
}

export interface ConvSummaryRow {
  id: number;
  range_start_turn_id: number;
  range_end_turn_id: number;
  summary_md: string;
  created_at: string;
}

/** Connection-bound SQL owner for retained conversation evidence. */
export class ConversationRepository {
  constructor(private readonly db: Database.Database) {}

  /** Exact, single accepted outward user turn with no superseding instruction. */
  getAcceptedOutwardTurn(chatKey: string, provider: string, turnId: number): { id: number; text: string } | null {
    if (!Number.isSafeInteger(turnId) || turnId < 1) return null;
    const turn = this.db.prepare(`
      SELECT id, text FROM conversation_turns
      WHERE id = ? AND chat_key = ? AND surface_identity = 'acp:outward'
        AND role = 'user' AND cli = ?
    `).get(turnId, chatKey, provider) as { id: number; text: string } | undefined;
    if (!turn?.text?.trim() || turn.text.length > 160_000) return null;
    const superseded = this.db.prepare(`
      SELECT 1 FROM conversation_turns
      WHERE chat_key = ? AND surface_identity = 'acp:outward'
        AND role = 'user' AND id > ? LIMIT 1
    `).get(chatKey, turn.id);
    return superseded ? null : turn;
  }

  /** Exact outward user turn named by a durable Run link, regardless of later input. */
  getLinkedOutwardUserTurn(chatKey: string, turnId: number): { id: number; text: string } | null {
    if (!Number.isSafeInteger(turnId) || turnId < 1) return null;
    const turn = this.db.prepare(`
      SELECT id, text FROM conversation_turns
      WHERE id = ? AND chat_key = ? AND surface_identity = 'acp:outward' AND role = 'user'
    `).get(turnId, chatKey) as { id: number; text: string } | undefined;
    return turn?.text?.trim() && turn.text.length <= 160_000 ? turn : null;
  }

  addConvTurn(
    chatKey: string,
    role: "user" | "assistant",
    text: string,
    cli?: string,
    provenance?: ConversationTurnProvenance,
    createdAt?: string,
  ): number {
    // Only the guest-owned queued submission supplies an earlier accepted-at time.
    // All other turns retain the existing database commit-time default.
    const result = this.db
      .prepare(`INSERT INTO conversation_turns (chat_key, role, text, cli, surface_identity, owner_key, created_at)
        VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ','now')))`) 
      .run(chatKey, role, text, cli ?? null, provenance?.surfaceIdentity ?? null, provenance?.ownerKey ?? null, createdAt ?? null);
    return Number(result.lastInsertRowid);
  }

  getRecentConvTurns(
    chatKey: string,
    limit: number,
    sinceId?: number,
    surfaceIdentity?: string,
  ): ConvTurnRow[] {
    const surface = surfaceIdentity?.trim();
    const scopeSql = surface
      ? "chat_key = ? AND (surface_identity = ? OR surface_identity IS NULL)"
      : "chat_key = ?";
    const scopeParams: unknown[] = surface ? [chatKey, surface] : [chatKey];
    if (sinceId != null) {
      return this.db
        .prepare(
          `SELECT id, role, text, cli, created_at FROM (
             SELECT id, role, text, cli, created_at FROM conversation_turns
             WHERE ${scopeSql} AND id > ?
             ORDER BY id DESC LIMIT ?
           ) ORDER BY id ASC`
        )
        .all(...scopeParams, sinceId, limit) as ConvTurnRow[];
    }
    return this.db
      .prepare(
        `SELECT id, role, text, cli, created_at FROM (
           SELECT id, role, text, cli, created_at FROM conversation_turns
           WHERE ${scopeSql}
           ORDER BY id DESC LIMIT ?
         ) ORDER BY id ASC`
      )
      .all(...scopeParams, limit) as ConvTurnRow[];
  }

  /** Exact retained outward assistant group; no positional IDs or cross-conversation reads. */
  resolveOutwardReply(chatKey: string, id: string): OutwardReplyReference | undefined {
    const range = parseReplyTarget(id);
    if (!range) return undefined;
    // A read transaction pins group rows and both neighbouring boundaries.
    return this.db.transaction(() => {
      const scope = "chat_key = ? AND (surface_identity = 'acp:outward' OR surface_identity IS NULL)";
      type Row = { id: number; role: string; text: string; surface_identity: string | null };
      const rows = this.db.prepare(`SELECT id, role, text, surface_identity FROM conversation_turns
        WHERE ${scope} AND id BETWEEN ? AND ? ORDER BY id`)
        .all(chatKey, range.firstId, range.lastId) as Row[];
      if (rows[0]?.id !== range.firstId || rows.at(-1)?.id !== range.lastId ||
          rows.some(row => row.role !== "assistant" || row.surface_identity !== "acp:outward")) return undefined;
      const before = this.db.prepare(`SELECT id, role, surface_identity FROM conversation_turns
        WHERE ${scope} AND id < ? ORDER BY id DESC LIMIT 1`).get(chatKey, range.firstId) as Row | undefined;
      const after = this.db.prepare(`SELECT role FROM conversation_turns
        WHERE ${scope} AND id > ? ORDER BY id LIMIT 1`).get(chatKey, range.lastId) as Row | undefined;
      if (before?.role !== "user" || before.surface_identity !== "acp:outward" ||
          (after && after.role !== "user")) return undefined;
      const reference = replyReference(before.id, rows);
      return reference?.id === id ? reference : undefined;
    })();
  }

  /** Display-only snapshot is written with the accepted user turn. */
  private readOutwardReply(row: { value: string } | undefined): OutwardReplyReference | undefined {
    try { return row ? readReplyReference(JSON.parse(row.value)) : undefined; }
    catch { return undefined; }
  }

  /** The retained quote belongs to its accepted user turn, not independent history. */
  pruneOutwardReplySnapshots(): void {
    this.db.prepare(`DELETE FROM settings WHERE key >= ? AND key < ? AND NOT EXISTS (
      SELECT 1 FROM conversation_turns WHERE id = CAST(substr(settings.key, ?) AS INTEGER)
      AND role = 'user' AND surface_identity = 'acp:outward'
    )`).run(OUTWARD_USER_TURN_REPLY_PREFIX, OUTWARD_USER_TURN_REPLY_PREFIX + "\uffff", OUTWARD_USER_TURN_REPLY_PREFIX.length + 1);
  }

  /** Legacy session/load is display replay, not a provider context seed. */
  getOutwardReplay(chatKey: string, limit: number) {
    const read = this.db.prepare("SELECT value FROM settings WHERE key = ?");
    return this.getRecentConvTurns(chatKey, limit, undefined, "acp:outward").map(turn => ({
      role: turn.role as "user" | "assistant",
      text: turn.role === "user" ? projectReplyText(turn.text,
        this.readOutwardReply(read.get(OUTWARD_USER_TURN_REPLY_PREFIX + turn.id) as { value: string } | undefined)) : turn.text,
    }));
  }

  /** Read-only keyset pages of complete outward Workstream exchanges. Cursor is an exclusive durable row ID. */
  getConvHistoryPage(chatKey: string, limit: number, beforeId?: number, surfaceIdentity?: string): {
    turns: Array<{ id: number; role: "user" | "assistant"; text: string; createdAt: string; ordinal: number; operationId?: string; collaborationOrigin?: CollaborationPromptOrigin; attachments?: OutwardAttachmentMetadata[]; replyTarget?: OutwardReplyReference; replyTo?: OutwardReplyReference }>;
    nextCursor: number | null;
    turnCount: number;
  } {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("invalid history page size");
    if (beforeId !== undefined && (!Number.isSafeInteger(beforeId) || beforeId < 1)) throw new Error("invalid history cursor");
    const surface = surfaceIdentity?.trim();
    const scope = surface
      ? "chat_key = ? AND (surface_identity = ? OR surface_identity IS NULL)"
      : "chat_key = ?";
    const args: Array<string | number> = surface ? [chatKey, surface] : [chatKey];
    const ceiling = beforeId ?? Number.MAX_SAFE_INTEGER;
    const roots = this.db.prepare(`SELECT id FROM conversation_turns
      WHERE ${scope} AND role = 'user' AND id < ?
      ORDER BY id DESC LIMIT ?`).all(...args, ceiling, limit + 1) as Array<{ id: number }>;
    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM conversation_turns
      WHERE ${scope} AND role = 'user'`).get(...args) as { n: number };
    if (!roots.length) return { turns: [], nextCursor: null, turnCount: total.n };
    const firstId = roots[Math.min(limit, roots.length) - 1]!.id;
    const previous = this.db.prepare(`SELECT COUNT(*) AS n FROM conversation_turns
      WHERE ${scope} AND role = 'user' AND id < ?`).get(...args, firstId) as { n: number };
    const rows = this.db.prepare(`SELECT id, role, text, created_at, surface_identity FROM conversation_turns
      WHERE ${scope} AND id >= ? AND id < ?
      ORDER BY id ASC`).all(...args, firstId, ceiling) as Array<{ id: number; role: string; text: string; created_at: string; surface_identity: string | null }>;
    // A page starts/ends on a user boundary. Mark only complete strict-scope
    // assistant groups; legacy or ambiguous rows do not gain reply authority.
    const targets = new Map<number, OutwardReplyReference>();
    if (surface === "acp:outward") {
      let rootId: number | undefined;
      let group: typeof rows = [];
      const finish = () => {
        if (rootId !== undefined && group.length && group.every(row => row.surface_identity === surface)) {
          const reference = replyReference(rootId, group);
          if (reference) targets.set(group.at(-1)!.id, reference);
        }
        group = [];
      };
      for (const row of rows) {
        if (row.role === "user") {
          finish();
          rootId = row.surface_identity === surface ? row.id : undefined;
        } else if (row.role === "assistant") group.push(row);
        else { finish(); rootId = undefined; }
      }
      finish();
    }
    let ordinal = previous.n - 1;
    const readOperation = this.db.prepare("SELECT value FROM settings WHERE key = ?");
    const turns = rows.map((row) => {
      if (row.role === "user") ordinal += 1;
      // Operation identity is metadata only: it never enters provider context.
      // Legacy turns without a receipt retain the existing presentation.
      const operationId = row.role === "user"
        ? (readOperation.get(OUTWARD_USER_TURN_OPERATION_PREFIX + row.id) as { value: string } | undefined)?.value
        : undefined;
      const collaboration = row.role === "user" && surface === "acp:outward" && row.surface_identity === surface
        ? (readOperation.get(OUTWARD_USER_TURN_COLLABORATION_PREFIX + row.id) as { value: string } | undefined)?.value
        : undefined;
      const collaborationOrigin = collaboration ? this.projectCollaborationOrigin(chatKey, collaboration) : undefined;
      const savedAttachments = row.role === "user" && surface === "acp:outward" && row.surface_identity === surface
        ? (readOperation.get(OUTWARD_USER_TURN_ATTACHMENTS_PREFIX + row.id) as { value: string } | undefined)?.value
        : undefined;
      let attachments: OutwardAttachmentMetadata[] | undefined;
      if (savedAttachments) {
        try { attachments = projectOutwardAttachmentMetadata(JSON.parse(savedAttachments)); } catch { /* legacy/unreadable metadata remains absent */ }
      }
      const replyTo = row.role === "user" && surface === "acp:outward" && row.surface_identity === surface
        ? this.readOutwardReply(readOperation.get(OUTWARD_USER_TURN_REPLY_PREFIX + row.id) as { value: string } | undefined) : undefined;
      const replyTarget = targets.get(row.id);
      return { id: row.id, role: row.role as "user" | "assistant", text: projectReplyText(row.text, replyTo),
        createdAt: row.created_at, ordinal, ...(operationId ? { operationId } : {}),
        ...(collaborationOrigin ? { collaborationOrigin } : {}), ...(attachments ? { attachments } : {}),
        ...(replyTarget ? { replyTarget } : {}), ...(replyTo ? { replyTo } : {}) };
    });
    return { turns, nextCursor: roots.length > limit ? firstId : null, turnCount: total.n };
  }

  private projectCollaborationOrigin(chatKey: string, saved: string): CollaborationPromptOrigin | undefined {
    let evidence: AcceptedCollaborationTurn | { kind: "mcp"; title: string | null } | { kind: "routine"; title: string | null };
    try { evidence = JSON.parse(saved) as typeof evidence; } catch { return undefined; }
    if (evidence?.kind === "mcp" || evidence?.kind === "routine") return typeof evidence.title === "string" || evidence.title === null
      ? { kind: evidence.kind, title: evidence.title } : undefined;
    if (!evidence || !["delegated", "resumption"].includes(evidence.kind) ||
        !Number.isSafeInteger(evidence.receiptId) || evidence.receiptId < 1 ||
        ![evidence.sourceSessionId, evidence.sourceChatKey, evidence.destinationSessionId, evidence.workspace].every(v => typeof v === "string" && v.length > 0)) return undefined;
    // Resolve only within the accepted destination workspace, including archived
    // sources. An absent source name must not expose a foreign session identity.
    const source = this.db.prepare(`SELECT source.session_id AS sessionId, source.title
      FROM outward_acp_sessions destination
      LEFT JOIN outward_acp_sessions source ON source.session_id = ? AND source.conversation_id = ?
        AND source.cwd = destination.cwd
      WHERE destination.session_id = ? AND destination.conversation_id = ? AND destination.cwd = ?`)
      .get(evidence.sourceSessionId, evidence.sourceChatKey, evidence.destinationSessionId, chatKey, evidence.workspace) as { sessionId: string | null; title: string | null } | undefined;
    return source ? { kind: evidence.kind, title: source.title,
      ...(source.sessionId ? { sessionId: source.sessionId } : {}) } : undefined;
  }

  buildConvContext(
    chatKey: string,
    maxChars?: number,
    surfaceIdentity?: string,
  ): string {
    const header = "[Context from previous conversation]\n";
    const footer = "[End context — continue naturally]\n\n";
    const limit = recentTurnCandidateLimit();
    if (process.env.BRIDGE_CONTEXT_LEGACY === "1") {
      // Restore the pre-#1460 soft target: admit the whole turn that crosses it,
      // counting rendered turn text but not line breaks or framing.
      const turns = this.getRecentConvTurns(chatKey, limit, undefined, surfaceIdentity);
      if (turns.length === 0) return "";
      const budget = maxChars ?? 50_000;
      const lines: string[] = [];
      let length = 0;
      for (let i = turns.length - 1; i >= 0; i--) {
        const turn = turns[i];
        const line = `${turn.role === "user" ? "User" : "Assistant"}: ${turn.text}`;
        lines.push(line);
        length += line.length;
        if (length >= budget) break;
      }
      return header + lines.reverse().join("\n") + "\n" + footer;
    }
    maxChars ??= DEFAULT_CONTEXT_MAX_CHARS;
    const candidates = this.getRecentConvTurns(chatKey, limit + 1, undefined, surfaceIdentity);
    if (candidates.length === 0) return "";
    let omitted = candidates.length > limit;
    if (omitted) {
      candidates.shift();
      // A run of assistant-only replies can push the current objective
      // outside the bounded scan. Recover just that one scoped user turn.
      if (!candidates.some(turn => turn.role === "user")) {
        const surface = surfaceIdentity?.trim();
        const scope = surface ? "chat_key = ? AND (surface_identity = ? OR surface_identity IS NULL)" : "chat_key = ?";
        const params = surface ? [chatKey, surface] : [chatKey];
        const user = this.db.prepare(`SELECT id, role, text, cli, created_at FROM conversation_turns
          WHERE ${scope} AND role = 'user' ORDER BY id DESC LIMIT 1`).get(...params) as ConvTurnRow | undefined;
        if (user) candidates.unshift(user);
      }
    }

    const recovery = '[truncated] Some retained history is omitted. If available, use "$AGENT_BRIDGE_CONTEXT_COMMAND" --search "<terms>".\n';
    let latestUser = -1;
    let assistantCount = 0;
    let bodyLength = 0;
    const projected = candidates.map((turn, index) => {
      if (turn.role === "user") latestUser = index;
      return { label: turn.role === "user" ? "User: " : "Assistant: ", text: turn.text };
    });
    for (let i = projected.length - 1; i >= 0; i--) {
      const turn = projected[i];
      const isUser = candidates[i].role === "user";
      const cap = isUser ? i === latestUser ? Number.POSITIVE_INFINITY : CONTEXT_USER_MAX_CHARS
        : ++assistantCount <= CONTEXT_FULL_ASSISTANT_TURNS ? Number.POSITIVE_INFINITY
        : CONTEXT_OLDER_ASSISTANT_MAX_CHARS;
      if (turn.text.length > cap) {
        turn.text = contextPrefix(turn.text, cap) + CONTEXT_TRUNCATED_MARKER;
        omitted = true;
      }
      bodyLength += turn.label.length + turn.text.length + 1;
    }
    omitted ||= header.length + bodyLength + footer.length > maxChars;
    let remaining = maxChars - header.length - footer.length;
    const note = omitted && remaining > recovery.length + CONTEXT_TRUNCATED_MARKER.length + 12 ? recovery : "";
    remaining -= note.length;
    const lines: string[] = [];

    for (let i = projected.length - 1; i >= 0 && remaining > 0; i--) {
      const { label, text } = projected[i];
      // A huge report must not crowd out the latest user objective. Reserve the
      // user turn before allocating the shared budget to newer assistant text.
      const user = i > latestUser && latestUser >= 0 ? projected[latestUser] : null;
      const userLength = user ? user.label.length + user.text.length + 1 : 0;
      const reserved = Math.min(userLength, remaining);
      const available = remaining - reserved - label.length - 1;

      if (text.length <= available) {
        lines.push(label + text + "\n");
        remaining -= label.length + text.length + 1;
      } else if (i < latestUser && candidates[i].role === "user") {
        // Do not cut an older user instruction mid-thought at the total cap.
        break;
      } else if (available > CONTEXT_TRUNCATED_MARKER.length) {
        const prefix = contextPrefix(text, available - CONTEXT_TRUNCATED_MARKER.length);
        const line = label + prefix + CONTEXT_TRUNCATED_MARKER + "\n";
        lines.push(line);
        remaining -= line.length;
      } else if (!reserved) {
        break;
      }

      if (text.length > available) {
        if (!reserved) break;
        // When not even a meaningful preview of an intermediate report fits,
        // preserve the latest user turn; the omission note covers the gap.
        i = latestUser + 1;
      }
    }
    return lines.length ? header + note + lines.reverse().join("") + footer : "";
  }

  // Historical summaries are retained only for non-destructive schema/data
  // compatibility and audit. They are not prompt inputs.
  addConvSummary(chatKey: string, startTurnId: number, endTurnId: number, summaryMd: string): void {
    this.db
      .prepare(
        `INSERT INTO conversation_summaries (chat_key, range_start_turn_id, range_end_turn_id, summary_md)
         VALUES (?, ?, ?, ?)`
      )
      .run(chatKey, startTurnId, endTurnId, summaryMd);
  }

  getLatestConvSummary(chatKey: string): ConvSummaryRow | null {
    return (this.db
      .prepare(
        `SELECT id, range_start_turn_id, range_end_turn_id, summary_md, created_at
         FROM conversation_summaries WHERE chat_key = ? ORDER BY id DESC LIMIT 1`
      )
      .get(chatKey) as ConvSummaryRow | undefined) ?? null;
  }

  /** Issue #350 legacy chat-key search retained for compatibility. */
  searchConvTurns(chatKey: string, query: string, limit = DEFAULT_SEARCH_TURN_LIMIT): ConvTurnRow[] {
    return this.searchConvTurnsWhere("chat_key = ?", [chatKey], query, limit, { scope: "legacy" });
  }

  /**
   * Explicit authorized search. Conversation is the default canonical scope;
   * owner scope requires a mechanically issued owner key. Legacy rows without
   * surface provenance remain visible only to conversation scope.
   */
  searchAuthorizedConvTurns(
    scope: AuthorizedConversationSearchScope,
    query: string,
    limit = DEFAULT_SEARCH_TURN_LIMIT,
  ): ConvTurnRow[] {
    if (scope.scope === "owner") {
      if (!scope.ownerKey.trim()) return [];
      return this.searchConvTurnsWhere("owner_key = ?", [scope.ownerKey], query, limit, { scope: "owner" });
    }
    const surfaceIdentity = scope.surfaceIdentity.trim();
    const chatKey = scope.chatKey.trim();
    if (!surfaceIdentity || !chatKey) return [];
    return this.searchConvTurnsWhere(
      "chat_key = ? AND (surface_identity = ? OR surface_identity IS NULL)",
      [chatKey, surfaceIdentity],
      query,
      limit,
      { scope: "conversation", surfaceIdentity },
    );
  }

  private searchConvTurnsWhere(
    scopeSql: string,
    scopeParams: unknown[],
    query: string,
    limit: number,
    adjacencyScope: SearchAdjacencyScope,
  ): ConvTurnRow[] {
    const tokens = tokenizeSearchQuery(query);
    if (tokens.length === 0) return [];
    const boundedLimit = Math.min(Math.max(1, Math.trunc(limit) || DEFAULT_SEARCH_TURN_LIMIT), MAX_SEARCH_TURN_LIMIT);
    const clauses = tokens.map(() => `text LIKE ? ESCAPE '\\'`).join(" OR ");
    const coverage = tokens.map(() => `CASE WHEN text LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END`).join(" + ");
    const params = tokens.map((t) => `%${escapeLikeTerm(t)}%`);

    const matchingRows = this.db
      .prepare(
        `SELECT id, chat_key, surface_identity, owner_key, role, text, cli, created_at FROM conversation_turns
         WHERE (${scopeSql}) AND (${clauses})
         ORDER BY (${coverage}) DESC, id DESC
         LIMIT ?`
      )
      .all(...scopeParams, ...params, ...params, boundedLimit) as ConvTurnRow[];

    const evidence = new Map<number, ConvTurnRow>();
    const adjacent = (hit: ConvTurnRow, direction: "before" | "after"): ConvTurnRow | undefined => {
      if (!hit.chat_key) return undefined;
      const operator = direction === "before" ? "<" : ">";
      const order = direction === "before" ? "DESC" : "ASC";
      let originSql = "chat_key = ?";
      const originParams: unknown[] = [hit.chat_key];

      if (adjacencyScope.scope === "conversation") {
        originSql += " AND (surface_identity = ? OR surface_identity IS NULL)";
        originParams.push(adjacencyScope.surfaceIdentity);
      } else if (adjacencyScope.scope === "owner") {
        if (hit.surface_identity == null || hit.owner_key == null) return undefined;
        originSql += " AND surface_identity = ? AND owner_key = ?";
        originParams.push(hit.surface_identity, hit.owner_key);
      }

      originParams.push(hit.id);
      return this.db
        .prepare(
          `SELECT id, chat_key, surface_identity, owner_key, role, text, cli, created_at FROM conversation_turns
           WHERE ${originSql} AND id ${operator} ?
           ORDER BY id ${order} LIMIT 1`
        )
        .get(...originParams) as ConvTurnRow | undefined;
    };

    for (const hit of matchingRows) {
      const existing = evidence.get(hit.id);
      if (existing) {
        evidence.set(hit.id, { ...existing, is_match: true });
      } else {
        if (evidence.size >= MAX_SEARCH_CONTEXT_TURNS) break;
        evidence.set(hit.id, { ...hit, is_match: true });
      }
      for (const context of [adjacent(hit, "before"), adjacent(hit, "after")]) {
        if (context && !evidence.has(context.id) && evidence.size < MAX_SEARCH_CONTEXT_TURNS) {
          evidence.set(context.id, { ...context, is_match: false });
        }
      }
    }

    return [...evidence.values()].sort((a, b) => a.id - b.id).map((row) => ({
      ...row,
      text: searchSnippet(row.text, tokens, row.is_match === true),
    }));
  }

  getTurnCount(chatKey: string, surfaceIdentity?: string): number {
    const surface = surfaceIdentity?.trim();
    const row = surface
      ? this.db.prepare(`SELECT COUNT(*) AS n FROM conversation_turns WHERE chat_key = ? AND (surface_identity = ? OR surface_identity IS NULL)`).get(chatKey, surface) as { n: number }
      : this.db.prepare(`SELECT COUNT(*) AS n FROM conversation_turns WHERE chat_key = ?`).get(chatKey) as { n: number };
    return row.n;
  }

  getLatestTurnAt(chatKey: string, surfaceIdentity?: string): string | null {
    const surface = surfaceIdentity?.trim();
    const row = surface
      ? this.db.prepare(`SELECT created_at FROM conversation_turns WHERE chat_key = ? AND (surface_identity = ? OR surface_identity IS NULL) ORDER BY id DESC LIMIT 1`).get(chatKey, surface) as { created_at: string } | undefined
      : this.db.prepare(`SELECT created_at FROM conversation_turns WHERE chat_key = ? ORDER BY id DESC LIMIT 1`).get(chatKey) as { created_at: string } | undefined;
    return row?.created_at ?? null;
  }

  getLatestSummaryAt(chatKey: string, surfaceIdentity?: string): string | null {
    // Historical summaries do not carry canonical surface provenance. Never
    // expose one through a surface-scoped status query.
    if (surfaceIdentity?.trim()) return null;
    const row = this.db
      .prepare(`SELECT created_at FROM conversation_summaries WHERE chat_key = ? ORDER BY id DESC LIMIT 1`)
      .get(chatKey) as { created_at: string } | undefined;
    return row?.created_at ?? null;
  }
}
