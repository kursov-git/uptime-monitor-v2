//! Native Rust port of the uptime-monitor-v2 remote agent.
//!
//! Parity reference (TypeScript, still the canonical implementation):
//! - `apps/agent/src/{config,agentProtocol,index}.ts` -> [`config`], [`protocol`], [`runtime`]
//! - `packages/checker/src/*.ts` -> [`checker`]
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

/// Version reported in heartbeats. Must equal `CURRENT_AGENT_VERSION` in
/// `packages/shared/src/index.ts`: the UI marks any other value as outdated.
pub const AGENT_PROTOCOL_VERSION: &str = "1.0.0";

/// Installs the process-wide rustls crypto provider (ring). Safe to call more than once.
pub fn install_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}
