---
name: release-readiness-review
description: Use for `review it` and before merge/release/deploy to adversarially test the intended outcome, real runtime journey, transitions, authority, and exact candidate evidence.
---

# Release Readiness Review

This skill owns the `review it` command. The reviewer's job is to establish whether the agreed outcome has been delivered correctly, safely and with a system that is as simple as possible. Independently challenge both defects and unnecessary complexity rather than confirming the implementer's narrative.

## Independence by review phase

A qualifying `review it` is a **fresh, read-only, adversarial phase** against one pinned PR head. Independence means **separating implementation from judgement**, not requiring a second contributor, agent, provider, model, account, or chat. The same agent that implemented the code may perform the final review, including in the same session, after explicitly ending implementation and switching to this phase; required CI need not have completed. Prefer a separate native subagent/reviewer (with a different available provider when practical) or an external GitHub-connected reviewer when readily available, but neither is mandatory.

For any qualifying review, finish implementation and focused validation, pin the candidate head, then **re-derive the expected outcome from the issue and acceptance criteria**, inspect the actual diff and relevant repository source/tests/checks using working repository read/search tools, and actively search for reasons to reject it. Never use the implementation narrative or green CI alone as a PASS. Review tools and actions are **read-only**: no edits, commits, PR updates, merges, releases, or deployments during the review, even if write-capable tools are available. No extra review infrastructure or permission system is required.

Record a head-pinned source-review PASS or actionable findings in the PR conversation or COMMENT review, with what was inspected, evidence, limits, and whether this was a **same-agent phase**, separate native reviewer, or separate external GitHub-connected reviewer. A comment from the sole maintainer is acceptable evidence of the recorded assessment, not a second human GitHub APPROVE. Never claim a separate reviewer identity when there was none.

A finding that requires mutation **ends the review phase**. Record findings first, return to implementation, repair, rerun invalidated checks and perform a fresh review of the new exact head. If real source inspection is unavailable, report the blocker rather than grant a source-review PASS. A source-review PASS with mandatory evidence pending is not a merge-readiness PASS; identify the pending evidence explicitly. Do not bypass repository merge or deployment authority.

Before reading the implementation in detail, independently restate the intended observable outcome, actor/resource/authority, and important non-goals. If that contract is wrong or incomplete, report it rather than reviewing the wrong solution more carefully.

## Adversarial review

Inspect only areas relevant to the change, but trace the real journey far enough to challenge the selected boundary:

- complete user/runtime path and affected change surfaces;
- sibling/provider/caller implementations of the same invariant;
- production-shaped external contract when local simulation cannot prove it;
- persistence, process identity, PATH/env/executable/service, installation, restart, and reconciliation where affected;
- security/identity/credential/permission path:
  `actor -> authentication -> selection -> durable state -> credential -> target -> operation`;
- incorrect product assumptions, unintended scope expansion, weakened compatibility, or hidden coupling;
- unnecessary machinery, duplicated ownership, excessive defensive behaviour, reduced availability and restrictions on legitimate functionality.

For persistent state, startup, provisioning, deployment, or reconciliation changes, explicitly select and qualify the relevant supported transitions:

- fresh state -> candidate;
- existing supported production state -> candidate;
- restart/reconcile on candidate;
- rollback after candidate has touched persistent state.

Only require transitions that the change can actually affect.

When the affected journey crosses owners or execution environments (such as host to guest, staged release to active process, or persisted metadata to service), trace the consequential handoff end to end. Distinguish requested or recorded success from the effective running state; verify the relevant actor/permissions, any required active/staged/rollback state, and downstream identity/health read-back. An upstream stage succeeding is not proof that the next owner completed its work. Keep the evidence limited to boundaries the change can affect.

Treat tests/CI as evidence. Challenge a mock, synthetic request, source-shape assertion, or helper-only test when it does not reach the consequential production boundary.

Before recording a source-review PASS, check that each mandatory acceptance criterion has a **finite, executable proof path** (automated test, bounded agent runtime check, or justified user validation). Before declaring merge readiness, confirm that the supplied evidence actually proves each mandatory criterion at the required boundary. Flag missing access, unsafe or indefinite scenarios, and mock-only claims as actionable evidence gaps; do not waive security or vendor integration requirements, or create another approval stage.

## Simplification changes

When a change reduces instructions, context, skills, or verification, prove the simplification against a small representative task set before returning PASS. Prefer existing evidence or manual fixtures: confirm required skills/capabilities and relevant checks are still selected, and compare prompt/context size or an existing proxy where available. Token or process savings count only when capability/check selection does not regress. Do not add persistent retrieval, selection, scoring, or evaluation machinery unless this comparison exposes a concrete gap that existing owners cannot address.

## Findings

Return either a head-pinned **source-review PASS** (explicitly identify any pending mandatory evidence) or actionable findings grounded in a violated requirement, unnecessary complexity with a concrete cost, or a credible material consequence. Do not block delivery on speculative risks or demand disproportionate mitigation of ordinary operational failures. Preserve explicit security, authority and data-integrity invariants. Where unnecessary machinery causes a defect, prefer its removal over additional defensive mechanisms. Each finding should contain only what makes it actionable:

- severity;
- violated invariant;
- concrete consequence;
- supporting location/evidence.

Avoid praise, style nits, generic summaries, speculative future work, or repeating CI evidence already recorded elsewhere.

A finding that requires mutation ends that review of the pinned head. The implementer repairs the issue, runs focused validation, and `review it` is rerun against the new head. Do not treat a reviewer that is simultaneously editing the candidate as the final approval.

## Qualification placement

Conduct the qualifying read-only adversarial source review before expensive final full-suite qualification by default. Review and CI may overlap on the same pinned head when useful. Final merge readiness requires both a source-review PASS and passing required exact-head CI, all mandatory acceptance evidence, resolved/re-reviewed blocking findings, and mergeability against current main. Once CI finishes, verify the exact head, assess new evidence against the acceptance contract, and revisit affected conclusions if it materially changes them; do not repeat the source review just because CI finished. A head change requires a fresh review of the new candidate and invalidates head-dependent checks. Reuse evidence that remains valid. Never treat pending, skipped or failed required evidence as a readiness PASS.

For release/deploy readiness, additionally inspect the merged delta, relevant migrations/rollback, release identity/artifact provenance, and post-release/deploy signals without reopening already-reviewed implementation work absent a concrete integration risk.

For a merged push, reuse a prior PR qualification only when the repository automation proves that the merged commit and the qualified PR candidate have identical Git trees and that the source exact-head verification job completed successfully. Commit identity and tree identity are authoritative. If the proof is missing or unclear, run the complete main or release qualification. Refresh environment-bound evidence when the host, dependency set, provider, or resource envelope changes.

Boundary evidence must cover the transitions that can fail in production. For persistent state and provisioning, include fresh setup, existing-state convergence, restart or reconciliation, rollback, interruption or retry, and a true second run when those paths are relevant. For installs, systemd, PATH, or environment changes, verify the effective process state. For expensive install or deployment work, use the smallest supported resource envelope when resource pressure affects correctness.
