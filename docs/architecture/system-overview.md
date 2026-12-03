# Architecture

This document describes the current architecture of `uptime-monitor-v2`.
It is written as an implementation-facing reference, not a marketing overview.

## System Shape

The system has two planes.

### 1. Control Plane

The control plane lives in this repository and consists of:
- Fastify API in `server/`
- React UI in `client/`
- SQLite database managed by Prisma
- background services for retention and agent offline detection

### 2. Execution Plane

The execution plane consists of remote agents built from `apps/agent-rs/`
(native Rust; the TypeScript agent was removed on 2026-12-02, the builtin
worker and the TypeScript checker on 2026-12-03, PI-34; see
`apps/agent-rs/README.md`).
Each agent pulls assigned monitor jobs from the control plane and reports results back.
The server executes no checks itself: monitors without an agent (`agentId = null`)
run in the agent named by `BUILTIN_AGENT_ID`, on the control-plane host in production.

## Main Components

### Server

Key files:
- `server/src/index.ts`
- `server/src/routes/*.ts`
- `server/src/services/*.ts`
- `server/src/lib/*.ts`

Key responsibilities:
- auth and RBAC
- monitor CRUD and stats
- SSL expiry warning evaluation and notification dispatch for HTTPS monitors
- notification settings and history
- agent registration and lifecycle management
- public monitor exposure and public status payload generation
- agent jobs, heartbeat, results, SSE stream
- routing unassigned monitors (`agentId = null`) to the `BUILTIN_AGENT_ID` agent
- retention cleanup
- agent offline reconciliation

### Client

Key files:
- `client/src/App.tsx`
- `client/src/pages/*.tsx`
- `client/src/components/*.tsx`
- `client/src/api.ts`

Key responsibilities:
- operator UI
- auth session handling
- monitor CRUD and history views
- user and notification management
- agent registration and lifecycle management
- unauthenticated public status page rendering at `/status`

Current public status runtime behavior:
- `/api/public/status` is backed by a short-lived server snapshot cache
- cached payload freshness budget is currently `5s`
- the endpoint still returns the same public contract shape, but `generatedAt` reflects snapshot build time

Current monitor-history behavior:
- the history range control supports both relative and absolute `From`/`To` editing
- chart drag-selection updates the same range state used by the picker
- long chart windows use server-assisted sampling so the browser does not try to render every raw check point

Current UI rule:
- durable visual and interaction rules now live in `docs/architecture/ui-design-system.md`
- temporary redesign sequencing should live in `docs/plans/`, not in this architecture document

### Shared Packages

#### `packages/shared`
Shared TypeScript types and constants used by:
- client
- server
- agent

## Runtime Roles

The backend supports explicit runtime separation through `SERVER_ROLE`.

Allowed values:
- `all`
- `api`
- `retention`
- `agent-offline-monitor`
- `notifier`

### `all`
Single-process compatibility mode.
Runs:
- Fastify API
- retention service
- notification delivery
- agent offline monitor if agent API enabled

### `api`
Runs only:
- Fastify API
- health endpoints
- route handlers

### `retention`
Runs only:
- retention cleanup loop

### `agent-offline-monitor`
Runs only:
- stale agent reconciliation (queues AGENT_OFFLINE notifications)

### `notifier`
Runs only:
- notification outbox delivery to Telegram/Zulip (`NotificationDeliveryService`)
- exactly one instance per database: two would send the same row twice

No role keeps alert state in memory: every role reads and writes
`MonitorAlertState` and `NotificationOutbox`, so a restart or a split
deployment does not lose or duplicate alerts (see "Notification Flow").

## Data Model

Core entities:
- `Monitor`
- `CheckResult`
- `Agent`
- `User`
- `ApiKey`
- `AuditLog`
- `NotificationSettings`
- `MonitorNotificationOverride`
- `NotificationHistory`
- `MonitorAlertState`
- `MonitorExtraAgent`
- `MonitorAgentState`
- `NotificationOutbox`

Important relationships:
- `Monitor.agentId` is nullable
  - `null` means "control plane": executed by the agent configured via `BUILTIN_AGENT_ID`; without it nobody checks these monitors
  - non-null means assigned to a remote agent
  - this is the monitor's primary executor; `MonitorExtraAgent` rows add more
    executors (see "Monitors With Several Executors")
