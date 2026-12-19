import { describe, expect, test } from "bun:test";
import {
  BUDGET_CREDIT_ERROR_CODES,
  BUDGET_HOLD_ERROR_CODES,
  BUDGET_RELEASE_EXPIRED_ERROR_CODES,
  ConfigInvalidateEventSchema,
  PoolsSnapshotSchema,
  REDIS_CHANNELS,
  REDIS_CONSUMER_GROUPS,
  REDIS_STREAMS,
  RedisKeys,
  TurnGuardCompactRequestSchema,
  TurnGuardCompactResponseSchema,
  UsageStreamEventSchema,
  VirtualKeyCacheSchema,
  bigintToSafeInt,
  calculateUsageCostMicro,
  formatMicroUsd,
  loadLuaScript,
  minuteBucketFromMs,
  parseBudgetCreditResult,
  parseBudgetHoldResult,
  parseBudgetReleaseExpiredResult,
  parseBudgetSettleResult,
  parseMicroUsd,
  thbSatangToMicroUsd,
  usdCentsToMicroUsd,
} from "./index";

describe("integer micro_usd math", () => {
  test("calculateUsageCostMicro computes exact uncached + cached + output with ceil rounding", () => {
    const pricing = {
      input: 3_000_000n, // $3 / 1M
      cachedInput: 300_000n, // $0.30 / 1M
      output: 15_000_000n, // $15 / 1M
    };
    const cost = calculateUsageCostMicro(
      { inputTokens: 1000n, cachedTokens: 400n, outputTokens: 200n },
      pricing,
    );
    // (600 * 3_000_000 + 400 * 300_000 + 200 * 15_000_000) / 1_000_000
    // = (1_800_000_000 + 120_000_000 + 3_000_000_000) / 1_000_000 = 4_920 micro_usd
    expect(cost).toBe(4_920n);
  });

  test("calculateUsageCostMicro rounds tiny non-zero calls up to 1 micro_usd on ceil and 0 on floor", () => {
    const pricing = { input: 100_000n, cachedInput: 50_000n, output: 200_000n };
    expect(
      calculateUsageCostMicro(
        { inputTokens: 1n, cachedTokens: 0n, outputTokens: 0n },
        pricing,
        "ceil",
      ),
    ).toBe(1n);
    expect(
      calculateUsageCostMicro(
        { inputTokens: 1n, cachedTokens: 0n, outputTokens: 0n },
        pricing,
        "floor",
      ),
    ).toBe(0n);
    expect(
      calculateUsageCostMicro(
        { inputTokens: 0n, cachedTokens: 0n, outputTokens: 0n },
        pricing,
      ),
    ).toBe(0n);
  });

  test("thbSatangToMicroUsd uses zero-float floor division", () => {
    // 350.00 THB (35000 satang) at 28500 micro_usd/THB -> 9_975_000 micro_usd
    expect(thbSatangToMicroUsd(35_000n, 28_500n)).toBe(9_975_000n);
    // 1 satang at 28575 micro_usd/THB -> floor(285.75) = 285 micro_usd
    expect(thbSatangToMicroUsd(1n, 28_575n)).toBe(285n);
  });

  test("usdCentsToMicroUsd, formatMicroUsd, parseMicroUsd, bigintToSafeInt", () => {
    expect(usdCentsToMicroUsd(100n)).toBe(1_000_000n);
    expect(formatMicroUsd(1_234_567n)).toBe("$1.234567");
    expect(formatMicroUsd(-500n)).toBe("-$0.000500");
    expect(
      formatMicroUsd(5_000_000n, { trimTrailingZeros: true, minDecimals: 2 }),
    ).toBe("$5.00");
    expect(parseMicroUsd("-42000")).toBe(-42_000n);
    expect(() => parseMicroUsd("12.34")).toThrow();
    expect(bigintToSafeInt(1_000_000n)).toBe(1_000_000);
    expect(() => bigintToSafeInt(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).toThrow();
  });
});

describe("Redis key builders & Zod contracts", () => {
  test("key namespaces match CONTRACTS.md", () => {
    expect(RedisKeys.vkey("abc")).toBe("gw:vkey:abc");
    expect(RedisKeys.teamBalance("t1")).toBe("gw:bal:t1");
    expect(RedisKeys.keySpend("k1")).toBe("gw:key_spend:k1");
    expect(RedisKeys.hold("h1")).toBe("gw:hold:h1");
    expect(RedisKeys.holdsExpiring()).toBe("gw:holds:expiring");
    expect(RedisKeys.rateLimitRpm("k1", 10)).toBe("gw:rl:rpm:k1:10");
    expect(RedisKeys.rateLimitTpm("k1", 10)).toBe("gw:rl:tpm:k1:10");
    expect(RedisKeys.poolsSnapshot()).toBe("gw:pools:snapshot");
    expect(RedisKeys.accountAvailability("a1")).toBe("gw:account:avail:a1");
    expect(RedisKeys.sticky("s1")).toBe("gw:sticky:s1");
    expect(minuteBucketFromMs(125_000)).toBe(2);
    expect(REDIS_CHANNELS.CONFIG_INVALIDATE).toBe("gateway:config:invalidate");
    expect(REDIS_STREAMS.USAGE_EVENTS).toBe("gateway:usage:events");
    expect(REDIS_CONSUMER_GROUPS.BILLING_WORKERS).toBe("billing-workers");
  });

  test("Zod schemas accept valid contract payloads", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const teamId = "22222222-2222-4222-8222-222222222222";
    const poolId = "33333333-3333-4333-8333-333333333333";
    const acctId = "44444444-4444-4444-8444-444444444444";

    expect(
      VirtualKeyCacheSchema.parse({
        id,
        team_id: teamId,
        status: "active",
        spend_cap_micro: null,
        allowed_models: ["gpt-4o"],
        rpm_limit: 60,
        tpm_limit: 100_000,
        pool_override_id: null,
        guardrail_config: { enabled: false },
        turn_guard_override: null,
        expires_at_ms: null,
      }).status,
    ).toBe("active");

    expect(
      ConfigInvalidateEventSchema.parse({
        event: "pool_updated",
        entity_id: poolId,
        version: 1,
        ts_ms: 1766130000000,
      }).event,
    ).toBe("pool_updated");

    expect(
      UsageStreamEventSchema.parse({
        request_id: id,
        hold_id: id,
        team_id: teamId,
        virtual_key_id: id,
        pool_id: poolId,
        upstream_account_id: acctId,
        client_protocol: "openai_chat",
        upstream_protocol: "anthropic_messages",
        model_requested: "claude-sonnet-4",
        model_served: "claude-sonnet-4",
        status_code: "200",
        input_tokens: "100",
        cached_tokens: "20",
        output_tokens: "50",
        estimated_hold_micro: "5000",
        actual_cost_micro: "1200",
        latency_ms: "420",
        ttft_ms: "110",
        turn_guard_triggered: "false",
        turn_guard_turns_before: "4",
        turn_guard_turns_after: "4",
        guardrail_action: "allow",
        error_code: "",
        created_at_ms: "1766130000000",
      }).status_code,
    ).toBe("200");

    expect(
      PoolsSnapshotSchema.parse({
        version: 1,
        generated_at_ms: 1766130000000,
        pools: [
          {
            id: poolId,
            name: "default-pool",
            routing_strategy: "weighted_rr",
            sticky_ttl_seconds: 3600,
            turn_guard_policy: null,
            accounts: [
              {
                id: acctId,
                name: "openai-main",
                provider_type: "openai",
                protocol: "openai_chat",
                base_url: "https://api.openai.com",
                api_key: "sk-test",
                proxy_url: null,
                supported_models: ["gpt-4o"],
                model_aliases: {},
                pricing_per_1m_micro: {
                  "gpt-4o": {
                    input: 2_500_000,
                    cached_input: 1_250_000,
                    output: 10_000_000,
                  },
                },
                extra_headers: {},
                plugin_config: {},
                weight: 100,
                priority: 100,
                status: "active",
                balance_micro: null,
                low_balance_threshold_micro: null,
                circuit_open_until_ms: null,
              },
            ],
          },
        ],
      }).pools.length,
    ).toBe(1);

    const tgReq = TurnGuardCompactRequestSchema.parse({
      protocol: "anthropic_messages",
      policy: { enabled: true, max_turns: 20, strategy: "head_tail" },
      payload: { messages: [] },
    });
    expect(tgReq.policy.max_turns).toBe(20);
    expect(
      TurnGuardCompactResponseSchema.parse({
        protocol: "anthropic_messages",
        payload: { messages: [] },
        compacted: false,
        strategy_used: "none",
        turns_before: 0,
        turns_after: 0,
        estimated_tokens_before: 0,
        estimated_tokens_after: 0,
        warnings: [],
      }).compacted,
    ).toBe(false);
  });
});

