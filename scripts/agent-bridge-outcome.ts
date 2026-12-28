#!/usr/bin/env node
import { requestsCliHelp } from "../src/cliHelp.js";
import { helperErrorMessage } from "../src/db/helperError.js";
import { requestAgentBridgeOutcome } from "../src/runOutcome.js";

const args = process.argv.slice(2);
if (requestsCliHelp(args, ["complete", "continue", "blocked", "list-continuations", "cancel-continuation"])) {
  console.log([
    'Usage: agent-bridge-outcome complete --evidence "TEXT"',
    '       agent-bridge-outcome continue (--after-seconds INTEGER | --at RFC3339_TIMESTAMP) --reason "TEXT"',
    '       agent-bridge-outcome blocked --reason "TEXT"',
    '       agent-bridge-outcome list-continuations',
    '       agent-bridge-outcome cancel-continuation ID --reason "TEXT"',
    "Record one outcome for the active Run. Evidence/reason must contain 1 to 500 characters.",
    "List up to 50 pending ordinary continuations in this Workstream and cancel an exact prior unadmitted wake. This does not record an outcome for the current Run, stop it or clear other work. Use Stop for an admitted Run."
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
