import type { BridgeDb } from "../db.js";
import type { BotKind } from "../types.js";
import { assertConversationIdentity, type ConversationIdentity } from "../conversationIdentity.js";
import { resolveRuntimeForBotName } from "./acpRuntime.js";

function acpSessionBindingKey(
  kind: BotKind | "custom-acp",
  resolveRuntime: typeof resolveRuntimeForBotName,
): string | null {
  const runtime = resolveRuntime(kind, process.env);
  if (!runtime || runtime.transport !== "acp-stdio") return null;
  // The legacy .par runtime accepts CLI session/load IDs without replaying
  // history. Keep its original binding for rollback, but never silently load
  // that session into a new official CLI. Bridge conversation history is retained.
  if (runtime.providerId === "agy" && runtime.selectedVersion !== "1.4.5") {
    return `agy@cli:${runtime.selectedVersion}`;
  }
  return runtime.providerId === "custom-acp" ? runtime.runtimeIdentity : runtime.providerId;
}

/** Exact Run recorded with an ACP binding; legacy session stores have no Run provenance. */
export function lookupProviderSessionRunId(db: BridgeDb, identity: ConversationIdentity,
  kind: BotKind | "custom-acp"): string | null {
  const bindingKey = acpSessionBindingKey(kind, resolveRuntimeForBotName);
  return bindingKey ? db.getAcpSessionBinding(identity, bindingKey)?.runId ?? null : null;
}

/** Route provider session state through the store owned by the resolved runtime transport. */
export function lookupProviderSession(
  db: BridgeDb,
  identity: ConversationIdentity,
  kind: BotKind | "custom-acp",
  resolveRuntime: typeof resolveRuntimeForBotName = resolveRuntimeForBotName,
): string | null {
  assertConversationIdentity(identity);
  const bindingKey = acpSessionBindingKey(kind, resolveRuntime);
  if (bindingKey) {
    return db.getAcpSessionBinding(identity, bindingKey)?.acpSessionId ?? null;
  }
  return db.getSession(identity, kind as BotKind);
}

export function persistProviderSession(
  db: BridgeDb,
  identity: ConversationIdentity,
  kind: BotKind | "custom-acp",
  sessionId: string | null,
  runId: string | null = null,
  resolveRuntime: typeof resolveRuntimeForBotName = resolveRuntimeForBotName,
): void {
  assertConversationIdentity(identity);
  const bindingKey = acpSessionBindingKey(kind, resolveRuntime);
  if (bindingKey) {
    if (sessionId) {
      db.putAcpSessionBinding({
        surfaceIdentity: identity.surfaceIdentity,
        conversationId: identity.chatKey,
        providerId: bindingKey,
        acpSessionId: sessionId,
        runId,
      });
    } else {
      db.clearAcpSessionBinding(identity, bindingKey);
      // Remove any pre-ACP compatibility pointer during reset/handoff too.
      if (kind !== "custom-acp") {
        db.setSession(identity, kind, null);
      }
    }
    return;
  }
  if (kind !== "custom-acp") {
    db.setSession(identity, kind, sessionId);
  }
}

/** Task bindings use a scoped conversation key but the ordinary lane remains
 * their lifecycle owner. Reset cannot leave a resumable isolated conversation. */
export function clearWorkstreamTaskSessions(db: BridgeDb, identity: ConversationIdentity, scope?: string): void {
  const prefix = "workstream-task:" + JSON.stringify([identity.chatKey]).slice(0, -1) + ",";
  if (scope && !scope.startsWith(prefix)) throw new Error("task binding does not belong to this conversation");
  const lower = scope ?? prefix;
  const bounds = (key: string) => scope ? [key] : [key, key + "\uffff"];
  const predicate = (column: string) => scope ? `${column} = ?` : `${column} >= ? AND ${column} < ?`;
  db.runInTransaction(() => {
    db.raw.prepare(`DELETE FROM acp_session_bindings WHERE surface_identity = ? AND ${predicate("conversation_id")}`)
      .run(identity.surfaceIdentity, ...bounds(lower));
    db.raw.prepare(`DELETE FROM bridge_state WHERE surface_identity = ? AND ${predicate("chat_id")}`)
      .run(identity.surfaceIdentity, ...bounds(lower));
    db.raw.prepare(`DELETE FROM settings WHERE ${predicate("key")}`)
      .run(...bounds(`handoff_required:${identity.surfaceIdentity}:${lower}`));
  });
}
