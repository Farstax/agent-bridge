import type { Workstream } from "./types";
import { isWorkstreamRunActive } from "./workstreamState";

/** Shared starter prompt for the Workstream menu and empty new-Workstream view. */
export const WORKSTREAM_SETUP_PROMPT = [
  "Let's set up this Workstream.",
  "First read .agent-bridge/context/shared/README.md (if present) and check whether this Workstream already has its own README.md under .agent-bridge/context/workstreams/<this-workstream-id>/.",
  "Do not repeat questions already answered in shared/README.md. If this Workstream's README.md already exists, review and propose updates with me instead of starting from scratch.",
  "Otherwise, interview me one question at a time (8 questions max) covering:",
  "1. Mission in one sentence",
  "2. Tasks this Workstream owns, plus non-goals and what it must never do",
  "3. Sources to read on demand (do not duplicate shared/ or repo docs)",
  "4. What needs explicit owner approval or escalation",
  "5. Review model: whether it needs a separate fresh-context reviewer, and the pass/revise/block checklist (no bare 1-5 scores)",
  "6. How we verify work is actually done (evidence, not opinion)",
  "7. Optional schedule (record only; do not create any scheduled routine until I explicitly confirm)",
  "8. Default model, effort and context posture",
  "Once answered, write or update this Workstream's README.md. Treat README.md strictly as reference context, never permission or authority.",
  "If this Workstream's output is subjective (writing, comms, design), ask afterwards whether I want to add 2 good examples and 1 bad example with why in examples.md, and keep a concise wrong / why / rule lessons.md when I correct your work.",
].join("\n\n");

export interface WorkstreamSetupGuardInput {
  current: Workstream | null | undefined;
  deskReady: boolean;
  busy: boolean;
  sessionActionPending: boolean;
  earlySend: boolean;
  currentSending: boolean;
  draft: string;
  fileCount: number;
}

/** Explain why starting the setup interview would be unsafe or clobber user state. */
export function workstreamSetupUnavailableReason(input: WorkstreamSetupGuardInput): string {
  if (!input.current) return "Select a Workstream first.";
  if (!input.deskReady) return "Setup is unavailable until Desk is connected.";
  if (isWorkstreamRunActive(input.current) || input.currentSending) {
    return "Stop or finish the current Run before running setup.";
  }
  if (input.busy || input.sessionActionPending || input.earlySend) {
    return "Finish the current action before running setup.";
  }
  if (input.draft.trim().length > 0 || input.fileCount > 0) {
    return "Send or clear your draft before running setup.";
  }
  return "";
}
