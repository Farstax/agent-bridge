import { execFileSync } from "node:child_process";
import { openDb } from "../../src/db.js";
import { runNextAutonomousGoal } from "../../src/autonomousGoalRuntime.js";
const db = openDb(process.argv[2]!, { serviceId: "admission-proof", runId: process.argv[3]! });
process.once("message", async () => {
  try {
    const result = await runNextAutonomousGoal(db, "shared-wake", {
      executeSurfaceNeutralTurn: async (input: any) => {
        const receipts = db.raw.prepare("SELECT event_kind, status, run_id FROM event_receipts").all();
        process.send!({ provider: true, runId: input.runId, ownsLane: db.ownsLock(input.laneHandle), receipts });
        await new Promise<void>((resolve) => process.once("message", () => resolve()));
        const line = input.prompt.split("\n").find((s: string) => s.startsWith("Autonomy disposition command: "));
        execFileSync(JSON.parse(line.slice("Autonomy disposition command: ".length)), ["done"]);
        return { text: "verified" };
      },
    } as any);
    process.send!({ result: { admitted: result } }, () => { db.close(); process.disconnect(); });
  } catch (error) {
    process.send!({ result: { error: error instanceof Error ? error.name : String(error) } }, () => { db.close(); process.disconnect(); });
  }
});
process.send!({ ready: true });
