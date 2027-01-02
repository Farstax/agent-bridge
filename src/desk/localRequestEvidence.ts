import type { DeskRequestEvidence } from "./types.js";

const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Project only exact retained admission. A status or a Run's outcome is
 * never enough, and a missing/expired receipt does not prove non-execution. */
export function deskRequestEvidence(value: unknown, sessionId: string, operationId: string, replyTarget?: string): DeskRequestEvidence {
  const result=object(value), workstream=object(result.workstream), evidence=object(result.requestEvidence);
  const queueId=evidence.queueId, runId=evidence.runId;
  const status=evidence.status;
  const validQueue=(status==="queued" || status==="running") && typeof queueId==="number" && Number.isSafeInteger(queueId) && queueId>0;
  const validRun=["queued","running","done","failed","cancelled","deferred"].includes(String(status)) &&
    typeof runId==="string" && /^[A-Za-z0-9._:-]{1,128}$/.test(runId) && Array.isArray(evidence.runs) &&
    evidence.runs.some(run=>object(run).runId===runId);
  return { operationId, admission: workstream.sessionId===sessionId && evidence.requestId===operationId &&
    evidence.replyTargetId===replyTarget && (validQueue || validRun) ? "accepted" : "unknown" };
}
