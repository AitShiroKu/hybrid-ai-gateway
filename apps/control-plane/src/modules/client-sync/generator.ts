import type {
  ClientSyncResponse,
  ClientSyncTarget,
} from "@gateway/shared-types";

export interface GenerateClientConfigInput {
  client: ClientSyncTarget;
  baseUrl: string;
  apiKey: string;
  model?: string;
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
}

function sanitizeTomlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function generateClientConfig(
  input: GenerateClientConfigInput,
): ClientSyncResponse {
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const v1BaseUrl = `${baseUrl}/v1`;
  const apiKey = input.apiKey;

  if (input.client === "claude-code") {
    const model = input.model ?? "claude-sonnet-4-20250514";
    const envVars: Record<string, string> = {
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: apiKey,
      ANTHROPIC_MODEL: model,
    };
    const settingsJson = {
      env: envVars,
    };
    const instructions = [
      "Save this file to ~/.claude/settings.json, or export the environment variables in your shell:",
      `export ANTHROPIC_BASE_URL=${shellSingleQuote(baseUrl)}`,
      `export ANTHROPIC_AUTH_TOKEN=${shellSingleQuote(apiKey)}`,
      `export ANTHROPIC_MODEL=${shellSingleQuote(model)}`,
      "claude",
    ].join("\n");

    return {
      client: "claude-code",
      filename: "settings.json",
      content: JSON.stringify(settingsJson, null, 2),
      env_vars: envVars,
      instructions,
    };
  }

  if (input.client === "codex") {
    const model = input.model ?? "gpt-4o";
    const envVars: Record<string, string> = {
      OPENAI_API_KEY: apiKey,
      OPENAI_BASE_URL: v1BaseUrl,
    };
    const toml = [
      `model = "${sanitizeTomlString(model)}"`,
      `model_provider = "hybrid_gateway"`,
      "",
      "[model_providers.hybrid_gateway]",
      `name = "Hybrid AI Gateway"`,
      `base_url = "${sanitizeTomlString(v1BaseUrl)}"`,
      `env_key = "OPENAI_API_KEY"`,
      `wire_api = "responses"`,
      "",
    ].join("\n");
    const instructions = [
      "Save this file to ~/.codex/config.toml and export your gateway key:",
      `export OPENAI_API_KEY=${shellSingleQuote(apiKey)}`,
      `export OPENAI_BASE_URL=${shellSingleQuote(v1BaseUrl)}`,
      "codex",
    ].join("\n");

    return {
      client: "codex",
      filename: "config.toml",
      content: toml,
      env_vars: envVars,
      instructions,
    };
  }

  // vscode (VS Code Copilot / Cline / Continue compatible JSON snippet)
  const model = input.model ?? "gpt-4o";
  const envVars: Record<string, string> = {
    OPENAI_API_KEY: apiKey,
    OPENAI_BASE_URL: v1BaseUrl,
  };
  const snippet = {
    gateway: {
      provider: "openai-compatible",
      baseUrl: v1BaseUrl,
      apiKey,
      model,
    },
    cline: {
      apiProvider: "openai",
      openAiBaseUrl: v1BaseUrl,
      openAiApiKey: apiKey,
      openAiModelId: model,
    },
    continue: {
      models: [
        {
          title: `Hybrid Gateway (${model})`,
          provider: "openai",
          model,
          apiBase: v1BaseUrl,
          apiKey,
        },
      ],
    },
    vscodeCopilot: {
      "github.copilot.chat.customOAIModels": {
        [model]: {
          name: `Hybrid Gateway - ${model}`,
          url: `${v1BaseUrl}/chat/completions`,
          apiKey,
          toolCalling: true,
          vision: true,
        },
      },
    },
  };
  const instructions = [
    "Copy the relevant section into your VS Code settings.json, Cline provider settings, or ~/.continue/config.json.",
    "Alternatively export OPENAI_BASE_URL and OPENAI_API_KEY in your shell before launching VS Code:",
    `export OPENAI_BASE_URL=${shellSingleQuote(v1BaseUrl)}`,
    `export OPENAI_API_KEY=${shellSingleQuote(apiKey)}`,
  ].join("\n");

  return {
    client: "vscode",
    filename: "hybrid-gateway.vscode.json",
    content: JSON.stringify(snippet, null, 2),
    env_vars: envVars,
    instructions,
  };
}
