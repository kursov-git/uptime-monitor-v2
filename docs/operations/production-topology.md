# Production Topology

This document records the current operational topology and the intended operator workflow.
It is the canonical production reference for future AI agents.

## Important Access Rule

SSH is expected on port `2332`.
Do not assume port `22` is available.

## Claude Code Ops Access

Claude Code on the Pi has a separate deploy identity for this project.

Pi-side SSH material:
- private key: `/home/skris/.ssh/claude_uptime_ops_ed25519`
- public key: `/home/skris/.ssh/claude_uptime_ops_ed25519.pub`
- SSH config: `/home/skris/.ssh/config`

Pi-side aliases:
- `uptime-main` -> `claudeops@144.31.61.49:2332`
- `ruvdsekb` -> `skris@170.168.1.74:2332` (admin key, passwordless sudo; the old `uptime-agent-ruvdsekb` claudeops alias is gone)
- `retzor-nl` is reached from pi2, see its section below

VPS-side access state:
- user: `claudeops`
- sudo policy: `/etc/sudoers.d/90-claudeops`
- sudo level: `NOPASSWD:ALL`
- SSH allow rule: `/etc/ssh/sshd_config.d/98-claudeops-allowusers.conf`
- public key location: `/home/claudeops/.ssh/authorized_keys`

This is intentionally broad because these uptime VPS nodes are service nodes
without critical local data and can be reprovisioned. Human break-glass access
still uses the existing admin identities and must not be replaced by the
Claude deploy key.

## Host Roles

### Control Plane

Operator alias:
- `onedashmsk`

SSH:
- `ssh uptime-main` (from Pi workspace, port `2332`, user `claudeops`)

Role:
- primary control plane

Current deployment mode:
- `docker-compose.split.yml`

Compose project location:
- `/root/uptime-monitor/`
- compose file: `/root/uptime-monitor/docker-compose.split.yml`
- Docker commands require `sudo` for the `claudeops` user
- `claudeops` home directory is intentionally clean; the compose project lives under `/root/`

Services expected there:
- `uptime-server-api` (`BUILTIN_AGENT_ID` = UUID of the agent record `uptime-main`, `99079aa7-184e-4c33-9e22-359cca281e2f`, since 2026-12-03 11:19 UTC)
- `uptime-server-retention`
- `uptime-server-agent-offline` (with `BUILTIN_AGENT_ID` matching `server`)
- `uptime-server-notifier` (since 2026-12-02, PI-33: sends queued Telegram/Zulip notifications)
- `api.telegram.org` is pinned to `149.154.167.220` in `server` and `notifier` (`extra_hosts`; the DNS address is blocked from this host, runbook "Telegram egress")
- `uptime-client`
- `certbot`

