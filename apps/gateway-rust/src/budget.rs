use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use sha2::{Digest, Sha256};

use crate::config_cache::ConfigCache;
use crate::error::GatewayError;
use crate::types::{
    minute_bucket_from_ms, now_epoch_ms, redis_key_hold, redis_key_holds_expiring,
    redis_key_key_spend, redis_key_rl_rpm, redis_key_rl_tpm, redis_key_team_balance,
    redis_key_vkey, ModelPricingMicro, VirtualKeyCache, VirtualKeyStatus,
};

pub const BUDGET_HOLD_LUA: &str = include_str!("../../../packages/shared-types/lua/budget_hold.lua");
pub const BUDGET_SETTLE_LUA: &str =
    include_str!("../../../packages/shared-types/lua/budget_settle.lua");

pub const TOKENS_PER_PRICE_UNIT: i128 = 1_000_000;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub fn hash_virtual_key(raw_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw_key.as_bytes());
    hex::encode(hasher.finalize())
}

/// Pure integer micro-USD cost calculation matching `@gateway/shared-types` `calculateUsageCostMicro`.
/// Uses `i128` intermediates to prevent overflow and ZERO floating-point arithmetic.
/// `input_tokens` MUST be total input tokens INCLUDING `cached_tokens`.
/// Always uses ceiling division so non-zero usage never silently bills `0 micro_usd`.
pub fn calculate_usage_cost_micro(
    input_tokens: i64,
    cached_tokens: i64,
    output_tokens: i64,
    pricing: &ModelPricingMicro,
) -> i64 {
    let in_tok = i128::from(input_tokens.max(0));
    let cached_tok = i128::from(cached_tokens.max(0)).min(in_tok);
    let out_tok = i128::from(output_tokens.max(0));
    let uncached_in = in_tok - cached_tok;

    let in_rate = i128::from(pricing.input.max(0));
    let cached_rate = i128::from(pricing.cached_input.max(0));
    let out_rate = i128::from(pricing.output.max(0));

    let numerator = uncached_in
        .saturating_mul(in_rate)
        .saturating_add(cached_tok.saturating_mul(cached_rate))
        .saturating_add(out_tok.saturating_mul(out_rate));

    if numerator <= 0 {
        return 0;
    }

    let rounded = numerator.saturating_add(TOKENS_PER_PRICE_UNIT - 1) / TOKENS_PER_PRICE_UNIT;
    rounded.clamp(0, i128::from(i64::MAX)) as i64
}

/// Conservative integer token estimation from serialized payload length (~4 bytes per token).
/// Zero floating-point math.
pub fn estimate_input_tokens_from_bytes(byte_len: usize) -> u64 {
    let raw = (byte_len as u64).saturating_add(3) / 4;
    raw.max(1)
}

/// Computes conservative pre-auth hold amount in integer `micro_usd`.
pub fn estimate_hold_micro(
    estimated_input_tokens: u64,
    estimated_output_tokens: u64,
    pricing: &ModelPricingMicro,
) -> i64 {
    let in_tokens = estimated_input_tokens.min(i64::MAX as u64) as i64;
    let out_tokens = estimated_output_tokens.min(i64::MAX as u64) as i64;
    // Assume 0 cached tokens conservatively for pre-auth hold.
    calculate_usage_cost_micro(in_tokens, 0, out_tokens, pricing)
}

