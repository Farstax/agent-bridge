import { execFileSync } from "node:child_process";

export const OPENCODE_ACP_VERSION = "2.3.2";

export function resolveOpenCodeAcpCommand(env: Record<string, string | undefined> = process.env): string {
  const configured = env.OPENCODE_ACP_COMMAND?.trim();
  return configured && configured !== "opencode" ? configured : "/usr/local/bin/opencode";
}

export function assertOpenCodeAcpVersion(command: string): void {
  const output = execFileSync(command, ["--version"], {
    encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const version = output.match(/(?<![0-9.])\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?![0-9A-Za-z.+-])/)?.[1];
  if (version !== OPENCODE_ACP_VERSION) {
    throw new Error(`OpenCode ACP executable version mismatch: expected ${OPENCODE_ACP_VERSION}`);
  }
}
