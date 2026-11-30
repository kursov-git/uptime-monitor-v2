//! Agent wire contract and pure helpers. Parity: `apps/agent/src/agentProtocol.ts`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::checker::{CheckInput, CheckResult};
use crate::jsfmt;

/// One job from `GET /api/agent/jobs`. Fields are lenient (all optional except
/// `monitorId`) because the TS agent does not validate jobs either.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AgentJob {
    pub monitor_id: String,
    #[serde(default, rename = "type")]
    pub monitor_type: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub dns_record_type: Option<String>,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub interval_seconds: Option<f64>,
    #[serde(default)]
    pub timeout_ms: Option<f64>,
    #[serde(default)]
    pub expected_status: Option<f64>,
    #[serde(default)]
    pub expected_body: Option<String>,
    #[serde(default)]
    pub request_body: Option<String>,
    #[serde(default)]
    pub body_assertion_type: Option<String>,
    #[serde(default)]
    pub body_assertion_path: Option<String>,
    #[serde(default)]
    pub headers: Option<String>,
    #[serde(default)]
    pub auth_method: Option<String>,
    #[serde(default)]
    pub auth_url: Option<String>,
    #[serde(default)]
    pub auth_payload_encrypted: Option<String>,
    #[serde(default)]
    pub auth_token_regex: Option<String>,
    #[serde(default)]
    pub ssl_expiry_enabled: Option<bool>,
    #[serde(default)]
    pub ssl_expiry_threshold_days: Option<f64>,
    #[serde(default)]
    pub key_version: Option<f64>,
    #[serde(default)]
    pub version: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BufferedSslMeta {
    pub expires_at: Option<String>,
    pub days_remaining: Option<i64>,
    pub issuer: Option<String>,
    pub subject: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BufferedMeta {
    pub ssl: BufferedSslMeta,
}

/// One item of `POST /api/agent/results`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BufferedResult {
    pub idempotency_key: String,
    pub monitor_id: String,
    pub checked_at: String,
    pub is_up: bool,
    pub response_time_ms: u64,
    pub status_code: Option<u16>,
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<BufferedMeta>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedSseEvent {
    /// `None` when no valid `id:` line was present. JS numbers, hence f64.
    pub last_event_id: Option<f64>,
    pub event: String,
    pub payload: Option<Value>,
}

const SSE_RECONNECT_BASE_DELAY_MS: f64 = 2_000.0;
const SSE_RECONNECT_MAX_DELAY_MS: f64 = 30_000.0;

/// Parity: `calculateSseReconnectDelayMs(attempt, randomValue)`.
pub fn calculate_sse_reconnect_delay_ms(attempt: u32, random_value: f64) -> u64 {
    let exp = attempt.saturating_sub(1).min(64) as i32;
    let exponential =
        (SSE_RECONNECT_BASE_DELAY_MS * 2f64.powi(exp)).min(SSE_RECONNECT_MAX_DELAY_MS);
    let jitter = (random_value.clamp(0.0, 1.0) * 500.0).floor();
    (exponential + jitter).min(SSE_RECONNECT_MAX_DELAY_MS) as u64
}

/// Parity: `parseSseEvent(raw)`.
pub fn parse_sse_event(raw: &str) -> Option<ParsedSseEvent> {
    if raw.is_empty() || raw.starts_with(':') {
        return None;
    }
    let mut last_event_id = None;
    let mut event = "message".to_string();
    let mut data = String::new();
    for line in raw.split('\n') {
        if let Some(rest) = line.strip_prefix("id:") {
            if let Some(id) = jsfmt::parse_int(rest.trim()) {
                last_event_id = Some(id);
            }
        } else if let Some(rest) = line.strip_prefix("event:") {
            event = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("data:") {
            data.push_str(rest.trim());
        }
    }
    let payload = if data.is_empty() {
        None
    } else {
        serde_json::from_str(&data).ok()
    };
    Some(ParsedSseEvent {
        last_event_id,
        event,
        payload,
    })
}

/// Parity: `shouldResyncJobsFromSseEvent(event, payload)`.
pub fn should_resync_jobs_from_sse_event(event: &str, payload: Option<&Value>) -> bool {
    if event == "monitor.upsert" || event == "monitor.delete" {
        return true;
    }
    event == "agent.command"
        && matches!(payload, Some(Value::Object(m)) if m.get("command") == Some(&Value::String("RESYNC_JOBS".into())))
}

/// Parity: `buildIdempotencyKey` = `${monitorId}:${Date.now()}:${randomUUID()}`.
pub fn build_idempotency_key(monitor_id: &str) -> String {
    format!(
        "{}:{}:{}",
        monitor_id,
        chrono::Utc::now().timestamp_millis(),
        uuid::Uuid::new_v4()
    )
}

/// `new Date().toISOString()`.
pub fn iso_now() -> String {
    iso_from_millis(chrono::Utc::now().timestamp_millis())
}

pub fn iso_from_millis(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        .unwrap_or_default()
}

fn non_empty(v: &Option<String>) -> Option<String> {
    v.as_ref().filter(|s| !s.is_empty()).cloned()
}

/// Parity: `buildCheckInput(job, authPayload, allowPrivateTargets)`.
pub fn build_check_input(
    job: &AgentJob,
    auth_payload: Option<String>,
    allow_private_targets: bool,
) -> CheckInput {
    let timeout_ms = job.timeout_ms.unwrap_or(f64::NAN);
    CheckInput {
        monitor_type: job.monitor_type.clone(),
        url: job.url.clone().unwrap_or_default(),
        dns_record_type: non_empty(&job.dns_record_type).unwrap_or_else(|| "A".into()),
        method: job.method.clone().unwrap_or_default(),
        timeout_seconds: if timeout_ms.is_finite() {
            (timeout_ms / 1000.0).ceil()
        } else {
            f64::NAN
        },
        expected_status: job.expected_status.unwrap_or(f64::NAN),
        expected_body: job.expected_body.clone(),
        request_body: non_empty(&job.request_body),
        body_assertion_type: Some(
            non_empty(&job.body_assertion_type).unwrap_or_else(|| "AUTO".into()),
        ),
        body_assertion_path: non_empty(&job.body_assertion_path),
        headers: non_empty(&job.headers),
        auth_method: non_empty(&job.auth_method).unwrap_or_else(|| "NONE".into()),
        auth_url: non_empty(&job.auth_url),
        auth_payload,
        auth_token_regex: non_empty(&job.auth_token_regex),
        ssl_expiry_enabled: job.ssl_expiry_enabled.unwrap_or(false),
        ssl_expiry_threshold_days: job
            .ssl_expiry_threshold_days
            .filter(|d| *d != 0.0 && !d.is_nan())
            .unwrap_or(14.0),
        allow_private_targets,
    }
}

/// Parity: `buildBufferedResult(job, result, checkedAt, idempotencyKey)`.
pub fn build_buffered_result(
    job: &AgentJob,
    result: &CheckResult,
    checked_at: String,
    idempotency_key: String,
) -> BufferedResult {
    BufferedResult {
        idempotency_key,
        monitor_id: job.monitor_id.clone(),
        checked_at,
        is_up: result.is_up,
        response_time_ms: result.response_time_ms,
        status_code: result.status_code,
        error: result.error.clone(),
        meta: result.ssl.as_ref().map(|ssl| BufferedMeta {
            ssl: BufferedSslMeta {
                expires_at: ssl.expires_at.clone(),
                days_remaining: ssl.days_remaining,
                issuer: ssl.issuer.clone(),
                subject: ssl.subject.clone(),
            },
        }),
    }
}

/// `job.keyVersion || 1`.
pub fn job_key_version(job: &AgentJob) -> u64 {
    match job.key_version {
        Some(v) if v.is_finite() && v > 0.0 && v.fract() == 0.0 => v as u64,
        // Negative / fractional versions never match a configured key in TS
        // (`ENCRYPTION_KEY_<N>` only yields positive integers): fallback key only.
        Some(v) if v.is_finite() && v != 0.0 => u64::MAX,
        _ => 1,
    }
}
