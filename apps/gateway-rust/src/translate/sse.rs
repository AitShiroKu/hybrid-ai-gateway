use std::collections::HashMap;

use serde_json::{json, Value};

use crate::translate::{CanonicalStopReason, CanonicalStreamEvent, CanonicalUsage};
use crate::types::Protocol;

const MAX_SSE_LINE_BUF: usize = 1_048_576;
const MAX_RETAINED_LINE_BUF_CAP: usize = 8_192;
const INITIAL_LINE_BUF_CAP: usize = 512;

struct ResponsesToolItem {
    index: usize,
    id: String,
    call_id: String,
    name: String,
    arguments: String,
}

/// Stateful frame-by-frame SSE translator supporting all 3x3 protocol pairs.
pub struct SseTranslator {
    from: Protocol,
    to: Protocol,
    line_buf: Vec<u8>,
    overflowed_line: bool,
    current_event: Option<String>,
    message_id: String,
    model: String,
    started_emitted: bool,
    finished_emitted: bool,
    next_block_index: usize,
    in_text_block: Option<usize>,
    in_thinking_block: Option<usize>,
    out_text_block: Option<usize>,
    out_thinking_block: Option<usize>,
    tool_blocks: HashMap<usize, (usize, String, String)>, // upstream_idx -> (out_idx, id, name)
    out_tool_index_map: HashMap<usize, usize>,            // canonical_idx -> dense 0-based tool_calls[].index
    next_out_tool_index: usize,
    usage: CanonicalUsage,
    anthropic_uncached_in: i64,
    anthropic_cache_read: i64,
    anthropic_cache_create: i64,
    saw_tool_call: bool,
    last_stop_reason: CanonicalStopReason,
    // Output tracking for Responses / Anthropic block closure
    responses_seq: usize,
    responses_message_item_added: bool,
    responses_message_output_index: Option<usize>,
    responses_text_buf: String,
    responses_tool_items: Vec<ResponsesToolItem>,
    open_out_tool_blocks: Vec<usize>,
}

impl SseTranslator {
    pub fn new(from: Protocol, to: Protocol) -> Self {
        Self {
            from,
            to,
            line_buf: Vec::with_capacity(INITIAL_LINE_BUF_CAP),
            overflowed_line: false,
            current_event: None,
            message_id: "msg_gw".to_string(),
            model: String::new(),
            started_emitted: false,
            finished_emitted: false,
            next_block_index: 0,
            in_text_block: None,
            in_thinking_block: None,
            out_text_block: None,
            out_thinking_block: None,
            tool_blocks: HashMap::new(),
            out_tool_index_map: HashMap::new(),
            next_out_tool_index: 0,
            usage: CanonicalUsage::default(),
            anthropic_uncached_in: 0,
            anthropic_cache_read: 0,
            anthropic_cache_create: 0,
            saw_tool_call: false,
            last_stop_reason: CanonicalStopReason::EndTurn,
            responses_seq: 0,
            responses_message_item_added: false,
            responses_message_output_index: None,
            responses_text_buf: String::new(),
            responses_tool_items: Vec::new(),
            open_out_tool_blocks: Vec::new(),
        }
    }

    /// Returns the current heap capacity of the internal SSE line buffer.
    pub fn line_buf_capacity(&self) -> usize {
        self.line_buf.capacity()
    }

    /// Translates an incoming SSE byte chunk into zero or more outgoing SSE bytes.
    pub fn feed_chunk(&mut self, chunk: &[u8]) -> Vec<u8> {
        if self.from == self.to {
            return chunk.to_vec();
        }
        let mut out = Vec::new();
        for &b in chunk {
            if b == b'\n' {
                if !self.overflowed_line {
                    let mut line = std::mem::take(&mut self.line_buf);
                    self.process_line(&line, &mut out);
                    line.clear();
                    if line.capacity() > MAX_RETAINED_LINE_BUF_CAP {
                        line.shrink_to(INITIAL_LINE_BUF_CAP);
                    }
                    self.line_buf = line;
                } else {
                    self.line_buf.clear();
                    self.current_event = None;
                    self.overflowed_line = false;
                }
            } else if b == b'\r' {
                continue;
            } else if !self.overflowed_line {
                if self.line_buf.len() < MAX_SSE_LINE_BUF {
                    self.line_buf.push(b);
                } else {
                    self.line_buf.clear();
                    self.line_buf.shrink_to(INITIAL_LINE_BUF_CAP);
                    self.overflowed_line = true;
                }
            }
        }
        out
    }

