use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use dashmap::DashMap;
use futures_util::StreamExt;
use redis::AsyncCommands;

use crate::proxy_clients::ProxyClientPool;
use crate::types::{
    redis_key_account_avail, redis_key_vkey, AccountAvailability, ConfigInvalidateEvent,
    ConfigInvalidateEventType, PoolsSnapshot, VirtualKeyCache, CHANNEL_CONFIG_INVALIDATE,
    KEY_POOLS_SNAPSHOT,
};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait ConfigStore: Send + Sync {
    fn fetch_vkey(&self, key_hash: &str) -> BoxFuture<'_, Option<VirtualKeyCache>>;
    fn fetch_pools_snapshot(&self) -> BoxFuture<'_, Option<PoolsSnapshot>>;
    fn fetch_account_availability(
        &self,
        account_id: &str,
    ) -> BoxFuture<'_, Option<AccountAvailability>>;
    fn ping(&self) -> BoxFuture<'_, bool>;
}

pub struct RedisConfigStore {
    pool: deadpool_redis::Pool,
}

impl RedisConfigStore {
    pub fn new(pool: deadpool_redis::Pool) -> Self {
        Self { pool }
    }
}

impl ConfigStore for RedisConfigStore {
    fn fetch_vkey(&self, key_hash: &str) -> BoxFuture<'_, Option<VirtualKeyCache>> {
        let key = redis_key_vkey(key_hash);
        Box::pin(async move {
            let mut conn = self.pool.get().await.ok()?;
            let raw: Option<String> = conn.get(&key).await.ok()?;
            let raw = raw?;
            match serde_json::from_str::<VirtualKeyCache>(&raw) {
                Ok(vk) => Some(vk),
                Err(err) => {
                    tracing::warn!(key = %key, error = %err, "failed to parse gw:vkey json");
                    None
                }
            }
        })
    }

    fn fetch_pools_snapshot(&self) -> BoxFuture<'_, Option<PoolsSnapshot>> {
        Box::pin(async move {
            let mut conn = self.pool.get().await.ok()?;
            let raw: Option<String> = conn.get(KEY_POOLS_SNAPSHOT).await.ok()?;
            let raw = raw?;
            match serde_json::from_str::<PoolsSnapshot>(&raw) {
                Ok(snap) => Some(snap),
                Err(err) => {
                    tracing::warn!(error = %err, "failed to parse gw:pools:snapshot json");
                    None
                }
            }
        })
    }

    fn fetch_account_availability(
        &self,
        account_id: &str,
    ) -> BoxFuture<'_, Option<AccountAvailability>> {
        let key = redis_key_account_avail(account_id);
        Box::pin(async move {
            let mut conn = self.pool.get().await.ok()?;
            let raw: Option<String> = conn.get(&key).await.ok()?;
            let raw = raw?;
            match serde_json::from_str::<AccountAvailability>(&raw) {
                Ok(avail) => Some(avail),
                Err(err) => {
                    tracing::warn!(key = %key, error = %err, "failed to parse gw:account:avail json");
                    None
                }
            }
        })
    }

    fn ping(&self) -> BoxFuture<'_, bool> {
        Box::pin(async move {
            let Ok(mut conn) = self.pool.get().await else {
                return false;
            };
            redis::cmd("PING")
                .query_async::<String>(&mut *conn)
                .await
                .map(|r| r.eq_ignore_ascii_case("PONG"))
                .unwrap_or(false)
        })
    }
}

#[derive(Default)]
pub struct InMemoryConfigStore {
    vkeys: RwLock<HashMap<String, VirtualKeyCache>>,
    snapshot: RwLock<Option<PoolsSnapshot>>,
    account_avail: RwLock<HashMap<String, AccountAvailability>>,
    healthy: RwLock<bool>,
}

impl InMemoryConfigStore {
    pub fn new() -> Self {
        Self {
            vkeys: RwLock::new(HashMap::new()),
            snapshot: RwLock::new(None),
            account_avail: RwLock::new(HashMap::new()),
            healthy: RwLock::new(true),
        }
    }

    pub fn set_vkey(&self, key_hash: impl Into<String>, vkey: VirtualKeyCache) {
        self.vkeys.write().unwrap().insert(key_hash.into(), vkey);
    }

    pub fn remove_vkey(&self, key_hash: &str) {
        self.vkeys.write().unwrap().remove(key_hash);
    }

