use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use dashmap::DashMap;
use redis::AsyncCommands;
use sha2::{Digest, Sha256};

use crate::config_cache::ConfigCache;
use crate::error::GatewayError;
use crate::types::{
    now_epoch_ms, redis_key_sticky, AccountAvailability, AccountStatus, ModelPricingMicro,
    PoolAccountSnapshot, PoolSnapshotEntry, PoolsSnapshot, RoutingStrategy, VirtualKeyCache,
};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait StickyStore: Send + Sync {
    fn get_sticky(&self, session_hash: &str) -> BoxFuture<'_, Option<String>>;
    fn set_sticky(
        &self,
        session_hash: &str,
        account_id: &str,
        ttl_seconds: u64,
    ) -> BoxFuture<'_, ()>;
}

pub struct RedisStickyStore {
    pool: deadpool_redis::Pool,
}

impl RedisStickyStore {
    pub fn new(pool: deadpool_redis::Pool) -> Self {
        Self { pool }
    }
}

impl StickyStore for RedisStickyStore {
    fn get_sticky(&self, session_hash: &str) -> BoxFuture<'_, Option<String>> {
        let key = redis_key_sticky(session_hash);
        Box::pin(async move {
            let mut conn = self.pool.get().await.ok()?;
            conn.get::<_, Option<String>>(&key).await.ok().flatten()
        })
    }

    fn set_sticky(
        &self,
        session_hash: &str,
        account_id: &str,
        ttl_seconds: u64,
    ) -> BoxFuture<'_, ()> {
        let key = redis_key_sticky(session_hash);
        let account_id = account_id.to_string();
        let ttl = ttl_seconds.max(1);
        Box::pin(async move {
            if let Ok(mut conn) = self.pool.get().await {
                let res: Result<(), redis::RedisError> = conn.set_ex(&key, account_id, ttl).await;
                if let Err(err) = res {
                    tracing::warn!(key = %key, error = %err, "failed to persist sticky session");
                }
            }
        })
    }
}

#[derive(Default)]
pub struct InMemoryStickyStore {
    entries: Mutex<HashMap<String, (String, i64)>>,
}

impl InMemoryStickyStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl StickyStore for InMemoryStickyStore {
    fn get_sticky(&self, session_hash: &str) -> BoxFuture<'_, Option<String>> {
        let now = now_epoch_ms();
        let out = self
            .entries
            .lock()
            .unwrap()
            .get(session_hash)
            .and_then(|(id, exp)| if *exp > now { Some(id.clone()) } else { None });
        Box::pin(async move { out })
    }

    fn set_sticky(
        &self,
        session_hash: &str,
        account_id: &str,
        ttl_seconds: u64,
    ) -> BoxFuture<'_, ()> {
        let exp = now_epoch_ms().saturating_add((ttl_seconds.max(1) as i64) * 1000);
        self.entries
            .lock()
            .unwrap()
            .insert(session_hash.to_string(), (account_id.to_string(), exp));
        Box::pin(async move {})
    }
}

#[derive(Debug, Clone)]
struct CircuitEntry {
    consecutive_failures: u32,
    open_until_ms: Option<i64>,
    half_open_in_flight: bool,
    avg_latency_ms: u64,
}

