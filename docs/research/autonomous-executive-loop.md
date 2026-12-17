# Autonomous executive loop spike

Status: historical research prototype for issue #389, superseded by
`src/autonomousGoalRuntime.ts`. The prototype coordinator and its test-only
database adapter were removed in #1419; the production-runtime tests retain
the lifecycle invariants. This record does not authorise unattended execution.

## Result

The smallest useful boundary is a durable goal, a deduplicated successor wake,
and an ordinary Run owner. A cycle can persist evidence and create the reason
for its successor without a user message. A coordinator restart can rediscover
that successor wake and create one owning Run for it.

The prototype does not add a production scheduler, a resident worker, a schema
migration, or a Bridge-owned subagent model. Existing persistence and
`BridgeEngine.executeSurfaceNeutralTurn` remain the intended production seam.

## Lifecycle

```text
goal + constraints
      |
      v
durable wake (deduplicated key)
      |
      v
ordinary Run owner
      |
      v
provider executive + native tools/subagents
      |
      v
evidence + terminal result + successor wake intent
      |
      v
sleep / restart / rediscover wake
```

The successor wake is the important proof. Three calls from a test do not show
autonomy. Each non-terminal cycle must persist enough intent for a later cycle
to become runnable without a new user instruction.

## Boundary ownership

Agent Bridge owns goal identity, wake deduplication, ordinary Run identity,
cycle bounds, cancellation/fencing, authority inheritance, and evidence
persistence. The provider owns planning, decomposition, native subagents or
teams, parallel work, critique, and tool strategy inside its Run.

The current provider boundary already carries provider-specific session,
output-format, execution-mode, workspace, and tool-mode data. Claude uses
stream JSON for continuation work, Codex uses JSON, and Antigravity has its
own stream output handling. The spike does not flatten those protocols into a
Bridge subagent API.

On 2026-08-14 the installed CLIs were inspected in a disposable workspace:

| CLI | Observed native capability | Bridge boundary implication |
| --- | --- | --- |
| Claude Code 2.1.231 | `--agents`, `--bg/--background`, `--forward-subagent-text`, and `agents --json`; the machine-readable agent listing completed successfully | Keep agent/team topology inside the Claude Run; Bridge only owns the Run and stream protocol |
| Codex CLI 0.147.0 | `exec --json` emits JSONL and `resume` preserves a provider session | Keep planning and delegation inside the Codex session; Bridge owns session identity and Run recovery |
| Agy 1.1.13 | `--output-format stream-json`, `--agent`, and `agent`/`agents` commands are present | Preserve Agy's native agent/output contract; do not infer a shared subagent model |

The Claude agent listing returned an empty configured-agent list, which is a
valid capability result rather than evidence of a configured team. This smoke
checked the installed provider contracts without starting a model turn,
changing a provider session, or mutating production state.

## Deterministic evidence

The retired `test/autonomousExecutiveLoop.test.ts` proved the following.
The same invariants are exercised against actual receipts and Runs in
`test/autonomousGoalRuntime.test.ts` and the restart contract suite:

- one goal drives three bounded cycles;
- duplicate wake delivery creates one logical owning Run;
- a coordinator restart after successor intent preserves the next cycle;
- the maximum cycle bound produces `budget_exhausted`.

The former harness used an in-memory goal store and a fake provider executor.
The production runtime now owns these transitions with durable receipts and
shared Core Run mechanics. Installed-provider qualification remains separate.

## Persistence decision

No schema change is justified by this spike. The harness proves the required
state transition and leaves the production adapter to a later issue. A future
adapter must use the existing ordinary Run and event/receipt ownership path,
then add only the smallest durable goal/wake linkage that code inspection and
restart tests require.

## Safety and stop conditions

Every cycle has a maximum-cycle bound. A production adapter must also enforce a
Run deadline, cancellation and exact lane fencing, workspace and authority
inheritance, and provider-attempt limits visible at the Bridge boundary. It
must stop with a terminal blocked, cancelled, complete, or budget-exhausted
state. Provider-native worker counts are not a Bridge budget because they are
provider-internal.

The prototype must not become a resident autonomous worker, silently expand
permissions, create `work_items` or `work_jobs`, persist provider subagents as
Bridge entities, or introduce a second execution owner.

## Recommendation

The executive-loop hypothesis is sufficiently demonstrated to justify a
follow-up production-adapter design. Keep scheduling and schema work out of
this spike. The follow-up must first map a durable wake source to the existing
health/event receipt and `executeSurfaceNeutralTurn` boundaries, then add
restart and duplicate-delivery tests before any unattended rollout.
