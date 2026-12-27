import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import { connectWithAcpInitialization } from "./support/initializedAcpClient.js";
import { openDb, type BridgeDb } from "../src/db.js";
import { getHandoffReason } from "../src/handoffState.js";
import { readScratch, writeScratch } from "../src/scratchpad.js";
import { lookupProviderSession, persistProviderSession } from "../src/providers/sessionRuntime.js";
import { effortSettingKey, resolveEffort } from "../src/effort.js";
import { applyModelSelection, readModelPreference } from "../src/bridge.js";
import { ACP_CONFIG_SNAPSHOT_REFRESH_MS, clearAcpSessionConfigSnapshot, getAcpSessionConfigSnapshot, persistAcpSessionConfigSnapshot, readPersistedAcpSessionConfigSnapshot, replaceAcpSessionConfigSnapshot } from "../src/acp/sessionConfig.js";
import { WorkstreamChangeLog } from "../src/repositories/workstreamChangeLog.js";
import { OutwardAcpSessionRepository } from "../src/repositories/outwardAcpSessionRepository.js";
import { claimDueRunContinuation, listRunContinuations, ordinaryWakeBindingAuthorised, requestRunContinuation, outwardSelectionRevision, OUTWARD_RUN_ACCEPTED_TURN_PREFIX } from "../src/runContinuation.js";
import { createOutwardAcpAgent, WORKSTREAM_METHODS, type OutwardAcpSessionStore } from "../src/acpServer/app.js";
import { AcpCommands, type AcpCommandOptions, type AcpCommandResult } from "../src/acpServer/commands.js";
import { BridgeOutwardAcpPromptExecutor, OUTWARD_ACP_SURFACE } from "../src/acpServer/execution.js";
import { busyMessageModeSettingKey } from "../src/busyMessageMode.js";
import { IDLE_UPGRADE_FENCE_KEY, RolloutAdmissionError } from "../src/rolloutAdmissionGate.js";
import { getStoredCliPreference, setUserCliPreference } from "../src/interactiveBot.js";
import type { BotKind, BridgeConfig } from "../src/types.js";

