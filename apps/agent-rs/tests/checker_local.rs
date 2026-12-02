//! Checker against local servers. Each test names the TS reference case it
//! mirrors (server/src/__tests__/checker.test.ts, packages/checker/test/*.ts)
//! or the axios / follow-redirects / axios-retry behaviour it pins down.

mod support;

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use support::*;
use uptime_agent::checker::dns::DnsResolver;
use uptime_agent::checker::ssl::fetch_snapshot_via_tls;
use uptime_agent::checker::{CheckInput, Checker, SystemLookup};

fn input(url: &str) -> CheckInput {
    CheckInput {
        monitor_type: Some("HTTP".into()),
        url: url.into(),
        dns_record_type: "A".into(),
        method: "GET".into(),
        timeout_seconds: 5.0,
        expected_status: 200.0,
        expected_body: None,
        request_body: None,
        body_assertion_type: Some("AUTO".into()),
        body_assertion_path: None,
        headers: None,
        auth_method: "NONE".into(),
        auth_url: None,
        auth_payload: None,
        auth_token_regex: None,
        ssl_expiry_enabled: false,
        ssl_expiry_threshold_days: 14.0,
        allow_private_targets: true,
    }
}

fn checker() -> Checker {
    uptime_agent::install_crypto_provider();
    Checker::new()
}

// TS: 'returns success for expected status' + axios default headers.
#[tokio::test]
async fn http_success_sends_axios_default_headers() {
    let srv = serve(|_| reply(200, "ok")).await;
    let r = checker().perform_check(&input(&srv.url("/health"))).await;
    assert!(r.is_up, "{r:?}");
    assert_eq!(r.status_code, Some(200));
    assert_eq!(r.error, None);
    assert_eq!(r.ssl, None);
    let req = &srv.requests()[0];
    assert_eq!(req.method, "GET");
    assert_eq!(
        req.header("accept"),
        Some("application/json, text/plain, */*")
    );
    assert_eq!(req.header("user-agent"), Some("axios/1.13.6"));
    assert_eq!(
        req.header("accept-encoding"),
        Some("gzip, compress, deflate, br")
    );
    assert_eq!(req.header("content-type"), None);
}

// TS: 'records status mismatch as failure'.
#[tokio::test]
async fn http_status_mismatch() {
    let srv = serve(|_| reply(503, "down")).await;
    let r = checker().perform_check(&input(&srv.url("/"))).await;
    assert!(!r.is_up);
    assert_eq!(r.status_code, Some(503));
    assert_eq!(r.error.as_deref(), Some("Expected status 200, got 503"));
}

// TS: 'sends raw request body for methods that support a payload'.
#[tokio::test]
async fn http_raw_body_and_content_type_rules() {
    let srv = serve(|_| reply(200, "{}")).await;
    let c = checker();

    let mut i = input(&srv.url("/send"));
    i.method = "post".into();
    i.request_body = Some("{\"beep\":\"boop\"}".into());
    i.headers = Some("{\"Content-Type\":\"application/json\"}".into());
    assert!(c.perform_check(&i).await.is_up);

    // No explicit Content-Type: axios defaults POST/PUT/PATCH to form-urlencoded.
    let mut i2 = input(&srv.url("/form"));
    i2.method = "PUT".into();
    i2.request_body = Some("a=1".into());
    assert!(c.perform_check(&i2).await.is_up);

    // JSON content type with a non-JSON string: axios JSON-encodes it.
    let mut i3 = input(&srv.url("/quoted"));
    i3.method = "PATCH".into();
    i3.request_body = Some("hello".into());
    i3.headers = Some("{\"content-type\":\"application/json\"}".into());
    assert!(c.perform_check(&i3).await.is_up);

    // GET never sends the configured body.
    let mut i4 = input(&srv.url("/get"));
    i4.request_body = Some("ignored".into());
    assert!(c.perform_check(&i4).await.is_up);

    let reqs = srv.requests();
    assert_eq!(reqs[0].method, "POST");
    assert_eq!(reqs[0].body_str(), "{\"beep\":\"boop\"}");
    assert_eq!(reqs[0].header("content-type"), Some("application/json"));
    assert_eq!(reqs[1].method, "PUT");
    assert_eq!(
        reqs[1].header("content-type"),
        Some("application/x-www-form-urlencoded")
    );
    assert_eq!(reqs[1].body_str(), "a=1");
    assert_eq!(reqs[2].body_str(), "\"hello\"");
    assert_eq!(reqs[3].body_str(), "");
}

