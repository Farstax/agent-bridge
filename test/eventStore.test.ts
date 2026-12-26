/**
 * Phase 3 cleanup: EventStore extracted from BridgeEngine._createEventContext().
 * Tests written before implementation (red state).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rmSync } from "node:fs";
import { openDb } from "../src/db.js";

describe("EventStore", () => {
  let db: ReturnType<typeof openDb>;
  let dbPath: string;

  beforeEach(() => {
    dbPath = join(tmpdir(), `event-store-test-${Date.now()}.sqlite`);
    db = openDb(dbPath);
  });

  afterEach(() => {
    db.close();
    try { rmSync(dbPath); } catch {}
  });

  it.each(["telegram:interactive", "acp:outward"])("retains an unadmitted receipt and rolls back failed terminal projection on %s", async (surfaceIdentity) => {
    const { EventStore } = await import("../src/events/store.js");
    const identity = { surfaceIdentity, chatKey: "failure-transaction" };
    const id = db.enqueueMsg(surfaceIdentity, identity.chatKey, { prompt: "accepted work", chatId: "failure-transaction", chatType: "private" });
    const lane = db.acquireLock(surfaceIdentity, identity.chatKey)!;
    expect(db.claimNextPendingMsg(lane)?.id).toBe(id);
    const input = { lane, runId: "failure-run", pendingIds: [id], correlationKeys: [], terminal: { status: "failed" as const, reason: "provider failed" } };
    expect(EventStore.settleAcceptedRun(db, input)).toEqual({ kind: "retained" });
    expect(db.getPendingAdmission(lane, id)?.admittedRunId ?? null).toBeNull();
    expect(db.ownsPendingClaim(lane, id)).toBe(true);
    new EventStore(db, identity).admitRun(input.runId, identity.chatKey, "codex", { handle: lane, ids: [id] });
    expect(db.getPendingAdmission(lane, id)?.admittedRunId ?? null).toBe(input.runId);
    expect(() => EventStore.settleAcceptedRun(db, { ...input, project: () => { throw new Error("projection failed"); } })).toThrow("projection failed");
    expect(db.getRun(input.runId)?.status).toBe("running");
    expect(db.getPendingAdmission(lane, id)?.admittedRunId ?? null).toBe(input.runId);
    expect(EventStore.settleAcceptedRun(db, input)).toEqual({ kind: "terminal", status: "failed" });
    expect(db.getRun(input.runId)?.status).toBe("failed");
    expect(db.hasAnyPendingMessageId(surfaceIdentity, identity.chatKey, [id])).toBe(false);
  });

  it("preserves retry and fallback evidence when terminal projection rolls back", async () => {
    const { EventStore } = await import("../src/events/store.js");
    const { type } = await import("../src/events/types.js");
    const { noteRunProviderAttempt, finalizeRunTelemetry, clearRunTelemetry } = await import("../src/runTelemetry.js");
    const identity = { surfaceIdentity: "telegram:interactive", chatKey: "telemetry-rollback" };
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    const store = new EventStore(db, identity);
    const runId = "telemetry-rollback";
    store.admitRun(runId, identity.chatKey, "codex", { handle: lane, ids: [] });
    noteRunProviderAttempt(runId, "codex", "first");
    noteRunProviderAttempt(runId, "claude", "second");
    store.queueCompleted(type.runCompleted({ runId, bot: "claude", chatId: identity.chatKey,
      chatKey: identity.chatKey, text: "answer", sessionId: "native" }));
    const input = { lane, runId, pendingIds: [], correlationKeys: [],
      terminal: { status: "done" as const, store } };
    expect(() => EventStore.settleAcceptedRun(db, { ...input,
      projectTerminal: () => { throw new Error("rollback projection"); } })).toThrow("rollback projection");
    expect(db.getRun(runId)?.status).toBe("running");
    expect(finalizeRunTelemetry(runId, "claude")).toMatchObject({
      retryCount: 1, fallback: { fromProvider: "codex", toProvider: "claude" },
    });
    expect(EventStore.settleAcceptedRun(db, input)).toEqual({ kind: "terminal", status: "done" });
    const completed = db.getEventsForRun(runId).find(event => event.type === "run.completed")!;
    expect(JSON.parse(completed.payload_json).telemetry).toMatchObject({
      retryCount: 1, fallback: { fromProvider: "codex", toProvider: "claude" },
    });
    expect(finalizeRunTelemetry(runId, "claude")).not.toHaveProperty("retryCount");
    clearRunTelemetry(runId);
  });

  it.each(["list", "inbox"])("reads the authorised Workstream %s while another WAL connection holds a writer lock", async (command) => {
    db.close();
    rmSync(dbPath, { force: true });
    db = openDb(dbPath, { databaseRole: "interactive" });
    const { EventStore } = await import("../src/events/store.js");
    const { type } = await import("../src/events/types.js");
    const { OutwardAcpSessionRepository } = await import("../src/repositories/outwardAcpSessionRepository.js");
    const { requestWorkstreamCollaboration } = await import("../src/workstreamCollaboration.js");
    const { recordRunOutcome } = await import("../src/runOutcome.js");
    const { realpathSync } = await import("node:fs");
    const sessions = new OutwardAcpSessionRepository(db.raw);
    const cwd = realpathSync(tmpdir());
    const source = sessions.create({ sessionId: "origin", conversationId: "acp:origin", cwd });
    const target = sessions.create({ sessionId: "specialist", conversationId: "acp:specialist", cwd });
    const origin = { surfaceIdentity: "acp:outward", chatKey: source.conversationId };
    const destination = { surfaceIdentity: "acp:outward", chatKey: target.conversationId };
    const originLane = db.acquireLock(origin.surfaceIdentity, origin.chatKey)!;
    new EventStore(db, origin).admitRun("origin-run", origin.chatKey, "codex", { handle: originLane, ids: [] });
    const env = {
      AGENT_BRIDGE_CONTEXT_DB: dbPath, AGENT_BRIDGE_RUN_ID: "origin-run", AGENT_BRIDGE_PROVIDER: "codex",
      AGENT_BRIDGE_OUTWARD_SESSION_ID: source.sessionId, AGENT_BRIDGE_SURFACE_IDENTITY: originLane.surface,
      AGENT_BRIDGE_CHAT_KEY: originLane.chatKey, AGENT_BRIDGE_LOCK_SERVICE_ID: originLane.serviceId,
      AGENT_BRIDGE_LOCK_RUN_ID: originLane.runId, AGENT_BRIDGE_LOCK_ACQUISITION_ID: originLane.acquisitionId,
    };
    const task = JSON.parse(requestWorkstreamCollaboration(["delegate", "review", target.sessionId, "review changes"], env));
    const lane = db.acquireLock(destination.surfaceIdentity, destination.chatKey)!;
    const row = db.claimNextPendingMsg(lane)!;
    const store = new EventStore(db, destination);
    store.admitRun("review-run", destination.chatKey, "codex", { handle: lane, ids: [row.id] });
    recordRunOutcome(db, { runId: "review-run", ...destination, provider: "codex", status: "complete", detail: "verified", lock: lane });
    store.queueCompleted(type.runCompleted({ runId: "review-run", bot: "codex", chatId: target.sessionId,
      chatKey: destination.chatKey, text: "review result marker", sessionId: "specialist-native" }));
    expect(EventStore.settleAcceptedRun(db, { lane, runId: "review-run", pendingIds: [row.id],
      correlationKeys: [row.scheduledOccurrenceKey!], terminal: { status: "done", store } })).toMatchObject({ kind: "terminal" });

    // This fixture connection owns the only writer slot throughout the helper call.
    // Its uncommitted revocation must not change the reader's committed snapshot.
    expect(db.raw.pragma("journal_mode", { simple: true })).toBe("wal");
    db.raw.exec("BEGIN IMMEDIATE");
    try {
      db.setSetting("outward-stop-fence:" + origin.chatKey, "stopping");
      const result = JSON.parse(requestWorkstreamCollaboration([command], env));
      if (command === "list") {
        expect(result).toEqual([{ sessionId: target.sessionId, title: null, provider: "codex", model: null, effort: null }]);
      } else {
        expect(result).toEqual([expect.objectContaining({ id: "collaboration-report:" + task.receiptId,
          text: expect.stringContaining("review result marker") })]);
      }
      expect(() => requestWorkstreamCollaboration([command], { ...env, AGENT_BRIDGE_LOCK_ACQUISITION_ID: "forged" }))
        .toThrow(/active authorised/);
      db.raw.exec("COMMIT");
    } finally {
      if (db.raw.inTransaction) db.raw.exec("ROLLBACK");
    }
    expect(() => requestWorkstreamCollaboration([command], env)).toThrow(/active authorised/);
  }, 15_000);

  it.each(["failed", "continued", "cancelled-wake", "cancelled-successor", "capacity", "capacity-expired"])("correlates a delegated Workstream through %s settlement", async (outcome) => {
    db.close();
    rmSync(dbPath, { force: true });
    db = openDb(dbPath, { databaseRole: "interactive" });
    const { EventStore } = await import("../src/events/store.js");
    const { OutwardAcpSessionRepository } = await import("../src/repositories/outwardAcpSessionRepository.js");
    const { delegateWorkstream, discoverWorkstreams, requestWorkstreamCollaboration } = await import("../src/workstreamCollaboration.js");
    const { realpathSync } = await import("node:fs");
    const sessions = new OutwardAcpSessionRepository(db.raw);
    const cwd = realpathSync(tmpdir());
    const source = sessions.create({ sessionId: "origin", conversationId: "acp:origin", cwd });
    const target = sessions.create({ sessionId: "specialist", conversationId: "acp:specialist", cwd });
    sessions.create({ sessionId: "other-workspace", conversationId: "acp:other", cwd: join(cwd, "other-workspace") });
    sessions.create({ sessionId: "archived", conversationId: "acp:archived", cwd });
    sessions.update("archived", { archived: true });
    const identity = { surfaceIdentity: "acp:outward", chatKey: target.conversationId };
    const originIdentity = { surfaceIdentity: "acp:outward", chatKey: source.conversationId };
    const originLane = db.acquireLock(originIdentity.surfaceIdentity, originIdentity.chatKey)!;
    new EventStore(db, originIdentity).admitRun("origin-run", source.conversationId, "codex", { handle: originLane, ids: [] });
    const authority = { runId: "origin-run", provider: "codex", lane: originLane, sessionId: source.sessionId };
    expect(discoverWorkstreams(db, authority)).toEqual([{ sessionId: target.sessionId, title: null, provider: "codex", model: null, effort: null }]);
    const request = { operationId: "review-1", targetSessionId: target.sessionId, prompt: "review the changes" };
    expect(() => delegateWorkstream(db, { ...authority, lane: { ...originLane, acquisitionId: "forged" } }, request)).toThrow(/active authorised/);
    expect(() => delegateWorkstream(db, authority, { ...request, targetSessionId: "other-workspace" })).toThrow(/destination/);
    expect(() => delegateWorkstream(db, authority, { ...request, targetSessionId: "archived" })).toThrow(/destination/);
    const env = {
      AGENT_BRIDGE_CONTEXT_DB: dbPath, AGENT_BRIDGE_RUN_ID: authority.runId,
      AGENT_BRIDGE_PROVIDER: authority.provider, AGENT_BRIDGE_OUTWARD_SESSION_ID: source.sessionId,
      AGENT_BRIDGE_SURFACE_IDENTITY: originLane.surface, AGENT_BRIDGE_CHAT_KEY: originLane.chatKey,
      AGENT_BRIDGE_LOCK_SERVICE_ID: originLane.serviceId, AGENT_BRIDGE_LOCK_RUN_ID: originLane.runId,
      AGENT_BRIDGE_LOCK_ACQUISITION_ID: originLane.acquisitionId,
    };
    expect(JSON.parse(requestWorkstreamCollaboration(["list"], env))).toEqual([{ sessionId: target.sessionId, title: null, provider: "codex", model: null, effort: null }]);
    const accepted = JSON.parse(requestWorkstreamCollaboration(["delegate", request.operationId, target.sessionId, request.prompt], env));
    const receipt = db.getEventReceipt(accepted.receiptId)!;
    expect(receipt).toMatchObject({ event_id: request.operationId, authority_scope: cwd });
    expect(JSON.parse(receipt.payload_json)).not.toHaveProperty("operationId");
    expect(JSON.parse(receipt.payload_json)).not.toHaveProperty("workspace");
    const payload = receipt.payload_json;
    const { listQueuedDisplay } = await import("../src/acpServer/queuedDisplay.js");
    const assertReport = (status: string, runId: string, detail?: string) => {
      const reports = listQueuedDisplay(db, source.sessionId);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ role: "assistant", state: "complete" });
      for (const value of [request.operationId, target.sessionId, status, runId, detail].filter(Boolean)) {
        expect(reports[0]!.text).toContain(value);
      }
      expect(listQueuedDisplay(db, target.sessionId)).toEqual([]);
      expect(listQueuedDisplay(db, "other-workspace")).toEqual([]);
      expect(db.getRecentConvTurns(source.conversationId, 20, undefined, originIdentity.surfaceIdentity)).toEqual([]);
      expect(db.pendingMsgCount(originIdentity.surfaceIdentity, originIdentity.chatKey)).toBe(0);
      const reopened = openDb(dbPath, { databaseRole: "interactive" });
      try { expect(listQueuedDisplay(reopened, source.sessionId)).toEqual(reports); }
      finally { reopened.close(); }
    };
    expect(listQueuedDisplay(db, source.sessionId)).toEqual([]);
    expect(delegateWorkstream(db, authority, request).id).toBe(receipt.id);
    expect(() => delegateWorkstream(db, authority, { ...request, prompt: "different" })).toThrow(/different work/);
    expect(db.pendingMsgCount(identity.surfaceIdentity, identity.chatKey)).toBe(1);
    db.updateRunCompleted("origin-run", "delegated", "source-provider");
    expect(() => delegateWorkstream(db, authority, { ...request, operationId: "later" })).toThrow(/active authorised/);
    await db.settleLaneRun(originLane, "origin-run");
    db.unlock(originLane);
    const key = "workstream-collaboration:v1:" + receipt.id;
    const row = db.getPendingMessageIdByCorrelationKey(identity.surfaceIdentity, key)!;
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    expect(db.claimNextPendingMsg(lane)?.id).toBe(row);
    new EventStore(db, identity).admitRun("delegated-run", identity.chatKey, "codex", { handle: lane, ids: [row] });
    expect(db.getEventReceipt(receipt.id)).toMatchObject({ run_id: "delegated-run", status: "run_created" });
    if (outcome === "capacity" || outcome === "capacity-expired") {
      const { type } = await import("../src/events/types.js");
      const { recordRunOutcome } = await import("../src/runOutcome.js");
      const { claimDueRunContinuation, linkCapacityContinuationRun, listRunContinuations, scanRunContinuations } = await import("../src/runContinuation.js");
      const failed = EventStore.settleAcceptedRun(db, { lane, runId: "delegated-run", pendingIds: [row], correlationKeys: [key], terminal: {
        status: "failed", reason: "quota", capacity: {
          exhausted: true, authRequired: false, opportunity: { retryAfterSeconds: 5 },
          newWait: () => ({ continuationId: "capacity-task", outward: { sessionId: target.sessionId, prompt: request.prompt, attachmentCount: 0, receiptKey: key } }),
        },
      } });
      expect(failed.kind).toBe("deferred");
      await db.settleLaneRun(lane, "delegated-run");
      db.unlock(lane);
      expect(listQueuedDisplay(db, source.sessionId)).toEqual([]);
      let wait = listRunContinuations(db, identity.surfaceIdentity).find(item => item.id === "capacity-task")!;
      const firstClaim = claimDueRunContinuation(db, wait.id, Date.parse(wait.dueAt) + 1)!;
      const firstLane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
      const firstStore = new EventStore(db, identity);
      firstStore.admitRun("capacity-first", identity.chatKey, "codex", { handle: firstLane, ids: [] });
      expect(linkCapacityContinuationRun(db, firstClaim.id, firstClaim.claimToken!, "capacity-first")).toBe(true);
      expect(db.getActiveWorkstreamCollaborationForRun("capacity-first")?.id).toBe(receipt.id);
      const retry = EventStore.settleAcceptedRun(db, { lane: firstLane, runId: "capacity-first", pendingIds: [], correlationKeys: [key], terminal: {
        status: "failed", reason: "quota again", capacity: { exhausted: true, authRequired: false, opportunity: { retryAfterSeconds: 5 }, resume: { id: firstClaim.id, claimToken: firstClaim.claimToken! } },
      } });
      expect(retry.kind).toBe("deferred");
      await db.settleLaneRun(firstLane, "capacity-first");
      db.unlock(firstLane);
      wait = listRunContinuations(db, identity.surfaceIdentity).find(item => item.id === "capacity-task")!;
      expect(listQueuedDisplay(db, source.sessionId)).toEqual([]);
      if (outcome === "capacity-expired") {
        await scanRunContinuations(db, identity.surfaceIdentity, async () => { throw new Error("expired task replayed"); }, Date.parse(wait.expiresAt) + 1);
        expect(db.getEventReceipt(receipt.id)?.status).toBe("failed");
        assertReport("failed", "capacity-first", "expired");
        return;
      }
      const secondClaim = claimDueRunContinuation(db, wait.id, Date.parse(wait.dueAt) + 1)!;
      const secondLane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
      const secondStore = new EventStore(db, identity);
      secondStore.admitRun("capacity-second", identity.chatKey, "codex", { handle: secondLane, ids: [] });
      expect(linkCapacityContinuationRun(db, secondClaim.id, secondClaim.claimToken!, "capacity-second")).toBe(true);
      expect(db.getActiveWorkstreamCollaborationForRun("capacity-second")?.id).toBe(receipt.id);
      recordRunOutcome(db, { runId: "capacity-second", ...identity, provider: "codex", status: "complete", detail: "finished", lock: secondLane });
      secondStore.queueCompleted(type.runCompleted({ runId: "capacity-second", bot: "codex", chatId: target.sessionId, chatKey: identity.chatKey, text: "capacity recovered", sessionId: "specialist-native" }));
      expect(EventStore.settleAcceptedRun(db, { lane: secondLane, runId: "capacity-second", pendingIds: [], correlationKeys: [key], terminal: { status: "done", store: secondStore } })).toMatchObject({ kind: "terminal", status: "done" });
      assertReport("complete", "capacity-second", "capacity recovered");
      return;
    }
    if (outcome !== "failed") {
      const { type } = await import("../src/events/types.js");
      const { recordRunOutcome } = await import("../src/runOutcome.js");
      const { requestRunContinuation, claimDueRunContinuation, linkRunContinuationRun, cancelPendingRunContinuation } = await import("../src/runContinuation.js");
      const { persistProviderSession } = await import("../src/providers/sessionRuntime.js");
      const now = Date.now();
      recordRunOutcome(db, { runId: "delegated-run", ...identity, provider: "codex", status: "continue", detail: "await check", lock: lane });
      requestRunContinuation(db, { originRunId: "delegated-run", ...identity, provider: "codex", reason: "await check", afterSeconds: 5, outwardSessionId: target.sessionId }, now);
      const { collaborationBindingIdentity } = await import("../src/workstreamCollaboration.js");
      persistProviderSession(db, collaborationBindingIdentity(db, identity, "delegated-run"), "codex", "specialist-native", "delegated-run");
      const store = new EventStore(db, identity, "delegated-run");
      store.queueCompleted(type.runCompleted({ runId: "delegated-run", bot: "codex", chatId: target.sessionId, chatKey: identity.chatKey, text: "intermediate progress", sessionId: "specialist-native" }));
      expect(EventStore.settleAcceptedRun(db, { lane, runId: "delegated-run", pendingIds: [row], correlationKeys: [key], terminal: { status: "done", store } })).toEqual({ kind: "terminal", status: "done" });
      expect(db.getEventReceipt(receipt.id)).toMatchObject({ status: "run_created", run_id: "delegated-run", payload_json: JSON.stringify({ ...JSON.parse(payload), configurationRunId: "delegated-run" }) });
      expect(db.pendingMsgCount(identity.surfaceIdentity, identity.chatKey)).toBe(0);
      expect(listQueuedDisplay(db, source.sessionId)).toEqual([]);
      await db.settleLaneRun(lane, "delegated-run");
      db.unlock(lane);
      if (outcome === "cancelled-wake") {
        expect(cancelPendingRunContinuation(db, "delegated-run", "user stop")).toBe(true);
        expect(db.getEventReceipt(receipt.id)).toMatchObject({ status: "cancelled", result_reference: "delegated-run", payload_json: JSON.stringify({ ...JSON.parse(payload), configurationRunId: "delegated-run" }) });
        assertReport("cancelled", "delegated-run");
        return;
      }
      const claim = claimDueRunContinuation(db, "delegated-run", now + 5001)!;
      expect(claim?.claimToken).toBeTruthy();
      const successorLane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
      const successor = new EventStore(db, identity);
      successor.admitRun("successor", identity.chatKey, "codex", { handle: successorLane, ids: [] });
      expect(linkRunContinuationRun(db, claim.id, "successor", claim.claimToken, "codex", successorLane)).toBe(true);
      if (outcome === "cancelled-successor") {
        expect(cancelPendingRunContinuation(db, claim.id, "user stop")).toBe(true);
        expect(db.getEventReceipt(receipt.id)?.status).toBe("run_created");
        expect(EventStore.settleAcceptedRun(db, { lane: successorLane, runId: "successor", pendingIds: [], correlationKeys: ["run-continuation:v1:" + claim.id], claimToken: claim.claimToken, terminal: { status: "cancelled", reason: "user stop" } })).toEqual({ kind: "terminal", status: "cancelled" });
        expect(db.getEventReceipt(receipt.id)).toMatchObject({ status: "cancelled", result_reference: "successor", payload_json: JSON.stringify({ ...JSON.parse(payload), configurationRunId: "delegated-run" }) });
        assertReport("cancelled", "successor");
        return;
      }
      recordRunOutcome(db, { runId: "successor", ...identity, provider: "codex", status: "complete", detail: "check finished", lock: successorLane });
      successor.queueCompleted(type.runCompleted({ runId: "successor", bot: "codex", chatId: target.sessionId, chatKey: identity.chatKey, text: "final result", sessionId: "specialist-native" }));
      const writer = openDb(dbPath, { databaseRole: "interactive" });
      const initialTimeout = Number(db.raw.pragma("busy_timeout", { simple: true }));
      let settlementRetries = 0;
      try {
        // Shorten the fixture's wait only, forcing actual SQLITE_BUSY before
        // releasing the competing writer. The production retry owns settlement,
        // not a second provider invocation or an intermediate report.
        db.raw.pragma("busy_timeout = 0");
        writer.raw.exec("BEGIN IMMEDIATE");
        await EventStore.settleAcceptedRunToTerminal(db, successorLane, "successor",
          () => EventStore.settleAcceptedRun(db, { lane: successorLane, runId: "successor", pendingIds: [],
            correlationKeys: ["run-continuation:v1:" + claim.id], claimToken: claim.claimToken,
            terminal: { status: "done", store: successor } }),
          (_attempt, error) => {
            expect(error).toMatchObject({ code: "SQLITE_BUSY" });
            expect(db.getRun("successor")?.status).toBe("running");
            expect(db.getEventReceipt(receipt.id)).toMatchObject({ status: "run_created", run_id: "successor" });
            expect(listQueuedDisplay(db, source.sessionId)).toEqual([]);
            settlementRetries++;
            writer.raw.exec("COMMIT");
          });
        expect(settlementRetries).toBe(1);
      } finally {
        writer.close();
        db.raw.pragma("busy_timeout = " + initialTimeout);
      }
      expect(db.getEventReceipt(receipt.id)).toMatchObject({ status: "completed", result_reference: "successor", payload_json: JSON.stringify({ ...JSON.parse(payload), configurationRunId: "successor" }) });
      assertReport("complete", "successor", "final result");
      return;
    }
    expect(EventStore.settleAcceptedRun(db, {
      lane, runId: "delegated-run", pendingIds: [row], correlationKeys: [key],
      terminal: { status: "failed", reason: "provider failed" },
    })).toEqual({ kind: "terminal", status: "failed" });
    expect(db.getEventReceipt(receipt.id)).toMatchObject({ status: "failed", run_id: "delegated-run", result_reference: "delegated-run", payload_json: payload });
    expect(db.pendingMsgCount(identity.surfaceIdentity, identity.chatKey)).toBe(0);
    expect(db.getEventReceiptByIdempotencyKey(receipt.idempotency_key)).toMatchObject({
      id: receipt.id, run_id: "delegated-run", status: "failed", payload_json: payload,
    });
    assertReport("failed", "delegated-run", "provider failed");
  });

  it.each(["done", "failed", "cancelled", "deferred"] as const)("settles independent correlated questions across a restart (%s)", async (outcome) => {
    db.close();
    rmSync(dbPath, { force: true });
    db = openDb(dbPath, { databaseRole: "interactive" });
    const { EventStore } = await import("../src/events/store.js");
    const { type } = await import("../src/events/types.js");
    const { OutwardAcpSessionRepository } = await import("../src/repositories/outwardAcpSessionRepository.js");
    const { requestWorkstreamCollaboration, authorisedOutwardCollaboration } = await import("../src/workstreamCollaboration.js");
    const { recordRunOutcome } = await import("../src/runOutcome.js");
    const { listQueuedDisplay } = await import("../src/acpServer/queuedDisplay.js");
    const { MAX_QUEUE_DEPTH } = await import("../src/db.js");
    const { realpathSync } = await import("node:fs");
    const sessions = new OutwardAcpSessionRepository(db.raw);
    const cwd = realpathSync(tmpdir());
    const source = sessions.create({ sessionId: "origin", conversationId: "acp:origin", cwd });
    const target = sessions.create({ sessionId: "specialist", conversationId: "acp:specialist", cwd });
    const unrelated = sessions.create({ sessionId: "unrelated", conversationId: "acp:unrelated", cwd });
    const surfaceIdentity = "acp:outward";
    const begin = (session: typeof source, runId: string, queued = false) => {
      const identity = { surfaceIdentity, chatKey: session.conversationId };
      const lane = db.acquireLock(surfaceIdentity, identity.chatKey)!;
      const row = queued ? db.claimNextPendingMsg(lane)! : null;
      const store = new EventStore(db, identity);
      store.admitRun(runId, identity.chatKey, "codex", { handle: lane, ids: row ? [row.id] : [] });
      const command = (...args: string[]) => JSON.parse(requestWorkstreamCollaboration(args, {
        AGENT_BRIDGE_CONTEXT_DB: dbPath, AGENT_BRIDGE_RUN_ID: runId, AGENT_BRIDGE_PROVIDER: "codex",
        AGENT_BRIDGE_OUTWARD_SESSION_ID: session.sessionId, AGENT_BRIDGE_SURFACE_IDENTITY: surfaceIdentity,
        AGENT_BRIDGE_CHAT_KEY: identity.chatKey, AGENT_BRIDGE_LOCK_SERVICE_ID: lane.serviceId,
        AGENT_BRIDGE_LOCK_RUN_ID: lane.runId, AGENT_BRIDGE_LOCK_ACQUISITION_ID: lane.acquisitionId,
      }));
      const finish = async (status: "done" | "failed" | "cancelled" | "deferred" = "done") => {
        if (status === "done") {
        recordRunOutcome(db, { runId, ...identity, provider: "codex", status: "blocked", detail: "waiting for reply", lock: lane });
        store.queueCompleted(type.runCompleted({ runId, bot: "codex", chatId: session.sessionId, chatKey: identity.chatKey, text: "waiting", sessionId: runId + "-native" }));
        expect(EventStore.settleAcceptedRun(db, { lane, runId, pendingIds: row ? [row.id] : [], correlationKeys: row ? [row.scheduledOccurrenceKey!] : [], terminal: { status: "done", store } })).toMatchObject({ kind: "terminal", status: "done" });
        } else if (status === "deferred") {
          expect(EventStore.settleAcceptedRun(db, { lane, runId, pendingIds: [row!.id], correlationKeys: [row!.scheduledOccurrenceKey!], terminal: { status: "failed", reason: "quota", capacity: {
            exhausted: true, authRequired: false, opportunity: { retryAfterSeconds: 5 },
            newWait: () => ({ continuationId: "asking-capacity", outward: { sessionId: session.sessionId, prompt: row!.prompt, attachmentCount: 0, receiptKey: row!.scheduledOccurrenceKey! } }),
          } } })).toMatchObject({ kind: "deferred" });
        } else {
          expect(EventStore.settleAcceptedRun(db, { lane, runId, pendingIds: row ? [row.id] : [], correlationKeys: row ? [row.scheduledOccurrenceKey!] : [], terminal: { status, reason: "asking Run ended" } })).toMatchObject({ kind: "terminal", status });
        }
        await db.settleLaneRun(lane, runId);
        db.unlock(lane);
      };
      return { command, finish };
    };
    const origin = begin(source, "origin-run");
    const task = origin.command("delegate", "task-1", target.sessionId, "review the change");
    await origin.finish();
    const specialist = begin(target, "specialist-run", true);
    const first = specialist.command("ask", "question-1", "Which branch?");
    const second = specialist.command("ask", "question-2", "Which deadline?");
    expect(first.receiptId).not.toBe(second.receiptId);
    expect(specialist.command("ask", "question-1", "Which branch?").receiptId).toBe(first.receiptId);
    expect(() => specialist.command("ask", "question-1", "Different question")).toThrow();
    expect(listQueuedDisplay(db, source.sessionId).map(message => message.text).join(" ")).toContain("Which deadline?");
    expect(listQueuedDisplay(db, source.sessionId)).toHaveLength(2);
    const questions = () => listQueuedDisplay(db, source.sessionId).flatMap(message => message.question ? [message.question] : []);
    expect(questions()).toEqual(expect.arrayContaining([
      { questionId: first.receiptId, operationId: "question-1", taskId: task.receiptId, fromWorkstreamId: target.sessionId, state: "open", replyReceiptId: null },
      { questionId: second.receiptId, operationId: "question-2", taskId: task.receiptId, fromWorkstreamId: target.sessionId, state: "open", replyReceiptId: null },
    ]));
    expect(listQueuedDisplay(db, unrelated.sessionId)).toEqual([]);
    expect(db.pendingMsgCount(surfaceIdentity, source.conversationId)).toBe(0);
    await specialist.finish(outcome);
    if (outcome !== "done") {
      if (outcome === "deferred") expect(db.getEventReceipt(task.receiptId)?.status).toBe("run_created");
      expect(db.getEventReceipt(first.receiptId)?.status).toBe("cancelled");
      expect(db.getEventReceipt(second.receiptId)?.status).toBe("cancelled");
      expect(questions()).toEqual(expect.arrayContaining([
        expect.objectContaining({ questionId: first.receiptId, state: "cancelled", replyReceiptId: null }),
        expect.objectContaining({ questionId: second.receiptId, state: "cancelled", replyReceiptId: null }),
      ]));
      return;
    }
    expect(db.listRunningRuns(surfaceIdentity)).toEqual([]);
    expect(db.pendingMsgCount(surfaceIdentity, target.conversationId)).toBe(0);
    db.close();
    db = openDb(dbPath, { databaseRole: "interactive" });
    const wrong = begin(unrelated, "wrong-run");
    expect(() => wrong.command("reply", "forged", String(first.receiptId), "wrong")).toThrow();
    await wrong.finish();
    const replying = begin(source, "replying-run");
    for (let i = 0; i < MAX_QUEUE_DEPTH; i++) db.enqueueMsg(surfaceIdentity, target.conversationId, { prompt: "ordinary " + i, chatId: target.sessionId, chatType: "acp" });
    expect(() => replying.command("reply", "reply-2", String(second.receiptId), "Friday")).toThrow(/queue is full/);
    expect(db.getEventReceipt(second.receiptId)?.status).toBe("dispatching");
    const drain = db.acquireLock(surfaceIdentity, target.conversationId)!;
    const ordinary = db.claimPendingMsgs(drain);
    expect(db.completePendingMsgs(drain, ordinary.map(row => row.id))).toBe(true);
    db.unlock(drain);
    const answer2 = replying.command("reply", "reply-2", String(second.receiptId), "Friday");
    const answer1 = replying.command("reply", "reply-1", String(first.receiptId), "main");
    expect(replying.command("reply", "reply-1", String(first.receiptId), "main").receiptId).toBe(answer1.receiptId);
    expect(() => replying.command("reply", "another-reply", String(first.receiptId), "different")).toThrow();
    expect(db.getEventReceipt(first.receiptId)).toMatchObject({ status: "completed", result_reference: String(answer1.receiptId) });
    expect(db.getEventReceipt(second.receiptId)).toMatchObject({ status: "completed", result_reference: String(answer2.receiptId) });
    expect(questions()).toEqual(expect.arrayContaining([
      expect.objectContaining({ questionId: first.receiptId, state: "answered", replyReceiptId: answer1.receiptId }),
      expect.objectContaining({ questionId: second.receiptId, state: "answered", replyReceiptId: answer2.receiptId }),
    ]));
    expect(db.pendingMsgCount(surfaceIdentity, target.conversationId)).toBe(2);
    await replying.finish();
    const lane = db.acquireLock(surfaceIdentity, target.conversationId)!;
    for (const [answer, value, question] of [[answer2, "Friday", second], [answer1, "main", first]] as const) {
      const rows = db.claimPendingMsgs(lane);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.scheduledOccurrenceKey).toBe("workstream-collaboration:v1:" + answer.receiptId);
      expect(rows[0]!.prompt).toContain(value);
      expect(authorisedOutwardCollaboration(db, rows[0]!.scheduledOccurrenceKey!, target, rows[0]!.prompt)).toBe(true);
      expect(JSON.parse(db.getEventReceipt(answer.receiptId)!.payload_json)).toMatchObject({ taskId: task.receiptId, questionId: question.receiptId });
      expect(db.completePendingMsgs(lane, [rows[0]!.id])).toBe(true);
    }
    db.unlock(lane);
    expect(db.pendingMsgCount(surfaceIdentity, target.conversationId)).toBe(0);
    expect(listQueuedDisplay(db, unrelated.sessionId)).toEqual([]);
  });

  it("collect(run.started) inserts the run row and start event", async () => {
    const { EventStore } = await import("../src/events/store.js");
    const store = new EventStore(db);
    const { type } = await import("../src/events/types.js");

    const startedEvt = type.runStarted({ runId: "r-1", bot: "claude", chatId: "100", chatKey: "100", command: "claude", cwd: "/", model: null });
    store.collect(startedEvt);

    const run = db.getRun("r-1");
    expect(run).toBeDefined();
    expect(run.run_id).toBe("r-1");
    expect(run.status).toBe("running");

    const events = db.getEventsForRun("r-1");
    expect(events.length).toBe(1);
    expect(events[0].type).toBe("run.started");
  });

  it("admits a fenced outward Run through the same shared EventStore used by messaging", async () => {
    const { EventStore } = await import("../src/events/store.js");
    const { type } = await import("../src/events/types.js");
    const identity = { surfaceIdentity: "acp:outward", chatKey: "workstream-conversation" };
    const store = new EventStore(db, identity);
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    db.runInTransaction(() => {
      store.admitRun("r-acp", identity.chatKey, "claude", { handle: lane, ids: [] });
      expect(db.getRun("r-acp")).toMatchObject({
        run_id: "r-acp", surface_identity: "acp:outward", chat_id: identity.chatKey,
      });
    });
    store.collect(type.runStarted({ runId: "r-acp", bot: "claude", chatId: "workstream-id", chatKey: identity.chatKey, command: "claude", cwd: "/", model: null }));
    store.queueCompleted(type.runCompleted({ runId: "r-acp", bot: "claude", chatId: "workstream-id", chatKey: identity.chatKey, text: "done", sessionId: "native-session" }));
    store.finalize();
    expect(db.getRun("r-acp")).toMatchObject({ status: "done", session_id: "native-session" });
    // A pre-admitted Run still records its first provider start for durable
    // attempt attribution and process-containment evidence.
    expect(db.getEventsForRun("r-acp").map((event) => event.type)).toEqual(["run.started", "run.completed"]);
  });

  it.each(["telegram:interactive", "acp:outward"])("fences final settlement and retires only ordinary wakes on %s", async (surfaceIdentity) => {
    const { EventStore } = await import("../src/events/store.js");
    const { type } = await import("../src/events/types.js");
    const { requestRunContinuation, listRunContinuations } = await import("../src/runContinuation.js");
    const identity = { surfaceIdentity, chatKey: "conversation" };
    const store = new EventStore(db, identity);
    const lane = db.acquireLock(surfaceIdentity, identity.chatKey)!;
    store.admitRun("r-stop", identity.chatKey, "codex", { handle: lane, ids: [] });
    requestRunContinuation(db, {
      originRunId: "r-stop", surfaceIdentity, chatKey: identity.chatKey, provider: "codex",
      afterSeconds: 60, reason: "continue",
      ...(surfaceIdentity === "acp:outward" ? { outwardSessionId: "workstream" } : { delivery: { chatId: "conversation", chatType: "private" } }),
    });
    store.queueCompleted(type.runCompleted({
      runId: "r-stop", bot: "codex", chatId: "conversation", chatKey: identity.chatKey,
      text: "late answer", sessionId: "native",
    }));
    const settle = (runId: string, terminal: Parameters<typeof EventStore.settleAcceptedRun>[1]["terminal"], stopped?: () => string) =>
      EventStore.settleAcceptedRun(db, { lane, runId, pendingIds: [], correlationKeys: [], terminal, stopped });
    // Stop observed inside the settlement transaction outranks a staged completion.
    expect(settle("r-stop", { status: "done", store }, () => "user")).toEqual({ kind: "terminal", status: "cancelled" });
    expect(() => settle("r-stop", { status: "done", store })).toThrow("already settled");
    expect(db.getRun("r-stop")).toMatchObject({ status: "cancelled" });
    expect(db.getEventsForRun("r-stop").some((event) => event.type === "run.completed")).toBe(false);
    expect(listRunContinuations(db, surfaceIdentity)[0]).toMatchObject({ state: "cancelled" });
    await db.settleLaneRun(lane, "r-stop");
    const capacity = new EventStore(db, identity);
    capacity.admitRun("r-capacity", identity.chatKey, "codex", { handle: lane, ids: [] });
    requestRunContinuation(db, { originRunId: "r-capacity", surfaceIdentity, chatKey: identity.chatKey,
      provider: "codex", afterSeconds: 60, reason: "quota", capacityWait: true,
      ...(surfaceIdentity === "acp:outward" ? { outward: { sessionId: "workstream", prompt: "original task", attachmentCount: 0 } }
        : { delivery: { chatId: "conversation", chatType: "private" } }) });
    settle("r-capacity", { status: "failed", reason: "capacity" });
    expect(listRunContinuations(db, surfaceIdentity).find((wait) => wait.id === "r-capacity"))
      .toMatchObject({ state: "pending", capacityWait: true });
  });

  it("keeps each spawned provider process attributable after the run row exists", async () => {
    const { EventStore } = await import("../src/events/store.js");
    const store = new EventStore(db);
    const { type } = await import("../src/events/types.js");
    const start = (process?: { pid: number; startTicks: string }) => type.runStarted({
      runId: "r-p", bot: "codex", chatId: "100", chatKey: "100", command: "codex-acp", cwd: "/", model: null, process,
    });
    store.collect(start({ pid: 41, startTicks: "700" }));
    store.collect(start());
    store.collect(start({ pid: 42, startTicks: "800" }));

    const events = db.getEventsForRun("r-p").map((event) => JSON.parse(event.payload_json));
    expect(events.map((event) => event.process)).toEqual([{ pid: 41, startTicks: "700" }, { pid: 42, startTicks: "800" }]);
  });

  it("persists a topic-qualified chat key for run.started recovery", async () => {
    const { EventStore } = await import("../src/events/store.js");
    const store = new EventStore(db);
    const { type } = await import("../src/events/types.js");

    store.collect(type.runStarted({
      runId: "r-topic-start",
      bot: "claude",
      chatId: "-1004366290625",
      chatKey: "-1004366290625:1458",
      threadId: "1458",
      command: "claude",
      cwd: "/",
      model: null,
    }));

    expect(db.getRun("r-topic-start").chat_id).toBe("-1004366290625:1458");
  });

  it("persists a topic-qualified chat key when a terminal event creates the run", async () => {
    const { EventStore } = await import("../src/events/store.js");
    const store = new EventStore(db);
    const { type } = await import("../src/events/types.js");

    store.collect(type.runFailed({
      runId: "r-topic-terminal",
      bot: "claude",
      chatId: "-1004366290625",
      chatKey: "-1004366290625:3",
      threadId: "3",
      error: "interrupted",
      category: "cli",
    }));

    expect(db.getRun("r-topic-terminal").chat_id).toBe("-1004366290625:3");
  });

  it("collect(run.failed) persists the run and failed event, updates status", async () => {
    const { EventStore } = await import("../src/events/store.js");
    const store = new EventStore(db);
    const { type } = await import("../src/events/types.js");

    const startEvt = type.runStarted({ runId: "r-2", bot: "claude", chatId: "100", chatKey: "100", command: "claude", cwd: "/", model: null });
    const failEvt = type.runFailed({ runId: "r-2", bot: "claude", chatId: "100", chatKey: "100", error: "timeout", category: "timeout" });
    store.collect(startEvt);
    store.collect(failEvt);

    const run = db.getRun("r-2");
    expect(run.status).toBe("running");
    expect(db.getEventsForRun("r-2").some((event) => event.type === "run.failed")).toBe(true);
    store.finalize();
    expect(db.getRun("r-2")).toMatchObject({ status: "failed", error: "timeout" });
  });

  it("collect(run.cancelled) stages until finalize settles the Run", async () => {
    const { EventStore } = await import("../src/events/store.js");
    const store = new EventStore(db);
    const { type } = await import("../src/events/types.js");

    store.collect(type.runStarted({ runId: "r-3", bot: "claude", chatId: "100", chatKey: "100", command: "claude", cwd: "/", model: null }));
    store.collect(type.runCancelled({ runId: "r-3", bot: "claude", chatId: "100", chatKey: "100", reason: "user" }));

    expect(db.getRun("r-3").status).toBe("running");
    store.finalize();
    expect(db.getRun("r-3").status).toBe("cancelled");
    expect(db.getEventsForRun("r-3").some((event) => event.type === "run.cancelled")).toBe(true);
  });

  it("finalize() persists a deferred run.completed event", async () => {
    const { EventStore } = await import("../src/events/store.js");
    const store = new EventStore(db);
    const { type } = await import("../src/events/types.js");

    store.collect(type.runStarted({ runId: "r-4", bot: "claude", chatId: "100", chatKey: "100", command: "claude", cwd: "/", model: null }));
    store.queueCompleted(type.runCompleted({ runId: "r-4", bot: "claude", chatId: "100", chatKey: "100", text: "done", sessionId: "s-1" }));
    store.finalize();

    const run = db.getRun("r-4");
    expect(run.status).toBe("done");
    expect(run.final_text_preview).toBe("done");
    expect(run.session_id).toBe("s-1");
  });

  it("finalize() is a no-op when queueCompleted was never called", async () => {
    const { EventStore } = await import("../src/events/store.js");
    const store = new EventStore(db);
    // Should not throw
    expect(() => store.finalize()).not.toThrow();
  });

  it("collect(run.started) is idempotent — second call is a no-op", async () => {
    const { EventStore } = await import("../src/events/store.js");
    const store = new EventStore(db);
    const { type } = await import("../src/events/types.js");

    const e = type.runStarted({ runId: "r-5", bot: "claude", chatId: "100", chatKey: "100", command: "claude", cwd: "/", model: null });
    store.collect(e);
    store.collect(e); // second call — run already inserted

    expect(db.getEventsForRun("r-5").length).toBe(1);
  });

  it("errors in persistence are swallowed and do not propagate", async () => {
    const { EventStore } = await import("../src/events/store.js");
    const { type } = await import("../src/events/types.js");

    // Close DB so all writes fail
    db.close();
    const store = new EventStore(db);
    const e = type.runStarted({ runId: "r-6", bot: "claude", chatId: "100", chatKey: "100", command: "claude", cwd: "/", model: null });

    expect(() => store.collect(e)).not.toThrow();

    // Reopen to allow cleanup
    db = openDb(dbPath);
  });

  it("collect() warns with the run/chat identifiers (not content) instead of silently dropping the write", async () => {
    const { EventStore } = await import("../src/events/store.js");
    const { type } = await import("../src/events/types.js");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    db.close();
    const store = new EventStore(db);
    const e = type.runStarted({
      runId: "r-topic-swallow",
      bot: "antigravity",
      chatId: "-1004366290625",
      chatKey: "-1004366290625:1458",
      command: "agy",
      cwd: "/",
      model: null,
    });

    store.collect(e);

    expect(warn).toHaveBeenCalledTimes(1);
    const [message] = warn.mock.calls[0];
    expect(message).toContain("r-topic-swallow");
    expect(message).toContain("-1004366290625:1458");

    warn.mockRestore();
    db = openDb(dbPath);
  });

  it("finalize() warns with the run/chat identifiers (not the response text) instead of silently dropping the write", async () => {
    const { EventStore } = await import("../src/events/store.js");
    const { type } = await import("../src/events/types.js");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const store = new EventStore(db);
    store.collect(type.runStarted({
      runId: "r-topic-swallow-finalize",
      bot: "antigravity",
      chatId: "-1004366290625",
      chatKey: "-1004366290625:1458",
      command: "agy",
      cwd: "/",
      model: null,
    }));

    db.close();
    store.queueCompleted(type.runCompleted({
      runId: "r-topic-swallow-finalize",
      bot: "antigravity",
      chatId: "-1004366290625",
      chatKey: "-1004366290625:1458",
      text: "a secret answer that must never reach logs",
      sessionId: null,
    }));
    store.finalize();

    expect(warn).toHaveBeenCalledTimes(1);
    const [message] = warn.mock.calls[0];
    expect(message).toContain("r-topic-swallow-finalize");
    expect(message).toContain("-1004366290625:1458");
    expect(message).not.toContain("secret answer");

    warn.mockRestore();
    db = openDb(dbPath);
  });

  describe("atomicity: run.started and terminal writes cannot land partially", () => {
    it("rolls back insertRun when its paired bridge_events insert fails, instead of leaving an eventless 'running' row", async () => {
      const { EventStore } = await import("../src/events/store.js");
      const { type } = await import("../src/events/types.js");
      const store = new EventStore(db);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const insertEventSpy = vi.spyOn(db, "insertEvent").mockImplementationOnce(() => {
        throw new Error("simulated write failure between insertRun and insertEvent");
      });

      store.collect(type.runStarted({
        runId: "r-atomic-start",
        bot: "antigravity",
        chatId: "-1004366290625",
        chatKey: "-1004366290625:1458",
        command: "agy",
        cwd: "/",
        model: null,
      }));

      // Pre-fix behaviour: insertRun() already committed on its own before
      // insertEvent() threw, leaving a durable 'running' row with no events.
      expect(db.getRun("r-atomic-start")).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);

      insertEventSpy.mockRestore();
      warn.mockRestore();
    });

    it("recovers cleanly on retry after a rolled-back run.started — no leftover row blocks re-insertion", async () => {
      const { EventStore } = await import("../src/events/store.js");
      const { type } = await import("../src/events/types.js");
      const store = new EventStore(db);
      vi.spyOn(console, "warn").mockImplementation(() => {});

      const insertEventSpy = vi.spyOn(db, "insertEvent").mockImplementationOnce(() => {
        throw new Error("simulated write failure");
      });
      const startedEvt = type.runStarted({
        runId: "r-atomic-retry",
        bot: "antigravity",
        chatId: "-1004366290625",
        chatKey: "-1004366290625:1458",
        command: "agy",
        cwd: "/",
        model: null,
      });
      store.collect(startedEvt);
      expect(db.getRun("r-atomic-retry")).toBeUndefined();

      insertEventSpy.mockRestore();
      // A fresh EventStore for the retry, exactly as the engine constructs
      // one per execution attempt — this must not hit a PRIMARY KEY
      // conflict from a half-written row the first attempt left behind.
      const retryStore = new EventStore(db);
      retryStore.collect(startedEvt);

      const run = db.getRun("r-atomic-retry");
      expect(run).toMatchObject({ run_id: "r-atomic-retry", status: "running" });
      expect(db.getEventsForRun("r-atomic-retry")).toHaveLength(1);

      vi.restoreAllMocks();
    });

    it("rolls back the terminal bridge_events insert when the bridge_runs status update throws", async () => {
      const { EventStore } = await import("../src/events/store.js");
      const { type } = await import("../src/events/types.js");
      const store = new EventStore(db);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      store.collect(type.runStarted({
        runId: "r-atomic-terminal",
        bot: "antigravity",
        chatId: "-1004366290625",
        chatKey: "-1004366290625:1458",
        command: "agy",
        cwd: "/",
        model: null,
      }));
      expect(db.getEventsForRun("r-atomic-terminal")).toHaveLength(1);

      const updateSpy = vi.spyOn(db, "updateRunCompleted").mockImplementationOnce(() => {
        throw new Error("simulated status-update failure after the event insert");
      });

      store.queueCompleted(type.runCompleted({
        runId: "r-atomic-terminal",
        bot: "antigravity",
        chatId: "-1004366290625",
        chatKey: "-1004366290625:1458",
        text: "answer",
        sessionId: null,
      }));
      store.finalize();

      expect(db.getEventsForRun("r-atomic-terminal")).toHaveLength(1);
      expect(db.getRun("r-atomic-terminal")).toMatchObject({ status: "running" });
      expect(warn).toHaveBeenCalledTimes(1);

      updateSpy.mockRestore();
      warn.mockRestore();
    });

    it("rolls back the terminal bridge_events insert when the compare-and-swap transition returns false", async () => {
      const { EventStore } = await import("../src/events/store.js");
      const { type } = await import("../src/events/types.js");
      const store = new EventStore(db);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      store.collect(type.runStarted({
        runId: "r-terminal-cas-lost",
        bot: "antigravity",
        chatId: "-1004366290625",
        chatKey: "-1004366290625:1458",
        command: "agy",
        cwd: "/",
        model: null,
      }));
      expect(db.getEventsForRun("r-terminal-cas-lost")).toHaveLength(1);

      const updateSpy = vi.spyOn(db, "updateRunCompleted").mockReturnValueOnce(false);
      store.queueCompleted(type.runCompleted({
        runId: "r-terminal-cas-lost",
        bot: "antigravity",
        chatId: "-1004366290625",
        chatKey: "-1004366290625:1458",
        text: "answer that must not get a terminal event",
        sessionId: null,
      }));
      store.finalize();

      expect(db.getEventsForRun("r-terminal-cas-lost")).toHaveLength(1);
      expect(db.getRun("r-terminal-cas-lost")).toMatchObject({ status: "running" });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("terminal run transition rejected");

      updateSpy.mockRestore();
      warn.mockRestore();
    });
  });

  describe("acp.event", () => {
    it("persists each rich ACP event durably and incrementally, without a run status transition", async () => {
      const { EventStore } = await import("../src/events/store.js");
      const store = new EventStore(db);
      const { type } = await import("../src/events/types.js");

      store.collect(type.runStarted({
        runId: "r-acp-1", bot: "codex", chatId: "1", chatKey: "1", command: "codex-acp", cwd: "/", model: null,
      }));
      store.collect(type.acpEvent({
        runId: "r-acp-1", bot: "codex", chatId: "1", chatKey: "1", sessionId: "acp-sess-1", sessionMode: "load",
        event: { kind: "session_update", channel: "replay", notification: { sessionUpdate: "agent_message_chunk" } },
      }));
      store.collect(type.acpEvent({
        runId: "r-acp-1", bot: "codex", chatId: "1", chatKey: "1", sessionId: "acp-sess-1", sessionMode: "load",
        event: { kind: "session_update", channel: "live", notification: { sessionUpdate: "tool_call" } },
      }));
      store.collect(type.acpEvent({
        runId: "r-acp-1", bot: "codex", chatId: "1", chatKey: "1", sessionId: "acp-sess-1", sessionMode: "load",
        event: { kind: "permission", channel: "live", permissionRequest: { toolCall: { kind: "edit" } }, permissionResponse: { outcome: { outcome: "selected", optionId: "allow" } } },
      }));
      store.collect(type.acpEvent({
        runId: "r-acp-1", bot: "codex", chatId: "1", chatKey: "1", sessionId: "acp-sess-1", sessionMode: "load",
        event: { kind: "stop", channel: "live", stopReason: "end_turn" },
      }));

      expect(db.getRun("r-acp-1").status).toBe("running");
      const events = db.getEventsForRun("r-acp-1");
      expect(events.map((e) => e.type)).toEqual(["run.started", "acp.event", "acp.event", "acp.event", "acp.event"]);
      const retained = events.slice(1).map((e) => JSON.parse(e.payload_json));
      for (const r of retained) expect(r.sessionMode).toBe("load");
      expect(retained.filter((r) => r.event.channel === "replay")).toHaveLength(1);
      expect(retained.filter((r) => r.event.channel === "live")).toHaveLength(3);
      const permission = retained.find((r) => r.event.kind === "permission");
      expect(permission.event.permissionRequest.toolCall.kind).toBe("edit");
      expect(permission.event.permissionResponse.outcome.optionId).toBe("allow");
    });

    it("persists events observed before a mid-turn failure, since each is written as it arrives", async () => {
      const { EventStore } = await import("../src/events/store.js");
      const store = new EventStore(db);
      const { type } = await import("../src/events/types.js");

      store.collect(type.runStarted({
        runId: "r-acp-2", bot: "codex", chatId: "1", chatKey: "1", command: "codex-acp", cwd: "/", model: null,
      }));
      store.collect(type.acpEvent({
        runId: "r-acp-2", bot: "codex", chatId: "1", chatKey: "1", sessionId: "acp-sess-2", sessionMode: "fresh",
        event: { kind: "session_update", channel: "live", notification: { sessionUpdate: "tool_call" } },
      }));
      // The turn then fails (timeout/cancel/crash) before ever reaching a
      // successful end — no run.completed is ever queued for this run.
      store.collect(type.runFailed({
        runId: "r-acp-2", bot: "codex", chatId: "1", chatKey: "1", error: "CLI hard timeout after 1800000ms", category: "timeout",
      }));
      store.finalize();

      const events = db.getEventsForRun("r-acp-2");
      expect(events.map((e) => e.type)).toEqual(["run.started", "acp.event", "run.failed"]);
      expect(db.getRun("r-acp-2").status).toBe("failed");
    });
  });
});
