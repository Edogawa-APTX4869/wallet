"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import Decimal from "decimal.js";
import { Globe, Minus, Scale, TrendingDown, TrendingUp } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { ChartDataSet, Resource, Account } from "@/lib/firefly/types";
import { cn, formatMoney, isoDate } from "@/lib/utils";
import { Badge, Card, CardTitle, Skeleton } from "@/components/ui";
import { COLOR_PALETTE, inferAccountDefaultStyle, ResourceIconBadge } from "@/components/resource-icon";
import { getLiabilityRemainingAmount, isLiabilityAccount } from "@/lib/liability-actions";
import {
  buildDailyAssetTrajectory,
  buildNetWorthTrajectory,
  computeBalanceTrend,
  computeChartYDomain,
  computeCurrencyExposure,
} from "./reports-math";

function normaliseChartEntries(ds: ChartDataSet): Array<{ date: string; value: number }> {
  const entries = ds.entries;
  if (!entries) return [];
  if (Array.isArray(entries)) {
    return entries.map((e, i) => ({
      date: (e.date || e.key || String(i)).slice(0, 10),
      value: Number(e.value) || 0,
    }));
  }
  return Object.entries(entries).map(([k, v]) => ({
    date: k.slice(0, 10),
    value: Number(v) || 0,
  }));
}

interface BalanceTooltipProps {
  active?: boolean;
  payload?: Array<{
    value?: number;
    payload?: { balance: number; assets?: number; liabilitiesNet?: number };
  }>;
  label?: string;
  primaryCode: string;
  primaryDecimals: number;
  includeLiabilities: boolean;
}

function BalanceTooltip({
  active,
  payload,
  label,
  primaryCode,
  primaryDecimals,
  includeLiabilities,
}: BalanceTooltipProps) {
  if (!active || !payload || payload.length === 0) return null;
  const pt = payload[0]?.payload;
  const val = payload[0]?.value ?? 0;
  return (
    <div className="rounded-xl border border-border bg-surface px-3 py-2 shadow-lg text-xs flex flex-col gap-1 min-w-[155px]">
      <div className="font-medium text-muted border-b border-border pb-1">{label}</div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-muted">{includeLiabilities ? "Net Worth:" : "Assets:"}</span>
        <span className="font-mono font-semibold text-fg">
          {formatMoney(val, primaryCode, primaryDecimals)}
        </span>
      </div>
      {includeLiabilities && pt?.assets !== undefined && pt?.liabilitiesNet !== undefined && (
        <>
          <div className="flex items-center justify-between gap-3 text-[11px] text-muted">
            <span>Liquid Assets:</span>
            <span className="font-mono">{formatMoney(pt.assets, primaryCode, primaryDecimals)}</span>
          </div>
          <div className="flex items-center justify-between gap-3 text-[11px] text-muted">
            <span>Liabilities Net:</span>
            <span
              className={cn(
                "font-mono",
                pt.liabilitiesNet < 0 ? "text-danger" : "text-success",
              )}
            >
              {pt.liabilitiesNet >= 0 ? "+" : ""}
              {formatMoney(pt.liabilitiesNet, primaryCode, primaryDecimals)}
            </span>
          </div>
        </>
      )}
    </div>
  );
}

export interface BalanceTabProps {
  startDate: string;
  endDate: string;
  priorPeriod: { startDate: string; endDate: string };
  accounts: Resource<Account>[];
  allAccounts?: Resource<Account>[];
  primaryCode: string;
  primaryDecimals: number;
  toPrimary: (amount: string | number | Decimal, code?: string | null) => Decimal;
  selectedAccountIds?: string[];
  isAccountIncluded?: (
    account?: {
      id?: string;
      attributes?: { include_net_worth?: boolean; active?: boolean };
      include_net_worth?: boolean;
    } | null,
    accountId?: string,
  ) => boolean;
}

