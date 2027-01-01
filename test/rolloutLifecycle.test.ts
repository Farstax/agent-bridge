import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBundledRolloutDb } from "./support/rolloutDbBundled.js";
import { openDb, type BridgeDb } from "../src/db.js";
import { claimMatchesRun, classifyLifecycleState, correlateLegacyProcess } from "../src/rolloutLifecycle.js";

const NOW = Date.parse("2026-07-29T12:00:00.000Z");

function run(run_id: string, status = "running") {
  return { run_id, chat_id: "chat-1", bot: "codex", status, started_at: "2026-07-29T11:00:00.000Z" };
}

function lock(run_id: string, acquisition_id: string, lease_expires_at = "2026-07-29T12:30:00.000Z") {
  return {
    surface: "telegram:interactive",
    chat_key: "chat-1",
    service_id: "telegram:interactive",
    run_id,
    acquisition_id,
    acquired_at: "2026-07-29T11:00:00.000Z",
    lease_expires_at,
  };
}

describe("rollout lifecycle classification", () => {
  it("accepts the legacy run marker only with exact lock, service, and cgroup correlation", () => {
    expect(correlateLegacyProcess({
      processRunId: "bot-run", runId: "bot-run", lock: lock("bot-run", "acq-1"),
      expectedServiceId: "telegram:interactive", processInServiceCgroup: true,
    })).toMatchObject({ state: "live", acquisition_id: "acq-1" });
    expect(correlateLegacyProcess({
      processRunId: "bot-run", runId: "bot-run", lock: lock("bot-run", "acq-1"),
      expectedServiceId: "telegram:interactive", processInServiceCgroup: false,
    }).state).toBe("ambiguous");
  });

  it("matches claims only by exact run, acquisition, or owned lane", () => {
    const owned = [lock("run-1", "acq-1")];
    expect(claimMatchesRun("run-1", owned, { state: "claimed", run_id: "run-1" })).toBe(true);
    expect(claimMatchesRun("run-1", owned, { state: "claimed", acquisition_id: "acq-1" })).toBe(true);
    expect(claimMatchesRun("run-1", owned, { state: "claimed", run_id: "other-run", acquisition_id: "other-acq", surface: "other", chat_key: "other" })).toBe(false);
    expect(claimMatchesRun("run-1", owned, { state: "pending", acquisition_id: null })).toBe(false);
  });
  it("classifies the interactive deployment-originating run as live-correlated", () => {
    expect(classifyLifecycleState({
      nowMs: NOW,
      run: run("bot-run"),
      locks: [lock("bot-run", "acq-1")],
      claims: [],
      process: { state: "live", run_id: "bot-run", service_id: "telegram:interactive", acquisition_id: "acq-1" },
    })).toBe("live-correlated");
  });

  it("allows three interactive running rows when only the bot-owned row has a live lock", () => {
    const rows = [run("interactive-1"), run("interactive-2"), run("bot-run")];
    expect(classifyLifecycleState({
      nowMs: NOW,
      run: rows[0],
      locks: [],
      claims: [],
      process: { state: "absent", run_id: rows[0].run_id },
    })).toBe("stale-unowned");
    expect(classifyLifecycleState({
      nowMs: NOW,
      run: rows[1],
      locks: [],
      claims: [],
      process: { state: "absent", run_id: rows[1].run_id },
    })).toBe("stale-unowned");
    expect(classifyLifecycleState({
      nowMs: NOW,
      run: rows[2],
      locks: [lock("bot-run", "acq-1")],
      claims: [],
      process: { state: "live", run_id: "bot-run", service_id: "telegram:interactive", acquisition_id: "acq-1" },
    })).toBe("live-correlated");
  });

  it("classifies six health stale runs and the worker stale run as stale-unowned", () => {
    for (const runId of [...Array.from({ length: 6 }, (_, index) => `health-${index + 1}`), "cc65d327-5c0c-4166-906e-be09877d1220"]) {
      expect(classifyLifecycleState({
        nowMs: NOW,
        run: run(runId),
        locks: [],
        claims: [],
        process: { state: "absent", run_id: runId },
      })).toBe("stale-unowned");
    }
  });

  it.each([
    ["missing process identity", { state: "ambiguous", run_id: "run-1" }],
    ["mismatched process run", { state: "live", run_id: "other-run", service_id: "telegram:interactive", acquisition_id: "acq-1" }],
    ["mismatched acquisition", { state: "live", run_id: "run-1", service_id: "telegram:interactive", acquisition_id: "other-acq" }],
    ["live process without a lock", { state: "live", run_id: "run-1", service_id: "telegram:interactive", acquisition_id: "acq-1" }],
  ])("fails closed for %s", (_label, process) => {
    expect(classifyLifecycleState({
      nowMs: NOW,
      run: run("run-1"),
      locks: _label === "live process without a lock" ? [] : [lock("run-1", "acq-1")],
      claims: [],
      process,
    })).toBe("ambiguous");
  });

  it("fails closed for an unknown lock and any claimed ownership", () => {
    expect(classifyLifecycleState({
      nowMs: NOW,
      run: run("run-1"),
      locks: [lock("other-run", "acq-1")],
      claims: [],
      process: { state: "absent", run_id: "run-1" },
    })).toBe("ambiguous");
    expect(classifyLifecycleState({
      nowMs: NOW,
      run: run("run-1"),
      locks: [],
      claims: [{ run_id: "run-1", acquisition_id: "acq-1" }],
      process: { state: "absent", run_id: "run-1" },
    })).toBe("ambiguous");
  });
});

