pub mod budget;
pub mod config;
pub mod config_cache;
pub mod error;
pub mod guardrails;
pub mod pool;
pub mod proxy_clients;
pub mod routes;
pub mod state;
pub mod telemetry;
pub mod translate;
pub mod turn_guard;
pub mod types;

use axum::{
    routing::{get, post},
    Router,
};
use tower_http::{cors::CorsLayer, trace::TraceLayer};

use crate::state::AppState;

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(routes::health))
        .route("/v1/models", get(routes::list_models))
        .route("/v1/chat/completions", post(routes::chat_completions))
        .route("/v1/responses", post(routes::responses))
        .route("/v1/messages", post(routes::anthropic_messages))
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}
