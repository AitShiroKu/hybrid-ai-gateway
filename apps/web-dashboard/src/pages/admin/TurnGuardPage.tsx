import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Edit3, Plus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { TURN_GUARD_STRATEGIES, type TurnGuardStrategy } from "@gateway/shared-types/constants";
import { api, ApiError } from "../../lib/api";
import type { TurnGuardPolicyDTO } from "../../lib/types";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent } from "../../components/ui/card";
import { Dialog, DialogFooter } from "../../components/ui/dialog";
import { Input, Label, Textarea } from "../../components/ui/input";
import { Select } from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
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

interface PolicyFormState {
  name: string;
  description: string;
  enabled: boolean;
  maxTurns: string;
  maxInputTokens: string;
  strategy: TurnGuardStrategy;
  preserveSystemMessages: boolean;
  preserveToolPairs: boolean;
  keepHeadTurns: string;
  keepTailTurns: string;
  isDefault: boolean;
}

const DEFAULT_FORM: PolicyFormState = {
  name: "",
  description: "",
  enabled: true,
  maxTurns: "40",
  maxInputTokens: "120000",
  strategy: "head_tail",
  preserveSystemMessages: true,
  preserveToolPairs: true,
  keepHeadTurns: "2",
  keepTailTurns: "16",
  isDefault: false,
};

