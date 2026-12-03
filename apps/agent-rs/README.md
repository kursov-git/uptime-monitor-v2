# uptime-agent-rs — native Rust remote agent

The remote agent of uptime-monitor-v2: one static binary that speaks the
`/api/agent/*` protocol and runs HTTP/TCP/DNS checks, without Node.js or
Docker. Target: small VPS and Raspberry Pi hosts.

Status (2026-12-03): the only agent. Runs on `retzor-nl` (since 2026-12-01)
and `ruvdsekb` (since 2026-12-02), and on the control-plane host `uptime-main`
for monitors without an agent (since 2026-12-03, `BUILTIN_AGENT_ID`; `systemd`
service per `docs/operations/agent-deployment-kit.md`); release binaries come from GitHub
releases `agent-rs-v<version>` (`.github/workflows/agent-rs-release.yml`).

Decision (owner, 2026-12-02 / 2026-12-03): the remote agent is Rust only. It
started as a parity port of the TypeScript agent (`apps/agent`, removed on
2026-12-02 after `ruvdsekb` switched; see git history for it). Under PI-34, the
same binary also runs on the control-plane host for `agentId = null` monitors
(`BUILTIN_AGENT_ID`), and the server's builtin worker together with the TS
checker (`packages/checker`) and the differential test against it were removed
on 2026-12-03 (owner decision, soak waived). This crate is now the only check
implementation; the parity fixtures in `tests/fixtures/parity/` pin the
behaviour carried over from the TS checker, and the list below records where
it deliberately differs from it.

`src/jsjson.rs` and `src/jsfmt.rs` stay: they reproduce how the TS checker read
JSON bodies, matched regexes and printed values, so existing monitors' body
assertions and error texts keep their meaning. Removing them is a behaviour
change for configured monitors, not a cleanup.

Version: the crate version is the agent version reported as `agentVersion`; it
must equal `CURRENT_AGENT_VERSION` in `packages/shared` and
`client/src/lib/agentsView.ts` (tests assert both). Release: bump all three,
merge, then push the tag `agent-rs-v<version>`.

## Layout and parity map

| Rust | TypeScript origin (removed; git history before 2026-12-02 for the agent, 2026-12-03 for the checker) |
|---|---|
| `src/config.rs` | `apps/agent/src/config.ts` (removed) |
| `src/protocol.rs`, `src/crypto.rs` | `apps/agent/src/agentProtocol.ts` (removed) |
| `src/runtime.rs`, `src/main.rs` | `apps/agent/src/index.ts` (removed) |
| `src/checker/mod.rs`, `http.rs`, `tcp.rs`, `dns.rs` | `packages/checker/src/index.ts` (+ axios, axios-retry, follow-redirects, tough-cookie behaviour) |
| `src/checker/body.rs` | `packages/checker/src/bodyAssertions.ts` |
| `src/checker/ssl.rs` | `packages/checker/src/sslSnapshot.ts` |
| `src/checker/guards.rs` | `packages/checker/src/targetGuards.ts` |
| `src/jsjson.rs`, `src/jsfmt.rs` | JS `JSON.parse` / `JSON.stringify` / `String()` on UTF-16 strings, `RegExp` matching on code units, `Number#toString` / `parseInt` / `Number()` |

A change to the agent protocol or checker behaviour lands in both
implementations, together with the shared parity fixtures (below).

## Configuration

Environment only, same variables and validation as the TS agent:
`MAIN_SERVER_URL`, `AGENT_TOKEN` (required); `AGENT_HTTP_TIMEOUT_MS` (7000),
`AGENT_BUFFER_MAX` (200), `AGENT_RESULT_MAX_BATCH` (50),
`AGENT_MAX_CONCURRENCY` (6), `ALLOW_PRIVATE_MONITOR_TARGETS` (exactly `true`
enables), `ENCRYPTION_KEY_<N>` / `ENCRYPTION_KEY` (64 hex chars). Invalid
config or a failed initial `GET /api/agent/jobs` exits with code 1;
`SIGTERM`/`SIGINT` flush queued results and exit 0. Heartbeats report
`agentVersion: "1.0.0"` (the UI marks any other value as outdated).

## Build

```bash
cargo build --release                         # host target, glibc
scripts/build-release.sh                      # static musl, host arch -> dist/<arch>/
scripts/build-release.sh aarch64 x86_64       # needs a C compiler per arch (ring)
```

`rustls` uses `ring`, which compiles C. A native build needs only the host
`gcc`. A cross build needs `cargo-zigbuild` + zig, an `<arch>-linux-musl-gcc`,
or `CC_<triple>`; pi2 has none of these for x86_64, so x86_64 binaries come from
an x86_64 host or from the `agent-rs` CI job (artifact `uptime-agent-rs-x86_64`).

## Tests

```bash
cargo test                                            # unit, fixtures, local servers, binary e2e
AGENT_BIN=dist/aarch64/uptime-agent-rs cargo test --test runtime_mock -- --nocapture
```

- `tests/parity_fixtures.rs` — the check fixtures in `tests/fixtures/parity/`
  (moved from `packages/checker`, which asserted the same files) and the protocol fixtures in `tests/fixtures/agent-protocol.json`;
  also that the crate version equals `CURRENT_AGENT_VERSION`.
