import type { DeskCommand } from "./types";

/** Routes Desk-specific command intent to the existing transport controls. */
export async function runDeskSpecialCommand(
  command: string,
  controls: { create: () => Promise<void>; stop: () => Promise<void> },
): Promise<boolean> {
  if (command === "/new") { await controls.create(); return true; }
  if (command === "/stop") { await controls.stop(); return true; }
  return false;
}

/** Allow an explicit cancellation command without admitting a concurrent prompt. */
export function isDeskStopIntent(text: string, fileCount: number): boolean {
  return fileCount === 0 && text.trim().toLowerCase() === "/stop";
}

// Desk uses the sidebar for new Workstreams and Workspace settings for Skills. They stay in the Bridge
// catalogue and still run when typed, so other clients keep their contracts.
const HIDDEN_FROM_DESK = new Set(["/start", "/status", "/context", "/usage", "/reset", "/rotate", "/new", "/skills"]);

/** Commands Desk may offer in its own menus. */
export function deskVisibleCommands(commands: DeskCommand[]): DeskCommand[] {
  return commands.filter((item) => !HIDDEN_FROM_DESK.has(item.name));
}

/** The + sheet commands, in the agreed order; absent commands are omitted. */
/** Show the ACP-selected value when available; otherwise display Default. */
export function effectiveCommandValue(result?: { effectiveValue?: string; options?: Array<{ label: string; displayName?: string; selected: boolean }> }): string {
  if (result?.effectiveValue?.trim()) return result.effectiveValue.trim();
  const selected = result?.options?.find((option) => option.selected && !/^(?:use provider default|reset to default)$/i.test(option.label));
  return selected?.displayName?.trim() || selected?.label || "Default";
}

export const QUICK_COMMANDS: ReadonlyArray<{ name: string; label: string }> = [
  { name: "/models", label: "Choose model" },
  { name: "/effort", label: "Reasoning effort" },
];
