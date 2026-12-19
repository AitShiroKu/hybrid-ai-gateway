import { validateJournalLines } from "@gateway/db";
import type { ControlPlaneConfig } from "../../apps/control-plane/src/lib/config";
import { conflict, notFound } from "../../apps/control-plane/src/lib/errors";
import type {
  AuthRepository,
  CreateVirtualKeyInput,
  TeamMembershipRecord,
  UpdateVirtualKeyPatch,
  UserRecord,
  VirtualKeyRecord,
} from "../../apps/control-plane/src/modules/auth/repository";
import type {
  BillingRepository,
  CompleteOrderInput,
  CompleteOrderResult,
  CreateTopupOrderInput,
  LedgerEntryRecord,
  TopupOrderRecord,
} from "../../apps/control-plane/src/modules/billing/repository";
import {
  computeAnalyticsSummary,
  type LogsFilter,
  type PoolRecord,
  type PoolsRepository,
  type ProxyRecord,
  type RequestLogRecord,
  type TurnGuardPolicyRecord,
  type UpstreamAccountRecord,
} from "../../apps/control-plane/src/modules/pools/repository";

export const TEST_JWT_SECRET =
  "e2e-jwt-secret-with-at-least-32-characters-0001";
export const TEST_INTERNAL_SECRET =
  "e2e-internal-service-secret-32-characters-0002";
export const TEST_ENC_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

export function makeTestControlPlaneConfig(
  overrides: Partial<ControlPlaneConfig> = {},
): ControlPlaneConfig {
  return {
    port: 0,
    databaseUrl: "postgres://unused",
    redisUrl: "redis://unused",
    jwtSecret: TEST_JWT_SECRET,
    jwtExpiresIn: "24h",
    internalServiceSecret: TEST_INTERNAL_SECRET,
    secretEncryptionKey: TEST_ENC_KEY,
    gatewayPublicUrl: "http://127.0.0.1:8080",
    controlPlanePublicUrl: "http://127.0.0.1:3001",
    stripeSecretKey: "sk_test_replace_me",
    stripeWebhookSecret: "whsec_e2e_stripe_secret_987",
    stripeApiBase: "https://api.stripe.com",
    stripeWebhookToleranceSeconds: 300,
    promptPayProvider: "mock",
    promptPayReceiverId: "0812345678",
    promptPayWebhookSecret: "pp_e2e_webhook_secret_654",
    promptPayQrTtlSeconds: 900,
    slipOkApiKey: "",
    slipOkBranchId: "",
    slipOkApiBase: "https://api.slipok.com/api/line/apikey",
    omiseSecretKey: "",
    omiseApiBase: "https://api.omise.co",
    gbPrimeToken: "",
    gbPrimeApiBase: "https://api.gbprimepay.com",
    thbToMicroUsdRate: 28_500n,
    corsOrigins: true,
    allowMockBilling: true,
    ...overrides,
  };
}

