import { execFileSync, spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const RESTORE = resolve("scripts/rollout-restore.py");
// What the guest boundary withholds from its root.
const GUEST_ROOT = ["/usr/bin/setpriv", "--inh-caps=-sys_ptrace,-lease", "--bounding-set=-sys_ptrace,-lease"];
const AS_RUNTIME = ["/usr/bin/setpriv", "--reuid=65534", "--regid=65534", "--clear-groups"];
// Opens the named file, reports its own PID, then stays alive holding it.
const HOLD = "import os,sys,time; h=open(sys.argv[1],'rb'); print(os.getpid(), flush=True); time.sleep(120)";

const sudo = (...args: string[]) => execFileSync("sudo", ["-n", ...args], { encoding: "utf8" }).trim();
const attempt = (...args: string[]) => spawnSync("sudo", ["-n", ...args], { encoding: "utf8", timeout: 30_000 });

async function hold(file: string): Promise<string> {
  const child = spawn("sudo", ["-n", ...AS_RUNTIME, "/usr/bin/python3", "-I", "-c", HOLD, file],
    { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((done, failed) => {
    child.once("exit", (code) => failed(new Error(`holder exited ${code}`)));
    child.stdout.once("data", (data) => done(String(data).trim()));
  });
}

it.runIf(process.platform === "linux" && process.env.RUN_NSPAWN_QUALIFICATION === "1")(
  "refuses containment while a runtime-user holder it cannot inspect is alive", async () => {
    const root = sudo("/usr/bin/mktemp", "-d", "/tmp/guest-holder.XXXXXXXX");
    const database = `${root}/data/interactive.sqlite`;
    let holder: string | undefined;
    // As in a rollout, the caller is a shell and the holders are not its descendants.
    const contain = (prefix: string[], verifyOnly = "0") => attempt(...prefix, "/bin/bash", "-c",
      '/usr/bin/python3 -I -B "$0" --contain-writers "$$" "$@"; exit $?', RESTORE,
      `${root}/private/evidence.json`, `${root}/private/modes.json`, verifyOnly, "", "", "0", database, "--", database);
    const evidence = () => JSON.parse(sudo("/usr/bin/cat", `${root}/private/evidence.json`));
    try {
      sudo("/usr/bin/chmod", "0755", root);
      sudo("/usr/bin/install", "-d", "-m", "0700", `${root}/private`);
      sudo("/usr/bin/install", "-d", "-m", "0755", "-o", "65534", "-g", "65534", `${root}/data`);
      for (const suffix of ["", "-wal", "-shm"]) {
        sudo("/usr/bin/install", "-m", "0600", "-o", "65534", "-g", "65534", "/dev/null", `${database}${suffix}`);
      }

      const clear = contain(GUEST_ROOT);
      expect(clear.status, clear.stdout + clear.stderr).toBe(0);
      expect(evidence().result).toBe("contained");

      for (const suffix of ["", "-wal", "-shm"]) {
        // The fence is already in place, so restore a mode the holder can open.
        sudo("/usr/bin/chmod", "0600", `${database}${suffix}`);
        holder = await hold(`${database}${suffix}`);
        // The blind spot: the guest's root is denied this live descriptor.
        expect(attempt(...GUEST_ROOT, "/usr/bin/readlink", "-v", `/proc/${holder}/fd/3`).stderr)
          .toContain("Permission denied");
        for (const verifyOnly of ["0", "1"]) {
          const refused = contain(GUEST_ROOT, verifyOnly);
          expect(refused.status, `${suffix} ${refused.stdout}${refused.stderr}`).toBe(1);
          expect(evidence()).toMatchObject({ result: "uninspectable_holder", files: [`${database}${suffix}`] });
        }
        // Refusal leaves the unidentified holder alone.
        sudo("/bin/kill", "-0", holder);
        sudo("/bin/kill", "-KILL", holder);
        holder = undefined;
        const released = contain(GUEST_ROOT);
        expect(released.status, released.stdout + released.stderr).toBe(0);
      }

      // A protected host keeps CAP_SYS_PTRACE: it sees and stops the holder as before.
      sudo("/usr/bin/chmod", "0600", database);
      holder = await hold(database);
      const protectedHost = contain([]);
      expect(protectedHost.status, protectedHost.stdout + protectedHost.stderr).toBe(0);
      expect(evidence().terminated).toEqual([{ pid: Number(holder), file: database }]);
      holder = undefined;
    } finally {
      if (holder) attempt("/bin/kill", "-KILL", holder);
      attempt("/usr/bin/rm", "-rf", "--", root);
    }
  }, 120_000,
);
