#!/usr/bin/env bash
# Shared helpers for install-agent.sh / update-agent.sh (sourced, not run).
# The agent binary comes from the GitHub release `agent-rs-v<version>`
# (static x86_64 musl build, published by .github/workflows/agent-rs-release.yml),
# or from AGENT_BINARY=/path for a locally built binary (other architectures:
# apps/agent-rs/scripts/build-release.sh).

AGENT_RS_REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AGENT_RS_RELEASE_REPO="${AGENT_RELEASE_REPO:-kursov-git/uptime-monitor-v2}"
AGENT_RS_BIN_PATH="/usr/local/bin/uptime-agent-rs"
AGENT_RS_ENV_PATH="/etc/uptime-agent-rs.env"
AGENT_RS_UNIT_PATH="/etc/systemd/system/uptime-agent-rs.service"
AGENT_RS_UNIT_SRC="${AGENT_RS_REPO_ROOT}/deployment/agent/uptime-agent-rs.service"

require_root() {
  if [[ "${EUID}" -ne 0 ]]; then
    echo "Run as root (sudo)." >&2
    exit 1
  fi
}

# Version of the checkout (apps/agent-rs/Cargo.toml) unless AGENT_VERSION is set.
agent_rs_version() {
  if [[ -n "${AGENT_VERSION:-}" ]]; then
    echo "${AGENT_VERSION}"
    return
  fi
  sed -n 's/^version = "\(.*\)"$/\1/p' "${AGENT_RS_REPO_ROOT}/apps/agent-rs/Cargo.toml" | head -n 1
}

# Puts a verified binary at "$1"/uptime-agent-rs and prints its version line.
fetch_agent_rs_binary() {
  local dest_dir="$1" version="$2"
  if [[ -n "${AGENT_BINARY:-}" ]]; then
    install -m 0755 "${AGENT_BINARY}" "${dest_dir}/uptime-agent-rs"
  else
    local arch
    arch="$(uname -m)"
    if [[ "${arch}" != "x86_64" ]]; then
      echo "No release binary for ${arch}; build one with apps/agent-rs/scripts/build-release.sh and pass AGENT_BINARY=/path" >&2
      exit 2
    fi
    local asset="uptime-agent-rs-x86_64"
    local base="https://github.com/${AGENT_RS_RELEASE_REPO}/releases/download/agent-rs-v${version}"
    curl -fsSL --retry 3 -o "${dest_dir}/${asset}" "${base}/${asset}"
    curl -fsSL --retry 3 -o "${dest_dir}/${asset}.sha256" "${base}/${asset}.sha256"
    (cd "${dest_dir}" && sha256sum -c "${asset}.sha256")
    install -m 0755 "${dest_dir}/${asset}" "${dest_dir}/uptime-agent-rs"
  fi
  local reported
  reported="$("${dest_dir}/uptime-agent-rs" --version)"
  echo "${reported}"
  if [[ -z "${AGENT_BINARY:-}" && "${reported}" != "uptime-agent-rs ${version} "* ]]; then
    echo "Downloaded binary reports '${reported}', expected version ${version}" >&2
    exit 3
  fi
}
