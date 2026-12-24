#!/usr/bin/env node
import { requestsCliHelp } from "../src/cliHelp.js";
import { helperErrorMessage } from "../src/db/helperError.js";
import { requestAgentBridgeOutcome } from "../src/runOutcome.js";

const args = process.argv.slice(2);
if (requestsCliHelp(args, ["complete", "continue", "blocked"])) {
  console.log([
    'Usage: agent-bridge-outcome complete --evidence "TEXT"',
    '       agent-bridge-outcome continue (--after-seconds INTEGER | --at RFC3339_TIMESTAMP) --reason "TEXT"',
    '       agent-bridge-outcome blocked --reason "TEXT"',
    "Record an outcome for the active Run. Evidence/reason must contain 1 to 500 characters."
  ].join("\n"));
  process.exit(0);
}

try {
  process.stdout.write(requestAgentBridgeOutcome(args) + "\n");
} catch (error) {
  const message = helperErrorMessage(error);
  process.stderr.write(`agent-bridge-outcome: ${message}\n`);
  process.exit(1);
}
