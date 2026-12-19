# Hybrid AI Gateway — Canonical Contracts (Single Source of Truth)

> **Status:** Locked (Wave 1) — All Wave 2 & Wave 3 services MUST conform verbatim to this document and `@gateway/shared-types`.

---

## 1. Architecture & Non-Negotiable Rules

1. **Official APIs & Relay APIs Only**
   - Upstream accounts MUST use official provider API keys or authorized relay APIs (`openai`, `anthropic`, `openai_compatible`, `relay`).
   - Strictly forbidden: consumer web-subscription scraping, CAPTCHA/Turnstile bypass, CDP/browser session hijacking.

2. **Financial Precision (Zero IEEE-754 Floats)**
   - ALL internal balances, holds, spend caps, pricing rates, and request costs use **64-bit signed integer `BIGINT` `micro_usd`**: `1 USD = 1_000_000 micro_usd`.
   - THB fiat amounts use integer **satang**: `1 THB = 100 satang`.
   - USD fiat amounts use integer **cents**: `1 USD = 100 cents` (`1 cent = 10_000 micro_usd`).
   - FX Conversion (zero floats): `THB_TO_MICRO_USD_RATE` is the integer number of `micro_usd` per **1 THB (100 satang)**.
     - Formula (floor integer division to prevent over-crediting):
       ```text
       micro_usd = (amount_satang * THB_TO_MICRO_USD_RATE) / 100
       ```
     - Example: `THB_TO_MICRO_USD_RATE=28500` (`1 THB = $0.028500`). For `350.00 THB` (`35000 satang`): `(35000 * 28500) / 100 = 9_975_000 micro_usd` (`$9.975000`).
   - Token Usage Cost Formula (rates stored as integer `micro_usd` per `1_000_000` tokens):
     - Canonical normalized fields: `input_tokens` = **total input/prompt tokens (inclusive of `cached_tokens`)**, `cached_tokens` = cached subset (`0 <= cached_tokens <= input_tokens`), `output_tokens` = completion tokens.
     - `uncached_input = max(0, input_tokens - cached_tokens)`
     - `numerator = uncached_input * input_rate + cached_tokens * cached_input_rate + output_tokens * output_rate`
     - `cost_micro = (numerator == 0) ? 0 : (numerator + 999_999) / 1_000_000` (ceiling division so non-zero calls never silently bill `0`).
   - Double-Entry Credit Ledger: every journal MUST satisfy `SUM(debits) == SUM(credits)` per `journal_id`, every line has `amount_micro > 0`, and every journal carries a unique `idempotency_key` (`UNIQUE (idempotency_key, line_no)`).
   - Standard Double-Entry Accounting:
     - Top-up (`$10.00`): **Debit** `system:asset_clearing` (asset +) / **Credit** `team:{team_id}:liability` (liability +). Team spendable balance rises by `10_000_000`.
     - Usage charge (`$0.05`): **Debit** `team:{team_id}:liability` (liability -) / **Credit** `system:usage_revenue` (revenue +). Team spendable balance decreases by `50_000`.
     - Refund (`$1.00`): **Debit** `system:usage_revenue` / **Credit** `team:{team_id}:liability`.

3. **Data Plane Hot-Path Isolation**
   - `apps/gateway-rust` **MUST NEVER** connect to or query PostgreSQL.
   - Control Plane (`apps/control-plane`) and Workers (`apps/workers`) are the sole PostgreSQL writers.
   - Mutation flow: **PostgreSQL commit → Redis key/snapshot update → `PUBLISH gateway:config:invalidate`**.

4. **Secret Encryption & Logging**
   - PostgreSQL stores sensitive secrets (`upstream_accounts.api_key_encrypted`, `proxies.password_encrypted`) using AES-256-GCM:
     ```text
     enc:v1:<12-byte-nonce-hex>:<ciphertext+16-byte-tag-hex>
     ```
     - Key: `SECRET_ENCRYPTION_KEY` (64 hex chars = 32 bytes).
     - `users.password_hash` stores one-way salted password hashes (never plaintext or reversible AES).
   - Control Plane decrypts upstream API keys and proxy passwords **only when publishing** into private Redis `gw:pools:snapshot` so the Rust Data Plane reads pre-decrypted runtime config with zero cross-language crypto drift.
   - Redis MUST run on a private internal network with no public exposure.
   - All secrets MUST be masked via `maskSecret()` in logs, API responses, and audit records.