#[derive(Debug, Clone)]
pub struct HoldRequest {
    pub key_hash: String,
    pub hold_id: String,
    pub team_id: String,
    pub virtual_key_id: String,
    pub model_requested: String,
    pub hold_amount_micro: i64,
    pub estimated_tokens: u64,
    pub now_ms: i64,
    pub hold_ttl_seconds: u64,
    pub rl_ttl_seconds: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HoldSuccess {
    pub remaining_available_micro: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettleSuccess {
    pub new_available_micro: i64,
    pub delta_micro: i64,
    pub overshoot_micro: i64,
}

#[derive(Debug, Clone)]
pub struct HoldReceipt {
    pub hold_id: String,
    pub team_id: String,
    pub virtual_key_id: String,
    pub hold_amount_micro: i64,
}

pub trait BudgetBackend: Send + Sync {
    fn hold(&self, req: HoldRequest) -> BoxFuture<'_, Result<HoldSuccess, GatewayError>>;

    fn settle(
        &self,
        hold_id: &str,
        team_id: &str,
        virtual_key_id: &str,
        actual_cost_micro: i64,
    ) -> BoxFuture<'_, Result<SettleSuccess, GatewayError>>;
}

/// Drop guard that releases an unsettled hold (settling with 0 cost) if a request
/// future is cancelled or a client disconnects before explicit settlement occurs.
pub struct HoldGuard {
    backend: Arc<dyn BudgetBackend>,
    receipt: Option<HoldReceipt>,
}

impl HoldGuard {
    pub fn new(backend: Arc<dyn BudgetBackend>, receipt: HoldReceipt) -> Self {
        Self {
            backend,
            receipt: Some(receipt),
        }
    }

    pub fn receipt(&self) -> Option<&HoldReceipt> {
        self.receipt.as_ref()
    }

    pub fn disarm(&mut self) -> Option<HoldReceipt> {
        self.receipt.take()
    }

    pub async fn settle(mut self, actual_cost_micro: i64) -> Result<SettleSuccess, GatewayError> {
        let Some(receipt) = self.receipt.take() else {
            return Err(GatewayError::from_budget_code(
                "HOLD_NOT_FOUND",
                "hold already settled or disarmed",
            ));
        };
        self.backend
            .settle(
                &receipt.hold_id,
                &receipt.team_id,
                &receipt.virtual_key_id,
                actual_cost_micro.max(0),
            )
            .await
    }
}

impl Drop for HoldGuard {
    fn drop(&mut self) {
        if let Some(receipt) = self.receipt.take() {
            let backend = Arc::clone(&self.backend);
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    if let Err(err) = backend
                        .settle(
                            &receipt.hold_id,
                            &receipt.team_id,
                            &receipt.virtual_key_id,
                            0,
                        )
                        .await
                    {
                        tracing::warn!(
                            hold_id = %receipt.hold_id,
                            error = %err,
                            "best-effort hold release on drop failed"
                        );
                    }
                });
            }
        }
    }
}

// =============================================================================
// Redis Lua Backend
// =============================================================================

pub struct RedisBudgetBackend {
    pool: deadpool_redis::Pool,
    hold_script: redis::Script,
    settle_script: redis::Script,
}

impl RedisBudgetBackend {
    pub fn new(pool: deadpool_redis::Pool) -> Self {
        Self {
            pool,
            hold_script: redis::Script::new(BUDGET_HOLD_LUA),
            settle_script: redis::Script::new(BUDGET_SETTLE_LUA),
        }
    }
}

fn value_to_i64(val: &redis::Value) -> Option<i64> {
    match val {
        redis::Value::Int(i) => Some(*i),
        redis::Value::BulkString(bytes) => std::str::from_utf8(bytes).ok()?.parse::<i64>().ok(),
        redis::Value::SimpleString(s) => s.parse::<i64>().ok(),
        _ => None,
    }
}

fn value_to_string(val: &redis::Value) -> String {
    match val {
        redis::Value::BulkString(bytes) => String::from_utf8_lossy(bytes).into_owned(),
        redis::Value::SimpleString(s) => s.clone(),
        redis::Value::Int(i) => i.to_string(),
        _ => String::new(),
    }
}

