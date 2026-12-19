import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  Activity,
  ArrowRight,
  Clock,
  Coins,
  Cpu,
  RefreshCw,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import { api, ApiError } from "../lib/api";
import {
  computePercentBps,
  formatBpsPercent,
  formatMicroUsd,
  formatTokenCompact,
  formatTokenCount,
  toBigIntStrict,
} from "../lib/money";
import type { AnalyticsSummaryResponse, BalanceResponse, RequestLogDTO } from "../lib/types";
import { formatShortTime } from "../lib/utils";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../components/ui/card";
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

const WINDOWS = ["24h", "7d", "30d"] as const;
type TimeWindow = (typeof WINDOWS)[number];

export function OverviewPage() {
  const [windowRange, setWindowRange] = useState<TimeWindow>("24h");
  const [balance, setBalance] = useState<BalanceResponse | null>(null);
  const [summary, setSummary] = useState<AnalyticsSummaryResponse | null>(null);
  const [recentLogs, setRecentLogs] = useState<RequestLogDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(async (win: TimeWindow) => {
    setLoading(true);
    setError(null);
    try {
      const [balRes, sumRes, logsRes] = await Promise.all([
        api.billing.balance(),
        api.logs.summary(win),
        api.logs.list({ limit: 8, offset: 0 }),
      ]);
      setBalance(balRes);
      setSummary(sumRes);
      setRecentLogs(logsRes.items);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Failed to load workspace overview.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData(windowRange);
  }, [loadData, windowRange]);

  const availableMicro = balance ? toBigIntStrict(balance.available_micro) : 0n;
  const reservedMicro = balance ? toBigIntStrict(balance.reserved_micro) : 0n;
  const totalInputTokens = summary ? toBigIntStrict(summary.total_input_tokens) : 0n;
  const totalCachedTokens = summary ? toBigIntStrict(summary.total_cached_tokens) : 0n;
  const totalOutputTokens = summary ? toBigIntStrict(summary.total_output_tokens) : 0n;
  const totalAllTokens = totalInputTokens + totalOutputTokens;
  const totalCostMicro = summary ? toBigIntStrict(summary.total_cost_micro) : 0n;

  const maxModelCost = (summary?.by_model ?? []).reduce<bigint>((max, item) => {
    const val = toBigIntStrict(item.cost_micro);
    return val > max ? val : max;
  }, 0n);

  const maxModelReqs = (summary?.by_model ?? []).reduce<number>(
    (max, item) => (item.requests > max ? item.requests : max),
    0,
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-foreground">Overview</h1>
          <p className="text-xs text-muted">
            Real-time integer micro-USD balance, token throughput, and Turn-Guard metrics.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-lg border border-border bg-surface-muted p-0.5">
            {WINDOWS.map((win) => (
              <button
                key={win}
                type="button"
                onClick={() => setWindowRange(win)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                  windowRange === win
                    ? "bg-surface text-foreground shadow-console-sm border border-border"
                    : "text-muted hover:text-foreground border border-transparent"
                }`}
              >
                {win}
              </button>
            ))}
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void loadData(windowRange)}
            loading={loading}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
        </div>
      </div>

      {error ? (
        <Banner variant="error" title="Overview data unavailable" description={error} />
      ) : null}

      {/* Top KPI Grid */}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card className="border-accent/25">
          <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium text-muted">
              Available Balance
            </CardTitle>
            <Wallet className="h-4 w-4 text-accent" />
          </CardHeader>
          <CardContent className="space-y-1.5">
            <div
              className={`font-mono text-2xl font-semibold tabular-nums tracking-tight ${
                availableMicro < 0n ? "text-danger" : "text-foreground"
              }`}
            >
              {balance ? formatMicroUsd(availableMicro) : "—"}
            </div>
            <div className="flex items-center justify-between text-[11px] text-subtle">
              <span className="font-mono tabular-nums">
                Held: {balance ? formatMicroUsd(reservedMicro) : "—"}
              </span>
              <Link to="/billing" className="font-medium text-accent hover:underline">
                Top up
              </Link>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium text-muted">
              Window Spend ({windowRange})
            </CardTitle>
            <Coins className="h-4 w-4 text-muted" />
          </CardHeader>
          <CardContent className="space-y-1.5">
            <div className="font-mono text-2xl font-semibold tabular-nums tracking-tight text-foreground">
              {summary ? formatMicroUsd(totalCostMicro) : "—"}
            </div>
            <div className="text-[11px] text-subtle font-mono tabular-nums">
              {summary ? `${summary.total_requests.toLocaleString()} requests` : "—"}
              {summary ? ` · ${formatBpsPercent(summary.success_rate_bps)} ok` : ""}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium text-muted">
              Tokens Processed
            </CardTitle>
            <Cpu className="h-4 w-4 text-muted" />
          </CardHeader>
          <CardContent className="space-y-1.5">
            <div className="font-mono text-2xl font-semibold tabular-nums tracking-tight text-foreground">
              {summary ? formatTokenCompact(totalAllTokens) : "—"}
            </div>
            <div className="text-[11px] text-subtle font-mono tabular-nums">
              {summary
                ? `In ${formatTokenCompact(totalInputTokens)} (${formatTokenCompact(totalCachedTokens)} cached) · Out ${formatTokenCompact(totalOutputTokens)}`
                : "—"}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium text-muted">
              Latency & Turn-Guard
            </CardTitle>
            <Activity className="h-4 w-4 text-muted" />
          </CardHeader>
          <CardContent className="space-y-1.5">
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-2xl font-semibold tabular-nums tracking-tight text-foreground">
                {summary ? `${summary.avg_latency_ms}ms` : "—"}
              </span>
              <span className="text-[11px] text-subtle">avg</span>
            </div>
            <div className="flex items-center gap-1.5 text-[11px] text-subtle">
              <ShieldCheck className="h-3.5 w-3.5 text-info" />
              <span className="font-mono tabular-nums">
                {summary ? `${summary.turn_guard_triggers} compactions` : "—"}
              </span>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Breakdown + Token Mix */}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Spend & Traffic by Model ({windowRange})</CardTitle>
            <CardDescription>
              Proportional breakdown computed with integer basis points (zero float math).
            </CardDescription>
          </CardHeader>
          <CardContent>
            {summary && summary.by_model.length > 0 ? (
              <div className="space-y-3.5">
                {summary.by_model.map((item) => {
                  const costBig = toBigIntStrict(item.cost_micro);
                  const bps =
                    maxModelCost > 0n
                      ? computePercentBps(costBig, maxModelCost)
                      : maxModelReqs > 0
                        ? Math.floor((item.requests * 10_000) / maxModelReqs)
                        : 0;
                  const widthPct = `${Math.max(2, Math.floor(bps / 100))}%`;
                  const inTok = toBigIntStrict(item.input_tokens);
                  const outTok = toBigIntStrict(item.output_tokens);
                  return (
                    <div key={item.model} className="space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-mono font-medium text-foreground">
                          {item.model}
                        </span>
                        <div className="flex items-center gap-3 font-mono text-[11px] tabular-nums text-muted">
                          <span>{item.requests.toLocaleString()} req</span>
                          <span>
                            {formatTokenCompact(inTok + outTok)} tok
                          </span>
                          <span className="font-semibold text-foreground">
                            {formatMicroUsd(costBig)}
                          </span>
                        </div>
                      </div>
                      <div className="h-2.5 w-full overflow-hidden rounded-full bg-surface-muted">
                        <div
                          className="h-full rounded-full bg-accent transition-all duration-300"
                          style={{ width: widthPct }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="flex h-36 items-center justify-center rounded-lg border border-dashed border-border text-xs text-subtle">
                {loading ? "Loading usage breakdown…" : "No usage recorded in this window yet."}
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Token Composition</CardTitle>
            <CardDescription>Cache efficiency & output ratio.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-center py-2">
              <TokenRingSvg
                cached={totalCachedTokens}
                uncached={
                  totalInputTokens > totalCachedTokens
                    ? totalInputTokens - totalCachedTokens
                    : 0n
                }
                output={totalOutputTokens}
              />
            </div>
            <div className="space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2 text-muted">
                  <span className="h-2.5 w-2.5 rounded-sm bg-accent" />
                  Uncached Input
                </span>
                <span className="font-mono tabular-nums text-foreground">
                  {formatTokenCount(
                    totalInputTokens > totalCachedTokens
                      ? totalInputTokens - totalCachedTokens
                      : 0n,
                  )}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2 text-muted">
                  <span className="h-2.5 w-2.5 rounded-sm bg-info" />
                  Cached Input
                </span>
                <span className="font-mono tabular-nums text-foreground">
                  {formatTokenCount(totalCachedTokens)}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2 text-muted">
                  <span className="h-2.5 w-2.5 rounded-sm bg-warning" />
                  Output
                </span>
                <span className="font-mono tabular-nums text-foreground">
                  {formatTokenCount(totalOutputTokens)}
                </span>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Recent Requests */}
      <Card>
        <CardHeader className="flex-row items-center justify-between space-y-0">
          <div>
            <CardTitle>Recent Requests</CardTitle>
            <CardDescription>
              Latest gateway calls with Turn-Guard and guardrail outcomes.
            </CardDescription>
          </div>
          <Link to="/logs">
            <Button variant="ghost" size="sm">
              View all logs
              <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </Link>
        </CardHeader>
        <CardContent className="p-0">
          <TableContainer>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Model</TableHead>
                  <TableHead>Protocol</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Tokens (in/out)</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                  <TableHead className="text-right">Latency</TableHead>
                  <TableHead>Guards</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {recentLogs.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={8} className="py-10 text-center text-subtle">
                      {loading ? "Loading recent requests…" : "No requests yet."}
                    </TableCell>
                  </TableRow>
                ) : (
                  recentLogs.map((log) => (
                    <TableRow key={log.id}>
                      <TableCell className="whitespace-nowrap font-mono text-[11px] text-muted">
                        {formatShortTime(log.created_at)}
                      </TableCell>
                      <TableCell className="font-mono font-medium">
                        {log.model_served || log.model_requested}
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {log.client_protocol}
                        </Badge>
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
                      <TableCell className="text-right font-mono tabular-nums text-muted">
                        {log.input_tokens.toLocaleString()} / {log.output_tokens.toLocaleString()}
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums font-medium">
                        {formatMicroUsd(log.actual_cost_micro)}
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums text-muted">
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3 w-3 text-subtle" />
                          {log.latency_ms}ms
                        </span>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1">
                          {log.turn_guard_triggered ? (
                            <Badge variant="info" className="font-mono text-[10px]">
                              TG {log.turn_guard_turns_before}→{log.turn_guard_turns_after}
                            </Badge>
                          ) : null}
                          {log.guardrail_action === "block" ? (
                            <Badge variant="destructive" className="text-[10px]">
                              blocked
                            </Badge>
                          ) : log.guardrail_action === "redact" ? (
                            <Badge variant="warning" className="text-[10px]">
                              redacted
                            </Badge>
                          ) : null}
                          {!log.turn_guard_triggered &&
                          (log.guardrail_action === "none" ||
                            log.guardrail_action === "allow") ? (
                            <span className="text-[11px] text-subtle">—</span>
                          ) : null}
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
    </div>
  );
}

function TokenRingSvg({
  uncached,
  cached,
  output,
}: {
  uncached: bigint;
  cached: bigint;
  output: bigint;
}) {
  const total = uncached + cached + output;
  const circumference = 251; // 2 * pi * 40 ≈ 251.3
  const segLen = (part: bigint): number => {
    if (total <= 0n || part <= 0n) return 0;
    const bps = computePercentBps(part, total);
    return Math.round((bps * circumference) / 10_000);
  };

  const uncachedLen = segLen(uncached);
  const cachedLen = segLen(cached);
  const outputLen = segLen(output);
  const cacheHitBps =
    uncached + cached > 0n ? computePercentBps(cached, uncached + cached) : 0;

  return (
    <div className="relative flex h-28 w-28 items-center justify-center">
      <svg viewBox="0 0 100 100" className="h-28 w-28 -rotate-90">
        <circle
          cx="50"
          cy="50"
          r="40"
          fill="none"
          stroke="var(--surface-muted)"
          strokeWidth="12"
        />
        {total > 0n ? (
          <>
            <circle
              cx="50"
              cy="50"
              r="40"
              fill="none"
              stroke="var(--accent)"
              strokeWidth="12"
              strokeDasharray={`${uncachedLen} ${circumference}`}
              strokeDashoffset="0"
            />
            <circle
              cx="50"
              cy="50"
              r="40"
              fill="none"
              stroke="var(--info)"
              strokeWidth="12"
              strokeDasharray={`${cachedLen} ${circumference}`}
              strokeDashoffset={-uncachedLen}
            />
            <circle
              cx="50"
              cy="50"
              r="40"
              fill="none"
              stroke="var(--warning)"
              strokeWidth="12"
              strokeDasharray={`${outputLen} ${circumference}`}
              strokeDashoffset={-(uncachedLen + cachedLen)}
            />
          </>
        ) : null}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
        <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
          {formatBpsPercent(cacheHitBps)}
        </span>
        <span className="text-[10px] text-subtle">cache hit</span>
      </div>
    </div>
  );
}
