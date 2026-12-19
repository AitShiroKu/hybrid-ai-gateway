import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ChevronLeft, ChevronRight, RefreshCw, Search } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { formatMicroUsd } from "../lib/money";
import type { RequestLogDTO, VirtualKeyDTO } from "../lib/types";
import { formatDateTime } from "../lib/utils";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent } from "../components/ui/card";
import { Input, Label } from "../components/ui/input";
import { Select } from "../components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { Banner } from "../components/ui/toast";

const PAGE_SIZE = 25;

export function LogsPage() {
  const [logs, setLogs] = useState<RequestLogDTO[]>([]);
  const [total, setTotal] = useState(0);
  const [keys, setKeys] = useState<VirtualKeyDTO[]>([]);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [modelFilter, setModelFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [keyFilter, setKeyFilter] = useState("");
  const [applied, setApplied] = useState({ model: "", status: "", keyId: "" });

  const loadLogs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.logs.list({
        limit: PAGE_SIZE,
        offset,
        model: applied.model || undefined,
        status_code: applied.status || undefined,
        virtual_key_id: applied.keyId || undefined,
      });
      setLogs(res.items);
      setTotal(res.total);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load request logs.");
    } finally {
      setLoading(false);
    }
  }, [offset, applied]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  useEffect(() => {
    api.keys
      .list()
      .then((res) => setKeys(res.items))
      .catch(() => {
        // Filter dropdown enhancement only.
      });
  }, []);

  const handleFilterSubmit = (e: FormEvent) => {
    e.preventDefault();
    setOffset(0);
    setApplied({
      model: modelFilter.trim(),
      status: statusFilter.trim(),
      keyId: keyFilter,
    });
  };

  const resetFilters = () => {
    setModelFilter("");
    setStatusFilter("");
    setKeyFilter("");
    setOffset(0);
    setApplied({ model: "", status: "", keyId: "" });
  };

  const pageNum = Math.floor(offset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            Logs & Usage
          </h1>
          <p className="text-xs text-muted">
            Detailed per-request telemetry emitted via Redis Stream <code className="font-mono">gateway:usage:events</code>.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void loadLogs()} loading={loading}>
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh
        </Button>
      </div>

      <Card>
        <CardContent className="pt-4">
          <form
            onSubmit={handleFilterSubmit}
            className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 items-end"
          >
            <div className="space-y-1.5">
              <Label htmlFor="log-model">Model</Label>
              <Input
                id="log-model"
                placeholder="gpt-4o / claude-..."
                value={modelFilter}
                onChange={(e) => setModelFilter(e.target.value)}
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="log-status">HTTP Status</Label>
              <Input
                id="log-status"
                placeholder="200 / 429 / 500"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="font-mono text-xs"
              />
            </div>

            <div className="space-y-1.5 lg:col-span-2">
              <Label htmlFor="log-key">Virtual Key</Label>
              <Select
                id="log-key"
                value={keyFilter}
                onChange={(e) => setKeyFilter(e.target.value)}
              >
                <option value="">All keys</option>
                {keys.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.name} ({k.key_prefix}…)
                  </option>
                ))}
              </Select>
            </div>

            <div className="flex items-center gap-2">
              <Button type="submit" variant="accent" size="sm" className="flex-1 h-9">
                <Search className="h-3.5 w-3.5" />
                Filter
              </Button>
              <Button variant="outline" size="sm" className="h-9" onClick={resetFilters}>
                Reset
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {error ? <Banner variant="error" title="Could not load logs" description={error} /> : null}

      <Card>
        <CardContent className="p-0">
          <TableContainer>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Timestamp</TableHead>
                  <TableHead>Protocols</TableHead>
                  <TableHead>Model</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">In / Cached / Out</TableHead>
                  <TableHead className="text-right">Cost (USD)</TableHead>
                  <TableHead className="text-right">Latency / TTFT</TableHead>
                  <TableHead>Turn-Guard</TableHead>
                  <TableHead>Guardrail</TableHead>
                  <TableHead>Error</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {logs.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={10} className="py-12 text-center text-subtle">
                      {loading ? "Loading request logs…" : "No matching request logs."}
                    </TableCell>
                  </TableRow>
                ) : (
                  logs.map((log) => (
                    <TableRow key={log.id}>
                      <TableCell className="whitespace-nowrap font-mono text-[11px] text-muted">
                        {formatDateTime(log.created_at)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <div className="flex flex-col gap-1">
                          <Badge variant="outline" className="font-mono text-[10px]">
                            {log.client_protocol}
                          </Badge>
                          {log.upstream_protocol !== log.client_protocol ? (
                            <span className="font-mono text-[10px] text-subtle">
                              → {log.upstream_protocol}
                            </span>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell className="font-mono text-[11px]">
                        <div className="font-medium text-foreground">
                          {log.model_served || log.model_requested}
                        </div>
                        {log.model_served && log.model_served !== log.model_requested ? (
                          <div className="text-subtle">req: {log.model_requested}</div>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            log.status_code >= 200 && log.status_code < 300
                              ? "success"
                              : log.status_code === 429
                                ? "warning"
                                : "destructive"
                          }
                          className="font-mono tabular-nums"
                        >
                          {log.status_code}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right font-mono text-[11px] tabular-nums whitespace-nowrap">
                        <span className="text-foreground">{log.input_tokens.toLocaleString()}</span>
                        <span className="text-subtle"> / </span>
                        <span className="text-info">{log.cached_tokens.toLocaleString()}</span>
                        <span className="text-subtle"> / </span>
                        <span className="text-warning">{log.output_tokens.toLocaleString()}</span>
                      </TableCell>
                      <TableCell className="text-right font-mono text-[11px] tabular-nums font-medium whitespace-nowrap">
                        {formatMicroUsd(log.actual_cost_micro)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-[11px] tabular-nums whitespace-nowrap text-muted">
                        <div>{log.latency_ms}ms</div>
                        <div className="text-subtle">
                          ttft: {log.ttft_ms !== null ? `${log.ttft_ms}ms` : "—"}
                        </div>
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        {log.turn_guard_triggered ? (
                          <Badge variant="info" className="font-mono text-[10px]">
                            {log.turn_guard_turns_before} → {log.turn_guard_turns_after}
                          </Badge>
                        ) : (
                          <span className="text-subtle">—</span>
                        )}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            log.guardrail_action === "block"
                              ? "destructive"
                              : log.guardrail_action === "redact"
                                ? "warning"
                                : "secondary"
                          }
                          className="text-[10px]"
                        >
                          {log.guardrail_action}
                        </Badge>
                      </TableCell>
                      <TableCell className="font-mono text-[11px] text-danger">
                        {log.error_code || <span className="text-subtle">—</span>}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </TableContainer>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs text-muted">
            <span className="font-mono tabular-nums">
              {total === 0
                ? "0 results"
                : `${offset + 1}–${Math.min(offset + logs.length, total)} of ${total.toLocaleString()}`}
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={offset === 0 || loading}
                onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                Prev
              </Button>
              <span className="font-mono text-[11px] tabular-nums">
                {pageNum} / {totalPages}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={offset + PAGE_SIZE >= total || loading}
                onClick={() => setOffset(offset + PAGE_SIZE)}
              >
                Next
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
