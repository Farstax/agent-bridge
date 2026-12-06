import { afterEach, describe, expect, it, vi } from "vitest";
import type { BridgeDb } from "../src/db.js";
import { executionLaneCoordinator } from "../src/executionLaneCoordinator.js";

const LANE = JSON.stringify(["telegram:interactive", "100"]);

afterEach(() => {
  vi.useRealTimers();
});

describe("execution lane coordinator ownership", () => {
  it("shares one coordinator for the same database and surface", () => {
    const db = {} as BridgeDb;

    const first = executionLaneCoordinator(db, "telegram:interactive");
    const second = executionLaneCoordinator(db, "telegram:interactive");

    expect(second).toBe(first);
  });

  it("isolates coordinators across surfaces and database identities", () => {
    const db = {} as BridgeDb;
    const otherDb = {} as BridgeDb;

    const coordinator = executionLaneCoordinator(db, "telegram:interactive");

    expect(executionLaneCoordinator(db, "discord:interactive")).not.toBe(coordinator);
    expect(executionLaneCoordinator(otherDb, "telegram:interactive")).not.toBe(coordinator);
  });

  it("owns shared fence state", () => {
    const db = {} as BridgeDb;
    const coordinator = executionLaneCoordinator(db, "telegram:interactive");
    const sharedView = executionLaneCoordinator(db, "telegram:interactive");

    coordinator.markAborted(LANE);
    coordinator.markResetting(LANE);

    expect(sharedView.isAborted(LANE)).toBe(true);
    expect(sharedView.isResetting(LANE)).toBe(true);

    sharedView.clearAborted(LANE);
    sharedView.clearResetting(LANE);

    expect(coordinator.isAborted(LANE)).toBe(false);
    expect(coordinator.isResetting(LANE)).toBe(false);
  });

  it("ends a steering acknowledgement with its turn, so it cannot reach the next one", async () => {
    const db = {} as BridgeDb;
    const coordinator = executionLaneCoordinator(db, "telegram:interactive");
    const sharedView = executionLaneCoordinator(db, "telegram:interactive");
    expect(coordinator.getSteering(LANE)).toBeUndefined();

    let acknowledge!: (value: { outcome: string }) => void;
    coordinator.setSteerHandle(LANE, () => new Promise((resolve) => { acknowledge = resolve; }));
    const order: string[] = [];
    const submitted = sharedView.steerInOrder(LANE, async () => {
      await sharedView.getSteering(LANE)!.steer("added").catch(() => order.push("lost"));
    });
    const next = sharedView.steerInOrder(LANE, async () => { order.push(sharedView.getSteering(LANE) ? "steerable" : "turn over"); });
    await Promise.resolve();

    // The turn waits for the disposition of what it was sent, never for the RPC.
    await coordinator.clearSteerHandle(LANE);
    expect(order).toEqual(["lost", "turn over"]);
    expect(sharedView.getSteering(LANE)).toBeUndefined();
    acknowledge({ outcome: "injected" });
    await Promise.all([submitted, next]);
    expect(order).toEqual(["lost", "turn over"]);
  });

  it("stops durable recovery when the canonical drainer takes ownership", async () => {
    vi.useFakeTimers();
    const db = {} as BridgeDb;
    const coordinator = executionLaneCoordinator(db, "telegram:interactive");
    const attempt = vi.fn().mockResolvedValue(false);

    coordinator.scheduleRecovery(LANE, 100, attempt);
    coordinator.setDrainer(LANE, { promise: Promise.resolve() });

    await vi.advanceTimersByTimeAsync(200);

    expect(attempt).not.toHaveBeenCalled();
    coordinator.clearDrainer(LANE);
  });
});