---

## 2. Service Topology, Ports & Environment Variables

| Service | Directory | Default Port | Responsibility |
|---|---|---|---|
| Rust Data Plane | `apps/gateway-rust` | `GATEWAY_PORT=8080` | OpenAI/Responses/Anthropic proxy, protocol conversion, Turn-Guard client, guardrails, Lua hold/settle, Redis stream emitter |
| Bun Control Plane | `apps/control-plane` | `CONTROL_PLANE_PORT=3001` | Elysia REST API, RBAC auth, Admin CRUD, Billing/Webhooks, Client Sync, Pool snapshot publisher, Internal Turn-Guard HTTP |
| Bun Workers | `apps/workers` | (no HTTP port) | `billing-workers` Redis Stream consumer → Postgres `request_logs` + double-entry ledger, account health/balance check-in scheduler |
| Web Dashboard | `apps/web-dashboard` | `DASHBOARD_PORT=5173` | React + Vite + Tailwind operator & tenant UI |
| PostgreSQL 16 | Docker | `5432` | Source of truth DB |
| Redis 7 | Docker | `6379` | Hot-path state, Lua atomic accounting, Pub/Sub, Usage Stream |

### Environment Variables

| Variable | Format / Example | Used By |
|---|---|---|
| `GATEWAY_PORT` | `8080` | gateway-rust |
| `CONTROL_PLANE_PORT` | `3001` | control-plane |
| `DASHBOARD_PORT` | `5173` | web-dashboard |
| `DATABASE_URL` | `postgres://gateway:gateway@localhost:5432/hybrid_gateway` | control-plane, workers, db |
| `REDIS_URL` | `redis://localhost:6379` | gateway-rust, control-plane, workers |
| `JWT_SECRET` | `>=32` random chars | control-plane |
| `INTERNAL_SERVICE_SECRET` | `>=32` random chars | gateway-rust, control-plane |
| `SECRET_ENCRYPTION_KEY` | 64 lowercase hex chars (32 bytes) | control-plane, workers, db |
| `CONTROL_PLANE_URL` | `http://localhost:3001` | gateway-rust, web-dashboard |
| `STRIPE_SECRET_KEY` | `sk_test_...` | control-plane |
| `STRIPE_WEBHOOK_SECRET` | `whsec_...` | control-plane |
| `PROMPTPAY_PROVIDER` | `mock` \| `slipok` \| `omise` \| `gbprime` | control-plane |
| `PROMPTPAY_RECEIVER_ID` | Thai mobile / national ID / e-wallet ID | control-plane |
| `PROMPTPAY_WEBHOOK_SECRET` | HMAC secret | control-plane |
| `SLIPOK_API_KEY` | SlipOK API key | control-plane |
| `SLIPOK_BRANCH_ID` | SlipOK branch ID | control-plane |
| `THB_TO_MICRO_USD_RATE` | Integer `micro_usd` per `1 THB` (`100 satang`), e.g. `28500` | control-plane |

---

## 3. Redis Key Namespaces & TTLs

| Key Pattern | Type | Value Schema | TTL |
|---|---|---|---|
| `gw:vkey:{sha256_hash}` | String (JSON) | `{ id, team_id, status: "active"\|"disabled"\|"revoked", spend_cap_micro: number\|null, allowed_models: string[], rpm_limit: number, tpm_limit: number, pool_override_id: string\|null, guardrail_config: GuardrailConfig, turn_guard_override: TurnGuardPolicy\|null, expires_at_ms: number\|null }` | Persistent (deleted only on revoke/delete; hydrated on Control Plane startup) |
| `gw:bal:{team_id}` | Hash | `available_micro` (int string), `reserved_micro` (int string), `version` (int string) | Persistent |
| `gw:key_spend:{virtual_key_id}` | Hash | `spent_micro` (int string), `reserved_micro` (int string) | Persistent |
| `gw:hold:{hold_id}` | Hash | `team_id`, `virtual_key_id`, `amount_micro` (int string), `created_at_ms` (int string), `expires_at_ms` (int string) | `2 * hold_ttl_seconds` (safety TTL) |
| `gw:holds:expiring` | Sorted Set | member = `hold_id`, score = `expires_at_ms` | Persistent |
| `gw:rl:rpm:{virtual_key_id}:{minute_bucket}` | String (int) | Request count in minute bucket `floor(now_ms / 60000)` | `120s` |
| `gw:rl:tpm:{virtual_key_id}:{minute_bucket}` | String (int) | Estimated token count in minute bucket `floor(now_ms / 60000)` | `120s` |
| `gw:pools:snapshot` | String (JSON) | `{ version: number, generated_at_ms: number, pools: PoolSnapshot[] }` | Persistent (overwritten atomically) |
| `gw:account:avail:{upstream_account_id}` | String (JSON) | `{ status: "active"\|"cooldown"\|"low_balance"\|"disabled", reason: string\|null, balance_micro: number\|null, circuit_open_until_ms: number\|null }` | Persistent |
| `gw:sticky:{session_hash}` | String | `upstream_account_id` | Pool `sticky_ttl_seconds` (default `3600s`) |

