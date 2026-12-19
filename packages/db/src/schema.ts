import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  GuardrailConfig,
  ModelPricingJson,
  ProviderPluginConfig,
  TurnGuardPolicy,
} from "@gateway/shared-types";

// Enums
export const teamStatusEnum = pgEnum("team_status", ["active", "suspended"]);
export const teamRoleEnum = pgEnum("team_role", [
  "owner",
  "admin",
  "member",
  "viewer",
]);
export const vkeyStatusEnum = pgEnum("vkey_status", [
  "active",
  "disabled",
  "revoked",
]);
export const creditAccountTypeEnum = pgEnum("credit_account_type", [
  "asset_clearing",
  "team_liability",
  "usage_revenue",
  "promo_expense",
  "adjustment",
]);
export const ledgerDirectionEnum = pgEnum("ledger_direction", [
  "debit",
  "credit",
]);
export const ledgerEntryTypeEnum = pgEnum("ledger_entry_type", [
  "topup",
  "usage_charge",
  "refund",
  "adjustment",
  "promo",
]);
export const topupProviderEnum = pgEnum("topup_provider", [
  "stripe",
  "promptpay",
]);
export const topupStatusEnum = pgEnum("topup_status", [
  "pending",
  "completed",
  "failed",
  "expired",
]);
export const fiatCurrencyEnum = pgEnum("fiat_currency", ["USD", "THB"]);
export const proxyProtocolEnum = pgEnum("proxy_protocol", [
  "http",
  "https",
  "socks5",
  "socks5h",
]);
export const proxyStatusEnum = pgEnum("proxy_status", [
  "active",
  "degraded",
  "disabled",
]);
export const turnGuardStrategyEnum = pgEnum("turn_guard_strategy", [
  "sliding_window",
  "head_tail",
  "summarize_stub",
]);
export const routingStrategyEnum = pgEnum("routing_strategy", [
  "weighted_rr",
  "least_latency",
  "priority_failover",
  "sticky_hash",
]);
export const poolStatusEnum = pgEnum("pool_status", ["active", "disabled"]);
export const providerTypeEnum = pgEnum("provider_type", [
  "openai",
  "anthropic",
  "openai_compatible",
  "relay",
]);
export const protocolEnum = pgEnum("protocol", [
  "openai_chat",
  "openai_responses",
  "anthropic_messages",
]);
export const accountStatusEnum = pgEnum("account_status", [
  "active",
  "cooldown",
  "low_balance",
  "disabled",
]);
export const guardrailActionEnum = pgEnum("guardrail_action", [
  "allow",
  "block",
  "redact",
  "none",
]);

// 1. users
export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    email: text("email").notNull(),
    passwordHash: text("password_hash").notNull(),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [uniqueIndex("users_email_uidx").on(t.email)],
);

// 2. teams
export const teams = pgTable(
  "teams",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    status: teamStatusEnum("status").default("active").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [uniqueIndex("teams_slug_uidx").on(t.slug)],
);

// 3. team_members
export const teamMembers = pgTable(
  "team_members",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: teamRoleEnum("role").default("member").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("team_members_team_user_uidx").on(t.teamId, t.userId),
    index("team_members_user_idx").on(t.userId),
  ],
);

// 4. proxies (stores password_encrypted via AES-256-GCM enc:v1:...)
export const proxies = pgTable(
  "proxies",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    protocol: proxyProtocolEnum("protocol").notNull(),
    host: text("host").notNull(),
    port: integer("port").notNull(),
    username: text("username"),
    passwordEncrypted: text("password_encrypted"),
    region: text("region"),
    status: proxyStatusEnum("status").default("active").notNull(),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    latencyMs: integer("latency_ms"),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .default({})
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [uniqueIndex("proxies_name_uidx").on(t.name)],
);

// 5. turn_guard_policies
export const turnGuardPolicies = pgTable(
  "turn_guard_policies",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    description: text("description"),
    enabled: boolean("enabled").default(true).notNull(),
    maxTurns: integer("max_turns").default(40).notNull(),
    maxInputTokens: integer("max_input_tokens").default(120_000).notNull(),
    strategy: turnGuardStrategyEnum("strategy").default("head_tail").notNull(),
    preserveSystemMessages: boolean("preserve_system_messages")
      .default(true)
      .notNull(),
    preserveToolPairs: boolean("preserve_tool_pairs").default(true).notNull(),
    keepHeadTurns: integer("keep_head_turns").default(2).notNull(),
    keepTailTurns: integer("keep_tail_turns").default(16).notNull(),
    isDefault: boolean("is_default").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [uniqueIndex("turn_guard_policies_name_uidx").on(t.name)],
);

