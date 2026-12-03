//! HTTP check. Parity: `performHttpCheck` in `packages/checker/src/index.ts`,
//! including the axios / axios-retry / follow-redirects / cookie-jar behaviour
//! it inherits:
//!
//! - default headers `Accept: application/json, text/plain, */*`,
//!   `User-Agent: axios/1.13.6`, `Accept-Encoding: gzip, compress, deflate, br`;
//!   `Content-Type: application/x-www-form-urlencoded` for POST/PUT/PATCH unless set;
//! - up to 3 retries, delay `n * 1000` ms, the per-attempt timeout shrinking by
//!   the elapsed time and the delay (axios-retry `shouldResetTimeout: false`);
//! - up to 21 redirects (follow-redirects) or none for login POSTs;
//! - one cookie jar per check, shared by the login and main requests;
//! - a fresh connection per request (no keep-alive pool), so
//!   `responseTimeMs` includes connect + TLS like the TS agent.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::jsjson::{self, lossy, JsRegExp, JsValue};
use base64::Engine;
use cookie_store::CookieStore;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::Method;
use url::Url;

use super::body::{evaluate_body_assertion, js_regex, ResponseBody};
use super::netutil::{self, GaiError};
use super::ssl::resolve_ssl_snapshot;
use super::{CheckInput, CheckResult};
use crate::jsfmt;

/// axios' User-Agent, kept so monitored sites see the same client as with the
/// TS agent (WAF allow-lists, UA-based routing).
pub const AXIOS_USER_AGENT: &str = "axios/1.13.6";
const DEFAULT_ACCEPT: &str = "application/json, text/plain, */*";
const DEFAULT_ACCEPT_ENCODING: &str = "gzip, compress, deflate, br";
const MAX_RETRIES: u32 = 3;
const MAX_REDIRECTS: u32 = 21;
/// Response bodies larger than this fail the check instead of exhausting RAM
/// on small hosts. Ported from `MAX_RESPONSE_BYTES` in packages/checker/src/httpClient.ts.
pub const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
/// Error code of a response over `MAX_RESPONSE_BYTES`. Not retried: the same
/// target would be downloaded again up to three times (axios-retry retries it;
/// deliberate difference, README "Known differences").
pub const RESPONSE_TOO_LARGE_CODE: &str = "ERR_RESPONSE_TOO_LARGE";

const SUPPORTED_METHODS: [&str; 10] = [
    "GET", "DELETE", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "PURGE", "LINK", "UNLINK",
];
const IDEMPOTENT_METHODS: [&str; 5] = ["GET", "HEAD", "OPTIONS", "PUT", "DELETE"];
/// `is-retry-allowed` deny list.
const RETRY_DENY_LIST: [&str; 30] = [
    "ENOTFOUND",
    "ENETUNREACH",
    "UNABLE_TO_GET_ISSUER_CERT",
    "UNABLE_TO_GET_CRL",
    "UNABLE_TO_DECRYPT_CERT_SIGNATURE",
    "UNABLE_TO_DECRYPT_CRL_SIGNATURE",
    "UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY",
    "CERT_SIGNATURE_FAILURE",
    "CRL_SIGNATURE_FAILURE",
    "CERT_NOT_YET_VALID",
    "CERT_HAS_EXPIRED",
    "CRL_NOT_YET_VALID",
    "CRL_HAS_EXPIRED",
    "ERROR_IN_CERT_NOT_BEFORE_FIELD",
    "ERROR_IN_CERT_NOT_AFTER_FIELD",
    "ERROR_IN_CRL_LAST_UPDATE_FIELD",
    "ERROR_IN_CRL_NEXT_UPDATE_FIELD",
    "OUT_OF_MEM",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "CERT_CHAIN_TOO_LONG",
    "CERT_REVOKED",
    "INVALID_CA",
    "PATH_LENGTH_EXCEEDED",
    "INVALID_PURPOSE",
    "CERT_UNTRUSTED",
    "CERT_REJECTED",
    "HOSTNAME_MISMATCH",
];

/// getaddrinfo resolver that keeps the failure kind for error mapping and,
/// unless private targets are allowed, refuses names that resolve to blocked
/// addresses (parity: the guarded `lookup` of the TS check client).
struct GaiResolver {
    allow_private_targets: bool,
}