> **Note on `gw:config:version`**: `String (int)`, shared monotonic invalidation counter incremented via `INCR`.
> **Note on `spend_cap_micro`**: `null` or `0` means **unlimited** (no per-key spend cap; team balance still applies).
> **Note on JSON integers**: In Redis JSON blobs (`gw:vkey:*`, `gw:pools:snapshot`, `gw:account:avail:*`), monetary fields fit safely inside IEEE-754 safe integer range (`<= 2^53 - 1`, ~`$9 billion` in micro_usd), serialized as exact integer tokens (never decimals). In TS/DB code, ALWAYS convert to/from `bigint`. In Redis Hashes and Streams, values are always decimal integer strings.

### `PoolSnapshot` Shape
```json
{
  "id": "uuid",
  "name": "default-pool",
  "routing_strategy": "weighted_rr",
  "sticky_ttl_seconds": 3600,
  "turn_guard_policy": {
    "id": "uuid",
    "enabled": true,
    "max_turns": 40,
    "max_input_tokens": 120000,
    "strategy": "head_tail",
    "preserve_system_messages": true,
    "preserve_tool_pairs": true,
    "keep_head_turns": 2,
    "keep_tail_turns": 16
  },
  "accounts": [
    {
      "id": "uuid",
      "name": "openai-primary",
      "provider_type": "openai",
      "protocol": "openai_chat",
      "base_url": "https://api.openai.com",
      "api_key": "sk-decrypted-in-private-redis-only",
      "proxy_url": "socks5h://user:pass@proxy:1080",
      "supported_models": ["gpt-4o", "gpt-4o-mini"],
      "model_aliases": { "gpt-4o-latest": "gpt-4o" },
      "pricing_per_1m_micro": {
        "gpt-4o": {
          "input": 2500000,
          "cached_input": 1250000,
          "output": 10000000
        }
      },
      "extra_headers": {},
      "plugin_config": {},
      "weight": 100,
      "priority": 100,
      "status": "active",
      "balance_micro": null,
      "low_balance_threshold_micro": null,
      "circuit_open_until_ms": null
    }
  ]
}
```

---

## 4. Redis Pub/Sub Channel

- **Channel:** `gateway:config:invalidate`
- **Payload (JSON):**
```json
{
  "event": "vkey_updated | pool_updated | account_availability | balance_updated | full_reload",
  "entity_id": "optional-uuid-or-hash",
  "version": 42,
  "ts_ms": 1766130000000
}
```
Rust Data Plane subscribes on startup and reloads its in-memory `DashMap` / snapshot cache on every event (with debounced full fallback on reconnect).

---

## 5. Redis Stream: Usage Events

- **Stream:** `gateway:usage:events`
- **Consumer Group:** `billing-workers`
- **Fields (all flat string key/value entries):**

| Field | Format / Example |
|---|---|
| `request_id` | UUID v4 |
| `hold_id` | UUID v4 (or `""` if unbilled pre-hold failure) |
| `team_id` | UUID v4 |
| `virtual_key_id` | UUID v4 |
| `pool_id` | UUID v4 or `""` |
| `upstream_account_id` | UUID v4 or `""` |
| `client_protocol` | `openai_chat` \| `openai_responses` \| `anthropic_messages` |
| `upstream_protocol` | `openai_chat` \| `openai_responses` \| `anthropic_messages` |
| `model_requested` | string |
| `model_served` | string or `""` |
| `status_code` | integer string (e.g. `"200"`) |
| `input_tokens` | integer string (total prompt tokens, inclusive of `cached_tokens`) |
| `cached_tokens` | integer string |
| `output_tokens` | integer string |
| `estimated_hold_micro` | integer string |
| `actual_cost_micro` | integer string |
| `latency_ms` | integer string |
| `ttft_ms` | integer string (`""` if non-streaming or unavailable) |
| `turn_guard_triggered` | `"true"` \| `"false"` |
| `turn_guard_turns_before` | integer string |
| `turn_guard_turns_after` | integer string |
| `guardrail_action` | `allow` \| `block` \| `redact` \| `none` |
| `error_code` | string or `""` |
| `created_at_ms` | integer epoch ms string |