function parsePosInt(raw: string, label: string, min = 0): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${label} must be an integer.`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min) {
    throw new Error(`${label} must be >= ${min}.`);
  }
  return n;
}

export function TurnGuardPage() {
  const toast = useToast();
  const [policies, setPolicies] = useState<TurnGuardPolicyDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<TurnGuardPolicyDTO | null>(null);
  const [form, setForm] = useState<PolicyFormState>(DEFAULT_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setPolicies(await api.admin.turnGuardPolicies.list());
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Failed to load Turn-Guard policies.",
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
    setForm(DEFAULT_FORM);
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (p: TurnGuardPolicyDTO) => {
    setEditing(p);
    setForm({
      name: p.name,
      description: p.description ?? "",
      enabled: p.enabled,
      maxTurns: String(p.max_turns),
      maxInputTokens: String(p.max_input_tokens),
      strategy: p.strategy,
      preserveSystemMessages: p.preserve_system_messages,
      preserveToolPairs: p.preserve_tool_pairs,
      keepHeadTurns: String(p.keep_head_turns),
      keepTailTurns: String(p.keep_tail_turns),
      isDefault: p.is_default,
    });
    setFormError(null);
    setFormOpen(true);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    try {
      if (!form.name.trim()) throw new Error("Policy name is required.");
      const payload = {
        name: form.name.trim(),
        description: form.description.trim() || null,
        enabled: form.enabled,
        max_turns: parsePosInt(form.maxTurns, "Max turns", 1),
        max_input_tokens: parsePosInt(form.maxInputTokens, "Max input tokens", 1),
        strategy: form.strategy,
        preserve_system_messages: form.preserveSystemMessages,
        preserve_tool_pairs: form.preserveToolPairs,
        keep_head_turns: parsePosInt(form.keepHeadTurns, "Keep head turns", 0),
        keep_tail_turns: parsePosInt(form.keepTailTurns, "Keep tail turns", 1),
        is_default: form.isDefault,
      };
      setSaving(true);
      if (editing) {
        await api.admin.turnGuardPolicies.update(editing.id, payload);
        toast.success("Policy updated", payload.name);
      } else {
        await api.admin.turnGuardPolicies.create(payload);
        toast.success("Policy created", payload.name);
      }
      setFormOpen(false);
      await loadData();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to save policy.");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (p: TurnGuardPolicyDTO) => {
    if (!window.confirm(`Delete Turn-Guard policy "${p.name}"?`)) return;
    try {
      await api.admin.turnGuardPolicies.remove(p.id);
      toast.success("Policy deleted", p.name);
      await loadData();
    } catch (err) {
      toast.error(
        "Failed to delete policy",
        err instanceof ApiError ? err.message : undefined,
      );
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            Turn-Guard Policies
          </h1>
          <p className="text-xs text-muted">
            Opt-in context compaction policies matching <code className="font-mono">TurnGuardPolicySchema</code>. Preserves system prompts and tool_use/tool_result pairing integrity.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void loadData()} loading={loading}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
          <Button variant="accent" size="sm" onClick={openCreate}>
            <Plus className="h-3.5 w-3.5" />
            New Policy
          </Button>
        </div>
      </div>

      {error ? (
        <Banner variant="error" title="Could not load policies" description={error} />
      ) : null}

      <Card>
        <CardContent className="p-0">
          <TableContainer>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Strategy</TableHead>
                  <TableHead className="text-right">Thresholds</TableHead>
                  <TableHead className="text-right">Head / Tail</TableHead>
                  <TableHead>Safety Flags</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {policies.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} className="py-12 text-center text-subtle">
                      {loading ? "Loading policies…" : "No Turn-Guard policies configured."}
                    </TableCell>
                  </TableRow>
                ) : (
                  policies.map((pol) => (
                    <TableRow key={pol.id}>
                      <TableCell>
                        <div className="flex items-center gap-2 font-medium text-foreground">
                          <ShieldCheck className="h-3.5 w-3.5 text-info" />
                          <span>{pol.name}</span>
                          {pol.is_default ? (
                            <Badge variant="accent" className="text-[10px]">
                              default
                            </Badge>
                          ) : null}
                        </div>
                        {pol.description ? (
                          <div className="mt-0.5 max-w-[260px] truncate text-[11px] text-subtle">
                            {pol.description}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <Badge variant={pol.enabled ? "success" : "secondary"}>
                          {pol.enabled ? "enabled" : "disabled"}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <Badge variant="info" className="font-mono text-[10px]">
                          {pol.strategy}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right font-mono text-[11px] tabular-nums">
                        <div>{pol.max_turns} turns</div>
                        <div className="text-subtle">
                          {pol.max_input_tokens.toLocaleString()} tok
                        </div>
                      </TableCell>
                      <TableCell className="text-right font-mono text-[11px] tabular-nums text-muted">
                        {pol.keep_head_turns} / {pol.keep_tail_turns}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {pol.preserve_system_messages ? (
                            <Badge variant="outline" className="text-[10px]">
                              system
                            </Badge>
                          ) : null}
                          {pol.preserve_tool_pairs ? (
                            <Badge variant="outline" className="text-[10px]">
                              tool_pairs
                            </Badge>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            title="Edit policy"
                            aria-label="Edit policy"
                            onClick={() => openEdit(pol)}
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            title="Delete policy"
                            aria-label="Delete policy"
                            className="hover:text-danger"
                            onClick={() => void handleDelete(pol)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </TableContainer>
        </CardContent>
      </Card>

      <Dialog
        open={formOpen}
        onOpenChange={setFormOpen}
        title={editing ? `Edit Policy — ${editing.name}` : "Create Turn-Guard Policy"}
        description="Triggered via POST /internal/turn-guard/compact only when enabled on the effective pool or key override."
      >
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          {formError ? (
            <Banner variant="error" title="Validation error" description={formError} />
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="tg-name">Policy Name</Label>
            <Input
              id="tg-name"
              placeholder="coding-agent-default"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              required
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="tg-desc">Description</Label>
            <Textarea
              id="tg-desc"
              placeholder="Keeps anchor head turns and latest 16 tool-aligned turns."
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              className="min-h-[60px]"
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="tg-strategy">Compaction Strategy</Label>
              <Select
                id="tg-strategy"
                value={form.strategy}
                onChange={(e) =>
                  setForm({ ...form, strategy: e.target.value as TurnGuardStrategy })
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
              <Label htmlFor="tg-max-turns">Max Turns (1–1000)</Label>
              <Input
                id="tg-max-turns"
                value={form.maxTurns}
                onChange={(e) => setForm({ ...form, maxTurns: e.target.value })}
                className="font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="tg-max-tok">Max Input Tokens</Label>
              <Input
                id="tg-max-tok"
                value={form.maxInputTokens}
                onChange={(e) => setForm({ ...form, maxInputTokens: e.target.value })}
                className="font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="tg-head">Keep Head Turns</Label>
              <Input
                id="tg-head"
                value={form.keepHeadTurns}
                onChange={(e) => setForm({ ...form, keepHeadTurns: e.target.value })}
                className="font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="tg-tail">Keep Tail Turns</Label>
              <Input
                id="tg-tail"
                value={form.keepTailTurns}
                onChange={(e) => setForm({ ...form, keepTailTurns: e.target.value })}
                className="font-mono"
              />
            </div>
          </div>

          <div className="rounded-lg border border-border bg-surface-muted/35 p-3.5 grid gap-3 sm:grid-cols-2">
            <label className="flex items-center gap-2.5 text-xs text-foreground cursor-pointer">
              <Switch
                checked={form.enabled}
                onCheckedChange={(v) => setForm({ ...form, enabled: v })}
              />
              Policy enabled
            </label>
            <label className="flex items-center gap-2.5 text-xs text-foreground cursor-pointer">
              <Switch
                checked={form.isDefault}
                onCheckedChange={(v) => setForm({ ...form, isDefault: v })}
              />
              Mark as default
            </label>
            <label className="flex items-center gap-2.5 text-xs text-foreground cursor-pointer">
              <Switch
                checked={form.preserveSystemMessages}
                onCheckedChange={(v) =>
                  setForm({ ...form, preserveSystemMessages: v })
                }
              />
              Preserve system messages
            </label>
            <label className="flex items-center gap-2.5 text-xs text-foreground cursor-pointer">
              <Switch
                checked={form.preserveToolPairs}
                onCheckedChange={(v) => setForm({ ...form, preserveToolPairs: v })}
              />
              Preserve tool call/result pairs
            </label>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setFormOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="accent" loading={saving}>
              {editing ? "Save policy" : "Create policy"}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>
    </div>
  );
}
