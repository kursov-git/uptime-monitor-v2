# Uptime Monitor v2

Self-hosted uptime monitoring with a split control plane, optional remote agents, a React UI, and Fastify-based APIs.

This README is the human-facing entry point.
For implementation and operator truth, read:
- `AGENTS.md`
- `docs/index.md`
- `docs/architecture/system-overview.md`
- `docs/architecture/ui-design-system.md`
- `docs/operations/production-topology.md`
- `docs/operations/runbook.md`
- `docs/product/lean-roadmap.md` for current single-operator priorities
- `docs/product/strategic-roadmap.md` for broader strategic product direction

## Project Intent

This project is intentionally also a learning vehicle.

It exists to:
- test what this AI-assisted engineering workflow can do end-to-end
- capture good development and documentation practices inside the repository
- capture good product-thinking practices, not only implementation details

That means the repository is expected to preserve:
- working code
- working operational procedures
- explicit documentation structure
- explicit product-discovery rules

## What It Does

- monitors HTTP/HTTPS endpoints
- monitors TCP ports
- monitors DNS records
- validates response status and optional body expectations
- supports synthetic request configuration with method, custom headers, and raw request bodies for body-capable HTTP methods
- warns about expiring HTTPS certificates with configurable thresholds
- supports authenticated checks including multi-step flows
- sends notifications through Telegram and Zulip
- tracks audit history and notification history
- supports remote execution through registered agents
- supports control-plane execution when `agentId` is not assigned (`BUILTIN_AGENT_ID` local agent, or legacy builtin worker during transition)
- exposes one public status page at `/status` for a curated subset of monitors
- supports lightweight service grouping for dashboard and public status readability
- uses one light `calm ops` design language across authenticated pages and the public status page

## Current State

Implemented and working:
- split backend runtime via `SERVER_ROLE`
- agent registration, token rotation, revocation, deletion, and version tracking
- agent job bootstrap, SSE updates, heartbeats, and batched result ingestion
- raw request-body support for synthetic `POST`/`PUT`/`PATCH` monitor checks across builtin worker and remote agents
- `TCP` checks using `tcp://host:port`
- `DNS` checks using `dns://hostname` plus configurable record type
- lightweight service grouping via optional monitor-level service names
- completed `Design System v1` rollout across app shell, monitor dashboard, history/detail pages, agents, admin pages, login, and public status
- agent offline and recovery notifications through the shared notification stack
- public status page with per-monitor exposure, 24h availability buckets, and a derived incident timeline
- SSL expiry monitoring with UI surfacing and warning/recovery notifications
- production JSON logging
- centralized env validation
- backup/restore scripts for SQLite compose deployments
- post-deploy smoke-check script for split-runtime rollouts
- CI across server, client, Rust agent (incl. a differential test against the TS checker), and e2e

Not yet implemented:
- Postgres production path
- full observability stack
- formal protocol versioning beyond `agentVersion`

## Repository Layout

```text
client/                 React + Vite UI
server/                 Fastify + Prisma backend
apps/agent-rs/          Remote agent (native Rust, static binary)
packages/checker/       Shared check engine
packages/shared/        Shared types/constants
deployment/agent/       systemd unit for the Rust agent
docs/index.md           Documentation entry point
docs/architecture/      Long-lived implementation and system design docs
docs/operations/        Production topology, runbooks, rollout history
docs/product/           Lean and strategic roadmaps
docs/historical/        Historical rollout templates and trackers
scripts/                Backup/restore, runtime diagnostics, agent install/update/uninstall
```

## Screenshot Review Workflow

For screenshot-based UI review during active work:
- use `/home/skris/screenshots`
- do not use or recreate `uptime-monitor-v2/screenshots`
- treat screenshot artifacts as operator workspace files, not repository content

## Local Development

### Install

```bash
npm install
```

### Server

```bash
cd server
npx prisma migrate deploy   # one baseline migration since 2026-12-02
node prisma/seed.js
npm run dev
```

### Client

```bash
cd client
npm run dev
```

Default local endpoints:
- server: `http://localhost:3000`
- client: `http://localhost:5173`

## Backend Runtime Modes

The backend supports these runtime roles:
- `all`
- `api`
- `worker`
- `retention`
- `agent-offline-monitor`
- `notifier` (delivers queued Telegram/Zulip notifications; run exactly one)

Development examples:

```bash
npm --prefix server run dev:api
npm --prefix server run dev:worker
npm --prefix server run dev:retention
npm --prefix server run dev:agent-offline-monitor
npm --prefix server run dev:notifier
```

With `api` + `worker` and no `notifier` (or `all`), notifications are queued in
`NotificationOutbox` but not sent.

