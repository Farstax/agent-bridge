import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { ScheduledRoutineRunner, createScheduledRoutine, listScheduledRoutines, type ScheduledRoutine } from "../src/scheduledRoutines.js";
import { requestServiceShutdown, shutdownCliProcessesAndWait } from "../src/cliSupervisor.js";
import { runCliAsync } from "../src/cli.js";

describe("messaging shutdown ordering", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    ["src/index-interactive.ts", "const shutdownInteractive =", "const containment = shutdownCliProcessesAndWait();"],
    ["src/index-discord-interactive.ts", "const shutdown = async (signal: string) =>", "const containment = shutdownCliProcessesAndWait();"],
    ["src/index-slack-interactive.ts", "onRejected: (code) =>", "const containment = shutdownCliProcessesAndWait();"],
  ])("initiates containment before awaiting in-flight dispatches in %s", (path, start, containmentCall) => {
    const source = readFileSync(join(process.cwd(), path), "utf8");
    const shutdownStart = source.indexOf(start);
    const stopDiscovery = source.indexOf("scheduledRoutineRunner?.stop();", shutdownStart);
    const containment = source.indexOf(containmentCall, stopDiscovery);
    const joinDispatch = source.indexOf("scheduledRoutineRunner?.stopAndWait()", containment);
    expect(shutdownStart).toBeGreaterThanOrEqual(0);
    expect(stopDiscovery).toBeGreaterThan(shutdownStart);
    expect(containment).toBeGreaterThan(stopDiscovery);
    expect(joinDispatch).toBeGreaterThan(containment);
  });

  it("initiates containment before awaiting dispatches on Slack token rejection", () => {
    const source = readFileSync(join(process.cwd(), "src/index-slack-interactive.ts"), "utf8");
    const rejection = source.slice(source.indexOf("onRejected: (code) =>"), source.indexOf("socket.on(\"connecting\""));
    expect(rejection.indexOf("scheduledRoutineRunner?.stop();")).toBeGreaterThanOrEqual(0);
    expect(rejection.indexOf("const containment = shutdownCliProcessesAndWait();"))
      .toBeGreaterThan(rejection.indexOf("scheduledRoutineRunner?.stop();"));
    expect(rejection.indexOf("scheduledRoutineRunner?.stopAndWait()"))
      .toBeGreaterThan(rejection.indexOf("const containment = shutdownCliProcessesAndWait();"));
  });

  it("contains an active routine before awaiting dispatch, then settles and preserves unstarted work", async () => {
    const root = mkdtempSync(join(tmpdir(), "messaging-shutdown-order-"));
    const db = openDb(join(root, "bridge.sqlite"), { serviceId: "telegram:interactive", lockLeaseMs: 50 });
    const marker = join(root, "routine-started");
    const done = join(root, "routine-settled");
    const routine: ScheduledRoutine = {
      id: "active-routine", name: "active", instruction: "bounded routine", kind: "companion",
      surfaceIdentity: "telegram:interactive", chatKey: "-100", ownerKey: "owner:test", timezone: "Europe/London",
      schedule: { type: "once", localDateTime: "2026-08-30T10:00" }, enabled: true,
      createdAt: "2026-08-29T00:00:00.000Z", delivery: { chatId: -100, chatType: "supergroup" },
    };
    createScheduledRoutine(db, routine);
    createScheduledRoutine(db, { ...routine, id: "unstarted-routine", name: "unstarted" });
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-08-30T09:01:00.000Z"));
    let dispatchSettled!: () => void;
    const settled = new Promise<void>((resolve) => { dispatchSettled = resolve; });
    const runner = new ScheduledRoutineRunner(db, "telegram:interactive", async () => {
      try {
        await runCliAsync(process.execPath, ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)},'1');setInterval(()=>{},1000)`], root,
          { chatId: "scheduled-shutdown", killGraceMs: 50 });
      } catch { /* supervisor containment ends the dispatch */ }
      rmSync(marker, { force: true });
      await import("node:fs").then(({ writeFileSync }) => writeFileSync(done, "1"));
      dispatchSettled();
      return "failed";
    }, 60_000);
    runner.start();
    try {
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 5_000 });
      requestServiceShutdown();
      runner.stop();
      const containment = shutdownCliProcessesAndWait();
      await Promise.all([containment, runner.stopAndWait()]);
      await settled;
      expect(existsSync(done)).toBe(true);
      expect(listScheduledRoutines(db, "telegram:interactive").find((item) => item.id === "unstarted-routine")?.enabled).toBe(true);
    } finally {
      requestServiceShutdown();
      runner.stop();
      await Promise.allSettled([shutdownCliProcessesAndWait(), runner.stopAndWait()]);
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 10_000);
});
