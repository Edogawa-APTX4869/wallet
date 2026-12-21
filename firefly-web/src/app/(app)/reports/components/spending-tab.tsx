"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import Decimal from "decimal.js";
import {
  AlertTriangle,
  Building2,
  CalendarDays,
  ChevronRight,
  Flame,
  Repeat,
  ShieldCheck,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Resource, Account } from "@/lib/firefly/types";
import {
  isLoanPrincipalOrForgivenessSplit,
  rollupCategoriesHierarchy,
  splitFixedVsDiscretionarySpend,
} from "@/lib/budget-analytics";
import {
  computeWeekdaySpendPattern,
  detectSpendingAnomalies,
} from "@/lib/insights";
import { isLiabilityAccount } from "@/lib/liability-actions";
import { cn, formatMoney } from "@/lib/utils";
import { Badge, Card, CardTitle, Skeleton } from "@/components/ui";
import { COLOR_PALETTE, ResourceIconBadge } from "@/components/resource-icon";

export interface SpendingTabProps {
  startDate: string;
  endDate: string;
  priorPeriod?: { startDate: string; endDate: string };
  accounts: Resource<Account>[];
  allAccounts?: Resource<Account>[];
  primaryCode: string;
  primaryDecimals: number;
  toPrimary: (amount: string | number | Decimal, code?: string | null) => Decimal;
  selectedAccountIds: string[];
}

interface CategorySlice {
  name: string;
  filterName: string;
  value: number;
  amount: Decimal;
  priorAmount: Decimal;
  deltaPct: number | null;
  percentage: number;
  dailyAvg: Decimal;
  color: string;
}

interface PayeeRow {
  name: string;
  total: Decimal;
  count: number;
  avgPerTx: Decimal;
}

