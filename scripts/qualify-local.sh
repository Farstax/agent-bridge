#!/usr/bin/env bash
# Authoritative pre-merge gate. This is the single source of truth for the
# deterministic checks that must pass before merging: GitHub Actions CI
# (.github/workflows/ci.yml) runs this exact script so local and hosted CI
# cannot silently drift apart.
#
# Network/credential/host-service-dependent checks (e.g. provider
# qualification, live-provider smoke tests) are intentionally out of scope —
# see AGENTS.md "Provider qualification and CLI drift". Those fail/skip
# explicitly on their own opt-in triggers and do not gate this pack.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# Keep the local/default resource envelope identical to hosted CI. Callers may
# still override NODE_OPTIONS explicitly when diagnosing a different envelope.
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=3072}"

echo "==> npm test (NODE_OPTIONS=${NODE_OPTIONS})"
node scripts/normalize-grok-bin-symlink.mjs
# Hosted PR CI opts into its measured worker count (#1318); local runs keep
# the conservative vitest.config.ts default.
if [[ -n "${AGENT_BRIDGE_TEST_MAX_WORKERS:-}" ]]; then
  npm test -- --maxWorkers="${AGENT_BRIDGE_TEST_MAX_WORKERS}"
else
  npm test
fi

echo "==> npm run typecheck"
npm run typecheck

echo "==> architecture lint"
bash scripts/arch-lint.sh src

echo "qualify:local: ok"
