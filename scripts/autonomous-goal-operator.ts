#!/usr/bin/env tsx

/**
 * Genuinely runnable shell entry point for runAutonomousGoalOperatorStandalone
 * (src/autonomousGoalRuntime.ts). No automatic poller drains autonomous
 * goals today; this is the smallest existing seam an operator (or another
 * process on the same host, e.g. a company goal bootstrap script) uses to
 * create and drain one under its own durable constraints/provider.
 *
 * Run as a fresh `npx tsx` process outside the agent-bridge-local systemd
 * unit, this does NOT automatically inherit that unit's
 * EnvironmentFile=/etc/agent-bridge-local/env the way the running bridge
 * process does — so without loading it explicitly, "run" would build its
 * standalone engine (and workspace-context delivery) without
 * AGENT_BRIDGE_WORKSPACE_CONTEXT_FILE or the CODEX_ACP_COMMAND/CLAUDE_ACP_COMMAND/
 * AGY_ACP_COMMAND overrides the running bridge already has.
 */
import { requestsCliHelp } from "../src/cliHelp.js";
import { existsSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import { runAutonomousGoalOperatorStandalone } from "../src/autonomousGoalRuntime.js";

function usageText(): string {
  return [
    "Usage:",
    "  npx tsx scripts/autonomous-goal-operator.ts <db-path> create <goal-id> <prompt...> [--constraints c1|c2] [--bot name] [--max-cycles N]",
    "  npx tsx scripts/autonomous-goal-operator.ts <db-path> run <goal-id>",
    "  npx tsx scripts/autonomous-goal-operator.ts <db-path> status <goal-id>",
    "  npx tsx scripts/autonomous-goal-operator.ts <db-path> cancel <goal-id> [reason...]",
  ].join("\n");
}

function usage(): never {
  console.error(usageText());
  process.exit(1);
}

/**
 * "run" emits one JSONL line per reconciled cycle to stdout as it drains
 * (type: "autonomous_cycle_reconciled"), then one final line
 * (type: "goal_result") once the episode is terminal or budget-exhausted.
 * A caller that only shells out and waits for the process to exit (not a
 * live stream) can still recover per-cycle narrative by parsing stdout
 * line-by-line after the process returns.
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const commands = ["create", "run", "status", "cancel"];
  if (requestsCliHelp(args, commands) || (args.length === 3 && requestsCliHelp(args.slice(1), commands))) {
    console.log(usageText());
    return;
  }
  const envFile = process.env.LOCAL_BRIDGE_ENV_FILE || "/etc/agent-bridge-local/env";
  if (existsSync(envFile)) loadDotenv({ path: envFile, override: false, quiet: true });

  const [databasePath, ...operatorArgs] = args;
  if (!databasePath || operatorArgs.length === 0) usage();
  const goal = await runAutonomousGoalOperatorStandalone(databasePath, operatorArgs, {
    onCycleReconciled: (event) => console.log(JSON.stringify(event)),
  });
  // goal.evidence is the retained *array* of bounded cycle evidence
  // (boundedEvidence() in src/autonomousGoalRuntime.ts), not a single
  // terminal string — spreading it directly under "evidence" is ambiguous
  // for a caller that expects one terminal post-mortem/team-review string.
  // terminalEvidence is the single canonical field: the most recent
  // (terminal) cycle's evidence only.
  console.log(JSON.stringify({
    type: "goal_result",
    goalId: goal.goalId,
    status: goal.status,
    bot: goal.bot,
    cycle: goal.cycle,
    maxCycles: goal.maxCycles,
    constraints: goal.constraints,
    terminalEvidence: goal.evidence.at(-1) ?? "",
  }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