// TS: 'builds BASIC auth header from JSON payload'.
#[tokio::test]
async fn http_basic_auth() {
    let srv = serve(|_| reply(200, "ok")).await;
    let c = checker();
    let mut i = input(&srv.url("/protected"));
    i.auth_method = "BASIC".into();
    i.auth_payload = Some("{\"username\":\"worker_user\",\"password\":\"worker_pass\"}".into());
    assert!(c.perform_check(&i).await.is_up);
    i.auth_payload = Some("raw:creds".into());
    assert!(c.perform_check(&i).await.is_up);
    let reqs = srv.requests();
    assert_eq!(
        reqs[0].header("authorization"),
        Some("Basic d29ya2VyX3VzZXI6d29ya2VyX3Bhc3M=")
    );
    assert_eq!(reqs[1].header("authorization"), Some("Basic cmF3OmNyZWRz"));
}

// TS: 'executes CSRF form login flow before main request' + cookie jar.
#[tokio::test]
async fn http_csrf_form_login_with_cookie_jar() {
    let srv = serve(|req| match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/login") => reply_with(
            200,
            &[("Set-Cookie", "csrftoken=pre123; Path=/")],
            b"<html><input type=\"hidden\" name=\"csrfmiddlewaretoken\" value=\"csrf123\"></html>",
        ),
        ("POST", "/login") => reply_with(
            302,
            &[
                ("Set-Cookie", "sessionid=sess456; Path=/; HttpOnly"),
                ("Location", "/next"),
            ],
            b"{\"token\":\"bearer-xyz\"}",
        ),
        _ => reply(200, "ok"),
    })
    .await;
    let mut i = input(&srv.url("/endpoint"));
    i.timeout_seconds = 10.0;
    i.auth_method = "CSRF_FORM_LOGIN".into();
    i.auth_url = Some(srv.url("/login"));
    i.auth_payload = Some("{\"username\":\"alice\",\"password\":\"s&cret\"}".into());
    i.auth_token_regex = Some("\"token\":\"([^\"]+)\"".into());
    let r = checker().perform_check(&i).await;
    assert!(r.is_up, "{r:?}");

    let reqs = srv.requests();
    assert_eq!(reqs.len(), 3, "login 302 is not followed (maxRedirects: 0)");
    assert_eq!(
        (reqs[0].method.as_str(), reqs[0].path.as_str()),
        ("GET", "/login")
    );
    let post = &reqs[1];
    assert_eq!(
        (post.method.as_str(), post.path.as_str()),
        ("POST", "/login")
    );
    assert_eq!(
        post.body_str(),
        "csrfmiddlewaretoken=csrf123&username=alice&password=s%26cret"
    );
    assert_eq!(
        post.header("content-type"),
        Some("application/x-www-form-urlencoded")
    );
    assert_eq!(post.header("referer"), Some(srv.url("/login").as_str()));
    assert_eq!(post.header("cookie"), Some("csrftoken=pre123"));
    let main = &reqs[2];
    assert_eq!(main.path, "/endpoint");
    assert_eq!(main.header("authorization"), Some("Bearer bearer-xyz"));
    let cookie = main.header("cookie").unwrap();
    assert!(
        cookie.contains("csrftoken=pre123") && cookie.contains("sessionid=sess456"),
        "{cookie}"
    );

    // A new check starts with an empty jar.
    let r2 = checker().perform_check(&input(&srv.url("/again"))).await;
    assert!(r2.is_up);
    assert_eq!(srv.requests()[3].header("cookie"), None);
}

