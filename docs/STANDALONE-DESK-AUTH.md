# Standalone Desk: local authentication preview (#1102)

This is an opt-in authentication subsystem, **not yet a usable Desk**. No ACP,
conversation, provider, messaging or managed Platform endpoints are exposed by
the preview command. No new persistent credential database is introduced.

The installer must supply a stable installation identity, not a hostname or
URL-derived identity. The runtime does not manufacture one. The HTTP listener
binds only to 127.0.0.1 and accepts the exact host and port. A foreign Origin,
duplicate Host/Origin, traversal target or mutation without the exact local
Origin and X-Desk-Request: 1 is refused; no CORS permission is granted. The
pairing and sign-out endpoints expect bounded JSON. Reverse proxy and remote
TLS access are deliberately unsupported here.

Only a process with filesystem access as the installing user can reach the
owner control socket, in a real owner-owned 0700 directory, with socket mode
0600. The command refuses unsafe or pre-existing socket paths rather than
overwriting them. On a crash, stop any remaining owner process and have the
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

Use a separate terminal for owner commands. Pairing codes are random, single-use
and expire in five minutes; only hashes are retained by the server. The
owner command intentionally returns the code to its terminal; do not capture or
publish it in agent conversations or logs. Browser sessions have opaque
bearer cookies (HttpOnly, SameSite Strict, no Domain, path scoped to the
configured Desk base) with eight-hour absolute expiry. Code/session counts
are bounded. Pairing and sessions are held in memory and expire on restart.
The browser must pair again after a Desk restart.

Loopback HTTP cannot promise confidentiality against other software running
as the local user. Cookies are not isolated by TCP port; another service
serving the same loopback host and path can receive them. This preview assumes
the installing user and software running under that account are trusted;
use no remote forwarding, untrusted local software or shared browser profile.
A future remote mode needs explicit HTTPS authority and a protected origin.
Do not weaken exact Host/Origin admission to accommodate a proxy.

The request authority exposes a predicate for future stream owners to check
current authorisation on each delivery and idle heartbeat, independently of
accepted Core execution. Session revocation must stop observation and new
requests, not cancel already accepted work. The preview does not yet implement
that ACP integration or demonstrate Run survival. Subsequent engineering must
prove pairing through real browser, prompt/receipt, restart, reconnect and
open-stream revocation through shared Desk before installation qualification.
