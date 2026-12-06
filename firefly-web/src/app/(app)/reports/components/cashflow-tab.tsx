"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import Decimal from "decimal.js";
import { ArrowDownRight, ArrowUpRight, PiggyBank, Scale } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Resource, Account } from "@/lib/firefly/types";
import { isLoanPrincipalOrForgivenessSplit } from "@/lib/budget-analytics";
import { isLiabilityAccount } from "@/lib/liability-actions";
import { cn, extractLocalDate, formatMoney } from "@/lib/utils";
import { Badge, Card, CardTitle, Skeleton } from "@/components/ui";

export interface CashFlowTabProps {
  startDate: string;
  endDate: string;
  accounts: Resource<Account>[];
  allAccounts?: Resource<Account>[];
  primaryCode: string;
  primaryDecimals: number;
  toPrimary: (amount: string | number | Decimal, code?: string | null) => Decimal;
  selectedAccountIds: string[];
  isAccountIncluded?: (
    account?: {
      id?: string;
      attributes?: { include_net_worth?: boolean; active?: boolean };
      include_net_worth?: boolean;
    } | null,
    accountId?: string,
  ) => boolean;
}

interface MonthlyBarPoint {
  name: string;
  monthStart: string;
  monthEnd: string;
  Inflow: number;
  Outflow: number;
  Net: number;
}

