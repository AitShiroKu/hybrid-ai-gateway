import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  Ban,
  Edit3,
  KeyRound,
  Plus,
  RefreshCw,
  Shield,
  ShieldCheck,
  TerminalSquare,
  Trash2,
} from "lucide-react";
import { TURN_GUARD_STRATEGIES, type TurnGuardStrategy } from "@gateway/shared-types/constants";
import { api, ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import { formatMicroUsd, parseUsdToMicro } from "../lib/money";
import type {
  CreateVirtualKeyRequest,
  PoolDTO,
  TurnGuardPolicy,
  UpdateVirtualKeyRequest,
  VirtualKeyDTO,
} from "../lib/types";
import { formatShortTime, toDatetimeLocalValue } from "../lib/utils";
import { ClientSetupModal } from "../components/ClientSetupModal";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent } from "../components/ui/card";
import { CopyButton } from "../components/ui/copy-button";
import { Dialog, DialogFooter } from "../components/ui/dialog";
import { Input, Label, Textarea } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { Switch } from "../components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { Banner, useToast } from "../components/ui/toast";

interface KeyFormState {
  name: string;
  spendCapUsd: string;
  rpmLimit: string;
  tpmLimit: string;
  allowedModels: string;
  poolOverrideId: string;
  expiresAt: string;
  status: "active" | "disabled" | "revoked";
  guardEnabled: boolean;
  blockPromptInjection: boolean;
  redactPii: boolean;
  blockedPatterns: string;
  maxOutputTokens: string;
  tgOverrideEnabled: boolean;
  tgPolicyEnabled: boolean;
  tgStrategy: TurnGuardStrategy;
  tgMaxTurns: string;
  tgMaxInputTokens: string;
  tgKeepHead: string;
  tgKeepTail: string;
  tgPreserveSystem: boolean;
  tgPreserveToolPairs: boolean;
}

const DEFAULT_FORM: KeyFormState = {
  name: "",
  spendCapUsd: "",
  rpmLimit: "60",
  tpmLimit: "100000",
  allowedModels: "",
  poolOverrideId: "",
  expiresAt: "",
  status: "active",
  guardEnabled: false,
  blockPromptInjection: false,
  redactPii: true,
  blockedPatterns: "",
  maxOutputTokens: "",
  tgOverrideEnabled: false,
  tgPolicyEnabled: true,
  tgStrategy: "head_tail",
  tgMaxTurns: "40",
  tgMaxInputTokens: "120000",
  tgKeepHead: "2",
  tgKeepTail: "16",
  tgPreserveSystem: true,
  tgPreserveToolPairs: true,
};

function keyToForm(k: VirtualKeyDTO): KeyFormState {
  const tg = k.turn_guard_override;
  return {
    name: k.name,
    spendCapUsd:
      k.spend_cap_micro && k.spend_cap_micro !== "0"
        ? formatMicroUsd(k.spend_cap_micro, {
            includeSymbol: false,
            groupThousands: false,
            trimTrailingZeros: true,
            minDecimals: 2,
          })
        : "",
    rpmLimit: String(k.rpm_limit),
    tpmLimit: String(k.tpm_limit),
    allowedModels: k.allowed_models.join(", "),
    poolOverrideId: k.pool_override_id ?? "",
    expiresAt: toDatetimeLocalValue(k.expires_at),
    status: k.status,
    guardEnabled: k.guardrail_config.enabled,
    blockPromptInjection: k.guardrail_config.block_prompt_injection,
    redactPii: k.guardrail_config.redact_pii,
    blockedPatterns: k.guardrail_config.blocked_patterns.join("\n"),
    maxOutputTokens: k.guardrail_config.max_output_tokens
      ? String(k.guardrail_config.max_output_tokens)
      : "",
    tgOverrideEnabled: Boolean(tg),
    tgPolicyEnabled: tg?.enabled ?? true,
    tgStrategy: tg?.strategy ?? "head_tail",
    tgMaxTurns: String(tg?.max_turns ?? 40),
    tgMaxInputTokens: String(tg?.max_input_tokens ?? 120_000),
    tgKeepHead: String(tg?.keep_head_turns ?? 2),
    tgKeepTail: String(tg?.keep_tail_turns ?? 16),
    tgPreserveSystem: tg?.preserve_system_messages ?? true,
    tgPreserveToolPairs: tg?.preserve_tool_pairs ?? true,
  };
}