export class InMemoryAuthRepo implements AuthRepository {
  users = new Map<string, UserRecord>();
  memberships = new Map<string, TeamMembershipRecord[]>();
  keys = new Map<string, VirtualKeyRecord>();

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const lower = email.toLowerCase();
    for (const u of this.users.values()) {
      if (u.email === lower) return u;
    }
    return null;
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    return this.users.get(id) ?? null;
  }

  async listMemberships(userId: string): Promise<TeamMembershipRecord[]> {
    return this.memberships.get(userId) ?? [];
  }

  async registerUserWithTeam(input: {
    email: string;
    passwordHash: string;
    name: string;
    teamName: string;
  }): Promise<{ user: UserRecord; team: TeamMembershipRecord }> {
    const user: UserRecord = {
      id: crypto.randomUUID(),
      email: input.email.toLowerCase(),
      passwordHash: input.passwordHash,
      name: input.name,
    };
    const team: TeamMembershipRecord = {
      id: crypto.randomUUID(),
      name: input.teamName,
      slug: input.teamName.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      role: "owner",
    };
    this.users.set(user.id, user);
    this.memberships.set(user.id, [team]);
    return { user, team };
  }

  async listKeysByTeam(teamId: string): Promise<VirtualKeyRecord[]> {
    return [...this.keys.values()].filter((k) => k.teamId === teamId);
  }

  async listAllActiveKeys(): Promise<VirtualKeyRecord[]> {
    return [...this.keys.values()].filter((k) => k.status === "active");
  }

  async findKeyById(id: string): Promise<VirtualKeyRecord | null> {
    return this.keys.get(id) ?? null;
  }

  async createKey(input: CreateVirtualKeyInput): Promise<VirtualKeyRecord> {
    const rec: VirtualKeyRecord = {
      id: crypto.randomUUID(),
      teamId: input.teamId,
      name: input.name,
      keyPrefix: input.keyPrefix,
      keyHash: input.keyHash,
      status: "active",
      spendCapMicro: input.spendCapMicro,
      spentMicro: 0n,
      allowedModels: input.allowedModels,
      rpmLimit: input.rpmLimit,
      tpmLimit: input.tpmLimit,
      poolOverrideId: input.poolOverrideId,
      guardrailConfig: input.guardrailConfig,
      turnGuardOverride: input.turnGuardOverride,
      expiresAt: input.expiresAt,
      lastUsedAt: null,
      createdBy: input.createdBy,
      createdAt: new Date(),
    };
    this.keys.set(rec.id, rec);
    return rec;
  }

  async updateKey(
    id: string,
    teamId: string,
    patch: UpdateVirtualKeyPatch,
  ): Promise<VirtualKeyRecord | null> {
    const cur = this.keys.get(id);
    if (!cur || cur.teamId !== teamId) return null;
    const next: VirtualKeyRecord = {
      ...cur,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.spendCapMicro !== undefined ? { spendCapMicro: patch.spendCapMicro } : {}),
      ...(patch.allowedModels !== undefined ? { allowedModels: patch.allowedModels } : {}),
      ...(patch.rpmLimit !== undefined ? { rpmLimit: patch.rpmLimit } : {}),
      ...(patch.tpmLimit !== undefined ? { tpmLimit: patch.tpmLimit } : {}),
      ...(patch.poolOverrideId !== undefined ? { poolOverrideId: patch.poolOverrideId } : {}),
      ...(patch.guardrailConfig !== undefined ? { guardrailConfig: patch.guardrailConfig } : {}),
      ...(patch.turnGuardOverride !== undefined
        ? { turnGuardOverride: patch.turnGuardOverride }
        : {}),
      ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
    };
    this.keys.set(id, next);
    return next;
  }

  async revokeKey(id: string, teamId: string): Promise<VirtualKeyRecord | null> {
    return this.updateKey(id, teamId, { status: "revoked" });
  }
}

export class InMemoryPoolsRepo implements PoolsRepository {
  pools = new Map<string, PoolRecord>();
  accounts = new Map<string, UpstreamAccountRecord>();
  proxies = new Map<string, ProxyRecord>();
  policies = new Map<string, TurnGuardPolicyRecord>();
  logs: RequestLogRecord[] = [];

  async listPools(): Promise<PoolRecord[]> {
    return [...this.pools.values()];
  }
  async findPoolById(id: string): Promise<PoolRecord | null> {
    return this.pools.get(id) ?? null;
  }
  async createPool(input: Parameters<PoolsRepository["createPool"]>[0]): Promise<PoolRecord> {
    const now = new Date();
    const rec: PoolRecord = {
      id: crypto.randomUUID(),
      name: input.name,
      description: input.description,
      routingStrategy: input.routingStrategy,
      stickyTtlSeconds: input.stickyTtlSeconds,
      turnGuardPolicyId: input.turnGuardPolicyId,
      status: input.status,
      metadata: {},
      createdAt: now,
      updatedAt: now,
    };
    this.pools.set(rec.id, rec);
    return rec;
  }
  async updatePool(
    id: string,
    patch: Parameters<PoolsRepository["updatePool"]>[1],
  ): Promise<PoolRecord | null> {
    const cur = this.pools.get(id);
    if (!cur) return null;
    const next: PoolRecord = {
      ...cur,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.routingStrategy !== undefined ? { routingStrategy: patch.routingStrategy } : {}),
      ...(patch.stickyTtlSeconds !== undefined ? { stickyTtlSeconds: patch.stickyTtlSeconds } : {}),
      ...(patch.turnGuardPolicyId !== undefined ? { turnGuardPolicyId: patch.turnGuardPolicyId } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      updatedAt: new Date(),
    };
    this.pools.set(id, next);
    return next;
  }
  async deletePool(id: string): Promise<boolean> {
    return this.pools.delete(id);
  }