function shiftIso(iso: string, deltaDays: number): string {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

function DonutTooltip({
  active,
  payload,
  primaryCode,
}: {
  active?: boolean;
  payload?: Array<{ payload: CategorySlice }>;
  primaryCode: string;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const slice = payload[0].payload;
  return (
    <div className="rounded-xl border border-border bg-surface px-3 py-2 shadow-lg text-xs">
      <div className="flex items-center gap-2 mb-1">
        <span className="size-2.5 rounded-full inline-block" style={{ backgroundColor: slice.color }} />
        <span className="font-semibold text-fg">{slice.name}</span>
      </div>
      <div className="font-mono text-sm font-bold text-fg">
        {formatMoney(slice.amount.toString(), primaryCode)}
      </div>
      <div className="text-[11px] text-muted">
        {slice.percentage}% of total spend · {formatMoney(slice.dailyAvg.toString(), primaryCode)}/day
        {slice.deltaPct !== null && (
          <> · {slice.deltaPct >= 0 ? "+" : ""}{slice.deltaPct}% vs prior</>
        )}
      </div>
    </div>
  );
}

function RhythmTooltip({
  active,
  payload,
  label,
  primaryCode,
  primaryDecimals,
  mode,
}: {
  active?: boolean;
  payload?: Array<{ value?: number; payload?: { count?: number; sharePct?: number } }>;
  label?: string;
  primaryCode: string;
  primaryDecimals: number;
  mode: "weekday" | "dom";
}) {
  if (!active || !payload || payload.length === 0) return null;
  const val = payload[0]?.value ?? 0;
  const count = payload[0]?.payload?.count ?? 0;
  const share = payload[0]?.payload?.sharePct;
  return (
    <div className="rounded-xl border border-border bg-surface px-3 py-2 shadow-lg text-xs">
      <div className="font-semibold text-fg mb-0.5">
        {mode === "dom" ? `Day ${label} of month` : label}
      </div>
      <div className="font-mono font-bold text-fg">
        {formatMoney(val, primaryCode, primaryDecimals)}
      </div>
      <div className="text-[11px] text-muted">
        {count} txn{count === 1 ? "" : "s"}
        {share !== undefined ? ` · ${share}% of spend` : ""}
      </div>
    </div>
  );
}

function categoryTxHref(filterName: string, startDate: string, endDate: string): string {
  const catParam = filterName === "Uncategorized" ? "__none__" : filterName;
  return `/transactions?type=withdrawal&category=${encodeURIComponent(catParam)}&dateAfter=${encodeURIComponent(startDate)}&dateBefore=${encodeURIComponent(endDate)}`;
}

export function SpendingTab({
  startDate,
  endDate,
  priorPeriod,
  allAccounts = [],
  primaryCode,
  primaryDecimals,
  toPrimary,
  selectedAccountIds,
}: SpendingTabProps) {
  const router = useRouter();
  const [hierarchyMode, setHierarchyMode] = useState<"parent" | "sub">("sub");
  const [rhythmMode, setRhythmMode] = useState<"weekday" | "dom">("weekday");

  const liabilityAccountIds = useMemo(
    () => new Set(allAccounts.filter(isLiabilityAccount).map((a) => String(a.id))),
    [allAccounts],
  );

  // Trailing 90-day baseline window immediately preceding active startDate
  const baselineRange = useMemo(
    () => ({
      start: shiftIso(startDate, -90),
      end: shiftIso(startDate, -1),
      days: 90,
    }),
    [startDate],
  );

  // Query insight expense by category
  const insightQ = useQuery({
    queryKey: ["reports", "insight-categories", startDate, endDate, selectedAccountIds.join(",")],
    queryFn: () => api.insightExpenseCategory(startDate, endDate, selectedAccountIds),
    staleTime: 60_000,
  });

  // Query uncategorized expenses
  const uncategorizedQ = useQuery({
    queryKey: ["reports", "insight-no-category", startDate, endDate, selectedAccountIds.join(",")],
    queryFn: () => api.insightExpenseNoCategory(startDate, endDate, selectedAccountIds),
    staleTime: 60_000,
  });

  // Query prior period category insights for +/-% comparison
  const priorInsightQ = useQuery({
    queryKey: [
      "reports",
      "insight-categories-prior",
      priorPeriod?.startDate,
      priorPeriod?.endDate,
      selectedAccountIds.join(","),
    ],
    enabled: Boolean(priorPeriod?.startDate && priorPeriod?.endDate),
    queryFn: () =>
      api.insightExpenseCategory(priorPeriod!.startDate, priorPeriod!.endDate, selectedAccountIds),
    staleTime: 60_000,
  });

  const priorUncategorizedQ = useQuery({
    queryKey: [
      "reports",
      "insight-no-category-prior",
      priorPeriod?.startDate,
      priorPeriod?.endDate,
      selectedAccountIds.join(","),
    ],
    enabled: Boolean(priorPeriod?.startDate && priorPeriod?.endDate),
    queryFn: () =>
      api.insightExpenseNoCategory(priorPeriod!.startDate, priorPeriod!.endDate, selectedAccountIds),
    staleTime: 60_000,
  });

  // Query all withdrawal transactions in period for top payees, fixed/discretionary split, rhythm & anomalies
  const transactionsQ = useQuery({
    queryKey: ["reports", "spending-transactions", startDate, endDate],
    queryFn: () => api.transactionsInRange(startDate, endDate, "withdrawal"),
    staleTime: 60_000,
  });

  // Query trailing 90-day baseline withdrawals for anomaly & price-creep detection
  const baselineTxQ = useQuery({
    queryKey: ["reports", "spending-baseline-90d", baselineRange.start, baselineRange.end],
    queryFn: () => api.transactionsInRange(baselineRange.start, baselineRange.end, "withdrawal"),
    staleTime: 5 * 60_000,
  });

  // Query bills & recurrences to classify Committed vs Flexible spending
  const billsQ = useQuery({
    queryKey: ["reports", "spending-bills", startDate, endDate],
    queryFn: () => api.bills(startDate, endDate),
    staleTime: 60_000,
  });
  const recurrencesQ = useQuery({
    queryKey: ["reports", "spending-recurrences"],
    queryFn: api.recurrences,
    staleTime: 60_000,
  });

  const periodDays = useMemo(() => {
    const s = new Date(startDate).getTime();
    const e = new Date(endDate).getTime();
    const diff = Math.round((e - s) / (1000 * 60 * 60 * 24)) + 1;
    return Math.max(1, diff);
  }, [startDate, endDate]);

  // Automated Spending Anomaly Detection (Category Spikes, Merchant Price Creep, Outliers)
  const anomalies = useMemo(
    () =>
      detectSpendingAnomalies({
        currentGroups: transactionsQ.data ?? [],
        baselineGroups: baselineTxQ.data ?? [],
        currentDays: periodDays,
        baselineDays: baselineRange.days,
        startDate,
        endDate,
        toPrimary,
        selectedAccountIds,
        liabilityAccountIds,
      }),
    [
      transactionsQ.data,
      baselineTxQ.data,
      periodDays,
      baselineRange.days,
      startDate,
      endDate,
      toPrimary,
      selectedAccountIds,
      liabilityAccountIds,
    ],
  );

  // Weekday vs Weekend & Day-of-Month Spending Rhythm
  const spendRhythm = useMemo(
    () =>
      computeWeekdaySpendPattern({
        groups: transactionsQ.data ?? [],
        toPrimary,
        selectedAccountIds,
        liabilityAccountIds,
      }),
    [transactionsQ.data, toPrimary, selectedAccountIds, liabilityAccountIds],
  );

  const weekdayChartData = useMemo(
    () =>
      spendRhythm.byWeekday.map((w) => ({
        label: w.label,
        amount: w.total.toDecimalPlaces(2).toNumber(),
        count: w.count,
        sharePct: w.sharePct,
        isWeekend: w.isWeekend,
        isPeak: w.isPeak,
      })),
    [spendRhythm.byWeekday],
  );

  const domChartData = useMemo(
    () =>
      spendRhythm.byDayOfMonth.map((d) => ({
        label: String(d.day),
        amount: d.total.toDecimalPlaces(2).toNumber(),
        count: d.count,
        isPeak: d.isPeak,
      })),
    [spendRhythm.byDayOfMonth],
  );

  // Aggregate & roll up category spending (with prior period delta & hierarchy mode)
  const spendingData = useMemo(() => {
    const rawCurrent: Array<{ name: string; amount: Decimal }> = [];
    const insightEntries = insightQ.data ?? [];
    const uncatEntries = uncategorizedQ.data ?? [];

    if (insightEntries.length > 0 || uncatEntries.length > 0) {
      for (const entry of insightEntries) {
        const catName = entry.name?.trim() || "Uncategorized";
        const amt = toPrimary(
          new Decimal(entry.difference_float || entry.difference || 0).abs(),
          entry.currency_code,
        );
        rawCurrent.push({ name: catName, amount: amt });
      }
      for (const entry of uncatEntries) {
        const amt = toPrimary(
          new Decimal(entry.difference_float || entry.difference || 0).abs(),
          entry.currency_code,
        );
        rawCurrent.push({ name: "Uncategorized", amount: amt });
      }
    } else {
      const selectedSet = selectedAccountIds.length > 0 ? new Set(selectedAccountIds) : null;
      for (const group of transactionsQ.data ?? []) {
        for (const split of group.attributes.transactions) {
          if (split.type !== "withdrawal") continue;
          if (isLoanPrincipalOrForgivenessSplit(split, liabilityAccountIds)) continue;
          if (selectedSet) {
            const srcOk = split.source_id && selectedSet.has(String(split.source_id));
            const destOk = split.destination_id && selectedSet.has(String(split.destination_id));
            if (!srcOk && !destOk) continue;
          }
          const catName = split.category_name?.trim() || "Uncategorized";
          const amt = toPrimary(new Decimal(split.amount || 0).abs(), split.currency_code);
          rawCurrent.push({ name: catName, amount: amt });
        }
      }
    }

    const rawPrior: Array<{ name: string; amount: Decimal }> = [];
    for (const entry of priorInsightQ.data ?? []) {
      const catName = entry.name?.trim() || "Uncategorized";
      const amt = toPrimary(
        new Decimal(entry.difference_float || entry.difference || 0).abs(),
        entry.currency_code,
      );
      rawPrior.push({ name: catName, amount: amt });
    }
    for (const entry of priorUncategorizedQ.data ?? []) {
      const amt = toPrimary(
        new Decimal(entry.difference_float || entry.difference || 0).abs(),
        entry.currency_code,
      );
      rawPrior.push({ name: "Uncategorized", amount: amt });
    }

    const rolled = rollupCategoriesHierarchy({
      current: rawCurrent,
      prior: rawPrior,
      mode: hierarchyMode,
      periodDays,
    });

    const categories: CategorySlice[] = rolled.categories.map((c, colorIdx) => ({
      name: c.name,
      filterName: c.filterName,
      value: c.amount.toNumber(),
      amount: c.amount,
      priorAmount: c.priorAmount,
      deltaPct: c.deltaPct,
      percentage: c.percentage,
      dailyAvg: c.dailyAvg,
      color: COLOR_PALETTE[colorIdx % COLOR_PALETTE.length],
    }));

    return {
      categories,
      totalSpend: rolled.totalSpend,
      priorTotalSpend: rolled.priorTotalSpend,
      dailyAverage: rolled.dailyAverage,
    };
  }, [
    insightQ.data,
    uncategorizedQ.data,
    priorInsightQ.data,
    priorUncategorizedQ.data,
    transactionsQ.data,
    selectedAccountIds,
    liabilityAccountIds,
    hierarchyMode,
    periodDays,
    toPrimary,
  ]);

  // Fixed (Committed Bills & Recurring) vs Flexible (Discretionary) split
  const fixedVsDiscretionary = useMemo(
    () =>
      splitFixedVsDiscretionarySpend({
        groups: transactionsQ.data ?? [],
        bills: billsQ.data,
        recurrences: recurrencesQ.data,
        toPrimary,
        selectedAccountIds,
        liabilityAccountIds,
      }),
    [transactionsQ.data, billsQ.data, recurrencesQ.data, toPrimary, selectedAccountIds, liabilityAccountIds],
  );

  // Aggregate Top Payees / Merchants (excluding loan principal/forgiveness)
  const topPayees: PayeeRow[] = useMemo(() => {
    const txs = transactionsQ.data ?? [];
    const selectedSet = selectedAccountIds.length > 0 ? new Set(selectedAccountIds) : null;
    const payeeMap = new Map<string, { total: Decimal; count: number }>();

    for (const group of txs) {
      for (const split of group.attributes.transactions) {
        if (split.type !== "withdrawal") continue;
        if (isLoanPrincipalOrForgivenessSplit(split, liabilityAccountIds)) continue;
        if (selectedSet) {
          const srcOk = split.source_id && selectedSet.has(String(split.source_id));
          const destOk = split.destination_id && selectedSet.has(String(split.destination_id));
          if (!srcOk && !destOk) continue;
        }
        const name = split.destination_name?.trim() || "Unknown Payee";
        const amt = toPrimary(new Decimal(split.amount || 0).abs(), split.currency_code);
        const existing = payeeMap.get(name) || { total: new Decimal(0), count: 0 };
        payeeMap.set(name, {
          total: existing.total.plus(amt),
          count: existing.count + 1,
        });
      }
    }

    const rows: PayeeRow[] = [];
    for (const [name, data] of payeeMap.entries()) {
      const avgPerTx = data.count > 0 ? data.total.div(data.count) : new Decimal(0);
      rows.push({
        name,
        total: data.total,
        count: data.count,
        avgPerTx,
      });
    }

    rows.sort((a, b) => (b.total.gt(a.total) ? 1 : b.total.lt(a.total) ? -1 : 0));
    return rows.slice(0, 10);
  }, [transactionsQ.data, selectedAccountIds, liabilityAccountIds, toPrimary]);

  const totalDeltaPct = useMemo(() => {
    if (spendingData.priorTotalSpend.lte(0)) return null;
    return spendingData.totalSpend
      .minus(spendingData.priorTotalSpend)
      .div(spendingData.priorTotalSpend)
      .mul(100)
      .toDecimalPlaces(1)
      .toNumber();
  }, [spendingData.totalSpend, spendingData.priorTotalSpend]);

  const isLoading = insightQ.isLoading && transactionsQ.isLoading;

  return (
    <div className="flex flex-col gap-5">
      {/* Smart Insights & Anomaly Detection Card */}
      {anomalies.length > 0 ? (
        <Card className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
            <div>
              <CardTitle>Spending Anomalies &amp; Price-Creep Alerts</CardTitle>
              <p className="text-xs text-muted">
                Automatically compared against your trailing 90-day baseline ({baselineRange.start} – {baselineRange.end}).
              </p>
            </div>
            <Badge tone="warning" className="text-xs">
              <AlertTriangle className="size-3.5" aria-hidden />
              <span>
                {anomalies.length} alert{anomalies.length === 1 ? "" : "s"}
              </span>
            </Badge>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            {anomalies.map((item) => {
              const kindLabel =
                item.kind === "price_creep"
                  ? "Price Creep"
                  : item.kind === "category_spike"
                    ? "Category Spike"
                    : "Outlier";
              return (
                <Link
                  key={item.id}
                  href={item.href}
                  className={cn(
                    "group flex items-start justify-between gap-3 rounded-xl border p-3 transition hover:shadow-xs",
                    item.severity === "high"
                      ? "border-danger/35 bg-danger-soft/25 hover:border-danger/60"
                      : "border-warning/35 bg-warning-soft/25 hover:border-warning/60",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5 mb-1">
                      <Badge
                        tone={item.severity === "high" ? "danger" : "warning"}
                        className="text-[10px]"
                      >
                        {item.kind === "category_spike" ? (
                          <Flame className="size-2.5" aria-hidden />
                        ) : (
                          <TrendingUp className="size-2.5" aria-hidden />
                        )}
                        <span>{kindLabel}</span>
                      </Badge>
                      <span className="min-w-0 max-w-full truncate text-xs font-semibold text-fg group-hover:text-primary transition-colors">
                        {item.title}
                      </span>
                    </div>
                    <p className="text-[11px] text-muted">{item.detail}</p>
                    <p className="mt-1 font-mono text-[11px] text-muted">
                      Now:{" "}
                      <strong className="text-fg">
                        {formatMoney(item.amount.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
                      </strong>{" "}
                      vs typical{" "}
                      {formatMoney(
                        item.baselineAmount.toFixed(primaryDecimals),
                        primaryCode,
                        primaryDecimals,
                      )}
                    </p>
                  </div>
                  <ChevronRight className="size-4 shrink-0 text-muted group-hover:text-primary mt-0.5" />
                </Link>
              );
            })}
          </div>
        </Card>
      ) : (
        !baselineTxQ.isLoading &&
        (baselineTxQ.data?.length ?? 0) > 0 &&
        spendingData.totalSpend.gt(0) && (
          <div className="flex items-center gap-2 rounded-2xl border border-success/30 bg-success-soft/20 px-3.5 py-2.5 text-xs text-fg">
            <ShieldCheck className="size-4 shrink-0 text-success" aria-hidden />
            <span>
              <strong>No spending anomalies detected</strong> — categories, recurring merchants, and ticket sizes are steady vs your 90-day baseline.
            </span>
          </div>
        )
      )}

      {/* Top Section: Category Donut Chart & Spending Summary */}
      <Card className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
          <div className="min-w-0">
            <CardTitle>Spending by Category</CardTitle>
            <p className="text-xs text-muted">
              Where your money went over {periodDays} day{periodDays === 1 ? "" : "s"} ({startDate} – {endDate}).
            </p>
          </div>
          <div className="flex w-full flex-wrap items-center justify-between gap-3 sm:w-auto sm:justify-end">
            {/* Hierarchy Toggle (Main Categories vs Sub-categories) */}
            <div className="inline-flex rounded-xl border border-border bg-surface-2 p-0.5 text-xs">
              <button
                type="button"
                data-compact-control="true"
                onClick={() => setHierarchyMode("sub")}
                className={cn(
                  "whitespace-nowrap rounded-lg px-2.5 py-1 font-medium transition cursor-pointer",
                  hierarchyMode === "sub" ? "bg-surface text-fg shadow-2xs" : "text-muted hover:text-fg",
                )}
              >
                Sub-categories
              </button>
              <button
                type="button"
                data-compact-control="true"
                onClick={() => setHierarchyMode("parent")}
                className={cn(
                  "whitespace-nowrap rounded-lg px-2.5 py-1 font-medium transition cursor-pointer",
                  hierarchyMode === "parent" ? "bg-surface text-fg shadow-2xs" : "text-muted hover:text-fg",
                )}
              >
                Main groups
              </button>
            </div>

            <div className="flex w-full items-center justify-between gap-2 sm:block sm:w-auto sm:text-right">
              <div className="flex flex-wrap items-center gap-1.5 sm:justify-end">
                <span className="text-xs text-muted">Total Spent</span>
                {totalDeltaPct !== null && (
                  <Badge
                    tone={totalDeltaPct > 5 ? "danger" : totalDeltaPct < -5 ? "success" : "neutral"}
                    className="text-[10px] font-mono"
                  >
                    {totalDeltaPct >= 0 ? "+" : ""}
                    {totalDeltaPct}% vs prior
                  </Badge>
                )}
              </div>
              <span className="font-mono text-base font-bold text-danger sm:text-lg">
                -{formatMoney(spendingData.totalSpend.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
              </span>
            </div>
          </div>
        </div>

        <div className="grid gap-6 md:grid-cols-12 items-center">
          {/* Donut Chart with Centered Total */}
          <div className="md:col-span-5 relative flex items-center justify-center">
            {isLoading ? (
              <Skeleton className="size-60 rounded-full" />
            ) : spendingData.categories.length === 0 ? (
              <div className="py-12 text-center text-sm text-muted">No expenses in this period.</div>
            ) : (
              <div data-no-swipe="true" className="relative size-60 sm:size-64">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Tooltip content={<DonutTooltip primaryCode={primaryCode} />} />
                    <Pie
                      data={spendingData.categories}
                      dataKey="value"
                      nameKey="name"
                      innerRadius={70}
                      outerRadius={105}
                      paddingAngle={2}
                      cursor="pointer"
                      onClick={(sliceData) => {
                        const filterName = (sliceData as { filterName?: string } | undefined)?.filterName;
                        if (filterName) {
                          router.push(categoryTxHref(filterName, startDate, endDate));
                        }
                      }}
                      isAnimationActive
                      animationDuration={600}
                      animationEasing="ease-out"
                    >
                      {spendingData.categories.map((entry) => (
                        <Cell key={entry.name} fill={entry.color} />
                      ))}
                    </Pie>
                  </PieChart>
                </ResponsiveContainer>

                <div className="pointer-events-none absolute inset-0 flex select-none flex-col items-center justify-center text-center">
                  <div className="flex max-w-[132px] flex-col items-center px-3">
                    <span className="text-[11px] font-medium uppercase tracking-wider text-muted">
                      Total
                    </span>
                    <span className="max-w-full truncate font-mono text-sm font-bold text-fg sm:text-base">
                      {formatMoney(spendingData.totalSpend.toFixed(0), primaryCode, 0)}
                    </span>
                    <span className="max-w-full truncate text-[10px] text-muted">
                      ~{formatMoney(spendingData.dailyAverage.toFixed(0), primaryCode, 0)}/d
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Category Legend & Mini Percentages */}
          <div className="md:col-span-7 flex flex-col gap-2">
            <h4 className="text-xs font-semibold text-muted uppercase tracking-wider mb-1">
              Top {hierarchyMode === "parent" ? "Category Groups" : "Categories"}
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {spendingData.categories.slice(0, 8).map((cat) => (
                <Link
                  key={cat.name}
                  href={categoryTxHref(cat.filterName, startDate, endDate)}
                  className="flex items-center justify-between rounded-xl border border-border/60 bg-surface-2/40 px-3 py-2 text-xs transition hover:border-primary/40 hover:bg-surface-2 active:scale-[0.98]"
                >
                  <div className="flex items-center gap-2 truncate pr-2">
                    <span className="size-2.5 rounded-full shrink-0" style={{ backgroundColor: cat.color }} />
                    <span className="font-medium text-fg truncate">{cat.name}</span>
                  </div>
                  <div className="text-right shrink-0">
                    <span className="font-mono font-semibold text-fg block">
                      {formatMoney(cat.amount.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
                    </span>
                    <span className="text-[10px] text-muted">
                      {cat.percentage}%
                      {cat.deltaPct !== null && (
                        <span
                          className={cn(
                            "ml-1 font-mono",
                            cat.deltaPct > 8 ? "text-danger" : cat.deltaPct < -8 ? "text-success" : "text-muted",
                          )}
                        >
                          ({cat.deltaPct >= 0 ? "+" : ""}{cat.deltaPct}%)
                        </span>
                      )}
                    </span>
                  </div>
                </Link>
              ))}
            </div>
          </div>
        </div>
      </Card>

      {/* Spending Rhythm (Weekday vs Weekend & Day of Month) */}
      {spendRhythm.totalSpend.gt(0) && (
        <Card className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
            <div>
              <CardTitle>Spending Rhythm &amp; Timing</CardTitle>
              <p className="text-xs text-muted">
                Spot weekend spikes or post-payday surges across the selected period.
              </p>
            </div>
            <div className="inline-flex rounded-xl border border-border bg-surface-2 p-0.5 text-xs">
              <button
                type="button"
                data-compact-control="true"
                onClick={() => setRhythmMode("weekday")}
                className={cn(
                  "rounded-lg px-2.5 py-1 font-medium transition cursor-pointer",
                  rhythmMode === "weekday" ? "bg-surface text-fg shadow-2xs" : "text-muted hover:text-fg",
                )}
              >
                Day of Week
              </button>
              <button
                type="button"
                data-compact-control="true"
                onClick={() => setRhythmMode("dom")}
                className={cn(
                  "rounded-lg px-2.5 py-1 font-medium transition cursor-pointer",
                  rhythmMode === "dom" ? "bg-surface text-fg shadow-2xs" : "text-muted hover:text-fg",
                )}
              >
                Day of Month (1–31)
              </button>
            </div>
          </div>

          {rhythmMode === "weekday" ? (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Badge tone="neutral">
                  <CalendarDays className="size-3" aria-hidden />
                  <span>
                    Weekday avg:{" "}
                    <strong className="font-mono">
                      {formatMoney(
                        spendRhythm.weekdayAvgPerDay.toFixed(primaryDecimals),
                        primaryCode,
                        primaryDecimals,
                      )}
                    </strong>
                    /day
                  </span>
                </Badge>
                <Badge tone="neutral">
                  <span>
                    Weekend avg:{" "}
                    <strong className="font-mono">
                      {formatMoney(
                        spendRhythm.weekendAvgPerDay.toFixed(primaryDecimals),
                        primaryCode,
                        primaryDecimals,
                      )}
                    </strong>
                    /day
                  </span>
                </Badge>
                {spendRhythm.weekendPremiumPct !== null && (
                  <Badge
                    tone={
                      spendRhythm.weekendPremiumPct >= 20
                        ? "warning"
                        : spendRhythm.weekendPremiumPct <= -15
                          ? "success"
                          : "primary"
                    }
                    className="font-mono"
                  >
                    Weekends {spendRhythm.weekendPremiumPct >= 0 ? "+" : ""}
                    {spendRhythm.weekendPremiumPct}% vs weekdays
                  </Badge>
                )}
                {spendRhythm.peakWeekday && (
                  <Badge tone="danger">
                    Peak day: {spendRhythm.peakWeekday.label} ({spendRhythm.peakWeekday.sharePct}%)
                  </Badge>
                )}
              </div>

              <div data-no-swipe="true" className="h-52 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={weekdayChartData} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                    <XAxis
                      dataKey="label"
                      tick={{ fontSize: 11, fill: "var(--muted)" }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      width={44}
                      tick={{ fontSize: 11, fill: "var(--muted)" }}
                      axisLine={false}
                      tickLine={false}
                      tickFormatter={(v) => {
                        const n = Number(v);
                        if (!Number.isFinite(n)) return "";
                        if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
                        return String(Math.round(n));
                      }}
                    />
                    <Tooltip
                      cursor={{ fill: "var(--surface-2)", opacity: 0.7 }}
                      content={
                        <RhythmTooltip
                          primaryCode={primaryCode}
                          primaryDecimals={primaryDecimals}
                          mode="weekday"
                        />
                      }
                    />
                    <Bar dataKey="amount" fill="var(--primary)" radius={[6, 6, 0, 0]} isAnimationActive animationDuration={600} animationEasing="ease-out">
                      {weekdayChartData.map((entry) => (
                        <Cell
                          key={entry.label}
                          fill={
                            entry.isPeak
                              ? "var(--danger)"
                              : entry.isWeekend
                                ? "var(--warning)"
                                : "var(--primary)"
                          }
                        />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Badge tone="neutral">Early (1–10): {spendRhythm.earlyMonthPct}%</Badge>
                <Badge tone="neutral">Mid (11–20): {spendRhythm.midMonthPct}%</Badge>
                <Badge tone="neutral">Late (21–31): {spendRhythm.lateMonthPct}%</Badge>
              </div>
              <div data-no-swipe="true" className="h-52 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={domChartData} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                    <XAxis
                      dataKey="label"
                      interval={2}
                      tick={{ fontSize: 10, fill: "var(--muted)" }}
                      axisLine={false}
                      tickLine={false}
                    />
                    <YAxis
                      width={44}
                      tick={{ fontSize: 11, fill: "var(--muted)" }}
                      axisLine={false}
                      tickLine={false}
                      tickFormatter={(v) => {
                        const n = Number(v);
                        if (!Number.isFinite(n)) return "";
                        if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
                        return String(Math.round(n));
                      }}
                    />
                    <Tooltip
                      cursor={{ fill: "var(--surface-2)", opacity: 0.7 }}
                      content={
                        <RhythmTooltip
                          primaryCode={primaryCode}
                          primaryDecimals={primaryDecimals}
                          mode="dom"
                        />
                      }
                    />
                    <Bar dataKey="amount" fill="var(--primary)" radius={[4, 4, 0, 0]} isAnimationActive animationDuration={600} animationEasing="ease-out">
                      {domChartData.map((entry) => (
                        <Cell
                          key={entry.label}
                          fill={entry.isPeak ? "var(--danger)" : "var(--primary)"}
                        />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </>
          )}
        </Card>
      )}

      {/* Committed (Bills & Recurring) vs Flexible (Discretionary) Split */}
      {fixedVsDiscretionary.total.gt(0) && (
        <Card className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
            <div>
              <CardTitle>Committed vs Flexible Spending</CardTitle>
              <p className="text-xs text-muted">
                Separates recurring bills &amp; scheduled commitments from discretionary day-to-day spending.
              </p>
            </div>
            <Badge tone="neutral" className="text-xs font-mono">
              {fixedVsDiscretionary.fixedCount + fixedVsDiscretionary.discretionaryCount} withdrawals
            </Badge>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex items-center justify-between gap-3 rounded-xl border border-primary/30 bg-primary-soft/20 px-3.5 py-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <Repeat className="size-4 shrink-0 text-primary" aria-hidden />
                <div className="min-w-0">
                  <span className="block truncate text-xs font-semibold text-fg">Committed (Bills &amp; Recurring)</span>
                  <span className="block text-[11px] text-muted">
                    {fixedVsDiscretionary.fixedCount} tx · {fixedVsDiscretionary.fixedPct}% of spend
                  </span>
                </div>
              </div>
              <span className="font-mono text-sm font-bold text-fg shrink-0">
                {formatMoney(fixedVsDiscretionary.fixedTotal.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
              </span>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <Sparkles className="size-4 shrink-0 text-amber-500" aria-hidden />
                <div className="min-w-0">
                  <span className="block truncate text-xs font-semibold text-fg">Flexible / Discretionary</span>
                  <span className="block text-[11px] text-muted">
                    {fixedVsDiscretionary.discretionaryCount} tx · {fixedVsDiscretionary.discretionaryPct}% of spend
                  </span>
                </div>
              </div>
              <span className="font-mono text-sm font-bold text-fg shrink-0">
                {formatMoney(fixedVsDiscretionary.discretionaryTotal.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
              </span>
            </div>
          </div>

          <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-surface-2">
            <div
              className="h-full bg-primary transition-all duration-500"
              style={{ width: `${fixedVsDiscretionary.fixedPct}%` }}
              title={`Committed: ${fixedVsDiscretionary.fixedPct}%`}
            />
            <div
              className="h-full bg-amber-500 transition-all duration-500"
              style={{ width: `${fixedVsDiscretionary.discretionaryPct}%` }}
              title={`Flexible: ${fixedVsDiscretionary.discretionaryPct}%`}
            />
          </div>
        </Card>
      )}

      {/* Drill-down Category List with Daily Average Spend */}
      <Card className="flex flex-col gap-4">
        <div className="border-b border-border pb-3">
          <CardTitle>Category Drill-Down &amp; Daily Velocity</CardTitle>
          <p className="text-xs text-muted">
            Detailed breakdown of total expenditure, daily burn, and change vs prior period.
          </p>
        </div>

        {spendingData.categories.length === 0 ? (
          <div className="py-6 text-center text-sm text-muted">
            <p>No category data recorded for this period.</p>
            <Link href="/new?type=withdrawal" className="mt-2 inline-block text-xs font-semibold text-primary hover:underline">
              Record an expense →
            </Link>
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-border">
            {spendingData.categories.map((cat) => (
              <Link
                key={cat.name}
                href={categoryTxHref(cat.filterName, startDate, endDate)}
                className="interactive-row flex items-center justify-between gap-2 py-3 px-2 rounded-xl transition-all duration-150 hover:bg-surface-2 active:scale-[0.98] group"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2.5 sm:gap-3">
                  <ResourceIconBadge
                    entityType="category"
                    entityId={cat.name}
                    defaultIcon="Store"
                    defaultColor={cat.color}
                    size="sm"
                    editable={false}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-fg group-hover:text-primary transition-colors">
                        {cat.name}
                      </span>
                      <Badge tone="neutral" className="shrink-0 text-[10px] font-mono">
                        {cat.percentage}%
                      </Badge>
                      {cat.deltaPct !== null && (
                        <Badge
                          tone={cat.deltaPct > 8 ? "danger" : cat.deltaPct < -8 ? "success" : "neutral"}
                          className="shrink-0 text-[10px] font-mono"
                        >
                          {cat.deltaPct >= 0 ? "+" : ""}
                          {cat.deltaPct}%
                        </Badge>
                      )}
                    </div>
                    <span className="mt-0.5 block truncate text-[11px] text-muted">
                      Daily average: {formatMoney(cat.dailyAvg.toFixed(primaryDecimals), primaryCode, primaryDecimals)}/day
                      {cat.priorAmount.gt(0) &&
                        ` · Prior: ${formatMoney(cat.priorAmount.toFixed(primaryDecimals), primaryCode, primaryDecimals)}`}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-2 sm:gap-3 shrink-0">
                  <span className="font-mono text-xs sm:text-sm font-bold text-fg">
                    {formatMoney(cat.amount.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
                  </span>
                  <ChevronRight className="size-4 text-muted group-hover:text-primary transition-colors" />
                </div>
              </Link>
            ))}
          </div>
        )}
      </Card>

      {/* Top Payees / Merchants Table */}
      <Card className="flex flex-col gap-4">
        <div className="border-b border-border pb-3">
          <CardTitle>Top Payees &amp; Merchants</CardTitle>
          <p className="text-xs text-muted">
            Highest expense destinations and transaction velocity · Click any merchant to view transactions.
          </p>
        </div>

        {topPayees.length === 0 ? (
          <div className="py-6 text-center text-sm text-muted">No merchant records available in this range.</div>
        ) : (
          <>
            <div className="flex flex-col divide-y divide-border/60 sm:hidden">
              {topPayees.map((payee, idx) => (
                <Link
                  key={payee.name}
                  href={`/transactions?type=withdrawal&payee=${encodeURIComponent(payee.name)}&dateAfter=${encodeURIComponent(startDate)}&dateBefore=${encodeURIComponent(endDate)}`}
                  className="flex items-center justify-between gap-3 py-2.5 text-xs transition-colors hover:bg-surface-2/60"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="font-mono text-[11px] text-muted shrink-0 w-5">#{idx + 1}</span>
                    <div className="min-w-0">
                      <p className="truncate font-semibold text-fg">{payee.name}</p>
                      <p className="text-[11px] text-muted">
                        {payee.count} txn{payee.count === 1 ? "" : "s"} · avg{" "}
                        <span className="font-mono">
                          {formatMoney(payee.avgPerTx.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
                        </span>
                      </p>
                    </div>
                  </div>
                  <span className="font-mono font-bold text-danger shrink-0">
                    -{formatMoney(payee.total.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
                  </span>
                </Link>
              ))}
            </div>

            <div data-no-swipe="true" className="hidden sm:block overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border text-muted">
                  <tr>
                    <th className="py-2 px-3 font-semibold">Rank</th>
                    <th className="py-2 px-3 font-semibold">Merchant / Payee</th>
                    <th className="py-2 px-3 text-center font-semibold">Transactions</th>
                    <th className="py-2 px-3 text-right font-semibold">Avg / Txn</th>
                    <th className="py-2 px-3 text-right font-semibold">Total Spent</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60">
                  {topPayees.map((payee, idx) => (
                    <tr key={payee.name} className="transition-colors hover:bg-surface-2/60">
                      <td className="py-2.5 px-3 font-mono text-muted">#{idx + 1}</td>
                      <td className="py-2.5 px-3 font-medium text-fg">
                        <Link
                          href={`/transactions?type=withdrawal&payee=${encodeURIComponent(payee.name)}&dateAfter=${encodeURIComponent(startDate)}&dateBefore=${encodeURIComponent(endDate)}`}
                          className="inline-flex max-w-full items-center gap-2 hover:text-primary hover:underline"
                        >
                          <Building2 className="size-3.5 text-muted shrink-0" />
                          <span className="truncate">{payee.name}</span>
                        </Link>
                      </td>
                      <td className="py-2.5 px-3 text-center font-mono text-muted">{payee.count}</td>
                      <td className="py-2.5 px-3 text-right font-mono text-muted">
                        {formatMoney(payee.avgPerTx.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold text-danger">
                        -{formatMoney(payee.total.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Card>
    </div>
  );
}
