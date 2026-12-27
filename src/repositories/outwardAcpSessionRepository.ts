import type Database from "better-sqlite3";
import { hasLegacyRolloutFence, RolloutAdmissionError } from "../rolloutAdmissionGate.js";

export interface OutwardAcpSessionRecord {
  sessionId: string;
  conversationId: string;
  cwd: string;
  /** Null for legacy sessions: keep their existing execution directory. */
  executionCwd?: string | null;
  createdAt: string;
  /** Workstream metadata (#1101); null until the owner names it. */
  title?: string | null;
  archivedAt?: string | null;
}

export interface NewOutwardAcpSession {
  title?: string;
  maxActive?: number;
  sessionId: string;
  conversationId: string;
  cwd: string;
  executionCwd?: string | null;
}

interface OutwardAcpSessionRow {
  session_id: string;
  conversation_id: string;
  cwd: string;
  execution_cwd: string | null;
  created_at: string;
  title: string | null;
  archived_at: string | null;
}

const COLUMNS = "session_id, conversation_id, cwd, execution_cwd, created_at, title, archived_at";

function toRecord(row: OutwardAcpSessionRow): OutwardAcpSessionRecord {
  return {
    sessionId: row.session_id,
    conversationId: row.conversation_id,
    cwd: row.cwd,
    executionCwd: row.execution_cwd,
    createdAt: row.created_at,
    title: row.title,
    archivedAt: row.archived_at,
  };
}

export class OutwardAcpSessionRepository {
  constructor(private readonly db: Database.Database) {}

  create(session: NewOutwardAcpSession): OutwardAcpSessionRecord {
    this.db.transaction(() => {
      if (hasLegacyRolloutFence(this.db)) throw new RolloutAdmissionError();
      if (session.maxActive !== undefined && this.list(session.cwd).length >= session.maxActive) throw new Error("Workstream creation limit reached");
      this.db.prepare(`
        INSERT INTO outward_acp_sessions (session_id, conversation_id, cwd, execution_cwd, title)
        VALUES (bridge_admit(?), ?, ?, ?, ?)
      `).run(session.sessionId, session.conversationId, session.cwd, session.executionCwd ?? null, session.title ?? null);
    }).immediate();

    const created = this.get(session.sessionId);
    if (!created) throw new Error("outward ACP session persistence failed");
    return created;
  }

  get(sessionId: string): OutwardAcpSessionRecord | null {
    const row = this.db.prepare(`
      SELECT ${COLUMNS}
      FROM outward_acp_sessions
      WHERE session_id = ?
    `).get(sessionId) as OutwardAcpSessionRow | undefined;
    return row ? toRecord(row) : null;
  }

  /** Workstreams of one workspace directory, newest first. */
  list(cwd: string, options: { includeArchived?: boolean } = {}): OutwardAcpSessionRecord[] {
    const rows = this.db.prepare(`
      SELECT ${COLUMNS}
      FROM outward_acp_sessions
      WHERE cwd = ? AND (? = 1 OR archived_at IS NULL)
      ORDER BY created_at DESC, rowid DESC
    `).all(cwd, options.includeArchived ? 1 : 0) as OutwardAcpSessionRow[];
    return rows.map(toRecord);
  }

  /** Distinct persisted Workstream directories, for scoped orphan-artifact cleanup. */
  listWorkspaces(): string[] {
    const rows = this.db.prepare(`SELECT DISTINCT cwd FROM outward_acp_sessions ORDER BY cwd`).all() as Array<{ cwd: string }>;
    return rows.map((row) => row.cwd);
  }

  update(sessionId: string, change: { title?: string; archived?: boolean }): OutwardAcpSessionRecord | null {
    const write = this.db.transaction(() => {
      if (change.title !== undefined) {
        if (hasLegacyRolloutFence(this.db)) throw new RolloutAdmissionError();
        this.db.prepare("UPDATE outward_acp_sessions SET title = bridge_admit(?) WHERE session_id = ?").run(change.title, sessionId);
      }
      if (change.archived !== undefined) {
        this.db.prepare(`
          UPDATE outward_acp_sessions
          SET archived_at = CASE WHEN ? = 1 THEN COALESCE(archived_at, datetime('now')) ELSE NULL END
          WHERE session_id = ?
        `).run(change.archived ? 1 : 0, sessionId);
      }
    });
    if (change.title !== undefined) write.immediate();
    else write();
    return this.get(sessionId);
  }
}
