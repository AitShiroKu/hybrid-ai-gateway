use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

pub const CHANNEL_CONFIG_INVALIDATE: &str = "gateway:config:invalidate";
pub const STREAM_USAGE_EVENTS: &str = "gateway:usage:events";
pub const KEY_POOLS_SNAPSHOT: &str = "gw:pools:snapshot";
pub const REDIS_KEY_HOLDS_EXPIRING: &str = "gw:holds:expiring";

pub fn redis_key_vkey(sha256_hash: &str) -> String {
    format!("gw:vkey:{sha256_hash}")
}

pub fn redis_key_team_balance(team_id: &str) -> String {
    format!("gw:bal:{team_id}")
}

pub fn redis_key_key_spend(virtual_key_id: &str) -> String {
    format!("gw:key_spend:{virtual_key_id}")
}

pub fn redis_key_hold(hold_id: &str) -> String {
    format!("gw:hold:{hold_id}")
}

pub fn redis_key_holds_expiring() -> &'static str {
    REDIS_KEY_HOLDS_EXPIRING
}

pub fn redis_key_rl_rpm(virtual_key_id: &str, minute_bucket: i64) -> String {
    format!("gw:rl:rpm:{virtual_key_id}:{minute_bucket}")
}

pub fn redis_key_rl_tpm(virtual_key_id: &str, minute_bucket: i64) -> String {
    format!("gw:rl:tpm:{virtual_key_id}:{minute_bucket}")
}

pub fn redis_key_account_avail(account_id: &str) -> String {
    format!("gw:account:avail:{account_id}")
}

pub fn redis_key_sticky(session_hash: &str) -> String {
    format!("gw:sticky:{session_hash}")
}

pub fn minute_bucket_from_ms(now_ms: i64) -> i64 {
    now_ms.div_euclid(60_000)
}

pub fn now_epoch_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn mask_secret(secret: &str) -> String {
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return "***".to_string();
    }
    let prefix: String = chars.iter().take(4).collect();
    let suffix: String = chars.iter().skip(chars.len() - 4).collect();
    format!("{prefix}...{suffix}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Protocol {
    OpenaiChat,
    OpenaiResponses,
    AnthropicMessages,
}

