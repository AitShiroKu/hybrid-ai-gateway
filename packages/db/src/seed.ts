import { randomBytes, scryptSync } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  SYSTEM_ACCOUNT_CODES,
  teamLiabilityAccountCode,
} from "@gateway/shared-types";
import { createDb } from "./client";
import {
  creditAccounts,
  teamMembers,
  teams,
  turnGuardPolicies,
  upstreamPools,
  users,
} from "./schema";

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

export async function runSeed(databaseUrl: string): Promise<void> {
  const { db, client } = createDb(databaseUrl);
  try {
    const adminEmail = process.env.SEED_ADMIN_EMAIL ?? "admin@localhost";
    const adminPassword =
      process.env.SEED_ADMIN_PASSWORD ?? "change-me-admin-password";

    // 1. Default admin user
    let [admin] = await db
      .select()
      .from(users)
      .where(eq(users.email, adminEmail))
      .limit(1);
    if (!admin) {
      [admin] = await db
        .insert(users)
        .values({
          email: adminEmail,
          passwordHash: hashPassword(adminPassword),
          name: "Gateway Admin",
        })
        .onConflictDoNothing()
        .returning();
      if (!admin) {
        [admin] = await db
          .select()
          .from(users)
          .where(eq(users.email, adminEmail))
          .limit(1);
      }
    }

    // 2. Default team
    let [team] = await db
      .select()
      .from(teams)
      .where(eq(teams.slug, "default"))
      .limit(1);
    if (!team) {
      [team] = await db
        .insert(teams)
        .values({ name: "Default Team", slug: "default", status: "active" })
        .onConflictDoNothing()
        .returning();
      if (!team) {
        [team] = await db
          .select()
          .from(teams)
          .where(eq(teams.slug, "default"))
          .limit(1);
      }
    }

    if (admin && team) {
      await db
        .insert(teamMembers)
        .values({ teamId: team.id, userId: admin.id, role: "owner" })
        .onConflictDoNothing();
    }

    // 3. System chart of accounts + default team liability account
    const systemAccounts = [
      {
        accountCode: SYSTEM_ACCOUNT_CODES.ASSET_CLEARING,
        accountType: "asset_clearing" as const,
      },
      {
        accountCode: SYSTEM_ACCOUNT_CODES.USAGE_REVENUE,
        accountType: "usage_revenue" as const,
      },
      {
        accountCode: SYSTEM_ACCOUNT_CODES.PROMO_EXPENSE,
        accountType: "promo_expense" as const,
      },
      {
        accountCode: SYSTEM_ACCOUNT_CODES.ADJUSTMENT,
        accountType: "adjustment" as const,
      },
    ];
    for (const acc of systemAccounts) {
      await db
        .insert(creditAccounts)
        .values({
          teamId: null,
          accountCode: acc.accountCode,
          accountType: acc.accountType,
          currency: "USD",
          balanceMicro: 0n,
        })
        .onConflictDoNothing();
    }
    if (team) {
      await db
        .insert(creditAccounts)
        .values({
          teamId: team.id,
          accountCode: teamLiabilityAccountCode(team.id),
          accountType: "team_liability",
          currency: "USD",
          balanceMicro: 0n,
        })
        .onConflictDoNothing();
    }

    // 4. Default Turn-Guard policy
    let [policy] = await db
      .select()
      .from(turnGuardPolicies)
      .where(eq(turnGuardPolicies.name, "default-head-tail"))
      .limit(1);
    if (!policy) {
      [policy] = await db
        .insert(turnGuardPolicies)
        .values({
          name: "default-head-tail",
          description: "Preserve system prompt, head context, tool pairs, and latest turns",
          enabled: true,
          maxTurns: 40,
          maxInputTokens: 120_000,
          strategy: "head_tail",
          preserveSystemMessages: true,
          preserveToolPairs: true,
          keepHeadTurns: 2,
          keepTailTurns: 16,
          isDefault: true,
        })
        .onConflictDoNothing()
        .returning();
    }

    // 5. Default upstream pool (empty until operator registers official API keys)
    await db
      .insert(upstreamPools)
      .values({
        name: "default-pool",
        description: "Primary routing pool for official API & authorized relay accounts",
        routingStrategy: "weighted_rr",
        stickyTtlSeconds: 3600,
        turnGuardPolicyId: policy?.id ?? null,
        status: "active",
      })
      .onConflictDoNothing();

    console.log("Seed completed successfully.");
  } finally {
    await client.end({ timeout: 5 });
  }
}

if (import.meta.main) {
  const url =
    process.env.DATABASE_URL ??
    "postgres://gateway:gateway@localhost:5432/hybrid_gateway";
  await runSeed(url);
}
