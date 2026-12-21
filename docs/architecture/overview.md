# Agent Bridge architecture

Agent Bridge is a provider-native runtime. It keeps recoverable conversation
turns, provider sessions, ordinary Runs, fencing, delivery, and restart
reconciliation. Provider-owned background work stays inside the native CLI turn. Provider agents own engineering workflow through repository
`AGENTS.md`, Skills, tools, and native subagents.

```text
conversation / workstream
        ↓
recoverable turns and history
        ↓
provider-native session
        ↓
ordinary Run
        ↓
provider agent + AGENTS.md + Skills + tools
        ↓
provider-native terminal completion
        ↓
result and external artifacts
```

Unattended work uses the same path:

```text
authenticated durable event receipt
        ↓
ordinary owning Run
        ↓
provider agent + Skills
        ↓
result
```

Agent Bridge has no separate engineering workflow engine, Worker bot, job
dispatcher, role chain, or replacement Task abstraction. Schema version 9
removes the historical Worker tables. Runtime code does not create, claim, or
execute rows in those tables.

The provider adapter owns provider invocation and native terminal-completion protocol details.
`cliSupervisor.ts` remains provider-agnostic. Shared runtime code owns process
supervision, execution locks, Run correlation, cancellation, fallback, and
delivery safety.

## Communication surfaces

Communication adapters translate requests and deliver results. Bridge Core
owns durable admission, the shared `pending_messages` queue, busy-message
policy, provider selection and fallback, Run ownership, execution-capacity
claims, cancellation fencing and recovery. Telegram, Discord and Slack enter
through the shared interactive dispatcher and `BridgeEngine`. Outward ACP uses
the same queue, lane locks, provider router and `BridgeEngine` provider
execution. `BridgeEngine.recoverPendingQueue()` owns ACP queue claims, drain
ordering and row retirement. The ACP adapter executes a claimed item through
the shared provider router and records its protocol receipt. It retains ACP
sessions, capability negotiation, streaming and wire responses. Those receipts
distinguish accepted queue work from a completed Run; they are not a second
queue.

User-facing Stop cancels the active Run and clears accepted pending work. The
ACP `session/cancel` notification only cancels the active request, and
interrupt mode keeps its replacement message. A Stop remains pending until
the Run owner or exact-owner recovery settles the Run. Admission stays
fenced while that Stop is pending. Configured global execution capacity uses
the existing shared coordinator for outward ACP too.

The supervised outward worker handles authorised capacity waits and ordinary
Workstream continuations. Ordinary outward continuation and its Run-scoped
helpers require the existing negotiated capability and per-request consent;
queued admission preserves that consent. Clients that support this contract
must send it on their own requests; the MCP adapter uses the same outward
contract as Desk (#1368). No extra authority store or execution path is needed.
See [ADR-005](../adr/ADR-005-desk-workstreams-over-outward-acp.md).

### Recovery boundary

Core is an execution coordinator, not a security sandbox. Persist the Run's
correlation before provider execution; once submission may have occurred, do
not replay blindly. The shared recovery owner permits at most one
inspection-first reconciliation per logical Run for uncertain outcomes. If
still uncertain, settle/report uncertainty rather than trying another route.
A failed pre-submission admission must not silently discard accepted input.
Keep the exact lane acquisition fenced through settlement; do not release a
live owner's fence from another process. On explicit cancellation, contain
positively attributed Run-owned processes, retaining the fence where ownership
is uncertain; unrelated or unattributable detached processes are not a basis
for indiscriminate killing or an indefinite unrelated-process wait. Ordinary
completion does not promise all detached tools have stopped. These boundaries
avoid duplicate side effects and preserve independent Workstream progress
(see #1169, #1330 and ADR-005).

### Workstream collaboration

A Chief of Staff is an ordinary Workstream with durable role context, not a
new scheduler or privileged agent type. Collaboration reuses Core admission,
receipts, queues, capacity, session routing and settlement. Discovery, tasks,
questions, replies, reports, management and optional resumption stay within
the same exact surface identity and workspace. Native destinations must have
been genuinely observed and be currently authorised; the active Run and
actor/session authority are revalidated at consequential operations. No
cross-surface routing, separate collaboration grants or synthetic native
conversations. Independent tasks can select provider/model/effort and existing
or fresh session context without overwriting destination preferences; fresh
context retains durable specialist knowledge and workspace instructions.
Questions and reports are passive if `resumeOn` is omitted. When the
originating Workstream will act on the result, opt into a report wake:

```sh
"$AGENT_BRIDGE_WORKSTREAM_COMMAND" delegate OPERATION_ID SESSION_ID "Review the change" '{"resumeOn":"report"}'
```

Use `"both"` if the delegate might need to ask a question, or `"question"`
for questions only. The optional fifth argument is one JSON object; include
any task-scoped `provider`, `model`, `effort`, or `context` options there too.
Omit `resumeOn` for fire-and-forget work and use `inbox` to read passive
messages. A report can contain a failure or an uncertain outcome. A wake
resumes the originating objective with evidence, not additional authority;
it uses ordinary admission, does not interrupt active work, and honours Stop.

The reason for the same-surface restriction is that
cross-surface collaboration provides no required user benefit and would add
authority and delivery machinery. The current acceptance contract and
remaining installed evidence are tracked in [#1350](https://github.com/Farstax/agent-bridge/issues/1350) and [#1357](https://github.com/Farstax/agent-bridge/issues/1357).

The remaining surface-specific work belongs at the transport boundary:

| Surface | Adapter responsibilities |
|---|---|
| Telegram | Bot API authentication and update polling, chat/topic identity, inline keyboards, Telegram message and media delivery. |
| Discord | Gateway and interaction authentication, channel/thread identity, interaction acknowledgements, Discord components and message formatting. |
| Slack | Socket Mode and Web API authentication, channel/thread identity, event acknowledgements, Block Kit interactions and message formatting. |
| Outward ACP | stdio JSON-RPC framing, session creation/loading, capability negotiation, progress updates, request receipts, resource attachment translation and request-scoped `session/cancel`. |

These adapters call the same command/settings owners, queue, lane fences,
provider router, Run engine, capacity coordinator and recovery records. An ACP
queue receipt describes accepted work; it is not a replacement Run or queue.

ACP v1 is the canonical inward provider-runtime communication contract for
migrated providers. Agent Bridge still owns durable identity, routing, fencing,
and delivery; ACP owns agent communication; the provider agent owns reasoning
and tools. See [ACP.md](../ACP.md). Provider-native runtime modules remain only
for providers whose ACP migration is not complete.
