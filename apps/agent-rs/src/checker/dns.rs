//! DNS record check. Parity: `performDnsCheck` in `packages/checker/src/index.ts`
//! (`dns.resolve(hostname, recordType)`: plain DNS query, no hosts file, no
//! search domains, no cache).

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Instant;

use hickory_resolver::config::{NameServerConfig, Protocol, ResolverConfig, ResolverOpts};
use hickory_resolver::error::{ResolveError, ResolveErrorKind};
use hickory_resolver::proto::op::ResponseCode;
use hickory_resolver::proto::rr::{RData, RecordType};
use hickory_resolver::{Name, TokioAsyncResolver};
use url::Url;

use super::{CheckInput, CheckResult};

#[derive(Clone)]
pub struct DnsResolver {
    inner: Result<Arc<TokioAsyncResolver>, String>,
}

fn resolver_opts() -> ResolverOpts {
    let mut opts = ResolverOpts::default();
    opts.cache_size = 0;
    opts.use_hosts_file = false;
    opts.ndots = 0;
    opts.preserve_intermediates = true;
    opts
}

impl DnsResolver {
    /// Name servers from /etc/resolv.conf, as c-ares does for `dns.resolve`.
    pub fn system() -> Self {
        let inner = hickory_resolver::system_conf::read_system_conf()
            .map(|(config, _)| Arc::new(TokioAsyncResolver::tokio(config, resolver_opts())))
            .map_err(|e| format!("cannot read DNS configuration: {e}"));
        Self { inner }
    }

    /// Test hook: a single UDP name server.
    pub fn with_nameserver(addr: SocketAddr) -> Self {
        let mut config = ResolverConfig::new();
        config.add_name_server(NameServerConfig::new(addr, Protocol::Udp));
        Self {
            inner: Ok(Arc::new(TokioAsyncResolver::tokio(config, resolver_opts()))),
        }
    }
}

const SUPPORTED: [&str; 6] = ["A", "AAAA", "CNAME", "MX", "TXT", "NS"];

/// Parity: `normalizeDnsRecordType`.
pub fn normalize_dns_record_type(value: &str) -> &'static str {
    let upper = if value.is_empty() {
        "A".to_string()
    } else {
        value.to_uppercase()
    };
    SUPPORTED
        .iter()
        .find(|t| **t == upper)
        .copied()
        .unwrap_or("A")
}

/// c-ares query name used in Node error messages (`queryA`, `queryMx`, ...).
fn query_name(record_type: &str) -> &'static str {
    match record_type {
        "AAAA" => "queryAaaa",
        "CNAME" => "queryCname",
        "MX" => "queryMx",
        "TXT" => "queryTxt",
        "NS" => "queryNs",
        _ => "queryA",
    }
}

fn error_code(err: &ResolveError) -> &'static str {
    match err.kind() {
        ResolveErrorKind::NoRecordsFound { response_code, .. } => match *response_code {
            ResponseCode::NXDomain => "ENOTFOUND",
            ResponseCode::NoError => "ENODATA",
            ResponseCode::ServFail => "ESERVFAIL",
            ResponseCode::Refused => "EREFUSED",
            ResponseCode::FormErr => "EFORMERR",
            ResponseCode::NotImp => "ENOTIMP",
            _ => "EBADRESP",
        },
        ResolveErrorKind::Timeout => "ETIMEOUT",
        ResolveErrorKind::Io(_) => "ECONNREFUSED",
        _ => "EBADRESP",
    }
}

fn trim_dot(name: &Name) -> String {
    let s = name.to_string();
    s.strip_suffix('.').map(str::to_string).unwrap_or(s)
}

/// Parity: `normalizeDnsAnswer`.
fn answer_text(rdata: &RData) -> Option<String> {
    Some(match rdata {
        RData::A(a) => a.0.to_string(),
        RData::AAAA(a) => a.0.to_string(),
        RData::CNAME(c) => trim_dot(&c.0),
        RData::NS(n) => trim_dot(&n.0),
        RData::MX(mx) => format!("{} {}", mx.preference(), trim_dot(mx.exchange())),
        RData::TXT(txt) => txt
            .iter()
            .map(|chunk| String::from_utf8_lossy(chunk))
            .collect::<String>(),
        _ => return None,
    })
}

pub async fn resolve_records(
    resolver: &DnsResolver,
    hostname: &str,
    record_type: &'static str,
) -> Result<Vec<String>, String> {
    let resolver = resolver.inner.as_ref().map_err(|e| e.clone())?;
    let rtype: RecordType = record_type.parse().expect("supported record type");
    let fail = |code: &str| format!("{} {} {}", query_name(record_type), code, hostname);
    let mut name = Name::from_utf8(hostname).map_err(|_| fail("EBADNAME"))?;
    name.set_fqdn(true);
    let lookup = resolver
        .lookup(name, rtype)
        .await
        .map_err(|e| fail(error_code(&e)))?;
    Ok(lookup
        .record_iter()
        .filter(|r| r.record_type() == rtype)
        .filter_map(|r| r.data().and_then(answer_text))
        .collect())
}

pub async fn perform_dns_check(
    resolver: &DnsResolver,
    input: &CheckInput,
    start: Instant,
) -> Result<CheckResult, String> {
    let parsed = Url::parse(&input.url).map_err(|_| "Invalid URL".to_string())?;
    let hostname = parsed.host_str().unwrap_or("").to_string();
    let record_type = normalize_dns_record_type(&input.dns_record_type);
    let answers = resolve_records(resolver, &hostname, record_type).await?;

    if answers.is_empty() {
        return Ok(CheckResult {
            is_up: false,
            response_time_ms: start.elapsed().as_millis() as u64,
            status_code: None,
            error: Some(format!("No {record_type} records returned")),
            ssl: None,
        });
    }

    let expected = input
        .expected_body
        .as_deref()
        .map(crate::jsfmt::js_trim)
        .filter(|s| !s.is_empty());
    let error = match expected {
        Some(exp) if !answers.iter().any(|a| a.contains(exp)) => Some(format!(
            "DNS answer does not contain: {exp} ({})",
            answers.join(" | ")
        )),
        _ => None,
    };

    Ok(CheckResult {
        is_up: error.is_none(),
        response_time_ms: start.elapsed().as_millis() as u64,
        status_code: None,
        error,
        ssl: None,
    })
}
