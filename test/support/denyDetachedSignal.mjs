// Inject a transient inability to signal one fixture child in the worker only.
import { existsSync, readFileSync } from "node:fs";
const kill = process.kill.bind(process);
process.kill = (pid, signal) => {
  const pidFile = process.env.FAKE_ACP_DETACHED_PID;
  const release = process.env.FAKE_ACP_CONTAINMENT_RELEASE;
  if (signal !== 0 && pidFile && release && existsSync(pidFile) && !existsSync(release)
      && pid === Number(readFileSync(pidFile, "utf8"))) {
    throw Object.assign(new Error("injected signal denial"), { code: "EPERM" });
  }
  return kill(pid, signal);
};
