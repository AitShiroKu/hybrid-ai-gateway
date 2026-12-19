import type { ClientSyncResponse, ClientSyncTarget } from "./types";

export const CLIENT_SYNC_META: Record<
  ClientSyncTarget,
  {
    label: string;
    shortLabel: string;
    targetPath: string;
    description: string;
    defaultMime: string;
  }
> = {
  "claude-code": {
    label: "Claude Code",
    shortLabel: "Claude Code",
    targetPath: "~/.claude/settings.json",
    description: "Route Anthropic Messages API traffic through your virtual key & Turn-Guard.",
    defaultMime: "application/json",
  },
  codex: {
    label: "Codex CLI",
    shortLabel: "Codex CLI",
    targetPath: "~/.codex/config.toml",
    description: "Configure OpenAI Responses / Chat CLI with gateway base URL and API key.",
    defaultMime: "text/plain",
  },
  vscode: {
    label: "VS Code (Copilot / Cline / Continue)",
    shortLabel: "VS Code / Cline",
    targetPath: "provider-config.json",
    description: "Drop-in OpenAI-compatible provider config for editor coding agents.",
    defaultMime: "application/json",
  },
};

/**
 * Replaces masked placeholder tokens inside downloaded/copied client snippets
 * strictly client-side when a newly minted plaintext key is provided.
 * Raw keys are never sent back to the Control Plane.
 */
export function applyLocalApiKeyOverride(
  config: ClientSyncResponse,
  rawKeyInput: string,
  keyPrefix?: string,
): ClientSyncResponse {
  const rawKey = rawKeyInput.trim();
  if (!rawKey) return config;

  const replaceToken = (text: string): string => {
    let next = text;
    const placeholders = [
      "<YOUR_VIRTUAL_KEY>",
      "<YOUR_API_KEY>",
      "YOUR_VIRTUAL_KEY",
      "YOUR_API_KEY",
      "sk-gw-REPLACE_ME",
      "gw_live_REPLACE_ME",
    ];
    for (const ph of placeholders) {
      next = next.replaceAll(ph, rawKey);
    }
    if (keyPrefix && keyPrefix.length >= 4) {
      // Handle masked values like "sk-gw-ab12..." or "sk-gw-ab12••••"
      const escaped = keyPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const maskRegex = new RegExp(`${escaped}(?:\\.{3}|…|•+|\\*+)`, "g");
      next = next.replace(maskRegex, rawKey);
    }
    return next;
  };

  const nextEnvVars: Record<string, string> = {};
  for (const [k, v] of Object.entries(config.env_vars)) {
    const isAuthVar = /KEY|TOKEN|SECRET/i.test(k);
    nextEnvVars[k] = isAuthVar ? rawKey : replaceToken(v);
  }

  return {
    ...config,
    content: replaceToken(config.content),
    env_vars: nextEnvVars,
  };
}

export function formatEnvExports(envVars: Record<string, string>): string {
  return Object.entries(envVars)
    .map(([k, v]) => `export ${k}="${v.replaceAll('"', '\\"')}"`)
    .join("\n");
}

export function downloadTextFile(
  filename: string,
  content: string,
  mimeType = "text/plain;charset=utf-8",
): void {
  const safeName = filename.split("/").pop() || "gateway-config.txt";
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = safeName;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
