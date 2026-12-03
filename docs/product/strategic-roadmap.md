# Roadmap

This is the strategic roadmap for `uptime-monitor-v2`.

It preserves the higher-complexity and growth-oriented product direction:
- multi-user or broader internal usage
- richer public-facing product surface
- first-class incident and maintenance concepts
- capabilities that become more valuable as the monitored estate and operator set grow

This document is intentionally allowed to contain ideas that are not appropriate for the current lean operating mode.
For the current single-operator and narrow-circle prioritization, read `docs/product/lean-roadmap.md`.

It reflects the strategic product direction:
- primary focus: uptime monitoring
- secondary focus: light operational context around hosts and agents
- target usage: growth from personal operations into internal multi-user/public-facing scenarios
- complexity bias: allow meaningful growth-path ideas, but still avoid enterprise theater

For implementation and operational truth, also read:
- `AGENTS.md`
- `docs/architecture/system-overview.md`
- `docs/operations/production-topology.md`
- `docs/operations/runbook.md`

For current-day single-operator prioritization, also read:
- `docs/product/lean-roadmap.md`

## Strategic Product Rule

This roadmap is not a free-form wish list.

Before a new strategic epic is added or promoted, do a lightweight competitor scan first.

Minimum bar:
- inspect direct or adjacent tools
- identify whether the capability is already commodity
- identify whether the repository has a plausible differentiator
- record whether the right move is:
  - build
  - postpone
  - narrow the scope
  - or deliberately not build

For this project, that rule is part of the educational value.
The repository is meant to preserve good product-owner habits, not just implementation output.

## Product Direction

The product is evolving from a basic internal uptime dashboard into a compact monitoring platform with:
- remote execution through agents
- cleaner operations and incident handling
- a public-facing status surface
- richer alerting

The product is not currently aiming to become:
- a full CMDB
- an enterprise multi-tenant SaaS
- an incident management suite on the level of PagerDuty/Jira/Statuspage

## Current Baseline

Already delivered:
- monitor CRUD and history
- builtin worker and remote agent execution
- split control-plane runtime
- agent registration, rotation, revocation, deletion
- agent version reporting
- Telegram and Zulip notifications
- audit log and notification history
- runtime health endpoints
- SQLite backup/restore scripts
- production-ready split control plane

This baseline is good enough to build product-facing features on top without more foundational rewrites first.

## Recently Delivered

### Rich Telegram Notifications

Status:
- delivered

Delivered scope:
- monitor alerts include clearer state transitions
- monitor alerts include agent attribution or `builtin worker`
- deep links use configurable `appBaseUrl`
- agent OFFLINE alerts are sent through the same notification stack
- notification settings update responses no longer leak raw secrets
- end-to-end flow was verified against a real remote agent in production

### Security Hardening Phase 1

Status:
- delivered

Delivered scope:
- web auth moved away from `localStorage` and SSE query-token usage
- browser auth now uses `HttpOnly` cookie transport
- API keys are now hashed at rest
- raw API keys are no longer returned from ordinary read endpoints after creation
- production rollout was verified against the public HTTPS deployment

### Security Hardening Phase 2

Status:
- delivered

Delivered scope:
- `/api/auth/login` now has dedicated throttling and abuse controls
- browser login no longer returns a compatibility JWT body
- logout, password change, role change, and user deletion revoke existing browser sessions
- browser session lifetime is now explicitly capped at 12 hours
- the new auth/session model is covered by integration, contract, and client regression tests

### Security Hardening Phase 3

Status:
- delivered

Delivered scope:
- login abuse now emits stable `SECURITY_LOGIN_*` markers for fail2ban or log-based response
- password spraying from a single IP is rate-limited in addition to the per-user login limiter
- checker execution now blocks loopback, RFC1918, link-local, and metadata targets by default
- `nginx` now supports configurable allowlists for admin/browser traffic, agent API traffic, and `/health/runtime`
- production enablement of allowlists remains an operator choice, not a code gap

## Now

These are the highest-priority roadmap items for the next iteration.

### 1. Scheduled Maintenance Windows

Goal:
- suppress alerts and clearly mark monitors/services during planned work

