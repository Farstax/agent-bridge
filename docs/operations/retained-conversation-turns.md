---
status: authoritative
type: operations
authority: canonical
implementation_status: implemented
last_validated_against: issue-811
---

# Retained conversation turns

This is the operator policy for retained `conversation_turns` evidence.

## Policy

- `conversation_turns` are the Agent Bridge source evidence for a conversation and successful user/assistant turns are stored losslessly; projection limits do not truncate the durable rows.
- Provider-native sessions remain the primary same-provider continuity path.
- A fresh provider with retained history receives a seed bounded to 20,000 UTF-16 units by default, including labels and truncation annotations. `BRIDGE_CONTEXT_MAX_CHARS` overrides that hard budget. Included user turns are verbatim up to 3,000 units; the latest user objective takes priority when a long report would otherwise crowd it out. The newest two assistant turns are kept in full when they fit, and earlier assistant excerpts are limited to 600 units. If an older user turn cannot fit within the total budget, it is omitted rather than cut mid-instruction. Partial and omitted history is signposted for retrieval.
- Older exact turns remain available through `agent-bridge-context --recent` and `--search`. Search matches the full retained source text while rendering bounded, match-centred snippets for hits.
- Supported runtime paths do not generate compact summaries, run manual/pre-seed/fallback compaction, or promote project memories.
- Historical `conversation_summaries` and `project_memories` rows may remain in existing databases for compatibility and audit. They are not a supported continuity input and are not regenerated.
- Normal operation, including `/reset`, does not delete retained turns. `/reset` restarts the selected provider's native session and clears pending work and working notes for the current conversation scope. Retained turns, history correlation metadata and historical summaries stay intact; the next Run uses the same fresh-session seed policy as other fresh Runs.
- There is no age-based retention period. Storage capacity pressure is the trigger for operator intervention; this policy does not add automatic pruning or a retention daemon.
- Cleanup, if ever required, is an explicit operator action. Before destructive cleanup, quiesce the affected service as appropriate, preserve a verified recoverable copy of the affected database and evidence, and record which database and rows are in scope.
- After cleanup, verify SQLite integrity (`quick_check` and `foreign_key_check`) and service health. If a safe documented cleanup procedure cannot be established, do not improvise database mutation; raise a narrowly scoped follow-up issue.

## Database and monitoring

The conversation database is the file selected by each service's `DB_PATH`; that configured path is authoritative. Before operating on a database, inventory every selected service by reading its systemd `EnvironmentFile` and `DB_PATH`, resolve the path, and check the backing filesystem with `df -P`.

Include any configured `HEALTH_DB_PATH` in the inventory while treating the health-role database as separate health state unless its schema contains conversation evidence.

The existing health `ServerPlugin` is the accepted capacity-monitoring mechanism. Before relying on an alert after a service or configuration change, verify the health monitor is enabled, the operator notification destination is configured, and the filesystem containing each selected conversation database is covered.

The operator response is to treat amber disk-space state as a prompt to inspect capacity and plan action, and red as an urgent capacity incident. Protect the database and retained evidence first; perform only an explicitly verified recovery or cleanup procedure.

## Recovery evidence

Code rollback and data cleanup are separate actions. A code rollback must not be treated as permission to delete retained rows.

Current recovery evidence should cover:

- reopening an existing database without losing retained conversation turns;
- `/reset` preserving retained turns and historical summaries across database reopen while invalidating the selected provider session;
- guarded rollout backup/integrity checks providing recoverable database copies, file/hash restoration, schema validation, and post-restore verification.

The removal of legacy compaction/project-memory execution in #544 does not perform a destructive schema migration or delete historical summary/memory rows.

## Explicit cross-conversation search

Search stays conversation-scoped by default. When the runtime has exactly one authenticated owner, it exposes an explicit `--scope owner` search. Owner scope is derived by the runtime from the authenticated surface allowlist, not accepted from prompt text, and matches only turns written with that durable owner key. Results retain their canonical surface, conversation key, timestamp, and adjacent exact turns. Legacy pre-migration rows remain available to conversation scope but are never widened into owner scope. Project scope is intentionally not implemented until Agent Bridge has a concrete project identity.


## Compact execution reminder

Eligible ordinary interactive Runs use the compact reminder by default across
providers. A fresh, changed or uncertain native session always gets the full
contract. Autonomous, verification-only and delegated Runs keep their existing
prompt posture. Compact mode requires retained terminal evidence for the exact
session. It refreshes the full contract after 25 Runs, at 40,000 tokens of observed
context growth, or after a context drop. Unknown context occupancy still has the
25-Run backstop. No mode changes tool authority or rotates sessions.

To disable it, set `AGENT_BRIDGE_EXECUTION_CONTRACT_COMPACT=off` in the Bridge
service environment and reload it through the normal service lifecycle. `0` and
`false` also disable; any other set value fails safe and logs one warning without
echoing the value. The process reads it per Run, but changing an environment file
does not change an already-running process. Unset it to restore compact mode.

For rollout monitoring, use the existing retained terminal events. Compare the
percentage of successful provider turns that reached the end without calling
their advertised outcome helper **before** any reconciliation. Omit refusals,
cancelled/failed provider turns and events with no observation. This measures
initial reporting, not verified objective completion. On the Bridge database,
open SQLite read-only and run:

```sql
SELECT COALESCE(json_extract(e.payload_json, '$.telemetry.provider'), r.bot) AS provider,
       json_extract(e.payload_json, '$.telemetry.executionContract') AS contract,
       COUNT(*) AS observed,
       SUM(json_extract(e.payload_json, '$.telemetry.outcomeMissingAtPrimaryEnd')) AS missing,
       ROUND(100.0 * SUM(json_extract(e.payload_json, '$.telemetry.outcomeMissingAtPrimaryEnd')) / COUNT(*), 2) AS missing_pct
FROM bridge_events AS e JOIN bridge_runs AS r ON r.run_id = e.run_id
WHERE e.type = 'run.completed' AND r.status = 'done'
  AND e.timestamp >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')
  AND json_valid(e.payload_json)
  AND json_type(e.payload_json, '$.telemetry.outcomeMissingAtPrimaryEnd') IN ('true', 'false')
GROUP BY provider, contract;
```

Capture a full-contract baseline with the switch off, then compare per provider.
Disable compact mode and investigate if its one-day missing rate exceeds twice
the provider's full baseline by at least five percentage points, with at least
30 observed Runs in each sample. With a smaller sample, report counts and keep
watching; no observation is not a zero missing rate. This is a rollback decision,
not an automated rollout.

The former pilot setting is ignored. Remove it from the disposable qualification
workspace through its normal service configuration after deploying this release.
