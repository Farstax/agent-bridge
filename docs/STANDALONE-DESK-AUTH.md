# Standalone Desk: local authentication preview (#1102)

This is an opt-in authentication subsystem, **not yet a usable Desk**.
The preview provides a native browser pairing page and an authenticated sign-out
placeholder only. No ACP, conversation, provider, messaging or managed Platform
endpoints are exposed by the preview command. No new persistent credential
database is introduced.

The installer must supply a stable installation identity, not a hostname or
URL-derived identity. The runtime does not manufacture one. The HTTP listener
binds only to 127.0.0.1 and accepts the exact host and port. A foreign Origin,
duplicate Host/Origin, traversal target or mutation without the exact local
Origin and X-Desk-Request: 1 is refused; no CORS permission is granted. The
pairing and sign-out endpoints expect bounded JSON. Reverse proxy and remote
TLS access are deliberately unsupported here.

Only a process with filesystem access as the installing user can reach the
owner control socket, in a real owner-owned 0700 directory, with socket mode
0600. Every ancestor must be a real directory owned by root or the installing
UID, not writable by other users (except root-owned sticky directories such
as /tmp, which protect trusted child entries from other UIDs). Use a trusted
service runtime directory. The command refuses unsafe or pre-existing socket
paths rather than overwriting them. On a crash, stop any remaining owner process and have the
installing user remove a confirmed stale socket before restarting. A clean
shutdown removes its own socket.

Owner command example (set the installation ID from the installation authority):

    export BRIDGE_DESK_ENABLED=1
    export BRIDGE_DESK_INSTALLATION_ID=<installer-issued-id>
    export BRIDGE_DESK_SOCKET=<private-owner-dir>/desk.sock
    npm run desk:auth-preview -- serve
    npm run desk:auth-preview -- pair
    npm run desk:auth-preview -- sessions
    npm run desk:auth-preview -- revoke <session-id>

Use a separate terminal for owner commands. Open the local URL printed by the
owner command, enter the pairing code into the masked browser field, and use
Sign out on the paired preview. Codes are sent in a same-origin JSON POST,
never in the page URL or persisted browser storage. The page permits only its
nonce-bound script and same-origin fetch; no external resources. The ordinary
public OSS CI also checks pairing, sign-out, revocation and expiry through Chrome
against the actual Unix owner socket at two safe base paths.

Pairing codes are random, single-use
and expire in five minutes; only hashes are retained by the server. The
owner command intentionally returns the code to its terminal; do not capture or
publish it in agent conversations or logs. Browser sessions have opaque
bearer cookies (HttpOnly, SameSite Strict, no Domain, path scoped to the
configured Desk base) with eight-hour absolute expiry. Code/session counts
are bounded. Pairing and sessions are held in memory and expire on restart.
The browser must pair again after a Desk restart.

Loopback HTTP cannot promise confidentiality against other local users or
software. Cookies are not isolated by TCP port; a different service (including
one run by another local UID) serving the same loopback host and path can
receive them. This preview is for trusted local machines only; use no remote
forwarding, untrusted local users or services, or shared browser profile.
A future remote mode needs explicit HTTPS authority and a protected origin.
Do not weaken exact Host/Origin admission to accommodate a proxy.

The request authority exposes a predicate for future stream owners to check
current authorisation on each delivery and idle heartbeat, independently of
accepted Core execution. Session revocation must stop observation and new
requests, not cancel already accepted work. The preview does not yet implement
that ACP integration or demonstrate Run survival. Subsequent engineering must
prove pairing through real browser, prompt/receipt, restart, reconnect and
open-stream revocation through shared Desk before installation qualification.
