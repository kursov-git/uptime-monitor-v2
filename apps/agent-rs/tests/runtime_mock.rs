//! End-to-end run of the `uptime-agent-rs` binary against a mock control plane
//! that speaks the `/api/agent/*` contract (server/src/routes/agent.ts):
//! jobs bootstrap, SSE resync with Last-Event-ID, SSE reconnect backoff,
//! heartbeat with RESYNC_JOBS, batched results with a failed POST retained,
//! authPayloadEncrypted decryption, and SIGTERM flush. Samples the agent RSS.
//!
//! `AGENT_BIN=/path/to/uptime-agent-rs` runs a specific (e.g. release) build.

mod support;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use support::*;
use tokio::io::AsyncReadExt;

const TOKEN: &str = "test-agent-token-not-a-secret";
const KEY: &str = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
// Node crypto, server format (16-byte IV); same constant as the shared fixtures.
const ENC_BASIC: &str = "enc:a0a1a2a3a4a5a6a7a8a9aaabacadaeaf:2ca2593c087cd51d7c86a388438bb07c:518156cf7dbfa317aefb3d8bcf64ffffe02061555c4430df8e6505c47d171ca57c524210e6a4d0cf8a2b4d";
const ID_HTTP: &str = "11111111-1111-4111-8111-111111111111";
const ID_TCP: &str = "22222222-2222-4222-8222-222222222222";
const ID_DOWN: &str = "33333333-3333-4333-8333-333333333333";

#[derive(Default)]
struct Plane {
    started: Option<Instant>,
    events: Vec<String>,
    jobs_calls: usize,
    sse_calls: Vec<(u64, Option<String>)>,
    heartbeats: Vec<Value>,
    result_posts: Vec<(u64, Vec<Value>, u16)>,
    auth_failures: usize,
}

fn ms(p: &Plane) -> u64 {
    p.started.unwrap().elapsed().as_millis() as u64
}

fn job(id: &str, kind: &str, url: &str, extra: Value) -> Value {
    let mut j = json!({
        "monitorId": id, "type": kind, "url": url, "dnsRecordType": "A", "method": "GET",
        "intervalSeconds": 1, "timeoutMs": 2000, "expectedStatus": 200, "expectedBody": null,
        "requestBody": null, "bodyAssertionType": null, "bodyAssertionPath": null, "headers": null,
        "authMethod": "NONE", "authUrl": null, "authPayloadEncrypted": null, "authTokenRegex": null,
        "sslExpiryEnabled": false, "sslExpiryThresholdDays": 14, "authPayloadIv": null,
        "authPayloadTag": null, "keyVersion": 1, "version": 1764400000000u64
    });
    for (k, v) in extra.as_object().unwrap() {
        j[k] = v.clone();
    }
    j
}

fn rss_kb(pid: u32) -> Option<(u64, u64)> {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let field = |name: &str| {
        status
            .lines()
            .find(|l| l.starts_with(name))
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|v| v.parse().ok())
    };
    Some((field("VmRSS:")?, field("VmHWM:")?))
}

