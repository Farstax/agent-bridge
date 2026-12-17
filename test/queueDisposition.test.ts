import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { EVENT_RECEIPT_CORRELATION_PREFIX } from "../src/interactiveIngress.js";
import { executionLaneCoordinator } from "../src/executionLaneCoordinator.js";
import { augmentQueuedMessages, retireAdmittedMessages, settleQueueCorrelation } from "../src/queueDisposition.js";

describe("uncertain queue dispositions", () => {
  let db: ReturnType<typeof openDb>;
  beforeEach(() => { db = openDb(":memory:"); });
  afterEach(() => { db.close(); });

  it("retains the accepted event payload when a submitted acknowledgement is uncertain", () => {
    const payload = JSON.stringify({ text: "do not lose this instruction" });
    const receipt = db.createEventReceipt({ event_id: "evt", source: "telegram", event_kind: "message",
      idempotency_key: "telegram:evt", received_at: new Date().toISOString(), occurred_at: new Date().toISOString(),
      payload_json: payload, authority_scope: "telegram" });
    db.claimEventReceiptDispatch(receipt.id);

    settleQueueCorrelation(db, `${EVENT_RECEIPT_CORRELATION_PREFIX}${receipt.id}`, {
      status: "uncertain", reason: "steering_unconfirmed", prompt: "do not lose this instruction",
    });

    expect(db.getEventReceiptByIdempotencyKey("telegram:evt")).toMatchObject({ status: "ambiguous", payload_json: payload, error_class: "steering_unconfirmed" });
  });
});

