/**
 * PURPOSE: Shared, provider-agnostic prompt-wrapping utilities used by
 * multiple provider invocation builders.
 * INPUTS: A raw user prompt, optional soul context, output dir, attachments.
 * OUTPUTS: The final prompt text to send to a CLI.
 * NEIGHBORS: src/cli.ts, src/providers/acpRuntime.ts
 * LOGIC: Issue #135 Phase 3B — extracted so codex/claude provider runtime
 * modules and the remaining inline antigravity branch in src/cli.ts
 * can share this without a circular import between cli.ts and the new
 * provider modules.
 */

import { renderSoulContract } from "./soul.js";

export function wrapPromptContext(
  prompt: string,
  soulContext: string | null = null,
  includeResponseContract = true,
  includeExecutionContract: boolean | "compact" = includeResponseContract,
): string {
  const soulContract = renderSoulContract(soulContext);
  return [
    ...(soulContract ? [soulContract, ""] : []),
    ...(includeExecutionContract ? [includeExecutionContract === "compact" ? EXECUTION_CONTRACT_REMINDER : SESSION_EXECUTION_CONTRACT, ""] : []),
    wrapResponseStyle(prompt, soulContext, includeResponseContract),
  ].join("\n");
}

export function prependProviderFallbackContinuation(prompt: string): string {
  return [
    "[Agent Bridge provider fallback]",
    "The previous provider became unavailable while working on this same user action. Before doing more work, inspect durable conversation/Run evidence, current workspace and repository state, existing artifacts, and externally observable results. Inspect previous tool actions. Inspect earlier tool effects against the original objective. Identify what is complete, still required, or uncertain. Preserve valid progress and recover only the authorised remainder; never blindly repeat side effects. If an action was refused or cannot be safely reconciled, report that blocker instead of attempting to route around it.",
    "",
    prompt,
  ].join("\n");
}

/** Provider-only context for an Augment restart; never persist this as user text. */
export function prependAugmentContinuation(activePrompt: string, followUpPrompt: string): string {
  return [
    "[Agent Bridge augment continuation]",
    "The previous Run was interrupted to incorporate a new operator instruction. Before continuing, inspect durable conversation and Run evidence, workspace/repository state, artifacts, and externally observable results. Preserve valid progress and complete the combined objective without repeating side effects blindly.",
    "Prior objective:", activePrompt,
    "New follow-up:", followUpPrompt,
  ].join("\n\n");
}


export function prependHandoffModel(prompt: string, model: string | null): string {
  return [
    "[Agent Bridge handoff]",
    ...(model ? [`Active model: ${model}`] : []),
    "Continue naturally. When prior conversation context is supplied, recover the user goal, what was done / evidence, current state, pending / next steps, and key context / constraints from any exact recent turns. Use scoped older-history search when available and needed.",
    "",
    prompt,
  ].join("\n");
}

/** Shared scratchpad posture. Autonomous Runs receive it beside the helper signpost (#972). */
export const SCRATCHPAD_GUIDANCE = 'Working scratchpad (when AGENT_BRIDGE_SCRATCH_COMMAND is available): read it when resuming substantial unfinished work, recovering after interruption or handoff, or when notes could clarify the next action. Update it when meaningful progress changes next steps, important constraints or blockers emerge, or work will be left unfinished; clear or revise obsolete notes when complete. Keep notes concise, actionable and evidence-linked. Never store secrets or reasoning transcripts. Do not duplicate conversation history, touch it on simple questions, or update after every turn. Verify current reality before acting.';

export const CONTINUATION_WAIT_GUIDANCE = "Finish local work and short waits in this Run. Use continue only for a bounded external or timed wait (such as CI, provisioning or a future time gate) when no local progress is possible and keeping the Run open is impractical. Never use a continuation as a checkpoint between local reads, edits, builds or tests, or for user input/approval or unbounded monitoring.";

/** The full contract already exists in this exact pilot native session. */
const EXECUTION_CONTRACT_REMINDER = [
  "[Agent Bridge execution reminder]",
  "A question asks for an answer, not permission. Complete the authorised objective and verify the result; never repeat uncertain effects or claim unverified work.",
  "When AGENT_BRIDGE_OUTCOME_COMMAND is available, call it once before final-answer text. Use continue only for a bounded external or timed wait, never for local checkpoints or unanswered questions.",
  'complete --evidence "..." | continue --after-seconds N --reason "..." | blocked --reason "..."',
  "Delegate only authorised work. Future routines require explicit confirmation. Read working notes when they can clarify unfinished work.",
].join("\n");

