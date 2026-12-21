"use client";

import Link from "next/link";
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import Decimal from "decimal.js";
import {
  AlertTriangle,
  ChevronRight,
  CircleSlash,
  Clock,
  Flame,
  Scale,
  Target,
  Wallet,
} from "lucide-react";
import { api } from "@/lib/firefly/api";
import { budgetProgressTone } from "@/lib/progress-colors";
import type { Account, Resource } from "@/lib/firefly/types";
import {
  convertCurrencyAmount,
  convertSplitAmountToCurrency,
  paddedBudgetLimitRange,
  resolveBudgetPeriodRow,
  type CurrencyRateMap,
} from "@/lib/budget-periods";
import {
  analyzeUnbudgetedSpending,
  computeBudgetPace,
  isLoanPrincipalOrForgivenessSplit,
  sortAndFilterBudgetRows,
} from "@/lib/budget-analytics";
import { isLiabilityAccount } from "@/lib/liability-actions";
import { budgetHref } from "@/lib/native-wallet";
import { useCurrencies } from "@/lib/hooks";
import { cn, formatMoney, isoDate } from "@/lib/utils";
import { Badge, Card, CardTitle, Progress, Skeleton } from "@/components/ui";
import { ResourceIconBadge } from "@/components/resource-icon";

export interface BudgetsReportTabProps {
  startDate: string;
  endDate: string;
  primaryCode: string;
  primaryDecimals: number;
  ratesToPrimary?: CurrencyRateMap;
  allAccounts?: Resource<Account>[];
  selectedAccountIds?: string[];
}

