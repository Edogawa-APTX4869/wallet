"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import {
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
} from "recharts";
import Decimal from "decimal.js";
import { Building2, ChevronRight, Repeat, Sparkles } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Resource, Account } from "@/lib/firefly/types";
import {
  isLoanPrincipalOrForgivenessSplit,
  rollupCategoriesHierarchy,
  splitFixedVsDiscretionarySpend,
} from "@/lib/budget-analytics";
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

function DonutTooltip({ active, payload, primaryCode }: {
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

  const liabilityAccountIds = useMemo(
    () => new Set(allAccounts.filter(isLiabilityAccount).map((a) => String(a.id))),
    [allAccounts],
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

  // Query all withdrawal transactions in period for top payees, fixed/discretionary split, and drilldown (paginated)
  const transactionsQ = useQuery({
    queryKey: ["reports", "spending-transactions", startDate, endDate],
    queryFn: () => api.transactionsInRange(startDate, endDate, "withdrawal"),
    staleTime: 60_000,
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
      {/* Top Section: Category Donut Chart & Spending Summary */}
      <Card className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
          <div>
            <CardTitle>Spending by Category</CardTitle>
            <p className="text-xs text-muted">
              Where your money went over {periodDays} day{periodDays === 1 ? "" : "s"} ({startDate} – {endDate}).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {/* Hierarchy Toggle (Main Categories vs Sub-categories) */}
            <div className="inline-flex rounded-xl border border-border bg-surface-2 p-0.5 text-xs">
              <button
                type="button"
                data-compact-control="true"
                onClick={() => setHierarchyMode("sub")}
                className={cn(
                  "rounded-lg px-2.5 py-1 font-medium transition cursor-pointer",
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
                  "rounded-lg px-2.5 py-1 font-medium transition cursor-pointer",
                  hierarchyMode === "parent" ? "bg-surface text-fg shadow-2xs" : "text-muted hover:text-fg",
                )}
              >
                Main groups
              </button>
            </div>

            <div className="text-right">
              <div className="flex items-center justify-end gap-1.5">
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
              <span className="font-mono text-lg font-bold text-danger">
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
                      animationDuration={800}
                    >
                      {spendingData.categories.map((entry) => (
                        <Cell key={entry.name} fill={entry.color} />
                      ))}
                    </Pie>
                  </PieChart>
                </ResponsiveContainer>

                {/* Center Label inside Donut */}
                <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none select-none text-center">
                  <span className="text-[11px] font-medium text-muted uppercase tracking-wider">
                    Total
                  </span>
                  <span className="font-mono text-base font-bold text-fg">
                    {formatMoney(spendingData.totalSpend.toFixed(0), primaryCode, 0)}
                  </span>
                  <span className="text-[10px] text-muted">
                    ~{formatMoney(spendingData.dailyAverage.toFixed(0), primaryCode, 0)}/d
                  </span>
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
            <div className="flex items-center justify-between rounded-xl border border-primary/30 bg-primary-soft/20 px-3.5 py-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <Repeat className="size-4 shrink-0 text-primary" aria-hidden />
                <div className="min-w-0">
                  <span className="block text-xs font-semibold text-fg">Committed (Bills &amp; Recurring)</span>
                  <span className="block text-[11px] text-muted">
                    {fixedVsDiscretionary.fixedCount} tx · {fixedVsDiscretionary.fixedPct}% of spend
                  </span>
                </div>
              </div>
              <span className="font-mono text-sm font-bold text-fg shrink-0">
                {formatMoney(fixedVsDiscretionary.fixedTotal.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
              </span>
            </div>

            <div className="flex items-center justify-between rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <Sparkles className="size-4 shrink-0 text-amber-500" aria-hidden />
                <div className="min-w-0">
                  <span className="block text-xs font-semibold text-fg">Flexible / Discretionary</span>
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
                className="interactive-row flex items-center justify-between py-3 px-2 rounded-xl transition-all duration-150 hover:bg-surface-2 active:scale-[0.98] group"
              >
                <div className="flex items-center gap-3 min-w-0 pr-3">
                  <ResourceIconBadge
                    entityType="category"
                    entityId={cat.name}
                    defaultIcon="Store"
                    defaultColor={cat.color}
                    size="sm"
                    editable={false}
                  />
                  <div className="min-w-0 truncate">
                    <div className="flex items-center gap-2">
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
                    <span className="block truncate text-[11px] text-muted">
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
            {/* Mobile stacked card list */}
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

            {/* Desktop table */}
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