- `tests/checker_local.rs` — HTTP/TCP/DNS/TLS checks against local servers
  (auth flows, cookie jar, redirects, retries and their timeout budget, gzip,
  certificate snapshots, DNS records from a local UDP server).
- `tests/ts_differential.rs` (removed 2026-12-03 with the TS checker) ran 64
  scenarios through both checkers and compared results, requests and retry timing.
- `tests/runtime_mock.rs`, `tests/runtime_limits.rs` — the binary against a mock
  control plane: jobs, SSE resync with `Last-Event-ID`, 503 backoff, heartbeat
  `RESYNC_JOBS`, batched results with failed POSTs retained, encrypted auth
  payload, concurrency cap, buffer overflow, SIGTERM flush, exit codes, RSS.
  Before its removal the TS agent passed the same test via `AGENT_BIN`.

## Measured (pi2, aarch64, 2026-11-29)

| | Rust (static musl release) | TS agent (`node apps/agent/dist`) |
|---|---|---|
| Binary / install size | 3.4 MB, no runtime deps | Node.js 20 + node_modules |
| RSS in `runtime_mock` (2–3 jobs, 1 s interval) | VmHWM 2.7–2.8 MB | VmRSS 86–94 MB, VmHWM 119 MB |
| RSS against real local control plane (6 monitors) | 2.7–3.3 MB | not measured |

## Known differences from the TypeScript agent / TS checker

Deliberate; each is either unavoidable or a fix of a TS defect that does not
change the wire contract. Both TS implementations are gone (agent 2026-12-02,
checker 2026-12-03); the list stays as the record of how behaviour changed.

1. **TLS error texts.** rustls cannot tell a self-signed leaf from an unknown
   issuer, so it reports `unable to verify the first certificate` where Node
   says `self-signed certificate`. Expired / not-yet-valid texts match Node;
   hostname-mismatch text is shortened. Retry behaviour is identical.
2. **HTTP connection errors** name the URL host (`connect ECONNREFUSED
   host:port`); Node names the resolved IP. Identical for IP-literal URLs. TCP
   checks name the resolved address like Node.
3. **HTTP timeout** is a total per-attempt deadline; axios uses a socket idle
   timeout, so a response trickling bytes forever passes in TS and fails here.
4. *(No longer a difference since 2026-12-01: the TS checker caps response
   bodies at the same 32 MiB.)*
5. **SSRF guard is stricter for bracketed IPv6 literals** (`http://[::1]/`,
   `[fd00::1]`, `[::ffff:127.0.0.1]`): blocked here, allowed by the TS guard
   (`net.isIP('[::1]') === 0`). Encoded in the fixtures as `expectedRust`.
   Redirect hops and connect-time resolution are guarded the same way in both
   (since 2026-12-01).
6. **Result queue** removes sent items by idempotency key; TS `splice(0, n)`
   can drop unsent results if an overflow happens while a POST is in flight.
7. **Shutdown** waits for an in-flight results POST before the final flush; TS
   can exit mid-POST.
8. **AES-GCM**: IV of 12 or 16 bytes and a 16-byte tag (the server writes 16/16);
   Node accepts other IV lengths. Anything else falls back to the ciphertext,
   as TS does on any decryption failure.
9. **JSON path** names inherited from JS prototypes (`toString`, `constructor`,
   array methods other than `length`) are "not found"; TS resolves them to
   functions and produces odd messages.
10. **Repeated certificate attributes** (several CNs) are joined with `,`; Node
    returns an array, which the server's results schema rejects.
11. **JSON nesting** deeper than 512 levels is treated as text (V8 parses
    deeper). Strings and regexes otherwise follow JS exactly: UTF-16 code
    units, escaped lone surrogates, `1e400` -> Infinity -> `null`, duplicate
    keys (`src/jsjson.rs`).
12. **DNS** uses hickory-resolver with the `/etc/resolv.conf` name servers, no
    hosts file, no search domains, no cache — as c-ares `dns.resolve*`; timeouts
    and retry counts are hickory defaults (5 s × 2), not c-ares'.
13. ~~Response time excludes retries~~ — no longer a difference: since PI-33
    the TS checker used by the builtin worker left out retried HTTP
    attempts and the 1/2/3 s delays (`onRetryOverhead` in
    `packages/checker/src/httpClient.ts`). Rule: `responseTimeMs` = wall time
    minus retried attempts and retry delays, for up and down results.
14. ~~Fixed-rate scheduling~~ — no longer a difference: since PI-33 the builtin
    worker used the same fixed-rate slots (`nextSlot` in the removed `server/src/worker.ts`).
    Rule: checks start every `intervalSeconds` from the planned start; a check
    that overruns skips the missed slots instead of running them in a burst.
15. **Oversized responses are not retried** (since 2026-12-02): a body over
    32 MiB fails the check with code `ERR_RESPONSE_TOO_LARGE` and is not
    downloaded again; axios-retry in the TS checker retries it up to 3 times.

TS behaviours kept on purpose (parity, not endorsement):
- an SSE stream that ends cleanly reconnects immediately, without backoff;
- failed result POSTs are retried only on the next check completion or at shutdown;
- every job resync re-arms all monitor timers;
- an untrusted or expired certificate fails the HTTP check with `ssl: null`
  (axios rejects before the snapshot); the dedicated TLS snapshot path itself
  accepts expired and self-signed certificates;
- `User-Agent: axios/1.13.6` and the other axios default headers are sent, so
  monitored sites see the same client.
