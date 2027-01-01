---
name: red-green-refactor-tdd
description: Use for software changes where behavior should be reproduced first, fixed with the simplest resulting implementation, and protected by durable regression evidence.
---

# Red Green Refactor TDD

Use observed red-green-refactor for behavior changes.

## Loop

1. **Red:** Derive the smallest sufficient set of deterministic tests from the agreed acceptance criteria, not the proposed implementation. Reproduce the defect or missing behavior at the narrowest consequential boundary. Challenge whether plausible incorrect implementations could pass, using targeted counterexamples or mutations when consequential test effectiveness remains uncertain. Observe the tests for missing or incorrect behavior fail for the expected behavioral reason.
2. **Green:** Implement the agreed behavior with the smallest, simplest resulting code. Prefer removing the cause or reusing an existing owner over adding flags, wrappers, or defensive guards. Larger diffs are justified only when net system complexity decreases. Rerun the focused test and directly affected boundary tests.
3. **Refactor:** Remove unnecessary complexity introduced or exposed inside the current scope while staying green.

Separate pushed RED/GREEN commits are optional. Do not create Git or CI choreography merely to show the process.

## Bugs and sibling paths

- Name the violated invariant and fix the shared owner when one exists.
- Check directly related callers for the same bug. If sibling fixes pull in separate modules or significantly widen the PR, log a follow-up issue instead of expanding scope unless it is an active security or data-corruption defect.
- Give each invariant one durable test owner. Assert observable behavior rather than source shape when possible; do not copy production logic into test oracles or mock the behavior being proved.

## Generated lifecycle tests (conditional)

For consequential durable or concurrent state-machine changes, consider bounded deterministic generated action sequences when interactions or reorderings can violate an invariant that isolated examples may miss. Exercise the actual owning API and SQLite/process boundary, with controlled interleavings and an oracle derived independently from the agreed invariant or relevant model, not implementation logic. Reuse the existing test runner and fixtures; record the seed and failing action sequence, reduce discoveries to a small durable regression, and keep concrete restart, crash and external-effect tests where generation cannot prove them. No blanket generation requirement or new framework.

## Verification

Use focused local tests during iteration, or the repository's supported focused hosted run when local execution is unavailable (recording commit SHA, selected files, run ID, and observed failure/pass). Exact-head CI owns the full regression gate; do not routinely run the full suite on every intermediate edit.
