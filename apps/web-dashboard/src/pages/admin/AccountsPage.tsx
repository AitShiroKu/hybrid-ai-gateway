import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Activity, Edit3, Plus, RefreshCw, Server, Trash2 } from "lucide-react";
import {
  ACCOUNT_STATUSES,
  PROTOCOLS,
  PROVIDER_TYPES,
  type AccountStatus,
  type Protocol,
  type ProviderType,
} from "@gateway/shared-types/constants";
import { api, ApiError } from "../../lib/api";
import { formatMicroUsd, parseMicroUsd } from "../../lib/money";
import type {
  ModelPricingJson,
  PoolDTO,
  ProxyDTO,
  UpstreamAccountDTO,
} from "../../lib/types";
import { formatShortTime } from "../../lib/utils";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent } from "../../components/ui/card";
import { Dialog, DialogFooter } from "../../components/ui/dialog";
import { Input, Label, Textarea } from "../../components/ui/input";
import { Select } from "../../components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from "../../components/ui/table";
import { Banner, useToast } from "../../components/ui/toast";

interface AccountFormState {
  poolId: string;
  name: string;
  providerType: ProviderType;
  protocol: Protocol;
  baseUrl: string;
  apiKey: string;
  proxyId: string;
  supportedModels: string;
  modelAliasesJson: string;
  pricingJson: string;
  extraHeadersJson: string;
  weight: string;
  priority: string;
  status: AccountStatus;
  lowBalanceThresholdMicro: string;
  pluginCheckinBaseUrl: string;
  pluginCheckinToken: string;
  pluginMinBalanceMicro: string;
  pluginType: string;
}

const DEFAULT_PRICING_TEMPLATE = `{
  "gpt-4o": {
    "input": 2500000,
    "cached_input": 1250000,
    "output": 10000000
  }
}`;

const emptyForm = (defaultPoolId = ""): AccountFormState => ({
  poolId: defaultPoolId,
  name: "",
  providerType: "openai",
  protocol: "openai_chat",
  baseUrl: "https://api.openai.com",
  apiKey: "",
  proxyId: "",
  supportedModels: "gpt-4o, gpt-4o-mini",
  modelAliasesJson: "{}",
  pricingJson: DEFAULT_PRICING_TEMPLATE,
  extraHeadersJson: "{}",
  weight: "100",
  priority: "100",
  status: "active",
  lowBalanceThresholdMicro: "",
  pluginCheckinBaseUrl: "",
  pluginCheckinToken: "",
  pluginMinBalanceMicro: "",
  pluginType: "",
});

function accountToForm(a: UpstreamAccountDTO): AccountFormState {
  const pc = a.plugin_config ?? {};
  return {
    poolId: a.pool_id,
    name: a.name,
    providerType: a.provider_type,
    protocol: a.protocol,
    baseUrl: a.base_url,
    apiKey: "",
    proxyId: a.proxy_id ?? "",
    supportedModels: a.supported_models.join(", "),
    modelAliasesJson: JSON.stringify(a.model_aliases ?? {}, null, 2),
    pricingJson: JSON.stringify(a.pricing_per_1m_micro ?? {}, null, 2),
    extraHeadersJson: JSON.stringify(a.extra_headers ?? {}, null, 2),
    weight: String(a.weight),
    priority: String(a.priority),
    status: a.status,
    lowBalanceThresholdMicro: a.low_balance_threshold_micro ?? "",
    pluginCheckinBaseUrl:
      typeof pc.checkin_base_url === "string" ? pc.checkin_base_url : "",
    pluginCheckinToken:
      typeof pc.checkin_token === "string" ? pc.checkin_token : "",
    pluginMinBalanceMicro:
      typeof pc.min_balance_threshold_micro === "string" ||
      typeof pc.min_balance_threshold_micro === "number"
        ? String(pc.min_balance_threshold_micro)
        : "",
    pluginType: typeof pc.plugin === "string" ? pc.plugin : "",
  };
}

function statusBadgeVariant(
  status: AccountStatus,
): "success" | "warning" | "destructive" | "secondary" {
  switch (status) {
    case "active":
      return "success";
    case "cooldown":
    case "low_balance":
      return "warning";
    case "disabled":
      return "secondary";
    default:
      return "destructive";
  }
}

