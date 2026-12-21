"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useId, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import Decimal from "decimal.js";
import {
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  ArrowLeft,
  BarChart3,
  Calendar,
  Download,
  Filter,
  Flame,
  PiggyBank,
  Plus,
  PlusCircle,
  Receipt,
  RotateCcw,
  Search,
  Settings2,
  Store,
  TrendingDown,
  TrendingUp,
  Wallet,
  X,
} from "lucide-react";
import { api } from "@/lib/firefly/api";
import {
  computeLinkedBillsPeriodBreakdown,
  resolveEffectiveBillBudgetMap,
} from "@/lib/bill-budget-links";
import { budgetProgressTone } from "@/lib/progress-colors";
import { useUndoableDeleteTransaction } from "@/lib/use-undoable-delete";
import { buildTransactionsCsv, downloadTextFile } from "@/lib/transaction-tools";
import type {
  Budget,
  BudgetLimit,
  Resource,
  TransactionGroup,
  TransactionSplit,
} from "@/lib/firefly/types";
import {
  convertSplitAmountToCurrency,
  paddedBudgetLimitRange,
  resolveBudgetPeriodRow,
  type BudgetPeriodRow,
  type CurrencyRateMap,
} from "@/lib/budget-periods";
import {
  computeBudgetBurnDownSeries,
  computeBudgetPace,
} from "@/lib/budget-analytics";
import {
  categoriesForBudget,
  resolveEffectiveCategoryBudgetMap,
} from "@/lib/category-budget-links";
import type { DashboardPreferences } from "@/lib/dashboard-cards";
import {
  formatDate,
  formatDirectPeriodLabel,
  getPresetDateRange,
  parseDate,
  resolvePresetForDateRange,
  stepPeriod,
  type PeriodPreset,
} from "@/lib/filter-presets";
import { useAccounts, useCurrencies, usePrimaryCurrency, useRatesToPrimary } from "@/lib/hooks";
import { mergePendingTransactionsIntoGroups } from "@/lib/offline-store";
import { companionFetch, useOfflineSync } from "@/lib/offline-sync";
import { BudgetAdjustModal } from "@/components/budget-adjust-modal";
import { BudgetConfigModal } from "@/components/budget-config-modal";
import { CategoryCascadeSelect } from "@/components/category-cascade";
import { DirectPeriodControl } from "@/components/direct-period-picker";
import { EditTransactionModal } from "@/components/edit-transaction-modal";
import { ResourceIconBadge } from "@/components/resource-icon";
import { TransactionRow } from "@/components/transaction-row";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBox,
  Field,
  Input,
  Money,
  PageHeader,
  Progress,
  Select,
  Skeleton,
} from "@/components/ui";
import { useToast } from "@/components/providers";
import { cn, extractLocalDate, isoDate, monthRange } from "@/lib/utils";

export type BudgetAnalysisPeriod = "all" | PeriodPreset;

export interface BudgetTxFilters {
  text: string;
  accountId: string;
  category: string;
  payee: string;
  tag: string;
  amountMore: string;
  amountLess: string;
}

export const EMPTY_BUDGET_TX_FILTERS: BudgetTxFilters = {
  text: "",
  accountId: "",
  category: "",
  payee: "",
  tag: "",
  amountMore: "",
  amountLess: "",
};

export interface BudgetMonthPoint {
  monthKey: string;
  shortLabel: string;
  fullLabel: string;
  start: string;
  end: string;
  limit: Decimal;
  spent: Decimal;
  remaining: Decimal;
  txCount: number;
  utilizationPct: number;
  isOverBudget: boolean;
}

export interface BudgetDimensionItem {
  key: string;
  label: string;
  amount: Decimal;
  count: number;
  sharePct: number;
}

export interface BudgetFilteredAnalysis {
  filteredGroups: Array<Resource<TransactionGroup>>;
  totalSpent: Decimal;
  txCount: number;
  avgExpense: Decimal;
  maxExpense: { amount: Decimal; description: string; date: string } | null;
  byCategory: BudgetDimensionItem[];
  byAccount: BudgetDimensionItem[];
  byPayee: BudgetDimensionItem[];
  dailySections: Array<{
    key: string;
    label: string;
    daySpent: Decimal;
    items: Array<Resource<TransactionGroup>>;
  }>;
}

export function resolveSplitAmountInBudgetCurrency(
  split: TransactionSplit,
  budgetCurrencyCode: string,
  ratesToPrimary?: CurrencyRateMap,
  primaryCode?: string | null,
): Decimal {
  return convertSplitAmountToCurrency(split, budgetCurrencyCode, ratesToPrimary, primaryCode);
}

export function splitBelongsToBudget(
  split: TransactionSplit,
  budgetId: string,
  budgetName?: string | null,
): boolean {
  if (split.type !== "withdrawal") return false;
  if (
    split.budget_id !== undefined &&
    split.budget_id !== null &&
    String(split.budget_id) !== "" &&
    String(split.budget_id) === String(budgetId)
  ) {
    return true;
  }
  if (budgetName && split.budget_name) {
    return split.budget_name.trim().toLowerCase() === budgetName.trim().toLowerCase();
  }
  return false;
}

/**
 * Builds a 12-month historical series (`oldest -> newest`) for a single budget,
 * accurately resolving both monthly and weekly/sub-period limits + actual transaction spend.
 */
export function buildMonthlyBudgetHistory(params: {
  budget: Resource<Budget>;
  limits: Array<Resource<BudgetLimit>>;
  transactions: Array<Resource<TransactionGroup>>;
  anchorDateIso?: string;
  monthCount?: number;
  defaultCode: string;
  defaultDecimals?: number;
  currencyDecimalsByCode?: Record<string, number>;
  ratesToPrimary?: CurrencyRateMap;
  primaryCode?: string | null;
}): BudgetMonthPoint[] {
  const {
    budget,
    limits,
    transactions,
    anchorDateIso = isoDate(),
    monthCount = 12,
    defaultCode,
    defaultDecimals,
    currencyDecimalsByCode,
    ratesToPrimary,
    primaryCode,
  } = params;

  const anchor = parseDate(anchorDateIso);
  // Strip single-range `spent` from the budget resource so `resolveBudgetPeriodRow` derives each month cleanly from `limits` + `transactions`
  const cleanBudget: Resource<Budget> = {
    ...budget,
    attributes: {
      ...budget.attributes,
      spent: [],
    },
  };

  const points: BudgetMonthPoint[] = [];

  for (let offset = -(monthCount - 1); offset <= 0; offset++) {
    const mStartObj = new Date(anchor.getFullYear(), anchor.getMonth() + offset, 1);
    const mEndObj = new Date(anchor.getFullYear(), anchor.getMonth() + offset + 1, 0);
    const start = formatDate(mStartObj);
    const end = formatDate(mEndObj);
    const monthKey = start.slice(0, 7);
    const shortLabel = mStartObj.toLocaleDateString("en-US", {
      month: "short",
      year: "2-digit",
    });
    const fullLabel = mStartObj.toLocaleDateString("en-US", {
      month: "long",
      year: "numeric",
    });

    const row = resolveBudgetPeriodRow({
      budget: cleanBudget,
      limits,
      rangeStart: start,
      rangeEnd: end,
      today: anchorDateIso,
      defaultCode,
      defaultDecimals,
      currencyDecimalsByCode,
      transactions,
      ratesToPrimary,
      primaryCode: primaryCode ?? defaultCode,
    });

    // Compute exact in-month spend & count from transactions directly so months without explicit limits still show exact spend!
    let directSpent = new Decimal(0);
    let txCount = 0;
    for (const g of transactions) {
      let groupMatched = false;
      for (const s of g.attributes.transactions || []) {
        if (!splitBelongsToBudget(s, budget.id, budget.attributes.name)) continue;
        const ymd = /^\d{4}-\d{2}-\d{2}/.test(s.date || "")
          ? s.date.slice(0, 10)
          : extractLocalDate(s.date);
        if (ymd < start || ymd > end) continue;
        directSpent = directSpent.plus(
          resolveSplitAmountInBudgetCurrency(s, row.code, ratesToPrimary, primaryCode ?? defaultCode),
        );
        groupMatched = true;
      }
      if (groupMatched) txCount++;
    }

    const effectiveLimit = row.monthLimit ?? row.limit;
    const effectiveSpent = Decimal.max(directSpent, row.monthSpent ?? new Decimal(0));
    const remaining = effectiveLimit.minus(effectiveSpent);
    const utilizationPct = effectiveLimit.gt(0)
      ? effectiveSpent.div(effectiveLimit).mul(100).toNumber()
      : 0;

    points.push({
      monthKey,
      shortLabel,
      fullLabel,
      start,
      end,
      limit: effectiveLimit,
      spent: effectiveSpent,
      remaining,
      txCount,
      utilizationPct,
      isOverBudget: effectiveLimit.gt(0) && effectiveSpent.gt(effectiveLimit),
    });
  }

  return points;
}

function matchesCategoryPrefix(categoryName: string | null | undefined, filterVal: string): boolean {
  const needle = filterVal.trim().toLowerCase();
  if (!needle) return true;
  const actual = (categoryName || "").trim().toLowerCase();
  if (!actual) return false;
  if (actual === needle) return true;
  if (!needle.includes(":")) {
    return actual.startsWith(`${needle}:`) || actual.split(":")[0]?.trim() === needle;
  }
  return false;
}

function formatDayHeader(ymd: string, todayIso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return "Recent";
  const dt = parseDate(ymd);
  const label = dt.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  if (ymd === todayIso) return `Today · ${label}`;
  const yest = formatDate(new Date(parseDate(todayIso).getFullYear(), parseDate(todayIso).getMonth(), parseDate(todayIso).getDate() - 1));
  if (ymd === yest) return `Yesterday · ${label}`;
  return label;
}

export function hasActiveBudgetTxFilters(f: BudgetTxFilters): boolean {
  return Boolean(
    f.text.trim() ||
      f.accountId.trim() ||
      f.category.trim() ||
      f.payee.trim() ||
      f.tag.trim() ||
      f.amountMore.trim() ||
      f.amountLess.trim(),
  );
}

