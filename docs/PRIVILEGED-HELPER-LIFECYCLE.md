# Privileged helper lifecycle

`agent-bridge-deploy` has two bootstrap files and five release-converged helpers.

## Bootstrap files

An operator installs these explicitly once:

- `/usr/local/sbin/agent-bridge-deploy` from `scripts/agent-bridge-deploy.py`
- `/usr/local/libexec/agent-bridge-release-stage` from `scripts/release-stage.py`

The **installed** `release-stage` helper validates the archive before any code from it is trusted, so a release never replaces the validator that is establishing trust in it.

For a handed-off deployment, once the installed helper has verified the archive, the deployer also extracts `scripts/agent-bridge-deploy.py` from it, checks it against the verified manifest and runs that copy (root, `0700`) as the worker. The release's own deployer therefore performs its upgrade, and must keep accepting `--internal-worker` and `--handoff-id` from older deployers.

After that release is accepted, and only then, both installed files and the `release_stage_sha256` pin are published from it in one rollback transaction under the deployment lock. A refused, failed or rolled-back deployment changes neither. A publication failure leaves the previous pair installed, is logged, and does not change the accepted result.

This starts with the release after the one that introduces it: the first upgrade onto it still runs the previously installed deployer.

The stage helper advertising `DURABLE_STAGING_SUPPORTED` returns successful
staging only after the verified immutable payload files, nested directory
entries, provenance inode, release name and actual ancestor directory names
have received targeted filesystem durability barriers. Cached staging is
revalidated and synchronised before successful reuse; ordinary prior-release
readback remains verification-only. An incomplete tree without matching
provenance still refuses. This is a capability of the explicitly bootstrapped
and pinned helper, not a reason to self-update it, and not a claim that an
installed filesystem has been power-loss qualified.

Release staging and activation require an absolute, root-controlled,
non-symlink release-root ancestry with no group/world write permissions.
Fresh staging creates each missing directory with explicit safe permissions,
including runtime traversal, irrespective of a restrictive umask or an
inherited permissive default ACL. Existing unsafe directories are refused,
not repaired; the operator must establish a trusted layout before using the
helper. Prior-release readback is read-only. The bootstrap pin must identify
the helper that actually enforces these checks, not merely a target release
containing them.

## Release-converged helpers

After the bootstrap `release-stage` helper has validated the archive and staged it into an immutable commit-addressed release directory, `agent-bridge-deploy` converges these five installed helpers to the exact staged release bytes:

- `/usr/local/sbin/rollout-agent-bridge`
- `/usr/local/libexec/agent-bridge-release-activate`
- `/usr/local/libexec/agent-bridge-rollout-restore`
- `/usr/local/libexec/agent-bridge-rollout-authorization.py`
- `/usr/local/libexec/agent-bridge-rollout-acceptance.py`

Their corresponding `rollout.conf` SHA-256 pins are updated in the same rollback transaction.

## Deployment serialization

The detached `agent-bridge-deploy` worker acquires the fixed root-owned `/run/lock/agent-bridge-deploy.lock` before validating or staging a mutating deployment. It holds that lock through helper convergence and until `rollout-agent-bridge` returns.

This is a separate lock from the rollout helper's own lock. The deployer must not acquire the rollout helper lock itself because the child rollout process acquires that lock and would deadlock against its parent.

Only one mutating deployment can therefore own the installed helper cohort and `rollout.conf` at a time. A second deployment may be started, but it cannot validate against, replace, or execute a helper cohort until the first deployment has finished its guarded rollout and released the deployer lock.

Read-only `--validate-only` operations do not acquire the deployer lock because they cannot change the staged release, helper cohort, config, databases, services, or current pointer.

## Transaction boundary

Before the first live helper path changes, the serialized deployer stages:

1. all five replacement helper files;
2. a byte-exact rollback snapshot of all five currently installed helpers;
3. a byte-exact rollback snapshot of `/etc/agent-bridge/rollout.conf`; and
4. the complete new `rollout.conf` content with all five replacement hashes.

Only after all of that succeeds does publication begin.

If any helper publication, post-publication hash check, or config-pin publication fails, the deployer restores all five old helpers and the old config from the staged rollback snapshots and verifies the restored hashes before returning the error. `rollout-agent-bridge` is never invoked after a failed refresh transaction.

This gives each serialized deployment only two valid observable states at the rollout boundary:

- the complete previous helper cohort with the previous config; or
- the complete new helper cohort with matching new pins.

A host failure that also prevents rollback itself is reported as a compound refresh-and-rollback failure and must be treated as a manual recovery condition.

## Operational consequence

For ordinary releases, no manual helper refresh is required: the five release-converged helpers update automatically before rollout begins.

A release that changes `agent-bridge-deploy.py` or `release-stage.py` needs no manual bootstrap once the installed deployer has the behaviour above.

## Running work is stopped, then resumed

A managed upgrade does not wait for work. It closes admission, stops and contains the services, records one resume for each Run it stopped (candidate code), settles those Runs with the previous release, and only then captures evidence and backs up the databases, so a rollback restores the resume too. The original message is never replayed. A resume needs the *previous* release to support it.

## Retention after acceptance

On the protected host an accepted managed upgrade keeps the current and previous releases and that transaction's backup. Older releases and superseded backups are removed; a legacy backup cohort without terminal evidence is kept. Nothing is removed after a failure or rollback, and a retention failure is logged without changing the result. Guest releases and backups belong to Platform.

A refused first adoption names the failed Platform precondition in the journal and in the request's `result.json` detail.
