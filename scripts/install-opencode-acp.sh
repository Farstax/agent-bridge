#!/usr/bin/env bash
set -euo pipefail
exec /bin/bash "$(dirname "${BASH_SOURCE[0]}")/install-agy-acp.sh" --opencode "$@"
