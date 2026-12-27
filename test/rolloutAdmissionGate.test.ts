import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type BridgeDb } from "../src/db.js";
import { requestRunContinuation, claimDueRunContinuation, listRunContinuations, scanRunContinuations } from "../src/runContinuation.js";
import { persistProviderSession } from "../src/providers/sessionRuntime.js";
import { createScheduledRoutine, listScheduledRoutines, requestScheduledRoutineRun, scanScheduledRoutines } from "../src/scheduledRoutines.js";
import { createAutonomousGoal } from "../src/autonomousGoalRuntime.js";
import { managedRolloutGateFixture } from "./support/managedRolloutGateFixture.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, fsyncSync: vi.fn(actual.fsyncSync) };
});

let dir: string;
let db: BridgeDb;
const identity = { surfaceIdentity: "acp:outward", chatKey: "fixture" };
const event = {
  event_id: "e", source: "health", event_kind: "run", idempotency_key: "fixture:e",
  received_at: "2026-01-01T00:00:00.000Z", occurred_at: "2026-01-01T00:00:00.000Z",
  payload_json: "{}", authority_scope: "fixture",
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bridge-receipt-gate-"));
  db = openDb(join(dir, "fixture.sqlite"));
});
afterEach(() => { vi.mocked(fsyncSync).mockReset(); db.close(); rmSync(dir, { recursive: true, force: true }); });

describe("managed deployment admission", () => {
  it("checks the current gate inside each admission write, without persisted triggers", () => {
    let closed = false;
    db.raw.function("bridge_admit", { directOnly: true }, (value) => {
      if (closed) throw new RolloutAdmissionError();
      return value;
    });
    const handle = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    db.insertRun("existing", identity, "claude");
    const queued = db.enqueueMsg(identity.surfaceIdentity, identity.chatKey, { prompt: "existing", chatId: "fixture", chatType: "acp" });
    const receipt = db.createEventReceipt(event);
    const dispatching = db.createEventReceipt({ ...event, idempotency_key: "fixture:settle" });
    expect(db.claimEventReceiptDispatch(dispatching.id)).toBe(true);
    db.setSetting("outward-queue-reservation:existing", "old");
    closed = true;
    const denied = [
      () => db.acquireLock(identity.surfaceIdentity, "different"),
      () => db.insertRun("new", identity, "claude"),
      () => db.enqueueMsg(identity.surfaceIdentity, identity.chatKey, { prompt: "new", chatId: "fixture", chatType: "acp" }),
      () => db.claimNextPendingMsg(handle),
      () => db.createEventReceipt({ ...event, idempotency_key: "fixture:new" }),
      () => db.claimEventReceiptDispatch(receipt.id),
      () => db.linkEventReceiptRun(receipt.id, "existing"),
      () => db.acquireExecutionCapacity(2, "execution", "acq"),
      () => db.setSetting("outward-queue-reservation:fixture", "token"),
      () => db.setSetting("outward-queue-reservation:existing", "changed"),
      () => db.claimPendingMsgs(handle),
      () => createAutonomousGoal(db, { goalId: "new", prompt: "fixture", constraints: [], bot: "claude", maxCycles: 2 }),
      () => db.setSetting("run-continuation:v1:fixture", '{"state":"pending"}'),
    ];
    for (const action of denied) expect(action).toThrow("workspace_rollout_in_progress");
    expect(db.raw.prepare("SELECT state FROM pending_messages WHERE id = ?").get(queued)).toEqual({ state: "queued" });
    db.finishEventReceipt(dispatching.id, { status: "completed" });
    expect(db.getEventReceipt(dispatching.id)?.status).toBe("completed");
    expect(db.updateRunCompleted("existing", "settled", null)).toBe(true);
    expect(db.unlock(handle)).toBe(true);
    closed = false;
    expect(db.acquireLock(identity.surfaceIdentity, "different")).not.toBeNull();
  });
});

import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { receiptAllowsAdmission, RolloutAdmissionError } from "../src/rolloutAdmissionGate.js";

