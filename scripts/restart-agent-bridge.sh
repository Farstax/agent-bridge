#!/usr/bin/env bash
set -euo pipefail

if [[ $# -eq 1 && ( "$1" == "--help" || "$1" == "-h" ) ]]; then
  printf '%s\n' 'Usage: restart-agent-bridge
Schedule a restart of Agent Bridge services; RESTART_DELAY_SECONDS defaults to 5.'
  exit 0
fi

if [[ $# -ne 0 ]]; then
  echo "restart-agent-bridge takes no arguments; see --help" >&2
  exit 2
fi

# Safe bridge restart helper. Install root-owned at:
#   /usr/local/sbin/restart-agent-bridge
# and grant only that path through sudoers.

delay="${RESTART_DELAY_SECONDS:-5}"
if ! [[ "$delay" =~ ^[0-9]+$ ]]; then
  echo "RESTART_DELAY_SECONDS must be a non-negative integer" >&2
  exit 2
fi

units=(
  agent-bridge-discord-interactive.service
  agent-bridge-interactive.service
)

echo "Restarting agent bridge services in ${delay}s..."
sleep "$delay"

systemctl restart "${units[@]}"
systemctl list-units 'agent-bridge*' --all --no-pager
