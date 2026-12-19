import type Redis from "ioredis";
import {
  calculateUsageCostMicro,
  loadLuaScript,
  parseBudgetCreditResult,
  parseBudgetSettleResult,
  parseMicroUsd,
  REDIS_CONSUMER_GROUPS,
  REDIS_STREAMS,
  RedisKeys,
  SYSTEM_ACCOUNT_CODES,
  teamLiabilityAccountCode,
  UsageStreamEventSchema,
  type ModelPricingMicro,
  type UsageStreamEvent,
} from "@gateway/shared-types";
import {
  postDoubleEntryJournal,
  type createDb,
  type Database,
} from "@gateway/db";
import { createMaskedLogger, type PluginLogger } from "./plugins/types";

type SqlClient = ReturnType<typeof createDb>["client"];

export interface StreamMessage {
  id: string;
  fields: Record<string, string>;
  deliveryCount?: number;
}

export interface UsageStreamRedisClient {
  ensureGroup(stream: string, group: string): Promise<void>;
  readGroup(
    stream: string,
    group: string,
    consumer: string,
    count: number,
    blockMs: number,
  ): Promise<StreamMessage[]>;
  claimStalePending(
    stream: string,
    group: string,
    consumer: string,
    minIdleMs: number,
    count: number,
  ): Promise<StreamMessage[]>;
  ack(stream: string, group: string, id: string): Promise<void>;
  sendToDlq?(stream: string, fields: Record<string, string>): Promise<void>;
  settleHold(params: {
    holdId: string;
    teamId: string;
    virtualKeyId: string;
    actualCostMicro: bigint;
  }): Promise<{ ok: boolean; code: string }>;
  syncTeamBalance(teamId: string, ledgerBalanceMicro: bigint): Promise<void>;
  adjustTeamBalanceDelta?(teamId: string, deltaMicro: bigint): Promise<void>;
}

export interface RecordUsageInput {
  event: UsageStreamEvent;
  actualCostMicro: bigint;
  estimatedHoldMicro: bigint;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  statusCode: number;
  latencyMs: number;
  ttftMs: number | null;
  turnsBefore: number;
  turnsAfter: number;
  createdAt: Date;
}

export interface RecordUsageResult {
  requestLogInserted: boolean;
  ledgerDuplicate: boolean;
  journalId: string | null;
  teamBalanceMicro: bigint | null;
}

export interface UsageBillingRepository {
  recordUsageAndBill(input: RecordUsageInput): Promise<RecordUsageResult>;
  getPricingForModel?(
    upstreamAccountId: string,
    model: string,
  ): Promise<ModelPricingMicro | null>;
}

export interface ProcessMessageOutcome {
  id: string;
  requestId: string | null;
  status: "processed" | "duplicate" | "dlq" | "retry";
  actualCostMicro: bigint;
  requestLogInserted: boolean;
  ledgerPosted: boolean;
  holdSettleCode: string | null;
  error?: string;
}

export interface UsageStreamConsumerOptions {
  redis: UsageStreamRedisClient;
  repo: UsageBillingRepository;
  stream?: string;
  dlqStream?: string;
  consumerGroup?: string;
  consumerName?: string;
  batchSize?: number;
  blockMs?: number;
  claimIdleMs?: number;
  maxDeliveryAttempts?: number;
  logger?: PluginLogger;
}

const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_BLOCK_MS = 2_000;
const DEFAULT_CLAIM_IDLE_MS = 30_000;
const DEFAULT_MAX_DELIVERY_ATTEMPTS = 5;

/**
 * Identifies non-transient PostgreSQL SQLSTATE errors (data exceptions 22xxx and
 * integrity constraint violations 23xxx, excluding idempotent unique violation 23505)
 * by inspecting err and nested .cause links up to depth 4.
 */
export function isNonTransientPostgresError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth <= 4 && current !== null && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && (code.startsWith("22") || code.startsWith("23"))) {
      return code !== "23505";
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function parseFlatStreamFields(raw: string[]): Record<string, string> {
  const fields: Record<string, string> = {};
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const key = raw[i];
    const value = raw[i + 1];
    if (key !== undefined && value !== undefined) {
      fields[key] = value;
    }
  }
  return fields;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}

/**
 * Atomically adjusts an existing team balance hash by a signed safe 53-bit integer delta.
 * No-ops when the balance key/field is missing or when delta is zero.
 */
