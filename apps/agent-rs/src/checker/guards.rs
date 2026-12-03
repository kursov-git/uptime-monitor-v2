//! SSRF target filter. Ported from `packages/checker/src/targetGuards.ts`.
//!
//! One deliberate difference: bracketed IPv6 literals in URLs (`http://[::1]/`)
//! are checked as addresses. The TS guard passes `"[::1]"` to `net.isIP`, which
//! returns 0, and the lookup of the bracketed string fails silently, so TS lets
//! them through. That is a gap, not a contract; the Rust guard is stricter.

use std::future::Future;
use std::io;
use std::net::{IpAddr, Ipv6Addr};
use std::pin::Pin;

use url::{Host, Url};

pub type LookupFuture = Pin<Box<dyn Future<Output = io::Result<Vec<IpAddr>>> + Send>>;

/// Hostname resolution used by the guard (`dns.lookup(host, {all: true})`).
pub trait HostLookup: Send + Sync {
    fn lookup(&self, host: &str) -> LookupFuture;
}

/// getaddrinfo via tokio, the same libc path Node's `dns.lookup` uses.
pub struct SystemLookup;

impl HostLookup for SystemLookup {
    fn lookup(&self, host: &str) -> LookupFuture {
        let host = host.to_string();
        Box::pin(async move {
            let addrs = tokio::net::lookup_host((host.as_str(), 0)).await?;
            Ok(addrs.map(|a| a.ip()).collect())
        })
    }
}

fn normalize_hostname(hostname: &str) -> String {
    hostname
        .trim()
        .to_lowercase()
        .trim_end_matches('.')
        .to_string()
}

fn ipv6_reason(addr: &Ipv6Addr) -> Option<&'static str> {
    if let Some(v4) = addr.to_ipv4_mapped() {
        return ipv4_reason(&v4.to_string());
    }
    // Same string-prefix rules as TS, applied to the canonical (RFC 5952) form.
    let normalized = addr.to_string();
    if normalized == "::1" {
        return Some("loopback");
    }
    if normalized == "::" {
        return Some("link-local");
    }
    if ["fe8", "fe9", "fea", "feb"]
        .iter()
        .any(|p| normalized.starts_with(p))
    {
        return Some("link-local");
    }
    if normalized.starts_with("fc") || normalized.starts_with("fd") {
        return Some("rfc4193-private");
    }
    None
}

fn ipv4_reason(address: &str) -> Option<&'static str> {
    let octets: Vec<u8> = address
        .split('.')
        .map(|p| p.parse::<u8>())
        .collect::<Result<_, _>>()
        .ok()?;
    if octets.len() != 4 {
        return None;
    }
    let (first, second) = (octets[0], octets[1]);
    if first == 127 {
        return Some("loopback");
    }
    if first == 10
        || (first == 172 && (16..=31).contains(&second))
        || (first == 192 && second == 168)
    {
        return Some("rfc1918-private");
    }
    if first == 169 && second == 254 {
        return Some(if address == "169.254.169.254" {
            "metadata"
        } else {
            "link-local"
        });
    }
    None
}

/// Parity: `getBlockedAddressReason(address)`; `address` is a textual IP.
pub fn blocked_address_reason(address: &str) -> Option<&'static str> {
    let lower = address.to_lowercase();
    if let Some(mapped) = lower.strip_prefix("::ffff:") {
        return blocked_address_reason(mapped);
    }
    // Node's net.isIP accepts an IPv6 zone index ("fe80::1%eth0").
    let without_zone = lower.split('%').next().unwrap_or("");
    match without_zone.parse::<IpAddr>() {
        Ok(IpAddr::V4(_)) => ipv4_reason(without_zone),
        Ok(IpAddr::V6(v6)) => ipv6_reason(&v6),
        Err(_) => None,
    }
}

/// Parity: `getBlockedHostnameReason(hostname)`.
pub fn blocked_hostname_reason(hostname: &str) -> Option<&'static str> {
    let normalized = normalize_hostname(hostname);
    if normalized.is_empty() {
        return None;
    }
    if normalized == "localhost" || normalized.ends_with(".localhost") {
        return Some("loopback");
    }
    if normalized == "metadata.google.internal" {
        return Some("metadata");
    }
    blocked_address_reason(&normalized)
}

/// Parity: `getBlockedTargetReasonFromUrl(url, {allowPrivateTargets})`.
pub fn blocked_target_reason_from_url(
    url: &str,
    allow_private_targets: bool,
) -> Result<Option<&'static str>, String> {
    if allow_private_targets {
        return Ok(None);
    }
    let parsed = Url::parse(url).map_err(|_| "Invalid URL".to_string())?;
    Ok(url_host_reason(&parsed))
}

/// Blocked-host reason for a parsed URL (hostname or IP literal); also the
/// redirect-hop check of the HTTP client.
pub fn url_host_reason(parsed: &Url) -> Option<&'static str> {
    match parsed.host() {
        Some(Host::Ipv6(v6)) => ipv6_reason(&v6),
        Some(Host::Ipv4(v4)) => blocked_hostname_reason(&v4.to_string()),
        Some(Host::Domain(d)) => blocked_hostname_reason(d),
        None => None,
    }
}

fn is_ip(host: &str) -> bool {
    host.split('%')
        .next()
        .unwrap_or("")
        .parse::<IpAddr>()
        .is_ok()
}

/// Parity: `assertSafeCheckTargets(targets, {allowPrivateTargets, lookup})`.
/// Returns the TS error message on rejection.
pub async fn assert_safe_check_targets(
    targets: &[(&str, Option<&str>)],
    allow_private_targets: bool,
    lookup: &dyn HostLookup,
) -> Result<(), String> {
    if allow_private_targets {
        return Ok(());
    }
    for (label, url) in targets {
        let Some(url) = url.filter(|u| !u.is_empty()) else {
            continue;
        };
        let parsed = Url::parse(url).map_err(|_| "Invalid URL".to_string())?;
        if let Some(reason) = url_host_reason(&parsed) {
            return Err(format!("{label} target is not allowed: {reason}"));
        }
        let hostname = match parsed.host() {
            Some(Host::Domain(d)) => d.to_string(),
            // IP literals were fully checked above.
            Some(Host::Ipv4(_)) | Some(Host::Ipv6(_)) => continue,
            None => String::new(),
        };
        if is_ip(&hostname) {
            continue;
        }
        // Lookup failures are ignored, as in TS: the check itself will fail later.
        if let Ok(addresses) = lookup.lookup(&hostname).await {
            for address in addresses {
                let text = address.to_string();
                if let Some(reason) = blocked_address_reason(&text) {
                    return Err(format!(
                        "{label} target resolves to a disallowed address: {text} ({reason})"
                    ));
                }
            }
        }
    }
    Ok(())
}