- `CheckResult.agentId` is the executor that produced the result;
  `CheckResult.isUpOverall` is the monitor-level availability for monitors
  with several executors (null otherwise)
- `Monitor` also carries synthetic request configuration for ordinary HTTP/HTTPS checks:
  - `serviceName`
  - `type`
  - `method`
  - `headers`
  - `requestBody`
  - `expectedStatus`
  - `expectedBody`
  - `bodyAssertionType`
  - `bodyAssertionPath`
- `Monitor` also carries a protocol-specific DNS knob:
  - `dnsRecordType`
- `Monitor` also carries optional SSL expiry monitoring config:
  - `sslExpiryEnabled`
  - `sslExpiryThresholdDays`
- `CheckResult.agentId` is nullable
  - preserved historical results survive agent deletion by nulling the relation
- `CheckResult` stores the latest SSL snapshot for the individual execution when available:
  - `sslExpiresAt`
  - `sslDaysRemaining`
  - `sslIssuer`
  - `sslSubject`
- `Agent` has `status`, `lastSeen`, `revokedAt`, and `agentVersion`
- `MonitorAlertState` (one row per monitor, cascade-deleted with it) holds the
  flapping counters, DOWN-notified flag, last error, and SSL warning state; a
  monitor that never failed has no row
- `NotificationOutbox` holds one row per notification and channel until it is
  `SENT`, `FAILED`, or `SKIPPED`; completed rows are pruned after 7 days, the
  durable record is `NotificationHistory`
- string domain values (monitor type, DNS record type, HTTP method, body
  assertion type, auth method) are validated at the API boundary against the
  lists in `packages/shared` (`MONITOR_TYPES` etc.); SQLite has no enums
- `Monitor.intervalSeconds` is a `Float` column, but the API accepts only whole
  seconds 1-86400 (decision PI-33: validation instead of a table-rebuild
  migration on the production SQLite schema)

## Execution Flow

### Public Status Flow

1. Operator marks a monitor public from the authenticated dashboard.
2. Control plane persists that flag on the `Monitor` record.
3. Anonymous viewers request `GET /api/public/status`.
4. Server returns a read-only payload for public monitors only.
5. Payload includes:
   - current monitor state (monitor-level for monitors with several executors)
   - latest check snapshot
   - 24-hour uptime summary
   - 24 hourly availability buckets
   - lightweight grouping by monitor `serviceName`
6. Client renders `/status` without auth and uses those buckets for:
   - summary pills
   - the 24h availability chart
   - the derived incident timeline strip
   - lightweight service sections
   - per-monitor sparkline and incident strip

### Control-Plane Execution (`BUILTIN_AGENT_ID`)

Owner decision 2026-12-03 (PI-34): control-plane checks (`agentId = null`) moved from the Node/TS `CheckWorker` (`SERVER_ROLE=worker`, removed with `packages/checker` the same day) to the native Rust agent (`uptime-agent-rs`) running on the control-plane host.

#### Chosen Assignment Mechanism (`BUILTIN_AGENT_ID`)
- `Monitor.agentId = null` keeps meaning "run on the control plane" in the database and UI (`Control Plane` option in the monitor form).
- When `BUILTIN_AGENT_ID` is set to the local `Agent` UUID:
  - `GET /api/agent/jobs` returns both explicitly assigned monitors (`agentId = BUILTIN_AGENT_ID`) and unassigned monitors (`agentId = null`) to that agent only (other agents never receive `agentId = null` jobs).
  - `POST /api/agent/results` accepts results for `agentId = null` monitors from `BUILTIN_AGENT_ID` only and records `CheckResult.agentId = BUILTIN_AGENT_ID` and `Check source: <local-agent-name>` in monitor notifications.
  - Monitor create/update/toggle/delete endpoints route `monitor.upsert` / `monitor.delete` SSE events for `agentId = null` monitors to `BUILTIN_AGENT_ID` (and emit `monitor.delete` to the old executor + `monitor.upsert` to the new executor when switching between `null` and a remote agent).
  - `agent-offline-monitor` and `POST /api/agent/heartbeat` include `agentId = null` monitors in `Assigned monitors` counts for `BUILTIN_AGENT_ID`, and `DELETE /api/agents/:id` and `POST /api/agents/:id/revoke` refuse (409) the configured `BUILTIN_AGENT_ID`.