impl BudgetBackend for RedisBudgetBackend {
    fn hold(&self, req: HoldRequest) -> BoxFuture<'_, Result<HoldSuccess, GatewayError>> {
        Box::pin(async move {
            let mut conn = self
                .pool
                .get()
                .await
                .map_err(|e| GatewayError::Backend(format!("redis pool error: {e}")))?;

            let bucket = minute_bucket_from_ms(req.now_ms);
            let mut inv = self.hold_script.prepare_invoke();
            inv.key(redis_key_vkey(&req.key_hash))
                .key(redis_key_team_balance(&req.team_id))
                .key(redis_key_key_spend(&req.virtual_key_id))
                .key(redis_key_hold(&req.hold_id))
                .key(redis_key_rl_rpm(&req.virtual_key_id, bucket))
                .key(redis_key_rl_tpm(&req.virtual_key_id, bucket))
                .key(redis_key_holds_expiring())
                .arg(&req.model_requested)
                .arg(req.hold_amount_micro.max(0).to_string())
                .arg(req.estimated_tokens.to_string())
                .arg(req.now_ms.to_string())
                .arg(req.hold_ttl_seconds.to_string())
                .arg(&req.team_id)
                .arg(&req.virtual_key_id)
                .arg(req.rl_ttl_seconds.to_string())
                .arg(&req.hold_id);

            let res: redis::Value = inv
                .invoke_async(&mut *conn)
                .await
                .map_err(|e| GatewayError::Backend(format!("budget_hold lua failed: {e}")))?;

            let redis::Value::Array(items) = res else {
                return Err(GatewayError::Backend(
                    "budget_hold lua returned unexpected value".to_string(),
                ));
            };
            if items.len() < 3 {
                return Err(GatewayError::Backend(
                    "budget_hold lua returned truncated tuple".to_string(),
                ));
            }
            let ok = value_to_i64(&items[0]).unwrap_or(0);
            if ok == 1 {
                let remaining = value_to_i64(&items[2]).unwrap_or(0);
                Ok(HoldSuccess {
                    remaining_available_micro: remaining,
                })
            } else {
                let code = value_to_string(&items[1]);
                let detail = value_to_string(&items[2]);
                Err(GatewayError::from_budget_code(&code, &detail))
            }
        })
    }

    fn settle(
        &self,
        hold_id: &str,
        team_id: &str,
        virtual_key_id: &str,
        actual_cost_micro: i64,
    ) -> BoxFuture<'_, Result<SettleSuccess, GatewayError>> {
        let hold_id = hold_id.to_string();
        let team_id = team_id.to_string();
        let virtual_key_id = virtual_key_id.to_string();
        Box::pin(async move {
            let mut conn = self
                .pool
                .get()
                .await
                .map_err(|e| GatewayError::Backend(format!("redis pool error: {e}")))?;

            let mut inv = self.settle_script.prepare_invoke();
            inv.key(redis_key_hold(&hold_id))
                .key(redis_key_team_balance(&team_id))
                .key(redis_key_key_spend(&virtual_key_id))
                .key(redis_key_holds_expiring())
                .arg(actual_cost_micro.max(0).to_string())
                .arg(&team_id)
                .arg(&virtual_key_id)
                .arg(&hold_id);

            let res: redis::Value = inv
                .invoke_async(&mut *conn)
                .await
                .map_err(|e| GatewayError::Backend(format!("budget_settle lua failed: {e}")))?;

            let redis::Value::Array(items) = res else {
                return Err(GatewayError::Backend(
                    "budget_settle lua returned unexpected value".to_string(),
                ));
            };
            if items.len() < 3 {
                return Err(GatewayError::Backend(
                    "budget_settle lua returned truncated tuple".to_string(),
                ));
            }
            let ok = value_to_i64(&items[0]).unwrap_or(0);
            if ok == 1 {
                Ok(SettleSuccess {
                    new_available_micro: value_to_i64(&items[2]).unwrap_or(0),
                    delta_micro: items.get(3).and_then(value_to_i64).unwrap_or(0),
                    overshoot_micro: items.get(4).and_then(value_to_i64).unwrap_or(0),
                })
            } else {
                let code = value_to_string(&items[1]);
                let detail = value_to_string(&items[2]);
                Err(GatewayError::from_budget_code(&code, &detail))
            }
        })
    }
}

