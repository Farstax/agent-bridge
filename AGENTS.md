# Agent Bridge: Repository Instructions

## Engineering philosophy

Make the system **as simple as possible** while delivering the agreed outcome. Prefer removal, reuse, consolidation, native CLI capabilities, and existing owners over adding code.

Preserve explicit security, authority, and data-integrity invariants. Accept ordinary operational risks unless the requirement explicitly asks to prevent them. Larger diffs are justified only when net system complexity decreases.

## Architecture: native CLI first

Agent Bridge coordinates native agent CLIs; it is not a competing agent runtime.

- Prefer provider-native reasoning, tools, skills, subagents, and execution.
- Bridge owns cross-provider durable concerns the CLIs cannot: Run identity and ownership, routing and failover, restart reconciliation, cancellation and fencing, delivery, idempotency, and mechanical safety boundaries.
- Add code only for those concrete boundaries. Otherwise prefer instructions, Skills, or deletion.
- Keep Telegram, Discord, HTTP, CLI, and UI transports thin. Delete obsolete code, config, tests, and docs when a simpler owner replaces them.
- Introduce an abstraction only when the existing owner cannot satisfy a concrete requirement as simply.

## Technical invariants

### Repository-grounded implementation explanations

For questions about how this repository works or other implementation-specific behavior, inspect the relevant implementation source with the active provider's native repository/search/file tools before describing it. Prefer verified implementation over plausible inference, and use retained conversation context only to locate likely areas, not as evidence for current implementation. If the relevant source cannot be inspected, state that limitation.

- **Shared execution ownership:** Communication adapters translate and deliver; Bridge Core admits, executes, coordinates, and recovers. Telegram, Discord, Slack, and outward ACP share one durable queue (`pending_messages`), busy-message policy (`src/busyMessageMode.ts`), lane fencing, provider routing, and execution-capacity coordinator. `BridgeEngine.recoverPendingQueue()` owns queue claiming, ordered drain, and retirement across all surfaces. A user-facing Stop clears pending work and cancels the active Run; ACP `session/cancel` cancels the active request only (interrupt mode preserves its replacement message). Outward ACP busy-message handling is opt-in (ADR-005); legacy ACP v1 clients keep fail-fast busy.
- **Provider-owned completion:** Ordinary Claude and Agy Runs delegate provider-owned background/task completion to the provider CLI. Do not add a second provider-task lifecycle in Bridge. Codex stays unchanged until it exposes an equivalent native completion boundary. Keep messaging typing indicators refreshed while an invocation is active.
- **Provider qualification:** The invoked executable and its `--version` output are authoritative. Run bounded provider qualification only when a runtime version or provider contract changes, or on explicit request.
- **Sensors:** Deterministic observation-only checks (`/sensors` or scheduled routines). No sensor daemon, database, scheduler, registry service, or event bus.
- **CLI effort:** Supported levels are `low`, `medium` (default), `high`, `xhigh`, `max`. Codex uses `model_reasoning_effort`; Claude routes through ACP `effort`; Agy treats effort as unsupported/no-op.

## Project knowledge

Use [the documentation index](docs/README.md) to locate product and architecture contracts, historical decisions and operating guidance before working outside familiar code. Repository documentation is the shared durable project knowledge; retained turns are evidence, not a substitute. When an owner decision changes a contract or a reusable lesson is missing, update its existing authoritative document or Skill through normal review. Do not copy private operational context or raw conversations into public OSS. Current behavior and release state still require source or runtime evidence.

## Workflow and Skill ownership

The shared Skills own repeatable engineering process. Do not duplicate their rules here:

- `skills/requirements-to-acceptance/SKILL.md`: contract, simplest baseline, accepted risks, and proof plan.
- `skills/red-green-refactor-tdd/SKILL.md`: observed RED/GREEN implementation and bounded invariant checks.
- `skills/release-readiness-review/SKILL.md`: authoritative `review it` source and readiness review.
- `skills/delivery-directives/SKILL.md`: `ship it`, `review it`, `release it`, `deploy it`, and `hotfix` authorization.
- `skills/systematic-debugging/SKILL.md`: root-cause diagnosis when the cause is unknown.
- `skills/code-simplification/SKILL.md`: targeted behavior-preserving simplification on request.
- `skills/git-sandbox/SKILL.md`: isolated worktrees for substantial work.
- `skills/engineering-retro/SKILL.md`: explicit retrospectives across completed work.

## Verification and CI

- **Agent-facing command help:** Every new agent-facing command, CLI or helper must support standalone `--help` and `-h` (including applicable subcommands), print accurate usage with arguments and flags, exit successfully, and be checked without credentials, Run context or side effects. Preserve protocol-only entry points and literal data or passthrough arguments.

- **Focused iteration:** Run targeted local tests during implementation. Keep PRs draft during iteration where practical.
- **Local full pack:** `npm run qualify:local` runs `scripts/qualify-local.sh` (full tests, typecheck, architecture lint) with no network or credentials.
- **Hosted PR CI:** Runs the same pack as four ordinary Vitest shards, a dedicated real nspawn/OOM job, and typecheck/architecture lint, plus the release workflow’s non-publishing extracted-archive smoke; required `Test & Typecheck` fails closed unless all succeed.
- **Main and releases:** Release Artifact qualifies `main` once and emits the immutable release archive. A merged push may reuse PR qualification only when automation proves identical Git trees and a passing source `verify` job.
- **Formal models (conditional):** Consult `docs/formal/TRANSITION-MAP.md` only when changing core durable or concurrent lock, claim, receipt, continuation, ownership-fence, or rollback state machines. Update affected TLA+ models and run bounded TLC only for those changes; never as a routine PR gate.
- **Tests:** Follow `test/AGENTS.md`. Assert observable behavior, not source shape or prose wording.

## Production and host safety

- **Host filesystem hygiene:** Follow `docs/operations/host-administration.md`. Clean up disposable files you create; manage releases, logs, databases, and service state only through their owning lifecycles.
- **GitHub CLI:** Uses `GH_TOKEN` from `~/.secrets/GITHUB_TOKEN.TXT`. Verify identity before GitHub mutations.
- **Exact-release deployment:** Preserve unrestricted passwordless sudo for the runtime/coding-agent account (back up and verify with `visudo -cf` before any sudoers edit). Deploy through `sudo agent-bridge-deploy --release agent-bridge-<commit>.tar.gz` with `--approval production-approval.json` or a root-owned `0600` `--owner-request owner-deployment-request.json`. Keep `/usr/local/libexec/agent-bridge-*` private and root-owned. Fail closed on identity, provenance, backup, rollback, or active-state ambiguity.
- **Service restart safety:** Never run direct `sudo systemctl restart agent-bridge-<bot>` from inside an active bot session. Use `sudo -n /usr/local/sbin/restart-agent-bridge`.
- **Worktree cleanup:** After merge, the merging agent removes merged worktrees and feature branches where safe and prunes stale worktrees.
- **Retained context:** `AGENT_BRIDGE_CONTEXT_COMMAND` (`--recent 20`, `--search "<terms>"`) is read-only retrieval, never durable project memory.
- **Prompt optimization:** `npx tsx scripts/optimize-prompt-loop.ts --passes 4` prints candidates only without editing source.