const ADJUST_TEAM_BALANCE_DELTA_LUA = `
local MAX_SAFE_INT = 9007199254740991

local function fmt_int(n)
  if n == 0 then
    return "0"
  end
  return string.format("%.0f", n)
end

local function parse_signed_safe_int(raw)
  if type(raw) ~= "string" or raw:match("^-?%d+$") == nil then
    return nil
  end
  local n = tonumber(raw)
  if n == nil or n ~= n or n == math.huge or n == -math.huge then
    return nil
  end
  if n < -MAX_SAFE_INT or n > MAX_SAFE_INT or math.floor(n) ~= n then
    return nil
  end
  if n == 0 then
    return 0
  end
  return n
end

local bal_key = KEYS[1] or ""
if bal_key == "" then
  return { 0, "INVALID_ARGUMENT", "balance key required" }
end

local delta = parse_signed_safe_int(ARGV[1])
if delta == nil then
  return { 0, "INVALID_ARGUMENT", "delta_micro must be signed safe integer" }
end

if delta == 0 then
  return { 1, "NOOP" }
end

local cur_avail_raw = redis.call("HGET", bal_key, "available_micro")
if redis.call("EXISTS", bal_key) ~= 1 or cur_avail_raw == false then
  return { 1, "MISSING" }
end

local cur_avail = parse_signed_safe_int(cur_avail_raw)
if cur_avail == nil then
  return { 0, "INVALID_ARGUMENT", "stored available_micro must be signed safe integer" }
end

if delta > 0 and cur_avail > MAX_SAFE_INT - delta then
  return { 0, "OVERFLOW", "available_micro would exceed safe 53-bit int" }
end
if delta < 0 and cur_avail < -MAX_SAFE_INT - delta then
  return { 0, "OVERFLOW", "available_micro would underflow safe 53-bit int" }
end

local new_avail = redis.call("HINCRBY", bal_key, "available_micro", fmt_int(delta))
local new_ver = redis.call("HINCRBY", bal_key, "version", 1)
return { 1, "ADJUSTED", fmt_int(new_avail), fmt_int(new_ver) }
`;

