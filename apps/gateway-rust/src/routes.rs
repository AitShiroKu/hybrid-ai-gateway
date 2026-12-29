use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Instant;

use async_stream::stream;
use axum::{
    body::Body,
    extract::State,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use bytes::Bytes;
use futures_util::StreamExt;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::budget::{
    calculate_usage_cost_micro, estimate_hold_micro, estimate_input_tokens_from_bytes,
    resolve_and_validate_vkey, BudgetBackend, HoldGuard, HoldReceipt, HoldRequest,
};
use crate::error::GatewayError;
use crate::guardrails::{evaluate_guardrails, redact_for_log};
use crate::pool::{
    compute_session_hash, is_account_available, pricing_for_account_model, CandidateRoute,
    HalfOpenProbeGuard,
};
use crate::proxy_clients::validate_upstream_url;
use crate::state::AppState;
use crate::telemetry::{extract_usage_from_json, InFlightUsageExtractor, UsageSink};
use crate::translate::{sse::SseTranslator, translate_request, translate_response};
use crate::turn_guard;
use crate::types::{
    now_epoch_ms, GuardrailAction, ModelPricingMicro, Protocol, UsageStreamEvent,
};

pub const MAX_UPSTREAM_JSON_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_UPSTREAM_ERROR_BYTES: usize = 64 * 1024;
const MAX_INITIAL_RESPONSE_RESERVE_BYTES: usize = 64 * 1024;

enum BoundedReadError {
    TooLarge,
    Transport(reqwest::Error),
}

async fn read_bounded_bytes(
    resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, BoundedReadError> {
    if let Some(cl) = resp.content_length() {
        if cl > max_bytes as u64 {
            return Err(BoundedReadError::TooLarge);
        }
    }
    let initial_cap = resp
        .content_length()
        .map(|len| len.min(MAX_INITIAL_RESPONSE_RESERVE_BYTES as u64) as usize)
        .unwrap_or(0);
    let mut buf = Vec::with_capacity(initial_cap);
    let mut stream = resp.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(BoundedReadError::Transport)?;
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(BoundedReadError::TooLarge);
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

pub(crate) async fn read_bounded_lossy_text(resp: reqwest::Response, max_bytes: usize) -> String {
    let initial_cap = resp
        .content_length()
        .map(|len| len.min(max_bytes as u64) as usize)
        .unwrap_or(0);
    let mut buf = Vec::with_capacity(initial_cap);
    let mut stream = resp.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        match chunk_res {
            Ok(chunk) => {
                let remaining = max_bytes.saturating_sub(buf.len());
                if remaining == 0 {
                    break;
                }
                let take = chunk.len().min(remaining);
                buf.extend_from_slice(&chunk[..take]);
                if buf.len() >= max_bytes {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

pub async fn health(State(state): State<AppState>) -> Json<Value> {
    let redis_ok = state.cache.ping_store().await;
    let version = state.cache.snapshot_version().await;
    Json(json!({
        "status": "ok",
        "redis": if redis_ok { "ok" } else { "error" },
        "snapshot_version": version
    }))
}

pub async fn list_models(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let raw_key = match extract_api_key(&headers, true) {
        Some(k) => k,
        None => {
            return GatewayError::unauthorized("MISSING_API_KEY", "missing API key")
                .into_protocol_response(Protocol::OpenaiChat);
        }
    };
    let (_, vkey) = match resolve_and_validate_vkey(&state.cache, &raw_key).await {
        Ok(v) => v,
        Err(e) => return e.into_protocol_response(Protocol::OpenaiChat),
    };

    let snapshot = state.cache.get_pools_snapshot().await;
    let now_ms = now_epoch_ms();
    let pool_iter = snapshot.pools.iter().filter(|p| match &vkey.pool_override_id {
        Some(id) => &p.id == id,
        None => true,
    });

    let allow_all = vkey.allowed_models.is_empty()
        || vkey.allowed_models.iter().any(|m| m == "*");

    let mut models = BTreeSet::new();
    for pool in pool_iter {
        for acct in &pool.accounts {
            let avail = state.cache.get_account_availability_cached(&acct.id);
            if !is_account_available(acct, avail.as_ref(), &state.router.circuit_breaker, now_ms) {
                continue;
            }
            for m in &acct.supported_models {
                if m == "*" {
                    continue;
                }
                if allow_all || vkey.allowed_models.contains(m) {
                    models.insert(m.clone());
                }
            }
            for alias in acct.model_aliases.keys() {
                if allow_all || vkey.allowed_models.contains(alias) {
                    models.insert(alias.clone());
                }
            }
        }
    }

    let created = chrono::Utc::now().timestamp();
    let data: Vec<Value> = models
        .into_iter()
        .map(|id| {
            json!({
                "id": id,
                "object": "model",
                "created": created,
                "owned_by": "hybrid-ai-gateway"
            })
        })
        .collect();

    (StatusCode::OK, Json(json!({ "object": "list", "data": data }))).into_response()
}

pub async fn chat_completions(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_inference(state, Protocol::OpenaiChat, headers, body).await
}

pub async fn responses(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_inference(state, Protocol::OpenaiResponses, headers, body).await
}

pub async fn anthropic_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    handle_inference(state, Protocol::AnthropicMessages, headers, body).await
}

fn extract_api_key(headers: &HeaderMap, allow_x_api_key: bool) -> Option<String> {
    if allow_x_api_key {
        if let Some(val) = headers.get("x-api-key").and_then(|v| v.to_str().ok()) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    if let Some(auth) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        if let Some(token) = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer ")) {
            let trimmed = token.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

async fn handle_inference(
    state: AppState,
    client_protocol: Protocol,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let started = Instant::now();
    let created_at_ms = now_epoch_ms();
    let request_id = Uuid::new_v4().to_string();

    let allow_x_api_key = client_protocol == Protocol::AnthropicMessages;
    let raw_key = match extract_api_key(&headers, allow_x_api_key) {
        Some(k) => k,
        None => {
            return GatewayError::unauthorized("MISSING_API_KEY", "missing API key")
                .into_protocol_response(client_protocol);
        }
    };

    let (key_hash, vkey) = match resolve_and_validate_vkey(&state.cache, &raw_key).await {
        Ok(pair) => pair,
        Err(err) => return err.into_protocol_response(client_protocol),
    };

    let payload: Value = match serde_json::from_slice::<Value>(&body) {
        Ok(v) if v.is_object() => v,
        Ok(_) => {
            return GatewayError::bad_request("INVALID_JSON", "request body must be a JSON object")
                .into_protocol_response(client_protocol);
        }
        Err(e) => {
            return GatewayError::bad_request("INVALID_JSON", format!("invalid JSON: {e}"))
                .into_protocol_response(client_protocol);
        }
    };

    let model_requested = payload
        .get("model")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let Some(model_requested) = model_requested else {
        return GatewayError::bad_request("MISSING_MODEL", "field 'model' is required")
            .into_protocol_response(client_protocol);
    };

    let stream_requested = payload
        .get("stream")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    // Model ACL pre-check before hitting moderation / Turn-Guard
    if !vkey.allowed_models.is_empty()
        && !vkey
            .allowed_models
            .iter()
            .any(|m| m == "*" || m == &model_requested)
    {
        emit_event(
            state.telemetry.as_ref(),
            UsageStreamEvent {
                request_id,
                hold_id: String::new(),
                team_id: vkey.team_id,
                virtual_key_id: vkey.id,
                pool_id: String::new(),
                upstream_account_id: String::new(),
                client_protocol,
                upstream_protocol: client_protocol,
                model_requested: model_requested.clone(),
                model_served: String::new(),
                status_code: StatusCode::FORBIDDEN.as_u16(),
                input_tokens: 0,
                cached_tokens: 0,
                output_tokens: 0,
                estimated_hold_micro: 0,
                actual_cost_micro: 0,
                latency_ms: started.elapsed().as_millis() as u64,
                ttft_ms: None,
                turn_guard_triggered: false,
                turn_guard_turns_before: 0,
                turn_guard_turns_after: 0,
                guardrail_action: GuardrailAction::None,
                error_code: "MODEL_NOT_ALLOWED".to_string(),
                created_at_ms,
            },
        )
        .await;
        return GatewayError::forbidden(
            "MODEL_NOT_ALLOWED",
            format!("model '{model_requested}' is not allowed for this virtual key"),
        )
        .into_protocol_response(client_protocol);
    }

    // Guardrails evaluation (fast regex/injection/PII + optional async webhook)
    let gr_outcome = evaluate_guardrails(
        &vkey.guardrail_config,
        &model_requested,
        payload,
        state.clients.internal_client(),
        state.config.guardrail_webhook_timeout_ms,
    )
    .await;
    if gr_outcome.action == GuardrailAction::Block {
        let reason = gr_outcome
            .reason
            .unwrap_or_else(|| "request blocked by guardrails".to_string());
        emit_event(
            state.telemetry.as_ref(),
            UsageStreamEvent {
                request_id,
                hold_id: String::new(),
                team_id: vkey.team_id,
                virtual_key_id: vkey.id,
                pool_id: String::new(),
                upstream_account_id: String::new(),
                client_protocol,
                upstream_protocol: client_protocol,
                model_requested,
                model_served: String::new(),
                status_code: StatusCode::BAD_REQUEST.as_u16(),
                input_tokens: 0,
                cached_tokens: 0,
                output_tokens: 0,
                estimated_hold_micro: 0,
                actual_cost_micro: 0,
                latency_ms: started.elapsed().as_millis() as u64,
                ttft_ms: None,
                turn_guard_triggered: false,
                turn_guard_turns_before: 0,
                turn_guard_turns_after: 0,
                guardrail_action: GuardrailAction::Block,
                error_code: "GUARDRAIL_BLOCKED".to_string(),
                created_at_ms,
            },
        )
        .await;
        return GatewayError::bad_request("GUARDRAIL_BLOCKED", reason)
            .into_protocol_response(client_protocol);
    }
    let guardrail_action = gr_outcome.action;
    let payload = gr_outcome.payload;

    // Session affinity key derivation
    let explicit_session = headers
        .get("x-session-id")
        .or_else(|| headers.get("x-gateway-session"))
        .and_then(|v| v.to_str().ok());
    let prompt_cache_key = payload.get("prompt_cache_key").and_then(|v| v.as_str());
    let metadata_user_id = payload
        .get("metadata")
        .and_then(|m| m.get("user_id"))
        .and_then(|v| v.as_str());
    let session_hash = compute_session_hash(
        explicit_session,
        prompt_cache_key,
        metadata_user_id,
        &vkey.id,
        &model_requested,
    );

    let (pool, candidates) = match state
        .router
        .select_candidates(
            &state.cache,
            state.sticky.as_ref(),
            &vkey,
            &model_requested,
            &session_hash,
            created_at_ms,
        )
        .await
    {
        Ok(res) => res,
        Err(err) => {
            emit_event(
                state.telemetry.as_ref(),
                UsageStreamEvent {
                    request_id,
                    hold_id: String::new(),
                    team_id: vkey.team_id,
                    virtual_key_id: vkey.id,
                    pool_id: String::new(),
                    upstream_account_id: String::new(),
                    client_protocol,
                    upstream_protocol: client_protocol,
                    model_requested,
                    model_served: String::new(),
                    status_code: err.status().as_u16(),
                    input_tokens: 0,
                    cached_tokens: 0,
                    output_tokens: 0,
                    estimated_hold_micro: 0,
                    actual_cost_micro: 0,
                    latency_ms: started.elapsed().as_millis() as u64,
                    ttft_ms: None,
                    turn_guard_triggered: false,
                    turn_guard_turns_before: 0,
                    turn_guard_turns_after: 0,
                    guardrail_action,
                    error_code: err.code().to_string(),
                    created_at_ms,
                },
            )
            .await;
            return err.into_protocol_response(client_protocol);
        }
    };

    let fallback_pricing = ModelPricingMicro {
        input: state.config.default_input_rate_micro,
        cached_input: state.config.default_cached_input_rate_micro,
        output: state.config.default_output_rate_micro,
    };
    let primary_candidate = &candidates[0];
    let primary_pricing = pricing_for_account_model(
        &primary_candidate.account,
        &model_requested,
        &primary_candidate.upstream_model,
        &fallback_pricing,
    );

    // Conservative integer pre-auth budget hold
    let serialized_len = turn_guard::serialized_json_len(&payload).unwrap_or(body.len());
    let est_input_tokens = estimate_input_tokens_from_bytes(serialized_len);
    let mut est_output_tokens = payload
        .get("max_output_tokens")
        .or_else(|| payload.get("max_completion_tokens"))
        .or_else(|| payload.get("max_tokens"))
        .and_then(|v| v.as_u64())
        .unwrap_or(state.config.default_output_tokens_estimate);
    if let Some(cap) = vkey.guardrail_config.max_output_tokens {
        est_output_tokens = est_output_tokens.min(cap);
    }
    let estimated_tokens = est_input_tokens.saturating_add(est_output_tokens);
    let hold_amount_micro = estimate_hold_micro(est_input_tokens, est_output_tokens, &primary_pricing);

    let hold_id = Uuid::new_v4().to_string();
    let hold_res = state
        .budget
        .hold(HoldRequest {
            key_hash,
            hold_id: hold_id.clone(),
            team_id: vkey.team_id.clone(),
            virtual_key_id: vkey.id.clone(),
            model_requested: model_requested.clone(),
            hold_amount_micro,
            estimated_tokens,
            now_ms: created_at_ms,
            hold_ttl_seconds: state.config.hold_ttl_seconds,
            rl_ttl_seconds: state.config.rl_ttl_seconds,
        })
        .await;

    if let Err(err) = hold_res {
        emit_event(
            state.telemetry.as_ref(),
            UsageStreamEvent {
                request_id,
                hold_id: String::new(),
                team_id: vkey.team_id,
                virtual_key_id: vkey.id,
                pool_id: pool.id,
                upstream_account_id: String::new(),
                client_protocol,
                upstream_protocol: primary_candidate.account.protocol,
                model_requested,
                model_served: String::new(),
                status_code: err.status().as_u16(),
                input_tokens: 0,
                cached_tokens: 0,
                output_tokens: 0,
                estimated_hold_micro: hold_amount_micro,
                actual_cost_micro: 0,
                latency_ms: started.elapsed().as_millis() as u64,
                ttft_ms: None,
                turn_guard_triggered: false,
                turn_guard_turns_before: 0,
                turn_guard_turns_after: 0,
                guardrail_action,
                error_code: err.code().to_string(),
                created_at_ms,
            },
        )
        .await;
        return err.into_protocol_response(client_protocol);
    }

    let mut hold_guard = HoldGuard::new(
        Arc::clone(&state.budget),
        HoldReceipt {
            hold_id: hold_id.clone(),
            team_id: vkey.team_id.clone(),
            virtual_key_id: vkey.id.clone(),
            hold_amount_micro,
        },
    );

    // Opt-in Turn-Guard hook (only triggers if enabled AND turns > max_turns OR est_tokens > max_input_tokens)
    let effective_tg = turn_guard::resolve_effective_policy(
        vkey.turn_guard_override.as_ref(),
        pool.turn_guard_policy.as_ref(),
    );
    let tg_outcome = match turn_guard::maybe_compact(
        state.clients.internal_client(),
        &state.config.control_plane_url,
        &state.config.internal_service_secret,
        state.config.turn_guard_timeout_ms,
        client_protocol,
        effective_tg,
        payload,
    )
    .await
    {
        Ok(o) => o,
        Err(err) => {
            let _ = hold_guard.settle(0).await;
            emit_event(
                state.telemetry.as_ref(),
                UsageStreamEvent {
                    request_id,
                    hold_id,
                    team_id: vkey.team_id,
                    virtual_key_id: vkey.id,
                    pool_id: pool.id,
                    upstream_account_id: String::new(),
                    client_protocol,
                    upstream_protocol: client_protocol,
                    model_requested,
                    model_served: String::new(),
                    status_code: err.status().as_u16(),
                    input_tokens: 0,
                    cached_tokens: 0,
                    output_tokens: 0,
                    estimated_hold_micro: hold_amount_micro,
                    actual_cost_micro: 0,
                    latency_ms: started.elapsed().as_millis() as u64,
                    ttft_ms: None,
                    turn_guard_triggered: false,
                    turn_guard_turns_before: 0,
                    turn_guard_turns_after: 0,
                    guardrail_action,
                    error_code: err.code().to_string(),
                    created_at_ms,
                },
            )
            .await;
            return err.into_protocol_response(client_protocol);
        }
    };

    let anthropic_beta = if client_protocol == Protocol::AnthropicMessages {
        headers
            .get("anthropic-beta")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    } else {
        None
    };

    let payload = tg_outcome.payload;
    let max_attempts = state.config.max_failover_attempts.min(candidates.len());
    let mut last_error: Option<GatewayError> = None;

    for cand in candidates.iter().take(max_attempts) {
        let Some(mut probe_guard) = state
            .router
            .circuit_breaker
            .try_acquire_half_open_probe(&cand.account.id, now_epoch_ms())
        else {
            continue;
        };

        match try_dispatch_candidate(
            &state,
            client_protocol,
            &payload,
            cand,
            stream_requested,
            anthropic_beta,
            vkey.guardrail_config.max_output_tokens,
        )
        .await
        {
            DispatchResult::Success(upstream_resp) => {
                // Pin sticky session on healthy selection
                state
                    .sticky
                    .set_sticky(&session_hash, &cand.account.id, cand.sticky_ttl_seconds)
                    .await;

                let pricing = pricing_for_account_model(
                    &cand.account,
                    &model_requested,
                    &cand.upstream_model,
                    &fallback_pricing,
                );

                if stream_requested {
                    let receipt = hold_guard
                        .disarm()
                        .expect("hold receipt must exist before streaming");
                    return build_streaming_response(
                        state,
                        upstream_resp,
                        client_protocol,
                        cand.clone(),
                        receipt,
                        probe_guard,
                        pricing,
                        est_input_tokens.min(i64::MAX as u64) as i64,
                        vkey.team_id,
                        vkey.id,
                        pool.id,
                        request_id,
                        model_requested,
                        guardrail_action,
                        tg_outcome.triggered,
                        tg_outcome.turns_before,
                        tg_outcome.turns_after,
                        started,
                        created_at_ms,
                    );
                } else {
                    let resp_bytes = match read_bounded_bytes(upstream_resp, MAX_UPSTREAM_JSON_BYTES).await {
                        Ok(b) => b,
                        Err(BoundedReadError::Transport(e)) => {
                            probe_guard.disarm();
                            state
                                .router
                                .circuit_breaker
                                .record_failure(&cand.account.id, now_epoch_ms());
                            last_error = Some(GatewayError::Upstream {
                                status: StatusCode::BAD_GATEWAY,
                                code: "UPSTREAM_READ_ERROR".to_string(),
                                message: format!("failed reading upstream body: {e}"),
                            });
                            continue;
                        }
                        Err(BoundedReadError::TooLarge) => {
                            let latency_ms = started.elapsed().as_millis() as u64;
                            probe_guard.disarm();
                            state
                                .router
                                .circuit_breaker
                                .record_failure(&cand.account.id, now_epoch_ms());
                            let _ = hold_guard.settle(0).await;
                            emit_event(
                                state.telemetry.as_ref(),
                                UsageStreamEvent {
                                    request_id,
                                    hold_id,
                                    team_id: vkey.team_id,
                                    virtual_key_id: vkey.id,
                                    pool_id: pool.id,
                                    upstream_account_id: cand.account.id.clone(),
                                    client_protocol,
                                    upstream_protocol: cand.account.protocol,
                                    model_requested,
                                    model_served: String::new(),
                                    status_code: StatusCode::BAD_GATEWAY.as_u16(),
                                    input_tokens: 0,
                                    cached_tokens: 0,
                                    output_tokens: 0,
                                    estimated_hold_micro: hold_amount_micro,
                                    actual_cost_micro: 0,
                                    latency_ms,
                                    ttft_ms: None,
                                    turn_guard_triggered: tg_outcome.triggered,
                                    turn_guard_turns_before: tg_outcome.turns_before,
                                    turn_guard_turns_after: tg_outcome.turns_after,
                                    guardrail_action,
                                    error_code: "UPSTREAM_RESPONSE_TOO_LARGE".to_string(),
                                    created_at_ms,
                                },
                            )
                            .await;
                            return GatewayError::bad_gateway(
                                "UPSTREAM_RESPONSE_TOO_LARGE",
                                format!(
                                    "upstream response exceeded maximum allowed size of {MAX_UPSTREAM_JSON_BYTES} bytes"
                                ),
                            )
                            .into_protocol_response(client_protocol);
                        }
                    };
                    let latency_ms = started.elapsed().as_millis() as u64;

                    let upstream_json: Value = match serde_json::from_slice(&resp_bytes) {
                        Ok(v) => v,
                        Err(e) => {
                            probe_guard.disarm();
                            state
                                .router
                                .circuit_breaker
                                .record_failure(&cand.account.id, now_epoch_ms());
                            let _ = hold_guard.settle(0).await;
                            emit_event(
                                state.telemetry.as_ref(),
                                UsageStreamEvent {
                                    request_id,
                                    hold_id,
                                    team_id: vkey.team_id,
                                    virtual_key_id: vkey.id,
                                    pool_id: pool.id,
                                    upstream_account_id: cand.account.id.clone(),
                                    client_protocol,
                                    upstream_protocol: cand.account.protocol,
                                    model_requested,
                                    model_served: String::new(),
                                    status_code: StatusCode::BAD_GATEWAY.as_u16(),
                                    input_tokens: 0,
                                    cached_tokens: 0,
                                    output_tokens: 0,
                                    estimated_hold_micro: hold_amount_micro,
                                    actual_cost_micro: 0,
                                    latency_ms,
                                    ttft_ms: None,
                                    turn_guard_triggered: tg_outcome.triggered,
                                    turn_guard_turns_before: tg_outcome.turns_before,
                                    turn_guard_turns_after: tg_outcome.turns_after,
                                    guardrail_action,
                                    error_code: "INVALID_UPSTREAM_JSON".to_string(),
                                    created_at_ms,
                                },
                            )
                            .await;
                            return GatewayError::bad_gateway(
                                "INVALID_UPSTREAM_JSON",
                                format!("upstream returned non-JSON response: {e}"),
                            )
                            .into_protocol_response(client_protocol);
                        }
                    };

                    probe_guard.disarm();
                    state
                        .router
                        .circuit_breaker
                        .record_success(&cand.account.id, latency_ms);

                    let extracted = extract_usage_from_json(cand.account.protocol, &upstream_json);
                    let actual_cost_micro = calculate_usage_cost_micro(
                        extracted.input_tokens,
                        extracted.cached_tokens,
                        extracted.output_tokens,
                        &pricing,
                    );

                    if let Err(err) = hold_guard.settle(actual_cost_micro).await {
                        tracing::error!(
                            hold_id = %hold_id,
                            error = %err,
                            "budget settlement failed on non-streaming completion"
                        );
                    }

                    let client_json = match translate_response(
                        cand.account.protocol,
                        client_protocol,
                        &upstream_json,
                    ) {
                        Ok(v) => v,
                        Err(err) => {
                            emit_event(
                                state.telemetry.as_ref(),
                                UsageStreamEvent {
                                    request_id,
                                    hold_id,
                                    team_id: vkey.team_id,
                                    virtual_key_id: vkey.id,
                                    pool_id: pool.id,
                                    upstream_account_id: cand.account.id.clone(),
                                    client_protocol,
                                    upstream_protocol: cand.account.protocol,
                                    model_requested,
                                    model_served: extracted
                                        .model_served
                                        .unwrap_or_else(|| cand.upstream_model.clone()),
                                    status_code: err.status().as_u16(),
                                    input_tokens: extracted.input_tokens,
                                    cached_tokens: extracted.cached_tokens,
                                    output_tokens: extracted.output_tokens,
                                    estimated_hold_micro: hold_amount_micro,
                                    actual_cost_micro,
                                    latency_ms,
                                    ttft_ms: None,
                                    turn_guard_triggered: tg_outcome.triggered,
                                    turn_guard_turns_before: tg_outcome.turns_before,
                                    turn_guard_turns_after: tg_outcome.turns_after,
                                    guardrail_action,
                                    error_code: err.code().to_string(),
                                    created_at_ms,
                                },
                            )
                            .await;
                            return err.into_protocol_response(client_protocol);
                        }
                    };

                    emit_event(
                        state.telemetry.as_ref(),
                        UsageStreamEvent {
                            request_id,
                            hold_id,
                            team_id: vkey.team_id,
                            virtual_key_id: vkey.id,
                            pool_id: pool.id,
                            upstream_account_id: cand.account.id.clone(),
                            client_protocol,
                            upstream_protocol: cand.account.protocol,
                            model_requested,
                            model_served: extracted
                                .model_served
                                .unwrap_or_else(|| cand.upstream_model.clone()),
                            status_code: StatusCode::OK.as_u16(),
                            input_tokens: extracted.input_tokens,
                            cached_tokens: extracted.cached_tokens,
                            output_tokens: extracted.output_tokens,
                            estimated_hold_micro: hold_amount_micro,
                            actual_cost_micro,
                            latency_ms,
                            ttft_ms: None,
                            turn_guard_triggered: tg_outcome.triggered,
                            turn_guard_turns_before: tg_outcome.turns_before,
                            turn_guard_turns_after: tg_outcome.turns_after,
                            guardrail_action,
                            error_code: String::new(),
                            created_at_ms,
                        },
                    )
                    .await;

                    return (StatusCode::OK, Json(client_json)).into_response();
                }
            }
            DispatchResult::RetryableError(err) => {
                tracing::warn!(
                    account_id = %cand.account.id,
                    status = err.status().as_u16(),
                    error = %redact_for_log(&err.to_string()),
                    "upstream failed with retryable error; failing over"
                );
                probe_guard.disarm();
                state
                    .router
                    .circuit_breaker
                    .record_failure(&cand.account.id, now_epoch_ms());
                last_error = Some(err);
            }
            DispatchResult::FatalError { status, error } => {
                let _ = hold_guard.settle(0).await;
                emit_event(
                    state.telemetry.as_ref(),
                    UsageStreamEvent {
                        request_id,
                        hold_id,
                        team_id: vkey.team_id,
                        virtual_key_id: vkey.id,
                        pool_id: pool.id,
                        upstream_account_id: cand.account.id.clone(),
                        client_protocol,
                        upstream_protocol: cand.account.protocol,
                        model_requested,
                        model_served: String::new(),
                        status_code: status.as_u16(),
                        input_tokens: 0,
                        cached_tokens: 0,
                        output_tokens: 0,
                        estimated_hold_micro: hold_amount_micro,
                        actual_cost_micro: 0,
                        latency_ms: started.elapsed().as_millis() as u64,
                        ttft_ms: None,
                        turn_guard_triggered: tg_outcome.triggered,
                        turn_guard_turns_before: tg_outcome.turns_before,
                        turn_guard_turns_after: tg_outcome.turns_after,
                        guardrail_action,
                        error_code: error.code().to_string(),
                        created_at_ms,
                    },
                )
                .await;
                return error.into_protocol_response(client_protocol);
            }
        }
    }

    let final_err = last_error.unwrap_or_else(|| {
        GatewayError::service_unavailable("ALL_UPSTREAMS_FAILED", "all upstream accounts failed")
    });
    let _ = hold_guard.settle(0).await;
    emit_event(
        state.telemetry.as_ref(),
        UsageStreamEvent {
            request_id,
            hold_id,
            team_id: vkey.team_id,
            virtual_key_id: vkey.id,
            pool_id: pool.id,
            upstream_account_id: String::new(),
            client_protocol,
            upstream_protocol: primary_candidate.account.protocol,
            model_requested,
            model_served: String::new(),
            status_code: final_err.status().as_u16(),
            input_tokens: 0,
            cached_tokens: 0,
            output_tokens: 0,
            estimated_hold_micro: hold_amount_micro,
            actual_cost_micro: 0,
            latency_ms: started.elapsed().as_millis() as u64,
            ttft_ms: None,
            turn_guard_triggered: tg_outcome.triggered,
            turn_guard_turns_before: tg_outcome.turns_before,
            turn_guard_turns_after: tg_outcome.turns_after,
            guardrail_action,
            error_code: final_err.code().to_string(),
            created_at_ms,
        },
    )
    .await;
    final_err.into_protocol_response(client_protocol)
}

enum DispatchResult {
    Success(reqwest::Response),
    RetryableError(GatewayError),
    FatalError {
        status: StatusCode,
        error: GatewayError,
    },
}

async fn try_dispatch_candidate(
    state: &AppState,
    client_protocol: Protocol,
    payload: &Value,
    cand: &CandidateRoute,
    stream_requested: bool,
    anthropic_beta: Option<&str>,
    max_output_tokens_cap: Option<u64>,
) -> DispatchResult {
    let base_url = match validate_upstream_url(
        &cand.account.base_url,
        state.config.allow_insecure_upstream_http,
    ) {
        Ok(u) => u,
        Err(err) => return DispatchResult::RetryableError(err),
    };

    let client = match state.clients.client_for_account(&cand.account) {
        Ok(c) => c,
        Err(err) => return DispatchResult::RetryableError(err),
    };

    let mut upstream_body = match translate_request(
        client_protocol,
        cand.account.protocol,
        payload,
        &cand.upstream_model,
    ) {
        Ok(b) => b,
        Err(err) => {
            return DispatchResult::FatalError {
                status: StatusCode::BAD_REQUEST,
                error: err,
            };
        }
    };

    if let Some(cap) = max_output_tokens_cap {
        if let Some(obj) = upstream_body.as_object_mut() {
            for field in ["max_tokens", "max_completion_tokens", "max_output_tokens"] {
                if let Some(cur) = obj.get(field).and_then(|v| v.as_u64()) {
                    if cur > cap {
                        obj.insert(field.to_string(), json!(cap));
                    }
                }
            }
        }
    }

    if stream_requested && cand.account.protocol == Protocol::OpenaiChat {
        if let Some(obj) = upstream_body.as_object_mut() {
            match obj.get_mut("stream_options") {
                Some(Value::Object(opts)) => {
                    opts.insert("include_usage".to_string(), json!(true));
                }
                _ => {
                    obj.insert(
                        "stream_options".to_string(),
                        json!({ "include_usage": true }),
                    );
                }
            }
        }
    }

    let base_trimmed = base_url.as_str().trim_end_matches('/');
    let raw_path = cand.account.protocol.upstream_path();
    let path = if base_trimmed.ends_with("/v1") && raw_path.starts_with("/v1/") {
        &raw_path[3..]
    } else {
        raw_path
    };
    let endpoint = format!("{base_trimmed}{path}");

    let mut req = client.post(&endpoint).json(&upstream_body);
    match cand.account.protocol {
        Protocol::AnthropicMessages => {
            req = req
                .header("x-api-key", &cand.account.api_key)
                .header("anthropic-version", "2023-06-01");
            if let Some(beta) = anthropic_beta {
                req = req.header("anthropic-beta", beta);
            }
        }
        Protocol::OpenaiChat | Protocol::OpenaiResponses => {
            req = req.bearer_auth(&cand.account.api_key);
        }
    }

    match req.send().await {
        Ok(resp) => {
            let status = resp.status();
            if status.is_success() {
                DispatchResult::Success(resp)
            } else if matches!(
                status,
                StatusCode::TOO_MANY_REQUESTS
                    | StatusCode::UNAUTHORIZED
                    | StatusCode::PAYMENT_REQUIRED
                    | StatusCode::FORBIDDEN
            ) || status.is_server_error()
            {
                let text = read_bounded_lossy_text(resp, MAX_UPSTREAM_ERROR_BYTES).await;
                let code = match status {
                    StatusCode::TOO_MANY_REQUESTS => "UPSTREAM_RATE_LIMITED",
                    StatusCode::UNAUTHORIZED => "UPSTREAM_UNAUTHORIZED",
                    StatusCode::PAYMENT_REQUIRED => "UPSTREAM_PAYMENT_REQUIRED",
                    StatusCode::FORBIDDEN => "UPSTREAM_FORBIDDEN",
                    _ => "UPSTREAM_SERVER_ERROR",
                };
                DispatchResult::RetryableError(GatewayError::Upstream {
                    status,
                    code: code.to_string(),
                    message: redact_for_log(&text),
                })
            } else {
                let text = read_bounded_lossy_text(resp, MAX_UPSTREAM_ERROR_BYTES).await;
                DispatchResult::FatalError {
                    status,
                    error: GatewayError::Upstream {
                        status,
                        code: "UPSTREAM_CLIENT_ERROR".to_string(),
                        message: redact_for_log(&text),
                    },
                }
            }
        }
        Err(err) => DispatchResult::RetryableError(GatewayError::Upstream {
            status: StatusCode::BAD_GATEWAY,
            code: "UPSTREAM_TRANSPORT_ERROR".to_string(),
            message: redact_for_log(&err.to_string()),
        }),
    }
}

struct StreamSettlementMeta {
    request_id: String,
    budget: Arc<dyn BudgetBackend>,
    telemetry: Arc<dyn UsageSink>,
    receipt: HoldReceipt,
    pricing: ModelPricingMicro,
    estimated_input_tokens: i64,
    team_id: String,
    virtual_key_id: String,
    pool_id: String,
    upstream_account_id: String,
    client_protocol: Protocol,
    upstream_protocol: Protocol,
    model_requested: String,
    fallback_model_served: String,
    guardrail_action: GuardrailAction,
    turn_guard_triggered: bool,
    turn_guard_turns_before: u32,
    turn_guard_turns_after: u32,
    started: Instant,
    created_at_ms: i64,
}

/// Ensures budget holds are settled, half-open probes released, and telemetry emitted
/// even if the client disconnects mid-stream and drops the Axum response body before EOF.
struct StreamFinalizeGuard {
    meta: Option<StreamSettlementMeta>,
    probe_guard: Option<HalfOpenProbeGuard>,
    last_input_tokens: i64,
    last_cached_tokens: i64,
    last_output_tokens: i64,
    emitted_output_bytes: usize,
    last_model_served: Option<String>,
    last_ttft_ms: Option<u64>,
    last_error_code: String,
}

impl StreamFinalizeGuard {
    fn new(meta: StreamSettlementMeta, probe_guard: HalfOpenProbeGuard) -> Self {
        Self {
            meta: Some(meta),
            probe_guard: Some(probe_guard),
            last_input_tokens: 0,
            last_cached_tokens: 0,
            last_output_tokens: 0,
            emitted_output_bytes: 0,
            last_model_served: None,
            last_ttft_ms: None,
            last_error_code: String::new(),
        }
    }

    fn disarm_probe(&mut self) {
        if let Some(ref mut pg) = self.probe_guard {
            pg.disarm();
        }
    }

    async fn finalize_now(mut self, status_code: u16) {
        if let Some(meta) = self.meta.take() {
            settle_and_emit(
                meta,
                status_code,
                self.last_input_tokens,
                self.last_cached_tokens,
                self.last_output_tokens,
                self.last_model_served.take(),
                self.last_ttft_ms,
                self.last_error_code.clone(),
            )
            .await;
        }
    }
}

impl Drop for StreamFinalizeGuard {
    fn drop(&mut self) {
        // Release any still-armed half-open probe synchronously on drop.
        self.probe_guard.take();
        if let Some(meta) = self.meta.take() {
            let input = self.last_input_tokens.max(meta.estimated_input_tokens);
            let est_output = if self.emitted_output_bytes > 0 {
                estimate_input_tokens_from_bytes(self.emitted_output_bytes) as i64
            } else {
                0
            };
            let output = self.last_output_tokens.max(est_output);
            let cached = self.last_cached_tokens;
            let model_served = self.last_model_served.take();
            let ttft_ms = self.last_ttft_ms;
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    settle_and_emit(
                        meta,
                        200,
                        input,
                        cached,
                        output,
                        model_served,
                        ttft_ms,
                        "CLIENT_DISCONNECTED".to_string(),
                    )
                    .await;
                });
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn settle_and_emit(
    meta: StreamSettlementMeta,
    status_code: u16,
    input_tokens: i64,
    cached_tokens: i64,
    output_tokens: i64,
    model_served: Option<String>,
    ttft_ms: Option<u64>,
    error_code: String,
) {
    let actual_cost_micro =
        calculate_usage_cost_micro(input_tokens, cached_tokens, output_tokens, &meta.pricing);
    if let Err(err) = meta
        .budget
        .settle(
            &meta.receipt.hold_id,
            &meta.receipt.team_id,
            &meta.receipt.virtual_key_id,
            actual_cost_micro,
        )
        .await
    {
        tracing::error!(
            hold_id = %meta.receipt.hold_id,
            error = %err,
            "failed settling streaming hold"
        );
    }

    let latency_ms = meta.started.elapsed().as_millis() as u64;
    emit_event(
        meta.telemetry.as_ref(),
        UsageStreamEvent {
            request_id: meta.request_id,
            hold_id: meta.receipt.hold_id,
            team_id: meta.team_id,
            virtual_key_id: meta.virtual_key_id,
            pool_id: meta.pool_id,
            upstream_account_id: meta.upstream_account_id,
            client_protocol: meta.client_protocol,
            upstream_protocol: meta.upstream_protocol,
            model_requested: meta.model_requested,
            model_served: model_served.unwrap_or(meta.fallback_model_served),
            status_code,
            input_tokens,
            cached_tokens,
            output_tokens,
            estimated_hold_micro: meta.receipt.hold_amount_micro,
            actual_cost_micro,
            latency_ms,
            ttft_ms,
            turn_guard_triggered: meta.turn_guard_triggered,
            turn_guard_turns_before: meta.turn_guard_turns_before,
            turn_guard_turns_after: meta.turn_guard_turns_after,
            guardrail_action: meta.guardrail_action,
            error_code,
            created_at_ms: meta.created_at_ms,
        },
    )
    .await;
}

#[allow(clippy::too_many_arguments)]
fn build_streaming_response(
    state: AppState,
    upstream_resp: reqwest::Response,
    client_protocol: Protocol,
    cand: CandidateRoute,
    receipt: HoldReceipt,
    probe_guard: HalfOpenProbeGuard,
    pricing: ModelPricingMicro,
    estimated_input_tokens: i64,
    team_id: String,
    virtual_key_id: String,
    pool_id: String,
    request_id: String,
    model_requested: String,
    guardrail_action: GuardrailAction,
    turn_guard_triggered: bool,
    turn_guard_turns_before: u32,
    turn_guard_turns_after: u32,
    started: Instant,
    created_at_ms: i64,
) -> Response {
    let upstream_protocol = cand.account.protocol;
    let account_id = cand.account.id.clone();
    let fallback_model_served = cand.upstream_model.clone();

    let guard = StreamFinalizeGuard::new(
        StreamSettlementMeta {
            request_id,
            budget: Arc::clone(&state.budget),
            telemetry: Arc::clone(&state.telemetry),
            receipt,
            pricing,
            estimated_input_tokens,
            team_id,
            virtual_key_id,
            pool_id,
            upstream_account_id: account_id.clone(),
            client_protocol,
            upstream_protocol,
            model_requested,
            fallback_model_served,
            guardrail_action,
            turn_guard_triggered,
            turn_guard_turns_before,
            turn_guard_turns_after,
            started,
            created_at_ms,
        },
        probe_guard,
    );

    let router = Arc::clone(&state.router);
    let mut byte_stream = upstream_resp.bytes_stream();

    let body_stream = stream! {
        let mut guard = guard;
        let mut extractor = InFlightUsageExtractor::new(upstream_protocol);
        let mut translator = SseTranslator::new(upstream_protocol, client_protocol);
        let mut stream_err = false;

        while let Some(chunk_res) = byte_stream.next().await {
            match chunk_res {
                Ok(chunk) => {
                    extractor.feed_chunk(&chunk);
                    if guard.last_ttft_ms.is_none() && extractor.saw_first_content {
                        guard.last_ttft_ms = Some(started.elapsed().as_millis() as u64);
                    }
                    let snapshot = extractor.current_usage();
                    guard.last_input_tokens = snapshot.input_tokens;
                    guard.last_cached_tokens = snapshot.cached_tokens;
                    guard.last_output_tokens = snapshot.output_tokens;
                    if snapshot.model_served.is_some() {
                        guard.last_model_served = snapshot.model_served;
                    }

                    let out = translator.feed_chunk(&chunk);
                    if !out.is_empty() {
                        guard.emitted_output_bytes = guard.emitted_output_bytes.saturating_add(out.len());
                        yield Ok::<Bytes, std::io::Error>(Bytes::from(out));
                    }
                }
                Err(err) => {
                    stream_err = true;
                    guard.last_error_code = "UPSTREAM_STREAM_ERROR".to_string();
                    tracing::warn!(
                        account_id = %account_id,
                        error = %redact_for_log(&err.to_string()),
                        "upstream SSE stream terminated with error"
                    );
                    break;
                }
            }
        }

        let tail = translator.finish();
        if !tail.is_empty() {
            guard.emitted_output_bytes = guard.emitted_output_bytes.saturating_add(tail.len());
            yield Ok::<Bytes, std::io::Error>(Bytes::from(tail));
        }

        let final_usage = extractor.finish();
        guard.last_input_tokens = final_usage.input_tokens;
        guard.last_cached_tokens = final_usage.cached_tokens;
        guard.last_output_tokens = final_usage.output_tokens;
        if final_usage.model_served.is_some() {
            guard.last_model_served = final_usage.model_served;
        }

        let latency_ms = started.elapsed().as_millis() as u64;
        guard.disarm_probe();
        if stream_err {
            router.circuit_breaker.record_failure(&account_id, now_epoch_ms());
            guard.finalize_now(StatusCode::BAD_GATEWAY.as_u16()).await;
        } else {
            router.circuit_breaker.record_success(&account_id, latency_ms);
            guard.finalize_now(StatusCode::OK.as_u16()).await;
        }
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache")
        .header("x-accel-buffering", "no")
        .body(Body::from_stream(body_stream))
        .expect("valid SSE response")
}

async fn emit_event(sink: &dyn UsageSink, event: UsageStreamEvent) {
    sink.emit(event).await;
}
