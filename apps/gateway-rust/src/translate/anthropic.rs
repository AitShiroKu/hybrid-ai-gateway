use serde_json::{json, Map, Value};

use crate::error::GatewayError;
use crate::translate::{
    args_value_to_string, value_to_text, CanonicalMessage, CanonicalRequest, CanonicalResponse,
    CanonicalStopReason, CanonicalUsage, ContentPart, ImageSource, Role, ToolChoice, ToolDef,
};

pub fn parse_request(payload: &Value) -> Result<CanonicalRequest, GatewayError> {
    let obj = payload.as_object().ok_or_else(|| {
        GatewayError::Translation("Anthropic messages request must be an object".into())
    })?;
    let model = obj
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    let system = obj.get("system").map(value_to_text).filter(|s| !s.is_empty());

    let mut messages = Vec::new();
    if let Some(arr) = obj.get("messages").and_then(|v| v.as_array()) {
        for msg in arr {
            let role = match msg.get("role").and_then(|v| v.as_str()) {
                Some("assistant") => Role::Assistant,
                Some("system") => Role::System,
                _ => Role::User,
            };
            let mut parts = Vec::new();
            if let Some(content) = msg.get("content") {
                parse_anthropic_content(content, &mut parts);
            }
            messages.push(CanonicalMessage { role, parts });
        }
    }

    let mut tools = Vec::new();
    if let Some(arr) = obj.get("tools").and_then(|v| v.as_array()) {
        for t in arr {
            if let Some(name) = t.get("name").and_then(|v| v.as_str()) {
                tools.push(ToolDef {
                    name: name.to_string(),
                    description: t
                        .get("description")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    parameters: t
                        .get("input_schema")
                        .cloned()
                        .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
                });
            }
        }
    }

    let tool_choice = obj.get("tool_choice").and_then(|tc| {
        let kind = tc.get("type").and_then(|v| v.as_str())?;
        match kind {
            "auto" => Some(ToolChoice::Auto),
            "any" => Some(ToolChoice::Required),
            "none" => Some(ToolChoice::None),
            "tool" => tc
                .get("name")
                .and_then(|v| v.as_str())
                .map(|s| ToolChoice::Tool(s.to_string())),
            _ => None,
        }
    });

    let stop = obj
        .get("stop_sequences")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    let thinking_budget_tokens = obj
        .get("thinking")
        .and_then(|t| t.get("budget_tokens"))
        .and_then(|v| v.as_u64());

    Ok(CanonicalRequest {
        model,
        system,
        messages,
        tools,
        tool_choice,
        max_tokens: obj.get("max_tokens").and_then(|v| v.as_u64()),
        temperature: obj.get("temperature").and_then(|v| v.as_number()).cloned(),
        top_p: obj.get("top_p").and_then(|v| v.as_number()).cloned(),
        stop,
        stream: obj.get("stream").and_then(|v| v.as_bool()).unwrap_or(false),
        thinking_budget_tokens,
    })
}

