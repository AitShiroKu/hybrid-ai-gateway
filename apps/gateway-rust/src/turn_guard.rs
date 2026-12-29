use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::budget::estimate_input_tokens_from_bytes;
use crate::error::GatewayError;
use crate::guardrails::redact_for_log;
use crate::routes::{read_bounded_lossy_text, MAX_UPSTREAM_ERROR_BYTES};
use crate::types::{Protocol, TurnGuardOnFailure, TurnGuardPolicy};

struct CountingWriter(usize);

impl std::io::Write for CountingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.saturating_add(buf.len());
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Computes the exact serialized JSON byte length without allocating a buffer.
pub fn serialized_json_len(value: &Value) -> Option<usize> {
    let mut writer = CountingWriter(0);
    serde_json::to_writer(&mut writer, value).ok()?;
    Some(writer.0)
}

#[derive(Debug, Clone)]
pub struct TurnGuardOutcome {
    pub payload: Value,
    pub triggered: bool,
    pub turns_before: u32,
    pub turns_after: u32,
}

#[derive(Debug, Deserialize)]
struct TurnGuardCompactResponse {
    payload: Value,
    compacted: bool,
    turns_before: u32,
    turns_after: u32,
}

pub fn resolve_effective_policy<'a>(
    vkey_override: Option<&'a TurnGuardPolicy>,
    pool_policy: Option<&'a TurnGuardPolicy>,
) -> Option<&'a TurnGuardPolicy> {
    vkey_override.or(pool_policy)
}

fn is_non_system_role(item: &Value) -> bool {
    !matches!(
        item.get("role").and_then(|v| v.as_str()),
        Some("system") | Some("developer")
    )
}

pub fn count_turns(protocol: Protocol, payload: &Value) -> u32 {
    match protocol {
        Protocol::OpenaiChat => payload
            .get("messages")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter(|m| is_non_system_role(m)).count() as u32)
            .unwrap_or(0),
        Protocol::OpenaiResponses => match payload.get("input") {
            Some(Value::Array(items)) => {
                items.iter().filter(|m| is_non_system_role(m)).count() as u32
            }
            Some(Value::String(_)) => 1,
            _ => 0,
        },
        Protocol::AnthropicMessages => payload
            .get("messages")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter(|m| is_non_system_role(m)).count() as u32)
            .unwrap_or(0),
    }
}

pub fn should_trigger(policy: &TurnGuardPolicy, turns: u32, est_tokens: u64) -> bool {
    policy.enabled && (turns > policy.max_turns || est_tokens > policy.max_input_tokens)
}

pub async fn maybe_compact(
    client: &reqwest::Client,
    control_plane_url: &str,
    internal_secret: &str,
    timeout_ms: u64,
    protocol: Protocol,
    policy: Option<&TurnGuardPolicy>,
    payload: Value,
) -> Result<TurnGuardOutcome, GatewayError> {
    let Some(policy) = policy else {
        return Ok(TurnGuardOutcome {
            payload,
            triggered: false,
            turns_before: 0,
            turns_after: 0,
        });
    };

    if !policy.enabled {
        return Ok(TurnGuardOutcome {
            payload,
            triggered: false,
            turns_before: 0,
            turns_after: 0,
        });
    }

    let turns_before = count_turns(protocol, &payload);
    let est_tokens = if turns_before > policy.max_turns {
        0
    } else {
        let serialized_len = serialized_json_len(&payload).unwrap_or(0);
        estimate_input_tokens_from_bytes(serialized_len)
    };

    if !should_trigger(policy, turns_before, est_tokens) {
        return Ok(TurnGuardOutcome {
            payload,
            triggered: false,
            turns_before,
            turns_after: turns_before,
        });
    }

    let endpoint = format!(
        "{}/internal/turn-guard/compact",
        control_plane_url.trim_end_matches('/')
    );
    let body = json!({
        "protocol": protocol.as_str(),
        "policy": policy.to_contract_json(),
        "payload": payload,
    });

    let mut req = client
        .post(&endpoint)
        .timeout(Duration::from_millis(timeout_ms))
        .header(
            "X-Turn-Guard-On-Failure",
            match policy.on_failure {
                TurnGuardOnFailure::Passthrough => "passthrough",
                TurnGuardOnFailure::Reject => "reject",
            },
        )
        .json(&body);
    if !internal_secret.is_empty() {
        req = req.header("X-Internal-Token", internal_secret);
    }

    match req.send().await {
        Ok(resp) if resp.status().is_success() => match resp.json::<TurnGuardCompactResponse>().await
        {
            Ok(parsed) => Ok(TurnGuardOutcome {
                payload: parsed.payload,
                triggered: parsed.compacted,
                turns_before: parsed.turns_before,
                turns_after: parsed.turns_after,
            }),
            Err(err) => handle_failure(
                policy.on_failure,
                payload,
                turns_before,
                format!("invalid turn-guard response JSON: {err}"),
            ),
        },
        Ok(resp) => {
            let status = resp.status();
            let text = read_bounded_lossy_text(resp, MAX_UPSTREAM_ERROR_BYTES).await;
            handle_failure(
                policy.on_failure,
                payload,
                turns_before,
                format!(
                    "turn-guard endpoint returned {status}: {}",
                    redact_for_log(&text)
                ),
            )
        }
        Err(err) => handle_failure(
            policy.on_failure,
            payload,
            turns_before,
            format!("turn-guard request failed: {}", redact_for_log(&err.to_string())),
        ),
    }
}

fn handle_failure(
    on_failure: TurnGuardOnFailure,
    original_payload: Value,
    turns_before: u32,
    reason: String,
) -> Result<TurnGuardOutcome, GatewayError> {
    match on_failure {
        TurnGuardOnFailure::Passthrough => {
            tracing::warn!(reason = %reason, "turn-guard failed; passing through original payload");
            Ok(TurnGuardOutcome {
                payload: original_payload,
                triggered: false,
                turns_before,
                turns_after: turns_before,
            })
        }
        TurnGuardOnFailure::Reject => {
            tracing::error!(reason = %reason, "turn-guard failed; rejecting request");
            Err(GatewayError::bad_gateway(
                "TURN_GUARD_FAILED",
                format!("turn-guard compaction failed: {reason}"),
            ))
        }
    }
}
