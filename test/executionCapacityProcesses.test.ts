import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDb } from "../src/db.js";

const SURFACES = ["telegram:interactive", "discord:interactive", "slack:T1:A1", "acp:outward"];
const TASKS = 2;

/** Run ids that own at least one live native provider process right now. */
function liveProviderRuns(root: string): Set<string> {
  const table = execFileSync("/usr/bin/ps", ["eww", "-eo", "args="], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return new Set(table.split("\n").filter((line) => line.includes(`CAPACITY_TEST_ROOT=${root}`))
    .flatMap((line) => /\sAGENT_BRIDGE_RUN_ID=(\S+)/.exec(line)?.[1] ?? []));
}

async function measure(cap: number) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "capacity-processes-")));
  const dbPath = join(root, "bridge.sqlite");
  const db = openDb(dbPath, { databaseRole: "interactive" });
  const startedAt = Date.now();
  // A test host may itself be a Bridge Run; its marker is not a provider here.
  const { AGENT_BRIDGE_RUN_ID: _hostRun, ...hostEnv } = process.env;
  const children = SURFACES.map((surface) => spawn(process.execPath,
    ["--import", "tsx", join(import.meta.dirname, "support/capacitySurface.ts"), dbPath, surface, root, String(cap), String(TASKS)],
    { stdio: ["ignore", "ignore", "pipe"], env: { ...hostEnv, CAPACITY_TEST_ROOT: root, CODEX_ACP_COMMAND: process.execPath,
      CODEX_ACP_ARGS: `${join(process.cwd(), "node_modules/tsx/dist/cli.mjs")} ${join(import.meta.dirname, "support/fakeAcpAgent.ts")}` } }));
  const errors: string[] = [];
  children.forEach((child) => child.stderr!.on("data", (chunk) => errors.push(String(chunk))));
  let open = children.length;
  const exits = children.map(async (child) => { const [code] = await once(child, "exit"); open -= 1; return code; });
  let peak = 0;
  let samples = 0;
  try {
    while (open > 0) {
      peak = Math.max(peak, liveProviderRuns(root).size);
      samples += 1;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const codes = await Promise.all(exits);
    const runs = db.raw.prepare("SELECT surface_identity, chat_id, status, started_at FROM bridge_runs ORDER BY started_at").all() as Array<{ surface_identity: string; chat_id: string; status: string; started_at: string }>;
    const result = {
      cap, codes, peak, samples, elapsedMs: Date.now() - startedAt, runs: runs.length,
      conversations: new Set(runs.map((run) => `${run.surface_identity}|${run.chat_id}`)).size,
      statuses: [...new Set(runs.map((run) => run.status))], pending: (db.raw.prepare("SELECT COUNT(*) AS n FROM pending_messages").get() as { n: number }).n,
      slots: db.executionCapacityCount(),
      lanes: (db.raw.prepare("SELECT COUNT(*) AS n FROM execution_locks").get() as { n: number }).n,
      startOffsetsMs: runs.map((run) => Date.parse(run.started_at) - startedAt),
    };
    if (process.env.CAPACITY_REPORT) writeFileSync(`${process.env.CAPACITY_REPORT}-${cap}.json`, JSON.stringify(result, null, 2));
    return { ...result, errors: errors.join("") };
  } finally {
    for (const child of children) child.kill("SIGKILL");
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

// Issue #1040: four real processes, the real provider runtime, one shared cap.
it("runs at most two native providers across every surface process and finishes each task exactly once", async () => {
  const result = await measure(2);
  expect(result.codes, result.errors).toEqual([0, 0, 0, 0]);
  expect(result.peak).toBe(2);
  expect(result).toMatchObject({ runs: SURFACES.length * TASKS, conversations: SURFACES.length * TASKS, statuses: ["done"], pending: 0, slots: 0, lanes: 0 });
}, 120_000);

it("stays unrestricted when no cap is configured", async () => {
  const result = await measure(0);
  expect(result.codes, result.errors).toEqual([0, 0, 0, 0]);
  expect(result.peak).toBeGreaterThan(2);
  expect(result).toMatchObject({ runs: SURFACES.length * TASKS, statuses: ["done"], pending: 0, slots: 0, lanes: 0 });
}, 120_000);