- **Why chosen over the alternative (migrating `agentId = null` rows to a non-null local agent ID and making agent required in the form):**
  - Zero DB migration on production SQLite and zero disruption to existing monitor records or API/UI contracts.
  - Switching the executor of all unassigned monitors is one setting (`BUILTIN_AGENT_ID`) instead of rewriting monitor rows.

#### Control-Plane Agent Hosting (`systemd` vs Compose Service)
- `uptime-agent-rs` runs on the control-plane host as a hardened `systemd` unit (`uptime-agent-rs.service` per `docs/operations/agent-deployment-kit.md`) rather than a container in `docker-compose.split.yml`.
- **Why chosen:** reuses the single static Rust binary (~3–6 MB RSS), release/rollback pipeline (`scripts/install-agent.sh`, `update-agent.sh`, `/var/lib/uptime-agent-rs/previous`), and strict `DynamicUser` sandbox; avoids compiling Rust inside Docker on the VPS; keeps agent lifecycle decoupled from `docker compose` API restarts.
- **T049 (`AGENT_ALLOWLIST`) compatibility:** the local agent connects to `MAIN_SERVER_URL=https://ping-agent.ru` through the `client` nginx edge, so enabling `AGENT_ALLOWLIST` must include the local host/bridge source IP observed by `uptime-client` nginx in addition to remote agent IPs.
- **Target guardrail & encryption parity:** the local agent's `ALLOW_PRIVATE_MONITOR_TARGETS` must match the control-plane server's `ALLOW_PRIVATE_MONITOR_TARGETS` (currently `false`), and `ENCRYPTION_KEY_1` must match `ENCRYPTION_KEY`.

Execution steps are those of the remote agent flow below; scheduling is
fixed-rate (`next_slot` in `apps/agent-rs/src/runtime.rs`) and
`responseTimeMs` leaves out retried HTTP attempts and the delays before
retries (`apps/agent-rs/README.md`).

### Monitors With Several Executors

Added 2026-12-03 (PI-35): the minimal version of Epic E in
`docs/product/strategic-roadmap.md` — no agent groups, regions or policy
choice. Reason: sites whose users sit in one region (the owner's work sites,
Russia) need a second vantage point there so that a network problem of one
hoster does not page anybody.

- executors of a monitor: the primary one (`Monitor.agentId`, or the
  `BUILTIN_AGENT_ID` agent when null) plus `MonitorExtraAgent` rows
  (`extraAgentIds` in the monitor API, "Also check from" in the form; the
  primary and duplicates are dropped, unknown or revoked agents are a 400)
- every executor gets the monitor in `GET /api/agent/jobs` and its own
  `monitor.upsert` / `monitor.delete` SSE events, runs it on its own schedule
  and posts results as for any monitor; the agent protocol is unchanged
- a monitor with one executor takes the original single-executor path
  (`FlappingService.handleCheckResult`) and stores `isUpOverall = null`
- with several executors (`FlappingService.handleMultiExecutorResult`,
  rule in `server/src/services/multiExecutor.ts`):
  - each executor keeps its failure streak in `MonitorAgentState`
  - an executor votes while its agent is `ONLINE`, not revoked, and its last
    result for the monitor is newer than `max(3 × intervalSeconds, 120 s)`;
    one that has not reported yet does not vote; the reporter always votes
  - `MONITOR_DOWN` is sent once every voting executor is failing past the
    flapping threshold (count or duration, per executor); a failure from one
    location only never alerts
  - `MONITOR_RECOVERED` is sent as soon as one voting executor sees the
    target up
  - SSL expiry warnings come from any up result, as before
  - each result gets `isUpOverall`: false only when every voting executor's
    latest result failed
- availability (stats `overallUptimePercent`, public status buckets,
  drilldown, card and public status) counts `COALESCE(isUpOverall, isUp)`;
  monitor history still lists every executor's raw result, labelled with the
  executor
