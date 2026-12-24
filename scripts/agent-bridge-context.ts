#!/usr/bin/env node
import { requestsCliHelp } from "../src/cliHelp.js";
import { renderAgentBridgeContext } from "../src/contextCommand.js";

const args = process.argv.slice(2);
if (requestsCliHelp(args)) {
  console.log([
    "Usage: agent-bridge-context --recent [N]",
    "       agent-bridge-context --search TEXT [--scope conversation|owner]",
    "       agent-bridge-context --evidence [RUN_ID] [--offset N]",
    "Reads retained turns (default 20; maximum 100) or active autonomous-cycle evidence. Owner search requires a verified owner."
  ].join("\n"));
  process.exit(0);
}

try {
  process.stdout.write(renderAgentBridgeContext(args) + "\n");
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`agent-bridge-context: ${message}\n`);
  process.exit(1);
}
