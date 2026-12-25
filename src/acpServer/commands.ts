import * as acp from "@agentclientprotocol/sdk/unstable";
import { buildAcpTelegramConfigCallbackData, resolveAcpTelegramConfigCallback } from "../acp/telegramConfigCallback.js";
import { getAcpSessionConfigOption, readObservedAcpSessionConfigSnapshot, type AcpSessionConfigOptionSnapshot, type AcpSessionConfigValueOption } from "../acp/sessionConfig.js";
import { applyEffortSelection, storeEffortPreference } from "../effort.js";
import { applyModelSelection } from "../bridge.js";
import { handleCommand, normalizeCommand } from "../commands.js";
import { buildBusyMessageModeKeyboard, isBusyMessageModeSelection, resolveLaneBusyMessageMode, setLaneBusyMessageMode } from "../busyMessageMode.js";
import type { BridgeDb } from "../db.js";
import { WorkstreamChangeLog, type RotateInitiator } from "../repositories/workstreamChangeLog.js";
import type { SensorRegistry } from "../sensors/registry.js";
import type { SensorReport } from "../sensors/types.js";
import { formatSensorReports } from "../sensors/telegram.js";
import { supportsReadOnlyBtw } from "../providers/registry.js";
import { formatOpenRouterModelEntries, isOpenRouterModelMode } from "../providers/openrouterModels.js";
import { OutwardAcpSessionRepository, type OutwardAcpSessionRecord } from "../repositories/outwardAcpSessionRepository.js";
import type { BotKind, BridgeConfig, RouteableBotKind } from "../types.js";
import { OUTWARD_ACP_SURFACE, type OutwardStopResult, type OutwardWorkstreamControl } from "./execution.js";
import { outwardSelectionRevision } from "../runContinuation.js";
import { clearQueuedDisplay } from "./queuedDisplay.js";
import { assertOutwardSessionRotatable, rotateOutwardProviderSession } from "./workstreamLifecycle.js";

/**
 * Optional ACP commands use existing Bridge owners. Commands with a standard
 * ACP or workstream equivalent point at it.
 */
export type AcpCommandRoute =
  | "run"
  | "session/cancel"
  | "session/new"
  | "_agent-bridge/workstreams/status"
  | "_agent-bridge/workstreams/select_provider"
  | "_agent-bridge/commands/list";

export interface AcpCommandEntry {
  name: string;
  description: string;
  available: boolean;
  /** Why the command is unavailable for this Workstream/provider. */
  reason?: string;
  route: AcpCommandRoute;
  /** Free-text argument the command takes, if any. */
  argument?: string;
  /** Requires explicit `confirm: true` for the state change. */
  requiresConfirmation?: boolean;
  /** Rotate accepts an expected provider argument and checks it before side effects. */
  supportsExpectedProvider?: boolean;
  /** `run` returns `options`; pass one `token` back as `select`. */
  selectable?: boolean;
}

export interface AcpCommandOption {
  label: string;
  selected: boolean;
  token: string;
  /** Clean model/option name without transport prefixes or pricing suffixes. */
  displayName?: string;
  /** Optional grouping label (e.g. "Routers" or upstream provider name). */
  group?: string;
  /** Explicit pricing tier when known from provider conventions. */
  tier?: "free" | "paid";
  /** True for meta-routers such as OpenRouter Auto Router / Free Models Router. */
  router?: boolean;
}

export interface AcpCommandResult {
  command: string;
  text: string;
  /** Read-only sensor observations; display-only, not an ACP conversation turn. */
  sensorReports?: SensorReport[];
  options?: AcpCommandOption[];
  /** Effective model/effort from the existing ACP settings snapshot, when known. */
  effectiveValue?: string;
  /** Explicit provider-targeted cache-only choice read; model is the advertised configured choice, not a native Run result. */
  choiceContext?: { provider: BotKind; model: string | null; status: "observed" | "unavailable"; observedAt: number | null };
  /** `/stop` only: `pending` means Stop was requested but the Run is not yet confirmed ended. */
  stop?: OutwardStopResult;
  /** Rotate only: no native session is created until the next authorised Run. */
  session?: { state: "fresh_on_next_run"; provider: BotKind };
  kept?: readonly ["history", "working_notes", "collaboration_context", "pending_work"];
}

