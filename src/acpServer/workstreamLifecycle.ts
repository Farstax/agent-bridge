import * as acp from "@agentclientprotocol/sdk/unstable";
import { randomUUID } from "node:crypto";
import { deleteConversationDirectory, ensureConversationDirectory } from "../conversationDirectory.js";
import type { OutwardAcpSessionRecord, NewOutwardAcpSession } from "../repositories/outwardAcpSessionRepository.js";
import type { OutwardWorkstreamControl } from "./execution.js";

export const MANAGED_WORKSTREAM_LIMIT = 100;

export function createOutwardWorkstream(sessions: { create(session: NewOutwardAcpSession): unknown }, cwd: string, maxActive?: number): string {
  const sessionId = randomUUID();
  const conversationId = `acp:${randomUUID()}`;
  const executionCwd = ensureConversationDirectory(cwd, { surfaceIdentity: "acp:outward", chatKey: conversationId });
  try { sessions.create({ sessionId, conversationId, cwd, executionCwd, maxActive }); }
  catch (error) { deleteConversationDirectory(cwd, { surfaceIdentity: "acp:outward", chatKey: conversationId }, executionCwd); throw error; }
  return sessionId;
}

export function updateOutwardWorkstream(
  sessions: { update(sessionId: string, change: { title?: string; archived?: boolean }): OutwardAcpSessionRecord | null },
  control: OutwardWorkstreamControl, session: OutwardAcpSessionRecord, change: { title?: string; archived?: boolean },
): OutwardAcpSessionRecord | null {
  const { title, archived } = change;
  const modify = () => {
    const state = control.status(session);
    if (state.state === "waiting" || (archived === true && (state.state === "running" || state.queued > 0))) {
      throw new acp.RequestError(-32002, "Workstream has active or queued work; Stop it before archiving");
    }
    // The client may have just paused routines, but another authorised
    // action could have resumed one since that readback. Check under the
    // existing Workstream lane transaction before deleting its directory.
    if (archived === true && control.listSchedules &&
        control.listSchedules!([session]).routines.some((routine) => routine.enabled)) {
      throw new acp.RequestError(-32002, "Pause Workstream routines before archiving");
    }
    const identity = { surfaceIdentity: "acp:outward", chatKey: session.conversationId };
    if (archived === true && session.executionCwd) {
      deleteConversationDirectory(session.cwd, identity, session.executionCwd);
    } else if (archived === false && session.executionCwd && session.archivedAt) {
      const recreated = ensureConversationDirectory(session.cwd, identity);
      if (recreated !== session.executionCwd) throw new Error("conversation directory ownership changed");
    }
    const updated = sessions.update(session.sessionId, { title, archived });
    if (updated && archived === true) control.retireTaskContext?.(session);
    return updated;
  };
  const updated = archived !== undefined && control.withIdleLane
    ? control.withIdleLane(session, modify) : modify();
  return updated;
}

const WORKSTREAM_TITLE_MAX = 200;

export function titleParam(params: Record<string, unknown>): string | undefined {
  if (params.title === undefined) return undefined;
  const title = typeof params.title === "string" ? params.title.trim() : "";
  // Control characters are rejected rather than stripped so stored titles
  // always equal what the owner submitted.
  if (!title || title.length > WORKSTREAM_TITLE_MAX || /[\u0000-\u001f\u007f]/.test(title)) {
    throw acp.RequestError.invalidParams({ field: "title" }, `title must be 1-${WORKSTREAM_TITLE_MAX} printable characters`);
  }
  return title;
}
