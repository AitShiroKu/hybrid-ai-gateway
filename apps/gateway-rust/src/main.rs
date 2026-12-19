use std::net::SocketAddr;
use std::sync::Arc;

use gateway_rust::{
    budget::RedisBudgetBackend,
    build_router,
    config::GatewayConfig,
    config_cache::{ConfigCache, RedisConfigStore},
    pool::RedisStickyStore,
    state::AppState,
    telemetry::RedisUsageSink,
};

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "gateway_rust=info,tower_http=info".into()),
        )
        .json()
        .init();

    let cfg = GatewayConfig::from_env();
    let redis_cfg = deadpool_redis::Config::from_url(&cfg.redis_url);
    let redis_pool = redis_cfg
        .create_pool(Some(deadpool_redis::Runtime::Tokio1))
        .expect("failed to create redis pool from REDIS_URL");

    let store = Arc::new(RedisConfigStore::new(redis_pool.clone()));
    let cache = Arc::new(ConfigCache::new(store));
    cache.warm_up().await;
    let _pubsub_handle = Arc::clone(&cache).spawn_pubsub_listener(cfg.redis_url.clone());

    let budget = Arc::new(RedisBudgetBackend::new(redis_pool.clone()));
    let sticky = Arc::new(RedisStickyStore::new(redis_pool.clone()));
    let telemetry = Arc::new(RedisUsageSink::new(redis_pool, cfg.stream_max_len));

    let addr: SocketAddr = format!("{}:{}", cfg.host, cfg.port)
        .parse()
        .expect("invalid GATEWAY_HOST:GATEWAY_PORT");
    let app = build_router(AppState::new(cfg, cache, budget, sticky, telemetry));

    tracing::info!(%addr, "gateway-rust data plane listening");

    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("failed to bind gateway port");
    axum::serve(listener, app)
        .await
        .expect("gateway-rust server error");
}
