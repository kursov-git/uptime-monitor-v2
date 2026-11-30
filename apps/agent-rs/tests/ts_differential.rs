//! Differential parity test: the same scenarios run through the real
//! TypeScript checker (`packages/checker/dist`, via tests/ts-oracle/run-checker.cjs)
//! and through the Rust checker, against the same local servers. Results and
//! the requests each implementation sent are compared.
//!
//! Needs `node` and `npm ci && npm run build:shared` in the repo root, so it is
//! ignored by default:
//!     cargo test --test ts_differential -- --ignored --nocapture

mod support;

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use base64::Engine;
use serde_json::{json, Value};
use support::*;
use tokio::io::AsyncWriteExt;
use uptime_agent::checker::dns::DnsResolver;
use uptime_agent::checker::{CheckInput, CheckResult, Checker, SystemLookup};

/// Messages that differ on purpose; anything else that differs fails the test.
const KNOWN_DIVERGENCES: &[(&str, &str)] = &[(
    "tls-selfsigned",
    "OpenSSL says 'self-signed certificate' (DEPTH_ZERO_SELF_SIGNED_CERT); rustls only reports UnknownIssuer, mapped to Node's UNABLE_TO_VERIFY_LEAF_SIGNATURE text. Both are in the axios-retry deny list, so retry behaviour is identical.",
)];

fn base(url: &str) -> Value {
    json!({
        "type": "HTTP", "url": url, "dnsRecordType": "A", "method": "GET", "timeoutSeconds": 5,
        "expectedStatus": 200, "expectedBody": null, "requestBody": null, "bodyAssertionType": "AUTO",
        "bodyAssertionPath": null, "headers": null, "authMethod": "NONE", "authUrl": null,
        "authPayload": null, "authTokenRegex": null, "sslExpiryEnabled": false,
        "sslExpiryThresholdDays": 14, "allowPrivateTargets": true
    })
}

fn with(mut v: Value, patch: Value) -> Value {
    for (k, val) in patch.as_object().unwrap() {
        v[k] = val.clone();
    }
    v
}

fn to_input(v: &Value) -> CheckInput {
    let s = |k: &str| v[k].as_str().map(str::to_string);
    CheckInput {
        monitor_type: s("type"),
        url: s("url").unwrap(),
        dns_record_type: s("dnsRecordType").unwrap_or_else(|| "A".into()),
        method: s("method").unwrap_or_default(),
        timeout_seconds: v["timeoutSeconds"].as_f64().unwrap(),
        expected_status: v["expectedStatus"].as_f64().unwrap(),
        expected_body: s("expectedBody"),
        request_body: s("requestBody"),
        body_assertion_type: s("bodyAssertionType"),
        body_assertion_path: s("bodyAssertionPath"),
        headers: s("headers"),
        auth_method: s("authMethod").unwrap(),
        auth_url: s("authUrl"),
        auth_payload: s("authPayload"),
        auth_token_regex: s("authTokenRegex"),
        ssl_expiry_enabled: v["sslExpiryEnabled"].as_bool().unwrap(),
        ssl_expiry_threshold_days: v["sslExpiryThresholdDays"].as_f64().unwrap(),
        allow_private_targets: v["allowPrivateTargets"].as_bool().unwrap(),
    }
}

fn result_json(r: &CheckResult) -> Value {
    json!({
        "isUp": r.is_up, "statusCode": r.status_code, "error": r.error,
        "ssl": r.ssl.as_ref().map(|s| json!({
            "expiresAt": s.expires_at, "daysRemaining": s.days_remaining, "issuer": s.issuer, "subject": s.subject
        })),
    })
}

fn comparable(result: &Value) -> Value {
    json!({ "isUp": result["isUp"], "statusCode": result["statusCode"], "error": result["error"], "ssl": result["ssl"] })
}

