import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Edit3, Layers, Plus, RefreshCw, Trash2 } from "lucide-react";
import { ROUTING_STRATEGIES, type RoutingStrategy } from "@gateway/shared-types/constants";
import { api, ApiError } from "../../lib/api";
import type { PoolDTO, TurnGuardPolicyDTO, UpstreamAccountDTO } from "../../lib/types";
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

interface PoolFormState {
  name: string;
  description: string;
  routingStrategy: RoutingStrategy;
  stickyTtlSeconds: string;
  turnGuardPolicyId: string;
  status: "active" | "disabled";
}

const DEFAULT_FORM: PoolFormState = {
  name: "",
  description: "",
  routingStrategy: "weighted_rr",
  stickyTtlSeconds: "3600",
  turnGuardPolicyId: "",
  status: "active",
};

export function PoolsPage() {
  const toast = useToast();
  const [pools, setPools] = useState<PoolDTO[]>([]);
  const [accounts, setAccounts] = useState<UpstreamAccountDTO[]>([]);
  const [policies, setPolicies] = useState<TurnGuardPolicyDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<PoolDTO | null>(null);
  const [form, setForm] = useState<PoolFormState>(DEFAULT_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [pRes, aRes, tRes] = await Promise.all([
        api.admin.pools.list(),
        api.admin.accounts.list(),
        api.admin.turnGuardPolicies.list(),
      ]);
      setPools(pRes);
      setAccounts(aRes);
      setPolicies(tRes);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load pools.");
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

  const openEdit = (p: PoolDTO) => {
    setEditing(p);
    setForm({
      name: p.name,
      description: p.description ?? "",
      routingStrategy: p.routing_strategy,
      stickyTtlSeconds: String(p.sticky_ttl_seconds),
      turnGuardPolicyId: p.turn_guard_policy_id ?? "",
      status: p.status,
    });
    setFormError(null);
    setFormOpen(true);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    try {
      if (!form.name.trim()) throw new Error("Pool name is required.");
      if (!/^\d+$/.test(form.stickyTtlSeconds.trim())) {
        throw new Error("Sticky TTL must be a positive integer.");
      }
      const stickyTtl = Number(form.stickyTtlSeconds.trim());
      if (stickyTtl <= 0) throw new Error("Sticky TTL must be greater than 0.");

      setSaving(true);
      const payload = {
        name: form.name.trim(),
        description: form.description.trim() || null,
        routing_strategy: form.routingStrategy,
        sticky_ttl_seconds: stickyTtl,
        turn_guard_policy_id: form.turnGuardPolicyId || null,
        status: form.status,
      };
      if (editing) {
        await api.admin.pools.update(editing.id, payload);
        toast.success("Pool updated", payload.name);
      } else {
        await api.admin.pools.create(payload);
        toast.success("Pool created", payload.name);
      }
      setFormOpen(false);
      await loadData();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to save pool.");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (p: PoolDTO) => {
    if (!window.confirm(`Delete pool "${p.name}"? Attached upstream accounts will be removed.`)) {
      return;
    }
    try {
      await api.admin.pools.remove(p.id);
      toast.success("Pool deleted", p.name);
      await loadData();
    } catch (err) {
      toast.error(
        "Failed to delete pool",
        err instanceof ApiError ? err.message : undefined,
      );
    }
  };

  const policyMap = new Map(policies.map((p) => [p.id, p]));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            Smart Pools
          </h1>
          <p className="text-xs text-muted">
            Configure routing strategies, sticky session TTLs, and default Turn-Guard policies. Changes rebuild <code className="font-mono">gw:pools:snapshot</code> immediately.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void loadData()} loading={loading}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
          <Button variant="accent" size="sm" onClick={openCreate}>
            <Plus className="h-3.5 w-3.5" />
            New Pool
          </Button>
        </div>
      </div>

      {error ? <Banner variant="error" title="Could not load pools" description={error} /> : null}

      <Card>
        <CardContent className="p-0">
          <TableContainer>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Pool Name</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Strategy</TableHead>
                  <TableHead className="text-right">Sticky TTL</TableHead>
                  <TableHead>Accounts</TableHead>
                  <TableHead>Turn-Guard Policy</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {pools.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={7} className="py-12 text-center text-subtle">
                      {loading ? "Loading smart pools…" : "No upstream pools configured."}
                    </TableCell>
                  </TableRow>
                ) : (
                  pools.map((pool) => {
                    const poolAccounts = accounts.filter((a) => a.pool_id === pool.id);
                    const activeCount = poolAccounts.filter((a) => a.status === "active").length;
                    const linkedPolicy = pool.turn_guard_policy_id
                      ? policyMap.get(pool.turn_guard_policy_id)
                      : undefined;
                    return (
                      <TableRow key={pool.id}>
                        <TableCell>
                          <div className="flex items-center gap-2 font-medium text-foreground">
                            <Layers className="h-3.5 w-3.5 text-accent" />
                            <span>{pool.name}</span>
                          </div>
                          {pool.description ? (
                            <div className="mt-0.5 text-[11px] text-subtle max-w-[260px] truncate">
                              {pool.description}
                            </div>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          <Badge variant={pool.status === "active" ? "success" : "secondary"}>
                            {pool.status}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline" className="font-mono text-[10px]">
                            {pool.routing_strategy}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right font-mono tabular-nums text-muted">
                          {pool.sticky_ttl_seconds}s
                        </TableCell>
                        <TableCell className="font-mono text-[11px] tabular-nums">
                          <span className="text-success">{activeCount}</span>
                          <span className="text-subtle"> / {poolAccounts.length}</span>
                        </TableCell>
                        <TableCell>
                          {linkedPolicy ? (
                            <Badge variant={linkedPolicy.enabled ? "info" : "secondary"}>
                              {linkedPolicy.name}
                            </Badge>
                          ) : (
                            <span className="text-subtle">None</span>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="inline-flex items-center gap-1">
                            <Button
                              variant="ghost"
                              size="icon"
                              title="Edit pool"
                              aria-label="Edit pool"
                              onClick={() => openEdit(pool)}
                            >
                              <Edit3 className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              title="Delete pool"
                              aria-label="Delete pool"
                              className="hover:text-danger"
                              onClick={() => void handleDelete(pool)}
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
        title={editing ? `Edit Pool — ${editing.name}` : "Create Smart Pool"}
        description="Upstream account pricing is configured per account inside the Upstream Accounts tab."
      >
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          {formError ? (
            <Banner variant="error" title="Validation error" description={formError} />
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="pool-name">Pool Name</Label>
            <Input
              id="pool-name"
              placeholder="primary-frontier"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              required
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="pool-desc">Description</Label>
            <Textarea
              id="pool-desc"
              placeholder="High-priority official OpenAI & Anthropic accounts"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              className="min-h-[64px]"
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="pool-strategy">Routing Strategy</Label>
              <Select
                id="pool-strategy"
                value={form.routingStrategy}
                onChange={(e) =>
                  setForm({ ...form, routingStrategy: e.target.value as RoutingStrategy })
                }
              >
                {ROUTING_STRATEGIES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="pool-ttl">Sticky Session TTL (seconds)</Label>
              <Input
                id="pool-ttl"
                value={form.stickyTtlSeconds}
                onChange={(e) => setForm({ ...form, stickyTtlSeconds: e.target.value })}
                className="font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="pool-tg">Turn-Guard Policy</Label>
              <Select
                id="pool-tg"
                value={form.turnGuardPolicyId}
                onChange={(e) => setForm({ ...form, turnGuardPolicyId: e.target.value })}
              >
                <option value="">None (disabled)</option>
                {policies.map((pol) => (
                  <option key={pol.id} value={pol.id}>
                    {pol.name} ({pol.strategy})
                  </option>
                ))}
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="pool-status">Status</Label>
              <Select
                id="pool-status"
                value={form.status}
                onChange={(e) =>
                  setForm({ ...form, status: e.target.value as "active" | "disabled" })
                }
              >
                <option value="active">active</option>
                <option value="disabled">disabled</option>
              </Select>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setFormOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="accent" loading={saving}>
              {editing ? "Save pool" : "Create pool"}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>
    </div>
  );
}