impl reqwest::dns::Resolve for GaiResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        let allow_private_targets = self.allow_private_targets;
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = netutil::resolve(&host, 0)
                .await
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?;
            if !allow_private_targets {
                netutil::check_resolved(&addrs)
                    .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?;
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// One client for all checks: redirects, cookies and timeouts are handled
/// per request here; pooling is off so every request opens a new connection.
/// `extra_roots_der` is a test hook (local CA); production passes none and
/// trusts the bundled Mozilla roots, like Node's bundled CA store.
/// `allow_private_targets` selects the resolver guard; the checker keeps one
/// client of each kind.
pub fn build_client(extra_roots_der: &[Vec<u8>], allow_private_targets: bool) -> reqwest::Client {
    let mut builder = reqwest::Client::builder();
    for der in extra_roots_der {
        builder = builder.add_root_certificate(
            reqwest::Certificate::from_der(der).expect("valid DER certificate"),
        );
    }
    builder
        .use_rustls_tls()
        .tls_info(true)
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(0)
        .dns_resolver(Arc::new(GaiResolver {
            allow_private_targets,
        }))
        .http1_only()
        .build()
        .expect("static reqwest client configuration")
}

#[derive(Debug, Clone, PartialEq)]
pub struct HttpError {
    pub code: Option<String>,
    pub message: String,
    /// Thrown before axios has a request config (e.g. `new URL()` on the
    /// initial URL): axios-retry sees `!error.config` and never retries it.
    pub before_config: bool,
}

impl HttpError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: Some(code.to_string()),
            message: message.into(),
            before_config: false,
        }
    }
}

/// Request data as axios sees it before `transformRequest`.
#[derive(Debug, Clone, PartialEq)]
pub enum RequestData {
    Text(String),
    Json(JsValue),
}

#[derive(Debug, Clone)]
pub struct AxiosRequest {
    pub method: String,
    pub url: String,
    /// Ordered, case-insensitive-unique user headers.
    pub headers: Vec<(String, String)>,
    pub data: Option<RequestData>,
    pub timeout_ms: Option<u64>,
    pub follow_redirects: bool,
    /// `false` refuses redirects to blocked hosts (parity: `beforeRedirect`
    /// guard of the TS check client).
    pub allow_private_targets: bool,
}

#[derive(Debug)]
pub struct AxiosResponse {
    pub status: u16,
    pub final_url: Url,
    pub data: ResponseBody,
    pub peer_certificate: Option<Vec<u8>>,
}

fn header_get<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

/// `headers[name] = value` on an AxiosHeaders-like list (case-insensitive).
pub fn header_set(headers: &mut Vec<(String, String)>, name: &str, value: String) {
    match headers
        .iter_mut()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
    {
        Some((_, v)) => *v = value,
        None => headers.push((name.to_string(), value)),
    }
}

fn header_set_default(headers: &mut Vec<(String, String)>, name: &str, value: &str) {
    if header_get(headers, name).is_none() {
        headers.push((name.to_string(), value.to_string()));
    }
}

fn header_remove_matching(headers: &mut Vec<(String, String)>, pred: impl Fn(&str) -> bool) {
    headers.retain(|(k, _)| !pred(&k.to_ascii_lowercase()));
}

/// axios `stringifySafely` for a string with a JSON content type.
fn stringify_safely_str(s: &str) -> String {
    if jsjson::parse(s).is_some() {
        jsfmt::js_trim(s).to_string()
    } else {
        lossy(&jsjson::stringify(&JsValue::String(jsjson::utf16(s))))
    }
}

/// axios default `transformRequest` for the data shapes the checker produces.
fn serialize_body(data: &RequestData, headers: &mut Vec<(String, String)>) -> String {
    let has_json = header_get(headers, "content-type")
        .map(|ct| ct.to_ascii_lowercase().contains("application/json"))
        .unwrap_or(false);
    match data {
        RequestData::Json(v @ (JsValue::Object(_) | JsValue::Array(_))) => {
            header_set_default(headers, "Content-Type", "application/json");
            lossy(&jsjson::stringify(v))
        }
        RequestData::Json(other) => lossy(&jsjson::stringify(other)),
        RequestData::Text(s) if has_json => stringify_safely_str(s),
        RequestData::Text(s) => s.clone(),
    }
}

fn is_subdomain(sub: &str, domain: &str) -> bool {
    sub.len() > domain.len() + 1
        && sub.ends_with(domain)
        && sub.as_bytes()[sub.len() - domain.len() - 1] == b'.'
}

