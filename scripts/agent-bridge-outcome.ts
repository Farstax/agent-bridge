#!/usr/bin/env node
import { helperErrorMessage } from "../src/db/helperError.js";
import { requestAgentBridgeOutcome } from "../src/runOutcome.js";

try {
  process.stdout.write(requestAgentBridgeOutcome(process.argv.slice(2)) + "\n");
} catch (error) {
  const message = helperErrorMessage(error);
  process.stderr.write(`agent-bridge-outcome: ${message}\n`);
  process.exit(1);
}
