use serde_json::{json, Map, Value};

use crate::error::GatewayError;
use crate::translate::{
    append_system, args_value_to_string, parse_args_value, value_to_text, CanonicalMessage,
    CanonicalRequest, CanonicalResponse, CanonicalStopReason, CanonicalUsage, ContentPart,
    ImageSource, Role, ToolChoice, ToolDef,
};

pub fn parse_request(payload: &Value) -> Result<CanonicalRequest, GatewayError> {
    let obj = payload.as_object().ok_or_else(|| {
        GatewayError::Translation("OpenAI responses request must be an object".into())
    })?;
    let model = obj
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    let mut system: Option<String> = obj
        .get("instructions")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut messages: Vec<CanonicalMessage> = Vec::new();

    match obj.get("input") {
        Some(Value::String(s)) => {
            messages.push(CanonicalMessage {
                role: Role::User,
                parts: vec![ContentPart::Text(s.clone())],
            });
        }
        Some(Value::Array(items)) => {
            for item in items {
                let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match item_type {
                    "function_call" => {
                        let id = item
                            .get("call_id")
                            .or_else(|| item.get("id"))
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string();
                        let name = item
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string();
                        let raw_args = item
                            .get("arguments")
                            .and_then(|v| v.as_str())
                            .unwrap_or("{}");
                        messages.push(CanonicalMessage {
                            role: Role::Assistant,
                            parts: vec![ContentPart::ToolUse {
                                id,
                                name,
                                arguments: parse_args_value(raw_args),
                            }],
                        });
                    }
                    "function_call_output" => {
                        let call_id = item
                            .get("call_id")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string();
                        let output = item.get("output").map(value_to_text).unwrap_or_default();
                        messages.push(CanonicalMessage {
                            role: Role::Tool,
                            parts: vec![ContentPart::ToolResult {
                                tool_call_id: call_id,
                                content: output,
                                is_error: false,
                            }],
                        });
                    }
                    "reasoning" => {
                        let summary_text = item
                            .get("summary")
                            .map(value_to_text)
                            .unwrap_or_default();
                        if !summary_text.is_empty() {
                            messages.push(CanonicalMessage {
                                role: Role::Assistant,
                                parts: vec![ContentPart::Thinking {
                                    text: summary_text,
                                    signature: None,
                                }],
                            });
                        }
                    }
                    _ => {
                        let role_str = item.get("role").and_then(|v| v.as_str()).unwrap_or("user");
                        match role_str {
                            "system" | "developer" => {
                                if let Some(c) = item.get("content") {
                                    append_system(&mut system, &value_to_text(c));
                                }
                            }
                            "assistant" => {
                                let mut parts = Vec::new();
                                if let Some(c) = item.get("content") {
                                    parse_response_content(c, &mut parts);
                                }
                                messages.push(CanonicalMessage {
                                    role: Role::Assistant,
                                    parts,
                                });
                            }
                            _ => {
                                let mut parts = Vec::new();
                                if let Some(c) = item.get("content") {
                                    parse_response_content(c, &mut parts);
                                }
                                messages.push(CanonicalMessage {
                                    role: Role::User,
                                    parts,
                                });
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }

    let mut tools = Vec::new();
    if let Some(arr) = obj.get("tools").and_then(|v| v.as_array()) {
        for t in arr {
            if let Some(name) = t
                .get("name")
                .or_else(|| t.get("function").and_then(|f| f.get("name")))
                .and_then(|v| v.as_str())
            {
                let description = t
                    .get("description")
                    .or_else(|| t.get("function").and_then(|f| f.get("description")))
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                let parameters = t
                    .get("parameters")
                    .or_else(|| t.get("function").and_then(|f| f.get("parameters")))
                    .cloned()
                    .unwrap_or_else(|| json!({"type": "object", "properties": {}}));
                tools.push(ToolDef {
                    name: name.to_string(),
                    description,
                    parameters,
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
            .get("name")
            .and_then(|v| v.as_str())
            .map(|s| ToolChoice::Tool(s.to_string())),
        _ => None,
    });

    Ok(CanonicalRequest {
        model,
        system,
        messages,
        tools,
        tool_choice,
        max_tokens: obj.get("max_output_tokens").and_then(|v| v.as_u64()),
        temperature: obj.get("temperature").and_then(|v| v.as_number()).cloned(),
        top_p: obj.get("top_p").and_then(|v| v.as_number()).cloned(),
        stop: Vec::new(),
        stream: obj.get("stream").and_then(|v| v.as_bool()).unwrap_or(false),
        thinking_budget_tokens: None,
    })
}

fn parse_response_content(content: &Value, out: &mut Vec<ContentPart>) {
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
                    "input_text" | "output_text" | "text" => {
                        if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                            out.push(ContentPart::Text(t.to_string()));
                        }
                    }
                    "input_image" | "image_url" => {
                        let raw = item
                            .get("image_url")
                            .and_then(|v| {
                                v.as_str()
                                    .or_else(|| v.get("url").and_then(|u| u.as_str()))
                            });
                        let detail = item
                            .get("detail")
                            .and_then(|v| v.as_str())
                            .map(str::to_string);
                        if let Some(url) = raw {
                            out.push(ContentPart::Image {
                                source: ImageSource::from_data_or_url(url),
                                detail,
                            });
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
    let mut input = Vec::new();
    for msg in &req.messages {
        match msg.role {
            Role::System => {
                let text = msg
                    .parts
                    .iter()
                    .filter_map(|p| match p {
                        ContentPart::Text(t) => Some(t.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("");
                if !text.is_empty() {
                    input.push(json!({
                        "type": "message",
                        "role": "system",
                        "content": [{ "type": "input_text", "text": text }]
                    }));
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
                        input.push(json!({
                            "type": "function_call_output",
                            "call_id": tool_call_id,
                            "output": content
                        }));
                    }
                }
            }
            Role::Assistant => {
                let mut text_parts = Vec::new();
                for part in &msg.parts {
                    match part {
                        ContentPart::Thinking { text, .. } => {
                            input.push(json!({
                                "type": "reasoning",
                                "summary": [{ "type": "summary_text", "text": text }]
                            }));
                        }
                        ContentPart::Text(t) => {
                            text_parts.push(json!({ "type": "output_text", "text": t }));
                        }
                        ContentPart::ToolUse {
                            id,
                            name,
                            arguments,
                        } => {
                            if !text_parts.is_empty() {
                                input.push(json!({
                                    "type": "message",
                                    "role": "assistant",
                                    "content": std::mem::take(&mut text_parts)
                                }));
                            }
                            input.push(json!({
                                "type": "function_call",
                                "call_id": id,
                                "name": name,
                                "arguments": args_value_to_string(arguments)
                            }));
                        }
                        _ => {}
                    }
                }
                if !text_parts.is_empty() {
                    input.push(json!({
                        "type": "message",
                        "role": "assistant",
                        "content": text_parts
                    }));
                }
            }
            Role::User => {
                let mut content_parts = Vec::new();
                for part in &msg.parts {
                    match part {
                        ContentPart::Text(t) => {
                            content_parts.push(json!({ "type": "input_text", "text": t }));
                        }
                        ContentPart::Image { source, detail } => {
                            let mut obj = Map::new();
                            obj.insert("type".to_string(), Value::String("input_image".to_string()));
                            obj.insert(
                                "image_url".to_string(),
                                Value::String(source.to_data_or_url()),
                            );
                            if let Some(d) = detail {
                                obj.insert("detail".to_string(), Value::String(d.clone()));
                            }
                            content_parts.push(Value::Object(obj));
                        }
                        ContentPart::ToolResult {
                            tool_call_id,
                            content,
                            ..
                        } => {
                            input.push(json!({
                                "type": "function_call_output",
                                "call_id": tool_call_id,
                                "output": content
                            }));
                        }
                        _ => {}
                    }
                }
                if !content_parts.is_empty() {
                    input.push(json!({
                        "type": "message",
                        "role": "user",
                        "content": content_parts
                    }));
                }
            }
        }
    }

    let mut out = Map::new();
    out.insert("model".to_string(), Value::String(req.model.clone()));
    if let Some(sys) = &req.system {
        if !sys.is_empty() {
            out.insert("instructions".to_string(), Value::String(sys.clone()));
        }
    }
    out.insert("input".to_string(), Value::Array(input));
    if req.stream {
        out.insert("stream".to_string(), Value::Bool(true));
    }
    if let Some(max_tok) = req.max_tokens {
        out.insert("max_output_tokens".to_string(), json!(max_tok));
    }
    if let Some(temp) = &req.temperature {
        out.insert("temperature".to_string(), Value::Number(temp.clone()));
    }
    if let Some(tp) = &req.top_p {
        out.insert("top_p".to_string(), Value::Number(tp.clone()));
    }
    if !req.tools.is_empty() {
        let tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| {
                let mut obj = Map::new();
                obj.insert("type".to_string(), Value::String("function".to_string()));
                obj.insert("name".to_string(), Value::String(t.name.clone()));
                if let Some(desc) = &t.description {
                    obj.insert("description".to_string(), Value::String(desc.clone()));
                }
                obj.insert("parameters".to_string(), t.parameters.clone());
                Value::Object(obj)
            })
            .collect();
        out.insert("tools".to_string(), Value::Array(tools));
    }
    if let Some(tc) = &req.tool_choice {
        let val = match tc {
            ToolChoice::Auto => json!("auto"),
            ToolChoice::None => json!("none"),
            ToolChoice::Required => json!("required"),
            ToolChoice::Tool(name) => json!({ "type": "function", "name": name }),
        };
        out.insert("tool_choice".to_string(), val);
    }
    Value::Object(out)
}

pub fn parse_response(payload: &Value) -> Result<CanonicalResponse, GatewayError> {
    let id = payload
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("resp-gw")
        .to_string();
    let model = payload
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    let mut parts = Vec::new();
    let mut has_tool_use = false;

    if let Some(output) = payload.get("output").and_then(|v| v.as_array()) {
        for item in output {
            let kind = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match kind {
                "reasoning" => {
                    let text = item
                        .get("summary")
                        .map(value_to_text)
                        .unwrap_or_default();
                    if !text.is_empty() {
                        parts.push(ContentPart::Thinking {
                            text,
                            signature: None,
                        });
                    }
                }
                "message" => {
                    if let Some(content) = item.get("content") {
                        parse_response_content(content, &mut parts);
                    }
                }
                "function_call" => {
                    has_tool_use = true;
                    let tid = item
                        .get("call_id")
                        .or_else(|| item.get("id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string();
                    let name = item
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string();
                    let raw_args = item
                        .get("arguments")
                        .and_then(|v| v.as_str())
                        .unwrap_or("{}");
                    parts.push(ContentPart::ToolUse {
                        id: tid,
                        name,
                        arguments: parse_args_value(raw_args),
                    });
                }
                _ => {}
            }
        }
    }

    let stop_reason = match payload.get("status").and_then(|v| v.as_str()) {
        Some("incomplete") => CanonicalStopReason::MaxTokens,
        _ if has_tool_use => CanonicalStopReason::ToolUse,
        _ => CanonicalStopReason::EndTurn,
    };

    let usage = payload
        .get("usage")
        .map(|u| CanonicalUsage {
            input_tokens: u.get("input_tokens").and_then(|v| v.as_i64()).unwrap_or(0),
            cached_tokens: u
                .get("input_tokens_details")
                .and_then(|d| d.get("cached_tokens"))
                .and_then(|v| v.as_i64())
                .unwrap_or(0),
            output_tokens: u.get("output_tokens").and_then(|v| v.as_i64()).unwrap_or(0),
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
    let mut output = Vec::new();
    let mut text_content = Vec::new();

    for part in &resp.parts {
        match part {
            ContentPart::Thinking { text, .. } => {
                output.push(json!({
                    "id": format!("rs_{}", resp.id),
                    "type": "reasoning",
                    "summary": [{ "type": "summary_text", "text": text }]
                }));
            }
            ContentPart::Text(t) => {
                text_content.push(json!({
                    "type": "output_text",
                    "text": t,
                    "annotations": []
                }));
            }
            ContentPart::ToolUse {
                id,
                name,
                arguments,
            } => {
                if !text_content.is_empty() {
                    output.push(json!({
                        "id": format!("msg_{}", resp.id),
                        "type": "message",
                        "role": "assistant",
                        "status": "completed",
                        "content": std::mem::take(&mut text_content)
                    }));
                }
                output.push(json!({
                    "id": id,
                    "call_id": id,
                    "type": "function_call",
                    "name": name,
                    "arguments": args_value_to_string(arguments),
                    "status": "completed"
                }));
            }
            _ => {}
        }
    }

    if !text_content.is_empty() {
        output.push(json!({
            "id": format!("msg_{}", resp.id),
            "type": "message",
            "role": "assistant",
            "status": "completed",
            "content": text_content
        }));
    }

    let status = match resp.stop_reason {
        CanonicalStopReason::MaxTokens => "incomplete",
        _ => "completed",
    };

    let usage = resp.usage.normalized();
    let mut usage_obj = json!({
        "input_tokens": usage.input_tokens,
        "output_tokens": usage.output_tokens,
        "total_tokens": usage.input_tokens.saturating_add(usage.output_tokens)
    });
    if usage.cached_tokens > 0 {
        usage_obj["input_tokens_details"] = json!({ "cached_tokens": usage.cached_tokens });
    }

    json!({
        "id": resp.id,
        "object": "response",
        "created_at": chrono::Utc::now().timestamp(),
        "status": status,
        "model": resp.model,
        "output": output,
        "usage": usage_obj
    })
}
