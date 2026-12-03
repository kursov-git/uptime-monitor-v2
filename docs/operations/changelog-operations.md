# Operations Changelog

This file records meaningful operational changes in running environments.
It is intended for future operators and AI agents that need a compact history of what changed in production and on the managed hosts.
It is chronological history, not the current topology source; use `docs/operations/production-topology.md` for current host roles and trusted agent inventory.

## 2026-12-03

### Agents: declared location and provider, IP geolocation removed (`main@17618dd`)

Host:
- `uptime-main`

Why:
- `geoip-lite` put all three agents in the wrong country (Moscow and
  Yekaterinburg as US, the Netherlands as CN: rented VPS ranges resolve to
  the original allocation); owner decision: the operator declares location
  and provider

Changes (owner go-ahead):
- DB backup `/data/backups/uptime-20261203T144451Z.db`; source backup
  `/root/backups/uptime-monitor-src-20261203-pre-agentloc.tgz`; images tagged
  `uptime-monitor-{server,migrate,retention,agent-offline-monitor,notifier,client}:pre-20261203-agentloc`
- rsync of the 17 changed non-doc files (host matched `cf5598b`),
  `server/src/services/geoip.ts` removed on the host; built six images
- migration `20261203143338_agent_declared_location` (plain `ALTER TABLE`:
  add `location`, `provider`, drop `lastSeenCountry`, `lastSeenCity`) first
  on a copy of the backup: applied, status up to date, references to agents
  unchanged (results, extra executors, agent states, monitors),
  `foreign_key_check` empty, `integrity_check` ok; copy removed
- 14:49:20-14:50:08 safe order, API listening 14:49:38, client recreated
- declared by script (audit `AGENT_UPDATED`, no user): `uptime-main` Москва,
  Россия / rdp-onedash; `ruvdsekb` Екатеринбург, Россия / RUVDS; `retzor-nl`
  Нидерланды / Retzor

Verified 14:51 UTC:
- all three agents ONLINE and reporting (`retzor-nl`, 60 s monitors, resumed
  at 14:51:11), smoke check 200/200, no error-level logs, new client bundle
  served

Rollback:
- retag `uptime-monitor-*:pre-20261203-agentloc` as `:latest`, extract the
  source tarball, safe order without `--build`; the old code would need
  `lastSeenCountry`/`lastSeenCity` back: restore the DB backup or add the two
  nullable columns by hand before starting it

### Monitor History chart: one line per executor (`main@9d2b6ca`, client only)

Host:
- `uptime-main`

Changes (owner go-ahead):
- the chart of a monitor with several executors drew one line zigzagging
  between their results; now one line per executor, an orange ring for a
  failure from that location only, a red dot when the monitor was DOWN
- previous image tagged `uptime-monitor-client:pre-20261203-pi35chart`;
  rsync of the four client files (host matched `e965971`);
  `up -d --build client` 14:12-14:15 UTC, server untouched
- verified: new bundle served, smoke check 200/200

Rollback:
- retag `uptime-monitor-client:pre-20261203-pi35chart` as `:latest`,
  `docker compose -f docker-compose.split.yml up -d --no-deps client`

### Monitors with several executors (`main@da2250f`, PI-35); `alutech-group.com` from Moscow and Yekaterinburg

Host:
- `uptime-main`

Why:
- owner decision: check work sites from two Russian points and alert only
  when both fail (`docs/architecture/system-overview.md`, "Monitors With
  Several Executors")

Changes (owner go-ahead, executed by Claude from PI):
- DB backup `/data/backups/uptime-20261203T134738Z.db`; source backup
  `/root/backups/uptime-monitor-src-20261203-pre-pi35.tgz`; images tagged
  `uptime-monitor-{server,migrate,retention,agent-offline-monitor,notifier,client}:pre-20261203-pi35`
- rsync of the 27 non-doc files of `da2250f` (host matched `9b03292`,
  checksum dry run); built server, migrate, retention, agent-offline-monitor,
  notifier, client
- migration `20261203125858_multi_executor_monitors` (one column, two tables)
  first applied to a copy of the backup in a throwaway `migrate` container:
  applied, `migrate status` up to date, 6 monitors / 91 430 results intact,
  `PRAGMA integrity_check` ok; copy removed
- 13:52:06-13:52:52 safe order; migration applied on the live DB, API
  listening 13:52:23; `client` recreated 13:52:52 (nginx), agents lost the
  connection twice for a few seconds and delivered their queued results
- `ruvdsekb` came back 13:53 after the owner paid the month (host booted,
  agent ONLINE, `alutech-group.com` up)
- 13:54 `alutech-group.com`: primary executor `ruvdsekb` -> control plane
  (`agentId = null`, agent `uptime-main`), extra executor `ruvdsekb`; done by
  a script in the API container (audit `UPDATE_MONITOR`, no user); the local
  agent restarted to load it (`Loaded 3 jobs`)

Verified 13:54 UTC:
- `alutech-group.com` gets results from both `uptime-main` and `ruvdsekb`,
  `isUpOverall` set on every new result, a `MonitorAgentState` row per
  executor, no notifications; all other monitors keep reporting
- smoke check 200/200, `localAgent` ONLINE, four roles present and fresh, no
  error-level logs

Rollback:
- monitor only: in the UI uncheck "Also check from ruvdsekb" (or delete the
  `MonitorExtraAgent` row and restart the agents)
- code: retag `uptime-monitor-*:pre-20261203-pi35` as `:latest`, extract the
  source tarball, safe order without `--build`; the added column and tables
  are ignored by the old code (drop them only together with a
  `migrate resolve`, or restore the DB backup)

### Builtin worker and TS checker removed (`main@edd443a`, PI-34 Stage 2)

Host:
- `uptime-main`

Why:
- owner decision the same day: delete now, without the planned 24 h soak
  ("not prod enough to worry; fix on the fly")

Changes:
- DB backup `/data/backups/uptime-20261203T114755Z.db`; source backup
  `/root/backups/uptime-monitor-src-20261203-pre-pi34-stage2.tgz`; images tagged
  `uptime-monitor-{server,migrate,retention,agent-offline-monitor,notifier,client}:pre-20261203-pi34-stage2`
- rsync of the modified non-doc files of `edd443a` (host matched `ecf21fc`,
  checksum dry run); removed on the host by name: `packages/checker/`,
  `server/src/worker.ts`, `server/src/__tests__/{worker,checker}.test.ts`,
  `server/src/__tests__/checkerTestUtils.ts` (a whole-tree `--delete` would also
  have removed host-only files such as `client/nginx.conf.bak.*`)
- built server, migrate, retention, agent-offline-monitor, notifier (client
  unchanged); safe order 11:51:16-11:52:05: old API stopped ~11:51:59, new API
  served from 11:52:05 (~6 s); `migrate` "No pending migrations"
- `uptime-monitor-worker:latest` untagged; the worker image stays only as
  `:pre-20261203-pi34` and `:pre-20261202-lockretry`

Verified 11:53 UTC:
- both control-plane monitors kept getting results from agent `uptime-main`
  every ~10 s / ~60 s through the restart (the agent queued 2 results while
  the API was down and delivered them)
- `/health/runtime`: no `worker` in `services`, `cluster` or `runtime`;
  `localAgent` ONLINE 1.1.0; api, retention, agentOfflineMonitor, notifier
  present and fresh; smoke check 200/200; no error-level logs

Live alert check 12:17-12:19 UTC (owner go-ahead): `uptime-agent-rs` stopped
12:17:26; marked OFFLINE and `AGENT_OFFLINE` queued 12:18:38 (last heartbeat
12:17:06 + 90 s threshold), sent to Telegram 12:18:39 on the first attempt;
started 12:18:50 (`Loaded 2 jobs`), `AGENT_ONLINE` queued 12:19:20 and sent
12:19:21. Both texts show "Assigned monitors: 2" (the unassigned monitors
counted for `BUILTIN_AGENT_ID`). Control-plane checks paused 12:17:26-12:18:50.

Rollback:
- to Stage 1 (worker code present, not running): retag
  `uptime-monitor-*:pre-20261203-pi34-stage2` as `:latest`, extract the
  stage-2 source tarball, same safe order without `--build`
- to the builtin worker: the Stage 1 rollback in the next entry, using the
  `:pre-20261203-pi34` images and source tarball

### Control-plane checks moved from the builtin worker to a local Rust agent (`main@a8b0bca`, PI-34 Stage 1)

Host:
- `uptime-main`

Why:
- owner decision: one check implementation (Rust); the TS checker stays only
  until Stage 2 deletes it after a 24 h soak

Changes (owner go-ahead, executed by Claude from PI):
- DB backup `/data/backups/uptime-20261203T110248Z.db`; source backup
  `/root/backups/uptime-monitor-src-20261203-pre-pi34.tgz`; `.env` copy
  `/root/backups/uptime-monitor.env.pre-pi34-20261203`; images tagged
  `uptime-monitor-{server,worker,migrate,retention,agent-offline-monitor,notifier,client}:pre-20261203-pi34`
- rsync of the 29 non-doc files of `4e30a33` and `a8b0bca` (host files matched
  `68f05d8` beforehand, checksum dry run) plus
  `deployment/agent/uptime-agent-rs.service`; build of server, migrate,
  retention, agent-offline-monitor, notifier, client
- 11:07 new images rolled in the safe order with `BUILTIN_AGENT_ID` unset;
  API restart 11:07:15-11:07:32
- agent record `uptime-main` (`99079aa7-184e-4c33-9e22-359cca281e2f`) created by
  a script in the API container with the route's token scheme (audit
  `AGENT_CREATED`, no user); the token went straight into
  `/etc/uptime-agent-rs.env` (0600) and was not printed; `uptime-agent-rs`
  1.1.0 installed with `scripts/install-agent.sh` (`ALLOW_PRIVATE_MONITOR_TARGETS=false`,
  `ENCRYPTION_KEY_1` = `ENCRYPTION_KEY`); `Loaded 0 jobs`, ONLINE from
  `144.31.61.49`
