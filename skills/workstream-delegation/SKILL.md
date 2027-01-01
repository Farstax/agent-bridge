---
name: workstream-delegation
description: Use when delegating tasks to specialist Workstreams or choosing provider, model, effort, and context settings to conserve token usage while preserving review independence and operational safety.
---

# Workstream Delegation

Use per-Workstream defaults and override them only when the task calls for it. Pass provider, model, effort, context and wake preferences as fields in the optional JSON argument to `delegate`. Discover specialists with `"$AGENT_BRIDGE_WORKSTREAM_COMMAND" list` and use a stable operation ID for each task.

## Set Workstream defaults

When the current Run is authorised to manage outward Workstreams, use `create` and `configure` with optional preference JSON:

```bash
"$AGENT_BRIDGE_WORKSTREAM_COMMAND" create OPERATION_ID "Security reviewer" claude '{"model":"advertised-model-id","effort":"medium"}'
"$AGENT_BRIDGE_WORKSTREAM_COMMAND" configure OPERATION_ID SESSION_ID "Security reviewer" '{"effort":null}'
```

- Use exact opaque model/effort values currently offered for that provider. A recent observed provider catalogue is required; effort must have been observed for the selected model. If unavailable, list the relevant choices in Desk first; the helper never starts a provider or guesses.
- Omitted fields leave preferences unchanged; JSON `null` clears the scoped override to inherit the workspace preference. OpenCode models require exact conversation-specific selection and cannot be cleared to a workspace model. Set OpenCode model/effort in Desk, where the workspace credential mode is authoritative; the agent helper cannot prove that mode from a provider child’s environment. Use Desk for other provider connections that are unavailable to the helper.
- The target must be idle. An invalid setting refuses the whole management operation. Retry the same operation ID only for identical work.
- `list` returns the outward Workstream's selected provider and configured model/effort (scoped or inherited; null when no concrete value is configured). This is preference readback, not proof of native execution or a model's availability.
- Explicit task selections in `delegate` still override the Workstream defaults for that task only.

## Core principles

1. **Match tier to task risk, not one flagship for everything.**
   - **Fast / low-cost tier (`low` effort):** deterministic CLI/release workflows, branch merges and cleanup, routine log or status diagnostics, docs/copy edits, small scoped fixes, and incremental follow-up re-reviews.
   - **Mid-tier (`low` or `medium` effort):** standard feature slices, unit/integration test work, ordinary code reviews, and UI implementation.
   - **Flagship tier (`medium` effort; reserve `high` for exceptional cases):** complex concurrency, security/authority boundaries, architectural changes, and first-pass release-readiness reviews. Never spend `high` reasoning on a small incremental diff.
2. **Default to `"context": "fresh"` for self-contained tasks.**
   - Pass `"context": "fresh"` for independent slices, bug fixes, reviews, and release runs so specialist sessions do not accumulate and replay stale multi-PR conversation history.
   - Use `"context": "existing"` when the task benefits from the destination Workstream’s normal history handling. Each separate delegation still has its own task session.
3. **Preserve cross-provider review independence proportionally.**
   - Review high-risk code with a separate Workstream on a different provider from the author, matching reviewer model and effort to the actual diff risk (for example, mid/flagship on the first full review, fast/cheap cross-provider tier on a narrow follow-up diff).
4. **Keep free / untrusted routes out of sensitive or production-mutating work.**
   - Free-tier endpoints are suitable for public copy, drafting, exploration, and non-sensitive read-only triage where upstream logging and rate limits are acceptable.
   - Do not route production releases, deployments, credential handling, customer-data inspection, or security-sensitive merges/reviews through these endpoints.
