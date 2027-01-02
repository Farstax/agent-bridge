# Documentation index

Use current product and operating contracts first. Historical implementation working notes are intentionally not kept in the active documentation tree once the shipped behavior is represented here.

- [Security and hardening](SECURITY-AND-HARDENING.md)
- [FAQ](FAQ.md)
- [Vulnerability disclosure](../SECURITY.md)
- [Architecture overview](architecture/overview.md)
- [Architecture index](architecture/README.md)
- [Product requirements](PRD.md)
- [Runtime and deployment ownership](architecture/platform-boundary.md)
- [Conversation continuity and durable project knowledge](architecture/memory-and-handoff.md)
- [Desk / outward ACP Workstream contract](adr/ADR-005-desk-workstreams-over-outward-acp.md)
- [Cross-surface outcome regression evidence](OUTCOME-REGRESSIONS.md)
- [Formal verification of critical state machines](formal/README.md) — bounded TLA+ checks and the living model-to-code-to-test map
- [Get started with standalone Desk (install, pair, upgrade)](GETTING-STARTED-DESK.md)
- [Standalone Desk authentication and optional HTTPS](STANDALONE-DESK-AUTH.md)
- [Getting started and messaging surface examples](examples/README.md)
- [Telegram onboarding](examples/telegram-multi-provider.md)
- [Discord onboarding](examples/discord-interactive.md)
- [Slack standalone setup and Socket Mode](slack.md)
- [Adding a CLI provider](ADDING-A-PROVIDER.md)
- [ACP provider-runtime boundary](ACP.md)
- [Initial installation](INITIAL-INSTALL.md)
- [Provider qualification](PROVIDER-QUALIFICATION.md)
- [Guarded rollout](GUARDED-ROLLOUT.md)
- [Safe restart](SAFE-RESTART.md)
- [Soul configuration](soul.md)
- [Research](research/) — unresolved or still-current evidence only
- [Archive](archive/) — durable historical decisions that remain useful

The active product uses ordinary provider Runs, native sessions and capabilities, Skills, durable receipts, bounded lifecycle recovery, and the existing routing/fallback path. Removed Worker-era plans, completed spikes, status scratchpads, and superseded implementation plans are not current guidance.