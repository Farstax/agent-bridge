---
name: cli-auth-telegram
description: "Use when a user chatting over Telegram asks to connect, authenticate, log in, or re-authenticate the Claude, Codex, Agy (Antigravity), or Grok Build CLI — walks them through the provider's OAuth/device flow with a clickable link and relays any code they paste back into the login process."
---

# CLI Auth via Telegram

Use this skill whenever a user chatting over Telegram asks to connect, sign in, authenticate, or reconnect one of the CLI authentication flows covered here: Claude, Codex, Agy (Antigravity), or Grok Build. Do not use it for platform-account or billing login questions unrelated to these CLI credentials.

## Before you start

1. Confirm which CLI the user means. If ambiguous, ask — do not guess.
2. Check whether it is already authenticated by testing for its credential file before doing anything else:
   - Claude: `~/.claude/.credentials.json`
   - Codex: `~/.codex/auth.json`
   - Agy: `~/.gemini/antigravity-cli/antigravity-oauth-token` (fall back to `~/.gemini/oauth_creds.json` only if the primary file is absent)
   - Grok Build: `~/.grok/auth.json` (also accept `~/.config/grok/auth.json`, which Agent Bridge retains as a compatibility path)

   If the file exists and is non-empty, treat that as credential presence rather than proof of usability. If Claude was explicitly reported as needing re-authentication, continue the re-auth flow instead of treating the file alone as connected. For the other file-backed account flows, tell the user it looks already connected and ask whether they want to re-authenticate anyway before proceeding.

   For Grok, a non-empty `XAI_API_KEY` is only a candidate automation credential, not proof that Grok is connected. Agent Bridge's shared API-key auth path verifies it with a bounded native headless request before routing. Never print the value. If the user asked to connect their own Grok account, continue with device authentication instead of substituting the operator key.
3. Resolve the CLI binary with `command -v <cli>` (`claude`, `codex`, `agy`, or `grok`) rather than assuming a hardcoded install path — it can vary by environment.

## Running the login

Bridge ends what a Run started when the Run ends. A login that waits for the user must therefore leave the Run: a new session (`setsid`), its own time limit and cleanup, and no inherited output (otherwise the starting command waits for the login), no Run identity (`prlimit --locks=unlimited: env -u AGENT_BRIDGE_RUN_ID -u AGENT_BRIDGE_ACQUISITION_ID`). The recipes wait for the detached wrapper to confirm it has cleared the Run identity before the starting command returns. All parts are needed; a plain `&` job ends with the Run. Use it for logins only, never for ordinary task work or applications.

Each CLI behaves differently. Do not send the same instructions for all four.

### Claude

If the current owning Run is itself Claude, do not launch Claude re-authentication from inside that Run. Ordinary Claude execution holds the shared credential lock for its lifetime, so an exclusive login launched as its descendant would wait on its own parent. Switch the conversation to another authenticated provider first; if no other provider is available, the operator must run the provider-owned Claude login outside the Claude Run.

```bash
DISPLAY= <resolved-claude-bin> auth login
```

Prints an OAuth URL, then may prompt for a pasted code. The login must survive the shell and Run that started it. On the Linux host, detach it as below, capture output in a private log, and keep stdin open through a named pipe:

```bash
umask 077
RUNTIME_DIR="$HOME/.agent-bridge/runtime/claude-auth"
CLAUDE_BIN="$(command -v claude)"
FLOCK_BIN="$(command -v flock)"
SETSID_BIN="$(command -v setsid)" || { echo "setsid is required to keep Claude login alive across Runs" >&2; exit 1; }
TIMEOUT_BIN="$(command -v timeout)" || { echo "timeout is required to bound Claude login" >&2; exit 1; }
mkdir -p "$RUNTIME_DIR" "$HOME/.agent-bridge/locks"
AUTH_PIPE="$RUNTIME_DIR/claude-auth.pipe"
AUTH_LOG="$RUNTIME_DIR/claude-auth.log"
AUTH_PID="$RUNTIME_DIR/claude-auth.pid"
AUTH_SESSION_PID="$RUNTIME_DIR/claude-auth.session.pid"
if test -s "$AUTH_PID" && test -s "$AUTH_SESSION_PID"; then
  OLD_PID="$(cat "$AUTH_PID")"
  OLD_SESSION_PID="$(cat "$AUTH_SESSION_PID")"
  if kill -0 "$OLD_PID" 2>/dev/null && kill -0 "$OLD_SESSION_PID" 2>/dev/null && ps -p "$OLD_PID" -o args= 2>/dev/null | grep -Fq "$CLAUDE_BIN auth login"; then
    echo "A Claude login is already running; do not start another one" >&2
    exit 1
  fi
fi
rm -f -- "$AUTH_PID" "$AUTH_SESSION_PID"
chmod 700 "$RUNTIME_DIR"
test ! -e "$AUTH_PIPE" || test -p "$AUTH_PIPE" || { echo "Auth pipe path is occupied" >&2; exit 1; }
if ! test -p "$AUTH_PIPE"; then mkfifo -m 600 "$AUTH_PIPE"; fi
CLAUDE_CREDENTIAL_LOCK="$HOME/.agent-bridge/locks/claude-credentials.lock"
"$SETSID_BIN" -f prlimit --locks=unlimited: env -u AGENT_BRIDGE_RUN_ID -u AGENT_BRIDGE_ACQUISITION_ID bash -c '
  pipe="$1"; flock_bin="$2"; timeout_bin="$3"; lock_file="$4"; claude_bin="$5"; log_file="$6"; pid_file="$7"; session_pid_file="$8"
  printf "%s\n" "$$" > "$session_pid_file"
  exec 3<>"$pipe"
  export DISPLAY=
  "$timeout_bin" --signal=TERM --kill-after=5s 900 "$flock_bin" --exclusive --no-fork "$lock_file" "$claude_bin" auth login <&3 >"$log_file" 2>&1 &
  login_pid=$!
  printf "%s\n" "$login_pid" > "$pid_file"
  wait "$login_pid"
  result=$?
  case "$result" in 124|137) rm -f -- "$log_file" "$pipe" "$pid_file" "$session_pid_file" ;; esac
  exit "$result"
' claude-auth "$AUTH_PIPE" "$FLOCK_BIN" "$TIMEOUT_BIN" "$CLAUDE_CREDENTIAL_LOCK" "$CLAUDE_BIN" "$AUTH_LOG" "$AUTH_PID" "$AUTH_SESSION_PID" </dev/null >/dev/null 2>&1
for ((attempt=0; attempt<100; attempt++)); do
  test -s "$AUTH_SESSION_PID" && break
  sleep 0.05
done
test -s "$AUTH_SESSION_PID" || { echo "Claude login did not detach" >&2; exit 1; }
```

The login command runs under the exclusive credential lock. `timeout` terminates the attempt after 15 minutes, including time spent waiting for the lock, and the detached wrapper removes its log, pipe, and PID files on timeout. Poll the log briefly for the URL line. Before sharing the URL, use a separate shell invocation to confirm both recorded PIDs are alive, `claude-auth.pid` still runs the resolved `claude auth login` command, and the log contains the URL. With `setsid -f`, the session PID is also its session and process-group ID. If `setsid` or `timeout` is unavailable, do not fall back to a plain `&` job; use a supported persistent process manager or stop and explain the limitation.

Reply with the URL as a Markdown link plus: "After approving, reply here with the code shown." Treat the URL and its state as one attempt. When the next message arrives, verify that both recorded PIDs are alive and the login command is still running. If it has exited or the 15-minute window elapsed, do not write the code to a new process or reuse it; expire and clean up any remaining attempt files, then request a fresh login and code.

For a live attempt, write the code to the existing pipe (`printf '%s\n' "$CODE" > "$AUTH_PIPE"`) and confirm that `~/.claude/.credentials.json` exists, is non-empty, and has a newer modification time before reporting success. Keep the exclusive credential lock held for the full login. The log contains the temporary OAuth URL, so keep it private and remove the log, pipe, and PID files when the attempt finishes or expires.

### Detached device login

Codex and Grok share this recipe. Set `LOGIN_NAME` to `codex` or `grok`:

```bash
umask 077
LOGIN_NAME=grok
LOGIN_BIN="$(command -v "$LOGIN_NAME")" || { echo "$LOGIN_NAME is not installed" >&2; exit 1; }
RUNTIME_DIR="$HOME/.agent-bridge/runtime/$LOGIN_NAME-auth"
AUTH_LOG="$RUNTIME_DIR/$LOGIN_NAME-auth.log"
AUTH_PID="$RUNTIME_DIR/$LOGIN_NAME-auth.pid"
mkdir -p "$RUNTIME_DIR" && chmod 700 "$RUNTIME_DIR"
if test -s "$AUTH_PID" && ps -p "$(cat "$AUTH_PID")" -o args= 2>/dev/null | grep -Fq "$LOGIN_BIN login --device-auth"; then
  echo "A $LOGIN_NAME login is already running; do not start another one" >&2
  exit 1
fi
rm -f -- "$AUTH_PID"
setsid -f prlimit --locks=unlimited: env -u AGENT_BRIDGE_RUN_ID -u AGENT_BRIDGE_ACQUISITION_ID bash -c '
  log_file="$1"; pid_file="$2"; shift 2
  printf "%s\n" "$$" > "$pid_file"
  timeout --signal=TERM --kill-after=5s 900 "$@" </dev/null >"$log_file" 2>&1
  result=$?
  case "$result" in 0|124|137) rm -f -- "$log_file" "$pid_file" ;; esac
  exit "$result"
' device-login "$AUTH_LOG" "$AUTH_PID" "$LOGIN_BIN" login --device-auth </dev/null >/dev/null 2>&1
for ((attempt=0; attempt<100; attempt++)); do
  test -s "$AUTH_PID" && break
  sleep 0.05
done
test -s "$AUTH_PID" || { echo "$LOGIN_NAME login did not detach" >&2; exit 1; }
```

Poll the log briefly for the URL and code. The login ends by itself after 15 minutes. It removes its log and PID file on success and on expiry; after any other failure, read the log and then remove both files. To cancel an attempt, run `pkill -TERM -s "$(cat "$AUTH_PID")"` and remove both files. `setsid`, `prlimit` and `timeout` are part of the supported Linux host; if one is missing, stop and explain the limitation instead of using a plain `&` job.

### Codex

Use the detached device login with `LOGIN_NAME=codex`. It prints a URL and a device code. Codex polls the provider itself — no code needs relaying back through chat. Reply with the link and device code as a Markdown link + code, tell the user no further reply is needed, then poll for the credential file to appear before confirming.

### Agy (Antigravity)

```bash
<resolved-agy-bin>
```

Starts Agy's own provider-owned browser OAuth flow and prints a temporary browser URL; the session stays alive until the callback completes. Keep this Run open while it waits; a detached Agy login is not a verified path. Reply with the link and poll for the credential file rather than expecting a pasted-back code, unless the CLI's own output explicitly asks for one — if it does, relay it the same way as the Claude flow via a dedicated pipe.

### Grok Build

Use the detached device login with `LOGIN_NAME=grok`. It prints a verification URL and a short user code, then Grok polls xAI for completion. Reply with them as a Markdown link + code, and tell the user no further reply is needed. Then poll for either supported Grok credential path before confirming.

Do not use plain `grok login` in a headless/Telegram context because its default flow tries to launch a local browser. `XAI_API_KEY` is a supported Grok automation credential and Agent Bridge can route with it after native verification, but do not substitute it when the user asked to connect their own Grok account; use an API key only when the operator explicitly requested or approved that authentication method.

## Safety rules

- Never print the raw device/auth code or URL query secrets into anything other than the single chat reply meant for the user — do not echo them again in later messages, status updates, or error text.
- Set a bounded wait (15 minutes) for the user's code reply or for the credential file to appear. On timeout, kill the background login process, remove its pipe/log/PID files, and tell the user the attempt expired and how to retry.
- Only one login attempt per CLI at a time. If one is already in flight when asked again for the same CLI, tell the user and offer to cancel it rather than starting a second one silently.
- Claude login must keep the exclusive Agent Bridge credential lock shown above for the full provider-owned login. Do not delete or manipulate Claude's own `.oauth_refresh.lock`; ordinary Claude turns use the same Agent Bridge lock in shared mode and remain concurrent with each other.
- Clean up the log, pipe, and PID files once the flow finishes (success, failure, or timeout) — do not leave credential-adjacent artifacts on disk.
- Confirm success by checking the credential file actually appeared/updated, not merely that the login process exited zero.

## Verification

After the credential file is confirmed present and updated by the login:
- For Claude, a refreshed non-empty `~/.claude/.credentials.json` readmits the provider for interactive routing. A full `npm run qualify:provider -- --provider claude` run is no longer required solely to make Claude routable again; the next Claude execution verifies recovery and will re-degrade and trigger existing fallback if auth is still invalid. Full provider qualification can still be run when runtime identity or contract evidence needs refreshing.
- For the other covered CLIs, retain their provider-specific verification above.

Never repeat secret material from the exchange.