/// Request as seen by the server, with the implementation prefix removed.
fn normalize_request(req: &Req, prefix: &str) -> Value {
    let strip = |s: &str| s.replace(prefix, "/IMPL");
    let mut headers = BTreeMap::new();
    for name in [
        "content-type",
        "authorization",
        "referer",
        "user-agent",
        "accept",
        "accept-encoding",
        "x-num",
        "x-bool",
        "x-keep",
    ] {
        if let Some(v) = req.header(name) {
            headers.insert(name.to_string(), strip(v));
        }
    }
    if let Some(cookie) = req.header("cookie") {
        let mut parts: Vec<&str> = cookie.split("; ").collect();
        parts.sort();
        headers.insert("cookie".into(), parts.join("; "));
    }
    json!({ "method": req.method, "path": strip(&req.path), "body": strip(&req.body_str()), "headers": headers })
}

fn pem(der: &[u8]) -> String {
    let b64 = base64::engine::general_purpose::STANDARD.encode(der);
    let lines: Vec<&str> = b64
        .as_bytes()
        .chunks(64)
        .map(|c| std::str::from_utf8(c).unwrap())
        .collect();
    format!(
        "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----\n",
        lines.join("\n")
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs node + `npm run build:shared`; run with --ignored"]
async fn ts_and_rust_checkers_agree() {
    uptime_agent::install_crypto_provider();
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    assert!(
        repo.join("packages/checker/dist/index.js").exists(),
        "run `npm ci && npm run build:shared` in the repo root first"
    );

    // --- servers -------------------------------------------------------
    let other = serve(|_| reply(200, "other host")).await;
    let other_port = other.addr.port();
    let resets: Arc<Mutex<HashMap<String, usize>>> = Arc::default();
    let resets2 = resets.clone();
    let srv = serve(move |req| {
        let mut segs = req.path.splitn(4, '/'); // "", impl, scenario, rest
        segs.next();
        let imp = segs.next().unwrap_or("").to_string();
        let scenario = segs.next().unwrap_or("").to_string();
        let rest = segs.next().unwrap_or("").to_string();
        let prefix = format!("/{imp}/{scenario}");
        match (scenario.as_str(), rest.as_str(), req.method.as_str()) {
            ("mismatch", _, _) => reply(503, "down"),
            ("csrf", "login", "GET") => reply_with(200, &[("Set-Cookie", "csrftoken=pre123; Path=/")], b"<html><input type=\"hidden\" name=\"csrfmiddlewaretoken\" value=\"csrf123\"></html>"),
            ("csrf", "login", "POST") => reply_with(302, &[("Set-Cookie", "sessionid=sess456; Path=/; HttpOnly"), ("Location", "/elsewhere")], b"{\"token\":\"bearer-xyz\"}"),
            ("form-json", "login", _) => reply(200, "token=abc123"),
            ("form-urlenc", "login", _) => reply(200, "{}"),
            ("form-fail", "login", _) => reply(401, "no"),
            ("redirect-post-302", "start", _) => Reply::Http { status: 302, headers: vec![("Location".into(), format!("{prefix}/final"))], body: Vec::new() },
            ("redirect-post-307", "start", _) => Reply::Http { status: 307, headers: vec![("Location".into(), format!("{prefix}/final"))], body: Vec::new() },
            ("redirect-303-put", "start", _) => Reply::Http { status: 303, headers: vec![("Location".into(), "final".into())], body: Vec::new() },
            ("redirect-cross", "start", _) => Reply::Http { status: 301, headers: vec![("Location".into(), format!("http://localhost:{other_port}{prefix}/landing"))], body: Vec::new() },
            ("redirect-loop", _, _) => Reply::Http { status: 302, headers: vec![("Location".into(), format!("{prefix}/again"))], body: Vec::new() },
            ("reset-retry", _, _) => {
                let mut map = resets2.lock().unwrap();
                let n = map.entry(imp.clone()).or_insert(0);
                *n += 1;
                if *n <= 2 { Reply::Reset } else { reply(200, "recovered") }
            }
            ("slow-timeout", _, _) => Reply::Delay(std::time::Duration::from_millis(2500), Box::new(reply(200, "late"))),
            ("gzip-jsonpath", _, _) => {
                use std::io::Write;
                let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
                enc.write_all(b"{\"nested\":{\"state\":\"ready\"},\"n\":1.50}").unwrap();
                reply_with(200, &[("Content-Encoding", "gzip"), ("Content-Type", "application/json")], &enc.finish().unwrap())
            }
            ("json-contains", _, _) => reply_with(200, &[("Content-Type", "application/json")], b"{ \"b\" : 1.0, \"1\": [true, null] }"),
            ("bad-json", _, _) => reply_with(200, &[("Content-Type", "application/json")], b"oops {"),
            ("json-string", _, _) => reply(200, "\"plain string\""),
            ("astral", _, _) => reply(200, "\u{1F600}"),
            ("signed-unicode-escape", _, _) => reply(200, "{\"status\":\"\\u+123\"}"),
            ("lone-surrogate-json", _, _) => reply_with(200, &[("Content-Type", "application/json")], b"{\"status\":\"ok\",\"text\":\"\\ud800\"}"),
            ("overflow-number", _, _) => reply(200, "{\"value\":1e400,\"n\":-0}"),
            ("token-astral", "login", _) => reply(200, "token=\u{1F600}x"),
            ("bom", _, _) => reply(200, "\u{feff}{\"a\":{\"b\":[10,20]}}"),
            ("set-cookie-then-redirect", "start", _) => Reply::Http { status: 302, headers: vec![("Set-Cookie".into(), "k=v; Path=/".into()), ("Location".into(), format!("{prefix}/final"))], body: Vec::new() },
            _ => reply(200, "ok"),
        }
    })
    .await;
    let closed_port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let tcp_open = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tcp_open_port = tcp_open.local_addr().unwrap().port();
    let _tcp_accept = tokio::spawn(async move {
        loop {
            let _ = tcp_open.accept().await;
        }
    });

    let pki = ca_signed_localhost();
    let tls_ok = serve_tls(vec![pki.leaf_der.clone()], pki.leaf_key_der.clone(), |_| {
        reply(200, "tls ok")
    })
    .await;
    let selfsigned = self_signed(false);
    let tls_self = serve_tls(
        vec![selfsigned.leaf_der.clone()],
        selfsigned.leaf_key_der.clone(),
        |_| reply(200, "ok"),
    )
    .await;
    let expired = self_signed(true);
    let tls_expired = serve_tls(
        vec![expired.leaf_der.clone()],
        expired.leaf_key_der.clone(),
        |_| reply(200, "ok"),
    )
    .await;

    let mut zone: HashMap<String, Vec<_>> = HashMap::new();
    zone.insert(
        "example.test".into(),
        vec![
            a("1.1.1.1"),
            a("1.0.0.1"),
            mx(10, "mail.example.test."),
            mx(20, "backup.example.test."),
            txt(&["v=spf1 ", "-all"]),
            ns("ns1.example.test."),
        ],
    );
    zone.insert("www.example.test".into(), vec![cname("example.test.")]);
    zone.insert("empty.example.test".into(), vec![]);
    let dns = serve_dns(zone).await;

    let tmp = std::env::temp_dir().join(format!("agent-rs-diff-{}", std::process::id()));
    std::fs::create_dir_all(&tmp).unwrap();
    let ca_file = tmp.join("extra-ca.pem");
    std::fs::write(
        &ca_file,
        format!("{}{}", pem(&pki.ca_der), pem(&expired.leaf_der)),
    )
    .unwrap();

    // --- scenarios -----------------------------------------------------
    let http = |imp: &str, scenario: &str, rest: &str| {
        format!("http://{}/{imp}/{scenario}/{rest}", srv.addr)
    };
    let scenarios = |imp: &str| -> Vec<(&'static str, Value)> {
        let u = |s: &str, r: &str| http(imp, s, r);
        vec![
            ("ok", base(&u("ok", "health"))),
            ("mismatch", base(&u("mismatch", ""))),
            (
                "post-json",
                with(
                    base(&u("post-json", "")),
                    json!({"method": "post", "requestBody": " {\"beep\": \"boop\"} ", "headers": "{\"Content-Type\":\"application/json\"}"}),
                ),
            ),
            (
                "put-form",
                with(
                    base(&u("put-form", "")),
                    json!({"method": "PUT", "requestBody": "a=1"}),
                ),
            ),
            (
                "patch-quoted",
                with(
                    base(&u("patch-quoted", "")),
                    json!({"method": "PATCH", "requestBody": "hello", "headers": "{\"content-type\":\"application/json\"}"}),
                ),
            ),
            (
                "delete-body",
                with(
                    base(&u("delete-body", "")),
                    json!({"method": "DELETE", "requestBody": "x"}),
                ),
            ),
            (
                "get-with-body",
                with(
                    base(&u("get-with-body", "")),
                    json!({"requestBody": "ignored"}),
                ),
            ),
            (
                "basic-json",
                with(
                    base(&u("basic-json", "")),
                    json!({"authMethod": "BASIC", "authPayload": "{\"username\":\"worker_user\",\"password\":\"worker_pass\"}"}),
                ),
            ),
            (
                "basic-raw",
                with(
                    base(&u("basic-raw", "")),
                    json!({"authMethod": "BASIC", "authPayload": "raw:creds"}),
                ),
            ),
            (
                "basic-partial-json",
                with(
                    base(&u("basic-partial-json", "")),
                    json!({"authMethod": "BASIC", "authPayload": "{\"username\":\"only\"}"}),
                ),
            ),
            (
                "csrf",
                with(
                    base(&u("csrf", "endpoint")),
                    json!({"timeoutSeconds": 10, "authMethod": "CSRF_FORM_LOGIN", "authUrl": u("csrf", "login"), "authPayload": "{\"username\":\"alice\",\"password\":\"s&cret\",\"n\":2}", "authTokenRegex": "\"token\":\"([^\"]+)\""}),
                ),
            ),
            (
                "form-json",
                with(
                    base(&u("form-json", "main")),
                    json!({"authMethod": "FORM_LOGIN", "authUrl": u("form-json", "login"), "authPayload": "{ \"user\": \"u\", \"n\": 1.0 }", "authTokenRegex": "token=(\\w+)"}),
                ),
            ),
            (
                "form-urlenc",
                with(
                    base(&u("form-urlenc", "main")),
                    json!({"authMethod": "FORM_LOGIN", "authUrl": u("form-urlenc", "login"), "authPayload": "user=u&pass=p"}),
                ),
            ),
            (
                "form-fail",
                with(
                    base(&u("form-fail", "main")),
                    json!({"authMethod": "FORM_LOGIN", "authUrl": u("form-fail", "login"), "authPayload": "user=u&pass=p"}),
                ),
            ),
            (
                "redirect-post-302",
                with(
                    base(&u("redirect-post-302", "start")),
                    json!({"method": "POST", "requestBody": "x=1"}),
                ),
            ),
            (
                "redirect-post-307",
                with(
                    base(&u("redirect-post-307", "start")),
                    json!({"method": "POST", "requestBody": "x=1"}),
                ),
            ),
            (
                "redirect-303-put",
                with(
                    base(&u("redirect-303-put", "start")),
                    json!({"method": "PUT", "requestBody": "x=1", "headers": "{\"Content-Type\":\"text/plain\"}"}),
                ),
            ),
            (
                "redirect-cross",
                with(
                    base(&u("redirect-cross", "start")),
                    json!({"headers": "{\"Authorization\":\"Bearer secret\",\"X-Keep\":\"1\"}"}),
                ),
            ),
            ("redirect-loop", base(&u("redirect-loop", "start"))),
            (
                "set-cookie-then-redirect",
                base(&u("set-cookie-then-redirect", "start")),
            ),
            (
                "reset-retry",
                with(base(&u("reset-retry", "")), json!({"timeoutSeconds": 10})),
            ),
            (
                "refused-budget",
                with(
                    base(&format!("http://127.0.0.1:{closed_port}/")),
                    json!({"timeoutSeconds": 2}),
                ),
            ),
            (
                "refused-post",
                with(
                    base(&format!("http://127.0.0.1:{closed_port}/")),
                    json!({"method": "POST", "timeoutSeconds": 10}),
                ),
            ),
            (
                "slow-timeout",
                with(base(&u("slow-timeout", "")), json!({"timeoutSeconds": 1})),
            ),
            (
                "gzip-jsonpath",
                with(
                    base(&u("gzip-jsonpath", "")),
                    json!({"expectedBody": "ready", "bodyAssertionType": "JSON_PATH_EQUALS", "bodyAssertionPath": "nested.state"}),
                ),
            ),
            (
                "gzip-number",
                with(
                    base(&u("gzip-jsonpath", "")),
                    json!({"expectedBody": "1.5", "bodyAssertionType": "JSON_PATH_EQUALS", "bodyAssertionPath": "n"}),
                ),
            ),
            (
                "json-contains",
                with(
                    base(&u("json-contains", "")),
                    json!({"expectedBody": "{\"1\":[true,null],\"b\":1}", "bodyAssertionType": "CONTAINS"}),
                ),
            ),
            (
                "bad-json",
                with(
                    base(&u("bad-json", "")),
                    json!({"expectedBody": "oops {", "bodyAssertionType": "CONTAINS"}),
                ),
            ),
            (
                "bad-json-path",
                with(
                    base(&u("bad-json", "")),
                    json!({"expectedBody": "x", "bodyAssertionType": "JSON_PATH_EQUALS", "bodyAssertionPath": "a"}),
                ),
            ),
            (
                "json-string",
                with(
                    base(&u("json-string", "")),
                    json!({"expectedBody": "^plain", "bodyAssertionType": "REGEX"}),
                ),
            ),
            (
                "bom",
                with(
                    base(&u("bom", "")),
                    json!({"expectedBody": "20", "bodyAssertionType": "JSON_PATH_EQUALS", "bodyAssertionPath": "a.b[1]"}),
                ),
            ),
            (
                "auto-regex-miss",
                with(base(&u("ok", "")), json!({"expectedBody": "\\d{3}"})),
            ),
            (
                "astral-dot",
                with(
                    base(&u("astral", "")),
                    json!({"expectedBody": "^.$", "bodyAssertionType": "REGEX"}),
                ),
            ),
            (
                "astral-literal",
                with(
                    base(&u("astral", "")),
                    json!({"expectedBody": "^\u{1F600}+$", "bodyAssertionType": "REGEX"}),
                ),
            ),
            (
                "astral-literal-miss",
                with(
                    base(&u("astral", "")),
                    json!({"expectedBody": "^\u{1F603}$", "bodyAssertionType": "REGEX"}),
                ),
            ),
            (
                "signed-unicode-escape",
                with(
                    base(&u("signed-unicode-escape", "")),
                    json!({"expectedBody": "x", "bodyAssertionType": "JSON_PATH_EQUALS", "bodyAssertionPath": "status"}),
                ),
            ),
            (
                "astral-two-units",
                with(
                    base(&u("astral", "")),
                    json!({"expectedBody": "^..$", "bodyAssertionType": "REGEX"}),
                ),
            ),
            (
                "lone-surrogate-json",
                with(
                    base(&u("lone-surrogate-json", "")),
                    json!({"expectedBody": "ok", "bodyAssertionType": "JSON_PATH_EQUALS", "bodyAssertionPath": "status"}),
                ),
            ),
            (
                "overflow-number",
                with(
                    base(&u("overflow-number", "")),
                    json!({"expectedBody": "{\"value\":null,\"n\":0}", "bodyAssertionType": "CONTAINS"}),
                ),
            ),
            (
                "token-astral",
                with(
                    base(&u("token-astral", "main")),
                    json!({"authMethod": "FORM_LOGIN", "authUrl": u("token-astral", "login"), "authPayload": "a=b", "authTokenRegex": "token=(..)"}),
                ),
            ),
            (
                "header-latin1",
                with(
                    base(&u("header-latin1", "")),
                    json!({"headers": "{\"X-Num\":\"caf\\u00e9\"}"}),
                ),
            ),
            (
                "header-invalid-char",
                with(
                    base(&u("header-invalid-char", "")),
                    json!({"method": "POST", "headers": "{\"X-Num\":\"\\u0100\"}"}),
                ),
            ),
            (
                "method-foo",
                with(
                    base(&u("method-foo", "")),
                    json!({"method": "FOO", "headers": "{\"X-Num\": 5, \"X-Bool\": true, \"X-Null\": null}"}),
                ),
            ),
            (
                "method-head",
                with(base(&u("method-head", "")), json!({"method": "head"})),
            ),
            (
                "method-purge",
                with(base(&u("method-purge", "")), json!({"method": "PURGE"})),
            ),
            (
                "ssrf-loopback",
                with(base(&u("ssrf", "")), json!({"allowPrivateTargets": false})),
            ),
            (
                "ssrf-auth",
                with(
                    base("https://example.com/"),
                    json!({"allowPrivateTargets": false, "authMethod": "FORM_LOGIN", "authUrl": "http://localhost/login", "authPayload": "a=b"}),
                ),
            ),
            ("invalid-url", base("not a url")),
            (
                "unsupported-protocol",
                with(base("ftp://127.0.0.1/file"), json!({"timeoutSeconds": 2})),
            ),
            (
                "tls-trusted",
                with(
                    base(&tls_ok.https_url("localhost", "/")),
                    json!({"sslExpiryEnabled": true}),
                ),
            ),
            (
                "tls-selfsigned",
                with(
                    base(&tls_self.https_url("localhost", "/")),
                    json!({"timeoutSeconds": 10}),
                ),
            ),
            (
                "tls-expired-post",
                with(
                    base(&tls_expired.https_url("localhost", "/")),
                    json!({"method": "POST", "sslExpiryEnabled": true}),
                ),
            ),
            (
                "tcp-open",
                with(
                    base(&format!("tcp://127.0.0.1:{tcp_open_port}")),
                    json!({"type": "TCP"}),
                ),
            ),
            (
                "tcp-closed",
                with(
                    base(&format!("tcp://127.0.0.1:{closed_port}")),
                    json!({"type": "TCP"}),
                ),
            ),
            (
                "tcp-noport",
                with(base("tcp://127.0.0.1"), json!({"type": "TCP"})),
            ),
            (
                "tcp-default-port",
                with(base("http://127.0.0.1:80/"), json!({"type": "TCP"})),
            ),
            (
                "dns-a",
                with(
                    base("dns://example.test"),
                    json!({"type": "DNS", "expectedBody": "1.1.1.1"}),
                ),
            ),
            (
                "dns-a-miss",
                with(
                    base("dns://example.test"),
                    json!({"type": "DNS", "expectedBody": "198.51.100.4"}),
                ),
            ),
            (
                "dns-mx",
                with(
                    base("dns://example.test"),
                    json!({"type": "DNS", "dnsRecordType": "MX", "expectedBody": "zzz"}),
                ),
            ),
            (
                "dns-txt",
                with(
                    base("dns://example.test"),
                    json!({"type": "DNS", "dnsRecordType": "txt", "expectedBody": " v=spf1 -all "}),
                ),
            ),
            (
                "dns-ns",
                with(
                    base("dns://example.test"),
                    json!({"type": "DNS", "dnsRecordType": "NS", "expectedBody": "nope"}),
                ),
            ),
            (
                "dns-cname",
                with(
                    base("dns://www.example.test"),
                    json!({"type": "DNS", "dnsRecordType": "CNAME", "expectedBody": "zzz"}),
                ),
            ),
            (
                "dns-nxdomain",
                with(base("dns://missing.example.test"), json!({"type": "DNS"})),
            ),
            (
                "dns-nodata",
                with(
                    base("dns://empty.example.test"),
                    json!({"type": "DNS", "dnsRecordType": "TXT"}),
                ),
            ),
        ]
    };

    // --- TS oracle -----------------------------------------------------
    let ts_cases: Vec<Value> = scenarios("ts")
        .into_iter()
        .map(|(n, i)| json!({"name": n, "input": i}))
        .collect();
    let mut child = tokio::process::Command::new("node")
        .arg(repo.join("apps/agent-rs/tests/ts-oracle/run-checker.cjs"))
        .env("NODE_EXTRA_CA_CERTS", &ca_file)
        .current_dir(&repo)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("node");
    let payload = json!({"dnsServer": dns.addr.to_string(), "cases": ts_cases}).to_string();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(payload.as_bytes())
        .await
        .unwrap();
    let out = child.wait_with_output().await.unwrap();
    assert!(out.status.success(), "TS oracle failed");
    let ts_results: Vec<Value> = serde_json::from_slice(&out.stdout).unwrap();

    // --- Rust ----------------------------------------------------------
    let rs_checker = Checker::with_extra_roots(
        Arc::new(SystemLookup),
        DnsResolver::with_nameserver(dns.addr),
        &[pki.ca_der.clone(), expired.leaf_der.clone()],
    );
    let mut rs_results = Vec::new();
    for (name, input) in scenarios("rs") {
        let started = std::time::Instant::now();
        let r = rs_checker.perform_check(&to_input(&input)).await;
        rs_results.push(json!({"name": name, "result": result_json(&r), "elapsedMs": started.elapsed().as_millis() as u64}));
    }

    // --- compare -------------------------------------------------------
    let requests = srv.requests();
    let other_requests = other.requests();
    let reqs_for = |imp: &str, scenario: &str| -> Vec<Value> {
        let prefix = format!("/{imp}/{scenario}/");
        let prefix_trim = format!("/{imp}/{scenario}");
        requests
            .iter()
            .chain(other_requests.iter())
            .filter(|r| r.path.starts_with(&prefix))
            .map(|r| normalize_request(r, &prefix_trim))
            .collect()
    };

    let mut mismatches = Vec::new();
    let known: HashMap<&str, &str> = KNOWN_DIVERGENCES.iter().copied().collect();
    let checked = AtomicUsize::new(0);
    println!(
        "{:<26} {:>7} {:>7}  result (TS == Rust unless marked)",
        "scenario", "ts ms", "rs ms"
    );
    for (ts, rs) in ts_results.iter().zip(&rs_results) {
        let name = ts["name"].as_str().unwrap();
        assert_eq!(name, rs["name"].as_str().unwrap());
        checked.fetch_add(1, Ordering::SeqCst);
        let (t, r) = (comparable(&ts["result"]), comparable(&rs["result"]));
        let (tq, rq) = (reqs_for("ts", name), reqs_for("rs", name));
        let (te, re) = (
            ts["elapsedMs"].as_u64().unwrap(),
            rs["elapsedMs"].as_u64().unwrap(),
        );
        let timing_ok = te.abs_diff(re) <= 700;
        let same = t == r && tq == rq && timing_ok;
        let marker = if same {
            "same"
        } else if known.contains_key(name) {
            "KNOWN DIVERGENCE"
        } else {
            "MISMATCH"
        };
        println!("{name:<26} {te:>7} {re:>7}  {marker}: {}", t);
        if !same {
            if t != r {
                println!("    ts: {t}\n    rs: {r}");
            }
            if tq != rq {
                println!(
                    "    ts requests: {}\n    rs requests: {}",
                    json!(tq),
                    json!(rq)
                );
            }
            if !known.contains_key(name) {
                mismatches.push(name.to_string());
            }
        }
    }
    for (name, why) in KNOWN_DIVERGENCES {
        println!("known divergence {name}: {why}");
    }
    let _ = std::fs::remove_dir_all(&tmp);
    assert_eq!(checked.load(Ordering::SeqCst), rs_results.len());
    assert!(
        mismatches.is_empty(),
        "unexpected TS/Rust differences: {mismatches:?}"
    );
}
