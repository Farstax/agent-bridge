import { join } from "node:path";
import type { ContentBlock, SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import type { AcpTurnResult } from "../acp/client.js";
import { acpSessionConfigIntents } from "../acp/sessionConfig.js";
import type { AcpObservedUpdate } from "../acp/replay.js";
import { reconstructLogicalMessages, renderLogicalMessages } from "../acp/logicalMessages.js";
import type { ProviderInvocationRequest } from "./types.js";
import type { AcpProviderPolicy, AcpProviderSessionSettings } from "./acpRuntime.js";
import { runAcpApiKeyProbe } from "./acpAuthProbe.js";
import { resolveCodexAcpArgs, resolveCodexAcpCommand } from "./codexAcpConfig.js";
import { createCodexAcpAnswerPreview, codexAcpUpdatePhase, hasCodexAcpPhaseMarker } from "./codexAcpAnswerPreview.js";
import { createCodexAcpRunActivityProjector } from "./codexAcpRunActivity.js";

export class CodexAcpToolFreeUnsupportedError extends Error {
  constructor() {
    super(
      "Codex ACP cannot guarantee tool-free execution for toolMode \"none\": " +
      "the pinned adapter's read-only mode still permits read/search tools. Failing closed.",
    );
    this.name = "CodexAcpToolFreeUnsupportedError";
  }
}

export function initialAgentMode(request: Pick<ProviderInvocationRequest, "executionMode" | "toolMode">): string {
  if (request.toolMode === "none") throw new CodexAcpToolFreeUnsupportedError();
  if (request.executionMode === "trusted") return "agent-full-access";
  return "read-only";
}

/** Codex ACP reads CODEX_API_KEY only during authenticate({ methodId: "api-key" }). */
export function codexAcpChildAuthEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  if (env.CODEX_API_KEY?.trim() && !env.DEFAULT_AUTH_REQUEST?.trim()) {
    return { DEFAULT_AUTH_REQUEST: JSON.stringify({ methodId: "api-key" }) };
  }
  return {};
}

/** Provider-owned authentication preparation; shared auth only dispatches the selected capability. */
export async function verifyCodexAcpApiKey(
  env: Record<string, string | undefined>,
): Promise<void> {
  if (!env.CODEX_API_KEY?.trim()) throw new Error("CODEX_API_KEY is not configured");
  await runAcpApiKeyProbe({
    label: "Codex",
    credentialEnvVar: "CODEX_API_KEY",
    command: resolveCodexAcpCommand(env),
    args: resolveCodexAcpArgs(env),
    env: { ...env },
    authenticateMethodId: "api-key",
    prepareEnv: (root, childEnv) => {
      const prepared: NodeJS.ProcessEnv = {
        ...childEnv,
        CODEX_HOME: join(root, ".codex"),
        NO_BROWSER: "1",
        INITIAL_AGENT_MODE: "agent",
      };
      delete prepared.DEFAULT_AUTH_REQUEST;
      return prepared;
    },
  });
}

function splitPreference(raw: string | undefined): string[] {
  return raw ? raw.split(",").map((value) => value.trim()).filter(Boolean) : [];
}

function sessionSettings(
  request: ProviderInvocationRequest,
  env: Record<string, string | undefined>,
): AcpProviderSessionSettings {
  const config = acpSessionConfigIntents("codex", request, {
    model: request.preferProviderDefaults ? [] : splitPreference(env.CODEX_MODEL_PREFERENCE),
    thoughtLevel: !request.preferProviderDefaults && env.CODEX_EFFORT?.trim() ? [env.CODEX_EFFORT.trim()] : [],
  });
  // The pinned ACP quota endpoint is account-level, not thread-scoped. Do
  // not interpret subscription pools for explicitly configured native routes
  // or alternate authentication; let the selected provider attempt normally.
  const alternateRoute = env.MODEL_PROVIDER?.trim() || env.CODEX_CONFIG?.trim()
    || env.DEFAULT_AUTH_REQUEST?.trim() || env.CODEX_API_KEY?.trim() || env.OPENAI_API_KEY?.trim();
  return {
    ...(config.length > 0 ? { config } : {}),
    ...(!alternateRoute ? { quotaFailure: codexQuotaFailure } : {}),
  };
}

type CodexAgentMessageChunk =
  Extract<AcpObservedUpdate["notification"]["update"], { sessionUpdate: "agent_message_chunk" }>
  & { content: Extract<ContentBlock, { type: "text" }> };

function liveAgentMessageChunk(
  update: AcpObservedUpdate,
  sessionId: string,
): CodexAgentMessageChunk | undefined {
  if (update.channel !== "live") return undefined;
  if (update.notification.sessionId !== sessionId) return undefined;
  const payload = update.notification.update;
  if (payload.sessionUpdate !== "agent_message_chunk" || payload.content.type !== "text") return undefined;
  return payload as CodexAgentMessageChunk;
}