function BudgetComparisonTooltip({
  active,
  payload,
  label,
  primaryCode,
  primaryDecimals,
}: {
  active?: boolean;
  payload?: Array<{ name?: string; value?: number }>;
  label?: string;
  primaryCode: string;
  primaryDecimals: number;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const budgeted = payload.find((p) => p.name === "Budgeted")?.value ?? 0;
  const actual = payload.find((p) => p.name === "Actual")?.value ?? 0;
  const variance = budgeted - actual;

  return (
    <div className="min-w-[160px] rounded-xl border border-border bg-surface p-3 text-xs shadow-lg flex flex-col gap-1.5">
      <div className="border-b border-border pb-1 font-semibold text-fg">{label}</div>
      <div className="flex items-center justify-between text-muted">
        <span>Budgeted:</span>
        <span className="font-mono font-semibold text-fg">
          {formatMoney(budgeted, primaryCode, primaryDecimals)}
        </span>
      </div>
      <div className="flex items-center justify-between text-muted">
        <span>Actual:</span>
        <span className="font-mono font-semibold text-fg">
          {formatMoney(actual, primaryCode, primaryDecimals)}
        </span>
      </div>
      <div className="flex items-center justify-between border-t border-border pt-1 font-semibold">
        <span className="text-muted">Variance:</span>
        <span className={cn("font-mono", variance < 0 ? "text-danger" : "text-success")}>
          {variance >= 0 ? "+" : ""}
          {formatMoney(variance, primaryCode, primaryDecimals)}
        </span>
      </div>
    </div>
  );
}

export function BudgetsReportTab({
  startDate,
  endDate,
  primaryCode,
  primaryDecimals,
  ratesToPrimary,
  allAccounts = [],
  selectedAccountIds = [],
}: BudgetsReportTabProps) {
  const todayIso = useMemo(() => isoDate(), []);
  const padded = useMemo(() => paddedBudgetLimitRange(startDate, endDate), [startDate, endDate]);

  const currenciesQ = useCurrencies();
  const budgetsQ = useQuery({
    queryKey: ["reports", "budgets", startDate, endDate],
    queryFn: () => api.budgets(startDate, endDate),
    staleTime: 60_000,
  });
  const limitsQ = useQuery({
    queryKey: ["reports", "budget-limits", padded.start, padded.end],
    queryFn: () => api.budgetLimits(padded.start, padded.end),
    staleTime: 60_000,
  });
  const txQ = useQuery({
    queryKey: ["reports", "budget-withdrawals", startDate, endDate],
    queryFn: () => api.transactionsInRange(startDate, endDate, "withdrawal"),
    staleTime: 60_000,
  });

  const currencyDecimalsByCode = useMemo(() => {
    const map: Record<string, number> = { [primaryCode.toUpperCase()]: primaryDecimals };
    for (const c of currenciesQ.data ?? []) {
      if (c.attributes.code && typeof c.attributes.decimal_places === "number") {
        map[c.attributes.code.toUpperCase()] = c.attributes.decimal_places;
      }
    }
    return map;
  }, [currenciesQ.data, primaryCode, primaryDecimals]);

  const liabilityAccountIds = useMemo(
    () => new Set(allAccounts.filter(isLiabilityAccount).map((a) => String(a.id))),
    [allAccounts],
  );

  const filteredTxGroups = useMemo(() => {
    const list = txQ.data ?? [];
    if (selectedAccountIds.length === 0) return list;
    const selectedSet = new Set(selectedAccountIds);
    return list.filter((g) =>
      g.attributes.transactions.some(
        (s) =>
          (s.source_id && selectedSet.has(String(s.source_id))) ||
          (s.destination_id && selectedSet.has(String(s.destination_id))),
      ),
    );
  }, [txQ.data, selectedAccountIds]);

  const reportData = useMemo(() => {
    const budgets = budgetsQ.data ?? [];
    const limits = limitsQ.data ?? [];
    const transactions = filteredTxGroups;

    const resolvedRows = budgets.map((b) =>
      resolveBudgetPeriodRow({
        budget: b,
        limits,
        rangeStart: startDate,
        rangeEnd: endDate,
        today: todayIso,
        defaultCode: primaryCode,
        defaultDecimals: primaryDecimals,
        currencyDecimalsByCode,
        transactions: txQ.data,
        ratesToPrimary,
        primaryCode,
      }),
    );

    const hasAccountFilter = selectedAccountIds.length > 0;
    const accountSet = new Set(selectedAccountIds);

    const spentByBudgetIdFiltered = new Map<string, Decimal>();
    if (hasAccountFilter) {
      for (const g of transactions) {
        for (const s of g.attributes.transactions) {
          if (s.type !== "withdrawal") continue;
          if (isLoanPrincipalOrForgivenessSplit(s, liabilityAccountIds)) continue;
          const srcOk = s.source_id && accountSet.has(String(s.source_id));
          const destOk = s.destination_id && accountSet.has(String(s.destination_id));
          if (!srcOk && !destOk) continue;

          const matchedBudget = budgets.find(
            (b) =>
              (s.budget_id && String(s.budget_id) === String(b.id)) ||
              (s.budget_name && s.budget_name.trim().toLowerCase() === b.attributes.name.trim().toLowerCase()),
          );
          if (!matchedBudget) continue;
          const amt = convertSplitAmountToCurrency(s, primaryCode, ratesToPrimary, primaryCode);
          spentByBudgetIdFiltered.set(
            matchedBudget.id,
            (spentByBudgetIdFiltered.get(matchedBudget.id) ?? new Decimal(0)).plus(amt),
          );
        }
      }
    }

    const ordered = sortAndFilterBudgetRows(resolvedRows, {
      filter: "all",
      sortBy: "urgency",
      todayIso,
    }).filter((r) => r.active !== false || (r.monthSpent ?? r.spent).gt(0));

    const items = ordered.map((r) => {
      const limitPrimary = convertCurrencyAmount(
        r.monthLimit ?? r.limit,
        r.code,
        primaryCode,
        ratesToPrimary,
        primaryCode,
      );
      const spentPrimary = hasAccountFilter
        ? spentByBudgetIdFiltered.get(r.id) ?? new Decimal(0)
        : convertCurrencyAmount(
            r.monthSpent ?? r.spent,
            r.code,
            primaryCode,
            ratesToPrimary,
            primaryCode,
          );
      const variancePrimary = limitPrimary.minus(spentPrimary);
      const pct = limitPrimary.gt(0)
        ? spentPrimary.div(limitPrimary).mul(100).toDecimalPlaces(1).toNumber()
        : 0;
      const isOver = limitPrimary.gt(0) && spentPrimary.gt(limitPrimary);

      const pace = computeBudgetPace({
        spent: spentPrimary,
        limit: limitPrimary,
        rangeStart: startDate,
        rangeEnd: endDate,
        todayIso,
      });
      const safeDailySpend =
        limitPrimary.gt(0) && pace.remainingDays > 0
          ? Decimal.max(0, limitPrimary.minus(spentPrimary)).div(pace.remainingDays)
          : null;
      const isPacingOver =
        !isOver &&
        limitPrimary.gt(0) &&
        pace.elapsedDays >= 3 &&
        pace.remainingDays > 0 &&
        Boolean(pace.projectedEndSpend?.gt(limitPrimary.mul(1.1)));

      return {
        row: r,
        limitPrimary,
        spentPrimary,
        variancePrimary,
        pct,
        isOver,
        pace,
        safeDailySpend,
        isPacingOver,
      };
    });

    let totalBudgeted = new Decimal(0);
    let totalBudgetedSpent = new Decimal(0);
    let totalProjectedEndSpend = new Decimal(0);
    let budgetedCount = 0;
    let onTrackCount = 0;
    let overspentCount = 0;
    let pacingOverCount = 0;

    for (const item of items) {
      totalBudgeted = totalBudgeted.plus(item.limitPrimary);
      totalBudgetedSpent = totalBudgetedSpent.plus(item.spentPrimary);
      if (item.limitPrimary.gt(0)) {
        budgetedCount++;
        if (item.pace.projectedEndSpend) {
          totalProjectedEndSpend = totalProjectedEndSpend.plus(item.pace.projectedEndSpend);
        }
        if (item.isOver) overspentCount++;
        else {
          onTrackCount++;
          if (item.isPacingOver) pacingOverCount++;
        }
      }
    }

    const isCurrentPeriod = todayIso >= startDate.slice(0, 10) && todayIso <= endDate.slice(0, 10);

    const unbudgeted = analyzeUnbudgetedSpending({
      groups: transactions,
      rangeStart: startDate,
      rangeEnd: endDate,
      targetCurrency: primaryCode,
      activeBudgets: budgets,
      liabilityAccountIds,
      ratesToPrimary,
      primaryCode,
    });

    const netVariance = totalBudgeted.minus(totalBudgetedSpent);
    const totalOutflowAll = totalBudgetedSpent.plus(unbudgeted.totalUnbudgeted);
    const unbudgetedSharePct = totalOutflowAll.gt(0)
      ? unbudgeted.totalUnbudgeted.div(totalOutflowAll).mul(100).toDecimalPlaces(1).toNumber()
      : 0;
    const adherencePct =
      totalBudgeted.gt(0)
        ? totalBudgetedSpent.div(totalBudgeted).mul(100).toDecimalPlaces(1).toNumber()
        : 0;

    const chartItems = items
      .filter((i) => i.limitPrimary.gt(0) || i.spentPrimary.gt(0))
      .slice(0, 12)
      .map((i) => ({
        name: i.row.name.length > 14 ? `${i.row.name.slice(0, 13)}…` : i.row.name,
        fullName: i.row.name,
        Budgeted: Number(i.limitPrimary.toFixed(primaryDecimals)),
        Actual: Number(i.spentPrimary.toFixed(primaryDecimals)),
        isOver: i.isOver,
      }));

    return {
      items,
      chartItems,
      totalBudgeted,
      totalBudgetedSpent,
      totalProjectedEndSpend,
      isCurrentPeriod,
      netVariance,
      budgetedCount,
      onTrackCount,
      overspentCount,
      pacingOverCount,
      adherencePct,
      unbudgeted,
      unbudgetedSharePct,
    };
  }, [
    budgetsQ.data,
    limitsQ.data,
    filteredTxGroups,
    txQ.data,
    startDate,
    endDate,
    todayIso,
    primaryCode,
    primaryDecimals,
    currencyDecimalsByCode,
    ratesToPrimary,
    selectedAccountIds,
    liabilityAccountIds,
  ]);

  const isLoading = budgetsQ.isLoading || limitsQ.isLoading || txQ.isLoading;

  return (
    <div className="flex flex-col gap-5">
      {/* 4 KPI Summary Cards */}
      <div className="grid grid-cols-2 gap-2.5 sm:gap-4 lg:grid-cols-4">
        <Card className="flex min-w-0 flex-col gap-1.5 border-l-4 border-l-primary p-3 sm:p-4">
          <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-muted sm:text-xs">
            <span className="truncate">Total Budgeted</span>
            <Target className="size-4 shrink-0 text-primary" />
          </div>
          <div className="truncate font-mono text-base font-bold text-fg sm:text-xl lg:text-2xl">
            {formatMoney(reportData.totalBudgeted.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
          </div>
          <span className="truncate text-[11px] text-muted">
            {reportData.budgetedCount} budget{reportData.budgetedCount === 1 ? "" : "s"} with limits
          </span>
        </Card>

        <Card className="flex min-w-0 flex-col gap-1.5 border-l-4 border-l-danger p-3 sm:p-4">
          <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-muted sm:text-xs">
            <span className="truncate">Budgeted Spend</span>
            <Wallet className="size-4 shrink-0 text-danger" />
          </div>
          <div className="truncate font-mono text-base font-bold text-danger sm:text-xl lg:text-2xl">
            {formatMoney(reportData.totalBudgetedSpent.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
          </div>
          <span className="truncate text-[11px] text-muted">
            {reportData.adherencePct}% of budgeted limits used
          </span>
        </Card>

        <Card className="flex min-w-0 flex-col gap-1.5 border-l-4 border-l-success p-3 sm:p-4">
          <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-muted sm:text-xs">
            <span className="truncate">Net Budget Variance</span>
            <Scale className="size-4 shrink-0 text-success" />
          </div>
          <div
            className={cn(
              "truncate font-mono text-base font-bold sm:text-xl lg:text-2xl",
              reportData.netVariance.lt(0) ? "text-danger" : "text-success",
            )}
          >
            {reportData.netVariance.gte(0) ? "+" : ""}
            {formatMoney(reportData.netVariance.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
          </div>
          <span className="truncate text-[11px] text-muted">
            {reportData.onTrackCount}/{reportData.budgetedCount} on track
            {reportData.overspentCount > 0 ? ` · ${reportData.overspentCount} over` : ""}
          </span>
        </Card>

        <Card className="flex min-w-0 flex-col gap-1.5 border-l-4 border-l-warning p-3 sm:p-4">
          <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-muted sm:text-xs">
            <span className="truncate">Unbudgeted Spend</span>
            <CircleSlash className="size-4 shrink-0 text-warning" />
          </div>
          <div className="truncate font-mono text-base font-bold text-warning sm:text-xl lg:text-2xl">
            {formatMoney(
              reportData.unbudgeted.totalUnbudgeted.toFixed(primaryDecimals),
              primaryCode,
              primaryDecimals,
            )}
          </div>
          <span className="truncate text-[11px] text-muted">
            {reportData.unbudgeted.splitCount} expense{reportData.unbudgeted.splitCount === 1 ? "" : "s"} ({reportData.unbudgetedSharePct}% of spend)
          </span>
        </Card>
      </div>

      {/* End-of-Period Pace Forecast Strip (active period only) */}
      {reportData.isCurrentPeriod && reportData.totalBudgeted.gt(0) && (
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-xs",
            reportData.totalProjectedEndSpend.gt(reportData.totalBudgeted) || reportData.pacingOverCount > 0
              ? "border-warning/35 bg-warning-soft/35"
              : "border-success/35 bg-success-soft/25",
          )}
        >
          <div className="flex flex-wrap items-center gap-2">
            <Flame
              className={cn(
                "size-4 shrink-0",
                reportData.totalProjectedEndSpend.gt(reportData.totalBudgeted)
                  ? "text-warning"
                  : "text-success",
              )}
              aria-hidden
            />
            <span className="font-semibold text-fg">End-of-period forecast:</span>
            <span className="font-mono font-bold text-fg">
              {formatMoney(
                reportData.totalProjectedEndSpend.toFixed(primaryDecimals),
                primaryCode,
                primaryDecimals,
              )}
            </span>
            <span className="text-muted">
              projected vs{" "}
              <span className="font-mono">
                {formatMoney(
                  reportData.totalBudgeted.toFixed(primaryDecimals),
                  primaryCode,
                  primaryDecimals,
                )}
              </span>{" "}
              total limit
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {reportData.pacingOverCount > 0 && (
              <Badge tone="warning" className="text-[11px]">
                <Clock className="size-3" aria-hidden />
                <span>
                  {reportData.pacingOverCount} pacing over limit
                </span>
              </Badge>
            )}
            {reportData.totalProjectedEndSpend.gt(reportData.totalBudgeted) ? (
              <Badge tone="danger" className="font-mono text-[11px]">
                +
                {formatMoney(
                  reportData.totalProjectedEndSpend
                    .minus(reportData.totalBudgeted)
                    .toFixed(primaryDecimals),
                  primaryCode,
                  primaryDecimals,
                )}{" "}
                projected over
              </Badge>
            ) : (
              <Badge tone="success" className="font-mono text-[11px]">
                On pace under limit
              </Badge>
            )}
          </div>
        </div>
      )}

      {/* Budgeted vs Actual Chart */}
      <Card className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
          <div className="min-w-0">
            <CardTitle>Budgeted vs Actual Spend</CardTitle>
            <p className="text-xs text-muted">
              Period adherence comparison ({startDate} – {endDate}) in {primaryCode}.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {reportData.pacingOverCount > 0 && (
              <Badge tone="warning" className="text-xs">
                <Flame className="size-3.5" aria-hidden />
                <span>{reportData.pacingOverCount} pacing over</span>
              </Badge>
            )}
            {reportData.overspentCount > 0 && (
              <Badge tone="danger" className="text-xs">
                <AlertTriangle className="size-3.5" aria-hidden />
                <span>{reportData.overspentCount} overspent</span>
              </Badge>
            )}
          </div>
        </div>

        <div data-no-swipe="true" className="w-full overflow-x-auto pb-1">
          <div
            className={cn(
              "h-64 sm:h-72",
              reportData.chartItems.length > 6 ? "min-w-[520px] sm:min-w-0 w-full" : "w-full",
            )}
          >
            {isLoading ? (
              <Skeleton className="h-full w-full" />
            ) : reportData.chartItems.length === 0 ? (
              <div className="flex h-full items-center justify-center text-sm text-muted">
                No budgeted limits or spending recorded in this period.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={reportData.chartItems} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                  <XAxis
                    dataKey="name"
                    minTickGap={12}
                    tick={{ fontSize: 11, fill: "var(--muted)" }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    width={42}
                    tick={{ fontSize: 10, fill: "var(--muted)" }}
                    axisLine={false}
                    tickLine={false}
                    tickFormatter={(val) => {
                      const n = Number(val);
                      if (!Number.isFinite(n)) return "";
                      const abs = Math.abs(n);
                      if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
                      if (abs >= 1_000) return `${(n / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}k`;
                      return String(Math.round(n));
                    }}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--surface-2)", opacity: 0.7 }}
                    content={
                      <BudgetComparisonTooltip
                        primaryCode={primaryCode}
                        primaryDecimals={primaryDecimals}
                      />
                    }
                  />
                  <Legend iconType="circle" wrapperStyle={{ fontSize: 11, paddingBottom: 8 }} />
                  <Bar
                    dataKey="Budgeted"
                    fill="var(--chart-budgeted)"
                    radius={[6, 6, 0, 0]}
                    isAnimationActive
                    animationDuration={600}
                    animationEasing="ease-out"
                  />
                  <Bar
                    dataKey="Actual"
                    fill="var(--primary)"
                    radius={[6, 6, 0, 0]}
                    isAnimationActive
                    animationDuration={600}
                    animationEasing="ease-out"
                  >
                    {reportData.chartItems.map((entry) => (
                      <Cell
                        key={entry.fullName}
                        fill={entry.isOver ? "var(--danger)" : "var(--primary)"}
                      />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>
      </Card>

      {/* Budget Variance Table */}
      <Card className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
          <div>
            <CardTitle>Budget Adherence, Pace &amp; Safe Daily Remaining</CardTitle>
            <p className="text-xs text-muted">
              Click any budget to inspect daily burn, categories, merchants, and transactions.
            </p>
          </div>
          <Link
            href="/budgets"
            className="text-xs font-semibold text-primary hover:underline"
          >
            Manage budgets →
          </Link>
        </div>

        {isLoading ? (
          <div className="flex flex-col divide-y divide-border">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="flex flex-col gap-2 py-3">
                <div className="flex items-center justify-between gap-3">
                  <Skeleton className="h-4 w-36" />
                  <Skeleton className="h-4 w-24" />
                </div>
                <Skeleton className="h-2 w-full rounded-full" />
              </div>
            ))}
          </div>
        ) : reportData.items.length === 0 ? (
          <div className="py-8 text-center text-sm text-muted">
            No active budgets found yet.
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-border">
            {reportData.items.map(
              ({ row, limitPrimary, spentPrimary, variancePrimary, pct, isOver, pace, safeDailySpend, isPacingOver }) => {
                const tone = budgetProgressTone(pct, isOver);

                return (
                  <Link
                    key={row.id}
                    href={budgetHref(row.id, { start: startDate, end: endDate })}
                    className="group flex flex-col gap-2 rounded-xl px-2 py-3 transition hover:bg-surface-2/70 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="flex min-w-0 items-center gap-3 sm:w-64">
                      <ResourceIconBadge
                        entityType="budget"
                        entityId={row.id}
                        defaultIcon="PiggyBank"
                        size="sm"
                        editable={false}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-sm font-semibold text-fg group-hover:text-primary transition-colors">
                            {row.name}
                          </span>
                          {limitPrimary.lte(0) && (
                            <Badge tone="neutral" className="shrink-0 text-[10px]">
                              No limit
                            </Badge>
                          )}
                          {isPacingOver && (
                            <Badge tone="warning" className="shrink-0 text-[10px] font-mono">
                              Pacing +
                              {formatMoney(
                                pace.projectedOverAmount.toFixed(0),
                                primaryCode,
                                0,
                              )}
                              {pace.daysUntilExhausted !== null
                                ? ` · ~${pace.daysUntilExhausted}d left`
                                : ""}
                            </Badge>
                          )}
                        </div>
                        <span className="block truncate font-mono text-[11px] text-muted">
                          Spent {formatMoney(spentPrimary.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
                          {limitPrimary.gt(0) &&
                            ` / ${formatMoney(limitPrimary.toFixed(primaryDecimals), primaryCode, primaryDecimals)}`}
                        </span>
                        {safeDailySpend !== null && !isOver && (
                          <span className="block truncate text-[11px] text-muted">
                            Safe daily:{" "}
                            <span className="font-mono font-semibold text-fg">
                              {formatMoney(
                                safeDailySpend.toFixed(primaryDecimals),
                                primaryCode,
                                primaryDecimals,
                              )}
                              /d
                            </span>
                            {pace.projectedEndSpend && (
                              <>
                                {" "}
                                · Est. end:{" "}
                                <span className="font-mono">
                                  {formatMoney(
                                    pace.projectedEndSpend.toFixed(0),
                                    primaryCode,
                                    0,
                                  )}
                                </span>
                              </>
                            )}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-1 items-center gap-3 sm:max-w-xs">
                      {limitPrimary.gt(0) ? (
                        <>
                          <div className="flex-1">
                            <Progress value={pct} tone={tone} />
                          </div>
                          <span className="w-12 text-right font-mono text-xs text-muted tabular">
                            {Math.round(pct)}%
                          </span>
                        </>
                      ) : (
                        <span className="text-xs text-muted">Tracking spend only</span>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2 sm:justify-end sm:min-w-[140px]">
                      {limitPrimary.gt(0) ? (
                        <span
                          className={cn(
                            "font-mono text-xs font-bold tabular sm:text-sm",
                            isOver ? "text-danger" : "text-success",
                          )}
                        >
                          {variancePrimary.gte(0) ? "+" : ""}
                          {formatMoney(variancePrimary.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
                        </span>
                      ) : (
                        <span className="font-mono text-xs text-muted">—</span>
                      )}
                      <ChevronRight className="size-4 text-muted group-hover:text-primary transition-colors" />
                    </div>
                  </Link>
                );
              },
            )}
          </div>
        )}
      </Card>
    </div>
  );
}
