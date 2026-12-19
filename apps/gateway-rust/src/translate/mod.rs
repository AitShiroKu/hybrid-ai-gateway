pub mod anthropic;
pub mod openai_chat;
pub mod openai_responses;
pub mod sse;

use serde_json::Value;

use crate::error::GatewayError;
use crate::types::Protocol;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Role {
    System,
    User,
    Assistant,
    Tool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageSource {
    Url(String),
    Base64 { media_type: String, data: String },
}

impl ImageSource {
    pub fn from_data_or_url(raw: &str) -> Self {
        if let Some(rest) = raw.strip_prefix("data:") {
            if let Some((meta, data)) = rest.split_once(";base64,") {
                return Self::Base64 {
                    media_type: if meta.is_empty() {
                        "image/png".to_string()
                    } else {
                        meta.to_string()
                    },
                    data: data.to_string(),
                };
            }
        }
        Self::Url(raw.to_string())
    }

    pub fn to_data_or_url(&self) -> String {
        match self {
            ImageSource::Url(u) => u.clone(),
            ImageSource::Base64 { media_type, data } => format!("data:{media_type};base64,{data}"),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ContentPart {
    Text(String),
    Thinking {
        text: String,
        signature: Option<String>,
    },
    Image {
        source: ImageSource,
        detail: Option<String>,
    },
    ToolUse {
        id: String,
        name: String,
        arguments: Value,
    },
    ToolResult {
        tool_call_id: String,
        content: String,
        is_error: bool,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct CanonicalMessage {
    pub role: Role,
    pub parts: Vec<ContentPart>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ToolDef {
    pub name: String,
    pub description: Option<String>,
    pub parameters: Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToolChoice {
    Auto,
    None,
    Required,
    Tool(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct CanonicalRequest {
    pub model: String,
    pub system: Option<String>,
    pub messages: Vec<CanonicalMessage>,
    pub tools: Vec<ToolDef>,
    pub tool_choice: Option<ToolChoice>,
    pub max_tokens: Option<u64>,
    pub temperature: Option<serde_json::Number>,
    pub top_p: Option<serde_json::Number>,
    pub stop: Vec<String>,
    pub stream: bool,
    pub thinking_budget_tokens: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CanonicalStopReason {
    EndTurn,
    MaxTokens,
    ToolUse,
    StopSequence,
    ContentFilter,
    Other(String),
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CanonicalUsage {
    /// Total prompt/input tokens INCLUDING `cached_tokens`.
    pub input_tokens: i64,
    /// Cached subset (`0 <= cached_tokens <= input_tokens`).
    pub cached_tokens: i64,
    pub output_tokens: i64,
}

impl CanonicalUsage {
    pub fn normalized(&self) -> Self {
        let input = self.input_tokens.max(0);
        let cached = self.cached_tokens.max(0).min(input);
        let output = self.output_tokens.max(0);
        Self {
            input_tokens: input,
            cached_tokens: cached,
            output_tokens: output,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct CanonicalResponse {
    pub id: String,
    pub model: String,
    pub parts: Vec<ContentPart>,
    pub stop_reason: CanonicalStopReason,
    pub usage: CanonicalUsage,
}

#[derive(Debug, Clone, PartialEq)]
pub enum CanonicalStreamEvent {
    MessageStart {
        id: String,
        model: String,
        usage: Option<CanonicalUsage>,
    },
    ThinkingDelta {
        index: usize,
        text: String,
    },
    TextDelta {
        index: usize,
        text: String,
    },
    ToolCallStart {
        index: usize,
        id: String,
        name: String,
    },
    ToolCallDelta {
        index: usize,
        arguments_delta: String,
    },
    ToolCallStop {
        index: usize,
    },
    UsageDelta {
        usage: CanonicalUsage,
    },
    MessageEnd {
        stop_reason: CanonicalStopReason,
        usage: Option<CanonicalUsage>,
    },
}

pub fn parse_request(protocol: Protocol, payload: &Value) -> Result<CanonicalRequest, GatewayError> {
    match protocol {
        Protocol::OpenaiChat => openai_chat::parse_request(payload),
        Protocol::OpenaiResponses => openai_responses::parse_request(payload),
        Protocol::AnthropicMessages => anthropic::parse_request(payload),
    }
}

pub fn render_request(protocol: Protocol, req: &CanonicalRequest) -> Value {
    match protocol {
        Protocol::OpenaiChat => openai_chat::render_request(req),
        Protocol::OpenaiResponses => openai_responses::render_request(req),
        Protocol::AnthropicMessages => anthropic::render_request(req),
    }
}

pub fn translate_request(
    from: Protocol,
    to: Protocol,
    payload: &Value,
    upstream_model: &str,
) -> Result<Value, GatewayError> {
    if from == to {
        let mut cloned = payload.clone();
        if let Some(obj) = cloned.as_object_mut() {
            obj.insert("model".to_string(), Value::String(upstream_model.to_string()));
        }
        return Ok(cloned);
    }
    let mut canonical = parse_request(from, payload)?;
    canonical.model = upstream_model.to_string();
    Ok(render_request(to, &canonical))
}

pub fn parse_response(protocol: Protocol, payload: &Value) -> Result<CanonicalResponse, GatewayError> {
    match protocol {
        Protocol::OpenaiChat => openai_chat::parse_response(payload),
        Protocol::OpenaiResponses => openai_responses::parse_response(payload),
        Protocol::AnthropicMessages => anthropic::parse_response(payload),
    }
}

pub fn render_response(protocol: Protocol, resp: &CanonicalResponse) -> Value {
    match protocol {
        Protocol::OpenaiChat => openai_chat::render_response(resp),
        Protocol::OpenaiResponses => openai_responses::render_response(resp),
        Protocol::AnthropicMessages => anthropic::render_response(resp),
    }
}

pub fn translate_response(
    from: Protocol,
    to: Protocol,
    payload: &Value,
) -> Result<Value, GatewayError> {
    if from == to {
        return Ok(payload.clone());
    }
    let canonical = parse_response(from, payload)?;
    Ok(render_response(to, &canonical))
}

pub(crate) fn value_to_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .filter_map(|item| {
                if let Some(s) = item.as_str() {
                    Some(s.to_string())
                } else {
                    item.get("text").and_then(|t| t.as_str()).map(str::to_string)
                }
            })
            .collect::<Vec<_>>()
            .join(""),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

pub(crate) fn parse_args_value(raw: &str) -> Value {
    if raw.trim().is_empty() {
        return Value::Object(serde_json::Map::new());
    }
    serde_json::from_str(raw).unwrap_or_else(|_| Value::String(raw.to_string()))
}

pub(crate) fn args_value_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => serde_json::to_string(other).unwrap_or_else(|_| "{}".to_string()),
    }
}

pub(crate) fn append_system(slot: &mut Option<String>, addition: &str) {
    if addition.is_empty() {
        return;
    }
    match slot {
        Some(existing) => {
            existing.push('\n');
            existing.push_str(addition);
        }
        None => *slot = Some(addition.to_string()),
    }
}