    /// Flushes any trailing buffered frame at EOF and guarantees terminal stop event.
    pub fn finish(&mut self) -> Vec<u8> {
        if self.from == self.to {
            return Vec::new();
        }
        let mut out = Vec::new();
        if !self.overflowed_line && !self.line_buf.is_empty() {
            let mut line = std::mem::take(&mut self.line_buf);
            self.process_line(&line, &mut out);
            line.clear();
            if line.capacity() > MAX_RETAINED_LINE_BUF_CAP {
                line.shrink_to(INITIAL_LINE_BUF_CAP);
            }
            self.line_buf = line;
        }
        if !self.finished_emitted && self.started_emitted {
            let stop = if self.saw_tool_call
                && matches!(self.last_stop_reason, CanonicalStopReason::EndTurn)
            {
                CanonicalStopReason::ToolUse
            } else {
                self.last_stop_reason.clone()
            };
            self.emit_canonical(
                CanonicalStreamEvent::MessageEnd {
                    stop_reason: stop,
                    usage: Some(self.usage.normalized()),
                },
                &mut out,
            );
        }
        out
    }

    fn process_line(&mut self, raw_line: &[u8], out: &mut Vec<u8>) {
        let Ok(line) = std::str::from_utf8(raw_line) else {
            return;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            self.current_event = None;
            return;
        }
        if let Some(ev) = trimmed.strip_prefix("event:") {
            self.current_event = Some(ev.trim().to_string());
            return;
        }
        let Some(data) = trimmed.strip_prefix("data:") else {
            return;
        };
        let data = data.trim();
        if data == "[DONE]" {
            if !self.finished_emitted {
                let stop = if self.saw_tool_call
                    && matches!(self.last_stop_reason, CanonicalStopReason::EndTurn)
                {
                    CanonicalStopReason::ToolUse
                } else {
                    self.last_stop_reason.clone()
                };
                self.emit_canonical(
                    CanonicalStreamEvent::MessageEnd {
                        stop_reason: stop,
                        usage: Some(self.usage.normalized()),
                    },
                    out,
                );
            }
            return;
        }
        let Ok(json) = serde_json::from_str::<Value>(data) else {
            return;
        };

        let events = self.parse_upstream_event(&json);
        for evt in events {
            self.emit_canonical(evt, out);
        }
    }

    fn parse_upstream_event(&mut self, json: &Value) -> Vec<CanonicalStreamEvent> {
        match self.from {
            Protocol::OpenaiChat => self.parse_openai_chat_event(json),
            Protocol::OpenaiResponses => self.parse_openai_responses_event(json),
            Protocol::AnthropicMessages => self.parse_anthropic_event(json),
        }
    }

    fn parse_openai_chat_event(&mut self, json: &Value) -> Vec<CanonicalStreamEvent> {
        let mut out = Vec::new();
        if let Some(id) = json.get("id").and_then(|v| v.as_str()) {
            self.message_id = id.to_string();
        }
        if let Some(m) = json.get("model").and_then(|v| v.as_str()) {
            if !m.is_empty() {
                self.model = m.to_string();
            }
        }
        if !self.started_emitted {
            out.push(CanonicalStreamEvent::MessageStart {
                id: self.message_id.clone(),
                model: self.model.clone(),
                usage: None,
            });
        }

        if let Some(choice) = json
            .get("choices")
            .and_then(|c| c.as_array())
            .and_then(|a| a.first())
        {
            if let Some(delta) = choice.get("delta") {
                if let Some(thinking) = delta
                    .get("reasoning_content")
                    .or_else(|| delta.get("reasoning"))
                    .and_then(|v| v.as_str())
                {
                    if !thinking.is_empty() {
                        let idx = self.ensure_thinking_block();
                        out.push(CanonicalStreamEvent::ThinkingDelta {
                            index: idx,
                            text: thinking.to_string(),
                        });
                    }
                }
                if let Some(text) = delta.get("content").and_then(|v| v.as_str()) {
                    if !text.is_empty() {
                        let idx = self.ensure_text_block();
                        out.push(CanonicalStreamEvent::TextDelta {
                            index: idx,
                            text: text.to_string(),
                        });
                    }
                }
                if let Some(tcs) = delta.get("tool_calls").and_then(|v| v.as_array()) {
                    for tc in tcs {
                        let upstream_idx =
                            tc.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                        let func = tc.get("function");
                        if let Some(id) = tc
                            .get("id")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                        {
                            if !self.tool_blocks.contains_key(&upstream_idx) {
                                let name = func
                                    .and_then(|f| f.get("name"))
                                    .and_then(|v| v.as_str())
                                    .unwrap_or_default()
                                    .to_string();
                                let out_idx = self.allocate_block();
                                self.saw_tool_call = true;
                                self.tool_blocks.insert(
                                    upstream_idx,
                                    (out_idx, id.to_string(), name.clone()),
                                );
                                out.push(CanonicalStreamEvent::ToolCallStart {
                                    index: out_idx,
                                    id: id.to_string(),
                                    name,
                                });
                            }
                        }
                        if let Some(args) = func
                            .and_then(|f| f.get("arguments"))
                            .and_then(|v| v.as_str())
                        {
                            if !args.is_empty() {
                                let out_idx = self
                                    .tool_blocks
                                    .get(&upstream_idx)
                                    .map(|(i, _, _)| *i)
                                    .unwrap_or_else(|| {
                                        let i = self.allocate_block();
                                        self.saw_tool_call = true;
                                        self.tool_blocks.insert(
                                            upstream_idx,
                                            (i, format!("call_{upstream_idx}"), String::new()),
                                        );
                                        i
                                    });
                                out.push(CanonicalStreamEvent::ToolCallDelta {
                                    index: out_idx,
                                    arguments_delta: args.to_string(),
                                });
                            }
                        }
                    }
                }
            }
            if let Some(fr) = choice.get("finish_reason").and_then(|v| v.as_str()) {
                self.last_stop_reason = match fr {
                    "stop" => CanonicalStopReason::EndTurn,
                    "length" => CanonicalStopReason::MaxTokens,
                    "tool_calls" | "function_call" => CanonicalStopReason::ToolUse,
                    "content_filter" => CanonicalStopReason::ContentFilter,
                    other => CanonicalStopReason::Other(other.to_string()),
                };
            }
        }

        if let Some(u) = json.get("usage").filter(|v| v.is_object()) {
            self.usage = CanonicalUsage {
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
            }
            .normalized();
            out.push(CanonicalStreamEvent::UsageDelta {
                usage: self.usage.clone(),
            });
        }

        out
    }

