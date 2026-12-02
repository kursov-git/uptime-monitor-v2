//! Shared parity fixtures. The TypeScript reference asserts the same files:
//! - packages/checker/test/parity-fixtures.test.ts
//! - apps/agent/test/parity-fixtures.test.ts

use std::collections::HashMap;
use std::net::IpAddr;
use std::path::PathBuf;

use serde_json::{json, Value};
use uptime_agent::checker::body::{evaluate_body_assertion, ResponseBody};
use uptime_agent::checker::guards::{
    assert_safe_check_targets, blocked_address_reason, blocked_target_reason_from_url, HostLookup,
    LookupFuture,
};
use uptime_agent::checker::{CheckInput, CheckResult, SslSnapshot};
use uptime_agent::config::{read_agent_env, AgentKeySource};
use uptime_agent::crypto::decrypt_agent_payload;
use uptime_agent::protocol::{
    build_buffered_result, build_check_input, calculate_sse_reconnect_delay_ms, parse_sse_event,
    should_resync_jobs_from_sse_event, AgentJob,
};

fn repo_file(rel: &str) -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(rel);
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    serde_json::from_str(&text).unwrap()
}

fn opt_str(v: &Value) -> Option<&str> {
    v.as_str()
}

/// Structural equality where numbers compare as f64 (8 == 8.0), like JS.
fn js_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(p, q)| js_equal(p, q))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(k, v)| y.get(k).is_some_and(|w| js_equal(v, w)))
        }
        _ => a == b,
    }
}

#[test]
fn body_assertions_match_ts_fixtures() {
    let fx = repo_file("packages/checker/test/fixtures/parity/body-assertions.json");
    let cases = fx["cases"].as_array().unwrap();
    assert!(cases.len() >= 30);
    for c in cases {
        let body = ResponseBody::from_bytes(c["rawBody"].as_str().unwrap().as_bytes());
        let got = evaluate_body_assertion(
            &body,
            opt_str(&c["expectedBody"]),
            opt_str(&c["type"]),
            opt_str(&c["path"]),
        );
        assert_eq!(
            got.as_deref(),
            opt_str(&c["expected"]),
            "case: {}",
            c["name"]
        );
    }
}

#[test]
fn url_and_address_reasons_match_ts_fixtures() {
    let fx = repo_file("packages/checker/test/fixtures/parity/target-guards.json");
    for c in fx["urlReasons"].as_array().unwrap() {
        let expected = c.get("expectedRust").unwrap_or(&c["expected"]);
        let got = blocked_target_reason_from_url(
            c["url"].as_str().unwrap(),
            c["allowPrivate"].as_bool().unwrap(),
        )
        .unwrap();
        assert_eq!(got, opt_str(expected), "url: {}", c["url"]);
    }
    for c in fx["addressReasons"].as_array().unwrap() {
        assert_eq!(
            blocked_address_reason(c["address"].as_str().unwrap()),
            opt_str(&c["expected"]),
            "address: {}",
            c["address"]
        );
    }
}

struct MapLookup(HashMap<String, Vec<IpAddr>>);

impl HostLookup for MapLookup {
    fn lookup(&self, host: &str) -> LookupFuture {
        let result = self
            .0
            .get(host)
            .cloned()
            .ok_or_else(|| std::io::Error::other(format!("getaddrinfo ENOTFOUND {host}")));
        Box::pin(async move { result })
    }
}

#[tokio::test]
async fn target_checks_match_ts_fixtures() {
    let fx = repo_file("packages/checker/test/fixtures/parity/target-guards.json");
    for c in fx["targetChecks"].as_array().unwrap() {
        let lookup = MapLookup(
            c["lookup"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(host, addrs)| {
                    (
                        host.clone(),
                        addrs
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|a| a.as_str().unwrap().parse().unwrap())
                            .collect(),
                    )
                })
                .collect(),
        );
        let targets: Vec<(String, Option<String>)> = c["targets"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| {
                (
                    t["label"].as_str().unwrap().to_string(),
                    t["url"].as_str().map(str::to_string),
                )
            })
            .collect();
        let borrowed: Vec<(&str, Option<&str>)> = targets
            .iter()
            .map(|(l, u)| (l.as_str(), u.as_deref()))
            .collect();
        let got = assert_safe_check_targets(&borrowed, false, &lookup)
            .await
            .err();
        assert_eq!(
            got.as_deref(),
            opt_str(&c["expectedError"]),
            "case: {}",
            c["name"]
        );
    }
}

// The UI marks every agentVersion other than CURRENT_AGENT_VERSION as outdated.
#[test]
fn crate_version_matches_ui_current_agent_version() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/shared/src/index.ts");
    let text = std::fs::read_to_string(&path).unwrap();
    let expected = format!("CURRENT_AGENT_VERSION = '{}'", env!("CARGO_PKG_VERSION"));
    assert!(
        text.contains(&expected),
        "{} must declare {expected}",
        path.display()
    );
    assert_eq!(uptime_agent::AGENT_VERSION, env!("CARGO_PKG_VERSION"));
}

fn agent_fixtures() -> Value {
    repo_file("apps/agent-rs/tests/fixtures/agent-protocol.json")
}