export function createRedisUsageStreamClient(
  redis: Redis,
): UsageStreamRedisClient {
  const settleScript = loadLuaScript("budget_settle");
  const creditScript = loadLuaScript("budget_credit");

  return {
    async ensureGroup(stream, group) {
      try {
        await redis.xgroup("CREATE", stream, group, "0", "MKSTREAM");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("BUSYGROUP")) {
          throw err;
        }
      }
    },

    async readGroup(stream, group, consumer, count, blockMs) {
      const res = (await redis.call(
        "XREADGROUP",
        "GROUP",
        group,
        consumer,
        "COUNT",
        String(count),
        "BLOCK",
        String(blockMs),
        "STREAMS",
        stream,
        ">",
      )) as Array<[string, Array<[string, string[]]>]> | null;

      if (!res || res.length === 0) {
        return [];
      }
      const entries = res[0]?.[1] ?? [];
      return entries.map(([id, flat]) => ({
        id,
        fields: parseFlatStreamFields(flat),
      }));
    },

    async claimStalePending(stream, group, consumer, minIdleMs, count) {
      const pending = (await redis.call(
        "XPENDING",
        stream,
        group,
        "-",
        "+",
        String(count),
      )) as Array<[string, string, number, number]> | null;

      if (!pending || pending.length === 0) {
        return [];
      }

      const deliveryCounts = new Map<string, number>();
      const staleIds: string[] = [];
      for (const entry of pending) {
        if (Number(entry[2]) >= minIdleMs) {
          staleIds.push(entry[0]);
          const count = Number(entry[3]);
          if (Number.isFinite(count) && count >= 0) {
            deliveryCounts.set(entry[0], count);
          }
        }
      }
      if (staleIds.length === 0) {
        return [];
      }

      const claimed = (await redis.call(
        "XCLAIM",
        stream,
        group,
        consumer,
        String(minIdleMs),
        ...staleIds,
      )) as Array<[string, string[]] | null> | null;

      if (!claimed || claimed.length === 0) {
        return [];
      }

      const out: StreamMessage[] = [];
      for (const item of claimed) {
        if (item && item[0] && Array.isArray(item[1])) {
          out.push({
            id: item[0],
            fields: parseFlatStreamFields(item[1]),
            deliveryCount: deliveryCounts.get(item[0]),
          });
        }
      }
      return out;
    },

    async ack(stream, group, id) {
      await redis.xack(stream, group, id);
    },

    async sendToDlq(dlqStream, fields) {
      const flat: string[] = [];
      for (const [k, v] of Object.entries(fields)) {
        flat.push(k, v);
      }
      await redis.xadd(dlqStream, "*", ...flat);
    },

    async settleHold({ holdId, teamId, virtualKeyId, actualCostMicro }) {
      const raw = await redis.eval(
        settleScript,
        4,
        RedisKeys.hold(holdId),
        RedisKeys.teamBalance(teamId),
        RedisKeys.keySpend(virtualKeyId),
        RedisKeys.holdsExpiring(),
        actualCostMicro.toString(),
        teamId,
        virtualKeyId,
        holdId,
      );
      const parsed = parseBudgetSettleResult(raw);
      return { ok: parsed.ok, code: parsed.code };
    },

    async syncTeamBalance(teamId, ledgerBalanceMicro) {
      const raw = await redis.eval(
        creditScript,
        1,
        RedisKeys.teamBalance(teamId),
        "0",
        ledgerBalanceMicro.toString(),
      );
      const parsed = parseBudgetCreditResult(raw);
      if (!parsed.ok) {
        throw new Error(
          `budget_credit failed for team ${teamId}: ${parsed.code} (${parsed.detail})`,
        );
      }
    },

    async adjustTeamBalanceDelta(teamId, deltaMicro) {
      if (deltaMicro === 0n) {
        return;
      }
      const raw = await redis.eval(
        ADJUST_TEAM_BALANCE_DELTA_LUA,
        1,
        RedisKeys.teamBalance(teamId),
        deltaMicro.toString(),
      );
      if (!Array.isArray(raw) || Number(raw[0]) !== 1) {
        const code = Array.isArray(raw) ? String(raw[1] ?? "ERROR") : "INVALID_RESPONSE";
        const detail = Array.isArray(raw) ? String(raw[2] ?? "") : String(raw);
        throw new Error(
          `adjustTeamBalanceDelta failed for team ${teamId}: ${code} (${detail})`,
        );
      }
    },
  };
}

async function ensureCreditAccountId(
  sqlClient: SqlClient,
  accountCode: string,
  accountType: "team_liability" | "usage_revenue",
  teamId: string | null,
): Promise<string> {
  const existing = await sqlClient<Array<{ id: string }>>`
    SELECT id FROM credit_accounts WHERE account_code = ${accountCode} LIMIT 1
  `;
  if (existing.length > 0) {
    return existing[0]!.id;
  }

  await sqlClient`
    INSERT INTO credit_accounts (team_id, account_code, account_type, currency, balance_micro)
    VALUES (${teamId}, ${accountCode}, ${accountType}, 'USD', 0)
    ON CONFLICT (account_code) DO NOTHING
  `;

  const created = await sqlClient<Array<{ id: string }>>`
    SELECT id FROM credit_accounts WHERE account_code = ${accountCode} LIMIT 1
  `;
  if (created.length === 0) {
    throw new Error(`Failed to resolve credit account: ${accountCode}`);
  }
  return created[0]!.id;
}

