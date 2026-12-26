import Database from "better-sqlite3";
import { applyLegacyCompatibleBaseline } from "./legacyBaselineMigration.js";
import { dropLegacyPromptOverrides } from "./dropLegacyPromptOverridesMigration.js";
import { applyRoleAssignmentsMigration } from "./roleAssignmentsMigration.js";
import { applyReconciliationAuditMigration } from "./reconciliationAuditMigration.js";
import { applyMemoryResolutionMigration } from "./memoryResolutionMigration.js";
import { applyEventReceiptsMigration } from "./eventReceiptsMigration.js";
import { applyAutonomousGoalsMigration } from "./autonomousGoalsMigration.js";
import { dropLegacyWorkerTablesMigration } from "./dropLegacyWorkerTablesMigration.js";
import { applyGrokSessionColumnsMigration } from "./grokSessionColumnsMigration.js";
import { applyCursorSessionColumnsMigration } from "./cursorSessionColumnsMigration.js";
import { applyConversationScopeMigration } from "./conversationScopeMigration.js";
import { applyPendingMessageIdentityMigration } from "./pendingMessageIdentityMigration.js";
import { applyPendingMessageIdentityRepairMigration } from "./pendingMessageIdentityRepairMigration.js";
import { applyScheduledOccurrenceCorrelationMigration } from "./scheduledOccurrenceCorrelationMigration.js";
import { applyAcpSessionBindingsMigration } from "./acpSessionBindingsMigration.js";
import { applyOutwardAcpSessionsMigration } from "./outwardAcpSessionsMigration.js";
import { applyConversationIdentityMigration } from "./conversationIdentityMigration.js";
import { applyLegacySettingsSurfaceMigration } from "./legacySettingsSurfaceMigration.js";
import { applySlackReceiptsMigration } from "./slackReceiptsMigration.js";
import { applyTelegramReceiptsMigration, applyWorkstreamCollaborationReceiptsMigration } from "./telegramReceiptsMigration.js";
import { applyPendingMessageRunCorrelationMigration } from "./pendingMessageRunCorrelationMigration.js";
import { applyOutwardWorkstreamsMigration } from "./outwardWorkstreamsMigration.js";
import { applyExecutionCapacityMigration } from "./executionCapacityMigration.js";
import { applyExecutionCapacityNotificationMigration } from "./executionCapacityNotificationMigration.js";
import { applyRunOutcomeMigration } from "./runOutcomeMigration.js";
import { applyRecoveryCopyIsolationMigration } from "./recoveryCopyIsolationMigration.js";
import { applyConversationDirectoriesMigration } from "./conversationDirectoriesMigration.js";

/** The schema version reached after the complete registered migration plan. */
export const CURRENT_SCHEMA_VERSION = 31;

export interface Migration {
  version: number;
  name: string;
  up: (db: Database.Database, databaseRole?: string) => void;
}

/**
 * Rollout admission contract. Every registered migration must declare its
 * worst temporary allocation class here. `copy` means one complete current
 * database image: it safely covers SQLite table rebuild/copy migrations, not
 * only their final schema delta. Missing metadata is a release defect and is
 * rejected before service containment.
 */
const MIGRATION_GROWTH: Readonly<Record<number, "none" | "copy">> = {
  1: "copy", 2: "copy", 3: "copy", 4: "copy", 5: "copy", 6: "none",
  7: "copy", 8: "copy", 9: "copy", 10: "copy", 11: "copy", 12: "copy",
  13: "copy", 14: "copy", 15: "copy", 16: "copy", 17: "copy", 18: "copy",
  19: "none", 20: "copy", 21: "none", 22: "none", 23: "none", 24: "none", 25: "none", 26: "none", 27: "copy", 28: "none", 29: "copy", 30: "none", 31: "copy",
};

