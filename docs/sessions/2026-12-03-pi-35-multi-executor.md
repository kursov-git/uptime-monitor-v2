# PI-35: one monitor, several executors

Date: 2026-12-03. Task: `PI-35` (agent-backlog). Code `da2250f`, rollout record
in `docs/operations/changelog-operations.md`.

## Decision

- Minimal version of strategic Epic E: primary executor (`Monitor.agentId`)
  plus extra executors (`MonitorExtraAgent`); DOWN only when every live
  executor fails, RECOVERED when one is up.
- Kept the primary executor instead of replacing `agentId` with a list:
  no data migration, single-executor monitors stay on the old code path
  byte for byte, the control plane (`agentId = null`) keeps its meaning.
- Availability uses a stored per-result flag (`CheckResult.isUpOverall`)
  computed at ingest, not a query-time join of results from different
  agents: stats, public status and the card stay single queries.
- Rejected for now: groups/regions, policy choice (any / majority / N of M),
  per-region public status.

## Live state changed

- `uptime-main`: migration `20261203125858_multi_executor_monitors`,
  new images, `alutech-group.com` = control plane + extra `ruvdsekb`.
- Rollback and backups: changelog entry of 2026-12-03 (PI-35).

## Open

- No live multi-executor DOWN has happened yet; the rule is covered by
  tests and a live run on pi2 with two unmodified Rust agents.
- Adding the control-plane agent itself as an extra of a control-plane
  monitor is silently dropped by the server; the form cannot know which agent
  is `BUILTIN_AGENT_ID`.