---

## 6. Redis Lua Script Contracts

Source files: `packages/shared-types/lua/budget_hold.lua`, `packages/shared-types/lua/budget_settle.lua`, `packages/shared-types/lua/budget_release_expired.lua`, and `packages/shared-types/lua/budget_credit.lua`.
Loaded via `loadLuaScript("budget_hold" | "budget_settle" | "budget_release_expired" | "budget_credit")` from `@gateway/shared-types`.

All four scripts enforce strict 53-bit safe integer guards (`<= 9007199254740991`, non-NaN, finite via `math.huge` checks, exact integer string regexes) and format integer strings via `string.format("%.0f", n)` to avoid scientific notation.

### `budget_hold.lua`

- **KEYS (7):**
  1. `gw:vkey:{sha256_hash}`
  2. `gw:bal:{team_id}`
  3. `gw:key_spend:{virtual_key_id}`
  4. `gw:hold:{hold_id}`
  5. `gw:rl:rpm:{virtual_key_id}:{minute_bucket}`
  6. `gw:rl:tpm:{virtual_key_id}:{minute_bucket}`
  7. `gw:holds:expiring`
- **ARGV (9):**
  1. `model_requested` (string)
  2. `hold_amount_micro` (non-negative safe 53-bit integer string)
  3. `estimated_tokens` (non-negative safe 53-bit integer string)
  4. `now_ms` (non-negative safe 53-bit epoch ms integer string)
  5. `hold_ttl_seconds` (positive safe 53-bit integer string, default `300`)
  6. `team_id` (must match `vkey.team_id`)
  7. `virtual_key_id` (must match `vkey.id`)
  8. `rl_ttl_seconds` (positive safe 53-bit integer string, default `120`)
  9. `hold_id` (optional fallback: strips `"gw:hold:"` prefix from `KEYS[4]`)
- **Atomicity & Hold Leak Protection:**
  - All validation checks (including `53-bit` safe int bounds for `hold_ttl * 2`, `hold_ttl * 1000`, and `now_ms + hold_ttl_ms <= 9007199254740991`) execute **before** any mutation (`INCR`, `INCRBY`, `HINCRBY`, `HSET`, `ZADD`). No RPM/TPM rollback leaks are possible on failure.
  - Stores `expires_at_ms = now_ms + (hold_ttl_seconds * 1000)` in `gw:hold:{hold_id}`.
  - Sets Redis safety TTL on `gw:hold:{hold_id}` to `2 * hold_ttl_seconds`.
  - Runs `ZADD gw:holds:expiring <expires_at_ms> <hold_id>` so abandoned holds can be reclaimed atomically via `budget_release_expired.lua`.
- **Return Tuple:**
  - Success: `{ 1, "OK", "<remaining_available_micro_str>" }`
  - Failure: `{ 0, "<ERROR_CODE>", "<detail_str>" }`
- **Error Codes:** `KEY_NOT_FOUND`, `KEY_INACTIVE`, `KEY_EXPIRED`, `KEY_MISMATCH`, `MODEL_NOT_ALLOWED`, `RPM_EXCEEDED`, `TPM_EXCEEDED`, `INSUFFICIENT_BALANCE`, `KEY_SPEND_CAP_EXCEEDED`, `HOLD_ALREADY_EXISTS`, `INVALID_ARGUMENT`.
- **Spend Cap Rule:** `spend_cap_micro == null` or `spend_cap_micro == 0` is treated as **unlimited**.
- **Model ACL Rule:** `allowed_models` empty (`[]`) or containing `"*"` allows all models; otherwise exact match required.

### `budget_settle.lua`

- **KEYS (4):**
  1. `gw:hold:{hold_id}`
  2. `gw:bal:{team_id}`
  3. `gw:key_spend:{virtual_key_id}`
  4. `gw:holds:expiring`
