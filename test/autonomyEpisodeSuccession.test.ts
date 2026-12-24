import { attachProviderFailureEvidence } from "../src/providers/failureEvidence.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { renderAgentBridgeContext } from "../src/contextCommand.js";
import { AutonomyController } from "../src/autonomyController.js";
import { matchAutonomousTelegramSupervisorReply } from "../src/autonomyTelegram.js";
import {
  createAutonomousGoalIfNoneActive,
  recordAutonomousSupervisorMessageId,
} from "../src/autonomousGoalRuntime.js";
import { resolveAutonomyRuntimeConfig } from "../src/config.js";

function autonomyDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "autonomy-successor-"));
  writeFileSync(join(dir, "AUTONOMY.md"), "Keep making useful progress toward the durable goal.\n", "utf8");
  return dir;
}

function dispositionCommand(prompt: string): string {
  const prefix = "Autonomy disposition command: ";
  const line = prompt.split("\n").find((candidate) => candidate.startsWith(prefix));
  if (!line) throw new Error("missing autonomy disposition command");
  return JSON.parse(line.slice(prefix.length)) as string;
}

function dispositionEngine(disposition: "continue" | "done" | "blocked", notify = false, text = "bounded result") {
  return {
    executeSurfaceNeutralTurn: vi.fn(async (input: any) => {
      input.onProviderExecutionStarted?.();
      execFileSync(dispositionCommand(input.prompt), [...(disposition === "blocked" ? ["blocked", "authority"] : [disposition]), ...(notify ? ["--notify"] : [])], { stdio: "pipe" });
      return { text, sessionId: null } as any;
    }),
  };
}

function continuingEngine(notify = false) {
  return dispositionEngine("continue", notify, "More useful work remains.");
}

async function eventually(check: () => boolean, attempts = 80): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition did not become true");
}