Why now:
- monitoring without maintenance windows becomes noisy quickly
- necessary for real operational use
- highest operator value among the remaining `Now` items

Scope:
- create maintenance windows manually
- support scheduled windows
- support recurring windows
- show maintenance state in the internal UI
- suppress or alter alert behavior during maintenance
- record changes in audit log

Out of scope for this phase:
- highly complex calendars
- approval workflows

Success criteria:
- operators can schedule windows in advance
- alerts are suppressed correctly during those windows
- monitor state remains understandable in the UI

### 2. Incident Management Lite

Goal:
- make outages and recoveries first-class product events

Why now:
- status pages and alerting become much more coherent with incident objects
- this adds visible product maturity without becoming heavy process software
- more leverage after maintenance semantics are in place

Scope:
- auto-open incident on DOWN
- auto-close on recovery
- timeline of important events:
  - incident opened
  - notifications sent
  - agent/source context
  - recovery
  - acknowledge event
- simple incident list and detail page

Out of scope for this phase:
- postmortem workflows
- deep collaboration tooling
- severity matrices and escalation engines

Success criteria:
- every meaningful outage can be inspected as one coherent event
- operator no longer has to reconstruct history from raw check rows only

### 3. Public Status Page

Goal:
- one public status page for the whole monitored estate

Why now:
- strong demo value
- immediately understandable to non-technical stakeholders
- natural external-facing companion to the internal dashboard
- best built after maintenance and incidents exist

Scope:
- one shared public page, not multiple status pages
- selected monitors only
- current status by monitor/service
- simple uptime summary
- recent incidents or recent status changes
- stable public slug

Out of scope for this phase:
- multiple status pages
- custom domains
- advanced branding

Success criteria:
- an operator can choose what is visible publicly
- a public viewer can see current service health without auth
- page remains usable on mobile and desktop

### 4. Security Hardening Follow-Up

Goal:
- reduce remaining internet-facing risk now that the control plane is publicly reachable

Why now:
- the product is no longer a private-only dashboard behind an IP address
- the highest-risk browser auth issues are already fixed, so the remaining work is now clear
- this is operationally important even when product-facing roadmap items continue in parallel

Scope:
- harden login and session handling further
- tighten edge/network exposure for admin and agent traffic
- add SSRF guardrails for monitor execution
- remove temporary legacy auth compatibility paths
- add security regression tests and documentation

Out of scope for this phase:
- enterprise IAM
- full MFA stack unless the product scope changes
- complex secret-management platform work

Success criteria:
- login abuse becomes materially harder
- stolen sessions and long-lived compatibility paths are reduced further
- public exposure of control-plane endpoints is intentionally narrowed
- monitor execution has explicit protections against internal-network abuse

## Now: Epics And User Stories

This section turns the `Now` block into delivery-ready product epics.

### Epic B: Scheduled Maintenance Windows

Outcome:
- operators can plan maintenance without generating false or noisy alerts

Primary user stories:
- as an operator, I want to schedule a maintenance window ahead of time so alerts are suppressed during planned work
- as an operator, I want recurring maintenance windows so I do not recreate routine maintenance manually
- as an operator, I want monitors in maintenance to be visibly marked so the current state is understandable
- as an auditor, I want maintenance actions logged so I can see who changed what

Acceptance shape:
- one-time and recurring windows
- monitor or monitor-group assignment model to be decided during design
- alert suppression must be deterministic

### Epic D: Incident Management Lite

Outcome:
- downtime becomes a first-class product object instead of being reconstructed from raw checks

Primary user stories:
- as an operator, I want an incident to open automatically on downtime so I do not need to track outages manually
- as an operator, I want the incident to close automatically on recovery so the lifecycle is complete
- as an operator, I want a simple timeline of what happened so I can understand the outage quickly
- as an operator, I want to acknowledge an incident so I know it has been seen

Acceptance shape:
- auto-open
- auto-close
- timeline
- acknowledge
- no heavy collaboration workflow yet

### Epic A: Public Status Page

Outcome:
- external viewers can see one clean public status page without authentication

Current shipped baseline:
- one public page exists at `/status`
- operators can choose visible monitors
- page includes current monitor state, 24h summary, availability chart, and a derived incident timeline
- remaining roadmap work for this epic should focus on polish, configuration depth, and future integration with the formal incident model

