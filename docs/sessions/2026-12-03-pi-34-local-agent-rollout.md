# PI-34 Stage 1: Local Rust Agent On Control Plane (Pre-Rollout / Pre-Soak)

Date: 2026-12-03
Task: `PI-34` — replace builtin worker with local `uptime-agent-rs` on `uptime-main` and remove TS checker after 24h soak.

## Stage 1 Scope & Decisions

1. **Assignment of `agentId = null` monitors (`BUILTIN_AGENT_ID`)**:
   - Chosen: keep `Monitor.agentId = null` meaning "control plane" in DB/UI and configure `BUILTIN_AGENT_ID=<local-agent-uuid>` on `server` and `agent-offline-monitor`.
   - Rejected alternative: migrating `agentId = null` rows to a non-null local agent UUID and making `agentId` required in `MonitorForm`. Keeping `null` avoids a production SQLite data migration and keeps pre-soak rollback instant (stop local agent, clear `BUILTIN_AGENT_ID`, start `legacy-worker` profile).
2. **Hosting `uptime-agent-rs` on `uptime-main` (`systemd` vs compose service)**:
   - Chosen: native `systemd` unit `uptime-agent-rs.service` per `docs/operations/agent-deployment-kit.md`.
   - Rejected alternative: adding a Rust-build service to `docker-compose.split.yml`. `systemd` reuses the single static musl binary (~3–6 MB RSS), release/rollback scripts (`/var/lib/uptime-agent-rs/previous`), and `DynamicUser` sandbox without compiling Rust on the VPS or tying agent uptime to compose API recreates.
   - T049 (`AGENT_ALLOWLIST`): `uptime-agent-rs` reaches `MAIN_SERVER_URL=https://ping-agent.ru` through `uptime-client` nginx. When `AGENT_ALLOWLIST` is enabled, include the source IP observed by `uptime-client` nginx for `uptime-main` (verify in `uptime-client` access logs: `144.31.61.49` and/or compose bridge gateway/subnet) alongside remote agent IPs.
3. **Preserving builtin worker properties**:
   - `ALLOW_PRIVATE_MONITOR_TARGETS`: keep `false` on the local agent, matching server `ALLOW_PRIVATE_MONITOR_TARGETS=false`.
   - `ENCRYPTION_KEY_1`: copy `ENCRYPTION_KEY` from `/root/uptime-monitor/.env` into `/etc/uptime-agent-rs.env`.
   - Notification source label: `POST /api/agent/results` passes `agent.name` (`Check source: uptime-main`) via `buildFlappingCheckContext`, and `agent-offline-monitor` / reconnect heartbeat count `agentId = null` monitors for `BUILTIN_AGENT_ID`.
   - `/health/runtime`: adds `localAgent` (DB-backed state of `BUILTIN_AGENT_ID`). Legacy `services.worker` / `cluster.worker` stay until Stage 2 (after soak) so rollback remains functional.

## Production Rollout Procedure (`uptime-main`, Pending Owner Approval)

Never run `uptime-server-worker` and `uptime-agent-rs` with `BUILTIN_AGENT_ID` enabled at the same time.

1. Back up SQLite DB on `uptime-main`:
   ```bash
   sudo COMPOSE_FILE=/root/uptime-monitor/docker-compose.split.yml DB_SERVICE=server /root/uptime-monitor/scripts/backup-db.sh
   ```
2. Sync code and deploy updated `server`, `agent-offline-monitor`, `retention`, `notifier`, `client` **with `BUILTIN_AGENT_ID` still unset** (`worker` stays running with zero monitoring gap):
   ```bash
   sudo docker compose -f docker-compose.split.yml up -d --build server agent-offline-monitor retention notifier client
   ```
