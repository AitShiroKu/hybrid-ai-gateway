import { useEffect, useMemo, useState } from "react";
import { Download, RefreshCw, Terminal } from "lucide-react";
import { api, ApiError, getGatewayPublicUrl } from "../lib/api";
import {
  CLIENT_SYNC_META,
  applyLocalApiKeyOverride,
  downloadTextFile,
  formatEnvExports,
} from "../lib/client-configs";
import type { ClientSyncResponse, ClientSyncTarget, VirtualKeyDTO } from "../lib/types";

const CLIENT_SYNC_TARGETS: readonly ClientSyncTarget[] = [
  "claude-code",
  "codex",
  "vscode",
];
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy-button";
import { Dialog } from "./ui/dialog";
import { Input, Label } from "./ui/input";
import { Select } from "./ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import { Banner } from "./ui/toast";

interface ClientSetupPanelProps {
  keys: VirtualKeyDTO[];
  initialKeyId?: string;
  initialRawKey?: string;
  compact?: boolean;
}

export function ClientSetupPanel({
  keys,
  initialKeyId,
  initialRawKey = "",
  compact = false,
}: ClientSetupPanelProps) {
  const [client, setClient] = useState<ClientSyncTarget>("claude-code");
  const [selectedKeyId, setSelectedKeyId] = useState<string>(
    initialKeyId ?? keys[0]?.id ?? "",
  );
  const [rawKey, setRawKey] = useState<string>(initialRawKey);
  const [model, setModel] = useState<string>("");
  const [baseUrl, setBaseUrl] = useState<string>(() => getGatewayPublicUrl());
  const [config, setConfig] = useState<ClientSyncResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialKeyId) {
      setSelectedKeyId(initialKeyId);
    } else if (!selectedKeyId && keys[0]?.id) {
      setSelectedKeyId(keys[0].id);
    }
  }, [initialKeyId, keys, selectedKeyId]);

  useEffect(() => {
    if (initialRawKey) {
      setRawKey(initialRawKey);
    }
  }, [initialRawKey]);

  const activeKey = useMemo(
    () => keys.find((k) => k.id === selectedKeyId) ?? null,
    [keys, selectedKeyId],
  );

  const loadConfig = async (target: ClientSyncTarget, keyId: string) => {
    if (!keyId) {
      setConfig(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const normalizedBase = baseUrl.trim();
      const trimmedModel = model.trim();
      const res =
        trimmedModel || normalizedBase
          ? await api.clientSync.generate({
              client: target,
              key_id: keyId,
              model: trimmedModel || undefined,
              base_url: normalizedBase || undefined,
            })
          : await api.clientSync.getConfig(target, keyId);
      setConfig(res);
    } catch (err) {
      setConfig(null);
      setError(
        err instanceof ApiError ? err.message : "Failed to generate client configuration.",
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (selectedKeyId) {
      void loadConfig(client, selectedKeyId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, selectedKeyId]);

  const resolvedConfig = useMemo(() => {
    if (!config) return null;
    return applyLocalApiKeyOverride(config, rawKey, activeKey?.key_prefix);
  }, [config, rawKey, activeKey?.key_prefix]);

  const envExportBlock = useMemo(() => {
    if (!resolvedConfig) return "";
    return formatEnvExports(resolvedConfig.env_vars);
  }, [resolvedConfig]);

  const meta = CLIENT_SYNC_META[client];

  return (
    <div className="space-y-4">
      <div className={compact ? "grid gap-3 sm:grid-cols-2" : "grid gap-4 md:grid-cols-2 xl:grid-cols-4"}>
        <div className="space-y-1.5">
          <Label htmlFor="sync-key-select">Virtual API Key</Label>
          <Select
            id="sync-key-select"
            value={selectedKeyId}
            onChange={(e) => setSelectedKeyId(e.target.value)}
            disabled={keys.length === 0}
          >
            {keys.length === 0 ? (
              <option value="">No virtual keys yet</option>
            ) : (
              keys.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name} ({k.key_prefix}…) [{k.status}]
                </option>
              ))
            )}
          </Select>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="sync-raw-key">Raw key (client-side only, optional)</Label>
          <Input
            id="sync-raw-key"
            type="password"
            placeholder="Paste newly minted sk-gw-..."
            value={rawKey}
            onChange={(e) => setRawKey(e.target.value)}
            className="font-mono text-xs"
            autoComplete="off"
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="sync-base-url">Gateway Base URL</Label>
          <Input
            id="sync-base-url"
            placeholder="https://gateway.example.com"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            className="font-mono text-xs"
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="sync-model">Default Model (optional)</Label>
          <div className="flex gap-2">
            <Input
              id="sync-model"
              placeholder="claude-sonnet-4-5 / gpt-4o"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              className="font-mono text-xs"
            />
            <Button
              variant="secondary"
              size="icon"
              onClick={() => void loadConfig(client, selectedKeyId)}
              loading={loading}
              disabled={!selectedKeyId}
              title="Regenerate snippet"
              aria-label="Regenerate snippet"
              className="h-9 w-9 shrink-0"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </div>

      {keys.length === 0 ? (
        <Banner
          variant="info"
          title="Create a virtual key first"
          description="Head to API Keys to mint a key before generating ready-to-paste agent configs."
        />
      ) : null}

      <Tabs
        value={client}
        onValueChange={(next) => setClient(next as ClientSyncTarget)}
      >
        <TabsList>
          {CLIENT_SYNC_TARGETS.map((target) => (
            <TabsTrigger key={target} value={target}>
              <Terminal className="h-3.5 w-3.5" />
              {CLIENT_SYNC_META[target].shortLabel}
            </TabsTrigger>
          ))}
        </TabsList>

        {CLIENT_SYNC_TARGETS.map((target) => (
          <TabsContent key={target} value={target} className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-muted/40 px-3.5 py-2.5">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                  {meta.label}
                  <Badge variant="outline" className="font-mono text-[10px]">
                    {resolvedConfig?.filename ?? meta.targetPath}
                  </Badge>
                </div>
                <p className="text-xs text-muted">{meta.description}</p>
              </div>
              {resolvedConfig ? (
                <div className="flex items-center gap-2">
                  <CopyButton
                    value={resolvedConfig.content}
                    label="Copy config"
                    variant="secondary"
                  />
                  <Button
                    variant="accent"
                    size="sm"
                    onClick={() =>
                      downloadTextFile(
                        resolvedConfig.filename,
                        resolvedConfig.content,
                        meta.defaultMime,
                      )
                    }
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download
                  </Button>
                </div>
              ) : null}
            </div>

            {error ? (
              <Banner variant="error" title="Could not load config" description={error} />
            ) : null}

            {loading && !resolvedConfig ? (
              <div className="rounded-lg border border-border bg-surface-muted/40 p-6 text-center text-xs text-muted">
                Generating {meta.label} snippet…
              </div>
            ) : resolvedConfig ? (
              <div className="space-y-4">
                {Object.keys(resolvedConfig.env_vars).length > 0 ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-subtle">
                        Environment Variables
                      </span>
                      <CopyButton value={envExportBlock} label="Copy exports" size="sm" />
                    </div>
                    <pre className="overflow-x-auto rounded-lg border border-border bg-zinc-950 p-3.5 font-mono text-xs leading-relaxed text-zinc-100">
                      <code>{envExportBlock}</code>
                    </pre>
                  </div>
                ) : null}

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-subtle">
                      File Contents — {resolvedConfig.filename}
                    </span>
                    <CopyButton value={resolvedConfig.content} label="Copy file" size="sm" />
                  </div>
                  <pre className="overflow-x-auto rounded-lg border border-border bg-zinc-950 p-3.5 font-mono text-xs leading-relaxed text-zinc-100 max-h-[340px]">
                    <code>{resolvedConfig.content}</code>
                  </pre>
                </div>

                {resolvedConfig.instructions ? (
                  <div className="rounded-lg border border-border bg-surface-muted/35 p-3.5 text-xs text-muted leading-relaxed whitespace-pre-line">
                    <span className="mb-1 block text-[11px] font-semibold uppercase tracking-wider text-subtle">
                      Setup Instructions
                    </span>
                    {resolvedConfig.instructions}
                  </div>
                ) : null}
              </div>
            ) : null}
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}

interface ClientSetupModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  keys: VirtualKeyDTO[];
  initialKeyId?: string;
  initialRawKey?: string;
}

export function ClientSetupModal({
  open,
  onOpenChange,
  keys,
  initialKeyId,
  initialRawKey,
}: ClientSetupModalProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="1-Click Agent Setup"
      description="Generate ready-to-use snippets for Claude Code, Codex CLI, and VS Code coding agents. Optional raw keys stay strictly in your browser."
      maxWidthClass="max-w-3xl"
    >
      <ClientSetupPanel
        keys={keys}
        initialKeyId={initialKeyId}
        initialRawKey={initialRawKey}
        compact
      />
    </Dialog>
  );
}