- the monitor-level `MonitorAlertState` stays the source of
  `flappingState`; adding executors to a monitor that is already DOWN does
  not send a second DOWN
- an agent that is an extra executor counts in `_count.monitors`, in
  `AGENT_OFFLINE` / `AGENT_ONLINE` messages, and cannot be deleted while
  listed

### Remote Agent Flow

1. Operator registers an agent in the UI.
2. Control plane creates an `Agent` record and returns a one-time token.
3. Operator deploys that token to a real host manually.
4. Agent starts and calls `GET /api/agent/jobs`.
5. Agent opens `GET /api/agent/stream` for live updates.
6. Agent executes assigned checks with its Rust checker (`apps/agent-rs/src/checker/`), including protocol-specific handling for `HTTP`, `TCP`, and `DNS`.
7. For HTTP body-capable methods, the agent passes through raw `requestBody` exactly as configured.
8. For HTTPS monitors with SSL expiry enabled, the agent includes certificate expiry metadata in the result payload.
9. Agent batches results to `POST /api/agent/results`.
10. Agent sends liveness to `POST /api/agent/heartbeat`.
11. Server updates `lastSeen`, `status`, and `agentVersion`.
12. Offline monitor service marks stale agents `OFFLINE`.

`POST /api/agent/results` stores results, updates alert state, and queues
notifications; it never waits for Telegram or Zulip.

### Notification Flow

Code: `server/src/services/notifications.ts` (the one notification service),
`server/src/services/flapping.ts` (monitor alert state machine).

1. A producer changes state and queues the notification in the same DB
   transaction:
   - monitor results (`POST /api/agent/results`) ->
     `MonitorAlertState` -> `MONITOR_DOWN`, `MONITOR_RECOVERED`,
     `SSL_EXPIRING`, `SSL_RECOVERED`
   - `POST /api/agent/heartbeat` from an `OFFLINE` agent -> `AGENT_ONLINE`
   - `agent-offline-monitor` marking an agent `OFFLINE` -> `AGENT_OFFLINE`
2. `enqueueNotification` writes one `NotificationOutbox` row per enabled
   channel. Monitor events use per-monitor overrides; agent events use the
   global settings. Empty Zulip stream/topic fall back to
   `alerts`/`uptime-monitor` for both.
   The message is rendered at this point; channel secrets are not copied.
3. The `notifier` role polls every 2 s. Per channel it sends rows strictly in
   creation order; a row waiting for a retry holds back the rows behind it, so
   a recovery never overtakes its DOWN.
4. Delivery reads the channel config at send time (secrets decrypted only
   then) and makes one attempt. Failure -> retry after 15 s, 30 s, 60 s ... (max
   10 min), at most 6 attempts; rows older than 24 h are dropped as `FAILED`.
   A channel disabled after queueing -> `SKIPPED`, no history row.
5. A final outcome (`SENT` or `FAILED`) writes one `NotificationHistory` row.
6. Delivery is at-least-once: a crash between the send and the status update
   resends that row after restart.

The settings test endpoints (`POST /api/notifications/test/*`) send inline
through the same service, because the operator waits for the result.

### SSL Expiry Monitoring Flow

1. Operator enables SSL expiry monitoring on an HTTPS monitor and chooses a threshold in days.
2. The agent (local or remote) performs the ordinary HTTP/HTTPS check.
3. If the target uses HTTPS, the checker reads the peer certificate metadata from the TLS socket.
4. Result ingestion persists expiry date, remaining lifetime, issuer, and subject on the related `CheckResult`.
5. Notification logic compares `sslDaysRemaining` to `Monitor.sslExpiryThresholdDays`.
6. When the threshold is crossed, the monitor stays `UP` if the endpoint still passes, but an SSL warning notification is emitted.
7. After certificate renewal, the warning clears and a recovery notification is emitted.

### Synthetic Request Body Flow

1. Operator configures an HTTP/HTTPS monitor with a body-capable method such as `POST`, `PUT`, or `PATCH`.
2. Operator optionally sets:
   - custom headers
   - raw request body
   - body assertion mode and value