impl Default for CircuitEntry {
    fn default() -> Self {
        Self {
            consecutive_failures: 0,
            open_until_ms: None,
            half_open_in_flight: false,
            avg_latency_ms: 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CircuitState {
    Closed,
    Open,
    HalfOpen,
}

pub struct HalfOpenProbeGuard {
    entries: Arc<DashMap<String, CircuitEntry>>,
    account_id: Option<String>,
}

impl HalfOpenProbeGuard {
    pub fn disarm(&mut self) {
        let _ = self.account_id.take();
    }
}

impl Drop for HalfOpenProbeGuard {
    fn drop(&mut self) {
        if let Some(account_id) = self.account_id.take() {
            if let Some(mut entry) = self.entries.get_mut(&account_id) {
                entry.half_open_in_flight = false;
            }
        }
    }
}

pub struct CircuitBreaker {
    failure_threshold: u32,
    cooldown_ms: i64,
    entries: Arc<DashMap<String, CircuitEntry>>,
}

impl CircuitBreaker {
    pub fn new(failure_threshold: u32, cooldown_ms: i64) -> Self {
        Self {
            failure_threshold: failure_threshold.max(1),
            cooldown_ms: cooldown_ms.max(1_000),
            entries: Arc::new(DashMap::new()),
        }
    }

    pub fn state(&self, account_id: &str, now_ms: i64) -> CircuitState {
        let Some(entry) = self.entries.get(account_id) else {
            return CircuitState::Closed;
        };
        if let Some(until) = entry.open_until_ms {
            if now_ms < until {
                CircuitState::Open
            } else {
                CircuitState::HalfOpen
            }
        } else {
            CircuitState::Closed
        }
    }

    pub fn is_allowable(&self, account_id: &str, now_ms: i64) -> bool {
        let Some(entry) = self.entries.get(account_id) else {
            return true;
        };
        if let Some(until) = entry.open_until_ms {
            if now_ms < until {
                return false;
            }
            // Cooldown elapsed: read-only check whether a half-open probe is already in flight
            return !entry.half_open_in_flight;
        }
        true
    }

    pub fn try_acquire_half_open_probe(
        &self,
        account_id: &str,
        now_ms: i64,
    ) -> Option<HalfOpenProbeGuard> {
        let Some(mut entry) = self.entries.get_mut(account_id) else {
            return Some(HalfOpenProbeGuard {
                entries: Arc::clone(&self.entries),
                account_id: None,
            });
        };
        if let Some(until) = entry.open_until_ms {
            if now_ms < until {
                return None;
            }
            if entry.half_open_in_flight {
                return None;
            }
            entry.half_open_in_flight = true;
            return Some(HalfOpenProbeGuard {
                entries: Arc::clone(&self.entries),
                account_id: Some(account_id.to_string()),
            });
        }
        Some(HalfOpenProbeGuard {
            entries: Arc::clone(&self.entries),
            account_id: None,
        })
    }

    pub fn avg_latency_ms(&self, account_id: &str) -> u64 {
        self.entries
            .get(account_id)
            .map(|e| e.avg_latency_ms)
            .unwrap_or(0)
    }

    pub fn record_success(&self, account_id: &str, latency_ms: u64) {
        let mut entry = self.entries.entry(account_id.to_string()).or_default();
        entry.consecutive_failures = 0;
        entry.open_until_ms = None;
        entry.half_open_in_flight = false;
        // Integer EWMA (75% old + 25% new), zero floats
        entry.avg_latency_ms = if entry.avg_latency_ms == 0 {
            latency_ms
        } else {
            (entry.avg_latency_ms.saturating_mul(3).saturating_add(latency_ms)) / 4
        };
    }

    pub fn record_failure(&self, account_id: &str, now_ms: i64) -> bool {
        let mut entry = self.entries.entry(account_id.to_string()).or_default();
        let was_half_open = entry.open_until_ms.is_some();
        entry.half_open_in_flight = false;
        entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
        if was_half_open || entry.consecutive_failures >= self.failure_threshold {
            entry.open_until_ms = Some(now_ms.saturating_add(self.cooldown_ms));
            true
        } else {
            false
        }
    }
}

pub fn compute_session_hash(
    explicit_session: Option<&str>,
    prompt_cache_key: Option<&str>,
    metadata_user_id: Option<&str>,
    vkey_id: &str,
    model: &str,
) -> String {
    let raw = explicit_session
        .filter(|s| !s.trim().is_empty())
        .or_else(|| prompt_cache_key.filter(|s| !s.trim().is_empty()))
        .or_else(|| metadata_user_id.filter(|s| !s.trim().is_empty()))
        .map(|s| format!("s:{vkey_id}:{s}"))
        .unwrap_or_else(|| format!("v:{vkey_id}:m:{model}"));
    let mut hasher = Sha256::new();
    hasher.update(raw.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn resolve_model_for_account(account: &PoolAccountSnapshot, requested: &str) -> Option<String> {
    if let Some(target) = account.model_aliases.get(requested) {
        return Some(target.clone());
    }
    if account.supported_models.is_empty()
        || account
            .supported_models
            .iter()
            .any(|m| m == "*" || m == requested)
    {
        return Some(requested.to_string());
    }
    None
}

pub fn pricing_for_account_model(
    account: &PoolAccountSnapshot,
    model_requested: &str,
    model_resolved: &str,
    fallback: &ModelPricingMicro,
) -> ModelPricingMicro {
    account
        .pricing_per_1m_micro
        .get(model_resolved)
        .or_else(|| account.pricing_per_1m_micro.get(model_requested))
        .or_else(|| account.pricing_per_1m_micro.get("*"))
        .copied()
        .unwrap_or(*fallback)
}

pub fn is_account_available(
    account: &PoolAccountSnapshot,
    avail_override: Option<&AccountAvailability>,
    circuit: &CircuitBreaker,
    now_ms: i64,
) -> bool {
    let effective_status = avail_override
        .map(|a| a.status)
        .unwrap_or(account.status);
    if effective_status != AccountStatus::Active {
        return false;
    }

    let open_until = avail_override
        .and_then(|a| a.circuit_open_until_ms)
        .or(account.circuit_open_until_ms);
    if let Some(until) = open_until {
        if now_ms < until {
            return false;
        }
    }

    if let (Some(bal), Some(threshold)) = (
        avail_override.and_then(|a| a.balance_micro).or(account.balance_micro),
        account.low_balance_threshold_micro,
    ) {
        if threshold > 0 && bal < threshold {
            return false;
        }
    }

    circuit.is_allowable(&account.id, now_ms)
}

#[derive(Debug, Clone)]
pub struct CandidateRoute {
    pub pool_id: String,
    pub sticky_ttl_seconds: u64,
    pub account: PoolAccountSnapshot,
    pub upstream_model: String,
}

pub struct PoolRouter {
    rr_counters: DashMap<String, AtomicU64>,
    pub circuit_breaker: CircuitBreaker,
}

impl PoolRouter {
    pub fn new(circuit_failure_threshold: u32, circuit_cooldown_ms: i64) -> Self {
        Self {
            rr_counters: DashMap::new(),
            circuit_breaker: CircuitBreaker::new(circuit_failure_threshold, circuit_cooldown_ms),
        }
    }

    fn next_counter(&self, key: &str) -> u64 {
        let entry = self
            .rr_counters
            .entry(key.to_string())
            .or_insert_with(|| AtomicU64::new(0));
        entry.fetch_add(1, Ordering::Relaxed)
    }

    pub fn select_pool<'a>(
        &self,
        snapshot: &'a PoolsSnapshot,
        vkey: &VirtualKeyCache,
        model_requested: &str,
        cache: &ConfigCache,
        now_ms: i64,
    ) -> Option<&'a PoolSnapshotEntry> {
        if let Some(override_id) = vkey.pool_override_id.as_deref() {
            return snapshot.pools.iter().find(|p| p.id == override_id);
        }
        snapshot
            .pools
            .iter()
            .find(|p| {
                p.accounts.iter().any(|a| {
                    resolve_model_for_account(a, model_requested).is_some()
                        && is_account_available(
                            a,
                            cache.get_account_availability_cached(&a.id).as_ref(),
                            &self.circuit_breaker,
                            now_ms,
                        )
                })
            })
            .or_else(|| {
                snapshot.pools.iter().find(|p| {
                    p.accounts
                        .iter()
                        .any(|a| resolve_model_for_account(a, model_requested).is_some())
                })
            })
            .or_else(|| snapshot.pools.first())
    }

    /// Produces an ordered list of healthy candidate accounts for failover:
    /// 1. If a sticky account is healthy and supports the model, it is placed first.
    /// 2. Remaining accounts are grouped by descending priority tier.
    /// 3. Within each tier, accounts are ordered according to the pool's routing strategy
    ///    (`weighted_rr`, `least_latency`, `priority_failover`, `sticky_hash`).
    pub async fn select_candidates(
        &self,
        cache: &ConfigCache,
        sticky_store: &dyn StickyStore,
        vkey: &VirtualKeyCache,
        model_requested: &str,
        session_hash: &str,
        now_ms: i64,
    ) -> Result<(PoolSnapshotEntry, Vec<CandidateRoute>), GatewayError> {
        let snapshot = cache.get_pools_snapshot().await;
        let pool = self
            .select_pool(&snapshot, vkey, model_requested, cache, now_ms)
            .cloned()
            .ok_or_else(|| {
                GatewayError::service_unavailable(
                    "NO_POOL_AVAILABLE",
                    "no upstream pool configured",
                )
            })?;

        let mut matching: Vec<(PoolAccountSnapshot, String)> = Vec::new();
        for acct in &pool.accounts {
            if let Some(upstream_model) = resolve_model_for_account(acct, model_requested) {
                let avail = cache.get_account_availability_cached(&acct.id);
                if is_account_available(acct, avail.as_ref(), &self.circuit_breaker, now_ms) {
                    matching.push((acct.clone(), upstream_model));
                }
            }
        }

        if matching.is_empty() {
            return Err(GatewayError::service_unavailable(
                "NO_HEALTHY_UPSTREAM",
                format!("no healthy upstream account available for model '{model_requested}'"),
            ));
        }

        let sticky_id = sticky_store.get_sticky(session_hash).await;
        let mut sticky_candidate: Option<CandidateRoute> = None;
        if let Some(ref sid) = sticky_id {
            if let Some(pos) = matching.iter().position(|(a, _)| &a.id == sid) {
                let (account, upstream_model) = matching.remove(pos);
                sticky_candidate = Some(CandidateRoute {
                    pool_id: pool.id.clone(),
                    sticky_ttl_seconds: pool.sticky_ttl_seconds,
                    account,
                    upstream_model,
                });
            }
        }

        // Group remaining by priority tier (descending: higher priority value = higher tier)
        let mut tiers: HashMap<u64, Vec<(PoolAccountSnapshot, String)>> = HashMap::new();
        for item in matching {
            tiers.entry(item.0.priority).or_default().push(item);
        }
        let mut priorities: Vec<u64> = tiers.keys().copied().collect();
        priorities.sort_by(|a, b| b.cmp(a));

        let mut ordered: Vec<CandidateRoute> = Vec::new();
        if let Some(s) = sticky_candidate {
            ordered.push(s);
        }

        for prio in priorities {
            let mut tier_items = tiers.remove(&prio).unwrap_or_default();
            if tier_items.is_empty() {
                continue;
            }
            match pool.routing_strategy {
                RoutingStrategy::WeightedRr => {
                    let seq = self.next_counter(&format!("{}:{prio}", pool.id));
                    let first_idx = pick_weighted_index(&tier_items, seq);
                    let first = tier_items.remove(first_idx);
                    ordered.push(CandidateRoute {
                        pool_id: pool.id.clone(),
                        sticky_ttl_seconds: pool.sticky_ttl_seconds,
                        account: first.0,
                        upstream_model: first.1,
                    });
                    // Sort remainder by descending weight for deterministic failover
                    tier_items.sort_by(|a, b| b.0.weight.cmp(&a.0.weight).then(a.0.id.cmp(&b.0.id)));
                    for (account, upstream_model) in tier_items {
                        ordered.push(CandidateRoute {
                            pool_id: pool.id.clone(),
                            sticky_ttl_seconds: pool.sticky_ttl_seconds,
                            account,
                            upstream_model,
                        });
                    }
                }
                RoutingStrategy::LeastLatency => {
                    tier_items.sort_by(|a, b| {
                        let la = self.circuit_breaker.avg_latency_ms(&a.0.id);
                        let lb = self.circuit_breaker.avg_latency_ms(&b.0.id);
                        la.cmp(&lb).then(b.0.weight.cmp(&a.0.weight))
                    });
                    for (account, upstream_model) in tier_items {
                        ordered.push(CandidateRoute {
                            pool_id: pool.id.clone(),
                            sticky_ttl_seconds: pool.sticky_ttl_seconds,
                            account,
                            upstream_model,
                        });
                    }
                }
                RoutingStrategy::PriorityFailover => {
                    tier_items.sort_by(|a, b| b.0.weight.cmp(&a.0.weight).then(a.0.id.cmp(&b.0.id)));
                    for (account, upstream_model) in tier_items {
                        ordered.push(CandidateRoute {
                            pool_id: pool.id.clone(),
                            sticky_ttl_seconds: pool.sticky_ttl_seconds,
                            account,
                            upstream_model,
                        });
                    }
                }
                RoutingStrategy::StickyHash => {
                    let hash_val = hash_to_u64(session_hash);
                    let first_idx = pick_weighted_index(&tier_items, hash_val);
                    let first = tier_items.remove(first_idx);
                    ordered.push(CandidateRoute {
                        pool_id: pool.id.clone(),
                        sticky_ttl_seconds: pool.sticky_ttl_seconds,
                        account: first.0,
                        upstream_model: first.1,
                    });
                    for (account, upstream_model) in tier_items {
                        ordered.push(CandidateRoute {
                            pool_id: pool.id.clone(),
                            sticky_ttl_seconds: pool.sticky_ttl_seconds,
                            account,
                            upstream_model,
                        });
                    }
                }
            }
        }

        Ok((pool, ordered))
    }
}

fn pick_weighted_index(items: &[(PoolAccountSnapshot, String)], seq: u64) -> usize {
    if items.len() <= 1 {
        return 0;
    }
    let total_weight: u64 = items.iter().map(|(a, _)| a.weight.max(1)).sum();
    if total_weight == 0 {
        return (seq as usize) % items.len();
    }
    let mut slot = seq % total_weight;
    for (idx, (acct, _)) in items.iter().enumerate() {
        let w = acct.weight.max(1);
        if slot < w {
            return idx;
        }
        slot -= w;
    }
    0
}

fn hash_to_u64(s: &str) -> u64 {
    let bytes = s.as_bytes();
    let mut acc: u64 = 14695981039346656037;
    for b in bytes {
        acc ^= u64::from(*b);
        acc = acc.wrapping_mul(1099511628211);
    }
    acc
}
