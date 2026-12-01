//! Node-style network error codes and messages, so results and logs read the
//! same as from the TS agent (`connect ECONNREFUSED 1.2.3.4:443`, ...).

use std::io;
use std::net::SocketAddr;

/// errno -> Node error code for the errors a connect/read can produce.
pub fn errno_code(err: &io::Error) -> &'static str {
    match err.kind() {
        io::ErrorKind::ConnectionRefused => return "ECONNREFUSED",
        io::ErrorKind::ConnectionReset => return "ECONNRESET",
        io::ErrorKind::ConnectionAborted => return "ECONNABORTED",
        io::ErrorKind::TimedOut => return "ETIMEDOUT",
        io::ErrorKind::BrokenPipe => return "EPIPE",
        io::ErrorKind::AddrNotAvailable => return "EADDRNOTAVAIL",
        io::ErrorKind::PermissionDenied => return "EACCES",
        _ => {}
    }
    match err.raw_os_error() {
        Some(101) => "ENETUNREACH",
        Some(113) => "EHOSTUNREACH",
        Some(112) => "EHOSTDOWN",
        Some(100) => "ENETDOWN",
        Some(97) => "EAFNOSUPPORT",
        _ => "EIO",
    }
}

/// getaddrinfo failure as Node reports it (`getaddrinfo ENOTFOUND host`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GaiError {
    pub code: &'static str,
    pub host: String,
}

impl std::fmt::Display for GaiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "getaddrinfo {} {}", self.code, self.host)
    }
}

impl std::error::Error for GaiError {}

impl GaiError {
    /// Node maps EAI_NONAME/EAI_NODATA to ENOTFOUND and keeps EAI_AGAIN.
    pub fn from_io(host: &str, err: &io::Error) -> Self {
        let text = err.to_string();
        let code = if text.contains("Temporary failure") || text.contains("try again") {
            "EAI_AGAIN"
        } else {
            "ENOTFOUND"
        };
        GaiError {
            code,
            host: host.to_string(),
        }
    }
}

/// Resolve `host:port` with getaddrinfo (Node `dns.lookup`).
pub async fn resolve(host: &str, port: u16) -> Result<Vec<SocketAddr>, GaiError> {
    match tokio::net::lookup_host((host, port)).await {
        Ok(addrs) => {
            let addrs: Vec<SocketAddr> = addrs.collect();
            if addrs.is_empty() {
                Err(GaiError {
                    code: "ENOTFOUND",
                    host: host.to_string(),
                })
            } else {
                Ok(addrs)
            }
        }
        Err(e) => Err(GaiError::from_io(host, &e)),
    }
}

/// Error code of an SSRF-guard refusal; never retried.
pub const BLOCKED_TARGET_CODE: &str = "ERR_BLOCKED_TARGET";

/// SSRF-guard refusal at connect or redirect time.
/// Parity: `BlockedTargetError` in `packages/checker/src/targetGuards.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockedTarget(pub String);

impl std::fmt::Display for BlockedTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for BlockedTarget {}

/// Parity: `createGuardedLookup`: refuses a name when any resolved address is
/// blocked. Runs at connect time for every connection a check opens (each
/// redirect hop, TCP, TLS snapshot), so DNS rebinding after the up-front
/// target check and redirects to private names are refused.
pub fn check_resolved(addrs: &[SocketAddr]) -> Result<(), BlockedTarget> {
    for addr in addrs {
        let ip = addr.ip().to_string();
        if let Some(reason) = super::guards::blocked_address_reason(&ip) {
            return Err(BlockedTarget(format!(
                "connection target resolves to a disallowed address: {ip} ({reason})"
            )));
        }
    }
    Ok(())
}

/// Connect to the first reachable address, Node-style error on failure.
/// IP literals skip the lookup (and its guard), as in Node.
pub async fn connect(
    host: &str,
    port: u16,
    allow_private_targets: bool,
) -> Result<tokio::net::TcpStream, String> {
    let addrs = match host.parse::<std::net::IpAddr>() {
        Ok(ip) => vec![SocketAddr::new(ip, port)],
        Err(_) => {
            let addrs = resolve(host, port).await.map_err(|e| e.to_string())?;
            if !allow_private_targets {
                check_resolved(&addrs).map_err(|e| e.0)?;
            }
            addrs
        }
    };
    let mut last_err = None;
    for addr in &addrs {
        match tokio::net::TcpStream::connect(addr).await {
            Ok(stream) => return Ok(stream),
            Err(e) => last_err = Some((addr, e)),
        }
    }
    let (addr, err) = last_err.expect("at least one address");
    Err(format!(
        "connect {} {}",
        errno_code(&err),
        addr_display(addr)
    ))
}

/// Node prints IPv6 peers without brackets: `connect ECONNREFUSED ::1:443`.
pub fn addr_display(addr: &SocketAddr) -> String {
    format!("{}:{}", addr.ip(), addr.port())
}

/// Host for socket APIs: url hosts keep IPv6 brackets, sockets do not.
pub fn socket_host(url: &url::Url) -> String {
    match url.host() {
        Some(url::Host::Ipv6(v6)) => v6.to_string(),
        Some(url::Host::Ipv4(v4)) => v4.to_string(),
        Some(url::Host::Domain(d)) => d.to_string(),
        None => String::new(),
    }
}