const accepted = { version: 1, phase: "accepted", transactionId: "11111111-1111-1111-1111-111111111111", activeCommit: "a".repeat(40), acceptedAt: "2026-12-27T00:00:00.000Z" };
const uid = process.getuid!();
function publish(parent: string, body: object | string) {
  const directory = join(parent, "rollout-transaction");
  const candidate = join(directory, "receipt.next");
  writeFileSync(candidate, typeof body === "string" ? body : JSON.stringify(body), { mode: 0o644 });
  const descriptor = openSync(candidate, "r");
  fsyncSync(descriptor);
  closeSync(descriptor);
  renameSync(candidate, join(directory, "receipt.json"));
  const parentFd = openSync(directory, "r");
  fsyncSync(parentFd);
  closeSync(parentFd);
}

it("denies malformed, interrupted, untrusted and missing-after-directory receipts; opens only the accepted inode", () => {
  expect(receiptAllowsAdmission(dir, uid)).toBe(true);
  expect(receiptAllowsAdmission(dir, uid + 1)).toBe(false);
  const directory = join(dir, "rollout-transaction");
  mkdirSync(directory, { mode: 0o755 });
  expect(receiptAllowsAdmission(dir, uid)).toBe(false);
  publish(dir, { ...accepted, phase: "verifying" });
  expect(receiptAllowsAdmission(dir, uid)).toBe(false);
  publish(dir, "{invalid");
  expect(receiptAllowsAdmission(dir, uid)).toBe(false);
  publish(dir, { ...accepted, activeCommit: "unknown" });
  expect(receiptAllowsAdmission(dir, uid)).toBe(false);
  publish(dir, accepted);
  expect(receiptAllowsAdmission(dir, uid)).toBe(true);
  chmodSync(join(directory, "receipt.json"), 0o666);
  expect(receiptAllowsAdmission(dir, uid)).toBe(false);
  rmSync(join(directory, "receipt.json"));
  const target = join(dir, "accepted");
  writeFileSync(target, JSON.stringify(accepted), { mode: 0o644 });
  symlinkSync(target, join(directory, "receipt.json"));
  expect(receiptAllowsAdmission(dir, uid)).toBe(false);
  rmSync(directory, { recursive: true });
  symlinkSync(dir, directory);
  expect(receiptAllowsAdmission(dir, uid)).toBe(false);
});

