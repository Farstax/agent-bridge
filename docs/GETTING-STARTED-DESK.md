# Get started with standalone Desk

Desk is the browser interface to Agent Bridge Workstreams and your native
coding agents. No Farstax account or messaging credentials are required.

**Choose the correct path for your host and release.** The published example
below (`release-2027.01.02-2`) supports a fresh canonical outward-only
Linux/systemd installation or enabling Desk on its compatible existing
outward-only installation. It does **not** support enabling Desk on a native
messaging installation. Source change [#1650](https://github.com/Farstax/agent-bridge/pull/1650)
adds existing canonical Telegram + outward-capacity worker coexistence, but
merged source is not a published or installed release. Once a qualifying
published artifact contains that change, follow
[the existing native installation path](#add-desk-to-an-existing-native-installation).
Managed installations, workerless Discord/Slack-only installs and other
unsupported profiles must not use that path. Never reinstall or convert
existing state, or invent bot credentials.
[Source messaging setup](../README.md#quick-start-from-source) is separate.

## Fresh outward-only installation

Only follow steps 1–3 on a genuinely fresh host. Existing installations use
one of the paths below, not the bootstrap installer.

## 1. Prepare the host

Use a dedicated machine you control with systemd, Python 3, sudo, curl, tar,
sha256sum and enough disk-backed space for the archive, staging, state and
backups. The owner must prepare a non-root runtime account, a canonical
absolute regular Node executable (24.22.1+ in the 24 line or 26.12.1+ in the
26 line, subject to the release's security floors) and pre-existing
**unrestricted passwordless administrative sudo** for the runtime account.
This makes the account effectively root-capable; the installer checks but
does not grant or narrow it. See [host authority](operations/host-administration.md)
and [security and hardening](SECURITY-AND-HARDENING.md).

Keep the default canonical release/state/log/backup paths. Existing ancestors
of `/opt/agent-bridge/releases`, including `/opt`, must be root-owned real
directories, not symlinks or group/world-writable. Refuse an existing Bridge
writer, installation, database, ambiguous receipt or unsafe path; do not
chmod/chown, delete state or choose another root to bypass the refusal.

Enter a private administrator shell on the authorised host (e.g. `sudo -i`).
In that shell, replace the following example account and Node path with your
prepared values, then check them without changing the host:

```bash
RUNTIME_USER=agentbridge
NODE_BIN=/home/agentbridge/.nvm/versions/node/v24.22.1/bin/node
test "$(id -u "$RUNTIME_USER")" -ne 0
test -f "$NODE_BIN" && test ! -L "$NODE_BIN" && test -x "$NODE_BIN"
test "$(readlink -f "$NODE_BIN")" = "$NODE_BIN"
runuser --user "$RUNTIME_USER" -- "$NODE_BIN" --version
sudo -l -U "$RUNTIME_USER"
runuser --user "$RUNTIME_USER" -- sudo -k -n true
namei -l /opt
```

Stop if any check fails. Check the effective sudo policy and installed Node
version yourself; a single
successful `true` does not prove unrestricted authority. No native messaging
configuration is needed.

## 2. Download and verify one published release

Choose a [published qualified release](https://github.com/Farstax/agent-bridge/releases)
containing the outward-only installer, compiled Desk bundle and Desk-aware
deployment/rollback helpers. Never use a checkout, automatic source archive
or unqualified build. The following is a **published Desk-aware example**, not
a perpetual version recommendation. Replace the tag, full commit and SHA-256 together if using
another compatible release. The checksum detects corruption or mismatched
bytes; trusting the published release source and its qualification is still
necessary.

```bash
set -euo pipefail
umask 077
TAG=release-2027.01.02-2
COMMIT=c185d06738c52e1d6759d93dccf25f39d084037e
EXPECTED_SHA=91901fe4d3c6d182534b458e70c712c92ae197810826e20e344fc2210e5b9885
ARCHIVE="agent-bridge-$COMMIT.tar.gz"
RELEASE_URL="https://github.com/Farstax/agent-bridge/releases/download/$TAG"
DOWNLOAD_DIR="$(mktemp -d /var/tmp/agent-bridge-install.XXXXXX)"
cd "$DOWNLOAD_DIR"
curl --fail --location --proto '=https' --proto-redir '=https' \
  --output "$ARCHIVE" "$RELEASE_URL/$ARCHIVE"
curl --fail --location --proto '=https' --proto-redir '=https' \
  --output "$ARCHIVE.sha256" "$RELEASE_URL/$ARCHIVE.sha256"
sha256sum --strict --check "$ARCHIVE.sha256"
printf '%s  %s\n' "$EXPECTED_SHA" "$ARCHIVE" | sha256sum --strict --check -
tar -xOf "$ARCHIVE" ./manifest.json | python3 -I -B -c \
  'import json,sys; m=json.load(sys.stdin); assert m["commit"] == sys.argv[1] and m["release"]["tag"] == sys.argv[2]' \
  "$COMMIT" "$TAG"
```

The installer also verifies the manifest, embedded qualification and payload
hashes before activation. Stop on any failure.

## 3. Install Agent Bridge once, then enable Desk

Keep using the same administrator shell and verified download directory.
Extract only the matching bootstrap installer and its sibling staging helper
from the verified archive. The installer stages the release itself, installs
the managed services and establishes the guarded deployment inventory.

```bash
tar -xzf "$ARCHIVE" ./scripts/agent-bridge-install.py ./scripts/release-stage.py
python3 -I -B scripts/agent-bridge-install.py \
  --release "$DOWNLOAD_DIR/$ARCHIVE" \
  --runtime-user "$RUNTIME_USER" \
  --node-bin "$NODE_BIN" \
  --environment production-agent-bridge \
  --outward-only

test "$(readlink -f /opt/agent-bridge/releases/current)" = "/opt/agent-bridge/releases/$COMMIT"
systemctl is-active agent-bridge-outward-capacity.service
```

The successful receipt is `/var/lib/agent-bridge/installation-result.json`.
The outward-capacity worker is running, but Desk is not yet registered.
Explicitly enable it:

```bash
/usr/local/sbin/agent-bridge-deploy --enable-standalone-desk
systemctl is-active agent-bridge-desk-acp.socket
systemctl is-active agent-bridge-desk.service
test "$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
  http://127.0.0.1:8765/desk/api/auth/session)" = 401
```

The expected unauthenticated 401 confirms that the default local endpoint
is reachable and requires pairing; it does not prove browser or provider
access. If an enable or installation step refuses, keep the evidence and
consult [initial installation](INITIAL-INSTALL.md#optional-standalone-desk).
Do not rerun the installer to repair an existing baseline.

## 4. Pair and send your first message

Pair only after Desk is healthy and its **final** local or HTTPS URL is
configured. If an agent is installing Desk, it gives the owner that URL and
checks they are ready. Issue the code through an owner-only private terminal
or existing approved private handoff; if the agent cannot keep the code out
of model/tool transcripts, the owner runs the command below themselves.
Substitute the same configured runtime account and Node binary as step 1:

```bash
sudo -u agentbridge -- /home/agentbridge/.nvm/versions/node/v24.22.1/bin/node \
  /opt/agent-bridge/releases/current/dist/desk/localAuthCli.js pair
```

Open the URL it returns (default `http://127.0.0.1:8765/desk`) in a trusted
local browser on this machine. Enter the single-use code into the masked
pairing field within five minutes. Never share the code in chat, logs or URLs;
generate another if it expires. A qualifying release containing #1652 remembers
the device across ordinary compatible restarts/upgrades, with a 30-day inactivity
window renewed during use (at most hourly). Sign-out, expiry and owner revocation
still end access. The older published example in step 2 has the previous
eight-hour/restart expiry; upgrade normally to obtain remembered devices.
See [authentication and revocation](STANDALONE-DESK-AUTH.md).

At least one supported provider must be authenticated as the same non-root
runtime user. Use that provider's native CLI and sign in directly, not as
root. For example, if the configured Codex native CLI is installed and
resolves on the runtime user's PATH, enter that account's login shell
(`sudo -iu agentbridge`, substituting your account), then run:

```bash
command -v codex
codex login --device-auth
```

Complete the provider's sign-in privately; use the provider's own instructions
if the executable or authentication method differs. Return to Desk, create a
Workstream, select the authenticated provider and send a small test prompt,
for example: “Tell me your current working directory; do not change any files.”
Verify that the reply arrives and remains in the history after reloading. A
running service or a present credential file is not proof of working provider
access. See [provider qualification](PROVIDER-QUALIFICATION.md) and
[Codex sandbox on Ubuntu](CODEX-SANDBOX-UBUNTU.md) if applicable.

## Optional remote Desk (phone or another machine)

Local-only Desk needs no domain, TLS proxy or Farstax account. For remote
access, use a dedicated HTTPS DNS hostname that resolves to your trusted
reverse proxy, for example `desk.example.com`. Reuse a subdomain of a domain
you already control; no additional domain purchase is necessary. The
registered HTTPS origin must use a lowercase ASCII DNS hostname; IP literals,
explicit default-port suffixes, URL paths and trailing slashes are refused. Do not forward local HTTP
to the phone or expose the backend port.

On the fully enabled Desk, register the exact HTTPS origin (replace the
example hostname throughout):

```bash
sudo /usr/local/sbin/agent-bridge-deploy --configure-standalone-desk \
  --desk-public-origin https://desk.example.com
```

If you already use Caddy on the same host, add this dedicated site to its
existing Caddyfile for the default `/desk` base. Configure DNS and a valid,
browser-trusted certificate using your existing TLS process (Caddy can
[manage HTTPS automatically](https://caddyserver.com/docs/automatic-https)
when DNS and its certificate challenge are correctly configured).

```caddyfile
desk.example.com {
    @desk path /desk /desk/*
    handle @desk {
        reverse_proxy 127.0.0.1:8765 {
            header_down Cache-Control "no-store"
        }
    }
    handle {
        respond 404
    }
}
```

Caddy's [path matcher](https://caddyserver.com/docs/caddyfile/matchers#path)
matches only the base and its descendants; the fallback returns 404.
Use `handle`, not `handle_path`, to keep the path unchanged.
Caddy's HTTP [reverse proxy defaults](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)
preserve the original Host and Origin and flush event streams immediately.
Do not rewrite those headers, buffer the stream, enable private caching,
log credential headers or pairing request bodies, share this hostname with
another service or expose raw ACP. Only the existing HTTPS proxy is public;
Desk remains on `127.0.0.1:8765`.

Have the owner validate and reload their actual Caddy configuration using
the same operational procedure as other sites. For a standard Caddy
systemd installation using `/etc/caddy/Caddyfile`, the commands are:

```bash
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && \
  sudo systemctl reload caddy
```

Check the HTTPS certificate and unauthenticated boundaries from a trusted
client; do not bypass certificate validation:

```bash
test "$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
  https://desk.example.com/desk/api/auth/session)" = 401
test "$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
  https://desk.example.com/)" = 404
```

Open `https://desk.example.com/desk` on the phone. There is no separate
password, registration or Farstax login: the owner runs the same private
runtime-account [`pair` command from step 4](#4-pair-and-send-your-first-message)
on the host, then enters its
single-use, five-minute code directly into the phone's masked pairing field.
Do not copy the code into agent chat, tool transcripts, logs or a URL. For
remembered-device releases (#1652), the browser stays signed in through
ordinary compatible restarts/upgrades; 30 days of inactivity or revocation
and sign-out end the session. Pair again only when required. Provider
sign-in is still separate. Verify real pairing, prompt and stream/reconnect
on the intended remote client before claiming remote access works.

To return to local-only mode, the owner removes the public route through
the existing proxy's configuration/validation process and runs:

```bash
sudo /usr/local/sbin/agent-bridge-deploy --configure-standalone-desk --desk-local-only
```

Verify public denial and pair locally again using the URL returned by the
owner command. Changing origin ends browser sessions, not accepted Runs.
See [exact Host/Origin, TLS and revocation rules](STANDALONE-DESK-AUTH.md).

## Add Desk to an existing native installation

The published example above is too old for this path. A later compatible
published artifact must contain [#1650](https://github.com/Farstax/agent-bridge/pull/1650)
and both coexistence-aware helpers. Confirm the release identity and
qualification before authorising its guarded upgrade.

The existing successful initial-install receipt and fixed units must already
identify canonical Telegram interactive service and one outward-capacity
worker. Optional Discord/Slack services must use the **same interactive
SQLite database**. Custom units, missing workers, legacy or managed
installations, separate databases and additional remote MCP writers are
refused. Discord/Slack-only enrollment without an existing eligible worker
remains [#1648](https://github.com/Farstax/agent-bridge/issues/1648).

1. Inspect profile, receipt and installed helper cohort without editing them.
2. [Upgrade normally](#upgrade-an-existing-installation) to the verified
   qualifying release. Confirm the exact installed identity and helper cohort.
   Do not rerun the initial installer, start another worker, edit its receipt
   or convert databases.
3. Use the same `sudo /usr/local/sbin/agent-bridge-deploy --enable-standalone-desk`
   command and service/HTTP checks from step 3, **not** its bootstrap commands.
4. [Pair and send a first message](#4-pair-and-send-your-first-message).
   Check existing messaging and Workstreams still work; real native
   coexistence qualification is distinct from CI.

Existing native ingress credentials, authority and Workstreams stay in place.
Once registered, rollback requires matching manifest-bound native service
templates and coexistence-aware Desk helpers, not merely a Desk-capable
release. See [the operator compatibility contract](INITIAL-INSTALL.md#optional-standalone-desk).

## Upgrade an existing installation

For an already installed standalone Desk, or a qualifying native installation
being upgraded before Desk enablement, first inspect the exact active release
pointer, installation/rollout receipts, host profile and installed
root-owned helper cohort. Select a **published compatible** target and verify
its archive and checksum as in step 2; do not run step 3's initial installer
again. The owner authorises the exact target through the existing guarded
release path, for example:

```bash
sudo /usr/local/sbin/agent-bridge-deploy \
  --release /absolute/path/to/verified-release.tar.gz \
  --approval /root/production-approval.json
```

Use the actual download and genuine root-owned private approval binding the
environment, target commit, SHA-256, reference and future UTC expiry.
`--owner-request` is the alternative authenticated owner input, not a second
gate. See [Guarded rollout](GUARDED-ROLLOUT.md#deployment-inputs) for the schema.

The deployer owns helper verification, capacity, containment, verified backup,
migration, immutable activation and rollback. No direct helper invocation,
manual SQLite/pointer edits, or deletion of receipts and sentinels. Once Desk
is registered, even if stopped, rollback requires a retained compatible
Desk-aware release (and matching coexistence helpers/native templates if mixed). Once
the registered active release supports remembered-device sessions, older
session-unaware releases are not compatible rollback targets. An ordinary
compatible upgrade preserves valid remembered sessions; a pre-acceptance rollback
to the prior release on the first transition is separate. Verify the accepted
target, health, retained session if supported, and actual history/provider access.
Host/disk snapshot restoration or cloning is outside the guarded database
restore contract: discard the host-local Desk auth state before activation
rather than copying sessions or reviving old cookies. See the [auth storage and
recovery contract](STANDALONE-DESK-AUTH.md#remembered-devices).
Uncertain recovery or Desk failure needs evidence-led owner review, not blind
retry or database restore.

## If you are an agent doing setup for the owner

- Confirm authorised host, fresh/existing profile and exact scope. Inspect
  read-only before choosing a path. Do not provision a paid machine, expand
  sudo/network access, convert an installation or mutate the host without
  owner approval.
- Resolve the actual published identity and checksum. Fail closed on
  incompatible releases, unsafe custody, capacity, identity or receipt/helper
  mismatch; use only the existing approved install or deploy command.
- Hand provider sign-in to the owner privately. After the final Desk URL is
  healthy, explicitly guide first pairing: offer the URL, check readiness,
  and issue the code only through an owner-only secure handoff. If the tool
  transcript would expose it, guide the owner to run the exact private
  command instead. Never capture credentials or codes in chat or logs.
  Real provider tests consume the owner's quota and require authorisation.
- Report tag, commit, SHA-256, active pointer, receipt, service health and
  observed browser/provider checks. Mark unobserved installation, rollback
  and provider checks honestly; CI/published assets are not installed proof.
  Clean only verified disposable files, not retained releases/backups.
