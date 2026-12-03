import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { readProcessStartTicks } from "../src/cliSupervisor.js";
import { openDb } from "../src/db.js";
import { OUTWARD_ACP_SURFACE } from "../src/acpServer/recovery.js";
import { currentBootId } from "../src/runOwnedProcesses.js";

describe("outward ACP crash recovery", () => {
  it("retains an unexpired lease and later reconciles only after owner and provider are absent", async () => {
    const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await once(owner, "spawn");
    const ticks = readProcessStartTicks(owner.pid)!;
    expect(ticks).toBeTruthy();
    const db = openDb(":memory:", { ownerProcess: `${currentBootId()}/${owner.pid}/${ticks}`, runId: "lock-owner" });
    try {
      const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:crashed" };
      db.insertRun("provider-run", identity, "codex");
      expect(db.acquireLock(identity.surfaceIdentity, identity.chatKey)).not.toBeNull();
      db.raw.prepare("UPDATE execution_locks SET lease_expires_at = ?").run(new Date(0).toISOString());
      db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);
      expect(db.hasChatLock(identity.chatKey)).toBe(true);
      expect(db.getRun("provider-run").status).toBe("running");
      owner.kill("SIGKILL");
      await once(owner, "exit");
      db.raw.prepare("UPDATE execution_locks SET lease_expires_at = ?").run(new Date(Date.now() + 60_000).toISOString());
      db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);
      expect(db.hasChatLock(identity.chatKey)).toBe(true);
      db.raw.prepare("UPDATE execution_locks SET lease_expires_at = ?").run(new Date(0).toISOString());
      db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);
      expect(db.hasChatLock(identity.chatKey)).toBe(false);
      expect(db.getRun("provider-run").status).toBe("failed");
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) { owner.kill("SIGKILL"); await once(owner, "exit"); }
      db.close();
    }
  });

  it("recovers a contained dead owner with linked and unadmitted queued work without losing either receipt", async () => {
    const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    let db: ReturnType<typeof openDb> | undefined;
    try {
      await once(owner, "spawn");
      const ticks = readProcessStartTicks(owner.pid)!;
      expect(ticks).toBeTruthy();
      db = openDb(":memory:", { ownerProcess: `${currentBootId()}/${owner.pid}/${ticks}`, runId: "dead-owner" });
      const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:queued-crash" };
      const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
      const admitted = db.enqueueMsg(identity.surfaceIdentity, identity.chatKey, {
        prompt: "interrupted objective", chatId: identity.chatKey, chatType: "acp",
      });
      expect(db.claimNextPendingMsg(lane)?.id).toBe(admitted);
      db.runInImmediateTransaction(() => {
        db!.insertRun("interrupted-provider", identity, "codex");
        db!.linkPendingMsgsToRun(lane, [admitted], "interrupted-provider");
      });
      const unadmitted = db.enqueueMsg(identity.surfaceIdentity, identity.chatKey, {
        prompt: "later objective", chatId: identity.chatKey, chatType: "acp",
      });
      db.raw.prepare("UPDATE execution_locks SET lease_expires_at = ?").run(new Date(0).toISOString());
      // Expiry is not containment: the live owner still fences the receipts.
      db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);
      expect(db.hasChatLock(identity.chatKey)).toBe(true);
      expect(db.getRun("interrupted-provider")?.status).toBe("running");
      expect(db.getPendingAdmission(lane, admitted)?.admittedRunId).toBe("interrupted-provider");
      owner.kill("SIGKILL");
      await once(owner, "exit");
      db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);
      expect(db.hasChatLock(identity.chatKey)).toBe(false);
      expect(db.getRun("interrupted-provider")?.status).toBe("failed");
      // Recovery preserves the admitted link and the unrelated new input.
      expect(db.raw.prepare("SELECT id, state, admitted_run_id FROM pending_messages ORDER BY id").all()).toEqual([
        { id: admitted, state: "queued", admitted_run_id: "interrupted-provider" },
        { id: unadmitted, state: "queued", admitted_run_id: null },
      ]);
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) { owner.kill("SIGKILL"); await once(owner, "exit"); }
      db?.close();
    }
  });

  it("finishes a safely released lane when recovery was interrupted before the Run transition", async () => {
    const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    let db: ReturnType<typeof openDb> | undefined;
    try {
      await once(owner, "spawn");
      const ticks = readProcessStartTicks(owner.pid)!;
      expect(ticks).toBeTruthy();
      db = openDb(":memory:", { ownerProcess: `${currentBootId()}/${owner.pid}/${ticks}`, runId: "old-owner" });
      const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:interrupted" };
      expect(db.acquireLock(identity.surfaceIdentity, identity.chatKey)).not.toBeNull();
      db.insertRun("interrupted-provider", identity, "codex");
      db.raw.prepare("UPDATE execution_locks SET lease_expires_at = ?").run(new Date(0).toISOString());
      // An earlier release could delete the lock and die before settling the Run.
      db.raw.prepare("DELETE FROM execution_locks").run();
      owner.kill("SIGKILL");
      await once(owner, "exit");
      db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);
      expect(db.getRun("interrupted-provider").status).toBe("failed");
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) { owner.kill("SIGKILL"); await once(owner, "exit"); }
      db?.close();
    }
  });

  it("keeps unknown legacy ownership fenced", async () => {
    const db = openDb(":memory:", { serviceId: "acp:outward", runId: "legacy", ownerProcess: "unknown-legacy-owner" });
    try {
      db.insertRun("old-provider", { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:old" }, "codex");
      expect(db.acquireLock(OUTWARD_ACP_SURFACE, "acp:old")).not.toBeNull();
      db.raw.prepare("UPDATE execution_locks SET lease_expires_at = ?").run(new Date(0).toISOString());
      db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);
      expect(db.hasChatLock("acp:old")).toBe(true);
      expect(db.getRun("old-provider").status).toBe("running");
    } finally { db.close(); }
  });
  it("provides controlled recovery for legacy locks only at a quiesced rollout boundary", () => {
    const db = openDb(":memory:", { serviceId: "acp:outward", runId: "legacy" });
    try {
      const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:legacy-rollout" };
      db.insertRun("legacy-provider", identity, "codex");
      expect(db.acquireLock(identity.surfaceIdentity, identity.chatKey)).not.toBeNull();
      db.raw.prepare("UPDATE execution_locks SET lease_expires_at = ?").run(new Date(0).toISOString());
      // Connection startup cannot prove that the old process is gone.
      // The administrative, quiesced-rollout owner has a separate audited path.
      const result = db.reconcileControlledRollout({ reason: "operator_verified_quiescence" });
      expect(result.releasedLockCount).toBe(1);
      expect(db.hasChatLock(identity.chatKey)).toBe(false);
      expect(db.getRun("legacy-provider").status).toBe("failed");
    } finally { db.close(); }
  });

});