export function analyzeAndFilterBudgetTransactions(params: {
  groups: Array<Resource<TransactionGroup>>;
  budgetId: string;
  budgetName?: string | null;
  budgetCurrencyCode: string;
  startDate?: string;
  endDate?: string;
  filters: BudgetTxFilters;
  todayIso?: string;
  ratesToPrimary?: CurrencyRateMap;
  primaryCode?: string | null;
}): BudgetFilteredAnalysis {
  const {
    groups,
    budgetId,
    budgetName,
    budgetCurrencyCode,
    startDate,
    endDate,
    filters,
    todayIso = isoDate(),
    ratesToPrimary,
    primaryCode,
  } = params;

  const qLower = filters.text.trim().toLowerCase();
  const payeeLower = filters.payee.trim().toLowerCase();
  const minDec = (() => {
    if (!filters.amountMore.trim()) return null;
    try {
      return new Decimal(filters.amountMore.trim()).abs();
    } catch {
      return null;
    }
  })();
  const maxDec = (() => {
    if (!filters.amountLess.trim()) return null;
    try {
      return new Decimal(filters.amountLess.trim()).abs();
    } catch {
      return null;
    }
  })();

  const filteredGroups: Array<Resource<TransactionGroup>> = [];
  let totalSpent = new Decimal(0);
  let maxExpense: { amount: Decimal; description: string; date: string } | null = null;

  const catTotals = new Map<string, { label: string; amount: Decimal; count: number }>();
  const accTotals = new Map<string, { label: string; amount: Decimal; count: number }>();
  const payeeTotals = new Map<string, { label: string; amount: Decimal; count: number }>();
  const dayMap = new Map<
    string,
    { key: string; label: string; daySpent: Decimal; items: Array<Resource<TransactionGroup>> }
  >();

  for (const g of groups) {
    const splits = g.attributes.transactions || [];
    const matchingSplits = splits.filter((s) => {
      if (!splitBelongsToBudget(s, budgetId, budgetName)) return false;
      const ymd = /^\d{4}-\d{2}-\d{2}/.test(s.date || "")
        ? s.date.slice(0, 10)
        : extractLocalDate(s.date);
      if (startDate && ymd && ymd < startDate) return false;
      if (endDate && ymd && ymd > endDate) return false;

      if (filters.accountId && String(s.source_id || "") !== filters.accountId) return false;
      if (!matchesCategoryPrefix(s.category_name, filters.category)) return false;
      if (payeeLower && !(s.destination_name || "").toLowerCase().includes(payeeLower)) {
        return false;
      }
      if (filters.tag.trim()) {
        if (filters.tag === "__none__") {
          if (s.tags && s.tags.length > 0) return false;
        } else {
          const tLower = filters.tag.trim().toLowerCase();
          if (!(s.tags ?? []).some((t) => t.trim().toLowerCase() === tLower)) return false;
        }
      }

      const amt = resolveSplitAmountInBudgetCurrency(
        s,
        budgetCurrencyCode,
        ratesToPrimary,
        primaryCode,
      );
      if (minDec && amt.lt(minDec)) return false;
      if (maxDec && amt.gt(maxDec)) return false;

      if (qLower) {
        const hay = [
          g.attributes.group_title ?? "",
          s.description ?? "",
          s.source_name ?? "",
          s.destination_name ?? "",
          s.category_name ?? "",
          s.notes ?? "",
          s.amount ?? "",
          ...(s.tags ?? []),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(qLower)) return false;
      }

      return true;
    });

    if (matchingSplits.length === 0) continue;
    filteredGroups.push(g);

    let groupBudgetSum = new Decimal(0);
    for (const s of matchingSplits) {
      const amt = resolveSplitAmountInBudgetCurrency(
        s,
        budgetCurrencyCode,
        ratesToPrimary,
        primaryCode,
      );
      totalSpent = totalSpent.plus(amt);
      groupBudgetSum = groupBudgetSum.plus(amt);

      if (!maxExpense || amt.gt(maxExpense.amount)) {
        maxExpense = {
          amount: amt,
          description: s.description || g.attributes.group_title || "Expense",
          date: (s.date || "").slice(0, 10),
        };
      }

      const catLabel = (s.category_name || "").trim() || "Uncategorized";
      const prevCat = catTotals.get(catLabel) ?? { label: catLabel, amount: new Decimal(0), count: 0 };
      catTotals.set(catLabel, {
        label: catLabel,
        amount: prevCat.amount.plus(amt),
        count: prevCat.count + 1,
      });

      const accKey = String(s.source_id || s.source_name || "unknown");
      const accLabel = (s.source_name || "").trim() || "Unknown account";
      const prevAcc = accTotals.get(accKey) ?? { label: accLabel, amount: new Decimal(0), count: 0 };
      accTotals.set(accKey, {
        label: accLabel,
        amount: prevAcc.amount.plus(amt),
        count: prevAcc.count + 1,
      });

      const payeeLabel = (s.destination_name || "").trim() || "Unknown payee";
      const prevPayee = payeeTotals.get(payeeLabel) ?? {
        label: payeeLabel,
        amount: new Decimal(0),
        count: 0,
      };
      payeeTotals.set(payeeLabel, {
        label: payeeLabel,
        amount: prevPayee.amount.plus(amt),
        count: prevPayee.count + 1,
      });
    }

    const firstDate = (matchingSplits[0]?.date || "").slice(0, 10) || "unknown";
    let daySec = dayMap.get(firstDate);
    if (!daySec) {
      daySec = {
        key: firstDate,
        label: formatDayHeader(firstDate, todayIso),
        daySpent: new Decimal(0),
        items: [],
      };
      dayMap.set(firstDate, daySec);
    }
    daySec.daySpent = daySec.daySpent.plus(groupBudgetSum);
    daySec.items.push(g);
  }

  const toRankedDimensions = (
    map: Map<string, { label: string; amount: Decimal; count: number }>,
  ): BudgetDimensionItem[] =>
    [...map.entries()]
      .map(([key, v]) => ({
        key,
        label: v.label,
        amount: v.amount,
        count: v.count,
        sharePct: totalSpent.gt(0) ? v.amount.div(totalSpent).mul(100).toNumber() : 0,
      }))
      .sort((a, b) => b.amount.comparedTo(a.amount));

  const txCount = filteredGroups.length;
  const avgExpense = txCount > 0 ? totalSpent.div(txCount) : new Decimal(0);

  return {
    filteredGroups,
    totalSpent,
    txCount,
    avgExpense,
    maxExpense,
    byCategory: toRankedDimensions(catTotals),
    byAccount: toRankedDimensions(accTotals),
    byPayee: toRankedDimensions(payeeTotals),
    dailySections: [...dayMap.values()],
  };
}