3. Validation treats the request body as a plain string and only performs JSON validation when headers explicitly declare `Content-Type: application/json`.
4. The agent sends the request body exactly as configured; the checker does not JSON-stringify it a second time.
5. `GET` and `HEAD` monitors do not carry request bodies and clear that field on save.
6. Result evaluation continues to use the ordinary expected-status and body-assertion pipeline.

### Monitor History Flow

1. Operator opens a monitor detail page and the client reads the current time range state.
2. Client requests paginated result history from `GET /api/monitors/:id/stats`.
3. The same endpoint can also serve the chart window with an optional `sampleTo` hint for long ranges.
4. Server preserves full totals for uptime and pagination, but may return a sampled result set for chart rendering.
5. Client renders:
   - a zoomable response-time chart
   - paginated check-result ledger rows
   - a separate recent-notifications ledger
6. Relative time ranges stay relative in the UI after apply; chart zoom produces an absolute range and can be reset back to the default window.

## Agent Protocol Details

### Jobs bootstrap
Endpoint:
- `GET /api/agent/jobs`

Returns:
- assigned monitors only
- heartbeat interval
- monitor configuration including auth fields and key version

### Results ingestion
Endpoint:
- `POST /api/agent/results`

Behavior:
- validates payload with zod
- enforces rate limiting
- enforces body size limit
- accepts up to 500 results per request
- filters out monitors not assigned to the agent
- deduplicates by `idempotencyKey`
- stores via batched `createMany` with duplicate-safe fallback logic
- accepts optional SSL snapshot metadata for HTTPS checks
- runs alert processing per stored result; a failure there is logged and the
  request still succeeds (the results are stored; the next result of that
  monitor recomputes from `MonitorAlertState`)

### Heartbeat
Endpoint:
- `POST /api/agent/heartbeat`

Behavior:
- updates `lastSeen` and `lastSeenIp` (the connecting address; no
  geolocation is derived from it since 2026-12-03 — `geoip-lite` placed every
  rented VPS range in the wrong country)
- sets `status=ONLINE`
- persists `agentVersion` when provided
- returns `heartbeatIntervalSec`
- queues `AGENT_ONLINE` only for an agent that was `OFFLINE` and had connected
  before (`lastSeenIp` set); a newly registered agent is created `OFFLINE`
  and its first heartbeat sends nothing

### SSE stream
Endpoint:
- `GET /api/agent/stream`

Behavior:
- authenticated per agent token
- supports `Last-Event-ID`
- can request `RESYNC_JOBS`
- used for near-real-time job updates
- edge proxying is intentionally SSE-specific:
  - `proxy_buffering off`
  - `proxy_cache off`
  - longer read/send timeouts
  - `X-Accel-Buffering: no`
- route handlers emit `Cache-Control: no-cache, no-transform` and
  `X-Accel-Buffering: no`
- agent reconnect uses bounded backoff with jitter instead of a fixed tight
  reconnect loop

### Compatibility rule
- formal protocol negotiation is not currently implemented beyond `agentVersion`
- agent protocol changes are additive-only by default
- when agent payload semantics change, route validation, shared types, and
  contract tests must move together
- breaking protocol changes require an explicit compatibility note and rollout
  plan

## Security Model

### User auth
- JWT auth for browser/admin sessions
- browser sessions are carried by `HttpOnly` auth cookies; bearer session tokens remain valid for non-browser tooling
- API keys for read-only access
- admin-only writes for sensitive endpoints
- public status route is intentionally anonymous but must remain read-only and non-sensitive

### Agent auth
- one-time registration token shown only at create/rotate time
- database stores only `tokenHash`
- revoked tokens receive `403`

### HTTPS certificate semantics
- SSL expiry monitoring is advisory and notification-oriented, not a separate availability state machine
- an expiring certificate can produce a warning while the monitor itself remains `UP`
- this keeps certificate hygiene distinct from transport or application outages

### Secret handling
- notification secrets use AES-256-GCM via `server/src/lib/crypto.ts`
- production requires valid encryption configuration
- monitor auth payloads are transmitted to agents in encrypted form when applicable
- `/api/monitors` never returns `authPayload`, only `hasAuthPayload`; an
  update that omits `authPayload` (or echoes a stored ciphertext) keeps the
  saved credentials