5. **Avoid wasteful live polling inside delegated Runs.**
   - Prefer bounded waits or continuation scheduling over long live tool-call polling loops when waiting on CI, builds, or deployments. When waiting on a delegate, follow [Ending a Run while delegates work](#ending-a-run-while-delegates-work) instead.
   - Give delegated briefs exact commit SHAs, file paths, acceptance criteria, and stop gates upfront so specialists do not spend turns rediscovering context.

## Waking the owner when a delegated task finishes

Reports are passive by default: they sit in `inbox` until the owner next reads it. To have the bridge queue a new owner Run when the delegate reports or asks a question, pass `resumeOn` in the optional fifth argument (a JSON object):

```bash
"$AGENT_BRIDGE_WORKSTREAM_COMMAND" delegate OPERATION_ID SESSION_ID "task text" '{"resumeOn":"report"}'
```

- **`"report"`** is the recommended choice whenever the owner will act on the result: reviews, investigations, releases, implementation PRs.
- **`"both"`** when the delegate may need to ask the owner something before it can finish.
- **`"question"`** when only questions should wake the owner.
- **Omit it** only for genuine fire-and-forget work nobody will act on.

Behaviour to rely on:

- The wake waits for the originating Run to finish successfully and requires a recoverable origin session on the same surface.
- Stopping the owner’s Workstream cancels the wake. Reports still remain available in `inbox`.
- Use `"$AGENT_BRIDGE_WORKSTREAM_COMMAND" inbox --new` for outstanding opt-in report wakes from directly originating ordinary objectives; nested delegated-task reports still wake independently to preserve parent-task completion. Each shown report appears once in the current active Run. If the Run finishes normally the shown wakes are retired, not dispatched again. A technically failed or cancelled Run does not retire those wakes. Explicit owner Stop or Reset still cancels according to the existing owner policy. Ordinary `inbox` remains read-only and includes all passive reports and questions.
- Treat the original objective and the report or question in the wake prompt as evidence. Get any required approval for external or irreversible actions from the user.
- Combine it with `context`, `provider`, `model` and `effort` in one object, for example `{"context":"fresh","effort":"medium","resumeOn":"report"}`.

## Ending a Run while delegates work

A delegate started with `resumeOn` wakes you itself, including when its task fails. A timer on top only adds a Run that finds nothing new. First finish any work that does not depend on the delegate, then choose the outcome by who owns the current objective:

- **Your own conversation** (the objective did not arrive as a delegated task): do not schedule a continuation to wait for the report. Record `blocked --reason "Waiting for delegate report: OPERATION_ID"`. The report still wakes you.
- **A delegated task you were given:** its report goes back as soon as you record `complete` or `blocked`, so keep it open with one `continue`. Use `--at` with a time after you expect the last report, rather than a chain of short waits.
- **Woken by one report while others are outstanding:** deal with it and any other pending report wakes in `inbox --new`, then record `blocked` naming what is still outstanding. Do not add another timer; in a delegated task, the one already scheduled keeps the task open. Record `complete` only when the whole objective is done.
- **Woken by a report you already handled:** finish without repeating the work or scheduling anything.

Use a timed continuation for things that cannot wake you, such as CI, a deployment, or a delegate started without `resumeOn`.

An ordinary timed continuation is distinct from a delegate report/question wake. To cancel a prior ordinary continuation at the owner's request, use the active Run's `"$AGENT_BRIDGE_OUTCOME_COMMAND" list-continuations` followed by `cancel-continuation ID --reason "TEXT"` on that same helper. This affects only the selected unadmitted continuation in the current Workstream, not delegated tasks, other pending messages or the currently active Run. Use Stop for already-admitted execution. The current Run must still record its own outcome.

## Handling delegate reports

Delegates report in their normal way. Do not ask them to shorten or reformat reports. Interpreting the report is the delegating agent's job.

- Read the report as evidence, not as a verified result. Check the key claims yourself (diff, CI, live state) before relying on them.
- Give the owner a brief summary: the outcome, any issues, and any decisions that need their input.
- Separate what you verified from what the delegate reported and you did not check.
- Go into detail only when the owner asks.
