# ACP provider-runtime boundary

Agent Bridge uses Agent Client Protocol (ACP) v1 as the canonical inward
provider-runtime contract for providers that have completed ACP migration.
This is not a second agent runtime and not a proprietary wrapper around ACP.

Pinned SDK: `@agentclientprotocol/sdk@2.16.1` (stable ACP v1 entry point).
Pinned Codex ACP adapter: `@agentclientprotocol/codex-acp@2.18.0`
(maintained implementation; bundled in the active Agent Bridge release).
Pinned Claude ACP adapter: `@agentclientprotocol/claude-agent-acp@0.120.1`
(official Registry distribution; bundled in the active Agent Bridge release).
Pinned Grok ACP distribution: `@xai-official/grok@1.0.116` (`grok agent stdio`;
official Registry `grok-build` 1.0.116). The package bin symlink is rewritten
to a relative `grok-native` link at install so release artifacts stay
self-contained.
Pinned Agy ACP distribution: official Registry `antigravity-acp@1.2.1`
(`agy_acp_server.par` with args `--uid=`). The binary is not npm-bundled;
ordinary Runs never download it. Set `AGY_ACP_COMMAND` to the installed
server path.
Pinned Cursor ACP distribution: release lock `cursor` 2026.11.22-e9042b2
(`cursor-agent acp`; binary 2026.11.22-e9042b2). The Cursor CLI is not
vendored into git or npm; ordinary Runs use `CURSOR_ACP_COMMAND`, the
installed `$HOME/.local/bin/cursor-agent` link, or PATH `cursor-agent`
if that link is absent.

## Installation and update paths

Every release-locked ACP provider has a declared installation owner:

| Runtime | Installation path | Authority |
| --- | --- | --- |
| ACP SDK, Codex ACP, Claude ACP, Grok ACP | `npm install` in the immutable release | release deployment |
| Agy ACP | `scripts/install-agy-acp.sh` | guarded root release activation |
| Cursor ACP | `scripts/install-cursor-acp.sh` | guarded root release activation, writing only to the configured bridge user's home |

Cursor is a release host component. During guarded rollout it is converged and
version-checked before the release pointer may switch; an installation failure
therefore aborts activation. The installer downloads the immutable archive
named by the compiled release lock, rather than the vendor's mutable update
channel, and refuses a binary whose `--version` does not match that lock.

Fresh source installation and `scripts/upgrade.sh --update` use the same
Cursor installer. They run `npm run build` first so every installer reads the
compiled, release-locked registry. Ordinary Runs never install or update an
ACP runtime.

## Ownership
1. **Agent Bridge owns** durable Run/conversation identity, routing and
   fallback, queues and interrupt admission, `/stop`, cancellation and
   fencing, workspace locking, authority/policy, routines, context/soul
   policy, Telegram/Discord delivery, health, and Bridge-level telemetry.
2. **ACP owns** agent communication: initialize, session lifecycle, prompt,
   `session/update`, cancel, stop reason, usage, and permission requests.
3. **The provider agent owns** reasoning, tools, and native provider session
   state.

## Opt-in ACP protocol traces

For provider qualification or an adapter incident, set
`AGENT_BRIDGE_ACP_TRACE_DIR` to an absolute, operator-owned directory before
starting a Bridge process. Each ACP Run writes `<run-id>.jsonl` there with
mode `0600`. Unset the variable to disable tracing; no trace state is created.

Records contain only sequence, session id, update class, text chunks,
message/tool identifiers and status, terminal stop reason, plus the Codex
commentary/final-answer phase when present. Text fragments are kept as received
except configured provider credentials are redacted. Trace files never include
environment values, authentication data, arbitrary `_meta`, or tool inputs or
outputs. Delete the operator-owned trace directory when the investigation is
complete. `normalizeAcpTraceJsonl()` in `src/acp/eventTrace.ts` replaces session,
request and tool-call identifiers with deterministic placeholders for a fixture;
it preserves record order and sanitized text.

Do not use a provider ACP session ID as Agent Bridge's durable identity.
The mapping is:

