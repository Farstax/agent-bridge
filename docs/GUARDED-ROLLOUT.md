# Guarded production deployment

The only operator-facing deployment path is the root-owned `agent-bridge-deploy`
deployer. The old stage/activate/restore/authorization/acceptance commands are
private implementation details and are not an alternative runbook.

## Deployment inputs

For the first release containing Workstream collaboration (#1350), existing
standalone installations require the [one-time native actor authority upgrade
preflight](INITIAL-INSTALL.md#one-time-native-actor-authority-transition-1350).
Older installer-generated units may need manual convergence before activation;
Platform-managed workspaces retain their own configuration owner. A successful
release upgrade alone is not evidence that collaboration authority converged.

```bash
sudo agent-bridge-deploy \
  --release agent-bridge-<commit>.tar.gz \
  --approval production-approval.json
```

An authenticated repository-owner request can authorize the same operation
without a manually prepared approval file:

```bash
sudo agent-bridge-deploy \
  --release agent-bridge-<commit>.tar.gz \
  --owner-request owner-deployment-request.json
```

An explicit deployment instruction from the repository owner authorizes
deployment of the resolved exact target. Do not add a second approval boundary.
The protected request file is root-owned, mode `0600`, and binds supplied
repository/owner audit metadata, authenticated principal, request reference,
validity window and target commit. The deployer structurally validates this
metadata and its internal owner/repository consistency, but does not contain a
repository allowlist. The deployment environment or Platform decides which
release source is authorised for its appliance. The deployer automatically creates the mode-`0600`
target-bound approval record before handing off to the existing guarded flow.

The `--approval` form remains supported during transition for older automation;
it is an alternative input, not a second gate after an owner request.

Before any selected service is stopped, the rollout prunes only proven terminal
evidence and backup sets beyond the five newest, then admits the remaining
transaction. Admission adds a post-checkpoint database backup, the same size again for the
restore temporary, WAL checkpoint slack, an extra copy when a legacy health
database is relocated, 16 MiB of evidence, any host-component bytes still
required by the target release, and a 256 MiB safety reserve. If that total
exceeds the smallest available filesystem among the backup directory, log
directory and database directories, the rollout stops before containment and
leaves the running services in place. An attached credential or host-component
installer may still apply its own later check. Those checks do not replace
this pre-stop decision.

The release archive is the single release identity. It contains the runtime,
dependencies, migration code, exact commit/tree manifest, and embedded
`qualification-evidence.json`. The approval is mode `0600` and binds only
environment, target commit, release SHA-256, approval reference and expiry.

The deployer computes the archive SHA itself, validates the manifest and every
payload hash/size/type/symlink, checks the embedded qualification metadata, and
compares the result with the approval. It does not accept component-helper
hashes, an external evidence file, a secondary bundle, or legacy identity flags.

## Approval boundary

Normal delivery has one exact-head merge approval. An explicit deployment
instruction from the repository owner authorizes the resolved exact target; the
release archive and its embedded qualification evidence must still be generated
and verified before deployment, but those checks are verification rather than a
second human approval gate. The legacy approval-file input remains available
for transition.

The owner-generated authorization authorises the complete guarded command: validation,
immutable staging, preflight, containment, backup, migration, reconciliation,
pointer activation, restart and acceptance. Do not request fresh approval
between successful phases, and do not require a separate manual preflight
backup, database inspection, helper invocation or acceptance sign-off.

Read-only inspection, artifact generation/download/validation, offline fixture
work and publication of evidence do not require separate deployment approval.
Stop for manual review only when an approved identity changes, the approval is
expired or ambiguous, an invariant fails, containment or restoration cannot be
proven, or services may have accepted writes after a failed start.

For a production run, the public command automatically continues inside a
root-owned transient systemd service before it validates or stops any Agent
Bridge unit. This keeps the deployment worker outside the configured service
cgroups, so stopping the bridge that launched the command cannot terminate the
rollout itself. Operators still invoke only `agent-bridge-deploy`; do not add a
manual `systemd-run` wrapper or another deployment path.

## Privileged agent access

The Agent Bridge runtime account's existing passwordless sudo access is an
infrastructure requirement and must be preserved. Deployment installation,
upgrade, recovery and cleanup must never delete, replace, narrow, rename or
otherwise invalidate a pre-existing sudoers rule that grants that account
`NOPASSWD` administrative access.

This is an unrestricted passwordless administrative-sudo invariant for the
runtime/coding-agent account, not a deployment-specific permission. For the
current host, the effective rule must remain:

```text
content-crawler ALL=(ALL:ALL) NOPASSWD: ALL
```

The restriction to one operator-facing deployment command applies only to
obsolete deployment-specific sudoers entries that directly expose the private
stage, activate, restore, authorization or acceptance helpers. It does not
restrict the agent's broader server-administration authority. Before changing
any sudoers file, identify the exact file and effective rule with `sudo -l`,
back it up, validate the proposed result with `visudo -cf`, and prove that
`sudo -k -n true` still succeeds for the Agent Bridge runtime account, ensuring
the probe does not rely on a cached credential. Failure of that postcondition
aborts the installation before any service or rollout action.

## Installation

Install the stable deployer and its private implementation primitives as
root-owned files. Operators invoke only the first installed command:

```bash
sudo install -D -m 0750 -o root -g root scripts/agent-bridge-deploy.py /usr/local/sbin/agent-bridge-deploy
sudo install -D -m 0750 -o root -g root scripts/rollout-agent-bridge.sh /usr/local/sbin/rollout-agent-bridge
sudo install -D -m 0750 -o root -g root scripts/release-stage.py /usr/local/libexec/agent-bridge-release-stage
sudo install -D -m 0750 -o root -g root scripts/release-activate.py /usr/local/libexec/agent-bridge-release-activate
sudo install -D -m 0750 -o root -g root scripts/rollout-restore.py /usr/local/libexec/agent-bridge-rollout-restore
sudo install -D -m 0750 -o root -g root scripts/rollout-authorization.py /usr/local/libexec/agent-bridge-rollout-authorization.py
sudo install -D -m 0750 -o root -g root scripts/rollout-acceptance.py /usr/local/libexec/agent-bridge-rollout-acceptance.py
```

Install `/etc/agent-bridge/rollout.conf` root-owned and non-writable by
group/other. The private primitives are deployed at these fixed paths and are
not treated as separate operator commands. Remove only deployment-specific
sudoers entries that directly expose those private helpers, and only after
confirming that the independent passwordless administrative sudo rule for the
Agent Bridge runtime account remains present and effective.

The private helpers are not normal operator commands. Their paths, service
inventory and database inventory remain root-owned and fixed in configuration.
The deployer is the sole owner of staging, preflight, containment, backup,
migration, pointer activation, restart, acceptance and rollback sequencing.

## Safety sequence

1. Read the runtime account from the fixed root-owned rollout configuration and
   confirm passwordless sudo with a bounded check equivalent to
   `runuser -u <runtime_user> -- sudo -k -n true` (the `-k` forces the check to
   ignore any cached credential).
2. Move the production worker into its dedicated transient systemd service.
3. Validate the archive and minimal approval before mutation.
4. Stage into an immutable commit-addressed directory and verify the manifest.
5. Validate effective systemd safety properties: exact units, fragment paths,
   drop-ins, environment files, active states and the fixed database inventory.
6. Acquire the exclusive rollout lock and capture durable preflight evidence.
7. Stop the configured services and prove `MainPID=0`, `ControlPID=0` and empty
   service cgroups. No provider-CLI process classification is required after
   containment. A managed (protected) upgrade then records one resume per
   stopped Run and settles those Runs with the previous release, before the
   backup and migration; see the privileged helper lifecycle.
8. Checkpoint WALs, verify integrity/foreign keys/schema, and create complete
   byte-exact verified backups of all five databases. Never delete a non-empty
   WAL.
9. Migrate the full offline database cohort to the target schema.
10. After migration, transactionally mark remaining running runs failed with
    `interrupted_by_controlled_rollout`, release execution locks, and return
    claimed pending messages to `queued` while preserving their content and
    attachments. Append bounded audit evidence and validate the full cohort.
11. Atomically switch the `current` pointer, restart services, and verify
    stable healthy startup.
12. Write durable `deployment-result.json` and supporting evidence.

Health and worker services perform the same bounded orphan reconciliation at
startup as interactive services; they may log the result without notifying a
user. Operators must never manually delete runs, locks, claims, WAL files or
SHM files. Automatic recovery is permitted only for a proven pre-start failure
with verified containment. If no complete backup exists and migration has not
run, the unchanged previous release is restarted directly. Once a complete
backup exists, it is restored before the previous pointer and release are
restarted. If new services have been started, databases are never automatically
restored: services are contained, the sentinel is retained and manual review is
required. Queued and claimed Telegram messages are not a preflight blocker;
contained claims are requeued without changing their content or attachments.

Acceptance is intentionally narrow: the target pointer is active, all
configured services are stable, all configured databases pass integrity,
foreign-key and expected-schema checks, startup has no errors or crash loop,
complete result evidence exists, and the sentinel is removed. Historical
before/after comparisons of runs, events, locks and delivery state are not
rollout gates.

### Accepted release whose idle fence release failed

A rollout can pass acceptance and still fail to release its idle fence, for
example under long SQLite write-lock contention or a crash before the release.
It then exits with `STATE: ACCEPTED_IDLE_FENCE_RELEASE_FAILED` and retains the
sentinel. At acquire time it records the fence owner's process identity, the
role databases and the sentinel's `dev:inode` in `idle-fence-owner.json`; the
record holds no tokens.

The handoff worker finishes such a release itself, and only when it can prove
it is safe. Each attempt runs under the deployment lock:

1. It checks the rollout's own evidence: a valid sentinel for this commit, a
   phase ledger that ends at `ACCEPTED`, and an owner record whose sentinel
   identity matches the sentinel that is actually present.
2. It confirms that the commit is current and its services are active.
3. It runs `idle-maintenance recover-accepted`, which releases only fences
   installed by the recorded owner, and only once that owner has exited.
4. It clears the sentinel through `rollout-sentinel-clear`, then runs the
   full handoff readback.

| Outcome | Receipt |
| --- | --- |
| Fences released, sentinel cleared, readback passes | `verified`, `detail=fence_recovered` |
| `busy_exhausted`, `owner_alive` or `readback_pending` (release not yet healthy, or the sentinel clear must be retried) | `recovering` with that detail |
| `ownership_conflict`, `identity_invalid`, `recovery_ineligible`, `sentinel_mismatch` or `error` | `failed`, `detail=action_required`, `recoveryReason` |

Every receipt records `recoveryAttempts`. A `recovering` receipt is retried by
a root-owned transient timer 15 minutes later
(`agent-bridge-deploy --recover-accepted <handoff id>`), and by
`--resume-pending` as a backstop if the timer is lost. There is no attempt cap,
because every attempt is idempotent and any unsafe outcome ends the loop. While
a release is `recovering`, new handoffs are refused with a `recovering` message,
and `--retire-failed` does not apply. Any other rollout failure keeps the
existing `failed`/`action_required` receipt.

## Supersession

The former multi-file workflow requiring separate artifact/evidence inputs,
component-helper pins, `release-stage`, `release-activate`, `rollout-restore`,
authorization and acceptance invocations is superseded. Do not use those
commands directly or maintain them as a second operational path.

Roadmap and issue closeout documents are historical records, not alternative
operator runbooks. Where they differ, this document and the executable deployer
are authoritative.

## Disk cleanup and backup retention

Scheduled and on-demand cleanup use the same owner, `scripts/reap-tmp-artifacts.sh`,
run by `agent-bridge-tmp-cleanup.service`. The protected operator can run it at
any time under existing maintenance authority with
`systemctl start agent-bridge-tmp-cleanup.service`. The service is idempotent.
Set `REAP_REQUIRED_HEADROOM_BYTES` in a drop-in or environment to have it report
the remaining shortfall against a known admission requirement.

The cleanup removes only positively identified, reproducible material: inactive
`node_modules` of clean detached checkouts of the configured OSS origin, named
build and browser caches with no recent writes or open references, and the
existing temporary artifacts. It logs `disk_headroom` (free bytes, observed
recovered bytes, free inodes) and `disk_admission` (required bytes and
shortfall). A green service does not mean an upgrade fits: rollout still
refuses before any service is stopped when capacity is short.

The rollout owns database backup cohorts. After acceptance it keeps the newest
proven terminal cohort (the one just accepted) and prunes older ones whose
evidence ledger is complete, data first and evidence last. It reports
`reclaimed_backup_bytes`. A cohort without complete terminal evidence is never
deleted. It is named as `protected_backup=<id> reason=terminal_evidence_missing_or_invalid`
for a bounded recovery audit. Retention below one cohort is refused.
A managed acceptance also removes superseded releases and backups; see the
privileged helper lifecycle.

### Same-surface Workstream cutover

Before activating the release that removes cross-surface collaboration, the guarded rollout owner fences admission, contains writers and retains the rollback database before reconciling legacy mixed-surface receipts. The offline reconciliation preserves terminal Run results, retires unresolved mixed-surface operations and linked wakes, and records receipt IDs, delivery dispositions and the retirement of unacknowledged Desk history in `reconciliation_audit`. A missing native delivery claim is not delivery; an interrupted claim is ambiguous, never replayed. Same-surface work and current actor revocation are unchanged. No live database edits or manual grants are required. On failure, restore the previous database and matching runtime configuration through the existing guarded rollback.
