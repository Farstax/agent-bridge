# Scheduled routines

Scheduled routines let an ordinary Agent Bridge workstream create one-shot or recurring future work. The scheduled occurrence returns through the same provider-neutral Run path as an interactive message; it is not a separate job or workflow engine.

The bundled `scheduled-routines` skill owns the setup contract. Create routines through a normal companion conversation so Agent Bridge can bind the routine to the current canonical conversation and delivery surface.

## Recurring example

In the workstream where you want the report delivered, ask:

```text
Every weekday at 08:00 Europe/London, review this repository's open pull requests and tell me which ones need my attention.
```

The agent should reflect back the exact instruction, recurrence, time, and IANA timezone, then obtain explicit confirmation before creating the routine.

## One-shot example

```text
Tomorrow at 14:00 Europe/London, remind me to review the release candidate and include the current test and CI state.
```

Again, the routine should be confirmed before creation.

## Opt-in repository maintenance templates

These are examples to copy into the companion Workstream that owns the repository, not routines that are installed or enabled automatically. Start with one weekly routine, stagger the days if using several, and replace `Europe/London` with your actual IANA timezone and a convenient local time. Confirm the intended repository, bound Workstream, exact stored instruction, recurrence, and timezone with the agent before it creates anything.

The templates stop at a report or at most one draft pull request per occurrence. Creating a routine does not grant new repository, tool, provider, credential, merge, release, deploy, or production authority. Normal Run safety and approval rules still apply. If the agent lacks access, cannot prove a safe fix, or finds work already in progress, it should report the finding rather than expand its authority or open a duplicate PR.

### Dead-code and unused-export sweep

Suggested: Fridays at 09:00.

```text
Set up a weekly companion routine for this repository, Friday at 09:00 Europe/London. Ask me to confirm the exact instruction, repository, Workstream, and timing before creating it.

On each occurrence, inspect current main and recent merged changes for dead code or unused exports. Verify actual callers and public contracts before removing anything. If there is a small, proven-safe removal, run the affected focused tests and typecheck on an isolated branch and open at most one draft PR with the evidence. If uncertain, report candidates and why they need review instead. Do not delete public contracts, interfere with other branches or duplicate existing work. Stop at the draft or report; never mark ready, approve, merge, release, deploy, change credentials or production.
```

### Flaky-test and CI hygiene triage

Suggested: Mondays at 09:00.

```text
Set up a weekly companion routine for this repository, Monday at 09:00 Europe/London. Ask me to confirm the exact instruction, repository, Workstream, and timing before creating it.

On each occurrence, review recent CI failures, flaky tests, skips and slow checks. Distinguish recurring failures from one-off infrastructure instability, reproduce a candidate fault where practical, and identify its cause. For a clear minimal fix, run focused verification on an isolated branch and open at most one draft PR with the observed evidence; otherwise report actionable findings and remaining uncertainty. Do not hide failures, weaken acceptance, interfere with other branches or duplicate existing work. Stop at the draft or report; never mark ready, approve, merge, release, deploy, change credentials or production.
```

### Documentation drift check

Suggested: Wednesdays at 09:00.

```text
Set up a weekly companion routine for this repository, Wednesday at 09:00 Europe/London. Ask me to confirm the exact instruction, repository, Workstream, and timing before creating it.

On each occurrence, compare recent merged PRs and actual current main against the relevant owning README, docs and Skills. Identify stale instructions, broken references or documentation that contradicts observed behaviour. For clear drift, make minimal corrections in the existing owning document on an isolated branch, verify links and examples where practical, and open at most one draft PR with the source evidence. Otherwise report the discrepancies. Do not invent contracts, modify other branches or duplicate existing work. Stop at the draft or report; never mark ready, approve, merge, release, deploy, change credentials or production.
```

Use the ordinary `companion` routine type on supported interactive and ACP Workstreams; these templates do not require scheduled autonomy or any external cron job.

## What remains attached to the workstream

A companion routine records the canonical conversation context needed to re-enter the same workstream. When the occurrence becomes due, Agent Bridge creates the ordinary interactive turn and uses the existing provider selection, session, persistence, cancellation, and delivery path.

For Telegram topic workstreams, this means the scheduled result returns to the topic rather than only to the containing group. For Discord, it returns through the bound Discord conversation. For supervised outward ACP (including Desk), the existing worker admits the occurrence into the same Workstream queue, even with no client connected, and the result appears in its retained history. A routine never interrupts or augments an active Run. Archived or missing Workstreams cannot admit routine work. Only companion routines are supported on ACP.

## Inspecting routines

The `scheduled-routines` skill uses the installed `agent-bridge-routines` helper for durable create/list/update/delete operations. Prefer asking the agent to inspect or change a routine from the bound workstream rather than creating an unrelated operating-system cron entry.

Do not use external cron as a substitute for a companion routine when you need Agent Bridge conversation identity, provider continuity, or normal Run semantics.
