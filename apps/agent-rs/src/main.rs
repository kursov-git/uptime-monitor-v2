//! `uptime-agent-rs` binary. Parity: `apps/agent/src/index.ts` entry point.
//! Configuration comes only from the environment (see `apps/agent-rs/README.md`).

use tokio::signal::unix::{signal, SignalKind};
use uptime_agent::config::{process_env, read_agent_env};
use uptime_agent::runtime::AgentRuntime;

fn main() {
    if std::env::args()
        .skip(1)
        .any(|a| a == "--version" || a == "-V")
    {
        println!(
            "uptime-agent-rs {} (protocol {})",
            env!("CARGO_PKG_VERSION"),
            uptime_agent::AGENT_PROTOCOL_VERSION
        );
        return;
    }

    uptime_agent::install_crypto_provider();

    let config = match read_agent_env(process_env()) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("Failed to start agent runtime: {e}");
            std::process::exit(1);
        }
    };

    // Single-threaded scheduler keeps RSS low; getaddrinfo runs on a small
    // blocking pool (libuv's default thread pool is 4).
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(8)
        .build()
        .expect("tokio runtime");

    let code = rt.block_on(async move {
        let mut sigterm = signal(SignalKind::terminate()).expect("SIGTERM handler");
        let mut sigint = signal(SignalKind::interrupt()).expect("SIGINT handler");

        let runtime = AgentRuntime::new(config);
        if let Err(e) = runtime.start().await {
            eprintln!("Failed to start agent runtime: {e}");
            return 1;
        }
        let name = tokio::select! {
            _ = sigterm.recv() => "SIGTERM",
            _ = sigint.recv() => "SIGINT",
        };
        runtime.stop(name).await;
        0
    });
    std::process::exit(code);
}
