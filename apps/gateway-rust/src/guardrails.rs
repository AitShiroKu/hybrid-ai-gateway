use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::time::Duration;

use crate::types::{GuardrailAction, GuardrailConfig};

static RE_EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}\b").expect("email regex")
});

static RE_API_KEY_SK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bsk-[A-Za-z0-9_\-]{12,}\b").expect("sk regex"));

static RE_AWS_KEY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bAKIA[0-9A-Z]{16}\b").expect("aws key regex"));

static RE_THAI_ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b([0-9]-?[0-9]{4}-?[0-9]{5}-?[0-9]{2}-?[0-9])\b").expect("thai id regex")
});

static RE_CREDIT_CARD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(?:\d[ -]?){13,19}\b").expect("cc regex"));

static RE_PHONE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:\+\d{1,3}[\s\-]?)?\(?\d{2,4}\)?[\s\-]\d{3,4}[\s\-]\d{4}\b|\b0[689]\d{8}\b")
        .expect("phone regex")
});

static INJECTION_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    vec![
        Regex::new(r"(?i)ignore\s+(all\s+)?(previous|prior|above)\s+instructions").unwrap(),
        Regex::new(r"(?i)reveal\s+(your\s+)?(system\s+prompt|hidden\s+instructions)").unwrap(),
        Regex::new(r"(?i)disregard\s+all\s+safety\s+(rules|guidelines)").unwrap(),
        Regex::new(r"(?i)\bDAN\s+mode\b").unwrap(),
    ]
});

#[derive(Debug, Clone)]
pub struct GuardrailOutcome {
    pub action: GuardrailAction,
    pub reason: Option<String>,
    pub payload: Value,
}

#[derive(Debug, Deserialize)]
struct WebhookModerationResponse {
    #[serde(default)]
    action: Option<String>,
    #[serde(default)]
    blocked: Option<bool>,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Debug, Serialize)]
struct WebhookModerationRequest<'a> {
    model: &'a str,
    text: &'a str,
}

pub fn validate_thai_national_id(candidate: &str) -> bool {
    let digits: Vec<u32> = candidate.chars().filter_map(|c| c.to_digit(10)).collect();
    if digits.len() != 13 {
        return false;
    }
    let sum: u32 = digits
        .iter()
        .take(12)
        .enumerate()
        .map(|(i, d)| d * (13 - i as u32))
        .sum();
    let check = (11 - (sum % 11)) % 10;
    check == digits[12]
}

pub fn validate_luhn(candidate: &str) -> bool {
    let digits: Vec<u32> = candidate.chars().filter_map(|c| c.to_digit(10)).collect();
    if !(13..=19).contains(&digits.len()) {
        return false;
    }
    let mut sum = 0u32;
    let mut double = false;
    for d in digits.iter().rev() {
        let mut val = *d;
        if double {
            val *= 2;
            if val > 9 {
                val -= 9;
            }
        }
        sum += val;
        double = !double;
    }
    sum.is_multiple_of(10)
}

pub fn redact_sensitive_text(input: &str) -> (String, bool) {
    let mut changed = false;

    let out = RE_API_KEY_SK.replace_all(input, |_caps: &regex::Captures<'_>| {
        changed = true;
        "[REDACTED_API_KEY]"
    });
    let out = RE_AWS_KEY.replace_all(&out, |_caps: &regex::Captures<'_>| {
        changed = true;
        "[REDACTED_AWS_KEY]"
    });
    let out = RE_EMAIL.replace_all(&out, |_caps: &regex::Captures<'_>| {
        changed = true;
        "[REDACTED_EMAIL]"
    });
    let out = RE_THAI_ID.replace_all(&out, |caps: &regex::Captures<'_>| {
        let m = &caps[0];
        if validate_thai_national_id(m) {
            changed = true;
            "[REDACTED_THAI_ID]".to_string()
        } else {
            m.to_string()
        }
    });
    let out = RE_CREDIT_CARD.replace_all(&out, |caps: &regex::Captures<'_>| {
        let m = &caps[0];
        if validate_luhn(m) {
            changed = true;
            "[REDACTED_CARD]".to_string()
        } else {
            m.to_string()
        }
    });
    let out = RE_PHONE.replace_all(&out, |_caps: &regex::Captures<'_>| {
        changed = true;
        "[REDACTED_PHONE]"
    });

    (out.into_owned(), changed)
}

/// Redacts secrets from log strings unconditionally.
pub fn redact_for_log(input: &str) -> String {
    let (s, _) = redact_sensitive_text(input);
    s
}

fn compile_block_patterns(patterns: &[String]) -> Vec<Result<Regex, String>> {
    patterns
        .iter()
        .map(|p| Regex::new(p).map_err(|_| p.to_ascii_lowercase()))
        .collect()
}

