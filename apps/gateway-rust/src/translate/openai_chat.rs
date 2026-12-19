use serde_json::{json, Map, Value};

use crate::error::GatewayError;
use crate::translate::{
    append_system, args_value_to_string, parse_args_value, value_to_text, CanonicalMessage,
    CanonicalRequest, CanonicalResponse, CanonicalStopReason, CanonicalUsage, ContentPart,
    ImageSource, Role, ToolChoice, ToolDef,
};

pub fn parse_request(payload: &Value) -> Result<CanonicalRequest, GatewayError> {
    let obj = payload
        .as_object()
        .ok_or_else(|| GatewayError::Translation("OpenAI chat request must be an object".into()))?;
    let model = obj
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    let mut system: Option<String> = None;
    let mut messages: Vec<CanonicalMessage> = Vec::new();

    if let Some(arr) = obj.get("messages").and_then(|v| v.as_array()) {
        for msg in arr {
            let role_str = msg.get("role").and_then(|v| v.as_str()).unwrap_or("user");
            match role_str {
                "system" | "developer" => {
                    if let Some(c) = msg.get("content") {
                        append_system(&mut system, &value_to_text(c));
                    }
                }
                "tool" => {
                    let tool_call_id = msg
                        .get("tool_call_id")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string();
                    let content = msg.get("content").map(value_to_text).unwrap_or_default();
                    let is_error = msg
                        .get("is_error")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    messages.push(CanonicalMessage {
                        role: Role::Tool,
                        parts: vec![ContentPart::ToolResult {
                            tool_call_id,
                            content,
                            is_error,
                        }],
                    });
                }
                "assistant" => {
                    let mut parts = Vec::new();
                    if let Some(reasoning) = msg
                        .get("reasoning_content")
                        .or_else(|| msg.get("reasoning"))
                        .and_then(|v| v.as_str())
                    {
                        if !reasoning.is_empty() {
                            parts.push(ContentPart::Thinking {
                                text: reasoning.to_string(),
                                signature: None,
                            });
                        }
                    }
                    if let Some(content) = msg.get("content") {
                        parse_content_parts(content, &mut parts);
                    }
                    if let Some(tcs) = msg.get("tool_calls").and_then(|v| v.as_array()) {
                        for tc in tcs {
                            let id = tc
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or_default()
                                .to_string();
                            let func = tc.get("function");
                            let name = func
                                .and_then(|f| f.get("name"))
                                .and_then(|v| v.as_str())
                                .unwrap_or_default()
                                .to_string();
                            let raw_args = func
                                .and_then(|f| f.get("arguments"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("{}");
                            parts.push(ContentPart::ToolUse {
                                id,
                                name,
                                arguments: parse_args_value(raw_args),
                            });
                        }
                    }
                    messages.push(CanonicalMessage {
                        role: Role::Assistant,
                        parts,
                    });
                }
                _ => {
                    let mut parts = Vec::new();
                    if let Some(content) = msg.get("content") {
                        parse_content_parts(content, &mut parts);
                    }
                    messages.push(CanonicalMessage {
                        role: Role::User,
                        parts,
                    });
                }
            }
        }
    }

    let mut tools = Vec::new();
    if let Some(arr) = obj.get("tools").and_then(|v| v.as_array()) {
        for t in arr {
            let func = t.get("function").unwrap_or(t);
            if let Some(name) = func.get("name").and_then(|v| v.as_str()) {
                tools.push(ToolDef {
                    name: name.to_string(),
                    description: func
                        .get("description")
                        .and_then(|v| v.as_str())
                        .map(str::to_string),
                    parameters: func
                        .get("parameters")
                        .cloned()
                        .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
                });
            }
        }
    }

    let tool_choice = obj.get("tool_choice").and_then(|tc| match tc {
        Value::String(s) => match s.as_str() {
            "auto" => Some(ToolChoice::Auto),
            "none" => Some(ToolChoice::None),
            "required" => Some(ToolChoice::Required),
            _ => None,
        },
        Value::Object(m) => m
            .get("function")
            .and_then(|f| f.get("name"))
            .and_then(|n| n.as_str())
            .map(|s| ToolChoice::Tool(s.to_string())),
        _ => None,
    });

    let stop = match obj.get("stop") {
        Some(Value::String(s)) => vec![s.clone()],
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect(),
        _ => Vec::new(),
    };

    let max_tokens = obj
        .get("max_completion_tokens")
        .or_else(|| obj.get("max_tokens"))
        .and_then(|v| v.as_u64());

    let temperature = obj.get("temperature").and_then(|v| v.as_number()).cloned();
    let top_p = obj.get("top_p").and_then(|v| v.as_number()).cloned();
    let stream = obj.get("stream").and_then(|v| v.as_bool()).unwrap_or(false);

    Ok(CanonicalRequest {
        model,
        system,
        messages,
        tools,
        tool_choice,
        max_tokens,
        temperature,
        top_p,
        stop,
        stream,
        thinking_budget_tokens: None,
    })
}

fn parse_content_parts(content: &Value, out: &mut Vec<ContentPart>) {
    match content {
        Value::String(s) => {
            if !s.is_empty() {
                out.push(ContentPart::Text(s.clone()));
            }
        }
        Value::Array(items) => {
            for item in items {
                let kind = item.get("type").and_then(|v| v.as_str()).unwrap_or("text");
                match kind {
                    "text" | "input_text" | "output_text" => {
                        if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                            out.push(ContentPart::Text(t.to_string()));
                        }
                    }
                    "image_url" => {
                        if let Some(img) = item.get("image_url") {
                            let (url_str, detail) = match img {
                                Value::String(s) => (Some(s.as_str()), None),
                                Value::Object(m) => (
                                    m.get("url").and_then(|v| v.as_str()),
                                    m.get("detail").and_then(|v| v.as_str()).map(str::to_string),
                                ),
                                _ => (None, None),
                            };
                            if let Some(raw) = url_str {
                                out.push(ContentPart::Image {
                                    source: ImageSource::from_data_or_url(raw),
                                    detail,
                                });
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

pub fn render_request(req: &CanonicalRequest) -> Value {
    let mut messages = Vec::new();
    if let Some(sys) = &req.system {
        if !sys.is_empty() {
            messages.push(json!({
                "role": "system",
                "content": sys
            }));
        }
    }

    for msg in &req.messages {
        match msg.role {
            Role::System => {
                let text = collect_text(&msg.parts);
                if !text.is_empty() {
                    messages.push(json!({ "role": "system", "content": text }));
                }
            }
            Role::Tool => {
                for part in &msg.parts {
                    if let ContentPart::ToolResult {
                        tool_call_id,
                        content,
                        ..
                    } = part
                    {
                        messages.push(json!({
                            "role": "tool",
                            "tool_call_id": tool_call_id,
                            "content": content
                        }));
                    }
                }
            }
            Role::Assistant => {
                let mut text_buf = String::new();
                let mut thinking_buf = String::new();
                let mut tool_calls = Vec::new();
                for part in &msg.parts {
                    match part {
                        ContentPart::Text(t) => text_buf.push_str(t),
                        ContentPart::Thinking { text, .. } => thinking_buf.push_str(text),
                        ContentPart::ToolUse {
                            id,
                            name,
                            arguments,
                        } => {
                            tool_calls.push(json!({
                                "id": id,
                                "type": "function",
                                "function": {
                                    "name": name,
                                    "arguments": args_value_to_string(arguments)
                                }
                            }));
                        }
                        _ => {}
                    }
                }
                let mut obj = Map::new();
                obj.insert("role".to_string(), Value::String("assistant".to_string()));
                if !thinking_buf.is_empty() {
                    obj.insert("reasoning_content".to_string(), Value::String(thinking_buf));
                }
                if text_buf.is_empty() && !tool_calls.is_empty() {
                    obj.insert("content".to_string(), Value::Null);
                } else {
                    obj.insert("content".to_string(), Value::String(text_buf));
                }
                if !tool_calls.is_empty() {
                    obj.insert("tool_calls".to_string(), Value::Array(tool_calls));
                }
                messages.push(Value::Object(obj));
            }
            Role::User => {
                let mut tool_results = Vec::new();
                let mut content_parts = Vec::new();
                let mut has_image = false;
                for part in &msg.parts {
                    match part {
                        ContentPart::Text(t) => {
                            content_parts.push(json!({ "type": "text", "text": t }));
                        }
                        ContentPart::Image { source, detail } => {
                            has_image = true;
                            let mut img_obj = Map::new();
                            img_obj.insert("url".to_string(), Value::String(source.to_data_or_url()));
                            if let Some(d) = detail {
                                img_obj.insert("detail".to_string(), Value::String(d.clone()));
                            }
                            content_parts.push(json!({
                                "type": "image_url",
                                "image_url": Value::Object(img_obj)
                            }));
                        }
                        ContentPart::ToolResult {
                            tool_call_id,
                            content,
                            ..
                        } => {
                            tool_results.push(json!({
                                "role": "tool",
                                "tool_call_id": tool_call_id,
                                "content": content
                            }));
                        }
                        _ => {}
                    }
                }
                for tr in tool_results {
                    messages.push(tr);
                }
                if !content_parts.is_empty() {
                    if !has_image && content_parts.len() == 1 {
                        let text = content_parts[0]
                            .get("text")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default();
                        messages.push(json!({ "role": "user", "content": text }));
                    } else {
                        messages.push(json!({ "role": "user", "content": content_parts }));
                    }
                }
            }
        }
    }

    let mut out = Map::new();
    out.insert("model".to_string(), Value::String(req.model.clone()));
    out.insert("messages".to_string(), Value::Array(messages));
    if req.stream {
        out.insert("stream".to_string(), Value::Bool(true));
        out.insert("stream_options".to_string(), json!({ "include_usage": true }));
    }
    if let Some(max_tok) = req.max_tokens {
        out.insert("max_tokens".to_string(), json!(max_tok));
    }
    if let Some(temp) = &req.temperature {
        out.insert("temperature".to_string(), Value::Number(temp.clone()));
    }
    if let Some(tp) = &req.top_p {
        out.insert("top_p".to_string(), Value::Number(tp.clone()));
    }
    if !req.stop.is_empty() {
        out.insert("stop".to_string(), json!(req.stop));
    }
    if !req.tools.is_empty() {
        let tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                let mut f = Map::new();
                f.insert("name".to_string(), Value::String(t.name.clone()));
                if let Some(desc) = &t.description {
                    f.insert("description".to_string(), Value::String(desc.clone()));
                }
                f.insert("parameters".to_string(), t.parameters.clone());
                json!({ "type": "function", "function": Value::Object(f) })
            })
            .collect();
        out.insert("tools".to_string(), Value::Array(tools));
    }
    if let Some(tc) = &req.tool_choice {
        let val = match tc {
            ToolChoice::Auto => json!("auto"),
            ToolChoice::None => json!("none"),
            ToolChoice::Required => json!("required"),
            ToolChoice::Tool(name) => json!({ "type": "function", "function": { "name": name } }),
        };
        out.insert("tool_choice".to_string(), val);
    }
    Value::Object(out)
}

pub fn parse_response(payload: &Value) -> Result<CanonicalResponse, GatewayError> {
    let id = payload
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("chatcmpl-gw")
        .to_string();
    let model = payload
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let choice = payload
        .get("choices")
        .and_then(|v| v.as_array())
        .and_then(|a| a.first());

    let mut parts = Vec::new();
    let mut stop_reason = CanonicalStopReason::EndTurn;

    if let Some(ch) = choice {
        stop_reason = match ch.get("finish_reason").and_then(|v| v.as_str()) {
            Some("stop") | None => CanonicalStopReason::EndTurn,
            Some("length") => CanonicalStopReason::MaxTokens,
            Some("tool_calls") | Some("function_call") => CanonicalStopReason::ToolUse,
            Some("content_filter") => CanonicalStopReason::ContentFilter,
            Some(other) => CanonicalStopReason::Other(other.to_string()),
        };
        if let Some(msg) = ch.get("message") {
            if let Some(reasoning) = msg
                .get("reasoning_content")
                .or_else(|| msg.get("reasoning"))
                .and_then(|v| v.as_str())
            {
                if !reasoning.is_empty() {
                    parts.push(ContentPart::Thinking {
                        text: reasoning.to_string(),
                        signature: None,
                    });
                }
            }
            if let Some(c) = msg.get("content") {
                parse_content_parts(c, &mut parts);
            }
            if let Some(tcs) = msg.get("tool_calls").and_then(|v| v.as_array()) {
                for tc in tcs {
                    let tid = tc
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string();
                    let func = tc.get("function");
                    let name = func
                        .and_then(|f| f.get("name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string();
                    let raw_args = func
                        .and_then(|f| f.get("arguments"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("{}");
                    parts.push(ContentPart::ToolUse {
                        id: tid,
                        name,
                        arguments: parse_args_value(raw_args),
                    });
                }
            }
        }
    }

    let usage = payload
        .get("usage")
        .map(|u| CanonicalUsage {
            input_tokens: u.get("prompt_tokens").and_then(|v| v.as_i64()).unwrap_or(0),
            cached_tokens: u
                .get("prompt_tokens_details")
                .and_then(|d| d.get("cached_tokens"))
                .and_then(|v| v.as_i64())
                .unwrap_or(0),
            output_tokens: u
                .get("completion_tokens")
                .and_then(|v| v.as_i64())
                .unwrap_or(0),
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
    let mut text_buf = String::new();
    let mut thinking_buf = String::new();
    let mut tool_calls = Vec::new();

    for part in &resp.parts {
        match part {
            ContentPart::Text(t) => text_buf.push_str(t),
            ContentPart::Thinking { text, .. } => thinking_buf.push_str(text),
            ContentPart::ToolUse {
                id,
                name,
                arguments,
            } => tool_calls.push(json!({
                "id": id,
                "type": "function",
                "function": {
                    "name": name,
                    "arguments": args_value_to_string(arguments)
                }
            })),
            _ => {}
        }
    }

    let mut message = Map::new();
    message.insert("role".to_string(), Value::String("assistant".to_string()));
    if text_buf.is_empty() && !tool_calls.is_empty() {
        message.insert("content".to_string(), Value::Null);
    } else {
        message.insert("content".to_string(), Value::String(text_buf));
    }
    if !thinking_buf.is_empty() {
        message.insert("reasoning_content".to_string(), Value::String(thinking_buf));
    }
    if !tool_calls.is_empty() {
        message.insert("tool_calls".to_string(), Value::Array(tool_calls));
    }

    let finish_reason = match &resp.stop_reason {
        CanonicalStopReason::EndTurn | CanonicalStopReason::StopSequence => "stop",
        CanonicalStopReason::MaxTokens => "length",
        CanonicalStopReason::ToolUse => "tool_calls",
        CanonicalStopReason::ContentFilter => "content_filter",
        CanonicalStopReason::Other(s) => s.as_str(),
    };

    let usage = resp.usage.normalized();
    let total_tokens = usage.input_tokens.saturating_add(usage.output_tokens);
    let mut usage_obj = json!({
        "prompt_tokens": usage.input_tokens,
        "completion_tokens": usage.output_tokens,
        "total_tokens": total_tokens
    });
    if usage.cached_tokens > 0 {
        usage_obj["prompt_tokens_details"] = json!({ "cached_tokens": usage.cached_tokens });
    }

    json!({
        "id": resp.id,
        "object": "chat.completion",
        "created": chrono::Utc::now().timestamp(),
        "model": resp.model,
        "choices": [{
            "index": 0,
            "message": Value::Object(message),
            "finish_reason": finish_reason
        }],
        "usage": usage_obj
    })
}

fn collect_text(parts: &[ContentPart]) -> String {
    parts
        .iter()
        .filter_map(|p| match p {
            ContentPart::Text(t) => Some(t.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("")
}