describe("Lua script loader & result parsers", () => {
  test("budget_hold.lua loads and contains all required error codes and guards", () => {
    const src = loadLuaScript("budget_hold");
    for (const code of BUDGET_HOLD_ERROR_CODES) {
      expect(src).toContain(code);
    }
    expect(src).toContain("string.format(\"%.0f\"");
    expect(parseBudgetHoldResult([1, "OK", "950000"])).toEqual({
      ok: true,
      code: "OK",
      remainingAvailableMicro: 950_000n,
    });
    expect(parseBudgetHoldResult([0, "RPM_EXCEEDED", "60/60"])).toEqual({
      ok: false,
      code: "RPM_EXCEEDED",
      detail: "60/60",
    });
  });

  test("budget_settle.lua loads, deletes hold first, removes expiring entry, and parses overshoot", () => {
    const src = loadLuaScript("budget_settle");
    expect(src).toContain("redis.call(\"DEL\", KEYS[1])");
    expect(src).toContain("ZREM");
    expect(src).toContain("HOLD_NOT_FOUND");
    expect(src).toContain("HOLD_MISMATCH");
    expect(src).toContain("9007199254740991");
    expect(src).toContain("math.huge");
    expect(parseBudgetSettleResult([1, "OK", "-200", "-700", "200"])).toEqual({
      ok: true,
      code: "OK",
      newAvailableMicro: -200n,
      deltaMicro: -700n,
      overshootMicro: 200n,
    });
  });

  test("budget_release_expired.lua loads, guards safe integers, and parses results", () => {
    const src = loadLuaScript("budget_release_expired");
    for (const code of BUDGET_RELEASE_EXPIRED_ERROR_CODES) {
      expect(src).toContain(code);
    }
    expect(src).toContain("ZSCORE");
    expect(src).toContain("ZREM");
    expect(src).toContain("redis.call(\"DEL\", hold_key)");
    expect(src).toContain("9007199254740991");
    expect(src).toContain("math.huge");
    expect(parseBudgetReleaseExpiredResult([1, "RELEASED", "5000", "15000"])).toEqual({
      ok: true,
      code: "RELEASED",
      releasedMicro: 5_000n,
      newAvailableMicro: 15_000n,
    });
    expect(
      parseBudgetReleaseExpiredResult([0, "NOT_EXPIRED", "1766130300000"]),
    ).toEqual({
      ok: false,
      code: "NOT_EXPIRED",
      detail: "1766130300000",
    });
    expect(
      parseBudgetReleaseExpiredResult([
        0,
        "HOLD_NOT_FOUND",
        "cleaned stale expiring member",
      ]),
    ).toEqual({
      ok: false,
      code: "HOLD_NOT_FOUND",
      detail: "cleaned stale expiring member",
    });
    expect(parseBudgetReleaseExpiredResult("unexpected")).toEqual({
      ok: false,
      code: "INVALID_RESPONSE",
      detail: "unexpected",
    });
  });

  test("budget_credit.lua loads, guards safe integers, and parses results", () => {
    const src = loadLuaScript("budget_credit");
    for (const code of BUDGET_CREDIT_ERROR_CODES) {
      expect(src).toContain(code);
    }
    expect(src).toContain("CREDITED");
    expect(src).toContain("INITIALIZED");
    expect(src).toContain("EXISTS");
    expect(src).toContain("9007199254740991");
    expect(src).toContain("math.huge");
    expect(src).toContain("^%d+$");
    expect(src).toContain("^-?%d+$");
    expect(parseBudgetCreditResult([1, "CREDITED", "15000", "3"])).toEqual({
      ok: true,
      code: "CREDITED",
      availableMicro: 15_000n,
      version: 3,
    });
    expect(parseBudgetCreditResult([1, "INITIALIZED", "-500", "1"])).toEqual({
      ok: true,
      code: "INITIALIZED",
      availableMicro: -500n,
      version: 1,
    });
    expect(parseBudgetCreditResult([1, "EXISTS", "10000", "2"])).toEqual({
      ok: true,
      code: "EXISTS",
      availableMicro: 10_000n,
      version: 2,
    });
    expect(
      parseBudgetCreditResult([
        0,
        "OVERFLOW",
        "available_micro would exceed safe 53-bit int",
      ]),
    ).toEqual({
      ok: false,
      code: "OVERFLOW",
      detail: "available_micro would exceed safe 53-bit int",
    });
    expect(
      parseBudgetCreditResult([
        0,
        "INVALID_ARGUMENT",
        "delta_micro must be non-negative safe integer",
      ]),
    ).toEqual({
      ok: false,
      code: "INVALID_ARGUMENT",
      detail: "delta_micro must be non-negative safe integer",
    });
    expect(parseBudgetCreditResult("unexpected")).toEqual({
      ok: false,
      code: "INVALID_RESPONSE",
      detail: "unexpected",
    });
  });

  test("all four Lua scripts enforce 53-bit safe integer and non-finite guards", () => {
    for (const name of [
      "budget_hold",
      "budget_settle",
      "budget_release_expired",
      "budget_credit",
    ] as const) {
      const src = loadLuaScript(name);
      expect(src).toContain("9007199254740991");
      expect(src).toContain("math.huge");
      expect(src).toContain("^%d+$");
    }
    const holdSrc = loadLuaScript("budget_hold");
    expect(holdSrc).toContain("ZADD");
    expect(holdSrc).toContain("expires_at_ms");
    expect(holdSrc).toContain("hold_ttl * 2");
    expect(holdSrc).toContain("hold_ttl * 1000");
    expect(holdSrc).toContain("MAX_SAFE_INT - hold_ttl_ms");
  });
});