export function BudgetDetailClient({ id }: { id: string }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const toast = useToast();
  const offlineSync = useOfflineSync();
  const domId = useId();

  const todayIso = useMemo(() => isoDate(), []);
  const defaultMonth = useMemo(() => monthRange(0), []);

  const initialStart = searchParams.get("start") || defaultMonth.start;
  const initialEnd = searchParams.get("end") || defaultMonth.end;

  const [period, setPeriod] = useState<BudgetAnalysisPeriod>(() =>
    resolvePresetForDateRange(initialStart, initialEnd),
  );
  const [startDate, setStartDate] = useState(initialStart);
  const [endDate, setEndDate] = useState(initialEnd);

  const [txFilters, setTxFilters] = useState<BudgetTxFilters>(EMPTY_BUDGET_TX_FILTERS);
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);
  const [visibleCount, setVisibleCount] = useState(60);

  const [configOpen, setConfigOpen] = useState(false);
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [editingTx, setEditingTx] = useState<Resource<TransactionGroup> | null>(null);

  const updateTxFilters = (
    updater: BudgetTxFilters | ((prev: BudgetTxFilters) => BudgetTxFilters),
  ) => {
    setTxFilters(updater);
    setVisibleCount(60);
  };

  const applyRange = (start: string, end: string) => {
    setPeriod(resolvePresetForDateRange(start, end));
    setStartDate(start);
    setEndDate(end);
    setVisibleCount(60);
  };

  const applyPreset = (next: BudgetAnalysisPeriod) => {
    if (next === "all") {
      setPeriod("all");
      setStartDate("");
      setEndDate("");
      setVisibleCount(60);
      return;
    }
    const r = getPresetDateRange(next);
    setPeriod(next);
    setStartDate(r.start);
    setEndDate(r.end);
    setVisibleCount(60);
  };

  const handleStep = (dir: -1 | 1) => {
    if (period === "all") return;
    const next = stepPeriod(
      period,
      startDate || defaultMonth.start,
      endDate || defaultMonth.end,
      dir,
    );
    setPeriod(resolvePresetForDateRange(next.startDate, next.endDate));
    setStartDate(next.startDate);
    setEndDate(next.endDate);
    setVisibleCount(60);
  };

  const handleBack = () => {
    if (typeof window !== "undefined" && window.history.length > 1) {
      router.back();
    } else {
      router.push("/budgets");
    }
  };

  const primaryQ = usePrimaryCurrency();
  const currenciesQ = useCurrencies();
  const accountsQ = useAccounts("asset");

  const defaultCode = primaryQ.data?.code ?? "BHD";
  const defaultDecimals = primaryQ.data?.decimal_places ?? 3;

  const currencyDecimalsByCode = useMemo(() => {
    const map: Record<string, number> = {};
    for (const c of currenciesQ.data ?? []) {
      if (c.attributes.code && typeof c.attributes.decimal_places === "number") {
        map[c.attributes.code.toUpperCase()] = c.attributes.decimal_places;
      }
    }
    if (primaryQ.data?.code && typeof primaryQ.data.decimal_places === "number") {
      map[primaryQ.data.code.toUpperCase()] = primaryQ.data.decimal_places;
    }
    return map;
  }, [currenciesQ.data, primaryQ.data]);

  // 12-month history range (from 11 months before today/selected end through the max of today and selected end)
  const historyWindow = useMemo(() => {
    const anchorStr = endDate && endDate > todayIso ? endDate : todayIso;
    const anchor = parseDate(anchorStr);
    const histStart = formatDate(new Date(anchor.getFullYear(), anchor.getMonth() - 11, 1));
    const histEnd = formatDate(new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0));
    const effStart = startDate && startDate < histStart ? startDate : histStart;
    return {
      anchorStr,
      padded: paddedBudgetLimitRange(effStart, histEnd),
    };
  }, [startDate, endDate, todayIso]);

  const budgetQ = useQuery({
    queryKey: ["budget", id, startDate || defaultMonth.start, endDate || defaultMonth.end],
    queryFn: () =>
      api.budget(
        id,
        startDate || defaultMonth.start,
        endDate || defaultMonth.end,
      ),
  });

  const limitsQ = useQuery({
    queryKey: ["budget-limits", "detail", id, historyWindow.padded.start, historyWindow.padded.end],
    queryFn: async () => {
      try {
        return await api.budgetLimitsForBudget(
          id,
          historyWindow.padded.start,
          historyWindow.padded.end,
        );
      } catch {
        return api.budgetLimits(historyWindow.padded.start, historyWindow.padded.end);
      }
    },
    staleTime: 30_000,
  });

  const allBudgetTxQ = useQuery({
    queryKey: ["transactions", "budget-detail", id],
    queryFn: () => api.budgetTransactions(id, { limit: 100 }),
    staleTime: 30_000,
  });

  const categoriesQ = useQuery({
    queryKey: ["categories-list"],
    queryFn: () => api.categories(),
    enabled: showAdvancedFilters || Boolean(txFilters.category),
    staleTime: 5 * 60_000,
  });
  const tagsQ = useQuery({
    queryKey: ["tags-list"],
    queryFn: api.tags,
    enabled: showAdvancedFilters || Boolean(txFilters.tag),
    staleTime: 5 * 60_000,
  });
  const dashboardPrefsQ = useQuery({
    queryKey: ["dashboard-prefs"],
    queryFn: async () => {
      try {
        const json = await companionFetch<{ data?: DashboardPreferences }>(
          "/api/companion/dashboard",
        );
        return json.data ?? null;
      } catch {
        return null as DashboardPreferences | null;
      }
    },
    staleTime: 60_000,
  });

  const billsQ = useQuery({
    queryKey: ["bills", startDate || defaultMonth.start, endDate || defaultMonth.end],
    queryFn: () => api.bills(startDate || defaultMonth.start, endDate || defaultMonth.end),
    staleTime: 60_000,
  });

  const { pendingDeleteIds, scheduleDelete } = useUndoableDeleteTransaction({
    extraQueryKeys: [["budget", id]],
  });

  const budgetRes = budgetQ.data ?? null;
  const bAttr = budgetRes?.attributes;

  const allBudgetGroups = useMemo(() => {
    const merged = mergePendingTransactionsIntoGroups(
      allBudgetTxQ.data ?? [],
      offlineSync.queue,
    );
    return merged.filter(
      (g) =>
        !pendingDeleteIds.has(g.id) &&
        g.attributes.transactions.some((s) => splitBelongsToBudget(s, id, bAttr?.name)),
    );
  }, [allBudgetTxQ.data, offlineSync.queue, pendingDeleteIds, id, bAttr?.name]);

  const budgetCurrencyCodes = useMemo(() => {
    const set = new Set<string>();
    if (defaultCode) set.add(defaultCode);
    if (bAttr?.auto_budget_currency_code) set.add(bAttr.auto_budget_currency_code);
    for (const se of bAttr?.spent ?? []) {
      if (se.currency_code) set.add(se.currency_code);
    }
    for (const l of limitsQ.data ?? []) {
      if (l.attributes.currency_code) set.add(l.attributes.currency_code);
      if (Array.isArray(l.attributes.spent)) {
        for (const se of l.attributes.spent) {
          if (se.currency_code) set.add(se.currency_code);
        }
      }
    }
    for (const g of allBudgetGroups) {
      for (const s of g.attributes.transactions) {
        if (s.currency_code) set.add(s.currency_code);
        if (s.foreign_currency_code) set.add(s.foreign_currency_code);
      }
    }
    return [...set];
  }, [defaultCode, bAttr, limitsQ.data, allBudgetGroups]);

  const ratesToPrimaryQ = useRatesToPrimary(budgetCurrencyCodes, endDate || todayIso);

  // Period row for the currently selected range (when not "all")
  const selectedPeriodRow: BudgetPeriodRow | null = useMemo(() => {
    if (!budgetRes) return null;
    const effStart = startDate || defaultMonth.start;
    const effEnd = endDate || defaultMonth.end;
    const cleanBudget: Resource<Budget> =
      period === "all"
        ? { ...budgetRes, attributes: { ...budgetRes.attributes, spent: [] } }
        : budgetRes;
    return resolveBudgetPeriodRow({
      budget: cleanBudget,
      limits: limitsQ.data ?? [],
      rangeStart: effStart,
      rangeEnd: effEnd,
      today: todayIso,
      defaultCode,
      defaultDecimals,
      currencyDecimalsByCode,
      transactions: allBudgetGroups,
      ratesToPrimary: ratesToPrimaryQ.data,
      primaryCode: defaultCode,
    });
  }, [
    budgetRes,
    period,
    startDate,
    endDate,
    defaultMonth.start,
    defaultMonth.end,
    limitsQ.data,
    todayIso,
    defaultCode,
    defaultDecimals,
    currencyDecimalsByCode,
    allBudgetGroups,
    ratesToPrimaryQ.data,
  ]);

  const budgetCode =
    selectedPeriodRow?.code ||
    bAttr?.auto_budget_currency_code ||
    defaultCode;
  const budgetDecimals =
    selectedPeriodRow?.decimals ??
    currencyDecimalsByCode[budgetCode.toUpperCase()] ??
    defaultDecimals;

  const monthlyHistory = useMemo(() => {
    if (!budgetRes) return [];
    return buildMonthlyBudgetHistory({
      budget: budgetRes,
      limits: limitsQ.data ?? [],
      transactions: allBudgetGroups,
      anchorDateIso: historyWindow.anchorStr,
      monthCount: 12,
      defaultCode: budgetCode,
      defaultDecimals: budgetDecimals,
      currencyDecimalsByCode,
      ratesToPrimary: ratesToPrimaryQ.data,
      primaryCode: defaultCode,
    });
  }, [
    budgetRes,
    limitsQ.data,
    allBudgetGroups,
    historyWindow.anchorStr,
    budgetCode,
    budgetDecimals,
    currencyDecimalsByCode,
    ratesToPrimaryQ.data,
    defaultCode,
  ]);

  const historyStats = useMemo(() => {
    let total12mSpent = new Decimal(0);
    let activeMonths = 0;
    let budgetedMonths = 0;
    let withinBudgetMonths = 0;
    let peakMonth: BudgetMonthPoint | null = null;

    for (const pt of monthlyHistory) {
      total12mSpent = total12mSpent.plus(pt.spent);
      if (pt.spent.gt(0) || pt.limit.gt(0)) activeMonths++;
      if (pt.limit.gt(0)) {
        budgetedMonths++;
        if (!pt.isOverBudget) withinBudgetMonths++;
      }
      if (pt.spent.gt(0) && (!peakMonth || pt.spent.gt(peakMonth.spent))) {
        peakMonth = pt;
      }
    }

    const monthlyAvg =
      activeMonths > 0 ? total12mSpent.div(activeMonths) : new Decimal(0);

    return {
      total12mSpent,
      monthlyAvg,
      budgetedMonths,
      withinBudgetMonths,
      peakMonth,
    };
  }, [monthlyHistory]);

  // Unfiltered analysis for the selected period (used for hero KPIs & full breakdowns)
  const periodAnalysis = useMemo(
    () =>
      analyzeAndFilterBudgetTransactions({
        groups: allBudgetGroups,
        budgetId: id,
        budgetName: bAttr?.name,
        budgetCurrencyCode: budgetCode,
        startDate: period === "all" ? undefined : startDate,
        endDate: period === "all" ? undefined : endDate,
        filters: EMPTY_BUDGET_TX_FILTERS,
        todayIso,
        ratesToPrimary: ratesToPrimaryQ.data,
        primaryCode: defaultCode,
      }),
    [
      allBudgetGroups,
      id,
      bAttr?.name,
      budgetCode,
      period,
      startDate,
      endDate,
      todayIso,
      ratesToPrimaryQ.data,
      defaultCode,
    ],
  );

  // Filtered analysis for the ledger + filtered sum strip
  const filteredAnalysis = useMemo(
    () =>
      hasActiveBudgetTxFilters(txFilters)
        ? analyzeAndFilterBudgetTransactions({
            groups: allBudgetGroups,
            budgetId: id,
            budgetName: bAttr?.name,
            budgetCurrencyCode: budgetCode,
            startDate: period === "all" ? undefined : startDate,
            endDate: period === "all" ? undefined : endDate,
            filters: txFilters,
            todayIso,
            ratesToPrimary: ratesToPrimaryQ.data,
            primaryCode: defaultCode,
          })
        : periodAnalysis,
    [
      allBudgetGroups,
      id,
      bAttr?.name,
      budgetCode,
      period,
      startDate,
      endDate,
      txFilters,
      todayIso,
      periodAnalysis,
      ratesToPrimaryQ.data,
      defaultCode,
    ],
  );

  const visibleDailySections = useMemo(() => {
    const out: typeof filteredAnalysis.dailySections = [];
    let remaining = visibleCount;
    for (const sec of filteredAnalysis.dailySections) {
      if (remaining <= 0) break;
      if (sec.items.length <= remaining) {
        out.push(sec);
        remaining -= sec.items.length;
      } else {
        out.push({ ...sec, items: sec.items.slice(0, remaining) });
        remaining = 0;
      }
    }
    return out;
  }, [filteredAnalysis, visibleCount]);

  // Burn rate & daily pace metrics for the selected period
  const paceMetrics = useMemo(() => {
    if (period === "all" || !startDate || !endDate) {
      return { elapsedDays: 0, remainingDays: 0, dailyBurn: new Decimal(0), safeDailyAllowance: null as Decimal | null };
    }
    const s = parseDate(startDate);
    const e = parseDate(endDate);
    const totalDays = Math.max(1, Math.round((e.getTime() - s.getTime()) / 86_400_000) + 1);
    let elapsedDays = totalDays;
    let remainingDays = 0;
    if (todayIso >= startDate && todayIso <= endDate) {
      const t = parseDate(todayIso);
      elapsedDays = Math.max(1, Math.round((t.getTime() - s.getTime()) / 86_400_000) + 1);
      remainingDays = Math.max(0, Math.round((e.getTime() - t.getTime()) / 86_400_000) + 1);
    } else if (todayIso < startDate) {
      elapsedDays = 1;
      remainingDays = totalDays;
    }

    const periodLimit = selectedPeriodRow?.monthLimit ?? selectedPeriodRow?.limit ?? new Decimal(0);
    const periodSpent = periodAnalysis.totalSpent;
    const periodLeft = periodLimit.minus(periodSpent);
    const dailyBurn = periodSpent.div(elapsedDays);
    const safeDailyAllowance =
      periodLimit.gt(0) && remainingDays > 0 && periodLeft.gt(0)
        ? periodLeft.div(remainingDays)
        : null;

    return {
      elapsedDays,
      remainingDays,
      dailyBurn,
      safeDailyAllowance,
    };
  }, [period, startDate, endDate, todayIso, selectedPeriodRow, periodAnalysis.totalSpent]);

  const categoryBudgetMap = resolveEffectiveCategoryBudgetMap(
    dashboardPrefsQ.data?.categoryBudgetMap,
  );
  const linkedCategories = categoriesForBudget(categoryBudgetMap, id);

  const knownPayees = useMemo(() => {
    const set = new Set<string>();
    for (const g of allBudgetGroups) {
      for (const s of g.attributes.transactions) {
        if (splitBelongsToBudget(s, id, bAttr?.name) && s.destination_name?.trim()) {
          set.add(s.destination_name.trim());
        }
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [allBudgetGroups, id, bAttr?.name]);

  const chartData = useMemo(
    () =>
      monthlyHistory.map((pt) => ({
        monthKey: pt.monthKey,
        label: pt.shortLabel,
        fullLabel: pt.fullLabel,
        start: pt.start,
        end: pt.end,
        Budgeted: Number(pt.limit.toFixed(budgetDecimals)),
        Spent: Number(pt.spent.toFixed(budgetDecimals)),
        isOver: pt.isOverBudget,
      })),
    [monthlyHistory, budgetDecimals],
  );

  const periodHeadlineLimit = useMemo(
    () =>
      period === "all"
        ? new Decimal(0)
        : selectedPeriodRow?.monthLimit ?? selectedPeriodRow?.limit ?? new Decimal(0),
    [period, selectedPeriodRow],
  );
  const periodHeadlineSpent = periodAnalysis.totalSpent;
  const periodHeadlineLeft = periodHeadlineLimit.minus(periodHeadlineSpent);
  const periodPct = periodHeadlineLimit.gt(0)
    ? periodHeadlineSpent.div(periodHeadlineLimit).mul(100).toNumber()
    : 0;

  const billBudgetMap = resolveEffectiveBillBudgetMap(
    dashboardPrefsQ.data?.billBudgetMap,
  );

  const paidBillIdsInPeriod = useMemo(() => {
    const set = new Set<string>();
    if (period === "all" || !startDate || !endDate) return set;
    for (const g of allBudgetGroups) {
      for (const s of g.attributes.transactions) {
        if (!splitBelongsToBudget(s, id, bAttr?.name)) continue;
        const ymd = (s.date ?? "").slice(0, 10);
        if (ymd >= startDate && ymd <= endDate && s.bill_id) {
          set.add(String(s.bill_id));
        }
      }
    }
    return set;
  }, [allBudgetGroups, id, bAttr?.name, period, startDate, endDate]);

  const linkedBillsBreakdown = useMemo(
    () =>
      computeLinkedBillsPeriodBreakdown({
        bills: billsQ.data ?? [],
        billBudgetMap,
        budgetId: id,
        rangeStart: startDate || defaultMonth.start,
        rangeEnd: endDate || defaultMonth.end,
        todayIso,
        targetCode: budgetCode,
        rates: ratesToPrimaryQ.data,
        paidBillIdsInPeriod,
      }),
    [
      billsQ.data,
      billBudgetMap,
      id,
      startDate,
      endDate,
      defaultMonth.start,
      defaultMonth.end,
      todayIso,
      budgetCode,
      ratesToPrimaryQ.data,
      paidBillIdsInPeriod,
    ],
  );

  const periodPace = useMemo(() => {
    if (period === "all" || !startDate || !endDate) return null;
    return computeBudgetPace({
      spent: periodHeadlineSpent,
      limit: periodHeadlineLimit,
      rangeStart: startDate,
      rangeEnd: endDate,
      todayIso,
      hasLinkedBills: linkedBillsBreakdown.linkedBills.length > 0,
      linkedPaidBills: linkedBillsBreakdown.paidInPeriod,
      linkedUpcomingBills: linkedBillsBreakdown.upcomingInPeriod,
      historicalMonthlyAvg: historyStats.monthlyAvg,
    });
  }, [
    period,
    startDate,
    endDate,
    periodHeadlineSpent,
    periodHeadlineLimit,
    todayIso,
    linkedBillsBreakdown,
    historyStats.monthlyAvg,
  ]);

  const burnDownSeries = useMemo(() => {
    if (period === "all" || !startDate || !endDate) return [];
    const upcomingByDate: Record<string, Decimal> = {};
    for (const occ of linkedBillsBreakdown.upcomingOccurrences) {
      const targetDay = occ.dueDate > todayIso ? occ.dueDate : todayIso;
      upcomingByDate[targetDay] = (upcomingByDate[targetDay] ?? new Decimal(0)).plus(occ.amount);
    }
    const projectedDailyVar =
      periodPace && periodPace.remainingDays > 0 && periodPace.projectedEndSpend
        ? periodPace.forecastModel === "scheduled"
          ? new Decimal(0)
          : Decimal.max(
              0,
              periodPace.projectedEndSpend
                .minus(periodHeadlineSpent)
                .minus(linkedBillsBreakdown.upcomingInPeriod),
            ).div(periodPace.remainingDays)
        : new Decimal(0);

    return computeBudgetBurnDownSeries({
      groups: allBudgetGroups,
      budgetId: id,
      budgetName: bAttr?.name,
      budgetCurrencyCode: budgetCode,
      limit: periodHeadlineLimit,
      startDate,
      endDate,
      todayIso,
      decimals: budgetDecimals,
      ratesToPrimary: ratesToPrimaryQ.data,
      primaryCode: defaultCode,
      upcomingScheduledByDate:
        linkedBillsBreakdown.linkedBills.length > 0 ? upcomingByDate : undefined,
      projectedDailyVariableRate: projectedDailyVar,
    });
  }, [
    period,
    startDate,
    endDate,
    allBudgetGroups,
    id,
    bAttr?.name,
    budgetCode,
    periodHeadlineLimit,
    periodHeadlineSpent,
    todayIso,
    budgetDecimals,
    ratesToPrimaryQ.data,
    defaultCode,
    linkedBillsBreakdown,
    periodPace,
  ]);

  const hasLocalTxFilters = hasActiveBudgetTxFilters(txFilters);
  const advancedFilterCount =
    (txFilters.category.trim() ? 1 : 0) +
    (txFilters.payee.trim() ? 1 : 0) +
    (txFilters.tag.trim() ? 1 : 0) +
    (txFilters.amountMore.trim() || txFilters.amountLess.trim() ? 1 : 0);

  return (
    <div className="flex flex-col gap-5">
      {budgetQ.isLoading ? (
        <Skeleton className="h-24" />
      ) : bAttr ? (
        <PageHeader
          title={
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handleBack}
                aria-label="Back to budgets"
                className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl border border-border bg-surface text-muted shadow-2xs transition-all hover:bg-surface-2 hover:text-fg active:scale-95 cursor-pointer"
              >
                <ArrowLeft className="size-5" aria-hidden />
              </button>
              <ResourceIconBadge
                entityType="budget"
                entityId={id}
                defaultIcon="PiggyBank"
                size="lg"
                editable
              />
              <span className="truncate">{bAttr.name}</span>
            </div>
          }
          subtitle={
            <span className="inline-flex flex-wrap items-center gap-2">
              <Badge tone="primary">
                {period === "all" ? "All time" : formatDirectPeriodLabel(startDate, endDate)}
              </Badge>
              {bAttr.auto_budget_type && bAttr.auto_budget_type !== "none" && bAttr.auto_budget_amount && (
                <Badge tone="neutral">
                  Auto: {bAttr.auto_budget_type} ·{" "}
                  <Money
                    amount={bAttr.auto_budget_amount}
                    code={bAttr.auto_budget_currency_code || budgetCode}
                    decimals={budgetDecimals}
                  />{" "}
                  / {bAttr.auto_budget_period || "monthly"}
                </Badge>
              )}
              {linkedCategories.map((cat) => (
                <Badge key={cat} tone="neutral" className="text-[11px]">
                  Auto-fill: {cat.replace(/\s*:\s*/g, " › ")}
                </Badge>
              ))}
              {!bAttr.active && <Badge tone="warning">Inactive</Badge>}
            </span>
          }
          actions={
            <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center">
              <DirectPeriodControl
                allowAllTime
                allTimeLabel="All time"
                isAllTime={period === "all"}
                startDate={startDate}
                endDate={endDate}
                onSelectAllTime={() => applyPreset("all")}
                onSelectRange={applyRange}
                onSelectPreset={(p) => applyPreset(p)}
                onStep={handleStep}
                className="w-full sm:w-auto"
              />

              <div className="grid w-full grid-cols-2 gap-1.5 sm:flex sm:w-auto sm:items-center sm:gap-2">
                {period !== "all" && selectedPeriodRow && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    data-compact-control="true"
                    className="h-9 min-h-0 w-full sm:w-auto"
                    onClick={() => setAdjustOpen(true)}
                  >
                    <PlusCircle className="size-4" aria-hidden /> Adjust limit
                  </Button>
                )}

                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-compact-control="true"
                  className="h-9 min-h-0 w-full sm:w-auto"
                  onClick={() => setConfigOpen(true)}
                >
                  <Settings2 className="size-4" aria-hidden /> Configure
                </Button>

                <Link
                  href={`/new?type=withdrawal&budgetId=${encodeURIComponent(id)}`}
                  className={cn(
                    "sm:w-auto",
                    period !== "all" && selectedPeriodRow ? "col-span-2 w-full" : "w-full",
                  )}
                >
                  <Button size="sm" data-compact-control="true" className="h-9 min-h-0 w-full sm:w-auto">
                    <Plus className="size-4" aria-hidden /> Add expense
                  </Button>
                </Link>
              </div>
            </div>
          }
        />
      ) : null}

      <ErrorBox error={budgetQ.error || limitsQ.error || allBudgetTxQ.error} />

      {/* 1. Selected Period KPI Cards + Progress Bar */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card className="flex flex-col justify-between gap-2 p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted">
              {period === "all" ? "Auto-Budget Rule" : "Budgeted Limit"}
            </span>
            <span className="flex size-7 items-center justify-center rounded-lg bg-primary-soft text-primary">
              <PiggyBank className="size-4" aria-hidden />
            </span>
          </div>
          <div>
            {period === "all" ? (
              <p className="text-lg font-bold sm:text-xl tabular">
                {bAttr?.auto_budget_amount ? (
                  <Money
                    amount={bAttr.auto_budget_amount}
                    code={bAttr.auto_budget_currency_code || budgetCode}
                    decimals={budgetDecimals}
                  />
                ) : (
                  <span className="text-sm font-normal text-muted">Manual limits</span>
                )}
              </p>
            ) : periodHeadlineLimit.gt(0) ? (
              <p className="text-lg font-bold sm:text-xl tabular">
                <Money
                  amount={periodHeadlineLimit.toString()}
                  code={budgetCode}
                  decimals={budgetDecimals}
                />
              </p>
            ) : (
              <p className="text-sm font-medium text-muted">No limit set</p>
            )}
            <p className="text-[11px] text-muted">
              {period === "all"
                ? bAttr?.auto_budget_period
                  ? `Per ${bAttr.auto_budget_period} cycle`
                  : "All-time view"
                : formatDirectPeriodLabel(startDate, endDate)}
            </p>
          </div>
        </Card>

        <Card className="flex flex-col justify-between gap-2 p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted">Total Spent</span>
            <span className="flex size-7 items-center justify-center rounded-lg bg-danger-soft text-danger">
              <Receipt className="size-4" aria-hidden />
            </span>
          </div>
          <div>
            <p className="text-lg font-bold sm:text-xl tabular text-fg">
              <Money
                amount={periodHeadlineSpent.toString()}
                code={budgetCode}
                decimals={budgetDecimals}
              />
            </p>
            <p className="text-[11px] text-muted">
              {periodAnalysis.txCount}{" "}
              {periodAnalysis.txCount === 1 ? "expense" : "expenses"}
              {periodHeadlineLimit.gt(0) && ` · ${Math.round(periodPct)}% used`}
            </p>
          </div>
        </Card>

        <Card className="flex flex-col justify-between gap-2 p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted">
              {period === "all"
                ? "12-Month Avg"
                : periodHeadlineLeft.lt(0)
                  ? "Over Budget"
                  : "Remaining"}
            </span>
            <span
              className={cn(
                "flex size-7 items-center justify-center rounded-lg",
                period === "all"
                  ? "bg-surface-2 text-fg"
                  : periodHeadlineLeft.lt(0)
                    ? "bg-danger-soft text-danger"
                    : "bg-success-soft text-success",
              )}
            >
              {period !== "all" && periodHeadlineLeft.lt(0) ? (
                <TrendingDown className="size-4" aria-hidden />
              ) : (
                <TrendingUp className="size-4" aria-hidden />
              )}
            </span>
          </div>
          <div>
            {period === "all" ? (
              <>
                <p className="text-lg font-bold sm:text-xl tabular">
                  <Money
                    amount={historyStats.monthlyAvg.toString()}
                    code={budgetCode}
                    decimals={budgetDecimals}
                  />
                </p>
                <p className="text-[11px] text-muted">Average monthly spend</p>
              </>
            ) : periodHeadlineLimit.gt(0) ? (
              <>
                <p
                  className={cn(
                    "text-lg font-bold sm:text-xl tabular",
                    periodHeadlineLeft.lt(0) ? "text-danger" : "text-success",
                  )}
                >
                  <Money
                    amount={periodHeadlineLeft.abs().toString()}
                    code={budgetCode}
                    decimals={budgetDecimals}
                  />
                </p>
                <p className="text-[11px] text-muted">
                  {periodHeadlineLeft.lt(0) ? "Exceeded period limit" : "Available to spend"}
                </p>
              </>
            ) : (
              <>
                <p className="text-sm font-medium text-muted">—</p>
                <p className="text-[11px] text-muted">Set a limit to track remaining</p>
              </>
            )}
          </div>
        </Card>

        <Card className="flex flex-col justify-between gap-2 p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted">Daily Burn & Pace</span>
            <span className="flex size-7 items-center justify-center rounded-lg bg-warning-soft text-warning">
              <Flame className="size-4" aria-hidden />
            </span>
          </div>
          <div>
            <p className="text-lg font-bold sm:text-xl tabular">
              {period === "all" ? (
                <Money
                  amount={periodAnalysis.avgExpense.toString()}
                  code={budgetCode}
                  decimals={budgetDecimals}
                />
              ) : (
                <>
                  <Money
                    amount={paceMetrics.dailyBurn.toString()}
                    code={budgetCode}
                    decimals={budgetDecimals}
                  />
                  <span className="text-xs font-normal text-muted">/day</span>
                </>
              )}
            </p>
            <p className="truncate text-[11px] text-muted">
              {period === "all" ? (
                "Average per transaction"
              ) : paceMetrics.safeDailyAllowance ? (
                <>
                  Safe left:{" "}
                  <Money
                    amount={paceMetrics.safeDailyAllowance.toString()}
                    code={budgetCode}
                    decimals={budgetDecimals}
                  />
                  /d ({paceMetrics.remainingDays}d left)
                </>
              ) : (
                `Avg per tx: ${periodAnalysis.avgExpense.toFixed(budgetDecimals)} ${budgetCode}`
              )}
            </p>
          </div>
        </Card>
      </div>

      {/* Period Progress Bar + Sub-Period (Weekly) Slices if applicable */}
      {period !== "all" && periodHeadlineLimit.gt(0) && (
        <Card className="flex flex-col gap-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-fg">
                {formatDirectPeriodLabel(startDate, endDate)} utilization ({Math.round(periodPct)}%)
              </span>
              {periodPace && periodPace.elapsedPct !== null && (
                <Badge
                  tone={
                    periodPace.paceStatus === "over"
                      ? "danger"
                      : periodPace.paceStatus === "ahead"
                        ? "warning"
                        : periodPace.paceStatus === "under"
                          ? "success"
                          : "neutral"
                  }
                  className="text-[10px]"
                >
                  {periodPace.paceStatus === "over"
                    ? "Over limit"
                    : periodPace.paceStatus === "ahead"
                      ? `Ahead of pace (+${periodPace.paceDeltaPct}%)`
                      : periodPace.paceStatus === "under"
                        ? `Under pace (${periodPace.paceDeltaPct}%)`
                        : "On track"}
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {periodPace?.projectedEndSpend && periodPace.elapsedPct !== null && (
                <span className="inline-flex flex-wrap items-center gap-1.5 text-xs text-muted tabular">
                  <span>Projected end:</span>
                  <strong
                    className={cn(
                      periodPace.projectedOverAmount.gt(0) ? "text-warning" : "text-fg",
                    )}
                  >
                    <Money
                      amount={periodPace.projectedEndSpend.toString()}
                      code={budgetCode}
                      decimals={budgetDecimals}
                    />
                  </strong>
                  {periodPace.forecastModel !== "linear" && (
                    <Badge tone="primary" className="text-[10px] font-medium">
                      {periodPace.forecastModel === "scheduled"
                        ? "Scheduled bills"
                        : periodPace.forecastModel === "hybrid"
                          ? "Bills + variable"
                          : "3M blended"}
                    </Badge>
                  )}
                </span>
              )}
              <span className="font-mono text-xs text-muted tabular">
                <Money
                  amount={periodHeadlineSpent.toString()}
                  code={budgetCode}
                  decimals={budgetDecimals}
                />
                {" / "}
                <Money
                  amount={periodHeadlineLimit.toString()}
                  code={budgetCode}
                  decimals={budgetDecimals}
                />
              </span>
            </div>
          </div>
          <Progress
            value={periodPct}
            tone={budgetProgressTone(periodPct, periodHeadlineLeft.lt(0))}
            markerPct={periodPace?.elapsedPct}
            markerLabel={
              periodPace?.elapsedPct !== null && periodPace?.elapsedPct !== undefined
                ? `Today (${Math.round(periodPace.elapsedPct)}% through period)`
                : undefined
            }
          />

          {selectedPeriodRow?.isSubPeriod && (selectedPeriodRow.periodLimits?.length ?? 0) > 0 && (
            <div className="mt-1 grid gap-2 pt-2 border-t border-border/60 sm:grid-cols-2 lg:grid-cols-4">
              {selectedPeriodRow.periodLimits!.map((sl) => {
                const slPct = sl.amount.gt(0)
                  ? sl.spent.div(sl.amount).mul(100).toNumber()
                  : 0;
                return (
                  <div
                    key={sl.id}
                    className={cn(
                      "flex flex-col gap-1.5 rounded-xl border p-2.5 text-xs",
                      sl.isActive
                        ? "border-primary/45 bg-primary-soft/20"
                        : "border-border bg-surface-2/35",
                    )}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="font-mono font-semibold text-fg">
                        {sl.start.slice(5)} → {sl.end.slice(5)}
                      </span>
                      {sl.isActive && (
                        <Badge tone="primary" className="text-[10px]">
                          Active
                        </Badge>
                      )}
                    </div>
                    <div className="flex items-center justify-between font-mono tabular">
                      <span className={cn(sl.left.lt(0) && "font-semibold text-danger")}>
                        <Money
                          amount={sl.spent.toString()}
                          code={sl.currencyCode || budgetCode}
                          decimals={sl.decimals ?? budgetDecimals}
                        />
                      </span>
                      <span className="text-muted">
                        /{" "}
                        {sl.isSynthesized ? (
                          "No limit"
                        ) : (
                          <Money
                            amount={sl.amount.toString()}
                            code={sl.currencyCode || budgetCode}
                            decimals={sl.decimals ?? budgetDecimals}
                          />
                        )}
                      </span>
                    </div>
                    {!sl.isSynthesized && sl.amount.gt(0) && (
                      <Progress
                        value={slPct}
                        tone={budgetProgressTone(slPct, sl.left.lt(0))}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      )}

      {/* Intra-Period Cumulative Burn-Up Chart (Actual Spend vs Ideal Pace) */}
      {period !== "all" && burnDownSeries.length > 1 && (periodHeadlineLimit.gt(0) || periodHeadlineSpent.gt(0)) && (
        <Card className="flex flex-col gap-3 p-4 sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/60 pb-3">
            <div>
              <h2 className="flex items-center gap-2 text-base font-bold text-fg">
                <TrendingUp className="size-4 text-primary" aria-hidden />
                <span>Cumulative pace ({formatDirectPeriodLabel(startDate, endDate)})</span>
              </h2>
              <p className="text-xs text-muted">
                Daily cumulative spending trajectory compared against an even linear budget pace.
              </p>
            </div>
            {periodPace?.daysUntilExhausted !== null && periodPace?.daysUntilExhausted !== undefined && (
              <Badge tone="neutral" className="text-[11px]">
                At current burn: ~{periodPace.daysUntilExhausted}d of budget left
              </Badge>
            )}
          </div>

          <div data-no-swipe="true" className="h-52 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={burnDownSeries} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                <defs>
                  <linearGradient id="budgetBurnUpGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={periodPct > 100 ? "var(--danger)" : "var(--primary)"} stopOpacity={0.35} />
                    <stop offset="95%" stopColor={periodPct > 100 ? "var(--danger)" : "var(--primary)"} stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                <XAxis
                  dataKey="displayDate"
                  minTickGap={20}
                  tick={{ fontSize: 11, fill: "var(--muted)" }}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  tick={{ fontSize: 11, fill: "var(--muted)" }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  cursor={{ stroke: periodPct > 100 ? "var(--danger)" : "var(--primary)", strokeWidth: 1.5, strokeDasharray: "3 3" }}
                  contentStyle={{
                    background: "var(--surface)",
                    borderColor: "var(--border)",
                    color: "var(--fg)",
                    borderRadius: "0.75rem",
                    fontSize: "0.8125rem",
                  }}
                  labelStyle={{ color: "var(--fg)", fontWeight: 600 }}
                />
                <Legend iconType="plainline" wrapperStyle={{ fontSize: "0.75rem" }} />
                {periodHeadlineLimit.gt(0) && (
                  <Line
                    type="monotone"
                    dataKey="ideal"
                    name="Ideal linear pace"
                    stroke="var(--muted)"
                    strokeWidth={1.75}
                    strokeDasharray="4 4"
                    dot={false}
                    isAnimationActive
                    animationDuration={600}
                    animationEasing="ease-out"
                  />
                )}
                <Area
                  type="monotone"
                  dataKey="actual"
                  name="Actual cumulative spend"
                  stroke={periodPct > 100 ? "var(--danger)" : "var(--primary)"}
                  strokeWidth={2.5}
                  fill="url(#budgetBurnUpGrad)"
                  connectNulls={false}
                  isAnimationActive
                  animationDuration={600}
                  animationEasing="ease-out"
                />
                {burnDownSeries.some((pt) => pt.forecast !== null) && (
                  <Line
                    type="stepAfter"
                    dataKey="forecast"
                    name="Smart forecast"
                    stroke="var(--warning)"
                    strokeWidth={2}
                    strokeDasharray="5 4"
                    dot={false}
                    connectNulls={false}
                    isAnimationActive
                    animationDuration={600}
                    animationEasing="ease-out"
                  />
                )}
              </ComposedChart>
            </ResponsiveContainer>
          </div>

          {linkedBillsBreakdown.linkedBills.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-surface-2/40 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-semibold text-fg">
                  Linked subscriptions ({linkedBillsBreakdown.linkedBills.length}):
                </span>
                <Badge tone="success" className="text-[10px]">
                  {linkedBillsBreakdown.paidOccurrences.length} paid
                </Badge>
                <Badge
                  tone={linkedBillsBreakdown.upcomingOccurrences.length > 0 ? "warning" : "neutral"}
                  className="text-[10px]"
                >
                  {linkedBillsBreakdown.upcomingOccurrences.length} upcoming
                  {linkedBillsBreakdown.upcomingInPeriod.gt(0) && (
                    <>
                      {" · "}
                      <Money
                        amount={linkedBillsBreakdown.upcomingInPeriod.toString()}
                        code={budgetCode}
                        decimals={budgetDecimals}
                      />
                    </>
                  )}
                </Badge>
              </div>
              <span className="font-mono text-[11px] text-muted tabular">
                Monthly equiv:{" "}
                <strong className="text-fg">
                  <Money
                    amount={linkedBillsBreakdown.monthlyEquivalentTotal.toString()}
                    code={budgetCode}
                    decimals={budgetDecimals}
                  />
                </strong>
              </span>
            </div>
          )}
        </Card>
      )}

      {/* 2. Month-by-Month Analysis (12-Month Trend Chart + Clickable Monthly Table) */}
      <Card className="flex flex-col gap-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 pb-3">
          <div>
            <h2 className="flex items-center gap-2 text-base font-bold text-fg">
              <BarChart3 className="size-4 text-primary" aria-hidden />
              <span>Month-by-month analysis (Last 12 months)</span>
            </h2>
            <p className="text-xs text-muted">
              Click any month row below to inspect its exact breakdown and transactions
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge tone="neutral">
              12M Spent:{" "}
              <Money
                amount={historyStats.total12mSpent.toString()}
                code={budgetCode}
                decimals={budgetDecimals}
              />
            </Badge>
            <Badge tone="neutral">
              Monthly Avg:{" "}
              <Money
                amount={historyStats.monthlyAvg.toString()}
                code={budgetCode}
                decimals={budgetDecimals}
              />
            </Badge>
            {historyStats.budgetedMonths > 0 && (
              <Badge
                tone={
                  historyStats.withinBudgetMonths === historyStats.budgetedMonths
                    ? "success"
                    : "primary"
                }
              >
                {historyStats.withinBudgetMonths}/{historyStats.budgetedMonths} months on track
              </Badge>
            )}
            {historyStats.peakMonth && (
              <Badge tone="warning">
                Peak: {historyStats.peakMonth.shortLabel} (
                <Money
                  amount={historyStats.peakMonth.spent.toString()}
                  code={budgetCode}
                  decimals={budgetDecimals}
                />
                )
              </Badge>
            )}
          </div>
        </div>

        {/* 12-Month BarChart */}
        <div className="h-56 sm:h-64 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={chartData} margin={{ top: 8, right: 8, left: -12, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
              <XAxis
                dataKey="label"
                tick={{ fontSize: 11, fill: "var(--muted)" }}
                axisLine={false}
                tickLine={false}
              />
              <YAxis
                tick={{ fontSize: 11, fill: "var(--muted)" }}
                axisLine={false}
                tickLine={false}
              />
              <Tooltip
                cursor={{ fill: "var(--surface-2)", opacity: 0.7 }}
                contentStyle={{
                  background: "var(--surface)",
                  borderColor: "var(--border)",
                  color: "var(--fg)",
                  borderRadius: "0.75rem",
                  fontSize: "0.8125rem",
                }}
                labelStyle={{ color: "var(--fg)", fontWeight: 600 }}
              />
              <Legend iconType="circle" wrapperStyle={{ fontSize: "0.75rem" }} />
              <Bar
                dataKey="Budgeted"
                name="Budgeted limit"
                fill="var(--chart-budgeted)"
                radius={[6, 6, 0, 0]}
                isAnimationActive
                animationDuration={600}
                animationEasing="ease-out"
              />
              <Bar
                dataKey="Spent"
                name="Actual spent"
                fill="var(--primary)"
                radius={[6, 6, 0, 0]}
                isAnimationActive
                animationDuration={600}
                animationEasing="ease-out"
              >
                {chartData.map((entry) => (
                  <Cell
                    key={entry.monthKey}
                    fill={entry.isOver ? "var(--danger)" : "var(--primary)"}
                  />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>

        {/* Interactive Month-by-Month Comparison Table (Mobile Cards + Desktop Table) */}
        <div className="rounded-xl border border-border overflow-hidden">
          <div className="flex flex-col divide-y divide-border sm:hidden">
            {[...monthlyHistory].reverse().map((pt) => {
              const isSelectedMonth =
                period !== "all" && startDate === pt.start && endDate === pt.end;
              return (
                <button
                  key={pt.monthKey}
                  type="button"
                  onClick={() => applyRange(pt.start, pt.end)}
                  className={cn(
                    "flex flex-col gap-2 p-3 text-left transition-colors hover:bg-surface-2/60",
                    isSelectedMonth && "bg-primary-soft/25",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Calendar
                        className={cn(
                          "size-3.5 shrink-0",
                          isSelectedMonth ? "text-primary" : "text-muted",
                        )}
                        aria-hidden
                      />
                      <span className="truncate text-sm font-semibold text-fg">{pt.fullLabel}</span>
                      <Badge tone="neutral" className="text-[10px]">
                        {pt.txCount}
                      </Badge>
                    </div>
                    {pt.limit.gt(0) && (
                      <span
                        className={cn(
                          "font-mono text-xs font-semibold tabular shrink-0",
                          pt.remaining.lt(0) ? "text-danger" : "text-success",
                        )}
                      >
                        <Money
                          amount={pt.remaining.toString()}
                          code={budgetCode}
                          decimals={budgetDecimals}
                          signed={!pt.remaining.isZero()}
                        />
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2 text-xs text-muted">
                    <span>
                      Spent:{" "}
                      <strong className="font-mono text-fg tabular">
                        <Money
                          amount={pt.spent.toString()}
                          code={budgetCode}
                          decimals={budgetDecimals}
                        />
                      </strong>
                    </span>
                    <span>
                      Budget:{" "}
                      <span className="font-mono tabular">
                        {pt.limit.gt(0) ? (
                          <Money
                            amount={pt.limit.toString()}
                            code={budgetCode}
                            decimals={budgetDecimals}
                          />
                        ) : (
                          "—"
                        )}
                      </span>
                    </span>
                  </div>
                  {pt.limit.gt(0) && (
                    <div className="flex items-center gap-2">
                      <div className="flex-1">
                        <Progress
                          value={pt.utilizationPct}
                          tone={budgetProgressTone(pt.utilizationPct, pt.remaining.lt(0))}
                        />
                      </div>
                      <span className="w-9 text-right font-mono text-[11px] text-muted tabular">
                        {Math.round(pt.utilizationPct)}%
                      </span>
                    </div>
                  )}
                </button>
              );
            })}
          </div>

          <div className="hidden sm:block overflow-x-auto">
            <table className="w-full text-left text-xs sm:text-sm">
              <thead className="border-b border-border bg-surface-2/60 text-[11px] font-semibold uppercase tracking-wider text-muted">
                <tr>
                  <th className="px-3 py-2.5">Month</th>
                  <th className="px-3 py-2.5 text-right">Budgeted</th>
                  <th className="px-3 py-2.5 text-right">Spent</th>
                  <th className="px-3 py-2.5 text-right">Left / Over</th>
                  <th className="px-3 py-2.5 w-36">Usage</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {[...monthlyHistory].reverse().map((pt) => {
                  const isSelectedMonth =
                    period !== "all" && startDate === pt.start && endDate === pt.end;
                  return (
                    <tr
                      key={pt.monthKey}
                      onClick={() => applyRange(pt.start, pt.end)}
                      className={cn(
                        "cursor-pointer transition-colors hover:bg-surface-2/70",
                        isSelectedMonth && "bg-primary-soft/25 font-medium",
                      )}
                    >
                      <td className="px-3 py-2.5">
                        <div className="flex items-center gap-2">
                          <Calendar
                            className={cn(
                              "size-3.5 shrink-0",
                              isSelectedMonth ? "text-primary" : "text-muted",
                            )}
                            aria-hidden
                          />
                          <span className="font-semibold text-fg">{pt.fullLabel}</span>
                          <Badge tone="neutral" className="text-[10px]">
                            {pt.txCount}
                          </Badge>
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular text-muted">
                        {pt.limit.gt(0) ? (
                          <Money
                            amount={pt.limit.toString()}
                            code={budgetCode}
                            decimals={budgetDecimals}
                          />
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono font-semibold tabular text-fg">
                        <Money
                          amount={pt.spent.toString()}
                          code={budgetCode}
                          decimals={budgetDecimals}
                        />
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono tabular">
                        {pt.limit.gt(0) ? (
                          <span
                            className={cn(
                              "font-semibold",
                              pt.remaining.lt(0) ? "text-danger" : "text-success",
                            )}
                          >
                            <Money
                              amount={pt.remaining.toString()}
                              code={budgetCode}
                              decimals={budgetDecimals}
                              signed={!pt.remaining.isZero()}
                            />
                          </span>
                        ) : (
                          <span className="text-muted">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        {pt.limit.gt(0) ? (
                          <div className="flex items-center gap-2">
                            <div className="flex-1">
                              <Progress
                                value={pt.utilizationPct}
                                tone={budgetProgressTone(pt.utilizationPct, pt.remaining.lt(0))}
                              />
                            </div>
                            <span className="w-10 text-right font-mono text-[11px] text-muted tabular">
                              {Math.round(pt.utilizationPct)}%
                            </span>
                          </div>
                        ) : (
                          <span className="text-[11px] text-muted">No limit</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </Card>

      {/* 3. Selected-Period Breakdowns (By Category, By Account, Top Payees — 1-Tap Filterable) */}
      {(periodAnalysis.byCategory.length > 0 ||
        periodAnalysis.byAccount.length > 0 ||
        periodAnalysis.byPayee.length > 0) && (
        <div className="grid gap-4 lg:grid-cols-3">
          {/* By Category */}
          <Card className="flex flex-col gap-2.5 p-4">
            <h3 className="text-xs font-bold uppercase tracking-wider text-muted">
              By Category ({period === "all" ? "All time" : formatDirectPeriodLabel(startDate, endDate)})
            </h3>
            <div className="flex flex-col gap-2">
              {periodAnalysis.byCategory.slice(0, 6).map((item) => {
                const active =
                  txFilters.category.toLowerCase() === item.label.toLowerCase();
                return (
                  <button
                    key={item.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() =>
                      updateTxFilters((f) => ({
                        ...f,
                        category: active || item.label === "Uncategorized" ? "" : item.label,
                      }))
                    }
                    className={cn(
                      "!min-h-0 flex flex-col gap-1 rounded-xl border p-2.5 text-left transition cursor-pointer",
                      active
                        ? "border-primary bg-primary-soft/30"
                        : "border-border/70 bg-surface hover:bg-surface-2/60",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="truncate font-semibold text-fg">
                        {item.label.replace(/\s*:\s*/g, " › ")}
                      </span>
                      <span className="shrink-0 font-mono font-semibold tabular">
                        <Money
                          amount={item.amount.toString()}
                          code={budgetCode}
                          decimals={budgetDecimals}
                        />{" "}
                        <span className="text-[10px] text-muted">
                          ({Math.round(item.sharePct)}%)
                        </span>
                      </span>
                    </div>
                    <Progress value={item.sharePct} tone="primary" />
                  </button>
                );
              })}
            </div>
          </Card>

          {/* By Account */}
          <Card className="flex flex-col gap-2.5 p-4">
            <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-muted">
              <Wallet className="size-3.5" aria-hidden />
              <span>By Account</span>
            </h3>
            <div className="flex flex-col gap-2">
              {periodAnalysis.byAccount.slice(0, 6).map((item) => {
                const active = txFilters.accountId === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() =>
                      updateTxFilters((f) => ({
                        ...f,
                        accountId: active ? "" : item.key,
                      }))
                    }
                    className={cn(
                      "!min-h-0 flex flex-col gap-1 rounded-xl border p-2.5 text-left transition cursor-pointer",
                      active
                        ? "border-primary bg-primary-soft/30"
                        : "border-border/70 bg-surface hover:bg-surface-2/60",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="truncate font-semibold text-fg">{item.label}</span>
                      <span className="shrink-0 font-mono font-semibold tabular">
                        <Money
                          amount={item.amount.toString()}
                          code={budgetCode}
                          decimals={budgetDecimals}
                        />{" "}
                        <span className="text-[10px] text-muted">
                          ({Math.round(item.sharePct)}%)
                        </span>
                      </span>
                    </div>
                    <Progress value={item.sharePct} tone="primary" />
                  </button>
                );
              })}
            </div>
          </Card>

          {/* Top Merchants / Payees */}
          <Card className="flex flex-col gap-2.5 p-4">
            <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-muted">
              <Store className="size-3.5" aria-hidden />
              <span>Top Merchants / Payees</span>
            </h3>
            <div className="flex flex-col gap-2">
              {periodAnalysis.byPayee.slice(0, 6).map((item) => {
                const active = txFilters.payee.toLowerCase() === item.label.toLowerCase();
                return (
                  <button
                    key={item.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() =>
                      updateTxFilters((f) => ({
                        ...f,
                        payee: active || item.label === "Unknown payee" ? "" : item.label,
                      }))
                    }
                    className={cn(
                      "!min-h-0 flex flex-col gap-1 rounded-xl border p-2.5 text-left transition cursor-pointer",
                      active
                        ? "border-primary bg-primary-soft/30"
                        : "border-border/70 bg-surface hover:bg-surface-2/60",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="truncate font-semibold text-fg">{item.label}</span>
                      <span className="shrink-0 font-mono font-semibold tabular">
                        <Money
                          amount={item.amount.toString()}
                          code={budgetCode}
                          decimals={budgetDecimals}
                        />{" "}
                        <span className="text-[10px] text-muted">({item.count}×)</span>
                      </span>
                    </div>
                    <Progress value={item.sharePct} tone="primary" />
                  </button>
                );
              })}
            </div>
          </Card>
        </div>
      )}

      {/* 4. Advanced Transaction Filter + Filtered Sum Strip + Ledger */}
      <Card className="flex flex-col gap-3.5">
        <div className="flex flex-col gap-2.5 border-b border-border/60 pb-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="min-w-0">
            <h2 className="text-base font-bold text-fg">Budget transactions</h2>
            <p className="text-xs text-muted">
              {period === "all" ? "All time" : formatDirectPeriodLabel(startDate, endDate)}
              {" · "}
              {hasLocalTxFilters
                ? `${filteredAnalysis.txCount} matching of ${periodAnalysis.txCount} records`
                : `${filteredAnalysis.txCount} ${filteredAnalysis.txCount === 1 ? "record" : "records"}`}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant={showAdvancedFilters || advancedFilterCount > 0 ? "primary" : "secondary"}
              size="sm"
              data-compact-control="true"
              className="h-9 min-h-0 flex-1 sm:flex-none"
              onClick={() => setShowAdvancedFilters((s) => !s)}
            >
              <Filter className="size-4" aria-hidden />
              <span>Filters{advancedFilterCount > 0 ? ` (${advancedFilterCount})` : ""}</span>
            </Button>

            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-compact-control="true"
              aria-label="Export CSV"
              className="h-9 min-h-0 shrink-0 px-3"
              disabled={filteredAnalysis.txCount === 0}
              onClick={() => {
                const groups = filteredAnalysis.dailySections.flatMap((s) => s.items);
                if (groups.length === 0) return;
                const slug = (bAttr?.name || id || "budget")
                  .toLowerCase()
                  .replace(/[^a-z0-9]+/g, "-")
                  .replace(/(^-|-$)/g, "");
                downloadTextFile(
                  `wallet-budget-${slug || "ledger"}-${todayIso}.csv`,
                  buildTransactionsCsv(groups),
                );
                toast(`Exported ${groups.length} transactions`, "success");
              }}
            >
              <Download className="size-4" aria-hidden />
              <span className="hidden sm:inline">Export CSV</span>
            </Button>

            {hasLocalTxFilters && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-compact-control="true"
                className="h-9 min-h-0 shrink-0 px-2.5"
                onClick={() => updateTxFilters(EMPTY_BUDGET_TX_FILTERS)}
              >
                <RotateCcw className="size-4" aria-hidden /> Reset filters
              </Button>
            )}
          </div>
        </div>

        {/* Live Filtered Sum Strip */}
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 rounded-xl border border-border/80 bg-surface-2/35 p-3 text-xs">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-muted font-medium">Sum of amounts (Σ)</span>
            <span className="truncate font-mono text-sm sm:text-base font-bold text-danger tabular">
              <Money
                amount={filteredAnalysis.totalSpent.neg().toString()}
                code={budgetCode}
                decimals={budgetDecimals}
                signed={filteredAnalysis.totalSpent.gt(0)}
              />
            </span>
          </div>
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-muted font-medium">Matching records</span>
            <span className="truncate font-mono text-sm sm:text-base font-bold text-fg tabular">
              {filteredAnalysis.txCount}
            </span>
          </div>
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-muted font-medium">Average expense</span>
            <span className="truncate font-mono text-sm sm:text-base font-bold text-fg tabular">
              <Money
                amount={filteredAnalysis.avgExpense.toString()}
                code={budgetCode}
                decimals={budgetDecimals}
              />
            </span>
          </div>
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-muted font-medium">Largest expense</span>
            <span className="truncate font-mono text-sm sm:text-base font-bold text-fg tabular">
              {filteredAnalysis.maxExpense ? (
                <Money
                  amount={filteredAnalysis.maxExpense.amount.toString()}
                  code={budgetCode}
                  decimals={budgetDecimals}
                />
              ) : (
                "—"
              )}
            </span>
          </div>
        </div>

        {/* Search & Advanced Filters Landmark */}
        <search aria-label="Filter budget transactions" className="flex flex-col gap-2.5">
          <div className="flex flex-col gap-2 sm:flex-row">
            <div className="relative min-w-0 flex-1">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted"
                aria-hidden
              />
              <Input
                type="search"
                value={txFilters.text}
                onChange={(e) => updateTxFilters((f) => ({ ...f, text: e.target.value }))}
                placeholder="Search description, merchant, category, account, notes, or #tag…"
                aria-label="Search budget transactions"
                className="pl-9"
              />
            </div>

            <Select
              aria-label="Filter by source account"
              value={txFilters.accountId}
              onChange={(e) => updateTxFilters((f) => ({ ...f, accountId: e.target.value }))}
              className="w-full sm:w-48"
            >
              <option value="">All accounts</option>
              {accountsQ.data?.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.attributes.name}
                </option>
              ))}
            </Select>
          </div>

          {/* Dismissible Filter Chips */}
          {hasLocalTxFilters && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-muted">Active filters:</span>
              {txFilters.accountId && (
                <Badge tone="primary" className="gap-1 pr-1">
                  Account:{" "}
                  {accountsQ.data?.find((a) => a.id === txFilters.accountId)?.attributes.name ??
                    txFilters.accountId}
                  <button
                    data-compact-control="true"
                    type="button"
                    aria-label="Clear account filter"
                    onClick={() => updateTxFilters((f) => ({ ...f, accountId: "" }))}
                    className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </Badge>
              )}
              {txFilters.category && (
                <Badge tone="primary" className="gap-1 pr-1">
                  Category: {txFilters.category.replace(/\s*:\s*/g, " › ")}
                  <button
                    data-compact-control="true"
                    type="button"
                    aria-label="Clear category filter"
                    onClick={() => updateTxFilters((f) => ({ ...f, category: "" }))}
                    className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </Badge>
              )}
              {txFilters.payee && (
                <Badge tone="primary" className="gap-1 pr-1">
                  Payee: {txFilters.payee}
                  <button
                    data-compact-control="true"
                    type="button"
                    aria-label="Clear payee filter"
                    onClick={() => updateTxFilters((f) => ({ ...f, payee: "" }))}
                    className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </Badge>
              )}
              {txFilters.tag && (
                <Badge tone="primary" className="gap-1 pr-1">
                  Tag: {txFilters.tag === "__none__" ? "No tags" : `#${txFilters.tag}`}
                  <button
                    data-compact-control="true"
                    type="button"
                    aria-label="Clear tag filter"
                    onClick={() => updateTxFilters((f) => ({ ...f, tag: "" }))}
                    className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </Badge>
              )}
              {(txFilters.amountMore.trim() || txFilters.amountLess.trim()) && (
                <Badge tone="primary" className="gap-1 pr-1">
                  Amount: {txFilters.amountMore.trim() || "0"} – {txFilters.amountLess.trim() || "∞"}
                  <button
                    data-compact-control="true"
                    type="button"
                    aria-label="Clear amount filter"
                    onClick={() =>
                      updateTxFilters((f) => ({ ...f, amountMore: "", amountLess: "" }))
                    }
                    className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </Badge>
              )}
              {txFilters.text.trim() && (
                <Badge tone="primary" className="gap-1 pr-1">
                  Search: &ldquo;{txFilters.text.trim()}&rdquo;
                  <button
                    data-compact-control="true"
                    type="button"
                    aria-label="Clear search text"
                    onClick={() => updateTxFilters((f) => ({ ...f, text: "" }))}
                    className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </Badge>
              )}
            </div>
          )}

          {showAdvancedFilters && (
            <div className="grid gap-3 rounded-xl border border-border bg-surface-2/35 p-3.5 sm:grid-cols-2 lg:grid-cols-4">
              <div className="sm:col-span-2">
                <CategoryCascadeSelect
                  categories={categoriesQ.data}
                  value={txFilters.category}
                  onChange={(category) => updateTxFilters((f) => ({ ...f, category }))}
                  allowCreate={false}
                />
              </div>

              <Field label="Merchant / Payee">
                {(fieldId) => (
                  <>
                    <Input
                      id={fieldId}
                      list={`${domId}-payees`}
                      value={txFilters.payee}
                      onChange={(e) => updateTxFilters((f) => ({ ...f, payee: e.target.value }))}
                      placeholder="Any merchant…"
                    />
                    <datalist id={`${domId}-payees`}>
                      {knownPayees.map((p) => (
                        <option key={p} value={p} />
                      ))}
                    </datalist>
                  </>
                )}
              </Field>

              <Field label="Tag">
                {(fieldId) => (
                  <Select
                    id={fieldId}
                    value={txFilters.tag}
                    onChange={(e) => updateTxFilters((f) => ({ ...f, tag: e.target.value }))}
                  >
                    <option value="">Any tag</option>
                    <option value="__none__">No tags</option>
                    {tagsQ.data?.map((t) => (
                      <option key={t.id} value={t.attributes.tag}>
                        {t.attributes.tag}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>

              <Field label="Min amount">
                {(fieldId) => (
                  <Input
                    id={fieldId}
                    inputMode="decimal"
                    placeholder="0.00"
                    value={txFilters.amountMore}
                    onChange={(e) =>
                      updateTxFilters((f) => ({ ...f, amountMore: e.target.value }))
                    }
                  />
                )}
              </Field>

              <Field label="Max amount">
                {(fieldId) => (
                  <Input
                    id={fieldId}
                    inputMode="decimal"
                    placeholder="1000"
                    value={txFilters.amountLess}
                    onChange={(e) =>
                      updateTxFilters((f) => ({ ...f, amountLess: e.target.value }))
                    }
                  />
                )}
              </Field>
            </div>
          )}
        </search>

        {/* Transactions List */}
        {allBudgetTxQ.isLoading ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        ) : filteredAnalysis.filteredGroups.length === 0 ? (
          <EmptyState
            title={
              hasLocalTxFilters
                ? "No matching transactions in this budget"
                : period === "all"
                  ? "No transactions recorded under this budget yet"
                  : `No transactions in ${formatDirectPeriodLabel(startDate, endDate)}`
            }
          >
            {hasLocalTxFilters
              ? "Try adjusting or resetting your filters above."
              : "Click another month in the table above or switch the period to All time."}
          </EmptyState>
        ) : (
          <>
            <div className="-mx-4 sm:-mx-5 flex flex-col divide-y divide-border border-t border-border">
              {visibleDailySections.map((sec, idx) => (
                <div key={sec.key} className={cn("flex flex-col", idx >= 5 && "cv-auto-card")}>
                  <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-surface-2/70 px-4 sm:px-5 py-2 text-xs">
                    <span className="font-semibold text-fg/90">{sec.label}</span>
                    <span className="font-mono font-semibold text-danger tabular">
                      <Money
                        amount={sec.daySpent.neg().toString()}
                        code={budgetCode}
                        decimals={budgetDecimals}
                        signed={sec.daySpent.gt(0)}
                      />
                    </span>
                  </div>
                  <ul className="divide-y divide-border px-4 sm:px-5">
                    {sec.items.map((g) => (
                      <TransactionRow
                        key={g.id}
                        group={g}
                        compactDate
                        onEdit={(tx) => setEditingTx(tx)}
                        onDelete={scheduleDelete}
                      />
                    ))}
                  </ul>
                </div>
              ))}
            </div>

            {filteredAnalysis.txCount > visibleCount && (
              <div className="mt-2 flex justify-center border-t border-border/60 pt-3">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setVisibleCount((c) => c + 60)}
                >
                  Show more ({filteredAnalysis.txCount - visibleCount} remaining)
                </Button>
              </div>
            )}
          </>
        )}
      </Card>

      {budgetRes && (
        <BudgetConfigModal
          open={configOpen}
          onClose={() => setConfigOpen(false)}
          budget={budgetRes}
        />
      )}

      {selectedPeriodRow && period !== "all" && (
        <BudgetAdjustModal
          open={adjustOpen}
          onClose={() => setAdjustOpen(false)}
          row={selectedPeriodRow}
          start={startDate || defaultMonth.start}
          end={endDate || defaultMonth.end}
          periodLabel={formatDirectPeriodLabel(startDate, endDate)}
        />
      )}

      {editingTx && (
        <EditTransactionModal
          key={editingTx.id}
          group={editingTx}
          accounts={accountsQ.data}
          categories={categoriesQ.data}
          onClose={() => setEditingTx(null)}
        />
      )}
    </div>
  );
}