    pub fn set_snapshot(&self, snapshot: PoolsSnapshot) {
        *self.snapshot.write().unwrap() = Some(snapshot);
    }

    pub fn set_account_availability(
        &self,
        account_id: impl Into<String>,
        avail: AccountAvailability,
    ) {
        self.account_avail
            .write()
            .unwrap()
            .insert(account_id.into(), avail);
    }

    pub fn set_healthy(&self, healthy: bool) {
        *self.healthy.write().unwrap() = healthy;
    }
}

impl ConfigStore for InMemoryConfigStore {
    fn fetch_vkey(&self, key_hash: &str) -> BoxFuture<'_, Option<VirtualKeyCache>> {
        let out = self.vkeys.read().unwrap().get(key_hash).cloned();
        Box::pin(async move { out })
    }

    fn fetch_pools_snapshot(&self) -> BoxFuture<'_, Option<PoolsSnapshot>> {
        let out = self.snapshot.read().unwrap().clone();
        Box::pin(async move { out })
    }

    fn fetch_account_availability(
        &self,
        account_id: &str,
    ) -> BoxFuture<'_, Option<AccountAvailability>> {
        let out = self.account_avail.read().unwrap().get(account_id).cloned();
        Box::pin(async move { out })
    }

    fn ping(&self) -> BoxFuture<'_, bool> {
        let h = *self.healthy.read().unwrap();
        Box::pin(async move { h })
    }
}

/// Lock-free / low-contention hot-path cache for virtual keys, pool snapshots,
/// and live account availability. NEVER touches PostgreSQL.
pub struct ConfigCache {
    store: Arc<dyn ConfigStore>,
    vkeys: DashMap<String, VirtualKeyCache>,
    account_avail: DashMap<String, AccountAvailability>,
    pools: tokio::sync::RwLock<Arc<PoolsSnapshot>>,
    client_pool: RwLock<Option<Arc<ProxyClientPool>>>,
}

impl ConfigCache {
    pub fn new(store: Arc<dyn ConfigStore>) -> Self {
        Self {
            store,
            vkeys: DashMap::new(),
            account_avail: DashMap::new(),
            pools: tokio::sync::RwLock::new(Arc::new(PoolsSnapshot::default())),
            client_pool: RwLock::new(None),
        }
    }

    pub fn attach_client_pool(&self, pool: Arc<ProxyClientPool>) {
        *self.client_pool.write().unwrap() = Some(pool);
    }

    pub async fn warm_up(&self) {
        self.reload_pools_with_force(true).await;
    }

    pub async fn snapshot_version(&self) -> u64 {
        self.pools.read().await.version
    }

    pub async fn get_pools_snapshot(&self) -> Arc<PoolsSnapshot> {
        Arc::clone(&*self.pools.read().await)
    }

    pub async fn get_vkey(&self, key_hash: &str) -> Option<VirtualKeyCache> {
        if let Some(entry) = self.vkeys.get(key_hash) {
            return Some(entry.clone());
        }
        let fetched = self.store.fetch_vkey(key_hash).await?;
        self.vkeys.insert(key_hash.to_string(), fetched.clone());
        Some(fetched)
    }

    pub fn get_account_availability_cached(&self, account_id: &str) -> Option<AccountAvailability> {
        self.account_avail.get(account_id).map(|e| e.clone())
    }

    pub async fn reload_pools(&self) {
        self.reload_pools_with_force(false).await;
    }

    pub async fn reload_pools_with_force(&self, force: bool) {
        if let Some(snap) = self.store.fetch_pools_snapshot().await {
            // Also refresh live availability entries for all accounts in snapshot
            let account_ids: Vec<String> = snap
                .pools
                .iter()
                .flat_map(|p| p.accounts.iter().map(|a| a.id.clone()))
                .collect();
            let version = snap.version;
            {
                let mut pools = self.pools.write().await;
                if !force && pools.version > 0 && version < pools.version {
                    tracing::warn!(
                        current_version = pools.version,
                        stale_version = version,
                        "ignoring stale gw:pools:snapshot version"
                    );
                    return;
                }
                if let Some(pool) = self.client_pool.read().unwrap().clone() {
                    pool.evict_stale_for_snapshot(&snap);
                }
                *pools = Arc::new(snap);
            }
            for id in account_ids {
                self.reload_account_availability(&id).await;
            }
            tracing::info!(version, force, "reloaded gw:pools:snapshot into hot-path cache");
        }
    }

