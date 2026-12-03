// One real surface process under a shared host cap. It submits <count> tasks in
// separate conversations through its production admission path and the real ACP
// provider runtime, then exits when its durable work is finished.
// argv: <db> <surface> <root> <cap> <count>
import { openDb } from "../../src/db.js";
import { BridgeEngine, type PendingMessage } from "../../src/engine.js";
import { BridgeOutwardAcpPromptExecutor, OUTWARD_ACP_SURFACE } from "../../src/acpServer/execution.js";
import { OutwardAcpSessionRepository } from "../../src/repositories/outwardAcpSessionRepository.js";
import { SAFE_SURFACE_CAPABILITIES } from "../../src/platform.js";

const [dbPath, surface, root, cap, count] = process.argv.slice(2);
const db = openDb(dbPath, { serviceId: surface, lockLeaseMs: 900, databaseRole: "interactive" });
const outward = surface === OUTWARD_ACP_SURFACE;
const client = { capabilities: SAFE_SURFACE_CAPABILITIES, async sendMessage() { return { ok: true, result: { message_id: 1 } }; }, async sendChatAction() { return {}; } } as any;
const sessions = new OutwardAcpSessionRepository(db.raw);
let executor: BridgeOutwardAcpPromptExecutor | undefined;
const engine: BridgeEngine = new BridgeEngine({
  kind: "codex", surfaceIdentity: surface, botConfig: { command: "codex", modelPreference: [] }, allowedUserIds: new Set(["42"]),
  executionMode: "safe", busyMessageMode: "queue", pollIntervalMs: 1_000, workingDir: root,
  maxConcurrentExecutions: Number(cap), executionCapacityDb: db,
  hooks: outward ? {
    onQueuedMessage: (message: PendingMessage) => executor!.executeQueuedMessage(sessions.get(String(message.chatId))!, message),
    onQueueDisposition: (key, disposition) => executor!.projectQueueDisposition(key, disposition),
  } : undefined,
}, db, client);
if (outward) executor = new BridgeOutwardAcpPromptExecutor({
  db, providerChain: ["codex"], lookupSession: (id) => sessions.get(id),
  maxConcurrentExecutions: Number(cap), executionCapacityDb: db, createEngine: () => engine,
});
await Promise.all(Array.from({ length: Number(count) }, async (_, index) => {
  const chat = String(index + 1);
  if (!outward) return engine.handleInteractiveTurn({
    surfaceIdentity: surface, chatKey: chat, actorId: "42", messageId: chat, text: `task ${chat}`,
    delivery: { chatId: index + 1, chatType: "private" }, attachments: [],
  } as any);
  const session = sessions.create({ sessionId: `s${chat}`, conversationId: `acp:${chat}`, cwd: root });
  return executor!.execute({ session, prompt: `task ${chat}`, signal: new AbortController().signal, onUpdate: () => undefined, busyMessages: true, requestId: chat });
}));
const pending = () => db.getPendingLaneKeys(surface).length + db.listRunningRuns(surface).length
  + (db.raw.prepare("SELECT COUNT(*) AS n FROM execution_locks WHERE surface = ?").get(surface) as { n: number }).n;
while (pending() > 0) await new Promise((resolve) => setTimeout(resolve, 50));
db.close();
process.exit(0);
