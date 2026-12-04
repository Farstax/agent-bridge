import { openDb } from "../../src/db.js";
import { recordRunOutcome } from "../../src/runOutcome.js";

export function recordFixtureOutcome(env: NodeJS.ProcessEnv = process.env): void {
  const path = env.AGENT_BRIDGE_CONTEXT_DB;
  const runId = env.AGENT_BRIDGE_RUN_ID;
  const surfaceIdentity = env.AGENT_BRIDGE_SURFACE_IDENTITY;
  const chatKey = env.AGENT_BRIDGE_CHAT_KEY;
  const provider = env.AGENT_BRIDGE_PROVIDER;
  const serviceId = env.AGENT_BRIDGE_LOCK_SERVICE_ID;
  const lockRunId = env.AGENT_BRIDGE_LOCK_RUN_ID;
  const acquisitionId = env.AGENT_BRIDGE_LOCK_ACQUISITION_ID;
  if (!path || !runId || !surfaceIdentity || !chatKey || !provider || !serviceId || !lockRunId || !acquisitionId) {
    throw new Error("the fixture outcome command requires the active Bridge Run context");
  }
  const db = openDb(path, { databaseRole: "interactive" });
  try {
    recordRunOutcome(db, { runId, surfaceIdentity, chatKey, provider, status: "complete", detail: "fixture provider completed",
      lock: { serviceId, runId: lockRunId, acquisitionId } });
  } finally { db.close(); }
}

if (process.argv[1]?.endsWith("fakeAcpOutcome.ts")) recordFixtureOutcome();
