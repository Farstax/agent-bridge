#!/usr/bin/env node
import { requestWorkstreamCollaboration } from "../src/workstreamCollaboration.js";

try {
  process.stdout.write(requestWorkstreamCollaboration(process.argv.slice(2)) + "\n");
} catch (error) {
  process.stderr.write("agent-bridge-workstream: " + (error instanceof Error ? error.message : String(error)) + "\n");
  process.exit(1);
}
