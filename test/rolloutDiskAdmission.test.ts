import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { actions, cleanupRoots, createFixture, prepareImmutableRelease, runRollout, useMinimalInventory, helperPath } from "./support/rolloutFixture.js";

afterEach(cleanupRoots);

const evidenceBytes = 16_777_216;
const commit = "a".repeat(40);

function writeTerminal(logDir: string, backupDir: string, stamp: string, phase = "COMPLETE") {
  const name = `${stamp}-${commit}`;
  const directory = join(logDir, name);
  mkdirSync(directory, { recursive: true });
  const ledger = join(directory, "phase-ledger.log");
  writeFileSync(ledger, `phase=${phase} timestamp=2026-01-01T00:00:00Z\n`);
  writeFileSync(`${ledger}.sha256`, execFileSync("sha256sum", [ledger]));
  mkdirSync(join(backupDir, name), { recursive: true });
  writeFileSync(join(backupDir, name, "database"), "backup\n");
  return name;
}

function budget(fixture: ReturnType<typeof createFixture>, extra: { host?: number; reserve?: number } = {}) {
  const reserve = extra.reserve ?? 1_048_576;
  const host = extra.host ?? 0;
  const database = statSync(fixture.dbPaths[0]).size;
  return {
    reserve,
    host,
    database,
    activationOnly: evidenceBytes + reserve + host,
    required: database * 2 + evidenceBytes + host + reserve,
  };
}

