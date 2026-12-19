use std::env;

#[derive(Debug, Clone)]
pub struct GatewayConfig {
    pub host: String,
    pub port: u16,
    pub redis_url: String,
    pub control_plane_url: String,
    pub internal_service_secret: String,
    pub allow_insecure_upstream_http: bool,
    pub hold_ttl_seconds: u64,
    pub rl_ttl_seconds: u64,
    pub default_sticky_ttl_seconds: u64,
    pub circuit_failure_threshold: u32,
    pub circuit_cooldown_ms: i64,
    pub max_failover_attempts: usize,
    pub request_timeout_seconds: u64,
    pub turn_guard_timeout_ms: u64,
    pub guardrail_webhook_timeout_ms: u64,
    pub default_output_tokens_estimate: u64,
    pub default_input_rate_micro: i64,
    pub default_cached_input_rate_micro: i64,
    pub default_output_rate_micro: i64,
    pub stream_max_len: Option<u64>,
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            host: "0.0.0.0".to_string(),
            port: 8080,
            redis_url: "redis://localhost:6379".to_string(),
            control_plane_url: "http://localhost:3001".to_string(),
            internal_service_secret: String::new(),
            allow_insecure_upstream_http: false,
            hold_ttl_seconds: 300,
            rl_ttl_seconds: 120,
            default_sticky_ttl_seconds: 3600,
            circuit_failure_threshold: 3,
            circuit_cooldown_ms: 30_000,
            max_failover_attempts: 3,
            request_timeout_seconds: 120,
            turn_guard_timeout_ms: 5_000,
            guardrail_webhook_timeout_ms: 2_000,
            default_output_tokens_estimate: 1024,
            // Conservative fallback pricing (micro_usd per 1M tokens) if snapshot omits model pricing
            default_input_rate_micro: 3_000_000,
            default_cached_input_rate_micro: 1_500_000,
            default_output_rate_micro: 15_000_000,
            stream_max_len: Some(100_000),
        }
    }
}

impl GatewayConfig {
    pub fn from_env() -> Self {
        let mut cfg = Self::default();
        if let Ok(v) = env::var("GATEWAY_HOST") {
            if !v.trim().is_empty() {
                cfg.host = v.trim().to_string();
            }
        }
        if let Some(port) = env_parse::<u16>("GATEWAY_PORT") {
            cfg.port = port;
        }
        if let Ok(v) = env::var("REDIS_URL") {
            if !v.trim().is_empty() {
                cfg.redis_url = v.trim().to_string();
            }
        }
        if let Ok(v) = env::var("CONTROL_PLANE_URL") {
            if !v.trim().is_empty() {
                cfg.control_plane_url = v.trim().trim_end_matches('/').to_string();
            }
        }
        if let Ok(v) = env::var("INTERNAL_SERVICE_SECRET") {
            cfg.internal_service_secret = v;
        }
        if let Some(b) = env_parse_bool("ALLOW_INSECURE_UPSTREAM_HTTP") {
            cfg.allow_insecure_upstream_http = b;
        }
        if let Some(v) = env_parse::<u64>("HOLD_TTL_SECONDS") {
            cfg.hold_ttl_seconds = v.max(10);
        }
        if let Some(v) = env_parse::<u64>("RL_TTL_SECONDS") {
            cfg.rl_ttl_seconds = v.max(60);
        }
        if let Some(v) = env_parse::<u32>("CIRCUIT_FAILURE_THRESHOLD") {
            cfg.circuit_failure_threshold = v.max(1);
        }
        if let Some(v) = env_parse::<i64>("CIRCUIT_COOLDOWN_MS") {
            cfg.circuit_cooldown_ms = v.max(1_000);
        }
        if let Some(v) = env_parse::<usize>("MAX_FAILOVER_ATTEMPTS") {
            cfg.max_failover_attempts = v.max(1);
        }
        if let Some(v) = env_parse::<u64>("REQUEST_TIMEOUT_SECONDS") {
            cfg.request_timeout_seconds = v.max(5);
        }
        if let Some(v) = env_parse::<u64>("TURN_GUARD_TIMEOUT_MS") {
            cfg.turn_guard_timeout_ms = v.max(250);
        }
        if let Some(v) = env_parse::<u64>("GUARDRAIL_WEBHOOK_TIMEOUT_MS") {
            cfg.guardrail_webhook_timeout_ms = v.max(200);
        }
        cfg
    }
}

fn env_parse<T: std::str::FromStr>(key: &str) -> Option<T> {
    env::var(key).ok()?.trim().parse().ok()
}

fn env_parse_bool(key: &str) -> Option<bool> {
    let val = env::var(key).ok()?;
    match val.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Some(true),
        "0" | "false" | "no" | "off" => Some(false),
        _ => None,
    }
}
