import * as acp from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it, vi } from "vitest";
import { runAcpTurn } from "../src/acp/client.js";
import { CliTimeoutError, ProviderStallError } from "../src/cli.js";
import { classifyProviderError } from "../src/providers/errorClassification.js";
import {
  attachProviderFailureEvidence,
  readProviderFailureEvidence,
  mergeProviderFailureEvidence,
} from "../src/providers/failureEvidence.js";
import { decideProviderRecovery } from "../src/providers/recoveryVerdict.js";
import { MissingRunOutcomeError, RunOutcomeReconciliationError } from "../src/runOutcome.js";
import { MissingAcpAnswerError } from "../src/providers/acpRuntime.js";

const weeklyLimit = "You've hit your weekly limit · resets 11am (Europe/London)";

function tagged(message: string, promptSubmitted: boolean): Error {
  return attachProviderFailureEvidence(new Error(message), { promptSubmitted });
}

describe("Claude weekly limit (2026-10-10 incident)", () => {
  it("is capacity exhausted for Claude by its own pattern, not by another provider's wording", () => {
    expect(classifyProviderError("claude", weeklyLimit).kind).toBe("capacity_exhausted");
  });

  it("requests capacity fallback instead of a same-session generic retry", () => {
    const decision = decideProviderRecovery("claude", tagged(weeklyLimit, true));
    expect(decision.reason).toBe("capacity");
  });
});

describe("provider recovery verdict", () => {
  it("does not import another provider's private capacity wording into the actual provider", () => {
    const error = tagged("Upgrade your plan to continue", false);
    expect(decideProviderRecovery("cursor", error).reason).toBe("capacity");
    expect(decideProviderRecovery("codex", error)).toMatchObject({
      classification: { kind: "unknown" }, reason: "provider_transport_failure",
    });
  });

  it("recognizes genuinely shared capacity wording without a second provider classification", () => {
    expect(classifyProviderError("claude", new Error("session limit reached")).kind).toBe("capacity_exhausted");
    expect(classifyProviderError("codex", new Error("rate limit exceeded")).kind).toBe("capacity_exhausted");
    expect(classifyProviderError("claude", new Error("MODEL_CAPACITY_EXHAUSTED")).kind).toBe("capacity_exhausted");
    for (const provider of ["claude", "agy"] as const) {
      const error = Object.assign(tagged("root capacity rejection", true), { data: { codexErrorInfo: "usageLimitExceeded" } });
      expect(decideProviderRecovery(provider, error).reason).toBe("capacity");
      expect(readProviderFailureEvidence(error)?.promptSubmitted).toBe(true);
    }
    const agyQuota = Object.assign(tagged("Individual quota reached", true), { data: { codexErrorInfo: "usageLimitExceeded" } });
    expect(classifyProviderError("agy", agyQuota)).toMatchObject({ kind: "capacity_exhausted", accountWide: true });
  });
  it("makes an evidenced provider failure eligible for inspection-first recovery", () => {
    expect(decideProviderRecovery("codex", tagged("Internal error: boom", false)))
      .toMatchObject({ reason: "provider_transport_failure" });
    expect(decideProviderRecovery("codex", tagged("Internal error: boom", true)))
      .toMatchObject({ reason: "provider_transport_failure" });
  });

  it("does not fall back on denied tool or repository operations", () => {
    for (const provider of ["claude", "codex", "agy", "grok", "cursor", "opencode", "custom-acp"] as const) {
      for (const message of ["Permission denied", "MCP tool unauthorized"]) {
        const error = attachProviderFailureEvidence(acp.RequestError.internalError({ message }), { promptSubmitted: true });
        expect(decideProviderRecovery(provider, error).reason).toBeNull();
      }
    }
  });

  it("does not route another provider after outcome reconciliation is exhausted", () => {
    const cause = tagged("Individual quota reached", true);
    const wrapped = new RunOutcomeReconciliationError("outcome reconciliation failed", { cause });
    expect(decideProviderRecovery("agy", wrapped)).toMatchObject({
      classification: { kind: "capacity_exhausted" }, reason: null,
    });
    const missing = attachProviderFailureEvidence(new MissingRunOutcomeError("outcome still missing"), { promptSubmitted: true });
    expect(decideProviderRecovery("agy", missing)).toMatchObject({ reason: null });
    expect(decideProviderRecovery("agy", new RunOutcomeReconciliationError("validation-only")).reason).toBeNull();
  });

  it("does not switch providers on an explicit ACP refusal with no answer", () => {
    const refused = attachProviderFailureEvidence(
      new MissingAcpAnswerError("agy", "live text", "session", "refusal"), { promptSubmitted: true },
    );
    expect(decideProviderRecovery("agy", refused).reason).toBeNull();
  });

  it("never treats an untagged unknown error as a provider failure", () => {
    expect(decideProviderRecovery("codex", new Error("Internal error: boom")).reason).toBeNull();
    expect(decideProviderRecovery("codex", new Error("ordinary repository failure")).reason).toBeNull();
  });

  it("does not recover a Bridge-local error even when its text matches a provider classification or prior attempt", () => {
    const earlier = readProviderFailureEvidence(tagged("earlier provider failure", true));
    for (const message of ["ECONNRESET writing receipt", "permission denied storing history", "ENOENT removing artifact", "usage limit reached in local validation"]) {
      const local = new Error(message);
      expect(decideProviderRecovery("codex", local)).toMatchObject({
        reason: null,
      });
    }
    const hook = new Error("permission denied");
    hook.name = "PostExecutionHookError";
    expect(decideProviderRecovery("codex", hook).reason).toBeNull();
  });

  it("does not treat host execution-slot exhaustion as provider capacity fallback (#1151)", () => {
    const error = new Error("all provider execution slots are occupied");
    error.name = "ProviderExecutionCapacityError";
    expect(decideProviderRecovery("codex", error)).toMatchObject({
      reason: null,
    });
  });

  it("does not route wrapped host contention even if it carries submission evidence", () => {
    for (const name of ["ProviderExecutionCapacityError", "WorkspaceLockBusyError", "LostExecutionLeaseError"]) {
      const cause = tagged("permission denied", true);
      cause.name = name;
      expect(decideProviderRecovery("codex", new RunOutcomeReconciliationError("reconciliation failed", { cause })))
        .toMatchObject({ reason: null });
    }
  });

  it("keeps submission evidence monotonic across attempts of the same admitted action", () => {
    const laterSetupFailure = tagged("Internal error: setup failed", false);
    const earlier = readProviderFailureEvidence(tagged("first attempt died", true));
    expect(mergeProviderFailureEvidence(earlier, readProviderFailureEvidence(laterSetupFailure))?.promptSubmitted).toBe(true);
    expect(decideProviderRecovery("codex", laterSetupFailure).reason).toBe("provider_transport_failure");
  });

  it("preserves the existing categorical routes regardless of submission evidence", () => {
    expect(decideProviderRecovery("codex", tagged("usage limit reached", true)).reason).toBe("capacity");
    expect(decideProviderRecovery("claude", tagged("Failed to authenticate", true)).reason).toBe("auth_required");
    expect(decideProviderRecovery("claude", tagged("model \"x\" not found", true)).reason).toBe("capacity");
    expect(decideProviderRecovery("codex", tagged("socket hang up", true)).reason).toBe("provider_transport_failure");
    expect(decideProviderRecovery("codex", new ProviderStallError("stalled")))
      .toMatchObject({ reason: "provider_stall" });
    expect(decideProviderRecovery("codex", new CliTimeoutError("t", "hard")).reason).toBeNull();
    expect(decideProviderRecovery("codex", attachProviderFailureEvidence(new CliTimeoutError("t", "hard"), { promptSubmitted: false })).reason)
      .toBe("provider_transport_failure");
    expect(decideProviderRecovery("codex", attachProviderFailureEvidence(new CliTimeoutError("t", "hard"), { promptSubmitted: true })).reason)
      .toBe("provider_transport_failure");
    expect(decideProviderRecovery("codex", tagged("spawn agent ENOENT", false)).reason).toBe("provider_unavailable");
  });

  it("keeps Claude OAuth refresh contention transient and eligible for fallback", () => {
    const decision = decideProviderRecovery(
      "claude",
      tagged("Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh.", false),
    );
    expect(decision.classification.kind).toBe("transient");
    expect(decision.reason).toBe("provider_transport_failure");
  });
});

