# Shared Runtime Architecture

## Status

Supporting historical description of shared-runtime seams. The [ordinary-Run architecture](overview.md) owns the current execution contract, and [memory and handoff](memory-and-handoff.md) owns current continuity.

## Purpose

The Shared Runtime provides common services consumed by conversational and unattended Run paths.

It prevents duplication while keeping product-specific domain models separate.

## Responsibilities

Shared Runtime may provide:

- provider / CLI selection
- CLI process invocation seams
- session persistence boundaries
- SQLite persistence helpers
- event and audit records
- memory access seams
- notifications
- metrics and health checks
- authentication and authorization seams
- secrets access seams
- capability registry
- diagnostics

## Dependency Direction

```text
Companion and event Run paths ── Shared Runtime
```

Shared Runtime must not depend on surface-specific runtime internals.

Product-specific concepts must remain outside Shared Runtime unless they are represented as neutral interfaces or metadata.

## Boundary Rules

Shared Runtime may know about:

- providers
- capabilities
- sessions
- notifications
- diagnostics
- generic policy metadata

Shared Runtime must not own:

- Telegram-specific conversational command behavior
- Discord-specific conversational command behavior
- Worker work item lifecycles. These are legacy database data only.
- TDD phases
- GitHub PR state machines
- merge approval state machines

## Historical Epic 11 Scope

Completed Epic 11 introduced small shared seams; the following is historical scope, not a new implementation mandate:

- minimal capability registry
- shared provider/fallback abstractions
- doctor diagnostic plumbing
- tests for scope and fallback behavior

It should not perform a broad directory move or service rename.

## Memory and Handoff Seams

The generated-summary and memory-promotion design recorded in issue #69 is superseded. Current continuity uses native sessions, bounded exact-turn handoff, scoped retrieval and existing one-time handoff state. Durable project knowledge belongs in the owning repository and Workstream context, not a generated continuity sidecar.

Shared Runtime must not own surface-specific chat behavior or engineering workflow lifecycles. Provider agents and Skills own that work.

The canonical memory and handoff architecture is `docs/architecture/memory-and-handoff.md`.