Production recommendation:
- use `docker-compose.split.yml`
- do not use `SERVER_ROLE=all` for the main control plane unless you explicitly want the compatibility mode

## Main Compose Files

### `docker-compose.yml`
Legacy single-process compose.
Includes:
- one server container (builtin worker runs the checks)
- one client container

Good for:
- local demos
- simplified environments

### `docker-compose.split.yml`
Current recommended control-plane deployment.
Includes:
- `migrate` one-shot init job
- `server` (`SERVER_ROLE=api`)
- `worker` (legacy builtin worker under `profiles: ["legacy-worker"]` for pre-soak rollback only)
- `retention`
- `agent-offline-monitor`
- `notifier`
- `client`

This is the current production pattern for the control plane.

Operational note:
- `docker compose -f docker-compose.split.yml up -d --build client` is the intended UI/nginx-only rollout path and should not recreate `uptime-server-api`
- the current supported deployment path is direct-to-live after local verification
- split compose container names and published client binds are overridable through env vars only as future groundwork for an explicitly isolated staging stack
- in split-runtime SQLite deployments, Prisma migration + seed now run in a dedicated one-shot `migrate` service before the API starts
- `server`, `worker`, `retention`, `agent-offline-monitor`, and `notifier` should keep `DB_INIT_ON_START=false` so ordinary restarts do not rerun Prisma against a live SQLite file
- background roles should also wait for `server` health before startup so the API is ready before worker/retention/offline processes start their loops

## Environment Variables

This section is an operator inventory. The executable source of truth is:
- server startup/env schema: `server/src/lib/env.ts`
- server encryption key validation: `server/src/lib/crypto.ts`
- Telegram notifier overrides: `server/src/services/telegram.ts`
- split-compose init behavior: `docker-compose.split.yml`
- agent runtime schema and key validation: `apps/agent-rs/src/config.rs`

### Server

Core startup variables defined and validated in `server/src/lib/env.ts`:

| Variable | Required | Notes |
|---|---|---|
| `NODE_ENV` | no | default `development`; production tightens secret validation |
| `DATABASE_URL` | yes | currently expected to be SQLite in production compose |
| `JWT_SECRET` | yes in production | required fail-closed in prod |
| `CORS_ORIGINS` | no | comma-separated |
| `HOST` | no | default `0.0.0.0` |
| `PORT` | no | default `3000` |
| `TRUST_PROXY` | no | boolean, default `false`; split compose sets `true` for the API behind nginx |
| `ENABLE_AGENT_API` | no | default `true` |
| `AGENT_SSE_ENABLED` | no | default `true` |
| `BUILTIN_AGENT_ID` | no | optional UUID of the local control-plane agent receiving `agentId = null` monitors |
| `ENABLE_BUILTIN_WORKER` | no | default `true` |
| `ALLOW_PRIVATE_MONITOR_TARGETS` | no | boolean, default `false`; enables private/internal monitor targets intentionally |
| `LOG_LEVEL` | no | default `info`, `warn` in tests |
| `LOG_FORMAT` | no | `pretty` in dev, `json` in prod |
| `SERVER_ROLE` | no | default `all` |

Other server-side runtime variables owned by narrower code/config:

| Variable | Owner | Notes |
|---|---|---|
| `DB_INIT_ON_START` | `docker-compose.split.yml` | `auto` by default; use `false` for split background roles on SQLite |
| `TELEGRAM_API_BASE_URL` | `server/src/services/telegram.ts` | override Telegram endpoint, useful for relay/proxy when direct egress is blocked |
| `TELEGRAM_TIMEOUT_MS` | `server/src/services/telegram.ts` | request timeout for Telegram sends, default `5000` |
| `ENCRYPTION_KEY` | `server/src/lib/crypto.ts` | operationally required in production; used for secret encryption |

### Agent

Runtime variables defined and validated in `apps/agent-rs/src/config.rs` (env file `/etc/uptime-agent-rs.env` on agent hosts):

| Variable | Required | Default |
|---|---|---|
| `MAIN_SERVER_URL` | yes | none |
| `AGENT_TOKEN` | yes | none |
| `AGENT_HTTP_TIMEOUT_MS` | no | `7000` |
| `AGENT_BUFFER_MAX` | no | `200` |
| `AGENT_RESULT_MAX_BATCH` | no | `50` |
| `AGENT_MAX_CONCURRENCY` | no | `6` |
| `ALLOW_PRIVATE_MONITOR_TARGETS` | no | `false` |
| `ENCRYPTION_KEY_<version>` | optional but required for encrypted monitor auth payloads | none |
| `ENCRYPTION_KEY` | optional fallback key for custom agent runtimes | none |

