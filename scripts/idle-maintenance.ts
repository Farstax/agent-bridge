#!/usr/bin/env tsx
/**
 * Generic admission boundary for an existing maintenance owner, not a deployer.
 * Pass every existing Bridge role before service containment. The caller must
 * supply its own LIVE PID; this short-lived CLI must not own a durable fence.
 * A deferred/unknown outcome never authorises a service stop.
 */
import { requestsCliHelp } from "../src/cliHelp.js";
import {
  IDLE_RELEASE_DEFAULT_BUDGET_MS, readIdleUpgradeRoleOwners, readIdleUpgradeRolesState, recoverAcceptedIdleUpgradeRoles,
  releaseIdleUpgradeWithRetry, recoverIdleUpgradeRoles,
  tryAdmitIdleUpgradeRoles,
} from "../src/idleUpgradeAdmission.js";

const args = process.argv.slice(2);
const action = args[0];
const usage = [
  "Usage: idle-maintenance <status|acquire|release|recover> --db <existing-db> [--db <next-db> ...] [--owner-identity (status; stored fence owner per role, never tokens)] [--initiating-process <boot>/<pid>/<startTicks> ... (status; report initiator_only when the Run that started these is the only work)] [--owner-pid <live-maintenance-pid> (acquire)] [--interrupt-active (acquire; admit with Runs in progress, caller must contain writers)] [--token <exact-token> ... (release)] [--containment-verified (root-only recover)]",
  "       idle-maintenance recover-accepted --identity <owner-record> --containment-verified (root-only; release only fences installed by the recorded owner, after it exited)",
].join("\n");
const actions = ["status", "acquire", "release", "recover", "recover-accepted"];
if (requestsCliHelp(args, actions)) {
  console.log(usage);
  process.exit(0);
}
function values(flag: string): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === flag && index + 1 < args.length) result.push(args[++index]);
  }
  return result;
}
const dbPaths = values("--db");
if (!actions.includes(action ?? "") || (action === "recover-accepted" ? values("--identity").length !== 1 || dbPaths.length > 0 : dbPaths.length === 0)) {
  console.error(usage);
  process.exit(2);
}
try {
  if (action === "status" && args.includes("--owner-identity")) {
    console.log(JSON.stringify({ roles: readIdleUpgradeRoleOwners(dbPaths) }));
  } else if (action === "status") {
    const state = readIdleUpgradeRolesState(dbPaths, values("--initiating-process"));
    console.log(JSON.stringify({ state }));
    if (state !== "idle") process.exitCode = state === "unknown" ? 2 : 75;
  } else if (action === "acquire") {
    const rawOwner = values("--owner-pid");
    if (rawOwner.length !== 1 || !/^[1-9]\d*$/.test(rawOwner[0])) throw new Error("live maintenance --owner-pid is required");
    const result = tryAdmitIdleUpgradeRoles(dbPaths, Number(rawOwner[0]), { interruptActive: args.includes("--interrupt-active") });
    console.log(JSON.stringify(result));
    if (result.state !== "admitted") process.exitCode = result.state === "deferred_busy" ? 75 : 2;
  } else if (action === "recover-accepted") {
    // The caller (a root deployer) proved the release was accepted and healthy.
    // This command proves only that each fence belongs to that exited owner.
    if (process.getuid?.() !== 0 || !args.includes("--containment-verified")) {
      throw new Error("root-owned containment verification is required");
    }
    const outcome = recoverAcceptedIdleUpgradeRoles(values("--identity")[0]);
    const evidence = `attempts=${outcome.attempts} elapsed_ms=${outcome.elapsedMs}`;
    if (outcome.recovered) {
      console.error(`idle_fence_recovered ${evidence}`);
    } else {
      console.error(`idle_fence_recovery_failed reason=${outcome.reason} ${evidence}${outcome.code ? ` code=${outcome.code}` : ""}`);
      // Transient outcomes may clear by themselves; every other refusal is final.
      process.exitCode = outcome.reason === "busy_exhausted" || outcome.reason === "owner_alive" ? 75 : 2;
    }
    console.log(JSON.stringify(outcome));
  } else if (action === "recover") {
    // Only the privileged release transaction may assert proof that rollback
    // or activation ended and all originally contained services were restored.
    // Never infer that proof from a dead PID or elapsed lease alone.
    if (process.getuid?.() !== 0 || !args.includes("--containment-verified")) {
      throw new Error("root-owned containment verification is required");
    }
    const recovered = recoverIdleUpgradeRoles(dbPaths, () => true);
    console.log(JSON.stringify({ recovered }));
    if (!recovered) process.exitCode = 2;
  } else {
    const tokens = values("--token");
    if (dbPaths.length !== tokens.length || tokens.some((token) => !/^[0-9a-f-]{36}$/.test(token))) {
      throw new Error("one exact --token for each --db role is required");
    }
    // Attempt every release even if an earlier role cannot be released.
    // Transient SQLite locks are retried within a bounded budget; every other
    // failure is final and reported with a stable marker. Tokens are never printed.
    const rawBudget = process.env.AGENT_BRIDGE_IDLE_RELEASE_BUDGET_MS;
    const parsedBudget = rawBudget !== undefined && /^\d{1,6}$/.test(rawBudget) ? Number(rawBudget) : NaN;
    const budgetMs = Number.isFinite(parsedBudget) ? Math.min(parsedBudget, 120_000) : IDLE_RELEASE_DEFAULT_BUDGET_MS;
    const reasons = new Set<string>();
    let released = true;
    for (let index = 0; index < dbPaths.length; index++) {
      const outcome = releaseIdleUpgradeWithRetry(dbPaths[index], tokens[index], { budgetMs });
      if (outcome.released) continue;
      released = false;
      reasons.add(outcome.reason);
      console.error(`idle_fence_release_failed reason=${outcome.reason} role=${index + 1}${outcome.code ? ` code=${outcome.code}` : ""}`);
    }
    console.log(JSON.stringify(released ? { released } : { released, reasons: [...reasons].sort() }));
    if (!released) process.exitCode = 2;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