describe("rollout disk admission", { timeout: 30_000 }, () => {
  it("reuses the two existing capacity decisions privately without recording legacy phases or touching DB/service state", () => {
    const fixture = useMinimalInventory(createFixture());
    const { currentPointer, releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const previous = join(dirname(currentPointer), fixture.previousCommit);
    const database = fixture.dbPaths[0];
    const main = statSync(database).size;
    const walBytes = 4096;
    writeFileSync(`${database}-wal`, Buffer.alloc(walBytes));
    const reserve = 1_048_576;
    const host = 2_048_000;
    const invoke = (mode: "host" | "final", available: number, hostBytes = host) =>
      spawnSync("bash", ["-c", 'set -Eeuo pipefail; source "$1"; shift; managed_rollout_capacity "$@"',
        "bash", helperPath, mode, currentPointer, previous, releaseDir, "rollout-test",
        fixture.backupDir, fixture.logDir, database, "copy"],
        { encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_ROLLOUT_TEST_ROOT: fixture.root,
          AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: String(available), AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES: String(hostBytes),
          AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: String(reserve) } });
    const online = invoke("host", host + reserve);
    expect(online.status, online.stdout + online.stderr).toBe(0);
    expect(online.stdout).toContain(`required=${host + reserve}`);
    expect(online.stdout).not.toContain("database_backup");
    expect(invoke("host", host + reserve - 1).status).not.toBe(0);
    // Final check follows host preparation, so its updated host requirement
    // is now zero. One reserve, actual checkpoint/growth/backup/restore budget.
    const finalRequired = reserve + walBytes + 3 * (main + walBytes) + evidenceBytes + 2 * 1_048_576;
    const final = invoke("final", finalRequired, 0);
    expect(final.status, final.stdout + final.stderr).toBe(0);
    expect(final.stdout).toContain(`required=${finalRequired}`);
    expect(final.stdout).toContain(`migration_growth=${main + walBytes}`);
    expect(final.stdout).not.toContain("host_component=");
    expect(invoke("final", finalRequired - 1, 0).status).not.toBe(0);
    expect(readdirSync(fixture.logDir)).toEqual([]);
    expect(readdirSync(fixture.backupDir)).toEqual([]);
    expect(statSync(database).size).toBe(main);
    expect(statSync(`${database}-wal`).size).toBe(walBytes);
    expect(actions(fixture)).toBe("");
  });


  it("reserves actual target and previous phased component requirements before preparation and refuses a legacy rollback floor", () => {
    const fixture = useMinimalInventory(createFixture());
    const { currentPointer, releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const previous = join(dirname(currentPointer), fixture.previousCommit);
    const hostRoot = join(fixture.root, "host-components");
    const home = join(fixture.root, "runtime-home");
    mkdirSync(hostRoot); mkdirSync(home);
    const configure = (root: string, bytes: number, phased: boolean) => {
      const script = join(root, "scripts", "fixture-cursor.sh");
      const packagePath = join(root, "package.json");
      chmodSync(root, 0o755); chmodSync(dirname(script), 0o755); chmodSync(packagePath, 0o644);
      // The deployer's readback PATH has no Node on it, so the configured binary is handed over.
      writeFileSync(script, `#!/usr/bin/env bash\n[[ "$1" == --print-required-bytes ]] || exit 2\n[[ "\${NODE_BIN:-}" == "${process.execPath}" ]] || exit 3\nprintf '%s\\n' ${bytes}\n`, { mode: 0o555 });
      writeFileSync(packagePath, JSON.stringify({ agentBridge: { hostComponents: [{ id: "cursor-acp", installer: "scripts/fixture-cursor.sh", ...(phased ? { phase_protocol: 1 } : {}) }] } }));
      chmodSync(packagePath, 0o444); chmodSync(dirname(script), 0o555); chmodSync(root, 0o555);
    };
    configure(previous, 10_000, true); configure(releaseDir, 20_000, true);
    const reserve = 1_048_576;
    const invoke = (available: number, nodeBin = "") => spawnSync("bash", ["-c", 'set -Eeuo pipefail; source "$1"; shift; managed_rollout_capacity "$@"',
      "bash", helperPath, "host", currentPointer, previous, releaseDir, "rollout-test", fixture.backupDir, fixture.logDir, fixture.dbPaths[0], "copy"],
      { encoding: "utf8", env: { ...process.env, AGENT_BRIDGE_ROLLOUT_TEST_ROOT: fixture.root,
        AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: String(available), AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: String(reserve),
        AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_ROOT: hostRoot, AGENT_BRIDGE_ROLLOUT_RUNTIME_HOME: home, NODE_BIN: nodeBin } });
    const result = invoke(reserve + 30_000);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("host_component_target_cursor-acp=20000,host_component_previous_cursor-acp=10000");
    expect(result.stdout).toContain(home);
    expect(actions(fixture)).toMatch(/runuser:.*--print-required-bytes/);
    expect(invoke(reserve + 29_999).status).not.toBe(0);
    // An isolated guest has no rollout config; its installers keep their own lookup.
    const config = join(fixture.root, "etc/agent-bridge/rollout.conf");
    renameSync(config, `${config}.absent`);
    const guest = invoke(reserve + 30_000, process.execPath);
    renameSync(`${config}.absent`, config);
    expect(guest.status, guest.stdout + guest.stderr).toBe(0);
    const before = actions(fixture);
    chmodSync(join(previous, "scripts", "fixture-cursor.sh"), 0o644);
    configure(previous, 10_000, false);
    const refused = invoke(reserve + 30_000);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("compatibility floor requires phased previous host components");
    expect(actions(fixture)).toBe(before);
    expect(readdirSync(fixture.logDir)).toEqual([]);
    expect(readdirSync(fixture.backupDir)).toEqual([]);
  });

  it("rescues a disk refusal once through fenced offline compaction before the backup", () => {
    const fixture = useMinimalInventory(createFixture());
    const db = new Database(fixture.dbPaths[0]);
    db.exec("CREATE TABLE transient_bloat (value BLOB)");
    db.exec("INSERT INTO transient_bloat VALUES (zeroblob(75 * 1024 * 1024))");
    db.exec("DROP TABLE transient_bloat");
    db.close();
    const before = statSync(fixture.dbPaths[0]).size;
    expect(before).toBeGreaterThan(64 * 1024 * 1024);

    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: "115000000",
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: "1048576",
    });
    const output = result.stdout + "\n" + result.stderr;
    expect(result.status, output).toBe(0);
    expect(output).toContain("disk compaction admitted database_count=1");
    expect(output).toContain("compacting eligible SQLite databases offline before final disk admission");
    const log = actions(fixture);
    expect(log).toContain(" compact ");
    expect(log.indexOf("systemctl:stop")).toBeLessThan(log.indexOf(" compact "));
    expect(log.indexOf(" compact ")).toBeLessThan(log.indexOf("root: backup "));
    expect(statSync(fixture.dbPaths[0]).size).toBeLessThan(before);
  }, 30_000);


  it("recovers the previous healthy runtime when offline VACUUM fails before backup", () => {
    const fixture = useMinimalInventory(createFixture());
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const db = new Database(fixture.dbPaths[0]);
    db.exec("CREATE TABLE transient_bloat (value BLOB)");
    db.exec("INSERT INTO transient_bloat VALUES (zeroblob(75 * 1024 * 1024))");
    db.exec("DROP TABLE transient_bloat");
    db.close();
    const previous = readFileSync(fixture.stateFile, "utf8");

    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: "115000000",
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: "1048576",
      FAKE_FAIL_PHASE: "compact",
      // The shared harness defaults to corrupting the DB on phase failures.
      // This canary exercises an interrupted VACUUM with intact DB records.
      FAKE_CORRUPT_DB: "",
    });
    const output = result.stdout + "\n" + result.stderr;
    expect(result.status).not.toBe(0);
    expect(output).toContain("STATE: PRE_BACKUP_RECOVERED");
    expect(readFileSync(fixture.stateFile, "utf8")).toBe(previous);
    expect(readdirSync(fixture.backupDir)).toEqual([]);
    expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(false);
    expect(actions(fixture)).toContain(" compact ");
    expect(actions(fixture)).toContain("systemctl:start");
  }, 30_000);

  it("refuses without stopping services if SQLite has too few reclaimable pages", () => {
    const fixture = useMinimalInventory(createFixture());
    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: "1",
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: "1048576",
    });
    expect(result.status).not.toBe(0);
    expect(actions(fixture)).not.toContain("systemctl:stop");
    expect(actions(fixture)).not.toContain(" compact ");
  });

  it("defers an eligible compaction while an ACP idle admission is busy", () => {
    const fixture = useMinimalInventory(createFixture());
    const db = new Database(fixture.dbPaths[0]);
    db.exec("CREATE TABLE transient_bloat (value BLOB)");
    db.exec("INSERT INTO transient_bloat VALUES (zeroblob(75 * 1024 * 1024))");
    db.exec("DROP TABLE transient_bloat");
    db.close();
    const before = statSync(fixture.dbPaths[0]).size;
    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: "115000000",
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: "1048576",
      FAKE_IDLE_UPGRADE_STATE: "deferred_busy",
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain("provider_sessions_active");
    expect(actions(fixture)).not.toContain("systemctl:stop");
    expect(actions(fixture)).not.toContain(" compact ");
    expect(statSync(fixture.dbPaths[0]).size).toBe(before);
  });

  it("refuses before service stop when the transaction does not fit", () => {
    const fixture = useMinimalInventory(createFixture());
    const activeBefore = readFileSync(fixture.stateFile, "utf8");
    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: "1",
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: "1048576",
    });

    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).toBe(75);
    expect(output).toContain("rollout-agent-bridge: disk_headroom_insufficient");
    expect(output).toMatch(/disk admission device=.* available=1 required=/);
    expect(output).not.toMatch(/stopping all services/);
    expect(actions(fixture)).not.toContain("systemctl:stop");
    expect(readFileSync(fixture.stateFile, "utf8")).toBe(activeBefore);
    expect(readdirSync(fixture.backupDir)).toEqual([]);
    expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(false);
  });

  it("reserves post-checkpoint backup and restore copies when a WAL is present", () => {
    const fixture = useMinimalInventory(createFixture());
    const walBytes = 2_000_000;
    writeFileSync(`${fixture.dbPaths[0]}-wal`, "w".repeat(walBytes));
    const mainBytes = statSync(fixture.dbPaths[0]).size;
    const reserve = 1_048_576;
    const previousBudget = mainBytes * 2 + walBytes + evidenceBytes + reserve;
    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: String(previousBudget),
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: String(reserve),
    });
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, output).not.toBe(0);
    expect(output).toMatch(new RegExp(`database_backup=${mainBytes + walBytes}`));
    expect(output).toMatch(new RegExp(`restore_scratch=${mainBytes + walBytes}`));
    expect(output).toMatch(new RegExp(`migration_growth=${mainBytes + walBytes}`));
    expect(output).toMatch(new RegExp(`checkpoint_slack=${walBytes}`));
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it("rejects activation headroom that does not also reserve rollback space", () => {
    const fixture = useMinimalInventory(createFixture());
    const numbers = budget(fixture);
    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: String(numbers.activationOnly + numbers.database),
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: String(numbers.reserve),
    });

    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toMatch(new RegExp(`restore_scratch=${numbers.database}`));
    expect(actions(fixture)).not.toContain("systemctl:stop");
    expect(readFileSync(fixture.stateFile, "utf8")).toContain("agent-bridge");
  });

  it("includes host-component bytes before containment and keeps the component check", () => {
    const fixture = useMinimalInventory(createFixture());
    const numbers = budget(fixture, { host: 4096 });
    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: String(numbers.required - numbers.host),
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: String(numbers.reserve),
      AGENT_BRIDGE_ROLLOUT_HOST_COMPONENT_BYTES: String(numbers.host),
    });
    const rollout = readFileSync(new URL("../scripts/rollout-agent-bridge.sh", import.meta.url), "utf8");
    const agy = readFileSync(new URL("../scripts/install-agy-acp.sh", import.meta.url), "utf8");

    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toMatch(/host_component=4096/);
    expect(actions(fixture)).not.toContain("systemctl:stop");
    expect(rollout).toContain("--print-required-bytes");
    expect(agy).toContain("insufficient disk space to stage Agy CLI component");
  });

  it("refuses on the database device even when the evidence device has space", () => {
    const fixture = useMinimalInventory(createFixture());
    const probe = join(fixture.root, "available-by-path");
    writeFileSync(probe, `#!/bin/bash
case "$1" in
  ${fixture.logDir}*) printf '999999999999\\n' ;;
  *) printf '1\\n' ;;
esac
`);
    execFileSync("chmod", ["755", probe]);
    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES_COMMAND: probe,
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: "1048576",
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/path=.*databases.*available=1/);
    expect(actions(fixture)).not.toContain("systemctl:stop");
  });

  it("prunes only proven old terminal artifacts and then remeasures free space", () => {
    const fixture = useMinimalInventory(createFixture());
    const kept = [
      writeTerminal(fixture.logDir, fixture.backupDir, "20260103T000000Z"),
      writeTerminal(fixture.logDir, fixture.backupDir, "20260104T000000Z"),
    ];
    const removed = writeTerminal(fixture.logDir, fixture.backupDir, "20260101T000000Z");
    const ambiguous = `20200101T000000Z-${"b".repeat(40)}`;
    mkdirSync(join(fixture.logDir, ambiguous));
    mkdirSync(join(fixture.backupDir, ambiguous));
    writeFileSync(join(fixture.backupDir, ambiguous, "database"), "unqualified backup\n");
    writeFileSync(join(fixture.backupDir, "orphan.sqlite"), "not a rollout set\n");
    const sentinelName = writeTerminal(fixture.logDir, fixture.backupDir, "20260102T000000Z", "CONTAINED");
    const probe = join(fixture.root, "available-bytes");
    writeFileSync(probe, `#!/bin/bash
if [ -d ${JSON.stringify(join(fixture.logDir, removed))} ]; then
  printf '1\\n'
else
  printf '999999999999\\n'
fi
`);
    execFileSync("chmod", ["755", probe]);

    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES_COMMAND: probe,
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: "1048576",
      AGENT_BRIDGE_ROLLOUT_RETENTION_COUNT: "2",
    });

    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status, output).toBe(0);
    expect(output).toMatch(/rollout retention pruned=1/);
    expect(output.indexOf("rollout retention")).toBeLessThan(output.indexOf("disk admission"));
    expect(output.indexOf("disk admission")).toBeLessThan(output.indexOf("stopping all services"));
    expect(existsSync(join(fixture.logDir, removed))).toBe(false);
    expect(existsSync(join(fixture.backupDir, removed))).toBe(false);
    // The accepted current rollout becomes the newest proven restore point.
    expect(existsSync(join(fixture.logDir, kept[0]))).toBe(false);
    expect(existsSync(join(fixture.backupDir, kept[0]))).toBe(false);
    expect(existsSync(join(fixture.logDir, kept[1]))).toBe(true);
    expect(existsSync(join(fixture.backupDir, kept[1]))).toBe(true);
    expect(existsSync(join(fixture.logDir, ambiguous))).toBe(true);
    expect(existsSync(join(fixture.backupDir, ambiguous))).toBe(true);
    expect(output).toContain("protected_backup=" + ambiguous + " reason=terminal_evidence_missing_or_invalid");
    expect(existsSync(join(fixture.logDir, sentinelName))).toBe(true);
    expect(readFileSync(join(fixture.backupDir, "orphan.sqlite"), "utf8")).toBe("not a rollout set\n");
    expect(actions(fixture)).toContain("systemctl:stop");
  });

  it("keeps only the newest proven terminal cohort by default before disk admission", () => {
    const fixture = useMinimalInventory(createFixture());
    const oldest = writeTerminal(fixture.logDir, fixture.backupDir, "20260101T000000Z");
    const middle = writeTerminal(fixture.logDir, fixture.backupDir, "20260102T000000Z");
    const newest = writeTerminal(fixture.logDir, fixture.backupDir, "20260103T000000Z");
    const probe = join(fixture.root, "available-bytes");
    writeFileSync(probe, `#!/bin/bash
if [ -d ${JSON.stringify(join(fixture.logDir, oldest))} ] || [ -d ${JSON.stringify(join(fixture.logDir, middle))} ]; then
  printf '1\\n'
else
  printf '999999999999\\n'
fi
`);
    execFileSync("chmod", ["755", probe]);

    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES_COMMAND: probe,
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: "1048576",
    });

    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status, output).toBe(0);
    expect(output).toMatch(/rollout retention pruned=2 retained_terminal=1 reclaimed_backup_bytes=[1-9][0-9]*/);
    expect(existsSync(join(fixture.logDir, oldest))).toBe(false);
    expect(existsSync(join(fixture.backupDir, oldest))).toBe(false);
    expect(existsSync(join(fixture.logDir, middle))).toBe(false);
    expect(existsSync(join(fixture.backupDir, middle))).toBe(false);
    expect(existsSync(join(fixture.logDir, newest))).toBe(false);
    expect(existsSync(join(fixture.backupDir, newest))).toBe(false);
    expect(readdirSync(fixture.backupDir)).toHaveLength(1);
    expect(actions(fixture)).toContain("systemctl:stop");
  });

  it("never prunes the accepted current backup when the host clock is behind old cohort timestamps", () => {
    const fixture = useMinimalInventory(createFixture());
    const prior = writeTerminal(fixture.logDir, fixture.backupDir, "20270101T000000Z");
    const backdated = `20200101T000000Z-${fixture.expectedCommit}`;
    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: "999999999999",
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: "1048576",
      AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP: "20200101T000000Z",
    });
    const output = result.stdout + "\\n" + result.stderr;
    expect(result.status, output).toBe(0);
    expect(existsSync(join(fixture.logDir, backdated))).toBe(true);
    expect(existsSync(join(fixture.backupDir, backdated))).toBe(true);
    expect(existsSync(join(fixture.logDir, prior))).toBe(true);
    expect(output).toContain("reason=current_accepted_attempt");
  });

  it("retries a refused rollout once without leaving a backup or sentinel behind", () => {
    const fixture = useMinimalInventory(createFixture());
    const refused = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: "1",
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: "1048576",
      AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP: "20260923T000000Z",
    });
    expect(refused.status).not.toBe(0);
    expect(readdirSync(fixture.backupDir)).toEqual([]);
    expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(false);

    const retried = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: "999999999999",
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: "1048576",
      AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP: "20260923T000001Z",
    });
    expect(retried.status, `${retried.stdout}\n${retried.stderr}`).toBe(0);
    expect(readdirSync(fixture.backupDir)).toEqual([`20260923T000001Z-${fixture.expectedCommit}`]);
    expect(existsSync(join(fixture.logDir, `20260923T000000Z-${fixture.expectedCommit}`))).toBe(true);
  }, 20_000);

  it("prunes older refused-attempt evidence without consuming completed cohort retention", () => {
    const fixture = useMinimalInventory(createFixture());
    const completed = writeTerminal(fixture.logDir, fixture.backupDir, "20260101T000000Z");
    const refusedWithBackup = writeTerminal(fixture.logDir, fixture.backupDir, "20260201T000000Z", "PRECONDITION_FAILED");
    const refusedNames = ["20260923T000000Z", "20260923T000001Z", "20260923T000002Z"].map((stamp) => {
      const refused = runRollout(fixture, undefined, undefined, {
        AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: "1",
        AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: "1048576",
        AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP: stamp,
      });
      expect(refused.status).not.toBe(0);
      return `${stamp}-${fixture.expectedCommit}`;
    });

    expect(existsSync(join(fixture.logDir, refusedNames[0]))).toBe(false);
    expect(existsSync(join(fixture.logDir, refusedNames[1]))).toBe(true);
    expect(existsSync(join(fixture.logDir, refusedNames[2]))).toBe(true);
    expect(readFileSync(join(fixture.logDir, refusedNames[2], "phase-ledger.log"), "utf8"))
      .toMatch(/phase=PRECONDITION_FAILED timestamp=\S+\n$/);
    expect(existsSync(join(fixture.logDir, completed))).toBe(true);
    expect(existsSync(join(fixture.backupDir, completed))).toBe(true);
    expect(existsSync(join(fixture.logDir, refusedWithBackup))).toBe(true);
    expect(existsSync(join(fixture.backupDir, refusedWithBackup))).toBe(true);
    expect(actions(fixture)).not.toContain("systemctl:stop");
  }, 60_000);

  it("preserves verified terminal evidence when the matching backup path is unsafe", () => {
    const fixture = useMinimalInventory(createFixture());
    const protectedName = writeTerminal(fixture.logDir, fixture.backupDir, "20260101T000000Z");
    writeTerminal(fixture.logDir, fixture.backupDir, "20260102T000000Z");
    rmSync(join(fixture.backupDir, protectedName), { recursive: true, force: true });
    symlinkSync(fixture.dbPaths[0], join(fixture.backupDir, protectedName));
    const result = runRollout(fixture, undefined, undefined, {
      AGENT_BRIDGE_ROLLOUT_AVAILABLE_BYTES: "999999999999",
      AGENT_BRIDGE_ROLLOUT_SAFETY_RESERVE_BYTES: "1048576",
    });
    const output = result.stdout + "\n" + result.stderr;
    expect(result.status, output).toBe(0);
    expect(output).toContain("protected_backup=" + protectedName + " reason=unsafe_backup_path");
    expect(existsSync(join(fixture.logDir, protectedName))).toBe(true);
    expect(readFileSync(fixture.dbPaths[0], "utf8")).toBeDefined();
  });

});
