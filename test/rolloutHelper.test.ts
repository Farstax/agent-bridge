import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseEnv } from "node:util";
import { nativeActorIds } from "../src/interactiveEnv.js";
import { nativeCollaborationRunSession } from "../src/workstreamCollaboration.js";
import { BridgeEngine } from "../src/engine.js";
import { SAFE_SURFACE_CAPABILITIES, type MessagingPlatform } from "../src/platform.js";
import { openDb } from "../src/db.js";
import {
  actions,
  cleanupRoots,
  createFixture,
  executable,
  type Fixture,
  helperPath,
  prepareImmutableRelease,
  rewriteConfig,
  runRollout,
  units,
} from "./support/rolloutFixture";

afterEach(cleanupRoots);

describe("guarded rollout helper", { timeout: 30_000 }, () => {
  it.each([[false, false], [true, false], ["configuration", false], ["interrupted-publication", false], [false, true], [true, true]] as const)("converges existing standalone native authority across release activation (rollback=%s mixed=%s)", async (rollback, legacyMixed) => {
    const fixture = createFixture();
    const nativeUnits = units.filter(unit => unit !== "agent-bridge-health.service");
    const actorFile = join(fixture.envDir, "agent-bridge-native-actors");
    const shared = join(fixture.envDir, "agent-bridge-shared");
    const release = join(fixture.envDir, "agent-bridge-release");
    const adapter = join(fixture.envDir, "agent-bridge-interactive");
    const worker = join(fixture.envDir, "agent-bridge-outward-capacity");
    const discord = join(fixture.envDir, "agent-bridge-discord-interactive");
    const slack = join(fixture.envDir, "agent-bridge-slack-interactive");
    const privateFiles = [shared, release, adapter, worker, discord, slack];
    const fragments = join(fixture.root, "systemd");
    mkdirSync(fragments, { recursive: true });
    const legacyRoot = legacyMixed ? undefined : process.env.AGENT_BRIDGE_TEST_LEGACY_INSTALLER;
    for (const unit of nativeUnits) {
      const template = readFileSync(join("systemd", unit), "utf8");
      writeFileSync(join(fixture.project, "systemd", unit), template);
      const legacy = legacyRoot ? readFileSync(join(legacyRoot, "systemd", unit), "utf8")
        : legacyMixed ? template.replace("EnvironmentFile=/etc/default/" + unit.replace(".service", "") + "\n",
          "EnvironmentFile=/etc/default/" + unit.replace(".service", "") + "\nEnvironmentFile=-/etc/default/agent-bridge-native-actors\n") : template;
      writeFileSync(join(fragments, unit), legacy.replaceAll("BRIDGE_USER", "rollout-test"), { mode: 0o644 });
    }
    const { currentPointer, releaseDir } = prepareImmutableRelease(fixture, fixture.previousCommit);
    for (const unit of nativeUnits) {
      const path = join(dirname(releaseDir), fixture.previousCommit, "systemd", unit);
      chmodSync(path, 0o644);
      writeFileSync(path, readFileSync(join(fragments, unit), "utf8").replace("User=rollout-test\n", "User=BRIDGE_USER\n"));
      chmodSync(path, 0o444);
    }
    if (legacyRoot) {
      // Exercise the real pre-feature configure_host output, not a new installer over active state.
      execFileSync("python3", ["-c", [
        "import importlib.util, os, pathlib, pwd, sys",
        "root, repo, node = map(pathlib.Path, sys.argv[1:])",
        "spec = importlib.util.spec_from_file_location('legacy', repo / 'scripts/agent-bridge-install.py')",
        "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
        "m.os.chown = lambda *args: None",
        "m.DEFAULTS_DIR = root / 'etc/default'; m.SYSTEMD_DIR = root / 'systemd'",
        "m.ROLLOUT_CONFIG = root / 'legacy-config/rollout.conf'",
        "m.HELPERS = tuple((src, root / 'legacy-helpers' / dest.name, key) for src,dest,key in m.HELPERS)",
        "env = {'TELEGRAM_BOT_TOKEN_INTERACTIVE': 'private-token', 'TELEGRAM_ALLOWED_USER_IDS': '10000', 'DISCORD_BOT_TOKEN': 'private-discord', 'DISCORD_APPLICATION_ID': '123', 'DISCORD_ALLOWED_USER_IDS': '20000', 'SLACK_BOT_TOKEN_FILE': '/private/bot', 'SLACK_APP_TOKEN_FILE': '/private/app', 'SLACK_ALLOWED_USER_IDS': 'U30000'}",
        "m.configure_host(repo, pwd.getpwuid(os.getuid()), node, m.selected_services(env), env, root / 'releases', root / 'legacy-state', root / 'backups', root / 'logs', 'test')",
      ].join("\n"), fixture.root, legacyRoot, process.execPath]);
      for (const unit of nativeUnits) {
        const path = join(fragments, unit);
        writeFileSync(path, readFileSync(path, "utf8").replace("User=" + execFileSync("id", ["-un"], { encoding: "utf8" }).trim() + "\n", "User=rollout-test\n"));
      }
    } else {
      // Minimal pre-feature generated configuration; actual historical generation
      // is additionally exercised by the bounded hosted upgrade regression.
      writeFileSync(shared, "TELEGRAM_ALLOWED_USER_IDS=10000\n", { mode: 0o600 });
      writeFileSync(adapter, "TELEGRAM_BOT_TOKEN_INTERACTIVE=private-token\n", { mode: 0o600 });
      writeFileSync(worker, "", { mode: 0o600 });
      writeFileSync(discord, "DISCORD_BOT_TOKEN=private-discord\nDISCORD_ALLOWED_USER_IDS=20000\n", { mode: 0o600 });
      writeFileSync(slack, "SLACK_BOT_TOKEN_FILE=/private/bot\nSLACK_APP_TOKEN_FILE=/private/app\nSLACK_ALLOWED_USER_IDS=U30000\n", { mode: 0o600 });
    }
    const dbPath = join(fixture.root, "databases", "interactive", "bridge.sqlite");
    mkdirSync(dirname(dbPath), { recursive: true });
    renameSync(fixture.dbPaths[3], dbPath);
    // Keep the existing rollout fixture's admitted database and private-helper pins.
    for (const path of [shared, adapter, worker, discord, slack]) {
      writeFileSync(path, readFileSync(path, "utf8").replace(/^DB_PATH=.*\n/gm, "") + "DB_PATH=" + dbPath + "\n");
    }
    writeFileSync(release, "BRIDGE_CURRENT_RELEASE_DIR=" + currentPointer + "\nTELEGRAM_ALLOWED_USER_IDS=11000\n", { mode: 0o600 });
    writeFileSync(adapter, readFileSync(adapter, "utf8") + "TELEGRAM_ALLOWED_USER_IDS=12345, 12346\n");
    writeFileSync(discord, readFileSync(discord, "utf8") + "DISCORD_ALLOWED_USER_IDS=23456\n");
    writeFileSync(slack, readFileSync(slack, "utf8") + "SLACK_ALLOWED_USER_IDS=U34567\n");
    rewriteConfig(fixture, lines => [
      ...lines.filter(line => !line.startsWith("unit=") && !line.startsWith("database=")),
      ...nativeUnits.map(unit => "unit=" + unit), "database=" + dbPath,
    ]);
    writeFileSync(fixture.stateFile, nativeUnits.join("\n") + "\n");
    if (legacyMixed) {
      // Model the installed #1350 configuration, not a newly generated install.
      writeFileSync(actorFile, "TELEGRAM_ALLOWED_USER_IDS=12345, 12346\nDISCORD_ALLOWED_USER_IDS=23456\nSLACK_ALLOWED_USER_IDS=U34567\n", { mode: 0o644 });
      for (const file of privateFiles) writeFileSync(file, readFileSync(file, "utf8").replace(/^(?:TELEGRAM|DISCORD|SLACK)_ALLOWED_USER_IDS?=.*\n/gm, ""));
      writeFileSync(shared, readFileSync(shared, "utf8") + ["TELEGRAM", "DISCORD", "SLACK"].map(a => "BRIDGE_" + a + "_ACTOR_FILES=" + actorFile + "\n").join(""));
    }
    expect(existsSync(actorFile)).toBe(legacyMixed);
    const originalConfig = new Map([...privateFiles, ...nativeUnits.map(unit => join(fragments, unit))].map(path => [path, readFileSync(path, "utf8")]));
    const result = runRollout(fixture, rollback === "configuration" ? "native-actors-reload" : rollback === "interrupted-publication" ? "native-actors-killed" : rollback ? "cleanup-timer" : undefined, undefined, {
      AGENT_BRIDGE_DEPLOYER_MODE: "1",
      AGENT_BRIDGE_DEPLOY_ARTIFACT_SHA256: "b".repeat(64),
      AGENT_BRIDGE_DEPLOY_ENVIRONMENT: "production-content-crawler",
      AGENT_BRIDGE_DEPLOY_APPROVAL_REFERENCE: "test-standalone-upgrade",
    });
    const output = result.stdout + "\n" + result.stderr;
    if (rollback) {
      expect(result.status, output).not.toBe(0);
      expect(output).toContain("FAILED_RESTORED");
    } else expect(result.status, output).toBe(0);
    expect(readlinkSync(currentPointer)).toBe(rollback ? fixture.previousCommit : fixture.expectedCommit);
    if (rollback === "configuration") {
      expect(existsSync(join(fixture.root, "native-actors-reload-failed"))).toBe(true);
      expect(existsSync(actorFile)).toBe(false);
      for (const [path, original] of originalConfig) expect(readFileSync(path, "utf8")).toBe(original);
      return;
    }
    expect(existsSync(actorFile), "standalone rollout did not establish the canonical native actor source").toBe(true);
    expect(statSync(actorFile).mode & 0o777).toBe(0o644);
    expect(readFileSync(actorFile, "utf8")).not.toContain("private");
    for (const unit of nativeUnits) {
      const installed = readFileSync(join(fragments, unit), "utf8");
      expect(installed.includes("EnvironmentFile=-/etc/default/agent-bridge-native-actors"))
        .toBe(Boolean(rollback) && (legacyMixed || unit !== "agent-bridge-outward-capacity.service"));
    }
    for (const path of privateFiles) {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readFileSync(path, "utf8")).not.toMatch(/^(?:TELEGRAM|DISCORD|SLACK)_ALLOWED_USER_IDS?=/m);
    }
    expect(readFileSync(adapter, "utf8")).toContain("TELEGRAM_BOT_TOKEN_INTERACTIVE=private-token");
    expect(readFileSync(discord, "utf8")).toContain("DISCORD_BOT_TOKEN=private-discord");
    expect(readFileSync(slack, "utf8")).toContain("SLACK_BOT_TOKEN_FILE=/private/bot");
    const effective = (role: string) => {
      const unit = readFileSync(join(fragments, role.split("/").pop() + ".service"), "utf8");
      return Object.assign({}, ...[shared, release, role,
        ...(unit.includes("EnvironmentFile=-/etc/default/agent-bridge-native-actors") ? [actorFile] : [])
      ].map(file => parseEnv(readFileSync(file, "utf8"))));
    };
    const env = effective(adapter);
    // Previous runtime uses its matching startup values on rollback. The
    // current runtime reads only its own declaration and the canonical file.
    if (rollback) expect(env.TELEGRAM_ALLOWED_USER_IDS).toBe("12345, 12346");
    else {
      expect(readFileSync(shared, "utf8")).not.toContain("_ACTOR_FILES=");
      expect(readFileSync(worker, "utf8")).not.toContain("_ACTOR_FILES=");
      expect(Object.keys(env).filter(key => key.endsWith("_ACTOR_FILES"))).toEqual(["BRIDGE_TELEGRAM_ACTOR_FILES"]);
      expect(Object.keys(effective(discord)).filter(key => key.endsWith("_ACTOR_FILES"))).toEqual(["BRIDGE_DISCORD_ACTOR_FILES"]);
      expect(Object.keys(effective(slack)).filter(key => key.endsWith("_ACTOR_FILES"))).toEqual(["BRIDGE_SLACK_ACTOR_FILES"]);
      expect(env.TELEGRAM_ALLOWED_USER_IDS).toBeUndefined();
    }
    expect(nativeActorIds("discord:interactive", effective(discord), true)).toEqual(["23456"]);
    expect(nativeActorIds("slack:T123:A123", effective(slack), true)).toEqual(["U34567"]);
    expect(nativeActorIds("telegram:interactive", env)).toEqual(["12345", "12346"]);
    expect(env.BRIDGE_TELEGRAM_ACTOR_FILES).toBe(actorFile);
    expect(nativeActorIds("telegram:interactive", env, true)).toEqual(["12345", "12346"]);
    const db = openDb(dbPath, { serviceId: "telegram:interactive", runId: "native-actor-upgrade" });
    const owner = `${process.getuid!()}:${process.getgid!()}`;
    try {
      expect(process.getuid!()).not.toBe(0);
      execFileSync("sudo", ["-n", "chown", "root:root", ...privateFiles, actorFile]);
      expect(statSync(actorFile).uid).toBe(0);
      for (const path of privateFiles) expect(() => readFileSync(path)).toThrow(/EACCES/);
      expect(nativeActorIds("telegram:interactive", env, true)).toEqual(["12345", "12346"]);
      for (const key of ["BRIDGE_CURRENT_RELEASE_DIR", "BRIDGE_TELEGRAM_ACTOR_FILES", "TELEGRAM_ALLOWED_USER_IDS"]) vi.stubEnv(key, env[key]);
      const platform: MessagingPlatform = {
        capabilities: SAFE_SURFACE_CAPABILITIES,
        async sendMessage() { return {}; }, async editMessageText() { return {}; }, async sendChatAction() { return {}; },
        async answerCallbackQuery() { return {}; }, async setMyCommands() { return {}; }, async sendDocument() {}, async sendPhoto() {},
      };
      const engine = new BridgeEngine({
        kind: "codex", surfaceIdentity: "telegram:interactive", botConfig: { command: "codex", modelPreference: [] },
        allowedUserIds: new Set(nativeActorIds("telegram:interactive", env)), workingDir: fixture.root,
        executionMode: "safe", pollIntervalMs: 1000, hooks: { onCommand: async command => command === "/help" ? { text: "help" } : null },
      }, db, platform, {
        runProviderInvocation: async (_kind, _invocation, _cwd, _options, _request, identities) => {
          const session = () => nativeCollaborationRunSession(db, "telegram:interactive", "12345", identities.runId);
          expect(session()).toBe('native:["telegram:interactive","12345"]');
          expect(nativeCollaborationRunSession(db, "telegram:interactive", "12345", "forged-run")).toBeUndefined();
          execFileSync("sudo", ["-n", "tee", actorFile], { input: "TELEGRAM_ALLOWED_USER_IDS=12346\n" });
          expect(session()).toBeUndefined();
          execFileSync("sudo", ["-n", "tee", actorFile], { input: "TELEGRAM_ALLOWED_USER_IDS=12345\n" });
          execFileSync("sudo", ["-n", "chmod", "000", actorFile]);
          expect(session()).toBeUndefined();
          execFileSync("sudo", ["-n", "rm", actorFile]);
          expect(session()).toBeUndefined();
          return { text: "ordinary result", sessionId: "upgraded-native-session", stopReason: "end_turn" };
        },
      });
      await expect(engine.handleInteractiveTurn({ surfaceIdentity: "telegram:interactive", chatKey: "12345", actorId: "12345",
        messageId: "authenticated", text: "Coordinate work", delivery: { chatId: "12345", chatType: "private" }, attachments: [] })).resolves.toBe("committed");
    } finally {
      execFileSync("sudo", ["-n", "chown", owner, ...privateFiles, ...(existsSync(actorFile) ? [actorFile] : [])]);
      vi.unstubAllEnvs();
      db.close();
      execFileSync("find", [dirname(releaseDir), "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]);
    }
  }, 45_000);

  describe("protected all-role idle fence (#1207)", () => {
    it.each(["deferred_busy", "unknown"] as const)("never stops services when all-role admission is %s", (state) => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, { FAKE_IDLE_UPGRADE_STATE: state });
      expect(result.status).toBe(state === "deferred_busy" ? 75 : 1);
      expect(`${result.stdout}\n${result.stderr}`).toContain(
        state === "deferred_busy" ? "provider_sessions_active" : "protected_idle_upgrade_admission_unknown",
      );
      const events = actions(fixture);
      expect(events).toContain("scripts/idle-maintenance.ts acquire");
      expect(events).not.toContain("systemctl:stop");
    });

    it.each(["capacity_claim", "outward_reservation", "event_dispatch", "existing_fence"] as const)(
      "retains the actual retryable %s admission category without stopping services", (reason) => {
        const fixture = createFixture();
        const result = runRollout(fixture, undefined, undefined, {
          FAKE_IDLE_UPGRADE_STATE: "deferred_busy", FAKE_IDLE_UPGRADE_REASON: reason,
        });
        expect(result.status).toBe(75);
        expect(`${result.stdout}\n${result.stderr}`.trim().split("\n").at(-1)).toBe(`rollout-agent-bridge: rollout_admission_deferred_${reason} provider_sessions_active`);
        expect(actions(fixture)).not.toContain("systemctl:stop");
      },
    );

    it("fails closed if the admission receipt and helper exit disagree", () => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, {
        FAKE_IDLE_UPGRADE_STATE: "deferred_busy",
        FAKE_IDLE_UPGRADE_REASON: "capacity_claim",
        FAKE_IDLE_UPGRADE_EXIT: "2",
      });
      expect(result.status).toBe(1);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain("protected_idle_upgrade_admission_unknown");
      expect(output).not.toContain("provider_sessions_active");
      expect(actions(fixture)).not.toContain("systemctl:stop");
    });

    it.each([
      { receipt: { state: "unknown" }, code: "2" },
      { receipt: { state: "unknown", failure: { stage: "release_roles", code: "SQLITE_CONSTRAINT_TRIGGER" } }, code: "2" },
      { receipt: { state: "admitted", roles: [] }, code: "0" },
      { receipt: { state: "deferred_busy", reason: "sqlite_busy", failure: { stage: "transaction", code: "SQLITE_BUSY" } }, code: "75" },
    ])("retains the sentinel without retry or release on unverified admission ($receipt)", ({ receipt, code }) => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, {
        FAKE_IDLE_UPGRADE_RECEIPT: JSON.stringify(receipt), FAKE_IDLE_UPGRADE_EXIT: code,
      });
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.status).toBe(1);
      expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(true);
      const events = actions(fixture);
      expect(events.match(/scripts\/idle-maintenance\.ts acquire/g) ?? []).toHaveLength(1);
      expect(events).not.toContain("systemctl:stop");
      expect(events).not.toContain("scripts/idle-maintenance.ts release");
      expect(output).not.toContain("Usage: idle-maintenance");
    });

    it("bounds pre-write SQLite contention retries and preserves deployer compatibility", () => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, {
        FAKE_IDLE_UPGRADE_RECEIPT: JSON.stringify({
          state: "deferred_busy", reason: "sqlite_busy",
          failure: { stage: "begin_immediate", code: "SQLITE_BUSY" },
        }),
        FAKE_IDLE_UPGRADE_EXIT: "75",
      });
      expect(result.status).toBe(75);
      const output = `${result.stdout}\n${result.stderr}`.trim();
      expect(output).toContain("protected idle upgrade admission deferred: begin_immediate SQLITE_BUSY");
      expect(output.split("\n").at(-1)).toBe(
        "rollout-agent-bridge: rollout_admission_deferred_unknown provider_sessions_active",
      );
      const events = actions(fixture);
      expect(events.match(/scripts\/idle-maintenance\.ts acquire/g) ?? []).toHaveLength(3);
      expect(events).not.toContain("systemctl:stop");
      expect(events).not.toContain("scripts/idle-maintenance.ts release");
      expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(false);
    });

    it("does not advertise retryability if pre-stop sentinel cleanup fails", () => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, {
        FAKE_IDLE_UPGRADE_STATE: "deferred_busy",
        FAKE_IDLE_UPGRADE_REASON: "capacity_claim",
        FAKE_TAMPER_SENTINEL_DELETE: join(fixture.logDir, ".rollout-in-progress"),
      });
      expect(result.status).toBe(1);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain("SENTINEL CLEANUP FAILED");
      expect(output).not.toContain("provider_sessions_active");
      expect(actions(fixture)).not.toContain("systemctl:stop");
    });

    it("retries a transient reservation before fencing and installs once", () => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, { FAKE_IDLE_UPGRADE_DEFER_ONCE: "1" });
      expect(result.status).toBe(0);
      const events = actions(fixture);
      expect(events.match(/scripts\/idle-maintenance\.ts acquire/g) ?? []).toHaveLength(2);
      expect(events.match(/^systemctl:stop\b/gm) ?? []).toHaveLength(1);
    });

    it("retains the sentinel and healthy accepted services if exact-token fence release fails", () => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, { FAKE_IDLE_FENCE_RELEASE_FAIL: "1" });
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toContain("STATE: ACCEPTED_IDLE_FENCE_RELEASE_FAILED");
      expect(`${result.stdout}\n${result.stderr}`).not.toContain("STATE: ACCEPTED_HEALTH_RETIREMENT_FAILED");
      expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(true);
      expect(existsSync(join(fixture.root, "started"))).toBe(true);
      expect(actions(fixture).match(/^systemctl:stop\b/gm) ?? []).toHaveLength(1);
    });

    it.each(["busy_exhausted", "token_mismatch", "error"])("surfaces the %s release reason in the failure line and receipt", (reason) => {
      const fixture = createFixture();
      const result = runRollout(fixture, undefined, undefined, { FAKE_IDLE_FENCE_RELEASE_REASON: reason });
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.status).not.toBe(0);
      expect(output).toContain(`protected idle fence release failed reason=${reason}; retain rollout sentinel`);
      expect(output).toContain(`idle_fence_release_failed reason=${reason} role=1`);
      expect(output).toContain("STATE: ACCEPTED_IDLE_FENCE_RELEASE_FAILED");
      expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(true);
      const receipt = readdirSync(fixture.logDir, { recursive: true, encoding: "utf8" })
        .find((entry) => entry.endsWith("idle-fence-release-failure.json"));
      expect(receipt).toBeDefined();
      expect(JSON.parse(readFileSync(join(fixture.logDir, receipt!), "utf8"))).toMatchObject({ released: false, reasons: reason });
    });

    describe("idle fence owner record", () => {
      const FAKE_TOKEN = "00000000-0000-4000-8000-000000000001";
      const UUID_SHAPED = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
      function ownerRecordPath(fixture: Fixture): string | undefined {
        const entry = readdirSync(fixture.logDir, { recursive: true, encoding: "utf8" })
          .find((name) => name.endsWith("idle-fence-owner.json"));
        return entry ? join(fixture.logDir, entry) : undefined;
      }

      it("records the non-secret fence owner, roles and sentinel identity at acquire, never a token", () => {
        const fixture = createFixture();
        const result = runRollout(fixture, undefined, undefined, { FAKE_IDLE_FENCE_RELEASE_REASON: "busy_exhausted" });
        expect(result.status).not.toBe(0);
        const path = ownerRecordPath(fixture);
        expect(path).toBeDefined();
        const stats = lstatSync(path!);
        expect(stats.isFile()).toBe(true);
        expect(stats.mode & 0o777).toBe(0o600);
        expect(stats.uid).toBe(process.getuid!());
        const raw = readFileSync(path!, "utf8");
        expect(raw).not.toContain(FAKE_TOKEN);
        const record = JSON.parse(raw);
        const sentinel = statSync(join(fixture.logDir, ".rollout-in-progress"));
        expect(record).toEqual({
          schemaVersion: 1,
          targetCommit: fixture.expectedCommit,
          owner: { bootId: expect.stringMatching(/^[0-9a-f-]{36}$/), pid: expect.any(Number), startTicks: expect.stringMatching(/^\d+$/) },
          roles: fixture.dbPaths,
          sentinel: { path: join(fixture.logDir, ".rollout-in-progress"), identity: `${sentinel.dev}:${sentinel.ino}` },
          recordedAt: expect.any(String),
        });
        // The boot id is the only UUID-shaped value; no token-shaped value is persisted.
        expect(raw.match(UUID_SHAPED)).toEqual([record.owner.bootId]);
      });

      it("adds the relocated health role with the same owner after acceptance", () => {
        const fixture = createFixture();
        const relocatedPath = join(dirname(fixture.dbPaths[2]), "health-relocated.sqlite");
        writeFileSync(join(fixture.envDir, "agent-bridge-health"), `HEALTH_DB_PATH=${relocatedPath}\n`, { mode: 0o600 });
        rewriteConfig(fixture, (lines) => [...lines, `legacy_database=${fixture.dbPaths[2]}`]);
        const result = runRollout(fixture);
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
        const record = JSON.parse(readFileSync(ownerRecordPath(fixture)!, "utf8"));
        expect(record.roles).toEqual([...fixture.dbPaths, relocatedPath]);
      }, 15_000);

      it("discards the acquire-time record when the relocated role cannot be added", () => {
        const fixture = createFixture();
        const relocatedPath = join(dirname(fixture.dbPaths[2]), "health-relocated.sqlite");
        writeFileSync(join(fixture.envDir, "agent-bridge-health"), `HEALTH_DB_PATH=${relocatedPath}\n`, { mode: 0o600 });
        rewriteConfig(fixture, (lines) => [...lines, `legacy_database=${fixture.dbPaths[2]}`]);
        const result = runRollout(fixture, undefined, undefined, { FAKE_IDLE_OWNER_IDENTITY_FAIL: "second" });
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
        expect(existsSync(join(fixture.root, "fake-idle-owner-read"))).toBe(true);
        expect(ownerRecordPath(fixture)).toBeUndefined();
      }, 15_000);

      it("does not change the rollout outcome when the owner read-back fails", () => {
        const fixture = createFixture();
        const result = runRollout(fixture, undefined, undefined, { FAKE_IDLE_OWNER_IDENTITY_FAIL: "1" });
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toContain("idle fence owner record unavailable");
        expect(ownerRecordPath(fixture)).toBeUndefined();
        expect(existsSync(join(fixture.logDir, ".rollout-in-progress"))).toBe(false);
      });

      it("refuses to write through a symlink planted at the record path", () => {
        const fixture = createFixture();
        const target = join(fixture.root, "symlink-target");
        writeFileSync(target, "untouched\n");
        const result = runRollout(fixture, undefined, undefined, { FAKE_PLANT_OWNER_RECORD_SYMLINK: target });
        expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toContain("idle fence owner record unavailable");
        expect(readFileSync(target, "utf8")).toBe("untouched\n");
        expect(lstatSync(ownerRecordPath(fixture)!).isSymbolicLink()).toBe(true);
      });
    });

    it("releases both original and copied health database fences after relocation acceptance", () => {
      const fixture = createFixture();
      const relocatedPath = join(dirname(fixture.dbPaths[2]), "health-relocated.sqlite");
      writeFileSync(join(fixture.envDir, "agent-bridge-health"), `HEALTH_DB_PATH=${relocatedPath}\n`, { mode: 0o600 });
      rewriteConfig(fixture, (lines) => [...lines, `legacy_database=${fixture.dbPaths[2]}`]);
      const result = runRollout(fixture);
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(existsSync(relocatedPath)).toBe(true);
      expect(existsSync(fixture.dbPaths[2])).toBe(false);
      const release = actions(fixture).split("\n").find((event) => event.includes("scripts/idle-maintenance.ts release"));
      expect(release).toContain(`--db ${fixture.dbPaths[2]} --token `);
      expect(release).toContain(`--db ${relocatedPath} --token `);
    }, 15_000);

  });

  describe("interruptible release with SQLite writer containment (#1207)", () => {
    const repoRoot = fileURLToPath(new URL("..", import.meta.url));
    const holders: ChildProcess[] = [];
    afterEach(() => {
      for (const holder of holders.splice(0)) {
        try { process.kill(-holder.pid!, "SIGKILL"); } catch { /* already gone */ }
      }
    });
    const holderScript = "const D=require('better-sqlite3');const d=new D(process.argv[1]);d.exec('BEGIN IMMEDIATE;ROLLBACK');setInterval(()=>d.prepare('select 1').get(),50)";
    function startWriter(dbPath: string, respawn: boolean): ChildProcess {
      const child = respawn
        ? spawn("bash", ["-c", `while true; do ${JSON.stringify(process.execPath)} -e "$0" "$1"; done`, holderScript, dbPath], { cwd: repoRoot, stdio: "ignore", detached: true })
        : spawn(process.execPath, ["-e", holderScript, dbPath], { cwd: repoRoot, stdio: "ignore", detached: true });
      holders.push(child);
      return child;
    }
    async function waitForHolder(dbPath: string): Promise<void> {
      for (let i = 0; i < 100; i += 1) {
        const out = spawnSync("bash", ["-c", `for f in /proc/[0-9]*/fd/*; do [ "$(readlink "$f" 2>/dev/null)" = ${JSON.stringify(dbPath)} ] && exit 0; done; exit 1`]);
        if (out.status === 0) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("writer never opened the database");
    }

    /** Records, at the start of every offline database phase, which processes still hold the database. */
    function recordHoldersBeforeOfflinePhases(fixture: ReturnType<typeof createFixture>, dbPath: string): string {
      const heldFile = join(fixture.root, "held-during-offline-phase");
      const runuser = join(fixture.root, "bin", "runuser");
      const script = readFileSync(runuser, "utf8");
      const hook = `if [[ "$phase" =~ ^(checkpoint|backup|prune|migrate)$ ]]; then for f in /proc/[0-9]*/fd/*; do [ "$(readlink "$f" 2>/dev/null)" = ${JSON.stringify(dbPath)} ] && echo "$phase:$f:$(tr "\\0" " " < \${f%/fd/*}/cmdline | cut -c1-120)" >> ${JSON.stringify(heldFile)}; done; fi\n`;
      expect(script).toContain('exec "${cmd[@]}"');
      executable(runuser, script.replace('exec "${cmd[@]}"', hook + 'exec "${cmd[@]}"'));
      return heldFile;
    }

    it("interrupts a live outward writer outside the stopped units, then completes the release", async () => {
      const fixture = createFixture();
      const bridge = openDb(fixture.dbPaths[0], { serviceId: "telegram:interactive", runId: "bot-run" });
      bridge.insertRun("bot-run", { surfaceIdentity: "telegram:interactive", chatKey: "chat-1" }, "codex");
      expect(bridge.acquireLock("telegram:interactive", "chat-1")).not.toBeNull();
      bridge.close();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      const writer = startWriter(fixture.dbPaths[0], false);
      await waitForHolder(fixture.dbPaths[0]);

      const result = runRollout(fixture);
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      // spawnSync blocked the exit event, so an interrupted child is a zombie or gone.
      const state = (() => { try { const raw = readFileSync(`/proc/${writer.pid}/stat`, "utf8"); return raw.slice(raw.lastIndexOf(")") + 2, raw.lastIndexOf(")") + 3); } catch { return "gone"; } })();
      expect(["Z", "gone"]).toContain(state);
      const evidence = execFileSync("bash", ["-c", `cat ${JSON.stringify(fixture.logDir)}/*/containment-evidence-sqlite-writers.json`], { encoding: "utf8" });
      expect(JSON.parse(evidence)).toMatchObject({ result: "contained", terminated: [expect.objectContaining({ pid: writer.pid })] });
      expect(actions(fixture)).toMatch(/idle-maintenance\.ts acquire .*--interrupt-active/);
      // The interrupted Run and its lock were reconciled by the existing controlled-rollout step.
      const after = new Database(fixture.dbPaths[0], { readonly: true });
      try {
        expect(after.prepare("SELECT COUNT(*) AS count FROM execution_locks").get()).toEqual({ count: 0 });
        expect(after.prepare("SELECT status FROM bridge_runs WHERE run_id = 'bot-run'").get()).toEqual({ status: "failed" });
      } finally { after.close(); }
    }, 60_000);

    it("refuses offline work when the caller holds a database open without interrupting it", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      const callerHandle = new Database(fixture.dbPaths[0]);
      try {
        const result = runRollout(fixture);
        expect(result.status).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toContain("SQLite writers could not be contained");
        expect(actions(fixture)).not.toMatch(/runuser:.* (checkpoint|backup|migrate)\b/);
        expect(callerHandle.prepare("select 1 as ok").get()).toEqual({ ok: 1 });
        const evidence = execFileSync("bash", ["-c", `cat ${JSON.stringify(fixture.logDir)}/*/containment-evidence-sqlite-writers.json`], { encoding: "utf8" });
        expect(JSON.parse(evidence)).toMatchObject({ result: "caller_database_handle" });
      } finally { callerHandle.close(); }
    }, 60_000);

    it("does not kill a caller that opens a database during writer termination", async () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      const marker = join(fixture.root, "writer-term");
      const callerOutcome = join(fixture.root, "caller-open-outcome");
      const heldFile = recordHoldersBeforeOfflinePhases(fixture, fixture.dbPaths[0]);
      const writerScript = `const fs=require('fs');const D=require(${JSON.stringify(join(repoRoot, "node_modules", "better-sqlite3"))});const d=new D(${JSON.stringify(fixture.dbPaths[0])});process.on('SIGTERM',()=>fs.writeFileSync(${JSON.stringify(marker)},'term'));setInterval(()=>d.prepare('select 1').get(),50)`;
      const writer = spawn(process.execPath, ["-e", writerScript], { cwd: repoRoot, stdio: "ignore", detached: true });
      holders.push(writer);
      await waitForHolder(fixture.dbPaths[0]);
      const thread = `const {workerData}=require('worker_threads');const fs=require('fs');const D=require(workerData.module);const timer=setInterval(()=>{if(!fs.existsSync(workerData.marker))return;clearInterval(timer);try{const db=new D(workerData.db);setInterval(()=>db.prepare('select 1').get(),50);fs.writeFileSync(workerData.outcome,'opened')}catch(e){fs.writeFileSync(workerData.outcome,'denied:'+e.code)}},10)`;
      const caller = `const {Worker}=require('worker_threads');const {spawnSync}=require('child_process');new Worker(${JSON.stringify(thread)},{eval:true,workerData:{module:${JSON.stringify(join(repoRoot, "node_modules", "better-sqlite3"))},marker:${JSON.stringify(marker)},outcome:${JSON.stringify(callerOutcome)},db:${JSON.stringify(fixture.dbPaths[0])}}});const r=spawnSync('bash',[${JSON.stringify(helperPath)},'--expected-commit',${JSON.stringify(fixture.expectedCommit)}],{env:{...process.env,AGENT_BRIDGE_ROLLOUT_TEST_ROOT:${JSON.stringify(fixture.root)}},encoding:'utf8'});process.stdout.write(JSON.stringify({status:r.status,stdout:r.stdout,stderr:r.stderr}));process.exit(0)`;
      const result = spawnSync(process.execPath, ["-e", caller], { cwd: repoRoot, encoding: "utf8", timeout: 40_000 });
      expect(existsSync(marker)).toBe(true);
      expect(result.signal, "containment must never kill the caller").toBeNull();
      expect(result.status).toBe(0);
      // The caller's late open is either denied by the fence or the rollout refused; it must never coexist with an offline phase.
      expect(existsSync(callerOutcome), "caller thread must have attempted its late open").toBe(true);
      expect(readFileSync(callerOutcome, "utf8")).toMatch(/^denied:SQLITE_(CANTOPEN|BUSY|LOCKED|READONLY)/);
      expect(existsSync(heldFile) ? readFileSync(heldFile, "utf8") : "").toBe("");
    }, 60_000);

    it("refuses offline work if an independent writer opens after the containment scan", () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      const marker = join(fixture.root, "late-writer-finished");
      const runuser = join(fixture.root, "bin", "runuser");
      const script = readFileSync(runuser, "utf8");
      const hook = `if [ "$phase" = checkpoint ]; then for i in {1..100}; do [ -f ${JSON.stringify(marker)} ] && break; sleep 0.05; done; [ -f ${JSON.stringify(marker)} ] || exit 99; fi\n`;
      expect(script).toContain('exec "${cmd[@]}"');
      executable(runuser, script.replace('exec "${cmd[@]}"', hook + 'exec "${cmd[@]}"'));
      const worker = `const fs=require('fs');const D=require(${JSON.stringify(join(repoRoot, "node_modules", "better-sqlite3"))});const log=${JSON.stringify(fixture.actionLog)};const timer=setInterval(()=>{if(!fs.existsSync(log)||!fs.readFileSync(log,'utf8').includes(' checkpoint '))return;clearInterval(timer);try{const d=new D(${JSON.stringify(fixture.dbPaths[0])},{timeout:100});d.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('late-writer','written')").run();d.close();fs.writeFileSync(${JSON.stringify(marker)},'wrote')}catch(e){fs.writeFileSync(${JSON.stringify(marker)},'denied:'+e.code)}},10)`;
      const child = spawn(process.execPath, ["-e", worker], { cwd: repoRoot, stdio: "ignore", detached: true });
      holders.push(child);
      const result = runRollout(fixture);
      if (!existsSync(marker)) {
        expect(result.status).not.toBe(0);
        expect(actions(fixture)).not.toMatch(/runuser:.* (checkpoint|backup|migrate)\b/);
        return;
      }
      expect(readFileSync(marker, "utf8")).toMatch(/^denied:SQLITE_(BUSY|LOCKED|READONLY|CANTOPEN)/);
      const db = new Database(fixture.dbPaths[0], { readonly: true });
      try {
        expect(db.prepare("SELECT value FROM settings WHERE key = 'late-writer'").get()).toBeUndefined();
      } finally { db.close(); }
    }, 60_000);

    it("never lets a respawning writer hold the database during an offline phase", async () => {
      const fixture = createFixture();
      prepareImmutableRelease(fixture, fixture.previousCommit);
      const heldFile = recordHoldersBeforeOfflinePhases(fixture, fixture.dbPaths[0]);
      startWriter(fixture.dbPaths[0], true);
      await waitForHolder(fixture.dbPaths[0]);

      const result = runRollout(fixture);
      const output = `${result.stdout}\n${result.stderr}`;
      // Safe outcomes: refusal before any offline operation, or completion with the respawned writer denied by the fence.
      if (result.status !== 0) {
        expect(output).toMatch(/SQLite writers? (could not be contained|appeared during offline database tool)/);
        expect(actions(fixture)).not.toMatch(/runuser:.* (checkpoint|backup|migrate)\b/);
      }
      expect(existsSync(heldFile) ? readFileSync(heldFile, "utf8") : "").toBe("");
    }, 60_000);
  });
});
