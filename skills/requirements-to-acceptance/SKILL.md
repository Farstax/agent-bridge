---
name: requirements-to-acceptance
description: Use when turning product requests, bug reports, or ambiguous asks into a short observable contract, simplest baseline, accepted-risk boundary, acceptance criteria, and verification plan.
---

# Requirements To Acceptance

Use before coding when a task is ambiguous, user-facing, security-sensitive, operational, or crosses module boundaries. Skip for trivial one-line fixes.

## Define the contract

Inspect the relevant current implementation first so assumptions match live code. Keep the contract short and limited to decisions that change implementation:

1. **Observable outcome:** What the user or system sees when done.
2. **Simplest baseline first:** Name the existing owner and state the smallest working change (including reuse, deletion, or doing nothing in code). Justify any additional state, flag, wrapper, or abstraction by naming the exact requirement that the baseline fails.
3. **Non-goals and accepted risks:** Explicitly list out-of-scope items and ordinary operational failures we accept without adding defensive machinery, retry loops, or containment.
4. **Acceptance criteria and proof method:** Define the smallest sufficient set of observable scenarios that distinguish the intended outcome from current behavior and plausible incorrect solutions. Cover successful and prohibited outcomes and affected invariants, pairing each with an executable proof path:
   - **A (Automated, preferred):** Deterministic unit, integration, or browser test at the real boundary.
   - **R (Agent runtime):** Bounded check against an identified environment with observable read-back.
   - **U (User validation, exception):** Owner observation only when an agent cannot establish it; state why.
5. **Security and authority (only when relevant):** For auth, identity, credentials, permissions, or destructive lifecycle changes, trace `actor -> authentication -> selection -> durable state -> credential -> target -> operation` and prove effective authority at the final consequential operation.

## Challenge material decisions

Before implementing a consequential architectural decision (new ownership, irreversible authority, concurrency/rollback semantics or competing designs with a material tradeoff), independently challenge the proposed decision against the outcome, simplest viable alternative, accepted risks and intended proof. Prefer a brief read-only review by an existing reviewer when independent judgement materially helps; otherwise separate this judgement from design in a fresh review phase. Resolve concrete findings and record the decision and rationale in the existing issue or PR. This is not an additional approval gate, does not replace exact-head source review, and is unnecessary for routine fixes or behavior-neutral changes.

## Selective delegation

Default to one agent. Delegate only when independent execution, specialist expertise, or independent judgement materially benefits the outcome. Use existing native subagents or Workstreams as appropriate.

Give each delegated task a proportionate brief: objective, deliverable, relevant context and constraints, scope (including write ownership), and observable acceptance criteria. The delegating agent remains accountable for integration and verification. Parallelise independent work, not conflicting changes; do not introduce coordination machinery merely to divide work.

## Practical guardrails

- **Side-effect recovery:** For work that can be retried, resumed, or redelivered, do not blindly repeat uncertain irreversible external actions. Reuse the existing recovery or idempotency owner rather than adding a new framework.
- **Scope and slicing:** Target one owning subsystem per PR. If a task spans multiple coupled state machines or looks likely to exceed roughly 500 to 800 production lines (outside pure deletion), split it into sequenced, independently mergeable slices.
- **Questions:** Ask the owner only when a missing answer makes implementation unsafe or materially changes product intent. Otherwise state the assumption and continue.