fn host_with_port(url: &Url) -> String {
    let host = url.host_str().unwrap_or("");
    match url.port() {
        Some(p) => format!("{host}:{p}"),
        None => host.to_string(),
    }
}

fn classify_error(err: &reqwest::Error, url: &Url) -> HttpError {
    let host = netutil::socket_host(url);
    let port = url.port_or_known_default().unwrap_or(0);
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(e) = source {
        if let Some(found) = classify_one(e, err.is_connect(), &host, port) {
            return found;
        }
        source = e.source();
    }
    let mut message = err.to_string();
    let mut src = std::error::Error::source(err);
    while let Some(e) = src {
        message = format!("{message}: {e}");
        src = e.source();
    }
    HttpError {
        code: Some("EPROTO".into()),
        message,
        before_config: false,
    }
}

/// Maps one error of the chain; `io::Error`s are unwrapped recursively
/// because hyper-rustls nests `io::Error(Other, io::Error(InvalidData, rustls::Error))`.
fn classify_one(
    e: &(dyn std::error::Error + 'static),
    is_connect: bool,
    host: &str,
    port: u16,
) -> Option<HttpError> {
    if let Some(gai) = e.downcast_ref::<GaiError>() {
        return Some(HttpError::new(gai.code, gai.to_string()));
    }
    if let Some(blocked) = e.downcast_ref::<netutil::BlockedTarget>() {
        return Some(HttpError::new(
            netutil::BLOCKED_TARGET_CODE,
            blocked.0.clone(),
        ));
    }
    if let Some(tls) = e.downcast_ref::<rustls::Error>() {
        return Some(classify_tls(tls, host));
    }
    if let Some(io) = e.downcast_ref::<std::io::Error>() {
        if let Some(inner) = io.get_ref() {
            if let Some(found) = classify_one(inner, is_connect, host, port) {
                return Some(found);
            }
            if io.raw_os_error().is_none() && io.kind() == std::io::ErrorKind::Other {
                return None;
            }
        }
        let code = netutil::errno_code(io);
        return Some(if is_connect {
            HttpError::new(code, format!("connect {code} {host}:{port}"))
        } else {
            HttpError::new(code, format!("read {code}"))
        });
    }
    if let Some(h) = e.downcast_ref::<hyper::Error>() {
        if h.is_incomplete_message() || h.is_closed() || h.is_canceled() {
            return Some(HttpError::new("ECONNRESET", "socket hang up"));
        }
        if h.is_parse() {
            return Some(HttpError::new(
                "HPE_INVALID_CONSTANT",
                "Parse Error: Expected HTTP/",
            ));
        }
    }
    None
}

fn classify_tls(err: &rustls::Error, host: &str) -> HttpError {
    use rustls::CertificateError as C;
    match err {
        rustls::Error::InvalidCertificate(cert) => match cert {
            C::Expired | C::ExpiredContext { .. } => HttpError::new("CERT_HAS_EXPIRED", "certificate has expired"),
            C::NotValidYet | C::NotValidYetContext { .. } => {
                HttpError::new("CERT_NOT_YET_VALID", "certificate is not yet valid")
            }
            C::UnknownIssuer => HttpError::new(
                "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
                "unable to verify the first certificate",
            ),
            C::NotValidForName | C::NotValidForNameContext { .. } => HttpError::new(
                "ERR_TLS_CERT_ALTNAME_INVALID",
                format!("Hostname/IP does not match certificate's altnames: Host: {host}. is not in the cert's altnames"),
            ),
            C::Revoked => HttpError::new("CERT_REVOKED", "certificate revoked"),
            C::BadSignature => HttpError::new("CERT_SIGNATURE_FAILURE", "certificate signature failure"),
            other => HttpError::new("CERT_REJECTED", format!("certificate rejected: {other:?}")),
        },
        other => HttpError::new("EPROTO", format!("TLS error: {other}")),
    }
}

/// axios-retry `retryCondition` from the TS checker:
/// `isNetworkOrIdempotentRequestError || EAI_AGAIN || ECONNRESET`.
/// (No response ever reaches it: `validateStatus` accepts every status.)
pub fn should_retry(err: &HttpError, method: &str) -> bool {
    if err.before_config
        || matches!(
            err.code.as_deref(),
            Some(netutil::BLOCKED_TARGET_CODE) | Some(RESPONSE_TOO_LARGE_CODE)
        )
    {
        return false;
    }
    let code = err.code.as_deref();
    let is_network_error = matches!(code, Some(c) if c != "ERR_CANCELED" && c != "ECONNABORTED" && !RETRY_DENY_LIST.contains(&c));
    let is_idempotent_error = code != Some("ECONNABORTED") && IDEMPOTENT_METHODS.contains(&method);
    is_network_error
        || is_idempotent_error
        || code == Some("EAI_AGAIN")
        || err.message.contains("EAI_AGAIN")
        || code == Some("ECONNRESET")
}

/// One axios call: retries around a redirect-following attempt.
///
/// `retry_overhead` accumulates the time spent in attempts that were retried
/// plus the delays before the retries, so the caller can report the response
/// time of the check without them (the TS agent reports total wall time).
pub async fn axios_call(
    client: &reqwest::Client,
    jar: &mut CookieStore,
    request: &AxiosRequest,
    retry_overhead: &mut Duration,
) -> Result<AxiosResponse, HttpError> {
    let method = request.method.to_uppercase();
    let mut timeout_ms = request.timeout_ms;
    let mut retry_count = 0u32;
    loop {
        let started = Instant::now();
        let attempt = single_attempt(client, jar, request, &method);
        let result = match timeout_ms {
            Some(ms) => match tokio::time::timeout(Duration::from_millis(ms), attempt).await {
                Ok(r) => r,
                Err(_) => Err(HttpError::new(
                    "ECONNABORTED",
                    format!("timeout of {ms}ms exceeded"),
                )),
            },
            None => attempt.await,
        };
        let err = match result {
            Ok(resp) => return Ok(resp),
            Err(e) => e,
        };
        if retry_count >= MAX_RETRIES || !should_retry(&err, &method) {
            return Err(err);
        }
        retry_count += 1;
        let delay = retry_count as u64 * 1000;
        if let Some(ms) = timeout_ms {
            let remaining = ms as i128 - started.elapsed().as_millis() as i128 - delay as i128;
            if remaining <= 0 {
                return Err(err);
            }
            timeout_ms = Some(remaining as u64);
        }
        *retry_overhead += started.elapsed() + Duration::from_millis(delay);
        tokio::time::sleep(Duration::from_millis(delay)).await;
    }
}

fn build_header_map(headers: &[(String, String)]) -> Result<HeaderMap, HttpError> {
    let mut map = HeaderMap::new();
    for (k, v) in headers {
        let name = HeaderName::from_bytes(k.as_bytes()).map_err(|_| HttpError {
            before_config: true,
            ..HttpError::new(
                "ERR_INVALID_HTTP_TOKEN",
                format!("Header name must be a valid HTTP token [\"{k}\"]"),
            )
        })?;
        // Node writes header values as latin1 and rejects anything outside
        // [\t\x20-\x7e\x80-\xff] (checkInvalidHeaderChar).
        let invalid = || {
            // Thrown synchronously by Node's http.request: axios-retry never retries it.
            HttpError {
                before_config: true,
                ..HttpError::new(
                    "ERR_INVALID_CHAR",
                    format!("Invalid character in header content [\"{k}\"]"),
                )
            }
        };
        let latin1: Vec<u8> = v
            .chars()
            .map(|c| match c as u32 {
                0x09 | 0x20..=0x7e | 0x80..=0xff => Ok(c as u32 as u8),
                _ => Err(invalid()),
            })
            .collect::<Result<_, _>>()?;
        let value = HeaderValue::from_bytes(&latin1).map_err(|_| invalid())?;
        map.insert(name, value);
    }
    Ok(map)
}

async fn single_attempt(
    client: &reqwest::Client,
    jar: &mut CookieStore,
    request: &AxiosRequest,
    method_upper: &str,
) -> Result<AxiosResponse, HttpError> {
    let mut url = Url::parse(&request.url).map_err(|_| HttpError {
        before_config: true,
        ..HttpError::new("ERR_INVALID_URL", "Invalid URL")
    })?;
    let mut method = method_upper.to_string();
    let mut headers: Vec<(String, String)> = request.headers.clone();
    header_set_default(&mut headers, "Accept", DEFAULT_ACCEPT);
    let mut body = request
        .data
        .as_ref()
        .map(|d| serialize_body(d, &mut headers));
    if ["POST", "PUT", "PATCH"].contains(&method.as_str()) {
        header_set_default(
            &mut headers,
            "Content-Type",
            "application/x-www-form-urlencoded",
        );
    }
    header_set_default(&mut headers, "User-Agent", AXIOS_USER_AGENT);
    header_set_default(&mut headers, "Accept-Encoding", DEFAULT_ACCEPT_ENCODING);

    let mut redirects = 0u32;
    loop {
        if url.scheme() != "http" && url.scheme() != "https" {
            return Err(HttpError::new(
                "ERR_BAD_REQUEST",
                format!("Unsupported protocol {}:", url.scheme()),
            ));
        }

        let mut send_headers = headers.clone();
        let jar_cookies: Vec<String> = jar
            .get_request_values(&url)
            .map(|(n, v)| format!("{n}={v}"))
            .collect();
        if !jar_cookies.is_empty() {
            let jar_value = jar_cookies.join("; ");
            let merged = match header_get(&send_headers, "cookie") {
                Some(existing) if !existing.is_empty() => format!("{existing}; {jar_value}"),
                _ => jar_value,
            };
            header_set(&mut send_headers, "Cookie", merged);
        }

        let method_value = Method::from_bytes(method.as_bytes()).map_err(|_| {
            HttpError::new("ERR_INVALID_HTTP_TOKEN", format!("Invalid method {method}"))
        })?;
        let mut builder = client
            .request(method_value, url.clone())
            .headers(build_header_map(&send_headers)?);
        if let Some(b) = &body {
            builder = builder.body(b.clone());
        }
        let response = builder.send().await.map_err(|e| classify_error(&e, &url))?;

        for set_cookie in response.headers().get_all(reqwest::header::SET_COOKIE) {
            if let Ok(text) = set_cookie.to_str() {
                let _ = jar.parse(text, &url);
            }
        }

        let status = response.status().as_u16();
        let location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);

        if request.follow_redirects && (300..400).contains(&status) {
            if let Some(location) = location {
                redirects += 1;
                if redirects > MAX_REDIRECTS {
                    return Err(HttpError::new(
                        "ERR_FR_TOO_MANY_REDIRECTS",
                        "Maximum number of redirects exceeded",
                    ));
                }
                let next = url
                    .join(&location)
                    .map_err(|_| HttpError::new("ERR_INVALID_URL", "Invalid URL"))?;
                if !request.allow_private_targets {
                    if let Some(reason) = super::guards::url_host_reason(&next) {
                        return Err(HttpError::new(
                            netutil::BLOCKED_TARGET_CODE,
                            format!(
                                "Redirected request failed: redirect target is not allowed: {reason}"
                            ),
                        ));
                    }
                }
                if ((status == 301 || status == 302) && method == "POST")
                    || (status == 303 && method != "GET" && method != "HEAD")
                {
                    method = "GET".into();
                    body = None;
                    header_remove_matching(&mut headers, |k| k.starts_with("content-"));
                }
                let current_host = host_with_port(&url);
                let next_host = host_with_port(&next);
                let downgrade = next.scheme() != url.scheme() && next.scheme() != "https";
                if downgrade
                    || (next_host != current_host && !is_subdomain(&next_host, &current_host))
                {
                    header_remove_matching(&mut headers, |k| {
                        k == "authorization" || k == "proxy-authorization" || k == "cookie"
                    });
                }
                url = next;
                continue;
            }
        }

        let peer_certificate = response
            .extensions()
            .get::<reqwest::tls::TlsInfo>()
            .and_then(|info| info.peer_certificate())
            .map(|c| c.to_vec());
        let bytes = read_body_capped(response, &url).await?;
        let data = if method == "HEAD" {
            ResponseBody::Text(Vec::new())
        } else {
            ResponseBody::from_bytes(&bytes)
        };
        return Ok(AxiosResponse {
            status,
            final_url: url,
            data,
            peer_certificate,
        });
    }
}

