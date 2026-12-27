---
status: authoritative
type: operations
authority: canonical
implementation_status: implemented
last_validated_against: issue-623
---

# Host Administration Authority

Agent Bridge is designed to operate a server through its coding agents. Full
host administration is therefore a product capability and an intentional trust
boundary, not an incidental permission used only by deployment scripts.

## Required authority

The configured non-root runtime/coding-agent account must have unrestricted
passwordless administrative sudo access to the host.

For the current `content-crawler` host, the effective rule is:

```sudoers
content-crawler ALL=(ALL:ALL) NOPASSWD: ALL
```

Other installations may use a different runtime account, but the capability is
the same: that account must be able to perform arbitrary administrative actions
without an interactive password prompt.

A valid installation or upgrade must preserve this authority. Installation,
deployment, recovery, cleanup, hardening, or helper installation must never
replace it with a command allowlist, narrow it to Agent Bridge services, or
remove it because a bounded helper exists.

## Why this is part of Agent Bridge

Agent Bridge is intended to let an authenticated owner use an agent as an
operator of the host, including work that crosses ordinary application
boundaries. Depending on the task, that can include:

- inspecting and managing systemd services;
- reading and repairing host configuration;
- managing packages, files, ownership, and permissions;
- diagnosing networking, storage, processes, and resource pressure;
- installing or upgrading runtime dependencies;
- performing controlled recovery and maintenance outside the Agent Bridge
  service directory.

Restricting the runtime account to a small sudo command set would materially
weaken that operating model and should not be presented as a security
improvement within the current product contract.

## Host filesystem hygiene invariant

Host administration includes responsibility for the filesystem state created by
the agent. Leave the host free of disposable artifacts created while doing the
work rather than relying on a later janitor to discover arbitrary leftovers.

- Put transient clones, downloads, archives, diagnostics, generated files,
  scratch scripts, and similar disposable work in an appropriate temporary or
  lifecycle-owned location.
- After successful or failed work, remove disposable artifacts created by that
  work when they are no longer needed and can be identified safely.
- Do not create unmanaged long-lived state when an existing owner already
  manages that class of data. Agent Bridge releases, application revisions,
  logs, databases, retained conversation evidence, service state, and other
  lifecycle-owned data must be managed through their owning lifecycle and
  retention rules rather than ad-hoc deletion.
- Never delete unknown, active, dirty, protected, persistent, or user-owned
  state merely to make the host look clean. When ownership or safety is
  ambiguous, preserve the state and diagnose it before mutation.
- Automated cleanup remains deliberately bounded to paths and artifact classes
  with a proven ownership/safety contract. Do not introduce a generic
  filesystem sweeper as a substitute for agents cleaning up what they create.

The expected end state of a host operation is therefore both functionally
correct and free of unnecessary transient state introduced by that operation.

The cleanup timer checks the root filesystem every 30 minutes, with a small
spread. With normal headroom it runs ordinary daily maintenance once in the
period beginning at 03:30 local time. Below 15% available or 3 GiB (whichever is
greater) it instead attempts a bounded early pass through the existing
database-backed conversation janitor. Early passes require the candidate to be
on the pressured filesystem and at least 72 hours idle, verify upstream
integration and activity, and retain local branch references. Daily retention
still runs once per period when disk headroom stays low. The journal reports
capacity before and after; unclassified scratch is reported and never
auto-deleted by name.

## Temporary and persistent processes

Bridge supervises the provider process and its process group. A detached tool
may outlive a normally completed Run, and normal completion does not scan for or
terminate descendants. On explicit cancellation, Bridge makes one bounded
cleanup attempt for descendants that still carry the exact Run marker. Provider
work outside the supervised group and without that marker can survive.

A process that must keep running needs an owner other than the Run:

- **Applications and development servers:** the platform's application
  management, or a systemd unit. A transient unit is enough for a temporary
  server:

  ```bash
  export XDG_RUNTIME_DIR="/run/user/$(id -u)"
  systemd-run --user --unit=my-dev-server --working-directory="$PWD" npm run dev
  systemctl --user status my-dev-server   # stop: systemctl --user stop my-dev-server
  ```

  The user manager must be running (`loginctl enable-linger`); otherwise use
  `sudo systemd-run --uid="$(id -u)"`. systemd starts the process, so it does not
  inherit the Run's identity. Do not use `--scope`: a scope is started by the Run.
- **Authentication that waits for the user:** the recipes in the
  `cli-auth-telegram` Skill, which carry their own time limit and cleanup.

This is process supervision, not a sandbox or a promise to contain every
descendant. Ownership uses the Run marker and exact process-instance identity;
the runtime does not require `prlimit` or infer ownership from resource limits.
An absent marker means Bridge cannot safely attribute or signal that process.
Marker-based discovery is best effort during the bounded cancellation attempt,
and PID reuse between the final identity check and signal is not prevented.

## Bounded helpers do not reduce authority

Agent Bridge can still provide narrow helpers for common high-risk or
self-disruptive operations. Those helpers improve sequencing, consistency, and
recovery; they are not the authorization boundary for the runtime account.

For example, `scripts/restart-agent-bridge.sh` is the preferred way to restart
Agent Bridge services from an active chat because it delays the restart long
enough to send the user-facing notice and targets the expected unit set. The
runtime account nevertheless retains unrestricted host administration before
and after that helper is installed.

Likewise, `agent-bridge-deploy` is the single operator-facing guarded deployment
command, but that deployment interface does not narrow the coding agent's
separate server-administration authority.

## Installation and verification invariant

Before treating a production host as ready, verify all of the following:

1. The runtime account exists and is non-root.
2. Uncached non-interactive sudo succeeds for that account, equivalent to:

   ```bash
   sudo -k -n true
   ```

3. The effective sudoers policy grants unrestricted administrative access.
4. Any sudoers mutation is validated with `visudo -cf` before activation.
5. Installers, deployers, recovery tools, and cleanup scripts preserve the
   pre-existing unrestricted rule.

A failure of the unrestricted passwordless-sudo postcondition is a host
configuration failure and must stop installation or deployment rather than
silently degrading the agent to partial host access.

## Security boundary

Unrestricted sudo makes control of the runtime/coding-agent account effectively
root-equivalent. That is intentional for this product model. Security controls
should therefore focus on protecting access to Agent Bridge and the runtime
account itself: authenticated/allowlisted chat users, credential handling,
provider authentication, host access, auditability, and guarded handling of
operations where interruption or rollback matters.

Do not compensate for weaknesses in those controls by silently reducing the
agent's host authority; doing so changes the product capability and must be an
explicit product decision.

## Documentation consistency rule

Documentation must distinguish between:

- **authority**: unrestricted passwordless administrative sudo for the runtime
  account; and
- **preferred operational paths**: bounded helpers or guarded workflows used to
  make particular operations safer and more deterministic.

Any guidance that says or implies the runtime account should be limited to a
helper-only sudoers rule, raw-command allowlist, or Agent-Bridge-only service
permissions conflicts with this invariant and should be corrected.

Related operational documentation:

- `docs/SAFE-RESTART.md`
- `docs/GUARDED-ROLLOUT.md`

### Managed deployment receipt compatibility (not a deploy command)