function parseIntField(raw: string, label: string, min = 0): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min) {
    throw new Error(`${label} must be an integer >= ${min}.`);
  }
  return n;
}

export function KeysPage() {
  const { canWrite, isAdmin } = useAuth();
  const toast = useToast();

  const [keys, setKeys] = useState<VirtualKeyDTO[]>([]);
  const [pools, setPools] = useState<PoolDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<VirtualKeyDTO | null>(null);
  const [form, setForm] = useState<KeyFormState>(DEFAULT_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [revealed, setRevealed] = useState<{
    key: VirtualKeyDTO;
    plaintext: string;
  } | null>(null);

  const [setupTarget, setSetupTarget] = useState<{
    keyId: string;
    rawKey?: string;
  } | null>(null);

  const loadKeys = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.keys.list();
      setKeys(res.items);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load API keys.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  useEffect(() => {
    if (!isAdmin) return;
    api.admin.pools
      .list()
      .then(setPools)
      .catch(() => {
        // Optional dropdown enhancement; ignore if unavailable.
      });
  }, [isAdmin]);

  const openCreate = () => {
    setEditingKey(null);
    setForm(DEFAULT_FORM);
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (k: VirtualKeyDTO) => {
    setEditingKey(k);
    setForm(keyToForm(k));
    setFormError(null);
    setFormOpen(true);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);

    try {
      if (!form.name.trim()) {
        throw new Error("Key name is required.");
      }

      const spendCapMicro = form.spendCapUsd.trim()
        ? parseUsdToMicro(form.spendCapUsd.trim()).toString()
        : null;
      const rpmLimit = parseIntField(form.rpmLimit, "RPM limit", 0);
      const tpmLimit = parseIntField(form.tpmLimit, "TPM limit", 0);
      const allowedModels = form.allowedModels
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const blockedPatterns = form.blockedPatterns
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const maxOutputTokens = form.maxOutputTokens.trim()
        ? parseIntField(form.maxOutputTokens, "Max output tokens", 1)
        : null;

      let turnGuardOverride: TurnGuardPolicy | null = null;
      if (form.tgOverrideEnabled) {
        turnGuardOverride = {
          enabled: form.tgPolicyEnabled,
          strategy: form.tgStrategy,
          max_turns: parseIntField(form.tgMaxTurns, "Max turns", 1),
          max_input_tokens: parseIntField(
            form.tgMaxInputTokens,
            "Max input tokens",
            1,
          ),
          keep_head_turns: parseIntField(form.tgKeepHead, "Keep head turns", 0),
          keep_tail_turns: parseIntField(form.tgKeepTail, "Keep tail turns", 1),
          preserve_system_messages: form.tgPreserveSystem,
          preserve_tool_pairs: form.tgPreserveToolPairs,
        };
      }

      const expiresAt = form.expiresAt.trim()
        ? new Date(form.expiresAt).toISOString()
        : null;

      setSaving(true);
      if (editingKey) {
        const payload: UpdateVirtualKeyRequest = {
          name: form.name.trim(),
          status: form.status,
          spend_cap_micro: spendCapMicro,
          allowed_models: allowedModels,
          rpm_limit: rpmLimit,
          tpm_limit: tpmLimit,
          pool_override_id: form.poolOverrideId.trim() || null,
          guardrail_config: {
            enabled: form.guardEnabled,
            block_prompt_injection: form.blockPromptInjection,
            redact_pii: form.redactPii,
            blocked_patterns: blockedPatterns,
            max_output_tokens: maxOutputTokens,
          },
          turn_guard_override: turnGuardOverride,
          expires_at: expiresAt,
        };
        const res = await api.keys.update(editingKey.id, payload);
        setKeys((prev) => prev.map((k) => (k.id === res.key.id ? res.key : k)));
        toast.success("Virtual key updated", res.key.name);
        setFormOpen(false);
      } else {
        const payload: CreateVirtualKeyRequest = {
          name: form.name.trim(),
          spend_cap_micro: spendCapMicro,
          allowed_models: allowedModels,
          rpm_limit: rpmLimit,
          tpm_limit: tpmLimit,
          pool_override_id: form.poolOverrideId.trim() || null,
          guardrail_config: {
            enabled: form.guardEnabled,
            block_prompt_injection: form.blockPromptInjection,
            redact_pii: form.redactPii,
            blocked_patterns: blockedPatterns,
            max_output_tokens: maxOutputTokens,
          },
          turn_guard_override: turnGuardOverride,
          expires_at: expiresAt,
        };
        const res = await api.keys.create(payload);
        setKeys((prev) => [res.key, ...prev]);
        setFormOpen(false);
        setRevealed({ key: res.key, plaintext: res.plaintext_key });
        toast.success("Virtual key created", "Copy your raw key now — it is shown once.");
      }
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : "Failed to save virtual key.",
      );
    } finally {
      setSaving(false);
    }
  };

  const handleToggleDisable = async (k: VirtualKeyDTO) => {
    const nextStatus = k.status === "active" ? "disabled" : "active";
    try {
      const res = await api.keys.update(k.id, { status: nextStatus });
      setKeys((prev) => prev.map((item) => (item.id === res.key.id ? res.key : item)));
      toast.success(`Key ${nextStatus}`, res.key.name);
    } catch (err) {
      toast.error(
        "Failed to update key status",
        err instanceof ApiError ? err.message : undefined,
      );
    }
  };

  const handleRevoke = async (k: VirtualKeyDTO) => {
    if (!window.confirm(`Revoke "${k.name}"? Any agent using this key will be rejected immediately.`)) {
      return;
    }
    try {
      if (isAdmin) {
        await api.keys.remove(k.id);
      } else {
        await api.keys.update(k.id, { status: "revoked" });
      }
      await loadKeys();
      toast.success("Virtual key revoked", k.name);
    } catch (err) {
      toast.error(
        "Failed to revoke key",
        err instanceof ApiError ? err.message : undefined,
      );
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            Virtual API Keys
          </h1>
          <p className="text-xs text-muted">
            Issue scoped tenant keys with exact integer micro-USD spend caps, ACLs, guardrails, and opt-in Turn-Guard overrides.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void loadKeys()} loading={loading}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
          {canWrite ? (
            <Button variant="accent" size="sm" onClick={openCreate}>
              <Plus className="h-3.5 w-3.5" />
              Create Key
            </Button>
          ) : null}
        </div>
      </div>

      {error ? <Banner variant="error" title="Unable to load keys" description={error} /> : null}

      <Card>
        <CardContent className="p-0">
          <TableContainer>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name / Prefix</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Spend / Cap</TableHead>
                  <TableHead>Rate Limits</TableHead>
                  <TableHead>Models</TableHead>
                  <TableHead>Policies</TableHead>
                  <TableHead>Expires</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {keys.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={8} className="py-12 text-center text-subtle">
                      {loading ? "Loading virtual keys…" : "No virtual keys created yet."}
                    </TableCell>
                  </TableRow>
                ) : (
                  keys.map((k) => {
                    const unlimited = !k.spend_cap_micro || k.spend_cap_micro === "0";
                    return (
                      <TableRow key={k.id}>
                        <TableCell>
                          <div className="font-medium text-foreground">{k.name}</div>
                          <div className="font-mono text-[11px] text-subtle">
                            {k.key_prefix}••••
                          </div>
                        </TableCell>
                        <TableCell>
                          <Badge
                            variant={
                              k.status === "active"
                                ? "success"
                                : k.status === "disabled"
                                  ? "warning"
                                  : "destructive"
                            }
                          >
                            {k.status}
                          </Badge>
                        </TableCell>
                        <TableCell className="font-mono text-[11px] tabular-nums whitespace-nowrap">
                          <div className="text-foreground font-medium">
                            {formatMicroUsd(k.spent_micro)}
                          </div>
                          <div className="text-subtle">
                            {unlimited
                              ? "Unlimited cap"
                              : `of ${formatMicroUsd(k.spend_cap_micro!)}`}
                          </div>
                        </TableCell>
                        <TableCell className="font-mono text-[11px] tabular-nums text-muted whitespace-nowrap">
                          <div>{k.rpm_limit.toLocaleString()} RPM</div>
                          <div className="text-subtle">
                            {k.tpm_limit.toLocaleString()} TPM
                          </div>
                        </TableCell>
                        <TableCell>
                          {k.allowed_models.length === 0 ||
                          k.allowed_models.includes("*") ? (
                            <Badge variant="secondary">All models</Badge>
                          ) : (
                            <div className="flex flex-wrap gap-1 max-w-[200px]">
                              {k.allowed_models.slice(0, 2).map((m) => (
                                <Badge key={m} variant="outline" className="font-mono text-[10px]">
                                  {m}
                                </Badge>
                              ))}
                              {k.allowed_models.length > 2 ? (
                                <Badge variant="secondary" className="text-[10px]">
                                  +{k.allowed_models.length - 2}
                                </Badge>
                              ) : null}
                            </div>
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-wrap items-center gap-1">
                            {k.guardrail_config.enabled ? (
                              <Badge variant="warning" className="text-[10px]">
                                <Shield className="h-3 w-3" />
                                Guard
                              </Badge>
                            ) : null}
                            {k.turn_guard_override ? (
                              <Badge
                                variant={k.turn_guard_override.enabled ? "info" : "secondary"}
                                className="text-[10px]"
                              >
                                <ShieldCheck className="h-3 w-3" />
                                TG {k.turn_guard_override.enabled ? "on" : "off"}
                              </Badge>
                            ) : null}
                            {!k.guardrail_config.enabled && !k.turn_guard_override ? (
                              <span className="text-subtle">—</span>
                            ) : null}
                          </div>
                        </TableCell>
                        <TableCell className="whitespace-nowrap font-mono text-[11px] text-muted">
                          {k.expires_at ? formatShortTime(k.expires_at) : "Never"}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="inline-flex items-center justify-end gap-1">
                            <Button
                              variant="ghost"
                              size="icon"
                              title="Setup Agent"
                              aria-label="Setup Agent"
                              onClick={() => setSetupTarget({ keyId: k.id })}
                            >
                              <TerminalSquare className="h-3.5 w-3.5" />
                            </Button>
                            {canWrite && k.status !== "revoked" ? (
                              <>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  title="Edit key"
                                  aria-label="Edit key"
                                  onClick={() => openEdit(k)}
                                >
                                  <Edit3 className="h-3.5 w-3.5" />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  title={k.status === "active" ? "Disable key" : "Enable key"}
                                  aria-label={k.status === "active" ? "Disable key" : "Enable key"}
                                  onClick={() => void handleToggleDisable(k)}
                                >
                                  <Ban className="h-3.5 w-3.5" />
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  title="Revoke key"
                                  aria-label="Revoke key"
                                  onClick={() => void handleRevoke(k)}
                                  className="hover:text-danger"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Button>
                              </>
                            ) : null}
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

      {/* Create / Edit Modal */}
      <Dialog
        open={formOpen}
        onOpenChange={setFormOpen}
        title={editingKey ? `Edit Key — ${editingKey.name}` : "Create Virtual API Key"}
        description="Spend caps are parsed as exact integer micro-USD strings with zero floating-point rounding."
        maxWidthClass="max-w-2xl"
      >
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-5">
          {formError ? (
            <Banner variant="error" title="Validation error" description={formError} />
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="vk-name">Key Name</Label>
              <Input
                id="vk-name"
                placeholder="Claude Code — Production Laptop"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="vk-cap">Spend Cap (USD, blank = unlimited)</Label>
              <Input
                id="vk-cap"
                placeholder="25.00"
                value={form.spendCapUsd}
                onChange={(e) => setForm({ ...form, spendCapUsd: e.target.value })}
                className="font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="vk-expiry">Expiry (optional)</Label>
              <Input
                id="vk-expiry"
                type="datetime-local"
                value={form.expiresAt}
                onChange={(e) => setForm({ ...form, expiresAt: e.target.value })}
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="vk-rpm">RPM Limit</Label>
              <Input
                id="vk-rpm"
                value={form.rpmLimit}
                onChange={(e) => setForm({ ...form, rpmLimit: e.target.value })}
                className="font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="vk-tpm">TPM Limit</Label>
              <Input
                id="vk-tpm"
                value={form.tpmLimit}
                onChange={(e) => setForm({ ...form, tpmLimit: e.target.value })}
                className="font-mono"
              />
            </div>

            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="vk-models">Allowed Models (comma-separated, blank = all)</Label>
              <Input
                id="vk-models"
                placeholder="gpt-4o, claude-sonnet-4-5"
                value={form.allowedModels}
                onChange={(e) => setForm({ ...form, allowedModels: e.target.value })}
                className="font-mono text-xs"
              />
            </div>

            {pools.length > 0 ? (
              <div className="space-y-1.5">
                <Label htmlFor="vk-pool">Pool Override (optional)</Label>
                <Select
                  id="vk-pool"
                  value={form.poolOverrideId}
                  onChange={(e) => setForm({ ...form, poolOverrideId: e.target.value })}
                >
                  <option value="">Default routing pool</option>
                  {pools.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </Select>
              </div>
            ) : null}

            {editingKey ? (
              <div className="space-y-1.5">
                <Label htmlFor="vk-status">Status</Label>
                <Select
                  id="vk-status"
                  value={form.status}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      status: e.target.value as "active" | "disabled" | "revoked",
                    })
                  }
                >
                  <option value="active">active</option>
                  <option value="disabled">disabled</option>
                  <option value="revoked">revoked</option>
                </Select>
              </div>
            ) : null}
          </div>

          {/* Guardrails section */}
          <div className="rounded-lg border border-border bg-surface-muted/35 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-xs font-semibold text-foreground">Guardrails</div>
                <div className="text-[11px] text-subtle">
                  PII/secret masking and blocklist regexes applied on the Rust hot path.
                </div>
              </div>
              <Switch
                checked={form.guardEnabled}
                onCheckedChange={(v) => setForm({ ...form, guardEnabled: v })}
                aria-label="Enable guardrails"
              />
            </div>

            {form.guardEnabled ? (
              <div className="space-y-3 border-t border-border pt-3">
                <div className="flex flex-wrap gap-6">
                  <label className="flex items-center gap-2 text-xs text-foreground cursor-pointer">
                    <Switch
                      checked={form.redactPii}
                      onCheckedChange={(v) => setForm({ ...form, redactPii: v })}
                    />
                    Redact PII & secrets
                  </label>
                  <label className="flex items-center gap-2 text-xs text-foreground cursor-pointer">
                    <Switch
                      checked={form.blockPromptInjection}
                      onCheckedChange={(v) =>
                        setForm({ ...form, blockPromptInjection: v })
                      }
                    />
                    Block prompt injection
                  </label>
                </div>
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor="vk-patterns">Blocked Patterns (one per line)</Label>
                    <Textarea
                      id="vk-patterns"
                      placeholder={"CONFIDENTIAL-PROJECT\ninternal-secret-token"}
                      value={form.blockedPatterns}
                      onChange={(e) =>
                        setForm({ ...form, blockedPatterns: e.target.value })
                      }
                      className="font-mono text-xs min-h-[68px]"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="vk-max-out">Max Output Tokens</Label>
                    <Input
                      id="vk-max-out"
                      placeholder="optional"
                      value={form.maxOutputTokens}
                      onChange={(e) =>
                        setForm({ ...form, maxOutputTokens: e.target.value })
                      }
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
              </div>
            ) : null}
          </div>

          {/* Turn-Guard override */}
          <div className="rounded-lg border border-border bg-surface-muted/35 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-xs font-semibold text-foreground">
                  Opt-In Turn-Guard Override
                </div>
                <div className="text-[11px] text-subtle">
                  Override the pool&apos;s Turn-Guard compaction policy for this key only.
                </div>
              </div>
              <Switch
                checked={form.tgOverrideEnabled}
                onCheckedChange={(v) => setForm({ ...form, tgOverrideEnabled: v })}
                aria-label="Enable Turn-Guard override"
              />
            </div>

            {form.tgOverrideEnabled ? (
              <div className="space-y-3 border-t border-border pt-3">
                <div className="flex flex-wrap items-center gap-6">
                  <label className="flex items-center gap-2 text-xs text-foreground cursor-pointer">
                    <Switch
                      checked={form.tgPolicyEnabled}
                      onCheckedChange={(v) => setForm({ ...form, tgPolicyEnabled: v })}
                    />
                    Compaction enabled
                  </label>
                  <label className="flex items-center gap-2 text-xs text-foreground cursor-pointer">
                    <Switch
                      checked={form.tgPreserveSystem}
                      onCheckedChange={(v) => setForm({ ...form, tgPreserveSystem: v })}
                    />
                    Preserve system
                  </label>
                  <label className="flex items-center gap-2 text-xs text-foreground cursor-pointer">
                    <Switch
                      checked={form.tgPreserveToolPairs}
                      onCheckedChange={(v) =>
                        setForm({ ...form, tgPreserveToolPairs: v })
                      }
                    />
                    Preserve tool pairs
                  </label>
                </div>

                <div className="grid gap-3 sm:grid-cols-5">
                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor="vk-tg-strat">Strategy</Label>
                    <Select
                      id="vk-tg-strat"
                      value={form.tgStrategy}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          tgStrategy: e.target.value as TurnGuardStrategy,
                        })
                      }
                    >
                      {TURN_GUARD_STRATEGIES.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="vk-tg-turns">Max Turns</Label>
                    <Input
                      id="vk-tg-turns"
                      value={form.tgMaxTurns}
                      onChange={(e) => setForm({ ...form, tgMaxTurns: e.target.value })}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="vk-tg-head">Keep Head</Label>
                    <Input
                      id="vk-tg-head"
                      value={form.tgKeepHead}
                      onChange={(e) => setForm({ ...form, tgKeepHead: e.target.value })}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="vk-tg-tail">Keep Tail</Label>
                    <Input
                      id="vk-tg-tail"
                      value={form.tgKeepTail}
                      onChange={(e) => setForm({ ...form, tgKeepTail: e.target.value })}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor="vk-tg-tokens">Max Input Tokens</Label>
                    <Input
                      id="vk-tg-tokens"
                      value={form.tgMaxInputTokens}
                      onChange={(e) =>
                        setForm({ ...form, tgMaxInputTokens: e.target.value })
                      }
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
              </div>
            ) : null}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setFormOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="accent" loading={saving}>
              {editingKey ? "Save changes" : "Create key"}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>

      {/* One-time raw key reveal modal */}
      <Dialog
        open={Boolean(revealed)}
        onOpenChange={(open) => {
          if (!open) setRevealed(null);
        }}
        title="Save your new API key"
        description="This plaintext key is shown ONCE and only its SHA-256 hash is stored server-side."
      >
        {revealed ? (
          <div className="space-y-4">
            <Banner
              variant="warning"
              title="Store securely before closing"
              description={`Key "${revealed.key.name}" cannot be viewed again after you dismiss this dialog.`}
            />

            <div className="flex items-center gap-2 rounded-lg border border-accent/35 bg-zinc-950 p-3">
              <KeyRound className="h-4 w-4 shrink-0 text-accent" />
              <code className="min-w-0 flex-1 break-all font-mono text-xs text-zinc-100">
                {revealed.plaintext}
              </code>
              <CopyButton value={revealed.plaintext} label="Copy key" variant="secondary" />
            </div>

            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => {
                  const target = { keyId: revealed.key.id, rawKey: revealed.plaintext };
                  setRevealed(null);
                  setSetupTarget(target);
                }}
              >
                <TerminalSquare className="h-3.5 w-3.5" />
                Setup Agent
              </Button>
              <Button variant="accent" onClick={() => setRevealed(null)}>
                Done
              </Button>
            </DialogFooter>
          </div>
        ) : null}
      </Dialog>

      {/* Reusable 1-Click Agent Setup modal */}
      <ClientSetupModal
        open={Boolean(setupTarget)}
        onOpenChange={(open) => {
          if (!open) setSetupTarget(null);
        }}
        keys={keys}
        initialKeyId={setupTarget?.keyId}
        initialRawKey={setupTarget?.rawKey}
      />
    </div>
  );
}
