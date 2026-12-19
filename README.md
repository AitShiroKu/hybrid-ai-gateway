# Hybrid AI Gateway

Production-grade, multi-tenant AI gateway combining a **Rust Data Plane** (`apps/gateway-rust`), a **Bun/Elysia Control Plane** (`apps/control-plane`), **Bun Background Workers** (`apps/workers`), and a **React/Vite/Tailwind Web Dashboard** (`apps/web-dashboard`).

Canonical protocol, Redis, Lua, DB, and REST API specifications live in [`docs/CONTRACTS.md`](./docs/CONTRACTS.md).

---

## Architecture

```mermaid
flowchart LR
  Clients["Clients (Claude Code / Codex / VS Code / SDKs)"]
  UI["Web Dashboard (:5173)"]
  GW["Rust Data Plane (:8080)\nAxum + Tokio + Reqwest"]
  CP["Control Plane (:3001)\nBun + Elysia"]
  WK["Workers\nbilling-workers + plugin cron"]
  PG[("PostgreSQL 16\nSource of Truth")]
  RD[("Redis 7\nHot State + Lua + Pub/Sub + Streams")]
  UP["Official APIs & Authorized Relays\n(via per-account HTTP/SOCKS5 proxies)"]

  Clients -->|"/v1/chat/completions\n/v1/responses\n/v1/messages"| GW
  UI -->|"/api/*, /health"| CP
  GW -->|"Lua hold/settle\nconfig cache + sticky"| RD
  GW -->|"POST /internal/turn-guard/compact\n(opt-in, X-Internal-Token)"| CP
  GW -->|"XADD gateway:usage:events"| RD
  GW -->|"Per-account isolated proxy"| UP
  CP -->|"SQL writes + Double-Entry Ledger"| PG
  CP -->|"Cache/snapshot sync\nPUBLISH gateway:config:invalidate"| RD
  RD -.->|"SUBSCRIBE gateway:config:invalidate"| GW
  RD -->|"XREADGROUP billing-workers"| WK
  WK -->|"request_logs + usage journals\nbalance & check-in"| PG
  WK -->|"avail toggle + Pub/Sub"| RD
```

### Core Guarantees

- **Official APIs & Authorized Relays Only** — No consumer web-subscription scraping, no CAPTCHA/Turnstile bypass, and no browser/CDP session hijacking.
- **Exact Financial Precision (Zero IEEE-754 Floats)** — All balances, holds, spend caps, pricing rates, and costs use 64-bit signed integer `BIGINT` `micro_usd` (`1 USD = 1_000_000 micro_usd`). THB fiat uses integer `satang` (`1 THB = 100 satang`) with zero-float integer FX conversion (`micro_usd = (amount_satang * THB_TO_MICRO_USD_RATE) / 100`).
- **Double-Entry Credit Ledger & Strict Idempotency** — Every journal enforces `SUM(debits) == SUM(credits)` per `journal_id`, positive line amounts, and unique idempotency constraints (`ledger_entries(idempotency_key, line_no)`, `topup_orders.idempotency_key`, `provider_event_id`, `slip_reference`).
- **Zero PostgreSQL on Hot Path** — `apps/gateway-rust` never connects to PostgreSQL. Mutations flow `PostgreSQL commit -> Redis cache/snapshot update -> PUBLISH gateway:config:invalidate`.
- **Secrets Encrypted at Rest** — Upstream API keys, proxy passwords, and optional check-in tokens are encrypted in PostgreSQL with AES-256-GCM (`enc:v1:<12-byte-nonce-hex>:<ciphertext+tag-hex>`), decrypted only when publishing into private Redis `gw:pools:snapshot`, and masked in logs and API responses.
- **Per-Account Proxy Isolation** — Dedicated cached HTTP/HTTPS/SOCKS5/SOCKS5H clients per account in both Rust (`reqwest`) and Workers (`http-proxy-agent`/`https-proxy-agent`/`socks-proxy-agent`). Malformed proxies fail closed with zero direct fallback.
- **Opt-In Turn-Guard Compaction** — Triggers only when enabled by effective policy and thresholds are exceeded. Preserves system prompts, tool-call/result pair integrity (zero orphans across `openai_chat`, `openai_responses`, and `anthropic_messages`), and prompt-cache-stable anchor steps, with configurable `on_failure` (`passthrough` vs `reject`).

---

## Repository Layout

| Path | Description |
|---|---|
| `docs/CONTRACTS.md` | Single source of truth for protocols, Redis keys, Lua scripts, DB, and APIs |
| `packages/shared-types` | Zod schemas, DTOs, Redis key builders, `bigint` money math, Lua scripts (`lua/budget_hold.lua`, `lua/budget_settle.lua`) |
| `packages/db` | Drizzle ORM schema (12 tables), SQL migration (`drizzle/`), AES-256-GCM crypto, double-entry ledger, idempotent seed |
| `apps/gateway-rust` | Axum data plane: 3x3 protocol & SSE translation, guardrails, Lua hold/settle, smart pool + sticky + circuit breaker, proxy isolation, Turn-Guard hook, in-flight SSE usage telemetry |
| `apps/control-plane` | Elysia REST API: auth/RBAC, virtual keys, admin CRUD, Stripe & PromptPay EMVCo QR + slip verification billing, 1-click client sync, internal Turn-Guard engine |
| `apps/workers` | `billing-workers` Redis Stream consumer (`gateway:usage:events`) + jittered provider plugin cron (`xingchi` check-in/balance/health) |
| `apps/web-dashboard` | React 19 + Vite + Tailwind v4 operator & tenant UI (zero-float money formatting, dark/light theme, Nginx SPA + SSE proxy) |
| `tests` | Mock upstreams (`openai`, `anthropic`, `xingchi`), local HTTP forward proxy, LuaJIT-backed mock Redis, and live-TCP E2E test suite |

