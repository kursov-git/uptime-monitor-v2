#!/usr/bin/env bash
# Build static (musl) release binaries of uptime-agent-rs.
#
#   apps/agent-rs/scripts/build-release.sh            # host architecture
#   apps/agent-rs/scripts/build-release.sh aarch64 x86_64
#
# Output: apps/agent-rs/dist/<arch>/uptime-agent-rs (+ .sha256).
#
# rustls uses ring, which compiles a little C, so each target needs a C
# compiler for that architecture:
# - native arch: the host gcc (or musl-gcc from musl-tools) is enough;
# - cross arch: cargo-zigbuild (+ zig), or `<arch>-linux-musl-gcc` in PATH,
#   or CC_<triple_with_underscores> pointing at a cross compiler.
# Rust targets must be installed: `rustup target add <arch>-unknown-linux-musl`.
set -euo pipefail

cd "$(dirname "$0")/.."

archs=("$@")
if [[ ${#archs[@]} -eq 0 ]]; then
  archs=("$(uname -m)")
fi

host_arch="$(uname -m)"
status=0

for arch in "${archs[@]}"; do
  case "$arch" in
    aarch64|arm64) arch=aarch64 ;;
    x86_64|amd64) arch=x86_64 ;;
    *) echo "unsupported architecture: $arch" >&2; exit 2 ;;
  esac
  triple="${arch}-unknown-linux-musl"
  cc_var="CC_${triple//-/_}"

  if ! rustup target list --installed 2>/dev/null | grep -qx "$triple"; then
    echo "Rust target $triple is not installed: rustup target add $triple" >&2
    status=3
    continue
  fi

  if command -v cargo-zigbuild >/dev/null 2>&1; then
    cargo zigbuild --release --locked --target "$triple"
  else
    if [[ -z "${!cc_var:-}" ]] && ! command -v "${arch}-linux-musl-gcc" >/dev/null 2>&1; then
      if [[ "$arch" == "$host_arch" ]]; then
        if command -v musl-gcc >/dev/null 2>&1; then
          export "$cc_var=musl-gcc"
        else
          export "$cc_var=gcc"
        fi
      else
        echo "No C compiler for $triple (needed by ring). Install cargo-zigbuild + zig," >&2
        echo "put ${arch}-linux-musl-gcc in PATH, set $cc_var, or build on an $arch host." >&2
        status=3
        continue
      fi
    fi
    cargo build --release --locked --target "$triple"
  fi

  out="dist/$arch"
  mkdir -p "$out"
  cp "target/$triple/release/uptime-agent-rs" "$out/uptime-agent-rs"
  (cd "$out" && sha256sum uptime-agent-rs > uptime-agent-rs.sha256)
  echo "built $out/uptime-agent-rs: $(file -b "$out/uptime-agent-rs" | cut -d, -f1-2,4)"
done

exit "$status"