export function createPostgresUsageRepository(
  db: Database,
  sqlClient: SqlClient,
): UsageBillingRepository {
  return {
    async recordUsageAndBill(input: RecordUsageInput): Promise<RecordUsageResult> {
      const { event, actualCostMicro } = input;
      const poolId = event.pool_id && isUuid(event.pool_id) ? event.pool_id : null;
      const upstreamAccountId =
        event.upstream_account_id && isUuid(event.upstream_account_id)
          ? event.upstream_account_id
          : null;

      const inserted = await sqlClient<Array<{ id: string }>>`
        INSERT INTO request_logs (
          request_id,
          hold_id,
          team_id,
          virtual_key_id,
          pool_id,
          upstream_account_id,
          client_protocol,
          upstream_protocol,
          model_requested,
          model_served,
          status_code,
          input_tokens,
          cached_tokens,
          output_tokens,
          estimated_hold_micro,
          actual_cost_micro,
          latency_ms,
          ttft_ms,
          turn_guard_triggered,
          turn_guard_turns_before,
          turn_guard_turns_after,
          guardrail_action,
          error_code,
          created_at
        ) VALUES (
          ${event.request_id},
          ${event.hold_id || null},
          ${event.team_id},
          ${event.virtual_key_id},
          ${poolId},
          ${upstreamAccountId},
          ${event.client_protocol},
          ${event.upstream_protocol},
          ${event.model_requested},
          ${event.model_served || null},
          ${input.statusCode},
          ${input.inputTokens},
          ${input.cachedTokens},
          ${input.outputTokens},
          ${input.estimatedHoldMicro.toString()},
          ${actualCostMicro.toString()},
          ${input.latencyMs},
          ${input.ttftMs},
          ${event.turn_guard_triggered === "true"},
          ${input.turnsBefore},
          ${input.turnsAfter},
          ${event.guardrail_action},
          ${event.error_code || null},
          ${input.createdAt.toISOString()}
        )
        ON CONFLICT (request_id) DO NOTHING
        RETURNING id
      `;

      const requestLogInserted = inserted.length > 0;

      if (actualCostMicro <= 0n) {
        return {
          requestLogInserted,
          ledgerDuplicate: false,
          journalId: null,
          teamBalanceMicro: null,
        };
      }

      const teamLiabilityId = await ensureCreditAccountId(
        sqlClient,
        teamLiabilityAccountCode(event.team_id),
        "team_liability",
        event.team_id,
      );
      const usageRevenueId = await ensureCreditAccountId(
        sqlClient,
        SYSTEM_ACCOUNT_CODES.USAGE_REVENUE,
        "usage_revenue",
        null,
      );

      const journalResult = await postDoubleEntryJournal(db, {
        idempotencyKey: `usage:${event.request_id}`,
        lines: [
          {
            creditAccountId: teamLiabilityId,
            teamId: event.team_id,
            direction: "debit",
            amountMicro: actualCostMicro,
            entryType: "usage_charge",
            referenceType: "request",
            referenceId: event.request_id,
            description: `Usage charge for ${event.model_served || event.model_requested}`,
            metadata: {
              virtual_key_id: event.virtual_key_id,
              input_tokens: input.inputTokens,
              cached_tokens: input.cachedTokens,
              output_tokens: input.outputTokens,
            },
          },
          {
            creditAccountId: usageRevenueId,
            teamId: null,
            direction: "credit",
            amountMicro: actualCostMicro,
            entryType: "usage_charge",
            referenceType: "request",
            referenceId: event.request_id,
            description: `Usage revenue for ${event.model_served || event.model_requested}`,
          },
        ],
      });

      const teamBalanceMicro =
        journalResult.updatedBalances[teamLiabilityId] ?? null;

      return {
        requestLogInserted,
        ledgerDuplicate: journalResult.duplicate,
        journalId: journalResult.journalId,
        teamBalanceMicro,
      };
    },
  };
}

export class UsageStreamConsumer {
  private readonly redis: UsageStreamRedisClient;
  private readonly repo: UsageBillingRepository;
  readonly stream: string;
  readonly dlqStream: string;
  readonly consumerGroup: string;
  readonly consumerName: string;
  private readonly batchSize: number;
  private readonly blockMs: number;
  private readonly claimIdleMs: number;
  private readonly maxDeliveryAttempts: number;
  private readonly logger: PluginLogger;
  private running = false;

  constructor(options: UsageStreamConsumerOptions) {
    this.redis = options.redis;
    this.repo = options.repo;
    this.stream = options.stream ?? REDIS_STREAMS.USAGE_EVENTS;
    this.dlqStream = options.dlqStream ?? `${this.stream}:dlq`;
    this.consumerGroup =
      options.consumerGroup ?? REDIS_CONSUMER_GROUPS.BILLING_WORKERS;
    this.consumerName =
      options.consumerName ?? `worker-${process.pid}`;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.blockMs = options.blockMs ?? DEFAULT_BLOCK_MS;
    this.claimIdleMs = options.claimIdleMs ?? DEFAULT_CLAIM_IDLE_MS;
    this.maxDeliveryAttempts =
      options.maxDeliveryAttempts ?? DEFAULT_MAX_DELIVERY_ATTEMPTS;
    this.logger = options.logger ?? createMaskedLogger();
  }

  async init(): Promise<void> {
    await this.redis.ensureGroup(this.stream, this.consumerGroup);
  }