Primary user stories:
- as an operator, I want to choose which monitors appear on the public page so I can control what is exposed
- as a viewer, I want to see current service health quickly so I understand whether the platform is healthy
- as a viewer, I want to see recent incidents or recent state changes so I understand whether there was a recent disruption
- as an operator, I want a stable public link so I can share it internally or in demos

Acceptance shape:
- one public page only
- no login required
- selected monitors only
- mobile-usable layout

### Epic S: Security Hardening Follow-Up

Outcome:
- the public control plane becomes materially harder to abuse or pivot through

Primary user stories:
- as an operator, I want login and session abuse to be harder so public exposure does not turn into an obvious weak point
- as an operator, I want admin and agent traffic constrained at the edge so the control plane is not fully open by default
- as an operator, I want monitor execution guarded against internal-network probing so a stolen admin account has less blast radius
- as a future maintainer, I want security-sensitive behavior covered by tests and docs so regressions are less likely

Acceptance shape:
- dedicated login/session hardening
- narrower public edge surface
- SSRF guardrails or explicit allowlist model
- regression coverage for the new auth model and secret handling

## Now: Implementation Backlog

This section is delivery-oriented.
Each epic is broken down into backend, frontend, data, notifications, and testing workstreams.

### Epic B Backlog: Scheduled Maintenance Windows

#### Product decisions
- support one-time windows
- support recurring windows
- decide exact target scope:
  - monitor-level only
  - monitor groups/tags later

#### Backend
- add maintenance window model and recurrence fields
- implement maintenance matching logic against current time
- make alerting aware of maintenance windows
- decide monitor status semantics during maintenance:
  - suppressed alert only
  - visible maintenance state in status outputs
- add audit events for create/update/delete

#### Frontend
- add maintenance window CRUD UI
- show active/upcoming maintenance in operator views
- visually mark monitors under active maintenance

#### Data / schema
- maintenance window table
- recurrence representation
- possibly future-proof with timezone-safe storage rules

#### Tests
- recurrence evaluation tests
- suppression behavior tests
- audit tests
- UI tests for create/edit/delete flows

#### Docs
- runbook instructions for planned maintenance usage

### Epic D Backlog: Incident Management Lite

#### Product decisions
- incident lifecycle is automatic
- acknowledgement is manual
- no complex severity/escalation yet

#### Backend
- add incident model
- open incident when a monitor transitions into downtime
- close incident on recovery
- attach important timeline events
- add acknowledge endpoint and audit event
- connect incidents to public status page payload and monitor detail views

#### Frontend
- add incident list page
- add incident detail page
- add acknowledge action
- show incident snippets on monitor views where useful

#### Data / schema
- incident table
- incident event table or timeline structure
- recovery timestamps and acknowledgement metadata

#### Tests
- incident open/close lifecycle tests
- no-duplicate-open-incident tests
- acknowledge tests
- UI rendering tests

#### Docs
- update architecture and runbook once the incident model exists

### Epic A Backlog: Public Status Page

#### Product decisions
- one public page only
- curated subset of monitors
- no auth
- one stable slug or public path

#### Backend
- current baseline exists via monitor-level public visibility and `/api/public/status`
- remaining backend work should focus on:
  - richer configuration beyond a simple boolean exposure flag
  - future formal incident integration instead of derived hourly state
  - continued review that the public payload stays non-sensitive

#### Frontend
- current baseline exists with dashboard exposure control and unauthenticated `/status`
- remaining frontend work should focus on:
  - further demo polish
  - richer configuration UI if the exposure model expands
  - future incident-model rendering once incidents exist

#### Data / schema
- current baseline uses `Monitor.isPublic`
- later work can decide whether public exposure remains a boolean flag or moves to a richer configuration model

#### Tests
- preserve contract tests for `/api/public/status`
- preserve auth-boundary tests so anonymous access remains limited to the intended public route
- extend UI coverage when public-page configuration or incident-model integration grows

#### Docs
- keep README, architecture, topology, and runbook aligned with the current public route and rollout behavior

### Epic S Backlog: Security Hardening Follow-Up

