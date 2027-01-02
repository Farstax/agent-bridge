# Critical OSS state-owner and transition correspondence

**Living transition map.** Created under [#1278](https://github.com/Farstax/agent-bridge/issues/1278), merged in [PR #1279](https://github.com/Farstax/agent-bridge/pull/1279) (`77be1be2c8649a9d0f2ee0e85d4f9e013f084d2b`). Read the [model maintenance guide](README.md) before altering a consequential durable/concurrent transition.

Maintain **model action → current code/transaction guard → real implementation test → unproven boundary** when the authoritative owner or modelled behaviour changes. Use TLC for affected bounded models and executable tests for actual process, database and external effects. This is not an implementation refinement proof.

## Boundaries that must stay distinct

- **Logical task / Workstream:** the accepted user objective and its durable origin; completing a provider Run need not complete the objective.
- **Run:** one bridge-owned execution, persisted in `bridge_runs`; ordinary terminal writers are guarded SQLite updates. A Run may involve provider attempts and fallback. Autonomous disposition reconciliation has a deliberately separate `done` → `failed` correction.
- **Provider attempt:** one invocation under a Run, with provider-specific session and process authority. A failed attempt need not be a terminal Run.
- **Queue receipt / lane claim:** durable `pending_messages` and lease/lock ownership. A queued message is not a Run; losing a claim is not evidence of a provider effect.
- **Continuation:** one persisted future wake with its own claim token, lifetime and successor correlation. A capacity wait is not an ordinary fresh continuation.
- **Process:** OS-owned provider descendants and their independently verified liveness/termination; a database status is not proof of process death.
- **Delivery:** an external message or upload with partial/in-flight side effects. Stop can fence the next send, not undo an already-started send.

## Critical model actions and their real implementation owners

| Model / important actions | Authoritative code and guard | Implementation test owner | Not proven by the abstraction |
| --- | --- | --- | --- |
| Process observation / supervised cancellation | `runOwnedProcesses.ts` performs one bounded cleanup attempt for explicitly cancelled, positively identified Run-marked descendants (interactive Stop and autonomous cancellation). `cliSupervisor.ts` owns the direct provider child/process group and checks its exact PID/start ticks before signalling; normal success, service shutdown, lane/capacity settlement and provider fallback do not scan descendants. | `test/runOwnedProcessObservation.test.ts`, `test/cliSupervisorMatrix.test.ts`, `test/recoveryReadiness.test.ts`, `test/executionCapacity.test.ts` | Detached tools may survive a completed Run or service shutdown. Proc-table observation is best effort for explicit descendant cancellation; PID reuse between final check and signal is outside the model. |
| `ResidentDiscovery`: `Arrive`, `Discover`, `Start`, `Finish` | `continuationWorker.ts` repeats outward ACP discovery independently of outstanding drains; `RunContinuationRunner` uses its existing tick to discover native pending lanes and joins the drains on shutdown. Both route through `BridgeEngine.recoverPendingQueue`; lane and host capacity owners fence admission. | `test/acpResidentProgress.test.ts`: real resident worker, cap two, detached child from A survives while B and later C complete; `test/queueDurableRecovery.test.ts`: cross-connection arrivals after startup and independent later destination while another drain is held. | Abstracts SQLite, OS identity, shutdown, provider failures and competing external processes. Progress assumes repeated discovery, fair admission and finite B/C execution; A remains held throughout. |
| `RunTerminal`: `Admit`, `Finish(done/failed/cancelled)` | `RunRepository.updateRunCompleted/Failed/Cancelled` in `src/repositories/runRepository.ts`; each `WHERE status = 'running'` CAS. | `test/db.test.ts` terminal-writer order; `test/eventStore.test.ts` | Autonomous `done` → `failed` correction, multiple processes, external effects |
| `LateProviderResult`: `Stop`, `Return`, `Settle` | `ExecutionLaneCoordinator.cancelAdmittedRun` and the durable Stop fence arbitrate cancellation; `BridgeOutwardAcpPromptExecutor.execute` projects the terminal Run and answer under its existing fence. | `test/acpOutwardCancellationRace.test.ts` gated late success | Earlier streaming, remote process shutdown, irrevocable provider side effects |
| `QueueStop`: `Acquire`, `Lapse`, `Renew`, `Crash`, `Recover`, `Claim`, `Admit`, `AdmissionRollback`, `Steer`, `SteerSettled`, `NotInjected`, `Finish`, `Retire`, `Unlock`, `Interrupt`, `Contain`, `Stop`, `FinishStopped` | `Recover`: `BridgeDb.recoverLane` uses the exact lane-owner incarnation and durable admitted Run link; detached descendants do not gate lane recovery. `Admit`: `EventStore.admitRun` + `linkPendingMsgsToRun` under `runWithLockFence`. `Steer`/`SteerSettled`/`NotInjected`: `queueDisposition.ts::steerClaimedMessages`; uncertain acknowledgement retires the row and leaves its receipt/history evidence. `Finish`/`FinishStopped`: `EventStore.settleAcceptedRun`. `Retire`: `queueDisposition.ts::retireAdmittedMessages`. `Stop`: `BridgeEngine.discardPendingMessages` and the existing pre-provider ingress abort. `Interrupt`/`Contain`: `ExecutionLaneCoordinator.requestCancellation/containExecution/cancelAdmittedRun` own local intent, escalation and supervised containment for messaging and ACP. `requestRemoteCancellation` and `clearSettledStopFence` retain the durable exact-Run request and settlement proof; `BridgeEngine.discardStoppedWork` retires queue and wakes atomically. Messaging reset joins containment and verifies an exact lane before clearing the native session. The autonomous goal CAS-before-kill boundary remains distinct. No modeled Stop/Interrupt/Contain transition is changed. | `test/laneRecovery.test.ts`, `test/recoveryReadiness.test.ts`, `test/crossSurfaceLifecycle.test.ts`, `test/pendingMessageRunCorrelationMigration.test.ts`, `test/crossEngineQueueRecovery.test.ts`, `test/acpOutwardQueueDrain.test.ts`, `test/acpAugmentSteering.test.ts` | The model covers the supervised provider and exact lane owner, not detached tool descendants. It does not prove OS process identity against PID reuse, provider effects, augmentation prompt/attachment composition, queue fairness or full multi-process interleavings; focused implementation tests cover those boundaries. QueueStopLegacy starts after migration with one possibly executed legacy item; the migration is tested by the SQLite rollout regression. |
| `OrdinaryContinuation`: `Fence`, `Claim`, `Select`, `Rotate`, `Configure`, `CapacityWaitEstablished`, `CapacityRecovered`, `Admit`, `ConfigurationBlocked`, `Reclaim`, `CapacityWaitBeforeAdmission`, `CapacityRejected`, `Stop`, `Expire`, `Settle` | `src/runContinuation.ts`: claim, link, cancellation, reconciliation and settlement; `requeueClaimedOrdinaryWake` returns the exact pre-admission claim to pending on `src/acpServer/execution.ts` host-capacity refusal. ACP rechecks the durable wait under `runWithLockFence` immediately before `EventStore.admitRun`; an exact authorized capacity successor excludes its own wait. The Workstream binding generation (existing selection revision) advances on an eligible pending same-provider Rotate, with the existing lane transaction; affected accepted objective proof is required and unrelated fallback wakes must not be redirected. A Workstream selection revision is captured on new wakes and the successor is linked with the claim; an authorized ordinary wake's originating provider is the first router attempt despite cached availability, then genuine failure uses normal fallback. | `Claim`/`Reclaim`/`Expire`: `test/runContinuation.test.ts`, `test/rolloutContinuation.test.ts`; `CapacityWaitEstablished` (second DB commits the competing wait after lane acquisition and before fenced Run admission), `CapacityWaitBeforeAdmission` (due wake remains pending, keeps expiry, invokes no provider, then executes once after capacity recovery): `test/acpOutwardCapacityRecovery.test.ts`; `Select`/`Admit` (same provider, fallback origin, unavailable cached origin, switch, away/back, intervening Run, forged/unproven binding): `test/acpOutwardCapacityRecovery.test.ts`; `ConfigurationBlocked` (stale worker chain, removed provider, legacy wake, queued refusal): `test/acpOutwardCapacityRecovery.test.ts`, `test/acpOutwardQueueDrain.test.ts`; `Stop`/`Settle` (queued Stop, expiry, rotated token, missing outcome, `continue`): `test/acpOutwardQueueDrain.test.ts`, `test/acpOutwardCancellationRace.test.ts`. | Native-session provenance, actual provider effects, configuration projection/restart, identity/lease/queue cross-product, fairness and implementation refinement remain outside the model. The model now forbids admission while a durable capacity wait owns the Workstream and abstracts the wait's later recovery; the separate-handle regression proves the SQLite/lane interleaving. TLC results recorded in README. Installed-runtime qualification is tracked in Platform #1658. |
| `CapacityWait`: `Claim`, `DeferBeforeAdmission`, `Admit`, `Finish`, `ReceiptLost`, `ReconcileReceipt`, `Complete`, `Fail`, `Cancel`, `ObserveSubmission`, `RetryProvenCapacity`, `Stop`, `Expire` | `src/runContinuation.ts`: `claimDueRunContinuation`, `capacityCompletionProven`, `linkCapacityContinuationRun`, `requeueClaimedCapacityWait`, `requeueContinuationAfterCapacity`, `scanRunContinuations`, `settleRunContinuation`. | `test/acpOutwardCapacityRecovery.test.ts`, `test/runContinuation.test.ts` including late expiry-versus-failure regression added after recovery. Host-slot refusal before a successor exists uses the existing claim-fenced requeue, not provider fallback. | Missing receipt is ambiguous; no provider effect exactly-once guarantee; notification callback races need executable tests |
| `RolloutFence`: `Fence`, `Stop`, `Contain`, `Offline`, `Activate`, `Rollback`, `Release` | `src/idleUpgradeAdmission.ts` role fence; `scripts/rollout-agent-bridge.sh` writer scan, stop, WAL checkpoint, backup/migration, rollback and proof gates. | `test/idleUpgradeAdmission.test.ts`, `test/rolloutHelper*.test.ts` | Writer exclusion is now a mode-000 fence set before the holder scan and re-verified after every offline tool run (`test/rolloutHelper*.test.ts`: late writer, respawner, caller late-open, busy WAL, rollback). Not excluded: root, or a same-user process that opens the database inside a single tool invocation (detected after the run and refused, not prevented); PID reuse between observation and signal |
| `MultiRoleFence`: `Acquire`, `Deny`, `Admit`, `Release`, `CleanupFailure`, `Offline`, `Intervene`, `Preflight`, `RecoverRole`, `RecoverBusy`, `RecoverDone` | `tryAdmitIdleUpgradeRoles`, `releaseIdleUpgradeRoles`, `recoverIdleUpgradeRoles` in `src/idleUpgradeAdmission.ts`; exact token required for each role. Accepted-release recovery: `recoverAcceptedIdleUpgradeRoles` preflights every recorded role against the recorded owner (`bootId`/`pid`/`startTicks`) and refuses on any mismatch or live owner, then releases each role by its own token in an IMMEDIATE transaction. | `test/idleUpgradeAdmission.test.ts` swapped role tokens and partial-fence scenarios; `test/idleFenceRecovery.test.ts` dead/live/rebooted owner, foreign owner, busy budget and owner-record validation | Real OS owner/boot identity, failed release and live DB writer; acceptance and service health before recovery are the deployer's proof, not modelled |
| `RolloutRecovery`: `Arm`, `Fence`, `Abort`, `Interrupt`, `Audit`, `Release`, `Claim` | `armInterruptedRuns` in `src/interruptedRuns.ts`, called by `tryAdmitIdleUpgrade` and the `arm` database mode; `provenPostRolloutAudit` / `claimDueRunContinuation` in `src/runContinuation.ts`. | `test/rolloutContinuation.test.ts`, `test/rolloutLifecycle.test.ts` | Observed process absence is not proof against reappearance; readiness and audit identity must be independently checked. Interrupted outward wakes capture the existing selection generation at arm; recovery authority requires equality before provider admission (legacy absent generation retains selected-provider check), refuses subsequent selection rather than switching an inspection-only recovery, and records an exact-claim failure notice. This provider binding is outside RolloutRecovery and ordinary agent-requested continuation abstractions; real direct/queued and lost-process coverage in `test/acpOutwardQueueDrain.test.ts`. |
| `AutonomousGoal`: `Claim`, `Continue`, `Terminal`, `Cancel` | `src/autonomousGoalRuntime.ts`: `claimWakeAndRun`, `reconcile`, `cancelAutonomousGoal`; goal state `active/complete/blocked/cancelled/budget_exhausted`. | `test/autonomousGoalRuntime.test.ts`, `test/autonomousGoalCancellationFence.test.ts` | Budget/wake/process concurrency, durable effect idempotency |
| `AutonomyReconcile`: `CancelRun`, `ReconcileMissing`, `ReconcileCancelled` | `EventStore.settleAcceptedRun` atomically commits normal terminal status and objective projection; `BridgeDb.recoverUnreconciledAutonomousRun` corrects only the legacy initial done/claimed pair or an interrupted Run, never `cancelled`. | `test/autonomyDispositionContract.test.ts`, `test/autonomousGoalCancellationFence.test.ts` | Full disposition cases, aborted process state and multi-connection interleavings |
| `EventReceipt`: `Receive`, `Duplicate`, `Claim`, `Link`, `Yield`, `Advance`, `Finish`, `Reply`, `CancelQuestion`, `RequestResume`, `AdmitResume`, `RefuseResume` | `EventReceiptRepository` owns unique admission and status CAS. `BridgeDb.linkPendingMsgsToRun` links a task before provider execution; `linkRunContinuationRun` / `linkCapacityContinuationRun` move that same receipt under an authorised successor admission. `settleCollaborationTask` leaves a yielded task open. `acceptOperation` atomically enqueues the separate reply receipt and closes its exact question; `settleCollaborationTask` retires permanently unanswerable questions. `requestCollaborationResumption` reuses the passive report projection for every terminal outcome, including failure/cancellation/ambiguity; `admitCollaborationResumptions` waits for a live origin or queue capacity, and terminal reports also remain received while the destination lane or Run is active; questions keep independent admission. Existing queue refusal retires revoked authority. This strengthens the existing `AdmitResume` precondition without changing its receipt transitions. The finite model abstracts destination availability, tested through the native and outward queue owners. `ShowReport` binds the exact active Run to the still-received opt-in wake in its payload; `ReaderDone` retires only that received wake through existing receipt ownership, while failed or technically cancelled readers leave it available. Explicit owner Stop/Reset retains the existing refusal precedence. The finite reader model abstracts Run and endpoint identity and applies only to directly originating ordinary report wakes; nested task-scoped reports keep their exact independent parent-task completion owner. Actual fenced helper/terminal tests cover those boundaries. Passive reports project terminal receipts without another write. Receipt `event_id` and `authority_scope` are the sole operation identity and workspace scope; payloads contain only task-specific data. Native external delivery claims a separate unique delivery receipt before sending; an interrupted dispatching claim or ambiguous transport response is not confirmed delivery and is never blindly resent. Guarded interruptible maintenance admits durable questions, queue-correlated work and wake-correlated work; after writer containment, `reconcileContainedMixedCollaboration` settles unconfirmed delivery claims as ambiguous with an audit record, without retiring same-surface obligations. History revision scans are read-only and do not alter this state machine. | `test/telegramPollAdmission.test.ts`, `test/slackIngress.test.ts`, `test/db.test.ts`, `test/eventStore.test.ts`, `test/acpOutwardQueueDrain.test.ts`, `test/idleUpgradeAdmission.test.ts` | Model bounds successor generations to two, abstracts actual claim/authority guards and queue fullness; external delivery, retention and restart effects require concrete evidence. |
| `ScheduledCorrelation`: `Link`, `FailEvidence`, `Advance` | `src/scheduledRunCorrelation.ts` `linkScheduledOccurrenceRun` and `markScheduledOccurrenceFailed` within transaction and settings value CAS. Outward ACP uses the same occurrence key for Core queue admission and Run correlation in `src/acpServer/execution.ts`. | `test/scheduledRunCorrelationEngine.test.ts`, `test/scheduledRunCorrelationHardening.test.ts`, `test/acpOutwardQueueDrain.test.ts` | Completed Run cannot be rebound; missing Run may still have produced a side effect; scheduler crash before queue admission can skip an already claimed occurrence |
| `OutputDelivery`: `Start`, `Stop`, `Finish`, `Settle` | `src/fileOutput.ts` `uploadOutputFiles` `canPublish` checks and retention marker functions. | `test/fileOutput.test.ts`, `test/fileOutputRetentionInvariant.test.ts` | Transport send already in-flight, crash before deletion/marker, TTL and filesystem failures |
| `SlackReadiness`: socket/flush/restart/age | `src/slackStatus.ts` `SlackStatusWriter.transition/stop` and `isSlackStatusCurrent` identity/generation/time check. | `test/slackConfigStatus.test.ts` | Connected observation is not a live socket, cross-process status ordering and network connectivity |

## Durable Workstream change projection (#1453)

The event log is written in the same SQLite transaction as the existing Run
admission/settlement, continuation state and question receipt; it neither
authorizes nor executes them. The outward state classifier is shared with
current-status readback. Artifact metadata is published only after the exact
Run settles successfully; the existing artifact owner still decides whether
bytes are currently readable. No modeled authority, lease, ownership or
transition guard changes. The event replay, rollback and cursor-gap checks
live in the executable log and MCP suites, not the lifecycle models.

## Host execution admission (#1169)

`src/executionCapacity.ts::withExecutionCapacity` owns the atomic host-slot acquire/heartbeat/release. ACP reserves the exact slot before persisting the Run, queue link, occurrence and transcript; BridgeEngine reuses that claim across attempts. Host slots are released with their exact claim owner, independent of detached descendants. An expired claim held by a live owner is not evicted. `test/executionCapacity.test.ts` covers failed SQLite deletes for a Run and a `/btw` side execution.

## Capacity retry ownership (#1169 review repair)

A provider retry must not mistake an exhausted chain for proof that no prompt was submitted. Both messaging retained-queue wakes and outward capacity resumes use the existing inspection-first provider handoff prompt, including legacy retained inputs; ordinary resumes retain their exact origin/session and inspection-first continuation instruction. `runContinuation.ts::requeueContinuationAfterCapacity` is called only by the live lane owner under its fence: local host refusal requires no successor; provider retry requires the exact failed successor with no durable objective disposition. The existing continuation claim rotates, retaining expiry and authority. A bare false callback cannot clear a failed outward successor link. Direct and queued ordinary wakes use the same transition; the queue receipt is retired in the fenced transaction. No ACP five-attempt provider-quota loop remains. Without supervised deferred authority, a provider rejection settles rather than launching an unauthorised unattended retry. Host retry uses the existing five-second scan cadence; provider retries use validated reset timing or the shared bounded unknown delay, clamped to original expiry. Quota/auth failures alone do not invalidate native-session bindings; explicit invalid-session evidence still does. Transport loss suppresses delivery, not already-admitted recovery; explicit request cancellation and the durable Stop fence retain authority.

CapacityWait requires positive no-submission proof for retry, not merely a failed successor or an inspection-first prompt. Unknown submission may consume the one in-Run reconciliation allowance, but cannot schedule a fresh capacity retry. The model cannot establish the provider actually inspected external effects. Focused regressions in runContinuation, acpOutwardQueueDrain and acpOutwardCapacityRecovery exercise claim rotation, lost proof, direct/queued ordinary wake, retained files and quota reset timing. Executable verification remains required.

## Single lifecycle policy ownership (#1169)

| Decision | Existing shared owner | Transport-specific responsibility retained |
| --- | --- | --- |
| Host execution admission/lease | `executionCapacity.ts::acquireRunExecutionCapacity/withExecutionCapacity` for both messaging and ACP; claim reused across attempts; no provider runs on refusal | Acceptance acknowledgement and retained inputs; legacy ACP v1 refusal |
| Provider recovery and fallback | `surfaceNeutralProviderRouter.ts` owns the bounded attempt loop and the shared inspection allowance; `providers/recoveryVerdict.ts::decideProviderRecovery` classifies provider-origin errors; `ProviderFallbackChain.nextUntriedAvailable` and `prepareProviderHandoff` retain existing authorized chain and fenced disposition reset | Messaging delivery vs ACP streaming and same-Run receipt projection; existing successful Desk selection contract |
| Quota wait | `providers/capacityRetryTiming.ts` validates and combines reset opportunities, derives the persisted delay/reason; `EventStore.settleAcceptedRun` decides terminal versus wait and commits transfer; `providerCapacityOpportunity` in the router selects the reset evidence, including Codex telemetry; `runContinuation.ts` owns claims, expiry, requeue | Messaging retained queue IDs vs ACP private attachment snapshots and protocol consent |
| Stop queued work | `BridgeEngine.discardPendingMessages` atomically retires the queue and correlated wakes/receipts; `cancelPendingRunContinuationsForChat` owns ordinary wake cancellation | ACP durable Stop fence and receipt projection, request-scoped cancellation and cross-process exact-owner recovery |
| Abandoned lane | `BridgeDb.recoverLane`: expiry plus exact owner-process and Run-process absence; Run, claims and lock settle atomically | Restart notice for a direct Run (`onRunInterrupted`) |
| Steering | `queueDisposition.ts::steerClaimedMessages`: durable mark before submission; injected, proven non-injected or uncertain; `ExecutionLaneCoordinator` orders submissions and ends them with the provider turn. Never abort authority | History, wire receipt and user notice |
| Run settlement | `EventStore.settleAcceptedRun`: success, cancellation, failure and capacity transfer, with rows and origins in one transaction; Stop evidence is re-read inside it. `EventStore.settleAcceptedRunToTerminal` is the shared retry owner after a provider attempt ends; it re-reads terminal status and exact lane ownership and never replays provider work | Session binding, transcript, artifacts and ACP receipt projection |
| Queue row without execution | `queueDisposition.ts::retireAdmittedMessages`, `authoriseQueuedWake`, `refuseQueuedMessage`; the drainer reads durable rows, not handler results | Workstream identity, cwd, selection and consent checks that can refuse a row |
| Wake settlement | `runContinuation.ts::settleDispatchedContinuation` from `ordinarySuccessorDisposition` / `capacityCompletionProven` | Dispatch only; its result is ignored |

The agent's targeted `agent-bridge-outcome cancel-continuation` uses the already modeled ordinary cancellation transition also exposed by outward ACP schedule management. It narrows the caller's authority to an exact same-Workstream prior wake with no linked successor; the cancellation owner, claim/admission fence and queue settlement are unchanged. `test/runOutcome.test.ts` exercises scoped authorization, exact queued-claim refusal after cancellation and preservation of unrelated work. No new model transition is introduced.

The separate transport dispatch/receipt paths remain; they must not decide different shared policy. #1413 consolidates in-Run attempt decisions without adding durable transitions: capacity, ordinary continuation, terminal settlement and Stop retain their existing owners. The single inspection allowance covers reporting-only and provider recovery exchanges, including across capacity waits. The existing continuation record carries prior possible-execution evidence monotonically across claim rotation; only positive non-submission establishes a clean retry, and an older capacity record without evidence is treated as unknown. Admission reads the exact claimed record and seeds the router's existing allowance. This refines evidence on existing transitions, not claim/lock transitions or ownership. Tests in the existing capacity, recovery-verdict, router, EventStore, continuation and ACP queue/recovery suites cover these seams. The models abstract away quota telemetry, transport delivery, provider selection and host-slot fairness; executable checks remain required.

## Other inventoried ownership (deliberately not one model per enum)

| Owner | Classification / reason not to add a new model here |
| --- | --- |
| `src/rolloutLifecycle.ts` | Process/claim `live-correlated/stale-unowned/ambiguous` classification feeds rollout evidence. Its process identity observations require real-process tests, not another enum-only model. |
| `src/providers/recoveryVerdict.ts` and `src/providers/qualificationStatus.ts` | Provider recovery decisions and qualification evidence are separate domain observations, not a reason to merge capacity and ordinary continuation state. Explicit coverage of persisted-evidence races remains open. |
| `src/runOutcome.ts`, `src/acpServer/execution.ts` outward Workstream status | Exchange completion and objective outcome are distinct. Some outward statuses are projections, not independent durable transition owners. |
| `src/acp/subagentActivity.ts` | Subagent spawned/completed/failed/interrupted: separate observer; verify owner before considering additional modeling. |
| Legacy worker/task tables | Not an active runtime state owner after retirement migrations. Do not resurrect a generic Task or another queue. |

## Production changes delivered by #1278

1. `EventReceiptRepository.createReceipt` now delegates to `admitReceipt`: removes a duplicate read-then-insert branch and uses the existing SQLite unique-key admission authority for both APIs. `test/db.test.ts` checks both call orders, distinct SQLite connections, preserved in-flight/terminal status and no duplicate rows. The duplicate/retention interleaving is covered by a two-connection test; it does not establish exactly-once effects.
2. `settleRunContinuation` now admits writes only from `pending` or `claimed`; once `failed`, `completed`, `cancelled` or `expired`, a later expiry cannot overwrite terminal evidence. Expiry reclaims in `scanRunContinuations` also re-read the live state, require a capacity wait and reject a terminal value before creating an expiry claim. `test/runContinuation.test.ts` injects a competing failure during awaited expiry notification and separately settles between a stale scan candidate and its transactional re-read. Refresh the owning regression when this transition changes; historical results are not current-head proof.
3. Receipt insertion and duplicate lookup now share an immediate transaction, preventing retention from deleting the selected duplicate between statements. `test/db.test.ts` forces that ordering on two SQLite connections. Run ingress likewise creates its receipt and links its Run in one immediate transaction; `test/runIngress.test.ts` covers rollback on admission failure, duplicate authority/scope and a two-process admission race. An existing unlinked receipt remains ambiguous and fails closed; no external effect deduplication is inferred.
   Legacy root rollout and separate role bootstrap share the fixed rollout
   mutation lock. Rollout takes its existing FD9 before reading authority,
   autonomy convergence and systemd inventory evidence (removing the
   separate early FD8/unlock). The newly covered runtime version probe
   receives no inherited FD9.
   Both standalone entrypoints validate the same root-owned single-link
   inode and canonical parent, open nontruncating, and require exact absence
   of the managed receipt directory under the held lock. Accepted, pending,
   malformed, missing receipt within that directory, and dangling directory
   names all refuse legacy effects; no receipt lifecycle parser is added.
   Existing legacy sentinel clearing remains separate until the actual
   transition owner is integrated. This establishes caller exclusion at the
   existing admission boundary, not installed activation/rollback proof.

4. During writer termination, `contain_sqlite_writers` rechecks caller identity and ownership before escalation. A disposable process-tree test covers a caller opening the database during termination. This does not protect against PID reuse between observation and signalling and is not continuous writer exclusion.
   The same stop owner also enumerates loaded/activating, trusted-launcher
   `agent-bridge-desk-acp-<UUID>.service` units before any database-holder scan.
   Only canonical v4 UUID names verified transient with the exact default
   system.slice cgroup are stopped. Successful post-stop inventory absence
   (systemd --collect) replaces missing manager status only; the canonical
   cgroup must independently be absent under its known parent or recursively
   empty. New UUIDs in the post-stop inventory, unknown authority or evidence
   fail containment. Normal fixed-unit verification and the SQLite holder
   scan remain the same. `rolloutDeskContainment.test.ts` executes the actual
   owner with hermetic failure fixtures and bounded hosted real systemd
   units held before any SQLite open. This refines evidence for existing
   Contain/Offline guards, not a new state or continuous scanner. Late
   starts after the final snapshot still require the installed active and
   retained rollback launcher/inner runtime generation floor; no proof
   of arbitrary same-UID manual writers or installed live cutover.
   The optional standalone AF_UNIX listener and its nonwriter HTTP service
   must be stopped before that same Contain inventory; registered HTTP has
   exact unit and canonical cgroup proof but adds no DB role. Accepted socket activation instances (including
   activating before DB open) are verified against the fixed template,
   TriggeredBy listener and canonical cgroup; post-stop inventory still
   refuses newly observed writers. Reopening follows existing accepted or
   verified-rollback fence and sentinel release; the enabled listener's weak
   systemd wants link restarts HTTP independently of accepted ACP instances.
   This refines the same
   Contain/Offline/Release guards and adds no modeled transition or state.
   The real native socket regression proves the same accepted Run survives
   proxy death and settles once; it does not claim installed Desk readiness.

5. Writer exclusion: `contain_sqlite_writers` sets every managed database and sidecar to mode 000 (original modes recorded in `sqlite-fence-modes.json`) before scanning holders, so a process that opens after the scan is denied. Each `rollout-db.ts` invocation lifts the fence for its own run and restores it on exit; `run_db_tool` then re-scans holders and fails closed if any appeared inside that window. Backup records the original mode; the fence is released immediately before service start and last in `on_exit`. Regressions: independent late writer, respawning writer, caller late-open (not killed) in `test/rolloutHelper.test.ts`.
6. **Test consolidation:** the old in-memory `createEventReceipt` duplicate test was removed only after transferring both of its assertions (same ID on repeated create, and lookup by idempotency key) into the new two-connection regression. No process, WAL, Stop, rollback or transport integration test was removed. No shared state-machine runtime, new table, public API or CI framework was introduced.

## Merged qualification and remaining limitations

PR #1279 merged on `77be1be2c8649a9d0f2ee0e85d4f9e013f084d2b`. Its qualified head `1e29ef62e5dcc2c109c1399028d1e5e1d31c65cb` had all **14 bounded TLC configurations** pass, an expected `NoRetiredClaim` negative-mutation counterexample, and rollout real-process tests **136 passed / 1 skipped**. Typecheck, build, architecture lint and [hosted exact-head CI](https://github.com/Farstax/agent-bridge/actions/runs/45381217410) passed. The local full-suite run had environment-associated failures and is **not** a full local pass. These are historical qualification results; use current-head evidence for subsequent changes.

**Known unproven boundaries:**

- The mode-`000` SQLite fence does not block **root-privileged writers**. A same-user writer can open during a temporarily unfenced rollout-db tool invocation; the holder re-scan detects this afterward and fails closed rather than preventing the write. PID reuse between observing and signalling a process remains unaddressed. Real-process tests cover the mechanism; no TLA+ model proves its continuous exclusion.
- `EventReceipt.tla` assumes retention semantics and does not model concurrent receipt admission/pruning; that race has a real two-connection SQLite regression. No model proves exactly-once external effects.
- Finite models abstract some OS timing, process death, provider sessions, external operations and liveness; preserve implementation tests and record any new limitations.

To maintain this map, update the affected row and relevant `.tla` / `.cfg` as warranted; run TLC using the trusted local JAR and the [README procedure](README.md), run the owning implementation tests and the existing exact-head qualification when code changes. [RECOVERY.md](RECOVERY.md) is a historical record, not a current merge runbook.


### Transactional busy admission across transports (#1417)

`queueDisposition.ts::messageAdmissionPolicy` selects the busy action from the live Run, final-delivery phase, Stop, exact capacity claim and configured mode under the admission transaction. `BridgeDb.acquireMessageLane` owns the FIFO/live-Run guard and `enqueueBoundedMessage` owns the bounded enqueue for both request types. Messaging retains later input behind a provider-capacity wait without claiming its held receipt; ACP preserves refusal for new requests during that wait, legacy fail-fast, and opt-in receipt identity. The exact capacity successor still bypasses younger rows and links its claim under the existing admission fence. An ACP interrupt names the Run observed at admission, not a later successor. Stop containment and steering retain their existing owners. These refine guards on existing QueueStop/CapacityWait/OrdinaryContinuation transitions, not new modeled transitions. The capacity retention and preparation/final-delivery regressions are in `test/interactiveCapacityFallback.test.ts` and `test/executionLaneCorrectness.test.ts`; `test/acpOutwardQueueDrain.test.ts` and `test/acpOutwardCapacityRecovery.test.ts` exercise paired outward contracts and competing waits.

### Ordinary claimant authority across transports

`claimDueRunContinuation` issues an acquisition token and lease for every ordinary wake. Messaging ingress carries the original token in `InteractiveTurnInput`; `bindOrdinaryContinuationQueue` transfers it with the exact existing queue row in its admission transaction. `ordinaryContinuationAdmission` validates the original token, bounded lifetime, row ownership and eligible origin/session; ACP adds its existing authenticated Workstream selection checks. `linkRunContinuationRun` commits successor correlation before provider invocation. `reconcileRunContinuations` reclaims an expired token only when no successor or queued row exists; a linked Run is reconciled rather than replayed. `test/runContinuation.test.ts` covers claim rotation and queued messaging; ACP queue and capacity recovery suites exercise Workstream admission. The OrdinaryContinuation model abstracts the finite claim token/Stop/correlation rules; bounded TLC results are in README. Real process and installed wake evidence remains separate.

### Retained capacity receipt reconciliation

The CapacityWait model permits a terminal successor to leave its receipt behind (crash before retirement). The same retained-input retirement commits ingress receipt settlement via `settleQueueCorrelation` when an admitted successor is terminal or the capacity wait expires, including all contributing IDs of a Telegram album. The model's queue receipt is not an individual ingress receipt; the existing EventReceipt Finish transition is reused, with grouped settlement exercised in `test/runContinuation.test.ts`. ReconcileReceipt abstracts the exact linked-successor check and retirement in `reconcileLinkedCapacitySuccessor` in `src/runContinuation.ts`: the existing lane lock and process-absence evidence guard retirement of the retained IDs; terminal disposition is reconciled before claiming another wake, including at expiry. Completion requires a done successor and retired receipt; failed/cancelled successors are not replayed. `test/runContinuation.test.ts` exercises all three terminal outcomes and preservation of unrelated receipts. The model abstracts the lock, process evidence, filesystem cleanup and retry telemetry; it does not prove those runtime mechanisms. TLC results are in README.

### Terminal settlement and queue disposition on every surface

Telegram albums correlate several per-update ingress receipts to one queue row using the existing `event-receipt:` key (a comma-separated list of receipt IDs; single IDs remain compatible). Core fans out the same existing Link/Finish operations at Run admission and queue/Run retirement. `test/mediaGroupAttachments.test.ts` exercises real poll admission, grouped dispatch, queue recovery after reopen, duplicate updates, cancellation and failure. The EventReceipt model describes each contributing receipt independently; no new receipt state or transition is introduced.

`EventStore.settleAcceptedRun` commits the Run compare-and-swap, the consumed queue rows, the durable origin (event receipt, routine occurrence or wake) and the transport projection in one lane-fenced transaction. A crash therefore leaves either running work, which `recoverLane` settles, or one final disposition. A failed transaction rolls back completely; `EventStore.settleAcceptedRunToTerminal` owns retry for that same admitted Run, re-reading durable status and exact lane ownership on every attempt and never replaying provider execution. `test/engine.test.ts`, `test/acpOutwardQueueDrain.test.ts`, and `test/eventStore.test.ts` cover messaging and ACP settlement, transient-write recovery, and fencing. The models do not prove external delivery, provider evidence, attachment cleanup or implementation refinement.

Every durable transition takes the SQLite write lock at its start. A deferred read-then-write transaction failed at once with `SQLITE_BUSY_SNAPSHOT` under concurrent surface processes and could lose the final lane unlock; `test/executionCapacityProcesses.test.ts` runs four real surface processes against one database and one host cap.


### Correlated child report completion of a yielded delegated objective

The EventReceipt `CompleteFromReport` action abstracts atomic Advance + Finish:
`parentTaskForReportWake` resolves the retained child task's exact numeric upstream
task scope, workspace and endpoints; `settleCollaborationTask` requires the
admitted report wake's explicit complete outcome and the parent's current
unadmitted ordinary continuation. It moves the existing parent Run link, retires
that exact wake using the existing cancellation transition, then settles the
parent with the actual report Run. The child receipt and upstream report are
committed by the same lane-fenced terminal transaction. The ordinary model's
existing Stop/cancel transition remains unchanged. `test/acpOutwardQueueDrain.test.ts`
exercises pending, claimed and queued old wakes, a parent whose receipt advanced to a
successor, and unrelated, blocked or unconfirmed report runs. The bounded
EventReceipt model abstracts exact task scope, provider disposition and the
continuation claim; executable tests cover that cross-owner correspondence.

**Receipt-aware admission compatibility (Platform #2045).** The prospective
release owner will durably publish the closed receipt before BEGIN IMMEDIATE
idle observation across roles. The SQL scalar in `src/rolloutAdmissionGate.ts`
runs inside the consequential SQLite write (not before a nested savepoint).
New lane / Run / queue / claim / capacity / event-dispatch / routine-occurrence
writes require it. Existing authorized Run settlement, pending continuation
intent, passive resumption intent and exact claim release remain possible; a
pending record is not provider-dispatch authority. Existing database triggers
remain unchanged during the compatibility release. `test/rolloutAdmissionGate.test.ts`
uses a separate process blocked on a real writer lock, nested deferred
savepoint, reused prepared statement, and atomic receipt replacement. The
fixture is not proof of installed writer exclusion. Full ingress/launch
quiescence through health, durable recovery and an eligible gate-aware
rollback floor must be proved before the old trigger owner is removed. The
transaction-owned initialize-only ACP probe does not add an admitted action or
change any RolloutFence transition: no prompt/session methods are registered,
and the verifying phase stays closed to the shared scalar. Actual compiled
systemd/receipt/descriptor checks and ordinary refusal are tested in
`test/rolloutDeskContainment.test.ts`; the private root caller and installed
candidate/rollback proof remain separate.


**Native receipt joined release.** RolloutFence NativeClaim/NativeRefuse/
NativeJoin/NativeRequeue/NativeOwn map to existing native receipt claim,
pre-Run rollback, joined media-buffer cleanup and exact receipt CAS in
`src/engine.ts` / `EventReceiptRepository`. A received row is not published
before the original dispatch's matching local dedupe marker is cleared;
linked Run and correlated queue authority is never replayed. Telegram reuses
the existing poll loop and Slack its existing database probe (initial
interrupted reconciliation once, later received-only scans). The legacy
fence marker remains a closed scan hint until exact-token release; trigger
and receipt SQL still decide the write. Tests: `telegramPollAdmission.test.ts`
immediate competitor and exact legacy constraint, `telegramRolloutProcess.test.ts`
real subprocess startup/claim/reopen/settlement, `slackStandaloneProcess.test.ts`
actual socket startup and subsequent probe. The model is one abstract receipt,
not a refinement proof or installed ingress/whole-writer health claim.

**Direct ingress and joined shutdown.** RolloutFence DirectAccept/DirectStart/
DirectRefuse/DirectFinish map to `runIngress.ts`: authenticated acceptance
checks the shared receipt and legacy marker under the immediate transaction
before lane recovery or duplicate lookup; the existing start marker and lane
claim commit together. A gate-refused transaction rolls both back, and only an
exact still-unstarted linked receipt and Run with no competing lane may settle
as rollout-in-progress. A started Run is never retried through that refusal.
NotifyStart/NotifyFinish map to the owner notification HTTP handler's last
pre-send check and join of accepted deliveries on shutdown, even after client
disconnect. The Run socket likewise joins accepted dispatches. `runIngress.test.ts`
checks duplicate and competing authority; `telegramRolloutProcess.test.ts`
checks actual direct sockets against a managed receipt fixture. Contain/Offline
require joined started work in this abstract model. The deployed owner must
still prove real process/launch quiescence and its existing bounded shutdown
policy; neither this model nor socket tests prove vendor delivery after a crash.

**Native reset and Discord direct ingress.** RolloutFence ResetStart/ResetFinish/
ResetPartial model separate local cancellation admission and final reset.
With no existing cancellation, the immediate write transaction evaluates the
shared receipt/legacy gate before synchronous containment, and joins its
promise outside the transaction. With an existing augment/interrupt, the same
writer checks the gate and exact current cancellation record/mode, commits,
then synchronously invokes the existing Stop escalation before yielding.
Its own discard transaction and postcommit attachment cleanup remain outside
the admission transaction. Already-requested Stop is joined without a new
escalation. After either existing cancellation joins, Reset never initiates
another containment; it only tries a fresh gated lane acquisition. Later
queue/continuation/provider-session/scratch mutation is separately admitted
under exact ownership. Closure before escalation leaves that cancellation and
its accepted pending work intact. Closure after admitted escalation allows
the original Stop's retirement, reports partial disposition truthfully, and
does not clear session/notes or replay the reset. Closure after no-existing-
cancellation containment instead preserves pending/session/note state.
The model abstracts both admission boundaries; it does not model exact
local cancellation record identity or individual attachment operations.
`executionLaneCorrectness.test.ts` exercises these implementation-specific
boundaries, writer-completion failure, explicit Stop, a retained successor
and successful open-gate escalation. `discordRolloutProcess.test.ts` verifies
authenticated direct ingress refusal before deferred ACK and after an ACK or
passive history-fetch race, active Stop and shutdown joining through the
real gateway/REST path with hermetic transport. Shared management mutations,
native metadata/launch quiescence and the root transaction owner have separate
activation proof requirements. No new reset receipt or replay path is introduced.


**Small isolated guest installer.** The existing RolloutFence transitions
remain the abstract contract: CloseGate is the durable draining receipt;
Fence(r) is the completed SQLite writer barrier and idle read for each known
role, not another legacy trigger. Stop requires the durable restart cohort
after that recheck; Contain requires real systemd cgroup retirement and the
existing SQLite holder proof. Offline cannot migrate until the completed
backup manifest digest is bound in the backed_up receipt. Verify leaves
admission closed until release and service evidence agree; Accept is the
durable accepted receipt. Recovery never restores visible acceptance. The
temporary-files/SQLite fixture in `test/guestInstall.test.ts` exercises
interruption before/after these boundaries with fake external service and
component tools, including an uncommitted preclosure writer. Hosted guest
boot, prior component custody, private initialize, applied migration and
rollback remain separate acceptance boundaries. TLC checks the same abstract
model, not the new owner's implementation or power-loss durability.


### Controlled rollout reconciliation evidence (#1604)

RolloutFence's existing Contain/Offline guards require the contained cohort.
The implementation reads its Run, lock and claim cohort inside the immediate
transaction, refuses before any mutation if a running or ownership-referenced Run
process is present or ambiguous, and rechecks the same cohort before retiring claims and locks.
Changed evidence rolls back settlement and every audit. The rollout DB CLI
uses the exact returned settled Run IDs; historical audit rows are unchanged
and continuation still requires unique proven audit evidence.
`test/rolloutLifecycle.test.ts` covers mixed cohorts, changing observations,
real subprocess CLI refusal/retry and original ownership retention;
`test/rolloutContinuation.test.ts` covers ambiguous refusal followed by genuine
reconciliation and post-fence admission. No abstract transition changes:
the model does not establish continuous OS process exclusion, which remains
the offline owner's existing responsibility. Atomicity is per SQLite database;
all-role writer containment and abort/recovery on a failing database remain
with the existing outer rollout owner. The CLI does not return success on a
partially processed multi-database invocation.