fn text_matches_blocklist(text: &str, patterns: &[Result<Regex, String>]) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    for pat in patterns {
        match pat {
            Ok(re) => {
                if re.is_match(text) {
                    return Some(re.as_str().to_string());
                }
            }
            Err(needle) => {
                if !needle.is_empty() && lower.contains(needle) {
                    return Some(needle.clone());
                }
            }
        }
    }
    None
}

fn text_matches_injection(text: &str) -> bool {
    INJECTION_PATTERNS.iter().any(|re| re.is_match(text))
}

fn collect_and_transform_strings(
    value: &mut Value,
    cfg: &GuardrailConfig,
    compiled_patterns: &[Result<Regex, String>],
    collected_text: &mut String,
    redacted: &mut bool,
    blocked_reason: &mut Option<String>,
) {
    if blocked_reason.is_some() {
        return;
    }
    match value {
        Value::String(s) => {
            if !collected_text.is_empty() {
                collected_text.push('\n');
            }
            collected_text.push_str(s);

            if cfg.block_prompt_injection && text_matches_injection(s) {
                *blocked_reason = Some("prompt injection detected".to_string());
                return;
            }
            if let Some(pat) = text_matches_blocklist(s, compiled_patterns) {
                *blocked_reason = Some(format!("blocked pattern matched: {pat}"));
                return;
            }
            if cfg.redact_pii {
                let (next, changed) = redact_sensitive_text(s);
                if changed {
                    *s = next;
                    *redacted = true;
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_and_transform_strings(
                    item,
                    cfg,
                    compiled_patterns,
                    collected_text,
                    redacted,
                    blocked_reason,
                );
                if blocked_reason.is_some() {
                    return;
                }
            }
        }
        Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                // Skip scanning base64 blobs / model names / IDs
                if matches!(
                    k.as_str(),
                    "model" | "url" | "data" | "id" | "tool_call_id" | "call_id" | "tool_use_id"
                ) {
                    continue;
                }
                collect_and_transform_strings(
                    v,
                    cfg,
                    compiled_patterns,
                    collected_text,
                    redacted,
                    blocked_reason,
                );
                if blocked_reason.is_some() {
                    return;
                }
            }
        }
        _ => {}
    }
}

pub async fn evaluate_guardrails(
    cfg: &GuardrailConfig,
    model: &str,
    mut payload: Value,
    http_client: &reqwest::Client,
    webhook_timeout_ms: u64,
) -> GuardrailOutcome {
    if !cfg.enabled {
        return GuardrailOutcome {
            action: GuardrailAction::None,
            reason: None,
            payload,
        };
    }

    let compiled = compile_block_patterns(&cfg.blocked_patterns);
    let mut collected_text = String::new();
    let mut redacted = false;
    let mut blocked_reason = None;

    collect_and_transform_strings(
        &mut payload,
        cfg,
        &compiled,
        &mut collected_text,
        &mut redacted,
        &mut blocked_reason,
    );

    if let Some(reason) = blocked_reason {
        return GuardrailOutcome {
            action: GuardrailAction::Block,
            reason: Some(reason),
            payload,
        };
    }

    if let Some(webhook_url) = cfg.webhook_url.as_deref().filter(|u| !u.trim().is_empty()) {
        let req_body = WebhookModerationRequest {
            model,
            text: &collected_text,
        };
        let resp = http_client
            .post(webhook_url)
            .timeout(Duration::from_millis(webhook_timeout_ms))
            .json(&req_body)
            .send()
            .await;

        match resp {
            Ok(r) if r.status().is_success() => {
                if let Ok(parsed) = r.json::<WebhookModerationResponse>().await {
                    let is_blocked = parsed.blocked.unwrap_or(false)
                        || parsed
                            .action
                            .as_deref()
                            .map(|a| a.eq_ignore_ascii_case("block"))
                            .unwrap_or(false);
                    if is_blocked {
                        return GuardrailOutcome {
                            action: GuardrailAction::Block,
                            reason: Some(
                                parsed
                                    .reason
                                    .unwrap_or_else(|| "blocked by moderation webhook".to_string()),
                            ),
                            payload,
                        };
                    }
                }
            }
            Ok(r) => {
                tracing::warn!(
                    status = r.status().as_u16(),
                    "guardrail webhook returned non-success; allowing request"
                );
            }
            Err(err) => {
                tracing::warn!(
                    error = %redact_for_log(&err.to_string()),
                    "guardrail webhook failed; allowing request"
                );
            }
        }
    }

    // Apply max_output_tokens clamp if configured
    if let Some(max_out) = cfg.max_output_tokens {
        if let Some(obj) = payload.as_object_mut() {
            for field in ["max_tokens", "max_completion_tokens", "max_output_tokens"] {
                if let Some(cur) = obj.get(field).and_then(|v| v.as_u64()) {
                    if cur > max_out {
                        obj.insert(field.to_string(), json!(max_out));
                    }
                }
            }
        }
    }

    GuardrailOutcome {
        action: if redacted {
            GuardrailAction::Redact
        } else {
            GuardrailAction::Allow
        },
        reason: None,
        payload,
    }
}