#[tokio::test]
async fn http_form_login_variants() {
    let srv = serve(|req| match req.path.as_str() {
        "/login-json" => reply(200, "token=abc123"),
        "/login-form" => reply(200, "{}"),
        "/login-fail" => reply(401, "no"),
        _ => reply(200, "ok"),
    })
    .await;
    let c = checker();

    let mut i = input(&srv.url("/main"));
    i.auth_method = "FORM_LOGIN".into();
    i.auth_url = Some(srv.url("/login-json"));
    i.auth_payload = Some("{ \"user\": \"u\", \"n\": 1.0 }".into());
    i.auth_token_regex = Some("token=(\\w+)".into());
    assert!(c.perform_check(&i).await.is_up);

    i.auth_url = Some(srv.url("/login-form"));
    i.auth_payload = Some("user=u&pass=p".into());
    i.auth_token_regex = None;
    assert!(c.perform_check(&i).await.is_up);

    i.auth_url = Some(srv.url("/login-fail"));
    let failed = c.perform_check(&i).await;
    assert!(!failed.is_up);
    assert_eq!(
        failed.error.as_deref(),
        Some("Auth request failed with status 401")
    );
    assert_eq!(failed.status_code, None);

    let reqs = srv.requests();
    assert_eq!(reqs[0].header("content-type"), Some("application/json"));
    assert_eq!(reqs[0].body_str(), "{\"user\":\"u\",\"n\":1}");
    assert_eq!(reqs[1].header("authorization"), Some("Bearer abc123"));
    assert_eq!(
        reqs[2].header("content-type"),
        Some("application/x-www-form-urlencoded")
    );
    assert_eq!(reqs[2].body_str(), "user=u&pass=p");
    assert_eq!(reqs[3].header("authorization"), None);
    assert_eq!(reqs.len(), 5, "failed login stops before the main request");
}

// follow-redirects: method rewrite, body drop, header stripping, limit.
#[tokio::test]
async fn http_redirect_semantics() {
    let other_port = Arc::new(AtomicUsize::new(0));
    let other = serve(|_| reply(200, "other host")).await;
    other_port.store(other.addr.port() as usize, Ordering::SeqCst);
    let op = other_port.clone();
    let srv = serve(move |req| match req.path.as_str() {
        "/post-302" => reply_with(302, &[("Location", "/final")], b""),
        "/post-307" => reply_with(307, &[("Location", "/final")], b""),
        "/cross" => {
            let loc = format!("http://localhost:{}/landing", op.load(Ordering::SeqCst));
            Reply::Http {
                status: 301,
                headers: vec![("Location".into(), loc)],
                body: Vec::new(),
            }
        }
        "/loop" => reply_with(302, &[("Location", "/loop")], b""),
        _ => reply(200, "final"),
    })
    .await;
    let c = checker();

    let mut i = input(&srv.url("/post-302"));
    i.method = "POST".into();
    i.request_body = Some("x=1".into());
    assert!(c.perform_check(&i).await.is_up);

    i.url = srv.url("/post-307");
    assert!(c.perform_check(&i).await.is_up);

    let mut cross = input(&srv.url("/cross"));
    cross.headers = Some("{\"Authorization\":\"Bearer secret\",\"X-Keep\":\"1\"}".into());
    assert!(c.perform_check(&cross).await.is_up);

    let r = c.perform_check(&input(&srv.url("/loop"))).await;
    assert!(!r.is_up);
    assert_eq!(
        r.error.as_deref(),
        Some("Maximum number of redirects exceeded")
    );

    let reqs = srv.requests();
    assert_eq!(
        (reqs[1].method.as_str(), reqs[1].path.as_str()),
        ("GET", "/final")
    );
    assert_eq!(reqs[1].body_str(), "");
    assert_eq!(reqs[1].header("content-type"), None);
    assert_eq!(
        (reqs[3].method.as_str(), reqs[3].path.as_str()),
        ("POST", "/final")
    );
    assert_eq!(reqs[3].body_str(), "x=1");
    let landed = &other.requests()[0];
    assert_eq!(
        landed.header("authorization"),
        None,
        "credentials dropped on cross-host redirect"
    );
    assert_eq!(landed.header("x-keep"), Some("1"));
    // Per attempt: 1 initial + 21 followed redirects, the 22nd Location fails.
    // ERR_FR_TOO_MANY_REDIRECTS has no response, so axios-retry retries the GET;
    // with a 5 s budget: attempt, +1 s, +2 s, then 5000-1000-2000-3000 <= 0 stops.
    assert_eq!(reqs.iter().filter(|r| r.path == "/loop").count(), 3 * 22);
}

