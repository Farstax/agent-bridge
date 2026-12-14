# Provider API-key verification

Bridge reads the selected provider credential in-process from a file named exactly
like its canonical environment variable inside `$CREDENTIALS_DIRECTORY`:

| Provider | Credential filename |
| --- | --- |
| codex | CODEX_API_KEY |
| claude | ANTHROPIC_API_KEY |
| agy | GEMINI_API_KEY |
| grok | XAI_API_KEY |
| cursor | CURSOR_API_KEY |
| opencode (OpenRouter) | OPENROUTER_API_KEY |

The file takes precedence over the legacy process environment. A missing file
falls back to the environment during migration; an empty or unreadable file
fails closed. The directory itself is never passed to provider children or
verification probes. Only the selected verified canonical key reaches a provider
child. Probes receive only the candidate under test.

Slice 2 and Platform Slice 3 should use these filenames and invoke the installed
release entrypoint:

```sh
/path/to/agent-bridge/bin/agent-bridge-verify-provider-api-key claude
```

It reads credentials without a command-line secret. Exit 0 means verified; 1 means
missing/failed verification; 2 means invalid invocation or unsupported provider.
Diagnostics never print provider output or key values. Verification uses the
registered ACP policy and requires an exact OK answer with end_turn. Supported
verifiers can submit a bounded provider turn; operators must authorise any cost.
There is no native CLI fallback.

## Pinned adapter discovery

Read-only discovery used isolated temporary homes and no prompts or real keys.
Antigravity 1.5.30 (archive SHA256
716f4af3c71492cb6b42a71bce39cce7f861c301f6919ba5348c295adb036060)
advertises oauth-personal, gemini-api-key and agent-platform. It accepts a dummy
key in authenticate without validating that key. This does not prove genuine
key-only inference; verification remains unsupported pending that proof.

Cursor 2026.11.22-e9042b2 advertises only cursor_login and rejects api-key
authentication as unknown. Cursor API-key verification is unsupported. Neither
outcome blocks OpenRouter verification through the OpenCode policy.
