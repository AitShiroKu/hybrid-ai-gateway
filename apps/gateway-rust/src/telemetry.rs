use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;

use serde_json::Value;

use crate::types::{Protocol, UsageStreamEvent, STREAM_USAGE_EVENTS};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

const MAX_SSE_LINE_BUF: usize = 1_048_576;
const MAX_RETAINED_LINE_BUF_CAP: usize = 8_192;
const INITIAL_LINE_BUF_CAP: usize = 512;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExtractedUsage {
    /// Total input/prompt tokens INCLUDING `cached_tokens`.
    pub input_tokens: i64,
    /// Cached subset (`0 <= cached_tokens <= input_tokens`).
    pub cached_tokens: i64,
    pub output_tokens: i64,
    pub model_served: Option<String>,
    pub seen_usage: bool,
}

impl ExtractedUsage {
    pub fn normalize(&mut self) {
        self.input_tokens = self.input_tokens.max(0);
        self.cached_tokens = self.cached_tokens.max(0).min(self.input_tokens);
        self.output_tokens = self.output_tokens.max(0);
    }
}

/// Extracts canonical usage from a non-streaming JSON response in any of the 3 protocols.
pub fn extract_usage_from_json(protocol: Protocol, body: &Value) -> ExtractedUsage {
    let mut out = ExtractedUsage::default();
    if let Some(m) = body
        .get("model")
        .and_then(|v| v.as_str())
        .or_else(|| {
            body.get("response")
                .and_then(|r| r.get("model"))
                .and_then(|v| v.as_str())
        })
    {
        out.model_served = Some(m.to_string());
    }

    match protocol {
        Protocol::OpenaiChat => {
            if let Some(u) = body.get("usage") {
                out.input_tokens = u.get("prompt_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
                out.cached_tokens = u
                    .get("prompt_tokens_details")
                    .and_then(|d| d.get("cached_tokens"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                out.output_tokens = u
                    .get("completion_tokens")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                out.seen_usage = true;
            }
        }
        Protocol::OpenaiResponses => {
            let u = body
                .get("usage")
                .or_else(|| body.get("response").and_then(|r| r.get("usage")));
            if let Some(u) = u {
                out.input_tokens = u
                    .get("input_tokens")
                    .or_else(|| u.get("prompt_tokens"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                out.cached_tokens = u
                    .get("input_tokens_details")
                    .or_else(|| u.get("prompt_tokens_details"))
                    .and_then(|d| d.get("cached_tokens"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                out.output_tokens = u
                    .get("output_tokens")
                    .or_else(|| u.get("completion_tokens"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                out.seen_usage = true;
            }
        }
        Protocol::AnthropicMessages => {
            if let Some(u) = body.get("usage") {
                let uncached = u.get("input_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
                let cache_read = u
                    .get("cache_read_input_tokens")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let cache_create = u
                    .get("cache_creation_input_tokens")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                out.input_tokens = uncached
                    .saturating_add(cache_read)
                    .saturating_add(cache_create);
                out.cached_tokens = cache_read;
                out.output_tokens = u.get("output_tokens").and_then(|v| v.as_i64()).unwrap_or(0);
                out.seen_usage = true;
            }
        }
    }

    out.normalize();
    out
}

/// Incremental, zero-full-buffering SSE usage extractor.
/// Keeps only the trailing incomplete line bytes in memory.
pub struct InFlightUsageExtractor {
    protocol: Protocol,
    line_buf: Vec<u8>,
    usage: ExtractedUsage,
    anthropic_uncached_in: i64,
    anthropic_cache_read: i64,
    anthropic_cache_create: i64,
    overflowed_line: bool,
    pub saw_first_content: bool,
}

impl InFlightUsageExtractor {
    pub fn new(protocol: Protocol) -> Self {
        Self {
            protocol,
            line_buf: Vec::with_capacity(INITIAL_LINE_BUF_CAP),
            usage: ExtractedUsage::default(),
            anthropic_uncached_in: 0,
            anthropic_cache_read: 0,
            anthropic_cache_create: 0,
            overflowed_line: false,
            saw_first_content: false,
        }
    }

    /// Returns the current heap capacity of the internal SSE line buffer.
    pub fn line_buf_capacity(&self) -> usize {
        self.line_buf.capacity()
    }

    pub fn feed_chunk(&mut self, chunk: &[u8]) {
        for &b in chunk {
            if b == b'\n' {
                if !self.overflowed_line {
                    let mut line = std::mem::take(&mut self.line_buf);
                    self.process_line(&line);
                    line.clear();
                    if line.capacity() > MAX_RETAINED_LINE_BUF_CAP {
                        line.shrink_to(INITIAL_LINE_BUF_CAP);
                    }
                    self.line_buf = line;
                } else {
                    self.line_buf.clear();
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
    }

    pub fn finish(&mut self) -> ExtractedUsage {
        if !self.overflowed_line && !self.line_buf.is_empty() {
            let mut line = std::mem::take(&mut self.line_buf);
            self.process_line(&line);
            line.clear();
            if line.capacity() > MAX_RETAINED_LINE_BUF_CAP {
                line.shrink_to(INITIAL_LINE_BUF_CAP);
            }
            self.line_buf = line;
        }
        self.usage.normalize();
        self.usage.clone()
    }

    pub fn current_usage(&self) -> ExtractedUsage {
        let mut u = self.usage.clone();
        u.normalize();
        u
    }

    fn process_line(&mut self, raw_line: &[u8]) {
        let Ok(line) = std::str::from_utf8(raw_line) else {
            return;
        };
        let trimmed = line.trim();
        let Some(data) = trimmed.strip_prefix("data:") else {
            return;
        };
        let data = data.trim();
        if data.is_empty() || data == "[DONE]" {
            return;
        }
        let Ok(json) = serde_json::from_str::<Value>(data) else {
            return;
        };

        self.process_json(&json);
    }

    fn process_json(&mut self, json: &Value) {
        match self.protocol {
            Protocol::OpenaiChat => {
                if let Some(m) = json.get("model").and_then(|v| v.as_str()) {
                    if !m.is_empty() {
                        self.usage.model_served = Some(m.to_string());
                    }
                }
                if !self.saw_first_content {
                    if let Some(delta) = json
                        .get("choices")
                        .and_then(|c| c.as_array())
                        .and_then(|a| a.first())
                        .and_then(|c| c.get("delta"))
                    {
                        let has_text = delta
                            .get("content")
                            .and_then(|v| v.as_str())
                            .map(|s| !s.is_empty())
                            .unwrap_or(false);
                        let has_tools = delta
                            .get("tool_calls")
                            .and_then(|v| v.as_array())
                            .map(|a| !a.is_empty())
                            .unwrap_or(false);
                        let has_reasoning = delta
                            .get("reasoning_content")
                            .and_then(|v| v.as_str())
                            .map(|s| !s.is_empty())
                            .unwrap_or(false);
                        if has_text || has_tools || has_reasoning {
                            self.saw_first_content = true;
                        }
                    }
                }
                if let Some(u) = json.get("usage").filter(|v| v.is_object()) {
                    if let Some(pt) = u.get("prompt_tokens").and_then(|v| v.as_i64()) {
                        self.usage.input_tokens = pt;
                    }
                    if let Some(ct) = u
                        .get("prompt_tokens_details")
                        .and_then(|d| d.get("cached_tokens"))
                        .and_then(|v| v.as_i64())
                    {
                        self.usage.cached_tokens = ct;
                    }
                    if let Some(ot) = u.get("completion_tokens").and_then(|v| v.as_i64()) {
                        self.usage.output_tokens = ot;
                    }
                    self.usage.seen_usage = true;
                }
            }
            Protocol::OpenaiResponses => {
                let evt_type = json.get("type").and_then(|v| v.as_str()).unwrap_or("");
                if !self.saw_first_content
                    && matches!(
                        evt_type,
                        "response.output_text.delta"
                            | "response.function_call_arguments.delta"
                            | "response.reasoning_summary_text.delta"
                    )
                {
                    self.saw_first_content = true;
                }
                if let Some(m) = json
                    .get("response")
                    .and_then(|r| r.get("model"))
                    .and_then(|v| v.as_str())
                    .or_else(|| json.get("model").and_then(|v| v.as_str()))
                {
                    if !m.is_empty() {
                        self.usage.model_served = Some(m.to_string());
                    }
                }
                let u = json
                    .get("response")
                    .and_then(|r| r.get("usage"))
                    .or_else(|| json.get("usage"))
                    .filter(|v| v.is_object());
                if let Some(u) = u {
                    if let Some(it) = u
                        .get("input_tokens")
                        .or_else(|| u.get("prompt_tokens"))
                        .and_then(|v| v.as_i64())
                    {
                        self.usage.input_tokens = it;
                    }
                    if let Some(ct) = u
                        .get("input_tokens_details")
                        .or_else(|| u.get("prompt_tokens_details"))
                        .and_then(|d| d.get("cached_tokens"))
                        .and_then(|v| v.as_i64())
                    {
                        self.usage.cached_tokens = ct;
                    }
                    if let Some(ot) = u
                        .get("output_tokens")
                        .or_else(|| u.get("completion_tokens"))
                        .and_then(|v| v.as_i64())
                    {
                        self.usage.output_tokens = ot;
                    }
                    self.usage.seen_usage = true;
                }
            }
            Protocol::AnthropicMessages => {
                let evt_type = json.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match evt_type {
                    "message_start" => {
                        if let Some(msg) = json.get("message") {
                            if let Some(m) = msg.get("model").and_then(|v| v.as_str()) {
                                if !m.is_empty() {
                                    self.usage.model_served = Some(m.to_string());
                                }
                            }
                            if let Some(u) = msg.get("usage") {
                                if let Some(v) = u.get("input_tokens").and_then(|v| v.as_i64()) {
                                    self.anthropic_uncached_in = v;
                                }
                                if let Some(v) =
                                    u.get("cache_read_input_tokens").and_then(|v| v.as_i64())
                                {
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
                                self.usage.seen_usage = true;
                            }
                        }
                    }
                    "content_block_delta" => {
                        self.saw_first_content = true;
                    }
                    "message_delta" => {
                        if let Some(u) = json.get("usage") {
                            if let Some(v) = u.get("input_tokens").and_then(|v| v.as_i64()) {
                                self.anthropic_uncached_in = v;
                            }
                            if let Some(v) =
                                u.get("cache_read_input_tokens").and_then(|v| v.as_i64())
                            {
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
                            self.usage.seen_usage = true;
                        }
                    }
                    _ => {}
                }
            }
        }
    }
}

pub trait UsageSink: Send + Sync {
    fn emit(&self, event: UsageStreamEvent) -> BoxFuture<'_, ()>;
}

pub struct RedisUsageSink {
    pool: deadpool_redis::Pool,
    max_len: Option<u64>,
}

impl RedisUsageSink {
    pub fn new(pool: deadpool_redis::Pool, max_len: Option<u64>) -> Self {
        Self { pool, max_len }
    }
}

impl UsageSink for RedisUsageSink {
    fn emit(&self, event: UsageStreamEvent) -> BoxFuture<'_, ()> {
        let max_len = self.max_len;
        Box::pin(async move {
            let mut conn = match self.pool.get().await {
                Ok(c) => c,
                Err(err) => {
                    tracing::warn!(error = %err, "redis unavailable; dropping usage stream event");
                    return;
                }
            };
            let mut cmd = redis::cmd("XADD");
            cmd.arg(STREAM_USAGE_EVENTS);
            if let Some(len) = max_len {
                cmd.arg("MAXLEN").arg("~").arg(len);
            }
            cmd.arg("*");
            for (k, v) in event.to_redis_fields() {
                cmd.arg(k).arg(v);
            }
            if let Err(err) = cmd.query_async::<String>(&mut *conn).await {
                tracing::warn!(
                    request_id = %event.request_id,
                    error = %err,
                    "failed to XADD gateway:usage:events"
                );
            }
        })
    }
}

#[derive(Default)]
pub struct InMemoryUsageSink {
    events: Mutex<Vec<UsageStreamEvent>>,
}

impl InMemoryUsageSink {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn events(&self) -> Vec<UsageStreamEvent> {
        self.events.lock().unwrap().clone()
    }
}

impl UsageSink for InMemoryUsageSink {
    fn emit(&self, event: UsageStreamEvent) -> BoxFuture<'_, ()> {
        self.events.lock().unwrap().push(event);
        Box::pin(async move {})
    }
}

pub struct NoopUsageSink;

impl UsageSink for NoopUsageSink {
    fn emit(&self, _event: UsageStreamEvent) -> BoxFuture<'_, ()> {
        Box::pin(async move {})
    }
}
