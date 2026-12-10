# Initial production installation

Initial installation and guarded rollout have separate responsibilities:

- `agent-bridge-install.py` turns a fresh host into an Agent Bridge installation once.
- `agent-bridge-deploy` moves an existing installation between exact releases.

Native messaging actor allowlists for installer-managed standalone services live in
`/etc/default/agent-bridge-native-actors`. Edit this non-secret file to change or
revoke actors; credentials remain in their existing private configuration.
Workstream collaboration is available to authenticated authorised actors after genuine ingress. No separate collaboration grants or opt-in are required; legacy grant files are ignored.

On the first release containing Workstream collaboration (#1350), check the
[one-time standalone upgrade procedure](#one-time-native-actor-authority-transition-1350)
below; older installed service templates can require manual convergence.

Do not use guarded rollout to create a missing baseline. Do not use the source-oriented `scripts/install.sh` as the production release activator.

## Inputs

The initial installer requires:

- an exact qualified `agent-bridge-<commit>.tar.gz` release archive;
- `scripts/agent-bridge-install.py` and `scripts/release-stage.py` from the same trusted commit, placed together;
- an existing non-root runtime account;
- an absolute, regular Node.js 24+ binary;
- the environment variables for each service that should be installed.

The runtime account's existing unrestricted passwordless sudo rule is an installation invariant. The installer verifies it with a non-cached `sudo -k -n true` check and does not create, narrow or replace the rule.

At least one configured messaging surface is required. A service is installed only when its required credentials are supplied. The supported fresh-host selection includes optional Slack-only installation, using two **pre-existing, runtime-user-owned mode-0600** token files. For example, a Telegram interactive-only installation can use:

```bash
sudo env \
  TELEGRAM_ALLOWED_USER_IDS=123456789 \
  TELEGRAM_BOT_TOKEN_INTERACTIVE='123456:replace-me' \
  CLAUDE_ACP_COMMAND=/opt/agent-bridge/releases/current/node_modules/.bin/claude-agent-acp \
  ANTIGRAVITY_COMMAND=/home/agentbridge/.local/bin/agy \
  python3 scripts/agent-bridge-install.py \
    --release /root/agent-bridge-<commit>.tar.gz \
    --runtime-user agentbridge \
    --node-bin /home/agentbridge/.nvm/versions/node/v24.22.1/bin/node \
    --environment production-agent-bridge
```

The platform may safely extract the installer and its sibling staging helper from the already resolved release archive, then invoke the command against the original archive. The installer independently verifies the archive manifest, every payload entry and the embedded qualification identity before changing the host.

## Optional interactive Telegram credential

A deployment owner can supply the interactive Telegram token with a systemd credential instead of leaving it in `/etc/default/agent-bridge-interactive`.

The credential name is `telegram-bot-token-interactive`. When that regular file is present under `$CREDENTIALS_DIRECTORY`, the interactive service reads it at startup and exports `TELEGRAM_BOT_TOKEN_INTERACTIVE` for the service process. The value is not copied into an env file, a defaults file, or a log.

An attached readable credential replaces a legacy environment assignment for that process. If the credential file is absent, the existing `TELEGRAM_BOT_TOKEN_INTERACTIVE` environment value is used unchanged. A present credential that is unreadable or malformed fails startup. Agent Bridge does not create a replacement copy.

Agent Bridge does not create, encrypt, rotate, provision, or delete the credential. That lifecycle belongs to the deployment environment. The stock unit has no `LoadCredential=` or `LoadCredentialEncrypted=` dependency. A deployment owner binds the credential with a drop-in when needed:

```ini
[Service]
LoadCredentialEncrypted=telegram-bot-token-interactive:/path/to/deployment-owned-credential
```

That drop-in is sufficient when the service uses Agent Bridge's stock `agent-bridge-interactive.service`, because the stock unit already invokes `scripts/load-interactive-telegram-credential.sh` before the TypeScript runtime.

A deployment owner that generates its own systemd unit and starts `src/index-interactive.ts` directly must also invoke the shipped helper in its `ExecStart`; attaching the credential alone only supplies `$CREDENTIALS_DIRECTORY` and does not populate `TELEGRAM_BOT_TOKEN_INTERACTIVE`. For example, with the release as the working directory:

```ini
[Service]
LoadCredentialEncrypted=telegram-bot-token-interactive:/path/to/deployment-owned-credential
ExecStart=/opt/agent-bridge-ux/scripts/load-interactive-telegram-credential.sh /usr/local/bin/npx tsx src/index-interactive.ts
```

The exact runtime command remains deployment-owned; the stable Agent Bridge contract is the helper path/name and the `telegram-bot-token-interactive` credential name.

## Installation result

A successful installation:

1. refuses to continue if `/opt/agent-bridge/releases/current` already exists;
2. writes root-owned mode `0600` service defaults;
3. stores service databases outside immutable releases; Telegram, Discord and Slack share `/var/lib/agent-bridge/interactive/bridge.sqlite`;
4. installs the configured systemd units and cleanup timer;
5. installs `agent-bridge-deploy` and its private helpers as root-owned commands;
6. writes the fixed root-owned `/etc/agent-bridge/rollout.conf` inventory and helper hashes;
7. bootstraps each distinct selected, previously absent database once as the runtime user, with its fixed provenance role;
8. stages the exact immutable release and atomically creates the first `current` pointer;
9. starts only the configured services;
10. verifies active services and SQLite integrity;
11. writes `/var/lib/agent-bridge/installation-result.json`.

If bootstrap, startup, or acceptance fails, the installer stops the selected units, removes the newly created pointer, and removes only the database targets it proved absent before installation. The staged release and failure result remain for diagnosis or a safe retry.

## Subsequent releases

After the first successful installation, use only the guarded deployer:

```bash
sudo agent-bridge-deploy --release agent-bridge-<next-commit>.tar.gz
```

The initial installer refuses to overwrite an existing active pointer, so it cannot become an accidental second upgrade path.

### One-time native actor authority transition (#1350)

**Required upgrade preflight for existing standalone installations.** Fresh
installs already use the canonical actor source. The guarded deployer migrates
matching pre-feature unit templates automatically. An older installer-generated
unit retained across earlier releases (for example, a Telegram unit predating
the optional credential helper) may not match the currently active release's
template. In that case the deployer skips the automatic migration: ordinary
messaging can continue, but collaboration denies existing actors until the
configuration is converged. A successful upgrade alone does not prove actor
authority. Later releases do not necessarily repair a skipped transition.

The deployment operator must handle this one-time historical compatibility case
manually, before activating the first collaboration release. This procedure is
for standalone installer-owned services only; Platform-managed workspaces use
their own existing configuration owner. Do not rerun the initial installer or
modify the immutable release, database inventory, credentials, or sudo policy.

1. Verify the authorised host, active and target release identities, configured
   runtime user and root-owned rollout inventory. Inspect the installed unit
   fragments, drop-ins and effective ordered `EnvironmentFile` inventory with
   systemd. Only proceed for a verified standalone configuration with the
   expected canonical shared, release and service defaults. Stop on unknown
   ownership, unsupported overrides, or ambiguous authority. Coordinate an
   idle maintenance window outside the affected service cgroups, with no
   concurrent rollout or config edit. Keep protected, root-only backups of
   original defaults and fragments and their ownership/modes; never print or
   copy credentials into chat, logs or public evidence.
2. If the canonical actor source and declarations already exist, verify them
   rather than recreating them. An empty allowlist is a revocation; a missing,
   unreadable or partially published declared source must fail closed. Resolve
   discrepancies with the configuration owner; never reconstruct declared
   authority from old private files, a process environment or a backup.
3. For a verified, not-yet-migrated legacy configuration, resolve the current
   effective actor assignments for each configured adapter from shared,
   release and that adapter's service defaults, in that order (later values
   override earlier values per key). Preserve empty overrides and Telegram's
   plural-to-singular fallback. Publish only these non-secret keys in
   `/etc/default/agent-bridge-native-actors`, as a regular canonical file
   owned by root, mode `0644`, with no group/world-writable parent:

   - `TELEGRAM_ALLOWED_USER_IDS` and, if present, `TELEGRAM_ALLOWED_USER_ID`
   - `DISCORD_ALLOWED_USER_IDS`
   - `SLACK_ALLOWED_USER_IDS`

   Include only configured adapters' effective assignments. Preserve existing
   values exactly; do not broaden the allowlists.
   Verify readability as the actual non-root runtime user.
4. In each selected native adapter's existing unit fragment, and the outward
   capacity worker if present, insert
   `EnvironmentFile=-/etc/default/agent-bridge-native-actors` immediately after
   its own service defaults entry. Preserve the rest of the installed fragment
   (including its original ExecStart); do not replace it with a newer template
   just to make it match. Reload systemd and verify the ordered inventory before
   removing superseded actor assignments from shared, release and service
   defaults. In the existing `/etc/default/agent-bridge-shared` set
   `BRIDGE_TELEGRAM_ACTOR_FILES`, `BRIDGE_DISCORD_ACTOR_FILES` and
   `BRIDGE_SLACK_ACTOR_FILES` to the required absolute path
   `/etc/default/agent-bridge-native-actors` (no optional-path prefix).
   Do not leave conflicting source declarations or duplicate allowlists.
   Publish edits atomically as root, preserving the private defaults'
   ownership and mode `0600` and all unrelated settings. Verify private
   credentials remain inaccessible to the runtime via those defaults; keep
   separately managed credential files at their original permissions.
5. Verify the resulting effective startup allowlists match the previous ones,
   including the previous release's ordinary ingress behavior. If configuration
   publication or reload fails, restore the original configuration in reverse
   publication order, reload and verify before proceeding; do not activate the
   release with a partially migrated configuration. Once convergence is
   complete, retain the canonical source and unit entries across release
   rollback so that the previous runtime still receives the effective allowlist
   and later actor revocations are not undone.
6. Deploy only through the normal [guarded deployer](GUARDED-ROLLOUT.md) with
   the authorised exact release. Let it own containment, backup, activation,
   restart and recovery. Do not directly restart a service from its active
   agent session. After activation, verify ordinary messaging, existing
   authorised actor collaboration without additional configuration, denial after live revocation,
   missing/unreadable source denial (in a disposable equivalent or controlled
   authorised check), unchanged credential permissions, and safe subsequent
   upgrade/retry without recreating actor authority. Restore only deliberately
   changed test permissions/actor entries under the configuration owner's
   authority; never restore stale revoked access. Record redacted evidence
   before declaring the standalone instance qualified.

The historical template mismatch is an accepted manual-upgrade limitation,
not permission to bypass live authority checks. No additional migration is
required on later upgrades once the configuration is verified converged.

## Source and development installation

`scripts/install.sh` remains useful for a source checkout or development host where an operator wants interactive prompts and local `.env.*` files. It installs and enables units but deliberately does not activate an immutable release or start production services. It is not the platform's fresh-workspace installation command.

## Optional Slack-first production installation

The one-time guarded immutable-release installer can select `agent-bridge-slack-interactive.service` without any Telegram or Discord token. Before installation, create an operator-owned Slack app using [the checked-in manifest](../examples/slack-app-manifest.yaml), and place its nonrotating `xoxb-` and `xapp-` tokens into **separate absolute regular files** outside the immutable release tree. Both files must be owned by the non-root runtime user and have mode `0600`. Ensure `SLACK_ALLOWED_USER_IDS` names active Slack member IDs. For example, supplying these three values to the existing installer selects Slack:

```text
SLACK_BOT_TOKEN_FILE=/home/agentbridge/.config/agent-bridge/slack/bot-token
SLACK_APP_TOKEN_FILE=/home/agentbridge/.config/agent-bridge/slack/app-token
SLACK_ALLOWED_USER_IDS=U0123ABCD
```

Pass the values through your normal privileged installation environment, along with the required `--release`, `--runtime-user`, `--node-bin` arguments. The installer refuses half-configured Slack credentials, rotating token classes, group-readable secret files and pre-existing database targets. It does **not** store raw tokens in environment defaults: it records only their file paths and creates a dedicated role-`slack` DB. Acceptance requires current Slack Socket Mode readiness with a verified team/app identity, not only `systemd active`.

Adding Slack to an **existing** active installation is not a fresh installation: do not rerun `agent-bridge-install.py`. Use the operator-managed Slack unit and guarded deployment inventory/reconciliation procedures rather than introducing another release activation path. See [the standalone Slack guide](slack.md) for app setup, Socket Mode constraints, tokens, commands, and independent first-message verification.
