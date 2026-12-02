//! Agent runtime. Protocol parity: `AgentRuntime` in `apps/agent/src/index.ts`.
//!
//! Scheduling model: one timer per monitor, fixed rate. When the timer fires
//! the check runs detached; once it finishes, the next run is armed at the
//! first slot `planned start + k * intervalSeconds` still in the future, so the
//! period stays `intervalSeconds` however long a check takes, and slots missed
//! by a long check are skipped rather than run in a burst. (The TS agent
//! re-arms after the check, so its period is `intervalSeconds` + check
//! duration.) A job load or resync arms a full interval from now and never
//! cancels a check that is already running.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::Notify;
use tokio::task::JoinHandle;

use crate::checker::Checker;
use crate::config::AgentEnv;
use crate::crypto::decrypt_agent_payload;
use crate::jsfmt;
use crate::protocol::{
    build_buffered_result, build_check_input, build_idempotency_key,
    calculate_sse_reconnect_delay_ms, iso_now, job_key_version, parse_sse_event,
    should_resync_jobs_from_sse_event, AgentJob, BufferedResult,
};
use crate::AGENT_PROTOCOL_VERSION;

/// undici's default `bodyTimeout`/`headersTimeout` (Node `fetch` in the TS agent).
const SSE_IDLE_TIMEOUT: Duration = Duration::from_secs(300);

macro_rules! log_info { ($($arg:tt)*) => { println!($($arg)*) } }
macro_rules! log_warn { ($($arg:tt)*) => { eprintln!($($arg)*) } }

struct State {
    jobs: HashMap<String, AgentJob>,
    timers: HashMap<String, JoinHandle<()>>,
    queue: VecDeque<BufferedResult>,
    dropped_results: u64,
    sending: bool,
    in_flight_checks: usize,
    stopped: bool,
    heartbeat_interval_sec: f64,
    heartbeat_task: Option<JoinHandle<()>>,
    sse_task: Option<JoinHandle<()>>,
    last_event_id: f64,
    sse_reconnect_attempts: u32,
}

struct Inner {
    config: AgentEnv,
    api: reqwest::Client,
    checker: Checker,
    state: Mutex<State>,
    flush_idle: Notify,
}

#[derive(Clone)]
pub struct AgentRuntime {
    inner: Arc<Inner>,
}

/// JS `setTimeout` delay from seconds: `Math.max(1, Math.floor(s * 1000))`
/// for job timers; non-finite values behave like 1 ms.
fn timer_delay_ms(seconds: f64) -> u64 {
    let ms = (seconds * 1000.0).floor();
    if ms.is_finite() && ms >= 1.0 {
        ms as u64
    } else {
        1
    }
}

/// Fixed-rate schedule: the first slot after `previous` (a planned start)
/// that is still later than `now`. Slots missed by a long check are skipped.
fn next_slot(
    previous: tokio::time::Instant,
    interval: Duration,
    now: tokio::time::Instant,
) -> tokio::time::Instant {
    let next = previous + interval;
    if next > now {
        return next;
    }
    let behind = now.duration_since(next).as_nanos();
    let skipped = behind / interval.as_nanos().max(1) + 1;
    next + Duration::from_nanos((interval.as_nanos() * skipped).min(u64::MAX as u128) as u64)
}

fn number_field(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64)
}

impl AgentRuntime {
    pub fn new(config: AgentEnv) -> Self {
        Self::with_checker(config, Checker::new())
    }

