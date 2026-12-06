---
name: delivery-directives
description: Use when the user says "ship it", "review it", "release it", "deploy it", or "hotfix" to authorize the repository's existing delivery workflow without duplicating its engineering rules.
---

# Delivery Directives

These phrases are authorization shorthands. Repository `AGENTS.md` and the specialist Skills own the engineering mechanics.

- **`ship it`:** Execute the agreed code-delivery scope end to end without routine per-step confirmation: requirements -> draft PR -> RED/GREEN implementation and focused checks -> `review it` -> in-scope fixes and fresh review -> required exact-head CI -> merge -> branch/worktree cleanup -> compact report. Keep PRs draft during iteration. Single-maintainer merge requires a head-pinned `source-review PASS`, passing required exact-head CI, mandatory acceptance evidence, and mergeability against `main`. Does not authorize scope expansion, production deployment, or credential changes. Report what changed, whether it worked, any material residual risk, and whether user action is needed.
- **`review it`:** Run the read-only phase review defined in `release-readiness-review` against the pinned candidate head.
- **`release it`:** Qualify the merged delta since the previous release and publish the exact `main` artifact through the repository's release workflow. Reuse valid exact-SHA qualification. Does not authorize production deployment.
- **`deploy it`:** Deploy the explicitly approved release identity through the repository's guarded deployment path, including preflight, health verification, and rollback rules. Does not authorize creating a new release.
- **`hotfix`:** Restore a confirmed production or release-blocking failure with the smallest safe change while keeping TDD, `review it`, exact-head CI, rollback, and supported deployment. Record only reusable lessons in the one owning Skill or instruction file.

Pending external checks are bounded waits, not completion or terminal blockers; use supported continuations when needed and stop with the exact blocker if continuation limits or authority stop progress.
