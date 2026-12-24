#!/usr/bin/env node
import { requestsCliHelp } from "../src/cliHelp.js";
import { helperErrorMessage } from "../src/db/helperError.js";
import { requestAgentBridgeWait } from "../src/runOutcome.js";

export { requestAgentBridgeWait } from "../src/runOutcome.js";

const args = process.argv.slice(2);
if (requestsCliHelp(args)) {
  console.log('Usage: agent-bridge-wait --after-seconds INTEGER --reason "TEXT"\nSchedule a continuation for the active Run. With current Run ownership credentials, --at RFC3339_TIMESTAMP may replace --after-seconds; prefer agent-bridge-outcome continue.');
  process.exit(0);
}

try {
  process.stdout.write(requestAgentBridgeWait(args) + "\n");
} catch (error) {
  const message = helperErrorMessage(error);
  process.stderr.write(`agent-bridge-wait: ${message}\n`);
  process.exit(1);
}
