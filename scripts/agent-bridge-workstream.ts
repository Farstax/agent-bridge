#!/usr/bin/env node
import { requestsCliHelp } from "../src/cliHelp.js";
import { helperErrorMessage } from "../src/db/helperError.js";
import { requestWorkstreamCollaboration } from "../src/workstreamCollaboration.js";

const args = process.argv.slice(2);
if (requestsCliHelp(args, ["list", "inbox", "create", "configure", "archive", "delegate", "ask", "reply"])) {
  console.log([
    "Usage: agent-bridge-workstream <command> [arguments]",
    "  list | inbox [--new]",
    "  --new shows outstanding ordinary-objective opt-in report wakes once per active Run; normal settlement retires them.",
    "  create OPERATION_ID TITLE [PROVIDER] [PREFERENCES_JSON]",
    "  configure OPERATION_ID SESSION_ID TITLE [PROVIDER] [PREFERENCES_JSON]",
    "  archive OPERATION_ID SESSION_ID",
    "  delegate OPERATION_ID SESSION_ID TASK_TEXT [EXECUTION_JSON]",
    "  ask OPERATION_ID QUESTION",
    "  reply OPERATION_ID QUESTION_ID ANSWER",
    'Preferences JSON: {"model":"advertised-id","effort":"advertised-level"}; null clears an override; omit to leave unchanged.',
    "Preference changes require idle authorised Workstreams and recent observed provider choices. Set OpenCode preferences in Desk.",
    'Use execution JSON for supported delegation options (including resumeOn); commands are scoped to the active Run.'
  ].join("\n"));
  process.exit(0);
}

try {
  process.stdout.write(requestWorkstreamCollaboration(args) + "\n");
} catch (error) {
  process.stderr.write("agent-bridge-workstream: " + (helperErrorMessage(error)) + "\n");
  process.exit(1);
}