`Bridge conversation/run identity -> provider ACP session ID`

It is persisted in `acp_session_bindings` (schema 16) so fresh sessions,
resumed sessions, Bridge restart, and later provider handoff keep the
outward conversation identity stable.

`acp_session_bindings` follows the same seven-day stale-session policy as
legacy provider sessions (`bridge_state`), keyed by `updated_at` (last
successful use) rather than creation time. A binding untouched for seven
days is rejected on read even before maintenance runs; the existing daily
maintenance owner later removes the stale native-resume pointer. Bridge
conversation identity is untouched, so the next turn starts a fresh ACP
session automatically.

## Canonical ACP provider onboarding

A straightforward Registry-listed ACP provider should require only:

1. an Agent Bridge provider id;
2. an ACP Registry agent id and exact release-locked qualified distribution/version;
3. small provider policy hooks only for genuine auth, authority, configuration,
   error, or presentation differences; and
4. provider qualification.

It should not require a provider-specific runtime, parser, session, doctor,
qualification, or messaging module. Runtime lifecycle, replay, cancellation,
completion, telemetry, redaction, supervision, and session mapping belong to
the shared ACP path.

If an ACP agent is absent from the public Registry, a release may own a narrow
launch override, but it must feed the same generic ACP runtime rather than
creating a parallel provider-extension system. Mutable Registry latest is
never resolved during an ordinary Run.

## Codex runtime

Codex runs through the managed ACP adapter. There is no native `codex exec`
execution path or ACP-vs-legacy runtime selector.

```bash
CODEX_ACP_COMMAND=...               # optional override of the bundled adapter
CODEX_ACP_ARGS=...                  # optional extra adapter argv
```

The pinned adapter ships with the Agent Bridge release as
`@agentclientprotocol/codex-acp@2.18.0`. Fresh managed installation and
source `npm install` both obtain it. Execution, doctor, health, qualification,
and runtime inspection resolve the same launchable artifact:

`$BRIDGE_CURRENT_RELEASE_DIR/node_modules/.bin/codex-acp`

Set `CODEX_ACP_COMMAND` only to override that bundled path. There is no
silent fallback to `codex exec` if the adapter is missing. Managed install
and upgrade preserve `CODEX_ACP_COMMAND` and `CODEX_ACP_ARGS` when configured.

## Claude runtime

Claude uses the same managed ACP lifecycle as Codex. There is no native
Claude stream-json invocation or parser path.

```bash
CLAUDE_ACP_COMMAND=...              # optional override of the bundled adapter
CLAUDE_ACP_ARGS=...                 # optional extra adapter argv
```

The release owns `@agentclientprotocol/claude-agent-acp@0.120.1` and resolves
the default executable as
`$BRIDGE_CURRENT_RELEASE_DIR/node_modules/.bin/claude-agent-acp`. Session
mode stays `default` for safe and trusted runs because Agent Bridge answers
ACP permission requests. Claude setting sources are disabled for every
Bridge run so local allow rules cannot bypass that authority. Strict
tool-free runs also disable built-in tools, external MCP configuration, and
all configured tools through Claude ACP session metadata.

## Grok runtime

Grok uses the same managed ACP lifecycle as Codex and Claude. There is no
native `grok -p --output-format streaming-json` invocation or parser path.

```bash
GROK_ACP_COMMAND=...                # optional override of the bundled CLI
GROK_ACP_ARGS=...                   # optional extra argv; default is `agent stdio`
```

The release owns `@xai-official/grok@1.0.41` (Registry `grok-build` 1.0.41)
and resolves the default executable as
`$BRIDGE_CURRENT_RELEASE_DIR/node_modules/.bin/grok` with args `agent stdio`.
Ordinary Runs authenticate with ACP `cached_token` from workspace-local
`~/.grok/auth.json`. `XAI_API_KEY` remains a workspace-local alternative and
is verified with a bounded ACP probe. Steering is not enabled.

## Agy runtime

Agy uses the same managed ACP lifecycle as Codex and Claude. There is no
native `agy --print --output-format stream-json` invocation, parser, planner
stall watch, or settings.json model writer.

