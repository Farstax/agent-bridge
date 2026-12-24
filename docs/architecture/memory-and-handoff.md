---
status: authoritative
type: architecture
authority: canonical
implementation_status: implemented
last_validated_against: issue-544
---

# Conversation History and CLI Handoff Architecture

## Purpose

This document defines the supported continuity model for Agent Bridge.

Agent Bridge relies on provider-native sessions for same-provider continuity and retained exact conversation turns for fresh-session or cross-provider handoff. Generated compact summaries and project-memory execution paths are retired compatibility behavior and are no longer part of the runtime architecture.

## Decision Summary

The supported model is:

```text
provider-native session
  -> normal same-provider continuity

retained conversation_turns
  -> bounded one-time fresh-session handoff
  -> scoped --search for older evidence
  -> new provider-native session
```

Agent Bridge does not generate a replacement summary or silently promote assistant output into project memory as part of ordinary conversation handling.

## Continuity Sources

### Native CLI Session Memory

Native CLI session memory belongs to the provider CLI: Codex, Claude, Antigravity, Grok, Cursor, or another supported runtime.

Agent Bridge relies on the provider session identifier for ordinary continuation. A resumed invocation does not receive a repeated Agent Bridge history preamble.

### Retained Conversation Turns

`conversation_turns` are the Agent Bridge-owned cross-session evidence for a chat/thread.

They are retained as exact source turns and are used to:

- orient a provider when a fresh native session is required;
- continue work after a manual provider switch or capacity fallback;
- recover from an invalid provider session;
- support scoped older-history retrieval through `agent-bridge-context --search`;
- support bounded recent-history retrieval through `agent-bridge-context --recent`.

The fresh-session handoff is bounded by the configured context budget. The stored source turns remain available beyond that prompt window through scoped retrieval.

### Historical Summary and Memory Rows

Existing `conversation_summaries`, `project_memories`, and related historical tables may remain in databases for compatibility, audit, and safe rollback of older releases.

Current runtime continuity does not read them into provider prompts, generate new compact summaries, or write new project-memory candidates. Retiring the execution paths does not require destructive data migration.

### SOUL.md

`SOUL.md` is runtime operating context and persona policy. It is not conversation history.

## Durable project knowledge

Conversation continuity and institutional knowledge are different. Native sessions and scoped retained turns help an agent recover earlier work; they do not establish the current product contract or grant authority. Keep reusable decisions and their rationale in the owning repository's requirements, architecture/ADRs, instructions, Skills or operating documentation. Keep task progress and exact candidate evidence in issues and pull requests. Workstream-specific durable context may orient a specialist but must not duplicate or override those owners. When starting fresh or switching providers, retrieve only the relevant current documents using existing repository tools. Promote validated lessons through reviewed changes to the owning document; do not automatically promote transcripts or assistant assertions, mirror private context into OSS, or introduce a separate memory service.

## Fresh Provider Handoff

A fresh provider invocation receives one bounded handoff built from exact retained turns.

The handoff should communicate:

- user goal;
- what was done and available evidence;
- current state;
- pending or next steps;
- key context and constraints;
- how to query older retained evidence when needed.

The runtime also exposes `AGENT_BRIDGE_CONTEXT_COMMAND` when retained context is available. Supported retrieval is:

```bash
"$AGENT_BRIDGE_CONTEXT_COMMAND" --recent 20
"$AGENT_BRIDGE_CONTEXT_COMMAND" --search "<terms>"
```

The helper is scoped to the current conversation key. It must not cross chat/thread boundaries.

After the target provider persists native session evidence, Agent Bridge clears the handoff-required marker and relies on native continuity thereafter.

## Manual Provider Switching

Manual provider switching starts a fresh target provider session.

```text
set selected provider preference
clear target provider session for this chat/thread
mark handoff required
next user turn receives bounded exact-turn handoff once
persist new provider session ID
clear handoff marker
```

Agent Bridge does not compact before switching.

## Capacity Fallback

Capacity fallback uses the same handoff model as manual switching.

```text
active provider reports capacity exhaustion
select next available provider
clear target provider session for this chat/thread
mark handoff required
replay the current user update into the target provider
inject bounded exact-turn handoff once
persist target provider session ID
clear handoff marker
```

No generated-summary call, project-memory promotion, or compaction cooldown is required.

## Invalid Session Recovery

When a provider reports an invalid or unusable native session, Agent Bridge clears that session and performs a bounded fresh retry with exact retained turns. The retry must not duplicate the current turn or wrap the prompt in nested handoff blocks.

The Core surface-neutral provider router owns retry, alternate-model/provider selection and outcome reconciliation. Native provider adapters report evidence and execute the selected invocation. A provider-origin transient or invalid-session failure can spend one shared same-provider retry; the authorized alternate model does not reset that retry. Any successor after possible execution, including missing-outcome reporting, shares one inspection-first allowance. A prompt not submitted cannot spend that allowance; quota wording or stream silence never proves non-execution. Preserve the original staged answer and files when reporting fails. A proven account-wide quota rejection skips alternate models; existing capacity waits and native session authority remain unchanged.

## Context Helper

`agent-bridge-context` is an agent-facing scoped retained-evidence retrieval helper.

Supported modes are:

- `--recent <n>` for bounded recent exact turns;
- `--search <query>` for scoped older evidence;
- `--evidence [RUN_ID] --offset N` inside an active autonomous Run: list retained completed-cycle Run IDs (20 per page) or read a selected answer (1,800 Unicode code points per page). Follow the indicated offset for further pages. The exact live lane and wake receipt restrict results to this Episode and its explicitly linked direct predecessor. Missing historical predecessor links or pruned receipts do not confer access. Embedded-NUL text cannot be safely paged and is explicitly unavailable; the retained source is unchanged. The existing 2,000/8,000 continuity-projection bounds and last-eight initial evidence contract remain unchanged; earlier answers can be read as evidence, not authority.

Historical generated-summary and project-memory helper flags are not supported retrieval paths. They must not expose stored summary or project-memory contents.

The human-facing `/context` command is diagnostics only. It reports retained-turn and pending-queue status and points to the supported exact-turn retrieval path; it is not a memory browser.

## Reset Semantics

`/reset` restarts the selected provider's native session without deleting saved conversation history.

It clears:

- the scoped provider session;
- pending work for that conversation;
- working notes (scratchpad).

Retained conversation turns, display correlation metadata and historical summaries remain unchanged. The next fresh provider session uses the existing retained-context policy. Reset does not delete unrelated conversations or perform global historical-memory cleanup.

## Persistence and Data Safety

Retained turns are source evidence. Normal operation must not prune them because a generated derivative exists.

Historical summary/memory tables can remain present without being active runtime dependencies. Removing those rows or tables is a separate destructive data-migration decision and is outside issue #544.

## Non-Goals

This design does not introduce:

- generated compact-summary continuity;
- project-memory promotion from assistant output;
- hidden memory sidecars;
- vector databases or embeddings;
- a second history store;
- a replacement workflow/task queue;
- automatic destructive retention cleanup.

## Historical References

Older issue #69 and compaction roadmap documents describe the superseded generated-summary/project-memory design and remain as historical delivery records. This document is authoritative for current runtime behavior.