async fn read_body_capped(
    mut response: reqwest::Response,
    url: &Url,
) -> Result<Vec<u8>, HttpError> {
    let mut buf = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if buf.len() + chunk.len() > MAX_RESPONSE_BYTES {
                    return Err(HttpError::new(
                        RESPONSE_TOO_LARGE_CODE,
                        format!("maxContentLength size of {MAX_RESPONSE_BYTES} exceeded"),
                    ));
                }
                buf.extend_from_slice(&chunk);
            }
            Ok(None) => return Ok(buf),
            Err(e) => return Err(classify_error(&e, url)),
        }
    }
}

/// Parity: `normalizeHttpMethod`.
pub fn normalize_http_method(value: &str) -> String {
    let upper = if value.is_empty() {
        "GET".to_string()
    } else {
        value.to_uppercase()
    };
    if SUPPORTED_METHODS.contains(&upper.as_str()) {
        upper
    } else {
        "GET".into()
    }
}

/// `Object.assign(headers, JSON.parse(input.headers))`, ignoring invalid JSON.
pub fn parse_user_headers(raw: Option<&str>) -> Vec<(String, String)> {
    let mut headers = Vec::new();
    let Some(raw) = raw.filter(|r| !r.is_empty()) else {
        return headers;
    };
    if let Some(JsValue::Object(props)) = jsjson::parse(raw) {
        for (key, value) in jsjson::key_order(&props) {
            match value {
                JsValue::Null => {}
                v => header_set(&mut headers, &lossy(key), lossy(&jsjson::to_js_string(v))),
            }
        }
    }
    headers
}