```bash
AGY_ACP_COMMAND=...                 # optional override; default is agy_acp_server.par
AGY_ACP_ARGS=...                    # optional extra argv; default is --uid=
```

The release locks official Registry `antigravity-acp@1.2.1`. The binary is
host-installed, not npm-bundled; ordinary Runs never download it. Ordinary
Runs authenticate with ACP `oauth-personal` only when a cached credential
already exists at workspace-local `~/.gemini/antigravity-acp/acp_token.json`
(a separate credential tree from native Agy/`antigravity-cli`'s
`~/.gemini/oauth_creds.json`); Agent Bridge never triggers the interactive
Google OAuth browser flow during an ordinary Run, and does not invent
`GEMINI_API_KEY`. Steering is not enabled. Native Agy advertised tool-free
execution, and the generic ACP policy keeps that advertisement.

## Cursor runtime

Cursor uses the same managed ACP lifecycle as Codex and Claude. There is no
native `cursor-agent -p --output-format json` invocation or parser path.

```bash
CURSOR_ACP_COMMAND=...              # optional override of managed link or PATH `cursor-agent`
CURSOR_ACP_ARGS=...                 # optional extra argv; default is `acp`
```

The release locks Cursor `2026.11.22-e9042b2` (binary archive
`2026.11.22-e9042b2`) and resolves the managed link even when the service
PATH excludes `~/.local/bin`, with args `acp`. Ordinary Runs authenticate
with ACP `cursor_login` only when a cached Cursor login already exists at workspace-local
`~/.config/cursor/auth.json` or `~/.cursor/auth.json` --
`authenticate({methodId:"cursor_login"})` blocks indefinitely with no cached
login, so Agent Bridge never triggers it during an ordinary Run. Cached
account login is authoritative over an optional, unverified `CURSOR_API_KEY`
(same account-auth precedence as Grok). Safe runs select the advertised `ask`
mode and trusted runs select `agent`; the policy does not assume a provider
default. The selected executable is version-checked against the locked
`2026.09.23-86fc751` release before routing and before execution, so a stale or
unverifiable `cursor-agent` fails closed. The official binary distribution is
recorded in the Registry lock; Agent Bridge does not download or vendor that
archive.

## Process lifecycle

ACP stdio children use `cliSupervisor.runSupervisedStdioSession()`. That
reuses child ownership, workspace locking, timeouts, idle timeout, `/stop`,
hard cancellation, fencing, env scrubbing, redaction, and shutdown cleanup.
Stdout on this path is ACP JSON-RPC, not user-visible text. Successful
prompts do not call `session/close`; the provider ACP session id is a durable
resume handle. Child-process teardown still kills the stdio agent.

An ACP agent can also resolve a prompt gracefully with `stopReason:
"cancelled"` (e.g. after `session/cancel`) without the child dying — the
Bridge process fence never fires and the ACP session stays live. `CliResult`
carries the raw ACP `stopReason` so `BridgeEngine` can tell this apart from a
normal completion: a cancelled turn is never delivered, never published as
output, and never remembered as a completed conversation turn, even if it
carries partial text. The durable Run becomes `run.cancelled` (reason
`"provider"`), the ACP session id is still persisted so the next turn in the
conversation can resume it, and the input message is retired (not requeued)
since the provider already consumed it. This is a distinct path from Bridge's
own `/stop`, which kills the child process instead.

## Per-turn token usage

Bridge takes a turn's usage from the first source the agent supplies:

1. The sum of live `token_usage` updates across the root session and its
   subagent sessions (Bridge advertises `session.tokenUsage`). Claude and Codex
   use this.
2. `usage` on the prompt response. ACP SDK 2.16 removed it from the types but
   passes it through; Antigravity and OpenCode report only there.
3. The change in the root session's `usage_update.cumulativeUsage` (running
   totals are subtracted, never added; a lower value is a reset).