  async listAccounts(): Promise<UpstreamAccountRecord[]> {
    return [...this.accounts.values()];
  }
  async findAccountById(id: string): Promise<UpstreamAccountRecord | null> {
    return this.accounts.get(id) ?? null;
  }
  async createAccount(
    input: Parameters<PoolsRepository["createAccount"]>[0],
  ): Promise<UpstreamAccountRecord> {
    const now = new Date();
    const rec: UpstreamAccountRecord = {
      id: crypto.randomUUID(),
      poolId: input.poolId,
      name: input.name,
      providerType: input.providerType,
      protocol: input.protocol,
      baseUrl: input.baseUrl,
      apiKeyEncrypted: input.apiKeyEncrypted,
      proxyId: input.proxyId,
      supportedModels: input.supportedModels,
      modelAliases: input.modelAliases,
      pricingPer1mMicro: input.pricingPer1mMicro,
      extraHeaders: input.extraHeaders,
      pluginConfig: input.pluginConfig,
      weight: input.weight,
      priority: input.priority,
      status: input.status,
      balanceMicro: null,
      lowBalanceThresholdMicro: input.lowBalanceThresholdMicro,
      circuitOpenUntil: null,
      lastCheckinAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.accounts.set(rec.id, rec);
    return rec;
  }
  async updateAccount(
    id: string,
    patch: Parameters<PoolsRepository["updateAccount"]>[1],
  ): Promise<UpstreamAccountRecord | null> {
    const cur = this.accounts.get(id);
    if (!cur) return null;
    const next: UpstreamAccountRecord = {
      ...cur,
      ...(patch.poolId !== undefined ? { poolId: patch.poolId } : {}),
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.providerType !== undefined ? { providerType: patch.providerType } : {}),
      ...(patch.protocol !== undefined ? { protocol: patch.protocol } : {}),
      ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
      ...(patch.apiKeyEncrypted !== undefined ? { apiKeyEncrypted: patch.apiKeyEncrypted } : {}),
      ...(patch.proxyId !== undefined ? { proxyId: patch.proxyId } : {}),
      ...(patch.supportedModels !== undefined ? { supportedModels: patch.supportedModels } : {}),
      ...(patch.modelAliases !== undefined ? { modelAliases: patch.modelAliases } : {}),
      ...(patch.pricingPer1mMicro !== undefined ? { pricingPer1mMicro: patch.pricingPer1mMicro } : {}),
      ...(patch.extraHeaders !== undefined ? { extraHeaders: patch.extraHeaders } : {}),
      ...(patch.pluginConfig !== undefined ? { pluginConfig: patch.pluginConfig } : {}),
      ...(patch.weight !== undefined ? { weight: patch.weight } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.balanceMicro !== undefined ? { balanceMicro: patch.balanceMicro } : {}),
      ...(patch.lowBalanceThresholdMicro !== undefined
        ? { lowBalanceThresholdMicro: patch.lowBalanceThresholdMicro }
        : {}),
      ...(patch.lastCheckinAt !== undefined ? { lastCheckinAt: patch.lastCheckinAt } : {}),
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      updatedAt: new Date(),
    };
    this.accounts.set(id, next);
    return next;
  }
  async deleteAccount(id: string): Promise<boolean> {
    return this.accounts.delete(id);
  }

