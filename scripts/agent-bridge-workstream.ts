#!/usr/bin/env node
import { helperErrorMessage } from "../src/db/helperError.js";
import { requestWorkstreamCollaboration } from "../src/workstreamCollaboration.js";

try {
  process.stdout.write(requestWorkstreamCollaboration(process.argv.slice(2)) + "\n");
} catch (error) {
  process.stderr.write("agent-bridge-workstream: " + (helperErrorMessage(error)) + "\n");
  process.exit(1);
}