export function migrationGrowthClass(currentVersion: number): "none" | "copy" {
  if (!Number.isSafeInteger(currentVersion) || currentVersion < 0 || currentVersion > CURRENT_SCHEMA_VERSION) {
    throw new Error("invalid migration growth input");
  }
  for (let version = currentVersion + 1; version <= CURRENT_SCHEMA_VERSION; version += 1) {
    const growth = MIGRATION_GROWTH[version];
    if (!growth) throw new Error(`migration ${version} has no disk-growth contract`);
    if (growth === "copy") return "copy";
  }
  return "none";
}

export class UnsupportedSchemaVersionError extends Error {
  constructor(version: number) {
    super(`unsupported database schema version ${version}`);
    this.name = "UnsupportedSchemaVersionError";
  }
}

/**
 * Thrown by openProductionDb() (Phase 4C.2, issue #135) when a database is at
 * a valid, migratable version below CURRENT_SCHEMA_VERSION. Distinct from
 * UnsupportedSchemaVersionError (future/negative/non-integer) so operators
 * and logs can tell "you're behind, run the guarded rollout helper" from
 * "you're ahead or corrupt" at a glance.
 */
export class MigrationRequiredError extends Error {
  constructor(version: number) {
    super(
      `database schema version ${version} requires migration to ${CURRENT_SCHEMA_VERSION} via the guarded rollout helper`,
    );
    this.name = "MigrationRequiredError";
  }
}

export interface ForeignKeyViolation {
  table: string;
  rowid: number | bigint | null;
  parent: string;
  fkid: number;
}

export class MigrationForeignKeyViolationError extends Error {
  constructor(public readonly violations: readonly ForeignKeyViolation[]) {
    super(`migration left ${violations.length} foreign key violation(s): ${JSON.stringify(violations)}`);
    this.name = "MigrationForeignKeyViolationError";
  }
}

/**
 * Applies migrations transactionally up to an explicit target version. The
 * registered plan must end exactly at targetVersion, and no migration above
 * targetVersion is ever executed. Exported so tests can exercise an
 * intermediate target (e.g. a two-step failure partway through a plan)
 * without weakening the production entry point below.
 */
export function applyMigrationsUpTo(
  db: Database.Database,
  migrations: readonly Migration[],
  targetVersion: number,
  databaseRole = "shared",
): void {
  const current = Number(db.pragma("user_version", { simple: true }));
  if (!Number.isInteger(current) || current < 0 || current > targetVersion) {
    throw new UnsupportedSchemaVersionError(current);
  }
  const ordered = [...migrations].sort((left, right) => left.version - right.version);
  const expected = ordered.map((migration) => migration.version);
  if (expected.some((version, index) => version !== index + 1)) {
    throw new Error("database migrations must be sequentially numbered from 1");
  }
  const highestRegistered = ordered.length > 0 ? ordered[ordered.length - 1].version : 0;
  if (highestRegistered !== targetVersion) {
    throw new Error(`database migrations must end exactly at target schema version ${targetVersion}`);
  }
  if (current === targetVersion) return;

  // PRAGMA foreign_keys is a documented no-op inside a transaction, so it
  // must be toggled here, before db.transaction() opens its BEGIN, for
  // migrations that rename/recreate tables (e.g. to widen a CHECK
  // constraint) to actually run with enforcement suspended. Restored
  // unconditionally afterward, success or failure.
  const foreignKeysWereEnabled = Number(db.pragma("foreign_keys", { simple: true })) === 1;
  if (foreignKeysWereEnabled) db.pragma("foreign_keys = OFF");
  try {
    const migrate = db.transaction(() => {
      for (const migration of ordered) {
        if (migration.version <= current || migration.version > targetVersion) continue;
        migration.up(db, databaseRole);
        db.pragma(`user_version = ${migration.version}`);
      }
      // foreign_key_check runs a full on-demand scan regardless of the
      // foreign_keys enforcement setting, and works inside a transaction
      // (unlike the foreign_keys pragma itself). Restoring foreign_keys = ON
      // afterward does not retroactively detect violations left by a rename
      // /recreate repair, so verify explicitly before this transaction can
      // commit and stamp user_version.
      const violations = db.pragma("foreign_key_check") as ForeignKeyViolation[];
      if (violations.length > 0) throw new MigrationForeignKeyViolationError(violations);
    });
    migrate();
  } finally {
    if (foreignKeysWereEnabled) db.pragma("foreign_keys = ON");
  }
}