// axios-retry: GET retried on connection reset, delays 1 s + 2 s.
#[tokio::test]
async fn http_retries_idempotent_request_after_reset() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls2 = calls.clone();
    let srv = serve(move |_| {
        if calls2.fetch_add(1, Ordering::SeqCst) < 2 {
            Reply::Reset
        } else {
            reply(200, "recovered")
        }
    })
    .await;
    let mut i = input(&srv.url("/flaky"));
    i.timeout_seconds = 10.0;
    let started = Instant::now();
    let r = checker().perform_check(&i).await;
    assert!(r.is_up, "{r:?}");
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert!(
        started.elapsed() >= Duration::from_millis(3000),
        "{:?}",
        started.elapsed()
    );
    // Deliberate difference from TS: the two reset attempts and the 1 s + 2 s
    // retry delays are not part of the reported response time.
    assert!(r.response_time_ms < 1000, "{}", r.response_time_ms);
}

// Responses over the 32 MiB cap fail the check and are not retried.
#[tokio::test]
async fn http_response_over_cap_fails_without_retry() {
    use uptime_agent::checker::http::MAX_RESPONSE_BYTES;
    let calls = Arc::new(AtomicUsize::new(0));
    let calls2 = calls.clone();
    let body = vec![b'a'; MAX_RESPONSE_BYTES + 1];
    let srv = serve(move |_| {
        calls2.fetch_add(1, Ordering::SeqCst);
        reply_with(200, &[("Content-Type", "application/octet-stream")], &body)
    })
    .await;
    let mut i = input(&srv.url("/big"));
    i.timeout_seconds = 30.0;
    let r = checker().perform_check(&i).await;
    assert!(!r.is_up, "{r:?}");
    assert_eq!(
        r.error.as_deref(),
        Some(format!("maxContentLength size of {MAX_RESPONSE_BYTES} exceeded").as_str())
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1, "not retried");
}

// A check that fails after retries also reports only the last attempt.
#[tokio::test]
async fn http_failed_check_response_time_excludes_retries() {
    let srv = serve(|_| Reply::Reset).await;
    let mut i = input(&srv.url("/down"));
    i.timeout_seconds = 10.0;
    let started = Instant::now();
    let r = checker().perform_check(&i).await;
    assert!(!r.is_up, "{r:?}");
    assert!(
        started.elapsed() >= Duration::from_millis(6000),
        "{:?}",
        started.elapsed()
    );
    assert!(r.response_time_ms < 1000, "{}", r.response_time_ms);
}

// axios-retry with shouldResetTimeout=false: each retry gets
// timeout - elapsed - delay; once that is <= 0 the error is final.
#[tokio::test]
async fn http_retry_budget_shrinks_with_timeout() {
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = closed.local_addr().unwrap().port();
    drop(closed);
    let mut i = input(&format!("http://127.0.0.1:{port}/"));
    i.timeout_seconds = 2.0; // 2000 - 1000 = 1000 for retry 1; 1000 - 2000 < 0 -> stop
    let started = Instant::now();
    let r = checker().perform_check(&i).await;
    let elapsed = started.elapsed();
    assert!(!r.is_up);
    assert_eq!(
        r.error,
        Some(format!("connect ECONNREFUSED 127.0.0.1:{port}"))
    );
    assert!(
        elapsed >= Duration::from_millis(1000) && elapsed < Duration::from_millis(2500),
        "{elapsed:?}"
    );
}

// Timeouts are never retried (ECONNABORTED).
#[tokio::test]
async fn http_timeout_is_not_retried() {
    let srv = serve(|_| Reply::Delay(Duration::from_secs(3), Box::new(reply(200, "late")))).await;
    let mut i = input(&srv.url("/slow"));
    i.timeout_seconds = 1.0;
    let started = Instant::now();
    let r = checker().perform_check(&i).await;
    assert_eq!(r.error.as_deref(), Some("timeout of 1000ms exceeded"));
    assert!(started.elapsed() < Duration::from_millis(1800));
    assert_eq!(srv.requests().len(), 1);
}