#### Backend
- add dedicated login throttling beyond the generic global limiter
- define and implement server-side session invalidation semantics for logout, password change, role change, and user deletion
- shorten or otherwise explicitly control browser session lifetime
- remove the transitional JWT token body from `/api/auth/login` once compatibility is no longer needed
- remove temporary legacy plaintext agent token compatibility after all agents are confirmed migrated

#### Edge / network
- separate admin/browser and agent/control-plane traffic where feasible
- add edge restriction for admin UI and APIs:
  - IP allowlist
  - Tailscale / WireGuard private admin path
  - VPN / private access
  - Zero Trust access proxy
- restrict `/api/agent/*` to expected source paths or addresses where feasible
- decide whether `/health/runtime` should remain publicly reachable

#### Worker / execution safety
- block or explicitly control checks against:
  - loopback
  - RFC1918 ranges
  - link-local
  - cloud metadata endpoints
- decide whether allowlist or denylist is the long-term model
- document the operational escape hatch for legitimate private-target checks

#### Tests
- add security regression tests for cookie auth behavior
- add auth-boundary tests for SSE after query-token removal
- add tests proving raw API keys are not returned from ordinary read endpoints
- add tests for any SSRF guardrail rules that land

#### Docs
- update architecture and ops docs with the public-exposure threat model
- document recommended edge controls for the production control plane
- document any intentional residual risks that remain

## Suggested Delivery Sequence

This is the recommended implementation order inside the `Now` bucket.

### Sequence 1
- Security Hardening Follow-Up

Reason:
- public exposure changes the threat model immediately
- reduces avoidable risk before additional feature surface is added

### Sequence 2
- Scheduled Maintenance Windows

Reason:
- directly reduces false alert fatigue
- highest operational leverage
- clean prerequisite for incident semantics

### Sequence 3
- Incident Management Lite

Reason:
- gives outages a first-class model
- improves operator UX and future demo value

### Sequence 4
- Public Status Page

Reason:
- highest demo value
- benefits from incident and maintenance concepts already existing

## Delivery Slicing Recommendation

To avoid overloading one release, use this slice order.

### Slice 1
- login/session/API-key hardening

### Slice 2
- one-time maintenance windows

### Slice 3
- recurring maintenance windows

### Slice 4
- incident open/close lifecycle

### Slice 5
- incident timeline + acknowledge

### Slice 6
- public status page using incidents and selected monitors

## Numbered Execution Backlog

This is the concrete task list for the current `Now` roadmap.
It is meant to be used as a lightweight delivery board.

### Completed: Epic C Rich Telegram Notifications

- [x] T001 Define final Telegram message spec for DOWN / RECOVERED / FLAPPING / AGENT OFFLINE
- [x] T002 Choose canonical deep-link source (`APP_BASE_URL` or equivalent setting)
- [x] T003 Add configuration support for operator-facing base URL
- [x] T004 Implement shared Telegram message builder for monitor events
- [x] T005 Inject agent context into monitor event notifications
- [x] T006 Implement dedicated agent-offline Telegram notification format
- [x] T007 Add or update notification settings UI for link/base URL configuration
- [x] T008 Add unit/integration tests for Telegram message variants
- [x] T009 Update notification documentation with examples

### Epic B: Scheduled Maintenance Windows

- [ ] T010 Finalize maintenance scope for v1: monitor-level windows only
- [ ] T011 Add maintenance window data model
- [ ] T012 Implement one-time maintenance window evaluation
- [ ] T013 Implement recurring maintenance window evaluation
- [ ] T014 Make alerting suppression maintenance-aware
- [ ] T015 Define and implement monitor state rendering during maintenance
- [ ] T016 Add maintenance CRUD API
- [ ] T017 Add maintenance management UI
- [ ] T018 Add audit events for maintenance lifecycle
- [ ] T019 Add recurrence/suppression tests
- [ ] T020 Update ops documentation for maintenance behavior

### Epic D: Incident Management Lite

