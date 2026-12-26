import * as acp from "@agentclientprotocol/sdk/unstable";
import { buildAcpTelegramConfigCallbackData, resolveAcpTelegramConfigCallback } from "../acp/telegramConfigCallback.js";
import { getAcpSessionConfigOption, readObservedAcpSessionConfigSnapshot, type AcpSessionConfigOptionSnapshot, type AcpSessionConfigValueOption } from "../acp/sessionConfig.js";
import { applyEffortSelection, storeEffortPreference } from "../effort.js";
import { applyModelSelection } from "../bridge.js";
import { handleCommand } from "../commands.js";
import { formatOpenRouterModelEntries, isOpenRouterModelMode } from "../providers/openrouterModels.js";
import type { BridgeDb } from "../db.js";
import type { OutwardAcpSessionRecord } from "../repositories/outwardAcpSessionRepository.js";
import type { BotKind, BridgeConfig, RouteableBotKind } from "../types.js";
import type { AcpCommandOption, AcpCommandResult } from "./commands.js";
import { OUTWARD_ACP_SURFACE } from "./recovery.js";
import { configuredOutwardProviderChain } from "../providers/selection.js";
import { loadBotsConfig, resolveExecutionMode } from "../config.js";

/** Settings view for outward ACP commands (/models reads provider bot config). */
export function outwardCommandConfig(dbPath: string, env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const head = configuredOutwardProviderChain(env)[0];
  return {
    allowedUserIds: new Set<string>(),
    serviceEnvFile: env.BRIDGE_ENV_FILE ?? null,
    serviceKind: head,
    pollIntervalMs: 1000,
    executionMode: resolveExecutionMode(head, env),
    dbPath,
    bots: loadBotsConfig(env),
  };
}

type KeyboardButton = { text: string; callback_data: string };

export function keyboardOptions(markup: unknown): AcpCommandOption[] {
  const rows = (markup as { inline_keyboard?: KeyboardButton[][] } | undefined)?.inline_keyboard ?? [];
  return rows.flat().map((button) => ({
    label: button.text.replace(/^✓ /, ""),
    selected: button.text.startsWith("✓ "),
    token: button.callback_data,
  }));
}

/** Project options through the existing model/effort display and token owner. */
export function workstreamSettingView(
  db: BridgeDb,
  config: BridgeConfig,
  session: OutwardAcpSessionRecord,
  name: "models" | "effort",
  provider: RouteableBotKind,
  observedOption?: AcpSessionConfigOptionSnapshot,
): AcpCommandResult & { options: AcpCommandOption[] } {
  const result = handleCommand(provider, `/${name}`, { db, chatId: session.conversationId, config, surfaceIdentity: OUTWARD_ACP_SURFACE, observedOption });
  if (!result || result.kind !== "keyboard_message") throw new Error(`/${name} returned no options`);
  let options = keyboardOptions(result.reply_markup);
  if (name === "models" && isOpenRouterModelMode(provider)) {
    // The key authorizes OpenRouter, not another native account or an unspecified default.
    // Preserve the opaque selection token and use the actual advertised ID for cost/group metadata.
    options = formatOpenRouterModelOptions(options, observedOption?.options);
  }
  const selected = options.find((option) => option.selected);
  if (name !== "models" || provider !== "opencode") {
    options.push({ label: "Use workspace default", selected: false, token: "workspace-default" });
  }
  return {
    command: name, text: result.text, options,
    ...(selected ? { effectiveValue: selected.displayName ?? selected.label } : {}),
  };
}

/** Cache-only provider choices. A thought level is evidence only for the
 * model actually observed; no implicit provider discovery or hydration. */