/**
 * Production entry point: applies the default migration set, always ending
 * exactly at CURRENT_SCHEMA_VERSION. Never accepts an override target, so a
 * migration plan that overshoots or undershoots the declared version fails
 * closed rather than silently advancing past it.
 */
export function applyMigrations(
  db: Database.Database,
  migrations: readonly Migration[] = DEFAULT_MIGRATIONS,
  databaseRole = "shared",
): void {
  applyMigrationsUpTo(db, migrations, CURRENT_SCHEMA_VERSION, databaseRole);
}

/** Returns the tables created by the registered migration plan for a role. */
export function schemaTablesForRole(databaseRole = "shared"): readonly string[] {
  const db = new Database(":memory:");
  try {
    applyMigrations(db, undefined, databaseRole);
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
  } finally {
    db.close();
  }
}

/**
 * Version 1 owns the legacy-compatible DDL and historical repair path.
 * Version 2 removes the empty legacy prompt-override table.
 * Version 3 adds dormant, versioned role-assignment persistence.
 * Version 4 adds schema-owned reconciliation evidence for Issue #193.
 * Version 5 adds memory resolution (Issue #304) and repairs the
 * project_memories_fts triggers' invalid delete-command syntax.
 * Version 6 is retained as a historical no-op after removal of the retired health report read model.
 * Version 7 is retained for schema continuity; version 8 immediately widens its receipt source for active autonomous/generic Run ingress use.
 * Version 8 widens the receipt source for autonomous wakes and adds durable
 * autonomous goal state (Issue #392).
 * Version 9 removes the obsolete Engineering Worker persistence model.
 * Version 10 adds Grok Build session identity and failure columns.
 * Version 11 adds Cursor session identity and failure columns.
 * Version 12 adds canonical conversation provenance for authorized cross-conversation search.
 * Version 13 stores queued transport identities as lossless text.
 * Version 14 restores transport-native queued coordinate types without a
 * JavaScript numeric round-trip for databases already upgraded to v13.
 * Version 15 persists the scheduled-occurrence identity on queued work so
 * authoritative occurrence -> Run correlation survives queueing and restart.
 * Version 16 persists Bridge conversation identity -> provider ACP session ids.
 * Version 17 persists outward ACP session identity separately from Bridge conversation identity.
 * Version 18 scopes conversation state and ACP bindings by surface identity.
 * Version 19 migrates the two settings-table key families version 18 missed
 * (antigravity narration preference, pending provider handoff markers) onto
 * their surface-scoped keys; this runs as its own step rather than
 * extending version 18's body because a database already at v18 never
 * re-executes an earlier version's migration function.
 * Version 20 widens event_receipts for the standalone Slack surface (#943):
 * source 'slack' and the dispatching/ambiguous receipt states.
 * Version 23 records an explicit provider objective disposition on its owning Run (#1050).
 * Version 24 retains execution records fenced during recovery-copy isolation.
 * Version 25 adds Workstream title/archive metadata to outward ACP sessions (#1101).
 * Version 26 separates outward ACP workspace scope and per-conversation execution cwd (#1179).
 * Version 27 extends the existing event receipt source constraint to Telegram polling (#1221).
 * Version 28 correlates accepted queue rows and the existing lane acquisition to admitted Runs (#1169).
 * Version 29 permits collaboration operations in the existing event_receipts table (#1350).
 * Version 31 indexes bridge_events by Run and sequence for ordered event reads.
 * Each step is transactional and user_version remains authoritative.
 */
