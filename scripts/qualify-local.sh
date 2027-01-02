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

if [[ $# -eq 1 && ( "$1" == "--help" || "$1" == "-h" ) ]]; then
  printf '%s\n' 'Usage: npm run qualify:local
Run the deterministic test, typecheck and architecture gates. AGENT_BRIDGE_QUALIFY_SCOPE=tests|nspawn|static and AGENT_BRIDGE_TEST_SHARD=N/M select CI scopes.'
  exit 0
fi

if [[ $# -ne 0 ]]; then
  echo "qualify:local takes no arguments; see --help" >&2
  exit 2
fi
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# Keep the local/default resource envelope identical to hosted CI. Callers may
# still override NODE_OPTIONS explicitly when diagnosing a different envelope.
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=3072}"

# Hosted PR CI partitions ordinary tests and runs the nspawn/OOM fixtures
# separately from the static job (#1318, #1531). Local and release qualification keep the default "all"
# scope: the full unsharded suite with the vitest.config.ts worker default.
scope="${AGENT_BRIDGE_QUALIFY_SCOPE:-all}"
case "$scope" in
  all|tests|nspawn|static) ;;
  *) echo "qualify:local: unknown AGENT_BRIDGE_QUALIFY_SCOPE=${scope}" >&2; exit 2 ;;
esac

if [[ "$scope" != static ]]; then
  test_args=()
  # The dedicated real-runtime job and ordinary shards partition these same
  # files exactly once; default local/release qualification stays unfiltered.
  nspawn_files=(test/recoveryCopyIsolation.test.ts test/cliSupervisorOom.test.ts test/rolloutDeskContainment.test.ts test/guestRolloutExclusion.test.ts test/guestRolloutHolderVisibility.test.ts test/acpOutwardServer.test.ts)
  if [[ "$scope" == tests ]]; then
    shard="${AGENT_BRIDGE_TEST_SHARD:-}"
    if [[ ! "$shard" =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]] || (( BASH_REMATCH[1] > BASH_REMATCH[2] )); then
      echo "qualify:local: tests scope requires AGENT_BRIDGE_TEST_SHARD=<index>/<count>" >&2
      exit 2
    fi
    test_args+=("--shard=${shard}")
    for file in "${nspawn_files[@]}"; do
      test_args+=("--exclude" "$file")
    done
  elif [[ "$scope" == nspawn ]]; then
    if [[ "${RUN_NSPAWN_QUALIFICATION:-}" != 1 ]]; then
      echo "qualify:local: nspawn scope requires RUN_NSPAWN_QUALIFICATION=1" >&2
      exit 2
    fi
    # Real transient and socket-activated ACP containment tests enumerate
    # the same systemd manager/Desk unit inventory. Run these files in one
    # worker so neither fixture can observe or stop another fixture's units.
    test_args+=(--maxWorkers=1 "${nspawn_files[@]}")
  fi
  if [[ -n "${AGENT_BRIDGE_TEST_REPORT:-}" ]]; then
    test_args+=(--reporter=default --reporter=json "--outputFile.json=${AGENT_BRIDGE_TEST_REPORT}")
  fi
  echo "==> npm test ${test_args[*]} (NODE_OPTIONS=${NODE_OPTIONS})"
  node scripts/normalize-grok-bin-symlink.mjs
  if (( ${#test_args[@]} )); then
    npm test -- "${test_args[@]}"
  else
    npm test
  fi
fi

if [[ "$scope" == tests || "$scope" == nspawn ]]; then
  echo "qualify:local: $scope ok"
  exit 0
fi

echo "==> npm run typecheck"
npm run typecheck

echo "==> architecture lint"
bash scripts/arch-lint.sh src

echo "qualify:local: ok"