fn parse_anthropic_content(content: &Value, out: &mut Vec<ContentPart>) {
    match content {
        Value::String(s) => {
            if !s.is_empty() {
                out.push(ContentPart::Text(s.clone()));
            }
        }
        Value::Array(items) => {
            for item in items {
                let kind = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match kind {
                    "text" => {
                        if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                            out.push(ContentPart::Text(t.to_string()));
                        }
                    }
                    "thinking" => {
                        let text = item
                            .get("thinking")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string();
                        let signature = item
                            .get("signature")
                            .and_then(|v| v.as_str())
                            .map(str::to_string);
                        out.push(ContentPart::Thinking { text, signature });
                    }
                    "image" => {
                        if let Some(src) = item.get("source") {
                            let src_type = src.get("type").and_then(|v| v.as_str()).unwrap_or("");
                            if src_type == "base64" {
                                let media_type = src
                                    .get("media_type")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("image/png")
                                    .to_string();
                                let data = src
                                    .get("data")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or_default()
                                    .to_string();
                                out.push(ContentPart::Image {
                                    source: ImageSource::Base64 { media_type, data },
                                    detail: None,
                                });
                            } else if src_type == "url" {
                                if let Some(u) = src.get("url").and_then(|v| v.as_str()) {
                                    out.push(ContentPart::Image {
                                        source: ImageSource::Url(u.to_string()),
                                        detail: None,
                                    });
                                }
                            }
                        }
                    }
                    "tool_use" => {
                        let id = item
                            .get("id")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string();
                        let name = item
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string();
                        let arguments = item
                            .get("input")
                            .cloned()
                            .unwrap_or_else(|| json!({}));
                        out.push(ContentPart::ToolUse {
                            id,
                            name,
                            arguments,
                        });
                    }
                    "tool_result" => {
                        let tool_call_id = item
                            .get("tool_use_id")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string();
                        let content = item.get("content").map(value_to_text).unwrap_or_default();
                        let is_error = item
                            .get("is_error")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        out.push(ContentPart::ToolResult {
                            tool_call_id,
                            content,
                            is_error,
                        });
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

pub fn render_request(req: &CanonicalRequest) -> Value {
    let mut messages: Vec<Value> = Vec::new();
    let mut pending_tool_results: Vec<Value> = Vec::new();

    for msg in &req.messages {
        match msg.role {
            Role::System => {
                // Already hoisted to top-level `system` when present; ignore inline
            }
            Role::Tool => {
                for part in &msg.parts {
                    if let ContentPart::ToolResult {
                        tool_call_id,
                        content,
                        is_error,
                    } = part
                    {
                        let mut blk = Map::new();
                        blk.insert("type".to_string(), Value::String("tool_result".to_string()));
                        blk.insert(
                            "tool_use_id".to_string(),
                            Value::String(tool_call_id.clone()),
                        );
                        blk.insert("content".to_string(), Value::String(content.clone()));
                        if *is_error {
                            blk.insert("is_error".to_string(), Value::Bool(true));
                        }
                        pending_tool_results.push(Value::Object(blk));
                    }
                }
            }
            Role::User => {
                let mut blocks = std::mem::take(&mut pending_tool_results);
                for part in &msg.parts {
                    blocks.push(render_part_to_anthropic(part));
                }
                if !blocks.is_empty() {
                    push_or_merge_anthropic_msg(&mut messages, "user", blocks);
                }
            }
            Role::Assistant => {
                if !pending_tool_results.is_empty() {
                    let flushed = std::mem::take(&mut pending_tool_results);
                    push_or_merge_anthropic_msg(&mut messages, "user", flushed);
                }
                let blocks: Vec<Value> = msg.parts.iter().map(render_part_to_anthropic).collect();
                if !blocks.is_empty() {
                    push_or_merge_anthropic_msg(&mut messages, "assistant", blocks);
                }
            }
        }
    }

    if !pending_tool_results.is_empty() {
        push_or_merge_anthropic_msg(&mut messages, "user", pending_tool_results);
    }

    let mut out = Map::new();
    out.insert("model".to_string(), Value::String(req.model.clone()));
    // Anthropic Messages API requires max_tokens
    out.insert(
        "max_tokens".to_string(),
        json!(req.max_tokens.unwrap_or(4096)),
    );
    if let Some(sys) = &req.system {
        if !sys.is_empty() {
            out.insert("system".to_string(), Value::String(sys.clone()));
        }
    }
    out.insert("messages".to_string(), Value::Array(messages));
    if req.stream {
        out.insert("stream".to_string(), Value::Bool(true));
    }
    if let Some(temp) = &req.temperature {
        out.insert("temperature".to_string(), Value::Number(temp.clone()));
    }
    if let Some(tp) = &req.top_p {
        out.insert("top_p".to_string(), Value::Number(tp.clone()));
    }
    if !req.stop.is_empty() {
        out.insert("stop_sequences".to_string(), json!(req.stop));
    }
    if let Some(budget) = req.thinking_budget_tokens {
        out.insert(
            "thinking".to_string(),
            json!({ "type": "enabled", "budget_tokens": budget }),
        );
    }
    if !req.tools.is_empty() {
        let tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                let mut obj = Map::new();
                obj.insert("name".to_string(), Value::String(t.name.clone()));
                if let Some(desc) = &t.description {
                    obj.insert("description".to_string(), Value::String(desc.clone()));
                }
                obj.insert("input_schema".to_string(), t.parameters.clone());
                Value::Object(obj)
            })
            .collect();
        out.insert("tools".to_string(), Value::Array(tools));
    }
    if let Some(tc) = &req.tool_choice {
        let val = match tc {
            ToolChoice::Auto => json!({ "type": "auto" }),
            ToolChoice::Required => json!({ "type": "any" }),
            ToolChoice::None => json!({ "type": "none" }),
            ToolChoice::Tool(name) => json!({ "type": "tool", "name": name }),
        };
        out.insert("tool_choice".to_string(), val);
    }
    Value::Object(out)
}

fn render_part_to_anthropic(part: &ContentPart) -> Value {
    match part {
        ContentPart::Text(t) => json!({ "type": "text", "text": t }),
        ContentPart::Thinking { text, signature } => {
            let mut obj = Map::new();
            obj.insert("type".to_string(), Value::String("thinking".to_string()));
            obj.insert("thinking".to_string(), Value::String(text.clone()));
            if let Some(sig) = signature {
                obj.insert("signature".to_string(), Value::String(sig.clone()));
            }
            Value::Object(obj)
        }
        ContentPart::Image { source, .. } => match source {
            ImageSource::Base64 { media_type, data } => json!({
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": media_type,
                    "data": data
                }
            }),
            ImageSource::Url(u) => json!({
                "type": "image",
                "source": {
                    "type": "url",
                    "url": u
                }
            }),
        },
        ContentPart::ToolUse {
            id,
            name,
            arguments,
        } => {
            let input = if arguments.is_object() {
                arguments.clone()
            } else {
                json!({ "raw": args_value_to_string(arguments) })
            };
            json!({
                "type": "tool_use",
                "id": id,
                "name": name,
                "input": input
            })
        }
        ContentPart::ToolResult {
            tool_call_id,
            content,
            is_error,
        } => {
            let mut blk = Map::new();
            blk.insert("type".to_string(), Value::String("tool_result".to_string()));
            blk.insert(
                "tool_use_id".to_string(),
                Value::String(tool_call_id.clone()),
            );
            blk.insert("content".to_string(), Value::String(content.clone()));
            if *is_error {
                blk.insert("is_error".to_string(), Value::Bool(true));
            }
            Value::Object(blk)
        }
    }
}

fn push_or_merge_anthropic_msg(messages: &mut Vec<Value>, role: &str, mut blocks: Vec<Value>) {
    if let Some(last) = messages.last_mut() {
        if last.get("role").and_then(|v| v.as_str()) == Some(role) {
            if let Some(arr) = last.get_mut("content").and_then(|v| v.as_array_mut()) {
                arr.append(&mut blocks);
                return;
            }
        }
    }
    messages.push(json!({ "role": role, "content": blocks }));
}

pub fn parse_response(payload: &Value) -> Result<CanonicalResponse, GatewayError> {
    let id = payload
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("msg_gw")
        .to_string();
    let model = payload
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    let mut parts = Vec::new();
    if let Some(content) = payload.get("content") {
        parse_anthropic_content(content, &mut parts);
    }

    let stop_reason = match payload.get("stop_reason").and_then(|v| v.as_str()) {
        Some("end_turn") | None => CanonicalStopReason::EndTurn,
        Some("max_tokens") => CanonicalStopReason::MaxTokens,
        Some("tool_use") => CanonicalStopReason::ToolUse,
        Some("stop_sequence") => CanonicalStopReason::StopSequence,
        Some(other) => CanonicalStopReason::Other(other.to_string()),
    };

    // Anthropic input_tokens is uncached only; normalize to total inclusive of cached_tokens
    let usage = payload
        .get("usage")
        .map(|u| {
            let uncached = u.get("input_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
            let cache_read = u
                .get("cache_read_input_tokens")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            let cache_create = u
                .get("cache_creation_input_tokens")
                .and_then(|v| v.as_i64())
                .unwrap_or(0);
            CanonicalUsage {
                input_tokens: uncached
                    .saturating_add(cache_read)
                    .saturating_add(cache_create),
                cached_tokens: cache_read,
                output_tokens: u.get("output_tokens").and_then(|v| v.as_i64()).unwrap_or(0),
            }
        })
        .unwrap_or_default()
        .normalized();

    Ok(CanonicalResponse {
        id,
        model,
        parts,
        stop_reason,
        usage,
    })
}

pub fn render_response(resp: &CanonicalResponse) -> Value {
    let content: Vec<Value> = resp.parts.iter().map(render_part_to_anthropic).collect();
    let stop_reason = match &resp.stop_reason {
        CanonicalStopReason::EndTurn | CanonicalStopReason::ContentFilter => "end_turn",
        CanonicalStopReason::MaxTokens => "max_tokens",
        CanonicalStopReason::ToolUse => "tool_use",
        CanonicalStopReason::StopSequence => "stop_sequence",
        CanonicalStopReason::Other(s) => s.as_str(),
    };
    let usage = resp.usage.normalized();
    let uncached_input = (usage.input_tokens - usage.cached_tokens).max(0);
    let mut usage_obj = json!({
        "input_tokens": uncached_input,
        "output_tokens": usage.output_tokens
    });
    if usage.cached_tokens > 0 {
        usage_obj["cache_read_input_tokens"] = json!(usage.cached_tokens);
    }

    json!({
        "id": resp.id,
        "type": "message",
        "role": "assistant",
        "model": resp.model,
        "content": content,
        "stop_reason": stop_reason,
        "stop_sequence": Value::Null,
        "usage": usage_obj
    })
}