const roots: string[] = [];
const dbs: BridgeDb[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const config = {
  allowedUserIds: new Set<string>(),
  serviceEnvFile: null,
  serviceKind: "codex",
  pollIntervalMs: 1000,
  executionMode: "safe",
  dbPath: ":memory:",
  bots: {
    codex: { command: "codex", modelPreference: [], token: "" },
    claude: { command: "claude", modelPreference: [], token: "" },
    opencode: { command: "opencode", modelPreference: [], token: "" },
  },
} as unknown as BridgeConfig;

function rotateAudits(db: ReturnType<typeof openDb>) {
  return (db.raw.prepare("SELECT data_json FROM workstream_change_events WHERE name = 'workstream.session.rotated'")
    .pluck().all() as string[]).map(row => JSON.parse(row));
}

function setup(options: { chain?: BotKind[]; btw?: boolean; gate?: Promise<void>; available?: BotKind[]; prepareConfig?: AcpCommandOptions["prepareConfig"]; onExecute?: () => void } = {}) {
  const root = mkdtempSync(join(tmpdir(), "agent-bridge-acp-commands-"));
  roots.push(root);
  const db = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
  dbs.push(db);
  const repo = new OutwardAcpSessionRepository(db.raw);
  repo.create({ sessionId: "s1", conversationId: "acp:c1", cwd: root });
  const sessions: OutwardAcpSessionStore = {
    create: (s) => repo.create(s),
    get: (id) => repo.get(id),
    list: (cwd, o) => repo.list(cwd, o),
    update: (id, c) => repo.update(id, c),
  };
  const prompts: string[] = [];
  const nativeSessionIds: Array<string | null | undefined> = [];
  const attachmentPaths: string[][] = [];
  const attachmentContents: string[][] = [];
  const attachmentRunIds: Array<string | undefined> = [];
  const btwCalls: Array<[BotKind, string]> = [];
  let n = 0;
  const exec = new BridgeOutwardAcpPromptExecutor({
    db,
    providerChain: options.chain ?? ["codex", "claude"],
    isProviderAvailable: (provider) => options.available?.includes(provider) ?? true,
    runId: () => `run-${++n}`,
    lookupSession: (id) => repo.get(id),
    btw: options.btw === false ? undefined : async (_s, provider, prompt) => {
      btwCalls.push([provider, prompt]);
      return `side answer: ${prompt}`;
    },
    createEngine: (_s, provider) => ({
      executeSurfaceNeutralTurn: async (input) => {
        options.onExecute?.();
        prompts.push(input.prompt);
        nativeSessionIds.push(input.sessionId);
        attachmentPaths.push(input.attachments ?? []);
        attachmentContents.push((input.attachments ?? []).map((path) => readFileSync(path, "utf8")));
        attachmentRunIds.push(input.runId);
        if (options.gate) await options.gate;
        return { text: `answer from ${provider}`, sessionId: `${provider}-session`, stopReason: "end_turn" };
      },
    }),
  });
  const commands = new AcpCommands({ db, config, control: exec, codexUsage: async () => "Codex usage: 12%", prepareConfig: options.prepareConfig });
  const app = createOutwardAcpAgent({ sessions, promptExecutor: exec, workstreams: exec, commands, workspaceRoot: root });
  const run = <T = { command: string; text: string; options?: Array<{ label: string; selected: boolean; token: string }> }>(
    params: Record<string, unknown>,
  ) => connectWithAcpInitialization(acp.client({ name: "generic" }), app, (agent) =>
    agent.request<T>(WORKSTREAM_METHODS.runCommand, { sessionId: "s1", cwd: root, ...params }));
  const list = () => connectWithAcpInitialization(acp.client({ name: "generic" }), app, (agent) =>
    agent.request<{ commands: Array<{ name: string; available: boolean; reason?: string; route: string }> }>(
      WORKSTREAM_METHODS.commands, { sessionId: "s1", cwd: root }));
  return { root, db, repo, exec, app, run, list, prompts, nativeSessionIds, btwCalls, attachmentPaths, attachmentContents, attachmentRunIds };
}

describe("outward ACP commands", () => {
  it.each(["receipt after lane acquisition", "legacy marker"])("refuses actual initialized ACP management writes under %s and retries after reopen", async gate => {
    const { root, db, repo, exec, app, run, prompts } = setup();
    const session = repo.get("s1")!;
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
    const modeKey = busyMessageModeSettingKey(identity.surfaceIdentity, identity.chatKey);
    const selectProvider = (provider: string) => connectWithAcpInitialization(acp.client({ name: "management-test" }), app, (agent) =>
      agent.request(WORKSTREAM_METHODS.selectProvider, { sessionId: session.sessionId, cwd: root, provider }));
    const refuse = { code: -32002, data: { reason: "workspace_rollout_in_progress" } };
    await run({ command: "queue_mode", select: "queue" });
    expect(db.getSetting(modeKey)).toBe("queue");

    let closed = true;
    if (gate === "receipt after lane acquisition") {
      // An ACP idle lane was admitted before closure. The subsequent explicit
      // preference write must independently refuse, not rely only on the lane.
      db.raw.function("bridge_admit", { directOnly: true }, value => {
        if (closed && value !== OUTWARD_ACP_SURFACE) throw new RolloutAdmissionError();
        return value;
      });
    } else db.setSetting(IDLE_UPGRADE_FENCE_KEY, "closed");
    await expect(selectProvider("claude")).rejects.toMatchObject(refuse);
    expect(getStoredCliPreference(db, identity)).toBeNull();
    expect(outwardSelectionRevision(db, identity.chatKey)).toBe(0);
    await expect(run({ command: "queue_mode", select: "interrupt" })).rejects.toMatchObject(refuse);
    await expect(run({ command: "queue_mode", select: "reset" })).rejects.toMatchObject(refuse);
    expect(db.getSetting(modeKey)).toBe("queue");
    expect((await run({ command: "queue_mode" })).text).toContain("queue");

    // A retry while closed on an existing preference must preserve the native
    // binding and its generation as well as the preference itself.
    setUserCliPreference(db, identity, "codex");
    persistProviderSession(db, identity, "claude", "target-session");
    await expect(run({ command: "cli", select: "provider:claude" })).rejects.toMatchObject(refuse);
    expect(getStoredCliPreference(db, identity)).toBe("codex");
    expect(lookupProviderSession(db, identity, "claude")).toBe("target-session");
    expect(getHandoffReason(db, identity.surfaceIdentity, identity.chatKey, "claude")).toBeNull();
    expect(outwardSelectionRevision(db, identity.chatKey)).toBe(0);
    expect(exec.status(session).selectedProvider).toBe("codex");
    expect(prompts).toEqual([]);
    closed = false;
    db.raw.prepare("DELETE FROM settings WHERE key = ?").run(IDLE_UPGRADE_FENCE_KEY);
    await selectProvider("claude");
    expect(exec.status(session).selectedProvider).toBe("claude");
    expect(outwardSelectionRevision(db, identity.chatKey)).toBe(1);
    expect(lookupProviderSession(db, identity, "claude")).toBeNull();
    await run({ command: "queue_mode", select: "reset" });
    expect(db.getSetting(modeKey)).toBeNull();
  });


  const providerChoices = (model: string, alternative: string, effort: string) => [
    { id: "model", type: "select", category: "model", currentValue: model,
      options: [{ value: model, name: model }, { value: alternative, name: alternative }] },
    { id: "effort", type: "select", category: "thought_level", currentValue: effort,
      options: [{ value: effort, name: effort }] },
  ];
  type TargetedRead = AcpCommandResult & { choiceContext?: {
    provider: string; model: string | null; status: "observed" | "unavailable"; observedAt: number | null;
  } };

  it("reads another provider's observed choices without changing selection, settings, bindings, history or Run state", async () => {
    const prepareConfig = vi.fn(async () => {});
    const { db, repo, exec, run, prompts } = setup({ prepareConfig });
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" };
    const observedAt = Date.now();
    clearAcpSessionConfigSnapshot("codex"); clearAcpSessionConfigSnapshot("claude");
    onTestFinished(() => { clearAcpSessionConfigSnapshot("codex"); clearAcpSessionConfigSnapshot("claude"); });
    replaceAcpSessionConfigSnapshot("codex", providerChoices("codex-fast", "codex-deep", "low"), [], observedAt);
    replaceAcpSessionConfigSnapshot("claude", providerChoices("claude-fast", "claude-deep", "high"), [], observedAt);
    db.setSetting("claude", "claude-fast");
    db.setSetting(effortSettingKey("claude"), "high");
    persistProviderSession(db, identity, "codex", "codex-native");
    persistProviderSession(db, identity, "claude", "claude-native");
    db.addConvTurn("acp:c1", "user", "retained question", "codex", { surfaceIdentity: OUTWARD_ACP_SURFACE });
    const before = db.raw.prepare("SELECT total_changes() AS count").get();
    const status = exec.status(repo.get("s1")!);
    const models = await run<TargetedRead>({ command: "/models", provider: "claude" });
    expect(models.choiceContext).toEqual({ provider: "claude", model: "claude-fast", observedAt, status: "observed" });
    expect(models.options?.map(o => o.label)).toEqual(["claude-fast", "claude-deep", "Use provider default", "Use workspace default"]);
    expect(models.options?.find(o => o.selected)?.label).toBe("claude-fast");
    const effort = await run<TargetedRead>({ command: "effort", provider: "claude" });
    expect(effort.choiceContext).toEqual(models.choiceContext);
    expect(effort.options?.map(o => o.label)).toEqual(["high", "Use provider default", "Use workspace default"]);
    expect(effort.options?.find(o => o.selected)?.label).toBe("high");
    expect((await run<TargetedRead>({ command: "models", provider: "claude" })).choiceContext).toEqual(models.choiceContext);
    expect(prepareConfig).not.toHaveBeenCalled();
    expect(prompts).toEqual([]);
    expect(exec.status(repo.get("s1")!)).toEqual(status);
    expect(status.selectedProvider).toBe("codex");
    expect(db.raw.prepare("SELECT total_changes() AS count").get()).toEqual(before);
    expect(lookupProviderSession(db, identity, "codex")).toBe("codex-native");
    expect(lookupProviderSession(db, identity, "claude")).toBe("claude-native");
    expect(db.getRecentConvTurns("acp:c1", 10, undefined, OUTWARD_ACP_SURFACE).map(t => t.text)).toEqual(["retained question"]);
    // The legacy omitted-provider command still discovers the selected provider.
    expect((await run<TargetedRead>({ command: "models" })).choiceContext).toBeUndefined();
    expect(prepareConfig).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s1" }), "codex", "models");
  });

  it("reads persisted model and exact effort provenance without hydrating global or guessing a default", async () => {
    const prepareConfig = vi.fn(async () => { throw new Error("targeted read must not start discovery"); });
    const { db, run } = setup({ prepareConfig });
    clearAcpSessionConfigSnapshot("claude");
    onTestFinished(() => clearAcpSessionConfigSnapshot("claude"));
    const observedAt = Date.now() - 100;
    persistAcpSessionConfigSnapshot(db, "claude", providerChoices("claude-fast", "claude-deep", "fast-effort"), observedAt);
    db.setSetting("claude", "claude-fast");
    const persisted = JSON.parse(db.getSetting("$acp:config-snapshot:claude")!);
    expect(persisted.effortModel).toBe("claude-fast");
    expect(persisted.options.every((option: object) => !("currentValue" in option))).toBe(true);
    const before = db.raw.prepare("SELECT total_changes() AS count").get();
    const model = await run<TargetedRead>({ command: "models", provider: "claude" });
    expect(model.choiceContext).toEqual({ provider: "claude", model: "claude-fast", observedAt, status: "observed" });
    const effort = await run<TargetedRead>({ command: "effort", provider: "claude" });
    expect(effort.choiceContext).toEqual(model.choiceContext);
    expect(effort.options?.map(o => o.label)).toContain("fast-effort");
    expect(getAcpSessionConfigSnapshot("claude")).toBeNull();
    expect(db.raw.prepare("SELECT total_changes() AS count").get()).toEqual(before);
    // A legacy selected-provider path can hydrate the same stripped observation;
    // preserve its persisted association without making the targeted read hydrate.
    const hydrated = readPersistedAcpSessionConfigSnapshot(db, "claude")!;
    replaceAcpSessionConfigSnapshot("claude", hydrated.options, [], hydrated.savedAt);
    expect((await run<TargetedRead>({ command: "effort", provider: "claude" })).choiceContext).toEqual(model.choiceContext);
    clearAcpSessionConfigSnapshot("claude");
    // The same catalogue is not evidence for another configured model.
    db.setSetting("claude", "claude-deep");
    const wrongModel = await run<TargetedRead>({ command: "effort", provider: "claude" });
    expect(wrongModel.choiceContext).toMatchObject({ provider: "claude", model: "claude-deep", status: "unavailable", observedAt: null });
    expect(wrongModel.options).toEqual([]);
    // An explicit provider default does not prove which opaque model it resolves to.
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" };
    applyModelSelection(db, "claude", null, identity);
    const unknown = await run<TargetedRead>({ command: "effort", provider: "claude" });
    expect(unknown.choiceContext).toMatchObject({ provider: "claude", model: null, status: "unavailable" });
    expect(unknown.options).toEqual([]);
    // Older persisted snapshots deliberately stripped currentValue and lack model provenance.
    applyModelSelection(db, "claude", undefined, identity);
    db.setSetting("claude", "claude-fast");
    db.setSetting("$acp:config-snapshot:claude", JSON.stringify({ schemaVersion: 1, savedAt: observedAt,
      options: providerChoices("claude-fast", "claude-deep", "old-effort").map(({currentValue: _, ...option}) => option) }));
    expect((await run<TargetedRead>({ command: "models", provider: "claude" })).choiceContext?.status).toBe("observed");
    expect((await run<TargetedRead>({ command: "effort", provider: "claude" })).options).toEqual([]);
    expect(prepareConfig).not.toHaveBeenCalled();
  });

  it("does not start cold or stale provider discovery or combine observations from different models", async () => {
    const prepareConfig = vi.fn(async () => { throw new Error("targeted read must not start discovery"); });
    const { db, run } = setup({ prepareConfig });
    clearAcpSessionConfigSnapshot("claude");
    onTestFinished(() => clearAcpSessionConfigSnapshot("claude"));
    db.setSetting("claude", "claude-fast");
    expect((await run<TargetedRead>({ command: "models", provider: "claude" })).choiceContext).toEqual({
      provider: "claude", model: null, status: "unavailable", observedAt: null,
    });
    const old = Date.now() - ACP_CONFIG_SNAPSHOT_REFRESH_MS - 1;
    persistAcpSessionConfigSnapshot(db, "claude", providerChoices("claude-fast", "claude-deep", "fast-effort"), old);
    replaceAcpSessionConfigSnapshot("claude", providerChoices("claude-fast", "claude-deep", "fast-effort"), [], old);
    expect((await run<TargetedRead>({ command: "models", provider: "claude" })).options).toEqual([]);
    // A newer observation for another model supersedes a previously useful persisted one.
    persistAcpSessionConfigSnapshot(db, "claude", providerChoices("claude-fast", "claude-deep", "fast-effort"), Date.now() - 10);
    replaceAcpSessionConfigSnapshot("claude", providerChoices("claude-deep", "claude-fast", "deep-effort"), [], Date.now());
    expect((await run<TargetedRead>({ command: "effort", provider: "claude" })).options).toEqual([]);
    // Same-millisecond snapshots need not represent the same provider observation.
    const sameTime = Date.now();
    persistAcpSessionConfigSnapshot(db, "claude", providerChoices("claude-fast", "claude-deep", "fast-effort"), sameTime);
    replaceAcpSessionConfigSnapshot("claude", providerChoices("claude-deep", "claude-fast", "deep-effort"), [], sameTime);
    expect((await run<TargetedRead>({ command: "effort", provider: "claude" })).options).toEqual([]);
    expect(prepareConfig).not.toHaveBeenCalled();
  });

  it("uses the target persisted OpenRouter catalogue and preserves credential-mode filtering", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    clearAcpSessionConfigSnapshot("opencode");
    onTestFinished(() => { clearAcpSessionConfigSnapshot("opencode"); vi.unstubAllEnvs(); });
    const prepareConfig = vi.fn(async () => {});
    const { db, run, repo, exec } = setup({ chain: ["codex", "opencode"], available: ["opencode"], prepareConfig });
    const at = Date.now();
    persistAcpSessionConfigSnapshot(db, "opencode", [{ id: "models", type: "select", category: "model",
      options: [{ value: "openrouter/example/free:free", name: "Example" },
        { value: "openai/native", name: "Native" }, { value: "openrouter/scaledown/toolcall:free", name: "Hidden" }] }], at);
    const result = await run<TargetedRead>({ command: "models", provider: "opencode" });
    expect(result.choiceContext).toEqual({ provider: "opencode", model: null, observedAt: at, status: "observed" });
    expect(result.options?.map(o => ({ label: o.label, tier: o.tier }))).toEqual([{ label: "Example (Free)", tier: "free" }]);
    expect(exec.status(repo.get("s1")!).selectedProvider).toBe("codex");
    expect(getAcpSessionConfigSnapshot("opencode")).toBeNull();
    // A native-only observation is not an OpenRouter catalogue.
    persistAcpSessionConfigSnapshot(db, "opencode", [{ id: "models", type: "select", category: "model",
      options: [{ value: "openai/native", name: "Native" }] }]);
    expect((await run<TargetedRead>({ command: "models", provider: "opencode" })).choiceContext?.status).toBe("unavailable");
    expect(prepareConfig).not.toHaveBeenCalled();
  });

  it("does not start or cancel another Run while reading a provider cache during execution", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const prepareConfig = vi.fn(async () => { throw new Error("targeted read must not start discovery"); });
    const { app, db, repo, exec, run, prompts } = setup({ gate, prepareConfig });
    clearAcpSessionConfigSnapshot("claude");
    onTestFinished(() => clearAcpSessionConfigSnapshot("claude"));
    db.setSetting("claude", "claude-fast");
    const active = connectWithAcpInitialization(acp.client({ name: "generic" }), app, agent =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "existing Run" }] }));
    try {
      await vi.waitFor(() => expect(prompts).toEqual(["existing Run"]));
      const before = exec.status(repo.get("s1")!);
      expect(before.state).toBe("running");
      expect((await run<TargetedRead>({ command: "models", provider: "claude" })).choiceContext?.status).toBe("unavailable");
      replaceAcpSessionConfigSnapshot("claude", providerChoices("claude-fast", "claude-deep", "high"));
      expect((await run<TargetedRead>({ command: "effort", provider: "claude" })).choiceContext?.status).toBe("observed");
      expect(exec.status(repo.get("s1")!)).toEqual(before);
      expect(prompts).toEqual(["existing Run"]);
      expect(prepareConfig).not.toHaveBeenCalled();
    } finally {
      release();
      await active;
    }
  });

  it("rejects target mutations, invalid or unavailable providers and mismatched workspace authority before discovery", async () => {
    const prepareConfig = vi.fn(async () => {});
    const { db, root, run, repo, exec } = setup({ available: ["codex"], prepareConfig });
    const other = join(root, "other"); mkdirSync(other);
    const before = db.raw.prepare("SELECT total_changes() AS count").get();
    for (const params of [
      { command: "models", provider: "claude" },
      { command: "models", provider: "unknown" },
      { command: "models", provider: "" },
      { command: "models", provider: null },
      { command: "models", provider: "codex", argument: "anything" },
      { command: "models", provider: "codex", select: "workspace-default" },
      { command: "effort", provider: "codex", confirm: false },
      { command: "reset", provider: "codex", confirm: true },
      { command: "switch", provider: "codex", select: "provider:claude" },
      { command: "stop", provider: "codex" },
      { command: "models", provider: "codex", cwd: other },
      { command: "models", provider: "codex", cwd: tmpdir() },
      { command: "models", provider: "codex", sessionId: "unknown" },
    ]) await expect(run(params)).rejects.toMatchObject({ code: -32602 });
    expect(prepareConfig).not.toHaveBeenCalled();
    expect(db.raw.prepare("SELECT total_changes() AS count").get()).toEqual(before);
    expect(exec.status(repo.get("s1")!).selectedProvider).toBe("codex");
  });

  it("shows every live provider-advertised model and effort option in outward Desk commands", async () => {
    clearAcpSessionConfigSnapshot("codex");
    onTestFinished(() => clearAcpSessionConfigSnapshot("codex"));
    const discover = vi.fn(async (_session: unknown, provider: BotKind, _command: "models" | "effort") => {
      replaceAcpSessionConfigSnapshot(provider, [
        { id: "model", type: "select", category: "model", currentValue: "fast", options: [{ value: "fast", name: "Fast" }, { value: "deep", name: "Deep" }] },
        { id: "effort", type: "select", category: "thought_level", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
      ]);
    });
    const { run } = setup({ prepareConfig: discover });
    expect((await run({ command: "models" })).options?.map((option) => option.label))
      .toEqual(["Fast", "Deep", "Use provider default", "Use workspace default"]);
    expect((await run({ command: "effort" })).options?.map((option) => option.label))
      .toEqual(["Low", "High", "Use provider default", "Use workspace default"]);
    expect(discover).toHaveBeenCalledTimes(2);
    expect(discover).toHaveBeenNthCalledWith(1, expect.objectContaining({ cwd: expect.any(String) }), "codex", "models");
    expect(discover).toHaveBeenNthCalledWith(2, expect.objectContaining({ cwd: expect.any(String) }), "codex", "effort");
  });

  it("keeps same-provider Workstream model and effort selections independent", async () => {
    clearAcpSessionConfigSnapshot("codex");
    onTestFinished(() => clearAcpSessionConfigSnapshot("codex"));
    const { run, repo, root, db } = setup({ prepareConfig: async () => {
      replaceAcpSessionConfigSnapshot("codex", [
        { id: "model", type: "select", category: "model", currentValue: "fast", options: [{ value: "fast", name: "Fast" }, { value: "deep", name: "Deep" }] },
        { id: "effort", type: "select", category: "thought_level", currentValue: "low", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
      ]);
    } });
    db.setSetting("codex", "fast");
    db.setSetting(effortSettingKey("codex"), "low");
    repo.create({ sessionId: "s2", conversationId: "acp:c2", cwd: root });
    for (const [command, first, second] of [["models", "Deep", "Fast"], ["effort", "High", "Low"]] as const) {
      const options = (await run({ command })).options!;
      const firstToken = options.find(option => option.label === first)!.token;
      const secondToken = options.find(option => option.label === second)!.token;
      await run({ command, select: firstToken });
      await run({ sessionId: "s2", command, select: secondToken });
      expect((await run({ command })).options?.find(option => option.selected)?.token).toBe(firstToken);
      expect((await run({ sessionId: "s2", command })).options?.find(option => option.selected)?.token).toBe(secondToken);
    }
    expect(db.getSetting("codex")).toBe("fast");
    expect(db.getSetting(effortSettingKey("codex"))).toBe("low");
    const reopened = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    dbs.push(reopened);
    const firstIdentity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" };
    expect(readModelPreference(reopened, "codex", firstIdentity).value).toBe("deep");
    expect(resolveEffort("codex", reopened, {}, firstIdentity)).toBe("high");
    expect(readModelPreference(reopened, "claude", firstIdentity).value).toBeNull();
    expect(resolveEffort("claude", reopened, {}, firstIdentity)).toBeNull();
    const defaultToken = (await run({ command: "models" })).options!.find(option => option.label === "Use provider default")!.token;
    await run({ command: "models", select: defaultToken });
    expect((await run({ command: "models" })).options?.find(option => option.selected)?.label).toBe("Use provider default");
    expect((await run({ sessionId: "s2", command: "models" })).options?.find(option => option.selected)?.label).toBe("Fast");
    await run({ command: "models", select: "workspace-default" });
    expect((await run({ command: "models" })).options?.find(option => option.selected)?.label).toBe("Fast");
    expect((await run({ command: "effort" })).options?.find(option => option.selected)?.label).toBe("High");
    await run({ command: "effort", select: "workspace-default" });
    expect(resolveEffort("codex", reopened, {}, firstIdentity)).toBe("low");
    db.setSetting("codex", "deep");
    db.setSetting(effortSettingKey("codex"), "high");
    expect((await run({ command: "models" })).options?.find(option => option.selected)?.label).toBe("Deep");
    expect((await run({ command: "effort" })).options?.find(option => option.selected)?.label).toBe("High");
    expect((await run({ sessionId: "s2", command: "models" })).options?.find(option => option.selected)?.label).toBe("Fast");
    expect((await run({ sessionId: "s2", command: "effort" })).options?.find(option => option.selected)?.label).toBe("Low");
  });

  it.each(["environment", "credential file"] as const)("offers exact OpenRouter models with known free choices and no unapproved default or native account (%s)", async (source) => {
    const credentialRoot = mkdtempSync(join(tmpdir(), "agent-bridge-openrouter-credential-"));
    roots.push(credentialRoot);
    vi.stubEnv("CREDENTIALS_DIRECTORY", source === "credential file" ? credentialRoot : undefined);
    vi.stubEnv("OPENROUTER_API_KEY", source === "environment" ? "test-key" : "");
    if (source === "credential file") writeFileSync(join(credentialRoot, "OPENROUTER_API_KEY"), "test-key");
    clearAcpSessionConfigSnapshot("opencode");
    onTestFinished(() => { clearAcpSessionConfigSnapshot("opencode"); vi.unstubAllEnvs(); });
    const free = "openrouter/example/free-model:free";
    const paid = "openrouter/example/paid-model";
    const { run, db, repo, root } = setup({ chain: ["opencode"], prepareConfig: async () => {
      replaceAcpSessionConfigSnapshot("opencode", [{
        id: "model", type: "select", category: "model", currentValue: free,
        options: [{ value: free, name: "Example Free" }, { value: paid, name: "Example Paid" },
          { value: "openai/gpt", name: "Native account" }],
      }]);
    } });
    const choices = (await run({ command: "models" })).options!;
    expect(choices.map(choice => choice.label)).toEqual(["Example Free (Free)", "Example Paid (Check pricing)"]);
    await run({ command: "models", select: choices[0].token });
    repo.create({ sessionId: "s2", conversationId: "acp:c2", cwd: root });
    const other = await run({ sessionId: "s2", command: "models" });
    expect(other.options?.some(choice => choice.selected)).toBe(false);
    await run({ sessionId: "s2", command: "models", select: choices[1].token });
    expect((await run({ command: "models" })).options?.find(choice => choice.selected)?.token).toBe(choices[0].token);
    expect((await run({ sessionId: "s2", command: "models" })).options?.find(choice => choice.selected)?.token).toBe(choices[1].token);
    expect(db.getSetting("opencode")).toBeNull();
  });

  it("enriches OpenRouter models with clean names, router/free classification, vendor groups, and deterministic order", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    clearAcpSessionConfigSnapshot("opencode");
    onTestFinished(() => { clearAcpSessionConfigSnapshot("opencode"); vi.unstubAllEnvs(); });
    const { run } = setup({ chain: ["opencode"], prepareConfig: async () => {
      replaceAcpSessionConfigSnapshot("opencode", [{
        id: "model", type: "select", category: "model",
        options: [
          { value: "openrouter/openai/gpt-5", name: "openrouter/GPT-5" },
          { value: "openrouter/scaledown/toolcall:free", name: "openrouter/Toolcall (free)" },
          { value: "openrouter/nvidia/nemotron-3.5-lightning:free", name: "openrouter/Nemotron 3.5 Lightning (free)" },
          { value: "openrouter/openrouter/auto", name: "openrouter/Auto Router" },
          { value: "openrouter/openrouter/free", name: "openrouter/Free Models Router" },
          { value: "openrouter/~anthropic/claude-opus-4.6", name: "openrouter/Claude Opus 4.6" },
          { value: "openrouter/meta-llama/llama-4-scout", name: "openrouter/Llama 4 Scout" },
          { value: "openrouter/google/gemma-4-26b-a4b-it:free", name: "openrouter/Gemma 4 26B A4B  (free)" },
          { value: "openai/native-model", name: "Native model" },
        ],
      }]);
    } });

    const choices = (await run({ command: "models" })).options!;
    expect(choices.map((c) => ({
      label: c.label,
      displayName: c.displayName,
      group: c.group,
      tier: c.tier,
      router: c.router,
    }))).toEqual([
      { label: "Free Models Router (Free)", displayName: "Free Models Router", group: "Routers", tier: "free", router: true },
      { label: "Auto Router (Check pricing)", displayName: "Auto Router", group: "Routers", tier: "paid", router: true },
      { label: "Gemma 4 26B A4B (Free)", displayName: "Gemma 4 26B A4B", group: "Google", tier: "free", router: undefined },
      { label: "Nemotron 3.5 Lightning (Free)", displayName: "Nemotron 3.5 Lightning", group: "NVIDIA", tier: "free", router: undefined },
      { label: "Claude Opus 4.6 (Check pricing)", displayName: "Claude Opus 4.6", group: "Anthropic", tier: "paid", router: undefined },
      { label: "Llama 4 Scout (Check pricing)", displayName: "Llama 4 Scout", group: "Meta", tier: "paid", router: undefined },
      { label: "GPT-5 (Check pricing)", displayName: "GPT-5", group: "OpenAI", tier: "paid", router: undefined },
    ]);
  });

  it("does not advertise OpenCode as automatic fallback for an unselected Workstream", () => {
    const { exec, repo } = setup({ chain: ["codex", "opencode"], available: ["opencode"] });
    expect(exec.status(repo.get("s1")!)).toMatchObject({ selectedProvider: "codex", nextProvider: null });
  });

  it("rejects an explicitly selected OpenCode after its connection is removed", async () => {
    const { app, db, exec, repo, prompts } = setup({ chain: ["codex", "claude"] });
    setUserCliPreference(db, { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" }, "opencode");
    expect(exec.status(repo.get("s1")!)).toMatchObject({ selectedProvider: "opencode", nextProvider: "opencode" });
    await expect(connectWithAcpInitialization(acp.client({ name: "generic" }), app, agent =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "do not run" }] }))).rejects.toThrow();
    expect(prompts).toEqual([]);
  });

  it("projects provider-aware command availability from one status snapshot", async () => {
    const { list, exec } = setup();
    const status = vi.spyOn(exec, "status");

    const commands = await list();

    expect(commands.commands.length).toBeGreaterThan(0);
    expect(status).toHaveBeenCalledTimes(1);
  });

  it("publishes a provider-aware catalogue with explicit disabled reasons", async () => {
    const { list, run, exec, repo } = setup();
    const byName = (await list()).commands;
    const names = byName.map((c) => c.name);
    for (const name of ["start", "reset", "models", "effort", "queue_mode", "skills", "usage", "narration", "context", "btw", "stop", "cli", "switch", "sensors", "autonomy", "help", "new", "status"]) {
      expect(names).toContain(name);
    }
    const get = (name: string) => byName.find((c) => c.name === name)!;
    expect(get("usage")).toMatchObject({ available: true });
    expect(get("narration")).toMatchObject({ available: false, reason: "only available on Antigravity" });
    expect(get("queue_mode")).toMatchObject({ available: true, selectable: true });
    expect(get("sensors").available).toBe(false);
    expect(get("autonomy").available).toBe(false);
    expect(get("stop").route).toBe("session/cancel");
    expect(get("new").description).toBe("Create a session");
    expect((await run({ command: "new" })).text).toBe("Create a new session with session/new.");

    exec.selectProvider(repo.get("s1")!, "claude");
    const claude = (await list()).commands;
    expect(claude.find((c) => c.name === "usage")).toMatchObject({ available: false, reason: "only available on Codex" });
  });

  it("advertises command controls only when their owners are wired", async () => {
    const { app, root } = setup();
    const initialized = await connectWithAcpInitialization(acp.client({ name: "generic" }), app, (agent) =>
      agent.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} }));
    expect(initialized.agentCapabilities?._meta).toEqual({ "agent-bridge": { workstreams: 1, workstreamObservation: 1, commands: 1, providerChoiceReads: 1, busyMessages: 1 } });
    const bare = await connectWithAcpInitialization(acp.client({ name: "generic" }), createOutwardAcpAgent({ workspaceRoot: root }), agent =>
      agent.request(acp.methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} }));
    expect(bare.agentCapabilities?._meta?.["agent-bridge"]).toBeUndefined();
  });

  it("keeps recovery and provider-switch commands available when the selected provider is unavailable", async () => {
    const { list } = setup({ available: ["claude"] });
    const byName = (await list()).commands;
    expect(byName.find((c) => c.name === "models")).toMatchObject({ available: false, reason: "codex is not installed or authenticated" });
    expect(byName.find((c) => c.name === "cli")?.available).toBe(true);
    expect(byName.find((c) => c.name === "reset")?.available).toBe(true);
  });

  it("runs read-only owners and fails closed for unavailable or unknown commands", async () => {
    const { run } = setup();
    expect((await run({ command: "context" })).text).toContain("Context status");
    expect((await run({ command: "/start" })).text).toContain("bridge ready");
    expect((await run({ command: "usage" })).text).toBe("Codex usage: 12%");
    await expect(run({ command: "narration" })).rejects.toMatchObject({ code: -32602 });
    await expect(run({ command: "autonomy" })).rejects.toMatchObject({ code: -32602 });
    await expect(run({ command: "nonsense" })).rejects.toMatchObject({ code: -32602 });
    await expect(run({ command: "context", select: "x" })).rejects.toMatchObject({ code: -32602 });
  });

  it("forwards literal slash text without resetting history or cancelling an active Run", async () => {
    const { app, prompts, db } = setup();
    db.addConvTurn("acp:c1", "user", "existing history", "codex", { surfaceIdentity: OUTWARD_ACP_SURFACE });
    const texts = ["/status", "/reset", "/stop", "/models", "/STOP", "/cli claude", "/btw hi"];
    for (const text of texts) {
      await connectWithAcpInitialization(acp.client({ name: "generic" }), app, (agent) =>
        agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text }] }));
    }
    expect(prompts).toEqual(texts);
    expect(db.getRecentConvTurns("acp:c1", 30, undefined, OUTWARD_ACP_SURFACE).map((turn) => turn.text))
      .toEqual(["existing history", ...texts.flatMap((text) => [text, "answer from codex"])]);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const active = setup({ gate });
    const pending = connectWithAcpInitialization(acp.client({ name: "generic" }), active.app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "long" }] }));
    for (let i = 0; i < 50 && !active.prompts.length; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    expect(active.exec.status(active.repo.get("s1")!).state).toBe("running");
    expect(active.exec.statusMany([active.repo.get("s1")!])[0]?.state).toBe("running");
    await expect(connectWithAcpInitialization(acp.client({ name: "generic" }), active.app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "/stop" }] })))
      .rejects.toMatchObject({ code: -32002 });
    expect(active.exec.status(active.repo.get("s1")!).state).toBe("running");
    release();
    expect((await pending).stopReason).toBe("end_turn");
  });

  it("ingests ACP resource and image blocks for the Run and removes task files after completion", async () => {
    const { root, app, attachmentPaths, attachmentContents, attachmentRunIds, prompts } = setup();
    const result = await connectWithAcpInitialization(acp.client({ name: "generic" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, {
        sessionId: "s1",
        prompt: [
          { type: "text", text: "Read these files" },
          { type: "resource", resource: { uri: "file:///input/report.csv", mimeType: "text/csv", text: "name\nAda\n" } },
          { type: "image", uri: "file:///input/chart.png", mimeType: "image/png", data: Buffer.from("png fixture").toString("base64") },
        ],
      }));
    expect(result.stopReason).toBe("end_turn");
    const paths = attachmentPaths[0]!;
    expect(paths).toHaveLength(2);
    expect(paths.every((path) => path.startsWith(root))).toBe(true);
    expect(attachmentContents[0]).toEqual(["name\nAda\n", "png fixture"]);
    expect(attachmentRunIds[0]).toMatch(/^[a-f0-9-]{36}$/);
    expect(prompts[0]).toContain("[Attached file: 01-report.csv]");
    expect(prompts[0]).toContain("[Attached file: 02-chart.png]");
    expect(paths.every((path) => !existsSync(path))).toBe(true);
  });

  it("stages embedded attachments inside a nested authorized Workstream directory", async () => {
    const { root, repo, app, attachmentPaths } = setup();
    const nested = join(root, "nested-workstream");
    mkdirSync(nested);
    repo.create({ sessionId: "nested", conversationId: "acp:nested", cwd: nested });
    await connectWithAcpInitialization(acp.client({ name: "generic" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, {
        sessionId: "nested",
        prompt: [{ type: "resource", resource: { uri: "file:///input/notes.txt", mimeType: "text/plain", text: "nested content" } }],
      }));
    const stagedPath = attachmentPaths[0]![0]!;
    expect(stagedPath.startsWith(join(nested, ".agent-bridge-attachments-"))).toBe(true);
    expect(existsSync(stagedPath)).toBe(false);
  });

  it("removes staged files when the Workstream Run is cancelled", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { app, run, attachmentPaths } = setup({ gate });
    const done = connectWithAcpInitialization(acp.client({ name: "generic" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, {
        sessionId: "s1",
        prompt: [{ type: "resource", resource: { uri: "file:///input/notes.md", mimeType: "text/markdown", text: "cancel me" } }],
      }));
    for (let i = 0; i < 50 && !attachmentPaths[0]; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    const paths = attachmentPaths[0]!;
    expect(paths).toHaveLength(1);
    const stopping = run({ command: "stop" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await stopping;
    expect((await done).stopReason).toBe("cancelled");
    expect(paths.every((path) => !existsSync(path))).toBe(true);
  });


  for (const command of ["stop", "reset"] as const) {
    it(`allows /${command} to cancel a waiting ordinary Desk continuation through real ACP command dispatch`, async () => {
      const { run, exec, repo, db } = setup();
      const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" };
      db.insertRun("ordinary-wait-origin", identity, "codex");
      const pending = requestRunContinuation(db, {
        originRunId: "ordinary-wait-origin", ...identity, provider: "codex",
        afterSeconds: 60, reason: "Finish safely later", outwardSessionId: "s1",
      });
      expect(db.updateRunCompleted("ordinary-wait-origin", "waiting", "provider-session")).toBe(true);
      expect(exec.status(repo.get("s1")!).state).toBe("waiting");

      const result = await run({ command, ...(command === "reset" ? { confirm: true } : {}) });
      expect(result.command).toBe(command);
      const outstanding = listRunContinuations(db, OUTWARD_ACP_SURFACE)
        .filter((item) => item.id === pending.id && (item.state === "pending" || item.state === "claimed"));
      expect(outstanding).toHaveLength(0);
      expect(exec.status(repo.get("s1")!).state).not.toBe("waiting");
    });
  }

  it("prefers retained live occupancy of the bound root over old totals, replay and child sessions", async () => {
    const { root, app, db } = setup();
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" };
    const native = "native-current";
    const old = "completed-context";
    const running = "resumed-context";
    const firstAt = 1_800_000_000_000;
    db.insertRun(old, identity, "codex");
    db.insertEvent(old, 1, "run.completed", new Date(firstAt).toISOString(), {
      sessionId: native,
      telemetry: { contextEndTokens: 40_000, contextWindowTokens: 250_000, contextObservedAtMs: firstAt },
    });
    expect(db.updateRunCompleted(old, "done", native)).toBe(true);
    persistProviderSession(db, identity, "codex", native, old);
    db.insertRun(running, identity, "codex");
    function observe(seq: number, used: number, rootSession: string, notificationSession: string,
      channel = "live", bot = "codex") {
      db.insertEvent(running, seq, "acp.event", new Date(firstAt + seq).toISOString(), {
        bot, event: {
          kind: "session_update", channel, acpSessionId: rootSession,
          notification: { sessionId: notificationSession, update: { sessionUpdate: "usage_update", used, size: 250_000 } },
        },
      });
    }
    observe(1, 72_000, native, native);
    observe(2, 81_000, native, native, "replay");
    observe(3, 82_000, native, "child-session");
    observe(4, 83_000, "other-native", native);
    observe(5, 84_000, native, native, "live", "claude");
    observe(7, -1, native, native);
    const read = () => connectWithAcpInitialization(acp.client({ name: "live-occupancy" }), app, (agent) =>
      agent.request(WORKSTREAM_METHODS.status, { sessionId: "s1", cwd: root }));
    const expected = { status: { context: { used: 72_000, size: 250_000, observedAt: firstAt + 1 } } };
    await expect(read()).resolves.toMatchObject(expected);
    // A later fallback retags the Run, but not already retained provider evidence.
    const { RunRepository } = await import("../src/repositories/runRepository.js");
    expect(new RunRepository(db.raw).updateRunningRunBot(running, "claude")).toBe(true);
    expect(db.updateRunFailed(running, "provider closed")).toBe(true);
    await expect(read()).resolves.toMatchObject(expected);
  });

  it.each(["rotate", "reset"])("clears shown occupancy when %s clears the bound session", async command => {
    const { root, run, app, db } = setup();
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" };
    const runId = "observed-context";
    const sessionId = "native-with-observation";
    const observedAt = 1_800_000_000_000;
    db.insertRun(runId, identity, "codex");
    db.insertEvent(runId, 1, "run.completed", new Date(observedAt).toISOString(), {
      sessionId,
      telemetry: { contextEndTokens: 123_000, contextWindowTokens: 250_000, contextObservedAtMs: observedAt },
    });
    expect(db.updateRunCompleted(runId, "retained", sessionId)).toBe(true);
    persistProviderSession(db, identity, "codex", sessionId, runId);
    const read = () => connectWithAcpInitialization(acp.client({ name: "occupancy-after-reset" }), app, (agent) =>
      agent.request(WORKSTREAM_METHODS.status, { sessionId: "s1", cwd: root }));

    await expect(read()).resolves.toMatchObject({ status: { context: { used: 123_000, size: 250_000, observedAt } } });
    await run({ command, confirm: true, _meta: { "agent-bridge/rotate-origin": "desk_acp" } });
    await expect(read()).resolves.toMatchObject({ status: { context: null } });
    expect(rotateAudits(db)).toEqual(command === "rotate" ? [{
      workstreamId: "s1", initiator: "desk_acp", initiatorEvidence: "adapter_report", provider: "codex", context: { used: 123_000, size: 250_000, observedAt },
    }] : []);
  });

  it("audits a generic ACP rotation without a Run and leaves the public cursor unchanged", async () => {
    const { db, root, run } = setup();
    const log = new WorkstreamChangeLog(db.raw);
    const before = log.poll(root, { cursor: null });
    await run({ command: "rotate", confirm: true });
    expect(rotateAudits(db)).toEqual([{ workstreamId: "s1", initiator: "acp", initiatorEvidence: "transport", provider: "codex", context: null }]);
    expect(log.poll(root, { cursor: before.cursor })).toEqual(before);
  });

  it.each([
    { used: 150_000, idleMs: 0, reason: "context_red" },
    { used: 100_000, idleMs: 61 * 60_000, reason: "context_amber_cold" },
    { used: 149_999, idleMs: 0, reason: null },
  ])("checks $used tokens at admission after $idleMs ms idle", async ({ used, idleMs, reason }) => {
    const { db, root, app, nativeSessionIds } = setup({ onExecute: () => {
      expect(lookupProviderSession(db, identity, "codex")).toBe(reason ? null : "old-native");
      expect(getHandoffReason(db, identity.surfaceIdentity, identity.chatKey, "codex")).toBe(reason ? "auto_rotate" : null);
      expect(db.getLatestRunForConversation(identity)).toMatchObject({ run_id: "run-1", status: "running" });
    } });
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" };
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    const observedAt = Date.now() - idleMs;
    db.insertRun("previous-run", identity, "codex");
    const scratch = writeScratch(db.raw, identity, {
      runId: "previous-run", serviceId: lane.serviceId, laneRunId: lane.runId,
      acquisitionId: lane.acquisitionId, provider: "codex",
    }, 0, "Keep working notes");
    db.insertEvent("previous-run", 1, "run.completed", new Date(observedAt).toISOString(), {
      sessionId: "old-native",
      telemetry: { contextEndTokens: used, contextWindowTokens: 250_000, contextObservedAtMs: observedAt },
    });
    expect(db.updateRunCompleted("previous-run", "seeded", "old-native")).toBe(true);
    db.unlock(lane);
    persistProviderSession(db, identity, "codex", "old-native", "previous-run");
    db.addConvTurn(identity.chatKey, "user", "Keep prior conversation", "codex", { surfaceIdentity: identity.surfaceIdentity });
    const history = () => db.getConvHistoryPage(identity.chatKey, 50, undefined, identity.surfaceIdentity).turns;
    const previousTurns = history();
    const log = new WorkstreamChangeLog(db.raw);
    const cursor = log.poll(root, { cursor: null }).cursor;

    await connectWithAcpInitialization(acp.client({ name: "admission-rotation" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "next prompt" }] }));

    expect(nativeSessionIds).toEqual([reason ? null : "old-native"]);
    expect(lookupProviderSession(db, identity, "codex")).toBe("codex-session");
    expect(readScratch(db.raw, identity)).toEqual(scratch);
    expect(history()).toEqual([...previousTurns,
      expect.objectContaining({ role: "user", text: "next prompt" }),
      expect.objectContaining({ role: "assistant", text: "answer from codex" }),
    ]);
    expect(log.poll(`audit:${root}`, { cursor: "0" }).events).toMatchObject(reason ? [{
      name: "workstream.session.rotated",
      data: { initiator: "auto", initiatorEvidence: "core", provider: "codex", reason, context: { used, size: 250_000, observedAt } },
    }] : []);
    const publicFeed = log.poll(root, { cursor });
    expect(publicFeed.events.map(event => event.name)).toEqual([
      "workstream.state.changed", "workstream.run.completed", "workstream.state.changed",
    ]);
    expect(log.poll(root, { cursor: publicFeed.cursor })).toMatchObject({ cursor: publicFeed.cursor, events: [] });
  });

  it.each(["pending", "claimed", "ordinary resume"] as const)("leaves a %s ordinary continuation on its bound session", async mode => {
    const { db, repo, exec, nativeSessionIds } = setup();
    const session = repo.get("s1")!;
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
    const now = Date.now();
    db.insertRun("wake-origin", identity, "codex");
    persistProviderSession(db, identity, "codex", "bound-native", "wake-origin");
    const wake = requestRunContinuation(db, {
      originRunId: "wake-origin", ...identity, provider: "codex", afterSeconds: 60,
      reason: "Continue in place", outwardSessionId: session.sessionId,
    });
    db.insertEvent("wake-origin", 1, "run.completed", new Date(now).toISOString(), {
      sessionId: "bound-native",
      telemetry: { contextEndTokens: 160_000, contextWindowTokens: 250_000, contextObservedAtMs: now },
    });
    expect(db.updateRunCompleted("wake-origin", "waiting", "bound-native")).toBe(true);
    const claim = mode === "pending" ? null : claimDueRunContinuation(db, wake.id, Date.parse(wake.dueAt) + 1, { runId: "wake-worker" });
    expect(listRunContinuations(db, identity.surfaceIdentity)[0].state).toBe(mode === "pending" ? "pending" : "claimed");
    const contextRead = vi.spyOn(db, "latestRunContext");

    await expect(exec.execute({
      session, prompt: "next objective", signal: new AbortController().signal, onUpdate: () => {},
      ...(mode === "ordinary resume" ? { ordinaryResume: {
        id: wake.id, claimToken: claim!.claimToken!, provider: "codex" as const, providerSessionId: "bound-native",
      } } : {}),
    })).resolves.toMatchObject({ stopReason: "end_turn" });

    expect(nativeSessionIds).toEqual(["bound-native"]);
    expect(contextRead).not.toHaveBeenCalled();
    expect(rotateAudits(db)).toEqual([]);
  });

  it("admits an ordinary Run when the optional rotation binding lookup throws", async () => {
    const { db, repo, exec, nativeSessionIds } = setup();
    const session = repo.get("s1")!;
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
    persistProviderSession(db, identity, "codex", "bound-native");
    const bindingRead = vi.spyOn(db, "getAcpSessionBinding").mockImplementationOnce(() => {
      throw new Error("optional native binding lookup failed");
    });
    const contextRead = vi.spyOn(db, "latestRunContext");

    await expect(exec.execute({ session, prompt: "next objective", signal: new AbortController().signal, onUpdate: () => {} }))
      .resolves.toMatchObject({ stopReason: "end_turn" });

    expect(bindingRead).toHaveBeenCalledTimes(2);
    expect(nativeSessionIds).toEqual(["bound-native"]);
    expect(contextRead).not.toHaveBeenCalled();
    expect(rotateAudits(db)).toEqual([]);
  });

  it("rotates only the native session and retains conversation and working notes", async () => {
    const { run, app, db, list, nativeSessionIds } = setup();
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" };
    const lane = db.acquireLock(identity.surfaceIdentity, identity.chatKey)!;
    db.insertRun("seed-notes", identity, "codex");
    const scratch = writeScratch(db.raw, identity, {
      runId: "seed-notes", serviceId: lane.serviceId, laneRunId: lane.runId,
      acquisitionId: lane.acquisitionId, provider: "codex",
    }, 0, "Keep the open decisions");
    expect(db.updateRunCompleted("seed-notes", "seeded", null)).toBe(true);
    db.unlock(lane);
    await connectWithAcpInitialization(acp.client({ name: "rotation" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "before rotate" }] }));
    const history = db.getConvHistoryPage(identity.chatKey, 50, undefined, identity.surfaceIdentity);
    expect(lookupProviderSession(db, identity, "codex")).toBe("codex-session");

    db.insertRun("waiting-on-other-provider", identity, "claude");
    const other = requestRunContinuation(db, {
      originRunId: "waiting-on-other-provider", ...identity, provider: "claude",
      afterSeconds: 60, reason: "Continue separately", outwardSessionId: "s1",
    });
    expect(db.updateRunCompleted("waiting-on-other-provider", "waiting", "claude-session")).toBe(true);
    persistProviderSession(db, identity, "claude", "claude-session", "waiting-on-other-provider");

    expect((await list()).commands.find(entry => entry.name === "rotate")).toMatchObject({ requiresConfirmation: true, supportsExpectedProvider: true });
    await expect(run({ command: "rotate" })).rejects.toMatchObject({ code: -32602 });
    expect(rotateAudits(db)).toEqual([]);
    expect(lookupProviderSession(db, identity, "codex")).toBe("codex-session");
    await expect(run({ command: "rotate", confirm: true })).resolves.toMatchObject({
      command: "rotate", session: { state: "fresh_on_next_run", provider: "codex" },
      kept: ["history", "working_notes", "collaboration_context", "pending_work"],
    });
    expect(lookupProviderSession(db, identity, "codex")).toBeNull();
    expect(getHandoffReason(db, identity.surfaceIdentity, identity.chatKey, "codex")).toBe("manual_rotate");
    expect(readScratch(db.raw, identity)).toEqual(scratch);
    expect(db.getConvHistoryPage(identity.chatKey, 50, undefined, identity.surfaceIdentity)).toEqual(history);
    expect(listRunContinuations(db, OUTWARD_ACP_SURFACE).find(wake => wake.id === other.id)?.state).toBe("pending");
    expect(ordinaryWakeBindingAuthorised(db, other, "claude-session", lookupProviderSession(db, identity, "claude"))).toBe(true);

    await connectWithAcpInitialization(acp.client({ name: "after-rotate" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "after rotate" }] }));
    expect(nativeSessionIds).toEqual([null, null]);
  });

  it("does not stop or rotate a different provider than the caller confirmed", async () => {
    const { run, db, exec } = setup();
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" };
    db.insertRun("new-provider-run", identity, "codex");
    const stop = vi.spyOn(exec, "cancelActive").mockResolvedValue("confirmed");
    persistProviderSession(db, identity, "codex", "keep-this-session");
    const result = await run({ command: "rotate", confirm: true, argument: "provider:claude" }).catch(error => error);
    expect(stop).not.toHaveBeenCalled();
    expect(result).toMatchObject({ code: -32602 });
    expect(lookupProviderSession(db, identity, "codex")).toBe("keep-this-session");
    expect(rotateAudits(db)).toEqual([]);
  });

  it("waits for the running execution to stop before clearing its binding", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { run, app, db, prompts } = setup({ gate });
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" };
    persistProviderSession(db, identity, "codex", "previous-session");
    const running = connectWithAcpInitialization(acp.client({ name: "active-rotate" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "stop this Run" }] }));
    try {
      await vi.waitFor(() => expect(prompts).toHaveLength(1));
      const rotate = run({ command: "rotate", confirm: true, argument: "provider:codex" });
      try {
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(lookupProviderSession(db, identity, "codex")).toBe("previous-session");
      } finally {
        release();
      }
      expect((await running).stopReason).toBe("cancelled");
      await expect(rotate).resolves.toMatchObject({ command: "rotate", session: { state: "fresh_on_next_run" } });
      expect(lookupProviderSession(db, identity, "codex")).toBeNull();
    } finally { release(); }
  });

  it.each(["archived", "successor"])("does not rotate after the observed Run stops and the Workstream changes: %s", async change => {
    const { run, repo, exec, db } = setup();
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" };
    db.insertRun("rotate-observed", identity, "codex");
    persistProviderSession(db, identity, "codex", "old-session");
    vi.spyOn(exec, "cancelActive").mockImplementationOnce(async (_session, expectedRunId) => {
      expect(expectedRunId).toBe("rotate-observed");
      expect(db.updateRunCompleted("rotate-observed", "settled", "old-session")).toBe(true);
      if (change === "archived") repo.update("s1", { archived: true });
      else {
        db.insertRun("rotate-successor", identity, "codex");
        expect(db.updateRunCompleted("rotate-successor", "settled", "new-session")).toBe(true);
        persistProviderSession(db, identity, "codex", "new-session", "rotate-successor");
      }
      return "confirmed";
    });
    await expect(run({ command: "rotate", confirm: true })).rejects.toMatchObject({ code: change === "archived" ? -32602 : -32002 });
    expect(lookupProviderSession(db, identity, "codex")).toBe(change === "archived" ? "old-session" : "new-session");
    expect(getHandoffReason(db, identity.surfaceIdentity, identity.chatKey, "codex")).toBeNull();
    expect(rotateAudits(db)).toEqual([]);
  });

  it.each(["manual", "auto", "rotate then switch", "switch then rotate", "no preference", "other wake", "future other wake", "legacy", "claimed", "forged", "collaboration resume", "stop", "reset"] as const)("carries a proven pending wake across %s rotation", async mode => {
    const { run, db, repo, exec, nativeSessionIds, prompts, app, root } = setup();
    const session = repo.get("s1")!;
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: session.conversationId };
    if (mode !== "no preference") setUserCliPreference(db, identity, "codex");
    db.insertRun("rotate-origin", identity, "codex");
    const turnId = db.addConvTurn(identity.chatKey, "user", "Verify the pending build", "codex", { surfaceIdentity: identity.surfaceIdentity });
    db.setSetting(OUTWARD_RUN_ACCEPTED_TURN_PREFIX + "rotate-origin", String(turnId));
    persistProviderSession(db, identity, "codex", "old-native", "rotate-origin");
    const wake = requestRunContinuation(db, { originRunId: "rotate-origin", ...identity, provider: "codex",
      reason: "Check pending build", afterSeconds: 60, outwardSessionId: session.sessionId });
    const now = Date.now();
    db.insertEvent("rotate-origin", 1, "run.completed", new Date(now).toISOString(), { sessionId: "old-native",
      telemetry: { contextEndTokens: 160_000, contextWindowTokens: 250_000, contextObservedAtMs: now } });
    expect(db.updateRunCompleted("rotate-origin", "pending", "old-native")).toBe(true);
    if (mode === "other wake" || mode === "future other wake") {
      db.insertRun("fallback-origin", identity, "claude");
      const other = requestRunContinuation(db, { originRunId: "fallback-origin", ...identity, provider: "claude",
        reason: "Different objective", afterSeconds: 60, outwardSessionId: session.sessionId });
      expect(db.updateRunCompleted("fallback-origin", "pending", "claude-native")).toBe(true);
      persistProviderSession(db, identity, "claude", "claude-native", "fallback-origin");
      if (mode === "future other wake") db.setSetting(`run-continuation:v1:${other.id}`, JSON.stringify({ ...other, selectionRevision: (other.selectionRevision ?? 0) + 1 }));
    }
    if (mode === "legacy") db.setSetting(`run-continuation:v1:${wake.id}`, JSON.stringify({ ...wake, selectionRevision: undefined }));
    if (mode === "claimed") expect(claimDueRunContinuation(db, wake.id, Date.parse(wake.dueAt) + 1)).not.toBeNull();
    if (mode === "forged") persistProviderSession(db, identity, "codex", "unproven", "rotate-origin");
    if (mode === "collaboration resume") {
      const endpoint = { ...identity, sessionId: session.sessionId };
      const task = db.createEventReceipt({ event_id: "task", source: "workstream-collaboration", event_kind: "task",
        idempotency_key: "task", received_at: new Date(now).toISOString(), occurred_at: new Date(now).toISOString(),
        authority_scope: root, payload_json: JSON.stringify({ originRunId: "rotate-origin", originScope: identity.chatKey,
          source: endpoint, destination: endpoint, prompt: "check", resumeOn: "report" }) });
      const receipt = db.createEventReceipt({ event_id: "resume", source: "workstream-collaboration", event_kind: "resume",
        idempotency_key: "resume", received_at: new Date(now).toISOString(), occurred_at: new Date(now).toISOString(),
        authority_scope: root, payload_json: JSON.stringify({ taskId: task.id, source: endpoint, destination: endpoint }) });
      db.linkEventReceiptRun(receipt.id, wake.originRunId);
      expect(db.getActiveWorkstreamCollaborationForRun(wake.originRunId)?.id).toBe(receipt.id);
    }
    if (["no preference", "other wake", "future other wake", "legacy", "claimed", "forged", "collaboration resume"].includes(mode)) {
      await expect(run({ command: "rotate", confirm: true })).rejects.toMatchObject({ code: -32002 });
      expect(outwardSelectionRevision(db, identity.chatKey)).toBe(wake.selectionRevision);
      expect(rotateAudits(db)).toEqual([]);
      expect(lookupProviderSession(db, identity, "codex")).toBe(mode === "forged" ? "unproven" : "old-native");
      return;
    }
    const selectClaude = () => connectWithAcpInitialization(acp.client({ name: "rotate-switch" }), app, (agent) =>
      agent.request(WORKSTREAM_METHODS.selectProvider, { sessionId: session.sessionId, cwd: root, provider: "claude" }));
    if (mode === "switch then rotate") await selectClaude();
    if (mode === "auto") await exec.execute({ session, prompt: "Inspect status", signal: new AbortController().signal, onUpdate: () => {} });
    else await run({ command: "rotate", confirm: true });
    if (mode === "rotate then switch") await selectClaude();
    if (mode === "stop" || mode === "reset") {
      await run({ command: mode, confirm: true });
      expect(claimDueRunContinuation(db, wake.id, Date.parse(wake.dueAt) + 1)).toBeNull();
      expect(nativeSessionIds).toEqual([]);
      return;
    }
    const switched = mode === "switch then rotate" || mode === "rotate then switch";
    expect(outwardSelectionRevision(db, identity.chatKey)).toBe((wake.selectionRevision ?? 0) + (mode === "rotate then switch" ? 2 : 1));
    if (mode !== "switch then rotate") expect(rotateAudits(db)).toMatchObject([{ carriedPendingWakes: 1 }]);
    const claim = claimDueRunContinuation(db, wake.id, Date.parse(wake.dueAt) + 1, { runId: "worker" })!;
    expect(claim).not.toBeNull();
    await exec.execute({ session, prompt: "Check pending build", signal: new AbortController().signal, onUpdate: () => {},
      ordinaryResume: { id: wake.id, claimToken: claim.claimToken!, provider: "codex", providerSessionId: lookupProviderSession(db, identity, "codex") ?? undefined } });
    expect(nativeSessionIds).toEqual(mode === "auto" ? [null, "codex-session"] : [null]);
    expect(db.getRun(mode === "auto" ? "run-2" : "run-1")?.bot).toBe(switched ? "claude" : "codex");
    expect(prompts.at(-1)).toContain("Verify the pending build");
    expect(listRunContinuations(db, identity.surfaceIdentity).find(item => item.id === wake.id)?.successorRunId).toBe(mode === "auto" ? "run-2" : "run-1");
  });

  it("refuses rotation without invalidating an ordinary continuation tied to the current native session", async () => {
    const { run, db, app } = setup();
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" };
    await connectWithAcpInitialization(acp.client({ name: "rotation" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "retain this work" }] }));
    db.insertRun("next-ordinary-origin", identity, "codex");
    const wake = requestRunContinuation(db, {
      originRunId: "next-ordinary-origin", ...identity, provider: "codex",
      afterSeconds: 60, reason: "Continue in place", outwardSessionId: "s1",
    });
    expect(db.updateRunCompleted("next-ordinary-origin", "waiting", "codex-session")).toBe(true);
    await expect(run({ command: "rotate", confirm: true })).rejects.toMatchObject({
      code: -32002, data: expect.objectContaining({ blocker: "pending_continuation" }),
    });
    expect(lookupProviderSession(db, identity, "codex")).toBe("codex-session");
    expect(listRunContinuations(db, OUTWARD_ACP_SURFACE).find(candidate => candidate.id === wake.id)?.state).toBe("pending");
  });

  it("requires confirmation for /reset and restarts the provider session without deleting persisted history", async () => {
    const { run, app, db, root } = setup();
    const shared = join(root, ".agent-bridge/context/shared");
    const workstream = join(root, ".agent-bridge/context/workstreams/s1");
    mkdirSync(shared, { recursive: true });
    mkdirSync(workstream, { recursive: true });
    const sharedFile = join(shared, "README.md");
    const workstreamFile = join(workstream, "README.md");
    writeFileSync(sharedFile, "company context persists");
    writeFileSync(workstreamFile, "workstream context persists");
    const submit = (text: string, operationId: string) => connectWithAcpInitialization(acp.client({ name: "t" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text }], _meta: { "agent-bridge/request-id": operationId } }));
    await submit("hello", "before-reset");
    const identity = { surfaceIdentity: OUTWARD_ACP_SURFACE, chatKey: "acp:c1" };
    const before = db.getConvHistoryPage(identity.chatKey, 50, undefined, identity.surfaceIdentity);
    expect(before.turns.map((turn) => turn.role)).toEqual(["user", "assistant"]);
    expect(before.turns[0]?.operationId).toBe("before-reset");
    expect(lookupProviderSession(db, identity, "codex")).toBe("codex-session");
    await expect(run({ command: "reset" })).rejects.toMatchObject({ code: -32602 });
    expect(db.getConvHistoryPage(identity.chatKey, 50, undefined, identity.surfaceIdentity)).toEqual(before);
    expect(lookupProviderSession(db, identity, "codex")).toBe("codex-session");
    expect((await run({ command: "reset", confirm: true })).text).toContain("session reset");
    expect(db.getConvHistoryPage(identity.chatKey, 50, undefined, identity.surfaceIdentity)).toEqual(before);
    expect(lookupProviderSession(db, identity, "codex")).toBeNull();
    expect(readFileSync(sharedFile, "utf8")).toBe("company context persists");
    expect(readFileSync(workstreamFile, "utf8")).toBe("workstream context persists");
    await submit("after reset", "after-reset");
    const after = db.getConvHistoryPage(identity.chatKey, 50, undefined, identity.surfaceIdentity);
    expect(after.turnCount).toBe(before.turnCount + 1);
    expect(after.turns.slice(0, before.turns.length)).toEqual(before.turns);
    expect(after.turns[before.turns.length]).toMatchObject({ text: "after reset", operationId: "after-reset" });
    db.close();
    dbs.splice(dbs.indexOf(db), 1);
    const reopened = openDb(join(root, "bridge.sqlite"), { databaseRole: "interactive" });
    dbs.push(reopened);
    expect(reopened.getConvHistoryPage(identity.chatKey, 50, undefined, identity.surfaceIdentity)).toEqual(after);
  });

  it("switches provider through /cli options and rejects tokens that were not offered", async () => {
    const { run, exec, repo } = setup();
    const view = await run({ command: "cli" });
    expect(view.options).toEqual([
      { label: "codex", selected: true, token: "provider:codex" },
      { label: "claude", selected: false, token: "provider:claude" },
    ]);
    const switched = await run({ command: "switch", select: "provider:claude" });
    expect(switched.options?.find((o) => o.selected)?.label).toBe("claude");
    expect(exec.status(repo.get("s1")!).selectedProvider).toBe("claude");
    await expect(run({ command: "cli", select: "provider:grok" })).rejects.toMatchObject({ code: -32602 });
  });

  it("rejects model and effort mutations during an active Run but permits read-only catalogues", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { run, app, exec, repo, db, prompts } = setup({ gate });
    replaceAcpSessionConfigSnapshot("codex", [{
      id: "reasoning_effort",
      name: "Reasoning",
      category: "thought_level",
      type: "select",
      currentValue: "medium",
      options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }],
    }]);
    onTestFinished(() => clearAcpSessionConfigSnapshot("codex"));
    db.setSetting("codex", "previous-model");

    const modelChoice = (await run({ command: "models" })).options![0]!.token;
    const effortChoice = (await run({ command: "effort" })).options!
      .find((option) => option.label === "High")!.token;
    const pending = connectWithAcpInitialization(acp.client({ name: "generic" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, {
        sessionId: "s1", prompt: [{ type: "text", text: "long task" }],
      }));
    for (let i = 0; i < 50 && !prompts.length; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    expect(exec.status(repo.get("s1")!).state).toBe("running");
    try {
      expect((await run({ command: "models" })).options?.length).toBeGreaterThan(0);
      expect((await run({ command: "effort" })).options?.length).toBeGreaterThan(0);
      await expect(run({ command: "models", select: modelChoice })).rejects.toMatchObject({ code: -32002 });
      await expect(run({ command: "effort", select: effortChoice })).rejects.toMatchObject({ code: -32002 });
      expect(db.getSetting("codex")).toBe("previous-model");
      expect(db.getSetting(effortSettingKey("codex"))).toBeNull();
    } finally {
      release();
    }
    expect((await pending).stopReason).toBe("end_turn");
    await run({ command: "models", select: modelChoice });
    await run({ command: "effort", select: effortChoice });
    expect(db.getSetting("codex")).toBe("previous-model");
    expect(db.getSetting(effortSettingKey("codex"))).toBeNull();
    expect((await run({ command: "models" })).options?.find(option => option.selected)?.token).toBe(modelChoice);
    expect((await run({ command: "effort" })).options?.find(option => option.selected)?.token).toBe(effortChoice);
  });

  it("allows narration status but fences narration changes during an active Run", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { run, app, exec, repo, db, prompts } = setup({ chain: ["antigravity"], gate });
    const key = "antigravity:narration:acp:outward:acp:c1";
    const pending = connectWithAcpInitialization(acp.client({ name: "generic" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, {
        sessionId: "s1", prompt: [{ type: "text", text: "long task" }],
      }));
    for (let i = 0; i < 50 && !prompts.length; i++) await new Promise((resolve) => setTimeout(resolve, 2));
    expect(exec.status(repo.get("s1")!).state).toBe("running");
    try {
      expect((await run({ command: "narration", argument: "status" })).text).toContain("hidden");
      await expect(run({ command: "narration", argument: "on" })).rejects.toMatchObject({ code: -32002 });
      expect(db.getSetting(key)).toBeNull();
    } finally {
      release();
    }
    expect((await pending).stopReason).toBe("end_turn");
    await run({ command: "narration", argument: "on" });
    expect(db.getSetting(key)).toBe("visible");
  });

  it("sets effort only to an offered option through the existing settings owner", async () => {
    const { run, db } = setup();
    // Options come from the live provider catalogue, as on Telegram.
    replaceAcpSessionConfigSnapshot("codex", [{
      id: "reasoning_effort",
      name: "Reasoning",
      category: "thought_level",
      type: "select",
      currentValue: "medium",
      options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }],
    }]);
    onTestFinished(() => clearAcpSessionConfigSnapshot("codex"));
    const view = await run({ command: "effort" });
    expect(view.options?.length).toBeGreaterThan(0);
    expect(JSON.stringify(view)).not.toContain("inline_keyboard");
    // A concrete level, not the "use default" option.
    const target = view.options!.find((o) => o.label === "High")!;
    await run({ command: "effort", select: target.token });
    expect(db.getSetting(effortSettingKey("codex"))).toBeNull();
    expect((await run({ command: "effort" })).options?.find(option => option.selected)?.token).toBe(target.token);
    await expect(run({ command: "effort", select: "effort:codex:extreme" })).rejects.toMatchObject({ code: -32602 });
    await expect(run({ command: "effort", select: "effort:claude:high" })).rejects.toMatchObject({ code: -32602 });
  });

  it("runs /btw as an isolated side call without touching the main session", async () => {
    const { run, prompts, btwCalls, exec, repo, list } = setup();
    expect((await list()).commands.find((c) => c.name === "btw")).toMatchObject({ available: true });
    expect((await run({ command: "btw", argument: "read code" })).text).toBe("side answer: read code");
    exec.selectProvider(repo.get("s1")!, "claude");
    expect((await run({ command: "btw", argument: "what is 2+2?" })).text).toBe("side answer: what is 2+2?");
    expect(btwCalls).toEqual([["codex", "read code"], ["claude", "what is 2+2?"]]);
    expect(prompts).toEqual([]);
    await expect(run({ command: "btw" })).rejects.toMatchObject({ code: -32602 });

    const unwired = setup({ btw: false });
    unwired.exec.selectProvider(unwired.repo.get("s1")!, "claude");
    await expect(unwired.run({ command: "btw", argument: "x" })).rejects.toMatchObject({ code: -32602 });
  });

  it("advertises read-only /btw only for an available, supported provider and rejects direct calls otherwise", async () => {
    const cursor = setup({ chain: ["cursor"] });
    expect((await cursor.list()).commands.find((c) => c.name === "btw")).toMatchObject({ available: true });
    expect((await cursor.run({ command: "btw", argument: "inspect" })).text).toBe("side answer: inspect");
    expect(cursor.btwCalls).toEqual([["cursor", "inspect"]]);

    for (const provider of ["grok", "antigravity"] as const) {
      const unsupported = setup({ chain: [provider] });
      expect((await unsupported.list()).commands.find((c) => c.name === "btw")).toMatchObject({ available: false });
      await expect(unsupported.run({ command: "btw", argument: "inspect" })).rejects.toMatchObject({ code: -32602 });
      expect(unsupported.btwCalls).toEqual([]);
    }

    const disconnected = setup({ chain: ["codex"], available: [] });
    expect((await disconnected.list()).commands.find((c) => c.name === "btw")).toMatchObject({ available: false });
    await expect(disconnected.run({ command: "btw", argument: "inspect" })).rejects.toMatchObject({ code: -32602 });
    expect(disconnected.btwCalls).toEqual([]);
  });

  it("/stop cancels the active Run through ACP cancellation", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { run, app, exec, repo, db } = setup({ gate });
    const done = connectWithAcpInitialization(acp.client({ name: "t" }), app, (agent) =>
      agent.request(acp.methods.agent.session.prompt, { sessionId: "s1", prompt: [{ type: "text", text: "long" }] }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(exec.status(repo.get("s1")!).state).toBe("running");
    const stopping = run({ command: "stop" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await stopping;
    expect((await done).stopReason).toBe("cancelled");
    expect(exec.status(repo.get("s1")!).state).toBe("cancelled");
    expect(db.getRecentConvTurns("acp:c1", 10, undefined, OUTWARD_ACP_SURFACE).map((turn) => turn.role)).toEqual(["user"]);
  });
});