3. In the UI (`/agents`), register agent `uptime-main` (capture UUID and one-time `AGENT_TOKEN`).
4. Install `uptime-agent-rs` on `uptime-main` via `scripts/install-agent.sh` with `MAIN_SERVER_URL=https://ping-agent.ru`, `AGENT_TOKEN=<token>`, `ENCRYPTION_KEY_1=<ENCRYPTION_KEY>`, `ALLOW_PRIVATE_MONITOR_TARGETS=false`. Confirm `journalctl -u uptime-agent-rs` logs `Loaded 0 jobs` and UI shows `ONLINE`.
5. Stop and remove legacy `worker` (run steps 5–7 back-to-back: between stopping `worker` here and restarting `uptime-agent-rs` in step 7, no executor runs `agentId = null` monitors; this brief check gap — roughly the duration of steps 5–7 — is the deliberate trade-off against double checks):
   ```bash
   sudo docker compose -f docker-compose.split.yml stop worker
   sudo docker compose -f docker-compose.split.yml rm -f worker
   ```
6. Set `BUILTIN_AGENT_ID=<uptime-main-agent-uuid>` in `/root/uptime-monitor/.env` and recreate `server` and `agent-offline-monitor`:
   ```bash
   sudo docker compose -f docker-compose.split.yml up -d --no-deps server agent-offline-monitor
   ```
7. Restart `uptime-agent-rs` so it immediately runs `bootstrap_jobs()` and picks up `agentId = null` monitors:
   ```bash
   sudo systemctl restart uptime-agent-rs
   sudo journalctl -u uptime-agent-rs -n 50 --no-pager   # expect Loaded N jobs
   ```
8. Verify `/health/runtime` shows `localAgent.status === "ONLINE"` and `cluster.worker.present === false`, then run 24h soak and verify check intervals + absence of duplicates in SQLite (`CheckResult`).

## Rollback Commands (Pre-Stage 2)

```bash
sudo systemctl stop uptime-agent-rs
# Clear BUILTIN_AGENT_ID= in /root/uptime-monitor/.env
sudo docker compose -f docker-compose.split.yml up -d --no-deps server agent-offline-monitor
sudo docker compose -f docker-compose.split.yml --profile legacy-worker up -d --no-deps worker
```

## Pending Stage 2 (After 24h Soak)

- Verify 24h soak results (all former builtin monitors receiving results at expected interval, zero duplicates) and live notifications + `uptime-main` offline/online alert.
- Delete `server/src/worker.ts`, `worker` role from `SERVER_ROLES` / `runtimeClusterStatus.ts` / `/health/runtime` / `docker-compose.split.yml`, `packages/checker`, `apps/agent-rs/tests/ts_differential.rs`, and `apps/agent-rs/tests/ts-oracle/`.
- Evaluate and record whether `jsjson.rs` / `jsfmt.rs` stay (for existing monitor regex/JSON/env behavior compatibility) or can be simplified without changing behavior.

## Rollout Done (2026-12-03, Claude from PI, owner go-ahead)

Steps 1-8 above ran 11:02-11:22 UTC on `main@a8b0bca`; agent record `uptime-main`
= `99079aa7-184e-4c33-9e22-359cca281e2f`, created by a script in the API
container (owner chose this over UI registration; token written only to
`/etc/uptime-agent-rs.env`). Backups, gaps, verification and rollback:
`docs/operations/changelog-operations.md`, entry of 2026-12-03. Deviations from
the procedure: the worker was briefly stopped for the step-2 API restart (safe
order) and `docker compose start worker` left it down 4 min (migrate on a
locked DB); runbook updated. Soak window: 2026-12-03 11:20 to 2026-12-04 11:20 UTC.

## Stage 2 Done Without Soak (2026-12-03 11:47-11:53 UTC)

Owner waived the 24 h soak ~30 min after the switch. Stage 2 (`edd443a`) was
written, tested and deployed by Claude in one pass, without an independent
review round: server 166 tests, client 65, e2e 9 (pi2), `cargo test` 44 with
fmt/clippy (pi2; no cargo on PI), contract scan. Decisions: parity fixtures
moved to `apps/agent-rs/tests/fixtures/parity/`; the cross-process alert-state
test now drives `FlappingService` from a separate module graph (red check:
fails without the writes); `jsjson.rs`/`jsfmt.rs` kept because they define how
configured body assertions behave. Deploy record and rollback:
`docs/operations/changelog-operations.md`. Not verified: a live DOWN/UP and
an AGENT_OFFLINE/ONLINE notification through the local agent.
