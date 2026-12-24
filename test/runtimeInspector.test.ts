import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.js";
import { markProviderRuntimeAuthDegraded } from "../src/providers/runtimeAvailability.js";
import { claimScheduledRoutineOccurrence, createScheduledRoutine } from "../src/scheduledRoutines.js";
import { encodeScheduledOccurrenceEvidence, linkScheduledOccurrenceRun, scheduledOccurrenceKey } from "../src/scheduledRunCorrelation.js";
import { createAutonomousGoal } from "../src/autonomousGoalRuntime.js";
import {
  MAX_INSPECTION_OUTPUT_CHARS,
  renderAgentBridgeInspection,
} from "../src/runtimeInspector.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "agent-bridge-inspect-"));
  const path = join(dir, "bridge.sqlite");
  const db = openDb(path, { serviceId: "test-service", runId: "run-active", lockLeaseMs: 90_000 });
  return { dir, path, db };
}

describe("runtime inspector", () => {
  it("reports a configured but absent optional SOUL as unconfigured", () => {
    const { dir, path, db } = fixture();
    const soulPath = join(dir, "prompt", "SOUL.md");
    const env = { DB_PATH: path, HOME: dir, AGENT_BRIDGE_SOUL_PATH: soulPath, AGENT_BRIDGE_SOUL_MODE: "full" };
    const inspect = () => renderAgentBridgeInspection(["capabilities", "--json"], env);
    const soul = (output: string) => JSON.parse(output).capabilities.find(({ id }: { id: string }) => id === "soul");
    try {
      expect(soul(inspect())).toMatchObject({ status: "unconfigured", reasonCode: "soul_not_configured" });
      expect(existsSync(soulPath)).toBe(false);

      mkdirSync(join(dir, "prompt"));
      writeFileSync(soulPath, "Private workspace prompt");
      const configured = inspect();
      expect(soul(configured)).toMatchObject({ status: "ready", reasonCode: null });
      expect(configured).not.toContain("Private workspace prompt");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("projects representative runtime state without exposing secret-bearing fields", () => {
    const { dir, path, db } = fixture();
    try {
      db.insertRun("run-active", { surfaceIdentity: "telegram:interactive", chatKey: "chat-1" }, "codex");
      db.insertRun("run-failed", { surfaceIdentity: "telegram:interactive", chatKey: "chat-1" }, "claude");
      db.updateRunFailed("run-failed", "github token ghp_supersecret must never escape");
      db.putAcpSessionBinding({
        surfaceIdentity: "telegram:interactive",
        conversationId: "chat-1",
        providerId: "codex",
        acpSessionId: "secret-session-id",
        runId: "run-active",
      });
      expect(db.acquireLock("telegram:interactive", "chat-1")).not.toBeNull();
      createScheduledRoutine(db, {
        id: "routine-1",
        name: "Daily status",
        instruction: "private routine instruction ghp_supersecret",
        kind: "companion",
        surfaceIdentity: "telegram:interactive",
        chatKey: "chat-1",
        ownerKey: "owner-1",
        timezone: "UTC",
        schedule: { type: "weekly", weekdays: [1], time: "09:00" },
        enabled: true,
        createdAt: new Date().toISOString(),
      });
      const routineOccurrence = new Date().toISOString();
      expect(claimScheduledRoutineOccurrence(db, "routine-1", routineOccurrence)).toBe(true);
      const occurrenceKey = scheduledOccurrenceKey("routine-1", routineOccurrence);
      expect(linkScheduledOccurrenceRun(db, occurrenceKey, "run-routine")).toBe(true);
      db.insertRun("run-routine", { surfaceIdentity: "telegram:interactive", chatKey: "chat-1" }, "codex");
      createAutonomousGoal(db, {
        goalId: "goal-1",
        prompt: "private objective ghp_supersecret",
        constraints: ["private constraint"],
        bot: "codex",
        maxCycles: 4,
      });

      const text = renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path,
        AGENT_BRIDGE_CHAT_KEY: "chat-1",
        AGENT_BRIDGE_SURFACE_IDENTITY: "telegram:interactive",
        AGENT_BRIDGE_OWNER_KEY: "owner-1",
        AGENT_BRIDGE_RUN_ID: "run-active",
        HOME: dir,
      });
      const view = JSON.parse(text);

      expect(view.schemaVersion).toBe(1);
      expect(view.runtime.database.status).toBe("ready");
      expect(view.execution.activeRuns).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: "run-active", provider: "codex", status: "running" }),
      ]));
      expect(view.execution.recentTerminal).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: "run-failed", provider: "claude", status: "failed" }),
      ]));
      expect(view.sessions.providers).toEqual(expect.arrayContaining([
        expect.objectContaining({ provider: "codex", exists: true }),
      ]));
      expect(view.scheduledRoutines).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: "routine-1",
          name: "Daily status",
          kind: "companion",
          recentOccurrence: expect.objectContaining({
            runId: "run-routine",
            runStatus: "running",
            provider: "codex",
            reasonCode: null,
          }),
        }),
      ]));
      expect(view.autonomy.goals).toEqual(expect.arrayContaining([
        expect.objectContaining({ goalId: "goal-1", provider: "codex", status: "active", maxCycles: 4 }),
      ]));
      expect(view.capabilities).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "scheduled-routines", status: "ready" }),
        expect.objectContaining({ id: "autonomous-work", status: "ready" }),
        expect.objectContaining({ id: "sensors", status: "ready" }),
      ]));
      expect(text.length).toBeLessThanOrEqual(MAX_INSPECTION_OUTPUT_CHARS);
      for (const secret of ["ghp_supersecret", "secret-session-id", "private routine instruction", "private objective"]) {
        expect(text).not.toContain(secret);
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("selects a newer scheduled occurrence over an older manual occurrence", () => {
    const { dir, path, db } = fixture();
    try {
      createScheduledRoutine(db, {
        id: "routine-occurrence-order", name: "Ordered", instruction: "bounded", kind: "companion",
        surfaceIdentity: "telegram:interactive", chatKey: "chat-order", ownerKey: "owner-1", timezone: "UTC",
        schedule: { type: "weekly", weekdays: [1], time: "09:00" }, enabled: true, createdAt: new Date().toISOString(),
      });
      const olderManual = "2026-10-12T10:39:09.588Z";
      const newerScheduled = "2026-10-17T04:00:00.000Z";
      db.raw.prepare("INSERT INTO settings(key,value) VALUES (?,?)").run(
        scheduledOccurrenceKey("routine-occurrence-order", olderManual, "manual"),
        encodeScheduledOccurrenceEvidence(olderManual, "missing-manual-run", "completed"),
      );
      expect(claimScheduledRoutineOccurrence(db, "routine-occurrence-order", newerScheduled)).toBe(true);

      const view = JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path, AGENT_BRIDGE_CHAT_KEY: "chat-order", AGENT_BRIDGE_SURFACE_IDENTITY: "telegram:interactive", AGENT_BRIDGE_OWNER_KEY: "owner-1", HOME: dir,
      }));
      expect(view.scheduledRoutines[0].recentOccurrence).toEqual(expect.objectContaining({
        intendedAt: newerScheduled, runId: null, reasonCode: "run_not_created",
      }));
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("selects a newer manual occurrence over older scheduled and malformed evidence", () => {
    const { dir, path, db } = fixture();
    try {
      createScheduledRoutine(db, {
        id: "routine-manual-latest", name: "Manual latest", instruction: "bounded", kind: "companion",
        surfaceIdentity: "telegram:interactive", chatKey: "chat-manual", ownerKey: "owner-1", timezone: "UTC",
        schedule: { type: "weekly", weekdays: [1], time: "09:00" }, enabled: true, createdAt: new Date().toISOString(),
      });
      const olderScheduled = "2026-10-17T04:00:00.000Z";
      const newerManual = "2026-10-17T05:00:00.000Z";
      expect(claimScheduledRoutineOccurrence(db, "routine-manual-latest", olderScheduled)).toBe(true);
      db.raw.prepare("INSERT INTO settings(key,value) VALUES (?,?)").run(
        scheduledOccurrenceKey("routine-manual-latest", newerManual, "manual"),
        encodeScheduledOccurrenceEvidence(newerManual, "missing-newer-run", "completed"),
      );
      // Lexically high malformed keys and evidence must never mask a valid timestamp.
      db.raw.prepare("INSERT INTO settings(key,value) VALUES (?,?)").run(
        "scheduled-routine-occurrence:v1:routine-manual-latest:manual:not-a-date", "not-json",
      );

      const view = JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path, AGENT_BRIDGE_CHAT_KEY: "chat-manual", AGENT_BRIDGE_SURFACE_IDENTITY: "telegram:interactive", AGENT_BRIDGE_OWNER_KEY: "owner-1", HOME: dir,
      }));
      expect(view.scheduledRoutines[0].recentOccurrence).toEqual(expect.objectContaining({
        intendedAt: newerManual, runId: null, reasonCode: "linked_run_unavailable",
      }));
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps valid legacy occurrence evidence observable when no correlated run exists", () => {
    const { dir, path, db } = fixture();
    try {
      createScheduledRoutine(db, {
        id: "routine-legacy-occurrence", name: "Legacy", instruction: "bounded", kind: "companion",
        surfaceIdentity: "telegram:interactive", chatKey: "chat-legacy", ownerKey: "owner-1", timezone: "UTC",
        schedule: { type: "weekly", weekdays: [1], time: "09:00" }, enabled: true, createdAt: new Date().toISOString(),
      });
      const intendedAt = "2026-10-17T06:00:00.000Z";
      db.raw.prepare("INSERT INTO settings(key,value) VALUES (?,?)").run(
        scheduledOccurrenceKey("routine-legacy-occurrence", intendedAt), intendedAt,
      );
      const view = JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path, AGENT_BRIDGE_CHAT_KEY: "chat-legacy", AGENT_BRIDGE_SURFACE_IDENTITY: "telegram:interactive", AGENT_BRIDGE_OWNER_KEY: "owner-1", HOME: dir,
      }));
      expect(view.scheduledRoutines[0].recentOccurrence).toEqual(expect.objectContaining({
        intendedAt, runId: null, reasonCode: "run_correlation_legacy_unavailable",
      }));
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("never infers a scheduled Run from nearby conversation timing", () => {
    const { dir, path, db } = fixture();
    try {
      createScheduledRoutine(db, {
        id: "routine-unlinked",
        name: "Unlinked routine",
        instruction: "bounded instruction",
        kind: "companion",
        surfaceIdentity: "telegram:interactive",
        chatKey: "chat-unlinked",
        ownerKey: "owner-1",
        timezone: "UTC",
        schedule: { type: "weekly", weekdays: [1], time: "09:00" },
        enabled: true,
        createdAt: new Date().toISOString(),
      });
      const intendedAt = new Date().toISOString();
      expect(claimScheduledRoutineOccurrence(db, "routine-unlinked", intendedAt)).toBe(true);
      db.insertRun("nearby-user-run", { surfaceIdentity: "telegram:interactive", chatKey: "chat-unlinked" }, "codex");

      const view = JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path,
        AGENT_BRIDGE_CHAT_KEY: "chat-unlinked",
        AGENT_BRIDGE_SURFACE_IDENTITY: "telegram:interactive",
        AGENT_BRIDGE_OWNER_KEY: "owner-1",
        HOME: dir,
      }));
      expect(view.scheduledRoutines[0].recentOccurrence).toEqual(expect.objectContaining({
        runId: null,
        reasonCode: "run_not_created",
      }));
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("projects the exact deployed commit from the active release manifest", () => {
    const { dir, path, db } = fixture();
    try {
      const deployed = "c405eb15d742bff21c00f8747d60719b2ed0416b";
      const staleHint = "1111111111111111111111111111111111111111";
      writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schema_version: 1, commit: deployed }));

      const env = {
        AGENT_BRIDGE_CONTEXT_DB: path,
        BRIDGE_PROJECT_DIR: dir,
        AGENT_BRIDGE_COMMIT: staleHint,
        HOME: dir,
      };
      const full = JSON.parse(renderAgentBridgeInspection(["--json"], env));
      const capabilities = JSON.parse(renderAgentBridgeInspection(["capabilities", "--json"], env));
      expect(full.runtime.commit).toBe(deployed);
      expect(capabilities.runtime.commit).toBe(deployed);

      writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schema_version: 1, commit: "not-a-sha" }));
      expect(JSON.parse(renderAgentBridgeInspection(["--json"], env)).runtime.commit).toBe(staleHint);

      expect(JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path,
        BRIDGE_PROJECT_DIR: dir,
        HOME: dir,
      })).runtime.commit).toBeNull();
      writeFileSync(join(dir, "VERSION"), `${deployed}\n`);
      expect(JSON.parse(renderAgentBridgeInspection(["capabilities", "--json"], env)).runtime.commit).toBe(staleHint);

      // The guest's installed release stamp lives beside the inspector source.
      const stamp = join(import.meta.dirname, "..", "VERSION");
      writeFileSync(stamp, `${deployed}\n`, { flag: "wx" });
      try {
        expect(JSON.parse(renderAgentBridgeInspection(["capabilities", "--json"], env)).runtime.commit).toBe(deployed);
      } finally {
        rmSync(stamp);
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds installed helpers and package identity when the workspace root is not the install (#1367)", () => {
    const { dir, path, db } = fixture();
    try {
      // A guest keeps its workspace root (no bin/, no manifest, no package.json) apart from the installed runtime.
      const env = { AGENT_BRIDGE_CONTEXT_DB: path, BRIDGE_PROJECT_DIR: dir, HOME: dir };
      const view = JSON.parse(renderAgentBridgeInspection(["capabilities", "--json"], env));
      const byId = Object.fromEntries(view.capabilities.map((c: any) => [c.id, c]));
      expect(byId["sensors"]).toMatchObject({ status: "ready", reasonCode: null });
      expect(byId["scheduled-routines"].reasonCode).not.toBe("routine_command_unavailable");
      expect(byId["sensors"].interface).not.toContain(dir);
      expect(view.runtime.packageVersion).toEqual(expect.stringMatching(/^\d/));
      // A repository in the workspace with its own package.json must not be mistaken for the install.
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "0.0.7" }));
      expect(JSON.parse(renderAgentBridgeInspection(["capabilities", "--json"], env)).runtime.packageVersion).not.toBe("0.0.7");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports per-Run collaboration, outcome and scratchpad helpers as granted, not granted, or not installed (#1367)", () => {
    const { dir, path, db } = fixture();
    try {
      const helper = join(dir, "granted-helper");
      writeFileSync(helper, "#!/bin/sh\n", { mode: 0o755 });
      const view = (extra: Record<string, string>) => Object.fromEntries(JSON.parse(renderAgentBridgeInspection(["capabilities", "--json"],
        { AGENT_BRIDGE_CONTEXT_DB: path, BRIDGE_PROJECT_DIR: dir, HOME: dir, ...extra })).capabilities.map((c: any) => [c.id, c])) as Record<string, any>;
      // Installed but not advertised to this Run: unauthorised, not missing.
      expect(view({})["workstream-collaboration"]).toMatchObject({ status: "unavailable", reasonCode: "not_granted_for_run" });
      expect(view({ AGENT_BRIDGE_WORKSTREAM_COMMAND: helper, AGENT_BRIDGE_OUTCOME_COMMAND: helper, AGENT_BRIDGE_SCRATCH_COMMAND: helper }))
        .toMatchObject({ "workstream-collaboration": { status: "ready" }, "run-outcome": { status: "ready" }, "scratchpad": { status: "ready" } });
      expect(view({ AGENT_BRIDGE_WORKSTREAM_COMMAND: join(dir, "missing") })["workstream-collaboration"]).toMatchObject({ status: "unavailable", reasonCode: "helper_not_executable" });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports a capability-only bounded JSON projection", () => {
    const { dir, path, db } = fixture();
    try {
      const view = JSON.parse(renderAgentBridgeInspection(["capabilities", "--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path,
        HOME: dir,
      }));
      expect(view).toEqual(expect.objectContaining({ schemaVersion: 1, capabilities: expect.any(Array) }));
      expect(view.execution).toBeUndefined();
      expect(JSON.stringify(view).length).toBeLessThanOrEqual(MAX_INSPECTION_OUTPUT_CHARS);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("projects Codex ACP session bindings", () => {
    const { dir, path, db } = fixture();
    try {
      db.insertRun("run-active", { surfaceIdentity: "telegram:interactive", chatKey: "chat-acp" }, "codex");
      db.putAcpSessionBinding({
        surfaceIdentity: "telegram:interactive",
        conversationId: "chat-acp",
        providerId: "codex",
        acpSessionId: "acp-session-secret",
        runId: "run-active",
      });
      const view = JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path,
        AGENT_BRIDGE_CHAT_KEY: "chat-acp",
        AGENT_BRIDGE_SURFACE_IDENTITY: "telegram:interactive",
        AGENT_BRIDGE_RUN_ID: "run-active",
        HOME: dir,
      }));
      const codex = view.sessions.providers.find((p: { provider: string }) => p.provider === "codex");
      expect(codex).toEqual(expect.objectContaining({
        provider: "codex",
        runtime: "acp",
        exists: true,
        source: "acp_session_bindings",
      }));
      expect(codex.createdAt).toEqual(expect.any(String));
      expect(JSON.stringify(view)).not.toContain("acp-session-secret");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not invent an ACP session when no binding exists", () => {
    const { dir, path, db } = fixture();
    try {
      db.insertRun("run-active", { surfaceIdentity: "telegram:interactive", chatKey: "chat-empty" }, "codex");
      const view = JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path,
        AGENT_BRIDGE_CHAT_KEY: "chat-empty",
        AGENT_BRIDGE_SURFACE_IDENTITY: "telegram:interactive",
        AGENT_BRIDGE_RUN_ID: "run-active",
        HOME: dir,
      }));
      expect(view.sessions.providers.find((p: { provider: string }) => p.provider === "codex")).toEqual(
        expect.objectContaining({
          runtime: "acp",
          exists: false,
          source: "acp_session_bindings",
        }),
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not present a stale ACP binding as the active session", () => {
    const { dir, path, db } = fixture();
    try {
      db.insertRun("run-active", { surfaceIdentity: "telegram:interactive", chatKey: "chat-stale" }, "codex");
      db.putAcpSessionBinding({
        surfaceIdentity: "telegram:interactive",
        conversationId: "chat-stale",
        providerId: "codex",
        acpSessionId: "stale-acp-session",
        runId: "run-active",
      });
      db.raw.prepare(
        `UPDATE acp_session_bindings SET updated_at = datetime('now', '-8 days') WHERE conversation_id = ?`,
      ).run("chat-stale");
      const view = JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path,
        AGENT_BRIDGE_CHAT_KEY: "chat-stale",
        AGENT_BRIDGE_SURFACE_IDENTITY: "telegram:interactive",
        AGENT_BRIDGE_RUN_ID: "run-active",
        HOME: dir,
      }));
      expect(view.sessions.providers.find((p: { provider: string }) => p.provider === "codex")).toEqual(
        expect.objectContaining({
          runtime: "acp",
          exists: false,
          source: "acp_session_bindings",
          reasonCode: "stale_binding",
        }),
      );
      expect(JSON.stringify(view)).not.toContain("stale-acp-session");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves a bare ACP adapter command through PATH", () => {
    const { dir, path, db } = fixture();
    try {
      db.insertRun("run-active", { surfaceIdentity: "telegram:interactive", chatKey: "chat-acp" }, "codex");
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "path-codex-acp"), "#!/bin/sh\n", { mode: 0o755 });
      const view = JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path,
        AGENT_BRIDGE_CHAT_KEY: "chat-acp",
        AGENT_BRIDGE_SURFACE_IDENTITY: "telegram:interactive",
        AGENT_BRIDGE_RUN_ID: "run-active",
        CODEX_ACP_COMMAND: "path-codex-acp",
        PATH: bin,
        HOME: dir,
      }));
      const codex = view.providers.find((p: { id: string }) => p.id === "codex");
      expect(codex.availabilityReasonCode).not.toBe("acp_adapter_missing");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not claim Codex is available from a Run when the ACP adapter is missing", () => {
    const { dir, path, db } = fixture();
    try {
      db.insertRun("run-active", { surfaceIdentity: "telegram:interactive", chatKey: "chat-acp" }, "codex");
      const adapter = join(dir, "missing-codex-acp");
      const view = JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path,
        AGENT_BRIDGE_CHAT_KEY: "chat-acp",
        AGENT_BRIDGE_SURFACE_IDENTITY: "telegram:interactive",
        AGENT_BRIDGE_RUN_ID: "run-active",
        CODEX_ACP_COMMAND: adapter,
        HOME: dir,
      }));
      const codex = view.providers.find((p: { id: string }) => p.id === "codex");
      expect(codex.selected).toBe(true);
      expect(codex.availability).toBe("unavailable");
      expect(codex.availabilityReasonCode).toBe("acp_adapter_missing");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("projects qualification evidence runtime when present", () => {
    const { dir, path, db } = fixture();
    try {
      writeFileSync(join(dir, "qualification.json"), JSON.stringify({
        schemaVersion: 1,
        contractVersion: 5,
        updatedAt: "2026-09-08T00:00:00.000Z",
        providers: {
          codex: {
            provider: "codex",
            providerVersion: "1.10.0",
            previousVersion: null,
            bridgeCommit: "a".repeat(40),
            contractVersion: 5,
            qualifiedAt: "2026-09-08T00:00:00.000Z",
            environment: "test",
            overall: "pass",
            checks: [],
            executionRuntime: "acp",
          },
        },
      }));
      const view = JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path,
        AGENT_BRIDGE_PROVIDER_QUALIFICATION_PATH: join(dir, "qualification.json"),
        HOME: dir,
      }));
      expect(view.providers.find((p: { id: string }) => p.id === "codex").qualification).toEqual(
        expect.objectContaining({
          lastResult: "pass",
          providerVersion: "1.10.0",
          executionRuntime: "acp",
        }),
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a failed qualification visible without making an otherwise runnable provider unavailable", () => {
    const { dir, path, db } = fixture();
    try {
      writeFileSync(join(dir, "qualification.json"), JSON.stringify({
        schemaVersion: 1,
        contractVersion: 6,
        updatedAt: "2026-10-01T00:00:00.000Z",
        providers: {
          claude: {
            provider: "claude",
            providerVersion: "0.81.2",
            previousVersion: null,
            bridgeCommit: "a".repeat(40),
            contractVersion: 6,
            qualifiedAt: "2026-10-01T00:00:00.000Z",
            environment: "test",
            overall: "fail",
            checks: [{ name: "repository_grounding", status: "fail" }],
            executionRuntime: "acp:claude-acp@0.81.2:test",
          },
        },
      }));
      const view = JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path,
        AGENT_BRIDGE_PROVIDER_QUALIFICATION_PATH: join(dir, "qualification.json"),
        HOME: dir,
      }));
      const claude = view.providers.find((p: { id: string }) => p.id === "claude");

      expect(claude.availability).not.toBe("unavailable");
      expect(claude.qualification.lastResult).toBe("fail");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("projects Claude availability based on credential freshness against degradation marker", () => {
    const { dir, path, db } = fixture();
    const credDir = join(dir, ".claude");
    const credentials = join(credDir, ".credentials.json");
    const lockDir = join(dir, ".agent-bridge", "locks");
    const lockFile = join(lockDir, "claude-credentials.lock");
    try {
      mkdirSync(credDir, { recursive: true });
      mkdirSync(lockDir, { recursive: true });

      // Stale credentials written first
      writeFileSync(credentials, "{\"token\":\"stale\"}\n");
      const pastSeconds = (Date.now() - 10_000) / 1000;
      utimesSync(credentials, pastSeconds, pastSeconds);

      // A pre-evidence marker written after credentials cannot establish an auth failure.
      writeFileSync(lockFile, JSON.stringify({
        schemaVersion: 1,
        state: "runtime-auth-degraded",
        provider: "claude",
        markedAt: new Date().toISOString(),
      }) + "\n");

      const legacyView = JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path, HOME: dir,
      }));
      expect(legacyView.providers.find((p: { id: string }) => p.id === "claude").availabilityReasonCode)
        .not.toBe("runtime_auth_degraded");

      // Use the real writer for the confirmed failure; stale credentials must still gate OAuth.
      markProviderRuntimeAuthDegraded("claude", dir, "oauth_refresh_failed");
      const degradedView = JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path,
        HOME: dir,
      }));
      const claudeDegraded = degradedView.providers.find((p: { id: string }) => p.id === "claude");
      expect(claudeDegraded.availability).toBe("unavailable");
      expect(claudeDegraded.availabilityReasonCode).toBe("runtime_auth_degraded");

      // Refreshed credentials written after marker
      const futureSeconds = (Date.now() + 10_000) / 1000;
      writeFileSync(credentials, "{\"token\":\"refreshed\"}\n");
      utimesSync(credentials, futureSeconds, futureSeconds);

      const recoveredView = JSON.parse(renderAgentBridgeInspection(["--json"], {
        AGENT_BRIDGE_CONTEXT_DB: path,
        HOME: dir,
      }));
      const claudeRecovered = recoveredView.providers.find((p: { id: string }) => p.id === "claude");
      expect(claudeRecovered.availabilityReasonCode).not.toBe("runtime_auth_degraded");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