impl Protocol {
    pub fn as_str(&self) -> &'static str {
        match self {
            Protocol::OpenaiChat => "openai_chat",
            Protocol::OpenaiResponses => "openai_responses",
            Protocol::AnthropicMessages => "anthropic_messages",
        }
    }

    pub fn upstream_path(&self) -> &'static str {
        match self {
            Protocol::OpenaiChat => "/v1/chat/completions",
            Protocol::OpenaiResponses => "/v1/responses",
            Protocol::AnthropicMessages => "/v1/messages",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderType {
    Openai,
    Anthropic,
    OpenaiCompatible,
    Relay,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VirtualKeyStatus {
    Active,
    Disabled,
    Revoked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountStatus {
    Active,
    Cooldown,
    LowBalance,
    Disabled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoutingStrategy {
    WeightedRr,
    LeastLatency,
    PriorityFailover,
    StickyHash,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnGuardStrategy {
    SlidingWindow,
    HeadTail,
    SummarizeStub,
}

impl Default for TurnGuardStrategy {
    fn default() -> Self {
        Self::HeadTail
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnGuardOnFailure {
    Passthrough,
    Reject,
}

impl Default for TurnGuardOnFailure {
    fn default() -> Self {
        Self::Passthrough
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GuardrailAction {
    Allow,
    Block,
    Redact,
    None,
}

impl GuardrailAction {
    pub fn as_str(&self) -> &'static str {
        match self {
            GuardrailAction::Allow => "allow",
            GuardrailAction::Block => "block",
            GuardrailAction::Redact => "redact",
            GuardrailAction::None => "none",
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GuardrailConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub block_prompt_injection: bool,
    #[serde(default)]
    pub redact_pii: bool,
    #[serde(default)]
    pub blocked_patterns: Vec<String>,
    #[serde(default)]
    pub max_output_tokens: Option<u64>,
    #[serde(default, alias = "moderation_webhook_url")]
    pub webhook_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TurnGuardPolicy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_max_turns", alias = "max_turns_before_compact")]
    pub max_turns: u32,
    #[serde(default = "default_max_input_tokens", alias = "token_threshold")]
    pub max_input_tokens: u64,
    #[serde(default)]
    pub strategy: TurnGuardStrategy,
    #[serde(default = "default_true")]
    pub preserve_system_messages: bool,
    #[serde(default = "default_true")]
    pub preserve_tool_pairs: bool,
    #[serde(default = "default_keep_head")]
    pub keep_head_turns: u32,
    #[serde(default = "default_keep_tail")]
    pub keep_tail_turns: u32,
    /// Local gateway handling when control-plane Turn-Guard endpoint fails.
    /// Never forwarded in the strict HTTP JSON body to /internal/turn-guard/compact.
    #[serde(default, skip_serializing)]
    pub on_failure: TurnGuardOnFailure,
}

impl TurnGuardPolicy {
    /// Produces a strict contract-compliant JSON representation for
    /// `POST /internal/turn-guard/compact`.
    pub fn to_contract_json(&self) -> Value {
        let mut obj = serde_json::Map::new();
        if let Some(id) = &self.id {
            obj.insert("id".to_string(), Value::String(id.clone()));
        }
        if let Some(name) = &self.name {
            obj.insert("name".to_string(), Value::String(name.clone()));
        }
        obj.insert("enabled".to_string(), Value::Bool(self.enabled));
        obj.insert("max_turns".to_string(), Value::from(self.max_turns));
        obj.insert(
            "max_input_tokens".to_string(),
            Value::from(self.max_input_tokens),
        );
        obj.insert(
            "strategy".to_string(),
            serde_json::to_value(self.strategy).unwrap_or(Value::String("head_tail".to_string())),
        );
        obj.insert(
            "preserve_system_messages".to_string(),
            Value::Bool(self.preserve_system_messages),
        );
        obj.insert(
            "preserve_tool_pairs".to_string(),
            Value::Bool(self.preserve_tool_pairs),
        );
        obj.insert(
            "keep_head_turns".to_string(),
            Value::from(self.keep_head_turns),
        );
        obj.insert(
            "keep_tail_turns".to_string(),
            Value::from(self.keep_tail_turns),
        );
        Value::Object(obj)
    }
}

fn default_true() -> bool {
    true
}
fn default_max_turns() -> u32 {
    40
}
fn default_max_input_tokens() -> u64 {
    120_000
}
fn default_keep_head() -> u32 {
    2
}
fn default_keep_tail() -> u32 {
    16
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelPricingMicro {
    pub input: i64,
    pub cached_input: i64,
    pub output: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VirtualKeyCache {
    pub id: String,
    pub team_id: String,
    pub status: VirtualKeyStatus,
    #[serde(default)]
    pub spend_cap_micro: Option<i64>,
    #[serde(default)]
    pub allowed_models: Vec<String>,
    #[serde(default)]
    pub rpm_limit: u64,
    #[serde(default)]
    pub tpm_limit: u64,
    #[serde(default)]
    pub pool_override_id: Option<String>,
    #[serde(default)]
    pub guardrail_config: GuardrailConfig,
    #[serde(default)]
    pub turn_guard_override: Option<TurnGuardPolicy>,
    #[serde(default)]
    pub expires_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountAvailability {
    pub status: AccountStatus,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub balance_micro: Option<i64>,
    #[serde(default)]
    pub circuit_open_until_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PoolAccountSnapshot {
    pub id: String,
    pub name: String,
    pub provider_type: ProviderType,
    pub protocol: Protocol,
    pub base_url: String,
    pub api_key: String,
    #[serde(default)]
    pub proxy_url: Option<String>,
    #[serde(default)]
    pub supported_models: Vec<String>,
    #[serde(default)]
    pub model_aliases: HashMap<String, String>,
    #[serde(default)]
    pub pricing_per_1m_micro: HashMap<String, ModelPricingMicro>,
    #[serde(default)]
    pub extra_headers: HashMap<String, String>,
    #[serde(default)]
    pub plugin_config: HashMap<String, Value>,
    #[serde(default = "default_weight")]
    pub weight: u64,
    #[serde(default = "default_priority")]
    pub priority: u64,
    pub status: AccountStatus,
    #[serde(default)]
    pub balance_micro: Option<i64>,
    #[serde(default)]
    pub low_balance_threshold_micro: Option<i64>,
    #[serde(default)]
    pub circuit_open_until_ms: Option<i64>,
}

impl std::fmt::Debug for RedactedAccount<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PoolAccountSnapshot")
            .field("id", &self.0.id)
            .field("name", &self.0.name)
            .field("provider_type", &self.0.provider_type)
            .field("protocol", &self.0.protocol)
            .field("base_url", &self.0.base_url)
            .field("api_key", &mask_secret(&self.0.api_key))
            .field("proxy_url", &self.0.proxy_url.as_deref().map(mask_proxy_url))
            .field("priority", &self.0.priority)
            .field("weight", &self.0.weight)
            .field("status", &self.0.status)
            .finish()
    }
}

pub struct RedactedAccount<'a>(pub &'a PoolAccountSnapshot);

pub fn mask_proxy_url(raw: &str) -> String {
    match url::Url::parse(raw) {
        Ok(mut u) => {
            if !u.username().is_empty() {
                let _ = u.set_username("***");
            }
            if u.password().is_some() {
                let _ = u.set_password(Some("***"));
            }
            u.to_string()
        }
        Err(_) => "<invalid-proxy-url>".to_string(),
    }
}

fn default_weight() -> u64 {
    100
}
fn default_priority() -> u64 {
    100
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PoolSnapshotEntry {
    pub id: String,
    pub name: String,
    pub routing_strategy: RoutingStrategy,
    #[serde(default = "default_sticky_ttl")]
    pub sticky_ttl_seconds: u64,
    #[serde(default)]
    pub turn_guard_policy: Option<TurnGuardPolicy>,
    #[serde(default)]
    pub accounts: Vec<PoolAccountSnapshot>,
}

fn default_sticky_ttl() -> u64 {
    3600
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PoolsSnapshot {
    pub version: u64,
    pub generated_at_ms: i64,
    #[serde(default)]
    pub pools: Vec<PoolSnapshotEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfigInvalidateEventType {
    VkeyUpdated,
    PoolUpdated,
    AccountAvailability,
    BalanceUpdated,
    FullReload,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfigInvalidateEvent {
    pub event: ConfigInvalidateEventType,
    #[serde(default)]
    pub entity_id: Option<String>,
    pub version: u64,
    pub ts_ms: i64,
}

#[derive(Debug, Clone)]
pub struct UsageStreamEvent {
    pub request_id: String,
    pub hold_id: String,
    pub team_id: String,
    pub virtual_key_id: String,
    pub pool_id: String,
    pub upstream_account_id: String,
    pub client_protocol: Protocol,
    pub upstream_protocol: Protocol,
    pub model_requested: String,
    pub model_served: String,
    pub status_code: u16,
    pub input_tokens: i64,
    pub cached_tokens: i64,
    pub output_tokens: i64,
    pub estimated_hold_micro: i64,
    pub actual_cost_micro: i64,
    pub latency_ms: u64,
    pub ttft_ms: Option<u64>,
    pub turn_guard_triggered: bool,
    pub turn_guard_turns_before: u32,
    pub turn_guard_turns_after: u32,
    pub guardrail_action: GuardrailAction,
    pub error_code: String,
    pub created_at_ms: i64,
}

impl UsageStreamEvent {
    pub fn to_redis_fields(&self) -> Vec<(&'static str, String)> {
        vec![
            ("request_id", self.request_id.clone()),
            ("hold_id", self.hold_id.clone()),
            ("team_id", self.team_id.clone()),
            ("virtual_key_id", self.virtual_key_id.clone()),
            ("pool_id", self.pool_id.clone()),
            ("upstream_account_id", self.upstream_account_id.clone()),
            ("client_protocol", self.client_protocol.as_str().to_string()),
            (
                "upstream_protocol",
                self.upstream_protocol.as_str().to_string(),
            ),
            ("model_requested", self.model_requested.clone()),
            ("model_served", self.model_served.clone()),
            ("status_code", self.status_code.to_string()),
            ("input_tokens", self.input_tokens.max(0).to_string()),
            ("cached_tokens", self.cached_tokens.max(0).to_string()),
            ("output_tokens", self.output_tokens.max(0).to_string()),
            (
                "estimated_hold_micro",
                self.estimated_hold_micro.to_string(),
            ),
            ("actual_cost_micro", self.actual_cost_micro.to_string()),
            ("latency_ms", self.latency_ms.to_string()),
            (
                "ttft_ms",
                self.ttft_ms.map(|v| v.to_string()).unwrap_or_default(),
            ),
            (
                "turn_guard_triggered",
                if self.turn_guard_triggered {
                    "true"
                } else {
                    "false"
                }
                .to_string(),
            ),
            (
                "turn_guard_turns_before",
                self.turn_guard_turns_before.to_string(),
            ),
            (
                "turn_guard_turns_after",
                self.turn_guard_turns_after.to_string(),
            ),
            (
                "guardrail_action",
                self.guardrail_action.as_str().to_string(),
            ),
            ("error_code", self.error_code.clone()),
            ("created_at_ms", self.created_at_ms.to_string()),
        ]
    }
}