/// Parity: the BASIC branch (`username:password` from a JSON payload, else raw).
pub fn basic_auth_header(payload: &str) -> String {
    let mut basic = payload.to_string();
    if let Some(obj @ JsValue::Object(_)) = jsjson::parse(payload) {
        let field = |k: &str| obj.get(&jsjson::utf16(k)).cloned();
        if let (Some(u), Some(p)) = (field("username"), field("password")) {
            if jsjson::is_truthy(&u) && jsjson::is_truthy(&p) {
                basic = format!(
                    "{}:{}",
                    lossy(&jsjson::to_js_string(&u)),
                    lossy(&jsjson::to_js_string(&p))
                );
            }
        }
    }
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(basic.as_bytes())
    )
}

fn parse_payload(payload: &str) -> RequestData {
    match jsjson::parse(payload) {
        Some(JsValue::String(s)) => RequestData::Text(lossy(&s)),
        Some(v) => RequestData::Json(v),
        None => RequestData::Text(payload.to_string()),
    }
}

const CSRF_INPUT_RE: &str =
    r#"<input[^>]+name=["']csrfmiddlewaretoken["'][^>]+value=["']([^"']+)["']"#;

/// `re.exec(text)`, then `match[1]` when truthy (non-empty).
fn first_group(re: &JsRegExp, text: &[u16]) -> Option<String> {
    re.group(text, 1)
        .filter(|g| !g.is_empty())
        .map(|g| lossy(&g))
}