    pub fn with_checker(config: AgentEnv, checker: Checker) -> Self {
        let api = reqwest::Client::builder()
            .use_rustls_tls()
            .no_proxy()
            .http1_only()
            .build()
            .expect("static reqwest client configuration");
        Self {
            inner: Arc::new(Inner {
                config,
                api,
                checker,
                state: Mutex::new(State {
                    jobs: HashMap::new(),
                    timers: HashMap::new(),
                    queue: VecDeque::new(),
                    dropped_results: 0,
                    sending: false,
                    in_flight_checks: 0,
                    stopped: false,
                    heartbeat_interval_sec: 30.0,
                    heartbeat_task: None,
                    sse_task: None,
                    last_event_id: 0.0,
                    sse_reconnect_attempts: 0,
                }),
                flush_idle: Notify::new(),
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.inner.state.lock().expect("state mutex poisoned")
    }

    /// Parity: `start()`. Fails only when the initial job bootstrap fails.
    pub async fn start(&self) -> Result<(), String> {
        self.bootstrap_jobs().await?;
        self.start_heartbeat_loop();
        let me = self.clone();
        let sse = tokio::spawn(async move { me.sse_loop().await });
        self.lock().sse_task = Some(sse);
        Ok(())
    }

    /// Parity: `stop(signal)`, minus `process.exit` (the caller exits).
    /// Unlike TS, waits for an in-flight result POST before the final flush.
    pub async fn stop(&self, signal: &str) {
        {
            let mut st = self.lock();
            if st.stopped {
                return;
            }
            st.stopped = true;
            for (_, timer) in st.timers.drain() {
                timer.abort();
            }
            if let Some(h) = st.heartbeat_task.take() {
                h.abort();
            }
            if let Some(h) = st.sse_task.take() {
                h.abort();
            }
        }
        log_info!("Received {signal}, stopping agent runtime...");
        loop {
            let notified = self.inner.flush_idle.notified();
            if !self.lock().sending {
                break;
            }
            notified.await;
        }
        self.flush_results().await;
    }

    async fn request_json(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let url = format!("{}{}", self.inner.config.main_server_url, path);
        let mut req = self
            .inner
            .api
            .request(method.clone(), &url)
            .bearer_auth(&self.inner.config.agent_token)
            .header("Content-Type", "application/json")
            .timeout(Duration::from_millis(self.inner.config.http_timeout_ms));
        if let Some(b) = body {
            req = req.body(serde_json::to_vec(&b).map_err(|e| e.to_string())?);
        }
        let res = req
            .send()
            .await
            .map_err(|e| format!("{method} {path} failed: {e}"))?;
        let status = res.status();
        let text = res
            .text()
            .await
            .map_err(|e| format!("{method} {path} failed: {e}"))?;
        let payload: Value = if text.is_empty() {
            json!({})
        } else {
            serde_json::from_str(&text)
                .map_err(|e| format!("{method} {path}: invalid JSON response: {e}"))?
        };
        if !status.is_success() {
            return Err(format!(
                "{method} {path} failed ({}): {}",
                status.as_u16(),
                jsfmt::stringify(&payload)
            ));
        }
        Ok(payload)
    }

    /// Parity: `bootstrapJobs()`.
    pub async fn bootstrap_jobs(&self) -> Result<(), String> {
        let data = self
            .request_json(reqwest::Method::GET, "/api/agent/jobs", None)
            .await?;
        if let Some(interval) = number_field(&data, "heartbeatIntervalSec").filter(|v| *v != 0.0) {
            self.lock().heartbeat_interval_sec = interval;
        }
        let jobs = match data.get("jobs") {
            Some(Value::Array(items)) => items
                .iter()
                .filter_map(
                    |item| match serde_json::from_value::<AgentJob>(item.clone()) {
                        Ok(job) => Some(job),
                        Err(e) => {
                            log_warn!("Ignoring malformed job: {e}");
                            None
                        }
                    },
                )
                .collect(),
            _ => Vec::new(),
        };
        self.replace_jobs(jobs);
        Ok(())
    }

    fn replace_jobs(&self, next_jobs: Vec<AgentJob>) {
        let ids: Vec<String> = {
            let mut st = self.lock();
            let next_ids: HashSet<&str> = next_jobs.iter().map(|j| j.monitor_id.as_str()).collect();
            let stale: Vec<String> = st
                .jobs
                .keys()
                .filter(|id| !next_ids.contains(id.as_str()))
                .cloned()
                .collect();
            for id in stale {
                st.jobs.remove(&id);
                if let Some(timer) = st.timers.remove(&id) {
                    timer.abort();
                }
            }
            let mut ids = Vec::with_capacity(next_jobs.len());
            for job in next_jobs {
                ids.push(job.monitor_id.clone());
                st.jobs.insert(job.monitor_id.clone(), job);
            }
            ids
        };
        for id in &ids {
            self.schedule(id);
        }
        let count = self.lock().jobs.len();
        log_info!("Loaded {count} jobs");
    }

    /// Arms a full interval from now (job load or resync).
    fn schedule(&self, monitor_id: &str) {
        self.schedule_after(monitor_id, None);
    }

    /// `previous` is the planned start of the run that just finished; the next
    /// run goes to the following fixed-rate slot (see `next_slot`).
    fn schedule_after(&self, monitor_id: &str, previous: Option<tokio::time::Instant>) {
        let mut st = self.lock();
        let Some(job) = st.jobs.get(monitor_id) else {
            return;
        };
        if st.stopped {
            return;
        }
        let interval =
            Duration::from_millis(timer_delay_ms(job.interval_seconds.unwrap_or(f64::NAN)));
        let now = tokio::time::Instant::now();
        let due = match previous {
            Some(previous) => next_slot(previous, interval, now),
            None => now + interval,
        };
        if let Some(existing) = st.timers.remove(monitor_id) {
            existing.abort();
        }
        let me = self.clone();
        let id = monitor_id.to_string();
        let timer = tokio::spawn(async move {
            tokio::time::sleep_until(due).await;
            // Detached: a later reschedule aborts the timer, never the check.
            tokio::spawn(async move {
                me.run_check(&id).await;
                let still_scheduled = {
                    let st = me.lock();
                    st.jobs.contains_key(&id) && !st.stopped
                };
                if still_scheduled {
                    me.schedule_after(&id, Some(due));
                }
            });
        });
        st.timers.insert(monitor_id.to_string(), timer);
    }

    async fn run_check(&self, monitor_id: &str) {
        let job = {
            let mut st = self.lock();
            let Some(job) = st.jobs.get(monitor_id).cloned() else {
                return;
            };
            if st.in_flight_checks >= self.inner.config.max_concurrency {
                log_warn!(
                    "Concurrency cap reached ({}), skipping cycle for {monitor_id}",
                    self.inner.config.max_concurrency
                );
                return;
            }
            st.in_flight_checks += 1;
            job
        };

        let auth_payload = decrypt_agent_payload(
            job.auth_payload_encrypted.as_deref(),
            job_key_version(&job),
            &self.inner.config.keys,
        );
        let input = build_check_input(
            &job,
            auth_payload,
            self.inner.config.allow_private_monitor_targets,
        );
        let result = self.inner.checker.perform_check(&input).await;
        self.enqueue(build_buffered_result(
            &job,
            &result,
            iso_now(),
            build_idempotency_key(&job.monitor_id),
        ));
        self.flush_results().await;

        self.lock().in_flight_checks -= 1;
    }

    fn enqueue(&self, result: BufferedResult) {
        let mut st = self.lock();
        st.queue.push_back(result);
        if st.queue.len() > self.inner.config.buffer_max {
            st.queue.pop_front();
            st.dropped_results += 1;
            log_warn!(
                "Agent queue overflow: dropped oldest result (total dropped={})",
                st.dropped_results
            );
        }
    }

    /// Parity: `flushResults()`. Sent items are removed by idempotency key, so
    /// an overflow drop during the POST cannot remove unsent results (the TS
    /// `splice(0, batch.length)` could).
    pub async fn flush_results(&self) {
        {
            let mut st = self.lock();
            if st.sending || st.queue.is_empty() {
                return;
            }
            st.sending = true;
        }
        loop {
            let batch: Vec<BufferedResult> = {
                let st = self.lock();
                if st.queue.is_empty() {
                    break;
                }
                st.queue
                    .iter()
                    .take(self.inner.config.result_max_batch)
                    .cloned()
                    .collect()
            };
            let body = json!({ "results": batch });
            match self
                .request_json(reqwest::Method::POST, "/api/agent/results", Some(body))
                .await
            {
                Ok(res) => {
                    let sent: HashSet<&str> =
                        batch.iter().map(|r| r.idempotency_key.as_str()).collect();
                    {
                        let mut st = self.lock();
                        while st
                            .queue
                            .front()
                            .is_some_and(|r| sent.contains(r.idempotency_key.as_str()))
                        {
                            st.queue.pop_front();
                        }
                    }
                    let duplicates = number_field(&res, "duplicateCount").unwrap_or(0.0);
                    if duplicates > 0.0 {
                        log_info!(
                            "Deduped {} duplicate results",
                            jsfmt::number_to_string(duplicates)
                        );
                    }
                }
                Err(e) => {
                    log_warn!("Flush failed, queue retained for retry: {e}");
                    break;
                }
            }
        }
        self.lock().sending = false;
        self.inner.flush_idle.notify_waiters();
    }

    fn start_heartbeat_loop(&self) {
        let me = self.clone();
        let task = tokio::spawn(async move {
            loop {
                let interval = me.lock().heartbeat_interval_sec;
                tokio::time::sleep(Duration::from_millis(timer_delay_ms(interval))).await;
                if me.lock().stopped {
                    return;
                }
                if let Err(e) = me.heartbeat_once().await {
                    log_warn!("Heartbeat failed: {e}");
                }
            }
        });
        self.lock().heartbeat_task = Some(task);
    }

    async fn heartbeat_once(&self) -> Result<(), String> {
        let (queue_size, in_flight) = {
            let st = self.lock();
            (st.queue.len(), st.in_flight_checks)
        };
        let res = self
            .request_json(
                reqwest::Method::POST,
                "/api/agent/heartbeat",
                Some(json!({
                    "agentVersion": AGENT_PROTOCOL_VERSION,
                    "queueSize": queue_size,
                    "inFlightChecks": in_flight,
                })),
            )
            .await?;
        if let Some(interval) = number_field(&res, "heartbeatIntervalSec").filter(|v| *v > 0.0) {
            self.lock().heartbeat_interval_sec = interval;
        }
        let resync = matches!(res.get("commands"), Some(Value::Array(c)) if c.iter().any(|v| v == "RESYNC_JOBS"));
        if resync {
            self.bootstrap_jobs().await?;
        }
        Ok(())
    }

    async fn sse_loop(&self) {
        while !self.lock().stopped {
            match self.consume_sse().await {
                Ok(()) => self.lock().sse_reconnect_attempts = 0,
                Err(e) => {
                    let attempts = {
                        let mut st = self.lock();
                        st.sse_reconnect_attempts += 1;
                        st.sse_reconnect_attempts
                    };
                    let delay = calculate_sse_reconnect_delay_ms(attempts, rand::random::<f64>());
                    log_warn!("SSE connection lost, reconnecting in {delay}ms (attempt={attempts})... {e}");
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                }
            }
        }
    }

    async fn consume_sse(&self) -> Result<(), String> {
        let last_event_id = self.lock().last_event_id;
        let mut req = self
            .inner
            .api
            .get(format!(
                "{}/api/agent/stream",
                self.inner.config.main_server_url
            ))
            .bearer_auth(&self.inner.config.agent_token)
            .header("Accept", "text/event-stream");
        if last_event_id > 0.0 {
            req = req.header("Last-Event-ID", jsfmt::number_to_string(last_event_id));
        }
        let mut res = tokio::time::timeout(SSE_IDLE_TIMEOUT, req.send())
            .await
            .map_err(|_| "SSE headers timeout".to_string())?
            .map_err(|e| format!("SSE request failed: {e}"))?;
        if !res.status().is_success() {
            return Err(format!("SSE failed with status {}", res.status().as_u16()));
        }

        let mut buffer: Vec<u8> = Vec::new();
        while !self.lock().stopped {
            let chunk = tokio::time::timeout(SSE_IDLE_TIMEOUT, res.chunk())
                .await
                .map_err(|_| "SSE body timeout".to_string())?
                .map_err(|e| format!("SSE stream error: {e}"))?;
            let Some(chunk) = chunk else { break };
            buffer.extend_from_slice(&chunk);
            while let Some(pos) = buffer.windows(2).position(|w| w == b"\n\n") {
                let raw: Vec<u8> = buffer.drain(..pos + 2).take(pos).collect();
                self.handle_sse_event(&String::from_utf8_lossy(&raw))
                    .await?;
            }
        }
        Ok(())
    }

    async fn handle_sse_event(&self, raw: &str) -> Result<(), String> {
        let Some(parsed) = parse_sse_event(raw) else {
            return Ok(());
        };
        if let Some(id) = parsed.last_event_id {
            self.lock().last_event_id = id;
        }
        if should_resync_jobs_from_sse_event(&parsed.event, parsed.payload.as_ref()) {
            self.bootstrap_jobs().await?;
        }
        Ok(())
    }

    /// Introspection for tests and diagnostics.
    pub fn snapshot(&self) -> RuntimeSnapshot {
        let st = self.lock();
        RuntimeSnapshot {
            job_ids: {
                let mut ids: Vec<String> = st.jobs.keys().cloned().collect();
                ids.sort();
                ids
            },
            queue_len: st.queue.len(),
            dropped_results: st.dropped_results,
            in_flight_checks: st.in_flight_checks,
            heartbeat_interval_sec: st.heartbeat_interval_sec,
            last_event_id: st.last_event_id,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RuntimeSnapshot {
    pub job_ids: Vec<String>,
    pub queue_len: usize,
    pub dropped_results: u64,
    pub in_flight_checks: usize,
    pub heartbeat_interval_sec: f64,
    pub last_event_id: f64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn next_slot_keeps_fixed_rate_and_skips_missed_slots() {
        let t0 = tokio::time::Instant::now();
        let second = Duration::from_secs(1);
        // Check finished early: next slot is one interval after the planned start.
        assert_eq!(
            next_slot(t0, second, t0 + Duration::from_millis(600)),
            t0 + second
        );
        // Finished exactly on the next slot: that slot is taken as missed.
        assert_eq!(next_slot(t0, second, t0 + second), t0 + 2 * second);
        // Overran 2.5 intervals: slots 1 and 2 are skipped, next is slot 3.
        assert_eq!(
            next_slot(t0, second, t0 + Duration::from_millis(2500)),
            t0 + 3 * second
        );
    }
}
