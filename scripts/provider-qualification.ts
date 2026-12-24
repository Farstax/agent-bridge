#!/usr/bin/env node
import { requestsCliHelp } from "../src/cliHelp.js";
import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute } from "node:path";
import {
  qualifyProvider,
  qualifyProviderIfNeeded,
  qualificationEvidencePath,
  stagedExecutableEnvKey,
} from "../src/providers/qualification.js";
import {
  applyQualificationEntrypointEnvironment,
  resolveQualificationEntrypointEnvironment,
} from "../src/providers/qualificationEntrypoint.js";
import { assertProviderId, resolveProviderExecutable } from "../src/providers/registry.js";

interface Args {
  provider: string;
  model?: string;
  expectedVersion?: string;
  previousVersion?: string;
  evidencePath?: string;
  bridgeCommit?: string;
  runtimeEnvDir?: string;
  stagedExecutable?: string;
  ifNeeded: boolean;
  printEnv: boolean;
}

function parseArgs(argv: string[]): Args {
  let provider = "";
  let model: string | undefined;
  let expectedVersion: string | undefined;
  let previousVersion: string | undefined;
  let evidencePath: string | undefined;
  let bridgeCommit: string | undefined;
  let runtimeEnvDir: string | undefined;
  let stagedExecutable: string | undefined;
  let ifNeeded = false;
  let printEnv = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--provider") provider = argv[++index] ?? "";
    else if (arg === "--model") {
      model = argv[++index]?.trim();
      if (!model || model.startsWith("--")) throw new Error("--model requires an advertised model ID");
    }
    else if (arg === "--expected-version") expectedVersion = argv[++index];
    else if (arg === "--previous-version") previousVersion = argv[++index];
    else if (arg === "--evidence") evidencePath = argv[++index];
    else if (arg === "--bridge-commit") bridgeCommit = argv[++index];
    else if (arg === "--runtime-env-dir") runtimeEnvDir = argv[++index];
    else if (arg === "--staged-executable") stagedExecutable = argv[++index];
    else if (arg === "--if-needed") ifNeeded = true;
    else if (arg === "--print-env") printEnv = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!provider) throw new Error("--provider is required");
  return { provider, model, expectedVersion, previousVersion, evidencePath, bridgeCommit, runtimeEnvDir, stagedExecutable, ifNeeded, printEnv };
}

function resolveBridgeCommit(explicit?: string): string {
  if (explicit?.trim()) return explicit.trim();
  const configured = process.env.AGENT_BRIDGE_COMMIT
    ?? process.env.BRIDGE_COMMIT
    ?? process.env.BRIDGE_RELEASE_COMMIT;
  if (configured?.trim()) return configured.trim();
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: process.env.BRIDGE_PROJECT_DIR ?? process.cwd(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    }).trim();
  } catch {
    return "unknown";
  }
}

/**
 * A staged candidate must be an absolute, regular, executable file owned by the
 * current user or root, in a directory only its owner can modify. Returns the
 * resolved path that is validated and later launched.
 */
function assertStagedExecutable(path: string): string {
  if (!isAbsolute(path)) throw new Error("--staged-executable must be an absolute path");
  const real = realpathSync(path);
  const stats = statSync(real);
  if (!stats.isFile()) throw new Error("--staged-executable must resolve to a regular file");
  if ((stats.mode & 0o111) === 0) throw new Error("--staged-executable is not executable");
  if ((stats.mode & 0o022) !== 0) throw new Error("--staged-executable must not be group- or world-writable");
  const uid = process.getuid?.();
  if (uid !== undefined && stats.uid !== uid && stats.uid !== 0) {
    throw new Error("--staged-executable must be owned by the current user or root");
  }
  if ((statSync(dirname(real)).mode & 0o022) !== 0) {
    throw new Error("--staged-executable directory must not be group- or world-writable");
  }
  return real;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (requestsCliHelp(argv)) {
    console.log(["Usage: npm run qualify:provider -- --provider ID [options]",
      "  --model ID --expected-version VERSION --previous-version VERSION",
      "  --evidence PATH --bridge-commit COMMIT --runtime-env-dir DIR",
      "  --staged-executable PATH --if-needed --print-env",
      "Qualifies the specified native provider; --print-env cannot be combined with --staged-executable."].join("\n"));
    return;
  }
  const args = parseArgs(argv);
  if (args.printEnv && args.stagedExecutable !== undefined) {
    throw new Error("--print-env cannot be combined with --staged-executable");
  }
  const providerId = assertProviderId(args.provider);
  const runtimeEnv = resolveQualificationEntrypointEnvironment(providerId, {
    directory: args.runtimeEnvDir,
  });

  // A privileged caller (upgrade.sh running as root) can read the root-owned
  // service files this process cannot read once it drops to the unprivileged
  // target user for provider auth. --print-env lets that privileged caller
  // resolve the effective policy once and forward it explicitly, rather than
  // relying on this process re-deriving it from files it may not be able to
  // read (see resolveQualificationEntrypointEnvironment's EACCES fallback).
  if (args.printEnv) {
    for (const [key, value] of Object.entries(runtimeEnv)) {
      if (value === undefined) continue;
      if (value.includes("\n")) throw new Error(`refusing to print multi-line env value for ${key}`);
      process.stdout.write(`${key}=${value}\n`);
    }
    return;
  }

  // An explicitly staged executable is selected through the provider's own
  // runtime variable, so the ACP runtime launches that binary and the version
  // check, the exercised provider and the evidence all refer to it.
  if (args.stagedExecutable !== undefined) {
    const staged = assertStagedExecutable(args.stagedExecutable);
    if (!args.evidencePath) {
      throw new Error("--staged-executable requires --evidence");
    }
    const key = stagedExecutableEnvKey(providerId);
    if (!key) throw new Error(`${providerId} does not support staged executable selection`);
    runtimeEnv[key] = staged;
  }

  process.exitCode = 2;
  applyQualificationEntrypointEnvironment(runtimeEnv);

  const common = {
    providerId,
    model: args.model,
    executable: resolveProviderExecutable(providerId, runtimeEnv),
    stagedExecutable: args.stagedExecutable !== undefined,
    evidencePath: args.evidencePath ?? qualificationEvidencePath(homedir()),
    previousVersion: args.previousVersion ?? null,
    bridgeCommit: resolveBridgeCommit(args.bridgeCommit),
    env: runtimeEnv,
  };

  // A staged candidate is always exercised: an existing current record belongs to
  // whichever binary was qualified before.
  const result = args.ifNeeded && args.expectedVersion && args.stagedExecutable === undefined
    ? await qualifyProviderIfNeeded({ ...common, installedVersion: args.expectedVersion })
    : { record: await qualifyProvider({ ...common, expectedVersion: args.expectedVersion }), ran: true };

  process.stdout.write(`${JSON.stringify({ ran: result.ran, ...result.record })}\n`);
  process.exitCode = result.record.overall === "fail" ? 1 : 0;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