describe("controlled rollout lifecycle reconciliation", () => {
  let db: BridgeDb;

  function open(): BridgeDb {
    db = openDb(":memory:");
    return db;
  }

  afterEach(() => db?.close());

  it("fails contained runs, releases locks, and requeues claimed messages without losing attachments", () => {
    const bridge = open();
    bridge.insertRun("contained-run", { surfaceIdentity: "telegram:interactive", chatKey: "chat-1" }, "codex");
    bridge.raw.prepare("UPDATE bridge_runs SET started_at = ? WHERE run_id = ?")
      .run("2026-07-29T11:00:00.000Z", "contained-run");
    const lane = bridge.acquireLock("telegram:interactive", "chat-1");
    expect(lane).not.toBeNull();
    bridge.raw.prepare("UPDATE execution_locks SET run_id = ?").run("contained-run");
    bridge.enqueueMsg("telegram:interactive", "chat-1", {
      prompt: "preserve this message",
      chatId: 1,
      chatType: "private",
      attachments: ["photo:file-id"],
    });
    bridge.raw.prepare("UPDATE pending_messages SET state = 'claimed', claim_run_id = ?, claim_acquisition_id = ?")
      .run("contained-run", lane!.acquisitionId);

    const beforeRuns = bridge.raw.prepare("SELECT * FROM bridge_runs").all();
    const beforeEvents = bridge.raw.prepare("SELECT * FROM bridge_events").all();
    expect(bridge.reconcileControlledRollout({
      nowMs: NOW,
      reason: "interrupted_by_controlled_rollout",
    })).toMatchObject({ reconciledRunIds: ["contained-run"], releasedLockCount: 1 });

    expect(bridge.getRun("contained-run")).toMatchObject({ status: "failed", error: "interrupted_by_controlled_rollout" });
    expect(bridge.raw.prepare("SELECT * FROM execution_locks").all()).toEqual([]);
    expect(bridge.raw.prepare("SELECT prompt, attachments_json, state, claim_run_id, claim_acquisition_id, claimed_at FROM pending_messages").all()).toEqual([{
      prompt: "preserve this message",
      attachments_json: '["photo:file-id"]',
      state: "queued",
      claim_run_id: null,
      claim_acquisition_id: null,
      claimed_at: null,
    }]);
    expect(bridge.raw.prepare("SELECT kind, status, reason FROM reconciliation_audit").all()).toEqual([
      { kind: "run", status: "completed", reason: "interrupted_by_controlled_rollout" },
      { kind: "lock", status: "completed", reason: "interrupted_by_controlled_rollout" },
      { kind: "claim", status: "completed", reason: "interrupted_by_controlled_rollout" },
    ]);
    expect(bridge.raw.prepare("SELECT type FROM bridge_events ORDER BY seq").all()).toEqual([
      { type: "reconciliation.started" },
      { type: "run.reconciled" },
      { type: "reconciliation.completed" },
    ]);
    expect(bridge.raw.prepare("SELECT run_id, chat_id, bot FROM bridge_runs").all()).toEqual(
      beforeRuns.map((row: any) => ({ run_id: row.run_id, chat_id: row.chat_id, bot: row.bot })),
    );
    expect(bridge.raw.prepare("SELECT id, run_id, seq, type FROM bridge_events").all().length)
      .toBe(beforeEvents.length + 3);
  });

  it.each(["live", "changing"] as const)("refuses the entire mixed cohort when containment is %s", (mode) => {
    const bridge = open();
    bridge.insertRun("absent-run", { surfaceIdentity: "telegram:interactive", chatKey: "chat-2" }, "codex");
    bridge.insertRun("live-run", { surfaceIdentity: "telegram:interactive", chatKey: "chat-1" }, "codex");
    const lane = bridge.acquireLock("telegram:interactive", "chat-1")!;
    bridge.raw.prepare("UPDATE execution_locks SET run_id = ?").run("live-run");
    bridge.enqueueMsg("telegram:interactive", "chat-1", { prompt: "preserve", chatId: 1, chatType: "private" });
    bridge.raw.prepare("UPDATE pending_messages SET state = 'claimed', claim_run_id = ?, claim_acquisition_id = ?")
      .run("live-run", lane.acquisitionId);
    let observations = 0;
    const reason = "interrupted_by_controlled_rollout";
    expect(() => bridge.reconcileControlledRollout({
      reason, isProcessAlive: (id) => id === "live-run" && (mode === "live" || ++observations > 1),
    })).toThrow(/containment/);
    expect(bridge.getRun("absent-run").status).toBe("running");
    expect(bridge.getRun("live-run").status).toBe("running");
    expect(bridge.raw.prepare("SELECT count(*) AS count FROM reconciliation_audit").get()).toEqual({ count: 0 });
    expect(bridge.raw.prepare("SELECT run_id FROM execution_locks").all()).toEqual([{ run_id: "live-run" }]);
    expect(bridge.raw.prepare("SELECT state, claim_run_id FROM pending_messages").all()).toEqual([{ state: "claimed", claim_run_id: "live-run" }]);
    expect(bridge.reconcileControlledRollout({ reason, isProcessAlive: () => false }).reconciledRunIds.sort()).toEqual(["absent-run", "live-run"]);
    expect(bridge.raw.prepare("SELECT subject_id FROM reconciliation_audit WHERE kind = 'run' AND status = 'completed' ORDER BY subject_id").all())
      .toEqual([{subject_id: "absent-run"}, {subject_id: "live-run"}]);
  });

  it.each(["admitted lock", "claimed message", "legacy lock"] as const)("preserves a live terminal Run referenced by a %s", (kind) => {
    const bridge = open();
    const runId = "terminal-but-live";
    bridge.insertRun(runId, { surfaceIdentity: "telegram:interactive", chatKey: "chat-1" }, "codex");
    bridge.raw.prepare("UPDATE bridge_runs SET status = 'done' WHERE run_id = ?").run(runId);
    const lane = bridge.acquireLock("telegram:interactive", "chat-1")!;
    if (kind === "admitted lock") bridge.raw.prepare("UPDATE execution_locks SET admitted_run_id = ?").run(runId);
    if (kind === "legacy lock") bridge.raw.prepare("UPDATE execution_locks SET run_id = ?").run(runId);
    if (kind === "claimed message") {
      bridge.enqueueMsg("telegram:interactive", "chat-1", { prompt: "preserve", chatId: 1, chatType: "private" });
      bridge.raw.prepare("UPDATE pending_messages SET state = 'claimed', claim_run_id = ?, claim_acquisition_id = ?").run(runId, lane.acquisitionId);
    }
    const reason = "interrupted_by_controlled_rollout";
    expect(() => bridge.reconcileControlledRollout({ reason, isProcessAlive: id => id === runId })).toThrow(/containment/);
    expect(bridge.getRun(runId).status).toBe("done");
    expect(bridge.raw.prepare("SELECT count(*) AS count FROM reconciliation_audit").get()).toEqual({ count: 0 });
    expect(bridge.raw.prepare("SELECT count(*) AS count FROM execution_locks").get()).toEqual({ count: 1 });
    expect(bridge.raw.prepare("SELECT count(*) AS count FROM pending_messages WHERE state = 'claimed'").get())
      .toEqual({ count: kind === "claimed message" ? 1 : 0 });
    expect(bridge.reconcileControlledRollout({ reason, isProcessAlive: () => false }))
      .toMatchObject({ reconciledRunIds: [], releasedLockCount: 1, requeuedClaimCount: kind === "claimed message" ? 1 : 0 });
    expect(bridge.raw.prepare("SELECT count(*) AS count FROM reconciliation_audit WHERE kind = 'run'").get()).toEqual({ count: 0 });
  });

  it("refuses real rollout CLI reconciliation of a live marked process, then returns only actual settlement", async () => {
    const root = mkdtempSync(join(tmpdir(), "rollout-reconciliation-"));
    const path = join(root, "bridge.sqlite");
    const runId = "cli-live-rollout-run";
    const setup = openDb(path);
    setup.insertRun(runId, { surfaceIdentity: "telegram:interactive", chatKey: "chat-1" }, "codex");
    setup.close();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      env: { ...process.env, AGENT_BRIDGE_RUN_ID: runId }, stdio: "ignore",
    });
    const ended = once(child, "exit");
    try {
      await once(child, "spawn");
      const args = [getBundledRolloutDb(), "reconcile", "--db", path, "--reason", "controlled test", "--evidence", "-"];
      const refused = spawnSync(process.execPath, args, { encoding: "utf8" });
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toMatch(/containment/);
      expect(refused.stdout).toBe("");
      child.kill("SIGTERM");
      await ended;
      const accepted = spawnSync(process.execPath, args, { encoding: "utf8" });
      expect(accepted.status, accepted.stderr).toBe(0);
      const evidence = JSON.parse(accepted.stdout).databases[0].lifecycle.reconciliation;
      expect(evidence.runs).toEqual([runId]);
      expect(evidence.audits.filter((audit: {kind: string}) => audit.kind === "run")).toHaveLength(1);
    } finally {
      child.kill("SIGTERM");
      await ended;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reconciles the production-shaped cohort after containment without process inspection", () => {
    const bridge = open();
    bridge.insertRun("claimed-run", { surfaceIdentity: "telegram:interactive", chatKey: "chat-1" }, "codex");
    const lane = bridge.acquireLock("telegram:interactive", "chat-1");
    bridge.raw.prepare("UPDATE execution_locks SET run_id = ?").run("claimed-run");
    bridge.enqueueMsg("telegram:interactive", "chat-1", { prompt: "preserve", chatId: 1, chatType: "private" });
    bridge.raw.prepare("UPDATE pending_messages SET state = 'claimed', claim_run_id = ?, claim_acquisition_id = ?")
      .run("claimed-run", lane!.acquisitionId);
    expect(bridge.reconcileControlledRollout({
      nowMs: NOW,
      reason: "interrupted_by_controlled_rollout",
    })).toMatchObject({ reconciledRunIds: ["claimed-run"], releasedLockCount: 1, requeuedClaimCount: 1 });
    expect(bridge.getRun("claimed-run").status).toBe("failed");
    expect(bridge.raw.prepare("SELECT state, claim_run_id, claim_acquisition_id FROM pending_messages").all()).toEqual([{
      state: "queued", claim_run_id: null, claim_acquisition_id: null,
    }]);
    expect(bridge.raw.prepare("SELECT COUNT(*) AS count FROM execution_locks").get()).toEqual({ count: 0 });
  });
});
