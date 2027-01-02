# Initial production installation

Installing Desk for the first time? Follow the [Desk getting-started guide](GETTING-STARTED-DESK.md)
for a verified release download, outward-only setup, pairing, first provider
message and upgrading. This document is the detailed operator reference.

Initial installation and guarded rollout have separate responsibilities:

- `agent-bridge-install.py` turns a fresh host into an Agent Bridge installation once.
- `agent-bridge-deploy` moves an existing installation between exact releases.

Native messaging actor allowlists for installer-managed standalone services live in
`/etc/default/agent-bridge-native-actors`. Edit this non-secret file to change or
revoke actors; credentials remain in their existing private configuration.
Same-surface Workstream collaboration is available to authenticated authorised actors after genuine ingress. No separate collaboration grants or opt-in are required; legacy grant files are ignored.

On the first release containing Workstream collaboration (#1350), check the
[one-time standalone upgrade procedure](#one-time-native-actor-authority-transition-1350)
below; older installed service templates can require manual convergence.

Do not use guarded rollout to create a missing baseline. Do not use the source-oriented `scripts/install.sh` as the production release activator.

## Inputs

The initial installer requires:

- an exact qualified `agent-bridge-<commit>.tar.gz` release archive;
- `scripts/agent-bridge-install.py` and `scripts/release-stage.py` from the same trusted commit, placed together;
- an existing non-root runtime account;
- an absolute, executable regular non-symlink Node binary admitted by the
  release (currently Node 24.22.1+ in the 24 line or 26.12.1+ in the 26 line);
- the environment variables for each service that should be installed.

The runtime account's existing unrestricted passwordless sudo rule is an installation invariant. The installer verifies it with a non-cached `sudo -k -n true` check and does not create, narrow or replace the rule.

By default at least one configured messaging surface is required. A service is installed only when its required credentials are supplied. The supported fresh-host selection includes optional Slack-only installation, using two **pre-existing, runtime-user-owned mode-0600** token files. For example, a Telegram interactive-only installation can use:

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

## Optional outward-only installation

For a fresh host that will use local outward ACP without a messaging account,
run the same installer with `--outward-only`. Supply the normal trusted release,
runtime account, Node binary and environment name, but no Telegram, Discord or
Slack tokens, actor IDs or ingress settings. Mixed or partial native messaging
configuration and any already installed, loaded or active Bridge writer,
including a leftover outward capacity worker, are rejected. A fresh install
does not adopt that worker as a recovery owner. The default installer still
requires a messaging surface. Only the existing
`agent-bridge-outward-capacity.service` is installed and started as a primary
service (the normal cleanup timer is retained). No browser or HTTP listener
is installed by this option.

The installation uses the normal `/var/lib/agent-bridge/interactive/bridge.sqlite`
database and bootstrap's `agent_bridge_installation_id` and
`agent_bridge_database_provenance` settings. Its one root-owned rollout inventory
entry identifies the existing outward worker and interactive database; no fake
native actor or extra identity is generated. The public guarded release
deployer accepts this inventory only when the root-owned successful initial
installation result identifies the same sole worker and database, no native
writer is installed or loaded, and the unmodified active-release unit template
and environment match with no systemd drop-ins. The original installation
commit remains evidence of the initial profile, not the current release.
Managed rollout inventory and source-oriented rollout do not accept it.

Use the same guarded deployer for subsequent compatible releases. The first
outward-only release is the compatibility floor: an older rollout helper that
requires a native primary will reject this inventory before stopping services.
Normal rollback to the retained compatible previous release is unchanged. For
a deliberate service restart (not an upgrade), use
`sudo systemctl restart agent-bridge-outward-capacity.service`, not the
native-messaging restart helper. A service-active check verifies only the
capacity worker, not provider access or an interactive client.

### Optional standalone Desk

The release includes inert `agent-bridge-desk-acp.socket`,
`agent-bridge-desk-acp@.service` and `agent-bridge-desk.service` assets.
The initial installer does **not** register or start them. After a qualified
canonical outward-only install of an HTTP-aware release, or a canonical native
installation qualified for coexistence (#1647), the owner may run:

Native coexistence requires a qualifying **published release containing #1650**;
the `release-2027.01.02-2` walkthrough is outward-only. See the
[existing native installation path](GETTING-STARTED-DESK.md#add-desk-to-an-existing-native-installation)
before using this action on a native host.

```bash
sudo /usr/local/sbin/agent-bridge-deploy --enable-standalone-desk
```

The optional `--desk-base-path /team/desk` sets the initial URL base; the
same action accepts `/` for the root URL, or canonical slash-separated ASCII
letters, digits, underscores and hyphens (maximum 2,048 characters; default `/desk`). An explicit external HTTPS DNS origin is optional:

```bash
sudo /usr/local/sbin/agent-bridge-deploy --enable-standalone-desk --desk-public-origin https://desk.example.com --desk-base-path /team/desk
```

This changes browser authority only; the listener remains on 127.0.0.1.
The owner separately configures an existing TLS proxy with the exact Host
and Origin requirements in [Standalone Desk authentication](STANDALONE-DESK-AUTH.md).
No proxy or TLS credentials are provisioned by this action. It accepts no
other path, release, credential or authority overrides. Repeat the exact base
and optional origin on retry or re-enable; a different registered value is
refused, not silently reconfigured. After complete enabled registration the
same root deployment owner can explicitly change browser authority:

```bash
sudo /usr/local/sbin/agent-bridge-deploy --configure-standalone-desk --desk-public-origin https://desk.example.com
sudo /usr/local/sbin/agent-bridge-deploy --configure-standalone-desk --desk-local-only
sudo /usr/local/sbin/agent-bridge-deploy --configure-standalone-desk --desk-base-path /team/desk
```

Omitted fields stay unchanged; at least one configuration option is required.
This action verifies the active installation and exact existing registration,
stops only HTTP (closing browser connections and invalidating sessions on an authority change), atomically publishes the
root-owned defaults, and starts HTTP again. The ACP listener and accepted
Runs are not stopped. If restart fails, the new defaults remain and HTTP
stays closed; repeat the exact configure command after resolving the failure.
If stopping HTTP cannot be verified, no new configuration is published.
It does not configure or remove an external TLS proxy; the owner manages that
separately.
It holds the existing deployment/rollout locks, verifies the successful initial
installation receipt, current immutable release, installed helper cohort,
effective runtime account/workspace/Node and absence of unresolved handoffs
or interrupted rollout. No native or managed installation is converted.
For native coexistence the receipt and fixed units must already identify the
canonical Telegram interactive service and one outward capacity worker, with
optional Discord and/or Slack using the same interactive SQLite database.
The active immutable release must include both coexistence-aware helpers;
custom units, missing workers, legacy or managed profiles, separate databases
and additional remote MCP writers are refused. Upgrade normally to a qualifying
release before enabling; do not rerun the initial installer or edit its receipt.
Discord/Slack-only enrollment is separately tracked in #1648. Existing native
ingress credentials, authority and Workstreams are not changed by enablement.

It reads the existing interactive installation identity as the non-root
runtime account, without opening a root SQLite connection or running a
migration. Its private defaults contain only the stable Desk ID, fixed
loopback port, selected canonical base and optional HTTPS origin, owner socket, canonical workspace and configured Node.

The explicit action registers the exact rendered unit files and verifies
effective units, ownership, socket mode and owner readiness before enabling
the HTTP wants link and then the native socket. Exact partial registrations
can be retried; unknown files, unexpected loaded units or existing ACP
instances cause refusal rather than adoption or cancellation. A failed first
enable closes only the listener and HTTP service, retaining exact registration
files for review/retry. The fixed ACP socket has no public TCP endpoint or
privileged client launcher. Its accepted instance processes do not depend on
the browser, HTTP service or owner socket. Ordinary HTTP restart preserves valid
remembered sessions on #1652-compatible releases, not accepted connections;
it does not cancel accepted Runs.

See [Standalone Desk authentication](STANDALONE-DESK-AUTH.md) for pairing
and local-only security limits. Root service state and a successful enable
command are not installed browser/provider qualification.

Registration establishes a rollback compatibility floor: target artifacts
(including older releases) must contain the same manifest-bound unit templates,
the compiled Desk bundle, and socket and HTTP containment markers in both
hashed helper headers. Merely including inert assets does not change the
floor. Registered active remembered-device-format releases (#1652) additionally
require the exact manifest-bound session-aware helper headers in both generations,
even if their first HTTP startup failed or was disabled; an old helper cannot
safely preserve durable revocation. A rollback before the first format-aware
release is accepted is not subject to the new floor.
See [remembered-device custody and restore](STANDALONE-DESK-AUTH.md#remembered-devices).
Mixed native + Desk registration additionally requires coexistence-aware
helper headers and the same manifest-bound native service templates, because the
existing rollout owner does not replace arbitrary native fragments. Older native
releases remain eligible only before registration. Rollback is limited to compatible Desk-aware releases; a two-release
installed rollback remains to be qualified, and a pre-Desk downgrade is not
supported while the registration exists. The existing rollout owner closes the listener and HTTP service before
enumerating accepted ACP instances. Exact cgroup/SQLite containment remains
required before backup or migration. The enabled listener reopens only after
verified acceptance or verified rollback and idle-fence/sentinel cleanup; its
weak systemd wants link starts the optional HTTP service. Ambiguous recovery
leaves admission closed. Optional Desk startup failure is reported as Desk
unavailable, not a reason to restore an accepted database. Installed Desk
qualification is separate from artifact and disposable-systemd tests.

To disable new Desk access without cancelling accepted Runs, the operator can
disable and stop the listener, then stop the HTTP service without removing
the registered fragments:

```bash
sudo systemctl disable --now agent-bridge-desk-acp.socket
sudo systemctl stop agent-bridge-desk.service
```

The compatibility floor remains while the registration exists. Re-enable
through the fixed deployer action, not by editing or replacing the units.

## Codex on Ubuntu with restricted user namespaces

For installations that use Codex, check the runtime user's PATH and AppArmor
policy using [Codex sandbox on Ubuntu](CODEX-SANDBOX-UBUNTU.md). A missing system
`bubblewrap` can break read-only turns even when the Codex adapter launches.
The host operator owns the distribution package/profile setup; successful Bridge
installation is not proof that the sandbox works.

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
sudo agent-bridge-deploy \
  --release /absolute/path/to/verified-release.tar.gz \
  --approval /root/production-approval.json
```

Use the [guarded rollout input contract](GUARDED-ROLLOUT.md#deployment-inputs)
for the real target-bound approval (or alternative authenticated owner request).
For an enabled Desk, choose a compatible Desk-aware target and preserve its
registered profile and retained rollback release. The initial installer refuses
to overwrite an existing active pointer, so it cannot become an accidental second upgrade path. It acquires the existing deploy lock and then the rollout mutation lock before host validation and throughout installation or ordinary failure cleanup. A genuinely absent control directory remains valid for first installation; once the managed rollout receipt directory exists, the initializer refuses regardless of the receipt's contents. The locks coordinate this live legacy installer; they are not a recovery guarantee for orphaned subprocesses after abrupt termination.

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
4. Use the guarded rollout's installer-owned configuration convergence. Each
   native adapter's private service defaults declare only its own
   `BRIDGE_<ADAPTER>_ACTOR_FILES` pointing to the canonical readable file.
   Remove the mixed-source declarations from shared and release defaults and
   remove the obsolete actor EnvironmentFile from the managed unit fragments.
   Neither the outward worker nor another adapter inherits that declaration.
   Preserve unrelated settings, private credential permissions, and custom
   unit ownership.
5. Verify effective startup allowlists and live revocation. Configuration
   publication failure restores the original configuration. Supported release
   rollback restores matching source declarations and unit fragments while
   retaining the current canonical actor file; a pre-feature native unit
   reads that file directly. Never restore historical allowlist values or
   infer authority from stale defaults. Retry through the same guarded owner.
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

`scripts/install.sh` remains useful for a source checkout or development host where an operator wants interactive prompts and local `.env.*` files. Run it and the source upgrade script (`scripts/upgrade.sh`) from the non-root target account; these scripts invoke sudo for host operations. It installs and enables units but deliberately does not activate an immutable release or start production services. It is not the platform's fresh-workspace installation command.

## Optional Slack-first production installation

The one-time guarded immutable-release installer can select `agent-bridge-slack-interactive.service` without any Telegram or Discord token. Before installation, create an operator-owned Slack app using [the checked-in manifest](../examples/slack-app-manifest.yaml), and place its nonrotating `xoxb-` and `xapp-` tokens into **separate absolute regular files** outside the immutable release tree. Both files must be owned by the non-root runtime user and have mode `0600`. Ensure `SLACK_ALLOWED_USER_IDS` names active Slack member IDs. For example, supplying these three values to the existing installer selects Slack:

```text
SLACK_BOT_TOKEN_FILE=/home/agentbridge/.config/agent-bridge/slack/bot-token
SLACK_APP_TOKEN_FILE=/home/agentbridge/.config/agent-bridge/slack/app-token
SLACK_ALLOWED_USER_IDS=U0123ABCD
```

Pass the values through your normal privileged installation environment, along with the required `--release`, `--runtime-user`, `--node-bin` arguments. The installer refuses half-configured Slack credentials, rotating token classes, group-readable secret files and pre-existing database targets. It does **not** store raw tokens in environment defaults: it records only their file paths and creates a dedicated role-`slack` DB. Acceptance requires current Slack Socket Mode readiness with a verified team/app identity, not only `systemd active`.

Adding Slack to an **existing** active installation is not a fresh installation: do not rerun `agent-bridge-install.py`. Use the operator-managed Slack unit and guarded deployment inventory/reconciliation procedures rather than introducing another release activation path. See [the standalone Slack guide](slack.md) for app setup, Socket Mode constraints, tokens, commands, and independent first-message verification.

## Optional remote MCP for a standalone installation (#1389)

Remote MCP is off by default. Complete the ordinary installer or guarded upgrade first; no Farstax Platform account, inbound router port, new database or OAuth server is needed. The supported reference is Cloudflare Tunnel plus an Access application with Managed OAuth. The host uses the existing outward ACP connection and Workstream MCP adapter over Streamable HTTP (JSON responses, no persistent MCP session). A client disconnect does not stop an accepted Run.

**Authority:** read-only exposes `list_workstreams` and `get_workstream`; read-write additionally exposes `create_workstream`, `send_message` and `stop_workstream`. Read access discloses private Workstream history. Write access can exercise the configured provider's existing authority, including spending and potentially unrestricted host access. Prefer an isolated machine/VM. Never enable write merely to test connectivity.

### 1. Prepare Cloudflare Access before publishing a route

Use a Cloudflare-managed domain and a dedicated hostname such as `mcp.example.com`. Follow [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) and [self-hosted application setup](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/). In Zero Trust, create a self-hosted Access application for the whole hostname, enable Managed OAuth, and allow only the intended owner's identity via your configured identity provider. Do not add Bypass or broad Service Auth policies. Configure the client's actual registered callback/redirect allowlist, short token duration and least-privilege refresh duration according to the Cloudflare and client documentation. Record the application's AUD tag, team domain and exact owner email. Never copy OAuth tokens or client secrets into Agent Bridge defaults.

Managed OAuth handles public resource/authorization-server discovery, authorization, registration where supported, PKCE and token exchange. Cloudflare sends the signed `Cf-Access-Jwt-Assertion` to the origin. The origin verifies the signature against the configured JWKS, issuer, audience, expiry, and owner email; an unverified forwarded email or opaque bearer token is not authority. See [validate Access JWTs](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).

### 2. Enrol the local host

For fresh and existing standalone installations, use the shipped optional unit **after** successful installation/upgrade. Verify the active release, runtime account and chosen existing installer-owned interactive service in `/etc/agent-bridge/rollout.conf`. The unit inherits that service's shared, release and private defaults, including its existing DB, provider selection and safety settings. Select Telegram, Discord or Slack with the shared interactive database; legacy dedicated DBs and Platform-managed units are not supported by this enrolment. Do not rerun the installer, edit the inventory, copy credentials, or create a database. Do this in an idle maintenance window without concurrent rollout. For installations with custom provider overrides or credential drop-ins, first verify equivalent provider authority; this reference uses the stock standalone defaults.

Set these variables for the actual installation (workspace must be the existing canonical outward ACP workspace directory, not a newly created directory):

```bash
OWNER=agentbridge
PARENT=agent-bridge-interactive.service
CURRENT=/opt/agent-bridge/releases/current
WORKSPACE=/absolute/existing/workspace
sudo systemctl show "$PARENT" -p User -p EnvironmentFiles -p FragmentPath -p DropInPaths
sudo systemctl is-active "$PARENT"
```

Verify the actual runtime user, absolute existing project path and existing canonical interactive DB in the selected defaults privately. The runtime must be able to read the workspace, project and DB. No secrets should be printed. Create the root-owned policy:

```bash
sudoedit /etc/agent-bridge/remote-mcp.json
```

```json
{
  "enabled": true,
  "issuer": "https://YOUR-TEAM.cloudflareaccess.com",
  "jwksUrl": "https://YOUR-TEAM.cloudflareaccess.com/cdn-cgi/access/certs",
  "audience": "YOUR-ACCESS-APPLICATION-AUD",
  "ownerEmail": "owner@example.com",
  "hostname": "mcp.example.com",
  "mode": "read"
}
```

Replace all placeholders, including the team domain and actual AUD. This file contains no credentials. Port defaults to 8765; if necessary set the integer `port` to another unused local port. The origin header defaults to Cloudflare's signed assertion; alternatively an operator-managed standard JWT issuer can explicitly set `"jwtHeader": "authorization"`, but must supply equivalent discovery, OAuth and revocation externally. Do not use both. The host always binds only to IPv4 loopback. Policy, parent directory and defaults must not be group/world writable.

```bash
sudo chown root:"$(id -gn "$OWNER")" /etc/agent-bridge/remote-mcp.json
sudo chmod 0640 /etc/agent-bridge/remote-mcp.json
sudoedit /etc/default/agent-bridge-remote-mcp
```

Put only the following two assignments in that defaults file, replacing the workspace with the actual canonical path (no whitespace or shell quoting):

```ini
BRIDGE_MCP_HTTP_CONFIG=/etc/agent-bridge/remote-mcp.json
BRIDGE_ACP_WORKSPACE_ROOT=/absolute/existing/workspace
```

```bash
sudo chown root:root /etc/default/agent-bridge-remote-mcp
sudo chmod 0600 /etc/default/agent-bridge-remote-mcp
# Render the stock auxiliary unit; do not add local overrides.
# Use the verified OWNER, PARENT and CURRENT values from above.
sed -e "s|BRIDGE_MCP_PARENT_UNIT|$PARENT|g" \
    -e "s|BRIDGE_MCP_PARENT_DEFAULTS|${PARENT%.service}|g" \
    -e "s|BRIDGE_MCP_CURRENT_POINTER|$CURRENT|g" \
    -e "s|BRIDGE_USER|$OWNER|g" \
    "$CURRENT/systemd/agent-bridge-remote-mcp.service" |
    sudo install -m 0644 -o root -g root /dev/stdin /etc/systemd/system/agent-bridge-remote-mcp.service
sudo systemctl daemon-reload
sudo systemctl enable --now agent-bridge-remote-mcp.service
sudo systemctl is-active agent-bridge-remote-mcp.service
ss -ltn '( sport = :8765 )'
curl -i http://127.0.0.1:8765/mcp
```

Expect exactly a loopback listener and HTTP 401 from the unauthenticated request. A missing/invalid/disabled policy or unknown authority fails closed. No remote endpoint exists without the explicit opt-in. Guarded rollout validates the auxiliary unit, stops and proves its cgroup empty with the existing services, and verifies its restart if enabled; rollback to a release without the HTTP host leaves it inactive. Owner policy persists outside the release. Do not add the auxiliary to the database inventory. Do not upgrade while intentionally leaving a revoked service enabled: disable the unit after accepted Runs settle, as below. If a future release changes the stock unit, reconcile the installed unit with that release under the deployment owner's authority before enabling it.

### 3. Publish the protected outbound tunnel

Install `cloudflared` from Cloudflare's official packages. Follow [create a remotely managed tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/). Create a named tunnel, install its connector using the dashboard's OS-specific service command (handle the tunnel token privately), and confirm it is healthy. Avoid temporary Quick Tunnels. Create a published application route for the Access-protected whole hostname `mcp.example.com` with service `http://127.0.0.1:8765`. Keep the origin local, the public endpoint HTTPS, and the Access policy enabled for every path. Do not forward any router port or expose the listener directly. If a tunnel is already installed, use its existing configuration owner rather than replacing its credentials.

### 4. Connect and verify the personal agent

From outside the home network, verify:
```bash
curl -i -H 'Accept: application/json, text/event-stream' https://mcp.example.com/mcp
```

Require unauthenticated denial and an OAuth discovery challenge usable by the actual client, not an HTML login page or bypass. Follow the advertised protected-resource and authorization-server metadata. Configure Muse (or another compatible cloud-hosted personal agent) with Streamable HTTP URL `https://mcp.example.com/mcp`, OAuth authentication and the actual client redirect/registration details supported by Cloudflare Managed OAuth. Sign in as the approved owner. Do not paste bearer or assertion tokens into prompts. The precise Muse configuration and Cloudflare plan/client interoperability must be established by installed-runtime qualification; do not assume a generic SDK test proves it.

Clients that support MCP resource subscriptions can subscribe to `workstream:///{id}` using a Workstream ID from `list_workstreams`. The pinned TypeScript SDK uses `resources/subscribe` and `notifications/resources/updated` over stdio or a Streamable HTTP GET SSE stream. Invalidation means the authorised projection changed, not that the objective has completed. Use `get_workstream` (with the original request ID for execution evidence) and `list_artifacts` for current results. Intermediate changes may coalesce. After a disconnect, establish a new session, subscribe again and reconcile by reading current state; there is no event replay. Tool-only POST remains supported. Client reception and the ability to wake an autonomous agent are separate, client-specific capabilities. Standalone closes an open stream when the local policy is disabled or changed, or the presented JWT expires. Upstream Access grant withdrawal before JWT expiry depends on the hosting edge; verify it with the actual deployment and client.


Verify read-only discovery and history and rejection of all three mutation tools even when invoked directly. To authorise write, atomically replace the policy with the same trust fields and `"mode": "read-write"` (root-owned 0640); no host restart is required. Reconnect the client to refresh its initialization instructions and tool discovery. Confirm all five tools, create a test Workstream, send a safe prompt with a unique request ID, repeat the same request ID to check a single durable admission, disconnect, reconnect and read its result. Verify queue/Stop and provider/safety-mode/spending parity. A GET/DELETE on an authenticated stateless endpoint returns 405; POST uses the MCP SDK and JSON responses. Record any client limitation rather than weakening authentication.

### 5. Revoke or disable

Atomically replace the policy with `"enabled": false` (or remove the policy) to deny subsequent operations immediately at the local operation boundary, including existing clients. Downgrade to `"mode": "read"` to withdraw mutation authority immediately; reconnect the client to refresh its cached instructions and tool list. Changing issuer, audience, owner, host, port or keys requires restarting with the newly approved trust configuration. Do not use policy restoration to recreate revoked grants. Revoke the client's OAuth grant/session in Access, remove its Allow authorisation and verify new requests and refresh are denied; already issued edge credentials may have a propagation/expiry window, so **local revocation comes first**. Remove the published route if no longer needed. Allow already accepted Runs to settle through existing Workstream mechanisms before stopping/disabling the unit:

```bash
sudo systemctl disable --now agent-bridge-remote-mcp.service
ss -ltn '( sport = :8765 )'
```

Do not shut down a tunnel connector shared by unrelated services. Retain the disabled policy and root-owned enrolment unless deliberately removing them. Verify local and remote denial, no listener after disable, no loss of accepted results and normal native messaging. Existing local stdio MCP remains available according to its existing local process authority.
