# Docs Index

This directory is the repository-backed documentation tree for `uptime-monitor-v2`.

Use it as the stable navigation layer between the short root documents and the detailed source-of-truth references that live beside the code.

## Reading Order

For an AI agent or operator entering the repository:
1. `AGENTS.md`
2. `README.md`
3. `docs/index.md`
4. `docs/architecture/harness-documentation-model.md`
5. `docs/architecture/harness-documentation-template.md` when you need the reusable pattern rather than this repository's exact implementation
6. the specific document for the current task

## Sections

### `architecture/`

Long-lived technical truth about how the system works.

Current source-of-truth documents:
- `docs/architecture/harness-documentation-model.md`
- `docs/architecture/harness-documentation-template.md`
- `docs/architecture/system-overview.md`
- `docs/architecture/agent-protocol-compatibility.md`
- `docs/architecture/ui-design-system.md`

Source-of-truth documents that live beside the code:
- `apps/agent-rs/README.md` — native Rust agent: parity map to the TS agent, build, tests, measurements, known differences

Use this section for:
- runtime model
- execution flow
- data model
- security boundaries
- protocol semantics

### `operations/`

Live operational truth for production and managed hosts.

Current source-of-truth documents:
- `docs/operations/production-topology.md`
- `docs/operations/runbook.md`
- `docs/operations/agent-deployment-kit.md` (docker kit and the native Rust agent)
- `docs/operations/changelog-operations.md`
- `docs/operations/umami-synthetic-analytics.md`
- `docs/operations/returning-to-project.md`

Use this section for:
- current host roles
- rollout and rollback procedures
- backup and restore
- TLS, edge, and runtime operations
- returning after a pause
- operational history with real production impact

Dated operational snapshots such as
`docs/operations/project-pause-snapshot.md` are context only; for current host
roles and agent inventory, use `docs/operations/production-topology.md`.
They are excluded from default `rg`; use
`rg -uuu <pattern> docs/operations/project-pause-snapshot.md` when searching
them intentionally.

### `product/`

Current and future product direction.

Current documents:
- `docs/product/lean-roadmap.md`
- `docs/product/strategic-roadmap.md`

Use this section for:
- prioritization
- scope boundaries
- lean vs growth mode

### `plans/`

Temporary execution plans.

Structure:
- `docs/plans/active/`
- `docs/plans/completed/`

Use this section for:
- feature execution plans
- migration checklists
- temporary implementation sequencing

Rules:
- keep plans short-lived
- move completed plans to `completed/` or delete them once absorbed into durable docs
- completed plans are excluded from default `rg`; use `rg -uuu <pattern> docs/plans/completed` when searching them intentionally

Current active plans:
- none currently

Current completed plans:
- `docs/plans/completed/design-system-v1.md`
- `docs/plans/completed/runtime-telemetry-and-compatibility.md`

### `historical/`

Historical references that should not drive current decisions.

Current contents:
- `docs/historical/v2-task-tracker.md`
- `docs/historical/v2-rollout-plan.md`
- `docs/historical/v2-rollback-runbook.md`
- `docs/historical/v2-canary-signoff.md`
- `docs/historical/v2-issues-seed.md`
- `docs/historical/architectural-review-2026-05-14.md`
- `docs/historical/code-review-2026-03-11.md`

Use this section only for:
- historical context
- template reuse
- understanding how older rollout phases were approached

Historical files are excluded from default `rg`; use `rg -uuu <pattern> docs/historical` when searching them intentionally.

## Documentation Policy

- Keep `AGENTS.md` short and routing-focused.
- Keep `README.md` human-facing and high-level.
- Put durable implementation truth in `docs/architecture/`.
- Put live operational truth in `docs/operations/`.
- Put prioritization and scope in `docs/product/`.
- Put temporary work planning in `docs/plans/`.
- Put outdated but potentially useful material in `docs/historical/`.

If code and docs disagree:
- trust code first
- then repair the relevant source-of-truth document
