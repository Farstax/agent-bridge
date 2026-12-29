// Fake ACP provider for scripts/qualification/initiator-systemd.py. It runs as a
// real provider child of a real Bridge process and uses only what that process
// gives it: the Run's outcome command and sudo.
import * as acp from "@agentclientprotocol/sdk/unstable";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

const evidence = process.env.INITIATOR_EVIDENCE!;
const harness = process.env.INITIATOR_HARNESS!;
const record = (name: string, value: unknown) => appendFileSync(join(evidence, name), `${JSON.stringify(value)}\n`);
// stdout is the ACP wire.
const outcome = (args: string[]) => execFileSync(process.env.AGENT_BRIDGE_OUTCOME_COMMAND!, args, { stdio: ["ignore", 2, 2] });

const app = acp.agent({ name: "initiator-acp-agent" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" },
    agentCapabilities: {},
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({ sessionId: `initiator-${process.pid}` }))
  .onRequest(acp.methods.agent.session.prompt, async (context) => {
    const text = context.params.prompt.map((block) => block.type === "text" ? block.text : "").join("\n");
    const runId = process.env.AGENT_BRIDGE_RUN_ID;
    // The successor's instruction quotes the original objective, so look for it first.
    if (text.includes("[Agent Bridge continuation]")) {
      record("successors.log", { runId, verifyOnly: text.includes("VERIFY-ONLY") || text.includes("Do not run the install again"), noReplay: text.includes("Do not replay") });
      outcome(["complete", "--evidence", "fixture verified the install without repeating it"]);
      return { stopReason: "end_turn" as const };
    }
    if (text.includes("INSTALL-REQUEST")) {
      const followup = process.env.INITIATOR_FOLLOWUP;
      if (followup) execFileSync("/bin/bash", ["-c", followup], { stdio: ["ignore", 2, 2] });
      else outcome(["continue", "--after-seconds", "5", "--reason", "VERIFY-ONLY: inspect the accepted install; never run it again"]);
      execFileSync("/usr/bin/sudo", ["-n", "/usr/bin/python3", "-I", harness, "request", evidence], { stdio: ["ignore", 2, 2] });
      writeFileSync(join(evidence, "initiator.pid"), String(process.pid));
    } else {
      writeFileSync(join(evidence, "unrelated.pid"), String(process.pid));
    }
    // A live turn: it ends only if released, which the initiator never is.
    while (!existsSync(join(evidence, `release-${process.pid}`))) await new Promise((resolve) => setTimeout(resolve, 200));
    outcome(["complete", "--evidence", "fixture unrelated work finished"]);
    return { stopReason: "end_turn" as const };
  });

void app.connect(acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
));
