//! Binary-level checks of the runtime limits and failure exits
//! (parity: AgentRuntime.runCheck / enqueue / start in apps/agent/src/index.ts).

mod support;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use support::*;
use tokio::io::AsyncReadExt;

const TOKEN: &str = "test-agent-token-not-a-secret";

fn bin() -> String {
    std::env::var("AGENT_BIN").unwrap_or_else(|_| env!("CARGO_BIN_EXE_uptime-agent-rs").to_string())
}

fn job(id: &str, url: &str) -> serde_json::Value {
    json!({
        "monitorId": id, "type": "HTTP", "url": url, "method": "GET", "intervalSeconds": 0.2,
        "timeoutMs": 5000, "expectedStatus": 200, "expectedBody": null, "keyVersion": 1
    })
}

async fn run_agent(env: &[(&str, String)], secs: u64) -> (Option<i32>, String, String) {
    let mut cmd = tokio::process::Command::new(bin());
    cmd.env_clear();
    for (k, v) in env {
        cmd.env(k, v);
    }
    let mut child = cmd
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let pid = child.id().unwrap() as i32;
    let status = match tokio::time::timeout(Duration::from_secs(secs), child.wait()).await {
        Ok(s) => s.unwrap(),
        Err(_) => {
            unsafe { kill(pid, 15) };
            child.wait().await.unwrap()
        }
    };
    let (mut out, mut err) = (String::new(), String::new());
    child
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut out)
        .await
        .unwrap();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut err)
        .await
        .unwrap();
    (status.code(), out, err)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrency_cap_and_buffer_overflow() {
    let in_flight = Arc::new(AtomicUsize::new(0));
    let max_seen = Arc::new(AtomicUsize::new(0));
    let (f, m) = (in_flight.clone(), max_seen.clone());
    // Each check takes ~700 ms; with interval 0.2 s and two jobs the cap of 1 is hit.
    let target = serve(move |_| {
        let now = f.fetch_add(1, Ordering::SeqCst) + 1;
        m.fetch_max(now, Ordering::SeqCst);
        let f2 = f.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(650)); // before the reply, so sequential checks never overlap here
            f2.fetch_sub(1, Ordering::SeqCst);
        });
        Reply::Delay(Duration::from_millis(700), Box::new(reply(200, "ok")))
    })
    .await;
    let jobs = json!({"heartbeatIntervalSec": 60, "jobs": [
        job("11111111-1111-4111-8111-111111111111", &target.url("/a")),
        job("22222222-2222-4222-8222-222222222222", &target.url("/b")),
    ]});
    let posts = Arc::new(AtomicUsize::new(0));
    let p = posts.clone();
    let control = serve(move |req| match req.path.as_str() {
        "/api/agent/jobs" => reply(200, &jobs.to_string()),
        "/api/agent/stream" => Reply::Sse {
            script: vec![],
            hang: true,
        },
        "/api/agent/results" => {
            p.fetch_add(1, Ordering::SeqCst);
            reply(503, "{\"error\":\"unavailable\"}") // results pile up and overflow
        }
        _ => reply(200, "{}"),
    })
    .await;

    let (code, out, err) = run_agent(
        &[
            ("MAIN_SERVER_URL", format!("http://{}", control.addr)),
            ("AGENT_TOKEN", TOKEN.into()),
            ("AGENT_MAX_CONCURRENCY", "1".into()),
            ("AGENT_BUFFER_MAX", "2".into()),
            ("ALLOW_PRIVATE_MONITOR_TARGETS", "true".into()),
        ],
        5,
    )
    .await;
    println!("stdout:\n{out}\nstderr (first lines):");
    for line in err.lines().take(12) {
        println!("  {line}");
    }
    assert_eq!(code, Some(0));
    assert_eq!(
        max_seen.load(Ordering::SeqCst),
        1,
        "never more than AGENT_MAX_CONCURRENCY checks in flight"
    );
    assert!(err.contains("Concurrency cap reached (1), skipping cycle for "));
    assert!(err.contains("Agent queue overflow: dropped oldest result (total dropped=1)"));
    assert!(posts.load(Ordering::SeqCst) >= 3);
}

// Fixed-rate scheduling (deliberate difference from TS, which re-arms after the
// check): with intervalSeconds 1 and checks taking ~0.8 s, checks start ~1 s
// apart, not ~1.8 s.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn checks_start_at_a_fixed_rate_regardless_of_check_duration() {
    let starts = Arc::new(std::sync::Mutex::new(Vec::<std::time::Instant>::new()));
    let s = starts.clone();
    let target = serve(move |_| {
        s.lock().unwrap().push(std::time::Instant::now());
        Reply::Delay(Duration::from_millis(800), Box::new(reply(200, "ok")))
    })
    .await;
    let mut slow_job = job("33333333-3333-4333-8333-333333333333", &target.url("/slow"));
    slow_job["intervalSeconds"] = json!(1);
    let jobs = json!({"heartbeatIntervalSec": 60, "jobs": [slow_job]});
    let control = serve(move |req| match req.path.as_str() {
        "/api/agent/jobs" => reply(200, &jobs.to_string()),
        "/api/agent/stream" => Reply::Sse {
            script: vec![],
            hang: true,
        },
        "/api/agent/results" => reply(
            200,
            "{\"acceptedCount\":1,\"duplicateCount\":0,\"failed\":[]}",
        ),
        _ => reply(200, "{}"),
    })
    .await;

    let (code, _out, err) = run_agent(
        &[
            ("MAIN_SERVER_URL", format!("http://{}", control.addr)),
            ("AGENT_TOKEN", TOKEN.into()),
            ("ALLOW_PRIVATE_MONITOR_TARGETS", "true".into()),
        ],
        6,
    )
    .await;
    assert_eq!(code, Some(0), "{err}");
    let starts = starts.lock().unwrap().clone();
    assert!(
        starts.len() >= 4,
        "only {} checks in 6 s: {err}",
        starts.len()
    );
    for pair in starts.windows(2) {
        let gap = pair[1].duration_since(pair[0]);
        assert!(
            gap >= Duration::from_millis(850) && gap <= Duration::from_millis(1300),
            "gap {gap:?} between check starts"
        );
    }
}

#[tokio::test]
async fn failed_bootstrap_and_bad_config_exit_with_1() {
    let control = serve(|_| reply(401, "{\"error\":\"Invalid agent token\"}")).await;
    let (code, _out, err) = run_agent(
        &[
            ("MAIN_SERVER_URL", format!("http://{}", control.addr)),
            ("AGENT_TOKEN", TOKEN.into()),
        ],
        5,
    )
    .await;
    assert_eq!(code, Some(1));
    assert!(
        err.contains("Failed to start agent runtime: GET /api/agent/jobs failed (401): {\"error\":\"Invalid agent token\"}"),
        "{err}"
    );

    let (code, _out, err) = run_agent(
        &[
            ("MAIN_SERVER_URL", "https://uptime.example.test".into()),
            ("AGENT_TOKEN", TOKEN.into()),
            ("ENCRYPTION_KEY_1", "not-hex".into()),
        ],
        5,
    )
    .await;
    assert_eq!(code, Some(1));
    assert!(
        err.contains("ENCRYPTION_KEY_1 must be a 64-character hex string"),
        "{err}"
    );
    assert!(!err.contains(TOKEN), "token must not be logged");
}

extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
}