function hasCodexPhaseMarker(update: AcpObservedUpdate, payload: CodexAgentMessageChunk): boolean {
  if (hasCodexAcpPhaseMarker((payload as { _meta?: unknown })._meta)) return true;
  return hasCodexAcpPhaseMarker((update.notification as { _meta?: unknown })._meta);
}

function turnHasCodexPhaseSemantics(
  updates: readonly AcpObservedUpdate[],
  sessionId: string,
): boolean {
  return updates.some((update) => {
    const payload = liveAgentMessageChunk(update, sessionId);
    return payload !== undefined && hasCodexPhaseMarker(update, payload);
  });
}

function codexPhaseGroup(update: SessionUpdate): string | undefined {
  return codexAcpUpdatePhase(update);
}

/**
 * Phase is Codex authority; boundaries come from the shared reconstruction.
 * Commentary text stays in the reconstruction so it separates final-answer
 * messages, but only final_answer messages are rendered.
 */
function codexFinalAnswerText(
  updates: readonly AcpObservedUpdate[],
  sessionId: string,
): string {
  const relevant = updates
    .filter((update) => update.channel === "live" && update.notification.sessionId === sessionId)
    .map((update) => update.notification.update);
  const messages = reconstructLogicalMessages(relevant, { groupOf: codexPhaseGroup });
  return renderLogicalMessages(messages.filter((message) => message.group === "final_answer"));
}

export function selectCodexAcpAnswer(result: AcpTurnResult): { text: string; missingDescription: string } {
  const phaseAware = turnHasCodexPhaseSemantics(result.updates, result.acpSessionId);
  return {
    text: (phaseAware ? codexFinalAnswerText(result.updates, result.acpSessionId) : result.liveText).trim(),
    missingDescription: phaseAware ? "a valid final_answer chunk" : "live text",
  };
}

const codexQuotaFailure: NonNullable<AcpProviderSessionSettings["quotaFailure"]> = (status, config) => {
  const selected = config.find(option => option.category === "model" && option.type === "select")?.currentValue;
  if (typeof selected !== "string" || !selected) return null;
  // codex-acp v2.14.1 AccountQuota.exceededData: prefer the selected
  // model bucket, otherwise the ordinary Codex plan. Credits can serve
  // as an alternative payment pool; missing/unknown states prove nothing.
  const model = selected.replace(/\[.*?\]$/, "");
  const poolId = model === "credits" || model.startsWith("limit:") ? `limit:${model}` : model;
  const plan = status.pools.find(pool => pool.poolId === poolId)
    ?? status.pools.find(pool => pool.poolId === "codex");
  const credits = status.pools.find(pool => pool.poolId === "credits");
  return plan?.state === "exhausted" && credits?.state === "exhausted"
    ? "Codex plan and credits exhausted before prompt submission"
    : null;
};

const CODEX_QUALIFICATION_ENV_KEYS = [
  "CODEX_ACP_COMMAND",
  "CODEX_ACP_ARGS",
  "CODEX_MODEL_PREFERENCE",
  "CODEX_EFFORT",
  "CODEX_API_KEY",
  "OPENAI_API_KEY",
  "DEFAULT_AUTH_REQUEST",
  "NO_BROWSER",
  "CODEX_PATH",
  "CODEX_HOME",
  "CODEX_CONFIG",
  "MODEL_PROVIDER",
  "BRIDGE_CURRENT_RELEASE_DIR",
] as const;

export const codexAcpPolicy: AcpProviderPolicy = {
  providerId: "codex",
  registryAgentId: "codex-acp",
  toolFree: false,
  readOnlyBtw: true,
  // Issue #748: steeringSupported intentionally omitted. The pinned
  // Codex ACP steering can race natural turn completion and return
  // `startedNewTurn` after already starting a detached provider turn, which
  // violates exactly-once/host-owned-settlement. Do not enable until a
  // released Codex adapter carries an equivalent host-owned idle fallback
  // (agentclientprotocol/codex-acp#441), even if a future runtime advertises
  // `_meta.steering.supported` — this policy gate is independent of that.
  steeringSupported: false,
  presentation: {
    provisionalAnswers: true,
    createPreview: createCodexAcpAnswerPreview,
  },
  resolveExecutable: resolveCodexAcpCommand,
  resolveArgs: (env) => resolveCodexAcpArgs(env),
  qualificationEnvKeys: CODEX_QUALIFICATION_ENV_KEYS,
  verifyApiKey: verifyCodexAcpApiKey,
  createActivityProjector: createCodexAcpRunActivityProjector,
  buildChildEnv(request, env) {
    return {
      ...codexAcpChildAuthEnv(env),
      INITIAL_AGENT_MODE: initialAgentMode(request),
    };
  },
  sessionSettings,
  selectAnswer: selectCodexAcpAnswer,
};