#[tokio::test]
async fn http_gzip_json_body_assertion() {
    use std::io::Write;
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    enc.write_all(b"{\"nested\":{\"state\":\"ready\"},\"ok\":true}")
        .unwrap();
    let gz = enc.finish().unwrap();
    let srv = serve(move |_| {
        reply_with(
            200,
            &[
                ("Content-Encoding", "gzip"),
                ("Content-Type", "application/json"),
            ],
            &gz,
        )
    })
    .await;
    let mut i = input(&srv.url("/json"));
    i.expected_body = Some("ready".into());
    i.body_assertion_type = Some("JSON_PATH_EQUALS".into());
    i.body_assertion_path = Some("nested.state".into());
    let r = checker().perform_check(&i).await;
    assert!(r.is_up, "{r:?}");
    i.expected_body = Some("down".into());
    let r = checker().perform_check(&i).await;
    assert_eq!(
        r.error.as_deref(),
        Some("JSON path nested.state expected down, got ready")
    );
}

#[tokio::test]
async fn http_method_and_header_normalization() {
    let srv = serve(|_| reply(200, "ok")).await;
    let c = checker();
    let mut i = input(&srv.url("/m"));
    i.method = "FOO".into();
    i.headers = Some("{\"X-Num\": 5, \"X-Null\": null, \"X-Bool\": true}".into());
    assert!(c.perform_check(&i).await.is_up);
    i.method = "head".into();
    i.headers = Some("not json".into());
    assert!(c.perform_check(&i).await.is_up);
    i.method = "PURGE".into();
    assert!(c.perform_check(&i).await.is_up);
    let reqs = srv.requests();
    assert_eq!(reqs[0].method, "GET");
    assert_eq!(reqs[0].header("x-num"), Some("5"));
    assert_eq!(reqs[0].header("x-bool"), Some("true"));
    assert_eq!(reqs[0].header("x-null"), None);
    assert_eq!(reqs[1].method, "HEAD");
    assert_eq!(reqs[2].method, "PURGE");
}

// TS: 'blocks direct loopback targets before issuing a request'.
#[tokio::test]
async fn ssrf_guard_blocks_before_request() {
    let srv = serve(|_| reply(200, "ok")).await;
    let mut i = input(&srv.url("/internal"));
    i.allow_private_targets = false;
    let r = checker().perform_check(&i).await;
    assert!(!r.is_up);
    assert_eq!(r.status_code, None);
    assert_eq!(
        r.error.as_deref(),
        Some("primary target is not allowed: loopback")
    );
    i.url = "https://example.com/".into();
    i.auth_method = "FORM_LOGIN".into();
    i.auth_url = Some(srv.url("/login"));
    i.auth_payload = Some("a=b".into());
    let r = checker().perform_check(&i).await;
    assert_eq!(
        r.error.as_deref(),
        Some("auth target is not allowed: loopback")
    );
    let mut tcp = input(&format!("tcp://{}", srv.addr));
    tcp.monitor_type = Some("TCP".into());
    tcp.allow_private_targets = false;
    assert_eq!(
        checker().perform_check(&tcp).await.error.as_deref(),
        Some("primary target is not allowed: loopback")
    );
    assert!(srv.requests().is_empty());
}