// =============================================================================
// In-Memory Backend (mirrors budget_hold.lua / budget_settle.lua verbatim)
// =============================================================================

#[derive(Debug, Default, Clone)]
struct TeamBalanceState {
    available_micro: i64,
    reserved_micro: i64,
    version: u64,
}

#[derive(Debug, Default, Clone)]
struct KeySpendState {
    spent_micro: i64,
    reserved_micro: i64,
}

#[derive(Debug, Clone)]
struct HoldState {
    team_id: String,
    virtual_key_id: String,
    amount_micro: i64,
    expires_at_ms: i64,
}

#[derive(Debug, Default)]
struct InMemoryBudgetInner {
    vkeys: HashMap<String, VirtualKeyCache>,
    balances: HashMap<String, TeamBalanceState>,
    key_spends: HashMap<String, KeySpendState>,
    holds: HashMap<String, HoldState>,
    rpm: HashMap<(String, i64), u64>,
    tpm: HashMap<(String, i64), u64>,
    seen_models_hint: HashSet<String>,
}

pub struct InMemoryBudgetBackend {
    inner: Mutex<InMemoryBudgetInner>,
}

impl Default for InMemoryBudgetBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl InMemoryBudgetBackend {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(InMemoryBudgetInner::default()),
        }
    }

    pub fn insert_vkey(&self, key_hash: impl Into<String>, vkey: VirtualKeyCache) {
        self.inner.lock().unwrap().vkeys.insert(key_hash.into(), vkey);
    }

    pub fn set_team_balance(&self, team_id: impl Into<String>, available_micro: i64) {
        let mut guard = self.inner.lock().unwrap();
        let entry = guard.balances.entry(team_id.into()).or_default();
        entry.available_micro = available_micro;
    }

    pub fn get_team_balance(&self, team_id: &str) -> (i64, i64, u64) {
        let guard = self.inner.lock().unwrap();
        guard
            .balances
            .get(team_id)
            .map(|b| (b.available_micro, b.reserved_micro, b.version))
            .unwrap_or((0, 0, 0))
    }

    pub fn get_key_spend(&self, virtual_key_id: &str) -> (i64, i64) {
        let guard = self.inner.lock().unwrap();
        guard
            .key_spends
            .get(virtual_key_id)
            .map(|s| (s.spent_micro, s.reserved_micro))
            .unwrap_or((0, 0))
    }

    pub fn has_hold(&self, hold_id: &str) -> bool {
        self.inner.lock().unwrap().holds.contains_key(hold_id)
    }

    pub fn active_hold_count(&self) -> usize {
        self.inner.lock().unwrap().holds.len()
    }
}

