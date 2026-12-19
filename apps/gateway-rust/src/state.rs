use std::sync::Arc;

use crate::budget::BudgetBackend;
use crate::config::GatewayConfig;
use crate::config_cache::ConfigCache;
use crate::pool::{PoolRouter, StickyStore};
use crate::proxy_clients::ProxyClientPool;
use crate::telemetry::UsageSink;

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<GatewayConfig>,
    pub cache: Arc<ConfigCache>,
    pub budget: Arc<dyn BudgetBackend>,
    pub sticky: Arc<dyn StickyStore>,
    pub router: Arc<PoolRouter>,
    pub clients: Arc<ProxyClientPool>,
    pub telemetry: Arc<dyn UsageSink>,
}

impl AppState {
    pub fn new(
        config: GatewayConfig,
        cache: Arc<ConfigCache>,
        budget: Arc<dyn BudgetBackend>,
        sticky: Arc<dyn StickyStore>,
        telemetry: Arc<dyn UsageSink>,
    ) -> Self {
        let router = Arc::new(PoolRouter::new(
            config.circuit_failure_threshold,
            config.circuit_cooldown_ms,
        ));
        let clients = Arc::new(ProxyClientPool::new(config.request_timeout_seconds));
        cache.attach_client_pool(Arc::clone(&clients));
        Self {
            config: Arc::new(config),
            cache,
            budget,
            sticky,
            router,
            clients,
            telemetry,
        }
    }
}
