import * as acp from "@agentclientprotocol/sdk/unstable";
import { Readable, Writable } from "node:stream";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

// SCRIPTED_ACP_MODE:
//   setup-fail             every process fails during session/new
//   prompt-then-setup-fail first process fails after session/prompt (a classified transient error), later processes fail during session/new
//   prompt-fail            every process fails after session/prompt with an unclassified error
const mode = process.env.SCRIPTED_ACP_MODE;
const quotaMode = mode?.startsWith("quota-") ?? false;
let model = "default-model";
const modelOptions = () => [{
  type: "select" as const, id: "model", name: "Model", category: "model" as const,
  currentValue: model, options: [{ value: "default-model", name: "Default" }, { value: "selected-model", name: "Selected" }],
}];
const counter = process.env.SCRIPTED_ACP_COUNTER;
function processIndex(): number {
  if (!counter) return 0;
  const previous = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
  writeFileSync(counter, String(previous + 1));
  return previous;
}
const index = processIndex();

const app = acp.agent({ name: "scripted-acp-agent" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" },
    agentCapabilities: quotaMode && mode !== "quota-unsupported" ? { quota: {} } : {},
  }))
  .onRequest(acp.methods.agent.session.new, async () => {
    if (mode === "setup-fail" || (mode === "prompt-then-setup-fail" && index > 0)) {
      throw new Error("Internal error: scripted session setup failure");
    }
    return { sessionId: `scripted-${index}`, ...(quotaMode ? { configOptions: modelOptions() } : {}) };
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async ({ params }) => {
    model = params.value as string;
    return { configOptions: modelOptions() };
  })
  .onRequest(acp.methods.agent.quota.status, async () => {
    const quotaCounter = process.env.SCRIPTED_ACP_QUOTA_COUNTER;
    if (quotaCounter) writeFileSync(quotaCounter, "read");
    if (mode === "quota-error") throw new Error("quota read unavailable");
    if (mode === "quota-timeout") await new Promise<void>(() => {});
    if (mode === "quota-unsupported") throw new Error("quota was not advertised");
    const pools: acp.QuotaPool[] = [
      { poolId: "codex", state: mode === "quota-plan-available" ? "available" : "exhausted", meters: [] },
      { poolId: "credits", ...(mode === "quota-credit-unknown" ? {} : { state: mode === "quota-credit-available" ? "available" as const : "exhausted" as const }), meters: [] },
    ];
    if (mode === "quota-credit-missing") pools.pop();
    if (mode === "quota-plan-unknown") delete pools[0].state;
    if (mode === "quota-plan-missing") pools.shift();
    if (mode === "quota-model-available" || mode === "quota-model-exhausted") {
      pools[0].state = mode === "quota-model-exhausted" ? "available" : "exhausted";
      pools.push({ poolId: "selected-model", state: mode === "quota-model-available" ? "available" : "exhausted", meters: [] });
      // The selected model must be applied before the quota check.
      if (model !== "selected-model") throw new Error("model not applied before quota read");
    }
    return { pools };
  })
  .onRequest(acp.methods.agent.session.prompt, async () => {
    if (quotaMode) {
      const promptCounter = process.env.SCRIPTED_ACP_PROMPT_COUNTER;
      if (promptCounter) writeFileSync(promptCounter, "submitted");
      throw new Error("Internal error: scripted failure after prompt submission");
    }
    if (mode === "prompt-then-setup-fail") throw new Error("Selected model is at capacity. Please try a different model.");
    throw new Error("Internal error: scripted failure after prompt submission");
  });

void app.connect(acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
));