---

## Quickstart

### 1. Configure Environment

```bash
cp .env.example .env
# Generate strong values for JWT_SECRET, INTERNAL_SERVICE_SECRET, and SECRET_ENCRYPTION_KEY (64 hex chars):
openssl rand -hex 32
```

### 2. Run with Docker Compose

Start PostgreSQL 16 and Redis 7 only (for local dev):

```bash
docker compose up -d postgres redis
```

Or build and start the full stack (`full` profile):

```bash
docker compose --profile full up -d --build
```

### 3. Apply Migrations & Seed

```bash
bun install
bun run --cwd packages/db migrate
bun run db:seed
```

### 4. Local Development Commands

```bash
# Terminal 1: Control Plane (:3001)
bun run --cwd apps/control-plane dev

# Terminal 2: Workers
bun run --cwd apps/workers dev

# Terminal 3: Rust Data Plane (:8080)
cargo run -p gateway-rust

# Terminal 4: Web Dashboard (:5173, proxies /api & /health -> :3001, /v1 -> :8080)
bun run --cwd apps/web-dashboard dev
```

---

## Key Environment Variables

See [`.env.example`](./.env.example) and [`docs/CONTRACTS.md`](./docs/CONTRACTS.md#environment-variables) for the complete list:

| Variable | Default / Format | Purpose |
|---|---|---|
| `GATEWAY_PORT` / `CONTROL_PLANE_PORT` / `DASHBOARD_PORT` | `8080` / `3001` / `5173` | Service ports |
| `DATABASE_URL` | `postgres://gateway:gateway@localhost:5432/hybrid_gateway` | PostgreSQL connection (Control Plane, Workers, DB) |
| `REDIS_URL` | `redis://localhost:6379` | Private Redis instance (all runtime services) |
| `JWT_SECRET` | `>=32` random chars | HS256 JWT signing secret |
| `INTERNAL_SERVICE_SECRET` | `>=32` random chars | Shared secret for `X-Internal-Token` on `/internal/turn-guard/compact` |
| `SECRET_ENCRYPTION_KEY` | 64 hex chars (32 bytes) | AES-256-GCM master key for secrets at rest |
| `CONTROL_PLANE_URL` | `http://localhost:3001` | Control Plane endpoint used by Rust Turn-Guard hook |
| `ALLOW_INSECURE_UPSTREAM_HTTP` | `false` | Allows non-loopback `http://` upstreams when `true` (loopback `http://` is always allowed for local tests) |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | `sk_test_...` / `whsec_...` | Stripe Checkout + HMAC-SHA256 webhook verification |
| `PROMPTPAY_PROVIDER` / `PROMPTPAY_RECEIVER_ID` / `PROMPTPAY_WEBHOOK_SECRET` | `mock` \| `omise` \| `gbprime` \| `slipok` | Thai PromptPay dynamic EMVCo QR & webhooks |
| `SLIPOK_API_KEY` / `SLIPOK_BRANCH_ID` | optional | SlipOK slip verification credentials |
| `THB_TO_MICRO_USD_RATE` | `28500` | Integer `micro_usd` per `1 THB` (`100 satang`) |

---

## 1-Click Agent Setup

Mint a virtual key in the dashboard (`/keys`) or via `POST /api/keys` (returns plaintext `gw_live_...` once), then fetch ready-to-use client configs via `/setup` or `GET /api/client-sync/config?client=<target>&key_id=<uuid>`:

- **Claude Code (`claude-code`)**: generates `~/.claude/settings.json` with `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`.
- **Codex CLI (`codex`)**: generates `~/.codex/config.toml` referencing `env_key = "OPENAI_API_KEY"` (secret stays out of config file and is supplied via `env_vars`).
- **VS Code Copilot / Cline / Continue (`vscode`)**: generates `hybrid-gateway.vscode.json` provider snippet targeting `/v1`.

---

## Verification

```bash
cargo check --workspace
cargo test --workspace
bun run typecheck
bun test
bun run --cwd apps/web-dashboard build
docker compose config -q
```

### Live-TCP vs. Docker Verification Note

When the host Docker daemon is offline (no `docker.sock` and no local `postgres`/`redis-server`), `tests/e2e/` runs live-TCP end-to-end tests against the compiled `gateway-rust` binary, real `control-plane` Elysia app, real `workers` modules, real local HTTP forward proxies, real mock upstreams (`openai`, `anthropic`, `xingchi`), and a RESP2 mock Redis (`tests/mocks/mock-redis.ts`) executing the real `budget_hold.lua` and `budget_settle.lua` scripts via `luajit`, paired with in-memory repositories. Before production deployment, run `docker compose up -d postgres redis`, apply `packages/db` migrations, and re-run integration checks against live PostgreSQL 16 and Redis 7.

## License

Licensed under the [Apache License 2.0](LICENSE).
