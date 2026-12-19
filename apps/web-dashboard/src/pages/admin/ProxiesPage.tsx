import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Edit3, Network, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api, ApiError } from "../../lib/api";
import type { ProxyDTO } from "../../lib/types";
import { formatShortTime } from "../../lib/utils";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardContent } from "../../components/ui/card";
import { Dialog, DialogFooter } from "../../components/ui/dialog";
import { Input, Label } from "../../components/ui/input";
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

interface ProxyFormState {
  name: string;
  protocol: "http" | "https" | "socks5" | "socks5h";
  host: string;
  port: string;
  username: string;
  password: string;
  region: string;
  status: "active" | "degraded" | "disabled";
}

const DEFAULT_FORM: ProxyFormState = {
  name: "",
  protocol: "socks5h",
  host: "",
  port: "1080",
  username: "",
  password: "",
  region: "",
  status: "active",
};

export function ProxiesPage() {
  const toast = useToast();
  const [proxies, setProxies] = useState<ProxyDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ProxyDTO | null>(null);
  const [form, setForm] = useState<ProxyFormState>(DEFAULT_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setProxies(await api.admin.proxies.list());
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load proxies.");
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

  const openEdit = (p: ProxyDTO) => {
    setEditing(p);
    setForm({
      name: p.name,
      protocol: p.protocol,
      host: p.host,
      port: String(p.port),
      username: p.username ?? "",
      password: "",
      region: p.region ?? "",
      status: p.status,
    });
    setFormError(null);
    setFormOpen(true);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    try {
      if (!form.name.trim()) throw new Error("Proxy label is required.");
      if (!form.host.trim()) throw new Error("Host is required.");
      if (!/^\d+$/.test(form.port.trim())) throw new Error("Port must be an integer.");
      const port = Number(form.port.trim());
      if (port < 1 || port > 65535) throw new Error("Port must be between 1 and 65535.");

      setSaving(true);
      const basePayload = {
        name: form.name.trim(),
        protocol: form.protocol,
        host: form.host.trim(),
        port,
        username: form.username.trim() || null,
        region: form.region.trim() || null,
        status: form.status,
      };
      if (editing) {
        await api.admin.proxies.update(editing.id, {
          ...basePayload,
          ...(form.password ? { password: form.password } : {}),
        });
        toast.success("Proxy updated", basePayload.name);
      } else {
        await api.admin.proxies.create({
          ...basePayload,
          password: form.password || null,
        });
        toast.success("Proxy created", basePayload.name);
      }
      setFormOpen(false);
      await loadData();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to save proxy.");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (p: ProxyDTO) => {
    if (!window.confirm(`Delete proxy "${p.name}"?`)) return;
    try {
      await api.admin.proxies.remove(p.id);
      toast.success("Proxy deleted", p.name);
      await loadData();
    } catch (err) {
      toast.error(
        "Failed to delete proxy",
        err instanceof ApiError ? err.message : undefined,
      );
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            Proxies
          </h1>
          <p className="text-xs text-muted">
            Dedicated HTTP/HTTPS/SOCKS5/SOCKS5H egress isolation per upstream account. Passwords are encrypted at rest and masked in responses.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void loadData()} loading={loading}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
          <Button variant="accent" size="sm" onClick={openCreate}>
            <Plus className="h-3.5 w-3.5" />
            Add Proxy
          </Button>
        </div>
      </div>

      {error ? <Banner variant="error" title="Could not load proxies" description={error} /> : null}

      <Card>
        <CardContent className="p-0">
          <TableContainer>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Label</TableHead>
                  <TableHead>Protocol</TableHead>
                  <TableHead>Endpoint</TableHead>
                  <TableHead>Auth</TableHead>
                  <TableHead>Region</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Last Check</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {proxies.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={8} className="py-12 text-center text-subtle">
                      {loading ? "Loading proxies…" : "No proxies configured."}
                    </TableCell>
                  </TableRow>
                ) : (
                  proxies.map((px) => (
                    <TableRow key={px.id}>
                      <TableCell>
                        <div className="flex items-center gap-2 font-medium text-foreground">
                          <Network className="h-3.5 w-3.5 text-accent" />
                          {px.name}
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {px.protocol}
                        </Badge>
                      </TableCell>
                      <TableCell className="font-mono text-[11px] tabular-nums text-foreground">
                        {px.host}:{px.port}
                      </TableCell>
                      <TableCell className="font-mono text-[11px] text-muted">
                        {px.username ? (
                          <span>
                            {px.username} :{" "}
                            <span className="text-subtle">
                              {px.password_masked ?? "••••"}
                            </span>
                          </span>
                        ) : (
                          <span className="text-subtle">none</span>
                        )}
                      </TableCell>
                      <TableCell className="font-mono text-[11px] text-muted">
                        {px.region || "—"}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            px.status === "active"
                              ? "success"
                              : px.status === "degraded"
                                ? "warning"
                                : "secondary"
                          }
                        >
                          {px.status}
                        </Badge>
                      </TableCell>
                      <TableCell className="font-mono text-[11px] text-subtle whitespace-nowrap">
                        {px.last_checked_at
                          ? `${formatShortTime(px.last_checked_at)}${px.latency_ms !== null ? ` (${px.latency_ms}ms)` : ""}`
                          : "—"}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            title="Edit proxy"
                            aria-label="Edit proxy"
                            onClick={() => openEdit(px)}
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            title="Delete proxy"
                            aria-label="Delete proxy"
                            className="hover:text-danger"
                            onClick={() => void handleDelete(px)}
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
        title={editing ? `Edit Proxy — ${editing.name}` : "Add Egress Proxy"}
        description="Malformed proxy URLs fail closed in the Rust Data Plane to prevent IP leakage."
      >
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          {formError ? (
            <Banner variant="error" title="Validation error" description={formError} />
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="px-name">Label</Label>
              <Input
                id="px-name"
                placeholder="sg-residential-01"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="px-proto">Protocol</Label>
              <Select
                id="px-proto"
                value={form.protocol}
                onChange={(e) =>
                  setForm({
                    ...form,
                    protocol: e.target.value as "http" | "https" | "socks5" | "socks5h",
                  })
                }
              >
                <option value="socks5h">socks5h</option>
                <option value="socks5">socks5</option>
                <option value="https">https</option>
                <option value="http">http</option>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="px-status">Status</Label>
              <Select
                id="px-status"
                value={form.status}
                onChange={(e) =>
                  setForm({
                    ...form,
                    status: e.target.value as "active" | "degraded" | "disabled",
                  })
                }
              >
                <option value="active">active</option>
                <option value="degraded">degraded</option>
                <option value="disabled">disabled</option>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="px-host">Host</Label>
              <Input
                id="px-host"
                placeholder="proxy.internal"
                value={form.host}
                onChange={(e) => setForm({ ...form, host: e.target.value })}
                className="font-mono text-xs"
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="px-port">Port</Label>
              <Input
                id="px-port"
                placeholder="1080"
                value={form.port}
                onChange={(e) => setForm({ ...form, port: e.target.value })}
                className="font-mono text-xs"
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="px-user">Username (optional)</Label>
              <Input
                id="px-user"
                value={form.username}
                onChange={(e) => setForm({ ...form, username: e.target.value })}
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="px-pass">
                Password {editing ? "(blank keeps existing)" : "(optional)"}
              </Label>
              <Input
                id="px-pass"
                type="password"
                placeholder={editing ? "••••••••" : ""}
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
                className="font-mono text-xs"
                autoComplete="off"
              />
            </div>

            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="px-region">Region (optional)</Label>
              <Input
                id="px-region"
                placeholder="ap-southeast-1"
                value={form.region}
                onChange={(e) => setForm({ ...form, region: e.target.value })}
                className="font-mono text-xs"
              />
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setFormOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="accent" loading={saving}>
              {editing ? "Save proxy" : "Create proxy"}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>
    </div>
  );
}
