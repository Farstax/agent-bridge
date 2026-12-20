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


## Shorter execution-contract pilot

The full execution contract still applies outside the pilot. An operator can opt one
outward Workstream into the pilot by setting
`AGENT_BRIDGE_EXECUTION_CONTRACT_PILOT_WORKSTREAM` to its exact Workstream ID in the
Bridge service environment. Clearing the setting restores the ordinary full prompt.
Collect the baseline first; installing this code does not enable a pilot.

The pilot sends a full contract on a fresh session or when retained Run evidence
does not prove a previous full contract for the exact native session. It sends a
short reminder until the recorded context grows by at least 40,000 tokens since
the last full contract, with a full refresh after at most 25 Runs even when the
provider does not report context. Neither mode changes tool authority or rotates
sessions automatically.
