"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import Decimal from "decimal.js";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  AlertCircle,
  CalendarCheck,
  ChevronDown,
  ChevronUp,
  CreditCard,
  ExternalLink,
  Flame,
  Receipt,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import type { Resource, Account } from "@/lib/firefly/types";
import { cn, formatMoney, isoDate } from "@/lib/utils";
import { Badge, Card, CardTitle } from "@/components/ui";
import { ResourceIconBadge } from "@/components/resource-icon";
import { getLiabilityRemainingAmount } from "@/lib/liability-actions";
import {
  computeCreditDebtGauge,
  normalizeAnnualApr,
  simulateDebtPayoff,
} from "./reports-math";

export interface DebtTabProps {
  allAccounts: Resource<Account>[];
  primaryCode: string;
  primaryDecimals: number;
  toPrimary: (amount: string | number | Decimal, code?: string | null) => Decimal;
}

function PayoffTooltip({
  active,
  payload,
  label,
  primaryCode,
  primaryDecimals,
}: {
  active?: boolean;
  payload?: Array<{ name?: string; value?: number; color?: string }>;
  label?: string;
  primaryCode: string;
  primaryDecimals: number;
}) {
  if (!active || !payload || payload.length === 0) return null;
  return (
    <div className="min-w-[160px] rounded-xl border border-border bg-surface p-2.5 text-xs shadow-lg flex flex-col gap-1">
      <div className="border-b border-border pb-1 font-semibold text-fg">{label}</div>
      {payload.map((entry) => (
        <div key={entry.name} className="flex items-center justify-between gap-3">
          <span className="text-muted">{entry.name}:</span>
          <span className="font-mono font-semibold text-fg">
            {formatMoney(entry.value ?? 0, primaryCode, primaryDecimals)}
          </span>
        </div>
      ))}
    </div>
  );
}