export interface AcpCommandControl extends OutwardWorkstreamControl {
  cancel(session: OutwardAcpSessionRecord): Promise<OutwardStopResult>;
  cancelActive(session: OutwardAcpSessionRecord, expectedRunId?: string): Promise<OutwardStopResult>;
  /** Run `operation` holding the Workstream lane; throws busy when a Run holds it. */
  withIdleLane<T>(session: OutwardAcpSessionRecord, operation: () => T): T;
  btw?(session: OutwardAcpSessionRecord, provider: BotKind, prompt: string): Promise<string>;
  readonly supportsBusyMessages?: boolean;
}

export interface AcpCommandOptions {
  db: BridgeDb;
  config: BridgeConfig;
  control: AcpCommandControl;
  codexUsage?: () => Promise<string>;
  sensors?: Pick<SensorRegistry, "list" | "run" | "runAll">;
  /** Discover live provider-owned model/effort choices on demand, outside the prompt path. */
  prepareConfig?: (session: OutwardAcpSessionRecord, provider: BotKind, command: "models" | "effort") => Promise<unknown>;
}

const NOT_ON_OUTWARD = "owner/admin command; not authorised on the outward ACP surface";
const UNKNOWN_COMMAND_ERROR = "unknown Bridge command";

type Definition = Omit<AcpCommandEntry, "available" | "reason"> & {
  unavailable?: (provider: RouteableBotKind, options: AcpCommandOptions, session: OutwardAcpSessionRecord) => string | null;
};

const DEFINITIONS: readonly Definition[] = [
  { name: "start", description: "Show readiness", route: "run" },
  { name: "help", description: "List commands", route: "_agent-bridge/commands/list" },
  { name: "new", description: "Create a session", route: "session/new" },
  { name: "status", description: "Show session status", route: "_agent-bridge/workstreams/status" },
  { name: "stop", description: "Abort running execution", route: "session/cancel" },
  {
    name: "reset",
    description: "Reset provider session; retain conversation history",
    route: "run",
    requiresConfirmation: true,
  },
  { name: "rotate", description: "Start fresh on the next Run for the selected provider only; other providers keep their own sessions. Keeps history, working notes and pending work.", route: "run", requiresConfirmation: true, supportsExpectedProvider: true },
  { name: "models", description: "Switch model", route: "run", selectable: true },
  { name: "effort", description: "Switch reasoning effort", route: "run", selectable: true },
  {
    name: "queue_mode",
    description: "Set busy-message handling",
    route: "run",
    selectable: true,
    unavailable: (_provider, options) => options.control.supportsBusyMessages
      ? null
      : "this outward agent does not offer busy-message handling",
  },
  { name: "cli", description: "Switch provider", route: "_agent-bridge/workstreams/select_provider", selectable: true },
  { name: "switch", description: "Switch provider", route: "_agent-bridge/workstreams/select_provider", selectable: true },
  { name: "context", description: "Show context status", route: "run" },
  { name: "skills", description: "List bundled skills", route: "run" },
  {
    name: "btw",
    description: "Fresh read-only side question",
    route: "run",
    argument: "prompt",
    unavailable: (provider, options) => !options.control.btw
      ? "not configured on this outward agent"
      : !supportsReadOnlyBtw(provider)
        ? `read-only side execution is unsupported for ${provider}`
        : null,
  },
  {
    name: "usage",
    description: "Show Codex plan usage",
    route: "run",
    unavailable: (provider, options) => provider !== "codex"
      ? "only available on Codex"
      : !options.codexUsage ? "not configured on this outward agent" : null,
  },
  {
    name: "narration",
    description: "Toggle Agy narration visibility",
    route: "run",
    argument: "on|off|status",
    unavailable: (provider) => provider === "antigravity" ? null : "only available on Antigravity",
  },
  {
    name: "sensors", description: "Run read-only sensor checks", route: "run", selectable: true,
    unavailable: (_provider, options) => options.sensors ? null : "sensor observations unavailable on this runtime",
  },
  { name: "autonomy", description: "Autonomy controls", route: "run", unavailable: () => NOT_ON_OUTWARD },
];

const BY_NAME = new Map(DEFINITIONS.map((definition) => [definition.name, definition]));

type KeyboardButton = { text: string; callback_data: string };

function keyboardOptions(markup: unknown): AcpCommandOption[] {
  const rows = (markup as { inline_keyboard?: KeyboardButton[][] } | undefined)?.inline_keyboard ?? [];
  return rows.flat().map((button) => ({
    label: button.text.replace(/^✓ /, ""),
    selected: button.text.startsWith("✓ "),
    token: button.callback_data,
  }));
}

export class AcpCommands {
  constructor(private readonly options: AcpCommandOptions) {}

  private provider(session: OutwardAcpSessionRecord): BotKind {
    return this.options.control.status(session).selectedProvider;
  }

