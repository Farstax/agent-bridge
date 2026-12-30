import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => {
  spawnSync("chmod", ["-R", "u+w", root]);
  rmSync(root, { recursive: true, force: true });
}));

const [older, previous, current] = ["a", "b", "c"].map((letter) => letter.repeat(40));
const accepted = "transaction-11111111-1111-4111-8111-111111111111";
const superseded = "transaction-22222222-2222-4222-8222-222222222222";
const unfinished = "20260101T000000Z-" + older;
const finished = "20260102T000000Z-" + older;

function host() {
  const root = mkdtempSync(join(tmpdir(), "managed-retention-"));
  roots.push(root);
  const releases = join(root, "releases"), logs = join(root, "logs"), backups = join(root, "backups");
  for (const commit of [older, previous, current]) {
    const release = join(releases, commit);
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, "manifest.json"), JSON.stringify({ commit }));
    chmodSync(join(release, "manifest.json"), 0o444);
    chmodSync(release, 0o555);
  }
  symlinkSync(current, join(releases, "current"));
  for (const name of [accepted, superseded, unfinished, finished]) mkdirSync(join(backups, name), { recursive: true });
  // Only the finished cohort has sealed terminal evidence.
  for (const [name, phase] of [[unfinished, "BACKUP"], [finished, "COMPLETE"]]) {
    const ledger = join(logs, name, "phase-ledger.log");
    mkdirSync(join(logs, name), { recursive: true });
    const content = `phase=${phase} at=now\n`;
    writeFileSync(ledger, content);
    writeFileSync(ledger + ".sha256", `${createHash("sha256").update(content).digest("hex")}  ${ledger}\n`);
  }
  const prune = (transaction = accepted) => spawnSync("bash", ["-c",
    'set -Eeuo pipefail; source "$1"; shift; managed_prune_retention "$@"', "bash", resolve("scripts/rollout-agent-bridge.sh"),
    releases, join(releases, "current"), current, previous, logs, backups, transaction], { encoding: "utf8" });
  const present = (directory: string, ...names: string[]) => names.map((name) => existsSync(join(directory, name)));
  return { releases, backups, logs, prune, present };
}

describe("retention after an accepted managed upgrade (#2109)", () => {
  it("keeps the rollback target, the accepted backup and unfinished evidence", () => {
    const h = host();
    const result = h.prune();
    expect(result.status, result.stderr).toBe(0);
    expect(h.present(h.releases, older, previous, current)).toEqual([false, true, true]);
    expect(h.present(h.backups, accepted, superseded, unfinished, finished)).toEqual([true, false, true, false]);
    expect(h.present(h.logs, unfinished, finished)).toEqual([true, true]);
  });

  it("removes no backup when the accepted one is missing", () => {
    const h = host();
    expect(h.prune("transaction-33333333-3333-4333-8333-333333333333").status).not.toBe(0);
    expect(h.present(h.backups, accepted, superseded, unfinished, finished)).toEqual([true, true, true, true]);
    expect(h.present(h.releases, previous, current)).toEqual([true, true]);
  });

  it("never lets a retention failure change the upgrade's result", () => {
    const result = spawnSync("python3", ["-c", [
      "import importlib.util, pathlib, types",
      `spec = importlib.util.spec_from_file_location('bridge_deploy', ${JSON.stringify(resolve("scripts/agent-bridge-deploy.py"))})`,
      "module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)",
      "profile = {'release_root': pathlib.Path('/nowhere'), 'current': pathlib.Path('/nowhere/current'), 'values': {'log_dir': '/nowhere', 'backup_dir': '/nowhere'}}",
      "owner = types.SimpleNamespace(profile=profile, locked=[], read=lambda: {'transactionId': 'x'})",
      "module.managed_containment_source = lambda release: pathlib.Path('/nowhere/helper')",
      "module.managed_readback_environment = lambda owner: {}",
      // A failing helper, then one that cannot be started.
      "module.subprocess.run = lambda *a, **k: types.SimpleNamespace(returncode=1)",
      "assert module.prune_after_acceptance(owner, 'b' * 40, 'c' * 40) is None",
      "def explode(*a, **k): raise OSError('cannot start')",
      "module.subprocess.run = explode",
      "assert module.prune_after_acceptance(owner, 'b' * 40, 'c' * 40) is None",
    ].join("\n")], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("retention exited 1");
    expect(result.stderr).toContain("cannot start");
  });
});