- [ ] T021 Define incident lifecycle and no-duplicate-open rule
- [ ] T022 Add incident schema and incident event schema
- [ ] T023 Implement auto-open on downtime transition
- [ ] T024 Implement auto-close on recovery
- [ ] T025 Record incident timeline events
- [ ] T026 Add acknowledge endpoint and audit event
- [ ] T027 Add incident list API and detail API
- [ ] T028 Add incident list UI
- [ ] T029 Add incident detail UI with timeline
- [ ] T030 Add incident lifecycle and acknowledgement tests
- [ ] T031 Update architecture and runbook docs for incident model

### Epic A: Public Status Page

- [x] T032 Finalize public page data model and public route shape
- [x] T033 Add public visibility configuration for monitors
- [x] T034 Add public status payload endpoint
- [x] T035 Add simple uptime summary aggregation for public payload
- [x] T036 Include recent incidents or recent state changes in public payload
  Current implementation uses a derived hourly incident timeline from check-result buckets; future incident-model integration remains follow-up work.
- [x] T037 Add admin UI for choosing public monitors
- [x] T038 Build unauthenticated public status page UI
- [x] T039 Add public endpoint auth-boundary and contract tests
- [x] T040 Update README and runbook with public page behavior

### Epic S: Security Hardening Follow-Up

- [x] T041 Move browser auth away from `localStorage` and SSE query-token usage
- [x] T042 Hash API keys at rest and stop returning raw API keys from ordinary read endpoints
- [x] T043 Add dedicated login throttling and abuse controls for `/api/auth/login`
- [x] T044 Remove the compatibility JWT body from `/api/auth/login` after the cookie-only flow is fully accepted
- [x] T045 Add server-side session revocation semantics for logout, password change, role change, and user deletion
- [x] T046 Revisit browser session lifetime and rotation policy after revocation design lands
- [x] T047 Split or otherwise narrow admin/browser and agent/control-plane exposure at the edge
- [ ] T048 Add production edge restriction for admin UI and admin APIs
  Preferred practical path for this deployment: move admin access behind Tailscale, with `ADMIN_ALLOWLIST` remaining the lightweight fallback.
- [ ] T049 Restrict `/api/agent/*` to expected source networks or private paths where feasible
  Preferred practical path for this deployment: use `AGENT_ALLOWLIST` for the current public-agent topology; consider Tailscale/WireGuard only if agents are later moved onto a private path.
- [x] T050 Add SSRF guardrails for monitor execution against loopback, RFC1918, link-local, and metadata targets
- [x] T051 Remove legacy plaintext agent-token compatibility after migration verification
- [x] T052 Re-evaluate public exposure of `/health` and `/health/runtime`
  `client` nginx now treats both paths as operationally restricted surfaces behind `RUNTIME_HEALTH_ALLOWLIST`, avoiding the previous misleading public SPA `200` on `/health`.
- [x] T053 Add regression tests for cookie auth, SSE auth boundaries, and non-disclosure of raw keys
  Coverage now includes SSE rejection of API keys, raw-key disclosure only at generation time, and edge-config tests for health-route restriction.
- [x] T054 Update architecture and runbook docs with the current public threat model and recommended edge controls
  Architecture, topology, and runbook docs now treat `/health` and `/health/runtime` as restricted operational endpoints and document the current public-vs-restricted surface split.

## Recommended First Sprint

If work starts immediately, the most pragmatic first sprint is:
- T043-T045
- T047-T050
- T010-T012
- T014-T018

This gives:
- security risk reduction for the now-public control plane
- maintenance-window foundation
- first real alert-suppression behavior
- clear operator-facing value without status-page surface area

## Recommended Second Sprint

- T013-T020
- T021-T026

This gives:
- complete scheduled maintenance behavior
- basic incident lifecycle

## Recommended Third Sprint

- T027-T040

This gives:
- incident UI
- public status page
- demo-ready external surface

## Next

These are the next most valuable product features after the `Now` group lands.

### Baseline Already Landed

These items are no longer backlog candidates in strategic mode because a usable baseline already exists:
- SSL expiry monitoring inside HTTPS monitors
- richer assertions with `contains`, `regex`, `JSON path equals`, and `JSON path contains`
- first-pass agent fleet clarity in the operator UI
- first public status page baseline at `/status`

Strategic follow-up should now focus on growth directions that expand the product category rather than only polishing the current single-operator tool.

