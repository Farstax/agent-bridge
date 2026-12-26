import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  actions,
  cleanupRoots,
  createFixture,
  prepareImmutableRelease,
  rewriteConfig,
  runRollout,
  sha256,
  units,
  retireHealthInventory,
  installCanonicalHealthUnit,
  stageSuccessorRelease,
} from "./support/rolloutFixture";

afterEach(cleanupRoots);

describe("guarded rollout helper", { timeout: 30_000 }, () => {
  it("retires the legacy health service/database and migrates its generic capabilities after target acceptance", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line));
    const healthDefaults = join(fixture.envDir, "agent-bridge-health");
    writeFileSync(healthDefaults, [
      `HEALTH_DB_PATH=${fixture.dbPaths[2]}`,
      "HEALTH_CONTENT_CRAWLER_ENABLED=1",
      "HEALTH_CONTENT_CRAWLER_SCRIPT=/srv/content-crawler/health_check.py",
      "BRIDGE_RUN_INGRESS_SOCKET=/run/agent-bridge/run-ingress.sock",
      "BRIDGE_RUN_INGRESS_TOKEN=fixture-secret",
      "",
    ].join("\n"), { mode: 0o600 });

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(existsSync(fixture.dbPaths[2])).toBe(false);
    expect(existsSync(healthDefaults)).toBe(false);
    // The obsolete role must still exist when its exact fence token is released.
    const retirementEvents = actions(fixture);
    expect(retirementEvents.indexOf("scripts/idle-maintenance.ts release")).toBeGreaterThan(-1);
    expect(retirementEvents.indexOf("systemctl:disable agent-bridge-health.service"))
      .toBeGreaterThan(retirementEvents.indexOf("scripts/idle-maintenance.ts release"));
    expect(readFileSync(fixture.stateFile, "utf8")).not.toContain("agent-bridge-health.service");
    const config = readFileSync(fixture.configFile, "utf8");
    expect(config).not.toContain("unit=agent-bridge-health.service");
    expect(config).not.toContain(`database=${fixture.dbPaths[2]}`);
    const interactive = readFileSync(join(fixture.envDir, "agent-bridge-interactive"), "utf8");
    expect(interactive).toContain("BRIDGE_RUN_INGRESS_SOCKET=/run/agent-bridge/run-ingress.sock");
    expect(interactive).toContain("BRIDGE_RUN_INGRESS_TOKEN=fixture-secret");
    const sensorPath = join(fixture.root, "etc", "agent-bridge", "sensors.json");
    expect(interactive).toContain(`AGENT_BRIDGE_SENSOR_CONFIG=${sensorPath}`);
    const sensors = JSON.parse(readFileSync(sensorPath, "utf8"));
    const sensorStat = statSync(sensorPath);
    expect(sensorStat.mode & 0o777).toBe(0o644);
    expect(statSync(dirname(sensorPath)).mode & 0o777).toBe(0o750);
    expect(sensors.external).toEqual([expect.objectContaining({
      id: "content-crawler",
      label: "Content Crawler health",
      command: expect.stringContaining("/content-crawler/venv/bin/python3"),
      args: ["/srv/content-crawler/health_check.py"],
    })]);
  }, 15_000);

  it("converges stale health inventory when the retired unit and database are already absent", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    const staleHealthDb = join(fixture.root, "runtime", "agent-bridge", "health", "health.sqlite");
    rewriteConfig(fixture, (lines) => lines
      .map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line)
      .map((line) => line === `database=${fixture.dbPaths[2]}` ? `database=${staleHealthDb}` : line));
    rmSync(fixture.dbPaths[2], { force: true });
    rmSync(join(fixture.envDir, "agent-bridge-health"), { force: true });
    writeFileSync(fixture.stateFile, `${units.filter((unit) => unit !== "agent-bridge-health.service").join("\n")}\n`);

    const result = runRollout(fixture, undefined, undefined, { FAKE_ABSENT_HEALTH: "1" });
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, output).toBe(0);
    expect(output).toMatch(/retired health unit is already absent/i);
    expect(output).toMatch(/persisted converged rollout inventory/i);
    expect(actions(fixture)).not.toMatch(/systemctl:reset-failed .*agent-bridge-health\.service/);
    const config = readFileSync(fixture.configFile, "utf8");
    expect(config).not.toContain("unit=agent-bridge-health.service");
    expect(config).not.toContain(`database=${staleHealthDb}`);
  }, 15_000);

  it("backs up and retires a surviving health database when the retired unit is already absent", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    const staleHealthDb = join(fixture.root, "runtime", "agent-bridge", "health", "health.sqlite");
    mkdirSync(dirname(staleHealthDb), { recursive: true });
    renameSync(fixture.dbPaths[2], staleHealthDb);
    rewriteConfig(fixture, (lines) => lines
      .map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line)
      .map((line) => line === `database=${fixture.dbPaths[2]}` ? `database=${staleHealthDb}` : line));
    const healthDefaults = join(fixture.envDir, "agent-bridge-health");
    writeFileSync(healthDefaults, [
      `HEALTH_DB_PATH=${staleHealthDb}`,
      "HEALTH_CONTENT_CRAWLER_ENABLED=1",
      "HEALTH_CONTENT_CRAWLER_SCRIPT=/srv/content-crawler/health_check.py",
      "BRIDGE_RUN_INGRESS_SOCKET=/run/agent-bridge/run-ingress.sock",
      "BRIDGE_RUN_INGRESS_TOKEN=fixture-secret",
      "",
    ].join("\n"), { mode: 0o600 });
    writeFileSync(fixture.stateFile, `${units.filter((unit) => unit !== "agent-bridge-health.service").join("\n")}\n`);

    const result = runRollout(fixture, undefined, undefined, { FAKE_ABSENT_HEALTH: "1" });
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, output).toBe(0);
    expect(output).toMatch(/retired health database remains; backing it up before retirement/i);
    expect(actions(fixture)).toContain(`root: backup --preserve=all --no-dereference -- ${staleHealthDb}`);
    expect(existsSync(staleHealthDb)).toBe(false);
    expect(existsSync(healthDefaults)).toBe(false);
    const config = readFileSync(fixture.configFile, "utf8");
    expect(config).not.toContain("unit=agent-bridge-health.service");
    expect(config).not.toContain(`database=${staleHealthDb}`);
    const interactive = readFileSync(join(fixture.envDir, "agent-bridge-interactive"), "utf8");
    expect(interactive).toContain("BRIDGE_RUN_INGRESS_SOCKET=/run/agent-bridge/run-ingress.sock");
    expect(interactive).toContain("BRIDGE_RUN_INGRESS_TOKEN=fixture-secret");
    expect(existsSync(join(fixture.root, "etc", "agent-bridge", "sensors.json"))).toBe(true);
  }, 20_000);

  it("backs up and retires a surviving legacy health database when the configured target is already absent", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    const staleHealthTarget = join(fixture.root, "runtime", "agent-bridge", "health", "health.sqlite");
    const legacyHealthDb = join(fixture.root, "legacy-health", "health.sqlite");
    mkdirSync(dirname(legacyHealthDb), { recursive: true });
    renameSync(fixture.dbPaths[2], legacyHealthDb);
    rewriteConfig(fixture, (lines) => [
      ...lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line)
        .map((line) => line === `database=${fixture.dbPaths[2]}` ? `database=${staleHealthTarget}` : line),
      `legacy_database=${legacyHealthDb}`,
    ]);
    rmSync(join(fixture.envDir, "agent-bridge-health"), { force: true });
    writeFileSync(fixture.stateFile, `${units.filter((unit) => unit !== "agent-bridge-health.service").join("\n")}\n`);

    const result = runRollout(fixture, undefined, undefined, { FAKE_ABSENT_HEALTH: "1" });
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status, output).toBe(0);
    expect(output).toContain(`retired health database remains; backing it up before retirement path=${legacyHealthDb}`);
    expect(actions(fixture)).toContain(`root: backup --preserve=all --no-dereference -- ${legacyHealthDb}`);
    expect(existsSync(legacyHealthDb)).toBe(false);
    const config = readFileSync(fixture.configFile, "utf8");
    expect(config).not.toContain(`database=${staleHealthTarget}`);
    expect(config).not.toContain(`legacy_database=${legacyHealthDb}`);
    expect(config).not.toContain("unit=agent-bridge-health.service");
  }, 20_000);

  it("runs a true second release rollout without re-entering health retirement", () => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line));

    const first = runRollout(fixture, undefined, undefined, { AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP: "20260919T000000Z" });
    expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0);
    const disablesAfterFirst = actions(fixture).match(/systemctl:disable agent-bridge-health\.service/g)?.length ?? 0;
    expect(disablesAfterFirst).toBe(1);

    execFileSync("git", ["-C", fixture.project, "config", "user.email", "rollout-test@example.invalid"]);
    execFileSync("git", ["-C", fixture.project, "config", "user.name", "Rollout Test"]);
    execFileSync("git", ["-C", fixture.project, "commit", "--allow-empty", "-m", "second sensor release"], { stdio: "ignore" });
    const secondCommit = execFileSync("git", ["-C", fixture.project, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const releaseRoot = dirname(currentPointer);
    const firstRelease = join(releaseRoot, fixture.expectedCommit);
    const secondRelease = join(releaseRoot, secondCommit);
    execFileSync("cp", ["-a", firstRelease, secondRelease]);
    execFileSync("chmod", ["-R", "u+w", secondRelease]);
    const manifestPath = join(secondRelease, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.commit = secondCommit;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    execFileSync("chmod", ["-R", "a-w", secondRelease]);
    writeFileSync(join(releaseRoot, `.${secondCommit}.staging-provenance.json`), JSON.stringify({
      schema_version: 1,
      commit: secondCommit,
      archive_sha256: "b".repeat(64),
      release_stage_sha256: sha256(join(fixture.root, "bin", "release-stage")),
    }) + "\n", { mode: 0o444 });
    fixture.expectedCommit = secondCommit;

    const second = runRollout(fixture, undefined, undefined, { AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP: "20260919T000001Z" });
    expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(0);
    expect(actions(fixture).match(/systemctl:disable agent-bridge-health\.service/g)?.length ?? 0).toBe(1);
    expect(readlinkSync(currentPointer)).toBe(secondCommit);
    expect(readFileSync(fixture.configFile, "utf8")).not.toContain("agent-bridge-health.service");
  }, 60_000);

  it("fails deployment if the retired health service cannot be disabled", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line));

    const result = runRollout(fixture, undefined, undefined, { FAKE_FAIL_HEALTH_DISABLE: "1" });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/failed to disable retired health service/i);
    expect(existsSync(fixture.dbPaths[2])).toBe(true);
    expect(existsSync(join(fixture.envDir, "agent-bridge-health"))).toBe(true);
    expect(actions(fixture)).toContain("systemctl:disable agent-bridge-health.service");
  }, 15_000);

  it("keeps the newly accepted release running when post-acceptance health unit retirement fails (#1008)", () => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line));

    const result = runRollout(fixture, undefined, undefined, { FAKE_FAIL_HEALTH_RESET_FAILED: "1" });
    const output = `${result.stdout}\n${result.stderr}`;

    // The release itself (activation, service start, acceptance validation)
    // already succeeded before the orphaned health-unit cleanup failed —
    // that trailing, unrelated failure must not tear down an already-healthy,
    // already-accepted release.
    expect(output).toMatch(/failed to clear retired health service failed state/i);
    expect(output).not.toMatch(/STOPPED_PRESERVED/);
    expect(output).not.toMatch(/containing services/i);
    expect(readlinkSync(currentPointer)).toBe(fixture.expectedCommit);
    expect(readFileSync(fixture.stateFile, "utf8").trim().split("\n").filter(Boolean).sort())
      .toEqual(units.filter((unit) => unit !== "agent-bridge-health.service").sort());
  }, 15_000);

  it("does not mislabel a post-completion ledger failure as health unit retirement failure (#1008 review)", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line));

    const result = runRollout(fixture, undefined, undefined, { FAKE_FAIL_COMPLETE_LEDGER: "1" });
    const output = `${result.stdout}\n${result.stderr}`;

    // Health unit retirement already succeeded by this point (`completed`
    // is only set after it returns) — a failure writing the completion
    // ledger afterward is a distinct problem and must not be reported as,
    // or treated with the leniency of, the health-retirement case.
    expect(result.status).not.toBe(0);
    expect(output).not.toMatch(/ACCEPTED_HEALTH_RETIREMENT_FAILED/);
    expect(output).not.toMatch(/retired health-unit cleanup failed/);
  }, 15_000);

  describe("orphaned legacy health unit", () => {
    it("retires a restarting canonical health unit that inventory no longer lists", () => {
      const fixture = createFixture();
      const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = installCanonicalHealthUnit(fixture);
      const healthDefaults = join(fixture.envDir, "agent-bridge-health");

      const first = runRollout(fixture, undefined, undefined, {
        FAKE_HEALTH_RESTART_LOOP: "1",
        AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP: "20261013T000000Z",
      });
      const output = `${first.stdout}\n${first.stderr}`;

      expect(first.status, output).toBe(0);
      expect(output).toMatch(/adopting orphaned canonical health unit/i);
      expect(existsSync(unitPath)).toBe(false);
      expect(existsSync(healthDefaults)).toBe(false);
      expect(existsSync(fixture.dbPaths[2])).toBe(false);
      expect(readFileSync(fixture.stateFile, "utf8")).not.toContain("agent-bridge-health.service");
      const config = readFileSync(fixture.configFile, "utf8");
      expect(config).not.toContain("unit=agent-bridge-health.service");
      expect(config).not.toContain(`database=${fixture.dbPaths[2]}`);
      expect(actions(fixture).match(/systemctl:disable agent-bridge-health\.service/g)?.length ?? 0).toBe(1);
      expect(actions(fixture)).toMatch(/systemctl:reset-failed .*agent-bridge-health\.service/);
      expect(execFileSync("grep", ["-R", "phase=HEALTH_STATE_RETIRED", fixture.logDir], { encoding: "utf8" })).toContain("HEALTH_STATE_RETIRED");

      stageSuccessorRelease(fixture, currentPointer);
      const second = runRollout(fixture, undefined, undefined, {
        FAKE_HEALTH_RESTART_LOOP: "1",
        AGENT_BRIDGE_ROLLOUT_TEST_TIMESTAMP: "20261013T000001Z",
      });
      expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(0);
      expect(actions(fixture).match(/systemctl:disable agent-bridge-health\.service/g)?.length ?? 0).toBe(1);
      expect(readlinkSync(currentPointer)).toBe(fixture.expectedCommit);
      expect(readFileSync(fixture.configFile, "utf8")).not.toContain("agent-bridge-health.service");
    }, 30_000);

    it("leaves an already-absent health unit and clean inventory as a no-op", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const healthDefaults = join(fixture.envDir, "agent-bridge-health");

      const result = runRollout(fixture, undefined, undefined, { FAKE_ABSENT_HEALTH: "1" });
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).toBe(0);
      expect(output).not.toMatch(/adopting orphaned canonical health unit/i);
      expect(actions(fixture)).not.toMatch(/systemctl:reset-failed .*agent-bridge-health\.service/);
      expect(actions(fixture)).not.toContain("systemctl:disable agent-bridge-health.service");
      expect(existsSync(join(fixture.root, "systemd", "agent-bridge-health.service"))).toBe(false);
      expect(existsSync(healthDefaults)).toBe(true);
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
    }, 15_000);

    it("fails closed on a noncanonical orphan fragment before stopping services", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = installCanonicalHealthUnit(fixture);

      const result = runRollout(fixture, undefined, undefined, { FAKE_FRAGMENT_MODE: "unexpected" });
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/orphaned health unit FragmentPath/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
      expect(existsSync(unitPath)).toBe(true);
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
    }, 15_000);

    it("fails closed on an orphan drop-in before stopping services", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = installCanonicalHealthUnit(fixture);

      const result = runRollout(fixture, undefined, undefined, { FAKE_DROPIN_MODE: "path" });
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/orphaned health unit has unexpected systemd drop-ins/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
      expect(existsSync(unitPath)).toBe(true);
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
    }, 15_000);

    it("fails closed when the orphan ExecStart is not the retired health service", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = installCanonicalHealthUnit(fixture, [
        "User=rollout-test",
        "ExecStart=/usr/bin/node src/unrelated-service.ts",
        "",
      ].join("\n"));

      const result = runRollout(fixture);
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/ExecStart is not the retired Agent Bridge health service/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
      expect(existsSync(unitPath)).toBe(true);
      expect(readFileSync(unitPath, "utf8")).toContain("src/unrelated-service.ts");
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
    }, 15_000);

    it("fails closed when the orphan unit owner does not match the runtime user", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = installCanonicalHealthUnit(fixture, [
        "User=not-the-runtime-user",
        "ExecStart=/usr/bin/node --import tsx src/index-health.ts",
        "",
      ].join("\n"));

      const result = runRollout(fixture);
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/owner does not match/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
      expect(existsSync(unitPath)).toBe(true);
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
    }, 15_000);

    it("fails closed when the orphan unit file is a symlink", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = join(fixture.root, "systemd", "agent-bridge-health.service");
      mkdirSync(dirname(unitPath), { recursive: true });
      const target = join(fixture.root, "unexpected-health.service");
      writeFileSync(target, [
        "User=rollout-test",
        "ExecStart=/usr/bin/node --import tsx src/index-health.ts",
        "",
      ].join("\n"));
      symlinkSync(target, unitPath);

      const result = runRollout(fixture);
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/not a regular Agent Bridge unit file/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
      expect(lstatSync(unitPath).isSymbolicLink()).toBe(true);
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
    }, 15_000);

    it("fails closed when the orphan health database is shared with an active unit", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      writeFileSync(join(fixture.envDir, "agent-bridge-health"), `HEALTH_DB_PATH=${fixture.dbPaths[0]}\n`, { mode: 0o600 });
      const unitPath = installCanonicalHealthUnit(fixture);

      const result = runRollout(fixture);
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/still selected by an active unit/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
      expect(existsSync(unitPath)).toBe(true);
      expect(existsSync(fixture.dbPaths[0])).toBe(true);
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
    }, 15_000);

    it("fails closed when the orphan health database is missing", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = installCanonicalHealthUnit(fixture);
      rmSync(fixture.dbPaths[2], { force: true });

      const result = runRollout(fixture);
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/missing database/i);
      expect(actions(fixture)).not.toContain("systemctl:stop");
      expect(existsSync(unitPath)).toBe(true);
    }, 15_000);

    it("restores the previous release without resurrecting an orphaned health unit when migration fails", () => {
      const fixture = createFixture();
      const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
      retireHealthInventory(fixture);
      const unitPath = installCanonicalHealthUnit(fixture);

      const result = runRollout(fixture, "migrate", undefined, { FAKE_HEALTH_RESTART_LOOP: "1" });
      const output = `${result.stdout}\n${result.stderr}`;
      const starts = actions(fixture).split("\n").filter((line) => line.startsWith("systemctl:start "));

      expect(result.status, output).not.toBe(0);
      expect(output).toMatch(/FAILED_RESTORED/);
      expect(readlinkSync(currentPointer)).toBe(fixture.previousCommit);
      expect(existsSync(unitPath)).toBe(true);
      expect(readFileSync(unitPath, "utf8")).toContain("src/index-health.ts");
      expect(existsSync(fixture.dbPaths[2])).toBe(true);
      expect(readFileSync(fixture.stateFile, "utf8")).not.toContain("agent-bridge-health.service");
      expect(starts.some((line) => line.includes("agent-bridge-health.service"))).toBe(false);
      expect(actions(fixture)).not.toContain("systemctl:disable agent-bridge-health.service");
    }, 20_000);
  });

  it("accepts the retired health table through preflight, stopped inspection, and previous-release recovery", () => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line));
    const healthDb = new Database(fixture.dbPaths[2]);
    healthDb.exec("CREATE TABLE health_plugin_reports(id INTEGER PRIMARY KEY, payload TEXT)");
    healthDb.close();

    const result = runRollout(fixture, "backup");
    const output = `${result.stdout}\n${result.stderr}`;
    const actionLog = actions(fixture);
    const inspectCalls = actionLog.split("\n").filter((line) => line.startsWith("runuser:") && line.includes(" inspect "));
    const checkpointCalls = actionLog.split("\n").filter((line) => line.startsWith("runuser:") && line.includes(" checkpoint "));

    expect(result.status).not.toBe(0);
    expect(output).toMatch(/STATE: PRE_BACKUP_RECOVERED/);
    expect(output).toMatch(/previous release services running and recovery health verified/);
    expect(readlinkSync(currentPointer)).toBe(fixture.previousCommit);
    expect(readFileSync(fixture.stateFile, "utf8").trim().split("\n")).toEqual(units);
    expect(inspectCalls).toHaveLength(4);
    expect(inspectCalls.every((line) => line.includes("--allow-retired-health"))).toBe(true);
    expect(checkpointCalls).toHaveLength(1);
    expect(checkpointCalls.every((line) => line.includes("--allow-retired-health"))).toBe(true);
    expect(actionLog).toContain("--converge-active-host-components");
    expect(actionLog).toContain(`--expected-commit ${fixture.previousCommit} --prepare-host-components`);
  }, 15_000);

  it("restores legacy health state when retirement fails before target acceptance", () => {
    const fixture = createFixture();
    const { currentPointer } = prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => lines.map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line));
    const healthDefaults = join(fixture.envDir, "agent-bridge-health");
    const originalDefaults = [
      `HEALTH_DB_PATH=${fixture.dbPaths[2]}`,
      "HEALTH_CONTENT_CRAWLER_ENABLED=1",
      "HEALTH_CONTENT_CRAWLER_SCRIPT=/srv/content-crawler/health_check.py",
      "BRIDGE_RUN_INGRESS_SOCKET=/run/agent-bridge/run-ingress.sock",
      "BRIDGE_RUN_INGRESS_TOKEN=fixture-secret",
      "",
    ].join("\n");
    writeFileSync(healthDefaults, originalDefaults, { mode: 0o600 });
    const beforeDb = sha256(fixture.dbPaths[2]);
    const beforeConfig = readFileSync(fixture.configFile, "utf8");

    const result = runRollout(fixture, "migrate");

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/FAILED_RESTORED/);
    expect(readlinkSync(currentPointer)).toBe(fixture.previousCommit);
    expect(sha256(fixture.dbPaths[2])).toBe(beforeDb);
    expect(readFileSync(healthDefaults, "utf8")).toBe(originalDefaults);
    expect(readFileSync(fixture.configFile, "utf8")).toBe(beforeConfig);
    expect(readFileSync(fixture.stateFile, "utf8").trim().split("\n")).toEqual(units);
  }, 15_000);

  it("retires a legacy health database in place instead of relocating it into the removed target", () => {
    const fixture = createFixture();
    prepareImmutableRelease(fixture, fixture.previousCommit);
    const runtimeUser = process.env.USER ?? "root";
    rewriteConfig(fixture, (lines) => {
      const target = join(dirname(fixture.dbPaths[2]), "retired-health-target.sqlite");
      return [
        ...lines.map((line) => line === `database=${fixture.dbPaths[2]}` ? `database=${target}` : line)
          .map((line) => line.startsWith("runtime_user=") ? `runtime_user=${runtimeUser}` : line),
        `legacy_database=${fixture.dbPaths[2]}`,
      ];
    });
    const target = join(dirname(fixture.dbPaths[2]), "retired-health-target.sqlite");
    const healthDefaults = join(fixture.envDir, "agent-bridge-health");
    writeFileSync(healthDefaults, `HEALTH_DB_PATH=${target}\n`, { mode: 0o600 });

    const result = runRollout(fixture);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(existsSync(fixture.dbPaths[2])).toBe(false);
    expect(existsSync(target)).toBe(false);
    const config = readFileSync(fixture.configFile, "utf8");
    expect(config).not.toContain("legacy_database=");
    expect(config).not.toContain(`database=${target}`);
  }, 15_000);
});
