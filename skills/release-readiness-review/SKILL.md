---
name: release-readiness-review
description: Use for `review it` and before merge, release, or deploy to verify the intended outcome, invariants, simplicity, and exact-head evidence.
---

# Release Readiness Review

This Skill owns `review it`. Your job is to answer two equal questions against one pinned candidate head:

1. Does this deliver the agreed outcome without breaking security, authority, or data-integrity invariants?
2. Is the resulting implementation as simple as possible?

## Phase-based independence

A qualifying review is a **fresh, read-only phase** against a pinned commit SHA. Independence separates implementation from judgement. The same agent may review its own work after explicitly ending implementation and focused validation. A separate native reviewer (with a different available provider when practical) or external reviewer is welcome when available, never mandatory.

Start by re-deriving the intended outcome, non-goals, and accepted risks from the issue and contract. Inspect the actual diff and relevant code using working repository read/search tools. Do not edit files, commit, push, merge, release, or deploy during the review phase.

Record the head-pinned verdict (`source-review PASS` or actionable findings) in a PR comment with what was inspected, any pending mandatory checks, and reviewer mode (`same-agent phase`, `separate native reviewer`, or `external reviewer`).

## What to inspect

Focus strictly on surfaces the diff can affect:

- Trace the real user or runtime path from entry point to final observable effect. Against the independently derived intent, assess whether the tests reject plausible incorrect implementations: inspect assertion strength, test boundaries and observed RED/GREEN evidence where applicable.
- Security, identity, credentials, or permission changes: verify effective authority at the final consequential operation (`actor -> authentication -> selection -> durable state -> credential -> target -> operation`).
- State, migration, install, or deployment changes: verify only the relevant transitions (fresh, existing state, restart, rollback, retry) and real runtime/artifact behavior rather than mocks alone.
- Unnecessary machinery: new flags, wrappers, registries, retry loops, duplicated owners, or code defending against speculative or accepted risks.
- Instruction or Skill simplifications: sanity-check against a few representative tasks to confirm hard invariants and required checks still trigger.

## Findings, subtraction check, and churn stop

Return `source-review PASS` unless there is a concrete violated requirement, a broken security/authority/data-integrity invariant, missing mandatory proof, or unnecessary complexity with a real maintenance or availability cost.

- **Do not block on** speculative edge cases, style nits, or accepted operational risks.
- **Subtraction check:** Before asking for new state, flags, retries, wrappers, or guards, verify whether deleting or simplifying the offending mechanism solves the defect cleanly.
- **Churn stop:** If a second review round on the same mechanism keeps exposing new coupled defects, stop patching and require simplifying or splitting the change.
- **Finding format:** State only severity, violated invariant, concrete consequence, and file/line evidence.

Any finding that requires code edits ends the review of that SHA. Fix in implementation mode, run focused checks, and run a fresh review on the new SHA.

## Qualification placement

Match proof level to the boundary the diff touches:

- **CI / automated tests:** deterministic logic, configuration serialization, and pure state transitions.
- **Pre-merge real-binary / local fixture:** required only when an irreversible authority, credential, permission, or install/migration boundary lives inside an external binary or transport that mocks cannot faithfully model (for example, testing a real HTTP client against a loopback server or a provider binary against a local write-counter fixture).
- **Post-deploy live-vendor / fleet qualification:** real external accounts, multi-host rollout, and vendor quirks that do not make merging the change unsafe.

Keep one blast radius per merge gate. Independent providers or surfaces with separate safety gates or credential availability must not block each other in one PR — split them, or keep unproved ones disabled and fail-closed with a separate issue/PR so proven slices can ship. If a pre-merge check needs credentials the qualification host lacks, qualify against a local fixture (when the boundary lives inside the binary) or split/defer that provider behind an explicit fail-closed gate rather than stalling unrelated work.

Run the read-only source review before or alongside final exact-head CI. Merge readiness requires a head-pinned `source-review PASS`, passing required exact-head CI, satisfied mandatory acceptance evidence, and mergeability against `main`. Reuse valid source reviews and checks when the SHA has not changed; never treat pending, skipped, or failed checks as PASS.