  async listProxies(): Promise<ProxyRecord[]> {
    return [...this.proxies.values()];
  }
  async findProxyById(id: string): Promise<ProxyRecord | null> {
    return this.proxies.get(id) ?? null;
  }
  async createProxy(
    input: Parameters<PoolsRepository["createProxy"]>[0],
  ): Promise<ProxyRecord> {
    const now = new Date();
    const rec: ProxyRecord = {
      id: crypto.randomUUID(),
      name: input.name,
      protocol: input.protocol,
      host: input.host,
      port: input.port,
      username: input.username,
      passwordEncrypted: input.passwordEncrypted,
      region: input.region,
      status: input.status,
      lastCheckedAt: null,
      latencyMs: null,
      metadata: {},
      createdAt: now,
      updatedAt: now,
    };
    this.proxies.set(rec.id, rec);
    return rec;
  }
  async updateProxy(
    id: string,
    patch: Parameters<PoolsRepository["updateProxy"]>[1],
  ): Promise<ProxyRecord | null> {
    const cur = this.proxies.get(id);
    if (!cur) return null;
    const next: ProxyRecord = {
      ...cur,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.protocol !== undefined ? { protocol: patch.protocol } : {}),
      ...(patch.host !== undefined ? { host: patch.host } : {}),
      ...(patch.port !== undefined ? { port: patch.port } : {}),
      ...(patch.username !== undefined ? { username: patch.username } : {}),
      ...(patch.passwordEncrypted !== undefined
        ? { passwordEncrypted: patch.passwordEncrypted }
        : {}),
      ...(patch.region !== undefined ? { region: patch.region } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      updatedAt: new Date(),
    };
    this.proxies.set(id, next);
    return next;
  }
  async deleteProxy(id: string): Promise<boolean> {
    return this.proxies.delete(id);
  }

  async listTurnGuardPolicies(): Promise<TurnGuardPolicyRecord[]> {
    return [...this.policies.values()];
  }
  async findTurnGuardPolicyById(id: string): Promise<TurnGuardPolicyRecord | null> {
    return this.policies.get(id) ?? null;
  }
  async createTurnGuardPolicy(
    input: Parameters<PoolsRepository["createTurnGuardPolicy"]>[0],
  ): Promise<TurnGuardPolicyRecord> {
    const now = new Date();
    const rec: TurnGuardPolicyRecord = {
      id: crypto.randomUUID(),
      name: input.name,
      description: input.description,
      enabled: input.enabled,
      maxTurns: input.maxTurns,
      maxInputTokens: input.maxInputTokens,
      strategy: input.strategy,
      preserveSystemMessages: input.preserveSystemMessages,
      preserveToolPairs: input.preserveToolPairs,
      keepHeadTurns: input.keepHeadTurns,
      keepTailTurns: input.keepTailTurns,
      isDefault: input.isDefault,
      createdAt: now,
      updatedAt: now,
    };
    this.policies.set(rec.id, rec);
    return rec;
  }
  async updateTurnGuardPolicy(
    id: string,
    patch: Parameters<PoolsRepository["updateTurnGuardPolicy"]>[1],
  ): Promise<TurnGuardPolicyRecord | null> {
    const cur = this.policies.get(id);
    if (!cur) return null;
    const next: TurnGuardPolicyRecord = {
      ...cur,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.maxTurns !== undefined ? { maxTurns: patch.maxTurns } : {}),
      ...(patch.maxInputTokens !== undefined ? { maxInputTokens: patch.maxInputTokens } : {}),
      ...(patch.strategy !== undefined ? { strategy: patch.strategy } : {}),
      ...(patch.preserveSystemMessages !== undefined
        ? { preserveSystemMessages: patch.preserveSystemMessages }
        : {}),
      ...(patch.preserveToolPairs !== undefined
        ? { preserveToolPairs: patch.preserveToolPairs }
        : {}),
      ...(patch.keepHeadTurns !== undefined ? { keepHeadTurns: patch.keepHeadTurns } : {}),
      ...(patch.keepTailTurns !== undefined ? { keepTailTurns: patch.keepTailTurns } : {}),
      ...(patch.isDefault !== undefined ? { isDefault: patch.isDefault } : {}),
      updatedAt: new Date(),
    };
    this.policies.set(id, next);
    return next;
  }
  async deleteTurnGuardPolicy(id: string): Promise<boolean> {
    return this.policies.delete(id);
  }

  async loadSnapshotData() {
    return {
      pools: [...this.pools.values()],
      accounts: [...this.accounts.values()],
      proxies: [...this.proxies.values()],
      turnGuardPolicies: [...this.policies.values()],
    };
  }

  async listRequestLogs(filter: LogsFilter) {
    const filtered = this.logs.filter((l) => {
      if (filter.teamId && l.teamId !== filter.teamId) return false;
      if (filter.model && l.modelRequested !== filter.model) return false;
      if (filter.statusCode !== undefined && l.statusCode !== filter.statusCode)
        return false;
      if (filter.virtualKeyId && l.virtualKeyId !== filter.virtualKeyId)
        return false;
      if (filter.fromMs !== undefined && l.createdAt.getTime() < filter.fromMs)
        return false;
      if (filter.toMs !== undefined && l.createdAt.getTime() > filter.toMs)
        return false;
      return true;
    });
    return {
      items: filtered.slice(filter.offset, filter.offset + filter.limit),
      total: filtered.length,
    };
  }

  async getAnalyticsSummary(
    window: "24h" | "7d" | "30d",
    teamId?: string,
  ) {
    const windowMs =
      window === "24h" ? 86_400_000 : window === "7d" ? 7 * 86_400_000 : 30 * 86_400_000;
    const since = new Date(Date.now() - windowMs);
    const rows = this.logs.filter(
      (l) => (!teamId || l.teamId === teamId) && l.createdAt >= since,
    );
    return computeAnalyticsSummary(window, rows);
  }
}