describe("detached steering containment", () => {
  const surface = "telegram:interactive";
  const chatKey = "100:7";
  const key = JSON.stringify([surface, chatKey]);
  let db: ReturnType<typeof openDb>;
  beforeEach(() => { db = openDb(":memory:"); });
  afterEach(() => { db.close(); vi.restoreAllMocks(); });

  it("contains a committed amendment before asynchronous snapshot cleanup can revoke submission authority", async () => {
    const lane = db.acquireLock(surface, chatKey)!;
    db.insertRun("original", { surfaceIdentity: surface, chatKey }, "claude", lane);
    const coordinator = executionLaneCoordinator(db, surface);
    let authorised = true;
    coordinator.setAugmentedTask(key, {
      runId: "original", prompt: "original objective", attachments: [], authorised: () => authorised,
    });
    const id = db.enqueueMsg(surface, chatKey, {
      prompt: "amendment", chatId: 100, chatType: "private",
    });
    let cleanupStarted!: () => void;
    const cleaning = new Promise<void>(resolve => { cleanupStarted = resolve; });
    let finishCleanup!: () => void;
    const cleanupGate = new Promise<void>(resolve => { finishCleanup = resolve; });
    let finishContainment!: () => void;
    const containmentGate = new Promise<void>(resolve => { finishContainment = resolve; });
    const contained = vi.fn();
    const pending = augmentQueuedMessages(db, lane, "original", {
      project: vi.fn(),
      prepareAttachments: async () => ({
        attachments: [],
        cleanup: async committed => {
          expect(committed).toBe(true);
          authorised = false;
          cleanupStarted();
          await cleanupGate;
        },
      }),
      contain: mode => coordinator.requestCancellation(key, mode, () => {}, async record => {
        contained(record.mode);
        await containmentGate;
      }).promise,
    });
    try {
      await cleaning;
      expect(db.getAugmentContext(id)).toEqual({ activePrompt: "original objective" });
      expect(coordinator.getCancellation(key)?.mode).toBe("augment");
      expect(contained).toHaveBeenCalledExactlyOnceWith("augment");
    } finally {
      finishCleanup();
      finishContainment();
      await pending;
    }
    expect(db.getAugmentContext(id)).toEqual({ activePrompt: "original objective" });
    expect(db.pendingMsgCount(surface, chatKey)).toBe(1);
  });

  it.each(["projection", "receipt"] as const)(
    "contains detached execution even when %s settlement rolls back", async (failure) => {
      const lane = db.acquireLock(surface, chatKey)!;
      db.insertRun("original", { surfaceIdentity: surface, chatKey }, "claude", lane);
      const coordinator = executionLaneCoordinator(db, surface);
      coordinator.setAugmentedTask(key, { runId: "original", prompt: "first", attachments: [] });
      const payload = JSON.stringify({ text: "steered instruction" });
      const receipt = db.createEventReceipt({ event_id: "evt", source: "telegram", event_kind: "message",
        idempotency_key: "telegram:evt", received_at: new Date().toISOString(), occurred_at: new Date().toISOString(),
        payload_json: payload, authority_scope: "telegram" });
      db.claimEventReceiptDispatch(receipt.id);
      const correlation = `${EVENT_RECEIPT_CORRELATION_PREFIX}${receipt.id}`;
      const id = db.enqueueMsg(surface, chatKey, {
        prompt: "steered instruction", chatId: 100, chatType: "private", scheduledOccurrenceKey: correlation,
      });
      const steer = vi.fn(async () => ({ outcome: "startedNewTurn" }));
      coordinator.setSteerHandle(key, steer);
      const error = new Error("settlement failed");
      const project = vi.fn();
      if (failure === "projection") project.mockImplementationOnce(() => { throw error; });
      else vi.spyOn(db, "finishEventReceipt").mockImplementationOnce(() => { throw error; });
      const contained = vi.fn();
      const contain = vi.fn((mode: "augment" | "interrupt") => coordinator.requestCancellation(
        key, mode, () => {}, async record => { contained(record.mode); },
      ).promise);
      await expect(augmentQueuedMessages(db, lane, "original", { project, contain })).rejects.toThrow(error);
      expect(contained).toHaveBeenCalledExactlyOnceWith("interrupt");
      expect(db.getPendingAdmission(lane, id)?.steeredRunId).toBe("original");
      const retired = retireAdmittedMessages(db, lane, [{ id, chatKey, prompt: "steered instruction", scheduledOccurrenceKey: correlation }]);
      expect(retired.retired[0]?.disposition.status).toBe("uncertain");
      expect(db.getEventReceiptByIdempotencyKey("telegram:evt")).toMatchObject({
        status: "ambiguous", payload_json: payload, error_class: "steering_interrupted",
      });
      await augmentQueuedMessages(db, lane, "original", { project, contain });
      expect(steer).toHaveBeenCalledExactlyOnceWith("steered instruction");
      expect(db.pendingMsgCount(surface, chatKey)).toBe(0);
    },
  );

  it.each(["revoked authority", "final delivery", "Stop", "successor Run", "successor acquisition"] as const)(
    "contains only the original owner after a detached acknowledgement: %s", async (race) => {
      const lane = db.acquireLock(surface, chatKey)!;
      db.insertRun("original", { surfaceIdentity: surface, chatKey }, "claude", lane);
      const coordinator = executionLaneCoordinator(db, surface);
      let authorised = true;
      coordinator.setAugmentedTask(key, {
        runId: "original", prompt: "first", attachments: [], authorised: () => authorised,
      });
      const payload = JSON.stringify({ text: "steered instruction" });
      const receipt = db.createEventReceipt({ event_id: "evt", source: "telegram", event_kind: "message",
        idempotency_key: "telegram:evt", received_at: new Date().toISOString(), occurred_at: new Date().toISOString(),
        payload_json: payload, authority_scope: "telegram" });
      db.claimEventReceiptDispatch(receipt.id);
      const id = db.enqueueMsg(surface, chatKey, {
        prompt: "steered instruction", chatId: 100, chatType: "private",
        scheduledOccurrenceKey: `${EVENT_RECEIPT_CORRELATION_PREFIX}${receipt.id}`,
      });
      let submitted!: () => void;
      const submission = new Promise<void>(resolve => { submitted = resolve; });
      let acknowledge!: (value: { outcome: string }) => void;
      const acknowledgement = new Promise<{ outcome: string }>(resolve => { acknowledge = resolve; });
      const steer = vi.fn(() => { submitted(); return acknowledgement; });
      coordinator.setSteerHandle(key, steer);
      const project = vi.fn();
      const contained = vi.fn();
      const contain = vi.fn((mode: "augment" | "interrupt") => coordinator.requestCancellation(
        key, mode, () => {}, async (record) => { contained(record.mode); },
      ).promise);
      const pending = augmentQueuedMessages(db, lane, "original", { project, contain });
      await submission;
      expect(db.getPendingAdmission(lane, id)?.steeredRunId).toBe("original");
      if (race === "revoked authority") authorised = false;
      let releaseStop!: () => void;
      if (race === "final delivery") {
        coordinator.setFinalDelivery(key, { promise: Promise.resolve(), release: () => {} });
      } else if (race === "Stop") {
        const stopGate = new Promise<void>(resolve => { releaseStop = resolve; });
        coordinator.requestCancellation(key, "stop", () => {}, async () => { await stopGate; });
      } else if (race === "successor Run" || race === "successor acquisition") {
        db.updateRunCancelled("original", "user");
        await db.settleLaneRun(lane, "original");
        let successor = lane;
        if (race === "successor acquisition") {
          expect(db.unlock(lane)).toBe(true);
          successor = db.acquireLock(surface, chatKey)!;
          expect(successor.acquisitionId).not.toBe(lane.acquisitionId);
        }
        db.insertRun("successor", { surfaceIdentity: surface, chatKey }, "claude", successor);
        coordinator.setAugmentedTask(key, { runId: "successor", prompt: "next", attachments: [] });
      }
      acknowledge({ outcome: "startedNewTurn" });
      await pending;
      if (race === "Stop") {
        const stop = coordinator.getCancellation(key);
        expect(stop?.mode).toBe("stop");
        expect(contained).not.toHaveBeenCalled();
        releaseStop();
        await stop?.promise;
      }
      if (race.startsWith("successor")) {
        expect(contain).not.toHaveBeenCalled();
        expect(db.getRun("successor")?.status).toBe("running");
      } else {
        expect(contain).toHaveBeenCalledExactlyOnceWith("interrupt");
        if (race !== "Stop") expect(contained).toHaveBeenCalledExactlyOnceWith("interrupt");
      }
      expect(project).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ id })]), "uncertain", expect.any(Boolean), undefined);
      expect(steer).toHaveBeenCalledExactlyOnceWith("steered instruction");
      expect(db.pendingMsgCount(surface, chatKey)).toBe(0);
      expect(db.getEventReceiptByIdempotencyKey("telegram:evt")).toMatchObject({
        status: "ambiguous", payload_json: payload, error_class: "steering_unconfirmed",
      });
      // Regaining permission must not resubmit the uncertain instruction.
      authorised = true;
      coordinator.clearFinalDelivery(key);
      await augmentQueuedMessages(db, lane, "original", { project, contain });
      expect(steer).toHaveBeenCalledTimes(1);
    },
  );
});
