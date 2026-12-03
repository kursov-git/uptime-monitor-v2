//! Native Rust port of the uptime-monitor-v2 remote agent.
//!
//! Parity reference (TypeScript, still the canonical implementation):
//! - `apps/agent/src/{config,agentProtocol,index}.ts` -> [`config`], [`protocol`], [`runtime`]
//! - `packages/checker/src/*.ts` -> [`checker`]
//!
//! The TypeScript sources named in this crate's comments (`packages/checker`,
//! `apps/agent`) were removed (2026-12-03, PI-34); they remain in git history.
//!
//! Every intentional difference from the TypeScript behaviour is listed in
//! `apps/agent-rs/README.md` ("Known differences").

pub mod checker;
pub mod config;
pub mod crypto;
pub mod jsfmt;
pub mod jsjson;
pub mod protocol;
pub mod runtime;

/// Agent build version (crate version), reported as `agentVersion` in
/// heartbeats. Must equal `CURRENT_AGENT_VERSION` in
/// `packages/shared/src/index.ts`: the UI marks any other value as outdated
/// (asserted by `tests/parity_fixtures.rs`).
pub const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// `/api/agent/*` protocol version; unchanged by agent releases that keep
/// the wire contract (`docs/architecture/agent-protocol-compatibility.md`).
pub const AGENT_PROTOCOL_VERSION: &str = "1.0.0";

/// Installs the process-wide rustls crypto provider (ring). Safe to call more than once.
pub fn install_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}
