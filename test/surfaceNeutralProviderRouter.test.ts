import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginExecutionLifecycle, completeExecutionLifecycle, runSupervisedProcess } from "../src/cliSupervisor.js";
import { openDb } from "../src/db.js";
import { createSurfaceNeutralProviderRouter } from "../src/surfaceNeutralProviderRouter.js";
import { recordRunOutcome } from "../src/runOutcome.js";
import { attachProviderFailureEvidence } from "../src/providers/failureEvidence.js";
import { listRunContinuations, requestRunContinuation } from "../src/runContinuation.js";
import type { BotKind } from "../src/types.js";

function event(input: any, type: string, extra: Record<string, unknown> = {}) {
  return {
    type,
    version: 1,
    id: `${type}-${Math.random()}`,
    runId: input.runId,
    timestamp: new Date().toISOString(),
    bot: input.eventContext.bot,
    chatId: input.eventContext.chatId,
    ...extra,
  } as any;
}

function turnInput(collect: (event: any) => void, onProviderExecutionStarted = vi.fn()) {
  return {
    prompt: "bounded work",
    sessionId: null,
    chatId: 0,
    chatKey: "autonomous:episode-1",
    laneHandle: {} as any,
    runId: "run-1",
    eventContext: {
      runId: "run-1",
      bot: "claude" as const,
      chatId: "autonomous:episode-1",
      serviceId: "test",
      acquisitionId: "test",
    },
    collect,
    onProviderExecutionStarted,
  };
}

