# Agent Bridge

**Keep your coding agents working when you leave your desk.**

Agent Bridge is the open-source, self-hosted runtime for the coding-agent CLIs
you already use. Run Codex, Claude Code, Antigravity/Agy, Grok Build, or Cursor
on an always-on machine and keep the workstream available through Desk in a
browser, Telegram, Discord or Slack.

Built for developers who already use these coding agents and want the same
agents, repositories, tools, and workstreams available away from the laptop.

Keep work running when you close the laptop. Continue from your phone. Switch
providers without throwing away the conversation. Restart the host without
losing the workstream.

## Run it yourself or use Farstax

- **Self-host Agent Bridge (open source):** run the runtime on a host you control. Choose [Desk](#quick-start-with-desk) with a published release, or [messaging](#quick-start-from-source) using the source setup wizard or [production installation](docs/INITIAL-INSTALL.md). You own the host, provider credentials, permissions, updates and recovery; messaging credentials are needed only if you use messaging.
- **[Farstax managed workspaces](https://farstax.com/):** Farstax provisions and maintains the workspace infrastructure so your agents can keep their development environment available. You still connect and authorise your own coding providers, GitHub access and any messaging identity, and remain responsible for consequential decisions. [Apply for beta](https://farstax.com/#beta-application).

Agent Bridge does not replace your coding agents with another agent framework.
It keeps their native CLI and session model, then adds the durable runtime around
them: conversation history, messaging, provider switching and fallback,
cancellation, scheduled work, autonomous continuation, and guarded operations.

## What it feels like to use

1. Give a coding agent a real repository and its normal tools on an always-on host.
2. Work with it through Desk or a durable Telegram, Discord or Slack conversation.
3. Leave the desk while the same workstream remains available.
4. Check progress, answer questions, stop work, or continue from your phone.
5. Switch provider when useful without creating a new workstream.
6. Let scheduled or autonomous work enter the same ordinary Run path rather than
   a separate workflow engine.

For example:

```text
Telegram topic: Platform
        ↓
Claude Code works in the repository
        ↓
leave the desk
        ↓
reply from your phone
        ↓
switch to Codex when useful
        ↓
same workstream, same repository
```

A Desk Workstream, Telegram forum topic, Discord conversation or Slack thread can act as a durable workstream:
conversation state belongs to the workstream, while each provider keeps its own
native session underneath it.

## Your agents, not another agent

Agent Bridge is deliberately a runtime around provider-native coding agents.
It does not implement a separate engineering Worker, job dispatcher, role chain,
or Bridge-owned workflow engine.

Say `ship it` in a normal conversation. The selected provider agent follows the
repository's own instructions, `AGENTS.md`, installed Skills, and its native
tools or subagents.

That keeps the execution model simple:

```text
conversation / workstream
        ↓
recoverable turns and history
        ↓
provider-native session
        ↓
ordinary Run / continuation
        ↓
provider agent + AGENTS.md + Skills + tools/native subagents
        ↓
result / external artifacts
```

Unattended work uses an authenticated durable event receipt or autonomous wake,
then enters the same ordinary Run and provider-agent path.

## Core capabilities

- **Durable workstreams** — restart-safe conversation turns and retained history.
- **Native provider sessions** — Codex, Claude Code, Antigravity/Agy, Grok Build,
  and Cursor keep their own session identity rather than being flattened into a
  new harness.
- **Standalone Desk** — use a browser to chat with agents, select Workstreams and models, manage routines and view retained results; authentication uses private owner pairing. Desk is opt-in on a compatible release and installation profile.
- **Telegram, Discord, and Slack** — interact with coding agents over Telegram forum topics, Discord channels, or allowlisted Slack DMs and mentions. Slack v1 uses text-only replies and does not support attachments, slash commands, or previews.
- **Provider switching and fallback** — choose a provider per workstream and use
  configured fallback without replacing the conversation itself.
- **Cancellation and fencing** — `/stop` prevents superseded work from continuing
  to deliver as if it were current.
- **Conversation controls** — `/reset`, `/cli`, `/btw`, queueing, continuation,
  and restart recovery use the ordinary interactive runtime.
- **Scheduled and autonomous work** — routines and authenticated wakes feed the
  same Run path as interactive work.
- **Structured results and file delivery** — provider results and artifacts can
  be delivered back through the active surface.
- **Skills and repository-local instructions** — keep behaviour close to the
  repository and provider instead of centralising it in Bridge workflows.
- **Deterministic Sensors** — inspect Agent Bridge, host, and configured external health signals on demand; scheduled checks reuse ordinary routines.
- **Guarded operations** — qualification, schema, install, and release helpers support long-running deployments.

### External Sensors

Set `AGENT_BRIDGE_SENSOR_CONFIG` to an optional static JSON file to add observation-only external Sensors. Each entry supplies a stable ID/label plus an absolute executable and structured args; Agent Bridge runs it without a shell and expects one bounded JSON Sensor report on stdout.

Content Crawler is the reference extension:

```json
{
  "external": [
    {
      "id": "content-crawler",
      "label": "Content Crawler health",
      "command": "/home/agentbridge/content-crawler/venv/bin/python3",
      "args": ["/home/agentbridge/content-crawler/scripts/health_check.py"],
      "timeoutMs": 30000
    }
  ]
}
```

Additional external Sensors use the same file and automatically appear in `/sensors`; no Sensor daemon, scheduler, database, or plugin lifecycle is involved.

## Security, authorization and autonomy limits

Agent Bridge runs real coding agents with the runtime account's tools and host permissions. The production non-root account deliberately retains unrestricted passwordless sudo; messaging allowlists restrict **who can ask it to act**, not what an authorized agent can do. Follow [Security and hardening](docs/SECURITY-AND-HARDENING.md) before exposing a bot or attaching sensitive repositories. Suspected vulnerabilities should follow [private disclosure guidance](SECURITY.md).

Autonomous Goals can use bounded **Episodes** composed of **Cycles**. Each Cycle executes through the same ordinary provider **Run**, with the runtime reconciling `continue`, `done` or `blocked` rather than trusting model-authored lifecycle JSON. Budgets bound Episode scheduling, **not** every interactive Run, provider token usage or real-world spending. Cancelled Runs are fenced, but past actions cannot be undone.

See the [FAQ](docs/FAQ.md) for the difference between agent Skills and enforced host/GitHub permissions, messaging access, stopping work and where data goes.

## Quick start with Desk

**No Farstax account or messaging bot required.** On a fresh dedicated
Linux/systemd host:

1. Prepare a trusted non-root runtime account, supported Node binary and the
   required administrative sudo authority.
2. Download and verify a published Desk-aware Agent Bridge release and its
   checksum; run the one-time installer with `--outward-only`.
3. Explicitly enable Desk using `agent-bridge-deploy --enable-standalone-desk`.
4. Once the final local/HTTPS URL is healthy, pair privately in your browser,
   authenticate a native coding provider as the runtime user, and send a first
   message. On remembered-device-compatible releases (#1652), ordinary use
   renews sign-in without pairing again on each restart. An installing agent
   helps with the private owner pairing handoff or gives you the exact command,
   never asks you to share a pairing code in chat.

[Follow the complete Desk installation and upgrade guide](docs/GETTING-STARTED-DESK.md)
for exact commands, prerequisites, optional dedicated HTTPS access and
instructions for an agent setting up the host. The published example supports
outward-only Desk; a qualifying later release containing #1650 also supports
[eligible existing native installations](docs/GETTING-STARTED-DESK.md#add-desk-to-an-existing-native-installation).
Managed and unsupported profiles remain separate. Never rerun the initial
installer over an existing baseline.

## Quick start from source

Requirements:

- Node.js 24+
- Linux with `/usr/bin/setsid` and `/usr/bin/timeout` for detached login Skills.
- npm
- at least one authenticated provider CLI
- a Telegram bot token and your Telegram user ID for the Telegram quick start

Clone the repository and install dependencies:

```bash
git clone https://github.com/Farstax/agent-bridge.git
cd agent-bridge
npm install
```

For standalone Telegram, Discord or Slack setup from source, run the unified setup wizard:

```bash
npm run setup
```

It offers Telegram, Discord or Slack, detects supported provider CLIs, collects the selected surface's credentials and authorized user IDs, verifies credentials, runs Doctor and initializes its dedicated source SQLite database. The Telegram path retains the existing `.env.interactive` and `npm start` command; Discord and Slack have separate configuration and companion entrypoints. Slack uses private token files, not plaintext token values in its config. The generated secret file is ignored by Git and
the wizard refuses to replace it unless you deliberately pass `--force`.

To pick a surface explicitly, use `npm run setup -- --surface discord` or `npm run setup -- --surface slack`. For backward-compatible non-interactive Telegram setup, provide `TELEGRAM_BOT_TOKEN_INTERACTIVE`,
`TELEGRAM_ALLOWED_USER_IDS`, and `BRIDGE_PROJECT_DIR`. Run
`npm run setup -- --help` for the compact input contract.

Start the chosen surface using the command printed by setup; Telegram uses:

```bash
npm start
```

Discord uses `npx tsx src/index-discord-interactive.ts` and Slack uses `npx tsx src/index-slack-interactive.ts`.

For manual configuration, copy [`.env.interactive.example`](.env.interactive.example).
The switchable interactive runtime uses `INTERACTIVE_CLI_CHAIN` for provider
fallback. `npm run doctor` reads `.env.interactive` by default; set
`BRIDGE_ENV_FILE` to diagnose another runtime env file. Production deployment
details live in the operator documentation below.

Choose an additional standalone surface using its guide:

- [Telegram with multiple providers](docs/examples/telegram-multi-provider.md) — supported source setup wizard (`npm run setup`).
- [Discord interactive](docs/examples/discord-interactive.md) — manual bot/application setup and separate companion process.
- [Slack via Socket Mode](docs/slack.md) — operator-owned app, two credentials, dedicated database and separate companion process.
- [Telegram topic workstreams](docs/examples/telegram-topic-workstreams.md) — topics provide separate durable conversations.

**Setup boundary:** `npm run setup` configures one selected **source** surface. An optional Slack service can be selected by the one-time guarded immutable-release production installer using two pre-existing private runtime-user token files; source setup never modifies production services. Surface capabilities differ: Slack accepts owner-allowlisted DMs and explicit mentions with text-only threaded replies and text commands such as `!cli`; Telegram uses slash commands such as `/cli`.

## Production installation

For first-time Desk use, start with the [Desk guide](docs/GETTING-STARTED-DESK.md).
For messaging or more advanced production profiles, see the operator guides
below. The source quick start is for development and source-oriented hosts. Production
installation uses an exact qualified release archive, a non-root runtime user,
managed systemd units, persistent databases outside the release tree, and the
guarded deploy path.

See:

- [Initial production installation](docs/INITIAL-INSTALL.md)
- [Guarded rollout](docs/GUARDED-ROLLOUT.md)
- [Architecture overview](docs/architecture/overview.md)
- [Documentation map](docs/README.md)

The production installer establishes the baseline once. Existing installations
move between exact releases with `agent-bridge-deploy` rather than rerunning the
initial installer.

## Runtime and deployment boundary

Agent Bridge is the open-source runtime. It assumes you provide the machine,
provider credentials, repository, and operating environment. A messaging
surface is only required for a native messaging install.

[Farstax](https://farstax.com/) is an optional hosted platform providing managed
always-on workspaces and operations around Agent Bridge. Self-hosting Agent
Bridge does not require Farstax.

The generic runtime/deployment responsibility boundary is documented in
[docs/architecture/platform-boundary.md](docs/architecture/platform-boundary.md).

## Open-source licence

Agent Bridge material in this repository is licensed under the
[Apache License 2.0](LICENSE), except for third-party material that carries its
own licence. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled
third-party attribution.

The licence applies only to material in this repository. It does not grant
rights to independently licensed software or services outside this repository.

The licence decision and rationale are recorded in
[ADR-004](docs/adr/ADR-004-oss-license.md).

## Development

```bash
npm test
npm run typecheck
npm run cleanup:check
```

Research and archive documents provide historical context; the current runtime
behaviour is defined by the code, tests, active architecture docs, and release
qualification paths.
