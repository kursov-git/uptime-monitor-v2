# Agent Deployment Kit

How to install, update and remove a remote agent. Since 2026-12-02 the only
agent is the native Rust binary `uptime-agent-rs` (`apps/agent-rs/`): one
static binary, no Node.js, no Docker, ~3–6 MB RSS. For the live hosts and their
state read `docs/operations/production-topology.md`.

## Goal

One lightweight agent per host with:
- no inbound app ports
- outbound-only connection to the control plane
- a hardened systemd unit (`DynamicUser`, `ProtectSystem=strict`, `MemoryMax=128M`)
- one token per host

## Files

- `deployment/agent/uptime-agent-rs.service` — systemd unit
- `scripts/install-agent.sh` — install binary, env file and unit, start the service
- `scripts/update-agent.sh` — replace the binary (previous one kept for rollback), restart
- `scripts/uninstall-agent.sh` — stop and remove
- `scripts/agent-rs-release.sh` — shared helpers (version, release download, sha256 check)
- `.github/workflows/agent-rs-release.yml` — publishes the release binary

On the host:
- `/usr/local/bin/uptime-agent-rs`
- `/etc/uptime-agent-rs.env` (`root:root 0600`; systemd reads it before dropping privileges)
- `/etc/systemd/system/uptime-agent-rs.service`
- `/var/lib/uptime-agent-rs/previous` — binary replaced by the last update

## Release Binaries

A tag `agent-rs-v<version>` equal to the crate version in
`apps/agent-rs/Cargo.toml` triggers `.github/workflows/agent-rs-release.yml`:
tests, static x86_64 musl build, GitHub release with `uptime-agent-rs-x86_64`
and `uptime-agent-rs-x86_64.sha256`.

Release steps:
1. bump the version in `apps/agent-rs/Cargo.toml` (+ `Cargo.lock`),
   `packages/shared/src/index.ts` and `client/src/lib/agentsView.ts`
   (`CURRENT_AGENT_VERSION`; tests assert they match)
2. merge to `main`, wait for green CI
3. `git tag agent-rs-v<version> && git push origin agent-rs-v<version>`
4. roll the control plane `client` (the UI flags other versions as outdated),
   then update the agent hosts

Other architectures (aarch64): build on a host of that architecture with
`apps/agent-rs/scripts/build-release.sh` and pass `AGENT_BINARY=/path` to the
scripts below.

## Required Inputs

- `MAIN_SERVER_URL`
- `AGENT_TOKEN` (issued once when the agent is registered in the UI)
- `ENCRYPTION_KEY_1` if monitors with encrypted auth payloads are assigned:
  the same 64-hex value as the control-plane `ENCRYPTION_KEY`

Optional: `AGENT_HTTP_TIMEOUT_MS`, `AGENT_BUFFER_MAX`, `AGENT_RESULT_MAX_BATCH`,
`AGENT_MAX_CONCURRENCY`, `ALLOW_PRIVATE_MONITOR_TARGETS` (default `false`;
enable only with compensating network isolation). Defaults:
`apps/agent-rs/src/config.rs`.

## Install

From a repository checkout on the agent host, as root:

```bash
git clone https://github.com/kursov-git/uptime-monitor-v2.git
cd uptime-monitor-v2
sudo MAIN_SERVER_URL="https://your-control-plane" \
  AGENT_TOKEN="<one-time-token>" \
  ENCRYPTION_KEY_1="<64-hex-if-needed>" \
  bash scripts/install-agent.sh
```

The installer:
- downloads the release binary for the version in the checkout and checks its sha256
  (`AGENT_VERSION=` to pick another, `AGENT_BINARY=` for a local build)
- writes `/etc/uptime-agent-rs.env` (refuses to overwrite an existing one unless `FORCE_ENV=true`)
- installs the unit, enables and starts it
- with `HARDEN_HOST=true` also sets UFW to deny incoming and allow the sshd port

The agents page of the UI shows the same command with the token filled in, and
a manual variant without a checkout (release binary + env file + unit).

## Update

```bash
cd uptime-monitor-v2 && git pull
sudo bash scripts/update-agent.sh                    # version of the checkout
sudo AGENT_VERSION=1.1.0 bash scripts/update-agent.sh
```

Rollback to the binary that was replaced:

```bash
sudo install -m 0755 /var/lib/uptime-agent-rs/previous /usr/local/bin/uptime-agent-rs
sudo systemctl restart uptime-agent-rs
```

## Uninstall

```bash
sudo bash scripts/uninstall-agent.sh
sudo KEEP_CONFIG=true bash scripts/uninstall-agent.sh   # keep /etc/uptime-agent-rs.env
```

## Runtime Checks

```bash
systemctl status uptime-agent-rs
journalctl -u uptime-agent-rs -n 100      # "Loaded N jobs" after start and on resync
uptime-agent-rs --version                 # build version + protocol version
```

On the control plane the agent should be `ONLINE` with `agentVersion` equal to
`CURRENT_AGENT_VERSION`, and its monitors should get fresh results.

## Hosts Still Running The Old Docker Agent

The TypeScript docker agent was removed from the repository on 2026-12-02.
A host that still runs it (`uptime-agent.service`, `/opt/uptime-agent`) is
switched like `ruvdsekb` was:

1. install the binary and unit (`scripts/install-agent.sh` steps, or by hand)
2. copy `MAIN_SERVER_URL`, `AGENT_TOKEN`, `ENCRYPTION_KEY_1` and the tuning
   values from `/opt/uptime-agent/.env` into `/etc/uptime-agent-rs.env`
   (`root:root 0600`); `UPTIME_AGENT_IMAGE` and `AGENT_DEPLOYMENT_MODE` are not used
3. `systemctl disable --now uptime-agent && systemctl enable --now uptime-agent-rs`
4. verify as in Runtime Checks; no `uptime-agent` container is left running

Never run both with the same `AGENT_TOKEN`: every check would run twice. The
unit declares `Conflicts=uptime-agent.service`. Rollback:
`systemctl disable --now uptime-agent-rs && systemctl enable --now uptime-agent`
(the docker files under `/opt/uptime-agent` stay untouched by the switch).

## Security And Hardening

Expected agent-host posture:
- SSH key auth only, no password SSH
- default deny inbound (UFW), outbound to the control plane only
- unique token per host
- the unit's sandbox (`DynamicUser`, `ProtectSystem=strict`, empty capability
  set, `RestrictAddressFamilies`, `MemoryMax=128M`, `TasksMax=64`) is not loosened

## Token Lifecycle

Control-plane operations: register, rotate token, revoke, delete when unassigned.

Host-side implications:
- after register or rotate, update `AGENT_TOKEN` in `/etc/uptime-agent-rs.env`
  and `systemctl restart uptime-agent-rs`
- after revoke, the current token stops working
- after delete, uninstall the agent or re-register it