describe("surface-neutral provider attempt isolation", () => {
  it("does not restart a capacity inspection whose durable allowance was consumed", async () => {
    const db = openDb(":memory:");
    const execute = vi.fn(async () => ({ text: "must not run", sessionId: "unexpected" }));
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: "acp:outward", initialProvider: "codex", providerChain: ["codex"],
      engineForProvider: () => ({ executeSurfaceNeutralTurn: execute }),
    });
    try {
      await expect(router.executeSurfaceNeutralTurn({ ...turnInput(vi.fn()), reconciliation: { used: true, requiresInspection: true } })).rejects.toThrow(/inspection allowance was already consumed/);
      expect(execute).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it.each(["provider fallback", "fresh session"] as const)("allows recovery while a detached tool outlives the provider on %s", async (mode) => {
    vi.stubEnv("AGENT_BRIDGE_KILL_GRACE_MS", "100");
    const root = mkdtempSync(join(tmpdir(), "router-containment-"));
    const db = openDb(":memory:");
    const identity = { surfaceIdentity: "acp:outward", chatKey: "acp:retry-contained" };
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    const runId = randomUUID();
    db.insertRun(runId, identity, "claude", lane);
    let pid = 0; let observed = false; let hold = true; let attempts = 0;
    const realKill = process.kill.bind(process);
    const spy = vi.spyOn(process, "kill").mockImplementation(((target: number, signal?: any) => {
      if (hold && target === pid && signal !== 0) { observed = true; return true; }
      return realKill(target, signal);
    }) as typeof process.kill);
    const alive = () => {
      try { return !/^[ZX]/.test(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]); }
      catch { return false; }
    };
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: identity.surfaceIdentity, initialProvider: "claude",
      providerChain: mode === "provider fallback" ? ["claude", "codex"] : ["claude"],
      engineForProvider: () => ({
        executeSurfaceNeutralTurn: async (input: any) => {
          const token = beginExecutionLifecycle(identity.chatKey, lane);
          try {
            attempts += 1;
            const options = { chatId: identity.chatKey, eventContext: input.eventContext, onEvent: input.collect, bypassWorkspaceLock: true };
            if (attempts === 1) {
              const command = "const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',env:{}});console.log(c.pid);c.unref()";
              pid = Number((await runSupervisedProcess(process.execPath, ["-e", command], root, options)).stdout);
              throw attachProviderFailureEvidence(new Error(mode === "provider fallback" ? "rate limit capacity exhausted" : "ECONNRESET"), { promptSubmitted: true });
            }
            expect(alive()).toBe(true);
            await runSupervisedProcess(process.execPath, ["-e", "console.log('next')"], root, options);
            return { text: "done", sessionId: "native" };
          } finally { completeExecutionLifecycle(identity.chatKey, token); }
        },
      }) as any,
    });
    const work = router.executeSurfaceNeutralTurn({
      ...turnInput(vi.fn()), runId, chatId: "s", chatKey: identity.chatKey, laneHandle: lane,
      eventContext: { runId, bot: "claude", chatId: "s", chatKey: identity.chatKey, acquisitionId: lane.acquisitionId },
    });
    void work.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(attempts).toBeGreaterThan(1), { timeout: 5_000 });
      expect(observed).toBe(false);
      hold = false;
      await expect(work).resolves.toMatchObject({ text: "done" });
      expect(attempts).toBe(2);
      expect(alive()).toBe(true);
    } finally {
      hold = false; spy.mockRestore();
      if (pid && alive()) { try { realKill(pid, "SIGKILL"); } catch {} }
      await work.catch(() => undefined);
      vi.unstubAllEnvs(); db.close(); rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("keeps only the final same-provider attempt and publishes its parsed completion", async () => {
    const db = openDb(":memory:");
    const collected: any[] = [];
    const attemptBoundary = vi.fn();
    const engine = {
      executeSurfaceNeutralTurn: vi.fn(async (input: any) => {
        input.collect(event(input, "run.started", { model: "claude-primary", command: "claude", cwd: "/tmp" }));
        input.collect(event(input, "run.failed", { error: "capacity", category: "cli" }));
        input.collect(event(input, "run.started", { model: "claude-fallback", command: "claude", cwd: "/tmp" }));
        input.collect(event(input, "run.completed", { text: "raw provider envelope", sessionId: null }));
        return { text: "parsed fallback answer", sessionId: "session-2" };
      }),
    };
    const router = createSurfaceNeutralProviderRouter({
      db,
      surfaceIdentity: "autonomous",
      initialProvider: "claude",
      providerChain: ["claude"],
      engineForProvider: () => engine as any,
    });

    try {
      const result = await router.executeSurfaceNeutralTurn(turnInput((value) => collected.push(value), attemptBoundary));
      expect(result).toEqual({ text: "parsed fallback answer", sessionId: "session-2" });
      expect(attemptBoundary).toHaveBeenCalledTimes(2);
      expect(collected.map((value) => value.type)).toEqual(["run.started", "run.completed"]);
      expect(collected[0].model).toBe("claude-fallback");
      expect(collected[1]).toMatchObject({ text: "parsed fallback answer", sessionId: "session-2" });
    } finally {
      db.close();
    }
  });

  it("discards an exhausted CLI terminal event before advancing to the next provider", async () => {
    const db = openDb(":memory:");
    const collected: any[] = [];
    const attemptBoundary = vi.fn();
    const claude = {
      executeSurfaceNeutralTurn: vi.fn(async (input: any) => {
        input.collect(event(input, "run.started", { model: "claude", command: "claude", cwd: "/tmp" }));
        input.collect(event(input, "run.failed", { error: "rate limit capacity exhausted", category: "cli" }));
        throw attachProviderFailureEvidence(new Error("rate limit capacity exhausted"), { promptSubmitted: true });
      }),
    };
    const codex = {
      executeSurfaceNeutralTurn: vi.fn(async (input: any) => {
        input.collect(event(input, "run.started", { model: "codex", command: "codex", cwd: "/tmp" }));
        input.collect(event(input, "run.completed", { text: "raw codex envelope", sessionId: null }));
        return { text: "authoritative codex answer", sessionId: "codex-session" };
      }),
    };
    const engines: Record<BotKind, any> = { claude, codex, antigravity: codex };
    const router = createSurfaceNeutralProviderRouter({
      db,
      surfaceIdentity: "autonomous",
      initialProvider: "claude",
      providerChain: ["claude", "codex"],
      engineForProvider: (provider) => engines[provider],
    });

    try {
      const result = await router.executeSurfaceNeutralTurn(turnInput((value) => collected.push(value), attemptBoundary));
      expect(result.text).toBe("authoritative codex answer");
      expect(claude.executeSurfaceNeutralTurn).toHaveBeenCalledOnce();
      expect(codex.executeSurfaceNeutralTurn).toHaveBeenCalledOnce();
      expect(attemptBoundary).toHaveBeenCalledTimes(2);
      expect(collected.map((value) => value.type)).toEqual(["run.started", "run.completed"]);
      expect(collected[0].bot).toBe("codex");
      expect(collected[1]).toMatchObject({ bot: "codex", text: "authoritative codex answer", sessionId: "codex-session" });
    } finally {
      db.close();
    }
  });


  it("reports only real cross-provider transitions, in order, with classified reasons", async () => {
    const db = openDb(":memory:");
    const recovery = vi.fn();
    const attempts: BotKind[] = [];
    const failures: Partial<Record<BotKind, string>> = {
      claude: "rate limit capacity exhausted",
      codex: "authentication required",
    };
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: "autonomous", initialProvider: "claude", providerChain: ["claude", "codex", "grok"],
      engineForProvider: (provider) => ({
        executeSurfaceNeutralTurn: async () => {
          attempts.push(provider);
          if (failures[provider]) throw attachProviderFailureEvidence(new Error(failures[provider]), { promptSubmitted: false });
          return { text: "done", sessionId: "grok-session" };
        },
      }) as any,
    });
    try {
      await expect(router.executeSurfaceNeutralTurn({
        ...turnInput(vi.fn()), onProviderRecoveryDecision: recovery,
      })).resolves.toMatchObject({ text: "done" });
      expect(attempts).toEqual(["claude", "codex", "grok"]);
      expect(recovery.mock.calls).toEqual([
        ["capacity", false, { fromProvider: "claude", toProvider: "codex" }],
        ["auth_required", false, { fromProvider: "codex", toProvider: "grok" }],
      ]);
    } finally { db.close(); }
  });

  it("fences the durable provider before a native fallback outcome helper runs", async () => {
    const db = openDb(":memory:");
    const chatKey = "acp:fallback-provider-fence";
    const identity = { surfaceIdentity: "acp:outward", chatKey };
    db.insertRun("fenced-run", identity, "claude");
    const lane = db.acquireLock(identity.surfaceIdentity, chatKey, false);
    expect(lane).not.toBeNull();
    const seen: string[] = [];
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: identity.surfaceIdentity,
      initialProvider: "claude", providerChain: ["claude", "codex"],
      engineForProvider: (provider) => ({
        executeSurfaceNeutralTurn: vi.fn(async (input: any) => {
          seen.push(provider);
          expect(db.getRun(input.runId).bot).toBe(provider);
          if (provider === "claude") {
            recordRunOutcome(db, {
              runId: input.runId, surfaceIdentity: identity.surfaceIdentity,
              chatKey, provider, status: "continue", detail: "stale capacity wait",
              lock: { serviceId: lane!.serviceId, runId: lane!.runId, acquisitionId: lane!.acquisitionId },
            });
            requestRunContinuation(db, {
              originRunId: input.runId, ...identity, provider,
              reason: "stale capacity wait", afterSeconds: 5, outwardSessionId: "workstream",
            });
            throw attachProviderFailureEvidence(new Error("usage limit reached"), { promptSubmitted: true });
          }
          recordRunOutcome(db, {
            runId: input.runId, surfaceIdentity: identity.surfaceIdentity,
            chatKey, provider, status: "complete", detail: "verified",
            lock: { serviceId: lane!.serviceId, runId: lane!.runId, acquisitionId: lane!.acquisitionId },
          });
          return { text: "finished with native outcome", sessionId: "codex-session", stopReason: "end_turn" };
        }),
      }) as any,
    });
    try {
      const input = { ...turnInput(vi.fn()), chatKey, runId: "fenced-run", laneHandle: lane! };
      await router.executeSurfaceNeutralTurn(input);
      expect(seen).toEqual(["claude", "codex"]);
      expect(db.getRun("fenced-run")).toMatchObject({
        bot: "codex", outcome_status: "complete", outcome_detail: "verified",
      });
      expect(listRunContinuations(db, identity.surfaceIdentity)).toEqual([
        expect.objectContaining({ state: "cancelled", reason: "stale capacity wait" }),
      ]);
    } finally {
      db.unlock(lane!);
      db.close();
    }
  });

  it("preserves a matching durable ordinary wake after a provider transport failure", async () => {
    const db = openDb(":memory:");
    const identity = { surfaceIdentity: "acp:outward", chatKey: "acp:committed-wake" };
    db.insertRun("wake-run", identity, "codex");
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey, false)!;
    const seen: BotKind[] = [];
    const router = createSurfaceNeutralProviderRouter({
      db, ...{ surfaceIdentity: identity.surfaceIdentity }, initialProvider: "codex", providerChain: ["codex", "claude"],
      engineForProvider: (provider) => ({
        executeSurfaceNeutralTurn: async () => {
          seen.push(provider);
          recordRunOutcome(db, {
            runId: "wake-run", ...identity, provider, status: "continue", detail: "verify result",
            lock: { serviceId: lane.serviceId, runId: lane.runId, acquisitionId: lane.acquisitionId },
          });
          requestRunContinuation(db, {
            originRunId: "wake-run", ...identity, provider, reason: "verify result",
            afterSeconds: 5, outwardSessionId: "workstream",
          });
          throw attachProviderFailureEvidence(new Error("ECONNRESET"), { promptSubmitted: true, sessionId: "native" });
        },
      }) as any,
    });
    try {
      await expect(router.executeSurfaceNeutralTurn({
        ...turnInput(vi.fn()), runId: "wake-run", chatKey: identity.chatKey,
        ordinaryWorkstreamId: "workstream", laneHandle: lane,
      })).rejects.toThrow("ECONNRESET");
      expect(seen).toEqual(["codex"]);
      expect(db.getRun("wake-run").outcome_status).toBe("continue");
      expect(listRunContinuations(db, identity.surfaceIdentity)).toEqual([
        expect.objectContaining({ state: "pending", reason: "verify result" }),
      ]);
    } finally { db.unlock(lane); db.close(); }
  });

  for (const status of ["complete", "blocked"] as const) {
  it(`does not abandon an authoritative ${status} outcome when the provider fails`, async () => {
    const db = openDb(":memory:");
    const identity = { surfaceIdentity: "acp:outward", chatKey: "autonomous:episode-1" };
    db.insertRun("run-1", identity, "claude");
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey);
    expect(lane).not.toBeNull();
    recordRunOutcome(db, {
      runId: "run-1", surfaceIdentity: identity.surfaceIdentity, chatKey: identity.chatKey,
      provider: "claude", status, detail: "verified",
      lock: { serviceId: lane!.serviceId, runId: lane!.runId, acquisitionId: lane!.acquisitionId },
    });
    const next = vi.fn(async () => ({ text: "must not run", sessionId: "s" }));
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: identity.surfaceIdentity, initialProvider: "claude",
      providerChain: ["claude", "codex"],
      engineForProvider: (provider) => provider === "claude"
        ? { executeSurfaceNeutralTurn: async () => {
          throw attachProviderFailureEvidence(new Error("missing final answer"), { promptSubmitted: true });
        } } as any
        : { executeSurfaceNeutralTurn: next } as any,
    });
    try {
      await expect(router.executeSurfaceNeutralTurn({ ...turnInput(vi.fn()), laneHandle: lane! })).rejects.toThrow();
      expect(db.getRun("run-1").outcome_status).toBe(status);
      expect(next).not.toHaveBeenCalled();
    } finally { db.unlock(lane!); db.close(); }
  });
  }

  it("preserves the final provider failure when no fallback remains", async () => {
    const db = openDb(":memory:");
    const collected: any[] = [];
    const engine = {
      executeSurfaceNeutralTurn: vi.fn(async (input: any) => {
        input.collect(event(input, "run.started", { model: "claude", command: "claude", cwd: "/tmp" }));
        input.collect(event(input, "run.failed", { error: "rate limit capacity exhausted", category: "cli" }));
        throw attachProviderFailureEvidence(new Error("rate limit capacity exhausted"), { promptSubmitted: true });
      }),
    };
    const router = createSurfaceNeutralProviderRouter({
      db,
      surfaceIdentity: "autonomous",
      initialProvider: "claude",
      providerChain: ["claude"],
      engineForProvider: () => engine as any,
    });

    try {
      await expect(router.executeSurfaceNeutralTurn(turnInput((value) => collected.push(value)))).rejects.toThrow("rate limit capacity exhausted");
      expect(collected.map((value) => value.type)).toEqual(["run.started", "run.failed"]);
    } finally {
      db.close();
    }
  });
});