Gate-aware Bridge builds read `/etc/agent-bridge/rollout-transaction/receipt.json`
at consequential admission, with no environment or workspace override.
The managed control directory and dedicated receipt directory must be
root-owned, non-symlinks and not group/other-writable; the latter should be
0755 and its root-owned regular receipt 0644, bounded to 16 KiB. The deployment
owner creates and fsyncs this dedicated directory before first use and never
removes it. Absence of a managed receipt directory before first use permits
legacy/standalone operation; once it exists, a missing/malformed/inaccessible,
symlinked, untrusted or unknown/nonterminal receipt denies admission.
The accepted wire shape is version 1, phase "accepted", transactionId UUID,
activeCommit full lower-case 40-hex commit and acceptedAt timestamp. The
root owner must prove actual active release/verified recovery before publishing
this terminal receipt by fsyncing the file before atomic replacement and fsyncing
the containing directory afterwards. Before admitting work from a newly observed
accepted inode, each runtime also fsyncs that same trusted directory: a rename
can become visible before the owner's durability barrier completes. Only this
successful barrier is remembered per acceptance; admission always rereads the
current receipt. A failed barrier denies admission. Receipt content must not
contain credentials, paths, prompt text or other customer information.
No new receipt writer, deployment or trigger removal is enabled by this change.

The private protected-release ACP readiness probe is narrower than a normal
Desk launch: only an exact verifying receipt fingerprint and transaction-named
system service cgroup, a non-root process with anonymous root-owned read-only
stdin, and the verified immutable current candidate or retained rollback root
can initialize while the receipt is closed. It constructs the same normal
startup owners and initialize response but registers no other ACP methods and
does not run provider API-key verification. This is not an admission override:
SQL/native admission and ordinary Desk startup remain closed. There is no
public probe command or root owner integration in this slice; the eventual
root transaction owner must send the sole initialize frame, bound/collect
the unit, and verify its response, actual active release and health before
publishing acceptance. The retained rollback release must support this
contract before enabling the owner. This verifying contract requires a real
completed backup digest. If an abort precedes the backup, the root owner must
prove the previous state and its applicable readiness by an explicitly defined
pre-mutation recovery path; never fabricate backup evidence to invoke this probe.

The existing SQLite triggers remain until both active and retained rollback
artifacts are independently verified gate-aware. Never remove old guards
before checking that floor. The eventual deployer must also stop/contain ALL
writers (including transient Desk ACP), close external mutating ingress and
new launch through verification, and recover interrupted transactions with
the same durable receipt. A successful Core gate test does not establish those
launcher, health, rollback, or installed topology guarantees. A stopped or
nonterminal transaction is not a safe point to restore while admitted work can
write; no rollback after acceptance may silently discard newly accepted work.

The Telegram interactive poll and standalone Slack receipt owners now pause
new native admission while the file receipt or legacy role marker is closed.
The exact existing SQLite claim remains authoritative if a closure races the
read. A known-unadmitted receipt is published as received only after its
original media-buffer dispatch, lane and attachment cleanup have joined and
its matching local seen marker has been cleared. Linked Runs, grouped queue
receipts and uncertain dispatches are not released or replayed. Telegram
reuses its poll loop; Slack does initial interrupted-receipt reconciliation
once, then re-drives only received receipts through its existing database
probe. Closed Slack envelopes are not acknowledged, so Slack may retry.
A connected Socket Mode transport is not evidence that admission is open.
The legacy marker-presence read and exact trigger-deferral classifier are
one-cycle compatibility only; remove them alongside trigger retirement,
never before the active and retained rollback compatibility floor is proved.

Hermetic actual entrypoints exercise closed startup, reopening without a
restart, pre-Run refusal, and joined re-drive; they do not establish installed
topology or whole-writer health. In particular Discord gateway ingress has a
different (non-receipt) admission boundary; interactive startup can resume an
autonomous Episode before its native poll loop and can start authenticated Run
ingress and owner-notification sockets. Autonomous operator/worker execution,
transient Desk ACP, outward workers, maintenance and release-owned host
components still require explicit activation/containment/rollback proof.
No preaccept health check may claim that writers or all external mutating
ingress are fenced merely because native receipt recovery is paused. Offline
read-only health is not evidence that native units are running. A root-owned
receipt writer/recovery and whole-writer/launch closure remain required
before activating the managed deployment receipt.
