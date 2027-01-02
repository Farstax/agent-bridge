# Standalone Desk: local authentication (#1102)

For initial installation, pairing and upgrades see the [Desk getting-started
guide](GETTING-STARTED-DESK.md). This page defines the authentication and
browser-authority boundary.

Standalone Desk is optional on the canonical outward-only installation or a
qualified canonical native installation with its existing outward capacity worker
(#1647; see the exact compatibility requirements in [Initial installation](INITIAL-INSTALL.md)).
It uses the shared Desk conversation UI and ACP transport with one existing
Core execution owner. No browser or HTTP listener is started by default.
The root deployment owner's fixed enable action is described in
[Initial installation](INITIAL-INSTALL.md). No new persistent credential
database is introduced. Installed browser and provider qualification remain
separate from source and fixture tests.

The installer must supply a stable installation identity, not a hostname or
URL-derived identity. The runtime does not manufacture one. The HTTP listener
binds only to 127.0.0.1 and accepts the exact host and port. The owner can
choose an initial canonical URL base (default `/desk`, root `/` or slash-
separated ASCII segments) through the fixed enable command; retries must use
that same base. A foreign Origin,
duplicate Host/Origin, traversal target or mutation without the exact configured
Origin and X-Desk-Request: 1 is refused; no CORS permission is granted. The
pairing and sign-out endpoints expect bounded JSON. Loopback HTTP is the
default. An owner may instead register an explicit external HTTPS origin
on initial enablement or explicit configuration of an already fully enabled
Desk; the HTTP listener remains loopback-only.

Only a process with filesystem access as the installing user can reach the
owner control socket, in a real owner-owned 0700 directory, with socket mode
0600. Every ancestor must be a real directory owned by root or the installing
UID, not writable by other users (except root-owned sticky directories such
as /tmp, which protect trusted child entries from other UIDs). Use a trusted
service runtime directory. The command refuses unsafe or pre-existing socket
paths rather than overwriting them. On a crash, stop any remaining owner process and have the
installing user remove a confirmed stale socket before restarting. A clean
shutdown removes its own socket.

After explicit enablement, run these owner commands as the configured non-root
Agent Bridge runtime account, using its configured Node binary (shown here
as `node`):

    node /opt/agent-bridge/releases/current/dist/desk/localAuthCli.js pair
    node /opt/agent-bridge/releases/current/dist/desk/localAuthCli.js sessions
    node /opt/agent-bridge/releases/current/dist/desk/localAuthCli.js revoke <session-id>

The commands use the fixed private owner socket; they do not need the
root-owned service defaults or an environment-file copy.

Use a separate owner-only terminal for owner commands. Pair after the final
configured local or HTTPS URL is healthy. An installing agent provides that
URL, checks readiness and uses an approved private owner handoff; if it
cannot keep the code out of model/tool transcripts, the owner runs the exact
command privately. Open the configured URL printed by the owner command, enter the pairing code into the masked browser field, and use
Sign out on the paired Desk. Codes are sent in a same-origin JSON POST,
never in the page URL or persisted browser storage. The page permits only its
nonce-bound script and same-origin fetch; no external resources. The ordinary
public OSS CI also checks pairing, sign-out, revocation and expiry through Chrome
against the actual Unix owner socket at two safe base paths.

Pairing codes are random, single-use, remain in memory and expire in five minutes or at restart; only hashes are retained by the server. The
owner command intentionally returns the code to its terminal; do not capture or
publish it in agent conversations or logs. Browser sessions have opaque
bearer cookies (HttpOnly, SameSite Strict, no Domain, path scoped to the
configured Desk base). Code/session counts are bounded.

## Remembered devices

A qualifying release containing #1652 remembers up to 16 paired browser
sessions using a 30-day inactivity window, renewed on ordinary authenticated
requests at most hourly. Idle stream authorization checks do not renew it.
Ordinary HTTP service restarts and compatible release upgrades preserve
valid sessions; explicit sign-out, owner revocation and expiry remain effective
across restart. Older published releases retain the original eight-hour
absolute expiry and lose browser sessions on restart.

The fixed local owner keeps a bounded versioned hash-only state file at
`/var/lib/agent-bridge/interactive/.desk-auth/sessions.json` (private
runtime-owned 0700 directory, 0600 file). No cookie bearer or pairing code,
history or provider credential is persisted. Pairing and revocation are not
acknowledged before atomic, fsynced state publication. An ambiguous write
shuts off in-process authorization; an unacknowledged revoke is not proof
of durable denial after a subsequent power loss. Retry the explicit owner
revocation after storage is healthy and verify denial. Unsafe or corrupt
state refuses access, not an invented login. State binds to the actual
installation identity, machine identity, exact root registration publication,
origin and base. Changing authority invalidates the old sessions even if
an intermediate configuration never starts.

The guarded database backup/restore inventory contains exact SQLite files
only; the host-local remembered-device state is not copied or restored
with them. Ordinary compatible rollback therefore does not revive revoked
sessions. Whole-host or disk snapshots can replay every local authority
byte (including machine identity); they are outside this contract. Before
activating a cloned or restored host, the owner must discard this private
auth state and pair again. Do not restore or copy it, and do not export it
as a credential backup. Stop Desk and verify the exact path/custody before
any owner-approved auth reset; never delete database or rollout receipts.

A registered active remembered-device-format release establishes a rollback
floor even if its first HTTP startup failed or was disabled, since pairing
can race deployment preflight. Only a release with the same manifest-bound
auth/helper compatibility may be activated afterward. A first transition
that rolls back before acceptance does not establish the new floor. Actual
installed two-compatible-release rollback remains separately unqualified.

Loopback HTTP cannot promise confidentiality against other local users or
software. Cookies are not isolated by TCP port; a different service (including
one run by another local UID) serving the same loopback host and path can
receive them. This local mode is for trusted local machines only; use no remote
forwarding, untrusted local users or services, or shared browser profile.
For optional remote access, register a dedicated canonical HTTPS DNS origin
(e.g. `https://desk.example.com`, optionally with a nondefault port).
Use lowercase ASCII DNS labels only; internationalized names, IP literals,
numeric shorthand, default-port suffix, paths, userinfo, query, fragment and
trailing slash are not accepted. The URL base is configured separately.

For a worked [Caddy HTTPS example and phone pairing steps](GETTING-STARTED-DESK.md#optional-remote-desk-phone-or-another-machine),
including return to local-only mode, follow the getting-started guide.
The owner must configure their existing external TLS reverse proxy with a
valid certificate and route only the registered Desk base to
`http://127.0.0.1:8765`. Preserve the original exact Host (including any
nondefault port), Origin and streaming responses; never buffer or cache
private Desk responses. No plaintext public endpoint or unrelated service
may share this origin. The service never trusts forwarded/override headers
to assert authority and does not provide CORS. Remote cookies are Secure as
well as host-only, path-scoped, HttpOnly and SameSite Strict. Pairing codes
still travel only in the POST body and must never be logged. Keep the TLS
proxy and local backend inaccessible to untrusted software. Do not weaken
exact Host/Origin admission to accommodate a proxy. The owner can restore loopback HTTP with the fixed root configuration action.
Changing origin or base ends all browser sessions, but leaves accepted Core
work running. The same expiry/revocation checks apply to idle streams through the proxy; a disposable fixture tests
that contract, not a particular installed proxy configuration.

The shared request authority rechecks browser session and exact runtime
ownership on each consequential dispatch and stream delivery/idle heartbeat.
Session revocation stops observation and new requests, not already accepted
Core execution. An HTTP process restart closes client connections, but preserves
valid remembered sessions and does not cancel accepted ACP work. Installed
qualification must verify pairing, prompt/receipt, restart, reconnect and
open-stream revocation through the actual Desk before claiming it works live.
