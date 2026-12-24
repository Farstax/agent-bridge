#!/usr/bin/env node
import { requestsCliHelp } from "../src/cliHelp.js";
import { helperErrorMessage } from "../src/db/helperError.js";
import { requestWorkstreamCollaboration } from "../src/workstreamCollaboration.js";

const args = process.argv.slice(2);
if (requestsCliHelp(args, ["list", "inbox", "create", "configure", "archive", "delegate", "ask", "reply"])) {
  console.log([
    "Usage: agent-bridge-workstream <command> [arguments]",
    "  list | inbox",
    "  create OPERATION_ID TITLE [PROVIDER]",
    "  configure OPERATION_ID SESSION_ID TITLE [PROVIDER]",
    "  archive OPERATION_ID SESSION_ID",
    "  delegate OPERATION_ID SESSION_ID TASK_TEXT [EXECUTION_JSON]",
    "  ask OPERATION_ID QUESTION",
    "  reply OPERATION_ID QUESTION_ID ANSWER",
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