- 11:19:38 worker container stopped and removed, `BUILTIN_AGENT_ID` appended
  to `.env`, `server` recreated, background roles `up -d --no-deps`, agent
  restarted; 11:20:03 `Loaded 2 jobs`

Gaps in control-plane checks (2 monitors with `agentId = null`):
- 11:07:15-11:11:18: `docker compose start worker` also started `migrate`,
  which failed on the locked SQLite ("still locked after 20 attempts"), so the
  worker stayed down until `docker start uptime-server-worker` (runbook now warns)
- 11:19:38-11:20:03: planned switch gap; the first agent restart hit the API
  before it was healthy and exited 1, systemd restarted it 5 s later

Verified 11:22 UTC:
- both `agentId = null` monitors get results only from `uptime-main` (no
  duplicates); average interval of the 10 s monitor 9.9 s (worker before: 10.0 s),
  spread 3.3-15.9 s (worker: 6.1-13.9 s) — watch during the soak
- `/health/runtime`: `localAgent` ONLINE 1.1.0; `cluster.worker` absent, the
  other four roles present and fresh; smoke check: `/status`, `/api/public/status`
  200; no error-level logs in api, retention, agent-offline-monitor, notifier
- agent: `NRestarts=1` (the start above), ~1.9 MB memory

Not verified yet:
- 24 h soak; a live DOWN/UP and an AGENT_OFFLINE/ONLINE notification for the
  local agent

Rollback (until Stage 2):
- `systemctl stop uptime-agent-rs`; remove the `BUILTIN_AGENT_ID` lines from
  `/root/uptime-monitor/.env` (or restore the `.env` copy above); stop
  retention, agent-offline-monitor, notifier; `up -d server`; `up -d --no-deps`
  them; `docker compose -f docker-compose.split.yml --profile legacy-worker up -d --no-deps worker`
- full: retag `uptime-monitor-*:pre-20261203-pi34` as `:latest`, extract the
  source tarball, same safe order without `--build`

### Cleanup of the 2026-12-02 rollback points on `uptime-main`

Removed (owner request; the stack ran ~12 h on `main@9397450` without errors):
- image tags `uptime-monitor-*:pre-20261202`, `:pre-20261202-pi33`, `:pre-20261202-squash`
- DB backups `uptime-20261202T062804Z.db`, `T112920Z`, `T144800Z`, `T191348Z`
- `/root/backups/uptime-monitor-src-20261202-pre-{ssrf,pi33,squash}.tgz`,
  `/root/backups/docker-compose.split.yml.pre-telegram-pin-20261202`

The rollback commands in the 2026-12-02 entries that use these no longer
apply. Kept as the single rollback point: `uptime-monitor-*:pre-20261202-lockretry`,
`/data/backups/uptime-20261202T192802Z.db`,
`/root/backups/uptime-monitor-src-20261202-pre-lock-retry.tgz`. Older backups
(March-November) and unrelated images were not touched. Free space on `/`:
21 GB -> 24 GB.

Later the same day (owner request): all 21 older DB backups in `/data/backups`
removed (2026-03-10 ... 2026-11-19, including
`uptime-before-ruvdsekb-rename-20260703T082035Z.db` and
`uptime-20261119-pre-cloudruvm1-revoke.db`); rollback references to them in
earlier entries no longer apply. Only `uptime-20261202T192802Z.db` remains.
Free space: 25 GB.

## 2026-12-02

### Server image retries `migrate` on a locked SQLite (`main@9397450`)

Host:
- `uptime-main`

Why:
- both API outages of 2026-12-02 came from `migrate` exiting with `database is
  locked` while other roles wrote; reproduced locally (WAL, a held write lock):
  `migrate deploy` exits 1 after ~8 s; with `retry-on-sqlite-lock.sh` it
  succeeds once the lock is released

Changes:
- DB backup `/data/backups/uptime-20261202T192802Z.db`; source backup
  `/root/backups/uptime-monitor-src-20261202-pre-lock-retry.tgz`; images tagged
  `uptime-monitor-{server,worker,migrate,retention,agent-offline-monitor,notifier}:pre-20261202-lockretry`
- rsync (dry run: Dockerfile, entrypoint, helper, its test), build of the six
  server-image services
- rollout in the safe order (runbook "Restarting `server` alone"): stop
  worker/retention/agent-offline-monitor/notifier, `up -d server`, `up -d
  --no-deps` the rest; API restart 19:31:21-19:31:25 (4 s, planned)
- verified: `migrate` exit 0 ("No pending migrations"), helper present in all
  running server-image containers, `cluster.*` fresh for all five roles,
  `/status` and `/api/public/status` 200, no error-level logs, Telegram pin
  intact