it("checks a receipt AFTER acquiring the SQLite write transaction, including a prepared nested deferred write", async () => {
  const directory = join(dir, "rollout-transaction");
  mkdirSync(directory, { mode: 0o755 });
  publish(dir, accepted);
  const child = spawn(process.execPath, ["--import", "tsx", "-e", `
    import {openDb} from "./src/db.ts";
    import {receiptAllowsAdmission} from "./src/rolloutAdmissionGate.ts";
    const db = openDb(process.argv[1]);
    const admission = db.raw.prepare("INSERT INTO bridge_runs(run_id,surface_identity,chat_id,bot,status,started_at) VALUES (bridge_admit(?),'acp:outward','fixture','claude','running','2026-12-27T00:00:00.000Z')");
    db.raw.function("bridge_admit", {directOnly:true}, value => {
      if (!receiptAllowsAdmission(process.argv[2], process.getuid())) throw new Error("workspace_rollout_in_progress");
      return value;
    });
    process.on("message", id => {
      process.send("attempting");
      try {
        db.raw.transaction(() => db.raw.transaction(() => admission.run(id))())();
        process.send("admitted");
      } catch (error) { process.send(error.message); }
    });
    process.send("ready");
  `, join(dir, "fixture.sqlite"), dir], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  try {
    expect((await once(child, "message"))[0]).toBe("ready");
    db.raw.exec("BEGIN IMMEDIATE");
    child.send("blocked");
    expect((await once(child, "message"))[0]).toBe("attempting");
    // Close gate while writer is blocked on the actual SQLite write lock.
    publish(dir, { ...accepted, phase: "verifying" });
    const result = once(child, "message");
    db.raw.exec("COMMIT");
    expect((await result)[0]).toBe("workspace_rollout_in_progress");
    expect(db.getRun("blocked")).toBeUndefined();
    // Reopen by one receipt write, not a database transaction. Same prepared
    // SQL and same process must see the updated inode, without restarting.
    db.raw.exec("BEGIN IMMEDIATE");
    publish(dir, accepted);
    child.send("accepted");
    expect((await once(child, "message"))[0]).toBe("attempting");
    const allowed = once(child, "message");
    db.raw.exec("COMMIT");
    expect((await allowed)[0]).toBe("admitted");
    expect(db.getRun("accepted").status).toBe("running");
  } finally {
    if (db.raw.inTransaction) db.raw.exec("ROLLBACK");
    child.kill();
    await exited;
  }
});


it("keeps an owned pending continuation durable while denying its next claim", async () => {
  let closed = false;
  db.raw.function("bridge_admit", { directOnly: true }, value => {
    if (closed) throw new RolloutAdmissionError();
    return value;
  });
  const source = { surfaceIdentity: "telegram:interactive", chatKey: "42" };
  const now = Date.now();
  db.insertRun("origin", source, "claude");
  closed = true;
  const wake = requestRunContinuation(db, {
    ...source, originRunId: "origin", provider: "claude", reason: "fixture",
    afterSeconds: 5, delivery: { chatId: 42, chatType: "private" },
  }, now);
  persistProviderSession(db, source, "claude", "session", "origin");
  db.updateRunCompleted("origin", "done", "session");
  expect(() => claimDueRunContinuation(db, wake.id, now + 5000)).toThrow("workspace_rollout_in_progress");
  expect(listRunContinuations(db, source.surfaceIdentity)[0].state).toBe("pending");
  closed = false;
  await scanRunContinuations(db, source.surfaceIdentity, async () => {
    // Gate closes AFTER the wake claim but before any Run/queue admission.
    closed = true;
    throw new RolloutAdmissionError();
  }, now + 5000);
  expect(listRunContinuations(db, source.surfaceIdentity)[0]).toMatchObject({ state: "pending", expiresAt: wake.expiresAt });
  closed = false;
  expect(claimDueRunContinuation(db, wake.id, now + 5000)?.state).toBe("claimed");
});

it("does not consume a manual routine trigger if the deployment gate closes during its claim", async () => {
  const routine = createScheduledRoutine(db, {
    id: "fixture", name: "Fixture", instruction: "Fixture", kind: "companion",
    surfaceIdentity: "telegram:interactive", chatKey: "42", ownerKey: "owner:fixture",
    timezone: "UTC", schedule: { type: "weekly", weekdays: [1], time: "08:00" },
    enabled: false, createdAt: "2026-12-26T08:00:00.000Z", delivery: { chatId: 42, chatType: "private" },
  });
  requestScheduledRoutineRun(db, routine.id, "telegram:interactive", "42", "owner:fixture", "2026-12-27T00:00:00.000Z");
  let closed = true, dispatches = 0;
  db.raw.function("bridge_admit", { directOnly: true }, value => {
    if (closed) throw new RolloutAdmissionError();
    return value;
  });
  const scan = () => scanScheduledRoutines(db, "telegram:interactive", async () => { dispatches++; }, Date.parse("2026-12-27T00:00:01.000Z"));
  await expect(scan()).rejects.toThrow("workspace_rollout_in_progress");
  expect(dispatches).toBe(0);
  closed = false;
  await scan();
  await scan();
  expect(dispatches).toBe(1);
});

it("makes the accepted generation durable before granting and caches only its durability proof", async () => {
  const directory = join(dir, "rollout-transaction");
  mkdirSync(directory, { mode: 0o755 });
  publish(dir, accepted);
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  const sync = vi.mocked(fsyncSync);
  sync.mockClear();
  let failedFd = -1;
  sync.mockImplementationOnce((fd) => { failedFd = fd; throw new Error("directory sync failed"); });
  db.raw.function("bridge_admit", { directOnly: true }, value => {
    if (!receiptAllowsAdmission(dir, uid)) throw new RolloutAdmissionError();
    return value;
  });
  const insert = db.raw.prepare("INSERT INTO bridge_runs(run_id,surface_identity,chat_id,bot,status,started_at) VALUES (bridge_admit(?),'acp:outward','fixture','claude','running','2026-12-27T00:00:00.000Z')");
  expect(() => insert.run("durable")).toThrow("workspace_rollout_in_progress");
  expect(db.getRun("durable")).toBeUndefined();
  expect(sync).toHaveBeenCalledTimes(1);
  expect(() => actual.fstatSync(failedFd)).toThrow();
  sync.mockImplementationOnce((fd) => {
    expect(actual.fstatSync(fd).isDirectory()).toBe(true);
    actual.fsyncSync(fd);
  });
  expect(insert.run("durable").changes).toBe(1);
  expect(db.raw.prepare("SELECT count(*) AS n FROM bridge_runs WHERE run_id = ?").get("durable")).toEqual({ n: 1 });
  for (let i = 0; i < 100; i++) expect(receiptAllowsAdmission(dir, uid)).toBe(true);
  expect(sync).toHaveBeenCalledTimes(2);

  // Every grant must read the currently published receipt, not the saved proof.
  publish(dir, { ...accepted, phase: "draining" });
  expect(receiptAllowsAdmission(dir, uid)).toBe(false);
  publish(dir, "{invalid");
  expect(receiptAllowsAdmission(dir, uid)).toBe(false);
  const newer = { ...accepted, transactionId: "22222222-2222-2222-2222-222222222222" };
  publish(dir, newer);
  sync.mockClear();
  expect(receiptAllowsAdmission(dir, uid)).toBe(true);
  expect(receiptAllowsAdmission(dir, uid)).toBe(true);
  expect(sync).toHaveBeenCalledTimes(1);
  const third = { ...newer, transactionId: "33333333-3333-3333-3333-333333333333" };
  publish(dir, third);
  sync.mockImplementationOnce((fd) => {
    actual.fsyncSync(fd);
    publish(dir, { ...third, phase: "draining" });
  });
  expect(receiptAllowsAdmission(dir, uid)).toBe(false);
  rmSync(join(directory, "receipt.json"));
  writeFileSync(join(dir, "accepted"), JSON.stringify(newer), { mode: 0o644 });
  symlinkSync(join(dir, "accepted"), join(directory, "receipt.json"));
  expect(receiptAllowsAdmission(dir, uid)).toBe(false);
});

it("establishes the directory barrier when the deployer dies immediately after publishing acceptance", async () => {
  const directory = join(dir, "rollout-transaction");
  mkdirSync(directory, { mode: 0o755 });
  publish(dir, { ...accepted, phase: "verifying" });
  const child = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const candidate = process.argv[1] + ".next";
    const fd = fs.openSync(candidate, "w", 0o644);
    fs.writeFileSync(fd, process.argv[2]);
    fs.fsyncSync(fd); fs.closeSync(fd);
    fs.renameSync(candidate, process.argv[1]);
    process.kill(process.pid, "SIGKILL");
  `, join(directory, "receipt.json"), JSON.stringify(accepted)], { stdio: "ignore" });
  expect(await once(child, "exit")).toEqual([null, "SIGKILL"]);
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  const sync = vi.mocked(fsyncSync);
  sync.mockClear();
  sync.mockImplementationOnce((fd) => {
    expect(actual.fstatSync(fd).isDirectory()).toBe(true);
    actual.fsyncSync(fd);
  });
  expect(receiptAllowsAdmission(dir, uid)).toBe(true);
  expect(sync).toHaveBeenCalledTimes(1);
});

it("reads accepted managed receipts through the actual fixed-path runtime with bigint ownership metadata", async () => {
  const fixture = managedRolloutGateFixture(dir, "accepted");
  const child = spawn(process.execPath, ["--require", fixture.preload, "--import", "tsx", "-e",
    'import { rolloutAllowsAdmission } from "./src/rolloutAdmissionGate.ts"; process.exitCode = rolloutAllowsAdmission() ? 0 : 1;'],
  { stdio: ["ignore", "ignore", "inherit"] });
  expect(await once(child, "exit")).toEqual([0, null]);
});

it("refuses a routine creator that was waiting for the writer when the receipt closed", async () => {
  const directory = join(dir, "rollout-transaction");
  mkdirSync(directory, { mode: 0o755 });
  publish(dir, accepted);
  const child = spawn(process.execPath, ["--import", "tsx", "-e", `
    import {openDb} from "./src/db.ts";
    import {receiptAllowsAdmission, RolloutAdmissionError} from "./src/rolloutAdmissionGate.ts";
    import {createScheduledRoutine} from "./src/scheduledRoutines.ts";
    const db = openDb(process.argv[1]);
    db.raw.function("bridge_admit", {directOnly:true}, value => {
      if (!receiptAllowsAdmission(process.argv[2], process.getuid())) throw new RolloutAdmissionError();
      return value;
    });
    process.on("message", id => {
      process.send("attempting");
      try {
        createScheduledRoutine(db, { id, name: "Report", instruction: "Report.", kind: "companion",
          surfaceIdentity: "telegram:interactive", chatKey: "42", ownerKey: "owner:fixture",
          timezone: "UTC", enabled: true, createdAt: "2026-12-27T00:00:00.000Z",
          schedule: { type: "weekly", weekdays: [1], time: "08:00" }, delivery: { chatId: 42, chatType: "private" } });
        process.send("created");
      } catch (error) { process.send(error.message); }
    });
    process.send("ready");
  `, join(dir, "fixture.sqlite"), dir], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  try {
    expect((await once(child, "message"))[0]).toBe("ready");
    db.raw.exec("BEGIN IMMEDIATE");
    child.send("blocked");
    expect((await once(child, "message"))[0]).toBe("attempting");
    publish(dir, { ...accepted, phase: "verifying" });
    const result = once(child, "message");
    db.raw.exec("COMMIT");
    expect((await result)[0]).toBe("workspace_rollout_in_progress");
    expect(db.getSetting("scheduled-routine:v1:blocked")).toBeNull();
    publish(dir, accepted);
    child.send("reopened");
    expect((await once(child, "message"))[0]).toBe("attempting");
    expect((await once(child, "message"))[0]).toBe("created");
    expect(db.getSetting("scheduled-routine:v1:reopened")).not.toBeNull();
  } finally {
    if (db.raw.inTransaction) db.raw.exec("ROLLBACK");
    child.kill();
    await exited;
  }
});

it("keeps legacy routine readback available under a malformed receipt in a nested deferred transaction", () => {
  const directory = join(dir, "rollout-transaction");
  mkdirSync(directory, { mode: 0o755 });
  publish(dir, accepted);
  const legacy = {
    id: "legacy", name: "Report", instruction: "Report.", kind: "companion" as const,
    surfaceIdentity: "telegram:interactive", chatKey: "42", ownerKey: "owner:fixture",
    timezone: "UTC", enabled: true, createdAt: "2026-12-27T00:00:00.000Z",
    schedule: { type: "weekly" as const, weekdays: [1], time: "08:00" },
  };
  const key = "scheduled-routine:v1:legacy";
  const raw = JSON.stringify(legacy);
  db.raw.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(key, raw);
  db.raw.function("bridge_admit", { directOnly: true }, value => {
    if (!receiptAllowsAdmission(dir, uid)) throw new RolloutAdmissionError();
    return value;
  });
  db.raw.transaction(() => {
    expect(db.getSetting(key)).toBe(raw);
    publish(dir, "{invalid");
    expect(listScheduledRoutines(db, legacy.surfaceIdentity)[0].delivery).toEqual({ chatId: 42, chatType: "private" });
    expect(db.getSetting(key)).toBe(raw);
    expect(() => createScheduledRoutine(db, { ...legacy, id: "blocked" })).toThrow("workspace_rollout_in_progress");
    expect(db.getSetting("scheduled-routine:v1:blocked")).toBeNull();
  }).deferred();
  expect(db.getSetting(key)).toBe(raw);
  publish(dir, accepted);
  expect(listScheduledRoutines(db, legacy.surfaceIdentity)[0].delivery).toEqual({ chatId: 42, chatType: "private" });
  expect(JSON.parse(db.getSetting(key)!).delivery).toEqual({ chatId: 42, chatType: "private" });
});
