import { describe, expect, it } from "bun:test";
import { signAuthJwt } from "../../lib/auth-guard";
import type { AuthRepository, VirtualKeyRecord } from "../auth/repository";
import { generateClientConfig } from "./generator";
import { createClientSyncRoutes } from "./routes";

const JWT_SECRET = "test-jwt-secret-with-at-least-32-characters!!";

describe("1-click client config generator", () => {
  it("generates claude-code settings.json and env vars", () => {
    const out = generateClientConfig({
      client: "claude-code",
      baseUrl: "https://gw.example.com/",
      apiKey: "gw_live_testkey123",
      model: "claude-sonnet-4-20250514",
    });
    expect(out.client).toBe("claude-code");
    expect(out.filename).toBe("settings.json");
    expect(out.env_vars.ANTHROPIC_BASE_URL).toBe("https://gw.example.com");
    expect(out.env_vars.ANTHROPIC_AUTH_TOKEN).toBe("gw_live_testkey123");
    const parsed = JSON.parse(out.content) as { env: Record<string, string> };
    expect(parsed.env.ANTHROPIC_BASE_URL).toBe("https://gw.example.com");
    expect(out.instructions).toContain("ANTHROPIC_AUTH_TOKEN");
  });

  it("generates codex config.toml", () => {
    const out = generateClientConfig({
      client: "codex",
      baseUrl: "https://gw.example.com/v1",
      apiKey: "gw_live_codexkey",
      model: "gpt-4o",
    });
    expect(out.client).toBe("codex");
    expect(out.filename).toBe("config.toml");
    expect(out.env_vars.OPENAI_API_KEY).toBe("gw_live_codexkey");
    expect(out.env_vars.OPENAI_BASE_URL).toBe("https://gw.example.com/v1");
    expect(out.content).toContain('base_url = "https://gw.example.com/v1"');
    expect(out.content).toContain('env_key = "OPENAI_API_KEY"');
  });

  it("generates vscode / cline / continue provider JSON", () => {
    const out = generateClientConfig({
      client: "vscode",
      baseUrl: "http://localhost:8080",
      apiKey: "gw_live_vscodekey",
      model: "gpt-4o-mini",
    });
    expect(out.client).toBe("vscode");
    expect(out.filename).toBe("hybrid-gateway.vscode.json");
    const parsed = JSON.parse(out.content) as {
      cline: { openAiBaseUrl: string; openAiApiKey: string };
      continue: { models: Array<{ apiBase: string }> };
    };
    expect(parsed.cline.openAiBaseUrl).toBe("http://localhost:8080/v1");
    expect(parsed.cline.openAiApiKey).toBe("gw_live_vscodekey");
    expect(parsed.continue.models[0]?.apiBase).toBe("http://localhost:8080/v1");
  });

  it("scopes GET /api/client-sync/config and POST /generate to caller team", async () => {
    const teamA = crypto.randomUUID();
    const keyA: VirtualKeyRecord = {
      id: crypto.randomUUID(),
      teamId: teamA,
      name: "team-a-key",
      keyPrefix: "gw_live_prefix12",
      keyHash: "hash",
      status: "active",
      spendCapMicro: null,
      spentMicro: 0n,
      allowedModels: ["gpt-4o"],
      rpmLimit: 60,
      tpmLimit: 100000,
      poolOverrideId: null,
      guardrailConfig: {
        enabled: false,
        block_prompt_injection: false,
        redact_pii: false,
        blocked_patterns: [],
      },
      turnGuardOverride: null,
      expiresAt: null,
      lastUsedAt: null,
      createdBy: "u1",
      createdAt: new Date(),
    };
    const stubRepo = {
      async findKeyById(id: string) {
        return id === keyA.id ? keyA : null;
      },
    } as unknown as AuthRepository;

    const app = createClientSyncRoutes({
      authRepo: stubRepo,
      jwtSecret: JWT_SECRET,
      gatewayPublicUrl: "http://localhost:8080",
    });

    const tokenA = await signAuthJwt(
      { sub: "u1", email: "a@x.io", name: "A", teamId: teamA, role: "member" },
      JWT_SECRET,
    );
    const tokenB = await signAuthJwt(
      {
        sub: "u2",
        email: "b@x.io",
        name: "B",
        teamId: crypto.randomUUID(),
        role: "member",
      },
      JWT_SECRET,
    );

    const okRes = await app.handle(
      new Request(
        `http://localhost/api/client-sync/config?client=codex&key_id=${keyA.id}`,
        { headers: { authorization: `Bearer ${tokenA}` } },
      ),
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as {
      env_vars: { OPENAI_API_KEY: string };
    };
    expect(okJson.env_vars.OPENAI_API_KEY).toContain("gw_live_prefix12");

    // Cross-team access rejected
    const forbiddenKeyRes = await app.handle(
      new Request(
        `http://localhost/api/client-sync/config?client=codex&key_id=${keyA.id}`,
        { headers: { authorization: `Bearer ${tokenB}` } },
      ),
    );
    expect(forbiddenKeyRes.status).toBe(404);

    // POST /generate with explicit raw_key embeds it cleanly
    const genRes = await app.handle(
      new Request("http://localhost/api/client-sync/generate", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokenA}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          client: "claude-code",
          raw_key: "gw_live_explicit_raw_key",
          base_url: "https://my-gw.internal",
        }),
      }),
    );
    expect(genRes.status).toBe(200);
    const genJson = (await genRes.json()) as {
      env_vars: { ANTHROPIC_AUTH_TOKEN: string; ANTHROPIC_BASE_URL: string };
    };
    expect(genJson.env_vars.ANTHROPIC_AUTH_TOKEN).toBe("gw_live_explicit_raw_key");
    expect(genJson.env_vars.ANTHROPIC_BASE_URL).toBe("https://my-gw.internal");
  });
});