  async processMessage(msg: StreamMessage): Promise<ProcessMessageOutcome> {
    if (
      msg.deliveryCount !== undefined &&
      msg.deliveryCount >= this.maxDeliveryAttempts
    ) {
      const errMsg = `Max delivery attempts exceeded (${msg.deliveryCount} >= ${this.maxDeliveryAttempts}) for message ${msg.id}`;
      this.logger.error(errMsg, {
        stream_id: msg.id,
        request_id: msg.fields.request_id ?? null,
        delivery_count: msg.deliveryCount,
      });
      if (this.redis.sendToDlq) {
        await this.redis.sendToDlq(this.dlqStream, {
          ...msg.fields,
          _dlq_origin_id: msg.id,
          _dlq_reason: "MAX_DELIVERY_ATTEMPTS_EXCEEDED",
          _dlq_delivery_count: String(msg.deliveryCount),
        });
      }
      await this.redis.ack(this.stream, this.consumerGroup, msg.id);
      return {
        id: msg.id,
        requestId: msg.fields.request_id ?? null,
        status: "dlq",
        actualCostMicro: 0n,
        requestLogInserted: false,
        ledgerPosted: false,
        holdSettleCode: null,
        error: errMsg,
      };
    }

    const parsed = UsageStreamEventSchema.safeParse(msg.fields);
    if (!parsed.success) {
      const errMsg = `Invalid usage event schema (${msg.id})`;
      this.logger.error(errMsg, {
        stream_id: msg.id,
        issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
      if (this.redis.sendToDlq) {
        await this.redis.sendToDlq(this.dlqStream, {
          ...msg.fields,
          _dlq_origin_id: msg.id,
          _dlq_reason: "SCHEMA_VALIDATION_FAILED",
        });
      }
      await this.redis.ack(this.stream, this.consumerGroup, msg.id);
      return {
        id: msg.id,
        requestId: msg.fields.request_id ?? null,
        status: "dlq",
        actualCostMicro: 0n,
        requestLogInserted: false,
        ledgerPosted: false,
        holdSettleCode: null,
        error: errMsg,
      };
    }

    const event = parsed.data;
    const inputTokens = Number.parseInt(event.input_tokens, 10);
    const cachedTokens = Number.parseInt(event.cached_tokens, 10);
    const outputTokens = Number.parseInt(event.output_tokens, 10);
    const statusCode = Number.parseInt(event.status_code, 10);
    const latencyMs = Number.parseInt(event.latency_ms, 10);
    const ttftMs =
      event.ttft_ms === "" ? null : Number.parseInt(event.ttft_ms, 10);
    const turnsBefore = Number.parseInt(event.turn_guard_turns_before, 10);
    const turnsAfter = Number.parseInt(event.turn_guard_turns_after, 10);
    const estimatedHoldMicro = parseMicroUsd(event.estimated_hold_micro);
    const createdAtMs = Number.parseInt(event.created_at_ms, 10);

    const eventCostMicro = parseMicroUsd(event.actual_cost_micro);
    let actualCostMicro = eventCostMicro;
    if (actualCostMicro < 0n) {
      const errMsg = `Negative actual_cost_micro for request ${event.request_id}`;
      this.logger.error(errMsg, { stream_id: msg.id });
      if (this.redis.sendToDlq) {
        await this.redis.sendToDlq(this.dlqStream, {
          ...msg.fields,
          _dlq_origin_id: msg.id,
          _dlq_reason: "NEGATIVE_COST",
        });
      }
      await this.redis.ack(this.stream, this.consumerGroup, msg.id);
      return {
        id: msg.id,
        requestId: event.request_id,
        status: "dlq",
        actualCostMicro: 0n,
        requestLogInserted: false,
        ledgerPosted: false,
        holdSettleCode: null,
        error: errMsg,
      };
    }

    // Recompute cost via exact bigint formula when pricing metadata is available.
    if (this.repo.getPricingForModel && event.upstream_account_id) {
      const model = event.model_served || event.model_requested;
      const pricing = await this.repo.getPricingForModel(
        event.upstream_account_id,
        model,
      );
      if (pricing) {
        actualCostMicro = calculateUsageCostMicro(
          {
            inputTokens: BigInt(inputTokens),
            cachedTokens: BigInt(cachedTokens),
            outputTokens: BigInt(outputTokens),
          },
          pricing,
          "ceil",
        );
      }
    }

    try {
      const dbResult = await this.repo.recordUsageAndBill({
        event,
        actualCostMicro,
        estimatedHoldMicro,
        inputTokens,
        cachedTokens,
        outputTokens,
        statusCode,
        latencyMs,
        ttftMs,
        turnsBefore,
        turnsAfter,
        createdAt: new Date(createdAtMs),
      });

      let holdSettleCode: string | null = null;
      if (event.hold_id !== "") {
        const settleRes = await this.redis.settleHold({
          holdId: event.hold_id,
          teamId: event.team_id,
          virtualKeyId: event.virtual_key_id,
          actualCostMicro,
        });
        holdSettleCode = settleRes.code;
        if (!settleRes.ok && settleRes.code !== "HOLD_NOT_FOUND") {
          this.logger.warn(
            `[usage-consumer] Unexpected hold settle response for ${event.request_id}: ${settleRes.code}`,
            { hold_id: event.hold_id, request_id: event.request_id },
          );
        }
      }

      if (
        !dbResult.ledgerDuplicate &&
        holdSettleCode === "HOLD_NOT_FOUND" &&
        actualCostMicro !== eventCostMicro
      ) {
        await this.redis.adjustTeamBalanceDelta?.(
          event.team_id,
          eventCostMicro - actualCostMicro,
        );
      }

      if (!dbResult.ledgerDuplicate && dbResult.teamBalanceMicro !== null) {
        await this.redis.syncTeamBalance(
          event.team_id,
          dbResult.teamBalanceMicro,
        );
      }

      await this.redis.ack(this.stream, this.consumerGroup, msg.id);

      const isDuplicate = !dbResult.requestLogInserted && dbResult.ledgerDuplicate;
      return {
        id: msg.id,
        requestId: event.request_id,
        status: isDuplicate ? "duplicate" : "processed",
        actualCostMicro,
        requestLogInserted: dbResult.requestLogInserted,
        ledgerPosted: actualCostMicro > 0n && !dbResult.ledgerDuplicate,
        holdSettleCode,
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (isNonTransientPostgresError(err)) {
        this.logger.error(
          `[usage-consumer] Non-transient DB error processing ${msg.id}; routing to DLQ`,
          { request_id: event.request_id, error },
        );
        if (this.redis.sendToDlq) {
          await this.redis.sendToDlq(this.dlqStream, {
            ...msg.fields,
            _dlq_origin_id: msg.id,
            _dlq_reason: "NON_TRANSIENT_DB_ERROR",
            _dlq_error: error,
          });
        }
        await this.redis.ack(this.stream, this.consumerGroup, msg.id);
        return {
          id: msg.id,
          requestId: event.request_id,
          status: "dlq",
          actualCostMicro,
          requestLogInserted: false,
          ledgerPosted: false,
          holdSettleCode: null,
          error,
        };
      }
      this.logger.error(
        `[usage-consumer] Transient failure processing ${msg.id}; leaving pending for retry`,
        { request_id: event.request_id, error },
      );
      return {
        id: msg.id,
        requestId: event.request_id,
        status: "retry",
        actualCostMicro,
        requestLogInserted: false,
        ledgerPosted: false,
        holdSettleCode: null,
        error,
      };
    }
  }

  async processBatch(): Promise<ProcessMessageOutcome[]> {
    const outcomes: ProcessMessageOutcome[] = [];

    const reclaimed = await this.redis.claimStalePending(
      this.stream,
      this.consumerGroup,
      this.consumerName,
      this.claimIdleMs,
      this.batchSize,
    );
    for (const msg of reclaimed) {
      outcomes.push(await this.processMessage(msg));
    }

    const fresh = await this.redis.readGroup(
      this.stream,
      this.consumerGroup,
      this.consumerName,
      this.batchSize,
      this.blockMs,
    );
    for (const msg of fresh) {
      outcomes.push(await this.processMessage(msg));
    }

    return outcomes;
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    await this.init();

    while (this.running) {
      try {
        await this.processBatch();
      } catch (err) {
        if (!this.running) {
          break;
        }
        this.logger.error("[usage-consumer] Batch loop error", {
          error: err instanceof Error ? err.message : String(err),
        });
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  stop(): void {
    this.running = false;
  }
}