// 6. upstream_pools
export const upstreamPools = pgTable(
  "upstream_pools",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    description: text("description"),
    routingStrategy: routingStrategyEnum("routing_strategy")
      .default("weighted_rr")
      .notNull(),
    stickyTtlSeconds: integer("sticky_ttl_seconds").default(3600).notNull(),
    turnGuardPolicyId: uuid("turn_guard_policy_id").references(
      () => turnGuardPolicies.id,
      { onDelete: "set null" },
    ),
    status: poolStatusEnum("status").default("active").notNull(),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .default({})
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [uniqueIndex("upstream_pools_name_uidx").on(t.name)],
);

// 7. upstream_accounts (stores api_key_encrypted via AES-256-GCM enc:v1:...)
export const upstreamAccounts = pgTable(
  "upstream_accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    poolId: uuid("pool_id")
      .notNull()
      .references(() => upstreamPools.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    providerType: providerTypeEnum("provider_type").notNull(),
    protocol: protocolEnum("protocol").notNull(),
    baseUrl: text("base_url").notNull(),
    apiKeyEncrypted: text("api_key_encrypted").notNull(),
    proxyId: uuid("proxy_id").references(() => proxies.id, {
      onDelete: "set null",
    }),
    supportedModels: jsonb("supported_models")
      .$type<string[]>()
      .default([])
      .notNull(),
    modelAliases: jsonb("model_aliases")
      .$type<Record<string, string>>()
      .default({})
      .notNull(),
    pricingPer1mMicro: jsonb("pricing_per_1m_micro")
      .$type<Record<string, ModelPricingJson>>()
      .default({})
      .notNull(),
    extraHeaders: jsonb("extra_headers")
      .$type<Record<string, string>>()
      .default({})
      .notNull(),
    pluginConfig: jsonb("plugin_config")
      .$type<ProviderPluginConfig>()
      .default({})
      .notNull(),
    weight: integer("weight").default(100).notNull(),
    priority: integer("priority").default(100).notNull(),
    status: accountStatusEnum("status").default("active").notNull(),
    balanceMicro: bigint("balance_micro", { mode: "bigint" }),
    lowBalanceThresholdMicro: bigint("low_balance_threshold_micro", {
      mode: "bigint",
    }),
    circuitOpenUntil: timestamp("circuit_open_until", { withTimezone: true }),
    lastCheckinAt: timestamp("last_checkin_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("upstream_accounts_pool_idx").on(t.poolId),
    index("upstream_accounts_status_idx").on(t.status),
  ],
);

// 8. virtual_keys
export const virtualKeys = pgTable(
  "virtual_keys",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    keyHash: text("key_hash").notNull(),
    status: vkeyStatusEnum("status").default("active").notNull(),
    /** null or 0 means unlimited per-key spend cap. */
    spendCapMicro: bigint("spend_cap_micro", { mode: "bigint" }),
    spentMicro: bigint("spent_micro", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    allowedModels: jsonb("allowed_models")
      .$type<string[]>()
      .default([])
      .notNull(),
    rpmLimit: integer("rpm_limit").default(60).notNull(),
    tpmLimit: integer("tpm_limit").default(100_000).notNull(),
    poolOverrideId: uuid("pool_override_id").references(() => upstreamPools.id, {
      onDelete: "set null",
    }),
    guardrailConfig: jsonb("guardrail_config")
      .$type<GuardrailConfig>()
      .default({
        enabled: false,
        block_prompt_injection: false,
        redact_pii: false,
        blocked_patterns: [],
      })
      .notNull(),
    turnGuardOverride: jsonb("turn_guard_override").$type<TurnGuardPolicy | null>(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("virtual_keys_key_hash_uidx").on(t.keyHash),
    index("virtual_keys_team_idx").on(t.teamId),
  ],
);

// 9. credit_accounts (double-entry chart of accounts; ALL balances BIGINT micro_usd)
export const creditAccounts = pgTable(
  "credit_accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    teamId: uuid("team_id").references(() => teams.id, { onDelete: "restrict" }),
    accountCode: text("account_code").notNull(),
    accountType: creditAccountTypeEnum("account_type").notNull(),
    currency: text("currency").default("USD").notNull(),
    balanceMicro: bigint("balance_micro", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    version: integer("version").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("credit_accounts_code_uidx").on(t.accountCode),
    index("credit_accounts_team_idx").on(t.teamId),
  ],
);

// 10. ledger_entries (immutable double-entry journal lines)
export const ledgerEntries = pgTable(
  "ledger_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    journalId: uuid("journal_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    lineNo: integer("line_no").notNull(),
    creditAccountId: uuid("credit_account_id")
      .notNull()
      .references(() => creditAccounts.id, { onDelete: "restrict" }),
    teamId: uuid("team_id").references(() => teams.id, { onDelete: "restrict" }),
    direction: ledgerDirectionEnum("direction").notNull(),
    amountMicro: bigint("amount_micro", { mode: "bigint" }).notNull(),
    entryType: ledgerEntryTypeEnum("entry_type").notNull(),
    referenceType: text("reference_type"),
    referenceId: text("reference_id"),
    description: text("description"),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .default({})
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("ledger_entries_idem_line_uidx").on(t.idempotencyKey, t.lineNo),
    index("ledger_entries_journal_idx").on(t.journalId),
    index("ledger_entries_team_created_idx").on(t.teamId, t.createdAt),
    index("ledger_entries_account_idx").on(t.creditAccountId),
    check("ledger_entries_amount_positive_chk", sql`${t.amountMicro} > 0`),
  ],
);

// 11. topup_orders
export const topupOrders = pgTable(
  "topup_orders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "restrict" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    provider: topupProviderEnum("provider").notNull(),
    status: topupStatusEnum("status").default("pending").notNull(),
    amountMicro: bigint("amount_micro", { mode: "bigint" }).notNull(),
    fiatCurrency: fiatCurrencyEnum("fiat_currency").notNull(),
    /** USD cents or THB satang (integer minor units). */
    fiatAmountMinor: bigint("fiat_amount_minor", { mode: "bigint" }).notNull(),
    /** Integer micro_usd per 1 THB (100 satang); null for USD orders. */
    fxRateMicroPerThb: bigint("fx_rate_micro_per_thb", { mode: "bigint" }),
    idempotencyKey: text("idempotency_key").notNull(),
    providerEventId: text("provider_event_id"),
    providerSessionId: text("provider_session_id"),
    slipReference: text("slip_reference"),
    qrPayload: text("qr_payload"),
    checkoutUrl: text("checkout_url"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .default({})
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("topup_orders_idem_uidx").on(t.idempotencyKey),
    uniqueIndex("topup_orders_provider_event_uidx").on(t.providerEventId),
    uniqueIndex("topup_orders_slip_ref_uidx").on(t.slipReference),
    index("topup_orders_team_created_idx").on(t.teamId, t.createdAt),
    check("topup_orders_amount_positive_chk", sql`${t.amountMicro} > 0`),
    check(
      "topup_orders_fiat_minor_positive_chk",
      sql`${t.fiatAmountMinor} > 0`,
    ),
  ],
);

// 12. request_logs
export const requestLogs = pgTable(
  "request_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    requestId: uuid("request_id").notNull(),
    holdId: text("hold_id"),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "restrict" }),
    virtualKeyId: uuid("virtual_key_id")
      .notNull()
      .references(() => virtualKeys.id, { onDelete: "restrict" }),
    poolId: uuid("pool_id").references(() => upstreamPools.id, {
      onDelete: "set null",
    }),
    upstreamAccountId: uuid("upstream_account_id").references(
      () => upstreamAccounts.id,
      { onDelete: "set null" },
    ),
    clientProtocol: protocolEnum("client_protocol").notNull(),
    upstreamProtocol: protocolEnum("upstream_protocol").notNull(),
    modelRequested: text("model_requested").notNull(),
    modelServed: text("model_served"),
    statusCode: integer("status_code").notNull(),
    inputTokens: integer("input_tokens").default(0).notNull(),
    cachedTokens: integer("cached_tokens").default(0).notNull(),
    outputTokens: integer("output_tokens").default(0).notNull(),
    estimatedHoldMicro: bigint("estimated_hold_micro", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    actualCostMicro: bigint("actual_cost_micro", { mode: "bigint" })
      .default(sql`0`)
      .notNull(),
    latencyMs: integer("latency_ms").default(0).notNull(),
    ttftMs: integer("ttft_ms"),
    turnGuardTriggered: boolean("turn_guard_triggered")
      .default(false)
      .notNull(),
    turnGuardTurnsBefore: integer("turn_guard_turns_before")
      .default(0)
      .notNull(),
    turnGuardTurnsAfter: integer("turn_guard_turns_after")
      .default(0)
      .notNull(),
    guardrailAction: guardrailActionEnum("guardrail_action")
      .default("none")
      .notNull(),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("request_logs_request_id_uidx").on(t.requestId),
    index("request_logs_team_created_idx").on(t.teamId, t.createdAt),
    index("request_logs_vkey_created_idx").on(t.virtualKeyId, t.createdAt),
    index("request_logs_model_created_idx").on(t.modelRequested, t.createdAt),
  ],
);

export const schema = {
  users,
  teams,
  teamMembers,
  proxies,
  turnGuardPolicies,
  upstreamPools,
  upstreamAccounts,
  virtualKeys,
  creditAccounts,
  ledgerEntries,
  topupOrders,
  requestLogs,
};