#[test]
fn sse_parsing_matches_ts_fixtures() {
    let fx = agent_fixtures();
    for c in fx["sseEvents"].as_array().unwrap() {
        let got = parse_sse_event(c["raw"].as_str().unwrap()).map(|e| {
            json!({
                "lastEventId": e.last_event_id,
                "event": e.event,
                "payload": e.payload,
            })
        });
        let got = got.unwrap_or(Value::Null);
        assert!(
            js_equal(&got, &c["expected"]),
            "raw {:?}: got {got}, expected {}",
            c["raw"],
            c["expected"]
        );
    }
    for c in fx["resync"].as_array().unwrap() {
        let payload = if c["payload"].is_null() {
            None
        } else {
            Some(&c["payload"])
        };
        assert_eq!(
            should_resync_jobs_from_sse_event(c["event"].as_str().unwrap(), payload),
            c["expected"].as_bool().unwrap(),
            "event {}",
            c["event"]
        );
    }
    for c in fx["sseBackoff"].as_array().unwrap() {
        assert_eq!(
            calculate_sse_reconnect_delay_ms(
                c["attempt"].as_u64().unwrap() as u32,
                c["random"].as_f64().unwrap()
            ),
            c["expected"].as_u64().unwrap(),
            "backoff {c}"
        );
    }
}

fn check_input_json(input: &CheckInput) -> Value {
    json!({
        "type": input.monitor_type,
        "url": input.url,
        "dnsRecordType": input.dns_record_type,
        "method": input.method,
        "timeoutSeconds": input.timeout_seconds,
        "expectedStatus": input.expected_status,
        "expectedBody": input.expected_body,
        "requestBody": input.request_body,
        "bodyAssertionType": input.body_assertion_type,
        "bodyAssertionPath": input.body_assertion_path,
        "headers": input.headers,
        "authMethod": input.auth_method,
        "authUrl": input.auth_url,
        "authPayload": input.auth_payload,
        "authTokenRegex": input.auth_token_regex,
        "sslExpiryEnabled": input.ssl_expiry_enabled,
        "sslExpiryThresholdDays": input.ssl_expiry_threshold_days,
        "allowPrivateTargets": input.allow_private_targets,
    })
}

#[test]
fn check_inputs_and_buffered_results_match_ts_fixtures() {
    let fx = agent_fixtures();
    for c in fx["checkInputs"].as_array().unwrap() {
        let job: AgentJob = serde_json::from_value(c["job"].clone()).unwrap();
        let input = build_check_input(
            &job,
            c["authPayload"].as_str().map(str::to_string),
            c["allowPrivate"].as_bool().unwrap(),
        );
        let got = check_input_json(&input);
        assert!(js_equal(&got, &c["expected"]), "{}: got {got}", c["name"]);
    }
    for c in fx["bufferedResults"].as_array().unwrap() {
        let job: AgentJob = serde_json::from_value(c["job"].clone()).unwrap();
        let r = &c["result"];
        let result = CheckResult {
            is_up: r["isUp"].as_bool().unwrap(),
            response_time_ms: r["responseTimeMs"].as_u64().unwrap(),
            status_code: r["statusCode"].as_u64().map(|s| s as u16),
            error: r["error"].as_str().map(str::to_string),
            ssl: if r["ssl"].is_null() {
                None
            } else {
                Some(serde_json::from_value::<SslSnapshot>(r["ssl"].clone()).unwrap())
            },
        };
        let built = build_buffered_result(
            &job,
            &result,
            c["checkedAt"].as_str().unwrap().into(),
            c["idempotencyKey"].as_str().unwrap().into(),
        );
        let got = serde_json::to_value(&built).unwrap();
        assert!(js_equal(&got, &c["expected"]), "{}: got {got}", c["name"]);
    }
}

#[test]
fn decryption_matches_ts_fixtures() {
    let fx = agent_fixtures();
    for c in fx["decrypt"].as_array().unwrap() {
        let keys = AgentKeySource {
            encryption_keys_by_version: c["keys"]["byVersion"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(v, k)| (v.parse().unwrap(), k.as_str().unwrap().to_string()))
                .collect(),
            fallback_encryption_key: c["keys"]["fallback"].as_str().map(str::to_string),
        };
        let got = decrypt_agent_payload(
            c["ciphertext"].as_str(),
            c["keyVersion"].as_u64().unwrap(),
            &keys,
        );
        assert_eq!(
            got.as_deref(),
            c["expected"].as_str(),
            "case: {}",
            c["name"]
        );
    }
}

#[test]
fn config_matches_ts_fixtures() {
    let fx = agent_fixtures();
    for c in fx["config"].as_array().unwrap() {
        let env: Vec<(String, String)> = c["env"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string()))
            .collect();
        let result = read_agent_env(env);
        if let Some(err) = c.get("error") {
            let e = result.expect_err(c["name"].as_str().unwrap());
            assert!(
                e.0.contains(err.as_str().unwrap()),
                "{}: {}",
                c["name"],
                e.0
            );
            continue;
        }
        let env = result.unwrap_or_else(|e| panic!("{}: {e}", c["name"]));
        let got = json!({
            "mainServerUrl": env.main_server_url,
            "agentToken": env.agent_token,
            "httpTimeoutMs": env.http_timeout_ms,
            "bufferMax": env.buffer_max,
            "resultMaxBatch": env.result_max_batch,
            "maxConcurrency": env.max_concurrency,
            "allowPrivateMonitorTargets": env.allow_private_monitor_targets,
            "encryptionKeysByVersion": env.keys.encryption_keys_by_version.iter()
                .map(|(v, k)| (v.to_string(), Value::String(k.clone()))).collect::<serde_json::Map<_, _>>(),
            "fallbackEncryptionKey": env.keys.fallback_encryption_key,
        });
        assert!(js_equal(&got, &c["expected"]), "{}: got {got}", c["name"]);
    }
}