export class InMemoryBillingRepo implements BillingRepository {
  orders = new Map<string, TopupOrderRecord>();
  ledger: LedgerEntryRecord[] = [];
  balances = new Map<string, bigint>();
  clearingBalance = 0n;
  private readonly postedIdemKeys = new Set<string>();

  async getTeamBalanceMicro(teamId: string): Promise<bigint> {
    return this.balances.get(teamId) ?? 0n;
  }

  async listAllTeamBalances(): Promise<Array<{ teamId: string; balanceMicro: bigint }>> {
    return [...this.balances.entries()].map(([teamId, balanceMicro]) => ({
      teamId,
      balanceMicro,
    }));
  }

  async listLedgerEntries(teamId: string, limit: number, offset: number) {
    const items = this.ledger.filter((e) => e.teamId === teamId);
    return { items: items.slice(offset, offset + limit), total: items.length };
  }

  async listOrders(teamId: string, limit: number, offset: number) {
    const items = [...this.orders.values()].filter((o) => o.teamId === teamId);
    return { items: items.slice(offset, offset + limit), total: items.length };
  }

  async findOrderById(id: string) {
    return this.orders.get(id) ?? null;
  }

  async findOrderByIdempotencyKey(key: string) {
    for (const o of this.orders.values()) {
      if (o.idempotencyKey === key) return o;
    }
    return null;
  }

  async findOrderByProviderEventId(eventId: string) {
    for (const o of this.orders.values()) {
      if (o.providerEventId === eventId) return o;
    }
    return null;
  }

  async findOrderBySlipReference(ref: string) {
    for (const o of this.orders.values()) {
      if (o.slipReference === ref) return o;
    }
    return null;
  }