- not run: a throwaway `migrate` against the live volume under load (declined
  by the session's permission filter); the retry is verified locally only

Rollback:
- retag `uptime-monitor-*:pre-20261202-lockretry` as `:latest`, extract the
  source tarball, then the same safe order without `--build`

### Telegram notifications enabled; `api.telegram.org` pinned; 57 s API outage

Host:
- `uptime-main`

Findings (read-only, ~19:00 UTC):
- stored bot token belongs to `@uptime_monitor_my_bot` (Bot API `getMe`);
  stored chat is the channel "Exchange" (`getChat` ok); the token was stored
  unencrypted although `ENCRYPTION_KEY` is set; `appBaseUrl` was
  `http://144.31.61.49`
- `api.telegram.org` -> `149.154.166.110`: TCP 443 times out from the host
  (blocked); no IPv6 on the host; `149.154.167.220` serves the Bot API with a
  valid certificate. A "Send test" from the UI at 19:06:35 failed with
  "Telegram connect timeout" (row in `NotificationHistory`)

Changes (owner go-ahead):
- `main@8c839b0`: `extra_hosts` `api.telegram.org:${TELEGRAM_API_IP:-149.154.167.220}`
  for `server` and `notifier`; compose backup
  `/root/backups/docker-compose.split.yml.pre-telegram-pin-20261202`; DB backup
  `/data/backups/uptime-20261202T191348Z.db`
- `server` and `notifier` recreated without build (19:14-19:15)
- `NotificationSettings`: bot token encrypted (round trip verified),
  `appBaseUrl=https://ping-agent.ru`, `telegramEnabled=true` (Zulip unchanged, off)
- verified 19:17 UTC: settings-test path `sendToChannel` -> success; an outbox
  row delivered by `notifier` on the first attempt (`SENT`); two `SUCCESS`
  rows in `NotificationHistory`; all five roles present and fresh, no
  error-level logs

Incident (API down 19:14:11-19:15:08, 57 s; worker 19:15:05-19:16:22):
- `up -d server notifier` re-ran `migrate` (dependency of `server`), which
  failed with `database is locked` while `worker`, `retention`, and
  `agent-offline-monitor` were writing; Prisma's schema engine does not wait
  for the SQLite lock
- recovered by stopping those three roles, `up -d server notifier`, then
  starting them with `--no-deps` (a plain `up -d` re-ran `migrate`, which then
  lost the lock to `server`/`notifier` and left them stopped)
- same mechanism most likely failed the 14:52 `migrate resolve` (its output was
  not captured); runbook "Restarting `server` alone" now describes the safe order

Rollback:
- pin: restore `/root/backups/docker-compose.split.yml.pre-telegram-pin-20261202`
  (stop writers first, see runbook), or set `TELEGRAM_API_IP` to another address
- settings: `telegramEnabled=false` in the UI; full restore
  `scripts/restore-db.sh /data/backups/uptime-20261202T191348Z.db`

### Control plane on `main@b53ba26`: squashed migrations, no credentials in the monitor API; 65 s API outage

Host:
- `uptime-main`

Why:
- owner decisions after PI-33: squash the drifted Prisma history into one
  baseline; stop returning monitor credentials and unmasked headers; client
  review fixes; agents registered `OFFLINE`

Changes:
- DB backup `/data/backups/uptime-20261202T144800Z.db`; source backup
  `/root/backups/uptime-monitor-src-20261202-pre-squash.tgz`; images tagged
  `uptime-monitor-{server,worker,migrate,retention,agent-offline-monitor,notifier,client}:pre-20261202-squash`
- rsync (dry run first, only files of `b53ba26`); the 9 old migration
  directories and `20261202120000_alert_state_and_notification_outbox` removed
  by name from `/root/uptime-monitor/server/prisma/migrations`
- copy of the backup in a throwaway `migrate` container: `deploy` without
  resolve -> P3018 (expected); `migrate resolve --applied 20261202150000_init`
  -> `deploy` "No pending migrations", `status` up to date, `migrate diff`
  empty, `integrity_check` ok

Incident (14:53:01-14:54:06 UTC, API down 65 s):
- the resolve on the live volume ran while all roles were up, and its output
  was filtered by `grep`; it did not record the migration (`migrate status`
  said "not yet applied", which I did not gate on) and `up -d` was started
- the new `migrate` container failed with P3018 at 14:53:05 (first `CREATE
  TABLE` failed, 0 steps applied); `server` and the background roles stayed
  `Created`, only `client` ran
- fixed forward: the resolve re-run with the roles stopped printed "marked as
  applied" (14:53:51; the failed row is `rolled_back`), `up -d` again; API up
  at 14:54:06
- impact: about 8 builtin-worker checks missed (14:53-14:54); remote agents
  buffered and re-sent, no agent results lost; no notifications were due
  (channels disabled)
- why the first resolve did not take is not established (hypothesis: SQLite
  write contention with the running roles, as in the local load test; the
  output was not captured). Runbook "Prisma migrations" now stops the writers
  first and requires the "marked as applied" line

Verified after:
- `post-deploy-smoke-check.sh` passed; `cluster.*` present and fresh for all
  five roles; no error-level logs in 2 min; `migrate status` up to date and
  `migrate diff` live DB vs schema empty; both agents `ONLINE`

Rollback:
- images: retag `uptime-monitor-*:pre-20261202-squash` as `:latest`, extract
  `/root/backups/uptime-monitor-src-20261202-pre-squash.tgz` into `/root`;
  the old image's `migrate` sees all its migrations applied plus an unknown
  applied `20261202150000_init` row (ignored), then `up -d` without `--build`
- DB: `scripts/restore-db.sh /data/backups/uptime-20261202T144800Z.db` (loses
  results written since 14:48 UTC)

### Control plane on `main@4417dbe`: alert state in the DB, notification outbox, `notifier` role (PI-33)

Host:
- `uptime-main`

Why:
- alert state lived in process memory (lost on restart, invisible to the API
  for builtin-worker monitors in split runtime); `POST /api/agent/results`
  waited for Telegram; plus builtin-worker fixed-rate scheduling and client
  review fixes (`main@4417dbe`)

Pre-checks (read-only, 11:2x UTC):
- production columns match `schema.prisma`; 8 migrations applied, the new one
  is additive (`CREATE TABLE` only)
- no active monitor failing (no DOWN state to lose at the switch), no
  fractional `intervalSeconds` (new API validation accepts whole seconds only)
- Telegram and Zulip are both disabled in `NotificationSettings`, so no
  notification was sent before or after the switch

Changes:
- DB backup `/data/backups/uptime-20261202T112920Z.db` (`scripts/backup-db.sh`)
- source backup `/root/backups/uptime-monitor-src-20261202-pre-pi33.tgz`
- previous images tagged `uptime-monitor-{server,worker,migrate,retention,agent-offline-monitor,client}:pre-20261202-pi33`
- rsync (no `--delete`) of `package*.json`, `docker-compose.split.yml`,
  `packages/`, `server/`, `client/`, `scripts/` from the Pi checkout (dry run
  first: only files of `4417dbe`)
- migration tested on a copy of the backup in a throwaway container of the new
  `migrate` image: applied, `prisma migrate diff` copy vs schema empty,
  `PRAGMA integrity_check` ok; copy removed
- `docker compose ... up -d migrate server worker retention agent-offline-monitor notifier client`
  at 11:34 UTC; migration `20261202120000_alert_state_and_notification_outbox`
  applied; new container `uptime-server-notifier`
- verified: `post-deploy-smoke-check.sh` passed (`/status`, `/api/public/status`
  200; external `/health*` 403 by allowlist), `cluster.*` present and fresh for
  api/worker/retention/agentOfflineMonitor/notifier, no error-level logs in
  any role 3 min after start, worker checks and both agents' results arriving
  (`/api/agent/results` 7-9 ms)
- not verified: a real notification end to end (no channel enabled)

Rollback:
- `cd /root/uptime-monitor && docker compose -f docker-compose.split.yml stop notifier && docker compose -f docker-compose.split.yml rm -f notifier`
- retag `uptime-monitor-*:pre-20261202-pi33` as `:latest`, extract
  `/root/backups/uptime-monitor-src-20261202-pre-pi33.tgz` into `/root`,
  `docker compose ... up -d server worker retention agent-offline-monitor client` without `--build`
- the new tables can stay (old code ignores them); a full DB rollback is
  `scripts/restore-db.sh /data/backups/uptime-20261202T112920Z.db` and loses
  results written since 11:29 UTC

### Agent 1.1.0 on both hosts; control-plane client for 1.1.0

Hosts:
- `uptime-main`, `retzor-nl`, `ruvdsekb`

Why:
- `main@27c445d` removes the TS agent and ships the Rust agent as release
  `agent-rs-v1.1.0` (heartbeat reports the build version); the UI must expect
  `1.1.0` before the agents report it

Changes:
- `uptime-main`: image `uptime-monitor-client:pre-20261202` tagged, rsync of
  `package*.json`, `packages/`, `client/`, `scripts/` from the Pi checkout,
  `docker compose ... up -d --build client`; bundle contains `1.1.0` and the
  Rust-agent install commands; `/`, `/status`, `/api/public/status` return 200
- `retzor-nl` (07:07 UTC), `ruvdsekb` (07:08 UTC): `sudo bash scripts/update-agent.sh`
  from a `git archive` of the release paths; release sha256
  `c192d7532b38fe7d59ffccccf0721896c35c34d26d3d8e7e9bd8f40a324cec6f` verified
  by the script; one process each, `Loaded N jobs`, results keep arriving

Rollback:
- agents: `install -m 0755 /var/lib/uptime-agent-rs/previous /usr/local/bin/uptime-agent-rs && systemctl restart uptime-agent-rs`
- client: retag `uptime-monitor-client:pre-20261202` as `:latest` and `docker compose ... up -d client`


### Control plane updated to `main@5a789ad`; `ruvdsekb` switched to the Rust agent

Hosts:
- `uptime-main` (`onedashmsk`), `ruvdsekb`

Why:
- owner decision: the remote agent moves fully to Rust, soak cancelled
  (backlog PI-32); the builtin worker needs the SSRF redirect/connect guard
  (`main@92bf3a7`)

Changes on `uptime-main`:
- DB backup `uptime-20261202T062804Z.db` in `/data/backups` (`scripts/backup-db.sh`)
- source backup `/root/backups/uptime-monitor-src-20261202-pre-ssrf.tgz`
- previous images tagged `uptime-monitor-{server,worker,migrate,retention,agent-offline-monitor}:pre-20261202`
- rsync (no `--delete`) of `package*.json`, `docker-compose.split.yml`,
  `packages/`, `server/`, `client/`, `scripts/` from the Pi checkout; changed:
  checker sources and tests only
- `docker compose -f docker-compose.split.yml up -d --build server worker retention agent-offline-monitor`;
  `client` not rebuilt (no runtime change)
- verified: `post-deploy-smoke-check.sh` passed, `migrate` exit 0, worker
  image contains the guard, both agents reconnected over SSE

Changes on `ruvdsekb`:
- installed `/usr/local/bin/uptime-agent-rs` (run `46822528793`, sha256
  `de55c8c02811cd097b5895bcce1e66c3c9860831aac50a25c32bad8624940bf6`),
  `/etc/uptime-agent-rs.env` (7 keys from `/opt/uptime-agent/.env`, `root:root 0600`),
  `uptime-agent-rs.service`
- `systemctl disable --now uptime-agent && systemctl enable --now uptime-agent-rs` at 06:35 UTC
- verified: no containers, one process, `Loaded 1 jobs`, control plane shows
  `ruvdsekb` `ONLINE` with fresh results from 06:35:59 UTC

Rollback:
- `uptime-main`: retag `uptime-monitor-*:pre-20261202` as `:latest`, extract the
  source tarball into `/root/uptime-monitor`, `docker compose ... up -d` without `--build`
- `ruvdsekb`: `systemctl disable --now uptime-agent-rs && systemctl enable --now uptime-agent`


### `retzor-nl`: canary on `main@7d2785b`

Host:
- `retzor-nl`

Why:
- `main@7d2785b` (Rust agent is canonical): response time without retries and
  fixed-rate scheduling; the canary soaks the build `ruvdsekb` will get

Changes:
- soak of `main@92bf3a7` stopped after 23 min (`NRestarts=0`, no errors)
- installed the CI artifact from run `46822528793` (sha256
  `de55c8c02811cd097b5895bcce1e66c3c9860831aac50a25c32bad8624940bf6`),
  restarted 07:15 CET: `Loaded 2 jobs`, one process, RSS 3.9 MB; soak restarts
- previous binary kept at `/var/tmp/uptime-agent-rs-rollback/uptime-agent-rs-92bf3a7-e5f20e99`

Rollback:
- `install -m 0755 /var/tmp/uptime-agent-rs-rollback/uptime-agent-rs-92bf3a7-e5f20e99 /usr/local/bin/uptime-agent-rs && systemctl restart uptime-agent-rs`


### `retzor-nl`: canary moved to the SSRF-guarded build

Host:
- `retzor-nl`

Why:
- `main@92bf3a7` guards redirect hops and connect-time resolution against
  SSRF; the canary should soak the build that `ruvdsekb` will get

Changes:
- first soak (`main@5836432`) stopped after 9 h 41 min: `NRestarts=0`, memory
  peak 2.4-2.6 MB, RSS 3.8 -> 4.2 MB, no errors or SSE drops in the journal
- installed the CI artifact from run `46739107376` (sha256
  `e5f20e99868d4e25b76879d09904414558f8459df4e8e2740739813b2d6ee5f7`),
  restarted 06:52 CET: `Loaded 2 jobs`, one process, RSS 3.9 MB; soak restarts
- previous binary kept at `/var/tmp/uptime-agent-rs-rollback/uptime-agent-rs-1.0.0-cd84ee9a`

Rollback:
- `install -m 0755 /var/tmp/uptime-agent-rs-rollback/uptime-agent-rs-1.0.0-cd84ee9a /usr/local/bin/uptime-agent-rs && systemctl restart uptime-agent-rs`

## 2026-12-01

### `retzor-nl`: native Rust agent canary started

Host:
- `retzor-nl` (`103.112.70.106`), control plane `uptime-main` (UI only)

Why:
- `apps/agent-rs` needs a live canary and a 24-72 h soak before `ruvdsekb`
  leaves the docker agent (backlog `PI-31`, then `PI-32`)

Changes:
- installed `/usr/local/bin/uptime-agent-rs` (CI artifact `uptime-agent-rs-x86_64`,
  run `46488939770`, sha256 `cd84ee9a459bf500b5433bf64a02890599ffa8ea286c77a510e31ff8f8d396dd`),
  `/etc/uptime-agent-rs.env` (`root:root 0600`) and
  `/etc/systemd/system/uptime-agent-rs.service`; enabled and started 21:01 CET
- owner registered agent `retzor-nl` in the UI, wrote its token into the env
  file on the host and reassigned monitors to it; the agent picked them up
  over SSE without a restart (`Loaded 1 jobs`)
- checked: `DynamicUser` uid, RSS ~3.8 MB, one TLS connection to
  `ping-agent.ru:443`, clean `systemctl restart` (SIGTERM -> `Deactivated
  successfully` -> `Loaded 1 jobs`), one process

Rollback:
- `systemctl disable --now uptime-agent-rs`; remove the three files above;
  reassign the monitors back and revoke the agent in the control plane

## 2026-11-19

### `cloudruvm1` retired

Host:
- `cloudruvm1` (`82.202.137.51`), control plane `uptime-main`

Why:
- the VM was deleted by cloud.ru for non-payment in 2026-10; the agent was last seen 2026-07-08 and SSH timed out on 2026-11-19
- owner decision: decommissioned, not to be reconnected

Changes:
- control-plane DB backup: `/data/backups/uptime-20261119-pre-cloudruvm1-revoke.db`
- agent `cloudruvm1` revoked (`revokedAt=2026-11-19T04:40:04Z`, `status=OFFLINE`) with an `AGENT_REVOKED` audit entry giving the reason; the record is kept as history, not deleted
- its only assigned monitor, `stat.alutech24.com`, was already inactive and is left as is
- Pi: `uptime-agent-cloudruvm1` removed from `~/.ssh/config` (backup `~/backups/config/2026-11-19-cloudruvm1-retire/`); the `known_hosts` entry is kept so a reused IP fails loudly instead of being trusted
- docs: topology, runbook, Pi handoff notes and host_security state updated

Rollback:
- set `revokedAt=null` on the agent (a new host would need a fresh token anyway)

### nginx2root: control-plane nginx patched, SCTP blocked

Host:
- `uptime-main` (`onedashmsk`)

Why:
- nginx2root (Xint, 2026-11-18): five unauthenticated RCE CVEs in nginx 1.9.5–1.31.8, fixed in 1.31.9; root on the host via a separate SCTP kernel bug, including escape from a Docker container
- production ran nginx 1.31.2 (floating `nginx:alpine` frozen at the 2026-07-13 build) with `http2 on` and upstream proxying, so CVE-2026-123007 and CVE-2026-123633 applied; resolver/mirror, HTTP/3 and mail-proxy preconditions are absent

Changes:
- `client/Dockerfile`: `FROM nginx:alpine` -> `FROM nginx:1.31.9-alpine`; only that file was synced to `/root/uptime-monitor/client/` (the server tree already matched the repo for client build inputs)
- `docker compose -f docker-compose.split.yml up -d --build client`; only `uptime-client` was recreated
- new `/etc/modprobe.d/nginx2root-disable-sctp.conf` with `install sctp /bin/false` (`CONFIG_IP_SCTP=m`, module was not loaded)
- no DB backup: the client-only rollout does not touch the database

Verified:
- `nginx -v` -> `nginx/1.31.9` (`nginx-1.31.9-r1`), `nginx -t` ok; `https://ping-agent.ru/` 200 over HTTP/2, `server: nginx/1.31.9`
- agent `ruvdsekb` heartbeat continued after the restart
- `modprobe sctp` fails on the install rule; an unprivileged SCTP socket gets `EPROTONOSUPPORT`. The test load pulled in `udp_tunnel`/`ip6_udp_tunnel` (refcount 0); they were unloaded again

Rollback:
- image: `uptime-monitor-client:pre-nginx2root` (`sha256:1f0fd751…`); retag it as `uptime-monitor-client:latest` and `docker compose -f docker-compose.split.yml up -d --no-build client`
- Dockerfile: `/root/backups/config/2026-11-19-nginx2root/root/uptime-monitor/client/Dockerfile`
- SCTP: delete `/etc/modprobe.d/nginx2root-disable-sctp.conf`

Not covered:
- `cloudruvm1` was offline since 2026-07-08 and did not answer SSH (retired the same day, see above); agents run Node without nginx
- the SCTP kernel bug itself has no patch; the guard only blocks module loading

## 2026-07-03

### `ruvdsekb` returned to live agent service

Host:
- `ruvdsekb`

Changes:
- verified SSH access to `170.168.1.74:2332`
- backed up the agent install dir and checkout:
  - `/home/skris/uptime-agent-opt-backup-20260703T084032Z.tgz`
  - `/home/skris/uptime-agent-checkout-backup-20260703T084032Z.tgz`
- synced the current agent code subset into `/home/skris/uptime-agent`
- generated a fresh agent token on the host and wrote it to `/opt/uptime-agent/.env`
- updated the control-plane `ruvdsekb` token hash and cleared `revokedAt`
- recorded an `AGENT_TOKEN_ROTATED` audit entry with reason `ruvdsekb-reprovision`
- rebuilt and restarted the local-build `uptime-agent:local` container

Operational result:
- `ruvdsekb` reports `ONLINE` with `agentVersion=1.0.0`
- `/health/runtime` reports `streams.agentSse.currentClients=2`
- the agent currently loads `0` jobs because its only assigned monitor, `Портал дилера`, is inactive
- do not reuse the old revoked token; the live host now uses the fresh token provisioned during this recovery

### `ruvdsekb` snapshot migration rename

Host:
- `ruvdsekb`

Previous identity:
- legacy pre-migration name

Changes:
- verified SSH access on the new IP `170.168.1.74:2332` using the existing admin key
- renamed the guest OS hostname from provider-generated `ruvds-na2tq` to `ruvdsekb`
- updated `/etc/hostname`, `/etc/hosts`, and the local admin key comment
- renamed the local operator SSH alias/key to `ruvdsekb`
- took a control-plane SQLite backup before the production DB rename:
  - `/data/backups/uptime-before-ruvdsekb-rename-20260703T082035Z.db`
- renamed the retained control-plane agent record to `ruvdsekb`
- updated the retained control-plane agent IP to `170.168.1.74`
- recorded an `AGENT_RENAMED` audit entry
- updated repository docs and test fixtures to use `ruvdsekb`

Operational result:
- host-level storage/boot symptoms were no longer present after migration:
  - boot time: `7.290s`
  - IO PSI `full avg10`: `1.88`
  - disk write latency sample: `1.4ms`
- UFW still exposes only `2332/tcp`
- systemd state: `running`
- failed units: `0`
- Docker and `uptime-agent.service` are active locally
- the `uptime-agent` container still restarts because the old token remains revoked and receives `403 {"error":"Agent token revoked"}`
- control-plane record remains `OFFLINE` and revoked; do not reuse the old token

## 2026-06-24

### Security audit and host patch pass

Hosts:
- `onedashmsk`
- `cloudruvm1`
- `ruvdsekb`
- `vultr`

Changes:
- patched `onedashmsk` with `apt-get update`, `full-upgrade`, `autoremove`, and `autoclean`
- installed `onedashmsk` phased `kpartx` and `multipath-tools` updates with `APT::Get::Always-Include-Phased-Updates=true`
- verified `onedashmsk` split-runtime services and `/health/runtime`
- patched `cloudruvm1` with `apt-get update`, `full-upgrade`, `autoremove`, and `autoclean`
- verified `cloudruvm1` `uptime-agent` after the control-plane Docker restart backoff cleared
- checked `ruvdsekb`; it initially timed out, then came back after an apparent hard power-on, was patched to `0` pending apt upgrades, rebooted, and remained revoked/not trusted
- verified `ruvdsekb` after slow boot: reboot required `no`, `dpkg --audit` empty, UFW/fail2ban active, SSH hardening intact, public listener only `2332/tcp`
- found `ruvdsekb` local `uptime-agent.service` failed with timeout after reboot; no agent container was running, and control-plane revoke remained in force
- measured `ruvdsekb` boot at `13min 42.169s` and observed intermittent SSH banner timeouts after boot; do not return it to live use without provider/storage health confirmation, stable boot/SSH behavior, and fresh agent token provisioning
- patched `vultr`; did not reboot it because it was the active operator/Codex runtime host

Operational result:
- `onedashmsk`: pending apt upgrades `0`, reboot required `no`, UFW active and enabled, expected public ports only
- `cloudruvm1`: pending apt upgrades `0`, reboot required `no`, UFW active, `uptime-agent` running
- `ruvdsekb`: pending apt upgrades `0`, reboot required `no`, still revoked in the control plane, slow/unstable SSH behavior observed, local agent service failed timeout
- `vultr`: pending apt upgrades `0`, reboot required `yes`
- public `https://ping-agent.ru/status` and `/api/public/status` returned `200`
- external `/health/runtime` remained denied with `403`

Audit artifact:
- `docs/operations/security-audit-2026-06-24.md`

## 2026-06-12

### Security audit and host patch pass

Hosts:
- `onedashmsk`
- `cloudruvm1`
- `ruvdsekb`
- `vultr`

Changes:
- patched `onedashmsk` with `apt-get update`, `full-upgrade`, `autoremove`, and `autoclean`
- rebooted `onedashmsk` and verified split-runtime services plus `/health/runtime`
- found that `ufw.service` was masked on `onedashmsk` by old cloud-init user-data
- unmasked, enabled, and started UFW on `onedashmsk`
- rebooted `onedashmsk` a second time to prove UFW persistence
- patched `cloudruvm1` with `apt-get update`, `full-upgrade`, `autoremove`, and `autoclean`
- rebooted `cloudruvm1` and verified `uptime-agent`
- checked `ruvdsekb`; SSH to `170.168.1.74:2332` timed out, matching the current revoked/lost host boundary
- patched `vultr`; did not reboot it because it was the active operator/Codex runtime host

Operational result:
- `onedashmsk`: pending apt upgrades `0`, reboot required `no`, UFW active and enabled, expected public ports only
- `cloudruvm1`: pending apt upgrades `0`, reboot required `no`, UFW active, `uptime-agent` running
- public `https://ping-agent.ru/status` and `/api/public/status` returned `200`
- external `/health/runtime` remained denied with `403`

Audit artifact:
- `docs/operations/security-audit-2026-06-12.md`

## 2026-06-11

### `ruvdsekb` agent emergency revoke

Host:
- `onedashmsk`

Affected agent host:
- `ruvdsekb`

Reason:
- `ruvdsekb` should be treated as physically lost and no longer trusted.

Changes:
- took a control-plane SQLite backup before the live DB write:
  - `/data/backups/uptime-20260611T142517Z.db`
- revoked the `ruvdsekb` control-plane agent by setting `revokedAt`
- kept the agent record present for investigation/history
- recorded an `AGENT_REVOKED` audit entry with `manual-incident-response`
- wrote the incident audit:
  - `docs/operations/incident-audit-2026-06-11-ruvdsekb-afc.md`

Production state after revoke:
- agent id: `aeddef30-9d3e-4340-a36c-9183aa13f34f`
- agent status: `OFFLINE`
- `revokedAt`: `2026-06-11T14:26:07.360Z`
- last seen before revoke: `2026-06-11T06:54:26.231Z`
- last seen IP: `170.168.1.74`

Affected monitor inventory:
- one assigned monitor remained on `ruvdsekb`:
  - `Портал дилера`
  - `https://dealer.alutech24.com/ru/orders`
  - `isActive=false`
  - auth method: `CSRF_FORM_LOGIN`
  - stored auth payload contains username/password fields

Operational result:
- the old `ruvdsekb` agent token should now receive `403` on agent routes
- no `CheckResult` rows were present for this agent at the time of review

Follow-up required:
- rotate the external Dealer Portal credentials used by the affected monitor
- provision a replacement agent host before reassigning live monitors to the Kazan location again

## 2026-05-14

### Infrastructure health check and documentation refresh

Hosts:
- `onedashmsk`
- `cloudruvm1`
- `ruvdsekb`

Repository:
- `uptime-monitor-v2`

What was checked:
- all 5 split-runtime services on the control plane: Up + healthy (34h uptime)
- both remote agents: Up 2 weeks, SSE-connected to the control plane
- `/health/runtime` cluster telemetry: all 4 roles present and fresh
- worker: 2 builtin monitors running (`auth.alutech24.com`, `auth.alutech24.by`), all checks passing
- retention: running with 5-day window, 953 records cleaned in last cycle, 0 SQLite busy retries
- agent-offline-monitor: running, 0 agents marked offline
- disk: 76G / 97G (79%) on control plane data volume

Documentation updates:
- `production-topology.md`: added compose project location (`/root/uptime-monitor`), docker volumes, cluster telemetry schema, observed production env vars, claudeops-compatible diagnostic commands
- `runbook.md`: expanded runtime health interpretation with full cluster/stats/caches field reference, added claudeops-specific health check commands
- `docs/historical/architectural-review-2026-05-14.md`: new architectural review with 9 prioritized recommendations

### Claude Code VPS ops access

Hosts:
- `onedashmsk`
- `cloudruvm1`
- `ruvdsekb`

Changes:
- created a dedicated Pi-side SSH key for Claude Code uptime operations
- created the `claudeops` user on all three uptime VPS hosts
- granted `claudeops` `NOPASSWD:ALL` through `/etc/sudoers.d/90-claudeops`
- allowed `claudeops` through the existing `AllowUsers` SSH policy with `/etc/ssh/sshd_config.d/98-claudeops-allowusers.conf`
- added Pi SSH aliases for `uptime-main`, `uptime-agent-cloudruvm1`, and `uptime-agent-ruvdsekb`

Operational result:
- Claude Code on the Pi can deploy and maintain the control plane and remote agents without using the human admin SSH keys
- access remains intentionally broad because these VPS nodes are service nodes without critical local data and can be reprovisioned

Verification:
- `ssh uptime-main 'hostname; whoami; sudo -n true && echo sudo_ok'`
- `ssh uptime-agent-cloudruvm1 'hostname; whoami; sudo -n true && echo sudo_ok'`
- `ssh uptime-agent-ruvdsekb 'hostname; whoami; sudo -n true && echo sudo_ok'`

## 2026-04-20

### Public status latency optimization

Host:
- `onedashmsk`

Repository:
- `uptime-monitor-v2`

Changes:
- moved `/api/public/status` assembly behind a dedicated server-side snapshot service
- replaced raw 24h public-history row replay with hourly SQL aggregation
- added a `5s` in-process cache for the anonymous public payload with stale-while-refresh behavior
- exposed public-status cache telemetry via `/health/runtime`

Operational result:
- anonymous public status requests no longer rebuild the full 24h monitor history on every hit
- operators can distinguish cache hits, cold misses, stale serves, and refresh errors from runtime health data

Verification:
- `server` public-status and contract tests passed
- `server build` passed

### Split-runtime SQLite startup fix

Host:
- `onedashmsk`

Repository:
- `uptime-monitor-v2`

Changes:
- changed the shared server image entrypoint so Prisma migrate + seed run only when `DB_INIT_ON_START=true` or when auto-resolved for `SERVER_ROLE=api/all`
- pinned split-runtime compose defaults to:
  - `server` -> `DB_INIT_ON_START=true`
  - `worker` -> `DB_INIT_ON_START=false`
  - `retention` -> `DB_INIT_ON_START=false`
  - `agent-offline-monitor` -> `DB_INIT_ON_START=false`
- changed split-runtime startup ordering so background roles wait for `server` health before startup
- documented the SQLite split-runtime rule in the README and operations runbook

Operational result:
- background roles no longer fight over SQLite migration locks during container startup
- `worker`, `retention`, and `agent-offline-monitor` can stay up instead of entering restart loops
- builtin-worker history and offline-agent detection can resume normally after rollout

Verification:
- `server` targeted compose/role tests passed
- split compose config rendered successfully

## 2026-03-19

## 2026-03-20

## 2026-03-23

## 2026-04-02

### Monitor history range and chart responsiveness pass

Host:
- `onedashmsk`

Changes:
- fixed monitor-history range correctness for long windows by removing the old effective `1000`-row cap from `/api/monitors/:id/stats`
- kept the monitor history page on the same relative/absolute time-range model instead of forcing applied relative ranges into absolute-only editing on reopen
- restored explicit `Rows` selection for `Check Results`
- added optional server-side sampling for history chart consumers so long windows such as `7 days` stay responsive without changing pagination totals
- kept drag-to-zoom and reset behavior on the response-time chart while reducing browser-side rendering pressure

Operational result:
- `Last 7 days` and other long windows now request the full selected time window instead of silently collapsing to only the newest few hours
- chart rendering stays significantly lighter on long intervals because the browser no longer receives or renders every raw point
- operators can still inspect raw history through paginated ledger rows with a configurable page size

Verification:
- `server` targeted integration and contract tests passed
- `client` targeted `TimeRangeFilter` and `MonitorHistory` tests passed
- `server build` and `client build` passed
- live rollout completed on `onedashmsk`

### Deployment zoo hygiene pass

Repository:
- `uptime-monitor-v2`

Changes:
- removed the legacy root-level `deploy.sh` script so the repository no longer advertises an outdated single-process deployment path
- moved the old root `CODE_REVIEW.md` into `docs/historical/code-review-2026-03-11.md`
- updated agent-facing and operator-facing docs so current deployment truth points only to:
  - `docker-compose.split.yml`
  - `docs/operations/production-topology.md`
  - `docs/operations/runbook.md`

Operational result:
- future operators and AI agents now have one clear deployment story instead of a mixed live/legacy surface
- older technical critique remains available as history without competing with current operational guidance

### Runtime telemetry pass

Host:
- `onedashmsk`

Changes:
- extended internal `/health/runtime` with lightweight operational telemetry instead of introducing a separate metrics stack
- added in-memory browser SSE and agent SSE counters:
  - current clients
  - accepted/rejected/disconnected totals
  - failed writes
  - recent heartbeat/broadcast or publish timestamps
- added recent execution metadata for background roles:
  - worker latest refresh/check status
  - retention latest run/deleted-count status
  - agent-offline monitor latest run/offline-marking status
- documented the new runtime-health payload as part of normal diagnostics

Operational result:
- the operator can now inspect control-plane activity from `/health/runtime` instead of relying only on logs
- the split-runtime control plane remains lean while exposing enough context to investigate reconnect churn or stale background loops

Verification:
- `server` contract tests passed with updated `/health/runtime` shape
- `server build` passed

### SQLite retention pressure mitigation

Host:
- `onedashmsk`

Changes:
- reviewed the split-runtime SQLite write pattern with focus on retention cleanup
- added process-level SQLite session pragmas:
  - `journal_mode=WAL`
  - `synchronous=NORMAL`
  - `busy_timeout=5000`
  - `foreign_keys=ON`
- changed retention cleanup from one large per-table delete to smaller batched deletes
- added bounded retry/backoff on short-lived `SQLITE_BUSY` lock collisions
- extended retention runtime status with:
  - latest delete batch count
  - latest SQLite busy-retry count

Operational result:
- the control plane remains on SQLite but now yields more gracefully during retention cleanup
- lock contention during retention should be easier to survive and easier to diagnose from `/health/runtime`

Verification:
- `server` retention tests passed with batched cleanup and busy-retry coverage
- `server` contract tests passed with the extended retention status shape
- `server build` passed

### SSE hardening pass

Host:
- `onedashmsk`

Changes:
- added SSE-specific nginx proxy handling for:
  - `/api/monitors/stream`
  - `/api/agent/stream`
- disabled proxy buffering and cache for SSE paths
- extended SSE proxy timeouts for long-lived connections
- added route-level SSE headers:
  - `Cache-Control: no-cache, no-transform`
  - `X-Accel-Buffering: no`
- changed agent reconnect behavior from fixed delay to bounded backoff with jitter
- extended runtime telemetry with SSE churn indicators:
  - latest accept/reject/disconnect timestamps
  - replay request counts
  - stale replay counts

Operational result:
- long-lived SSE connections should be less vulnerable to proxy buffering and timeout surprises
- reconnect storms are easier to identify from `/health/runtime`
- remote agents no longer retry SSE in a tight fixed loop during transient failures

Verification:
- `edge-config` tests passed with explicit SSE proxy expectations
- `server` contract tests passed with extended SSE runtime telemetry shape
- `server` build and `agent` build passed

### Design System v1 rollout close-out

Host:
- `onedashmsk`

Changes:
- completed the first cohesive `Design System v1` rollout across authenticated UI and public status surfaces
- unified the app shell, top navigation, monitor dashboard, monitor history, agents, settings, users, audit log, notification history, and login under the same light `calm ops` language
- reworked monitor cards multiple times to improve operator scanability:
  - grouped actions into a dedicated utility rail
  - reduced action and metadata noise
  - made monitor name and URL readability explicit design goals
  - compacted service sections and summary pills
- promoted the finished design language into durable documentation and moved the original execution doc into `docs/plans/completed/`

Operational result:
- the main operator surfaces now feel like one product instead of a mix of legacy dashboard styles
- client-only design rollouts continued to avoid recreating `uptime-server-api`

Verification:
- repeated `client` test/build passes remained green during the redesign sequence
- each rollout was performed with `docker compose -f docker-compose.split.yml up -d --build client`
- `uptime-server-api` container identity remained unchanged during client-only deploys

### TCP and DNS monitor rollout

Host:
- `onedashmsk`

Related agent hosts:
- `cloudruvm1`
- `ruvdsekb`

Changes:
- deployed first-class monitor `type` support with `HTTP`, `TCP`, and `DNS`
- added `dnsRecordType` to monitor configuration
- extended shared checker, builtin worker, remote-agent jobs, and public status payloads to carry the new monitor contract
- updated monitor form and cards so protocol-specific settings are shown conditionally instead of mixing HTTP-only fields into all monitors

Operational result:
- operators can now create compact `TCP` checks using `tcp://host:port`
- operators can now create `DNS` checks using `dns://hostname` plus a record type
- builtin worker and remote agents execute the same protocol-specific check logic

Verification:
- local builds passed for `packages/shared`, `packages/checker`, `apps/agent`, `server`, and `client`
- full test suites passed for `server` and `client`
- contract snapshots updated to include `type` and `dnsRecordType`

## 2026-03-19

### Synthetic request body rollout

Host:
- `onedashmsk`

Related agent hosts:
- `cloudruvm1`
- `ruvdsekb`

Changes:
- deployed monitor-level raw `requestBody` support for ordinary synthetic HTTP/HTTPS checks
- extended control-plane CRUD, validation, builtin worker, remote-agent jobs, and shared checker contract
- enabled JSON validation when monitors declare `Content-Type: application/json`
- updated the live `https://stat.alutech24.com/api/send` monitor to use a JSON payload plus JSON-path response assertion

Backups taken before rollout:
- `/var/lib/docker/volumes/uptime-monitor_db-data/_data/backups/uptime-20260319T124117Z-request-body.db`
- `/var/lib/docker/volumes/uptime-monitor_db-data/_data/backups/uptime-20260319T124756Z-request-body-retry.db`

Operational result:
- body-capable monitors can now send raw request payloads instead of method-only probes
- the `stat.alutech24.com/api/send` monitor moved from repeated `400` responses to successful `200` checks after payload rollout and agent job refresh
- both remote agent hosts were rebuilt so their local checker contract matches the control plane

Verification:
- `Monitor.requestBody` exists in the production SQLite schema
- `uptime-server-api` returned to `healthy`
- direct `performCheck(...)` on `cloudruvm1` returned `200`
- latest production `CheckResult` rows for `https://stat.alutech24.com/api/send` show `isUp=1`, `statusCode=200`

## 2026-03-13

### SSL expiry monitoring rollout

Host:
- `onedashmsk`

Changes:
- deployed HTTPS certificate expiry monitoring for ordinary HTTPS monitors
- added persisted SSL snapshot fields to `CheckResult`
- enabled warning and recovery notifications for expiring certificates
- updated builtin worker and remote agent runtime to report the same SSL metadata contract

Backup taken before rollout:
- `/data/backups/uptime-20260313T095257Z.db`

Operational result:
- HTTPS monitors can now warn before certificate expiration without being forced into `DOWN`
- both remote agent hosts were updated to the matching result payload shape
- control plane continues to accept `/api/agent/results`, `/api/agent/heartbeat`, and `/api/agent/stream` after the rollout

Verification:
- `uptime-server-api` returned to `healthy`
- `server` and `client` builds/tests passed before rollout
- both agent hosts restarted successfully and resumed `200` traffic to `/api/agent/*`

### Public status page rollout and follow-up fixes

Host:
- `onedashmsk`

Changes:
- deployed public status page at `/status`
- exposed anonymous payload at `/api/public/status`
- added selected-monitor visibility controls, 24h availability aggregation, and a derived incident timeline
- fixed the first-navigation React hook-order crash that occurred when opening `/status` from the authenticated UI without a full page reload
- removed the compose dependency that caused `client` rollouts to recreate `uptime-server-api`

Operational result:
- public status page now works on both direct load and in-app navigation
- `client`-only rollouts now rebuild and recreate only `uptime-client`
- `uptime-server-api` remains running during UI-only rollouts

Verification:
- `/status` serves the current public bundle
- `/api/public/status` returns the expected public payload with 24 hourly buckets
- `docker compose -f docker-compose.split.yml up -d --build client` no longer changes the `uptime-server-api` container ID or start time

## 2026-03-12

### Remote agent dockerization rollout

Hosts:
- `cloudruvm1`
- `ruvdsekb`

Changes:
- migrated both live agent hosts from native `node + systemd` to `docker compose + systemd`
- standardized both hosts on the repository deployment kit with `AGENT_DEPLOYMENT_MODE=local-build`
- preserved existing `MAIN_SERVER_URL=https://ping-agent.ru`
- preserved existing agent tokens during migration

Backups taken before migration:
- `cloudruvm1`: `/home/skris/uptime-agent-backup-20260312T102320Z.tgz`
- `cloudruvm1`: `/etc/uptime-agent.env.20260312T102320Z.bak`
- `cloudruvm1`: `/etc/systemd/system/uptime-agent.service.20260312T102320Z.bak`
- `ruvdsekb`: `/home/skris/uptime-agent-backup-20260312T102720Z.tgz`
- `ruvdsekb`: `/etc/uptime-agent.env.20260312T102720Z.bak`
- `ruvdsekb`: `/etc/systemd/system/uptime-agent.service.20260312T102720Z.bak`

Post-migration runtime:
- `uptime-agent.service` is now the docker/systemd unit on both hosts
- `/opt/uptime-agent/.env` is the active runtime env on both hosts
- `/home/skris/uptime-agent` remains as the local-build source checkout on both hosts

Operational result:
- both agents reconnected successfully after sequential host migration
- control plane resumed receiving `/api/agent/heartbeat`, `/api/agent/results`, and `/api/agent/stream`

### Control-plane TLS rollout

Host:
- `onedashmsk`

Changes:
- deployed split-runtime `client` TLS bootstrap and renewal automation
- enabled public domain routing for `ping-agent.ru` and `www.ping-agent.ru`
- opened production control plane on HTTPS with automatic HTTP to HTTPS redirect
- added long-running `certbot` compose service with shared ACME webroot and certificate storage
- configured client container to switch from HTTP bootstrap mode to HTTPS automatically after first certificate issuance

Certificate state:
- issuer: Let's Encrypt `E7`
- subject: `ping-agent.ru`
- SANs: `ping-agent.ru`, `www.ping-agent.ru`
- initial expiration: `2026-06-10`

Backup taken before rollout:
- `/data/backups/uptime-20260312T085930Z.db`

Operational notes:
- at the time of this rollout the local control-plane compose working directory was `/root/uptime-monitor`
- firewall already allowed `80/tcp` and `443/tcp`
- a brief API reconnect window occurred during `server` recreate; services recovered after rollout

### 2026-03-26

#### Fake staging checkout removed from live host

To keep the deployment path unambiguous on the control-plane host:

- the unused `/home/ubuntu/uptime-monitor-staging` checkout on `onedashmsk` was removed
- the current workflow remains direct-to-live after local verification
- there is no supported staging promotion step today
- any future staging environment must be a fully isolated stack, not an extra checkout on the live host

#### Local runtime checkout retired on workspace host

To prevent accidental local `80/tcp` and `443/tcp` exposure on the workspace host:

- the stale non-git runtime checkout under `/root/uptime-monitor` was archived and removed
- the only repository checkout on the workspace host is now `/home/skris/uptime-monitor-v2`
- local work must happen from `/home/skris/uptime-monitor-v2`
- the workspace host must not be treated as an approved local control-plane runtime without an explicit, reviewed deployment decision

## 2026-03-11

### Documentation refresh

Updated the documentation set to reflect the current real topology and working procedures.

Source-of-truth docs now are:
- `AGENTS.md`
- `README.md`
- `docs/index.md`
- `docs/architecture/system-overview.md`
- `docs/operations/production-topology.md`
- `docs/operations/runbook.md`
- `docs/operations/agent-deployment-kit.md`

Historical/template docs were explicitly marked as such:
- `docs/historical/v2-task-tracker.md`
- `docs/historical/v2-rollout-plan.md`
- `docs/historical/v2-rollback-runbook.md`
- `docs/historical/v2-canary-signoff.md`
- `docs/historical/v2-issues-seed.md`

### Agent management and version visibility

Control-plane changes shipped:
- agent deletion endpoint added
- agent deletion is blocked when monitors are still assigned
- agent version is persisted from heartbeat payload
- agent version is shown in the UI

### Control-plane rollout

Host:
- `onedashmsk`

Changes:
- control plane rolled in split-runtime mode using `docker-compose.split.yml`
- migration `20260311061500_add_agent_version` applied
- API, worker, retention, agent-offline-monitor, and client containers rebuilt and restarted

Backup taken before rollout:
- `/data/backups/uptime-before-agent-delete-version-20260311T062338Z.db`

### Remote agent rollout

Hosts:
- `cloudruvm1`
- `ruvdsekb`

Changes:
- agent runtime updated to report `agentVersion=1.0.0`
- current host deployment model remains native `node + systemd`
- runtime path remains `/home/skris/uptime-agent`

Backups taken before update:
- `cloudruvm1`: `/home/skris/uptime-agent-backup-20260311T063226Z.tgz`
- `ruvdsekb`: `/home/skris/uptime-agent-backup-20260311T063301Z.tgz`

Post-update control-plane state:
- `cloudruvm1` -> `ONLINE`, `agentVersion=1.0.0`
- `ruvdsekb` -> `ONLINE`, `agentVersion=1.0.0`

### Agent inventory cleanup

Deleted stale control-plane agent record:
- `епкрке`

Reason:
- stale record
- no assigned monitors
- safe to delete under current delete semantics

Result:
- control-plane agent inventory reduced to the two active agents:
  - `cloudruvm1`
  - `ruvdsekb`

### SSH access normalization

Operational rule confirmed:
- production SSH is expected on port `2332`
- port `22` should not be assumed available

Known host aliases in active use:
- `onedashmsk`
- `cloudruvm1`
- `ruvdsekb`

## Usage Rules

Add a new entry when any of the following happens:
- production control-plane rollout
- agent host rollout
- database restore or migration with operational impact
- host role change
- SSH/firewall access change
- deployment model change
- agent inventory cleanup with production impact

Do not use this file for code-only changes with no operational consequence.