describe("bounded autonomous Episode succession (#512)", () => {
  it("recovers retained predecessor evidence only in its authorized successor", async () => {
    const dir = autonomyDir();
    const dbPath = join(dir, "autonomy.sqlite");
    const db = openDb(dbPath, { serviceId: "evidence-successor", runId: "test-process" });
    const first = dispositionEngine("continue", false, "x".repeat(4100) + "predecessor fact");
    let call = 0;
    let previousRun = "";
    let recovered = "";
    let list = "";
    let prompt = "";
    const engine = { executeSurfaceNeutralTurn: vi.fn(async input => {
      call++;
      if (call === 1) previousRun = input.runId;
      else {
        prompt = input.prompt;
        const env = { AGENT_BRIDGE_CONTEXT_DB: dbPath, AGENT_BRIDGE_CHAT_KEY: input.chatKey, AGENT_BRIDGE_SURFACE_IDENTITY: "autonomous", AGENT_BRIDGE_RUN_ID: input.runId, AGENT_BRIDGE_LOCK_SERVICE_ID: input.laneHandle.serviceId, AGENT_BRIDGE_LOCK_RUN_ID: input.laneHandle.runId, AGENT_BRIDGE_LOCK_ACQUISITION_ID: input.laneHandle.acquisitionId };
        list = renderAgentBridgeContext(["--evidence"], env);
        recovered = renderAgentBridgeContext(["--evidence", previousRun, "--offset", "4000"], env);
      }
      return first.executeSurfaceNeutralTurn(input);
    }) };
    const controller = new AutonomyController({ db, autonomyDir: dir, maxCycles: 1, requireEpisodeApproval: false, maxEpisodesPerDay: 2, engineForBot: () => engine as any });
    try {
      await controller.start({ bot: "claude" });
      await eventually(() => call === 2 && controller.status().state === "terminal");
      expect(prompt).not.toContain("predecessor fact");
      expect(prompt).toContain("--evidence");
      expect(list).toContain(previousRun);
      expect(recovered).toContain("predecessor fact");
      expect(call).toBe(2);
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("parses approval policy and daily Episode ceiling while preserving conservative defaults", () => {
    const enabled = resolveAutonomyRuntimeConfig({
      AGENT_BRIDGE_AUTONOMY_DIR: "/tmp/autonomy",
      AGENT_BRIDGE_AUTONOMY_DB_PATH: "/tmp/autonomy.sqlite",
      AGENT_BRIDGE_AUTONOMY_MAX_CYCLES: "7",
      AGENT_BRIDGE_AUTONOMY_REQUIRE_EPISODE_APPROVAL: "false",
      AGENT_BRIDGE_AUTONOMY_MAX_EPISODES_PER_DAY: "2",
    }) as any;

    expect(enabled).toMatchObject({
      enabled: true,
      maxCycles: 7,
      requireEpisodeApproval: false,
      maxEpisodesPerDay: 2,
    });

    const defaults = resolveAutonomyRuntimeConfig({
      AGENT_BRIDGE_AUTONOMY_DIR: "/tmp/autonomy",
      AGENT_BRIDGE_AUTONOMY_DB_PATH: "/tmp/autonomy.sqlite",
    }) as any;
    expect(defaults.requireEpisodeApproval).toBe(true);
    expect(defaults.maxEpisodesPerDay).toBeGreaterThan(0);

    expect(() => resolveAutonomyRuntimeConfig({
      AGENT_BRIDGE_AUTONOMY_DIR: "/tmp/autonomy",
      AGENT_BRIDGE_AUTONOMY_DB_PATH: "/tmp/autonomy.sqlite",
      AGENT_BRIDGE_AUTONOMY_REQUIRE_EPISODE_APPROVAL: "sometimes",
    })).toThrow(/must be true or false/);
    expect(() => resolveAutonomyRuntimeConfig({
      AGENT_BRIDGE_AUTONOMY_DIR: "/tmp/autonomy",
      AGENT_BRIDGE_AUTONOMY_DB_PATH: "/tmp/autonomy.sqlite",
      AGENT_BRIDGE_AUTONOMY_MAX_EPISODES_PER_DAY: "0",
    })).toThrow(/positive integer/);
  });

  it("creates one automatic successor after a final continue and stops at the daily Episode ceiling", async () => {
    const dir = autonomyDir();
    const dbPath = join(dir, "autonomy.sqlite");
    const db = openDb(dbPath, { serviceId: "test-autonomy-successor", runId: "process-1" });
    const engine = continuingEngine();
    const controller = new AutonomyController({
      db,
      autonomyDir: dir,
      maxCycles: 1,
      requireEpisodeApproval: false,
      maxEpisodesPerDay: 2,
      engineForBot: () => engine as any,
    });

    await controller.start({ bot: "claude" });
    await eventually(() => (db.raw.prepare("SELECT COUNT(*) AS count FROM autonomous_goals").get() as any).count === 2);
    await eventually(() => (db.raw.prepare("SELECT COUNT(*) AS count FROM autonomous_goals WHERE status = 'active'").get() as any).count === 0);

    const rows = db.raw.prepare("SELECT status, cycle FROM autonomous_goals ORDER BY created_at, goal_id").all() as Array<{ status: string; cycle: number }>;
    expect(rows).toEqual([
      { status: "budget_exhausted", cycle: 1 },
      { status: "budget_exhausted", cycle: 1 },
    ]);
    expect(engine.executeSurfaceNeutralTurn).toHaveBeenCalledTimes(2);
    expect(controller.statusText()).toContain("Episodes today 2/2");

    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps terminal replies immutable, captures guidance, and injects it once into the successor", async () => {
    const dir = autonomyDir();
    const dbPath = join(dir, "autonomy.sqlite");
    const db = openDb(dbPath, { serviceId: "test-autonomy-reply", runId: "process-2" });
    const engine = continuingEngine(true);
    const deliver = vi.fn().mockResolvedValue(77);
    const controller = new AutonomyController({
      db,
      autonomyDir: dir,
      maxCycles: 1,
      requireEpisodeApproval: true,
      maxEpisodesPerDay: 3,
      engineForBot: () => engine as any,
      deliverSupervisorMessage: deliver,
    });

    const started = await controller.start({
      bot: "claude",
      supervisorRoute: { surface: "telegram", address: "123", identity: "42", thread: "9" },
    });
    await eventually(() => controller.status().state === "terminal");
    await eventually(() => deliver.mock.calls.length === 1);

    const matched = matchAutonomousTelegramSupervisorReply(db, {
      message_id: 88,
      chat: { id: 123, type: "supergroup" },
      from: { id: 42, first_name: "Owner" },
      message_thread_id: 9,
      text: "For the next Episode, prioritise the release blocker first.",
      reply_to_message: { message_id: 77 },
    } as any)!;

    expect(matched).toMatchObject({
      goalId: started.goal.goalId,
      phase: "successor",
      text: "For the next Episode, prioritise the release blocker first.",
    });
    expect(controller.recordSupervisorInput(matched)).toBe(false);
    expect(controller.status()).toMatchObject({ state: "terminal", goal: { goalId: started.goal.goalId, status: "budget_exhausted" } });

    const successor = await controller.start({ bot: "claude" });
    expect(successor.created).toBe(true);
    await eventually(() => engine.executeSurfaceNeutralTurn.mock.calls.length === 2);
    const successorPrompt = engine.executeSurfaceNeutralTurn.mock.calls[1][0].prompt as string;
    expect(successorPrompt).toContain("Supervisor input since previous cycle: For the next Episode, prioritise the release blocker first.");

    const copied = db.raw.prepare("SELECT COUNT(*) AS count FROM event_receipts WHERE source = 'autonomous' AND event_kind = 'supervisor_input' AND status <> 'received'").get() as { count: number };
    expect(copied.count).toBe(1);

    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps predecessor terminal replies stale once a successor is active", () => {
    const dir = autonomyDir();
    const db = openDb(join(dir, "autonomy.sqlite"), { serviceId: "test-autonomy-terminal-reply", runId: "process-terminal-reply" });
    const route = { surface: "telegram", address: "123", identity: "42", thread: "9" };

    const predecessor = createAutonomousGoalIfNoneActive(db, {
      goalId: "episode-predecessor",
      prompt: "Episode predecessor",
      constraints: ["same authority"],
      bot: "claude",
      maxCycles: 1,
      supervisorRoute: route,
    });
    recordAutonomousSupervisorMessageId(db, predecessor.goal.goalId, 77);
    db.raw.prepare("UPDATE autonomous_goals SET status = 'budget_exhausted' WHERE goal_id = ?").run(predecessor.goal.goalId);

    const successor = createAutonomousGoalIfNoneActive(db, {
      goalId: "episode-successor",
      prompt: "Episode successor",
      constraints: ["same authority"],
      bot: "claude",
      maxCycles: 1,
      supervisorRoute: route,
    });
    recordAutonomousSupervisorMessageId(db, successor.goal.goalId, 99);

    const staleReply = matchAutonomousTelegramSupervisorReply(db, {
      message_id: 88,
      chat: { id: 123, type: "supergroup" },
      from: { id: 42, first_name: "Owner" },
      message_thread_id: 9,
      text: "Use this guidance for the next Episode.",
      reply_to_message: { message_id: 77 },
    } as any);
    expect(staleReply).toBeNull();

    const activeReply = matchAutonomousTelegramSupervisorReply(db, {
      message_id: 100,
      chat: { id: 123, type: "supergroup" },
      from: { id: 42, first_name: "Owner" },
      message_thread_id: 9,
      text: "This belongs to the active Episode.",
      reply_to_message: { message_id: 99 },
    } as any);
    expect(activeReply).toMatchObject({ goalId: successor.goal.goalId, phase: "active" });

    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reuses the configured CLI fallback chain without creating another Episode or Cycle", async () => {
    const dir = autonomyDir();
    const dbPath = join(dir, "autonomy.sqlite");
    const db = openDb(dbPath, { serviceId: "test-autonomy-fallback", runId: "process-3" });
    const claims: any[] = [];
    const observe = (input: any) => {
      const claim = input.executionCapacityClaim;
      expect(claim).toBeDefined();
      expect(claim.executionId).toBe(input.runId);
      expect(db.executionCapacityCount()).toBe(1);
      expect(db.acquireExecutionCapacity(1, "competitor", "competitor")).toBeNull();
      expect(db.raw.prepare("SELECT claim_id, execution_id FROM execution_capacity_claims").all())
        .toEqual([{ claim_id: claim.claimId, execution_id: input.runId }]);
      claims.push(claim);
    };
    const claude = { executeSurfaceNeutralTurn: vi.fn(async (input: any) => { observe(input); throw attachProviderFailureEvidence(new Error("usage limit reached"), { promptSubmitted: false }); }) };
    const codex = dispositionEngine("done", false, "fallback completed the work");
    const complete = codex.executeSurfaceNeutralTurn.getMockImplementation()!;
    codex.executeSurfaceNeutralTurn.mockImplementation(async (input: any) => { observe(input); return complete(input); });
    const controller = new AutonomyController({
      db, maxConcurrentExecutions: 1, executionCapacityDb: db,
      autonomyDir: dir,
      maxCycles: 3,
      requireEpisodeApproval: true,
      maxEpisodesPerDay: 3,
      providerChain: ["claude", "codex"],
      engineForBot: (bot) => (bot === "claude" ? claude : codex) as any,
    });

    const started = await controller.start({ bot: "claude" });
    await eventually(() => controller.status().state === "terminal");

    expect(claude.executeSurfaceNeutralTurn).toHaveBeenCalledTimes(1);
    expect(codex.executeSurfaceNeutralTurn).toHaveBeenCalledTimes(1);
    expect(controller.status()).toMatchObject({ state: "terminal", goal: { goalId: started.goal.goalId, status: "complete", cycle: 1 } });
    expect((db.raw.prepare("SELECT COUNT(*) AS count FROM autonomous_goals").get() as any).count).toBe(1);
    expect((db.raw.prepare("SELECT COUNT(*) AS count FROM bridge_runs").get() as any).count).toBe(1);

    expect(claims).toHaveLength(2);
    expect(claims[1]).toEqual(claims[0]);
    expect(db.executionCapacityCount()).toBe(0);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not inherit a failed preferred provider's disposition into a successful fallback", async () => {
    const dir = autonomyDir();
    const db = openDb(join(dir, "autonomy.sqlite"), { serviceId: "test-autonomy-fallback-disposition", runId: "process-fallback-disposition" });
    const claude = {
      executeSurfaceNeutralTurn: vi.fn(async (input: any) => {
        input.onProviderExecutionStarted?.();
        execFileSync(dispositionCommand(input.prompt), ["continue"], { stdio: "pipe" });
        throw attachProviderFailureEvidence(new Error("usage limit reached"), { promptSubmitted: true });
      }),
    };
    const codex = {
      executeSurfaceNeutralTurn: vi.fn(async (input: any) => {
        input.onProviderExecutionStarted?.();
        return { text: "fallback succeeded without disposition", sessionId: null } as any;
      }),
    };
    const controller = new AutonomyController({
      db,
      autonomyDir: dir,
      maxCycles: 3,
      requireEpisodeApproval: true,
      maxEpisodesPerDay: 3,
      providerChain: ["claude", "codex"],
      engineForBot: (bot) => (bot === "claude" ? claude : codex) as any,
    });

    const started = await controller.start({ bot: "claude" });
    await eventually(() => controller.status().state === "terminal");

    // Each undeclared fallback Run is retried by a recovery cycle until the bound.
    expect(claude.executeSurfaceNeutralTurn).toHaveBeenCalledTimes(1);
    expect(codex.executeSurfaceNeutralTurn).toHaveBeenCalledTimes(3);
    expect(controller.status()).toMatchObject({ state: "terminal", goal: { goalId: started.goal.goalId, status: "budget_exhausted", cycle: 3 } });
    const run = db.raw.prepare("SELECT status, error FROM bridge_runs ORDER BY started_at DESC LIMIT 1").get() as { status: string; error: string | null };
    expect(run).toEqual({ status: "failed", error: "missing_autonomy_disposition" });

    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("resets disposition on every same-provider run.started attempt", async () => {
    const dir = autonomyDir();
    const db = openDb(join(dir, "autonomy.sqlite"), { serviceId: "test-autonomy-model-fallback-disposition", runId: "process-model-fallback-disposition" });
    const engine = {
      executeSurfaceNeutralTurn: vi.fn(async (input: any) => {
        const started = (id: string) => ({
          type: "run.started" as const,
          version: 1 as const,
          id,
          runId: input.runId,
          timestamp: new Date().toISOString(),
          bot: input.eventContext.bot,
          chatId: input.eventContext.chatId,
          threadId: input.eventContext.threadId,
          model: null,
          command: "test-provider",
          cwd: process.cwd(),
        });
        input.collect(started("attempt-1"));
        execFileSync(dispositionCommand(input.prompt), ["continue"], { stdio: "pipe" });
        // Same-provider model fallback/fresh retry starts another actual CLI
        // process under the same Run. Its run.started boundary must invalidate
        // the failed attempt's lifecycle decision.
        input.collect(started("attempt-2"));
        return { text: "fallback attempt succeeded without disposition", sessionId: null } as any;
      }),
    };
    const controller = new AutonomyController({
      db,
      autonomyDir: dir,
      maxCycles: 3,
      requireEpisodeApproval: true,
      maxEpisodesPerDay: 3,
      providerChain: ["claude"],
      engineForBot: () => engine as any,
    });

    const started = await controller.start({ bot: "claude" });
    await eventually(() => controller.status().state === "terminal");

    expect(engine.executeSurfaceNeutralTurn).toHaveBeenCalledTimes(3);
    expect(controller.status()).toMatchObject({ state: "terminal", goal: { goalId: started.goal.goalId, status: "budget_exhausted", cycle: 3 } });
    const run = db.raw.prepare("SELECT status, error FROM bridge_runs ORDER BY started_at DESC LIMIT 1").get() as { status: string; error: string | null };
    expect(run).toEqual({ status: "failed", error: "missing_autonomy_disposition" });

    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
