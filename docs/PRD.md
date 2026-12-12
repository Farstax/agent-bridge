# Agent Bridge product requirements

## Product boundary

Agent Bridge provides remote, durable access to provider-native coding-agent
CLIs through Telegram, Discord, Slack and outward ACP (including Desk and compatible clients). It keeps conversation turns, native
provider sessions, ordinary Runs, cancellation, fallback, and safe result
delivery. Provider-owned background work remains inside the native CLI turn until
that provider reports terminal completion.

Engineering delegation follows repository-local `AGENTS.md` and installed
Skills. A user aligns with the agent, then says `ship it`. The provider agent
performs the repository work, tests, review, CI, merge, and cleanup allowed by
the local instructions and available tools.

```text
conversation → turns/history → native session → ordinary Run
→ provider agent + AGENTS.md + Skills + tools/native subagents
→ provider-native terminal completion → result
```

Unattended health and autonomous goal work uses an authenticated durable
receipt or wake followed by an ordinary owning Run. It uses the same provider
agent path. The receipt is not a job queue.

## Runtime requirements

- Provider adapters decide native invocation and session behaviour.
- The supervisor remains provider-agnostic.
- SQLite stores recoverable turns, sessions, Runs, locks, receipts, queues,
  and audit evidence; see the [continuity model](architecture/memory-and-handoff.md)
  for the distinction between retained turns and durable project knowledge.
- Cancellation and execution fences prevent late provider effects.
- Final provider results remain authoritative for persistence and delivery.
- Install and upgrade paths converge only the supported runtime services for
  the selected deployment; see [installation](INITIAL-INSTALL.md) and
  [guarded rollout](GUARDED-ROLLOUT.md).

Schema version 9 removes the obsolete Engineering Worker tables. Current
runtime code does not create, claim, or execute those records.

## Non-goals

Agent Bridge does not provide a Bridge-owned engineering workflow engine,
Worker bot, role chain, durable Task model, or generic orchestration layer.
