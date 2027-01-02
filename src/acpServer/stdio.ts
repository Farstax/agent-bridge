#!/usr/bin/env node

import * as acp from "@agentclientprotocol/sdk/unstable";
import { Readable, Writable } from "node:stream";
import { fstatSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { currentRolloutGeneration, currentPrivateProbeRollout } from "../rolloutAdmissionGate.js";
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

// Both streams belong to the client connection. Losing it must not end an
// accepted Run: the second write to a closed pipe is otherwise an uncaught error.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error: NodeJS.ErrnoException) => { if (error.code !== "EPIPE") throw error; });
}

// Independent Workstreams share one Git worktree lock. Report a held worktree as
// busy after a short bound instead of waiting silently behind another Run.
process.env.BRIDGE_WORKSPACE_LOCK_WAIT_SECONDS ??= "5";

// Node normally exposes the loaded module's real path. Never follow an install
// symlink ourselves: with symlink preservation it could now point elsewhere.
const entryPath = fileURLToPath(import.meta.url);
const releaseRoot = dirname(dirname(dirname(entryPath)));
// The fixed Platform launcher always supplies a narrowing generation. The
// named systemd unit also detects a missing expectation once managed, while
// ordinary standalone ACP/MCP and resident worker startup keep their contract.
const expectedGeneration = process.env.AGENT_BRIDGE_DESK_ROLLOUT_GENERATION;
// This launch-only narrowing value must never propagate to provider children.
delete process.env.AGENT_BRIDGE_DESK_ROLLOUT_GENERATION;
function deskCgroup(): string[] {
  try { return readFileSync("/proc/self/cgroup", "utf8").split("\n"); } catch { return []; }
}
function namedDeskUnit(): boolean {
  return deskCgroup().some(line =>
    /\/agent-bridge-desk-acp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.service(?:\/|$)/.test(line));
}
function namedStandaloneSocketUnit(): boolean {
  const groups = deskCgroup();
  // A new systemd peer format or unexpected slice cannot silently select the
  // generic legacy launcher. The containment owner knows only exact units
  // in the unified system.slice; refuse an unrecognized socket scope.
  if (!groups.some(line => line.includes("/agent-bridge-desk-acp@"))) return false;
  if (!groups.some(line => /^0::\/system\.slice\/agent-bridge-desk-acp@[0-9][0-9_-]*(?:-unknown)?\.service$/.test(line))) {
    refuseManagedLaunch();
  }
  return true;
}
function refuseManagedLaunch(): never {
  console.error("DESK_ACP_FAILURE=workspace_rollout_in_progress");
  process.exit(75);
}
function sameLoadedDirectory(info: BigIntStats): boolean {
  const actual = lstatSync(releaseRoot, { bigint: true });
  return info.isDirectory() && actual.isDirectory() && info.dev === actual.dev && info.ino === actual.ino;
}
function cwdIsLoadedDirectory(): boolean {
  try { return sameLoadedDirectory(lstatSync(".", { bigint: true })); }
  catch { return false; }
}
function isActualManagedRoot(commit: string): boolean {
  try {
    if (!cwdIsLoadedDirectory()) return false;
    // Protected host runs from the immutable target of its existing stable
    // release link. Guest runs from the canonical flat root, not VERSION alone.
    if (basename(releaseRoot) === commit) {
      const pointer = process.env.BRIDGE_CURRENT_RELEASE_DIR;
      return Boolean(pointer && lstatSync(pointer).isSymbolicLink() && sameLoadedDirectory(statSync(pointer, { bigint: true })));
    }
    return sameLoadedDirectory(lstatSync("/opt/agent-bridge-ux", { bigint: true }));
  } catch { return false; }
}

// The root transaction owner supplies exactly one finite ACP request via an
// unlinked, root-owned, read-only regular stdin. Neither an env value nor a
// lookalike cgroup grants this evidence. Ordinary Desk uses a live pipe.
function privateProbeInput(): boolean {
  try {
    const info = fstatSync(0, { bigint: true });
    const flags = /^flags:\s*([0-7]+)$/m.exec(readFileSync("/proc/self/fdinfo/0", "utf8"));
    return info.isFile() && info.uid === 0n && info.nlink === 0n && (info.mode & 0o7777n) === 0o600n
      && info.size > 0n && info.size <= 16_384n
      && Boolean(flags && (Number.parseInt(flags[1], 8) & 3) === 0); // Linux O_ACCMODE / O_RDONLY
  } catch { return false; }
}