### 1. Expanded Check Types

Goal:
- make the product useful for a broader class of operational failures without turning it into a generic observability suite

Why:
- this is the most obvious gap versus strong self-hosted alternatives such as Uptime Kuma and Gatus
- it broadens the product faster than adding more workflow objects
- it strengthens the core monitoring value before more public or multi-user layers are added

Strategic scope:
- TCP checks
- DNS checks
- gRPC health or unary reachability checks
- heartbeat / cron-style push checks
- domain expiry monitoring
- latency / response-time threshold warnings

Out of scope for the first strategic phase:
- browser automation
- full synthetic monitoring
- deep protocol analyzers

### 2. Execution Policies And Multi-Region Monitoring

Goal:
- make remote agents a first-class strategic differentiator instead of just a transport detail

Why:
- this is where the product can differentiate from Uptime Kuma-class tools
- the existing split control plane and agent model already provide the foundation
- multi-location execution is a strong strategic feature without forcing enterprise process layers

Strategic scope:
- agent groups or regions
- per-monitor execution policy:
  - single designated agent
  - all assigned agents
  - majority / quorum semantics
  - fail-open vs fail-closed decision rules
- region-aware result presentation
- location-aware status evaluation

Out of scope for the first strategic phase:
- complex traffic steering
- automatic geo-placement
- advanced scheduler optimization

### 3. Service Model And Status Rollups

Goal:
- lift the product from individual monitors toward service-level understanding

Why:
- incidents, public communication, and grouped health become much clearer when there is a service layer
- this is the minimum useful abstraction above raw monitor lists
- it is more valuable strategically than only adding more per-monitor UX

Strategic scope:
- services or groups as first-class entities
- attach monitors to a service
- service health rollups from monitor states
- service summaries in operator UI
- public status rendering at the service level

Out of scope for the first strategic phase:
- CMDB behavior
- ownership trees
- dependency graphs with advanced graph logic

### 4. Incident Management And Communication

Goal:
- move from raw events into coherent outage lifecycle and communication

Why:
- this is the strategic layer that makes status pages, alerts, and service views feel like one product
- it improves both internal operations and external communication
- it is a natural second layer after service rollups exist

Strategic scope:
- incident objects and lifecycle
- incident updates
- service-linked incidents
- public incident communication on status pages
- maintenance and incident interplay

Out of scope for the first strategic phase:
- on-call scheduling
- postmortem tooling
- escalation policies comparable to PagerDuty

### 5. Public Status Pages V2

Goal:
- grow the public surface from one useful page into a configurable but still compact external communication layer

Why:
- the baseline page is already shipped
- the next strategic step is not “more polish” but stronger information architecture
- this becomes much more compelling once services and incidents exist

Strategic scope:
- multiple public pages
- page-level monitor or service selection
- public incidents and maintenance visibility
- configurable public wording and lightweight branding
- stable public slugs per page

Out of scope for the first strategic phase:
- per-customer portals
- white-label productization
- custom domain automation

### 6. Stable Integration Surface

Goal:
- make the product programmable and easier to embed in larger infrastructure workflows

Why:
- strategic growth requires something more stable than internal UI-only flows
- this increases product leverage without bloating the main operator UX
- it creates a cleaner path for import/export, automation, and third-party tooling

Strategic scope:
- stable public/admin API contracts
- outbound generic webhooks
- config export/import
- push-style integrations where appropriate

Out of scope for the first strategic phase:
- full Terraform ecosystem
- SDK zoo in many languages
- large plugin platform

### 7. Lightweight Runtime Observability History

Goal:
- preserve short-term internal control-plane history without introducing a full metrics platform

Why:
- live `/health/runtime` is useful for current state, but does not answer "what happened recently"
- operators eventually benefit from seeing short history for retention churn, SSE reconnect bursts, and background-loop anomalies
- this adds observability value without turning the product into a generic monitoring stack

Strategic scope:
- recent retention run history
- recent worker-loop summaries
- recent agent/browser SSE churn events
- recent agent-offline-monitor run history
- compact recent-events payload surfaced through internal runtime diagnostics

Out of scope for the first strategic phase:
- Prometheus or OpenTelemetry stack adoption
- long-term time-series storage
- dashboards and graphing suites
- per-request API metrics across the whole product