Host-level local agent on `uptime-main` (PI-34, chosen over a compose service per `docs/operations/agent-deployment-kit.md`):
- `uptime-agent-rs.service` (`systemd`, `DynamicUser`, `/usr/local/bin/uptime-agent-rs` 1.1.0, `/etc/uptime-agent-rs.env` `0600 root:root`), live since 2026-12-03; agent record `uptime-main`
- `MAIN_SERVER_URL=https://ping-agent.ru`, `ALLOW_PRIVATE_MONITOR_TARGETS=false` (matching server), `ENCRYPTION_KEY_1` matching control-plane `ENCRYPTION_KEY`
- T049 (`AGENT_ALLOWLIST`): when enabled on `client` nginx, include the source IP seen from `uptime-main` to `https://ping-agent.ru` (observed 2026-12-03 in `uptime-client` logs: `144.31.61.49`, the host's public address) alongside remote agent IPs

Docker volumes (production):
- `uptime-monitor_db-data` — SQLite database
- `uptime-monitor_certbot-etc` — Let's Encrypt certificates
- `uptime-monitor_certbot-var` — certbot working state
- `uptime-monitor_webroot` — ACME challenge webroot

Public responsibilities:
- browser UI
- `/status`
- `/api/public/status`
- `/api/*`
- `/api/agent/*`
- split background runtime
- SQLite database storage in docker volume

Operationally restricted surfaces:
- `/health`
- `/health/runtime`

Current runtime telemetry (`/health/runtime`):
- returns per-service health with a top-level `cluster` section aggregating all split-runtime containers
- each service writes its runtime state every 5 s to `/data/runtime-status/<role>.json` on the shared volume; the API container reads the latest file of each role (stale after 20 s)
- `cluster.api` / `cluster.retention` / `cluster.agentOfflineMonitor` / `cluster.notifier` — each reports `present`, `fresh`, `hostname`, `pid`, `startedAt`, `updatedAt`, and role-specific status
- `localAgent` — reports DB-backed state of the configured `BUILTIN_AGENT_ID` local agent (`configured`, `agentId`, `name`, `status`, `agentVersion`, `lastSeen`, `revokedAt`)
- `cluster.retention.status` includes `lastDeletedCheckResults`, `lastRetentionDays`, `lastBusyRetryCount`
- `cluster.agentOfflineMonitor.status` includes `lastMarkedOfflineCount`
- `cluster.notifier.status` includes `pendingCount`, `lastSentCount`, `lastFailedCount`, `lastError`
- `streams.browserSse` and `streams.agentSse` report connection counts and event log stats
- `caches.publicStatus` reports cache hit/miss/stale-serve counts with a 5-second TTL

Observed production configuration (2026-05-14):
- `SERVER_ROLE=api`, `DB_INIT_ON_START=false`
- `TRUST_PROXY=true`, `LOG_FORMAT=json`, `LOG_LEVEL=info`
- `ENABLE_AGENT_API=true`, `AGENT_SSE_ENABLED=true`
- `CORS_ORIGINS=https://ping-agent.ru,https://www.ping-agent.ru`
- `ALLOW_PRIVATE_MONITOR_TARGETS=false`
- `BUILTIN_AGENT_ID=99079aa7-184e-4c33-9e22-359cca281e2f` (agent `uptime-main`, since 2026-12-03)
- `DATABASE_URL=file:/data/uptime.db`
- retention configured to 5 days (not the schema default of 30)
- 3 control-plane monitors (`agentId = null`, primary executor agent `uptime-main`): `auth.alutech24.com`, `auth.alutech24.by`, `alutech-group.com`
- `alutech-group.com` also has the extra executor `ruvdsekb` (since 2026-12-03, PI-35): DOWN only when it fails from both Moscow and Yekaterinburg

Edge hardening capabilities now available in the `client` nginx container:
- `ADMIN_ALLOWLIST` for browser UI and non-agent `/api/*`
- `AGENT_ALLOWLIST` for `/api/agent/*`
- `RUNTIME_HEALTH_ALLOWLIST` for `/health` and `/health/runtime`

Current production setting:
- allowlists are implemented in code but not enabled by default until operator source IP policy is finalized
- preferred future admin hardening path is Tailscale for operator-only access, with `ADMIN_ALLOWLIST` kept as the low-friction fallback
- `/api/agent/*` currently remains public-by-necessity for the two public VPS agents; `AGENT_ALLOWLIST` is the next practical tightening step
- `/health` and `/health/runtime` are denied externally by default unless `RUNTIME_HEALTH_ALLOWLIST` is explicitly populated

nginx version and host kernel guard:
- the `client` image pins its nginx base (`FROM nginx:1.31.9-alpine` in `client/Dockerfile`); a floating `nginx:alpine` stayed at the version of the last build. Bump the tag on nginx security releases and rebuild only `client`
- the control-plane host refuses to load the SCTP module (`/etc/modprobe.d/nginx2root-disable-sctp.conf`, `install sctp /bin/false`): the published nginx2root root chain needs it, and nothing here uses SCTP

Current public domain:
- `ping-agent.ru`
- `www.ping-agent.ru`

Current public status behavior:
- one shared public page lives on the same `client` container and domain as the operator UI
- only selected monitors are exposed
- page currently shows a 24h uptime summary plus a derived incident timeline from check-result buckets
- current public link is `https://ping-agent.ru/status`

Current HTTPS monitor capabilities:
- HTTPS monitors can optionally record certificate expiry snapshots
- warning/recovery notifications for expiring certificates are active in the shared notification stack
- current UI surfaces SSL summary in the authenticated dashboard only, not on the public status page

Current synthetic HTTP monitor capabilities:
- ordinary monitors can send raw request bodies for body-capable methods
- request bodies are sent by the agent (local or remote)
- JSON payload validation is enforced at save time when monitor headers declare `Content-Type: application/json`

### Retired Agent Host: `cloudruvm1`

Decommissioned 2026-11-19: the VM (`82.202.137.51`) was deleted by cloud.ru
for non-payment in 2026-10; it had been offline since 2026-07-08. The agent is
revoked in the control plane (`AGENT_REVOKED`, record kept as history) and is
not to be reconnected. Its only assigned monitor, `stat.alutech24.com`, is
inactive. The Pi SSH alias was removed.

### Agent Host: `ruvdsekb`

Billing: paid monthly by the owner; on 2026-12-03 an unpaid month suspended
the host (agent OFFLINE 07:54-13:53 UTC, `alutech-group.com` unchecked), and
the owner renewed it for one month to keep a second Russian vantage point.

Operator alias:
- `ruvdsekb`

Role:
- remote agent host

Current production state:
- migrated from the former datacenter snapshot to `170.168.1.74`
- host OS hostname is `ruvdsekb`
- control-plane agent record was renamed to `ruvdsekb`
- returned to live agent service on `2026-07-03`
- fresh agent token was provisioned after the old revoked token was discarded
- control-plane record is `ONLINE` with `agentVersion=1.1.0`
- switched from the docker agent to the native Rust agent on 2026-12-02 (backlog PI-32, no soak by owner decision)

Access:
- from the Pi: `ssh ruvdsekb` (`skris@170.168.1.74:2332`, passwordless sudo)

Current deployment mode:
- native Rust agent + systemd (no Docker in the agent path)

Current runtime characteristics:
- service: `uptime-agent-rs.service` (from `deployment/agent/uptime-agent-rs.service`, `DynamicUser`)
- binary: `/usr/local/bin/uptime-agent-rs` 1.1.0, release `agent-rs-v1.1.0` (`main@27c445d`), sha256 `c192d753…324cec6f`; previous (`main@7d2785b`) in `/var/lib/uptime-agent-rs/previous`
- env file: `/etc/uptime-agent-rs.env` (`root:root 0600`), keys copied from `/opt/uptime-agent/.env` (`MAIN_SERVER_URL`, `AGENT_TOKEN`, `ENCRYPTION_KEY_1`, tuning)
- expected `MAIN_SERVER_URL=https://ping-agent.ru`
- SSH port: `2332`

Rollback:
- previous Rust binary: `install -m 0755 /var/lib/uptime-agent-rs/previous /usr/local/bin/uptime-agent-rs && systemctl restart uptime-agent-rs`
- back to the docker agent (left in place, disabled): `systemctl disable --now uptime-agent-rs && systemctl enable --now uptime-agent`
- `/opt/uptime-agent` (`.env`, `docker-compose.yml`, `src`) and `/home/skris/uptime-agent` are untouched

For evidence and incident follow-up, read:
- `docs/operations/changelog-operations.md`
- `docs/operations/incident-audit-2026-06-11-ruvdsekb-afc.md`

### Canary Agent Host: `retzor-nl`

Role:
- remote agent host with the native Rust agent (`apps/agent-rs`), first host
  on it (canary since 2026-12-01; soak cancelled by the owner 2026-12-02)

Access:
- not reachable with the Pi `claudeops` identity; from pi2 the alias
  `retzor-nl` -> `wawadmin@103.112.70.106:23322` (passwordless sudo)
- Ubuntu 26.04, x86_64, 956 MB RAM, no Docker

Current runtime characteristics:
- service: `uptime-agent-rs.service` (from `deployment/agent/uptime-agent-rs.service`, `DynamicUser`)
- binary: `/usr/local/bin/uptime-agent-rs` 1.1.0, release `agent-rs-v1.1.0` (`main@27c445d`), sha256 `c192d753…324cec6f`; previous (`main@7d2785b`) in `/var/lib/uptime-agent-rs/previous`
- older binaries in `/var/tmp/uptime-agent-rs-rollback/` (`/var/tmp` is cleaned after 30 days): `uptime-agent-rs-92bf3a7-e5f20e99`, `uptime-agent-rs-1.0.0-cd84ee9a` (`main@5836432`)
- env file: `/etc/uptime-agent-rs.env` (`root:root 0600`): `MAIN_SERVER_URL=https://ping-agent.ru`, own token, no `ENCRYPTION_KEY_1`
- `ALLOW_PRIVATE_MONITOR_TARGETS` left at default `false`
- no `uptime-agent.service` on this host
- monitors: a small set reassigned to it by the owner (1 job at start)

Rollback:
- previous binary: `install -m 0755 /var/lib/uptime-agent-rs/previous /usr/local/bin/uptime-agent-rs && systemctl restart uptime-agent-rs`
- whole canary: `systemctl disable --now uptime-agent-rs`, remove the binary, env file and
  unit; reassign its monitors back and revoke the agent in the control plane

## Current Expected Agent Inventory

Expected live agents in the control plane:
- `uptime-main` (control-plane local agent via `systemd`, `BUILTIN_AGENT_ID`) — Москва, Россия / rdp-onedash
- `ruvdsekb` — Екатеринбург, Россия / RUVDS
- `retzor-nl` (since 2026-12-01) — Нидерланды / Retzor

Location and provider are declared by the operator on the agent record
(agents page); there is no IP geolocation since 2026-12-03.

Retired (revoked, not to be reconnected):
- `cloudruvm1` (2026-11-19)

Live agents should normally report:
- `status=ONLINE`
- `agentVersion` equal to `CURRENT_AGENT_VERSION` in `packages/shared` (the UI flags anything else as outdated)

If a third unknown or stale agent appears:
- verify whether it has assigned monitors
- if it has no assigned monitors and is stale, deletion is allowed
- if it still has monitors, reassign first

## Agent Deployment Standard

All live agents run the native Rust agent (since 2026-12-02):
- `uptime-agent-rs.service` from `deployment/agent/uptime-agent-rs.service`
- binary from the GitHub release `agent-rs-v<version>`
- `scripts/install-agent.sh`, `scripts/update-agent.sh`, `scripts/uninstall-agent.sh`
- details: `docs/operations/agent-deployment-kit.md`

## Control-Plane Deployment Workflow

Current preferred workflow:
1. update code locally
   - use `/home/skris/code/uptime-monitor-v2` as the only workspace checkout on the operator host
2. run local verification
3. back up control-plane SQLite DB
4. sync code to control-plane host
5. run `docker compose -f docker-compose.split.yml up -d --build`
6. verify `/health/runtime`
7. verify compose service state
8. verify agent heartbeat/results continue

Operator-host note:
- do not keep a second local control-plane runtime checkout under `/root/uptime-monitor`
- that path was retired after an accidental local `80/443` exposure incident on the workspace host

Live-host note:
- the current deployment flow is direct-to-live after local verification
- there is no supported staging promotion step on the control-plane host today
- do not keep an extra checkout such as `/home/ubuntu/uptime-monitor-staging` on `onedashmsk`; it is not a true isolated staging stack and must not be treated as one

## Agent Update Workflow On Current Hosts

For `ruvdsekb` and `retzor-nl`, after the release `agent-rs-v<version>` exists
and the control-plane `client` knows the new `CURRENT_AGENT_VERSION`:
1. put the release commit's `scripts/agent-rs-release.sh`, `scripts/update-agent.sh`,
   `deployment/agent/uptime-agent-rs.service` and `apps/agent-rs/Cargo.toml` on the
   host (a `git clone --depth 1` or a copy of those paths in the same layout)
2. `sudo bash scripts/update-agent.sh` from that tree (downloads and checks the
   release binary, keeps the old one as `/var/lib/uptime-agent-rs/previous`)
3. verify: `systemctl status uptime-agent-rs`, `journalctl -u uptime-agent-rs -n 50`
   (`Loaded N jobs`), one `uptime-agent-rs` process
4. verify control-plane heartbeat, results, and `agentVersion`

Rollback: `install -m 0755 /var/lib/uptime-agent-rs/previous /usr/local/bin/uptime-agent-rs && systemctl restart uptime-agent-rs`.
## Backups

### Control plane
Use the repository scripts:
- `./scripts/backup-db.sh`
- `./scripts/restore-db.sh`

For split runtime:
- `COMPOSE_FILE=docker-compose.split.yml DB_SERVICE=server`

### Agent hosts
Nothing stateful: `update-agent.sh` keeps the replaced binary as
`/var/lib/uptime-agent-rs/previous`; the token lives in `/etc/uptime-agent-rs.env`
(and in the control plane, where it can be rotated).

## Diagnostics Checklist

### Control plane (claudeops user)

Quick status:
- `ssh uptime-main 'sudo docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Image}}"'`

Runtime health with cluster telemetry:
- `ssh uptime-main 'sudo docker exec uptime-server-api node -e "fetch(\"http://127.0.0.1:3000/health/runtime\").then(r=>r.json()).then(d=>console.log(JSON.stringify(d,null,2)))"'`

Compose service state (requires root):
- `ssh uptime-main 'sudo docker ps --format "table {{.Names}}\t{{.Status}}"'`

Disk usage:
- `ssh uptime-main 'sudo docker exec uptime-server-api df -h /data'`

Container logs:
- `ssh uptime-main 'sudo journalctl -u uptime-agent-rs -n 50 --no-pager'` (local agent)
- `ssh uptime-main 'sudo docker logs --tail=50 uptime-server-api'`

Check recent agent activity:
- look for connected trusted agents in `agentSse.currentClients`
- compare runtime state with the expected inventory above before assuming an agent outage
- control-plane checks: `localAgent` in `/health/runtime` and `journalctl -u uptime-agent-rs`

### Control plane (legacy/root user, for reference)

- `docker compose -f docker-compose.split.yml ps`
- `./scripts/runtime-status.sh`
- internal `/health`
- internal `/health/runtime`
- recent HTTPS-monitor history when validating SSL expiry warnings or recoveries
- recent `server` logs for `/api/agent/*`
- recent `server` logs for `SECURITY_LOGIN_*` markers when investigating login abuse

### Agent hosts
- `systemctl status uptime-agent`
- `journalctl -u uptime-agent -n 100 --no-pager`
- `docker compose -f /opt/uptime-agent/docker-compose.yml --env-file /opt/uptime-agent/.env ps`
- `docker logs --tail=100 uptime-agent`
- confirm no repeated SSE timeout or `502` spam after the control plane is healthy

## Operational Invariants

- keep SSH on `2332`
- keep the control plane in split runtime unless explicitly rolling back
- use `docker compose -f docker-compose.split.yml up -d --build client` for UI/nginx-only rollouts; it should not recreate `uptime-server-api`
- do not delete agents with assigned monitors
- keep DB backups before control-plane rollouts
- keep `/opt/uptime-agent` and source-checkout backups before agent rollouts