export function BalanceTab({
  startDate,
  endDate,
  priorPeriod,
  accounts,
  allAccounts = [],
  primaryCode,
  primaryDecimals,
  toPrimary,
  selectedAccountIds = [],
  isAccountIncluded,
}: BalanceTabProps) {
  const todayIso = useMemo(() => isoDate(), []);
  const [includeLiabilitiesInChart, setIncludeLiabilitiesInChart] = useState(false);

  // Query chart datasets for current period
  const currentChartQ = useQuery({
    queryKey: ["reports", "balance-chart", startDate, endDate],
    queryFn: () => api.accountChart(startDate, endDate),
    staleTime: 60_000,
  });

  // Query chart datasets for prior comparison period
  const priorChartQ = useQuery({
    queryKey: ["reports", "balance-chart", priorPeriod.startDate, priorPeriod.endDate],
    queryFn: () => api.accountChart(priorPeriod.startDate, priorPeriod.endDate),
    staleTime: 60_000,
  });

  // Filtered liability accounts eligible for True Net Worth
  const includedLiabilities = useMemo(() => {
    const selectedSet = selectedAccountIds.length > 0 ? new Set(selectedAccountIds) : null;
    return allAccounts.filter((acc) => {
      if (!isLiabilityAccount(acc) || acc.attributes.active === false) return false;
      if (selectedSet) return selectedSet.has(String(acc.id));
      if (isAccountIncluded && !isAccountIncluded(acc, acc.id)) return false;
      if (acc.attributes.include_net_worth === false) return false;
      return true;
    });
  }, [allAccounts, selectedAccountIds, isAccountIncluded]);

  const rangeDays = useMemo(() => {
    const s = Date.parse(`${startDate.slice(0, 10)}T00:00:00Z`);
    const e = Date.parse(`${endDate.slice(0, 10)}T00:00:00Z`);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return 31;
    return Math.round((e - s) / 86_400_000) + 1;
  }, [startDate, endDate]);

  const isShortRange = rangeDays <= 62;

  // Fetch transactions for daily asset balance reconstruction on short/monthly periods
  // (where Firefly III's /chart/account/overview collapses to 1 point) and for True Net Worth.
  const reconstructEnd = endDate > todayIso ? endDate : todayIso;
  const reconstructStart =
    includeLiabilitiesInChart && priorPeriod.startDate < startDate
      ? priorPeriod.startDate
      : startDate;
  const liabilityHistoryTxQ = useQuery({
    queryKey: ["reports", "net-worth-liab-tx", reconstructStart, reconstructEnd],
    enabled: isShortRange || (includeLiabilitiesInChart && includedLiabilities.length > 0),
    queryFn: () => api.transactionsInRange(reconstructStart, reconstructEnd),
    staleTime: 5 * 60_000,
  });

  const accountNamesSet = useMemo(
    () => new Set(accounts.map((a) => a.attributes.name.toLowerCase())),
    [accounts],
  );

  const accountCurrencyByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of allAccounts.length > 0 ? allAccounts : accounts) {
      if (a.attributes.name && a.attributes.currency_code) {
        map.set(a.attributes.name.toLowerCase(), a.attributes.currency_code);
      }
    }
    return map;
  }, [allAccounts, accounts]);

  // Current balance by account and total portfolio balance
  const accountBreakdown = useMemo(() => {
    const rows = accounts.map((acc, idx) => {
      const nativeBalance = new Decimal(acc.attributes.current_balance || 0);
      const primaryBalance = toPrimary(nativeBalance, acc.attributes.currency_code);
      const style = inferAccountDefaultStyle(acc.attributes, idx);
      return {
        id: acc.id,
        name: acc.attributes.name,
        currencyCode: acc.attributes.currency_code || primaryCode,
        currencySymbol: acc.attributes.currency_symbol || "",
        decimals: acc.attributes.currency_decimal_places ?? 2,
        nativeBalance,
        primaryBalance,
        color: style.color,
        icon: style.icon,
      };
    });

    const portfolioTotal = rows.reduce(
      (acc, r) => (r.primaryBalance.gt(0) ? acc.plus(r.primaryBalance) : acc),
      new Decimal(0),
    );

    const items = rows.map((r) => {
      const sharePct =
        portfolioTotal.gt(0) && r.primaryBalance.gt(0)
          ? r.primaryBalance.div(portfolioTotal).mul(100).toDecimalPlaces(1).toNumber()
          : 0;
      return { ...r, sharePct };
    });

    items.sort((a, b) =>
      b.primaryBalance.gt(a.primaryBalance) ? 1 : b.primaryBalance.lt(a.primaryBalance) ? -1 : 0,
    );

    return {
      portfolioTotal,
      items,
    };
  }, [accounts, primaryCode, toPrimary]);

  // Multi-currency portfolio exposure & +/-5% FX sensitivity
  const currencyExposure = useMemo(
    () =>
      computeCurrencyExposure({
        accounts,
        primaryCode,
        toPrimary,
      }),
    [accounts, primaryCode, toPrimary],
  );

  // Liability receivables ('Owed to me') vs debts ('I owe') for True Net Worth
  const netWorthSummary = useMemo(() => {
    let debtIOwe = new Decimal(0);
    let owedToMe = new Decimal(0);

    for (const acc of includedLiabilities) {
      const remainingNative = getLiabilityRemainingAmount(acc);
      if (remainingNative.lte(0)) continue;
      const remainingPrimary = toPrimary(remainingNative, acc.attributes.currency_code);

      if (acc.attributes.liability_direction === "credit") {
        owedToMe = owedToMe.plus(remainingPrimary);
      } else {
        debtIOwe = debtIOwe.plus(remainingPrimary);
      }
    }

    const trueNetWorth = accountBreakdown.portfolioTotal.plus(owedToMe).minus(debtIOwe);
    const hasLiabilities = debtIOwe.gt(0) || owedToMe.gt(0);

    return {
      liquidAssets: accountBreakdown.portfolioTotal,
      debtIOwe,
      owedToMe,
      trueNetWorth,
      hasLiabilities,
    };
  }, [includedLiabilities, toPrimary, accountBreakdown.portfolioTotal]);

  // Transform current period chart datasets into primary-currency timeline points
  const rawAssetChartPoints = useMemo(() => {
    const sets = currentChartQ.data ?? [];
    const filteredSets = sets.filter((s) => accountNamesSet.has((s.label || "").toLowerCase()));
    const effectiveSets = filteredSets.length > 0 ? filteredSets : sets;

    const byDate = new Map<string, number>();
    for (const ds of effectiveSets) {
      const dsCurrency =
        ds.currency_code || accountCurrencyByName.get((ds.label || "").toLowerCase()) || primaryCode;
      for (const pt of normaliseChartEntries(ds)) {
        const primaryVal = toPrimary(pt.value, dsCurrency).toNumber();
        byDate.set(pt.date, (byDate.get(pt.date) ?? 0) + primaryVal);
      }
    }

    const sorted = [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b));
    return sorted.map(([fullDate, balance]) => ({
      fullDate,
      displayDate: fullDate.slice(5),
      balance: Math.round(balance * 100) / 100,
    }));
  }, [currentChartQ.data, accountNamesSet, accountCurrencyByName, primaryCode, toPrimary]);

  const dailyAssetPoints = useMemo(() => {
    if (!isShortRange || !liabilityHistoryTxQ.data || accounts.length === 0) return [];
    return buildDailyAssetTrajectory({
      accounts,
      transactions: liabilityHistoryTxQ.data,
      startDate,
      endDate,
      todayIso,
      toPrimary,
    });
  }, [isShortRange, liabilityHistoryTxQ.data, accounts, startDate, endDate, todayIso, toPrimary]);

  const isDailyView = dailyAssetPoints.length > 1 && (isShortRange || rawAssetChartPoints.length <= 2);
  const assetChartPoints = isDailyView ? dailyAssetPoints : rawAssetChartPoints;

  // Prior period asset chart timeline points
  const priorAssetPoints = useMemo(() => {
    const sets = priorChartQ.data ?? [];
    const filteredSets = sets.filter((s) => accountNamesSet.has((s.label || "").toLowerCase()));
    const effectiveSets = filteredSets.length > 0 ? filteredSets : sets;

    const byDate = new Map<string, number>();
    for (const ds of effectiveSets) {
      const dsCurrency =
        ds.currency_code || accountCurrencyByName.get((ds.label || "").toLowerCase()) || primaryCode;
      for (const pt of normaliseChartEntries(ds)) {
        const primaryVal = toPrimary(pt.value, dsCurrency).toNumber();
        byDate.set(pt.date, (byDate.get(pt.date) ?? 0) + primaryVal);
      }
    }

    return [...byDate.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([fullDate, balance]) => ({
        fullDate,
        displayDate: fullDate.slice(5),
        balance: Math.round(balance * 100) / 100,
      }));
  }, [priorChartQ.data, accountNamesSet, accountCurrencyByName, primaryCode, toPrimary]);

  // Active plotted series (either Liquid Assets or True Net Worth trajectory)
  const chartPoints = useMemo(() => {
    if (!includeLiabilitiesInChart || !netWorthSummary.hasLiabilities) {
      return assetChartPoints;
    }
    const nw = buildNetWorthTrajectory({
      assetSeries: assetChartPoints,
      liabilityAccounts: includedLiabilities,
      liabilityChartSets: currentChartQ.data ?? [],
      transactions: liabilityHistoryTxQ.data ?? [],
      todayIso,
      toPrimary,
    });
    return nw.map((pt) => ({
      fullDate: pt.fullDate,
      displayDate: pt.displayDate,
      balance: pt.netWorth,
      assets: pt.assets,
      liabilitiesNet: pt.liabilitiesNet,
    }));
  }, [
    includeLiabilitiesInChart,
    netWorthSummary.hasLiabilities,
    assetChartPoints,
    includedLiabilities,
    currentChartQ.data,
    liabilityHistoryTxQ.data,
    todayIso,
    toPrimary,
  ]);

  const priorChartEndBalance = useMemo(() => {
    if (priorAssetPoints.length === 0) return null;
    if (!includeLiabilitiesInChart || !netWorthSummary.hasLiabilities) {
      return priorAssetPoints[priorAssetPoints.length - 1].balance;
    }
    const priorNw = buildNetWorthTrajectory({
      assetSeries: [priorAssetPoints[priorAssetPoints.length - 1]],
      liabilityAccounts: includedLiabilities,
      liabilityChartSets: priorChartQ.data ?? [],
      transactions: liabilityHistoryTxQ.data ?? [],
      todayIso,
      toPrimary,
    });
    return priorNw[0]?.netWorth ?? null;
  }, [
    priorAssetPoints,
    includeLiabilitiesInChart,
    netWorthSummary.hasLiabilities,
    includedLiabilities,
    priorChartQ.data,
    liabilityHistoryTxQ.data,
    todayIso,
    toPrimary,
  ]);

  // Trend calculation vs past period
  const trendResult = useMemo(() => {
    const currentTotal =
      chartPoints.length > 0
        ? chartPoints[chartPoints.length - 1].balance
        : includeLiabilitiesInChart
          ? netWorthSummary.trueNetWorth
          : accountBreakdown.portfolioTotal;

    let previousTotal: Decimal | number = 0;
    if (priorChartEndBalance !== null) {
      previousTotal = priorChartEndBalance;
    } else if (chartPoints.length > 0) {
      previousTotal = chartPoints[0].balance;
    }

    return computeBalanceTrend({ currentTotal, previousTotal });
  }, [
    chartPoints,
    priorChartEndBalance,
    includeLiabilitiesInChart,
    netWorthSummary.trueNetWorth,
    accountBreakdown.portfolioTotal,
  ]);

  const periodSummary = useMemo(() => {
    if (chartPoints.length === 0) return null;
    const startPt = chartPoints[0];
    const endPt = chartPoints[chartPoints.length - 1];
    let highPt = startPt;
    let lowPt = startPt;
    for (const pt of chartPoints) {
      if (pt.balance > highPt.balance) highPt = pt;
      if (pt.balance < lowPt.balance) lowPt = pt;
    }
    const delta = new Decimal(endPt.balance).minus(startPt.balance);
    return { startPt, endPt, highPt, lowPt, delta };
  }, [chartPoints]);

  const yDomain = useMemo(
    () => computeChartYDomain(chartPoints.map((pt) => pt.balance)),
    [chartPoints],
  );

  const isLoading =
    currentChartQ.isLoading ||
    priorChartQ.isLoading ||
    ((isShortRange || includeLiabilitiesInChart) && liabilityHistoryTxQ.isLoading);

  return (
    <div className="flex flex-col gap-5">
      {/* Balance Trend Card ('Do I have more money than before?') */}
      <Card className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle>Balance Trend &amp; Net Worth</CardTitle>
              {isDailyView && (
                <Badge tone="primary" className="text-[10px] font-semibold">
                  Daily view
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted">
              Do I have more money than before? Multi-currency FX-normalized trajectory across active accounts.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {netWorthSummary.hasLiabilities && (
              <button
                type="button"
                data-compact-control="true"
                onClick={() => setIncludeLiabilitiesInChart((v) => !v)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition cursor-pointer",
                  includeLiabilitiesInChart
                    ? "border-primary bg-primary-soft text-primary"
                    : "border-border bg-surface-2 text-muted hover:text-fg",
                )}
              >
                <Scale className="size-3.5" aria-hidden />
                <span>
                  {includeLiabilitiesInChart
                    ? "Chart: True Net Worth"
                    : "Include liabilities (Net Worth)"}
                </span>
              </button>
            )}

            <Badge
              tone={
                trendResult.trend === "up"
                  ? "success"
                  : trendResult.trend === "down"
                    ? "danger"
                    : "neutral"
              }
              className="text-xs font-semibold px-2.5 py-1"
            >
              {trendResult.trend === "up" && <TrendingUp className="size-3.5" />}
              {trendResult.trend === "down" && <TrendingDown className="size-3.5" />}
              {trendResult.trend === "flat" && <Minus className="size-3.5" />}
              <span>
                {trendResult.percentageChange >= 0 ? "+" : ""}
                {trendResult.percentageChange}% vs past period
              </span>
            </Badge>

            <span className="text-xs font-mono tabular text-muted">
              ({trendResult.difference.gte(0) ? "+" : ""}
              {formatMoney(trendResult.difference.toString(), primaryCode, primaryDecimals)})
            </span>
          </div>
        </div>

        {/* Headline True Net Worth & Asset Breakdown */}
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="min-w-0 break-words text-2xl font-bold tracking-tight text-fg sm:text-3xl">
              {formatMoney(
                (netWorthSummary.hasLiabilities
                  ? netWorthSummary.trueNetWorth
                  : accountBreakdown.portfolioTotal
                ).toFixed(primaryDecimals),
                primaryCode,
                primaryDecimals,
              )}
            </span>
            <span className="text-xs text-muted">
              {netWorthSummary.hasLiabilities
                ? "true net worth (assets + owed to me − debt)"
                : "total asset balance"}
            </span>
          </div>

          {netWorthSummary.hasLiabilities && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Badge tone="neutral" className="max-w-full flex-wrap">
                Liquid Assets:{" "}
                <span className="font-mono font-semibold">
                  {formatMoney(
                    netWorthSummary.liquidAssets.toFixed(primaryDecimals),
                    primaryCode,
                    primaryDecimals,
                  )}
                </span>
              </Badge>
              {netWorthSummary.owedToMe.gt(0) && (
                <Badge tone="success" className="max-w-full flex-wrap">
                  + Owed to Me:{" "}
                  <span className="font-mono font-semibold">
                    {formatMoney(
                      netWorthSummary.owedToMe.toFixed(primaryDecimals),
                      primaryCode,
                      primaryDecimals,
                    )}
                  </span>
                </Badge>
              )}
              {netWorthSummary.debtIOwe.gt(0) && (
                <Badge tone="danger" className="max-w-full flex-wrap">
                  − Debt I Owe:{" "}
                  <span className="font-mono font-semibold">
                    {formatMoney(
                      netWorthSummary.debtIOwe.toFixed(primaryDecimals),
                      primaryCode,
                      primaryDecimals,
                    )}
                  </span>
                </Badge>
              )}
            </div>
          )}

          {/* Period Highlights Strip (Start -> Latest, High, Low) */}
          {!isLoading && periodSummary && chartPoints.length > 1 && (
            <div className="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div className="min-w-0 rounded-xl border border-border/70 bg-surface-2/40 px-3 py-2">
                <p className="truncate text-[10px] font-semibold uppercase tracking-wider text-muted">
                  Start ({periodSummary.startPt.displayDate})
                </p>
                <p className="mt-0.5 truncate font-mono text-xs sm:text-sm font-semibold text-fg tabular">
                  {formatMoney(periodSummary.startPt.balance, primaryCode, primaryDecimals)}
                </p>
              </div>
              <div className="min-w-0 rounded-xl border border-border/70 bg-surface-2/40 px-3 py-2">
                <p className="truncate text-[10px] font-semibold uppercase tracking-wider text-muted">
                  In-Period Change
                </p>
                <p
                  className={cn(
                    "mt-0.5 truncate font-mono text-xs sm:text-sm font-semibold tabular",
                    periodSummary.delta.gt(0)
                      ? "text-success"
                      : periodSummary.delta.lt(0)
                        ? "text-danger"
                        : "text-fg",
                  )}
                >
                  {periodSummary.delta.gt(0) ? "+" : ""}
                  {formatMoney(periodSummary.delta.toString(), primaryCode, primaryDecimals)}
                </p>
              </div>
              <div className="min-w-0 rounded-xl border border-border/70 bg-surface-2/40 px-3 py-2">
                <p className="truncate text-[10px] font-semibold uppercase tracking-wider text-muted">
                  Period High ({periodSummary.highPt.displayDate})
                </p>
                <p className="mt-0.5 truncate font-mono text-xs sm:text-sm font-semibold text-success tabular">
                  {formatMoney(periodSummary.highPt.balance, primaryCode, primaryDecimals)}
                </p>
              </div>
              <div className="min-w-0 rounded-xl border border-border/70 bg-surface-2/40 px-3 py-2">
                <p className="truncate text-[10px] font-semibold uppercase tracking-wider text-muted">
                  Period Low ({periodSummary.lowPt.displayDate})
                </p>
                <p className="mt-0.5 truncate font-mono text-xs sm:text-sm font-semibold text-danger tabular">
                  {formatMoney(periodSummary.lowPt.balance, primaryCode, primaryDecimals)}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Recharts spline Area Chart */}
        <div data-no-swipe="true" className="h-72 w-full">
          {isLoading ? (
            <Skeleton className="h-full w-full rounded-xl" />
          ) : chartPoints.length === 0 ? (
            <div className="flex h-full items-center justify-center text-sm text-muted">
              No balance trend data available for this range.
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartPoints} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                <defs>
                  <linearGradient id="balanceTrendGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="var(--primary)" stopOpacity={0.45} />
                    <stop offset="95%" stopColor="var(--primary)" stopOpacity={0.0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                <XAxis
                  dataKey="displayDate"
                  minTickGap={24}
                  tick={{ fontSize: 11, fill: "var(--muted)" }}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  width={52}
                  domain={yDomain ?? ["auto", "auto"]}
                  tick={{ fontSize: 11, fill: "var(--muted)" }}
                  axisLine={false}
                  tickLine={false}
                  tickFormatter={(val) => {
                    const n = Number(val);
                    if (!Number.isFinite(n)) return "";
                    const abs = Math.abs(n);
                    if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
                    if (abs >= 1_000) return `${(n / 1_000).toFixed(abs >= 10_000 ? 0 : 2)}k`;
                    return String(Math.round(n));
                  }}
                />
                <Tooltip
                  content={
                    <BalanceTooltip
                      primaryCode={primaryCode}
                      primaryDecimals={primaryDecimals}
                      includeLiabilities={includeLiabilitiesInChart && netWorthSummary.hasLiabilities}
                    />
                  }
                  cursor={{ stroke: "var(--primary)", strokeWidth: 1.5, strokeDasharray: "3 3" }}
                />
                <Area
                  type="monotone"
                  dataKey="balance"
                  stroke="var(--primary)"
                  strokeWidth={2.5}
                  fill="url(#balanceTrendGrad)"
                  isAnimationActive
                  animationDuration={600}
                  animationEasing="ease-out"
                />
              </AreaChart>
            </ResponsiveContainer>
          )}
        </div>
      </Card>

      {/* Currency Exposure & FX Sensitivity Card */}
      {currencyExposure.rows.length > 0 && (
        <Card className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
            <div>
              <CardTitle>Currency Exposure &amp; FX Sensitivity</CardTitle>
              <p className="text-xs text-muted">
                Asset allocation by currency and primary-currency impact of a ±5% exchange-rate move.
              </p>
            </div>
            <Badge tone={currencyExposure.foreignSharePct > 0 ? "primary" : "neutral"} className="text-xs">
              <Globe className="size-3.5" aria-hidden />
              <span>
                {currencyExposure.rows.length} currenc{currencyExposure.rows.length === 1 ? "y" : "ies"}
                {currencyExposure.foreignSharePct > 0
                  ? ` · ${currencyExposure.foreignSharePct}% FX`
                  : " · 100% home"}
              </span>
            </Badge>
          </div>

          {/* Stacked Currency Proportion Bar */}
          {currencyExposure.rows.length > 1 && (
            <div className="flex h-3 w-full overflow-hidden rounded-full bg-surface-2">
              {currencyExposure.rows.map((row, idx) => (
                <div
                  key={row.code}
                  className="h-full transition-all duration-500"
                  style={{
                    width: `${Math.max(0, row.sharePct)}%`,
                    backgroundColor: COLOR_PALETTE[idx % COLOR_PALETTE.length],
                  }}
                  title={`${row.code}: ${row.sharePct}%`}
                />
              ))}
            </div>
          )}

          <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-3">
            {currencyExposure.rows.map((row, idx) => (
              <div
                key={row.code}
                className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-border/70 bg-surface-2/40 p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className="size-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: COLOR_PALETTE[idx % COLOR_PALETTE.length] }}
                    />
                    <span className="truncate text-sm font-bold text-fg">{row.code}</span>
                    {row.isPrimary && (
                      <Badge tone="primary" className="hidden text-[10px] sm:inline-flex">
                        Primary
                      </Badge>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-xs font-semibold text-muted">{row.sharePct}%</span>
                </div>
                <div className="truncate font-mono text-sm font-bold text-fg">
                  {formatMoney(
                    row.nativeTotal.toFixed(row.decimals),
                    row.code,
                    row.decimals,
                    row.symbol,
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] text-muted">
                  <span>
                    {row.accountCount} account{row.accountCount === 1 ? "" : "s"}
                  </span>
                  {!row.isPrimary ? (
                    <span className="truncate font-mono">
                      ±5%: ±
                      {formatMoney(
                        row.fxSensitivity5Pct.toFixed(primaryDecimals),
                        primaryCode,
                        primaryDecimals,
                      )}
                    </span>
                  ) : (
                    <span>No FX risk</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Balance by Accounts Proportional Bars Card */}
      <Card className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
          <div className="min-w-0">
            <CardTitle>Balance by Accounts</CardTitle>
            <p className="text-xs text-muted">
              Proportional distribution across {accounts.length} asset account
              {accounts.length === 1 ? "" : "s"}.
            </p>
          </div>
          <div className="shrink-0 text-right">
            <span className="text-xs text-muted block">Portfolio</span>
            <span className="font-mono text-sm font-bold text-fg">
              {formatMoney(
                accountBreakdown.portfolioTotal.toFixed(primaryDecimals),
                primaryCode,
                primaryDecimals,
              )}
            </span>
          </div>
        </div>

        {accountBreakdown.items.length === 0 ? (
          <div className="py-8 text-center text-sm text-muted">
            No active asset accounts found in current filter.
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {accountBreakdown.items.map((item) => (
              <div
                key={item.id}
                className="flex flex-col gap-1.5 rounded-xl border border-border/70 bg-surface-2/40 p-3 transition-colors hover:bg-surface-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <ResourceIconBadge
                      entityType="account"
                      entityId={item.id}
                      defaultIcon={item.icon}
                      defaultColor={item.color}
                      size="sm"
                    />
                    <div className="truncate">
                      <span className="text-sm font-semibold text-fg block truncate">
                        {item.name}
                      </span>
                      <span className="text-[11px] text-muted">{item.currencyCode}</span>
                    </div>
                  </div>

                  <div className="text-right shrink-0">
                    <div className="font-mono text-sm font-bold text-fg">
                      {formatMoney(
                        item.nativeBalance.toFixed(item.decimals),
                        item.currencyCode,
                        item.decimals,
                        item.currencySymbol,
                      )}
                    </div>
                    {item.currencyCode !== primaryCode && (
                      <div className="font-mono text-[11px] text-muted">
                        ≈{" "}
                        {formatMoney(
                          item.primaryBalance.toFixed(primaryDecimals),
                          primaryCode,
                          primaryDecimals,
                        )}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-3 pt-1">
                  <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface-2 border border-border/40">
                    <div
                      className="h-full rounded-full transition-all duration-500 ease-out"
                      style={{
                        width: `${Math.max(0, Math.min(100, item.sharePct))}%`,
                        backgroundColor: item.color || "var(--primary)",
                      }}
                    />
                  </div>
                  <span className="w-12 text-right font-mono text-xs font-semibold text-muted">
                    {item.sharePct}%
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
