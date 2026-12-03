//! Check engine. Ported from `packages/checker/src/index.ts`.

pub mod body;
pub mod dns;
pub mod guards;
pub mod http;
pub mod netutil;
pub mod ssl;
pub mod tcp;

use std::sync::Arc;
use std::time::{Duration, Instant};

pub use guards::{HostLookup, SystemLookup};
pub use ssl::SslSnapshot;

/// Parity: `PerformCheckInput`. Numbers stay f64 because the TS code runs JS
/// arithmetic on them (`Math.ceil`, `!==` comparisons, NaN propagation).
#[derive(Debug, Clone, PartialEq)]
pub struct CheckInput {
    pub monitor_type: Option<String>,
    pub url: String,
    pub dns_record_type: String,
    pub method: String,
    pub timeout_seconds: f64,
    pub expected_status: f64,
    pub expected_body: Option<String>,
    pub request_body: Option<String>,
    pub body_assertion_type: Option<String>,
    pub body_assertion_path: Option<String>,
    pub headers: Option<String>,
    pub auth_method: String,
    pub auth_url: Option<String>,
    pub auth_payload: Option<String>,
    pub auth_token_regex: Option<String>,
    pub ssl_expiry_enabled: bool,
    pub ssl_expiry_threshold_days: f64,
    pub allow_private_targets: bool,
}

impl CheckInput {
    /// `timeoutSeconds * 1000` as used by axios / socket.setTimeout; `None`
    /// means "no timeout" (JS treats 0 and NaN that way).
    pub fn timeout_ms(&self) -> Option<u64> {
        let ms = self.timeout_seconds * 1000.0;
        if ms.is_finite() && ms > 0.0 {
            Some(ms as u64)
        } else {
            None
        }
    }
}

/// Parity: `PerformCheckResult`.
#[derive(Debug, Clone, PartialEq)]
pub struct CheckResult {
    pub is_up: bool,
    pub response_time_ms: u64,
    pub status_code: Option<u16>,
    pub error: Option<String>,
    pub ssl: Option<SslSnapshot>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MonitorType {
    Http,
    Tcp,
    Dns,
}

fn normalize_monitor_type(t: Option<&str>) -> MonitorType {
    match t {
        Some("TCP") => MonitorType::Tcp,
        Some("DNS") => MonitorType::Dns,
        _ => MonitorType::Http,
    }
}

/// Shared, reusable check engine (one per agent process).
#[derive(Clone)]
pub struct Checker {
    /// Resolver refuses blocked addresses (`allow_private_targets == false`).
    http: reqwest::Client,
    /// No resolver guard (`allow_private_targets == true`).
    http_private: reqwest::Client,
    dns: dns::DnsResolver,
    lookup: Arc<dyn HostLookup>,
}

impl Checker {
    pub fn new() -> Self {
        Self::with_parts(Arc::new(SystemLookup), dns::DnsResolver::system())
    }

    /// Test hook: inject the SSRF-guard lookup and the DNS-check resolver.
    pub fn with_parts(lookup: Arc<dyn HostLookup>, dns: dns::DnsResolver) -> Self {
        Self::with_extra_roots(lookup, dns, &[])
    }

    /// Test hook: additionally trust the given DER root certificates.
    pub fn with_extra_roots(
        lookup: Arc<dyn HostLookup>,
        dns: dns::DnsResolver,
        extra_roots_der: &[Vec<u8>],
    ) -> Self {
        Self {
            http: http::build_client(extra_roots_der, false),
            http_private: http::build_client(extra_roots_der, true),
            dns,
            lookup,
        }
    }

    /// Parity: `performCheck(input)`. Never fails; errors become `is_up: false`.
    pub async fn perform_check(&self, input: &CheckInput) -> CheckResult {
        let start = Instant::now();
        let monitor_type = normalize_monitor_type(input.monitor_type.as_deref());
        // Failed-and-retried HTTP attempts and the delays between them are not
        // part of the reported response time (deliberate difference from the
        // TS agent, see README "Known differences").
        let mut retry_overhead = Duration::ZERO;
        let outcome = self
            .perform_inner(input, monitor_type, start, &mut retry_overhead)
            .await;
        let overhead_ms = retry_overhead.as_millis() as u64;
        match outcome {
            Ok(mut result) => {
                result.response_time_ms = result.response_time_ms.saturating_sub(overhead_ms);
                result
            }
            Err(message) => CheckResult {
                is_up: false,
                response_time_ms: (start.elapsed().as_millis() as u64).saturating_sub(overhead_ms),
                status_code: None,
                error: Some(message),
                ssl: None,
            },
        }
    }

    async fn perform_inner(
        &self,
        input: &CheckInput,
        monitor_type: MonitorType,
        start: Instant,
        retry_overhead: &mut Duration,
    ) -> Result<CheckResult, String> {
        let auth_target = if monitor_type == MonitorType::Http {
            input.auth_url.as_deref()
        } else {
            None
        };
        guards::assert_safe_check_targets(
            &[("primary", Some(input.url.as_str())), ("auth", auth_target)],
            input.allow_private_targets,
            self.lookup.as_ref(),
        )
        .await?;

        match monitor_type {
            MonitorType::Tcp => tcp::perform_tcp_check(input, start).await,
            MonitorType::Dns => dns::perform_dns_check(&self.dns, input, start).await,
            MonitorType::Http => {
                let client = if input.allow_private_targets {
                    &self.http_private
                } else {
                    &self.http
                };
                http::perform_http_check(client, input, start, retry_overhead).await
            }
        }
    }
}

impl Default for Checker {
    fn default() -> Self {
        Self::new()
    }
}