describe("ACP prompt submission evidence", () => {
  it("reports submission immediately before session/prompt and not when setup fails first", async () => {
    const submitted = vi.fn();
    const peer = acp.agent({ name: "evidence-agent" })
      .onRequest(acp.methods.agent.initialize, async () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {},
      }))
      .onRequest(acp.methods.agent.session.new, async () => ({ sessionId: "evidence-session" }))
      .onRequest(acp.methods.agent.session.prompt, async () => ({ stopReason: "end_turn" }));
    await runAcpTurn({
      peer,
      cwd: process.cwd(),
      conversationId: "c",
      runId: "r",
      prompt: "hi",
      executionMode: "trusted",
      onPromptSubmitted: submitted,
    } as any);
    expect(submitted).toHaveBeenCalledTimes(1);

    const setupFails = vi.fn();
    const failing = acp.agent({ name: "setup-failure-agent" })
      .onRequest(acp.methods.agent.initialize, async () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {},
      }))
      .onRequest(acp.methods.agent.session.new, async () => { throw new Error("session setup exploded"); });
    await expect(runAcpTurn({
      peer: failing,
      cwd: process.cwd(),
      conversationId: "c",
      runId: "r2",
      prompt: "hi",
      executionMode: "trusted",
      onPromptSubmitted: setupFails,
    } as any)).rejects.toThrow();
    expect(setupFails).not.toHaveBeenCalled();
  });
});
