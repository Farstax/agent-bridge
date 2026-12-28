---
name: scheduled-routines
description: Align with the user on an explicit future or recurring instruction, then create, inspect, update, run on demand, disable, or delete the agreed companion routine.
---

# Scheduled routines

Use this Skill when the user asks the companion to do something later or repeatedly.

A continuation is not a routine. If the user asks to cancel an existing ordinary continuation in this Workstream, use `"$AGENT_BRIDGE_OUTCOME_COMMAND" list-continuations`, then `"$AGENT_BRIDGE_OUTCOME_COMMAND" cancel-continuation ID --reason "TEXT"` for its exact pending ID. This does not stop an active Run or erase a routine; the current Run still needs its own outcome. Do not work around missing Run authority.

## Align before scheduling

Do not create a routine merely because a time or recurrence was mentioned. For non-trivial work, first use the ordinary conversation to settle:

- the exact instruction that should run;
- whether it is a normal companion Run or an explicitly autonomous Episode start;
- one-shot or recurring timing;
- timezone.

Before creating anything durable, show the final instruction and timing in a concise confirmation and obtain explicit user agreement. The provider owns this alignment conversation; Agent Bridge does not parse natural-language schedules into authority on its own.

Creating the routine is standing, revocable authority only to submit that stored instruction at the agreed times. It does not grant additional tool, provider, repository, credential, deployment, production, or consequential-action authority. Existing Run/tool rules remain authoritative.

Never infer routines from habits. Never create or modify a routine from a scheduled-triggered Run. An autonomous Cycle also must not create or broaden schedules unless a current authenticated user conversation separately authorizes it.

## Routing and fallback

A routine always runs in the conversation that created it:

- The **unified interactive conversation** (`telegram:interactive`, a configured Discord interactive surface, or a supervised outward ACP Workstream such as Desk) can fall back to another configured, available provider when a failure is safe to recover. This is capability, not a guarantee: it depends on the configured chain, provider availability and the recovery safety rules.
- If a single-provider lock (`BRIDGE_PROVIDER_LOCK`) is configured for an outward ACP surface, occurrences are constrained to that provider.

Check `AGENT_BRIDGE_SURFACE_IDENTITY` (or the `Route:` line printed by `list`/`create`) before the user confirms recurring or important work. Never move a routine between conversations on your own: the helper is scoped to the current conversation and cannot create, list or disable anything in another one. Do not copy schedules, owners or delivery targets by editing a stored routine, and do not expect `update` to change a routine's conversation: it cannot.

Autonomous routines are narrower than companion routines. They require the Telegram interactive surface (`telegram:interactive`) with first-class autonomy; Discord and outward ACP surfaces do not run scheduled autonomy.

## Routine types

Use `companion` for normal proactive work such as briefings, reminders that need reasoning, status reviews, or scheduled questions. The occurrence returns to this same companion conversation and uses its existing session, queue, provider routing and delivery.

Use `autonomous` only when the user explicitly asks to autonomously work/make progress until done or blocked. Scheduled autonomy currently requires the Telegram first-class autonomy surface. The routine wake starts the existing bounded autonomy controller; it does not create another autonomy implementation.

## Helper

Routine management is scoped mechanically to the current canonical conversation and authenticated owner. Derive the helper beside the existing context command:

```sh
ROUTINES="$(dirname "$AGENT_BRIDGE_CONTEXT_COMMAND")/agent-bridge-routines"
```

If `AGENT_BRIDGE_CONTEXT_COMMAND`, `AGENT_BRIDGE_CHAT_KEY`, `AGENT_BRIDGE_SURFACE_IDENTITY`, or `AGENT_BRIDGE_CONTEXT_DB` is unavailable, do not work around the boundary. The helper also requires `AGENT_BRIDGE_OWNER_KEY` for messaging surfaces, or `AGENT_BRIDGE_ROUTINE_WORKSTREAM_ID` for supervised outward ACP. ACP authority is bound to the persisted Workstream, not owner-wide conversation search. Continue the alignment conversation and create the routine only from a later confirmed turn where the scoped helper is available.

List this conversation's routines:

```sh
bash "$ROUTINES" list
```

Create a one-shot routine only after explicit confirmation:

```sh
bash "$ROUTINES" create \
  --name "Release check" \
  --instruction "Check the current release candidate and tell me whether it is ready." \
  --kind companion \
  --timezone "Europe/Madrid" \
  --once "2026-08-30T10:00"
```

Create a recurring routine:

```sh
bash "$ROUTINES" create \
  --name "Morning priorities" \
  --instruction "Review current work and tell me the top three priorities, prioritizing release blockers." \
  --kind companion \
  --timezone "Europe/Madrid" \
  --weekly "mon,tue,wed,thu,fri" \
  --time "08:00"
```

For explicitly autonomous work, use `--kind autonomous` and keep the stored instruction narrower than the ambient autonomy authority.

Disable, delete, update, or run only a routine returned by `list` in this conversation:

```sh
bash "$ROUTINES" disable <routine-id>
bash "$ROUTINES" delete <routine-id>
```

For a material instruction change, align on the replacement with the user first, then update the existing routine in place (same `--name`/`--instruction`/`--timezone`/`--kind`/`--once`/`--weekly`/`--time` flags as `create`, all optional — only the supplied fields change). This preserves the routine's id, creation time, and scoping:

```sh
bash "$ROUTINES" update <routine-id> \
  --instruction "Updated stored instruction, confirmed with the user." \
  --weekly "mon,wed,fri" \
  --time "09:00"
```

Treat a failed `update` as terminal for that sequence. Do not run the routine after a failed update. First report the error; for a later retry, update successfully and verify the stored routine with `list` before using `run`.

`update <routine-id> --enable` or `--disable` only changes the enabled state. Updating a fired one-shot routine's `--once` time and passing `--enable` reschedules it. Do not use `update` to widen the routine's standing authority (for example switching `--kind companion` to `--kind autonomous`) without the same explicit confirmation a new autonomous routine would require.

To run a routine's stored instruction immediately, outside its schedule (for example to test it after creating or updating it), use `run`. This does not change the routine's schedule or enabled state; it dispatches once on the scheduler's next scan, through the same conversation, delivery, and fallback path as a normal occurrence:

```sh
bash "$ROUTINES" run <routine-id>
```

## Scheduling semantics

Schedules use an explicit IANA timezone. Weekly weekdays are Monday=1 through Sunday=7 (weekday names are accepted by the helper). Each intended occurrence is claimed at most once. After restart, a recent missed occurrence may run once; stale occurrences are skipped. A one-shot routine expires after its occurrence is claimed, including when that occurrence is already stale.

Do not build or simulate cron expressions, webhook workflows, Task graphs, event buses, retry state machines, or a second execution engine in this Skill.