- **ARGV (4):**
  1. `actual_cost_micro` (non-negative safe 53-bit integer string)
  2. `team_id` (must match hold's `team_id`)
  3. `virtual_key_id` (must match hold's `virtual_key_id`)
  4. `hold_id` (optional fallback: strips `"gw:hold:"` prefix from `KEYS[1]`)
- **Atomicity & Overshoot Behavior:**
  - Verifies hold existence, ownership, and safe 53-bit integer `actual_cost_micro` / stored `amount_micro`, then atomically **`DEL`s `gw:hold:{hold_id}` and `ZREM`s `hold_id` from `gw:holds:expiring` first** to prevent double-settlement and duplicate expiry refunds.
  - `delta = held - actual_cost_micro`.
  - Team `reserved_micro` is decremented by `held` and **clamped to `>= 0`** (protects against key eviction/reset).
  - Team `available_micro` is adjusted by signed `delta` (**NOT clamped to 0** on overshoot so real provider overdraft debt is preserved and future `budget_hold.lua` calls immediately return `INSUFFICIENT_BALANCE` until topped up).
  - Key `reserved_micro` is decremented by `held` (clamped `>= 0`), key `spent_micro` is incremented by `actual_cost_micro`.
  - Increments team balance `version` by `1`.
- **Return Tuple:**
  - Success: `{ 1, "OK", "<new_available_micro_str>", "<delta_micro_str>", "<overshoot_micro_str>" }`
  - Failure: `{ 0, "<ERROR_CODE>", "<detail_str>" }` (`HOLD_NOT_FOUND`, `HOLD_MISMATCH`, `INVALID_ARGUMENT`).

### `budget_release_expired.lua`

- **KEYS (4):**
  1. `gw:holds:expiring`
  2. `gw:hold:{hold_id}`
  3. `gw:bal:{team_id}`
  4. `gw:key_spend:{virtual_key_id}`
- **ARGV (4):**
  1. `hold_id`
  2. `now_ms` (non-negative safe 53-bit epoch ms integer string)
  3. `team_id` (optional if hold hash already absent)
  4. `virtual_key_id` (optional if hold hash already absent)
- **Atomicity Behavior:**
  - Checks sorted-set score and hash `expires_at_ms` against `now_ms`; cleans stale sorted-set member if `gw:hold:{hold_id}` is already missing.
  - Validates ownership and safe 53-bit integer `amount_micro`, then **`DEL`s `gw:hold:{hold_id}` and `ZREM`s `hold_id` from `gw:holds:expiring` first** before refunding `available_micro`, decrementing clamped team/key `reserved_micro`, and incrementing team balance `version`.
- **Return Tuple:**
  - Success: `{ 1, "RELEASED", "<released_micro_str>", "<new_available_micro_str>" }`
  - Failure: `{ 0, "<ERROR_CODE>", "<detail_str>" }` (`NOT_EXPIRED`, `HOLD_NOT_FOUND`, `HOLD_MISMATCH`, `INVALID_ARGUMENT`).

### `budget_credit.lua`

- **KEYS (1):**
  1. `gw:bal:{team_id}`
- **ARGV (2):**
  1. `delta_micro` (non-negative safe 53-bit integer string)
  2. `ledger_balance_micro` (signed safe 53-bit integer string, used only when initializing a missing hash or unset `available_micro`)
- **Atomicity Behavior:**
  - Validates `delta_micro` (`^%d+$`, `0 <= n <= 9007199254740991`) and `ledger_balance_micro` (`^-?%d+$`, `-9007199254740991 <= n <= 9007199254740991`), rejecting `inf`, `+inf`, `nan`, scientific notation, floats, and out-of-range values with `INVALID_ARGUMENT`.
  - If `gw:bal:{team_id}` exists and `available_micro` is set: validates stored `available_micro` as a signed safe int; returns `{ 1, "EXISTS", ... }` as an idempotent no-op when `delta_micro == 0`; rejects with `OVERFLOW` if `cur_avail > 9007199254740991 - delta`; otherwise atomically `HINCRBY`s `available_micro` and `version`.
  - Otherwise initializes `available_micro = ledger_balance_micro`, `reserved_micro = "0"`, `version = "1"`.
- **Return Tuple:**
  - Success: `{ 1, "CREDITED" | "INITIALIZED" | "EXISTS", "<available_micro_str>", "<version_str>" }`
  - Failure: `{ 0, "<ERROR_CODE>", "<detail_str>" }` (`INVALID_ARGUMENT`, `OVERFLOW`).

---

## 7. Internal Turn-Guard HTTP Contract

- **Endpoint:** `POST /internal/turn-guard/compact`
- **Auth Header:** `X-Internal-Token: <INTERNAL_SERVICE_SECRET>` (constant-time compare; `401` on missing/mismatch)
- **Elysia Boundary Export:**
  `apps/control-plane/src/modules/turn-guard/routes.ts` exports:
  ```ts
  export function createTurnGuardRoutes(deps: { internalSecret: string }) // returns Elysia instance (inferred route type)
  ```
- **Request Body:**
```json
{
  "protocol": "openai_chat | openai_responses | anthropic_messages",
  "policy": {
    "enabled": true,
    "max_turns": 40,
    "max_input_tokens": 120000,
    "strategy": "sliding_window | head_tail | summarize_stub",
    "preserve_system_messages": true,
    "preserve_tool_pairs": true,
    "keep_head_turns": 2,
    "keep_tail_turns": 16
  },
  "payload": {}
}
```
- **Response Body (`200 OK`):**
```json
{
  "protocol": "openai_chat | openai_responses | anthropic_messages",
  "payload": {},
  "compacted": true,
  "strategy_used": "head_tail",
  "turns_before": 52,
  "turns_after": 18,
  "estimated_tokens_before": 148000,
  "estimated_tokens_after": 49000,
  "warnings": []
}
```

---

## 8. Error Envelope (Control Plane REST API)

All non-2xx responses from `apps/control-plane` use:
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Human-readable description",
    "details": {}
  },
  "request_id": "uuid"
}
```

Roles (from `team_members.role`): `owner` > `admin` > `member` > `viewer`.
Auth: `Authorization: Bearer <jwt>` (HS256 signed with `JWT_SECRET`).

---

## 9. Control Plane REST API Contract

### Health
- `GET /health` (public) → `{ status: "ok", db: "ok"|"error", redis: "ok"|"error", ts_ms: number }`

### Auth
- `POST /api/auth/register` (public)
  - Body: `{ email, password, name, team_name? }`
  - Returns `201`: `{ token, user: { id, email, name }, team: { id, name, slug, role: "owner" } }`
- `POST /api/auth/login` (public)
  - Body: `{ email, password }`
  - Returns `200`: `{ token, user: { id, email, name }, teams: [{ id, name, slug, role }] }`
- `GET /api/auth/me` (auth)
  - Returns `200`: `{ user: { id, email, name }, active_team: { id, name, slug, role }, teams: [...] }`

### Virtual Keys (scoped to active team; `member`+ can manage own or `admin`/`owner` all)
- `GET /api/keys` (viewer+) → `{ items: VirtualKeyDTO[] }`
- `POST /api/keys` (member+)
  - Body: `{ name, spend_cap_micro?: string|null, allowed_models?: string[], rpm_limit?: number, tpm_limit?: number, pool_override_id?: string|null, guardrail_config?: GuardrailConfig, turn_guard_override?: TurnGuardPolicy|null, expires_at?: string|null }`
  - Returns `201`: `{ key: VirtualKeyDTO, plaintext_key: "gw_live_..." }` (`plaintext_key` shown ONCE)
- `PATCH /api/keys/:id` (member+)
  - Body: partial updatable fields + `status?: "active"|"disabled"|"revoked"`
  - Returns `200`: `{ key: VirtualKeyDTO }`
- `DELETE /api/keys/:id` (admin+) → revokes key, deletes Redis `gw:vkey:*`, publishes `vkey_updated`. Returns `200`: `{ deleted: true, id }`

### Admin CRUD (`owner` | `admin`)
- `GET /api/admin/pools`, `POST /api/admin/pools`, `PATCH /api/admin/pools/:id`, `DELETE /api/admin/pools/:id`
- `GET /api/admin/accounts`, `POST /api/admin/accounts`, `PATCH /api/admin/accounts/:id`, `DELETE /api/admin/accounts/:id` (API keys ALWAYS masked in responses; encrypted on write; refreshes `gw:pools:snapshot` + publishes `pool_updated`)
- `POST /api/admin/accounts/:id/checkin` → triggers immediate health/balance probe, updates `gw:account:avail:{id}` + publishes `account_availability`. Returns `{ account_id, status, balance_micro, latency_ms, reason }`
- `GET /api/admin/proxies`, `POST /api/admin/proxies`, `PATCH /api/admin/proxies/:id`, `DELETE /api/admin/proxies/:id` (proxy passwords ALWAYS masked)
- `GET /api/admin/turn-guard-policies`, `POST /api/admin/turn-guard-policies`, `PATCH /api/admin/turn-guard-policies/:id`, `DELETE /api/admin/turn-guard-policies/:id`

### Billing (`viewer`+ reads; `admin`+ initiates top-ups; webhooks verified via HMAC/signature)
- `GET /api/billing/balance` → `{ team_id, available_micro: string, reserved_micro: string, currency: "USD" }`
- `GET /api/billing/ledger?limit=50&offset=0` → `{ items: LedgerEntryDTO[], total: number }`
- `GET /api/billing/orders?limit=50&offset=0` → `{ items: TopupOrderDTO[], total: number }`
- `POST /api/billing/topup/stripe`
  - Body: `{ amount_cents: number, idempotency_key: string, success_url?: string, cancel_url?: string }`
  - Returns `201`: `{ order: TopupOrderDTO, checkout_url: string }`
- `POST /api/billing/webhooks/stripe` (Stripe-Signature HMAC verified; idempotent on `provider_event_id`)
  - Returns `200`: `{ received: true, duplicate?: boolean }`
- `POST /api/billing/topup/promptpay`
  - Body: `{ amount_satang: number, idempotency_key: string }`
  - Returns `201`: `{ order: TopupOrderDTO, qr_payload: string, expected_micro_usd: string, fx_rate_micro_per_thb: string }`
- `POST /api/billing/webhooks/promptpay` (`X-PromptPay-Signature` HMAC verified; idempotent on `provider_event_id`)
  - Returns `200`: `{ received: true, duplicate?: boolean }`
- `POST /api/billing/topup/promptpay/:orderId/verify-slip`
  - Body: `{ slip_reference: string, slip_payload?: string }`
  - Returns `200`: `{ order: TopupOrderDTO, credited_micro_usd: string }`

### Client Sync (`member`+)
- `GET /api/client-sync/config?client=claude-code|codex|vscode&key_id=<uuid>`
  - Returns `200`: `{ client, filename, content, env_vars: Record<string, string>, instructions: string }`
- `POST /api/client-sync/generate`
  - Body: `{ client: "claude-code"|"codex"|"vscode", key_id: string, model?: string, base_url?: string }`
  - Returns `200`: `{ client, filename, content, env_vars: Record<string, string>, instructions: string }`

### Logs & Analytics (`viewer`+)
- `GET /api/logs?limit=50&offset=0&model=...&status_code=...&virtual_key_id=...&from_ms=...&to_ms=...`
  - Returns `200`: `{ items: RequestLogDTO[], total: number }`
- `GET /api/analytics/summary?window=24h|7d|30d`
  - Returns `200`: `{ window, total_requests, success_rate_bps, total_input_tokens, total_cached_tokens, total_output_tokens, total_cost_micro: string, avg_latency_ms, turn_guard_triggers, by_model: [...] }`
  - Note: `success_rate_bps` is integer basis points (`0..10000`, e.g. `9950` = `99.50%`) to avoid floats!

---

## 10. Rust Data Plane Endpoints (`apps/gateway-rust`)

| Method & Path | Auth | Behavior |
|---|---|---|
| `POST /v1/chat/completions` | `Authorization: Bearer <vkey>` | OpenAI Chat Completions (streaming SSE + non-streaming); converts protocol if upstream differs |
| `POST /v1/responses` | `Authorization: Bearer <vkey>` | OpenAI Responses API (streaming SSE + non-streaming) |
| `POST /v1/messages` | `x-api-key: <vkey>` or `Authorization: Bearer <vkey>` | Anthropic Messages API (streaming SSE + non-streaming) |
| `GET /v1/models` | `Authorization: Bearer <vkey>` or `x-api-key: <vkey>` | Returns OpenAI-format model list filtered by virtual key ACL and active pool accounts |
| `GET /health` | Public | Returns `{ status: "ok", redis: "ok"|"error", snapshot_version: number }` |