describe("two-stage provider recovery (#1281)", () => {
  it("lets another provider perform inspection-first recovery when the same-provider recovery never submitted", async () => {
    const db = openDb(":memory:");
    const attempts: Array<{ provider: BotKind; prompt: string }> = [];
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: "acp:outward", initialProvider: "codex", providerChain: ["codex", "claude", "grok"],
      engineForProvider: (provider) => ({
        executeSurfaceNeutralTurn: async (input: any) => {
          attempts.push({ provider, prompt: input.prompt });
          if (attempts.length === 1) {
            throw attachProviderFailureEvidence(new Error("socket hang up after tool"), { promptSubmitted: true });
          }
          if (attempts.length === 2) {
            const setup = new Error("provider failed before session/prompt submission");
            setup.name = "AcpSystemError";
            throw attachProviderFailureEvidence(setup, { promptSubmitted: false });
          }
          return { text: "reconciled existing work", sessionId: "claude-fresh" };
        },
      }) as any,
    });
    try {
      const result = await router.executeSurfaceNeutralTurn(turnInput(vi.fn()));
      expect(result.text).toBe("reconciled existing work");
      expect(attempts.map(({ provider }) => provider)).toEqual(["codex", "codex", "claude"]);
      expect(attempts[2].prompt).toContain("Inspect previous tool actions");
      expect(attempts[2].prompt).toContain("socket hang up after tool");
    } finally { db.close(); }
  });

  it("retains the first failure context across a bounded proven pre-submission recovery", async () => {
    const db = openDb(":memory:");
    let promptForThirdProvider = "";
    let failures = 0;
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: "acp:outward", initialProvider: "codex",
      providerChain: ["codex", "claude", "grok"],
      engineForProvider: (provider) => ({
        executeSurfaceNeutralTurn: async (input: any) => {
          if (provider === "grok") {
            promptForThirdProvider = input.prompt;
            return { text: "finished", sessionId: "grok-fresh" };
          }
          const error = new Error("AcpSystemError: failure-" + (++failures));
          error.name = "AcpSystemError";
          throw attachProviderFailureEvidence(error, { promptSubmitted: false });
        },
      }) as any,
    });
    try {
      await router.executeSurfaceNeutralTurn(turnInput(vi.fn()));
      expect(failures).toBe(4);
      expect(promptForThirdProvider).toContain("failure-1");
      expect(promptForThirdProvider).toContain("failure-4");
    } finally { db.close(); }
  });

  it("recovers on the same provider with a fresh inspection-first session before any fallback", async () => {
    const db = openDb(":memory:");
    const attempts: Array<{ provider: BotKind; fresh: boolean | undefined; bound: boolean | undefined; prompt: string }> = [];
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: "acp:outward", initialProvider: "codex", providerChain: ["codex", "claude"],
      engineForProvider: (provider) => ({
        executeSurfaceNeutralTurn: async (input: any) => {
          attempts.push({ provider, fresh: input.freshProviderSession, bound: input.requireBoundProviderSession, prompt: input.prompt });
          if (attempts.length === 1) {
            const error = new Error("AcpSystemError: resumed session failed after tools");
            error.name = "AcpSystemError";
            throw attachProviderFailureEvidence(error, { promptSubmitted: true });
          }
          return { text: "verified unfinished work", sessionId: "codex-new-native-session" };
        },
      }) as any,
    });
    try {
      const result = await router.executeSurfaceNeutralTurn({
        ...turnInput(vi.fn()), requireBoundProviderSession: true,
      });
      expect(result.sessionId).toBe("codex-new-native-session");
      expect(attempts.map((entry) => entry.provider)).toEqual(["codex", "codex"]);
      expect(attempts.map((entry) => entry.bound)).toEqual([true, false]);
      expect(attempts[1].fresh).toBe(true);
      expect(attempts[1].prompt).toContain("AcpSystemError");
      expect(attempts[1].prompt).toContain("Inspect previous tool actions");
    } finally { db.close(); }
  });

  it("stops after one inspection-first attempt for a possibly executed objective", async () => {
    const db = openDb(":memory:");
    const toolsAlreadyPerformed = Array.from({ length: 9 }, (_, n) => `existing-tool-${n + 1}`);
    const attempts: Array<{ provider: BotKind; fresh: boolean | undefined; bound: boolean | undefined; prompt: string }> = [];
    const transitions = vi.fn();
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: "acp:outward", initialProvider: "codex", providerChain: ["codex", "claude"],
      engineForProvider: (provider) => ({
        executeSurfaceNeutralTurn: async (input: any) => {
          attempts.push({ provider, fresh: input.freshProviderSession, bound: input.requireBoundProviderSession, prompt: input.prompt });
          if (provider === "codex") {
            const error = new Error("AcpSystemError: interrupted after tool activity");
            error.name = "AcpSystemError";
            throw attachProviderFailureEvidence(error, { promptSubmitted: true });
          }
          expect(input.prompt).toContain("Inspect previous tool actions");
          // Existing tool effects are inspected, not blindly emitted again.
          expect(toolsAlreadyPerformed).toHaveLength(9);
          return { text: "remaining work verified", sessionId: "claude-native-session" };
        },
      }) as any,
    });
    try {
      await expect(router.executeSurfaceNeutralTurn({
        ...turnInput(vi.fn()), requireBoundProviderSession: true, onProviderRecoveryDecision: transitions,
      })).rejects.toThrow(/intent remains unresolved/i);
      expect(attempts.map((item) => item.provider)).toEqual(["codex", "codex"]);
      expect(attempts.map((item) => item.fresh)).toEqual([false, true]);
      expect(attempts.map((item) => item.bound)).toEqual([true, false]);
      expect(attempts[1].prompt).toContain("AcpSystemError");
      expect(transitions).toHaveBeenCalledWith(null, false);
    } finally { db.close(); }
  });

  it("does not transfer the original Codex session requirement when Codex is unavailable at admission", async () => {
    const db = openDb(":memory:");
    const attempts: Array<{ provider: BotKind; bound: boolean | undefined; fresh: boolean | undefined }> = [];
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: "acp:outward",
      initialProvider: "codex", providerChain: ["codex", "claude"],
      isProviderAvailable: (provider) => provider === "claude",
      engineForProvider: (provider) => ({
        executeSurfaceNeutralTurn: async (input: any) => {
          attempts.push({ provider, bound: input.requireBoundProviderSession, fresh: input.freshProviderSession });
          return { text: "completed by Claude", sessionId: "claude-own-session" };
        },
      }) as any,
    });
    try {
      await expect(router.executeSurfaceNeutralTurn({
        ...turnInput(vi.fn()), requireBoundProviderSession: true,
      })).resolves.toMatchObject({ sessionId: "claude-own-session" });
      expect(attempts).toEqual([{ provider: "claude", bound: false, fresh: true }]);
    } finally { db.close(); }
  });

  it("does not route an explicit refusal, local unknown error, or Stop through another provider", async () => {
    for (const errorType of ["refusal", "local", "local-auth", "local-capacity", "local-transport", "stop"] as const) {
      const db = openDb(":memory:");
      const seen: BotKind[] = [];
      const router = createSurfaceNeutralProviderRouter({
        db, surfaceIdentity: "acp:outward", initialProvider: "codex", providerChain: ["codex", "claude"],
        engineForProvider: (provider) => ({
          executeSurfaceNeutralTurn: async () => {
            seen.push(provider);
            if (errorType === "refusal") {
              const refused = new Error("provider refused the request");
              refused.name = "MissingAcpAnswerError";
              (refused as Error & { stopReason?: string }).stopReason = "refusal";
              throw attachProviderFailureEvidence(refused, { promptSubmitted: true });
            }
            if (errorType === "stop") throw attachProviderFailureEvidence(new Error("socket hang up"), { promptSubmitted: true });
            if (errorType === "local-auth") throw new Error("permission denied storing result");
            if (errorType === "local-capacity") throw new Error("usage limit reached in local validation");
            if (errorType === "local-transport") throw new Error("ECONNRESET storing receipt");
            throw new Error("ordinary repository exception");
          },
        }) as any,
      });
      try {
        await expect(router.executeSurfaceNeutralTurn({
          ...turnInput(vi.fn()), mayContinueRecovery: () => errorType !== "stop" || seen.length === 0,
        })).rejects.toThrow();
        expect(seen).toEqual(["codex"]);
      } finally { db.close(); }
    }
  });

  it("does not dispatch a selected provider after authority is lost during selection", async () => {
    const db = openDb(":memory:");
    let allowed = true;
    const execute = vi.fn(async () => ({ text: "must not run", sessionId: "unexpected" }));
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: "autonomous", initialProvider: "codex", providerChain: ["codex", "claude"],
      engineForProvider: () => {
        allowed = false;
        return { executeSurfaceNeutralTurn: execute };
      },
    });
    try {
      await expect(router.executeSurfaceNeutralTurn({
        ...turnInput(vi.fn()), mayContinueRecovery: () => allowed,
      })).rejects.toThrow(/recovery authority lost/);
      expect(execute).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("a single-provider Workstream still bounds recovery and has no unauthorised fallback", async () => {
    const db = openDb(":memory:");
    const attempts: string[] = [];
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: "acp:outward", initialProvider: "codex", providerChain: ["codex"],
      engineForProvider: () => ({
        executeSurfaceNeutralTurn: async (input: any) => {
          attempts.push(input.freshProviderSession ? "fresh" : "bound");
          throw attachProviderFailureEvidence(new Error("AcpSystemError"), { promptSubmitted: true });
        },
      }) as any,
    });
    try {
      await expect(router.executeSurfaceNeutralTurn(turnInput(vi.fn()))).rejects.toThrow("AcpSystemError");
      expect(attempts).toEqual(["bound", "fresh"]);
    } finally { db.close(); }
  });
});

