#!/usr/bin/env bash
# Stop and remove uptime-agent-rs. KEEP_CONFIG=true keeps /etc/uptime-agent-rs.env.
set -euo pipefail

# shellcheck source=agent-rs-release.sh
. "$(dirname "${BASH_SOURCE[0]}")/agent-rs-release.sh"

require_root

systemctl disable --now uptime-agent-rs 2>/dev/null || true
rm -f "${AGENT_RS_UNIT_PATH}" "${AGENT_RS_BIN_PATH}"
rm -rf /var/lib/uptime-agent-rs
if [[ "${KEEP_CONFIG:-false}" != "true" ]]; then
  rm -f "${AGENT_RS_ENV_PATH}"
fi
systemctl daemon-reload
echo "uptime-agent-rs removed${KEEP_CONFIG:+ (KEEP_CONFIG=${KEEP_CONFIG})}"