async fn perform_login(
    client: &reqwest::Client,
    jar: &mut CookieStore,
    input: &CheckInput,
    auth_url: &str,
    payload: &str,
    headers: &mut Vec<(String, String)>,
    retry_overhead: &mut Duration,
) -> Result<(), String> {
    let parsed = parse_payload(payload);
    let timeout_ms = input.timeout_ms();

    let auth_res = if input.auth_method == "CSRF_FORM_LOGIN" {
        let pre = axios_call(
            client,
            jar,
            &AxiosRequest {
                method: "GET".into(),
                url: auth_url.to_string(),
                headers: Vec::new(),
                data: None,
                timeout_ms,
                follow_redirects: true,
                allow_private_targets: input.allow_private_targets,
            },
            retry_overhead,
        )
        .await
        .map_err(|e| e.message)?;

        let csrf_re = JsRegExp::new(CSRF_INPUT_RE, "i").expect("static regex");
        let csrf_token = first_group(&csrf_re, &pre.data.as_body_string());

        // Built in a block: the serializer is not Send and must not live across .await.
        let form_body = {
            let mut params = form_urlencoded::Serializer::new(String::new());
            if let Some(token) = &csrf_token {
                params.append_pair("csrfmiddlewaretoken", token);
            }
            if let RequestData::Json(v) = &parsed {
                match v {
                    JsValue::Object(props) => {
                        for (key, value) in jsjson::key_order(props) {
                            params.append_pair(&lossy(key), &lossy(&jsjson::to_js_string(value)));
                        }
                    }
                    JsValue::Array(items) => {
                        for (i, item) in items.iter().enumerate() {
                            params.append_pair(&i.to_string(), &lossy(&jsjson::to_js_string(item)));
                        }
                    }
                    _ => {}
                }
            }
            params.finish()
        };

        axios_call(
            client,
            jar,
            &AxiosRequest {
                method: "POST".into(),
                url: auth_url.to_string(),
                headers: vec![
                    (
                        "Content-Type".into(),
                        "application/x-www-form-urlencoded".into(),
                    ),
                    ("Referer".into(), auth_url.to_string()),
                ],
                data: Some(RequestData::Text(form_body)),
                timeout_ms,
                follow_redirects: false,
                allow_private_targets: input.allow_private_targets,
            },
            retry_overhead,
        )
        .await
        .map_err(|e| e.message)?
    } else {
        let is_url_encoded = matches!(&parsed, RequestData::Text(s) if s.contains('='));
        let content_type = if is_url_encoded {
            "application/x-www-form-urlencoded"
        } else {
            "application/json"
        };
        axios_call(
            client,
            jar,
            &AxiosRequest {
                method: "POST".into(),
                url: auth_url.to_string(),
                headers: vec![("Content-Type".into(), content_type.into())],
                data: Some(parsed),
                timeout_ms,
                follow_redirects: false,
                allow_private_targets: input.allow_private_targets,
            },
            retry_overhead,
        )
        .await
        .map_err(|e| e.message)?
    };

    if (200..400).contains(&auth_res.status) {
        if let Some(pattern) = input.auth_token_regex.as_deref().filter(|p| !p.is_empty()) {
            let re = js_regex(pattern)
                .map_err(|e| format!("Invalid regular expression: /{pattern}/: {e}"))?;
            if let Some(token) = first_group(&re, &auth_res.data.as_body_string()) {
                header_set(headers, "Authorization", format!("Bearer {token}"));
            }
        }
        Ok(())
    } else {
        Err(format!(
            "Auth request failed with status {}",
            auth_res.status
        ))
    }
}