impl BudgetBackend for InMemoryBudgetBackend {
    fn hold(&self, req: HoldRequest) -> BoxFuture<'_, Result<HoldSuccess, GatewayError>> {
        Box::pin(async move {
            if req.model_requested.is_empty()
                || req.team_id.is_empty()
                || req.virtual_key_id.is_empty()
                || req.hold_amount_micro < 0
                || req.hold_ttl_seconds == 0
                || req.rl_ttl_seconds == 0
            {
                return Err(GatewayError::from_budget_code(
                    "INVALID_ARGUMENT",
                    "invalid hold request arguments",
                ));
            }

            let mut guard = self.inner.lock().unwrap();
            let now = req.now_ms;

            // Prune expired hold with same ID if present
            if let Some(existing) = guard.holds.get(&req.hold_id) {
                if existing.expires_at_ms > now {
                    return Err(GatewayError::from_budget_code(
                        "HOLD_ALREADY_EXISTS",
                        &req.hold_id,
                    ));
                }
                guard.holds.remove(&req.hold_id);
            }

            let vkey = guard
                .vkeys
                .get(&req.key_hash)
                .cloned()
                .ok_or_else(|| GatewayError::from_budget_code("KEY_NOT_FOUND", "missing vkey"))?;

            if vkey.team_id != req.team_id || vkey.id != req.virtual_key_id {
                return Err(GatewayError::from_budget_code(
                    "KEY_MISMATCH",
                    "team_id or virtual_key_id mismatch",
                ));
            }
            if vkey.status != VirtualKeyStatus::Active {
                return Err(GatewayError::from_budget_code(
                    "KEY_INACTIVE",
                    "key is not active",
                ));
            }
            if let Some(exp) = vkey.expires_at_ms {
                if exp > 0 && now >= exp {
                    return Err(GatewayError::from_budget_code(
                        "KEY_EXPIRED",
                        &exp.to_string(),
                    ));
                }
            }

            if !vkey.allowed_models.is_empty()
                && !vkey
                    .allowed_models
                    .iter()
                    .any(|m| m == "*" || m == &req.model_requested)
            {
                return Err(GatewayError::from_budget_code(
                    "MODEL_NOT_ALLOWED",
                    &req.model_requested,
                ));
            }

            let bucket = minute_bucket_from_ms(now);
            let cur_rpm = *guard
                .rpm
                .get(&(req.virtual_key_id.clone(), bucket))
                .unwrap_or(&0);
            if vkey.rpm_limit > 0 && cur_rpm.saturating_add(1) > vkey.rpm_limit {
                return Err(GatewayError::from_budget_code(
                    "RPM_EXCEEDED",
                    &format!("{cur_rpm}/{}", vkey.rpm_limit),
                ));
            }

            let cur_tpm = *guard
                .tpm
                .get(&(req.virtual_key_id.clone(), bucket))
                .unwrap_or(&0);
            if vkey.tpm_limit > 0
                && cur_tpm.saturating_add(req.estimated_tokens) > vkey.tpm_limit
            {
                return Err(GatewayError::from_budget_code(
                    "TPM_EXCEEDED",
                    &format!("{cur_tpm}/{}", vkey.tpm_limit),
                ));
            }

            let avail = guard
                .balances
                .get(&req.team_id)
                .map(|b| b.available_micro)
                .unwrap_or(0);
            if avail < req.hold_amount_micro {
                return Err(GatewayError::from_budget_code(
                    "INSUFFICIENT_BALANCE",
                    &avail.to_string(),
                ));
            }

            if let Some(cap) = vkey.spend_cap_micro {
                if cap > 0 {
                    let spend = guard
                        .key_spends
                        .get(&req.virtual_key_id)
                        .cloned()
                        .unwrap_or_default();
                    let projected = spend
                        .spent_micro
                        .saturating_add(spend.reserved_micro)
                        .saturating_add(req.hold_amount_micro);
                    if projected > cap {
                        return Err(GatewayError::from_budget_code(
                            "KEY_SPEND_CAP_EXCEEDED",
                            &format!(
                                "{}/{}",
                                spend.spent_micro.saturating_add(spend.reserved_micro),
                                cap
                            ),
                        ));
                    }
                }
            }

            // All checks passed: mutate atomically
            *guard
                .rpm
                .entry((req.virtual_key_id.clone(), bucket))
                .or_insert(0) += 1;
            if req.estimated_tokens > 0 {
                *guard
                    .tpm
                    .entry((req.virtual_key_id.clone(), bucket))
                    .or_insert(0) += req.estimated_tokens;
            }
            guard.seen_models_hint.insert(req.model_requested);

            let bal = guard.balances.entry(req.team_id.clone()).or_default();
            bal.available_micro -= req.hold_amount_micro;
            bal.reserved_micro += req.hold_amount_micro;
            bal.version += 1;
            let remaining = bal.available_micro;

            let spend = guard
                .key_spends
                .entry(req.virtual_key_id.clone())
                .or_default();
            spend.reserved_micro += req.hold_amount_micro;

            guard.holds.insert(
                req.hold_id,
                HoldState {
                    team_id: req.team_id,
                    virtual_key_id: req.virtual_key_id,
                    amount_micro: req.hold_amount_micro,
                    expires_at_ms: now.saturating_add((req.hold_ttl_seconds as i64) * 1000),
                },
            );

            Ok(HoldSuccess {
                remaining_available_micro: remaining,
            })
        })
    }

    fn settle(
        &self,
        hold_id: &str,
        team_id: &str,
        virtual_key_id: &str,
        actual_cost_micro: i64,
    ) -> BoxFuture<'_, Result<SettleSuccess, GatewayError>> {
        let hold_id = hold_id.to_string();
        let team_id = team_id.to_string();
        let virtual_key_id = virtual_key_id.to_string();
        Box::pin(async move {
            if team_id.is_empty() || virtual_key_id.is_empty() || actual_cost_micro < 0 {
                return Err(GatewayError::from_budget_code(
                    "INVALID_ARGUMENT",
                    "invalid settle arguments",
                ));
            }
            let mut guard = self.inner.lock().unwrap();
            let Some(hold) = guard.holds.get(&hold_id).cloned() else {
                return Err(GatewayError::from_budget_code(
                    "HOLD_NOT_FOUND",
                    "hold missing, expired, or already settled",
                ));
            };
            if hold.team_id != team_id || hold.virtual_key_id != virtual_key_id {
                return Err(GatewayError::from_budget_code(
                    "HOLD_MISMATCH",
                    "hold owner mismatch",
                ));
            }

            // Remove FIRST to guarantee single-shot settlement
            guard.holds.remove(&hold_id);

            let held = hold.amount_micro;
            let delta = held.saturating_sub(actual_cost_micro);
            let overshoot = if actual_cost_micro > held {
                actual_cost_micro - held
            } else {
                0
            };

            let bal = guard.balances.entry(team_id).or_default();
            // Do NOT clamp available_micro to 0 on overshoot
            bal.available_micro = bal.available_micro.saturating_add(delta);
            bal.reserved_micro = (bal.reserved_micro - held).max(0);
            bal.version += 1;
            let new_available = bal.available_micro;

            let spend = guard.key_spends.entry(virtual_key_id).or_default();
            spend.reserved_micro = (spend.reserved_micro - held).max(0);
            spend.spent_micro = spend.spent_micro.saturating_add(actual_cost_micro);

            Ok(SettleSuccess {
                new_available_micro: new_available,
                delta_micro: delta,
                overshoot_micro: overshoot,
            })
        })
    }
}

/// Validates virtual key locally before attempting upstream lookup/hold.
pub async fn resolve_and_validate_vkey(
    cache: &ConfigCache,
    raw_key: &str,
) -> Result<(String, VirtualKeyCache), GatewayError> {
    let trimmed = raw_key.trim();
    if trimmed.is_empty() {
        return Err(GatewayError::unauthorized(
            "MISSING_API_KEY",
            "missing API key",
        ));
    }
    let key_hash = hash_virtual_key(trimmed);
    let vkey = cache
        .get_vkey(&key_hash)
        .await
        .ok_or_else(|| GatewayError::unauthorized("KEY_NOT_FOUND", "invalid virtual key"))?;

    if vkey.status != VirtualKeyStatus::Active {
        return Err(GatewayError::forbidden(
            "KEY_INACTIVE",
            "virtual key is disabled or revoked",
        ));
    }
    if let Some(exp) = vkey.expires_at_ms {
        if exp > 0 && now_epoch_ms() >= exp {
            return Err(GatewayError::forbidden("KEY_EXPIRED", "virtual key expired"));
        }
    }
    Ok((key_hash, vkey))
}