// TS: 'extracts SSL expiry metadata for HTTPS targets when enabled'.
#[tokio::test]
async fn https_snapshot_from_response_certificate() {
    let pki = ca_signed_localhost();
    let srv = serve_tls(vec![pki.leaf_der.clone()], pki.leaf_key_der.clone(), |_| {
        reply(200, "ok")
    })
    .await;
    let c = Checker::with_extra_roots(
        Arc::new(SystemLookup),
        DnsResolver::system(),
        std::slice::from_ref(&pki.ca_der),
    );
    let mut i = input(&srv.https_url("localhost", "/health"));
    i.ssl_expiry_enabled = true;
    let r = c.perform_check(&i).await;
    assert!(r.is_up, "{r:?}");
    let ssl = r.ssl.expect("snapshot");
    assert_eq!(ssl.issuer.as_deref(), Some("Parity Test CA"));
    assert_eq!(ssl.subject.as_deref(), Some("localhost"));
    let expires = chrono::DateTime::from_timestamp(pki.leaf_not_after_unix, 0).unwrap();
    assert_eq!(
        ssl.expires_at,
        Some(expires.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
    );
    let expected_days = ((pki.leaf_not_after_unix * 1000 - chrono::Utc::now().timestamp_millis())
        as f64
        / 86_400_000.0)
        .ceil() as i64;
    assert!((ssl.days_remaining.unwrap() - expected_days).abs() <= 1);

    i.ssl_expiry_enabled = false;
    assert_eq!(c.perform_check(&i).await.ssl, None);
}

// TS parity: axios rejects untrusted/expired certificates, the check fails
// with `ssl: null` (the snapshot is never reached).
#[tokio::test]
async fn https_untrusted_and_expired_certificates_fail_like_node() {
    let selfsigned = self_signed(false);
    let srv = serve_tls(
        vec![selfsigned.leaf_der.clone()],
        selfsigned.leaf_key_der.clone(),
        |_| reply(200, "ok"),
    )
    .await;
    let mut i = input(&srv.https_url("localhost", "/"));
    i.ssl_expiry_enabled = true;
    i.timeout_seconds = 10.0;
    let started = Instant::now();
    let r = checker().perform_check(&i).await;
    assert!(!r.is_up);
    assert_eq!(
        r.error.as_deref(),
        Some("unable to verify the first certificate")
    );
    assert_eq!(r.ssl, None);
    // GET is idempotent: axios-retry retries even certificate errors (1+2+3 s).
    assert!(
        started.elapsed() >= Duration::from_secs(6),
        "{:?}",
        started.elapsed()
    );

    let expired = self_signed(true);
    let pki = ca_signed_localhost();
    let srv2 = serve_tls(
        vec![expired.leaf_der.clone()],
        expired.leaf_key_der.clone(),
        |_| reply(200, "ok"),
    )
    .await;
    let c = Checker::with_extra_roots(
        Arc::new(SystemLookup),
        DnsResolver::system(),
        &[expired.ca_der.clone(), pki.ca_der],
    );
    let mut p = input(&srv2.https_url("localhost", "/"));
    p.method = "POST".into(); // denylisted code + non-idempotent: no retry
    let started = Instant::now();
    let r = c.perform_check(&p).await;
    assert_eq!(r.error.as_deref(), Some("certificate has expired"));
    assert!(started.elapsed() < Duration::from_millis(900));
}

// TS `fetchSslSnapshotFromTls` (rejectUnauthorized: false): expired and
// self-signed certificates still produce a snapshot.
#[tokio::test]
async fn tls_snapshot_reads_expired_self_signed_certificate() {
    let expired = self_signed(true);
    let srv = serve_tls(
        vec![expired.leaf_der.clone()],
        expired.leaf_key_der.clone(),
        |_| reply(200, "ok"),
    )
    .await;
    let url = url::Url::parse(&srv.https_url("127.0.0.1", "/")).unwrap();
    let snap = fetch_snapshot_via_tls(&url, Some(3000), true)
        .await
        .unwrap()
        .expect("snapshot");
    assert_eq!(snap.expires_at.as_deref(), Some("2021-01-01T00:00:00.000Z"));
    assert!(snap.days_remaining.unwrap() < -1000);
    assert_eq!(snap.subject.as_deref(), Some("O=Parity Org, C=PL"));
    assert_eq!(snap.issuer.as_deref(), Some("O=Parity Org, C=PL"));

    let http = url::Url::parse("http://127.0.0.1/").unwrap();
    assert_eq!(
        fetch_snapshot_via_tls(&http, Some(1000), true)
            .await
            .unwrap(),
        None
    );
}

// TS: 'performs TCP connect checks without issuing HTTP requests'.
#[tokio::test]
async fn tcp_checks() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let c = checker();
    let mut i = input(&format!("tcp://127.0.0.1:{port}"));
    i.monitor_type = Some("TCP".into());
    let r = c.perform_check(&i).await;
    assert!(r.is_up, "{r:?}");
    assert_eq!(
        (r.status_code, r.error.clone(), r.ssl.clone()),
        (None, None, None)
    );

    drop(listener);
    let r = c.perform_check(&i).await;
    assert_eq!(
        r.error,
        Some(format!("connect ECONNREFUSED 127.0.0.1:{port}"))
    );

    i.url = "tcp://127.0.0.1".into();
    assert_eq!(
        c.perform_check(&i).await.error.as_deref(),
        Some("TCP target must include a host and port")
    );
    i.url = "http://127.0.0.1:80".into(); // default port -> empty URL.port in JS
    assert_eq!(
        c.perform_check(&i).await.error.as_deref(),
        Some("TCP target must include a host and port")
    );
    i.url = "not a url".into();
    assert_eq!(
        c.perform_check(&i).await.error.as_deref(),
        Some("Invalid URL")
    );
}