export function DebtTab({
  allAccounts,
  primaryCode,
  primaryDecimals,
  toPrimary,
}: DebtTabProps) {
  const todayIso = useMemo(() => isoDate(), []);
  const [strategy, setStrategy] = useState<"avalanche" | "snowball">("avalanche");
  const [extraMonthly, setExtraMonthly] = useState<number>(0);
  const [showAssumptions, setShowAssumptions] = useState(false);
  const [localOverrides, setLocalOverrides] = useState<
    Record<string, { apr?: string; min?: string }>
  >({});

  // Extract all liabilities & credit cards
  const liabilityAccounts = useMemo(() => {
    return allAccounts.filter((a) => {
      const type = String(a.attributes.type || "").toLowerCase();
      const role = a.attributes.account_role;
      const isLiability =
        type.includes("liabilit") ||
        type.includes("loan") ||
        type.includes("debt") ||
        type.includes("mortgage") ||
        Boolean(a.attributes.liability_type) ||
        role === "ccAsset";

      return isLiability && a.attributes.active !== false;
    });
  }, [allAccounts]);

  // Compute metrics with computeCreditDebtGauge (separating 'Owed to me' credit direction)
  const gaugeData = useMemo(() => {
    const rawList = liabilityAccounts.map((a) => {
      const isCc =
        a.attributes.liability_type === "credit_card" ||
        a.attributes.liability_type === "credit card" ||
        a.attributes.account_role === "ccAsset";
      const isCredit = a.attributes.liability_direction === "credit";
      const nativeBal =
        isCc && !a.attributes.liability_direction
          ? new Decimal(a.attributes.current_balance || 0).abs()
          : getLiabilityRemainingAmount(a);
      const primaryBal = toPrimary(nativeBal, a.attributes.currency_code);

      const rawLimit = new Decimal(
        (a.attributes as unknown as { credit_limit?: string }).credit_limit ||
          a.attributes.liability_amount ||
          0,
      ).abs();
      const primaryLimit = toPrimary(rawLimit, a.attributes.currency_code);
      const defaultApr = normalizeAnnualApr(a.attributes.interest, a.attributes.interest_period);
      const defaultMin = Decimal.max(
        primaryBal.mul("0.02"),
        Decimal.min(primaryBal, 25),
      ).toDecimalPlaces(primaryDecimals);

      return {
        id: a.id,
        name: a.attributes.name,
        type: "liability",
        liability_type: isCc ? "credit_card" : a.attributes.liability_type || "loan",
        liability_direction: a.attributes.liability_direction,
        account_role: a.attributes.account_role,
        current_balance: primaryBal.toString(),
        credit_limit: primaryLimit.toString(),
        nativeBal,
        primaryBal,
        defaultApr,
        defaultMin,
        currencyCode: a.attributes.currency_code || primaryCode,
        currencySymbol: a.attributes.currency_symbol || "",
        decimals: a.attributes.currency_decimal_places ?? 2,
        isCc,
        isCredit,
      };
    });

    const metrics = computeCreditDebtGauge(rawList);
    const availableCredit = metrics.totalCreditLimit.gt(metrics.creditCardDebt)
      ? metrics.totalCreditLimit.minus(metrics.creditCardDebt)
      : new Decimal(0);

    return {
      rawList,
      metrics,
      availableCredit,
    };
  }, [liabilityAccounts, primaryCode, primaryDecimals, toPrimary]);

  const { metrics, rawList, availableCredit } = gaugeData;
  const owedToMe = metrics.owedToMe ?? new Decimal(0);
  const utilPct = Math.min(100, Math.max(0, metrics.utilizationPercent));

  // Debt accounts I owe with positive remaining balance for Payoff Simulator
  const owedDebts = useMemo(
    () => rawList.filter((item) => !item.isCredit && item.primaryBal.gt(0)),
    [rawList],
  );

  const sliderMax = useMemo(() => {
    const total = metrics.totalDebt.toNumber();
    if (!Number.isFinite(total) || total <= 0) return 500;
    return Math.max(200, Math.min(50_000, Math.ceil(total / 12 / 50) * 50));
  }, [metrics.totalDebt]);

  const payoffSim = useMemo(() => {
    if (owedDebts.length === 0) return null;
    const inputs = owedDebts.map((d) => {
      const ov = localOverrides[d.id];
      const aprVal = ov?.apr !== undefined && ov.apr !== "" ? ov.apr : d.defaultApr.toFixed(2);
      const minVal = ov?.min !== undefined && ov.min !== "" ? ov.min : d.defaultMin.toFixed(primaryDecimals);
      return {
        id: d.id,
        name: d.name,
        balance: d.primaryBal,
        aprPercent: aprVal,
        minPayment: minVal,
      };
    });
    return simulateDebtPayoff({
      debts: inputs,
      extraMonthlyPayment: extraMonthly,
      startDateIso: todayIso,
    });
  }, [owedDebts, localOverrides, extraMonthly, todayIso, primaryDecimals]);

  const activeResult =
    payoffSim ? (strategy === "avalanche" ? payoffSim.avalanche : payoffSim.snowball) : null;

  return (
    <div className="flex flex-col gap-5">
      {/* 4 Summary KPI Cards */}
      <div className="grid grid-cols-2 gap-2.5 sm:gap-4 lg:grid-cols-4">
        {/* Total Debt I Owe */}
        <Card className="flex flex-col gap-1.5 p-3 sm:p-4 min-w-0 border-l-4 border-l-danger">
          <div className="flex items-center justify-between gap-1 text-muted text-[11px] sm:text-xs font-medium">
            <span className="truncate">Total Debt I Owe</span>
            <Receipt className="size-4 shrink-0 text-danger" />
          </div>
          <div className="font-mono text-base sm:text-xl lg:text-2xl font-bold text-danger truncate">
            {formatMoney(
              metrics.totalDebt.toFixed(primaryDecimals),
              primaryCode,
              primaryDecimals,
            )}
          </div>
          <span className="text-[11px] text-muted truncate">
            {owedToMe.gt(0)
              ? `Excludes +${formatMoney(owedToMe.toFixed(primaryDecimals), primaryCode, primaryDecimals)} owed to you`
              : "All outstanding personal liabilities"}
          </span>
        </Card>

        {/* Credit Card Balances */}
        <Card className="flex flex-col gap-1.5 p-3 sm:p-4 min-w-0 border-l-4 border-l-amber-500">
          <div className="flex items-center justify-between gap-1 text-muted text-[11px] sm:text-xs font-medium">
            <span className="truncate">Credit Card Debt</span>
            <CreditCard className="size-4 shrink-0 text-amber-500" />
          </div>
          <div className="font-mono text-base sm:text-xl lg:text-2xl font-bold text-fg truncate">
            {formatMoney(
              metrics.creditCardDebt.toFixed(primaryDecimals),
              primaryCode,
              primaryDecimals,
            )}
          </div>
          <span className="text-[11px] text-muted truncate">Revolving credit balances</span>
        </Card>

        {/* Total Credit Limit */}
        <Card className="flex flex-col gap-1.5 p-3 sm:p-4 min-w-0 border-l-4 border-l-primary">
          <div className="flex items-center justify-between gap-1 text-muted text-[11px] sm:text-xs font-medium">
            <span className="truncate">Total Credit Limit</span>
            <ShieldCheck className="size-4 shrink-0 text-primary" />
          </div>
          <div className="font-mono text-base sm:text-xl lg:text-2xl font-bold text-primary truncate">
            {formatMoney(
              metrics.totalCreditLimit.toFixed(primaryDecimals),
              primaryCode,
              primaryDecimals,
            )}
          </div>
          <span className="text-[11px] text-muted truncate">Combined revolving credit lines</span>
        </Card>

        {/* Owed to Me OR Available Credit */}
        {owedToMe.gt(0) ? (
          <Card className="flex flex-col gap-1.5 p-3 sm:p-4 min-w-0 border-l-4 border-l-success">
            <div className="flex items-center justify-between gap-1 text-muted text-[11px] sm:text-xs font-medium">
              <span className="truncate">Owed to Me</span>
              <ShieldCheck className="size-4 shrink-0 text-success" />
            </div>
            <div className="font-mono text-base sm:text-xl lg:text-2xl font-bold text-success truncate">
              +{formatMoney(owedToMe.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
            </div>
            <span className="text-[11px] text-muted truncate">
              Loans &amp; receivables ({formatMoney(availableCredit.toFixed(primaryDecimals), primaryCode, primaryDecimals)} avail. credit)
            </span>
          </Card>
        ) : (
          <Card className="flex flex-col gap-1.5 p-3 sm:p-4 min-w-0 border-l-4 border-l-success">
            <div className="flex items-center justify-between gap-1 text-muted text-[11px] sm:text-xs font-medium">
              <span className="truncate">Available Credit</span>
              <ShieldCheck className="size-4 shrink-0 text-success" />
            </div>
            <div className="font-mono text-base sm:text-xl lg:text-2xl font-bold text-success truncate">
              {formatMoney(availableCredit.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
            </div>
            <span className="text-[11px] text-muted truncate">Unused revolving capacity</span>
          </Card>
        )}
      </div>

      {/* Revolving Credit Utilization Gauge */}
      <Card className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
          <div>
            <CardTitle>Revolving Credit Utilization Gauge</CardTitle>
            <p className="text-xs text-muted">
              Credit card balances relative to revolving credit limits. Standard guidance: stay below 30%.
            </p>
          </div>

          <Badge
            tone={
              metrics.riskLevel === "healthy"
                ? "success"
                : metrics.riskLevel === "moderate"
                  ? "warning"
                  : "danger"
            }
            className="text-xs font-semibold px-2.5 py-1"
          >
            {metrics.riskLevel === "healthy" && <ShieldCheck className="size-3.5" />}
            {metrics.riskLevel === "moderate" && <AlertCircle className="size-3.5" />}
            {metrics.riskLevel === "high" && <ShieldAlert className="size-3.5" />}
            <span>
              {metrics.riskLevel === "healthy"
                ? "Healthy (< 30%)"
                : metrics.riskLevel === "moderate"
                  ? "Moderate (30% – 50%)"
                  : "High Risk (> 50%)"}
            </span>
          </Badge>
        </div>

        {/* Visual Gauge Bar with Risk Tiers */}
        <div className="flex flex-col gap-2 py-2">
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
            <span className="text-2xl font-mono font-bold text-fg">
              {metrics.utilizationPercent}%
            </span>
            <span className="text-xs font-medium text-muted">
              {formatMoney(metrics.creditCardDebt.toString(), primaryCode)} /{" "}
              {formatMoney(metrics.totalCreditLimit.toString(), primaryCode)}
            </span>
          </div>

          <div className="relative h-4 w-full overflow-hidden rounded-full bg-surface-2 border border-border">
            <div
              className="absolute top-0 bottom-0 z-10 w-0.5 bg-border border-r border-fg/20"
              style={{ left: "30%" }}
              title="Healthy threshold: 30%"
            />
            <div
              className="absolute top-0 bottom-0 z-10 w-0.5 bg-border border-r border-fg/20"
              style={{ left: "50%" }}
              title="Moderate threshold: 50%"
            />
            <div
              className="h-full rounded-full transition-all duration-700 ease-out"
              style={{
                width: `${utilPct}%`,
                backgroundColor:
                  metrics.riskLevel === "healthy"
                    ? "var(--success)"
                    : metrics.riskLevel === "moderate"
                      ? "var(--warning)"
                      : "var(--danger)",
              }}
            />
          </div>

          <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-muted pt-1">
            <span className="text-success">
              0%<span className="hidden sm:inline"> (Ideal)</span>
            </span>
            <span className="text-success text-center">
              30%<span className="hidden sm:inline"> (Healthy limit)</span>
            </span>
            <span className="text-warning text-center">
              50%<span className="hidden sm:inline"> (Moderate limit)</span>
            </span>
            <span className="text-danger text-right">
              100%<span className="hidden sm:inline"> (Max)</span>
            </span>
          </div>
        </div>
      </Card>

      {/* Debt Payoff Simulator: Avalanche vs Snowball */}
      {payoffSim && activeResult && owedDebts.length > 0 && (
        <Card className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
            <div className="min-w-0">
              <CardTitle>Debt Payoff Simulator (Avalanche vs. Snowball)</CardTitle>
              <p className="text-xs text-muted">
                Compare highest-interest-first (Avalanche) vs. smallest-balance-first (Snowball) with payment rollover.
              </p>
            </div>

            <div className="inline-flex rounded-xl border border-border bg-surface-2 p-0.5 text-xs">
              <button
                type="button"
                data-compact-control="true"
                onClick={() => setStrategy("avalanche")}
                className={cn(
                  "inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition cursor-pointer",
                  strategy === "avalanche"
                    ? "bg-surface text-fg shadow-2xs"
                    : "text-muted hover:text-fg",
                )}
              >
                <Flame className="size-3 text-primary" aria-hidden />
                <span>Avalanche</span>
              </button>
              <button
                type="button"
                data-compact-control="true"
                onClick={() => setStrategy("snowball")}
                className={cn(
                  "inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition cursor-pointer",
                  strategy === "snowball"
                    ? "bg-surface text-fg shadow-2xs"
                    : "text-muted hover:text-fg",
                )}
              >
                <Sparkles className="size-3 text-amber-500" aria-hidden />
                <span>Snowball</span>
              </button>
            </div>
          </div>

          {/* Extra Monthly Payment Control */}
          <div className="flex flex-col gap-2 rounded-xl border border-border/70 bg-surface-2/40 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-fg">
                Extra monthly payment above minimums (
                <span className="font-mono text-muted">
                  min total {formatMoney(payoffSim.totalMinimumPayment.toFixed(primaryDecimals), primaryCode, primaryDecimals)}/mo
                </span>
                )
              </span>
              <div className="flex items-center gap-1.5">
                <span className="text-muted">+</span>
                <input
                  type="number"
                  inputMode="decimal"
                  enterKeyHint="done"
                  min="0"
                  step="10"
                  value={extraMonthly}
                  onChange={(e) => setExtraMonthly(Math.max(0, Number(e.target.value) || 0))}
                  aria-label="Extra monthly debt payment"
                  className="w-24 rounded-lg border border-border bg-surface px-2 py-1 font-mono text-base sm:text-xs font-semibold text-fg focus:border-primary focus:outline-none"
                />
                <span className="text-muted">{primaryCode}/mo</span>
              </div>
            </div>
            <input
              type="range"
              min="0"
              max={sliderMax}
              step={Math.max(10, Math.round(sliderMax / 40))}
              value={Math.min(extraMonthly, sliderMax)}
              onChange={(e) => setExtraMonthly(Number(e.target.value) || 0)}
              aria-label="Extra monthly payment slider"
              className="w-full accent-primary cursor-pointer"
            />
          </div>

          {activeResult.unpayable && (
            <div className="flex items-center gap-2 rounded-xl border border-danger/35 bg-danger-soft/40 px-3 py-2 text-xs text-danger">
              <AlertCircle className="size-4 shrink-0" aria-hidden />
              <span>
                Current monthly minimums do not cover accrued interest on at least one debt — increase the extra payment or adjust minimum assumptions below.
              </span>
            </div>
          )}

          {/* Payoff Comparison KPIs */}
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <div className="min-w-0 rounded-xl border border-border bg-surface-2/40 p-3">
              <div className="flex items-center justify-between gap-1 text-[11px] text-muted">
                <span className="truncate">Debt-Free Date</span>
                <CalendarCheck className="size-3.5 shrink-0 text-primary" aria-hidden />
              </div>
              <div className="mt-1 truncate font-mono text-sm sm:text-base font-bold text-fg">
                {activeResult.payoffDateIso ?? "30+ yrs"}
              </div>
              <span className="block truncate text-[11px] text-muted">
                {activeResult.monthsToPayoff} mo ({strategy})
              </span>
            </div>

            <div className="min-w-0 rounded-xl border border-border bg-surface-2/40 p-3">
              <div className="truncate text-[11px] text-muted">Total Interest</div>
              <div className="mt-1 truncate font-mono text-sm sm:text-base font-bold text-danger">
                {formatMoney(
                  activeResult.totalInterestPaid.toFixed(primaryDecimals),
                  primaryCode,
                  primaryDecimals,
                )}
              </div>
              <span className="block truncate text-[11px] text-muted">
                Total paid:{" "}
                {formatMoney(activeResult.totalPaid.toFixed(0), primaryCode, 0)}
              </span>
            </div>

            <div className="min-w-0 rounded-xl border border-border bg-surface-2/40 p-3">
              <div className="truncate text-[11px] text-muted">Saved vs Minimums</div>
              <div className="mt-1 truncate font-mono text-sm sm:text-base font-bold text-success">
                {formatMoney(
                  Decimal.max(
                    0,
                    payoffSim.baseline.totalInterestPaid.minus(activeResult.totalInterestPaid),
                  ).toFixed(primaryDecimals),
                  primaryCode,
                  primaryDecimals,
                )}
              </div>
              <span className="block truncate text-[11px] text-muted">
                {Math.max(0, payoffSim.baseline.monthsToPayoff - activeResult.monthsToPayoff)} mo faster
              </span>
            </div>

            <div className="min-w-0 rounded-xl border border-border bg-surface-2/40 p-3">
              <div className="truncate text-[11px] text-muted">Avalanche vs Snowball</div>
              <div className="mt-1 truncate font-mono text-sm sm:text-base font-bold text-primary">
                {payoffSim.interestSavedVsSnowball.gt(0)
                  ? `Saves ${formatMoney(payoffSim.interestSavedVsSnowball.toFixed(primaryDecimals), primaryCode, primaryDecimals)}`
                  : "Identical interest"}
              </div>
              <span className="block truncate text-[11px] text-muted">
                {payoffSim.avalanche.monthsToPayoff === payoffSim.snowball.monthsToPayoff
                  ? "Same payoff month"
                  : `Avalanche ${payoffSim.avalanche.monthsToPayoff}m vs ${payoffSim.snowball.monthsToPayoff}m`}
              </span>
            </div>
          </div>

          {/* Payoff Trajectory Chart */}
          {payoffSim.monthlySeries.length > 1 && (
            <div data-no-swipe="true" className="h-60 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={payoffSim.monthlySeries}
                  margin={{ top: 8, right: 12, left: 0, bottom: 0 }}
                >
                  <defs>
                    <linearGradient id="avalancheGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="var(--primary)" stopOpacity={0.35} />
                      <stop offset="95%" stopColor="var(--primary)" stopOpacity={0.0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                  <XAxis
                    dataKey="dateLabel"
                    minTickGap={24}
                    tick={{ fontSize: 11, fill: "var(--muted)" }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    width={48}
                    tick={{ fontSize: 11, fill: "var(--muted)" }}
                    axisLine={false}
                    tickLine={false}
                    tickFormatter={(v) => {
                      const n = Number(v);
                      if (!Number.isFinite(n)) return "";
                      if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
                      if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
                      return String(Math.round(n));
                    }}
                  />
                  <Tooltip
                    cursor={{ stroke: "var(--primary)", strokeWidth: 1.5, strokeDasharray: "3 3" }}
                    content={
                      <PayoffTooltip
                        primaryCode={primaryCode}
                        primaryDecimals={primaryDecimals}
                      />
                    }
                  />
                  <Legend iconType="plainline" wrapperStyle={{ fontSize: 12, paddingBottom: 4 }} />
                  {extraMonthly > 0 && (
                    <Area
                      type="monotone"
                      dataKey="baseline"
                      name="Minimums only"
                      stroke="var(--muted)"
                      strokeWidth={1.5}
                      strokeDasharray="4 4"
                      fill="none"
                      isAnimationActive={false}
                    />
                  )}
                  <Area
                    type="monotone"
                    dataKey="snowball"
                    name="Snowball"
                    stroke="var(--warning)"
                    strokeWidth={strategy === "snowball" ? 2.5 : 1.75}
                    fill="none"
                    isAnimationActive={false}
                  />
                  <Area
                    type="monotone"
                    dataKey="avalanche"
                    name="Avalanche"
                    stroke="var(--primary)"
                    strokeWidth={strategy === "avalanche" ? 2.5 : 1.75}
                    fill="url(#avalancheGrad)"
                    isAnimationActive={false}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}

          {/* Payoff Order Chips */}
          {activeResult.payoffOrder.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="font-semibold text-muted mr-1">Payoff order:</span>
              {activeResult.payoffOrder.map((p, idx) => (
                <Badge key={p.id} tone="neutral" className="max-w-full font-mono text-[11px]">
                  <span className="truncate">
                    #{idx + 1} {p.name} · {p.payoffDateIso.slice(0, 7)}
                  </span>
                </Badge>
              ))}
            </div>
          )}

          {/* Local APR & Minimum Payment Assumptions Accordion */}
          <div className="border-t border-border/60 pt-2">
            <button
              type="button"
              data-compact-control="true"
              onClick={() => setShowAssumptions((v) => !v)}
              className="inline-flex items-center gap-1.5 text-left text-xs font-semibold text-primary hover:underline cursor-pointer"
            >
              <SlidersHorizontal className="size-3.5 shrink-0" aria-hidden />
              <span>Customize APR &amp; minimum payment assumptions (local only)</span>
              {showAssumptions ? (
                <ChevronUp className="size-3.5 shrink-0" aria-hidden />
              ) : (
                <ChevronDown className="size-3.5 shrink-0" aria-hidden />
              )}
            </button>

            {showAssumptions && (
              <div className="mt-3 flex flex-col gap-2">
                {owedDebts.map((d) => {
                  const ov = localOverrides[d.id] ?? {};
                  return (
                    <div
                      key={d.id}
                      className="grid grid-cols-2 items-center gap-2 rounded-xl border border-border/60 bg-surface-2/40 px-3 py-2 text-xs sm:grid-cols-12"
                    >
                      <span className="col-span-2 truncate font-semibold text-fg sm:col-span-5">{d.name}</span>
                      <label className="col-span-1 flex min-w-0 items-center gap-1.5 text-[11px] text-muted sm:col-span-3">
                        <span className="shrink-0">APR%</span>
                        <input
                          type="number"
                          inputMode="decimal"
                          enterKeyHint="done"
                          min="0"
                          max="100"
                          step="0.1"
                          value={ov.apr ?? d.defaultApr.toFixed(2)}
                          onChange={(e) =>
                            setLocalOverrides((prev) => ({
                              ...prev,
                              [d.id]: { ...prev[d.id], apr: e.target.value },
                            }))
                          }
                          className="min-w-0 w-full rounded-md border border-border bg-surface px-1.5 py-1 font-mono text-base sm:text-xs text-fg"
                        />
                      </label>
                      <label className="col-span-1 flex min-w-0 items-center gap-1.5 text-[11px] text-muted sm:col-span-4">
                        <span className="shrink-0">Min</span>
                        <input
                          type="number"
                          inputMode="decimal"
                          enterKeyHint="done"
                          min="1"
                          step="any"
                          value={ov.min ?? d.defaultMin.toFixed(primaryDecimals)}
                          onChange={(e) =>
                            setLocalOverrides((prev) => ({
                              ...prev,
                              [d.id]: { ...prev[d.id], min: e.target.value },
                            }))
                          }
                          className="min-w-0 w-full rounded-md border border-border bg-surface px-1.5 py-1 font-mono text-base sm:text-xs text-fg"
                        />
                      </label>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </Card>
      )}

      {/* Liabilities & Credit Cards List */}
      <Card className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
          <div className="min-w-0">
            <CardTitle>Liabilities &amp; Debt Accounts</CardTitle>
            <p className="text-xs text-muted">
              Breakdown of {liabilityAccounts.length} credit card and liability account
              {liabilityAccounts.length === 1 ? "" : "s"}.
            </p>
          </div>
          <Link
            href="/accounts?tab=liabilities"
            className="interactive-tap shrink-0 whitespace-nowrap text-xs font-semibold text-primary hover:underline flex items-center gap-1 active:scale-95 transition-transform"
          >
            <span>Manage accounts</span>
            <ExternalLink className="size-3" />
          </Link>
        </div>

        {rawList.length === 0 ? (
          <div className="py-8 text-center text-sm text-muted">
            No debt or liability accounts recorded.
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-border">
            {rawList.map((item) => (
              <div
                key={item.id}
                className="flex items-start justify-between gap-2 py-3 px-2 rounded-xl transition-colors hover:bg-surface-2 sm:items-center"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center sm:gap-3">
                  <ResourceIconBadge
                    entityType="account"
                    entityId={item.id}
                    defaultIcon={item.isCc ? "CreditCard" : "Receipt"}
                    defaultColor={item.isCc ? "#f97316" : "#eab308"}
                    size="sm"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                      <span className="truncate text-sm font-semibold text-fg">
                        {item.name}
                      </span>
                      <Badge
                        tone={item.isCc ? "primary" : item.isCredit ? "success" : "neutral"}
                        className="shrink-0 text-[10px]"
                      >
                        {item.isCc ? "Credit Card" : item.isCredit ? "Owed to me" : item.liability_type || "Loan"}
                      </Badge>
                      {item.defaultApr.gt(0) && !item.isCredit && (
                        <Badge tone="warning" className="shrink-0 font-mono text-[10px]">
                          {item.defaultApr.toFixed(1)}% APR
                        </Badge>
                      )}
                    </div>
                    {item.isCc && Number(item.credit_limit) > 0 && (
                      <span className="mt-0.5 block truncate text-[11px] text-muted">
                        Credit limit: {formatMoney(item.credit_limit, item.currencyCode)}
                      </span>
                    )}
                  </div>
                </div>

                <div className="text-right shrink-0">
                  <div
                    className={cn(
                      "font-mono text-sm font-bold",
                      item.isCredit ? "text-success" : "text-danger",
                    )}
                  >
                    {item.isCredit ? "+" : "-"}
                    {formatMoney(
                      item.nativeBal.toFixed(item.decimals),
                      item.currencyCode,
                      item.decimals,
                      item.currencySymbol,
                    )}
                  </div>
                  {item.currencyCode !== primaryCode && (
                    <div className="font-mono text-[11px] text-muted">
                      ≈ {item.isCredit ? "+" : "-"}
                      {formatMoney(
                        toPrimary(item.nativeBal, item.currencyCode).toFixed(primaryDecimals),
                        primaryCode,
                        primaryDecimals,
                      )}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
