//! Environment parsing. Parity: `apps/agent/src/config.ts`.

use std::collections::BTreeMap;

use crate::jsfmt;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AgentKeySource {
    pub encryption_keys_by_version: BTreeMap<u64, String>,
    pub fallback_encryption_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentEnv {
    pub main_server_url: String,
    pub agent_token: String,
    pub http_timeout_ms: u64,
    pub buffer_max: usize,
    pub result_max_batch: usize,
    pub max_concurrency: usize,
    pub allow_private_monitor_targets: bool,
    pub keys: AgentKeySource,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError(pub String);

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

fn read_encryption_key(name: &str, value: &str) -> Result<String, ConfigError> {
    if value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ConfigError(format!(
            "{name} must be a 64-character hex string"
        )));
    }
    Ok(value.to_string())
}

/// Parity: `readAgentKeySource`.
pub fn read_agent_key_source<I>(vars: I) -> Result<AgentKeySource, ConfigError>
where
    I: IntoIterator<Item = (String, String)>,
{
    let mut keys = AgentKeySource::default();
    let mut fallback_raw: Option<String> = None;
    for (name, value) in vars {
        if name == "ENCRYPTION_KEY" {
            fallback_raw = Some(value.clone());
        }
        if value.is_empty() {
            continue;
        }
        let Some(suffix) = name.strip_prefix("ENCRYPTION_KEY_") else {
            continue;
        };
        if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let version = jsfmt::parse_int(suffix).unwrap_or(0.0);
        if version < 1.0 {
            return Err(ConfigError(format!(
                "{name} must use a positive key version"
            )));
        }
        let key = read_encryption_key(&name, &value)?;
        // Versions beyond u64 can never match a server keyVersion; TS keeps them
        // under a float key that is equally unreachable.
        if let Ok(v) = suffix.parse::<u64>() {
            keys.encryption_keys_by_version.insert(v, key);
        }
    }
    keys.fallback_encryption_key = match fallback_raw {
        Some(v) if !v.is_empty() => Some(read_encryption_key("ENCRYPTION_KEY", &v)?),
        _ => None,
    };
    Ok(keys)
}

fn optional_positive_int(
    vars: &BTreeMap<String, String>,
    name: &str,
    default: u64,
) -> Result<u64, ConfigError> {
    let Some(raw) = vars.get(name) else {
        return Ok(default);
    };
    // z.coerce.number().int().positive(): Number(raw), safe integer, > 0.
    match jsfmt::to_number(raw) {
        Some(n) if jsfmt::is_safe_integer(n) && n > 0.0 => Ok(n as u64),
        _ => Err(ConfigError(format!(
            "{name} must be a positive integer (got {raw:?})"
        ))),
    }
}

/// Parity: `readAgentEnv`.
pub fn read_agent_env<I>(vars: I) -> Result<AgentEnv, ConfigError>
where
    I: IntoIterator<Item = (String, String)>,
{
    let vars: Vec<(String, String)> = vars.into_iter().collect();
    let map: BTreeMap<String, String> = vars.iter().cloned().collect();

    let main_server_url = map
        .get("MAIN_SERVER_URL")
        .ok_or_else(|| ConfigError("MAIN_SERVER_URL is required".into()))?;
    if url::Url::parse(main_server_url).is_err() {
        return Err(ConfigError("MAIN_SERVER_URL must be a valid URL".into()));
    }
    let agent_token = map
        .get("AGENT_TOKEN")
        .filter(|t| !t.is_empty())
        .ok_or_else(|| ConfigError("AGENT_TOKEN is required".into()))?;

    let http_timeout_ms = optional_positive_int(&map, "AGENT_HTTP_TIMEOUT_MS", 7000)?;
    let buffer_max = optional_positive_int(&map, "AGENT_BUFFER_MAX", 200)? as usize;
    let result_max_batch = optional_positive_int(&map, "AGENT_RESULT_MAX_BATCH", 50)? as usize;
    let max_concurrency = optional_positive_int(&map, "AGENT_MAX_CONCURRENCY", 6)? as usize;
    let allow_private_monitor_targets = map
        .get("ALLOW_PRIVATE_MONITOR_TARGETS")
        .map(|v| v == "true")
        .unwrap_or(false);
    let keys = read_agent_key_source(vars)?;

    Ok(AgentEnv {
        main_server_url: main_server_url
            .strip_suffix('/')
            .unwrap_or(main_server_url)
            .to_string(),
        agent_token: agent_token.clone(),
        http_timeout_ms,
        buffer_max,
        result_max_batch,
        max_concurrency,
        allow_private_monitor_targets,
        keys,
    })
}

/// Reads the process environment, skipping variables that are not valid UTF-8.
pub fn process_env() -> Vec<(String, String)> {
    std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect()
}
