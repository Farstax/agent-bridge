# ADR-005: Farstax Desk Workstreams over outward ACP v1

Status: accepted (#1101). Consumer: Platform #1355 (Farstax Desk).

## Decision

A **Workstream** is one outward ACP session (`outward_acp_sessions`) bound to
one stable Bridge conversation ID (`acp:<uuid>`). It is not a provider, bot,
repository or provider session. No new identity or transcript table exists:
title and archive state are two nullable columns on the existing session row
(schema v25), and history stays in the existing conversation turns that
`session/load` already replays.

Desk uses the existing **workspace-local stdio** outward ACP agent
(`npm run acp:serve`). Standard ACP v1 methods are unchanged. Controls with no
ACP v1 equivalent use the ACP extension-method namespace and are advertised in
`agentCapabilities._meta["agent-bridge"]` when wired:

| Method | Params | Result |
| --- | --- | --- |
| `_agent-bridge/workstreams/list` | `cwd`, `includeArchived?`, `includeProviders?` | `workstreams[]` with `status`, optional `providers[]` |
| `_agent-bridge/workstreams/update` | `sessionId`, `cwd`, `title?`, `archived?` | `workstream` |
| `_agent-bridge/workstreams/status` | `sessionId`, `cwd` | `workstream`, `status` |
| `_agent-bridge/workstreams/select_provider` | `sessionId`, `cwd`, `provider` | `workstream`, `status` |
| `_agent-bridge/schedules/list` | `cwd` | `continuations[]`, `routines[]` |
| `_agent-bridge/schedules/manage` | `sessionId`, `cwd`, `kind`, `id`, `action` | `accepted: true` |
| `_agent-bridge/commands/list` | `sessionId`, `cwd` | provider-aware `commands[]` with route, availability and reason |
| `_agent-bridge/commands/run` | `sessionId`, `cwd`, `command`, optional `argument`, `select`, `confirm`, `provider` (negotiated read only) | command result and selectable options |

Create is standard `session/new` followed by an optional `update` for the
title. Every per-Workstream call must present the session's `cwd`, as
`session/load` already requires. The stdio process pins an authorised workspace
root from trusted `BRIDGE_ACP_WORKSPACE_ROOT`, falling back to `BRIDGE_PROJECT_DIR`
(or the launch directory), resolves the
requested `cwd`, and rejects paths outside that root before creating or using
a Workstream. Platform must launch the process for the principal's workspace
and must never forward a client-chosen root. Archive is metadata only; an archived Workstream can
still be loaded and prompted, and `update` with `archived: false` restores it.

Command entries reuse `src/commands.ts` and existing setting, provider switch,
cancellation, reset and side-question owners. Literal `session/prompt` text is
forwarded to the provider; Bridge commands require the explicit command extension. `/queue_mode` uses the shared setting for clients opting in to busy messages;
legacy ACP v1 clients continue to reject concurrent prompts (see Busy messages). `/sensors` and `/autonomy` fail closed because this local ACP
surface has no authorisation context for those controls. `/stop` uses the
active outward Run cancellation path; `/reset` requires explicit confirmation
and runs under the conversation lane fence. Model and effort choices are scoped
to the Workstream conversation and provider, inheriting workspace settings until
overridden. "Use workspace default" clears one override; "Use provider default"
explicitly leaves that field provider-controlled. Task-specific choices take
precedence without changing persisted preferences. OpenCode model choices remain
explicit conversation-scoped spending authority and never inherit a workspace
model.

For first-use provider discovery without a Workstream, callers may set
`includeProviders: true`. The top-level `providers` list uses the same configured
chain and availability snapshot as Workstream status, even when the Workstream
list is empty. This is advisory availability, not execution or sign-in
authority. Older peers may omit the field; absence is not evidence that a
provider is available or unconfigured. Without the request flag, legacy
empty-list reads need no provider probe.

### Provider-targeted choice reads

When `agentCapabilities._meta["agent-bridge"].providerChoiceReads = 1`, clients may
send `provider` on argument-, selection- and confirmation-free `/models` or
`/effort` requests to the existing `commands/run` method. Do not send the
parameter to older agents, which may ignore it and answer for the selected
provider. Omitting it retains the existing interactive discovery/selection
path. The requested provider must be available in the authorised Workstream.
There is no provider switch, native setup, Run admission, preference change,
binding write, or cache hydration on the explicit read path.

These reads project existing provider catalogue observations through the
same model/effort option presentation and token owner. The freshest consistent
in-process or persisted observation is accepted within the existing 15-minute
refresh window. Cold, stale, missing or conflicting evidence returns
`options: []` and `choiceContext.status: "unavailable"`, not speculative native
startup. All ordinary command selections still validate against their actual
selected provider.

`choiceContext = { provider, model, status, observedAt }`. For `status:
"observed"`, `observedAt` is the observation's epoch milliseconds; `model` is
the opaque advertised model that the Workstream's configured preferences
currently select, or null when unknown/provider-controlled. This does not
claim the model used by a future Run. An effort read is observed only if the
same complete provider configuration observation contained the matching
model and selectable effort values. Otherwise the result is unavailable
(`observedAt: null`, no options). Persisted provider catalogues retain an
optional model association for the effort list, not a session selection;
per-session current values are still stripped. Older snapshots lacking the
association can warm models but cannot prove model-specific effort.
Clients must use the returned provider and model context when caching,
and fall back to normal interactive discovery on user intent if unavailable.

Embedded ACP `image` and `resource` payloads are staged for one Run in a
private, randomly named directory under the validated Workstream `cwd`. Supported files
are text/code, JSON, CSV, logs, Markdown, PNG, JPEG and PDF. Input allows up to
16 files, 16 MiB per file and 32 MiB total. Names are reduced to bounded safe
filenames, and content stays inside the authorized workspace. Unsupported
blocks and file types fail before provider execution. Staged files are removed
after success, failure or cancellation. The existing daily maintenance owner
removes only owner-marked staging directories more than 24 hours old when
the staging process is known to be absent. Legacy directories without a
process marker are retained because their ownership cannot be proven. A `resource_link` alone is metadata, not uploaded bytes,
and is not treated as an attachment.

Accepted outward user messages in `_agent-bridge/workstreams/history_page`
may include `attachments: [{ name, mimeType, size }]` as presentation-only
metadata, including accepted queued submissions. This is derived from validated
embedded payloads, with the sanitized staging basename (without its numeric
collision prefix) and decoded byte size. Entries preserve order, including
duplicate names. No file body, URI, path or thumbnail is stored in this metadata;
provider-facing transcript text and staging/retirement remain unchanged.
Historical messages without this evidence omit the field rather than infer it.

`agentCapabilities._meta["agent-bridge"].replyReferences = 1` additionally
advertises retained assistant reply references. A complete retained outward
assistant group in `history_page` can include `replyTarget: { id, excerpt,
truncated }`. The opaque ID binds the exact assistant row group and its user
root, not the display ordinal or native provider session; the excerpt is
bounded to 1,000 UTF-16 units (including its ellipsis). Legacy/unproven or
display-only rows have no target. A client submits only the ID in
`session/prompt` metadata `agent-bridge/reply-target`, with the advertised
busy-message opt-in and stable request ID. Bridge resolves it within that
same outward Workstream. Later assistant rows may extend the displayed answer;
the exact original prefix retains its original quote when its root, row
range and content digest still agree. Missing, changed, cross-boundary or
mismatched selected rows refuse. The bounded quote is serialized as reference
material, not new instructions.
An accepted request replays the original receipt before source revalidation;
reuse of its request ID with a different target refuses. Queue, steering,
fallback and ordinary provider context retain the accepted quote. The
accepted user history message carries the immutable snapshot as `replyTo`,
and its text is the original human message; legacy `session/load` also
projects clean text. The snapshot belongs to the accepted turn and the
request binding follows normal receipt retention. Old clients need no new
fields; a client must not submit a reply to a guest that doesn't advertise
the capability.
Scheduled and manual routine occurrences admitted on outward ACP carry
`collaborationOrigin: { kind: "routine", title }` in their accepted user-turn
projection. The name is captured with the verified queued occurrence and
persisted with the accepted turn, so later edits, deletion or restart cannot
change its provenance. A previously queued occurrence without a name snapshot
uses `title: null`; already admitted historical messages remain unchanged.
Provider-facing instruction text is unchanged and no origin is inferred from
literal prompt content.

## Schedules (opt-in capability)

When `agentCapabilities._meta["agent-bridge"].schedules = 1`, clients can list schedules for the exact authorised workspace cwd, including archived Workstreams. The server selects records by persisted Workstream identity, not client-provided owner or conversation IDs. The fixed standalone Desk ACP socket unit enables this existing capability under the verified outward-only installation profile, which requires the supervised continuation worker. Negotiation advertises support for that worker; it does not prove the worker is live or that a scheduled occurrence has executed.

- `continuations`: id, sessionId, title, reason, dueAt, expiresAt, pending/claimed state, capacityWait and cancellable. Only live pending/claimed records appear; cancellation refuses a successor that has already been admitted.
- `routines`: id, sessionId, title, name, schedule (once/weekly), timezone, enabled, archived, resumable, nextAt (UTC ISO timestamp or null). nextAt is the scheduled time, not a promise of provider availability. Archived Workstreams cannot run/resume routines. A client must cancel outstanding continuations and pause routines before archiving; the existing fenced Workstream update rejects archive if a routine remains enabled. An elapsed or already claimed one-shot cannot be resumed; an explicit run-now request is still available.
- Manage accepts kind `continuation` + action `cancel` or kind `routine` + action `run`, `pause`, `resume`, `delete`. A run request triggers the existing scanner; acceptance does not prove execution. Pause/delete affect future admission, not already accepted Runs. Cancellation never stops an unrelated active Run. A cancelled claimed ordinary continuation cannot subsequently create a Run. Re-list after management.
- The active Run's `agent-bridge-outcome list-continuations` / `cancel-continuation ID --reason "TEXT"` expose that same ordinary cancellation owner to the resident agent, scoped to its exact authorised Workstream. They do not record a Run outcome, grant cross-Workstream access, cancel capacity/recovery waits, or interrupt an admitted successor. The agent uses these only for an owner-authorised cancellation; the prior Run and unrelated queue items retain their existing settlement and admission semantics.
- Creating or editing stored instructions stays conversational and uses the existing confirmation Skill.
- Routine cadence is deliberately narrow: `once` (one local date and time) or `weekly` (chosen weekdays at one local time), at whole-minute resolution in the Workstream's timezone. There is no sub-minute, interval ("every N minutes") or cron schedule; an agent asked for one should say so and propose a supported alternative rather than approximating it. Observed in installed qualification: such a request was correctly refused without creating a routine.

## Status truth

`status.state` comes only from the latest durable Run of the conversation:
`running`, `failed`, `cancelled`, `attention` (provider recorded a `blocked`
outcome) or `idle`. `status.queued` is the count of durably accepted messages
that have not started (see Busy messages). A non-opted-in client's second
concurrent prompt is still rejected as busy. Bridge never infers attention from message
text or timing. At outward-service startup, existing guarded lock and Run
reconciliation runs only for the outward ACP surface. It proves provider child
absence, releases an expired stale lock, and marks an interrupted durable Run
failed before serving new requests.

## Deferred capacity (opt-in, #1114)

Standard ACP v1 clients retain immediate request/response semantics. Desk may
opt in only when `agentCapabilities._meta["agent-bridge"].deferredCapacity`
is advertised. It sends `session/prompt._meta["agent-bridge/defer-capacity"] = 1`.
After durable admission of the failed Run, original input and retained
attachments, Agent Bridge may return `stopReason: "end_turn"` with metadata
`{"agent-bridge":{"outcome":"deferred","runId":"..."} }`. This ends the ACP
exchange, not the task. Desk must verify the same Run ID and `waiting`
Workstream status, then observe eventual completion through durable history.

The existing continuation runner, supervised independently of Desk, owns
bounded wake, retry, restart and expiry. A successor Run is linked before any
execution; retained input is released only after durable completion is proven.
Waiting blocks concurrent mutation; `_agent-bridge/workstreams/cancel_deferred`
cancels pending waits under a fence, not active provider processes.
Ordinary prompts keep ephemeral staging; only opted-in waits retain input.
Busy-message queueing (above) is separate: capacity deferral keeps its own
continuation record. Installation is owned by workspace release convergence, not Desk launch.

## Busy messages (opt-in, #1130)

Communication adapters translate and deliver. Bridge Core admits, executes,
coordinates and recovers. Outward ACP therefore uses the same durable
admission, queue, lane fencing, provider fallback and recovery as Telegram,
Discord and Slack; it has no queue of its own.

**Contract.** Standard ACP v1 clients keep fail-fast busy (`-32002`). A client
may submit during an active Run only when
`agentCapabilities._meta["agent-bridge"].busyMessages` is advertised and the
prompt carries `_meta["agent-bridge/busy-messages"] = 1`. Optional
`_meta["agent-bridge/request-id"]` (`[A-Za-z0-9._:-]{1,128}`) makes a
submission idempotent.

An accepted response is **not** a completed provider response. It returns
`stopReason: "end_turn"` with
`_meta["agent-bridge"] = { outcome, queueId, mode, position, requestId }` where
`outcome` is:

- `queued`: durably stored in the shared `pending_messages` queue (bounded depth
  5); it will run in order as its own Run. `position` is one-based.
- `steered`: injected into the live provider turn (augment only).
- `running` / `settled`: a repeated `request-id` answered from durable state;
  `settled` carries the terminal `status` and `runId`. A request is never
  admitted twice.

Progress is read from `status.queued` and the existing Workstream status and
history; Desk must not guess or silently retry an uncertain admission, and
should resend with the same `request-id` instead.

**Modes** are the shared per-lane busy-message setting (`/queue_mode`, default
`queue` for outward). `queue` stores the message. `interrupt` stores it, then
stops the active Run, wherever its owner process is, and the stored message
runs next. `augment` steers a live turn only when the owner is this process and
the provider qualified for steering. When steering is unavailable or the
provider definitively reports non-injection, Core contains the active
invocation and resumes the amended objective from the original instruction
and ordered additions, with inspect-first preservation guidance. The active
instruction and attachments are retained through the existing lane and queue
owners. If the Run has already finished, the addition runs normally. A lost or
ambiguous acknowledgement remains `uncertain` and is never resubmitted. The row is
marked before submission, on every surface: only the provider's explicit
non-injection answer returns it to the queue, and a lost or ambiguous
acknowledgement settles `uncertain` without a retry. Messages are steered one at
a time in arrival order. An acknowledgement still missing when the provider turn
ends is lost; it cannot reach the next Run. Stop and `interrupt` start
cancellation at once, without waiting for a steering answer. Every Run keeps
the Workstream until its supervised provider attempt and exact lane settlement
finish. Detached tools may outlive a completed Run and do not hold the lane.
Stop answers `pending` until its owner confirms settlement or exact-owner
recovery reconciles an exited owner; the stored message starts by itself
afterwards.

**Ownership and recovery.** Any ACP process, or the supervised workspace
worker, may run queued work: the lane lock and a per-row claim give exactly one
owner. A Run is linked to its queue row in the transaction that creates the
Run. A restart that finds a row whose Run may already have started settles it
as failed (`interrupted`) and never replays it. The v27 upgrade preserves existing receipt and successor links, marks previously claimed input as possibly executed, and leaves unrelated queued input available. Provider cancellation is staged and committed with queue and continuation settlement in Core. A verified capacity rejection can transfer the retained request to a durable
capacity wait, subject to its existing expiry and authority; other terminal Runs settle it.
The Core shares a single inspection-first reconciliation allowance per logical Run across provider, model, session and missing-outcome recovery. Exhaustion or uncertainty is terminal; only positively proven pre-submission failures may use ordinary availability fallback or defer on capacity. Queued
progress needs a live ACP process or the worker; accepted work is never lost,
but it does not run until one exists.
The resident worker discovers work on later ticks while other Workstreams are
active, and starts independent lane drains concurrently under the host limit.
An admitted Run stays linked to its exact acquisition through terminal settlement. Recovery cannot replace that acquisition while its exact owner lives; after owner exit, observable Run and acquisition ownership govern recovery. Detached tools may outlive a completed Run and do not hold the lane.

A lane remains fenced while terminal settlement writes fail; the live owner
retries them before it admits the next queued request.

`BridgeEngine.recoverPendingQueue()` owns the queue claim, ordered drain and
row retirement for every surface, including ACP. ACP supplies the claimed
message execution callback and updates its protocol receipt; it does not own a
second queue-drain loop. ACP keeps private attachment snapshots until the
callback or capacity handoff has settled the row.

**Stop** from another process records a durable request for the exact Run id,
which the owning process observes and handles with its normal fenced
cancellation. Locks are never released by the requester; an exited owner is
handled by the existing exact-owner recovery.

Stop distinguishes **requested** from **confirmed**. `/stop` returns
`stop: "confirmed"` only when the Run is terminal, the lane owner has settled
and released its lock, and no queued message or capacity wait can execute. If
the owner has not confirmed within the bounded wait (hung provider, unresponsive
or vanished owner), it returns `stop: "pending"`: the Run may still be
executing, no lock was released and nothing was replayed. A client must show
pending as unconfirmed and re-check status; `/reset` refuses to proceed while
Stop is unconfirmed. The
`session/cancel` notification has no reply, so a client that needs the result
uses `/stop`.

**Rotate** is separate from Reset and Stop. The explicit `rotate` command
(and the write-scoped MCP `rotate_workstream` tool) requires confirmation.
MCP callers pass `confirm: true`. The optional `provider` is recommended:
pass the `status.selectedProvider` confirmed from `get_workstream` so a changed
selection is refused before any Run is cancelled. When omitted, Rotate uses
the provider selected when the command starts, as before.
It contains only the active Run through the existing cancellation path, then
clears the selected provider's ordinary session binding under the Workstream
mutation fence. The next Run on that provider uses the existing fresh history
and working-notes seed. Rotation neither wipes notes nor discards accepted
queued work and does not modify collaboration task bindings. It refuses before
cancelling an active Run if a live continuation depends on the binding being
cleared or a capacity wait owns the lane; leaving the continuation row alone
would not preserve its authority. Under the fence it checks again before
changing the binding.

**Attachments** accepted into the queue are copied into the existing private,
bounded, owner-marked retention before acceptance is acknowledged, survive the
submitting connection, and are released only after the row settles. A queued
snapshot has no age expiry while a queue row references it. The existing
maintenance job reclaims one only when it is also older than an hour, owner-verified
and referenced by no queue row (a crash between retention and the row insert);
otherwise it is kept.

**Stop and cancellation are different operations.** A user-facing `stop`
atomically fences new admission, removes queued and claimed rows for the
Workstream, and records cancelled receipts for idempotent retries. It then
cancels the active Run through its owner. Unstarted attachment snapshots can
be released after row removal; a claimed snapshot stays until the owner has
settled its Run. If the owner does not confirm within the wait bound, Stop
remains pending and admission stays fenced until owner or exact-owner
recovery settles the Run and the existing outward worker clears the fence.
Repeated Stop is safe. Standard ACP `session/cancel` cancels only its active
request and leaves previously accepted queue work intact. Interrupt mode also
cancels only the active Run and preserves the replacement message.

Outward provider execution participates in the configured shared execution
capacity coordinator through `BridgeEngine`. The supervised outward worker
processes capacity-wait recovery and authorised ordinary unattended Workstream
continuations. Ordinary admission validates the persisted claim and Workstream
selection policy before creating a successor Run.

## Provider selection

`select_provider` accepts only a configured chain member that is currently
installed and authenticated. It takes the conversation lane for the write, so
a Workstream with an active Run fails with the busy error (`-32002`) and the
in-flight Run is never retargeted. The selection is stored with the existing
interactive CLI preference and manual-switch handoff (same as Telegram
`/cli`), so it survives restart, keeps the conversation ID and starts the new
provider with a fresh provider session. Fallback still advances along the
configured chain from the selected head. `status.selectedProvider` is the
durable choice; `status.nextProvider` is the provider the next Run starts
with, which differs after an in-process fallback.

## Trust boundary

The stdio process runs as the workspace owner UID and holds the only DB
handle. OSS opens no listener. Platform owns login, tenant identity and any
browser-facing gateway; it must reach this process only through a broker that
runs as the workspace UID (see #1056 for the cross-UID invariant). Provider
credentials never leave the workspace.

## Rollback

v25 adds nullable columns without changing existing session data. Production
services require an exact schema-version match, so the previous release must
not open a v25 database directly. The guarded rollout's failure rollback
restores the verified pre-migration database backups before it restarts the
previous release. Do not downgrade `user_version` or switch the release
pointer alone.
