#!/usr/bin/env bash
# Replace the uptime-agent-rs binary and restart the service. Env file and
# unit stay as they are; the unit file is refreshed from this checkout.
#
#   git pull && sudo bash scripts/update-agent.sh       # version of the checkout
#   sudo AGENT_VERSION=1.1.0 bash scripts/update-agent.sh
#   sudo AGENT_BINARY=/path/uptime-agent-rs bash scripts/update-agent.sh
#
# The replaced binary is kept as /var/lib/uptime-agent-rs/previous; rollback:
#   sudo install -m 0755 /var/lib/uptime-agent-rs/previous /usr/local/bin/uptime-agent-rs
#   sudo systemctl restart uptime-agent-rs
set -euo pipefail

# shellcheck source=agent-rs-release.sh
. "$(dirname "${BASH_SOURCE[0]}")/agent-rs-release.sh"

require_root

if [[ ! -e "${AGENT_RS_ENV_PATH}" ]]; then
  echo "${AGENT_RS_ENV_PATH} not found; install first with scripts/install-agent.sh" >&2
  exit 1
fi

version="$(agent_rs_version)"
workdir="$(mktemp -d)"
trap 'rm -rf "${workdir}"' EXIT

echo "Updating uptime-agent-rs to ${version}"
fetch_agent_rs_binary "${workdir}" "${version}"

install -d -m 0755 /var/lib/uptime-agent-rs
if [[ -e "${AGENT_RS_BIN_PATH}" ]]; then
  echo "Previous: $("${AGENT_RS_BIN_PATH}" --version)"
  install -m 0755 "${AGENT_RS_BIN_PATH}" /var/lib/uptime-agent-rs/previous
fi
install -o root -g root -m 0755 "${workdir}/uptime-agent-rs" "${AGENT_RS_BIN_PATH}"
install -o root -g root -m 0644 "${AGENT_RS_UNIT_SRC}" "${AGENT_RS_UNIT_PATH}"
systemctl daemon-reload
systemctl restart uptime-agent-rs
sleep 3
systemctl --no-pager --lines=10 status uptime-agent-rs || true
echo "Rollback: install -m 0755 /var/lib/uptime-agent-rs/previous ${AGENT_RS_BIN_PATH} && systemctl restart uptime-agent-rs"