## Next: Numbered Strategic Backlog

These tasks extend the strategic roadmap beyond the current `Now` block.

### Epic X: Expanded Check Types

- [ ] T055 Add TCP check model, checker support, and UI
- [ ] T056 Add DNS check model, checker support, and UI
- [ ] T057 Add gRPC health or unary probe support
- [ ] T058 Add heartbeat / push monitor type for cron and job-style workflows
- [ ] T059 Add domain expiry monitoring
- [ ] T060 Add response-time threshold warnings and visibility
- [ ] T061 Add contract and persistence tests for the new check types
- [ ] T062 Update architecture and runbook docs for the expanded check matrix

Strategic priority inside this epic:
1. `T055` TCP checks
2. `T056` DNS checks
3. `T057` gRPC health or unary probe support

Strategic note from competitor review:
- do not expand check types just to match Uptime Kuma breadth
- prefer the narrow sequence above unless there is a concrete use case
- real-browser or synthetic browser checks belong later, after the product proves clear value from the simpler check types first

### Epic E: Execution Policies And Multi-Region Monitoring

Minimal version taken into lean mode on 2026-12-03 (PI-35): a monitor can
list extra executors and is DOWN only when it fails from all live ones
(`docs/architecture/system-overview.md`, "Monitors With Several Executors").
Not done from this epic: groups/regions, policy choice, per-region UI.

- [ ] T063 Add agent grouping or region model
- [ ] T064 Add per-monitor execution policy model
- [ ] T065 Extend jobs payloads and scheduler logic for multi-agent execution
- [ ] T066 Define status semantics for quorum / majority / any-region failure
- [ ] T067 Show per-region execution results in the operator UI
- [ ] T068 Add tests for execution-policy evaluation and duplicate-result handling
- [ ] T069 Update architecture docs for multi-region execution semantics

### Epic G: Service Model And Status Rollups

- [ ] T070 Add service/group data model
- [ ] T071 Allow attaching monitors to a service
- [ ] T072 Implement service health rollup logic
- [ ] T073 Show service summaries and drill-down in the operator UI
- [ ] T074 Expose service-level state in public payloads when enabled
- [ ] T075 Add tests for rollup semantics and service rendering
- [ ] T076 Update docs for the service abstraction and rollout impact

Strategic note:
- this is the preferred path for a future `service view`
- keep the first phase light: grouping, rollups, and drill-down
- do not let it turn into a heavy incident/process layer before the grouped view itself proves useful

### Epic I: Incident Management And Communication

- [ ] T077 Add incident objects linked to monitors and services
- [ ] T078 Implement incident updates and timeline entries
- [ ] T079 Add service-linked incident rendering in the operator UI
- [ ] T080 Expose public incident summaries on status pages
- [ ] T081 Define maintenance/incident interaction semantics
- [ ] T082 Add tests for incident lifecycle, updates, and public exposure
- [ ] T083 Update architecture, product, and runbook docs for incident communication

### Epic P: Public Status Pages V2

- [ ] T084 Add multiple public page model and stable slug support
- [ ] T085 Allow page-level monitor or service selection
- [ ] T086 Show incidents and maintenance on page-level public views
- [ ] T087 Add lightweight branding and wording controls
- [ ] T088 Add public-page management UI
- [ ] T089 Add auth-boundary and contract tests for multi-page public payloads
- [ ] T090 Update README and runbook for the expanded public surface

### Epic N: Stable Integration Surface

- [ ] T091 Define stable API surface boundaries and versioning expectations
- [ ] T092 Add outbound generic webhooks for monitor and incident events
- [ ] T093 Add config export/import for monitors, services, and public-page settings
- [ ] T094 Add tests for integration contracts and payload stability
- [ ] T095 Document stable integration guarantees and non-guarantees

### Epic O: Lightweight Runtime Observability History

- [ ] T096 Define a compact recent-events model for internal runtime telemetry
- [ ] T097 Add recent retention and agent-offline-monitor run history to runtime diagnostics
- [ ] T098 Add recent worker-loop and SSE churn history to runtime diagnostics
- [ ] T099 Add tests for recent-history bounds, reset behavior, and payload shape
- [ ] T100 Document what runtime history is and is not intended to replace