    fn parse_openai_responses_event(&mut self, json: &Value) -> Vec<CanonicalStreamEvent> {
        let mut out = Vec::new();
        let kind = json
            .get("type")
            .and_then(|v| v.as_str())
            .or(self.current_event.as_deref())
            .unwrap_or("");

        match kind {
            "response.created" => {
                if let Some(r) = json.get("response") {
                    if let Some(id) = r.get("id").and_then(|v| v.as_str()) {
                        self.message_id = id.to_string();
                    }
                    if let Some(m) = r.get("model").and_then(|v| v.as_str()) {
                        self.model = m.to_string();
                    }
                }
                if !self.started_emitted {
                    out.push(CanonicalStreamEvent::MessageStart {
                        id: self.message_id.clone(),
                        model: self.model.clone(),
                        usage: None,
                    });
                }
            }
            "response.output_item.added" => {
                if !self.started_emitted {
                    out.push(CanonicalStreamEvent::MessageStart {
                        id: self.message_id.clone(),
                        model: self.model.clone(),
                        usage: None,
                    });
                }
                let out_index =
                    json.get("output_index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                if let Some(item) = json.get("item") {
                    if item.get("type").and_then(|v| v.as_str()) == Some("function_call") {
                        let id = item
                            .get("call_id")
                            .or_else(|| item.get("id"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("call_0")
                            .to_string();
                        let name = item
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or_default()
                            .to_string();
                        let idx = self.allocate_block();
                        self.saw_tool_call = true;
                        self.tool_blocks.insert(out_index, (idx, id.clone(), name.clone()));
                        out.push(CanonicalStreamEvent::ToolCallStart {
                            index: idx,
                            id,
                            name,
                        });
                    }
                }
            }
            "response.reasoning_summary_text.delta" => {
                if let Some(delta) = json.get("delta").and_then(|v| v.as_str()) {
                    if !self.started_emitted {
                        out.push(CanonicalStreamEvent::MessageStart {
                            id: self.message_id.clone(),
                            model: self.model.clone(),
                            usage: None,
                        });
                    }
                    let idx = self.ensure_thinking_block();
                    out.push(CanonicalStreamEvent::ThinkingDelta {
                        index: idx,
                        text: delta.to_string(),
                    });
                }
            }
            "response.output_text.delta" => {
                if let Some(delta) = json.get("delta").and_then(|v| v.as_str()) {
                    if !self.started_emitted {
                        out.push(CanonicalStreamEvent::MessageStart {
                            id: self.message_id.clone(),
                            model: self.model.clone(),
                            usage: None,
                        });
                    }
                    let idx = self.ensure_text_block();
                    out.push(CanonicalStreamEvent::TextDelta {
                        index: idx,
                        text: delta.to_string(),
                    });
                }
            }
            "response.function_call_arguments.delta" => {
                let out_index =
                    json.get("output_index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                if let Some(delta) = json.get("delta").and_then(|v| v.as_str()) {
                    let idx = self
                        .tool_blocks
                        .get(&out_index)
                        .map(|(i, _, _)| *i)
                        .unwrap_or(out_index);
                    out.push(CanonicalStreamEvent::ToolCallDelta {
                        index: idx,
                        arguments_delta: delta.to_string(),
                    });
                }
            }
            "response.function_call_arguments.done" => {
                let out_index =
                    json.get("output_index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                if let Some((idx, _, _)) = self.tool_blocks.get(&out_index) {
                    out.push(CanonicalStreamEvent::ToolCallStop { index: *idx });
                }
            }
            "response.completed" | "response.incomplete" => {
                if let Some(r) = json.get("response") {
                    if let Some(u) = r.get("usage") {
                        self.usage = CanonicalUsage {
                            input_tokens: u
                                .get("input_tokens")
                                .and_then(|v| v.as_i64())
                                .unwrap_or(0),
                            cached_tokens: u
                                .get("input_tokens_details")
                                .and_then(|d| d.get("cached_tokens"))
                                .and_then(|v| v.as_i64())
                                .unwrap_or(0),
                            output_tokens: u
                                .get("output_tokens")
                                .and_then(|v| v.as_i64())
                                .unwrap_or(0),
                        }
                        .normalized();
                    }
                }
                let stop = if kind == "response.incomplete" {
                    CanonicalStopReason::MaxTokens
                } else if self.saw_tool_call {
                    CanonicalStopReason::ToolUse
                } else {
                    CanonicalStopReason::EndTurn
                };
                self.last_stop_reason = stop.clone();
                out.push(CanonicalStreamEvent::MessageEnd {
                    stop_reason: stop,
                    usage: Some(self.usage.normalized()),
                });
            }
            _ => {}
        }
        out
    }

    fn parse_anthropic_event(&mut self, json: &Value) -> Vec<CanonicalStreamEvent> {
        let mut out = Vec::new();
        let kind = json
            .get("type")
            .and_then(|v| v.as_str())
            .or(self.current_event.as_deref())
            .unwrap_or("");

        match kind {
            "message_start" => {
                if let Some(msg) = json.get("message") {
                    if let Some(id) = msg.get("id").and_then(|v| v.as_str()) {
                        self.message_id = id.to_string();
                    }
                    if let Some(m) = msg.get("model").and_then(|v| v.as_str()) {
                        self.model = m.to_string();
                    }
                    if let Some(u) = msg.get("usage") {
                        self.anthropic_uncached_in =
                            u.get("input_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
                        self.anthropic_cache_read = u
                            .get("cache_read_input_tokens")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(0);
                        self.anthropic_cache_create = u
                            .get("cache_creation_input_tokens")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(0);
                        self.usage = CanonicalUsage {
                            input_tokens: self
                                .anthropic_uncached_in
                                .saturating_add(self.anthropic_cache_read)
                                .saturating_add(self.anthropic_cache_create),
                            cached_tokens: self.anthropic_cache_read,
                            output_tokens: u
                                .get("output_tokens")
                                .and_then(|v| v.as_i64())
                                .unwrap_or(0),
                        }
                        .normalized();
                    }
                }
                out.push(CanonicalStreamEvent::MessageStart {
                    id: self.message_id.clone(),
                    model: self.model.clone(),
                    usage: Some(self.usage.clone()),
                });
            }
            "content_block_start" => {
                let idx = json.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                if let Some(cb) = json.get("content_block") {
                    match cb.get("type").and_then(|v| v.as_str()) {
                        Some("tool_use") => {
                            let id = cb
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("tool_0")
                                .to_string();
                            let name = cb
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or_default()
                                .to_string();
                            self.saw_tool_call = true;
                            self.tool_blocks.insert(idx, (idx, id.clone(), name.clone()));
                            out.push(CanonicalStreamEvent::ToolCallStart {
                                index: idx,
                                id,
                                name,
                            });
                        }
                        Some("thinking") => {
                            self.in_thinking_block = Some(idx);
                            if let Some(t) = cb.get("thinking").and_then(|v| v.as_str()) {
                                if !t.is_empty() {
                                    out.push(CanonicalStreamEvent::ThinkingDelta {
                                        index: idx,
                                        text: t.to_string(),
                                    });
                                }
                            }
                        }
                        Some("text") => {
                            self.in_text_block = Some(idx);
                            if let Some(t) = cb.get("text").and_then(|v| v.as_str()) {
                                if !t.is_empty() {
                                    out.push(CanonicalStreamEvent::TextDelta {
                                        index: idx,
                                        text: t.to_string(),
                                    });
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            "content_block_delta" => {
                let idx = json.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                if let Some(delta) = json.get("delta") {
                    match delta.get("type").and_then(|v| v.as_str()) {
                        Some("text_delta") => {
                            if let Some(t) = delta.get("text").and_then(|v| v.as_str()) {
                                out.push(CanonicalStreamEvent::TextDelta {
                                    index: idx,
                                    text: t.to_string(),
                                });
                            }
                        }
                        Some("thinking_delta") => {
                            if let Some(t) = delta.get("thinking").and_then(|v| v.as_str()) {
                                out.push(CanonicalStreamEvent::ThinkingDelta {
                                    index: idx,
                                    text: t.to_string(),
                                });
                            }
                        }
                        Some("input_json_delta") => {
                            if let Some(p) = delta.get("partial_json").and_then(|v| v.as_str()) {
                                out.push(CanonicalStreamEvent::ToolCallDelta {
                                    index: idx,
                                    arguments_delta: p.to_string(),
                                });
                            }
                        }
                        _ => {}
                    }
                }
            }
            "content_block_stop" => {
                let idx = json.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                if self.tool_blocks.contains_key(&idx) {
                    out.push(CanonicalStreamEvent::ToolCallStop { index: idx });
                }
            }
            "message_delta" => {
                if let Some(u) = json.get("usage") {
                    if let Some(v) = u.get("input_tokens").and_then(|v| v.as_i64()) {
                        self.anthropic_uncached_in = v;
                    }
                    if let Some(v) = u.get("cache_read_input_tokens").and_then(|v| v.as_i64()) {
                        self.anthropic_cache_read = v;
                    }
                    if let Some(v) = u
                        .get("cache_creation_input_tokens")
                        .and_then(|v| v.as_i64())
                    {
                        self.anthropic_cache_create = v;
                    }
                    if let Some(v) = u.get("output_tokens").and_then(|v| v.as_i64()) {
                        self.usage.output_tokens = v;
                    }
                    self.usage.input_tokens = self
                        .anthropic_uncached_in
                        .saturating_add(self.anthropic_cache_read)
                        .saturating_add(self.anthropic_cache_create);
                    self.usage.cached_tokens = self.anthropic_cache_read;
                    self.usage = self.usage.normalized();
                    out.push(CanonicalStreamEvent::UsageDelta {
                        usage: self.usage.clone(),
                    });
                }
                if let Some(sr) = json
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(|v| v.as_str())
                {
                    self.last_stop_reason = match sr {
                        "end_turn" => CanonicalStopReason::EndTurn,
                        "max_tokens" => CanonicalStopReason::MaxTokens,
                        "tool_use" => CanonicalStopReason::ToolUse,
                        "stop_sequence" => CanonicalStopReason::StopSequence,
                        other => CanonicalStopReason::Other(other.to_string()),
                    };
                }
            }
            "message_stop" => {
                let stop = if self.saw_tool_call
                    && matches!(self.last_stop_reason, CanonicalStopReason::EndTurn)
                {
                    CanonicalStopReason::ToolUse
                } else {
                    self.last_stop_reason.clone()
                };
                out.push(CanonicalStreamEvent::MessageEnd {
                    stop_reason: stop,
                    usage: Some(self.usage.normalized()),
                });
            }
            _ => {}
        }

        out
    }

    fn emit_canonical(&mut self, evt: CanonicalStreamEvent, out: &mut Vec<u8>) {
        match self.to {
            Protocol::OpenaiChat => self.emit_openai_chat(evt, out),
            Protocol::OpenaiResponses => self.emit_openai_responses(evt, out),
            Protocol::AnthropicMessages => self.emit_anthropic(evt, out),
        }
    }

    fn emit_openai_chat(&mut self, evt: CanonicalStreamEvent, out: &mut Vec<u8>) {
        match evt {
            CanonicalStreamEvent::MessageStart { id, model, .. } => {
                self.started_emitted = true;
                self.message_id = id;
                self.model = model;
                write_sse_data(
                    out,
                    &json!({
                        "id": self.message_id,
                        "object": "chat.completion.chunk",
                        "model": self.model,
                        "choices": [{
                            "index": 0,
                            "delta": { "role": "assistant", "content": "" },
                            "finish_reason": Value::Null
                        }]
                    }),
                );
            }
            CanonicalStreamEvent::ThinkingDelta { text, .. } => {
                write_sse_data(
                    out,
                    &json!({
                        "id": self.message_id,
                        "object": "chat.completion.chunk",
                        "model": self.model,
                        "choices": [{
                            "index": 0,
                            "delta": { "reasoning_content": text },
                            "finish_reason": Value::Null
                        }]
                    }),
                );
            }
            CanonicalStreamEvent::TextDelta { text, .. } => {
                write_sse_data(
                    out,
                    &json!({
                        "id": self.message_id,
                        "object": "chat.completion.chunk",
                        "model": self.model,
                        "choices": [{
                            "index": 0,
                            "delta": { "content": text },
                            "finish_reason": Value::Null
                        }]
                    }),
                );
            }
            CanonicalStreamEvent::ToolCallStart { index, id, name } => {
                let tool_idx = self.map_out_tool_index(index);
                write_sse_data(
                    out,
                    &json!({
                        "id": self.message_id,
                        "object": "chat.completion.chunk",
                        "model": self.model,
                        "choices": [{
                            "index": 0,
                            "delta": {
                                "tool_calls": [{
                                    "index": tool_idx,
                                    "id": id,
                                    "type": "function",
                                    "function": { "name": name, "arguments": "" }
                                }]
                            },
                            "finish_reason": Value::Null
                        }]
                    }),
                );
            }
            CanonicalStreamEvent::ToolCallDelta {
                index,
                arguments_delta,
            } => {
                let tool_idx = self.map_out_tool_index(index);
                write_sse_data(
                    out,
                    &json!({
                        "id": self.message_id,
                        "object": "chat.completion.chunk",
                        "model": self.model,
                        "choices": [{
                            "index": 0,
                            "delta": {
                                "tool_calls": [{
                                    "index": tool_idx,
                                    "function": { "arguments": arguments_delta }
                                }]
                            },
                            "finish_reason": Value::Null
                        }]
                    }),
                );
            }
            CanonicalStreamEvent::ToolCallStop { .. } | CanonicalStreamEvent::UsageDelta { .. } => {}
            CanonicalStreamEvent::MessageEnd { stop_reason, usage } => {
                if self.finished_emitted {
                    return;
                }
                self.finished_emitted = true;
                let fr = match stop_reason {
                    CanonicalStopReason::MaxTokens => "length",
                    CanonicalStopReason::ToolUse => "tool_calls",
                    CanonicalStopReason::ContentFilter => "content_filter",
                    _ => "stop",
                };
                write_sse_data(
                    out,
                    &json!({
                        "id": self.message_id,
                        "object": "chat.completion.chunk",
                        "model": self.model,
                        "choices": [{
                            "index": 0,
                            "delta": {},
                            "finish_reason": fr
                        }]
                    }),
                );
                if let Some(u) = usage {
                    let u = u.normalized();
                    let mut usage_obj = json!({
                        "prompt_tokens": u.input_tokens,
                        "completion_tokens": u.output_tokens,
                        "total_tokens": u.input_tokens.saturating_add(u.output_tokens)
                    });
                    if u.cached_tokens > 0 {
                        usage_obj["prompt_tokens_details"] =
                            json!({ "cached_tokens": u.cached_tokens });
                    }
                    write_sse_data(
                        out,
                        &json!({
                            "id": self.message_id,
                            "object": "chat.completion.chunk",
                            "model": self.model,
                            "choices": [],
                            "usage": usage_obj
                        }),
                    );
                }
                out.extend_from_slice(b"data: [DONE]\n\n");
            }
        }
    }

    fn emit_openai_responses(&mut self, evt: CanonicalStreamEvent, out: &mut Vec<u8>) {
        match evt {
            CanonicalStreamEvent::MessageStart { id, model, .. } => {
                self.started_emitted = true;
                self.message_id = id;
                self.model = model;
                let seq = self.next_seq();
                write_sse_event(
                    out,
                    "response.created",
                    &json!({
                        "type": "response.created",
                        "sequence_number": seq,
                        "response": {
                            "id": self.message_id,
                            "object": "response",
                            "status": "in_progress",
                            "model": self.model,
                            "output": []
                        }
                    }),
                );
            }
            CanonicalStreamEvent::ThinkingDelta { index, text } => {
                let seq = self.next_seq();
                write_sse_event(
                    out,
                    "response.reasoning_summary_text.delta",
                    &json!({
                        "type": "response.reasoning_summary_text.delta",
                        "sequence_number": seq,
                        "output_index": index,
                        "delta": text
                    }),
                );
            }
            CanonicalStreamEvent::TextDelta { index, text } => {
                if !self.responses_message_item_added {
                    self.responses_message_item_added = true;
                    self.responses_message_output_index = Some(index);
                    let seq = self.next_seq();
                    write_sse_event(
                        out,
                        "response.output_item.added",
                        &json!({
                            "type": "response.output_item.added",
                            "sequence_number": seq,
                            "output_index": index,
                            "item": {
                                "id": format!("msg_{}", self.message_id),
                                "type": "message",
                                "role": "assistant",
                                "content": [],
                                "status": "in_progress"
                            }
                        }),
                    );
                }
                self.responses_text_buf.push_str(&text);
                let seq = self.next_seq();
                write_sse_event(
                    out,
                    "response.output_text.delta",
                    &json!({
                        "type": "response.output_text.delta",
                        "sequence_number": seq,
                        "output_index": index,
                        "content_index": 0,
                        "delta": text
                    }),
                );
            }
            CanonicalStreamEvent::ToolCallStart { index, id, name } => {
                if let Some(existing) = self
                    .responses_tool_items
                    .iter_mut()
                    .find(|t| t.index == index)
                {
                    existing.id = id.clone();
                    existing.call_id = id.clone();
                    existing.name = name.clone();
                } else {
                    self.responses_tool_items.push(ResponsesToolItem {
                        index,
                        id: id.clone(),
                        call_id: id.clone(),
                        name: name.clone(),
                        arguments: String::new(),
                    });
                }
                let seq = self.next_seq();
                write_sse_event(
                    out,
                    "response.output_item.added",
                    &json!({
                        "type": "response.output_item.added",
                        "sequence_number": seq,
                        "output_index": index,
                        "item": {
                            "id": id,
                            "call_id": id,
                            "type": "function_call",
                            "name": name,
                            "arguments": "",
                            "status": "in_progress"
                        }
                    }),
                );
            }
            CanonicalStreamEvent::ToolCallDelta {
                index,
                arguments_delta,
            } => {
                if let Some(existing) = self
                    .responses_tool_items
                    .iter_mut()
                    .find(|t| t.index == index)
                {
                    existing.arguments.push_str(&arguments_delta);
                } else {
                    self.responses_tool_items.push(ResponsesToolItem {
                        index,
                        id: format!("call_{index}"),
                        call_id: format!("call_{index}"),
                        name: String::new(),
                        arguments: arguments_delta.clone(),
                    });
                }
                let seq = self.next_seq();
                write_sse_event(
                    out,
                    "response.function_call_arguments.delta",
                    &json!({
                        "type": "response.function_call_arguments.delta",
                        "sequence_number": seq,
                        "output_index": index,
                        "delta": arguments_delta
                    }),
                );
            }
            CanonicalStreamEvent::ToolCallStop { index } => {
                let seq = self.next_seq();
                write_sse_event(
                    out,
                    "response.function_call_arguments.done",
                    &json!({
                        "type": "response.function_call_arguments.done",
                        "sequence_number": seq,
                        "output_index": index
                    }),
                );
            }
            CanonicalStreamEvent::UsageDelta { .. } => {}
            CanonicalStreamEvent::MessageEnd { stop_reason, usage } => {
                if self.finished_emitted {
                    return;
                }
                self.finished_emitted = true;
                let seq = self.next_seq();
                let u = usage.unwrap_or_default().normalized();
                let mut usage_obj = json!({
                    "input_tokens": u.input_tokens,
                    "output_tokens": u.output_tokens,
                    "total_tokens": u.input_tokens.saturating_add(u.output_tokens)
                });
                if u.cached_tokens > 0 {
                    usage_obj["input_tokens_details"] = json!({ "cached_tokens": u.cached_tokens });
                }
                let (evt_name, status) = match stop_reason {
                    CanonicalStopReason::MaxTokens => ("response.incomplete", "incomplete"),
                    _ => ("response.completed", "completed"),
                };
                let mut output_items: Vec<(usize, Value)> = Vec::new();
                if self.responses_message_item_added {
                    let msg_idx = self.responses_message_output_index.unwrap_or(0);
                    output_items.push((
                        msg_idx,
                        json!({
                            "id": format!("msg_{}", self.message_id),
                            "type": "message",
                            "role": "assistant",
                            "status": status,
                            "content": [{
                                "type": "output_text",
                                "text": self.responses_text_buf,
                                "annotations": []
                            }]
                        }),
                    ));
                }
                for item in &self.responses_tool_items {
                    output_items.push((
                        item.index,
                        json!({
                            "id": item.id,
                            "call_id": item.call_id,
                            "type": "function_call",
                            "name": item.name,
                            "arguments": item.arguments,
                            "status": status
                        }),
                    ));
                }
                output_items.sort_by_key(|(idx, _)| *idx);
                let output_array: Vec<Value> = output_items.into_iter().map(|(_, v)| v).collect();
                write_sse_event(
                    out,
                    evt_name,
                    &json!({
                        "type": evt_name,
                        "sequence_number": seq,
                        "response": {
                            "id": self.message_id,
                            "object": "response",
                            "status": status,
                            "model": self.model,
                            "output": output_array,
                            "usage": usage_obj
                        }
                    }),
                );
            }
        }
    }

    fn emit_anthropic(&mut self, evt: CanonicalStreamEvent, out: &mut Vec<u8>) {
        match evt {
            CanonicalStreamEvent::MessageStart { id, model, usage } => {
                self.started_emitted = true;
                self.message_id = id;
                self.model = model;
                let u = usage.unwrap_or_default().normalized();
                let uncached = (u.input_tokens - u.cached_tokens).max(0);
                let mut usage_obj = json!({
                    "input_tokens": uncached,
                    "output_tokens": u.output_tokens
                });
                if u.cached_tokens > 0 {
                    usage_obj["cache_read_input_tokens"] = json!(u.cached_tokens);
                }
                write_sse_event(
                    out,
                    "message_start",
                    &json!({
                        "type": "message_start",
                        "message": {
                            "id": self.message_id,
                            "type": "message",
                            "role": "assistant",
                            "model": self.model,
                            "content": [],
                            "stop_reason": Value::Null,
                            "stop_sequence": Value::Null,
                            "usage": usage_obj
                        }
                    }),
                );
            }
            CanonicalStreamEvent::ThinkingDelta { index, text } => {
                if self.out_thinking_block != Some(index) {
                    self.close_open_non_tool_blocks(out);
                    self.out_thinking_block = Some(index);
                    write_sse_event(
                        out,
                        "content_block_start",
                        &json!({
                            "type": "content_block_start",
                            "index": index,
                            "content_block": { "type": "thinking", "thinking": "" }
                        }),
                    );
                }
                write_sse_event(
                    out,
                    "content_block_delta",
                    &json!({
                        "type": "content_block_delta",
                        "index": index,
                        "delta": { "type": "thinking_delta", "thinking": text }
                    }),
                );
            }
            CanonicalStreamEvent::TextDelta { index, text } => {
                if self.out_text_block != Some(index) {
                    self.close_open_non_tool_blocks(out);
                    self.out_text_block = Some(index);
                    write_sse_event(
                        out,
                        "content_block_start",
                        &json!({
                            "type": "content_block_start",
                            "index": index,
                            "content_block": { "type": "text", "text": "" }
                        }),
                    );
                }
                write_sse_event(
                    out,
                    "content_block_delta",
                    &json!({
                        "type": "content_block_delta",
                        "index": index,
                        "delta": { "type": "text_delta", "text": text }
                    }),
                );
            }
            CanonicalStreamEvent::ToolCallStart { index, id, name } => {
                self.close_open_non_tool_blocks(out);
                if !self.open_out_tool_blocks.contains(&index) {
                    self.open_out_tool_blocks.push(index);
                }
                write_sse_event(
                    out,
                    "content_block_start",
                    &json!({
                        "type": "content_block_start",
                        "index": index,
                        "content_block": {
                            "type": "tool_use",
                            "id": id,
                            "name": name,
                            "input": {}
                        }
                    }),
                );
            }
            CanonicalStreamEvent::ToolCallDelta {
                index,
                arguments_delta,
            } => {
                write_sse_event(
                    out,
                    "content_block_delta",
                    &json!({
                        "type": "content_block_delta",
                        "index": index,
                        "delta": {
                            "type": "input_json_delta",
                            "partial_json": arguments_delta
                        }
                    }),
                );
            }
            CanonicalStreamEvent::ToolCallStop { index } => {
                self.open_out_tool_blocks.retain(|&i| i != index);
                write_sse_event(
                    out,
                    "content_block_stop",
                    &json!({
                        "type": "content_block_stop",
                        "index": index
                    }),
                );
            }
            CanonicalStreamEvent::UsageDelta { usage } => {
                self.usage = usage.normalized();
            }
            CanonicalStreamEvent::MessageEnd { stop_reason, usage } => {
                if self.finished_emitted {
                    return;
                }
                self.finished_emitted = true;
                let mut remaining: Vec<usize> = self.open_out_tool_blocks.drain(..).collect();
                if let Some(idx) = self.out_thinking_block.take() {
                    remaining.push(idx);
                }
                if let Some(idx) = self.out_text_block.take() {
                    remaining.push(idx);
                }
                remaining.sort_unstable();
                remaining.dedup();
                for idx in remaining {
                    write_sse_event(
                        out,
                        "content_block_stop",
                        &json!({ "type": "content_block_stop", "index": idx }),
                    );
                }
                let sr = match stop_reason {
                    CanonicalStopReason::MaxTokens => "max_tokens",
                    CanonicalStopReason::ToolUse => "tool_use",
                    CanonicalStopReason::StopSequence => "stop_sequence",
                    _ => "end_turn",
                };
                let u = usage.unwrap_or_else(|| self.usage.clone()).normalized();
                let uncached = (u.input_tokens - u.cached_tokens).max(0);
                let mut usage_obj = json!({
                    "input_tokens": uncached,
                    "output_tokens": u.output_tokens
                });
                if u.cached_tokens > 0 {
                    usage_obj["cache_read_input_tokens"] = json!(u.cached_tokens);
                }
                write_sse_event(
                    out,
                    "message_delta",
                    &json!({
                        "type": "message_delta",
                        "delta": { "stop_reason": sr, "stop_sequence": Value::Null },
                        "usage": usage_obj
                    }),
                );
                write_sse_event(
                    out,
                    "message_stop",
                    &json!({ "type": "message_stop" }),
                );
            }
        }
    }

    fn map_out_tool_index(&mut self, canonical_index: usize) -> usize {
        if let Some(&mapped) = self.out_tool_index_map.get(&canonical_index) {
            mapped
        } else {
            let mapped = self.next_out_tool_index;
            self.next_out_tool_index += 1;
            self.out_tool_index_map.insert(canonical_index, mapped);
            mapped
        }
    }

    fn close_open_non_tool_blocks(&mut self, out: &mut Vec<u8>) {
        let mut to_close = Vec::new();
        if let Some(idx) = self.out_thinking_block.take() {
            to_close.push(idx);
        }
        if let Some(idx) = self.out_text_block.take() {
            to_close.push(idx);
        }
        to_close.sort_unstable();
        to_close.dedup();
        for idx in to_close {
            write_sse_event(
                out,
                "content_block_stop",
                &json!({ "type": "content_block_stop", "index": idx }),
            );
        }
    }

    fn allocate_block(&mut self) -> usize {
        let idx = self.next_block_index;
        self.next_block_index += 1;
        idx
    }

    fn ensure_text_block(&mut self) -> usize {
        if let Some(i) = self.in_text_block {
            i
        } else {
            let i = self.allocate_block();
            self.in_text_block = Some(i);
            i
        }
    }

    fn ensure_thinking_block(&mut self) -> usize {
        if let Some(i) = self.in_thinking_block {
            i
        } else {
            let i = self.allocate_block();
            self.in_thinking_block = Some(i);
            i
        }
    }

    fn next_seq(&mut self) -> usize {
        let s = self.responses_seq;
        self.responses_seq += 1;
        s
    }
}

fn write_sse_data(out: &mut Vec<u8>, payload: &Value) {
    out.extend_from_slice(b"data: ");
    if let Ok(s) = serde_json::to_vec(payload) {
        out.extend_from_slice(&s);
    }
    out.extend_from_slice(b"\n\n");
}

fn write_sse_event(out: &mut Vec<u8>, event: &str, payload: &Value) {
    out.extend_from_slice(b"event: ");
    out.extend_from_slice(event.as_bytes());
    out.extend_from_slice(b"\ndata: ");
    if let Ok(s) = serde_json::to_vec(payload) {
        out.extend_from_slice(&s);
    }
    out.extend_from_slice(b"\n\n");
}