#[tokio::test]
async fn tcp_connect_timeout_message() {
    // TEST-NET-1 is not routed; the SYN is dropped and the timeout fires.
    let mut i = input("tcp://192.0.2.1:81");
    i.monitor_type = Some("TCP".into());
    i.timeout_seconds = 1.0;
    let r = checker().perform_check(&i).await;
    assert_eq!(
        r.error.as_deref(),
        Some("TCP connect timed out after 1s"),
        "{r:?}"
    );
}

// TS: 'performs DNS checks and matches expected answers' and
// 'fails DNS checks when expected answer is missing'.
#[tokio::test]
async fn dns_checks_against_local_server() {
    let mut zone: HashMap<String, Vec<_>> = HashMap::new();
    zone.insert(
        "example.test".into(),
        vec![
            a("1.1.1.1"),
            a("1.0.0.1"),
            aaaa("2606:4700::1111"),
            mx(10, "mail.example.test."),
            mx(20, "backup.example.test."),
            txt(&["v=spf1 ", "-all"]),
            ns("ns1.example.test."),
        ],
    );
    zone.insert("www.example.test".into(), vec![cname("example.test.")]);
    zone.insert("empty.example.test".into(), vec![]);
    let dns = serve_dns(zone).await;
    let c = Checker::with_parts(
        Arc::new(SystemLookup),
        DnsResolver::with_nameserver(dns.addr),
    );

    let run = |rtype: &str, url: &str, expected: Option<&str>| {
        let mut i = input(url);
        i.monitor_type = Some("DNS".into());
        i.dns_record_type = rtype.into();
        i.expected_body = expected.map(str::to_string);
        let c = c.clone();
        async move { c.perform_check(&i).await }
    };

    let r = run("A", "dns://example.test", Some("1.1.1.1")).await;
    assert!(r.is_up, "{r:?}");
    let r = run("A", "dns://example.test", Some("198.51.100.4")).await;
    assert_eq!(
        r.error.as_deref(),
        Some("DNS answer does not contain: 198.51.100.4 (1.1.1.1 | 1.0.0.1)")
    );
    let r = run("MX", "dns://example.test", Some("zzz")).await;
    assert_eq!(
        r.error.as_deref(),
        Some("DNS answer does not contain: zzz (10 mail.example.test | 20 backup.example.test)")
    );
    let r = run("TXT", "dns://example.test", Some("v=spf1 -all")).await;
    assert!(r.is_up, "{r:?}");
    let r = run("aaaa", "dns://example.test", Some("2606:4700::1111")).await;
    assert!(r.is_up, "{r:?}");
    let r = run("NS", "dns://example.test", Some("ns1.example.test")).await;
    assert!(r.is_up, "{r:?}");
    let r = run("CNAME", "dns://www.example.test", Some("zzz")).await;
    assert_eq!(
        r.error.as_deref(),
        Some("DNS answer does not contain: zzz (example.test)")
    );
    let r = run("SRV", "https://example.test/path", Some("  1.0.0.1  ")).await; // unsupported -> A; expected trimmed
    assert!(r.is_up, "{r:?}");
    let r = run("A", "dns://missing.example.test", None).await;
    assert_eq!(
        r.error.as_deref(),
        Some("queryA ENOTFOUND missing.example.test")
    );
    let r = run("TXT", "dns://empty.example.test", None).await;
    assert_eq!(
        r.error.as_deref(),
        Some("queryTxt ENODATA empty.example.test")
    );
    assert_eq!(r.status_code, None);
}