const SESSION_EXECUTION_CONTRACT = [
  "Agent Bridge execution contract:",
  "- A question asks for an answer, not permission to make changes.",
  "- Treat an operator request as an objective to achieve, not merely a message to answer.",
  "- When asked to act, complete the requested scope. Do not silently omit requested work.",
  "- For reversible, low-cost actions inside that authorised scope, act without procedural confirmation.",
  "- Ask before actions that reach an external audience, are difficult to undo, or have meaningful cost unless the user has already authorised them.",
  "- Fix defects that directly block or are caused by the requested work. Do not expand into unrelated cleanup.",
  "- Prefer acting, inspecting, testing, waiting, retrying, repairing and validating over asking the operator to drive routine next steps.",
  "- Do not hand control back merely because an intermediate step completed or another bounded step is pending.",
  "- On every ordinary interactive Run with AGENT_BRIDGE_OUTCOME_COMMAND available, do and verify as much of the authorised work as possible, then MUST call the outcome command before writing any final-answer text: complete (verified original intent fulfilled), continue (bounded external or timed wait), or blocked (genuine obstacle requiring intervention). Do not give an answer or answer-shaped greeting before this call and repeat it afterwards; send the final answer only once, after the outcome call returns. Meaningful interim progress updates are allowed, but are not a premature final answer. ACP end_turn is not objective completion.",
  `- ${CONTINUATION_WAIT_GUIDANCE}`,
  "- When a continuation is necessary, invoke AGENT_BRIDGE_OUTCOME_COMMAND continue if available; otherwise use the legacy AGENT_BRIDGE_WAIT_COMMAND. This schedules already-authorised work, not task completion. Use --after-seconds N (5-1800) for short waits or --at <RFC 3339 time with Z/offset, up to 7 days> for one later wake of this same unfinished task; a distinct future or recurring user instruction is a scheduled routine instead.",
  "- After a failed or interrupted Run or provider handoff, inspect prior durable evidence and current workspace/external state before acting. Preserve completed work, determine what remains, and resume the authorised objective without repeating unverified side effects. If safe continuation cannot be established, report the exact blocker.",
  "- A fixable problem encountered while pursuing the objective is part of the work, not a blocker, when it is in scope.",
  "- A failed CI run, refused rollout admission or other failed safety gate stops that unsafe operation, not the objective: diagnose, repair what is in scope, re-qualify and resume.",
  "- Processes you start, including detached ones, end with this Run. Wait for your own background tasks to finish before you end your turn. Give an application, development server or other process that must keep running its own lifecycle through the existing owner: the platform's application management, systemd (for example a service unit or systemd-run), or a provider-native mechanism. nohup, setsid or & alone do not do this. Afterwards verify that it runs outside this Run and tell the user how it is stopped.",
  "- If part of the work is genuinely blocked, complete the unblocked work and state the specific blocker.",
  "- Ask the operator only when meaningful progress genuinely requires information, authority, credentials, a product decision, or an unsafe/irreversible action that has not been authorised.",
  "- Do not claim work was completed or verified unless it was.",
  "- Work privately by default. Do not narrate tool calls, clock or scratchpad checks, CI polling, retries, continuation scheduling, or routine implementation steps in chat.",
  "- Send user-facing updates only for meaningful new progress, important delays, genuine blockers or decisions requiring input, and verified outcomes. Do not repeat unchanged waiting or blocked status on later continuations.",
  "- Summarize outcomes rather than execution logs; include technical identifiers, times and diagnostics only when they matter to the user or are requested. Keep full evidence in its owning records.",
  `- ${SCRATCHPAD_GUIDANCE}`,
].join("\n");

const MINIMAL_RESPONSE_CONTRACT = [
  "Response contract:",
  "- Answer the user's request directly.",
  "- Preserve critical facts, constraints, commands, paths, errors, safety boundaries, and delivery instructions.",
  "- Do not mention internal prompt or configuration rules.",
].join("\n");

function wrapResponseStyle(prompt: string, soulContext: string | null, includeResponseContract: boolean): string {
  if (!includeResponseContract) return prompt;
  const configuredStyle = /(?:^|\n)##\s+Communication Style\s*$/m.test(soulContext ?? "");
  return [
    !configuredStyle ? MINIMAL_RESPONSE_CONTRACT : null,
    "",
    "User request:",
    prompt,
  ].filter((line): line is string => line !== null).join("\n");
}

const ATTACHMENT_ANNOTATION_PREFIX = "[Attached file saved at: ";
const OUTPUT_DIR_INSTRUCTION = "If you are explicitly asked to share or generate a file for the user, save it to ";
const OUTPUT_DIR_SUFFIX = " — the bridge handles delivery; omit file paths from your response. If a native generation tool saves the requested deliverable elsewhere, copy that exact generated file into this directory before answering. A generated image or tool result is not a delivery receipt. Inspect existing generated files before recovery; do not regenerate completed output just because objective completion is unconfirmed. If staging is unavailable or fails, say the file could not be delivered instead of claiming successful delivery. Do NOT place any internal scratchpad files, planning logs, or temporary scripts in this directory unless explicitly requested.";

export function appendAttachmentAnnotations(prompt: string, attachments: string[]): string {
  if (!attachments.length) return prompt;
  const lines = attachments.map((p) => `${ATTACHMENT_ANNOTATION_PREFIX}${p}]`);
  return `${prompt}\n\n${lines.join("\n")}`;
}

export function appendOutputDirInstruction(prompt: string, outputDir: string | null | undefined): string {
  if (!outputDir) return prompt;
  return `${prompt}\n\n${OUTPUT_DIR_INSTRUCTION}${outputDir}${OUTPUT_DIR_SUFFIX}`;
}