function isProtectedProbeRoot(commit: string, pointer = join(dirname(releaseRoot), "current")): boolean {
  try {
    const parent = dirname(pointer);
    const directory = lstatSync(parent);
    const link = lstatSync(pointer);
    return basename(releaseRoot) === commit && cwdIsLoadedDirectory()
      && directory.isDirectory() && directory.uid === 0 && (directory.mode & 0o022) === 0
      && process.env.BRIDGE_CURRENT_RELEASE_DIR === pointer && link.isSymbolicLink() && link.uid === 0
      && readlinkSync(pointer) === commit && sameLoadedDirectory(statSync(pointer, { bigint: true }));
  } catch { return false; }
}

// A raw MCP descendant can share the service cgroup while running from its
// workspace cwd. Only the fixed launchers start in the loaded tree.
const socketLaunch = namedStandaloneSocketUnit() && (expectedGeneration !== undefined || cwdIsLoadedDirectory());
const managedLaunch = expectedGeneration !== undefined || (namedDeskUnit() && cwdIsLoadedDirectory()) || socketLaunch;
const initializeOnly = expectedGeneration !== undefined && privateProbeInput();
const verifying = initializeOnly ? currentPrivateProbeRollout() : null;
if (initializeOnly && (process.geteuid?.() === 0 || !verifying || expectedGeneration !== verifying.fingerprint
  || !deskCgroup().includes(`0::/system.slice/agent-bridge-desk-acp-${verifying.transactionId}.service`))) refuseManagedLaunch();

const generation = managedLaunch && !initializeOnly ? currentRolloutGeneration() : null;
if (managedLaunch && !initializeOnly && (!generation || (expectedGeneration === undefined
  ? generation.activeCommit !== null : expectedGeneration !== generation.fingerprint))) refuseManagedLaunch();

// A verifying receipt permits either exact root; an earlier recovery
// phase permits only the previous root. No ordinary admission is granted.
if (socketLaunch && (initializeOnly || process.geteuid?.() === 0 || expectedGeneration !== "legacy" ||
    generation?.fingerprint !== "legacy" || generation.activeCommit !== null ||
    process.env.BRIDGE_CURRENT_RELEASE_DIR !== "/opt/agent-bridge/releases/current" ||
    process.env.DB_PATH !== "/var/lib/agent-bridge/interactive/bridge.sqlite")) refuseManagedLaunch();

const activeCommit = initializeOnly || socketLaunch ? basename(releaseRoot) : generation?.activeCommit;
if (verifying && (!activeCommit || !(activeCommit === verifying.candidateCommit || activeCommit === verifying.previousCommit)
  || !isProtectedProbeRoot(activeCommit))) refuseManagedLaunch();

let releaseIdentity: ReturnType<typeof readInstalledReleaseIdentity> = null;
try {
  if (realpathSync(entryPath) === entryPath) {
    const identity = readInstalledReleaseIdentity(releaseRoot, activeCommit ? entryPath : undefined);
    if (activeCommit && (!identity || identity.commit !== activeCommit ||
      (socketLaunch ? !isProtectedProbeRoot(activeCommit, "/opt/agent-bridge/releases/current") ||
          [releaseRoot, entryPath, join(releaseRoot, "manifest.json"), join(releaseRoot, "package.json")]
            .some(path => (lstatSync(path).mode & 0o222) !== 0)
        : !initializeOnly && !isActualManagedRoot(activeCommit)))) refuseManagedLaunch();
    // Do not report guest flat-path identity as immutable external evidence.
    if (identity && basename(releaseRoot) === identity.commit) releaseIdentity = identity;
  } else if (activeCommit) refuseManagedLaunch();
} catch {
  if (activeCommit) refuseManagedLaunch();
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
    history: (conversationId) => db.getOutwardReplay(conversationId, OUTWARD_ACP_HISTORY_LIMIT),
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
    // The release owner is proving local ACP readiness, not provider auth.
    if (!initializeOnly) await prepareInteractiveCliAuth(process.env);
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
  const connection = createOutwardAcpAgent({ initializeOnly, releaseIdentity, workstreamEvents: events.poll.bind(events), attachmentEnvelope: true, sessions, artifactDb: db, promptExecutor, workstreams: promptExecutor, commands, workspaceRoot, ...(process.env.AGENT_BRIDGE_INSTALLATION_ID ? { maxWorkstreams: MANAGED_WORKSTREAM_LIMIT } : {}) }).connect(stream);
  await connection.closed;
} finally {
  try {
    await promptExecutor?.finishAcceptedRuns();
  } finally {
    db.close();
  }
}