/// `retry_overhead` is filled by the axios calls of this check; the caller
/// subtracts it from the response time (also on failure).
pub async fn perform_http_check(
    client: &reqwest::Client,
    input: &CheckInput,
    start: Instant,
    retry_overhead: &mut Duration,
) -> Result<CheckResult, String> {
    let mut headers = parse_user_headers(input.headers.as_deref());
    let mut jar = CookieStore::default();
    let payload = input.auth_payload.as_deref().filter(|p| !p.is_empty());

    if input.auth_method == "BASIC" {
        if let Some(payload) = payload {
            header_set(&mut headers, "Authorization", basic_auth_header(payload));
        }
    } else if input.auth_method == "FORM_LOGIN" || input.auth_method == "CSRF_FORM_LOGIN" {
        if let (Some(auth_url), Some(payload)) =
            (input.auth_url.as_deref().filter(|u| !u.is_empty()), payload)
        {
            perform_login(
                client,
                &mut jar,
                input,
                auth_url,
                payload,
                &mut headers,
                retry_overhead,
            )
            .await?;
        }
    }

    let method = normalize_http_method(&input.method);
    let can_have_body = method != "GET" && method != "HEAD";
    let data = match &input.request_body {
        Some(b) if can_have_body && !b.is_empty() => Some(RequestData::Text(b.clone())),
        _ => None,
    };

    let response = axios_call(
        client,
        &mut jar,
        &AxiosRequest {
            method: method.clone(),
            url: input.url.clone(),
            headers,
            data,
            timeout_ms: input.timeout_ms(),
            follow_redirects: true,
            allow_private_targets: input.allow_private_targets,
        },
        retry_overhead,
    )
    .await
    .map_err(|e| e.message)?;

    let ssl = resolve_ssl_snapshot(
        input.ssl_expiry_enabled,
        input.timeout_ms(),
        &response.final_url,
        response.peer_certificate.as_deref(),
        input.allow_private_targets,
    )
    .await?;

    let status = response.status;
    let mut error = None;
    let mut is_up = status as f64 == input.expected_status;
    if !is_up {
        error = Some(format!(
            "Expected status {}, got {}",
            jsfmt::number_to_string(input.expected_status),
            status
        ));
    }
    if is_up {
        if let Some(assertion_error) = evaluate_body_assertion(
            &response.data,
            input.expected_body.as_deref(),
            input.body_assertion_type.as_deref(),
            input.body_assertion_path.as_deref(),
        ) {
            is_up = false;
            error = Some(assertion_error);
        }
    }

    Ok(CheckResult {
        is_up,
        response_time_ms: start.elapsed().as_millis() as u64,
        status_code: Some(status),
        error,
        ssl,
    })
}
