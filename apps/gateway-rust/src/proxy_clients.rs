use std::collections::{HashMap, HashSet};
use std::time::Duration;

use dashmap::DashMap;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, USER_AGENT};
use url::Url;

use crate::error::GatewayError;
use crate::types::{mask_proxy_url, PoolAccountSnapshot, PoolsSnapshot};

/// Validates an upstream account base URL before dispatch.
/// Allows `https://` unconditionally, and `http://` only for loopback addresses
/// or when `allow_insecure_http` is explicitly enabled.
pub fn validate_upstream_url(raw: &str, allow_insecure_http: bool) -> Result<Url, GatewayError> {
    let parsed = Url::parse(raw.trim()).map_err(|e| {
        GatewayError::Config(format!("invalid upstream base_url: {e}"))
    })?;

    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" => {
            let is_loopback = parsed
                .host_str()
                .map(|h| {
                    h.eq_ignore_ascii_case("localhost")
                        || h == "127.0.0.1"
                        || h == "::1"
                        || h == "[::1]"
                })
                .unwrap_or(false);
            if allow_insecure_http || is_loopback {
                Ok(parsed)
            } else {
                Err(GatewayError::Config(
                    "insecure http:// upstream base_url rejected (set ALLOW_INSECURE_UPSTREAM_HTTP=true for dev/testing)"
                        .to_string(),
                ))
            }
        }
        other => Err(GatewayError::Config(format!(
            "unsupported upstream URL scheme: {other}"
        ))),
    }
}

/// Validates proxy URLs strictly (fail-closed: never fall back to direct egress).
pub fn validate_proxy_url(raw: &str) -> Result<Url, GatewayError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(GatewayError::Config("empty proxy_url".to_string()));
    }
    let parsed = Url::parse(trimmed).map_err(|e| {
        GatewayError::Config(format!("malformed proxy_url: {e}"))
    })?;
    let scheme = parsed.scheme();
    if !matches!(scheme, "http" | "https" | "socks5" | "socks5h") {
        return Err(GatewayError::Config(format!(
            "unsupported proxy scheme '{scheme}' (allowed: http, https, socks5, socks5h)"
        )));
    }
    if parsed.host_str().is_none() || parsed.host_str() == Some("") {
        return Err(GatewayError::Config(
            "proxy_url missing host".to_string(),
        ));
    }
    Ok(parsed)
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ClientCacheKey {
    account_id: String,
    proxy_url: Option<String>,
    extra_headers_fingerprint: String,
}

fn normalize_proxy_url(proxy_url: Option<&str>) -> Option<String> {
    proxy_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn extra_headers_fingerprint(extra_headers: &HashMap<String, String>) -> String {
    let mut header_pairs: Vec<(&String, &String)> = extra_headers.iter().collect();
    header_pairs.sort_by(|a, b| a.0.cmp(b.0));
    header_pairs
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

fn build_cache_key(account: &PoolAccountSnapshot) -> ClientCacheKey {
    ClientCacheKey {
        account_id: account.id.clone(),
        proxy_url: normalize_proxy_url(account.proxy_url.as_deref()),
        extra_headers_fingerprint: extra_headers_fingerprint(&account.extra_headers),
    }
}

/// Isolated per-account HTTP client pool.
/// Every account gets its own `reqwest::Client` keyed by `(account_id, proxy_url)`,
/// so connection pools, TLS sessions, and proxies NEVER leak across accounts.
pub struct ProxyClientPool {
    clients: DashMap<ClientCacheKey, reqwest::Client>,
    default_timeout: Duration,
    direct_internal_client: reqwest::Client,
}

impl ProxyClientPool {
    pub fn new(request_timeout_seconds: u64) -> Self {
        let timeout = Duration::from_secs(request_timeout_seconds.max(5));
        let direct_internal_client = reqwest::Client::builder()
            .timeout(timeout)
            .pool_max_idle_per_host(16)
            .build()
            .expect("failed to build internal reqwest client");
        Self {
            clients: DashMap::new(),
            default_timeout: timeout,
            direct_internal_client,
        }
    }

    /// Direct client strictly for internal Control Plane / moderation webhook calls.
    pub fn internal_client(&self) -> &reqwest::Client {
        &self.direct_internal_client
    }

    pub fn cached_client_count(&self) -> usize {
        self.clients.len()
    }

    pub fn client_for_account(
        &self,
        account: &PoolAccountSnapshot,
    ) -> Result<reqwest::Client, GatewayError> {
        let key = build_cache_key(account);

        if let Some(existing) = self.clients.get(&key) {
            return Ok(existing.clone());
        }

        let client = build_account_client(
            account,
            key.proxy_url.as_deref(),
            self.default_timeout,
        )?;
        self.clients.insert(key, client.clone());
        Ok(client)
    }

    /// Evicts stale entries for an account when its proxy config rotates.
    pub fn evict_account(&self, account_id: &str) {
        self.clients.retain(|k, _| k.account_id != account_id);
    }

    /// Evicts any cached client whose `(account_id, proxy_url, extra_headers_fingerprint)`
    /// is no longer present in the accepted pools snapshot.
    pub fn evict_stale_for_snapshot(&self, snap: &PoolsSnapshot) {
        let active_keys: HashSet<ClientCacheKey> = snap
            .pools
            .iter()
            .flat_map(|p| p.accounts.iter().map(build_cache_key))
            .collect();
        self.clients.retain(|k, _| active_keys.contains(k));
    }
}

fn build_account_client(
    account: &PoolAccountSnapshot,
    proxy_url: Option<&str>,
    timeout: Duration,
) -> Result<reqwest::Client, GatewayError> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(timeout)
        .pool_max_idle_per_host(8);

    if let Some(raw_proxy) = proxy_url {
        let validated = validate_proxy_url(raw_proxy)?;
        let proxy = reqwest::Proxy::all(validated.as_str()).map_err(|e| {
            GatewayError::Config(format!(
                "failed to configure proxy {} for account {}: {e}",
                mask_proxy_url(raw_proxy),
                account.id
            ))
        })?;
        // Strict isolation: attach ONLY the account's dedicated proxy (fail-closed)
        builder = builder.proxy(proxy);
    } else {
        // Explicit no_proxy prevents ambient HTTP_PROXY env leakage into direct accounts
        builder = builder.no_proxy();
    }

    let mut default_headers = HeaderMap::new();
    let mut has_ua = false;
    for (k, v) in &account.extra_headers {
        let Ok(name) = HeaderName::from_bytes(k.trim().as_bytes()) else {
            continue;
        };
        let Ok(val) = HeaderValue::from_str(v.trim()) else {
            continue;
        };
        if name == USER_AGENT {
            has_ua = true;
        }
        default_headers.insert(name, val);
    }
    if !has_ua {
        if let Some(ua) = account
            .plugin_config
            .get("user_agent")
            .and_then(|v| v.as_str())
        {
            if let Ok(val) = HeaderValue::from_str(ua) {
                default_headers.insert(USER_AGENT, val);
            }
        }
    }
    if !default_headers.is_empty() {
        builder = builder.default_headers(default_headers);
    }

    builder.build().map_err(|e| {
        GatewayError::Config(format!(
            "failed to build HTTP client for account {}: {e}",
            account.id
        ))
    })
}