export function observedWorkstreamSetting(
  db: BridgeDb, config: BridgeConfig, session: OutwardAcpSessionRecord,
  name: "models" | "effort", provider: BotKind,
): { result: AcpCommandResult; option?: AcpSessionConfigOptionSnapshot } {
  const unavailable = (model: string | null = null) => ({ result: {
    command: name, text: "No recent provider observation for this choice.", options: [],
    choiceContext: { provider, model, status: "unavailable" as const, observedAt: null },
  } });
  const snapshot = readObservedAcpSessionConfigSnapshot(db, provider);
  const modelOption = snapshot?.options.find(option => option.type === "select" && option.category === "model");
  if (!snapshot || !modelOption?.options?.length) return unavailable();
  // Let the existing scoped preference/keyboard owner determine the selected
  // advertised model. Its opaque token is not a provider session identity.
  const models = workstreamSettingView(db, config, session, "models", provider, modelOption);
  if (!models.options.length) return unavailable();
  const selected = models.options.find(option => option.selected)?.token;
  const model = modelOption.options.find(candidate =>
    buildAcpTelegramConfigCallbackData(provider, "model", candidate.value) === selected)?.value ?? null;
  const context = { provider, model, status: "observed" as const, observedAt: snapshot.savedAt };
  if (name === "models") return { result: { ...models, choiceContext: context }, option: modelOption };
  const effort = snapshot.options.find(option => option.type === "select" && option.category === "thought_level");
  // A provider catalogue can be shared, but an effort list is not evidence
  // for another model or a native default whose opaque model is unknown.
  if (!model || snapshot.effortModel !== model || !effort?.options?.length) return unavailable(model);
  return { result: { ...workstreamSettingView(db, config, session, name, provider, effort), choiceContext: context }, option: effort };
}

/** Only an offered token may reach the shared scoped preference writers. */
export function selectWorkstreamSetting(
  db: BridgeDb, config: BridgeConfig, session: OutwardAcpSessionRecord,
  name: "models" | "effort", provider: RouteableBotKind, token: string,
  observedOption?: AcpSessionConfigOptionSnapshot,
): void {
  if (!workstreamSettingView(db, config, session, name, provider, observedOption).options.some(option => option.token === token)) {
    throw acp.RequestError.invalidParams({ field: "select" }, "option is no longer offered; list the command again");
  }
  const chatKey = session.conversationId;
  const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey };
  if (token === "workspace-default") {
    if (name === "effort") storeEffortPreference(db, provider, undefined, identity);
    else applyModelSelection(db, provider, undefined, identity);
    return;
  }
  const acpSelection = resolveAcpTelegramConfigCallback(token, observedOption);
  if (acpSelection) {
    if (acpSelection.providerId !== provider || (!acpSelection.useProviderDefault && acpSelection.value === null)) {
      throw acp.RequestError.invalidParams({ field: "select" }, "option is no longer offered; list the command again");
    }
    const next = acpSelection.useProviderDefault ? null : acpSelection.value!;
    if (acpSelection.category === "thought_level") storeEffortPreference(db, provider, next, identity);
    else applyModelSelection(db, provider, next, identity);
    return;
  }
  const [action, kind, ...rest] = token.split(":");
  const value = rest.join(":");
  if (kind !== provider) throw acp.RequestError.invalidParams({ field: "select" }, "option belongs to another provider");
  if (name === "effort" && action === "effort") {
    if (!applyEffortSelection(db, provider, value, identity)) throw acp.RequestError.invalidParams({ field: "select" }, "unsupported effort");
    return;
  }
  if (name === "models" && action === "model") {
    applyModelSelection(db, provider, value, identity);
    return;
  }
  throw acp.RequestError.invalidParams({ field: "select" }, "option does not match the command");
}

export function formatOpenRouterModelOptions(
  options: readonly AcpCommandOption[],
  rawOptions: readonly AcpSessionConfigValueOption[] = getAcpSessionConfigOption("opencode", "model")?.options ?? [],
): AcpCommandOption[] {
  const byToken = new Map<string, AcpCommandOption>();
  for (const option of options) byToken.set(option.token, option);
  const tokenCounts = new Map<string, number>();
  for (const candidate of rawOptions) {
    const token = buildAcpTelegramConfigCallbackData("opencode", "model", candidate.value);
    tokenCounts.set(token, (tokenCounts.get(token) ?? 0) + 1);
  }
  return formatOpenRouterModelEntries(rawOptions).flatMap((entry): AcpCommandOption[] => {
    const token = buildAcpTelegramConfigCallbackData("opencode", "model", entry.value);
    if (tokenCounts.get(token) !== 1) return [];
    const option = byToken.get(token);
    if (!option) return [];
    return [{
      ...option,
      label: entry.label,
      displayName: entry.displayName,
      group: entry.group,
      tier: entry.tier,
      ...(entry.router ? { router: true } : {}),
    }];
  });
}