Agent encryption keys must be 64-character hex strings. For `scripts/install-agent.sh` installs, use `ENCRYPTION_KEY_1` with the same 64-hex value as the control-plane `ENCRYPTION_KEY`; custom runtimes may use fallback `ENCRYPTION_KEY`.

## Agent Lifecycle

Important distinction:
- registering an agent in the UI does not deploy anything
- it only creates the control-plane record and returns a one-time token

Operator flow:
1. register agent in UI
2. receive one-time token
3. deploy token to a real host
4. restart agent runtime on that host
5. wait for heartbeat and version to appear

Supported UI actions:
- register
- rotate token
- revoke access
- delete agent

Delete rules:
- deletion is allowed only if the agent has no assigned monitors
- historical results are preserved with `agentId = null`

## Public Status Page

Public route:
- `/status`

Public payload:
- `GET /api/public/status`

Current behavior:
- one shared public page for the whole monitored estate
- no auth required
- only monitors explicitly marked public are shown
- page shows current monitor status, simple 24h uptime summary, and a 24-hour derived incident timeline
- the public timeline is currently derived from hourly check-result buckets, not from the future formal incident model

Operator flow:
1. choose a monitor in the dashboard
2. toggle public visibility
3. open `/status`
4. verify only the intended monitors are shown

Current scope:
- one public page only
- same main domain as the operator UI
- no multi-page status configuration yet
- no dedicated incident object model in the public payload yet

## SSL Expiry Monitoring

Current behavior:
- available as an option on existing HTTPS monitors
- does not introduce a separate monitor type
- records certificate expiry snapshots alongside ordinary check results
- emits warning notifications when the remaining lifetime falls below the configured threshold
- emits a recovery notification after renewal when the certificate leaves the warning threshold
- does not mark an otherwise healthy monitor `DOWN` purely because the certificate is nearing expiration

Current UI surfacing:
- monitor form toggle and threshold field
- monitor card summary
- monitor history summary with expiry, issuer, and subject

Current scope:
- HTTPS targets only
- threshold is configured in days
- warning/recovery notifications share the existing notification stack
- no deep TLS diagnostics such as chain grading, OCSP, cipher scanning, or protocol analysis

## Tests And Verification

### Local CI parity

```bash
npm run ci:local
```

`npm run ci:local` is the normal local gate before pushing code. It covers the TypeScript contract scan, shared package builds, checker/server/client tests, client lint, and server/client builds. The Rust agent has its own gate (`cargo test` in `apps/agent-rs`, CI job `agent-rs`).

Run browser e2e separately when a change touches deployed UI flows or public status behavior:

```bash
CI=1 npm run test:e2e
```

### Focused checks

Use focused commands while iterating, then `npm run ci:local` before push.

| Changed area | Focused command |
|---|---|
| typed API/runtime/test contracts | `npm run check:contracts` |
| checker package | `npm run test:checker` |
| agent (Rust) | `cd apps/agent-rs && cargo test`; vs the TS checker: `cargo test --test ts_differential -- --ignored` (needs `npm run build:shared`) |
| server code | `npm run test:server` |
| client UI/API wrappers | `npm run test:client && npm run lint:client` |
| public status or deployed UI flows | add `CI=1 npm run test:e2e` when browser coverage is required |

### Runtime diagnostics

```bash
./scripts/runtime-status.sh
COMPOSE_FILE=docker-compose.split.yml ./scripts/runtime-status.sh
```

### Backup and restore

```bash
./scripts/backup-db.sh
COMPOSE_FILE=docker-compose.split.yml DB_SERVICE=server ./scripts/backup-db.sh
./scripts/restore-db.sh /data/backups/uptime-YYYYMMDDTHHMMSSZ.db
```

## Production Notes

Read `docs/operations/production-topology.md` before touching production.

Important current facts:
- SSH is expected on port `2332`
- current control plane is deployed in split-runtime compose mode
- live production agents run the native Rust agent (`uptime-agent-rs.service`, no Docker); historical revoked agent records are operational context only
- public status page is served from the same `client` container as the main UI
- new agent hosts use `scripts/install-agent.sh` (release binary from GitHub, `docs/operations/agent-deployment-kit.md`)

## Agent Deployment

For agent hosts, read:
- `docs/operations/agent-deployment-kit.md`

That kit is now both the canonical greenfield path and the current production pattern.

## Operations

For runbook-style instructions, use:
- `docs/operations/runbook.md`

It covers:
- health checks
- split runtime operations
- backup and restore
- agent troubleshooting
- recovery workflow

Current deployment and recovery procedures live in:
- `docs/operations/production-topology.md`
- `docs/operations/runbook.md`