function CashFlowTooltip({ active, payload, label, primaryCode }: {
  active?: boolean;
  payload?: Array<{ name: string; value: number; fill: string }>;
  label?: string;
  primaryCode: string;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const inflow = payload.find((p) => p.name === "Inflow")?.value ?? 0;
  const outflow = payload.find((p) => p.name === "Outflow")?.value ?? 0;
  const net = inflow - outflow;

  return (
    <div className="rounded-xl border border-border bg-surface p-3 shadow-lg text-xs flex flex-col gap-1.5 min-w-[140px]">
      <div className="font-semibold text-fg border-b border-border pb-1">{label}</div>
      <div className="flex items-center justify-between text-success">
        <span>Inflow:</span>
        <span className="font-mono font-semibold">{formatMoney(inflow, primaryCode)}</span>
      </div>
      <div className="flex items-center justify-between text-danger">
        <span>Outflow:</span>
        <span className="font-mono font-semibold">{formatMoney(outflow, primaryCode)}</span>
      </div>
      <div className="flex items-center justify-between border-t border-border pt-1 font-semibold">
        <span className="text-muted">Net Saved:</span>
        <span className={net >= 0 ? "text-primary font-mono" : "text-danger font-mono"}>
          {net >= 0 ? "+" : ""}{formatMoney(net, primaryCode)}
        </span>
      </div>
    </div>
  );
}

export function CashFlowTab({
  startDate,
  endDate,
  allAccounts = [],
  primaryCode,
  primaryDecimals,
  toPrimary,
  selectedAccountIds,
  isAccountIncluded,
}: CashFlowTabProps) {
  const router = useRouter();
  const [excludeLoanPrincipal, setExcludeLoanPrincipal] = useState(true);

  const liabilityAccountIds = useMemo(
    () => new Set(allAccounts.filter(isLiabilityAccount).map((a) => String(a.id))),
    [allAccounts],
  );

  // Query all transactions in active period (paginated via getAll so multi-month ranges aren't truncated at 100)
  const transactionsQ = useQuery({
    queryKey: ["reports", "cashflow-transactions", startDate, endDate],
    queryFn: () => api.transactionsInRange(startDate, endDate),
    staleTime: 60_000,
  });

  // Query basic summary as fallback / confirmation
  const summaryQ = useQuery({
    queryKey: ["reports", "cashflow-summary", startDate, endDate],
    queryFn: () => api.summary(startDate, endDate),
    staleTime: 60_000,
  });

  // Filter transactions by included accounts
  const filteredTransactions = useMemo(() => {
    const list = transactionsQ.data ?? [];
    if (selectedAccountIds.length > 0) {
      const selectedSet = new Set(selectedAccountIds);
      return list.filter((g) =>
        g.attributes.transactions.some((s) => {
          const srcMatch = s.source_id && selectedSet.has(String(s.source_id));
          const destMatch = s.destination_id && selectedSet.has(String(s.destination_id));
          return srcMatch || destMatch;
        }),
      );
    }
    if (isAccountIncluded) {
      return list.filter((g) =>
        g.attributes.transactions.some((s) => {
          const srcOk = !s.source_id || isAccountIncluded(null, String(s.source_id));
          const destOk = !s.destination_id || isAccountIncluded(null, String(s.destination_id));
          return srcOk || destOk;
        }),
      );
    }
    return list;
  }, [transactionsQ.data, selectedAccountIds, isAccountIncluded]);

  // Compute Operating KPIs (with loan principal exclusion toggle)
  const kpis = useMemo(() => {
    let inflowPrimary = new Decimal(0);
    let outflowPrimary = new Decimal(0);
    let excludedLoanVolume = new Decimal(0);

    if (filteredTransactions.length > 0) {
      for (const group of filteredTransactions) {
        for (const split of group.attributes.transactions) {
          if (split.type !== "deposit" && split.type !== "withdrawal") continue;
          const amt = new Decimal(split.amount || 0).abs();
          const amtPrimary = toPrimary(amt, split.currency_code);

          if (isLoanPrincipalOrForgivenessSplit(split, liabilityAccountIds)) {
            excludedLoanVolume = excludedLoanVolume.plus(amtPrimary);
            if (excludeLoanPrincipal) continue;
          }

          if (split.type === "deposit") {
            inflowPrimary = inflowPrimary.plus(amtPrimary);
          } else if (split.type === "withdrawal") {
            outflowPrimary = outflowPrimary.plus(amtPrimary);
          }
        }
      }
    } else if (summaryQ.data && selectedAccountIds.length === 0) {
      // Fallback to basic summary only when not explicitly filtering accounts
      for (const [key, entry] of Object.entries(summaryQ.data)) {
        if (!entry || typeof entry !== "object" || !("monetary_value" in entry)) continue;
        const val = toPrimary(new Decimal(entry.monetary_value || 0).abs(), entry.currency_code);
        if (key.startsWith("earned-in-")) {
          inflowPrimary = inflowPrimary.plus(val);
        } else if (key.startsWith("spent-in-")) {
          outflowPrimary = outflowPrimary.plus(val);
        }
      }
    }

    const netSaved = inflowPrimary.minus(outflowPrimary);
    let savingsRatePercent = 0;
    if (inflowPrimary.gt(0)) {
      savingsRatePercent = netSaved.div(inflowPrimary).mul(100).toDecimalPlaces(2).toNumber();
    }

    return {
      inflow: inflowPrimary,
      outflow: outflowPrimary,
      netSaved,
      savingsRatePercent,
      excludedLoanVolume,
    };
  }, [
    filteredTransactions,
    summaryQ.data,
    toPrimary,
    liabilityAccountIds,
    excludeLoanPrincipal,
    selectedAccountIds.length,
  ]);

  // Generate 6 rolling months ending at endDate for comparative monthly bars
  const months = useMemo(() => {
    const end = new Date(endDate);
    const result: Array<{ label: string; ym: string; start: string; end: string }> = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - i, 1));
      const year = d.getUTCFullYear();
      const month = d.getUTCMonth();
      const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
      const monthStr = String(month + 1).padStart(2, "0");
      const startStr = `${year}-${monthStr}-01`;
      const endStr = `${year}-${monthStr}-${String(lastDay).padStart(2, "0")}`;
      const label = d.toLocaleDateString("en-US", { month: "short", year: "2-digit" });
      result.push({ label, ym: `${year}-${monthStr}`, start: startStr, end: endStr });
    }
    return result;
  }, [endDate]);

  // Query 6-month transactions so account filters and loan exclusions apply accurately to monthly bars
  const sixMonthRange = useMemo(
    () => ({
      start: months[0]?.start ?? startDate,
      end: months[months.length - 1]?.end ?? endDate,
    }),
    [months, startDate, endDate],
  );

  const sixMonthTxQ = useQuery({
    queryKey: ["reports", "cashflow-6m-tx", sixMonthRange.start, sixMonthRange.end],
    queryFn: () => api.transactionsInRange(sixMonthRange.start, sixMonthRange.end),
    staleTime: 5 * 60_000,
  });

  // Fallback summaries for each of the 6 comparison months (used while transactions load if unfiltered)
  const monthlySummaries = useQueries({
    queries: months.map((m) => ({
      queryKey: ["reports", "month-summary", m.start, m.end],
      queryFn: () => api.summary(m.start, m.end),
      staleTime: 5 * 60_000,
    })),
  });

  const monthlyBarData: MonthlyBarPoint[] = useMemo(() => {
    const txs = sixMonthTxQ.data;
    const hasAccountFilter = selectedAccountIds.length > 0;

    if (txs && (hasAccountFilter || excludeLoanPrincipal || txs.length > 0)) {
      const selectedSet = hasAccountFilter ? new Set(selectedAccountIds) : null;
      const buckets = new Map<string, { inflow: Decimal; outflow: Decimal }>();
      for (const m of months) {
        buckets.set(m.ym, { inflow: new Decimal(0), outflow: new Decimal(0) });
      }

      for (const group of txs) {
        for (const split of group.attributes.transactions) {
          if (split.type !== "deposit" && split.type !== "withdrawal") continue;
          if (excludeLoanPrincipal && isLoanPrincipalOrForgivenessSplit(split, liabilityAccountIds)) {
            continue;
          }
          if (selectedSet) {
            const srcOk = split.source_id && selectedSet.has(String(split.source_id));
            const destOk = split.destination_id && selectedSet.has(String(split.destination_id));
            if (!srcOk && !destOk) continue;
          } else if (isAccountIncluded) {
            const srcOk = !split.source_id || isAccountIncluded(null, String(split.source_id));
            const destOk = !split.destination_id || isAccountIncluded(null, String(split.destination_id));
            if (!srcOk && !destOk) continue;
          }

          const rawDate = (split.date ?? "").trim();
          const ymd = /^\d{4}-\d{2}-\d{2}/.test(rawDate)
            ? rawDate.slice(0, 10)
            : extractLocalDate(rawDate);
          const bucket = buckets.get(ymd.slice(0, 7));
          if (!bucket) continue;

          const amtPrimary = toPrimary(new Decimal(split.amount || 0).abs(), split.currency_code);
          if (split.type === "deposit") bucket.inflow = bucket.inflow.plus(amtPrimary);
          else bucket.outflow = bucket.outflow.plus(amtPrimary);
        }
      }

      return months.map((m) => {
        const b = buckets.get(m.ym)!;
        const inflow = b.inflow.toDecimalPlaces(2).toNumber();
        const outflow = b.outflow.toDecimalPlaces(2).toNumber();
        return {
          name: m.label,
          monthStart: m.start,
          monthEnd: m.end,
          Inflow: inflow,
          Outflow: outflow,
          Net: Math.round((inflow - outflow) * 100) / 100,
        };
      });
    }

    return months.map((m, idx) => {
      const summary = monthlySummaries[idx]?.data;
      let inflow = 0;
      let outflow = 0;

      if (summary && !hasAccountFilter) {
        for (const [key, entry] of Object.entries(summary)) {
          if (!entry || typeof entry !== "object" || !("monetary_value" in entry)) continue;
          const amt = toPrimary(new Decimal(entry.monetary_value || 0).abs(), entry.currency_code).toNumber();
          if (key.startsWith("earned-in-")) {
            inflow += amt;
          } else if (key.startsWith("spent-in-")) {
            outflow += amt;
          }
        }
      }

      return {
        name: m.label,
        monthStart: m.start,
        monthEnd: m.end,
        Inflow: Math.round(inflow * 100) / 100,
        Outflow: Math.round(outflow * 100) / 100,
        Net: Math.round((inflow - outflow) * 100) / 100,
      };
    });
  }, [
    sixMonthTxQ.data,
    months,
    monthlySummaries,
    selectedAccountIds,
    isAccountIncluded,
    excludeLoanPrincipal,
    liabilityAccountIds,
    toPrimary,
  ]);

  const isLoading = transactionsQ.isLoading && summaryQ.isLoading;

  return (
    <div className="flex flex-col gap-5">
      {/* Operating vs All Movements Filter Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted font-medium">Cash-flow scope:</span>
          <button
            type="button"
            data-compact-control="true"
            onClick={() => setExcludeLoanPrincipal((v) => !v)}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition cursor-pointer",
              excludeLoanPrincipal
                ? "border-primary bg-primary-soft text-primary"
                : "border-border bg-surface-2 text-muted hover:text-fg",
            )}
          >
            <span>
              {excludeLoanPrincipal
                ? "Operating cash-flow (excludes loan principal)"
                : "All inflows & outflows (includes loan principal)"}
            </span>
          </button>
        </div>
        {kpis.excludedLoanVolume.gt(0) && (
          <span className="font-mono text-[11px] text-muted">
            Loan principal/forgiveness in range:{" "}
            {formatMoney(kpis.excludedLoanVolume.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
          </span>
        )}
      </div>

      {/* 4 KPI Cards: Inflow, Outflow, Net Saved, Savings Rate % */}
      <div className="grid grid-cols-2 gap-2.5 sm:gap-4 lg:grid-cols-4">
        {/* Total Inflow */}
        <Card className="flex flex-col gap-1.5 p-3 sm:p-4 min-w-0 border-l-4 border-l-success">
          <div className="flex items-center justify-between gap-1 text-muted text-[11px] sm:text-xs font-medium">
            <span className="truncate">Total Inflow</span>
            <ArrowDownRight className="size-4 shrink-0 text-success" />
          </div>
          <div className="font-mono text-base sm:text-xl lg:text-2xl font-bold text-success truncate">
            +{formatMoney(kpis.inflow.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
          </div>
          <span className="text-[11px] text-muted truncate">
            {excludeLoanPrincipal ? "Operating income & deposits" : "All deposits"}
          </span>
        </Card>

        {/* Total Outflow */}
        <Card className="flex flex-col gap-1.5 p-3 sm:p-4 min-w-0 border-l-4 border-l-danger">
          <div className="flex items-center justify-between gap-1 text-muted text-[11px] sm:text-xs font-medium">
            <span className="truncate">Total Outflow</span>
            <ArrowUpRight className="size-4 shrink-0 text-danger" />
          </div>
          <div className="font-mono text-base sm:text-xl lg:text-2xl font-bold text-danger truncate">
            -{formatMoney(kpis.outflow.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
          </div>
          <span className="text-[11px] text-muted truncate">Expenses &amp; withdrawals</span>
        </Card>

        {/* Net Saved */}
        <Card className="flex flex-col gap-1.5 p-3 sm:p-4 min-w-0 border-l-4 border-l-primary">
          <div className="flex items-center justify-between gap-1 text-muted text-[11px] sm:text-xs font-medium">
            <span className="truncate">Net Saved</span>
            <Scale className="size-4 shrink-0 text-primary" />
          </div>
          <div
            className={
              kpis.netSaved.gte(0)
                ? "font-mono text-base sm:text-xl lg:text-2xl font-bold text-primary truncate"
                : "font-mono text-base sm:text-xl lg:text-2xl font-bold text-danger truncate"
            }
          >
            {kpis.netSaved.gte(0) ? "+" : ""}
            {formatMoney(kpis.netSaved.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
          </div>
          <span className="text-[11px] text-muted truncate">Inflow minus outflow</span>
        </Card>

        {/* Savings Rate % */}
        <Card className="flex flex-col gap-1.5 p-3 sm:p-4 min-w-0 border-l-4 border-l-warning">
          <div className="flex items-center justify-between gap-1 text-muted text-[11px] sm:text-xs font-medium">
            <span className="truncate">Savings Rate</span>
            <PiggyBank className="size-4 shrink-0 text-warning" />
          </div>
          <div className="flex flex-wrap items-baseline gap-1.5 sm:gap-2">
            <span className="font-mono text-base sm:text-xl lg:text-2xl font-bold text-fg">
              {kpis.savingsRatePercent}%
            </span>
            <Badge
              tone={
                kpis.savingsRatePercent >= 20
                  ? "success"
                  : kpis.savingsRatePercent >= 0
                    ? "warning"
                    : "danger"
              }
              className="text-[10px] font-semibold"
            >
              {kpis.savingsRatePercent >= 20
                ? "Healthy"
                : kpis.savingsRatePercent >= 0
                  ? "Moderate"
                  : "Deficit"}
            </Badge>
          </div>
          <span className="text-[11px] text-muted truncate">Percentage of inflow retained</span>
        </Card>
      </div>

      {/* Monthly Comparison Bar Chart (Inflow vs Outflow) */}
      <Card className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
          <div>
            <CardTitle>Monthly Cash-flow Comparison</CardTitle>
            <p className="text-xs text-muted">
              Rolling 6-month comparison of total money in vs money out ({primaryCode}) · Click any bar to inspect transactions.
            </p>
          </div>
          <div className="flex items-center gap-4 text-xs font-medium">
            <span className="flex items-center gap-1.5 text-success">
              <span className="size-2.5 rounded-sm bg-success inline-block" />
              Inflow
            </span>
            <span className="flex items-center gap-1.5 text-danger">
              <span className="size-2.5 rounded-sm bg-danger inline-block" />
              Outflow
            </span>
          </div>
        </div>

        <div data-no-swipe="true" className="h-72 w-full">
          {isLoading ? (
            <Skeleton className="h-full w-full rounded-xl" />
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={monthlyBarData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                <XAxis
                  dataKey="name"
                  minTickGap={16}
                  tick={{ fontSize: 11, fill: "var(--muted)" }}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  width={48}
                  tick={{ fontSize: 11, fill: "var(--muted)" }}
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
                <Tooltip content={<CashFlowTooltip primaryCode={primaryCode} />} />
                <Legend
                  verticalAlign="top"
                  align="right"
                  iconType="circle"
                  wrapperStyle={{ fontSize: 12, paddingBottom: 8 }}
                />
                <Bar
                  dataKey="Inflow"
                  fill="var(--success)"
                  radius={[6, 6, 0, 0]}
                  cursor="pointer"
                  onClick={(barData) => {
                    const pt = (barData as { payload?: MonthlyBarPoint } | undefined)?.payload;
                    if (pt?.monthStart && pt?.monthEnd) {
                      router.push(
                        `/transactions?type=deposit&dateAfter=${encodeURIComponent(pt.monthStart)}&dateBefore=${encodeURIComponent(pt.monthEnd)}`,
                      );
                    }
                  }}
                  isAnimationActive
                  animationDuration={800}
                />
                <Bar
                  dataKey="Outflow"
                  fill="var(--danger)"
                  radius={[6, 6, 0, 0]}
                  cursor="pointer"
                  onClick={(barData) => {
                    const pt = (barData as { payload?: MonthlyBarPoint } | undefined)?.payload;
                    if (pt?.monthStart && pt?.monthEnd) {
                      router.push(
                        `/transactions?type=withdrawal&dateAfter=${encodeURIComponent(pt.monthStart)}&dateBefore=${encodeURIComponent(pt.monthEnd)}`,
                      );
                    }
                  }}
                  isAnimationActive
                  animationDuration={800}
                />
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
      </Card>
    </div>
  );
}
