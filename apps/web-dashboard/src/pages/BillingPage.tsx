import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  CreditCard,
  ExternalLink,
  QrCode,
  RefreshCw,
  Wallet,
} from "lucide-react";
import { api, ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import {
  formatCentsToUsd,
  formatMicroUsd,
  formatSatangToThb,
  parseThbToSatang,
  parseUsdToCents,
  thbSatangToMicroUsd,
  toBigIntStrict,
  usdCentsToMicroUsd,
} from "../lib/money";
import type {
  BalanceResponse,
  LedgerEntryDTO,
  PromptPayTopupResponse,
  TopupOrderDTO,
} from "../lib/types";
import {
  formatCountdown,
  formatShortTime,
  generateIdempotencyKey,
  truncateId,
} from "../lib/utils";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../components/ui/card";
import { CopyButton } from "../components/ui/copy-button";
import { Dialog, DialogFooter } from "../components/ui/dialog";
import { Input, Label } from "../components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";
import { Banner, useToast } from "../components/ui/toast";

function orderStatusVariant(
  status: string,
): "success" | "warning" | "destructive" | "secondary" {
  if (status === "completed" || status === "credited") return "success";
  if (status === "pending") return "warning";
  if (status === "failed") return "destructive";
  return "secondary";
}

export function BillingPage() {
  const { isAdmin } = useAuth();
  const toast = useToast();

  const [balance, setBalance] = useState<BalanceResponse | null>(null);
  const [ledger, setLedger] = useState<LedgerEntryDTO[]>([]);
  const [ledgerTotal, setLedgerTotal] = useState(0);
  const [orders, setOrders] = useState<TopupOrderDTO[]>([]);
  const [ordersTotal, setOrdersTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState("ledger");

  // Stripe top-up modal
  const [stripeOpen, setStripeOpen] = useState(false);
  const [stripeUsd, setStripeUsd] = useState("25.00");
  const [stripeBusy, setStripeBusy] = useState(false);
  const [stripeError, setStripeError] = useState<string | null>(null);
  const [stripeResultUrl, setStripeResultUrl] = useState<string | null>(null);

  // PromptPay modal
  const [ppOpen, setPpOpen] = useState(false);
  const [ppThb, setPpThb] = useState("350.00");
  const [ppBusy, setPpBusy] = useState(false);
  const [ppError, setPpError] = useState<string | null>(null);
  const [ppOrder, setPpOrder] = useState<PromptPayTopupResponse | null>(null);
  const [slipRef, setSlipRef] = useState("");
  const [slipBusy, setSlipBusy] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadBilling = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [balRes, ledRes, ordRes] = await Promise.all([
        api.billing.balance(),
        api.billing.ledger(50, 0),
        api.billing.orders(50, 0),
      ]);
      setBalance(balRes);
      setLedger(ledRes.items);
      setLedgerTotal(ledRes.total);
      setOrders(ordRes.items);
      setOrdersTotal(ordRes.total);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load billing data.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBilling();
  }, [loadBilling]);

  // Countdown tick + status polling when PromptPay QR modal is open & pending
  useEffect(() => {
    if (!ppOpen || !ppOrder) return;
    if (ppOrder.order.status !== "pending") return;

    const tick = window.setInterval(() => setNowMs(Date.now()), 1000);
    const poll = window.setInterval(() => {
      api.billing
        .orders(20, 0)
        .then((res) => {
          setOrders(res.items);
          setOrdersTotal(res.total);
          const updated = res.items.find((o) => o.id === ppOrder.order.id);
          if (updated && updated.status !== ppOrder.order.status) {
            setPpOrder((prev) => (prev ? { ...prev, order: updated } : null));
            if (updated.status === "completed") {
              toast.success("PromptPay payment confirmed", "Balance credited.");
              void loadBilling();
            }
          }
        })
        .catch(() => {
          // Silent transient polling failure.
        });
    }, 4000);

    return () => {
      window.clearInterval(tick);
      window.clearInterval(poll);
    };
  }, [ppOpen, ppOrder, loadBilling, toast]);

  const handleStripeSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setStripeError(null);
    setStripeResultUrl(null);
    try {
      const cents = parseUsdToCents(stripeUsd);
      if (cents <= 0n || cents > 10_000_000n) {
        throw new Error("Amount must be between $0.01 and $100,000.00.");
      }
      setStripeBusy(true);
      const res = await api.billing.topupStripe({
        amount_cents: Number(cents),
        idempotency_key: generateIdempotencyKey("stripe"),
        success_url: `${window.location.origin}/billing?status=success`,
        cancel_url: `${window.location.origin}/billing?status=cancel`,
      });
      setStripeResultUrl(res.checkout_url);
      toast.success("Stripe checkout created", formatCentsToUsd(cents));
      void loadBilling();
    } catch (err) {
      setStripeError(
        err instanceof Error ? err.message : "Failed to initiate Stripe checkout.",
      );
    } finally {
      setStripeBusy(false);
    }
  };

  const handlePromptPayCreate = async (e: FormEvent) => {
    e.preventDefault();
    setPpError(null);
    try {
      const satang = parseThbToSatang(ppThb);
      if (satang <= 0n || satang > 100_000_000n) {
        throw new Error("Amount must be between ฿0.01 and ฿1,000,000.00.");
      }
      setPpBusy(true);
      const res = await api.billing.topupPromptPay({
        amount_satang: Number(satang),
        idempotency_key: generateIdempotencyKey("promptpay"),
      });
      setPpOrder(res);
      setNowMs(Date.now());
      toast.success("PromptPay QR generated", formatSatangToThb(satang));
      void loadBilling();
    } catch (err) {
      setPpError(
        err instanceof Error ? err.message : "Failed to generate PromptPay QR.",
      );
    } finally {
      setPpBusy(false);
    }
  };

  const handleVerifySlip = async (e: FormEvent) => {
    e.preventDefault();
    if (!ppOrder) return;
    setPpError(null);
    if (slipRef.trim().length < 4) {
      setPpError("Slip reference must be at least 4 characters.");
      return;
    }
    setSlipBusy(true);
    try {
      const res = await api.billing.verifyPromptPaySlip(ppOrder.order.id, {
        slip_reference: slipRef.trim(),
      });
      setPpOrder((prev) => (prev ? { ...prev, order: res.order } : null));
      setSlipRef("");
      toast.success(
        "Slip verified & credited",
        `+${formatMicroUsd(res.credited_micro_usd)}`,
      );
      await loadBilling();
    } catch (err) {
      setPpError(
        err instanceof ApiError ? err.message : "Slip verification failed.",
      );
    } finally {
      setSlipBusy(false);
    }
  };

  const availableMicro = balance ? toBigIntStrict(balance.available_micro) : 0n;
  const reservedMicro = balance ? toBigIntStrict(balance.reserved_micro) : 0n;

  let stripePreviewMicro: bigint | null = null;
  try {
    const c = parseUsdToCents(stripeUsd);
    if (c > 0n) stripePreviewMicro = usdCentsToMicroUsd(c);
  } catch {
    stripePreviewMicro = null;
  }

  let ppSatangPreview: bigint | null = null;
  try {
    const s = parseThbToSatang(ppThb);
    if (s > 0n) ppSatangPreview = s;
  } catch {
    ppSatangPreview = null;
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            Billing & Double-Entry Ledger
          </h1>
          <p className="text-xs text-muted">
            Exact integer <code className="font-mono">micro_usd</code> accounting (<code className="font-mono">SUM(debits) == SUM(credits)</code>) with Stripe & Thai Bank QR (PromptPay).
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void loadBilling()} loading={loading}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
          {isAdmin ? (
            <>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setPpError(null);
                  setPpOrder(null);
                  setSlipRef("");
                  setPpOpen(true);
                }}
              >
                <QrCode className="h-3.5 w-3.5" />
                PromptPay QR
              </Button>
              <Button
                variant="accent"
                size="sm"
                onClick={() => {
                  setStripeError(null);
                  setStripeResultUrl(null);
                  setStripeOpen(true);
                }}
              >
                <CreditCard className="h-3.5 w-3.5" />
                Stripe Top-Up
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {error ? <Banner variant="error" title="Billing error" description={error} /> : null}

      {/* Balance cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Card className="border-accent/25">
          <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium text-muted">
              Available Credit
            </CardTitle>
            <Wallet className="h-4 w-4 text-accent" />
          </CardHeader>
          <CardContent className="space-y-1">
            <div
              className={`font-mono text-2xl font-semibold tabular-nums ${
                availableMicro < 0n ? "text-danger" : "text-foreground"
              }`}
            >
              {balance ? formatMicroUsd(availableMicro) : "—"}
            </div>
            <div className="font-mono text-[11px] text-subtle tabular-nums">
              {balance ? `${balance.available_micro} micro_usd` : "—"}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted">
              In-Flight Reserved Hold
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1">
            <div className="font-mono text-2xl font-semibold tabular-nums text-foreground">
              {balance ? formatMicroUsd(reservedMicro) : "—"}
            </div>
            <div className="font-mono text-[11px] text-subtle tabular-nums">
              {balance ? `${balance.reserved_micro} micro_usd` : "—"}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted">
              Audit Records
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1">
            <div className="font-mono text-2xl font-semibold tabular-nums text-foreground">
              {ledgerTotal.toLocaleString()}
            </div>
            <div className="text-[11px] text-subtle tabular-nums">
              ledger lines · {ordersTotal.toLocaleString()} top-up orders
            </div>
          </CardContent>
        </Card>
      </div>

      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList>
          <TabsTrigger value="ledger">Ledger Entries ({ledgerTotal})</TabsTrigger>
          <TabsTrigger value="orders">Top-Up Orders ({ordersTotal})</TabsTrigger>
        </TabsList>

        <TabsContent value="ledger">
          <Card>
            <CardHeader>
              <CardTitle>Double-Entry Journal Lines</CardTitle>
              <CardDescription>
                Immutable credit/debit entries keyed by journal ID and idempotency key.
              </CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <TableContainer>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Time</TableHead>
                      <TableHead>Type</TableHead>
                      <TableHead>Direction</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                      <TableHead>Journal ID</TableHead>
                      <TableHead>Idempotency Key</TableHead>
                      <TableHead>Description</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {ledger.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={7} className="py-10 text-center text-subtle">
                          {loading ? "Loading ledger…" : "No ledger entries recorded."}
                        </TableCell>
                      </TableRow>
                    ) : (
                      ledger.map((entry) => (
                        <TableRow key={entry.id}>
                          <TableCell className="whitespace-nowrap font-mono text-[11px] text-muted">
                            {formatShortTime(entry.created_at)}
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline" className="font-mono text-[10px]">
                              {entry.entry_type}
                            </Badge>
                          </TableCell>
                          <TableCell>
                            <Badge
                              variant={entry.direction === "credit" ? "success" : "warning"}
                              className="font-mono text-[10px]"
                            >
                              {entry.direction === "credit" ? (
                                <ArrowDownLeft className="h-3 w-3" />
                              ) : (
                                <ArrowUpRight className="h-3 w-3" />
                              )}
                              {entry.direction}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-right font-mono tabular-nums font-medium">
                            {formatMicroUsd(entry.amount_micro)}
                          </TableCell>
                          <TableCell className="font-mono text-[11px] text-muted">
                            <span title={entry.journal_id}>
                              {truncateId(entry.journal_id, 8, 4)}
                            </span>
                            <span className="text-subtle"> #{entry.line_no}</span>
                          </TableCell>
                          <TableCell className="font-mono text-[11px] text-subtle">
                            <span title={entry.idempotency_key}>
                              {truncateId(entry.idempotency_key, 12, 6)}
                            </span>
                          </TableCell>
                          <TableCell className="max-w-[240px] truncate text-muted">
                            {entry.description || "—"}
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </TableContainer>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="orders">
          <Card>
            <CardHeader>
              <CardTitle>Top-Up Orders</CardTitle>
              <CardDescription>
                Stripe Checkout and Thai PromptPay QR orders with FX conversion rate snapshot.
              </CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              <TableContainer>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Created</TableHead>
                      <TableHead>Provider</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="text-right">Fiat Amount</TableHead>
                      <TableHead className="text-right">Credit (USD)</TableHead>
                      <TableHead>Idempotency Key</TableHead>
                      <TableHead className="text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {orders.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={7} className="py-10 text-center text-subtle">
                          {loading ? "Loading orders…" : "No top-up orders yet."}
                        </TableCell>
                      </TableRow>
                    ) : (
                      orders.map((order) => (
                        <TableRow key={order.id}>
                          <TableCell className="whitespace-nowrap font-mono text-[11px] text-muted">
                            {formatShortTime(order.created_at)}
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline" className="font-mono text-[10px]">
                              {order.provider}
                            </Badge>
                          </TableCell>
                          <TableCell>
                            <Badge variant={orderStatusVariant(order.status)}>
                              {order.status}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-right font-mono tabular-nums">
                            {order.fiat_currency === "THB"
                              ? formatSatangToThb(order.fiat_amount_minor)
                              : formatCentsToUsd(order.fiat_amount_minor)}
                          </TableCell>
                          <TableCell className="text-right font-mono tabular-nums font-medium">
                            {formatMicroUsd(order.amount_micro)}
                          </TableCell>
                          <TableCell className="font-mono text-[11px] text-subtle">
                            <span title={order.idempotency_key}>
                              {truncateId(order.idempotency_key, 12, 6)}
                            </span>
                          </TableCell>
                          <TableCell className="text-right">
                            {order.provider === "promptpay" &&
                            order.status === "pending" &&
                            order.qr_payload ? (
                              <Button
                                variant="secondary"
                                size="sm"
                                onClick={() => {
                                  setPpError(null);
                                  setSlipRef("");
                                  setPpOrder({
                                    order,
                                    qr_payload: order.qr_payload!,
                                    expected_micro_usd: order.amount_micro,
                                    fx_rate_micro_per_thb:
                                      order.fx_rate_micro_per_thb ?? "0",
                                  });
                                  setPpOpen(true);
                                }}
                              >
                                <QrCode className="h-3.5 w-3.5" />
                                Pay / Verify
                              </Button>
                            ) : order.provider === "stripe" &&
                              order.status === "pending" &&
                              order.checkout_url ? (
                              <a
                                href={order.checkout_url}
                                target="_blank"
                                rel="noreferrer"
                              >
                                <Button variant="outline" size="sm">
                                  Checkout
                                  <ExternalLink className="h-3 w-3" />
                                </Button>
                              </a>
                            ) : (
                              <span className="text-subtle">—</span>
                            )}
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </TableContainer>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Stripe Checkout Modal */}
      <Dialog
        open={stripeOpen}
        onOpenChange={setStripeOpen}
        title="Stripe Checkout Top-Up"
        description="Creates an idempotent top-up order in integer USD cents. Credits settle via verified Stripe webhook."
      >
        <form onSubmit={(e) => void handleStripeSubmit(e)} className="space-y-4">
          {stripeError ? (
            <Banner variant="error" title="Checkout error" description={stripeError} />
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="stripe-usd">Top-Up Amount (USD)</Label>
            <Input
              id="stripe-usd"
              placeholder="25.00"
              value={stripeUsd}
              onChange={(e) => setStripeUsd(e.target.value)}
              className="font-mono"
            />
            <div className="flex flex-wrap gap-1.5 pt-1">
              {["10.00", "25.00", "50.00", "100.00"].map((preset) => (
                <Button
                  key={preset}
                  variant="outline"
                  size="sm"
                  className="font-mono text-xs"
                  onClick={() => setStripeUsd(preset)}
                >
                  ${preset}
                </Button>
              ))}
            </div>
          </div>

          <div className="rounded-lg border border-border bg-surface-muted/40 p-3 text-xs flex items-center justify-between">
            <span className="text-muted">Exact credit preview</span>
            <span className="font-mono font-semibold tabular-nums text-foreground">
              {stripePreviewMicro !== null
                ? `${formatMicroUsd(stripePreviewMicro)} (${stripePreviewMicro.toString()} micro_usd)`
                : "Enter valid USD amount"}
            </span>
          </div>

          {stripeResultUrl ? (
            <Banner
              variant="success"
              title="Checkout session ready"
              description="Continue on Stripe to complete payment."
              action={
                <a href={stripeResultUrl} target="_blank" rel="noreferrer">
                  <Button variant="accent" size="sm">
                    Open Stripe
                    <ExternalLink className="h-3.5 w-3.5" />
                  </Button>
                </a>
              }
            />
          ) : null}

          <DialogFooter>
            <Button variant="outline" onClick={() => setStripeOpen(false)}>
              Close
            </Button>
            <Button type="submit" variant="accent" loading={stripeBusy}>
              Create Checkout Session
            </Button>
          </DialogFooter>
        </form>
      </Dialog>

      {/* Thai Bank QR / PromptPay Modal */}
      <Dialog
        open={ppOpen}
        onOpenChange={setPpOpen}
        title="Thai Bank QR (PromptPay)"
        description="Dynamic EMVCo PromptPay QR with integer satang → micro-USD floor FX conversion and Slip Reference verification."
        maxWidthClass="max-w-xl"
      >
        {!ppOrder ? (
          <form onSubmit={(e) => void handlePromptPayCreate(e)} className="space-y-4">
            {ppError ? (
              <Banner variant="error" title="PromptPay error" description={ppError} />
            ) : null}

            <div className="space-y-1.5">
              <Label htmlFor="pp-thb">Top-Up Amount (THB)</Label>
              <Input
                id="pp-thb"
                placeholder="350.00"
                value={ppThb}
                onChange={(e) => setPpThb(e.target.value)}
                className="font-mono"
              />
              <div className="flex flex-wrap gap-1.5 pt-1">
                {["100.00", "350.00", "1000.00", "3500.00"].map((preset) => (
                  <Button
                    key={preset}
                    variant="outline"
                    size="sm"
                    className="font-mono text-xs"
                    onClick={() => setPpThb(preset)}
                  >
                    ฿{preset}
                  </Button>
                ))}
              </div>
            </div>

            <div className="rounded-lg border border-border bg-surface-muted/40 p-3 text-xs space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-muted">Integer minor units</span>
                <span className="font-mono tabular-nums text-foreground">
                  {ppSatangPreview !== null
                    ? `${ppSatangPreview.toString()} satang`
                    : "—"}
                </span>
              </div>
              <div className="text-[11px] text-subtle">
                Final <code className="font-mono">micro_usd</code> credit is locked by the server using <code className="font-mono">floor(satang * THB_TO_MICRO_USD_RATE / 100)</code>.
              </div>
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={() => setPpOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="accent" loading={ppBusy}>
                <QrCode className="h-3.5 w-3.5" />
                Generate QR Code
              </Button>
            </DialogFooter>
          </form>
        ) : (
          <div className="space-y-4">
            {ppError ? (
              <Banner variant="error" title="Verification error" description={ppError} />
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-muted/45 px-3.5 py-2.5">
              <div className="flex items-center gap-2">
                <Badge variant={orderStatusVariant(ppOrder.order.status)}>
                  {ppOrder.order.status}
                </Badge>
                <span className="font-mono text-xs font-semibold tabular-nums text-foreground">
                  {formatSatangToThb(ppOrder.order.fiat_amount_minor)}
                </span>
              </div>
              <div className="font-mono text-xs text-muted tabular-nums">
                {ppOrder.order.status === "pending"
                  ? `Expires in ${formatCountdown(ppOrder.order.expires_at, nowMs)}`
                  : ppOrder.order.status === "completed"
                    ? "Credited"
                    : ppOrder.order.status}
              </div>
            </div>

            {ppOrder.order.status === "completed" ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-success/35 bg-success-soft/40 p-6 text-center space-y-2">
                <CheckCircle2 className="h-9 w-9 text-success" />
                <div className="text-sm font-semibold text-foreground">
                  Payment confirmed & credited
                </div>
                <div className="font-mono text-base font-semibold tabular-nums text-success">
                  +{formatMicroUsd(ppOrder.expected_micro_usd)}
                </div>
              </div>
            ) : (
              <>
                <div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-white p-4 text-zinc-900">
                  {ppOrder.qr_svg_data_url ? (
                    <img
                      src={ppOrder.qr_svg_data_url}
                      alt="PromptPay QR Code"
                      className="h-52 w-52 object-contain"
                    />
                  ) : (
                    <div className="flex h-44 w-44 flex-col items-center justify-center rounded-lg border-2 border-dashed border-zinc-300 bg-zinc-50 text-center p-3">
                      <QrCode className="h-12 w-12 text-zinc-700 mb-2" />
                      <span className="text-[11px] font-medium text-zinc-700">
                        Use EMVCo payload below
                      </span>
                    </div>
                  )}
                  <div className="text-center">
                    <div className="text-xs font-semibold text-zinc-900">
                      Thai QR Payment · PromptPay
                    </div>
                    <div className="font-mono text-[11px] text-zinc-600 tabular-nums">
                      {formatSatangToThb(ppOrder.order.fiat_amount_minor)} →{" "}
                      {formatMicroUsd(
                        ppOrder.fx_rate_micro_per_thb !== "0"
                          ? thbSatangToMicroUsd(
                              toBigIntStrict(ppOrder.order.fiat_amount_minor),
                              toBigIntStrict(ppOrder.fx_rate_micro_per_thb),
                            )
                          : toBigIntStrict(ppOrder.expected_micro_usd),
                      )}
                    </div>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label>EMVCo QR Payload</Label>
                    <CopyButton value={ppOrder.qr_payload} label="Copy payload" size="sm" />
                  </div>
                  <div className="break-all rounded-lg border border-border bg-surface-muted/60 p-2.5 font-mono text-[11px] text-muted">
                    {ppOrder.qr_payload}
                  </div>
                </div>

                <form
                  onSubmit={(e) => void handleVerifySlip(e)}
                  className="space-y-2.5 rounded-lg border border-border bg-surface-muted/35 p-3.5"
                >
                  <Label htmlFor="pp-slip-ref">
                    Verify Bank Slip Reference (SlipOK / Provider)
                  </Label>
                  <div className="flex gap-2">
                    <Input
                      id="pp-slip-ref"
                      placeholder="e.g. 202612191234567890"
                      value={slipRef}
                      onChange={(e) => setSlipRef(e.target.value)}
                      className="font-mono text-xs"
                    />
                    <Button type="submit" variant="accent" loading={slipBusy}>
                      Verify Slip
                    </Button>
                  </div>
                  <p className="text-[11px] text-subtle">
                    Status polls automatically every 4 seconds while this dialog is open.
                  </p>
                </form>
              </>
            )}

            <DialogFooter>
              <Button variant="outline" onClick={() => setPpOpen(false)}>
                Close
              </Button>
            </DialogFooter>
          </div>
        )}
      </Dialog>
    </div>
  );
}
