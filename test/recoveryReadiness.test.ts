import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type BridgeDb, type ExecutionLaneHandle } from "../src/db.js";
import { CURRENT_SCHEMA_VERSION } from "../src/db/schema.js";

const SURFACE = "telegram:interactive";
const DEAD_OWNER = "00000000-0000-4000-8000-000000000000/1/1"; // an earlier boot
const identity = { surfaceIdentity: SURFACE, chatKey: "chat-1" };

describe("abandoned-lane recovery guards", () => {
  const open: BridgeDb[] = [];
  const roots: string[] = [];
  afterEach(() => {
    for (const db of open.splice(0)) db.close();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const openOwned = (ownerProcess?: string, path = ":memory:"): BridgeDb => {
    const db = openDb(path, { ownerProcess });
    open.push(db);
    return db;
  };
  const expire = (db: BridgeDb): void => {
    db.raw.prepare("UPDATE execution_locks SET lease_expires_at = ?").run(new Date(0).toISOString());
  };
  /** One admitted row, one unadmitted row, both as the crashed owner left them. */
  const crashedLane = (db: BridgeDb): { lane: ExecutionLaneHandle; admitted: number; queued: number } => {
    const lane = db.acquireLock(SURFACE, "chat-1")!;
    const admitted = db.enqueueMsg(SURFACE, "chat-1", { prompt: "admitted", chatId: 1, chatType: "private" });
    db.claimNextPendingMsg(lane);
    db.runInImmediateTransaction(() => {
      db.insertRun("run-a", identity, "codex");
      db.linkPendingMsgsToRun(lane, [admitted], "run-a");
    });
    return { lane, admitted, queued: db.enqueueMsg(SURFACE, "chat-1", { prompt: "queued", chatId: 1, chatType: "private" }) };
  };
  const state = (db: BridgeDb) => ({
    locks: db.raw.prepare("SELECT * FROM execution_locks").all(),
    rows: db.raw.prepare("SELECT * FROM pending_messages ORDER BY id").all(),
    runs: db.raw.prepare("SELECT run_id, status FROM bridge_runs").all(),
    audits: db.raw.prepare("SELECT * FROM reconciliation_audit").all(),
  });

  it.each([
    ["a live owner whose lease lapsed", undefined, true],
    ["an unknown owner format", "legacy-owner", true],
    ["a dead owner whose lease is still valid", DEAD_OWNER, false],
  ])("changes nothing for %s", (_name, owner, lapsed) => {
    const db = openOwned(owner);
    crashedLane(db);
    if (lapsed) expire(db);
    const before = state(db);
    expect(db.recoverLane(SURFACE, "chat-1")).toEqual([]);
    expect(db.recoverSurfaceLanes(SURFACE)).toEqual([]);
    expect(db.acquireLock(SURFACE, "chat-1")).toBeNull();
    expect(state(db)).toEqual(before);
  });

  it("stays fenced while a provider process of the dead owner's Run survives", async () => {
    const db = openOwned(DEAD_OWNER);
    crashedLane(db);
    expire(db);
    const provider = spawn("sleep", ["30"], { env: { AGENT_BRIDGE_RUN_ID: "run-a" }, stdio: "ignore" });
    try {
      await new Promise((resolve) => provider.once("spawn", resolve));
      expect(db.recoverLane(SURFACE, "chat-1")).toEqual([]);
      expect(db.getRun("run-a").status).toBe("running");
    } finally {
      provider.kill("SIGKILL");
      await new Promise((resolve) => provider.once("exit", resolve));
    }
    expect(db.recoverLane(SURFACE, "chat-1")).toHaveLength(1);
  });

  it("settles the Run, its claims and its lock together, once, with audit evidence", () => {
    const db = openOwned(DEAD_OWNER);
    const { admitted, queued } = crashedLane(db);
    expire(db);
    expect(db.recoverLane(SURFACE, "chat-1").map((run) => run.run_id)).toEqual(["run-a"]);
    expect(db.recoverLane(SURFACE, "chat-1")).toEqual([]);
    expect(db.getRun("run-a")).toMatchObject({ status: "failed", error: "Process interrupted by bridge restart" });
    expect(db.getEventsForRun("run-a").map((event) => event.type)).toEqual([
      "reconciliation.started", "run.reconciled", "reconciliation.completed",
    ]);
    expect(db.raw.prepare("SELECT id, state, admitted_run_id, claim_acquisition_id FROM pending_messages ORDER BY id").all()).toEqual([
      { id: admitted, state: "queued", admitted_run_id: "run-a", claim_acquisition_id: null },
      { id: queued, state: "queued", admitted_run_id: null, claim_acquisition_id: null },
    ]);
    expect(db.hasExecutionLaneLock(SURFACE, "chat-1")).toBe(false);
    expect(db.raw.prepare("SELECT kind, status FROM reconciliation_audit ORDER BY kind").all())
      .toEqual([{ kind: "lock", status: "completed" }, { kind: "run", status: "completed" }]);
  });

  it("rolls back every recovery write if one fails", () => {
    const db = openOwned(DEAD_OWNER);
    crashedLane(db);
    expire(db);
    db.raw.exec("CREATE TEMP TRIGGER injected BEFORE UPDATE ON pending_messages BEGIN SELECT RAISE(ABORT, 'injected interruption'); END");
    const before = state(db);
    expect(() => db.recoverLane(SURFACE, "chat-1")).toThrow("injected interruption");
    expect(state(db)).toEqual(before);
  });

  it("reclaims a lapsed lane that never admitted a Run and fences its late owner", () => {
    const db = openOwned();
    const stale = db.acquireLock(SURFACE, "chat-1")!;
    const row = db.enqueueMsg(SURFACE, "chat-1", { prompt: "accepted", chatId: 1, chatType: "private" });
    db.claimNextPendingMsg(stale);
    expire(db);
    const next = db.acquireLock(SURFACE, "chat-1")!;
    expect(next).not.toBeNull();
    // Run admission is lane-fenced, so the late owner can no longer start work.
    expect(() => db.runWithLockFence(stale, () => db.insertRun("late", identity, "codex"))).toThrow("ownership lost");
    expect(() => db.runInImmediateTransaction(() => db.linkPendingMsgsToRun(stale, [row], "late"))).toThrow();
    expect(db.claimNextPendingMsg(next)?.id).toBe(row);
    expect(db.listRunningRuns(SURFACE)).toEqual([]);
  });

  it("keeps a lease that its owner renewed before the recovery transaction", () => {
    const root = mkdtempSync(join(tmpdir(), "lane-renew-"));
    roots.push(root);
    const path = join(root, "bridge.sqlite");
    const owner = openOwned(DEAD_OWNER, path);
    const other = openOwned(undefined, path);
    const { lane } = crashedLane(owner);
    expire(owner);
    const listRuns = (other as any).runs.listRunningRuns.bind((other as any).runs);
    let renewed = false;
    (other as any).runs.listRunningRuns = (surface: string) => {
      const runs = listRuns(surface);
      if (!renewed) { renewed = true; expect(owner.heartbeatLock(lane)).toBe(true); }
      return runs;
    };
    expect(other.recoverLane(SURFACE, "chat-1")).toEqual([]);
    expect(owner.ownsLock(lane)).toBe(true);
    expect(other.getRun("run-a").status).toBe("running");
    expect(other.raw.prepare("SELECT COUNT(*) AS n FROM reconciliation_audit").get()).toEqual({ n: 0 });
  });

  it("settles a running Run without a lane only when its lane and processes are gone", () => {
    const db = openOwned();
    db.insertRun("orphan", identity, "codex");
    const lane = db.acquireLock(SURFACE, "chat-1")!;
    expect(db.recoverSurfaceLanes(SURFACE)).toEqual([]);
    db.unlock(lane);
    expect(db.recoverSurfaceLanes("discord:interactive")).toEqual([]);
    expect(db.recoverSurfaceLanes(SURFACE).map((run) => run.run_id)).toEqual(["orphan"]);
  });

  it("only exposes reconciliation_audit through the migration-owned schema", () => {
    const db = openOwned();
    expect(Number(db.raw.pragma("user_version", { simple: true }))).toBe(CURRENT_SCHEMA_VERSION);
    expect(db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'reconciliation_audit'").get()).toBeTruthy();
  });
});
