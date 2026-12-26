#!/usr/bin/env node

import * as acp from "@agentclientprotocol/sdk/unstable";
import { Readable, Writable } from "node:stream";
import { realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readInstalledReleaseIdentity } from "../releaseIdentity.js";
import { openProductionDb } from "../db.js";
import { WorkstreamChangeLog } from "../repositories/workstreamChangeLog.js";
import { OutwardAcpSessionRepository } from "../repositories/outwardAcpSessionRepository.js";
import { OUTWARD_ACP_MAX_FRAME_BYTES } from "./attachments.js";
import { listQueuedDisplay } from "./queuedDisplay.js";
import { createOutwardAcpAgent, type OutwardAcpSessionStore } from "./app.js";
import { MANAGED_WORKSTREAM_LIMIT } from "./workstreamLifecycle.js";
import { prepareInteractiveCliAuth } from "../interactiveCliAuth.js";
import { getCodexUsageText } from "../codexUsage.js";
import { AcpCommands } from "./commands.js";
import { SensorRegistry } from "../sensors/registry.js";
import { prepareInteractiveAcpConfigControl } from "../interactiveAcpConfig.js";
import { resolveExecutionMode } from "../config.js";
import {
  OUTWARD_ACP_SURFACE,
  type BridgeOutwardAcpPromptExecutor,
  createProductionOutwardAcpPromptExecutor,
  outwardCommandConfig,
} from "./execution.js";

const OUTWARD_ACP_HISTORY_LIMIT = 200;

// stdout is the ACP wire. Bridge/provider diagnostics must never corrupt NDJSON.
console.log = (...args: unknown[]) => console.error(...args);
console.info = (...args: unknown[]) => console.error(...args);

// Independent Workstreams share one Git worktree lock. Report a held worktree as
// busy after a short bound instead of waiting silently behind another Run.
process.env.BRIDGE_WORKSPACE_LOCK_WAIT_SECONDS ??= "5";

// Node normally exposes the loaded module's real path. Never follow an install
// symlink ourselves: with symlink preservation it could now point elsewhere.
const entryPath = fileURLToPath(import.meta.url);
const releaseRoot = dirname(dirname(dirname(entryPath)));
let releaseIdentity: ReturnType<typeof readInstalledReleaseIdentity> = null;
try {
  if (realpathSync(entryPath) === entryPath) {
    const identity = readInstalledReleaseIdentity(releaseRoot);
    // The native installer uses immutable commit-named trees. A stable path
    // such as the managed guest install can be replaced during a rollout.
    if (identity && basename(releaseRoot) === identity.commit) releaseIdentity = identity;
  }
} catch {
  // A removed or unresolvable release tree cannot provide a trustworthy stamp.
}

const bridgeProjectDir = process.env.BRIDGE_PROJECT_DIR || process.cwd();
const workspaceRoot = realpathSync(process.env.BRIDGE_ACP_WORKSPACE_ROOT || bridgeProjectDir);
const dbPath = process.env.DB_PATH || `${bridgeProjectDir}/.data/bridge.sqlite`;
const db = openProductionDb(dbPath, {
  serviceId: OUTWARD_ACP_SURFACE,
  installationId: process.env.AGENT_BRIDGE_INSTALLATION_ID,
  requireInstallationIdentity:
    process.env.NODE_ENV === "production" && Boolean(process.env.AGENT_BRIDGE_INSTALLATION_ID?.trim()),
  databaseRole: "interactive",
  // Each ACP client spawns this process, and the full foreign-key scan grows
  // with history (≈13 s on a 1.2 GB database). Rollout and the long-lived
  // service startup own that verification; this connection still enforces
  // foreign keys on every write.
  verifyForeignKeyIntegrity: false,
});

// Reconcile only when process ownership and provider containment are proven.
db.recoverSurfaceLanes(OUTWARD_ACP_SURFACE);

let promptExecutor: BridgeOutwardAcpPromptExecutor | null = null;
try {
  const sessionRepo = new OutwardAcpSessionRepository(db.raw);
  const sessions: OutwardAcpSessionStore = {
    create: (session) => sessionRepo.create(session),
    get: (sessionId) => sessionRepo.get(sessionId),
    list: (cwd, options) => sessionRepo.list(cwd, options),
    update: (sessionId, change) => sessionRepo.update(sessionId, change),
    historyPage: (conversationId, beforeId, limit = 50) => db.getConvHistoryPage(
      conversationId, limit, beforeId, OUTWARD_ACP_SURFACE,
    ),
    queuedDisplay: (sessionId) => listQueuedDisplay(db, sessionId),
    history: (conversationId) => db.getRecentConvTurns(
      conversationId,
      OUTWARD_ACP_HISTORY_LIMIT,
      undefined,
      OUTWARD_ACP_SURFACE,
    ).map((turn) => ({ role: turn.role as "user" | "assistant", text: turn.text })),
    userTurnOffset: (conversationId) => {
      const recent = db.getRecentConvTurns(conversationId, OUTWARD_ACP_HISTORY_LIMIT, undefined, OUTWARD_ACP_SURFACE);
      const total = db.getConvHistoryPage(conversationId, 1, undefined, OUTWARD_ACP_SURFACE).turnCount;
      return total - recent.filter((turn) => turn.role === "user").length;
    },
    isCompletedRun: (conversationId, runId) => {
      const run = db.getRun(runId);
      return run?.surface_identity === OUTWARD_ACP_SURFACE && run?.chat_id === conversationId && run?.status === "done";
    },
  };
  // Establish the same bounded API-key evidence interactive routing uses, so
  // canonical provider availability is accurate for key-authenticated hosts.
  try {
    await prepareInteractiveCliAuth(process.env);
  } catch (error) {
    console.error("[outward-acp] provider API-key verification failed", error);
  }
  // Resolve ordinary background wakes through the persisted Workstream owner.
  // Without this lookup a transient ACP client cannot negotiate the already
  // supervised continuation capability even when the worker is installed.
  promptExecutor = createProductionOutwardAcpPromptExecutor(db, dbPath, process.env,
    (sessionId) => sessionRepo.get(sessionId));
  const stream = acp.ndJsonStream(
    Writable.toWeb(process.stdout),
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    { maxMessageBytes: OUTWARD_ACP_MAX_FRAME_BYTES },
  );
  const commands = new AcpCommands({
    db,
    config: outwardCommandConfig(dbPath),
    control: promptExecutor,
    codexUsage: getCodexUsageText,
    sensors: new SensorRegistry({ db, dbPath }),
    prepareConfig: (session, provider, command) => prepareInteractiveAcpConfigControl({
      kind: provider, commandText: `/${command}`, surfaceIdentity: OUTWARD_ACP_SURFACE,
      chatKey: session.conversationId, db, executionMode: resolveExecutionMode(provider, process.env), cwd: session.executionCwd ?? session.cwd,
    }),
  });
  const events = new WorkstreamChangeLog(db.raw);
  const connection = createOutwardAcpAgent({ releaseIdentity, workstreamEvents: events.poll.bind(events), attachmentEnvelope: true, sessions, artifactDb: db, promptExecutor, workstreams: promptExecutor, commands, workspaceRoot, ...(process.env.AGENT_BRIDGE_INSTALLATION_ID ? { maxWorkstreams: MANAGED_WORKSTREAM_LIMIT } : {}) }).connect(stream);
  await connection.closed;
} finally {
  try {
    await promptExecutor?.finishAcceptedRuns();
  } finally {
    db.close();
  }
}
