CREATE TYPE "public"."account_status" AS ENUM('active', 'cooldown', 'low_balance', 'disabled');--> statement-breakpoint
CREATE TYPE "public"."credit_account_type" AS ENUM('asset_clearing', 'team_liability', 'usage_revenue', 'promo_expense', 'adjustment');--> statement-breakpoint
CREATE TYPE "public"."fiat_currency" AS ENUM('USD', 'THB');--> statement-breakpoint
CREATE TYPE "public"."guardrail_action" AS ENUM('allow', 'block', 'redact', 'none');--> statement-breakpoint
CREATE TYPE "public"."ledger_direction" AS ENUM('debit', 'credit');--> statement-breakpoint
CREATE TYPE "public"."ledger_entry_type" AS ENUM('topup', 'usage_charge', 'refund', 'adjustment', 'promo');--> statement-breakpoint
CREATE TYPE "public"."pool_status" AS ENUM('active', 'disabled');--> statement-breakpoint
CREATE TYPE "public"."protocol" AS ENUM('openai_chat', 'openai_responses', 'anthropic_messages');--> statement-breakpoint
CREATE TYPE "public"."provider_type" AS ENUM('openai', 'anthropic', 'openai_compatible', 'relay');--> statement-breakpoint
CREATE TYPE "public"."proxy_protocol" AS ENUM('http', 'https', 'socks5', 'socks5h');--> statement-breakpoint
CREATE TYPE "public"."proxy_status" AS ENUM('active', 'degraded', 'disabled');--> statement-breakpoint
CREATE TYPE "public"."routing_strategy" AS ENUM('weighted_rr', 'least_latency', 'priority_failover', 'sticky_hash');--> statement-breakpoint
CREATE TYPE "public"."team_role" AS ENUM('owner', 'admin', 'member', 'viewer');--> statement-breakpoint
CREATE TYPE "public"."team_status" AS ENUM('active', 'suspended');--> statement-breakpoint
CREATE TYPE "public"."topup_provider" AS ENUM('stripe', 'promptpay');--> statement-breakpoint
CREATE TYPE "public"."topup_status" AS ENUM('pending', 'completed', 'failed', 'expired');--> statement-breakpoint
CREATE TYPE "public"."turn_guard_strategy" AS ENUM('sliding_window', 'head_tail', 'summarize_stub');--> statement-breakpoint
CREATE TYPE "public"."vkey_status" AS ENUM('active', 'disabled', 'revoked');--> statement-breakpoint
CREATE TABLE "credit_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_id" uuid,
	"account_code" text NOT NULL,
	"account_type" "credit_account_type" NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"balance_micro" bigint DEFAULT 0 NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ledger_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"journal_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"line_no" integer NOT NULL,
	"credit_account_id" uuid NOT NULL,
	"team_id" uuid,
	"direction" "ledger_direction" NOT NULL,
	"amount_micro" bigint NOT NULL,
	"entry_type" "ledger_entry_type" NOT NULL,
	"reference_type" text,
	"reference_id" text,
	"description" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_entries_amount_positive_chk" CHECK ("ledger_entries"."amount_micro" > 0)
);
--> statement-breakpoint
CREATE TABLE "proxies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"protocol" "proxy_protocol" NOT NULL,
	"host" text NOT NULL,
	"port" integer NOT NULL,
	"username" text,
	"password_encrypted" text,
	"region" text,
	"status" "proxy_status" DEFAULT 'active' NOT NULL,
	"last_checked_at" timestamp with time zone,
	"latency_ms" integer,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "request_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"hold_id" text,
	"team_id" uuid NOT NULL,
	"virtual_key_id" uuid NOT NULL,
	"pool_id" uuid,
	"upstream_account_id" uuid,
	"client_protocol" "protocol" NOT NULL,
	"upstream_protocol" "protocol" NOT NULL,
	"model_requested" text NOT NULL,
	"model_served" text,
	"status_code" integer NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"cached_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"estimated_hold_micro" bigint DEFAULT 0 NOT NULL,
	"actual_cost_micro" bigint DEFAULT 0 NOT NULL,
	"latency_ms" integer DEFAULT 0 NOT NULL,
	"ttft_ms" integer,
	"turn_guard_triggered" boolean DEFAULT false NOT NULL,
	"turn_guard_turns_before" integer DEFAULT 0 NOT NULL,
	"turn_guard_turns_after" integer DEFAULT 0 NOT NULL,
	"guardrail_action" "guardrail_action" DEFAULT 'none' NOT NULL,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "team_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "team_role" DEFAULT 'member' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "teams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"status" "team_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "topup_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_id" uuid NOT NULL,
	"user_id" uuid,
	"provider" "topup_provider" NOT NULL,
	"status" "topup_status" DEFAULT 'pending' NOT NULL,
	"amount_micro" bigint NOT NULL,
	"fiat_currency" "fiat_currency" NOT NULL,
	"fiat_amount_minor" bigint NOT NULL,
	"fx_rate_micro_per_thb" bigint,
	"idempotency_key" text NOT NULL,
	"provider_event_id" text,
	"provider_session_id" text,
	"slip_reference" text,
	"qr_payload" text,
	"checkout_url" text,
	"expires_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "topup_orders_amount_positive_chk" CHECK ("topup_orders"."amount_micro" > 0),
	CONSTRAINT "topup_orders_fiat_minor_positive_chk" CHECK ("topup_orders"."fiat_amount_minor" > 0)
);
--> statement-breakpoint
CREATE TABLE "turn_guard_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"max_turns" integer DEFAULT 40 NOT NULL,
	"max_input_tokens" integer DEFAULT 120000 NOT NULL,
	"strategy" "turn_guard_strategy" DEFAULT 'head_tail' NOT NULL,
	"preserve_system_messages" boolean DEFAULT true NOT NULL,
	"preserve_tool_pairs" boolean DEFAULT true NOT NULL,
	"keep_head_turns" integer DEFAULT 2 NOT NULL,
	"keep_tail_turns" integer DEFAULT 16 NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "upstream_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"pool_id" uuid NOT NULL,
	"name" text NOT NULL,
	"provider_type" "provider_type" NOT NULL,
	"protocol" "protocol" NOT NULL,
	"base_url" text NOT NULL,
	"api_key_encrypted" text NOT NULL,
	"proxy_id" uuid,
	"supported_models" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"model_aliases" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"pricing_per_1m_micro" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"extra_headers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"plugin_config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"weight" integer DEFAULT 100 NOT NULL,
	"priority" integer DEFAULT 100 NOT NULL,
	"status" "account_status" DEFAULT 'active' NOT NULL,
	"balance_micro" bigint,
	"low_balance_threshold_micro" bigint,
	"circuit_open_until" timestamp with time zone,
	"last_checkin_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "upstream_pools" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"routing_strategy" "routing_strategy" DEFAULT 'weighted_rr' NOT NULL,
	"sticky_ttl_seconds" integer DEFAULT 3600 NOT NULL,
	"turn_guard_policy_id" uuid,
	"status" "pool_status" DEFAULT 'active' NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"password_hash" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "virtual_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_id" uuid NOT NULL,
	"name" text NOT NULL,
	"key_prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"status" "vkey_status" DEFAULT 'active' NOT NULL,
	"spend_cap_micro" bigint,
	"spent_micro" bigint DEFAULT 0 NOT NULL,
	"allowed_models" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"rpm_limit" integer DEFAULT 60 NOT NULL,
	"tpm_limit" integer DEFAULT 100000 NOT NULL,
	"pool_override_id" uuid,
	"guardrail_config" jsonb DEFAULT '{"enabled":false,"block_prompt_injection":false,"redact_pii":false,"blocked_patterns":[]}'::jsonb NOT NULL,
	"turn_guard_override" jsonb,
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD CONSTRAINT "credit_accounts_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_credit_account_id_credit_accounts_id_fk" FOREIGN KEY ("credit_account_id") REFERENCES "public"."credit_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_logs" ADD CONSTRAINT "request_logs_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_logs" ADD CONSTRAINT "request_logs_virtual_key_id_virtual_keys_id_fk" FOREIGN KEY ("virtual_key_id") REFERENCES "public"."virtual_keys"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_logs" ADD CONSTRAINT "request_logs_pool_id_upstream_pools_id_fk" FOREIGN KEY ("pool_id") REFERENCES "public"."upstream_pools"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "request_logs" ADD CONSTRAINT "request_logs_upstream_account_id_upstream_accounts_id_fk" FOREIGN KEY ("upstream_account_id") REFERENCES "public"."upstream_accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topup_orders" ADD CONSTRAINT "topup_orders_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "topup_orders" ADD CONSTRAINT "topup_orders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upstream_accounts" ADD CONSTRAINT "upstream_accounts_pool_id_upstream_pools_id_fk" FOREIGN KEY ("pool_id") REFERENCES "public"."upstream_pools"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upstream_accounts" ADD CONSTRAINT "upstream_accounts_proxy_id_proxies_id_fk" FOREIGN KEY ("proxy_id") REFERENCES "public"."proxies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "upstream_pools" ADD CONSTRAINT "upstream_pools_turn_guard_policy_id_turn_guard_policies_id_fk" FOREIGN KEY ("turn_guard_policy_id") REFERENCES "public"."turn_guard_policies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "virtual_keys" ADD CONSTRAINT "virtual_keys_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "virtual_keys" ADD CONSTRAINT "virtual_keys_pool_override_id_upstream_pools_id_fk" FOREIGN KEY ("pool_override_id") REFERENCES "public"."upstream_pools"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "virtual_keys" ADD CONSTRAINT "virtual_keys_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "credit_accounts_code_uidx" ON "credit_accounts" USING btree ("account_code");--> statement-breakpoint
CREATE INDEX "credit_accounts_team_idx" ON "credit_accounts" USING btree ("team_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_entries_idem_line_uidx" ON "ledger_entries" USING btree ("idempotency_key","line_no");--> statement-breakpoint
CREATE INDEX "ledger_entries_journal_idx" ON "ledger_entries" USING btree ("journal_id");--> statement-breakpoint
CREATE INDEX "ledger_entries_team_created_idx" ON "ledger_entries" USING btree ("team_id","created_at");--> statement-breakpoint
CREATE INDEX "ledger_entries_account_idx" ON "ledger_entries" USING btree ("credit_account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "proxies_name_uidx" ON "proxies" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "request_logs_request_id_uidx" ON "request_logs" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "request_logs_team_created_idx" ON "request_logs" USING btree ("team_id","created_at");--> statement-breakpoint
CREATE INDEX "request_logs_vkey_created_idx" ON "request_logs" USING btree ("virtual_key_id","created_at");--> statement-breakpoint
CREATE INDEX "request_logs_model_created_idx" ON "request_logs" USING btree ("model_requested","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "team_members_team_user_uidx" ON "team_members" USING btree ("team_id","user_id");--> statement-breakpoint
CREATE INDEX "team_members_user_idx" ON "team_members" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "teams_slug_uidx" ON "teams" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "topup_orders_idem_uidx" ON "topup_orders" USING btree ("idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "topup_orders_provider_event_uidx" ON "topup_orders" USING btree ("provider_event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "topup_orders_slip_ref_uidx" ON "topup_orders" USING btree ("slip_reference");--> statement-breakpoint
CREATE INDEX "topup_orders_team_created_idx" ON "topup_orders" USING btree ("team_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "turn_guard_policies_name_uidx" ON "turn_guard_policies" USING btree ("name");--> statement-breakpoint
CREATE INDEX "upstream_accounts_pool_idx" ON "upstream_accounts" USING btree ("pool_id");--> statement-breakpoint
CREATE INDEX "upstream_accounts_status_idx" ON "upstream_accounts" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "upstream_pools_name_uidx" ON "upstream_pools" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_uidx" ON "users" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "virtual_keys_key_hash_uidx" ON "virtual_keys" USING btree ("key_hash");--> statement-breakpoint
CREATE INDEX "virtual_keys_team_idx" ON "virtual_keys" USING btree ("team_id");