## Strategic Sequencing Recommendation

Recommended order after the current `Now` block:

### Sequence A
- Expanded Check Types

Reason:
- expands core monitoring value fastest
- closes the most obvious product-category gaps

### Sequence B
- Execution Policies And Multi-Region Monitoring

Reason:
- deepens the strongest structural differentiator already present in the product
- builds on the existing remote-agent foundation

### Sequence C
- Service Model And Status Rollups

Reason:
- makes the product easier to reason about at larger scale
- prepares public and incident layers to feel coherent

### Sequence D
- Incident Management And Communication

Reason:
- gives the product a stronger operational narrative once service and execution semantics are in place

### Sequence E
- Public Status Pages V2

Reason:
- public-facing growth benefits most once services and incidents exist

### Sequence F
- Stable Integration Surface

Reason:
- valuable throughout, but easiest to stabilize after the higher-level product model becomes clearer

### Sequence G
- Lightweight Runtime Observability History

Reason:
- useful once the product has more moving pieces and more than one operator occasionally needs recent internal context
- should stay deliberately lighter than a full metrics stack and can land after the higher-value product layers above

## Competitive Filter

Recent comparison against Uptime Kuma reinforces this strategic rule:
- do not compete on generic breadth where Uptime Kuma is already strong
- prefer strategic work that strengthens the repository's own differentiators:
  - remote-agent execution
  - future execution policies
  - service rollups
  - lean operator clarity

Implication for roadmap interpretation:
- `TCP` and `DNS` are still worth building
- lightweight `service view` is still worth building
- `Public Status Pages V2` should remain narrower than a full attempt to match Kuma's public-surface breadth
- real-browser checks are a valid long-term strategic idea, but not an immediate roadmap promotion

## Later

These are valid future directions, but not immediate priorities.

### 1. Lightweight Host / Service Context

Goal:
- preserve just enough infrastructure memory to answer “what runs where”

Important boundary:
- this is support-layer context for monitoring
- it is not a separate infrastructure inventory platform

Possible scope:
- host card
- provider
- geo region
- SSH alias
- notes
- linked agent
- linked monitors

### 2. More Alert Channels

Likely additions:
- email / SMTP
- Slack webhook
- Discord webhook
- generic webhook

### 3. Better Reporting

Possible scope:
- weekly summaries
- monthly summaries
- monitor export
- simple uptime summaries

Note:
- formal SLA reporting is intentionally not near-term

### 4. Broader Check Types

Possible scope:
- DNS deeper checks
- domain expiry
- more advanced auth flows
- richer synthetic-style multi-step checks

## Not Doing Now

These are explicitly not current priorities.

### 1. Full SLA Reporting

Reason:
- too much product and reporting complexity for current stage

### 2. Multi-Tenant / Workspace Platform

Reason:
- the product is currently for single-operator use and internal demo

### 3. Advanced RBAC

Reason:
- current `ADMIN / VIEWER` model is sufficient for now

### 4. Telegram Bot Console

Reason:
- Telegram is valuable as a notification surface now
- a control console adds complexity and product surface too early

### 5. Full Inventory / CMDB Product

Reason:
- monitoring remains the primary product
- operational context should stay lightweight and supportive

### 6. Heavy Browser Synthetic Monitoring

Reason:
- not the right cost/complexity tradeoff yet

## Prioritization Principles

When choosing what to build next, prefer features that:
- improve operator clarity during incidents
- improve demo value without fake polish
- make monitoring more trustworthy
- avoid large architectural rewrites
- keep the product compact
- have a clear reason to exist after competitor review

Avoid features that:
- create large operational burden
- require enterprise process before there is demand
- turn the product into a second unrelated product
- duplicate strong existing open-source tools without a clear differentiator

## Current Suggested Build Order

1. Security hardening follow-up
2. Scheduled maintenance windows
3. Incident management lite
4. Public status page
5. Expanded check types
6. Execution policies and multi-region monitoring
7. Service model and status rollups
8. Incident management and communication
9. Public status pages V2
10. Stable integration surface
11. Lightweight host/service context
