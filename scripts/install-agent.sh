#!/usr/bin/env bash
# Install the native Rust agent (apps/agent-rs) as a hardened systemd service.
#
#   sudo MAIN_SERVER_URL=https://... AGENT_TOKEN=... [ENCRYPTION_KEY_1=...] bash scripts/install-agent.sh
#
# Optional: AGENT_VERSION (default: apps/agent-rs/Cargo.toml of this checkout),
# AGENT_BINARY=/path (local build instead of the release download),
# AGENT_HTTP_TIMEOUT_MS, AGENT_BUFFER_MAX, AGENT_RESULT_MAX_BATCH,
# AGENT_MAX_CONCURRENCY, ALLOW_PRIVATE_MONITOR_TARGETS=true,
# FORCE_ENV=true (overwrite an existing /etc/uptime-agent-rs.env),
# HARDEN_HOST=true (UFW: deny incoming, allow the sshd port).
set -euo pipefail

# shellcheck source=agent-rs-release.sh
. "$(dirname "${BASH_SOURCE[0]}")/agent-rs-release.sh"

: "${MAIN_SERVER_URL:?MAIN_SERVER_URL is required}"
: "${AGENT_TOKEN:?AGENT_TOKEN is required}"

require_root

if [[ -e "${AGENT_RS_ENV_PATH}" && "${FORCE_ENV:-false}" != "true" ]]; then
  echo "${AGENT_RS_ENV_PATH} already exists; use scripts/update-agent.sh, or FORCE_ENV=true to overwrite it." >&2
  exit 1
fi

version="$(agent_rs_version)"
workdir="$(mktemp -d)"
trap 'rm -rf "${workdir}"' EXIT

echo "Installing uptime-agent-rs ${version}"
fetch_agent_rs_binary "${workdir}" "${version}"
install -o root -g root -m 0755 "${workdir}/uptime-agent-rs" "${AGENT_RS_BIN_PATH}"

{
  echo "MAIN_SERVER_URL=${MAIN_SERVER_URL}"
  echo "AGENT_TOKEN=${AGENT_TOKEN}"
  for key in ENCRYPTION_KEY_1 AGENT_HTTP_TIMEOUT_MS AGENT_BUFFER_MAX AGENT_RESULT_MAX_BATCH AGENT_MAX_CONCURRENCY ALLOW_PRIVATE_MONITOR_TARGETS; do
    if [[ -n "${!key:-}" ]]; then
      echo "${key}=${!key}"
    fi
  done
} | install -o root -g root -m 0600 /dev/stdin "${AGENT_RS_ENV_PATH}"

install -o root -g root -m 0644 "${AGENT_RS_UNIT_SRC}" "${AGENT_RS_UNIT_PATH}"
systemctl daemon-reload

if [[ "${HARDEN_HOST:-false}" == "true" ]]; then
  ssh_port="$(sshd -T 2>/dev/null | awk '$1 == "port" {print $2; exit}')"
  ssh_port="${ssh_port:-22}"
  ufw --force default deny incoming
  ufw --force default allow outgoing
  ufw allow "${ssh_port}/tcp"
  ufw --force enable
fi

# Conflicts=uptime-agent.service stops a legacy docker agent on this host.
systemctl enable --now uptime-agent-rs
sleep 3
systemctl --no-pager --lines=10 status uptime-agent-rs || true
echo "Check: journalctl -u uptime-agent-rs -n 50 shows 'Loaded N jobs'; the control plane shows the agent ONLINE."
