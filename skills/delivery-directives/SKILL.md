---
name: delivery-directives
description: Use when the user says "ship it", "review it", "release it", "deploy it", or "hotfix" to authorize the repository's existing delivery workflow without duplicating its engineering mechanics.
---

# Delivery Directives

These commands are authorization shorthands. Repository instructions and the specialist skills own the engineering rules.

## `ship it`

Execute the already-agreed scope end to end without routine confirmation:

`issue/requirements -> draft PR -> implementation + focused validation -> review it -> in-scope repairs/re-review -> required exact-head checks -> final readiness verification -> merge -> cleanup -> compact report`

- Do not expand scope, bypass required checks, weaken invariants, or conceal blockers. Continue in-scope work and repair failed checks or review findings without routine owner prompts until the agreed outcome is verified or no further authorized action can progress it.
- A pending required check or other bounded external operation is not completion or a terminal blocker. If keeping the Run open is impractical, use the existing continuation mechanism when supported and within its limits. On resume or recovery, inspect the current issue, PR/head, required checks and relevant durable evidence; continue only outstanding authorized work without repeating completed side effects. If no safe supported path remains, including exhausted continuation limits, report the exact blocker and outstanding work.
- Keep iterative work draft/local where practical so intermediate RED/GREEN and repair states do not trigger full qualification unnecessarily.
- `review it` is the authoritative independent adversarial review contract; do not maintain a second review checklist here.
- Qualify the reviewed exact merge-candidate head and complete final readiness under `review it`. Review and CI may overlap on that head; reuse the source review if the head and its relevant evidence remain valid.
- Merge requires a qualifying fresh, read-only source-review PASS, all mandatory acceptance evidence, resolved and re-reviewed blocking findings, passing required exact-head CI, and a candidate mergeable against current `main`. Same-agent phase review is permitted by the authoritative review Skill; do not invent reviewer identities, require a second contributor, or bypass required GitHub rules.
- Verify the actual merged outcome and agreed acceptance evidence before reporting completion. A pending continuation is not completion. Routine completion reports answer: what changed, whether it worked, and whether the user must do anything next. Include residual risk only when material.

## `review it`

Run the fresh, read-only adversarial review phase defined by `release-readiness-review` against the current candidate. A separate reviewer/session is optional, not a merge prerequisite. Treat existing tests and implementation claims as evidence, not as the review conclusion.

## `release it`

Qualify and publish the current release candidate through the repository's established release path. Reuse exact-candidate evidence and existing publication automation; do not rebuild or rerun equivalent evidence without a concrete reason. It does not authorize production deployment.

## `deploy it`

Deploy the explicitly approved release identity through the repository's established guarded deployment path, including its preflight, post-deploy verification, and rollback behavior. It does not authorize creating a new release.

## `hotfix`

Restore a confirmed production or release-blocking failure with the smallest safe change. Preserve TDD, required qualification, review, rollback, and supported deployment paths. After stability is restored, the RCA must identify which prevention layer should reasonably have caught the defect and update the owning rule only when the lesson is reusable; do not add incident-specific ceremony by default.
