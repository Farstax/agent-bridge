// Real stdio outward ACP agent with a controllable fake provider, used to run
// several independent processes against one Bridge database (#1130).
//   argv: <dbPath> <workspaceRoot> <controlDir>
// A prompt "hold:<name>" blocks until <controlDir>/release-<name> exists or the
// lane is aborted; every started execution is appended to <controlDir>/executions.log.
import { OUTWARD_ACP_MAX_FRAME_BYTES } from "../../src/acpServer/attachments.js";
import { Readable, Writable } from "node:stream";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { WorkstreamChangeLog } from "../../src/repositories/workstreamChangeLog.js";
import { openDb } from "../../src/db.js";
import { OutwardAcpSessionRepository } from "../../src/repositories/outwardAcpSessionRepository.js";
import { createOutwardAcpAgent } from "../../src/acpServer/app.js";
import { listQueuedDisplay } from "../../src/acpServer/queuedDisplay.js";
import { AcpCommands } from "../../src/acpServer/commands.js";
import { BridgeOutwardAcpPromptExecutor, OUTWARD_ACP_SURFACE, outwardCommandConfig } from "../../src/acpServer/execution.js";
import { executionLaneCoordinator } from "../../src/executionLaneCoordinator.js";
import { attachProviderFailureEvidence } from "../../src/providers/failureEvidence.js";
import { type as eventType } from "../../src/events/types.js";
import { BridgeEngine, type PendingMessage, type ExecutionOutcome } from "../../src/engine.js";
import { SAFE_SURFACE_CAPABILITIES, type MessagingPlatform } from "../../src/platform.js";

console.log = (...args: unknown[]) => console.error(...args);
const [dbPath, workspaceRoot, controlDir] = process.argv.slice(2);
const db = openDb(dbPath, { serviceId: OUTWARD_ACP_SURFACE, databaseRole: "interactive" });
db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);
const rejectAugmentContainment = process.env.BRIDGE_TEST_AUGMENT_CONTAINMENT_FAILURE === "1";
const testFallback = process.env.BRIDGE_TEST_FALLBACK === "1";
const testExecutionCap = Number(process.env.BRIDGE_TEST_EXECUTION_CAP ?? 0);
const sessions = new OutwardAcpSessionRepository(db.raw);

let executor!: BridgeOutwardAcpPromptExecutor;
const noDelivery: MessagingPlatform = {
  capabilities: SAFE_SURFACE_CAPABILITIES,
  async sendMessage() { return {}; }, async editMessageText() { return {}; }, async sendChatAction() { return {}; },
  async answerCallbackQuery() { return {}; }, async setMyCommands() { return {}; }, async sendDocument() {}, async sendPhoto() {},
};
const queueCore = new BridgeEngine({
  kind: "codex", surfaceIdentity: OUTWARD_ACP_SURFACE, botConfig: { command: "", modelPreference: [] },
  allowedUserIds: new Set(), executionMode: "safe", pollIntervalMs: 1000,
  maxConcurrentExecutions: testExecutionCap, executionCapacityDb: testExecutionCap ? db : null,
  hooks: { onQueuedMessage: (message: PendingMessage): Promise<ExecutionOutcome> => executor.executeQueuedMessage(sessions.get(message.chatId as string)!, message),
    onQueueDisposition: (key, disposition) => executor.projectQueueDisposition(key, disposition) },
}, db, noDelivery);