fn assert_result_item(item: &Value) {
    // Mirrors resultItemSchema in server/src/routes/agent.ts.
    let key = item["idempotencyKey"].as_str().unwrap();
    let monitor = item["monitorId"].as_str().unwrap();
    assert!(
        key.len() >= 8 && key.starts_with(&format!("{monitor}:")),
        "{item}"
    );
    assert_eq!(monitor.len(), 36);
    let checked = item["checkedAt"].as_str().unwrap();
    assert!(
        chrono::DateTime::parse_from_rfc3339(checked).is_ok()
            && checked.ends_with('Z')
            && checked.len() == 24,
        "{checked}"
    );
    assert!(item["isUp"].is_boolean());
    assert!(item["responseTimeMs"].is_u64());
    assert!(
        item["statusCode"].is_null() || (100..=599).contains(&item["statusCode"].as_u64().unwrap())
    );
    assert!(item["error"].is_null() || item["error"].as_str().unwrap().len() <= 4000);
    assert!(
        item.get("meta").is_none(),
        "no ssl meta expected in this scenario: {item}"
    );
    let keys: Vec<&String> = item.as_object().unwrap().keys().collect();
    assert_eq!(
        keys,
        [
            "idempotencyKey",
            "monitorId",
            "checkedAt",
            "isUp",
            "responseTimeMs",
            "statusCode",
            "error"
        ]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agent_binary_against_mock_control_plane() {
    // Monitored targets.
    let target = serve(|req| match req.path.as_str() {
        "/basic" => {
            let expected = "Basic cHJvYmU6cMOkc3N3b3Jk"; // probe:pässword
            if req.header("authorization") == Some(expected) {
                reply(200, "ok")
            } else {
                reply(401, "bad auth")
            }
        }
        "/down" => reply(503, "down"),
        _ => reply(200, "ok"),
    })
    .await;
    let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let tcp_url = format!("tcp://{}", tcp.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let _ = tcp.accept().await;
        }
    });

    let jobs_v1 = json!([
        job(
            ID_HTTP,
            "HTTP",
            &target.url("/basic"),
            json!({"authMethod": "BASIC", "authPayloadEncrypted": ENC_BASIC})
        ),
        job(ID_TCP, "TCP", &tcp_url, json!({})),
    ]);
    let jobs_v2 = json!([
        job(
            ID_HTTP,
            "HTTP",
            &target.url("/basic"),
            json!({"authMethod": "BASIC", "authPayloadEncrypted": ENC_BASIC})
        ),
        job(ID_DOWN, "HTTP", &target.url("/down"), json!({})),
    ]);

    let plane = Arc::new(Mutex::new(Plane {
        started: Some(Instant::now()),
        ..Default::default()
    }));
    let fail_results = Arc::new(AtomicBool::new(false));
    let result_calls = Arc::new(AtomicUsize::new(0));
    let (p, fail, calls) = (plane.clone(), fail_results.clone(), result_calls.clone());
    let control = serve(move |req| {
        let mut st = p.lock().unwrap();
        let t = ms(&st);
        if req.header("authorization") != Some(&format!("Bearer {TOKEN}")) {
            st.auth_failures += 1;
            return reply(401, "{\"error\":\"Unauthorized\"}");
        }
        match (req.method.as_str(), req.path.as_str()) {
            ("GET", "/api/agent/jobs") => {
                st.jobs_calls += 1;
                let jobs = if st.jobs_calls == 1 { &jobs_v1 } else { &jobs_v2 };
                let line = format!("{t:>6} ms  GET  /api/agent/jobs #{} -> {} jobs", st.jobs_calls, jobs.as_array().unwrap().len());
                st.events.push(line);
                let body = json!({"serverTime": "2026-11-29T00:00:00.000Z", "heartbeatIntervalSec": 1, "jobs": jobs});
                reply_with(200, &[("Content-Type", "application/json")], body.to_string().as_bytes())
            }
            ("GET", "/api/agent/stream") => {
                let last = req.header("last-event-id").map(str::to_string);
                st.sse_calls.push((t, last.clone()));
                let n = st.sse_calls.len();
                st.events.push(format!("{t:>6} ms  GET  /api/agent/stream #{n} Last-Event-ID={last:?}"));
                match n {
                    1 => Reply::Sse {
                        script: vec![
                            (Duration::ZERO, "event: connected\ndata: {\"status\":\"ok\"}\n\n".into()),
                            (Duration::from_millis(200), ":heartbeat\n\n".into()),
                            (Duration::from_millis(1300), format!("id: 5\nevent: monitor.upsert\ndata: {{\"monitorId\":\"{ID_DOWN}\"}}\n\n")),
                            (Duration::from_millis(500), String::new()),
                        ],
                        hang: false,
                    },
                    2 => reply(503, "{\"error\":\"Agent SSE disabled\",\"command\":\"RESYNC_JOBS\"}"),
                    _ => Reply::Sse {
                        script: vec![
                            (Duration::ZERO, "event: connected\ndata: {\"status\":\"ok\"}\n\n".into()),
                            (Duration::from_millis(300), "id: 6\nevent: agent.command\ndata: {\"command\":\"RESYNC_JOBS\"}\n\n".into()),
                        ],
                        hang: true,
                    },
                }
            }
            ("POST", "/api/agent/heartbeat") => {
                let body: Value = serde_json::from_slice(&req.body).unwrap();
                st.events.push(format!("{t:>6} ms  POST /api/agent/heartbeat {body}"));
                st.heartbeats.push(body);
                let commands = if st.heartbeats.len() == 1 { json!(["RESYNC_JOBS"]) } else { json!(["NONE"]) };
                let resp = json!({"now": "2026-11-29T00:00:00.000Z", "heartbeatIntervalSec": 1, "commands": commands});
                reply_with(200, &[("Content-Type", "application/json")], resp.to_string().as_bytes())
            }
            ("POST", "/api/agent/results") => {
                let body: Value = serde_json::from_slice(&req.body).unwrap();
                let items = body["results"].as_array().unwrap().clone();
                let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                let status = if n == 1 || fail.load(Ordering::SeqCst) { 500 } else { 200 };
                st.events.push(format!("{t:>6} ms  POST /api/agent/results batch={} -> {status}", items.len()));
                st.result_posts.push((t, items.clone(), status));
                if status == 500 {
                    return reply(500, "{\"error\":\"boom\"}");
                }
                let resp = json!({"acceptedCount": items.len(), "duplicateCount": 0, "failed": []});
                reply_with(200, &[("Content-Type", "application/json")], resp.to_string().as_bytes())
            }
            _ => reply(404, "{}"),
        }
    })
    .await;

    let bin = std::env::var("AGENT_BIN")
        .unwrap_or_else(|_| env!("CARGO_BIN_EXE_uptime-agent-rs").to_string());
    let mut child = tokio::process::Command::new(&bin)
        .env_clear()
        .env("MAIN_SERVER_URL", format!("http://{}/", control.addr))
        .env("AGENT_TOKEN", TOKEN)
        .env("ENCRYPTION_KEY", KEY)
        .env("AGENT_RESULT_MAX_BATCH", "2")
        .env("AGENT_HTTP_TIMEOUT_MS", "3000")
        .env("ALLOW_PRIVATE_MONITOR_TARGETS", "true")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("agent binary");
    let pid = child.id().unwrap();

    let mut rss_samples = Vec::new();
    for second in 1..=10u64 {
        tokio::time::sleep(Duration::from_secs(1)).await;
        if let Some(s) = rss_kb(pid) {
            rss_samples.push((second, s.0, s.1));
        }
        if second == 7 {
            fail_results.store(true, Ordering::SeqCst); // results pile up in the agent queue
        }
    }
    fail_results.store(false, Ordering::SeqCst);
    let posts_before_term = plane.lock().unwrap().result_posts.len();
    let term_at = ms(&plane.lock().unwrap());
    unsafe {
        libc_kill(pid as i32, 15);
    }
    let status = tokio::time::timeout(Duration::from_secs(10), child.wait())
        .await
        .expect("agent exits")
        .unwrap();
    let mut stdout = String::new();
    let mut stderr = String::new();
    child
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut stdout)
        .await
        .unwrap();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .await
        .unwrap();

    let st = plane.lock().unwrap();
    println!("--- control-plane timeline ---");
    for e in &st.events {
        println!("{e}");
    }
    println!("{term_at:>6} ms  SIGTERM sent");
    println!("--- agent stdout ---\n{stdout}--- agent stderr ---\n{stderr}--- agent RSS (kB) ---");
    for (s, rss, hwm) in &rss_samples {
        println!("t={s:>2}s VmRSS={rss} VmHWM={hwm}");
    }

    // Exit and shutdown flush.
    assert_eq!(status.code(), Some(0), "graceful exit");
    assert!(stdout.contains("Received SIGTERM, stopping agent runtime..."));
    let after_term: Vec<_> = st.result_posts.iter().skip(posts_before_term).collect();
    assert!(
        after_term
            .iter()
            .any(|(t, _, status)| *t >= term_at && *status == 200),
        "flush on SIGTERM"
    );
    assert_eq!(st.auth_failures, 0);

    // Jobs: bootstrap + SSE monitor.upsert + heartbeat RESYNC_JOBS + SSE agent.command.
    assert!(st.jobs_calls >= 4, "jobs calls: {}", st.jobs_calls);

    // SSE: Last-Event-ID resume and capped exponential backoff after a 503.
    assert!(st.sse_calls.len() >= 3);
    assert_eq!(st.sse_calls[0].1, None);
    assert_eq!(st.sse_calls[1].1.as_deref(), Some("5"));
    assert_eq!(st.sse_calls[2].1.as_deref(), Some("5"));
    let gap = st.sse_calls[2].0 - st.sse_calls[1].0;
    assert!((2000..=2700).contains(&gap), "backoff gap {gap} ms");
    assert!(stderr.contains("reconnecting in") && stderr.contains("attempt=1"));
    assert!(
        st.sse_calls[1].0 - st.sse_calls[0].0 < 2500,
        "clean stream end reconnects without backoff"
    );

    // Heartbeat contract.
    assert!(st.heartbeats.len() >= 5);
    for hb in &st.heartbeats {
        assert_eq!(hb["agentVersion"], env!("CARGO_PKG_VERSION"));
        assert!(hb["queueSize"].is_u64() && hb["inFlightChecks"].is_u64());
    }

    // Results contract, batching, retention after failures, decryption.
    let mut seen = std::collections::HashMap::<String, (Value, usize)>::new();
    for (_, items, _) in &st.result_posts {
        assert!(
            !items.is_empty() && items.len() <= 2,
            "batch size {}",
            items.len()
        );
        for item in items {
            assert_result_item(item);
            seen.entry(item["idempotencyKey"].as_str().unwrap().to_string())
                .or_insert((item.clone(), 0))
                .1 += 1;
        }
    }
    let failed_keys: Vec<String> = st
        .result_posts
        .iter()
        .filter(|(_, _, s)| *s == 500)
        .flat_map(|(_, items, _)| {
            items
                .iter()
                .map(|i| i["idempotencyKey"].as_str().unwrap().to_string())
        })
        .collect();
    let delivered: std::collections::HashSet<String> = st
        .result_posts
        .iter()
        .filter(|(_, _, s)| *s == 200)
        .flat_map(|(_, items, _)| {
            items
                .iter()
                .map(|i| i["idempotencyKey"].as_str().unwrap().to_string())
        })
        .collect();
    assert!(!failed_keys.is_empty());
    for key in &failed_keys {
        assert!(
            delivered.contains(key),
            "result {key} from a failed POST was never re-sent"
        );
    }
    let by_monitor = |id: &str| {
        seen.values()
            .filter(|(v, _)| v["monitorId"] == id)
            .map(|(v, _)| v.clone())
            .collect::<Vec<_>>()
    };
    let basic = by_monitor(ID_HTTP);
    assert!(
        !basic.is_empty()
            && basic
                .iter()
                .all(|v| v["isUp"] == true && v["statusCode"] == 200),
        "decrypted BASIC auth accepted: {basic:?}"
    );
    assert!(
        !by_monitor(ID_TCP).is_empty(),
        "TCP job ran before the resync"
    );
    let down = by_monitor(ID_DOWN);
    assert!(
        !down.is_empty()
            && down
                .iter()
                .all(|v| v["isUp"] == false && v["error"] == "Expected status 200, got 503")
    );
    let last_tcp = by_monitor(ID_TCP)
        .iter()
        .map(|v| v["checkedAt"].as_str().unwrap().to_string())
        .max()
        .unwrap();
    let first_down = down
        .iter()
        .map(|v| v["checkedAt"].as_str().unwrap().to_string())
        .min()
        .unwrap();
    assert!(
        last_tcp < first_down,
        "TCP job removed by resync before the new job started"
    );

    let max_hwm = rss_samples.iter().map(|s| s.2).max().unwrap();
    println!("max VmHWM = {max_hwm} kB");
}

extern "C" {
    #[link_name = "kill"]
    fn libc_kill(pid: i32, sig: i32) -> i32;
}
