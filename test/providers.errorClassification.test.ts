import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it } from "vitest";
import {
  classifyAnyProviderError,
  classifyProviderError,
  isFallbackEligibleProviderError,
  isRetryEligibleProviderError,
} from "../src/providers/errorClassification.js";
import { isProviderFallbackEligibleError } from "../src/providers/fallbackEligibility.js";
import { getNextFallbackModel, isCapacityExhaustedError } from "../src/cli.js";

describe("provider error classification", () => {
  it("classifies the pinned OpenCode ACP model error and OpenRouter quota and auth failures", () => {
    expect(classifyProviderError("opencode", RequestError.invalidParams(
      { providerId: "openrouter", modelId: "openrouter/example/model:free" },
      "model not found: openrouter/example/model:free",
    )).kind).toBe("model_unavailable");
    expect(classifyProviderError("opencode", new Error("rate limit exceeded (429)")).kind).toBe("capacity_exhausted");
    expect(classifyProviderError("opencode", new Error("provider authentication required")).kind).toBe("auth_required");
  });

  it("does not treat Claude OAuth refresh contention as a verified auth failure", () => {
    const contention = new Error(
      "Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh.",
    );
    expect(classifyProviderError("claude", contention).kind).toBe("transient");
  });

  it("treats a verified Claude auth failure as an auth failure", () => {
    const authRequired = new Error("Authentication required: please log in");
    expect(classifyProviderError("claude", authRequired).kind).toBe("auth_required");
  });


  it("does not interpret ordinary permission errors as provider sign-in failures", () => {
    for (const provider of ["claude", "codex", "agy", "grok", "cursor", "opencode", "custom-acp"] as const) {
      for (const message of ["permission denied", "MCP tool: unauthorized", "repository access unauthorized"]) {
        expect(classifyProviderError(provider, RequestError.internalError({ message })).kind).not.toBe("auth_required");
      }
      expect(classifyProviderError(provider, new Error("HTTP 401 Unauthorized")).kind).toBe("auth_required");
      expect(classifyProviderError(provider, new RequestError(RequestError.authRequired().code, "Provider rejected credentials")).kind).toBe("auth_required");
    }
  });

  it("classifies Codex's in-band 'model is at capacity' systemError as transient, not capacity_exhausted", () => {
    // src/acp/client.ts's AcpSystemError for a threadStatus.type === "systemError"
    // notification -- a generic backend hiccup, distinct from Codex's own
    // "usageLimited"/"budgetLimited" thread status or "usageLimitExceeded"
    // codexErrorInfo (both genuinely capacity_exhausted, tested above/below).
    // Reproduced manually against the same model seconds after the incident;
    // it worked normally, confirming this was never real usage exhaustion.
    expect(classifyProviderError("codex", new Error("Selected model is at capacity. Please try a different model."))).toMatchObject({
      kind: "transient",
    });
  });

  it("does not leak Codex's 'model is at capacity' transient wording into other providers' classification", () => {
    // The pattern's justification (Codex's own systemError vs. usageLimited
    // thread-status distinction) is Codex-ACP-specific; it must be scoped to
    // codex, not the shared TRANSIENT_PATTERNS list every provider checks.
    for (const providerId of ["claude", "grok", "cursor", "agy", "custom-acp"] as const) {
      expect(classifyProviderError(providerId, new Error("Selected model is at capacity. Please try a different model.")).kind)
        .not.toBe("transient");
    }
  });

  it("classifies Agy's in-band 'could not find doneCh for checkpoint' text as transient", () => {
    // src/acp/client.ts's inBandFailureTextDiagnostic throws AcpSystemError
    // when Agy reports a corrupted resumed-session checkpoint as ordinary
    // assistant text (no structural threadStatus marker). A fresh session on
    // the same account recovers (observed in production), so this is
    // transient, not fatal/auth/capacity.
    expect(classifyProviderError("agy", new Error("Agent execution error: could not find doneCh for checkpoint")))
      .toMatchObject({ kind: "transient" });
  });

  it("does not leak Agy's checkpoint-corruption wording into other providers' classification", () => {
    for (const providerId of ["codex", "claude", "grok", "cursor", "custom-acp"] as const) {
      expect(classifyProviderError(providerId, new Error("Agent execution error: could not find doneCh for checkpoint")).kind)
        .not.toBe("transient");
    }
  });

  it("classifies Codex capacity and model-unavailable messages", () => {
    expect(classifyProviderError("codex", new Error("MODEL_CAPACITY_EXHAUSTED"))).toMatchObject({
      kind: "capacity_exhausted",
    });
    expect(classifyProviderError("codex", new Error("rateLimitExceeded: please retry later"))).toMatchObject({
      kind: "capacity_exhausted",
    });
    expect(classifyProviderError("codex", new Error('Error: Model "glm-5.2-fp8" not found.'))).toMatchObject({
      kind: "model_unavailable",
    });
    // Real claude CLI json-mode 404 for an unknown/unauthorized model.
    expect(classifyProviderError("claude", new Error('CLI exited with code 1: {"type":"result","is_error":true,"api_error_status":404,"result":"There\'s an issue with the selected model (claude-smoke-nonexistent-model). It may not exist or you may not have access to it."}'))).toMatchObject({
      kind: "model_unavailable",
    });
  });

  it("classifies Agy/Antigravity usage exhaustion messages", () => {
    expect(classifyProviderError("agy", new Error("No capacity available for model gemini-2.5-flash"))).toMatchObject({
      kind: "capacity_exhausted",
    });
    expect(classifyProviderError("agy", new Error("You've hit your session limit · resets 1pm"))).toMatchObject({
      kind: "capacity_exhausted",
    });
    expect(classifyProviderError("agy", new Error("RESOURCE_EXHAUSTED: quota exceeded"))).toMatchObject({
      kind: "capacity_exhausted",
    });
  });

  it("classifies Grok Build usage balance exhaustion (live-observed 402) as capacity, not fatal", () => {
    // Observed from a real authenticated grok-build 1.0.46 fresh-turn qualification run:
    // account auth succeeded, but the account's Grok Build usage balance was exhausted.
    // The generic ACP transport reports this as a top-level "Internal error" RequestError
    // whose real detail lives only in the nested error.data.message.
    const liveObservedError = RequestError.internalError({
      message: "API error (status 402 Payment Required): Grok Build usage balance exhausted",
    });
    expect(classifyProviderError("grok", liveObservedError)).toMatchObject({
      kind: "capacity_exhausted",
    });
    expect(isFallbackEligibleProviderError(classifyAnyProviderError(liveObservedError))).toBe(true);
  });

  it("classifies Claude auth, overloaded, and rate-limit messages", () => {
    expect(classifyProviderError("claude", new Error("overloaded_error: Overloaded"))).toMatchObject({
      kind: "capacity_exhausted",
    });
    expect(classifyProviderError("claude", new Error("api_error_status:429"))).toMatchObject({
      kind: "capacity_exhausted",
    });
    expect(classifyProviderError("claude", new Error("Authentication required: please log in"))).toMatchObject({
      kind: "auth_required",
    });
  });

  it("does not classify ordinary session, file, tool, or repository errors as fallback-eligible", () => {
    const ordinaryErrors = [
      "Session abc-123 not found.",
      "ENOENT: no such file or directory, config.json not found",
      "fatal: repository 'origin' does not exist",
      "command not found: unsupported-provider",
      "tool not found: shell",
    ];

    for (const message of ordinaryErrors) {
      expect(isFallbackEligibleProviderError(classifyAnyProviderError(new Error(message)))).toBe(false);
      expect(isProviderFallbackEligibleError(new Error(message))).toBe(false);
    }
  });

  it("marks capacity and model-unavailable errors as fallback-eligible", () => {
    expect(isFallbackEligibleProviderError(classifyAnyProviderError(new Error("MODEL_CAPACITY_EXHAUSTED")))).toBe(true);
    expect(isFallbackEligibleProviderError(classifyAnyProviderError(new Error("Error: unknown model minimax-m2.5")))).toBe(true);
    expect(isProviderFallbackEligibleError(new Error("MODEL_CAPACITY_EXHAUSTED"))).toBe(true);
  });

  // #832: retryability and terminal availability classification are separate contracts.
  it("marks Claude OAuth refresh contention retry-eligible only on the first attempt", () => {
    const refreshContention = new Error(
      "Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh.",
    );
    expect(classifyProviderError("claude", refreshContention)).toMatchObject({ kind: "transient" });
    expect(isRetryEligibleProviderError("claude", refreshContention, 1)).toBe(true);
    expect(isRetryEligibleProviderError("claude", refreshContention, 2)).toBe(false);
    expect(isRetryEligibleProviderError("codex", refreshContention, 1)).toBe(false);
    expect(isRetryEligibleProviderError("claude", new Error("Authentication required: please log in"), 1)).toBe(false);
  });

  describe("ACP Codex structured error.data", () => {
    it("classifies a usageLimitExceeded RequestError as capacity_exhausted", () => {
      const error = RequestError.internalError({
        message: "Internal error",
        codexErrorInfo: "usageLimitExceeded",
      });
      expect(classifyProviderError("codex", error)).toMatchObject({ kind: "capacity_exhausted" });
      expect(isCapacityExhaustedError(error)).toBe(true);
    });

    it("classifies a rateLimitExceeded RequestError as capacity_exhausted", () => {
      const error = RequestError.internalError({
        message: "Internal error",
        codexErrorInfo: "rateLimitExceeded",
      });
      expect(classifyProviderError("codex", error)).toMatchObject({ kind: "capacity_exhausted" });
    });

    it("classifies a serverOverloaded RequestError as capacity_exhausted", () => {
      const error = RequestError.internalError({
        message: "Internal error",
        codexErrorInfo: "serverOverloaded",
      });
      expect(classifyProviderError("codex", error)).toMatchObject({ kind: "capacity_exhausted" });
    });

    it("classifies a transport_lost structured codexErrorInfo object as transient", () => {
      const error = RequestError.internalError({
        message: "Internal error",
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } },
      });
      expect(classifyProviderError("codex", error)).toMatchObject({ kind: "transient" });
    });

    it("classifies model-unavailable text carried only in nested error.data.message", () => {
      const error = RequestError.internalError({
        message: 'Error: Model "glm-5.2-fp8" not found.',
      });
      expect(classifyProviderError("codex", error)).toMatchObject({ kind: "model_unavailable" });
    });

    it("classifies an unauthorized RequestError as auth_required", () => {
      const error = RequestError.authRequired({
        message: "Authentication required",
        codexErrorInfo: "unauthorized",
      });
      expect(classifyProviderError("codex", error)).toMatchObject({ kind: "auth_required" });
    });

    it("keeps unmapped/unrecognized ACP structured error categories unknown, not capacity", () => {
      const error = RequestError.internalError({
        message: "usage limit and quota exceeded mentioned incidentally",
        codexErrorInfo: "sandboxError",
      });
      expect(classifyProviderError("codex", error)).toMatchObject({ kind: "unknown" });
      expect(isCapacityExhaustedError(error)).toBe(false);
    });

    it("drives the actual Bridge fallback path to the next configured model", () => {
      const error = RequestError.internalError({
        message: "Internal error",
        codexErrorInfo: "usageLimitExceeded",
      });
      expect(isCapacityExhaustedError(error)).toBe(true);
      const prefs = ["gpt-5.1-codex", "gpt-5.1-codex-mini"];
      expect(getNextFallbackModel("gpt-5.1-codex", prefs)).toBe("gpt-5.1-codex-mini");
    });
  });

  describe("ACP OpenCode structured error.data.errorName", () => {
    it("classifies OpenCode provider.rate-limit behind generic 'Provider returned error' as capacity_exhausted and fallback-eligible", () => {
      // Observed live against OpenRouter upstream 429 on opencode v2.3.2:
      // OpenCode emits RequestError.internalError({ service: "session", errorName: "provider.rate-limit" }, "Provider returned error").
      const error = RequestError.internalError(
        { service: "session", errorName: "provider.rate-limit" },
        "Provider returned error",
      );
      expect(classifyProviderError("opencode", error)).toMatchObject({
        kind: "capacity_exhausted",
        reason: "acp:opencodeErrorName:provider.rate-limit",
      });
      expect(isFallbackEligibleProviderError(classifyProviderError("opencode", error))).toBe(true);
      expect(isCapacityExhaustedError(error)).toBe(true);
    });

    it("classifies OpenCode quota, auth, and transient structured errorName values", () => {
      for (const name of ["provider.quota", "provider.free-limit", "provider.chatgpt-limit"]) {
        const err = RequestError.internalError({ service: "session", errorName: name }, "Provider returned error");
        expect(classifyProviderError("opencode", err).kind).toBe("capacity_exhausted");
      }
      expect(classifyProviderError("opencode", RequestError.internalError({ service: "session", errorName: "provider.auth" }, "Provider returned error")).kind)
        .toBe("auth_required");
      for (const name of ["provider.transport", "provider.internal", "provider.timeout", "ServerUnavailable", "CatalogNotReady"]) {
        const err = RequestError.internalError({ service: "session", errorName: name }, "Provider returned error");
        expect(classifyProviderError("opencode", err).kind).toBe("transient");
      }
    });

    it("does not leak OpenCode errorName mapping into other providers or ignore unknown errorName message patterns", () => {
      const rateLimit = RequestError.internalError({ service: "session", errorName: "provider.rate-limit" }, "Provider returned error");
      for (const providerId of ["codex", "claude", "grok", "agy", "cursor", "custom-acp"] as const) {
        expect(classifyProviderError(providerId, rateLimit).kind).toBe("unknown");
      }
      // Unknown OpenCode errorName still falls through to message-based classification.
      const modelMissing = RequestError.internalError(
        { service: "session", errorName: "provider.invalid-request" },
        "model not found: openrouter/example/missing",
      );
      expect(classifyProviderError("opencode", modelMissing).kind).toBe("model_unavailable");
      // Prototype keys are never treated as mapped error names.
      const proto = RequestError.internalError({ service: "session", errorName: "toString" }, "Provider returned error");
      expect(classifyProviderError("opencode", proto).kind).toBe("unknown");
    });
  });
});