executor = new BridgeOutwardAcpPromptExecutor({
  db,
  providerChain: testFallback ? ["codex", "claude"] : ["codex"],
  lookupSession: (id) => sessions.get(id),
  enableDeferredCapacity: process.env.BRIDGE_TEST_DEFERRED === "1",
  maxConcurrentExecutions: testExecutionCap,
  executionCapacityDb: testExecutionCap ? db : null,
  discardPendingMessages: (session, before, after) => queueCore.discardPendingMessages(session.conversationId, before, after),
  createEngine: (_session, provider) => ({
    executeSurfaceNeutralTurn: async (input) => {
      if (testFallback && provider === "codex") {
        appendFileSync(join(controlDir, "fallback.log"), "codex refused before submission\n");
        throw attachProviderFailureEvidence(new Error("Codex usage limit reached before prompt submission"), { promptSubmitted: false });
      }
      const lane = JSON.stringify([OUTWARD_ACP_SURFACE, input.chatKey]);
      const attachments = input.attachments?.map((path) => readFileSync(path, "utf8")) ?? [];
      appendFileSync(join(controlDir, "executions.log"), `${JSON.stringify({ prompt: input.prompt, attachments, pid: process.pid, runId: input.runId, ordinaryWorkstreamId: input.ordinaryWorkstreamId })}\n`);
      input.collect(eventType.runStarted({
        runId: input.runId, bot: provider, chatId: String(input.chatId), chatKey: input.chatKey,
        command: "fake", cwd: workspaceRoot, model: null,
      }));
      const submitted = testFallback && input.prompt.includes("hold:fallback") ? "hold:fallback"
        : rejectAugmentContainment ? input.prompt.split("\n\nNew follow-up:\n\n").at(-1)! : input.prompt;
      const name = submitted.startsWith("hold:") ? submitted.slice(5).split(/\s/)[0] : null;
      const coordinator = executionLaneCoordinator(db, OUTWARD_ACP_SURFACE);
      if (name === "steer") {
        coordinator.setSteerHandle(lane, async (text) => {
          appendFileSync(join(controlDir, "steering.log"), `${JSON.stringify({ prompt: text, pid: process.pid })}\n`);
          // Hold the RPC after the provider received the text. A different
          // ACP process can now durably Stop while the response is in flight.
          while (!existsSync(join(controlDir, "release-steering-rpc"))) {
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          return { outcome: "injected" };
        });
      }
      try {
        while (name && !existsSync(join(controlDir, `release-${name}`))) {
          if (coordinator.isAborted(lane)) return { text: "", sessionId: "fake", stopReason: "cancelled" };
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        if (rejectAugmentContainment && name) throw new Error("execution lane ownership lost");
        if (testFallback && submitted === "fixture terminal failure") throw new Error("fixture terminal failure");
        if (testFallback && submitted.includes("fixture ambiguous provider outcome")) {
          throw attachProviderFailureEvidence(new Error("socket hang up after tool"), { promptSubmitted: true });
        }
        const text = `done:${submitted}`;
        input.collect(eventType.runCompleted({
          runId: input.runId, bot: provider, chatId: String(input.chatId), chatKey: input.chatKey,
          text, sessionId: "fake",
          ...(submitted === "usage-fixture" ? { telemetry: { provider: "codex" as const, inputTokens: 12, outputTokens: 3 } } : {}),
        }));
        return { text, sessionId: "fake", stopReason: "end_turn" };
      } finally {
        if (name === "steer") coordinator.clearSteerHandle(lane);
      }
    },
    resumeAmendedObjective: rejectAugmentContainment ? async (chatKey, settlement) => {
      if (!existsSync(join(controlDir, "allow-augment-containment"))) throw new Error("containment failed");
      await queueCore.resumeAmendedObjective(chatKey, settlement);
    } : undefined,
    recoverPendingQueue: (chatKey) => queueCore.recoverPendingQueue(chatKey),
  }),
});
if (testExecutionCap) {
  const drain = executor.drainQueued.bind(executor);
  executor.drainQueued = async (session) => {
    while (existsSync(join(controlDir, "pause-drain"))) await new Promise((resolve) => setTimeout(resolve, 10));
    return drain(session);
  };
}

const commands = new AcpCommands({ db, config: outwardCommandConfig(dbPath, { INTERACTIVE_CLI_CHAIN: "codex" } as NodeJS.ProcessEnv), control: executor });
const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>, { maxMessageBytes: OUTWARD_ACP_MAX_FRAME_BYTES });
const changeLog = new WorkstreamChangeLog(db.raw);
const connection = createOutwardAcpAgent({
  artifactDb: db,
  workstreamEvents: changeLog.poll.bind(changeLog),
  sessions: {
    create: (s) => sessions.create(s), get: (id) => sessions.get(id), list: (cwd, o) => sessions.list(cwd, o),
    update: (id, c) => sessions.update(id, c),
    history: (conversationId) => db.getRecentConvTurns(conversationId, 50, undefined, OUTWARD_ACP_SURFACE)
      .map((t) => ({ role: t.role as "user" | "assistant", text: t.text })),
    historyPage: (conversationId, beforeId) => db.getConvHistoryPage(conversationId, 50, beforeId, OUTWARD_ACP_SURFACE),
    queuedDisplay: (sessionId) => listQueuedDisplay(db, sessionId),
    isCompletedRun: (conversationId, runId) => {
      const run = db.getRun(runId);
      return run?.surface_identity === OUTWARD_ACP_SURFACE && run?.chat_id === conversationId && run?.status === "done";
    },
  },
  promptExecutor: executor, workstreams: executor, commands, workspaceRoot,
}).connect(stream);
if (process.env.BRIDGE_TEST_DRAIN_ON_START === "1") void executor.drainAllQueued();
await connection.closed;
// Production stdio finishes accepted Runs after disconnect instead of cancelling them.
if (process.env.BRIDGE_TEST_FINISH_ACCEPTED === "1") await executor.finishAcceptedRuns();
await executor.shutdown();
db.close();
