---
name: red-green-refactor-tdd
description: Use for software changes where behavior should be reproduced first, fixed with the smallest implementation, and protected by durable regression evidence.
---

# Red Green Refactor TDD

Use red-green-refactor for behavior changes.

## Loop

1. **Red** — write or update the narrowest deterministic test that proves the desired behavior or reproduces the defect, and observe it fail for the expected reason.
2. **Green** — make the resulting system as simple as possible while implementing the agreed behaviour. Prefer removing the underlying cause, reusing an existing owner or simplifying the affected implementation over adding defensive logic. Rerun the focused test and directly affected boundary tests.
3. **Refactor** — remove unnecessary complexity introduced or exposed by the change within its scope, keeping the agreed behaviour green.

The safety invariant is observed RED before the implementation and GREEN afterwards. Separate pushed RED/GREEN commits are optional; do not create Git/CI choreography solely to demonstrate the process.

## Bugs: fix the invariant, not just the occurrence

For a defect, fix the violated invariant without generalising the requirement beyond its actual scope. Tests prove agreed behaviour, not new requirements:

- name the violated invariant;
- search sibling callers, providers, modes, transports, install paths, and equivalent implementations for the same defect class;
- repair in-scope occurrences or make the shared owner enforce the invariant;
- keep one durable canonical regression at the narrowest boundary that would catch recurrence.

## Match evidence to the real boundary

Prefer production-shaped behavior over convenient test behavior. Use broader evidence only when the contract crosses that boundary:

- external API/CLI/browser -> exercise or qualify the real request/protocol shape when mocks cannot prove it;
- timeout/network/concurrency -> inject hostile failure, non-settling operations, cancellation, retry, or race behavior as relevant;
- persistence/install/systemd/PATH/env -> exercise the effective state/runtime boundary, not only generated text;
- credentials/permissions -> prove the final effective authority, not only an earlier local check.

Do not copy production decision logic into the test oracle or assert incidental source shape when observable behavior can be exercised directly.

## Verification

Use the narrowest available executable validation during iteration: focused local tests when available, or the repository's supported focused hosted execution when local execution is unavailable (for example, connector-only agents). For hosted RED/GREEN, record the exact tested commit, selected tests, run identity and observed failure/pass; verify the failure is the intended assertion, not an infrastructure error. Widen only when the changed surface warrants it. Focused evidence never replaces required exact-head CI, which owns the full regression gate; do not routinely duplicate that suite locally or on intermediate candidate states.
