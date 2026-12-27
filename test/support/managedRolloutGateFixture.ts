import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Isolated child-process fixture. Simulate the managed root UID and map ONLY
 * the fixed production receipt paths onto this test directory. The actual
 * reader still opens/checks/parses the real atomically replaced file. Nothing
 * modifies /etc and production has no path/env override. */
export function managedRolloutGateFixture(root: string, initial = "verifying") {
  const etc = join(root, "etc-fixture");
  const parent = join(etc, "agent-bridge");
  const directory = join(parent, "rollout-transaction");
  mkdirSync(directory, { recursive: true, mode: 0o755 });
  const receipt = join(directory, "receipt.json");
  const preload = join(root, "rollout-gate-preload.cjs");
  const closeAfterClaim = join(root, "close-after-claim");
  writeFileSync(preload, `
const fs = require("node:fs"), mod = require("node:module");
const paths = new Map(Object.entries(${JSON.stringify({
    "/etc": etc, "/etc/agent-bridge": parent,
    "/etc/agent-bridge/rollout-transaction": directory,
    "/etc/agent-bridge/rollout-transaction/receipt.json": receipt,
  })}));
const owned = stat => Object.defineProperty(stat, "uid", {value:typeof stat.uid === "bigint" ? 0n : 0});
const lstat = fs.lstatSync, open = fs.openSync, fstat = fs.fstatSync, close = fs.closeSync, mapped = new Set();
fs.lstatSync = (path, ...args) => paths.has(path) ? owned(lstat(paths.get(path), ...args)) : lstat(path, ...args);
fs.openSync = (path, ...args) => {
  if (!paths.has(path)) return open(path, ...args);
  const fd = open(paths.get(path), ...args); mapped.add(fd); return fd;
};
fs.fstatSync = (fd, ...args) => mapped.has(fd) ? owned(fstat(fd, ...args)) : fstat(fd, ...args);
fs.closeSync = (fd) => { mapped.delete(fd); return close(fd); };
mod.syncBuiltinESMExports();
// The process regression can publish a closed receipt immediately after an
// actual scalar authorizes a dispatch claim, before any following Run write.
// This is a fixture-only interleaving; the real SQLite write still executes.
const marker = ${JSON.stringify(closeAfterClaim)};
const repoRequire = mod.createRequire(${JSON.stringify(join(process.cwd(), "package.json"))});
const Db = repoRequire("better-sqlite3"), register = Db.prototype.function;
Db.prototype.function = function(name, options, callback) {
  if (name !== "bridge_admit" || typeof callback !== "function") return register.apply(this, arguments);
  return register.call(this, name, options, function(value) {
    const admitted = callback(value);
    if ((value === "dispatching" || value === "run_created") && fs.existsSync(marker) && fs.readFileSync(marker, "utf8") === value) {
      fs.unlinkSync(marker);
      const target = ${JSON.stringify(receipt)}, next = target + ".next";
      const current = JSON.parse(fs.readFileSync(target,"utf8")); current.phase = "verifying";
      fs.writeFileSync(next, JSON.stringify(current), {mode:0o644});
      let fd = fs.openSync(next,"r"); fs.fsyncSync(fd); fs.closeSync(fd);
      fs.renameSync(next,target);
      fd = fs.openSync(${JSON.stringify(directory)},"r"); fs.fsyncSync(fd); fs.closeSync(fd);
    }
    return admitted;
  });
};
`);
  function publish(phase: string, transactionId = "11111111-1111-1111-1111-111111111111", activeCommit = "a".repeat(40)) {
    const next = join(directory, "receipt.next");
    writeFileSync(next, JSON.stringify({
      version: 1, phase, transactionId,
      activeCommit, acceptedAt: new Date().toISOString(),
    }), { mode: 0o644 });
    let fd = openSync(next, "r"); fsyncSync(fd); closeSync(fd);
    renameSync(next, receipt);
    fd = openSync(directory, "r"); fsyncSync(fd); closeSync(fd);
  }
  publish(initial);
  return { preload, receipt, directory, publish, closeAfterNextDispatchClaim: () => writeFileSync(closeAfterClaim, "dispatching"), closeAfterNextRunCreated: () => writeFileSync(closeAfterClaim, "run_created") };
}