describe("surface-neutral provider availability (#954)", () => {
  function routerWith(chain: BotKind[], available: () => Set<string>, failures: Record<string, Error> = {}, onAttempt: (provider: string) => void = () => {}) {
    const db = openDb(":memory:");
    const calls: string[] = [];
    const router = createSurfaceNeutralProviderRouter({
      db,
      surfaceIdentity: "acp:availability",
      initialProvider: chain[0],
      providerChain: chain,
      isProviderAvailable: (provider) => available().has(provider),
      engineForProvider: (provider) => ({
        executeSurfaceNeutralTurn: vi.fn(async () => {
          calls.push(provider);
          onAttempt(provider);
          if (failures[provider]) throw attachProviderFailureEvidence(failures[provider], { promptSubmitted: false });
          return { text: `${provider} answer`, sessionId: provider };
        }),
      }) as any,
    });
    return { db, router, calls };
  }
  const input = () => turnInput(vi.fn());

  it("starts at the first routeable provider when the head is unavailable", async () => {
    const { db, router, calls } = routerWith(["codex", "claude", "grok"], () => new Set(["claude", "grok"]));
    try {
      expect((await router.executeSurfaceNeutralTurn(input() as any)).text).toBe("claude answer");
      expect(calls).toEqual(["claude"]);
    } finally { db.close(); }
  });

  it("skips a provider that becomes unavailable after initial selection", async () => {
    const db = openDb(":memory:");
    let codexChecks = 0;
    const attempts: string[] = [];
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: "acp:availability-race", initialProvider: "codex", providerChain: ["codex", "claude"],
      isProviderAvailable: (provider) => provider === "claude" || ++codexChecks === 1,
      engineForProvider: (provider) => ({
        executeSurfaceNeutralTurn: async () => { attempts.push(provider); return { text: "answer", sessionId: "claude-session" }; },
      }) as any,
    });
    try {
      await expect(router.executeSurfaceNeutralTurn({
        ...input(), requireBoundProviderSession: true,
      } as any)).resolves.toMatchObject({ sessionId: "claude-session" });
      expect(attempts).toEqual(["claude"]);
    } finally { db.close(); }
  });

  it.each([false, true])("inspects AGY partial work through Claude when Codex is known exhausted (native preflight=%s)", async (nativePreflight) => {
    const db = openDb(":memory:");
    const identity = { surfaceIdentity: "acp:outward", chatKey: "agy-quota" };
    const runId = "agy-quota-run";
    db.insertRun(runId, identity, "antigravity");
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey, false)!;
    const calls: string[] = [];
    const effects: string[] = [];
    const reconciliation = { used: false };
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: identity.surfaceIdentity,
      initialProvider: "antigravity", providerChain: ["antigravity", "codex", "claude"],
      isProviderAvailable: provider => nativePreflight || provider !== "codex",
      engineForProvider: provider => ({
        executeSurfaceNeutralTurn: async (turn: any) => {
          calls.push(provider);
          expect(turn.runId).toBe(runId);
          expect(db.getRun(runId).bot).toBe(provider);
          if (provider === "antigravity") {
            effects.push("step one");
            throw attachProviderFailureEvidence(new Error("Individual quota reached. Please upgrade your subscription to increase your limits."), { promptSubmitted: true });
          }
          expect(turn.prompt).toContain("Inspect earlier tool effects");
          expect(effects).toEqual(["step one"]);
          expect(reconciliation.used).toBe(false);
          if (provider === "codex") {
            const error = attachProviderFailureEvidence(new Error("Codex usage limit reached before prompt submission"), { promptSubmitted: false });
            expect(turn.reportProviderFailure(error, null).recoverable).toBe(true);
            throw error;
          }
          effects.push("step two");
          recordRunOutcome(db, {
            runId, ...identity, provider, status: "complete", detail: "verified both steps",
            lock: { serviceId: lane.serviceId, runId: lane.runId, acquisitionId: lane.acquisitionId },
          });
          return { text: "Verified both steps", sessionId: "claude-session", stopReason: "end_turn" };
        },
      }) as any,
    });
    try {
      const result = await router.executeSurfaceNeutralTurn({
        ...turnInput(vi.fn()), ...identity, runId, laneHandle: lane, reconciliation,
      });
      expect(result.text).toBe("Verified both steps");
      expect(calls).toEqual(nativePreflight ? ["antigravity", "codex", "claude"] : ["antigravity", "claude"]);
      expect(effects).toEqual(["step one", "step two"]);
      expect(reconciliation.used).toBe(true);
      expect(db.getRun(runId)).toMatchObject({ bot: "claude", outcome_status: "complete" });
    } finally { db.unlock(lane); db.close(); }
  });

  it.each([false, true])("does not infer Codex rejection non-execution from quota wording (submitted=%s)", async (promptSubmitted) => {
    const db = openDb(":memory:");
    const calls: string[] = [];
    const reconciliation = { used: false };
    const router = createSurfaceNeutralProviderRouter({
      db, surfaceIdentity: "acp:outward", initialProvider: "antigravity",
      providerChain: ["antigravity", "codex", "claude"],
      engineForProvider: provider => ({
        executeSurfaceNeutralTurn: async (turn: any) => {
          calls.push(provider);
          if (provider === "antigravity") throw attachProviderFailureEvidence(
            new Error("Individual quota reached. Please upgrade your subscription to increase your limits."),
            { promptSubmitted: true },
          );
          expect(turn.prompt).toContain("Inspect earlier tool effects");
          if (provider === "codex") throw attachProviderFailureEvidence(
            new Error("usage limit reached"), { promptSubmitted },
          );
          return { text: "verified remainder", sessionId: "claude-session" };
        },
      }) as any,
    });
    try {
      const result = router.executeSurfaceNeutralTurn({ ...input(), reconciliation });
      if (promptSubmitted) {
        await expect(result).rejects.toThrow(/intent remains unresolved/i);
        expect(calls).toEqual(["antigravity", "codex"]);
      } else {
        await expect(result).resolves.toMatchObject({ text: "verified remainder" });
        expect(calls).toEqual(["antigravity", "codex", "claude"]);
      }
      expect(reconciliation.used).toBe(true);
    } finally { db.close(); }
  });

  it("skips an unavailable middle provider after a capacity failure", async () => {
    const { db, router, calls } = routerWith(
      ["codex", "claude", "grok"],
      () => new Set(["codex", "grok"]),
      { codex: new Error("usage limit reached") },
    );
    try {
      expect((await router.executeSurfaceNeutralTurn(input() as any)).text).toBe("grok answer");
      expect(calls).toEqual(["codex", "grok"]);
    } finally { db.close(); }
  });

  it("re-evaluates availability between attempts", async () => {
    let available = new Set(["codex", "claude", "grok"]);
    const { db, router, calls } = routerWith(
      ["codex", "claude", "grok"],
      () => available,
      { codex: new Error("usage limit reached") },
      (provider) => {
        // claude becomes unrouteable while the head provider is failing.
        if (provider === "codex") available = new Set(["codex", "grok"]);
      },
    );
    try {
      expect((await router.executeSurfaceNeutralTurn(input() as any)).text).toBe("grok answer");
      expect(calls).toEqual(["codex", "grok"]);
    } finally { db.close(); }
  });

  it("tries a newly available earlier provider once instead of skipping it on fallback", async () => {
    let available = new Set(["claude", "grok"]);
    const { db, router, calls } = routerWith(
      ["codex", "claude", "grok"], () => available,
      { claude: new Error("usage limit reached") },
      (provider) => { if (provider === "claude") available = new Set(["codex", "claude", "grok"]); },
    );
    try {
      expect((await router.executeSurfaceNeutralTurn(input() as any)).text).toBe("codex answer");
      expect(calls).toEqual(["claude", "codex"]);
    } finally { db.close(); }
  });

  it("fails clearly without invoking any provider when none is routeable", async () => {
    const { db, router, calls } = routerWith(["codex", "claude"], () => new Set());
    try {
      await expect(router.executeSurfaceNeutralTurn(input() as any)).rejects.toThrow(/no available provider/);
      expect(calls).toEqual([]);
    } finally { db.close(); }
  });

  it("never advertises an unavailable head as nextProvider before the first turn (#1114)", () => {
    const { router } = routerWith(["codex", "claude"], () => new Set(["claude"]));
    // No turn has executed yet for this chat — codex (the configured head)
    // is unavailable. A status/list read must not advertise an unroutable
    // provider as what the next turn will use.
    expect(router.activeProvider("autonomous:episode-1")).toBe("claude");
  });

  it("does not loop on an exhausted chain", async () => {
    const { db, router, calls } = routerWith(
      ["codex", "claude"],
      () => new Set(["codex", "claude"]),
      { codex: new Error("usage limit reached"), claude: new Error("usage limit reached") },
    );
    try {
      await expect(router.executeSurfaceNeutralTurn(input() as any)).rejects.toThrow(/usage limit/);
      expect(calls).toEqual(["codex", "claude"]);
    } finally { db.close(); }
  });

  it("a concurrent read-only status peek does not cause fallback to skip the failed provider's successor (#1114 P0)", async () => {
    // Reproduces the Desk regression: a status/list poll calls
    // router.activeProvider() (read-only by contract) while codex is still
    // executing. If that peek mutates shared per-chat routing state, the
    // subsequent capacity failure advances from the peek's mutated index
    // instead of from codex's own attempt, and skips claude entirely.
    let codexAvailable = true;
    const chatKey = "autonomous:episode-1";
    const { db, router, calls } = routerWith(
      ["codex", "claude"],
      () => new Set(["codex", "claude"].filter((provider) => provider !== "codex" || codexAvailable)),
      { codex: new Error("usage limit reached") },
      (provider) => {
        if (provider === "codex") {
          codexAvailable = false;
          router.activeProvider(chatKey);
        }
      },
    );
    try {
      expect((await router.executeSurfaceNeutralTurn(input() as any)).text).toBe("claude answer");
      expect(calls).toEqual(["codex", "claude"]);
    } finally { db.close(); }
  });
});