  catalogue(session: OutwardAcpSessionRecord): AcpCommandEntry[] {
    const status = this.options.control.status(session);
    const provider = status.selectedProvider;
    return DEFINITIONS.map(({ unavailable, ...entry }) => {
      let reason = unavailable?.(provider, this.options, session) ?? null;
      const requiresProvider = ["models", "effort", "btw", "usage", "narration"].includes(entry.name);
      if (!reason && requiresProvider && !(status.providers.find((candidate) => candidate.id === provider)?.available ?? false)) {
        reason = `${provider} is not installed or authenticated`;
      }
      return reason ? { ...entry, available: false, reason } : { ...entry, available: true };
    });
  }

  async run(
    session: OutwardAcpSessionRecord,
    request: { command: string; provider?: string; argument?: string; select?: string; confirm?: boolean; rotateInitiator?: RotateInitiator },
  ): Promise<AcpCommandResult> {
    const name = request.command.replace(/^\//, "").toLowerCase();
    if (request.provider !== undefined) {
      if ((name !== "models" && name !== "effort") || request.argument !== undefined
        || request.select !== undefined || request.confirm !== undefined) {
        throw acp.RequestError.invalidParams({ field: "provider" }, "provider target is only supported for argument-free model or effort reads");
      }
      return this.readProviderChoice(session, name, request.provider);
    }
    const entry = this.catalogue(session).find((candidate) => candidate.name === name);
    if (!entry) throw acp.RequestError.invalidParams({ field: "command" }, UNKNOWN_COMMAND_ERROR);
    if (!entry.available) {
      throw acp.RequestError.invalidParams({ field: "command" }, `/${name} is unavailable: ${entry.reason}`);
    }
    if (request.select !== undefined && !entry.selectable) {
      throw acp.RequestError.invalidParams({ field: "select" }, `/${name} has no options`);
    }
    const provider = this.provider(session);
    const { db, config, control } = this.options;
    const legacy = (text: string) => handleCommand(provider, text, {
      db,
      chatId: session.conversationId,
      config,
      surfaceIdentity: OUTWARD_ACP_SURFACE,
    });

    switch (name) {
      case "help": {
        const lines = this.catalogue(session).map((c) => `/${c.name} - ${c.description}${c.available ? "" : ` (unavailable: ${c.reason})`}`);
        return { command: name, text: lines.join("\n") };
      }
      case "new":
        return { command: name, text: "Create a new session with session/new." };
      case "status": {
        const status = control.status(session);
        return { command: name, text: `State: ${status.state}. Provider: ${status.nextProvider}.` };
      }
      case "stop": {
        const stop = await control.cancel(session);
        return {
          command: name,
          stop,
          text: stop === "confirmed"
            ? "Stop confirmed. No execution is running."
            : "Stop requested but not yet confirmed: the running execution has not ended. Check the Workstream status before assuming it stopped.",
        };
      }
      case "reset": {
        if (request.confirm !== true) {
          throw acp.RequestError.invalidParams({ field: "confirm" }, "/reset restarts the provider session and clears pending work; resend with confirm: true");
        }
        // Same order as Telegram: abort the active Run, then reset under the lane.
        if (await control.cancel(session) !== "confirmed") {
          throw new acp.RequestError(-32002, "/reset cannot proceed until the running execution confirms Stop", { sessionId: session.sessionId });
        }
        const result = control.withIdleLane(session, () => {
          const reset = legacy("/reset");
          clearQueuedDisplay(db, session.sessionId);
          return reset;
        });
        return { command: name, text: result && "text" in result ? result.text : "Session reset." };
      }
      case "rotate": {
        if (request.confirm !== true) {
          throw acp.RequestError.invalidParams({ field: "confirm" }, "/rotate stops any active Run and keeps history and working notes; resend with confirm: true");
        }
        if (session.archivedAt) throw acp.RequestError.invalidParams({ field: "sessionId" }, "archived Workstream cannot be rotated");
        const target = provider;
        if (request.argument !== undefined && request.argument !== `provider:${target}`) {
          throw acp.RequestError.invalidParams({ field: "argument" }, "The selected provider changed before Rotate; inspect its status and confirm again");
        }
        const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
        const expectedRun = db.getLatestRunForConversation(identity);
        const selectionRevision = outwardSelectionRevision(db, identity.chatKey);
        assertOutwardSessionRotatable(db, session, target);
        // Unlike Reset/Stop, only contain the active Run. The owner did not
        // authorise discarding the Workstream's accepted queue or other wakes.
        if (expectedRun?.status === "running" && await control.cancelActive(session, expectedRun.run_id) !== "confirmed") {
          throw new acp.RequestError(-32002, "/rotate cannot proceed until the running execution confirms Stop", { sessionId: session.sessionId });
        }
        return control.withIdleLane<AcpCommandResult>(session, () => {
          const current = new OutwardAcpSessionRepository(db.raw).get(session.sessionId);
          if (!current || current.archivedAt || current.conversationId !== session.conversationId || current.cwd !== session.cwd) {
            throw acp.RequestError.invalidParams({ field: "sessionId" }, "Workstream is unavailable for rotation");
          }
          const status = control.status(current);
          if (status.selectedProvider !== target || outwardSelectionRevision(db, identity.chatKey) !== selectionRevision ||
              db.getLatestRunForConversation(identity)?.run_id !== expectedRun?.run_id) {
            throw new acp.RequestError(-32002, "Workstream Run or provider changed before Rotate; inspect its status and confirm again", { sessionId: session.sessionId });
          }
          db.runInTransaction(() => {
            const carried = rotateOutwardProviderSession(db, current, target);
            new WorkstreamChangeLog(db.raw).recordRotation(current.cwd, current.sessionId, request.rotateInitiator ?? "acp", target, status.context, undefined, carried);
          });
          return {
            command: name,
            text: "Only the selected provider’s session was rotated. Its next Run starts fresh with Workstream history and working notes. Other providers keep their own sessions. Collaboration context and other pending work were kept.",
            session: { state: "fresh_on_next_run", provider: target },
            kept: ["history", "working_notes", "collaboration_context", "pending_work"],
          };
        });
      }
      case "cli":
      case "switch": {
        if (request.select !== undefined) {
          const status = control.selectProvider(session, request.select.replace(/^provider:/, ""));
          return { command: name, text: `Provider set to ${status.selectedProvider}.`, options: this.providerOptions(session) };
        }
        return { command: name, text: `Provider: ${control.status(session).selectedProvider}.`, options: this.providerOptions(session) };
      }
      case "queue_mode":
        return this.selectBusyMode(session, request.select);
      case "sensors":
        return await this.runSensors(request.select);
      case "models":
      case "effort":
        await this.options.prepareConfig?.(session, provider, name);
        return this.selectSetting(session, name, provider, request.select);
      case "btw": {
        const prompt = request.argument?.trim();
        if (!prompt) throw acp.RequestError.invalidParams({ field: "argument" }, "/btw needs a prompt");
        return { command: name, text: await control.btw!(session, provider as BotKind, prompt) };
      }
      case "usage":
        return { command: name, text: await this.options.codexUsage!() };
      case "narration": {
        const mode = request.argument?.trim().toLowerCase() || "status";
        const render = () => {
          const result = legacy(`/narration ${mode}`);
          return { command: name, text: result && "text" in result ? result.text : "" };
        };
        return mode === "status" ? render() : control.withIdleLane(session, render);
      }
      default: {
        // start, context, skills: read-only owners returning plain text.
        const result = legacy(`/${name}`);
        if (!result || result.kind !== "message") {
          throw acp.RequestError.invalidParams({ field: "command" }, `/${name} has no outward ACP result`);
        }
        return { command: name, text: result.text };
      }
    }
  }

  /** Telegram-parity observations: no provider invocation, remediation or model context. */
  private async runSensors(select: string | undefined): Promise<AcpCommandResult> {
    const sensors = this.options.sensors!;
    const available = sensors.list();
    const options = [
      ...available.map((sensor) => ({ label: sensor.label, selected: false, token: `sensor:${sensor.id}` })),
      { label: "Run all sensors", selected: false, token: "sensor:all" },
    ];
    if (select === undefined) return { command: "sensors", text: "Choose a sensor to run.", options };
    const target = select.startsWith("sensor:") ? select.slice("sensor:".length) : "";
    if (target !== "all" && !available.some((sensor) => sensor.id === target)) {
      throw acp.RequestError.invalidParams({ field: "select" }, "sensor is not registered in this workspace");
    }
    const sensorReports = target === "all" ? await sensors.runAll() : [await sensors.run(target)];
    return { command: "sensors", text: formatSensorReports(sensorReports), sensorReports };
  }

  /**
   * Busy-message mode is the shared lane setting every adapter reads. It only
   * governs clients that opt into busy-message admission; legacy ACP v1 clients
   * still fail fast. It is a plain setting, valid while the lane is busy.
   */
  private selectBusyMode(session: OutwardAcpSessionRecord, select: string | undefined): AcpCommandResult {
    const { db } = this.options;
    if (select !== undefined) {
      const value = select.replace(/^queue_mode:/, "");
      if (!isBusyMessageModeSelection(value)) {
        throw acp.RequestError.invalidParams({ field: "select" }, "unsupported busy-message mode");
      }
      setLaneBusyMessageMode(db, OUTWARD_ACP_SURFACE, session.conversationId, value, "queue");
    }
    const active = resolveLaneBusyMessageMode(db, OUTWARD_ACP_SURFACE, session.conversationId, "queue");
    return {
      command: "queue_mode",
      text: `Busy-message mode: ${active}. This applies to messages from clients that opted into busy-message handling.`,
      options: keyboardOptions(buildBusyMessageModeKeyboard(active)),
    };
  }

  private providerOptions(session: OutwardAcpSessionRecord): AcpCommandOption[] {
    const status = this.options.control.status(session);
    return status.providers.filter((p) => p.available).map((p) => ({
      label: p.id,
      selected: p.id === status.selectedProvider,
      token: `provider:${p.id}`,
    }));
  }

  /** Explicit targets are cache-only. They cannot start a native session, mutate a preference or acquire a Run lane. */
  private readProviderChoice(session: OutwardAcpSessionRecord, name: "models" | "effort", target: string): AcpCommandResult {
    const { db, control } = this.options;
    const provider = control.status(session).providers.find(candidate => candidate.id === target && candidate.available)?.id;
    if (!provider) throw acp.RequestError.invalidParams({ field: "provider" }, "provider is not available in this Workstream");
    const unavailable = (model: string | null = null): AcpCommandResult => ({
      command: name, text: "No recent provider observation for this choice.", options: [],
      choiceContext: { provider, model, status: "unavailable", observedAt: null },
    });
    const snapshot = readObservedAcpSessionConfigSnapshot(db, provider);
    const modelOption = snapshot?.options.find(option => option.type === "select" && option.category === "model");
    if (!snapshot || !modelOption?.options?.length) return unavailable();
    // Let the existing scoped preference/keyboard owner determine the selected
    // advertised model. Its opaque token is not a provider session identity.
    const models = this.settingView(session, "models", provider, modelOption);
    if (!models.options.length) return unavailable();
    const selected = models.options.find(option => option.selected)?.token;
    const model = modelOption.options.find(candidate =>
      buildAcpTelegramConfigCallbackData(provider, "model", candidate.value) === selected)?.value ?? null;
    const context = { provider, model, status: "observed" as const, observedAt: snapshot.savedAt };
    if (name === "models") return { ...models, choiceContext: context };
    const effort = snapshot.options.find(option => option.type === "select" && option.category === "thought_level");
    // A provider catalogue can be shared, but an effort list is not evidence
    // for another model or a native default whose opaque model is unknown.
    if (!model || snapshot.effortModel !== model || !effort?.options?.length) return unavailable(model);
    return { ...this.settingView(session, name, provider, effort), choiceContext: context };
  }

  /** Project options through the existing model/effort display and token owner. */
  private settingView(
    session: OutwardAcpSessionRecord,
    name: "models" | "effort",
    provider: RouteableBotKind,
    observedOption?: AcpSessionConfigOptionSnapshot,
  ): AcpCommandResult & { options: AcpCommandOption[] } {
    const { db, config } = this.options;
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

  /**
   * Model/effort use the existing per-provider settings owners. A selection
   * must be one of the options currently offered; ACP values resolve against
   * the live provider catalogue exactly as Telegram buttons do.
   */
  private selectSetting(
    session: OutwardAcpSessionRecord,
    name: "models" | "effort",
    provider: RouteableBotKind,
    select: string | undefined,
  ): AcpCommandResult {
    const view = () => this.settingView(session, name, provider);
    if (select === undefined) return view();
    // Validate and mutate under the existing Run lane; never change settings
    // midway through an active prompt or while the offered options change.
    return this.options.control.withIdleLane(session, () => {
      if (!view().options.some((option) => option.token === select)) {
        throw acp.RequestError.invalidParams({ field: "select" }, "option is no longer offered; list the command again");
      }
      applySettingSelection(this.options.db, provider, name, select, session.conversationId);
      return view();
    });
  }
}

function applySettingSelection(db: BridgeDb, provider: RouteableBotKind, name: "models" | "effort", token: string, chatKey: string): void {
  const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey };
  if (token === "workspace-default") {
    if (name === "effort") storeEffortPreference(db, provider, undefined, identity);
    else applyModelSelection(db, provider, undefined, identity);
    return;
  }
  const acpSelection = resolveAcpTelegramConfigCallback(token);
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