  async createOrder(input: CreateTopupOrderInput): Promise<TopupOrderRecord> {
    const now = new Date();
    const rec: TopupOrderRecord = {
      id: input.id ?? crypto.randomUUID(),
      teamId: input.teamId,
      userId: input.userId,
      provider: input.provider,
      status: "pending",
      amountMicro: input.amountMicro,
      fiatCurrency: input.fiatCurrency,
      fiatAmountMinor: input.fiatAmountMinor,
      fxRateMicroPerThb: input.fxRateMicroPerThb,
      idempotencyKey: input.idempotencyKey,
      providerEventId: null,
      providerSessionId: input.providerSessionId ?? null,
      slipReference: null,
      qrPayload: input.qrPayload ?? null,
      checkoutUrl: input.checkoutUrl ?? null,
      metadata: input.metadata ?? {},
      expiresAt: input.expiresAt ?? null,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.orders.set(rec.id, rec);
    return rec;
  }

  async updateOrderSession(
    id: string,
    patch: {
      providerSessionId?: string | null;
      qrPayload?: string | null;
      checkoutUrl?: string | null;
      expiresAt?: Date | null;
      metadata?: Record<string, unknown>;
    },
  ): Promise<TopupOrderRecord | null> {
    const order = this.orders.get(id);
    if (!order) return null;
    const updated: TopupOrderRecord = {
      ...order,
      ...(patch.providerSessionId !== undefined
        ? { providerSessionId: patch.providerSessionId }
        : {}),
      ...(patch.qrPayload !== undefined ? { qrPayload: patch.qrPayload } : {}),
      ...(patch.checkoutUrl !== undefined
        ? { checkoutUrl: patch.checkoutUrl }
        : {}),
      ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
      ...(patch.metadata !== undefined ? { metadata: patch.metadata } : {}),
      updatedAt: new Date(),
    };
    this.orders.set(id, updated);
    return updated;
  }

  async completeOrderWithDoubleEntry(
    input: CompleteOrderInput,
  ): Promise<CompleteOrderResult> {
    const order = this.orders.get(input.orderId);
    if (!order) throw notFound("Top-up order not found");
    if (order.status === "completed") {
      return {
        order,
        duplicate: true,
        journalId: `dup:${order.id}`,
        newTeamBalanceMicro: this.balances.get(order.teamId) ?? 0n,
      };
    }
    if (input.slipReference) {
      for (const o of this.orders.values()) {
        if (o.id !== order.id && o.slipReference === input.slipReference) {
          throw conflict("Slip reference already redeemed", "SLIP_ALREADY_USED");
        }
      }
    }

    const journalKey = `topup:${order.provider}:${order.id}`;
    if (this.postedIdemKeys.has(journalKey)) {
      return {
        order,
        duplicate: true,
        journalId: `dup:${order.id}`,
        newTeamBalanceMicro: this.balances.get(order.teamId) ?? 0n,
      };
    }

    const lines = [
      {
        creditAccountId: "system:asset_clearing",
        direction: "debit" as const,
        amountMicro: order.amountMicro,
        entryType: "topup" as const,
      },
      {
        creditAccountId: `team:${order.teamId}:liability`,
        direction: "credit" as const,
        amountMicro: order.amountMicro,
        entryType: "topup" as const,
      },
    ];
    validateJournalLines({ idempotencyKey: journalKey, lines });

    const journalId = crypto.randomUUID();
    const now = new Date();
    lines.forEach((line, lineNo) => {
      this.ledger.push({
        id: crypto.randomUUID(),
        journalId,
        idempotencyKey: journalKey,
        lineNo,
        creditAccountId: line.creditAccountId,
        teamId: lineNo === 1 ? order.teamId : null,
        direction: line.direction,
        amountMicro: line.amountMicro,
        entryType: line.entryType,
        referenceType: "topup_order",
        referenceId: order.id,
        description: input.description ?? null,
        createdAt: now,
      });
    });

    this.postedIdemKeys.add(journalKey);
    this.clearingBalance += order.amountMicro;
    const nextBalance = (this.balances.get(order.teamId) ?? 0n) + order.amountMicro;
    this.balances.set(order.teamId, nextBalance);

    const completed: TopupOrderRecord = {
      ...order,
      status: "completed",
      providerEventId: input.providerEventId ?? order.providerEventId,
      slipReference: input.slipReference ?? order.slipReference,
      completedAt: now,
      updatedAt: now,
    };
    this.orders.set(order.id, completed);

    return {
      order: completed,
      duplicate: false,
      journalId,
      newTeamBalanceMicro: nextBalance,
    };
  }

  async markOrderExpired(id: string): Promise<TopupOrderRecord | null> {
    const order = this.orders.get(id);
    if (!order || order.status !== "pending") return null;
    const expired: TopupOrderRecord = {
      ...order,
      status: "expired",
      updatedAt: new Date(),
    };
    this.orders.set(id, expired);
    return expired;
  }

  async listPendingPromptPayOrders(): Promise<TopupOrderRecord[]> {
    return [...this.orders.values()].filter(
      (o) => o.provider === "promptpay" && o.status === "pending",
    );
  }
}