    pub async fn reload_vkey(&self, key_hash: &str) {
        match self.store.fetch_vkey(key_hash).await {
            Some(vk) => {
                self.vkeys.insert(key_hash.to_string(), vk);
            }
            None => {
                self.vkeys.remove(key_hash);
            }
        }
    }

    pub async fn reload_account_availability(&self, account_id: &str) {
        match self.store.fetch_account_availability(account_id).await {
            Some(avail) => {
                self.account_avail.insert(account_id.to_string(), avail);
            }
            None => {
                self.account_avail.remove(account_id);
            }
        }
    }

    pub async fn handle_invalidation(&self, evt: &ConfigInvalidateEvent) {
        match evt.event {
            ConfigInvalidateEventType::VkeyUpdated => {
                if let Some(entity_id) = evt.entity_id.as_deref() {
                    if self.vkeys.contains_key(entity_id) {
                        self.reload_vkey(entity_id).await;
                    } else {
                        // Control plane may send UUID instead of SHA-256 hash; clear matching ID entries.
                        self.vkeys.retain(|_, v| v.id != entity_id);
                        self.reload_vkey(entity_id).await;
                    }
                } else {
                    self.vkeys.clear();
                }
            }
            ConfigInvalidateEventType::PoolUpdated => {
                self.reload_pools_with_force(false).await;
            }
            ConfigInvalidateEventType::AccountAvailability => {
                if let Some(account_id) = evt.entity_id.as_deref() {
                    self.reload_account_availability(account_id).await;
                } else {
                    self.reload_pools_with_force(false).await;
                }
            }
            ConfigInvalidateEventType::BalanceUpdated => {
                // Balances are checked atomically in Redis Lua; no hot-cache balance shadow kept.
            }
            ConfigInvalidateEventType::FullReload => {
                self.vkeys.clear();
                self.account_avail.clear();
                self.reload_pools_with_force(true).await;
            }
        }
    }

    pub async fn ping_store(&self) -> bool {
        self.store.ping().await
    }

    /// Spawns a resilient background Tokio task subscribed to `gateway:config:invalidate`.
    pub fn spawn_pubsub_listener(self: Arc<Self>, redis_url: String) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            loop {
                match redis::Client::open(redis_url.as_str()) {
                    Ok(client) => match client.get_async_pubsub().await {
                        Ok(mut pubsub) => {
                            if let Err(err) = pubsub.subscribe(CHANNEL_CONFIG_INVALIDATE).await {
                                tracing::warn!(
                                    channel = CHANNEL_CONFIG_INVALIDATE,
                                    error = %err,
                                    "failed to subscribe to invalidation channel"
                                );
                                tokio::time::sleep(Duration::from_secs(2)).await;
                                continue;
                            }
                            tracing::info!(
                                channel = CHANNEL_CONFIG_INVALIDATE,
                                "subscribed to config invalidation pubsub"
                            );
                            // Full sync after (re)connecting so we never miss updates during downtime
                            self.vkeys.clear();
                            self.reload_pools_with_force(true).await;

                            let mut stream = pubsub.on_message();
                            while let Some(msg) = stream.next().await {
                                let Ok(payload) = msg.get_payload::<String>() else {
                                    continue;
                                };
                                match serde_json::from_str::<ConfigInvalidateEvent>(&payload) {
                                    Ok(evt) => {
                                        tracing::debug!(
                                            event = ?evt.event,
                                            version = evt.version,
                                            entity_id = ?evt.entity_id,
                                            "received config invalidation"
                                        );
                                        self.handle_invalidation(&evt).await;
                                    }
                                    Err(err) => {
                                        tracing::warn!(
                                            error = %err,
                                            "ignoring malformed invalidation payload"
                                        );
                                    }
                                }
                            }
                            tracing::warn!("config invalidation pubsub stream ended; reconnecting");
                        }
                        Err(err) => {
                            tracing::warn!(
                                error = %err,
                                "failed to connect redis pubsub; retrying"
                            );
                        }
                    },
                    Err(err) => {
                        tracing::error!(error = %err, "invalid REDIS_URL for pubsub listener");
                        return;
                    }
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        })
    }
}
