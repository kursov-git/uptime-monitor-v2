//! TCP connect check. Parity: `performTcpCheck` in `packages/checker/src/index.ts`.

use std::time::{Duration, Instant};

use url::Url;

use super::netutil;
use super::{CheckInput, CheckResult};
use crate::jsfmt;

pub async fn perform_tcp_check(input: &CheckInput, start: Instant) -> Result<CheckResult, String> {
    let parsed = Url::parse(&input.url).map_err(|_| "Invalid URL".to_string())?;
    let host = netutil::socket_host(&parsed);
    // `new URL().port` is empty for a scheme's default port, as in TS.
    let port = parsed.port();
    let (false, Some(port)) = (host.is_empty(), port) else {
        return Err("TCP target must include a host and port".into());
    };

    let connect = netutil::connect(&host, port, input.allow_private_targets);
    let stream = match input.timeout_ms() {
        Some(ms) => match tokio::time::timeout(Duration::from_millis(ms), connect).await {
            Ok(r) => r?,
            Err(_) => {
                return Err(format!(
                    "TCP connect timed out after {}s",
                    jsfmt::number_to_string(input.timeout_seconds)
                ))
            }
        },
        None => connect.await?,
    };
    drop(stream); // socket.end()

    Ok(CheckResult {
        is_up: true,
        response_time_ms: start.elapsed().as_millis() as u64,
        status_code: None,
        error: None,
        ssl: None,
    })
}