- monitor `headers` (may carry tokens) are returned as-is only to an admin
  browser session; viewers and API keys get the header names with values
  masked as `****`
- browser SSE carries no monitor rows; since the builtin worker was removed
  (2026-12-03) nothing emits `monitor_update`, and the UI polls the monitor list

### JWT boundary
- browser SSE uses the same session boundary as the rest of the web UI: auth cookie or bearer session token
- API keys are valid for ordinary read-only REST APIs but are intentionally rejected for browser SSE endpoints
- `/api/public/status` is intentionally sessionless and must not depend on browser auth

## Logging

Server logging uses Pino.

Current policy:
- development defaults to `pretty`
- production defaults to `json`
- server code should not introduce new `console.*`

Agent logging is still stdout/stderr oriented and systemd/docker captures it.

## Health and Diagnostics

### `/health`
Basic liveness endpoint.
It exists for internal process checks and should be edge-restricted in internet-facing deployments.

### `/health/runtime`
Returns:
- active server role
- runtime feature flags
- status of retention, agent-offline-monitor, and notifier services inside the current process
- `localAgent`: configured status of `BUILTIN_AGENT_ID` from the DB (`configured`, `agentId`, `name`, `status`, `agentVersion`, `lastSeen`, `revokedAt`)
- aggregated split-runtime role presence/freshness under `cluster`
- lightweight runtime telemetry for:
  - browser SSE connections
  - agent SSE connections
  - recent retention cleanup activity
  - recent agent-offline monitor activity
  - notification delivery: last sent/failed counts and the pending outbox size

Retention telemetry now also includes:
- batch count for the latest cleanup run
- bounded SQLite lock retry count for the latest cleanup run

SSE telemetry now also includes:
- latest accept/reject/disconnect timestamps
- agent replay request counts
- agent replayed event counts
- agent stale replay counts

In split runtime mode, the API process reports background roles as not running in that process. That is expected.
External role health should be checked with compose or systemd status.
Like `/health`, this endpoint is operationally useful but not intended to stay publicly reachable from the open internet.

## Deployment Modes

### Legacy single-process compose
- file: `docker-compose.yml`
- one `SERVER_ROLE=all` process; it runs no checks, so monitors need an agent (set `BUILTIN_AGENT_ID` to it for unassigned ones)
- useful for local/demo setups
- not the current recommended production topology

### Current recommended control-plane deployment
- file: `docker-compose.split.yml`
- split services for API, retention, agent-offline-monitor, notifier, and client; checks run in agents
- this is the current production pattern for the control plane
- `client` rollouts are intentionally decoupled from the API container; `docker compose -f docker-compose.split.yml up -d --build client` should not recreate `server`

### Remote agent deployment
One pattern: the native Rust agent as a hardened systemd service.
- binary `/usr/local/bin/uptime-agent-rs` from the GitHub release `agent-rs-v<version>`
  (`.github/workflows/agent-rs-release.yml`, static x86_64) or a local build
- env file `/etc/uptime-agent-rs.env` (`root:root 0600`), unit `deployment/agent/uptime-agent-rs.service` (`DynamicUser`)
- scripts `scripts/install-agent.sh`, `scripts/update-agent.sh`, `scripts/uninstall-agent.sh`
- details: `docs/operations/agent-deployment-kit.md`

## Known Architectural Constraints

- SQLite remains the production DB
- each server process applies SQLite session pragmas on startup:
  - `journal_mode=WAL`
  - `synchronous=NORMAL`
  - `busy_timeout=5000`
  - `foreign_keys=ON`
- retention cleanup is intentionally throttled into smaller delete batches with
  bounded retry on `SQLITE_BUSY`
- no Postgres migration path implemented yet
- no full metrics stack yet
- no persistent on-disk queue for agent results
- registry-image mode still depends on an actually reachable image registry

## Main Architectural Invariants

Do not violate these without explicit migration work.

- a monitor has one primary executor; extra executors only add vantage points, and a monitor is DOWN only when every live executor fails
- `agentId = null` means control-plane execution by the `BUILTIN_AGENT_ID` agent
- agent deletion must not destroy historical results
- split runtime must remain supported
- production env validation must fail early on bad config
- remote agents must remain lightweight in resource usage