const DEFAULT_MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "legacy-compatible-baseline", up: applyLegacyCompatibleBaseline },
  { version: 2, name: "drop-empty-legacy-prompt-overrides", up: dropLegacyPromptOverrides },
  { version: 3, name: "add-dormant-role-assignments", up: applyRoleAssignmentsMigration },
  { version: 4, name: "add-reconciliation-audit", up: applyReconciliationAuditMigration },
  { version: 5, name: "add-memory-resolution", up: applyMemoryResolutionMigration },
  { version: 6, name: "retired-health-report-read-model", up: () => {} },
  { version: 7, name: "add-health-event-receipts", up: applyEventReceiptsMigration },
  { version: 8, name: "add-autonomous-goals", up: applyAutonomousGoalsMigration },
  { version: 9, name: "drop-legacy-worker-tables", up: dropLegacyWorkerTablesMigration },
  { version: 10, name: "add-grok-session-columns", up: applyGrokSessionColumnsMigration },
  { version: 11, name: "add-cursor-session-columns", up: applyCursorSessionColumnsMigration },
  { version: 12, name: "add-conversation-search-scope", up: applyConversationScopeMigration },
  { version: 13, name: "preserve-pending-message-identities", up: applyPendingMessageIdentityMigration },
  { version: 14, name: "restore-pending-message-native-types", up: applyPendingMessageIdentityRepairMigration },
  { version: 15, name: "persist-scheduled-occurrence-correlation", up: applyScheduledOccurrenceCorrelationMigration },
  { version: 16, name: "persist-acp-session-bindings", up: applyAcpSessionBindingsMigration },
  { version: 17, name: "persist-outward-acp-sessions", up: applyOutwardAcpSessionsMigration },
  { version: 18, name: "scope-conversation-state-by-surface", up: applyConversationIdentityMigration },
  { version: 19, name: "scope-legacy-settings-by-surface", up: applyLegacySettingsSurfaceMigration },
  { version: 20, name: "add-slack-event-receipts", up: applySlackReceiptsMigration },
  { version: 21, name: "add-execution-capacity-claims", up: applyExecutionCapacityMigration },
  { version: 22, name: "add-execution-capacity-notification", up: applyExecutionCapacityNotificationMigration },
  { version: 23, name: "add-run-outcomes", up: applyRunOutcomeMigration },
  { version: 24, name: "retain-recovery-copy-execution-evidence", up: applyRecoveryCopyIsolationMigration },
  { version: 25, name: "add-outward-workstream-metadata", up: applyOutwardWorkstreamsMigration },
  { version: 26, name: "add-conversation-execution-directories", up: applyConversationDirectoriesMigration },
  { version: 27, name: "add-telegram-poll-receipts", up: applyTelegramReceiptsMigration },
  { version: 28, name: "correlate-pending-messages-to-runs", up: applyPendingMessageRunCorrelationMigration },
  { version: 29, name: "add-workstream-collaboration-receipts", up: applyWorkstreamCollaborationReceiptsMigration },
  { version: 30, name: "add-workstream-change-log", up: (db, role) => {
    if (role !== "interactive") return;
    db.exec(`
      CREATE TABLE workstream_change_events (
        workspace TEXT NOT NULL, seq INTEGER NOT NULL,
        workstream_id TEXT NOT NULL, event_id TEXT NOT NULL,
        name TEXT NOT NULL, at_ms INTEGER NOT NULL, data_json TEXT NOT NULL,
        PRIMARY KEY (workspace, seq)
      ) WITHOUT ROWID;
      CREATE INDEX workstream_change_expiry ON workstream_change_events(at_ms);
      INSERT INTO settings (key, value) VALUES ('workstream-event-epoch', lower(hex(randomblob(16))));
    `);
  } },
  { version: 31, name: "index-bridge-events-run-sequence", up: (db) => {
    db.exec("CREATE INDEX IF NOT EXISTS bridge_events_run_seq ON bridge_events(run_id, seq)");
  } },
];