function parseJsonObject<T>(raw: string, label: string): T {
  const trimmed = raw.trim();
  if (!trimmed) return {} as T;
  const parsed = JSON.parse(trimmed) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return parsed as T;
}

export function AccountsPage() {
  const toast = useToast();
  const [accounts, setAccounts] = useState<UpstreamAccountDTO[]>([]);
  const [pools, setPools] = useState<PoolDTO[]>([]);
  const [proxies, setProxies] = useState<ProxyDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [checkingId, setCheckingId] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<UpstreamAccountDTO | null>(null);
  const [form, setForm] = useState<AccountFormState>(emptyForm());
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [aRes, pRes, pxRes] = await Promise.all([
        api.admin.accounts.list(),
        api.admin.pools.list(),
        api.admin.proxies.list(),
      ]);
      setAccounts(aRes);
      setPools(pRes);
      setProxies(pxRes);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Failed to load upstream accounts.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const openCreate = () => {
    setEditing(null);
    setForm(emptyForm(pools[0]?.id ?? ""));
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (a: UpstreamAccountDTO) => {
    setEditing(a);
    setForm(accountToForm(a));
    setFormError(null);
    setFormOpen(true);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    try {
      if (!form.poolId) throw new Error("Select a smart pool.");
      if (!form.name.trim()) throw new Error("Account name is required.");
      if (!form.baseUrl.trim()) throw new Error("Base URL is required.");
      if (!editing && !form.apiKey.trim()) {
        throw new Error("Upstream API key is required for new accounts.");
      }

      const supportedModels = form.supportedModels
        .split(/[\n,]/)
        .map((m) => m.trim())
        .filter(Boolean);
      const modelAliases = parseJsonObject<Record<string, string>>(
        form.modelAliasesJson,
        "Model aliases",
      );
      const pricingMap = parseJsonObject<Record<string, ModelPricingJson>>(
        form.pricingJson,
        "Pricing JSON",
      );
      for (const [model, rates] of Object.entries(pricingMap)) {
        if (
          !rates ||
          !Number.isInteger(rates.input) ||
          !Number.isInteger(rates.cached_input) ||
          !Number.isInteger(rates.output) ||
          rates.input < 0 ||
          rates.cached_input < 0 ||
          rates.output < 0
        ) {
          throw new Error(
            `Pricing for "${model}" must use non-negative integers for input, cached_input, and output.`,
          );
        }
      }
      const extraHeaders = parseJsonObject<Record<string, string>>(
        form.extraHeadersJson,
        "Extra headers",
      );

      if (!/^\d+$/.test(form.weight.trim()) || !/^\d+$/.test(form.priority.trim())) {
        throw new Error("Weight and priority must be non-negative integers.");
      }

      let lowBalMicro: string | null = null;
      if (form.lowBalanceThresholdMicro.trim()) {
        const v = parseMicroUsd(form.lowBalanceThresholdMicro.trim());
        if (v < 0n) throw new Error("Low balance threshold cannot be negative.");
        lowBalMicro = v.toString();
      }

      const pluginConfig: Record<string, unknown> = {
        ...(editing?.plugin_config ?? {}),
      };
      if (form.pluginType.trim()) {
        pluginConfig.plugin = form.pluginType.trim();
      } else {
        delete pluginConfig.plugin;
      }
      if (form.pluginCheckinBaseUrl.trim()) {
        pluginConfig.checkin_base_url = form.pluginCheckinBaseUrl.trim();
      } else {
        delete pluginConfig.checkin_base_url;
      }
      if (form.pluginCheckinToken.trim()) {
        pluginConfig.checkin_token = form.pluginCheckinToken.trim();
      }
      if (form.pluginMinBalanceMicro.trim()) {
        const minV = parseMicroUsd(form.pluginMinBalanceMicro.trim());
        if (minV < 0n) throw new Error("Plugin min balance threshold cannot be negative.");
        pluginConfig.min_balance_threshold_micro = minV.toString();
      } else {
        delete pluginConfig.min_balance_threshold_micro;
      }

      setSaving(true);
      const common = {
        pool_id: form.poolId,
        name: form.name.trim(),
        provider_type: form.providerType,
        protocol: form.protocol,
        base_url: form.baseUrl.trim(),
        proxy_id: form.proxyId || null,
        supported_models: supportedModels,
        model_aliases: modelAliases,
        pricing_per_1m_micro: pricingMap,
        extra_headers: extraHeaders,
        plugin_config: pluginConfig,
        weight: Number(form.weight.trim()),
        priority: Number(form.priority.trim()),
        status: form.status,
        low_balance_threshold_micro: lowBalMicro,
      };

      if (editing) {
        await api.admin.accounts.update(editing.id, {
          ...common,
          ...(form.apiKey.trim() ? { api_key: form.apiKey.trim() } : {}),
        });
        toast.success("Account updated", common.name);
      } else {
        await api.admin.accounts.create({
          ...common,
          api_key: form.apiKey.trim(),
        });
        toast.success("Account created", common.name);
      }
      setFormOpen(false);
      await loadData();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to save account.");
    } finally {
      setSaving(false);
    }
  };

  const handleCheckin = async (a: UpstreamAccountDTO) => {
    setCheckingId(a.id);
    try {
      const res = await api.admin.accounts.checkin(a.id);
      toast.success(
        `Check-in complete — ${res.status}`,
        `${a.name}${res.latency_ms !== null ? ` (${res.latency_ms}ms)` : ""}${res.reason ? `: ${res.reason}` : ""}`,
      );
      await loadData();
    } catch (err) {
      toast.error(
        "Check-in failed",
        err instanceof ApiError ? err.message : undefined,
      );
    } finally {
      setCheckingId(null);
    }
  };

  const handleDelete = async (a: UpstreamAccountDTO) => {
    if (!window.confirm(`Delete upstream account "${a.name}"?`)) return;
    try {
      await api.admin.accounts.remove(a.id);
      toast.success("Account deleted", a.name);
      await loadData();
    } catch (err) {
      toast.error(
        "Failed to delete account",
        err instanceof ApiError ? err.message : undefined,
      );
    }
  };

  const poolMap = new Map(pools.map((p) => [p.id, p]));
  const proxyMap = new Map(proxies.map((p) => [p.id, p]));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            Upstream Accounts
          </h1>
          <p className="text-xs text-muted">
            Official API & relay accounts only. API keys are encrypted with AES-256-GCM at rest and always masked in API responses.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void loadData()} loading={loading}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
          <Button variant="accent" size="sm" onClick={openCreate}>
            <Plus className="h-3.5 w-3.5" />
            Add Account
          </Button>
        </div>
      </div>

      {error ? <Banner variant="error" title="Could not load accounts" description={error} /> : null}

      <Card>
        <CardContent className="p-0">
          <TableContainer>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Account / Pool</TableHead>
                  <TableHead>Provider / Protocol</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Balance</TableHead>
                  <TableHead>Key / Proxy</TableHead>
                  <TableHead className="text-right">Priority / Weight</TableHead>
                  <TableHead>Last Check-in</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {accounts.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={8} className="py-12 text-center text-subtle">
                      {loading ? "Loading upstream accounts…" : "No upstream accounts configured."}
                    </TableCell>
                  </TableRow>
                ) : (
                  accounts.map((a) => {
                    const pool = poolMap.get(a.pool_id);
                    const proxy = a.proxy_id ? proxyMap.get(a.proxy_id) : undefined;
                    return (
                      <TableRow key={a.id}>
                        <TableCell>
                          <div className="flex items-center gap-2 font-medium text-foreground">
                            <Server className="h-3.5 w-3.5 text-accent" />
                            <span>{a.name}</span>
                          </div>
                          <div className="text-[11px] text-subtle">
                            Pool: {pool?.name ?? a.pool_id.slice(0, 8)}
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col gap-1">
                            <Badge variant="outline" className="w-fit font-mono text-[10px]">
                              {a.provider_type}
                            </Badge>
                            <span className="font-mono text-[10px] text-subtle">
                              {a.protocol}
                            </span>
                          </div>
                        </TableCell>
                        <TableCell>
                          <Badge variant={statusBadgeVariant(a.status)}>
                            {a.status}
                          </Badge>
                          {a.last_error ? (
                            <div
                              className="mt-1 max-w-[160px] truncate text-[10px] text-danger"
                              title={a.last_error}
                            >
                              {a.last_error}
                            </div>
                          ) : null}
                        </TableCell>
                        <TableCell className="font-mono text-[11px] tabular-nums whitespace-nowrap">
                          {a.balance_micro !== null ? (
                            formatMicroUsd(a.balance_micro)
                          ) : (
                            <span className="text-subtle">—</span>
                          )}
                        </TableCell>
                        <TableCell className="font-mono text-[11px] text-muted">
                          <div>{a.api_key_masked || "••••••••"}</div>
                          <div className="text-[10px] text-subtle">
                            {proxy ? `via ${proxy.name}` : "direct"}
                          </div>
                        </TableCell>
                        <TableCell className="text-right font-mono text-[11px] tabular-nums text-muted">
                          P{a.priority} / W{a.weight}
                        </TableCell>
                        <TableCell className="whitespace-nowrap font-mono text-[11px] text-subtle">
                          {formatShortTime(a.last_checkin_at)}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="inline-flex items-center gap-1">
                            <Button
                              variant="outline"
                              size="sm"
                              loading={checkingId === a.id}
                              onClick={() => void handleCheckin(a)}
                              title="Trigger manual health & balance check-in"
                            >
                              <Activity className="h-3 w-3" />
                              Check-in
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              title="Edit account"
                              aria-label="Edit account"
                              onClick={() => openEdit(a)}
                            >
                              <Edit3 className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              title="Delete account"
                              aria-label="Delete account"
                              className="hover:text-danger"
                              onClick={() => void handleDelete(a)}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })
                )}
              </TableBody>
            </Table>
          </TableContainer>
        </CardContent>
      </Card>

      <Dialog
        open={formOpen}
        onOpenChange={setFormOpen}
        title={editing ? `Edit Account — ${editing.name}` : "Add Upstream Account"}
        description="Official API keys and authorized relay endpoints only. Secrets are encrypted server-side and masked on read."
        maxWidthClass="max-w-3xl"
      >
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          {formError ? (
            <Banner variant="error" title="Validation error" description={formError} />
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="acc-pool">Smart Pool</Label>
              <Select
                id="acc-pool"
                value={form.poolId}
                onChange={(e) => setForm({ ...form, poolId: e.target.value })}
                required
              >
                <option value="">Select pool…</option>
                {pools.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="acc-name">Account Name</Label>
              <Input
                id="acc-name"
                placeholder="openai-primary"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="acc-provider">Provider Type</Label>
              <Select
                id="acc-provider"
                value={form.providerType}
                onChange={(e) =>
                  setForm({ ...form, providerType: e.target.value as ProviderType })
                }
              >
                {PROVIDER_TYPES.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="acc-proto">Upstream Protocol</Label>
              <Select
                id="acc-proto"
                value={form.protocol}
                onChange={(e) => setForm({ ...form, protocol: e.target.value as Protocol })}
              >
                {PROTOCOLS.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </Select>
            </div>

            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="acc-url">Official Base URL</Label>
              <Input
                id="acc-url"
                placeholder="https://api.openai.com"
                value={form.baseUrl}
                onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                className="font-mono text-xs"
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="acc-key">
                API Key {editing ? "(leave blank to keep existing)" : ""}
              </Label>
              <Input
                id="acc-key"
                type="password"
                placeholder={editing ? "••••••••••••" : "sk-..."}
                value={form.apiKey}
                onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                className="font-mono text-xs"
                autoComplete="off"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="acc-proxy">Assigned Proxy (optional)</Label>
              <Select
                id="acc-proxy"
                value={form.proxyId}
                onChange={(e) => setForm({ ...form, proxyId: e.target.value })}
              >
                <option value="">Direct egress (no proxy)</option>
                {proxies.map((px) => (
                  <option key={px.id} value={px.id}>
                    {px.name} ({px.protocol}://{px.host}:{px.port})
                  </option>
                ))}
              </Select>
            </div>

            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="acc-models">Supported Models (comma-separated)</Label>
              <Input
                id="acc-models"
                placeholder="gpt-4o, gpt-4o-mini"
                value={form.supportedModels}
                onChange={(e) => setForm({ ...form, supportedModels: e.target.value })}
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="acc-weight">Weight</Label>
              <Input
                id="acc-weight"
                value={form.weight}
                onChange={(e) => setForm({ ...form, weight: e.target.value })}
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="acc-priority">Priority Tier (higher = preferred)</Label>
              <Input
                id="acc-priority"
                value={form.priority}
                onChange={(e) => setForm({ ...form, priority: e.target.value })}
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="acc-status">Status</Label>
              <Select
                id="acc-status"
                value={form.status}
                onChange={(e) =>
                  setForm({ ...form, status: e.target.value as AccountStatus })
                }
              >
                {ACCOUNT_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="acc-lowbal">Low Balance Threshold (micro_usd)</Label>
              <Input
                id="acc-lowbal"
                placeholder="e.g. 5000000 ($5.00)"
                value={form.lowBalanceThresholdMicro}
                onChange={(e) =>
                  setForm({ ...form, lowBalanceThresholdMicro: e.target.value })
                }
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="acc-pricing">
                Pricing per 1M Tokens (integer micro_usd JSON)
              </Label>
              <Textarea
                id="acc-pricing"
                value={form.pricingJson}
                onChange={(e) => setForm({ ...form, pricingJson: e.target.value })}
                className="font-mono text-xs min-h-[110px]"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="acc-aliases">Model Aliases (JSON)</Label>
              <Textarea
                id="acc-aliases"
                value={form.modelAliasesJson}
                onChange={(e) => setForm({ ...form, modelAliasesJson: e.target.value })}
                className="font-mono text-xs min-h-[76px]"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="acc-headers">Extra Headers (JSON)</Label>
              <Textarea
                id="acc-headers"
                value={form.extraHeadersJson}
                onChange={(e) => setForm({ ...form, extraHeadersJson: e.target.value })}
                className="font-mono text-xs min-h-[76px]"
              />
            </div>
          </div>

          {/* Plugin config (incl. xingchi check-in) */}
          <div className="rounded-lg border border-border bg-surface-muted/35 p-4 space-y-3">
            <div>
              <div className="text-xs font-semibold text-foreground">
                Balance Check-In Plugin Config (optional, e.g. <code className="font-mono">xingchi</code>)
              </div>
              <div className="text-[11px] text-subtle">
                Used by the background health/balance worker for automated check-in probes.
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="acc-plugin-type">Plugin Identifier</Label>
                <Input
                  id="acc-plugin-type"
                  placeholder="xingchi"
                  value={form.pluginType}
                  onChange={(e) => setForm({ ...form, pluginType: e.target.value })}
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="acc-plugin-minbal">Min Balance Threshold (micro_usd)</Label>
                <Input
                  id="acc-plugin-minbal"
                  placeholder="1000000"
                  value={form.pluginMinBalanceMicro}
                  onChange={(e) =>
                    setForm({ ...form, pluginMinBalanceMicro: e.target.value })
                  }
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="acc-plugin-url">Check-In Base URL</Label>
                <Input
                  id="acc-plugin-url"
                  placeholder="https://relay.example.com"
                  value={form.pluginCheckinBaseUrl}
                  onChange={(e) =>
                    setForm({ ...form, pluginCheckinBaseUrl: e.target.value })
                  }
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="acc-plugin-tok">Check-In Bearer Token (optional)</Label>
                <Input
                  id="acc-plugin-tok"
                  type="password"
                  placeholder="encrypted server-side"
                  value={form.pluginCheckinToken}
                  onChange={(e) =>
                    setForm({ ...form, pluginCheckinToken: e.target.value })
                  }
                  className="font-mono text-xs"
                  autoComplete="off"
                />
              </div>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setFormOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="accent" loading={saving}>
              {editing ? "Save account" : "Create account"}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>
    </div>
  );
}