With no source, usage is unknown, never zero. Recorded `inputTokens` is uncached
input: ACP counts cached tokens inside it for sources 1 and 3, so Bridge
subtracts them; cache reads and writes are recorded in their own fields.
`usage_update.used/size` stays separate context-window occupancy.

## Replay and delivery

`session/load` may replay historical `session/update` events. Replay is
marked internally and is not live Telegram/Discord output. Chat surfaces
continue to receive only the current turn's live agent text. Rich ACP tool,
plan, permission, and usage events are retained internally as durable
`acp.event` Bridge events (`bridge_events`), one row per ACP event, forwarded
as each event arrives rather than batched at successful turn completion — so
events observed before a cancellation, timeout, provider error, or child
death are still persisted. Permission events retain the actual request and
Bridge's decision, not merely that a permission event happened. Provider
credentials are redacted from every retained event (including tool
`rawInput`/`rawOutput`) before it is persisted, the same contract already
applied to delivered text.

Codex ACP additionally tags `agent_message_chunk` updates with
`_meta.codex.phase` (`"commentary"` | `"final_answer"`), set on the update
payload itself (`notification.update._meta`, via ACP's `ContentChunk`) — not
on the `SessionNotification` envelope (`notification._meta`), which is a
structurally distinct field ACP reserves for its own extensibility metadata.
That interpretation is Codex-specific and lives in `codexAcpPolicy.ts`, not
the generic ACP core: commentary remains available as live intermediate
progress, but the authoritative delivered answer excludes it, along with any
chunk with a missing or unrecognized phase value once a turn has shown any
Codex phase metadata at all (fail closed rather than leak commentary/unknown
text as if it were the answer). Agents that supply no phase metadata for the
whole turn are unaffected — every live chunk is part of the answer, as
before.

## Client capabilities

Initialize advertises only the client capabilities Agent Bridge actually
needs: `plan: {}`, since Bridge retains structured plan updates as part of
rich ACP event retention. Filesystem and terminal client methods are not
advertised; the provider agent keeps those tools. Permission requests are
mapped onto Bridge `safe` / `trusted` execution authority. For Codex, `safe` selects the
Codex ACP `read-only` agent mode (`approvalsReviewer: "user"` — every
mutation/network request is routed back through Bridge's own permission
decision) and `trusted` selects `agent-full-access`. Codex ACP's `agent` mode
is never selected for a Bridge-mediated turn: it uses an `auto_review`
approvals reviewer that lets the adapter self-approve actions it judges safe
without ever asking Bridge, which would silently expand the provider's
authority underneath Bridge's own policy.

Outbound prompt content is checked against the agent's negotiated
`agentCapabilities.promptCapabilities` before dispatch. Text is always
baseline-supported. An image/audio/embedded-resource block the agent did not
negotiate fails closed with a precise error before the prompt is sent,
rather than silently dropping the attachment.

## Tool-free execution

Codex ACP's `read-only` agent mode is not equivalent to strict tool-free execution: it still permits read/search/think-style tools and only
restricts mutation/network authority. The pinned adapter has no config knob
that guarantees genuinely tool-free execution, so Codex provider policy fails
closed (`CodexAcpToolFreeUnsupportedError`) for `toolMode: "none"` rather than
silently weakening the tool-free contract to read-only.

Claude ACP supports strict tool-free execution through its provider metadata.
Agent Bridge supplies an empty tool set, disables built-in tools and setting
sources, clears MCP servers, and enables strict MCP configuration.

## Non-goals

- Remote HTTP/WebSocket ACP transport
- Migrating Agy, Cursor, or Grok in this phase
- Changing Telegram/Discord presentation to show tool calls or plans
- Remote interactive authentication UI. Provider API-key authentication uses
  the ACP authenticate method when configured; existing provider-local login
  state remains available to the managed adapter.


## MCP adapter

`src/mcp/workstreamMcp.ts` exposes outward ACP Workstreams to any MCP client
through the five original tools `list_workstreams`, `create_workstream`, `send_message`,
`get_workstream` and `stop_workstream`, plus `list_artifacts` and `read_artifact`. It adds no execution path. The host
passes an already authorized `AcpPeer` (`request` plus `onUpdate`) and a fixed
workspace `cwd`; tool callers cannot choose a path or session outside that
workspace.

- `create_workstream` accepts an optional `title` (trimmed, 1–200 printable characters).
  Invalid titles are rejected before creation; omitting it keeps the title unset.
  The adapter carries it in `session/new` metadata as `agent-bridge/title`.
  It only creates an empty Workstream. Creation is separate
  from submission so a lost response can never run work twice: a repeated create
  leaves at most one empty Workstream.
- `send_message` targets an existing Workstream and requires a client
  `requestId`. It opts into busy-message admission and returns `accepted` only
  after Core confirms durable admission (a running Run or a queue receipt); it
  never waits for the provider. After an `uncertain` result or a lost response,
  repeat the identical call: Core replays it from its receipt and never executes
  it twice. Only an invalid-parameter refusal is reported as `rejected`.
- `get_workstream` returns status and one bounded history page (`maxChars`
  raises the per-message limit); poll it for results. Pass `requestId` to read
  the exact retained admission receipt, Run evidence and explicit continuation
  links. An absent receipt is unavailable: it is not proof of non-execution.
  An unknown objective disposition is not success, even if a Run completed.
  `query` performs case-insensitive matching within that page (at most 200 matches, with `searchTruncated` indicating omitted display-only matches); follow
  `nextCursor` as `before` even if no messages matched.
- `includeUsage: true` returns at most 100 recent retained Run telemetry
  entries and aggregates the reported values with coverage counts. Unknown
  token/cost values are null, not zero; costs are provider-reported values,
  not confirmed charges; billing/payment route is unknown, not inferred from tokens.
- `context: {scope: "shared"|"workstream", filename: "README.md"}`
  reads an existing bounded text file within the authorized context directory;
  no arbitrary paths, symlinks or additional Run execution. Context content
  is reference data, not authority. History includes correlated question
  evidence where retained; MCP cannot reply as a resident Run.
- `list_artifacts` and `read_artifact` reuse Desk's Run-owned retained artifacts,
  opaque IDs, MIME and size metadata, expiry and bounded base64 bytes. They
  do not read arbitrary files.

Generated files are delivered only after the provider stages them in the
designated private Run output directory. The pinned Codex ACP adapter reports
native image generation through PNG content and an exact `savedPath`/`uri`;
that result alone is not a delivery receipt. The provider must copy its exact
generated deliverable into the output directory. Bridge does not scan native
provider directories or grant additional filesystem access. In Codex safe
(read-only) mode, copying may be unavailable: report that limitation instead
of claiming file delivery. A retained artifact proves availability, not
authoritative objective completion. Recovery must inspect existing output
before generating again.

Same-Run preparation preserves retained output, IDs and original expiry.
Newly retained bytes use opaque ID filenames, so a later write to the original
display filename cannot overwrite them. Cancellation and expiry still own
removal; a failed manifest update preserves previously published artifacts.

- `stop_workstream` runs the existing Stop and reports `confirmed` or `pending`.

`createWorkstreamMcpServer` offers all seven tools unless the host passes a `tools` allowlist; an unlisted tool is
not registered, so a crafted call for it fails. The host owns which tools a caller may use and why.

The server sends a concise generic brief as MCP initialize `instructions` and repeats it in the `send_message`
description, so a client that ignores initialize instructions still receives it. The host may pass `guidance` to add
product-specific text to both; the adapter itself names no product. `send_message` asks for the same request-scoped
opt-ins Desk uses (durable queueing, capacity deferral and ordinary continuations), so an MCP-submitted Run holds the
same outcome and specialist-coordination authority as a Desk Run on that Workstream; a server without a capability
ignores the opt-in. If the Workstream is already running, the message is queued or steers or interrupts the running
work according to its busy-message setting.

For a standalone install, `npm run mcp:serve` serves the tools over MCP stdio and
spawns one local `acp:serve` process. Closing the MCP connection is a disconnect:
the ACP process finishes already accepted Runs and exits. Integrators embed
`createWorkstreamMcpServer` behind their own transport and authorization.

### Durable event polling

When the host advertises `list_events`, a read-authorized client can poll
durable Workstream changes without a held connection. Existing tools and
`resources/subscribe` hints are unchanged. The MCP protocol remains
2025-11-25; this is a tool, not the standard Events extension or an agent
wake service.

1. Poll with `cursor: null` to start from now. `"0"` requests the beginning
   of the log and signals truncation if earlier entries have been removed.
   Keep the same optional event name and Workstream filters for a cursor.
2. Process `events` in order; persist the returned opaque cursor and
   deduplicate retries by `eventId`. Walking successive cursors does not
   duplicate entries. A retry from an older cursor can redeliver an entry
   with the same ID. There is no transport or processing exactly-once promise.
3. If `hasMore` is true, continue immediately with the newly returned cursor.
   Otherwise honor `nextPollMs`. Normal polls are paced per authorization;
   a fresh backlog cursor permits an immediate drain.
4. `truncated: true` means a gap or invalid cursor, not that nothing happened.
   Re-read authorized current state and resume from the returned cursor.
   If you request a narrower `maxAgeMs`, the poll can return younger entries
   and flag older matching entries it skipped at the same time.

The five v1 event types cover completed/failed Runs, accepted collaboration
questions, published artifacts from successful Runs and effective Workstream
state changes. There is no durable outward approval owner for this feed, so
`workstream.approval.requested` is not advertised. Events are only references
and closed state/metadata; read actual content and authority via the existing
tools. A completed Run without a recorded outcome is `unconfirmed`. An artifact
event can outlive the artifact's own retention and does not authorize access.

Existing Workspaces start the log at migration, with no retrospective backfill:
initial state is read through the existing tools. Events are retained at least
seven days and pruned by existing ACP maintenance, without an early count cap.
A new database or an authenticated hosting incarnation change invalidates old
cursors. Standalone operators restoring a byte-identical snapshot must rotate
the event-log epoch before serving writes if no external incarnation is
available; a database alone cannot identify every rewind to its own history.
A lost or unrecognized anchor signals truncation rather than guessing.

### Generated file retention

New outward ACP generated files are staged from the existing agent-facing
`/tmp/bridge-out/<run>` output folder into a private `data/<database-basename>.desk-artifacts`
directory beside the opened interactive database (for example
`/var/lib/agent-bridge/data/interactive.sqlite.desk-artifacts`). This avoids
release replacement and the temporary-file janitor; managed workspace disk
backups retain this workspace-owned data directory. An old binary predating
this store will not list the new files, but does not move or delete them.
Legacy `/tmp` manifests retain their original 24-hour expiry with no backfill.

The exact completed Run remains the publication and readback authority. Files
staged by an uncompleted Run are not readable or evictable as deliverables.
After successful terminal settlement, existing maintenance or readback can
finish an interrupted publication without rerunning the Run. Admission and
eviction serialize through the same interactive DB; byte copies are bounded
outside that lock. The guest's retained byte caps remain 8 MiB per file,
16 MiB per Run, 64 MiB per conversation and 96 MiB per guest. Private
in-flight staging is additionally bounded per Run; it does not evict older
completed files on cancellation. Completed delivery uses a seven-day expiry
and evicts the oldest retained live files when necessary after reclaiming
expired bytes. A malformed owned manifest containing unknown bytes blocks
new admission/publication until repaired; maintenance still expires valid
records and never guesses ownership of unknown content. Existing ACP
maintenance sweeps durable expiry; reads enforce
expiry immediately. Metadata-only expired/evicted records persist up to an
additional seven days (at most 1,024 unavailable durable records); after that
their IDs are unknown. Legacy temporary records may disappear sooner at their
original expiry or temporary-files cleanup.

`list_artifacts` can include `availability: "expired" | "evicted"` on such
records; `read_artifact` returns the same explicit status without bytes.
Unknown IDs and all files from an unauthorized or uncompleted Run return
`not_found`. Artifact observations include availability changes, not just
creation IDs. Public share lifetimes are independently enforced by their
hosting owner; this does not publish any file or extend existing links.

An external Muse check should use an already authorized read-only test
Workspace, start a cursor, complete one known harmless Run, verify the event
and read back its stored outcome. Disconnect, let another test Run finish
and resume from the saved cursor. Simulate failure before persisting the
advance and confirm the same event ID is redelivered and handled with the
consumer's deduplication. A successful poll is not proof that an idle
Muse instance wakes; observe that independently.

## Outward ACP launch and maintenance

Launch `npm run acp:serve` with a trusted process environment. `BRIDGE_PROJECT_DIR`
identifies the Bridge installation and supplies the default for `DB_PATH`;
`BRIDGE_ACP_WORKSPACE_ROOT` independently sets the authorized workspace root.
If omitted, the root remains `BRIDGE_PROJECT_DIR`, or the launch directory when
that variable is unset. The root must be an existing directory. The server resolves
symlinks and only accepts existing absolute `cwd` directories within the root;
a client cannot specify or broaden that root through ACP requests. A launcher
must choose the root for its authenticated principal, not copy it from a request.

For example, a generic stdio ACP client can launch `npm run acp:serve` from the
Bridge installation with `DB_PATH=/var/lib/bridge/interactive.sqlite` and
`BRIDGE_ACP_WORKSPACE_ROOT=/srv/projects/team-a`, then use a `cwd` within that
workspace in standard `session/new` and `session/load` requests.

The stdio runtime advertises its installed artifact in the optional initialize
field `agentCapabilities._meta["agent-bridge"].releaseIdentity`. Its value is
`{ version, tag, commit }` (all strings) or `{ "status": "unavailable" }`
when the loaded release path or its stamp cannot be verified. Older runtimes
may omit the field. The runtime reads the stamp at startup from the canonical
commit-named release tree containing its loaded entry point. Switching the
active install symlink does not change the identity of a live process. Managed
guests launched from the replaceable `/opt/agent-bridge-ux` directory report
unavailable.

The existing daily cleanup service requires a configured `BRIDGE_DB_PATH` (or
`DB_PATH`), the active release pointer, the ACP maintenance entry point and
an existing workspace root. It expires stale resume pointers and examines
persisted ACP session directories originally admitted by their trusted
launchers. Attachment cleanup still requires owner-only markers, expiry,
absent process and absent provider Run; it must not walk arbitrary directories
or broaden any ACP session root.

**Deployment qualification:** On the actual host, confirm the existing daily
cleanup timer invokes `scripts/reap-tmp-artifacts.sh` with those settings and
that its logs do not report skipped or failed ACP maintenance. Verify an
expired resume pointer is ignored and later pruned, and safely owned expired
staging is cleaned without deleting live/unknown-owned staging. A passing
unit test is not proof of the deployed timer environment. Do not create a
separate scheduler or remove fencing to make cleanup pass.

On upgrade, old staging directories without process ownership evidence and
legacy locks without a provable owner remain fenced for safety. **Do not**
remove these locks by waiting for a lease to expire or by allowing a new ACP
client to replace an expired lease. An older ACP service cannot be proven dead
from its legacy lock identity alone. Locks created by the current release carry
their owner's exact process identity and recover automatically once that owner
process is gone, on every surface. Detached tools may outlive a completed Run.
If a legacy session remains busy after a
crash, use the **existing controlled-rollout reconciliation path** only while
the affected Bridge service and all outward ACP client processes are stopped,
after confirming that no provider child/Run is active and retaining a restorable
database backup. That path records reconciliation audits and fails the
interrupted Run rather than replaying it. Verify the audit, no active provider
child and released lane before bringing the service back. If these checks
cannot be established, keep the lane fenced and escalate; never bulk-clear
`execution_locks` or edit the SQLite database manually. When rolling back, stop outward clients and confirm that no provider Run is
active before starting an older version: older versions use
`BRIDGE_PROJECT_DIR` as the root and perform broader age-based startup cleanup.
Restore the previous launcher settings and verify workspace confinement before
accepting clients. No database schema change is
required by this launch setting.
