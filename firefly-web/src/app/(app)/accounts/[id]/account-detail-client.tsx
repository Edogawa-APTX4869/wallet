"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  ArrowDownLeft,
  ArrowLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Filter,
  HandHeart,
  Pencil,
  Plus,
  Receipt,
  RotateCcw,
  Search,
  Sparkles,
  TrendingDown,
  TrendingUp,
  X,
} from "lucide-react";
import { api, getAll } from "@/lib/firefly/api";
import type { Account, Resource, TransactionGroup, TransactionSplit } from "@/lib/firefly/types";
import {
  formatDirectPeriodLabel,
  getPresetDateRange,
  resolvePresetForDateRange,
  stepPeriod,
  type PeriodPreset,
} from "@/lib/filter-presets";
import { mergePendingTransactionsIntoGroups } from "@/lib/offline-store";
import { useOfflineSync } from "@/lib/offline-sync";
import {
  buildLiabilityActionHref,
  buildLiabilityUpdatePayload,
  isLiabilityAccount,
} from "@/lib/liability-actions";
import { buildContextualNewTxHref } from "@/lib/recent-selections";
import { CategoryCascadeSelect } from "@/components/category-cascade";
import { DirectPeriodControl } from "@/components/direct-period-picker";
import { ForgiveLoanModal } from "@/components/forgive-loan-modal";
import { inferAccountDefaultStyle, ResourceIconBadge } from "@/components/resource-icon";
import { EditTransactionModal } from "@/components/edit-transaction-modal";
import {
  resolveSplitAmountForAccount,
  TransactionRow,
} from "@/components/transaction-row";
import { cn, formatDate, isoDate, monthRange } from "@/lib/utils";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBox,
  Field,
  Input,
  ModalSheet,
  Money,
  PageHeader,
  Select,
  Skeleton,
} from "@/components/ui";
import { useToast } from "@/components/providers";

export interface AccountKpiStats {
  inflow: Decimal;
  outflow: Decimal;
  netChange: Decimal;
  count: number;
}

export function computeAccount30dKpi(
  groups: Array<{ attributes: { transactions: Array<{ type: string; amount: string; destination_id?: string | null; source_id?: string | null; foreign_amount?: string | null }> } }>,
  accountId: string,
): AccountKpiStats {
  let inflow = new Decimal(0);
  let outflow = new Decimal(0);
  let count = 0;

  for (const group of groups || []) {
    for (const split of group.attributes?.transactions || []) {
      let rawDec: Decimal;
      try {
        rawDec = new Decimal(split.amount || "0");
      } catch {
        rawDec = new Decimal(0);
      }
      const amt = rawDec.abs();

      if (split.type === "deposit") {
        if (split.destination_id === accountId || !split.destination_id) {
          inflow = inflow.plus(amt);
          count++;
        }
      } else if (split.type === "withdrawal") {
        if (split.source_id === accountId) {
          outflow = outflow.plus(amt);
          count++;
        }
      } else if (split.type === "transfer") {
        let matched = false;
        if (split.destination_id === accountId) {
          let destAmt = amt;
          if (split.foreign_amount && split.foreign_amount.trim()) {
            try {
              destAmt = new Decimal(split.foreign_amount.trim()).abs();
            } catch {
              destAmt = amt;
            }
          }
          inflow = inflow.plus(destAmt);
          matched = true;
        }
        if (split.source_id === accountId) {
          outflow = outflow.plus(amt);
          matched = true;
        }
        if (matched) {
          count++;
        }
      } else if (split.type === "opening balance" || split.type === "reconciliation") {
        if (split.destination_id === accountId && split.source_id !== accountId) {
          inflow = inflow.plus(amt);
          count++;
        } else if (split.source_id === accountId && split.destination_id !== accountId) {
          outflow = outflow.plus(amt);
          count++;
        } else if (
          split.destination_id === accountId ||
          split.source_id === accountId ||
          (!split.destination_id && !split.source_id)
        ) {
          if (rawDec.gte(0)) {
            inflow = inflow.plus(amt);
          } else {
            outflow = outflow.plus(amt);
          }
          count++;
        }
      }
    }
  }

  return {
    inflow,
    outflow,
    netChange: inflow.minus(outflow),
    count,
  };
}

export type AccountPeriodSelection = "all" | PeriodPreset;

export interface AccountTxFilters {
  text: string;
  flow: "" | "in" | "out" | "withdrawal" | "deposit" | "transfer";
  category: string;
  counterparty: string;
  budget: string;
  tag: string;
  period: AccountPeriodSelection;
  dateAfter: string;
  dateBefore: string;
  amountMore: string;
  amountLess: string;
}

export const EMPTY_ACCOUNT_TX_FILTERS: AccountTxFilters = {
  text: "",
  flow: "",
  category: "",
  counterparty: "",
  budget: "",
  tag: "",
  period: "all",
  dateAfter: "",
  dateBefore: "",
  amountMore: "",
  amountLess: "",
};

export interface AccountGroupMetrics {
  touched: boolean;
  inflow: Decimal;
  outflow: Decimal;
  expenseOnly: Decimal;
  incomeOnly: Decimal;
  transferIn: Decimal;
  transferOut: Decimal;
  netDelta: Decimal;
  hasDeposit: boolean;
  hasWithdrawal: boolean;
  hasTransfer: boolean;
  categories: string[];
  counterparties: string[];
  budgets: string[];
  tags: string[];
  hasUnbudgetedWithdrawal: boolean;
}

export function computeAccountGroupMetrics(
  group: Resource<TransactionGroup>,
  accountId: string,
  accountCurrencyCode?: string | null,
): AccountGroupMetrics {
  let touched = false;
  let inflow = new Decimal(0);
  let outflow = new Decimal(0);
  let expenseOnly = new Decimal(0);
  let incomeOnly = new Decimal(0);
  let transferIn = new Decimal(0);
  let transferOut = new Decimal(0);
  let hasDeposit = false;
  let hasWithdrawal = false;
  let hasTransfer = false;
  let hasUnbudgetedWithdrawal = false;

  const categories = new Set<string>();
  const counterparties = new Set<string>();
  const budgets = new Set<string>();
  const tags = new Set<string>();

  for (const split of group.attributes?.transactions || []) {
    const amt = resolveSplitAmountForAccount(split as TransactionSplit, accountId, accountCurrencyCode);
    let splitTouches = false;

    if (split.type === "deposit") {
      if (split.destination_id === accountId || !split.destination_id) {
        inflow = inflow.plus(amt);
        incomeOnly = incomeOnly.plus(amt);
        hasDeposit = true;
        splitTouches = true;
        if (split.source_name?.trim()) counterparties.add(split.source_name.trim());
      }
    } else if (split.type === "withdrawal") {
      if (split.source_id === accountId) {
        outflow = outflow.plus(amt);
        expenseOnly = expenseOnly.plus(amt);
        hasWithdrawal = true;
        splitTouches = true;
        if (!split.budget_id && !split.budget_name?.trim()) {
          hasUnbudgetedWithdrawal = true;
        }
        if (split.destination_name?.trim()) counterparties.add(split.destination_name.trim());
      }
    } else if (split.type === "transfer") {
      if (split.destination_id === accountId && split.source_id !== accountId) {
        inflow = inflow.plus(amt);
        transferIn = transferIn.plus(amt);
        hasTransfer = true;
        splitTouches = true;
        if (split.source_name?.trim()) counterparties.add(split.source_name.trim());
      } else if (split.source_id === accountId && split.destination_id !== accountId) {
        outflow = outflow.plus(amt);
        transferOut = transferOut.plus(amt);
        hasTransfer = true;
        splitTouches = true;
        if (split.destination_name?.trim()) counterparties.add(split.destination_name.trim());
      }
    } else if (split.type === "opening balance" || split.type === "reconciliation") {
      if (split.destination_id === accountId && split.source_id !== accountId) {
        inflow = inflow.plus(amt);
        splitTouches = true;
      } else if (split.source_id === accountId && split.destination_id !== accountId) {
        outflow = outflow.plus(amt);
        splitTouches = true;
      } else if (
        split.destination_id === accountId ||
        split.source_id === accountId ||
        (!split.destination_id && !split.source_id)
      ) {
        let rawSigned = new Decimal(0);
        try {
          rawSigned = new Decimal(split.amount || 0);
        } catch {
          rawSigned = new Decimal(0);
        }
        if (rawSigned.gte(0)) {
          inflow = inflow.plus(amt);
        } else {
          outflow = outflow.plus(amt);
        }
        splitTouches = true;
      }
    }

    if (splitTouches) {
      touched = true;
      if (split.category_name?.trim()) categories.add(split.category_name.trim());
      if (split.budget_name?.trim()) budgets.add(split.budget_name.trim());
      for (const t of split.tags ?? []) {
        if (t?.trim()) tags.add(t.trim());
      }
    }
  }

  return {
    touched,
    inflow,
    outflow,
    expenseOnly,
    incomeOnly,
    transferIn,
    transferOut,
    netDelta: inflow.minus(outflow),
    hasDeposit,
    hasWithdrawal,
    hasTransfer,
    categories: [...categories],
    counterparties: [...counterparties],
    budgets: [...budgets],
    tags: [...tags],
    hasUnbudgetedWithdrawal,
  };
}

/**
 * Computes the exact account balance immediately AFTER each transaction group in the account ledger,
 * anchored at `currentBalance` (as of `currentBalanceDate` when provided).
 */
export function computeAccountRunningBalances(params: {
  groups: Array<Resource<TransactionGroup>>;
  accountId: string;
  currentBalance: string | number | null | undefined;
  currentBalanceDate?: string | null;
  accountCurrencyCode?: string | null;
}): Map<string, Decimal> {
  const { groups, accountId, currentBalance, currentBalanceDate, accountCurrencyCode } = params;
  const out = new Map<string, Decimal>();
  if (!groups || groups.length === 0) return out;

  let anchor = new Decimal(0);
  try {
    anchor = new Decimal(currentBalance ?? 0);
  } catch {
    anchor = new Decimal(0);
  }

  // Ensure newest-first order while preserving Firefly's relative order for identical timestamps
  const indexed = groups.map((g, idx) => ({
    g,
    idx,
    dateStr: g.attributes.transactions[0]?.date ?? "",
    ymd: (g.attributes.transactions[0]?.date ?? "").slice(0, 10),
  }));
  indexed.sort((a, b) => {
    if (a.dateStr !== b.dateStr) return b.dateStr.localeCompare(a.dateStr);
    return a.idx - b.idx;
  });

  const cutoffYmd =
    currentBalanceDate && /^\d{4}-\d{2}-\d{2}/.test(currentBalanceDate)
      ? currentBalanceDate.slice(0, 10)
      : "";

  const futureItems = cutoffYmd ? indexed.filter((it) => it.ymd && it.ymd > cutoffYmd) : [];
  const pastOrTodayItems = cutoffYmd
    ? indexed.filter((it) => !it.ymd || it.ymd <= cutoffYmd)
    : indexed;

  // Walk backwards through past/today items from anchor
  let running = anchor;
  for (const { g } of pastOrTodayItems) {
    out.set(g.id, running);
    const { netDelta } = computeAccountGroupMetrics(g, accountId, accountCurrencyCode);
    running = running.minus(netDelta);
  }

  // Walk forwards through any post-dated future items from anchor
  if (futureItems.length > 0) {
    let futureRunning = anchor;
    for (const { g } of [...futureItems].reverse()) {
      const { netDelta } = computeAccountGroupMetrics(g, accountId, accountCurrencyCode);
      futureRunning = futureRunning.plus(netDelta);
      out.set(g.id, futureRunning);
    }
  }

  return out;
}

function matchesAccountCategoryFilter(actualCategories: string[], filterValue: string): boolean {
  const needle = filterValue.trim().toLowerCase();
  if (!needle) return true;
  if (actualCategories.length === 0) return false;
  const isParentOnly = !needle.includes(":");
  return actualCategories.some((cat) => {
    const lower = cat.trim().toLowerCase();
    if (lower === needle) return true;
    if (isParentOnly && lower.startsWith(`${needle}:`)) {
      return true;
    }
    if (isParentOnly) {
      const head = lower.split(":")[0]?.trim();
      if (head === needle) return true;
    }
    return false;
  });
}

function formatAccountDayLabel(ymd: string, todayIso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return "Recent";
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  const formatted = dt.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  if (ymd === todayIso) return `Today · ${formatted}`;
  const yest = new Date(Date.UTC(y, m - 1, d));
  const [ty, tm, td] = todayIso.split("-").map(Number);
  const yestTarget = new Date(Date.UTC(ty, tm - 1, td - 1));
  if (yest.getTime() === yestTarget.getTime()) return `Yesterday · ${formatted}`;
  return formatted;
}

export interface AccountDailySection {
  key: string;
  label: string;
  netSum: Decimal;
  items: Array<Resource<TransactionGroup>>;
}

export interface AccountFilteredSummary {
  filteredGroups: Array<Resource<TransactionGroup>>;
  inflowSum: Decimal;
  outflowSum: Decimal;
  expenseOnlySum: Decimal;
  incomeOnlySum: Decimal;
  transferInSum: Decimal;
  transferOutSum: Decimal;
  transferVolume: Decimal;
  netSum: Decimal;
  inflowCount: number;
  outflowCount: number;
  expenseCount: number;
  incomeCount: number;
  transferCount: number;
  totalCount: number;
  topCategory: { name: string; amount: Decimal } | null;
  topPayee: { name: string; amount: Decimal } | null;
  dailySections: AccountDailySection[];
}

export function hasActiveAccountTxFilters(f: AccountTxFilters): boolean {
  return Boolean(
    f.text.trim() ||
      f.flow ||
      f.category.trim() ||
      f.counterparty.trim() ||
      f.budget.trim() ||
      f.tag.trim() ||
      f.period !== "all" ||
      f.dateAfter.trim() ||
      f.dateBefore.trim() ||
      f.amountMore.trim() ||
      f.amountLess.trim(),
  );
}

export function filterAndSummarizeAccountTransactions(params: {
  groups: Array<Resource<TransactionGroup>>;
  accountId: string;
  accountCurrencyCode?: string | null;
  filters: AccountTxFilters;
  todayIso?: string;
}): AccountFilteredSummary {
  const {
    groups,
    accountId,
    accountCurrencyCode,
    filters,
    todayIso = isoDate(),
  } = params;

  const startBound = filters.dateAfter.trim();
  const endBound = filters.dateBefore.trim();
  const qLower = filters.text.trim().toLowerCase();
  const cpLower = filters.counterparty.trim().toLowerCase();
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
  let inflowSum = new Decimal(0);
  let outflowSum = new Decimal(0);
  let expenseOnlySum = new Decimal(0);
  let incomeOnlySum = new Decimal(0);
  let transferInSum = new Decimal(0);
  let transferOutSum = new Decimal(0);
  let inflowCount = 0;
  let outflowCount = 0;
  let expenseCount = 0;
  let incomeCount = 0;
  let transferCount = 0;

  const categoryTotals = new Map<string, Decimal>();
  const payeeTotals = new Map<string, Decimal>();
  const dayMap = new Map<string, AccountDailySection>();

  for (const g of groups) {
    const metrics = computeAccountGroupMetrics(g, accountId, accountCurrencyCode);
    if (!metrics.touched) continue;

    const firstDate = (g.attributes.transactions[0]?.date || "").slice(0, 10);
    if (startBound && firstDate && firstDate < startBound) continue;
    if (endBound && firstDate && firstDate > endBound) continue;

    if (filters.flow === "in" && !metrics.netDelta.gt(0)) continue;
    if (filters.flow === "out" && !metrics.netDelta.lt(0)) continue;
    if (filters.flow === "withdrawal" && !metrics.hasWithdrawal) continue;
    if (filters.flow === "deposit" && !metrics.hasDeposit) continue;
    if (filters.flow === "transfer" && !metrics.hasTransfer) continue;

    if (!matchesAccountCategoryFilter(metrics.categories, filters.category)) continue;

    if (cpLower) {
      const matchedCp = metrics.counterparties.some((c) => c.toLowerCase().includes(cpLower));
      if (!matchedCp) continue;
    }

    if (filters.budget.trim()) {
      if (filters.budget === "__none__") {
        if (!metrics.hasUnbudgetedWithdrawal) continue;
      } else {
        const bNeedle = filters.budget.trim().toLowerCase();
        if (!metrics.budgets.some((b) => b.toLowerCase() === bNeedle)) continue;
      }
    }

    if (filters.tag.trim()) {
      if (filters.tag === "__none__") {
        if (metrics.tags.length > 0) continue;
      } else {
        const tNeedle = filters.tag.trim().toLowerCase();
        if (!metrics.tags.some((t) => t.toLowerCase() === tNeedle)) continue;
      }
    }

    const absImpact = metrics.netDelta.abs().gt(0)
      ? metrics.netDelta.abs()
      : metrics.inflow.plus(metrics.outflow);
    if (minDec && absImpact.lt(minDec)) continue;
    if (maxDec && absImpact.gt(maxDec)) continue;

    if (qLower) {
      const splits = g.attributes.transactions;
      const haystack = [
        g.attributes.group_title ?? "",
        ...splits.flatMap((s) => [
          s.description ?? "",
          s.source_name ?? "",
          s.destination_name ?? "",
          s.category_name ?? "",
          s.budget_name ?? "",
          s.bill_name ?? "",
          s.notes ?? "",
          s.amount ?? "",
          s.foreign_amount ?? "",
          ...(s.tags ?? []),
        ]),
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(qLower)) continue;
    }

    filteredGroups.push(g);
    inflowSum = inflowSum.plus(metrics.inflow);
    outflowSum = outflowSum.plus(metrics.outflow);
    expenseOnlySum = expenseOnlySum.plus(metrics.expenseOnly);
    incomeOnlySum = incomeOnlySum.plus(metrics.incomeOnly);
    transferInSum = transferInSum.plus(metrics.transferIn);
    transferOutSum = transferOutSum.plus(metrics.transferOut);

    if (metrics.inflow.gt(0)) inflowCount++;
    if (metrics.outflow.gt(0)) outflowCount++;
    if (metrics.hasWithdrawal) expenseCount++;
    if (metrics.hasDeposit) incomeCount++;
    if (metrics.hasTransfer) transferCount++;

    for (const s of g.attributes.transactions) {
      if (s.type === "withdrawal" && s.source_id === accountId) {
        const splitAmt = resolveSplitAmountForAccount(s, accountId, accountCurrencyCode);
        const cat = (s.category_name || "").trim();
        if (cat) {
          categoryTotals.set(cat, (categoryTotals.get(cat) ?? new Decimal(0)).plus(splitAmt));
        }
        const payee = (s.destination_name || "").trim();
        if (payee) {
          payeeTotals.set(payee, (payeeTotals.get(payee) ?? new Decimal(0)).plus(splitAmt));
        }
      }
    }

    const dayKey = firstDate || "unknown";
    let daySec = dayMap.get(dayKey);
    if (!daySec) {
      daySec = {
        key: dayKey,
        label: formatAccountDayLabel(dayKey, todayIso),
        netSum: new Decimal(0),
        items: [],
      };
      dayMap.set(dayKey, daySec);
    }
    daySec.netSum = daySec.netSum.plus(metrics.netDelta);
    daySec.items.push(g);
  }

  let topCategory: { name: string; amount: Decimal } | null = null;
  for (const [name, amount] of categoryTotals.entries()) {
    if (!topCategory || amount.gt(topCategory.amount)) {
      topCategory = { name, amount };
    }
  }

  let topPayee: { name: string; amount: Decimal } | null = null;
  for (const [name, amount] of payeeTotals.entries()) {
    if (!topPayee || amount.gt(topPayee.amount)) {
      topPayee = { name, amount };
    }
  }

  return {
    filteredGroups,
    inflowSum,
    outflowSum,
    expenseOnlySum,
    incomeOnlySum,
    transferInSum,
    transferOutSum,
    transferVolume: transferInSum.plus(transferOutSum),
    netSum: inflowSum.minus(outflowSum),
    inflowCount,
    outflowCount,
    expenseCount,
    incomeCount,
    transferCount,
    totalCount: filteredGroups.length,
    topCategory,
    topPayee,
    dailySections: [...dayMap.values()],
  };
}

export function formatAccountRole(roleOrType?: string | null): string {
  if (!roleOrType) return "—";
  switch (roleOrType) {
    case "defaultAsset":
      return "Default asset account";
    case "savingAsset":
      return "Savings account";
    case "sharedAsset":
      return "Shared asset account";
    case "ccAsset":
      return "Credit card account";
    case "cashWalletAsset":
      return "Cash wallet";
    case "loan":
      return "Loan liability";
    case "debt":
      return "Debt liability";
    case "mortgage":
      return "Mortgage liability";
    case "credit_card":
      return "Credit card liability";
    case "asset":
      return "Asset account";
    case "liability":
    case "liabilities":
      return "Liability account";
    case "expense":
      return "Expense account";
    case "revenue":
      return "Revenue account";
    default:
      return roleOrType;
  }
}

export function AccountDetailClient({ id }: { id: string }) {
  const router = useRouter();
  const qc = useQueryClient();
  const toast = useToast();
  const offlineSync = useOfflineSync();
  const filterDomId = useId();
  const [editing, setEditing] = useState(false);
  const [forgiveOpen, setForgiveOpen] = useState(false);
  const [editingTx, setEditingTx] = useState<Resource<TransactionGroup> | null>(null);
  const [txFilters, setTxFilters] = useState<AccountTxFilters>(EMPTY_ACCOUNT_TX_FILTERS);
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);
  const [visibleCount, setVisibleCount] = useState(60);

  const updateTxFilters = (updater: AccountTxFilters | ((prev: AccountTxFilters) => AccountTxFilters)) => {
    setTxFilters(updater);
    setVisibleCount(60);
  };

  const applyAccountPeriod = (nextPeriod: AccountPeriodSelection) => {
    if (nextPeriod === "all") {
      updateTxFilters((f) => ({ ...f, period: "all", dateAfter: "", dateBefore: "" }));
      return;
    }
    if (nextPeriod === "custom") {
      const fallback = monthRange(0);
      updateTxFilters((f) => ({
        ...f,
        period: "custom",
        dateAfter: f.dateAfter || fallback.start,
        dateBefore: f.dateBefore || fallback.end,
      }));
      setShowAdvancedFilters(true);
      return;
    }
    const range = getPresetDateRange(nextPeriod);
    updateTxFilters((f) => ({
      ...f,
      period: nextPeriod,
      dateAfter: range.startDate,
      dateBefore: range.endDate,
    }));
  };

  const applyAccountDateRange = (start: string, end: string) => {
    const nextPreset = resolvePresetForDateRange(start, end);
    updateTxFilters((f) => ({
      ...f,
      period: nextPreset,
      dateAfter: start,
      dateBefore: end,
    }));
  };

  const stepAccountPeriod = (direction: -1 | 1) => {
    if (txFilters.period === "all") return;
    const baseStart = txFilters.dateAfter || monthRange(0).start;
    const baseEnd = txFilters.dateBefore || monthRange(0).end;
    const next = stepPeriod(txFilters.period, baseStart, baseEnd, direction);
    const nextPreset = resolvePresetForDateRange(next.startDate, next.endDate);
    updateTxFilters((f) => ({
      ...f,
      period: nextPreset,
      dateAfter: next.startDate,
      dateBefore: next.endDate,
    }));
  };

  const handleBack = () => {
    if (typeof window !== "undefined" && window.history.length > 1) {
      router.back();
    } else {
      router.push("/accounts");
    }
  };

  const todayIso = useMemo(() => isoDate(), []);
  const currentMonth = useMemo(() => monthRange(0), []);

  const accQ = useQuery({
    queryKey: ["account", id],
    queryFn: () => api.account(id),
  });

  const ledgerQ = useQuery({
    queryKey: ["transactions", "account", id, "ledger"],
    queryFn: () => getAll<TransactionGroup>(`accounts/${id}/transactions`, { limit: 100 }, 10),
    staleTime: 30_000,
  });

  const categoriesQ = useQuery({
    queryKey: ["categories-list"],
    queryFn: () => api.categories(),
    enabled: showAdvancedFilters || Boolean(txFilters.category),
    staleTime: 5 * 60_000,
  });
  const budgetsQ = useQuery({
    queryKey: ["budgets-list"],
    queryFn: () => api.budgets(currentMonth.start, currentMonth.end),
    enabled: showAdvancedFilters || Boolean(txFilters.budget),
    staleTime: 5 * 60_000,
  });
  const tagsQ = useQuery({
    queryKey: ["tags-list"],
    queryFn: api.tags,
    enabled: showAdvancedFilters || Boolean(txFilters.tag),
    staleTime: 5 * 60_000,
  });

  const { start30d, end30d } = useMemo(() => {
    const end = new Date();
    const start = new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
    return { start30d: isoDate(start), end30d: isoDate(end) };
  }, []);

  const kpiQ = useQuery({
    queryKey: ["account-transactions-30d", id, start30d, end30d],
    queryFn: () => getAll<TransactionGroup>(`accounts/${id}/transactions`, { start: start30d, end: end30d }),
    staleTime: 60_000,
  });

  const stats = useMemo(() => {
    return computeAccount30dKpi(kpiQ.data ?? [], id);
  }, [kpiQ.data, id]);

  // If the account has > 1,000 transactions and the user filters to a date range older than the loaded ledger tail, fetch that exact range.
  const oldestLedgerYmd = useMemo(() => {
    const list = ledgerQ.data ?? [];
    if (list.length === 0) return "";
    return (list[list.length - 1]?.attributes.transactions[0]?.date ?? "").slice(0, 10);
  }, [ledgerQ.data]);

  const needsDeepRangeFetch = Boolean(
    txFilters.dateAfter &&
      (ledgerQ.data?.length ?? 0) >= 1000 &&
      oldestLedgerYmd &&
      txFilters.dateAfter < oldestLedgerYmd,
  );

  const deepRangeQ = useQuery({
    queryKey: ["transactions", "account", id, "range", txFilters.dateAfter, txFilters.dateBefore],
    queryFn: () =>
      getAll<TransactionGroup>(
        `accounts/${id}/transactions`,
        {
          start: txFilters.dateAfter,
          ...(txFilters.dateBefore ? { end: txFilters.dateBefore } : {}),
          limit: 100,
        },
        10,
      ),
    enabled: needsDeepRangeFetch,
    staleTime: 30_000,
  });

  const delMut = useMutation({
    mutationFn: (txId: string) => api.deleteTransaction(txId),
    onSuccess: () => {
      toast("Transaction deleted", "info");
      qc.invalidateQueries({ queryKey: ["transactions"] });
      qc.invalidateQueries({ queryKey: ["account", id] });
      qc.invalidateQueries({ queryKey: ["accounts"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
      qc.invalidateQueries({ queryKey: ["account-transactions-30d", id] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const updateMut = useMutation({
    mutationFn: (payload: Partial<Account>) => api.updateAccount(id, payload),
    onSuccess: () => {
      toast("Account updated successfully", "success");
      setEditing(false);
      qc.invalidateQueries({ queryKey: ["account", id] });
      qc.invalidateQueries({ queryKey: ["accounts"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
      qc.invalidateQueries({ queryKey: ["summary"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  // Keyboard shortcut 'e' to quickly edit
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const el = e.target as HTMLElement;
      if (el.closest("input, textarea, select, [contenteditable=true]")) return;
      if (e.key === "e" || e.key === "E") {
        e.preventDefault();
        setEditing(true);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const a = accQ.data?.attributes;
  const inferred = a ? inferAccountDefaultStyle(a, Number(id) || 0) : { icon: "Landmark", color: "#6366f1" };

  const ledgerGroups = useMemo(() => {
    const merged = mergePendingTransactionsIntoGroups(ledgerQ.data ?? [], offlineSync.queue);
    return merged.filter((g) => computeAccountGroupMetrics(g, id, a?.currency_code).touched);
  }, [ledgerQ.data, offlineSync.queue, id, a?.currency_code]);

  const groups = ledgerGroups;

  const runningBalanceMap = useMemo(
    () =>
      computeAccountRunningBalances({
        groups: ledgerGroups,
        accountId: id,
        currentBalance: a?.current_balance,
        currentBalanceDate: a?.current_balance_date || todayIso,
        accountCurrencyCode: a?.currency_code,
      }),
    [ledgerGroups, id, a?.current_balance, a?.current_balance_date, a?.currency_code, todayIso],
  );

  const knownCounterparties = useMemo(() => {
    const set = new Set<string>();
    for (const g of ledgerGroups) {
      const m = computeAccountGroupMetrics(g, id, a?.currency_code);
      for (const cp of m.counterparties) {
        if (cp) set.add(cp);
      }
    }
    return [...set].sort((x, y) => x.localeCompare(y));
  }, [ledgerGroups, id, a?.currency_code]);

  const sourceGroupsForFilter = needsDeepRangeFetch && deepRangeQ.data ? deepRangeQ.data : ledgerGroups;

  const accountSummary = useMemo(
    () =>
      filterAndSummarizeAccountTransactions({
        groups: sourceGroupsForFilter,
        accountId: id,
        accountCurrencyCode: a?.currency_code,
        filters: txFilters,
        todayIso,
      }),
    [sourceGroupsForFilter, id, a?.currency_code, txFilters, todayIso],
  );

  const visibleDailySections = useMemo(() => {
    const out: AccountDailySection[] = [];
    let remaining = visibleCount;
    for (const sec of accountSummary.dailySections) {
      if (remaining <= 0) break;
      if (sec.items.length <= remaining) {
        out.push(sec);
        remaining -= sec.items.length;
      } else {
        out.push({
          ...sec,
          items: sec.items.slice(0, remaining),
        });
        remaining = 0;
      }
    }
    return out;
  }, [accountSummary.dailySections, visibleCount]);

  const hasActiveFilters = hasActiveAccountTxFilters(txFilters);
  const advancedFilterCount =
    (txFilters.category.trim() ? 1 : 0) +
    (txFilters.counterparty.trim() ? 1 : 0) +
    (txFilters.budget.trim() ? 1 : 0) +
    (txFilters.tag.trim() ? 1 : 0) +
    (txFilters.amountMore.trim() || txFilters.amountLess.trim() ? 1 : 0) +
    (txFilters.period === "custom" ? 1 : 0);
  const isTxLoading = ledgerQ.isLoading || (needsDeepRangeFetch && deepRangeQ.isLoading);

  // Compute 30-day percentage change & daily balance trend for Wallet Hero Chart
  const { pctChange30d, chartPoints30d } = useMemo(() => {
    const curBal = new Decimal(a?.current_balance || 0);
    const prevBal = curBal.minus(stats.netChange);
    let pct = 0;
    if (!prevBal.isZero()) {
      pct = Math.round(stats.netChange.div(prevBal.abs()).mul(100).toNumber());
    } else if (!stats.netChange.isZero()) {
      pct = stats.netChange.gt(0) ? 100 : -100;
    }

    // Build daily net changes over last 30 days
    const dailyDelta = new Map<string, Decimal>();
    for (const g of kpiQ.data ?? []) {
      for (const s of g.attributes?.transactions || []) {
        const day = (s.date || "").slice(0, 10);
        if (!day) continue;
        let amt = new Decimal(0);
        try {
          amt = new Decimal(s.amount || 0).abs();
        } catch {
          amt = new Decimal(0);
        }
        let delta = new Decimal(0);
        if (s.type === "deposit" && (s.destination_id === id || !s.destination_id)) {
          delta = amt;
        } else if (s.type === "withdrawal" && s.source_id === id) {
          delta = amt.negated();
        } else if (s.type === "transfer") {
          if (s.destination_id === id) {
            let destAmt = amt;
            if (s.foreign_amount && s.foreign_amount.trim()) {
              try {
                destAmt = new Decimal(s.foreign_amount.trim()).abs();
              } catch {
                destAmt = amt;
              }
            }
            delta = delta.plus(destAmt);
          }
          if (s.source_id === id) {
            delta = delta.minus(amt);
          }
        }
        if (!delta.isZero()) {
          dailyDelta.set(day, (dailyDelta.get(day) ?? new Decimal(0)).plus(delta));
        }
      }
    }

    const points: Array<{ label: string; Balance: number }> = [];
    let running = curBal;
    const now = new Date();
    const rawDays: Array<{ label: string; balance: number; dateKey: string }> = [];
    for (let i = 0; i <= 30; i++) {
      const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
      const key = isoDate(d);
      const label =
        i === 0
          ? "Today"
          : d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
      rawDays.push({
        label,
        balance: Number(running.toFixed(a?.currency_decimal_places ?? 2)),
        dateKey: key,
      });
      const dayChange = dailyDelta.get(key);
      if (dayChange) {
        running = running.minus(dayChange);
      }
    }
    rawDays.reverse();
    for (const item of rawDays) {
      points.push({ label: item.label, Balance: item.balance });
    }

    return { pctChange30d: pct, chartPoints30d: points };
  }, [a?.current_balance, a?.currency_decimal_places, stats.netChange, kpiQ.data, id]);

  const openingDate = a?.opening_balance_date
    ? formatDate(a.opening_balance_date)
    : (() => {
        for (const group of groups) {
          for (const split of group.attributes.transactions) {
            if (split.type === "opening balance" && split.date) {
              return formatDate(split.date);
            }
          }
        }
        return "—";
      })();

  return (
    <div className="flex flex-col gap-5">
      {accQ.isLoading ? (
        <Skeleton className="h-24" />
      ) : a ? (
        <PageHeader
          title={
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handleBack}
                aria-label="Go back"
                title="Go back to previous page"
                className="hidden md:inline-flex size-10 shrink-0 items-center justify-center rounded-xl border border-border bg-surface text-muted shadow-2xs transition-all hover:bg-surface-2 hover:text-fg active:scale-95"
              >
                <ArrowLeft className="size-5" aria-hidden />
              </button>
              <ResourceIconBadge
                entityType="account"
                entityId={id}
                defaultIcon={inferred.icon}
                defaultColor={inferred.color}
                size="lg"
                editable
              />
              <span className="truncate">{a.name}</span>
            </div>
          }
          subtitle={
            <span className="inline-flex flex-wrap items-center gap-2">
              <Badge>{a.account_role || a.type}</Badge>
              {a.currency_code && <Badge tone="primary">{a.currency_code}</Badge>}
              {a.iban && <span className="font-mono text-xs">IBAN: {a.iban}</span>}
              {a.account_number && <span className="font-mono text-xs">#{a.account_number}</span>}
              {a.include_net_worth === false && <Badge tone="warning">Excluded from net worth</Badge>}
              {a.active === false && <Badge tone="danger">Inactive</Badge>}
            </span>
          }
          actions={
            <div className="flex flex-wrap items-center gap-3">
              <div className="text-right">
                <p className="text-xs text-muted">Current balance</p>
                <p className="text-2xl font-bold">
                  <Money
                    animated
                    amount={a.current_balance}
                    code={a.currency_code}
                    decimals={a.currency_decimal_places}
                    symbol={a.currency_symbol}
                  />
                </p>
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setEditing(true)}
                title="Edit account details (Shortcut: E)"
              >
                <Pencil className="size-4" aria-hidden /> Edit
              </Button>
              <Link href={buildContextualNewTxHref("transfer", id)}>
                <Button variant="secondary" size="sm">
                  <ArrowLeftRight className="size-4" aria-hidden /> Transfer
                </Button>
              </Link>
              <Link href={buildContextualNewTxHref("withdrawal", id)}>
                <Button size="sm">
                  <Plus className="size-4" aria-hidden /> New
                </Button>
              </Link>
            </div>
          }
        />
      ) : null}

      <ErrorBox error={accQ.error || ledgerQ.error || deepRangeQ.error || kpiQ.error} />

      {/* BudgetBakers Wallet-Style Hero Balance & 30-Day Trend Chart Card */}
      {a && (
        <Card className="flex flex-col gap-4 p-4 sm:p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wider text-muted">TODAY</p>
              <div className="mt-0.5 flex items-center gap-2">
                <p className="tabular font-mono text-2xl sm:text-3xl font-bold tracking-tight text-fg">
                  <Money
                    animated
                    amount={a.current_balance}
                    code={a.currency_code}
                    decimals={a.currency_decimal_places}
                    symbol={a.currency_symbol}
                  />
                </p>
                <button
                  data-compact-control="true"
                  type="button"
                  onClick={() => setEditing(true)}
                  aria-label="Edit account balance and details"
                  title="Edit account (Shortcut: E)"
                  className="inline-flex size-8 items-center justify-center rounded-full bg-surface-2 text-muted hover:bg-surface-3 hover:text-fg transition active:scale-95 cursor-pointer"
                >
                  <Pencil className="size-3.5" aria-hidden="true" />
                </button>
              </div>
              {accQ.data && isLiabilityAccount(accQ.data) && (
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  {a.active === false ? (
                    <button
                      type="button"
                      data-compact-control="true"
                      disabled={updateMut.isPending}
                      onClick={() =>
                        updateMut.mutate(buildLiabilityUpdatePayload(accQ.data!, { active: true }))
                      }
                      className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-surface-2 px-3 py-1.5 text-xs font-semibold text-fg hover:bg-surface-3 transition active:scale-95 cursor-pointer disabled:opacity-50"
                    >
                      <RotateCcw className="size-3.5" aria-hidden />
                      <span>{updateMut.isPending ? "Reopening…" : "Reopen loan"}</span>
                    </button>
                  ) : (
                    <>
                      <Link
                        href={buildLiabilityActionHref({
                          account: accQ.data,
                          action: "repay",
                        })}
                        data-compact-control="true"
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition active:scale-95",
                          a.liability_direction === "credit"
                            ? "border-success/35 bg-success-soft/70 text-success hover:bg-success-soft"
                            : "border-primary/35 bg-primary-soft/70 text-primary hover:bg-primary-soft",
                        )}
                      >
                        {a.liability_direction === "credit" ? (
                          <>
                            <ArrowDownLeft className="size-3.5" aria-hidden />
                            <span>They paid me</span>
                          </>
                        ) : (
                          <>
                            <ArrowUpRight className="size-3.5" aria-hidden />
                            <span>I&apos;m paying</span>
                          </>
                        )}
                      </Link>
                      <Link
                        href={buildLiabilityActionHref({
                          account: accQ.data,
                          action: "advance",
                          prefillAmount: false,
                        })}
                        data-compact-control="true"
                        className="inline-flex items-center gap-1 rounded-xl border border-border bg-surface-2 px-3 py-1.5 text-xs font-medium text-fg hover:bg-surface-3 transition active:scale-95"
                      >
                        <Plus className="size-3.5" aria-hidden />
                        <span>{a.liability_direction === "credit" ? "Lend more" : "Borrow more"}</span>
                      </Link>
                      {a.liability_direction === "credit" && (
                        <button
                          type="button"
                          data-compact-control="true"
                          onClick={() => setForgiveOpen(true)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-warning/35 bg-warning-soft/70 px-3 py-1.5 text-xs font-semibold text-warning hover:bg-warning-soft transition active:scale-95 cursor-pointer"
                        >
                          <HandHeart className="size-3.5" aria-hidden />
                          <span>Forgive loan</span>
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

            <div className="text-right">
              <p className="text-xs text-muted">Last 30 days</p>
              <p
                className={cn(
                  "mt-0.5 tabular font-mono text-base sm:text-lg font-bold",
                  pctChange30d > 0
                    ? "text-success"
                    : pctChange30d < 0
                      ? "text-danger"
                      : "text-muted",
                )}
              >
                {pctChange30d > 0 ? `+${pctChange30d}%` : `${pctChange30d}%`}
              </p>
            </div>
          </div>

          <div className="h-44 sm:h-52 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartPoints30d} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                <defs>
                  <linearGradient id={`accGrad-${id}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={inferred.color || "var(--primary)"} stopOpacity={0.32} />
                    <stop offset="95%" stopColor={inferred.color || "var(--primary)"} stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                <XAxis
                  dataKey="label"
                  interval={9}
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
                  contentStyle={{
                    background: "var(--surface)",
                    borderColor: "var(--border)",
                    borderRadius: "0.75rem",
                    fontSize: "0.8125rem",
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="Balance"
                  stroke={inferred.color || "var(--primary)"}
                  strokeWidth={2.5}
                  fill={`url(#accGrad-${id})`}
                  isAnimationActive
                  animationDuration={700}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </Card>
      )}

      {/* 30-Day KPI Summary Cards */}
      {kpiQ.isLoading ? (
        <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
          {/* Inflow Card */}
          <Card className="flex flex-col justify-between gap-2 p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted">30D Inflow</span>
              <span className="flex size-7 items-center justify-center rounded-lg bg-success-soft text-success">
                <ArrowDownLeft className="size-4" aria-hidden />
              </span>
            </div>
            <div>
              <p className="text-lg font-bold sm:text-xl">
                <Money
                  amount={stats.inflow.toString()}
                  code={a?.currency_code}
                  decimals={a?.currency_decimal_places}
                  symbol={a?.currency_symbol}
                />
              </p>
              <p className="text-[11px] text-muted">Total received (30d)</p>
            </div>
          </Card>

          {/* Outflow Card */}
          <Card className="flex flex-col justify-between gap-2 p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted">30D Outflow</span>
              <span className="flex size-7 items-center justify-center rounded-lg bg-danger-soft text-danger">
                <ArrowUpRight className="size-4" aria-hidden />
              </span>
            </div>
            <div>
              <p className="text-lg font-bold sm:text-xl">
                <Money
                  amount={stats.outflow.toString()}
                  code={a?.currency_code}
                  decimals={a?.currency_decimal_places}
                  symbol={a?.currency_symbol}
                />
              </p>
              <p className="text-[11px] text-muted">Total spent (30d)</p>
            </div>
          </Card>

          {/* Net 30D Change Card */}
          <Card className="flex flex-col justify-between gap-2 p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted">Net 30D Change</span>
              <span
                className={cn(
                  "flex size-7 items-center justify-center rounded-lg",
                  stats.netChange.gte(0)
                    ? "bg-success-soft text-success"
                    : "bg-danger-soft text-danger",
                )}
              >
                {stats.netChange.gte(0) ? (
                  <TrendingUp className="size-4" aria-hidden />
                ) : (
                  <TrendingDown className="size-4" aria-hidden />
                )}
              </span>
            </div>
            <div>
              <p
                className={cn(
                  "text-lg font-bold sm:text-xl",
                  stats.netChange.gte(0) ? "text-success" : "text-danger",
                )}
              >
                <Money
                  amount={stats.netChange.toString()}
                  code={a?.currency_code}
                  decimals={a?.currency_decimal_places}
                  symbol={a?.currency_symbol}
                  signed
                />
              </p>
              <p className="text-[11px] text-muted">Inflow vs outflow</p>
            </div>
          </Card>

          {/* 30D Transactions Count Card */}
          <Card className="flex flex-col justify-between gap-2 p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted">30D Transactions</span>
              <span className="flex size-7 items-center justify-center rounded-lg bg-primary-soft text-primary">
                <Receipt className="size-4" aria-hidden />
              </span>
            </div>
            <div>
              <p className="text-lg font-bold sm:text-xl">{stats.count}</p>
              <p className="text-[11px] text-muted">Total entries in 30 days</p>
            </div>
          </Card>
        </div>
      )}

      {/* Account Metadata Card */}
      {a && (
        <Card className="flex flex-col gap-4">
          <div className="flex items-center justify-between border-b border-border pb-3">
            <h2 className="text-sm font-semibold text-fg">Account Metadata</h2>
            <div className="flex items-center gap-2">
              {(a.liability_type || (a.type === "loan" || a.type === "debt" || a.type === "mortgage" ? a.type : null)) && (
                <Badge tone="warning">Liability: {a.liability_type || a.type}</Badge>
              )}
              {a.liability_direction && (
                <Badge tone="neutral">
                  {a.liability_direction === "credit" ? "Owed to me" : "I owe"}
                </Badge>
              )}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <div>
              <p className="text-xs font-medium text-muted">IBAN</p>
              <p className="mt-1 font-mono text-sm font-medium">{a.iban || "—"}</p>
            </div>
            <div>
              <p className="text-xs font-medium text-muted">Role</p>
              <p className="mt-1 text-sm font-medium">{formatAccountRole(a.account_role || a.liability_type || a.type)}</p>
            </div>
            <div>
              <p className="text-xs font-medium text-muted">Opening balance date</p>
              <p className="mt-1 text-sm font-medium">{openingDate}</p>
            </div>
            <div>
              <p className="text-xs font-medium text-muted">Currency</p>
              <p className="mt-1 text-sm font-medium">
                {a.currency_code ? `${a.currency_code}${a.currency_symbol ? ` (${a.currency_symbol})` : ""}` : "—"}
              </p>
            </div>
          </div>
          {a.notes ? (
            <div className="border-t border-border pt-3">
              <p className="text-xs font-medium text-muted">Notes</p>
              <p className="mt-1 whitespace-pre-wrap text-sm text-fg/90">{a.notes}</p>
            </div>
          ) : (
            <div className="border-t border-border pt-3">
              <p className="text-xs font-medium text-muted">Notes</p>
              <p className="mt-1 text-xs italic text-muted">No notes recorded</p>
            </div>
          )}
        </Card>
      )}

      <Card className="flex flex-col gap-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border/60 pb-3">
          <div>
            <h2 className="text-base font-bold text-fg">Account transactions</h2>
            <p className="text-xs text-muted">
              {txFilters.period === "all"
                ? "All time"
                : formatDirectPeriodLabel(txFilters.dateAfter, txFilters.dateBefore)}
              {" · "}
              {hasActiveFilters
                ? `${accountSummary.totalCount} matching of ${sourceGroupsForFilter.length} records`
                : `${accountSummary.totalCount} ${accountSummary.totalCount === 1 ? "record" : "records"}`}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <DirectPeriodControl
              allowAllTime
              allTimeLabel="All time"
              isAllTime={txFilters.period === "all"}
              startDate={txFilters.dateAfter}
              endDate={txFilters.dateBefore}
              onSelectAllTime={() => applyAccountPeriod("all")}
              onSelectRange={applyAccountDateRange}
              onSelectPreset={(preset) => applyAccountPeriod(preset)}
              onStep={stepAccountPeriod}
            />

            <Button
              type="button"
              variant={showAdvancedFilters || advancedFilterCount > 0 ? "primary" : "secondary"}
              size="sm"
              onClick={() => setShowAdvancedFilters((s) => !s)}
            >
              <Filter className="size-4" aria-hidden />
              <span>Filters{advancedFilterCount > 0 ? ` (${advancedFilterCount})` : ""}</span>
            </Button>

            {hasActiveFilters && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => updateTxFilters(EMPTY_ACCOUNT_TX_FILTERS)}
              >
                <RotateCcw className="size-4" aria-hidden /> Reset
              </Button>
            )}
          </div>
        </div>

        {/* Sum of Amounts Strip (Updates live with filters; click to filter flow/type) */}
        <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
          <button
            type="button"
            onClick={() =>
              updateTxFilters((f) => ({ ...f, flow: f.flow === "in" ? "" : "in" }))
            }
            aria-pressed={txFilters.flow === "in"}
            className={cn(
              "!min-h-0 flex flex-col justify-between gap-1 rounded-2xl border p-3 text-left transition cursor-pointer",
              txFilters.flow === "in"
                ? "border-success bg-success-soft/35 ring-1 ring-success/30"
                : "border-border bg-surface hover:bg-surface-2/60",
            )}
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                Sum Inflow
              </span>
              <span className="flex size-6 items-center justify-center rounded-lg bg-success-soft text-success">
                <ArrowDownLeft className="size-3.5" aria-hidden />
              </span>
            </div>
            <p className="truncate text-sm sm:text-base font-bold tabular text-success">
              <Money
                amount={accountSummary.inflowSum.toString()}
                code={a?.currency_code}
                decimals={a?.currency_decimal_places}
                symbol={a?.currency_symbol}
                signed={accountSummary.inflowSum.gt(0)}
              />
            </p>
            <span className="truncate text-[11px] text-muted">
              {accountSummary.inflowCount} {accountSummary.inflowCount === 1 ? "inflow" : "inflows"}
              {accountSummary.transferInSum.gt(0) && accountSummary.incomeOnlySum.gt(0) && (
                <> · incl. transfers</>
              )}
            </span>
          </button>

          <button
            type="button"
            onClick={() =>
              updateTxFilters((f) => ({ ...f, flow: f.flow === "out" ? "" : "out" }))
            }
            aria-pressed={txFilters.flow === "out"}
            className={cn(
              "!min-h-0 flex flex-col justify-between gap-1 rounded-2xl border p-3 text-left transition cursor-pointer",
              txFilters.flow === "out"
                ? "border-danger bg-danger-soft/35 ring-1 ring-danger/30"
                : "border-border bg-surface hover:bg-surface-2/60",
            )}
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                Sum Outflow
              </span>
              <span className="flex size-6 items-center justify-center rounded-lg bg-danger-soft text-danger">
                <ArrowUpRight className="size-3.5" aria-hidden />
              </span>
            </div>
            <p className="truncate text-sm sm:text-base font-bold tabular text-danger">
              <Money
                amount={accountSummary.outflowSum.neg().toString()}
                code={a?.currency_code}
                decimals={a?.currency_decimal_places}
                symbol={a?.currency_symbol}
                signed={accountSummary.outflowSum.gt(0)}
              />
            </p>
            <span className="truncate text-[11px] text-muted">
              {accountSummary.outflowCount} {accountSummary.outflowCount === 1 ? "outflow" : "outflows"}
              {accountSummary.transferOutSum.gt(0) && accountSummary.expenseOnlySum.gt(0) && (
                <>
                  {" · Exp "}
                  <Money
                    amount={accountSummary.expenseOnlySum.toString()}
                    code={a?.currency_code}
                    decimals={a?.currency_decimal_places}
                    symbol={a?.currency_symbol}
                  />
                </>
              )}
            </span>
          </button>

          <button
            type="button"
            onClick={() =>
              updateTxFilters((f) => ({
                ...f,
                flow: f.flow === "withdrawal" ? "" : "withdrawal",
              }))
            }
            aria-pressed={txFilters.flow === "withdrawal"}
            className={cn(
              "!min-h-0 flex flex-col justify-between gap-1 rounded-2xl border p-3 text-left transition cursor-pointer",
              txFilters.flow === "withdrawal"
                ? "border-danger bg-danger-soft/35 ring-1 ring-danger/30"
                : "border-border bg-surface hover:bg-surface-2/60",
            )}
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                Expenses Only
              </span>
              <span className="flex size-6 items-center justify-center rounded-lg bg-surface-2 text-fg">
                <Receipt className="size-3.5" aria-hidden />
              </span>
            </div>
            <p className="truncate text-sm sm:text-base font-bold tabular text-fg">
              <Money
                amount={accountSummary.expenseOnlySum.neg().toString()}
                code={a?.currency_code}
                decimals={a?.currency_decimal_places}
                symbol={a?.currency_symbol}
                signed={accountSummary.expenseOnlySum.gt(0)}
              />
            </p>
            <span className="truncate text-[11px] text-muted">
              {accountSummary.expenseCount} {accountSummary.expenseCount === 1 ? "expense" : "expenses"}
              {accountSummary.transferVolume.gt(0) && (
                <>
                  {" · "}
                  {accountSummary.transferCount} xfer
                </>
              )}
            </span>
          </button>

          <button
            type="button"
            onClick={() => updateTxFilters((f) => ({ ...f, flow: "" }))}
            className="!min-h-0 flex flex-col justify-between gap-1 rounded-2xl border border-border bg-surface p-3 text-left transition hover:bg-surface-2/60 cursor-pointer"
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                Net Sum (Σ)
              </span>
              <span className="flex size-6 items-center justify-center rounded-lg bg-primary-soft text-primary">
                <TrendingUp className="size-3.5" aria-hidden />
              </span>
            </div>
            <p
              className={cn(
                "truncate text-sm sm:text-base font-bold tabular",
                accountSummary.netSum.gt(0)
                  ? "text-success"
                  : accountSummary.netSum.lt(0)
                    ? "text-danger"
                    : "text-fg",
              )}
            >
              <Money
                amount={accountSummary.netSum.toString()}
                code={a?.currency_code}
                decimals={a?.currency_decimal_places}
                symbol={a?.currency_symbol}
                signed={!accountSummary.netSum.isZero()}
              />
            </p>
            <span className="truncate text-[11px] text-muted">
              Sum of {accountSummary.totalCount} {accountSummary.totalCount === 1 ? "record" : "records"}
            </span>
          </button>
        </div>

        {/* Quick Insights Strip (1-click Category & Payee drilldown for this account) */}
        {(accountSummary.topCategory || accountSummary.topPayee) && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-surface-2/40 px-3 py-2 text-xs">
            <span className="inline-flex items-center gap-1 font-semibold text-muted">
              <Sparkles className="size-3.5 text-primary" aria-hidden />
              Top spend:
            </span>
            {accountSummary.topCategory && (
              <button
                data-compact-control="true"
                type="button"
                onClick={() =>
                  updateTxFilters((f) => ({
                    ...f,
                    category:
                      f.category === accountSummary.topCategory!.name
                        ? ""
                        : accountSummary.topCategory!.name,
                  }))
                }
                className="!min-h-0 !min-w-0 inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-1 text-xs transition hover:border-primary/40 hover:bg-primary-soft/30 cursor-pointer"
              >
                <span className="text-muted">Category:</span>
                <span className="font-semibold text-fg">
                  {accountSummary.topCategory.name.replace(/\s*:\s*/g, " › ")}
                </span>
                <span className="font-mono font-semibold text-danger tabular">
                  <Money
                    amount={accountSummary.topCategory.amount.toString()}
                    code={a?.currency_code}
                    decimals={a?.currency_decimal_places}
                    symbol={a?.currency_symbol}
                  />
                </span>
              </button>
            )}
            {accountSummary.topPayee && (
              <button
                data-compact-control="true"
                type="button"
                onClick={() =>
                  updateTxFilters((f) => ({
                    ...f,
                    counterparty:
                      f.counterparty === accountSummary.topPayee!.name
                        ? ""
                        : accountSummary.topPayee!.name,
                  }))
                }
                className="!min-h-0 !min-w-0 inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-1 text-xs transition hover:border-primary/40 hover:bg-primary-soft/30 cursor-pointer"
              >
                <span className="text-muted">Payee:</span>
                <span className="font-semibold text-fg">{accountSummary.topPayee.name}</span>
                <span className="font-mono font-semibold text-danger tabular">
                  <Money
                    amount={accountSummary.topPayee.amount.toString()}
                    code={a?.currency_code}
                    decimals={a?.currency_decimal_places}
                    symbol={a?.currency_symbol}
                  />
                </span>
              </button>
            )}
          </div>
        )}

        {/* Search & Advanced Filters Landmark */}
        <search aria-label="Filter account transactions" className="flex flex-col gap-2.5">
          <div className="flex flex-wrap gap-2">
            <div className="relative min-w-52 flex-1">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted"
                aria-hidden
              />
              <Input
                type="search"
                value={txFilters.text}
                onChange={(e) => updateTxFilters((f) => ({ ...f, text: e.target.value }))}
                placeholder="Search description, payee, category, notes, or #tag…"
                aria-label="Search account transactions"
                className="pl-9"
              />
            </div>

            <Select
              aria-label="Filter by transaction type or flow"
              value={txFilters.flow}
              onChange={(e) =>
                updateTxFilters((f) => ({
                  ...f,
                  flow: e.target.value as AccountTxFilters["flow"],
                }))
              }
              className="w-44"
            >
              <option value="">All types</option>
              <option value="withdrawal">Expenses only</option>
              <option value="deposit">Income only</option>
              <option value="transfer">Transfers only</option>
              <option value="in">All inflows (+)</option>
              <option value="out">All outflows (-)</option>
            </Select>
          </div>

          {/* Dismissible Active Filter Chips */}
          {hasActiveFilters && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-muted">Active filters:</span>
              {txFilters.period !== "all" && (
                <Badge tone="primary" className="gap-1 pr-1">
                  Period: {formatDirectPeriodLabel(txFilters.dateAfter, txFilters.dateBefore)}
                  <button
                    data-compact-control="true"
                    type="button"
                    aria-label="Clear period filter"
                    onClick={() => applyAccountPeriod("all")}
                    className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </Badge>
              )}
              {txFilters.flow && (
                <Badge tone="primary" className="gap-1 pr-1">
                  Flow:{" "}
                  {txFilters.flow === "withdrawal"
                    ? "Expenses"
                    : txFilters.flow === "deposit"
                      ? "Income"
                      : txFilters.flow === "transfer"
                        ? "Transfers"
                        : txFilters.flow === "in"
                          ? "All inflows (+)"
                          : "All outflows (-)"}
                  <button
                    data-compact-control="true"
                    type="button"
                    aria-label="Clear flow filter"
                    onClick={() => updateTxFilters((f) => ({ ...f, flow: "" }))}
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
              {txFilters.counterparty && (
                <Badge tone="primary" className="gap-1 pr-1">
                  Payee: {txFilters.counterparty}
                  <button
                    data-compact-control="true"
                    type="button"
                    aria-label="Clear payee filter"
                    onClick={() => updateTxFilters((f) => ({ ...f, counterparty: "" }))}
                    className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </Badge>
              )}
              {txFilters.budget && (
                <Badge tone="primary" className="gap-1 pr-1">
                  Budget: {txFilters.budget === "__none__" ? "No budget" : txFilters.budget}
                  <button
                    data-compact-control="true"
                    type="button"
                    aria-label="Clear budget filter"
                    onClick={() => updateTxFilters((f) => ({ ...f, budget: "" }))}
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

          {/* Expandable Advanced Filter Grid */}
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

              <Field label="Payee / Counterparty">
                {(fieldId) => (
                  <>
                    <Input
                      id={fieldId}
                      list={`${filterDomId}-counterparties`}
                      value={txFilters.counterparty}
                      onChange={(e) =>
                        updateTxFilters((f) => ({ ...f, counterparty: e.target.value }))
                      }
                      placeholder="Any merchant, payer, or account…"
                    />
                    <datalist id={`${filterDomId}-counterparties`}>
                      {knownCounterparties.map((cp) => (
                        <option key={cp} value={cp} />
                      ))}
                    </datalist>
                  </>
                )}
              </Field>

              <Field label="Budget">
                {(fieldId) => (
                  <Select
                    id={fieldId}
                    value={txFilters.budget}
                    onChange={(e) => updateTxFilters((f) => ({ ...f, budget: e.target.value }))}
                  >
                    <option value="">Any budget</option>
                    <option value="__none__">No budget (unbudgeted)</option>
                    {budgetsQ.data?.map((b) => (
                      <option key={b.id} value={b.attributes.name}>
                        {b.attributes.name}
                      </option>
                    ))}
                  </Select>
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

              <Field label="Date from">
                {(fieldId) => (
                  <Input
                    id={fieldId}
                    type="date"
                    value={txFilters.dateAfter}
                    onChange={(e) =>
                      updateTxFilters((f) => ({
                        ...f,
                        period: e.target.value || f.dateBefore ? "custom" : "all",
                        dateAfter: e.target.value,
                      }))
                    }
                  />
                )}
              </Field>

              <Field label="Date to">
                {(fieldId) => (
                  <Input
                    id={fieldId}
                    type="date"
                    value={txFilters.dateBefore}
                    onChange={(e) =>
                      updateTxFilters((f) => ({
                        ...f,
                        period: e.target.value || f.dateAfter ? "custom" : "all",
                        dateBefore: e.target.value,
                      }))
                    }
                  />
                )}
              </Field>

              <div className="grid grid-cols-2 gap-2">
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
            </div>
          )}
        </search>

        {isTxLoading ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        ) : accountSummary.filteredGroups.length === 0 ? (
          <EmptyState
            title={
              hasActiveFilters
                ? "No matching transactions in this account"
                : "No transactions for this account yet"
            }
          >
            {hasActiveFilters
              ? "Try adjusting or resetting your filters above."
              : undefined}
          </EmptyState>
        ) : (
          <>
            <div className="-mx-4 sm:-mx-5 flex flex-col divide-y divide-border border-t border-border">
              {visibleDailySections.map((sec, secIdx) => (
                <div key={sec.key} className={cn("flex flex-col", secIdx >= 5 && "cv-auto-card")}>
                  <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-surface-2/70 px-4 sm:px-5 py-2 text-xs">
                    <span className="font-semibold text-fg/90">{sec.label}</span>
                    <span
                      className={cn(
                        "tabular font-mono font-semibold",
                        sec.netSum.gt(0)
                          ? "text-success"
                          : sec.netSum.lt(0)
                            ? "text-danger"
                            : "text-muted",
                      )}
                    >
                      <Money
                        amount={sec.netSum.toString()}
                        code={a?.currency_code}
                        decimals={a?.currency_decimal_places}
                        symbol={a?.currency_symbol}
                        signed={!sec.netSum.isZero()}
                      />
                    </span>
                  </div>

                  <ul className="divide-y divide-border px-4 sm:px-5">
                    {sec.items.map((g) => {
                      const balAfter = runningBalanceMap.get(g.id);
                      return (
                        <TransactionRow
                          key={g.id}
                          group={g}
                          perspectiveAccountId={id}
                          accountCurrencyCode={a?.currency_code}
                          accountDecimals={a?.currency_decimal_places}
                          runningBalance={
                            balAfter !== undefined
                              ? {
                                  amount: balAfter.toString(),
                                  code: a?.currency_code,
                                  decimals: a?.currency_decimal_places,
                                  symbol: a?.currency_symbol,
                                }
                              : null
                          }
                          compactDate
                          onEdit={(tx) => setEditingTx(tx)}
                          onDelete={(txId) => delMut.mutate(txId)}
                        />
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>

            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
              <Link
                href={`/transactions?accountId=${id}`}
                className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2 px-3 py-1.5 text-xs font-semibold text-fg hover:bg-surface-3 transition active:scale-95"
              >
                <span>Open in global transactions →</span>
              </Link>
              {accountSummary.totalCount > visibleCount && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setVisibleCount((c) => c + 60)}
                >
                  Show more ({accountSummary.totalCount - visibleCount} remaining)
                </Button>
              )}
            </div>
          </>
        )}
      </Card>

      {/* Edit Account Modal with smooth exit */}
      {a && (
        <EditAccountModal
          open={editing}
          account={a}
          onClose={() => setEditing(false)}
          onSave={(payload) => updateMut.mutate(payload)}
          isSaving={updateMut.isPending}
        />
      )}

      <ForgiveLoanModal
        open={forgiveOpen}
        account={accQ.data ?? null}
        onClose={() => setForgiveOpen(false)}
      />

      {editingTx && (
        <EditTransactionModal
          key={editingTx.id}
          group={editingTx}
          onClose={() => setEditingTx(null)}
        />
      )}
    </div>
  );
}

export function EditAccountModal({
  open,
  account,
  onClose,
  onSave,
  isSaving,
}: {
  open: boolean;
  account: Account;
  onClose: () => void;
  onSave: (payload: Partial<Account>) => void;
  isSaving: boolean;
}) {
  const [rendered, setRendered] = useState(open);

  if (open && !rendered) {
    setRendered(true);
  }

  useEffect(() => {
    if (!open && rendered) {
      const timer = window.setTimeout(() => setRendered(false), 240);
      return () => window.clearTimeout(timer);
    }
  }, [open, rendered]);

  if (!open && !rendered) return null;

  return (
    <EditAccountModalContent
      key={`${open}-${account.name}-${account.account_role ?? ""}-${account.liability_type ?? ""}-${account.liability_direction ?? ""}`}
      open={open}
      account={account}
      onClose={onClose}
      onSave={onSave}
      isSaving={isSaving}
    />
  );
}

function EditAccountModalContent({
  open,
  account,
  onClose,
  onSave,
  isSaving,
}: {
  open: boolean;
  account: Account;
  onClose: () => void;
  onSave: (payload: Partial<Account>) => void;
  isSaving: boolean;
}) {
  const [name, setName] = useState(account.name);
  const [role, setRole] = useState(account.account_role || "defaultAsset");
  const [liabilityType, setLiabilityType] = useState(
    account.liability_type ||
      (account.type === "debt" ? "debt" : account.type === "mortgage" ? "mortgage" : "loan"),
  );
  const [liabilityDirection, setLiabilityDirection] = useState(account.liability_direction || "debit");
  const [iban, setIban] = useState(account.iban || "");
  const [accountNumber, setAccountNumber] = useState(account.account_number || "");
  const [active, setActive] = useState(account.active ?? true);
  const [includeNetWorth, setIncludeNetWorth] = useState(account.include_net_worth ?? true);
  const [notes, setNotes] = useState(account.notes || "");

  const isAsset = account.type === "asset" || account.type === "cash";
  const isLiability =
    account.type === "liability" ||
    account.type === "liabilities" ||
    account.type === "loan" ||
    account.type === "debt" ||
    account.type === "mortgage" ||
    Boolean(account.liability_type);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    onSave({
      name: name.trim(),
      ...(isAsset ? { account_role: role || undefined } : {}),
      ...(isLiability
        ? {
            liability_type: liabilityType || undefined,
            liability_direction: liabilityDirection || "debit",
          }
        : {}),
      iban: iban.trim() || undefined,
      account_number: accountNumber.trim() || undefined,
      active,
      include_net_worth: includeNetWorth,
      notes: notes.trim() || undefined,
    });
  };

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      title="Edit Account"
      subtitle={`Update settings for ${account.name}`}
      maxWidth="max-w-lg"
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        <Field label="Account name">
          {(id) => (
            <Input
              id={id}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Main Checking, Savings, Cash"
              required
              autoFocus
            />
          )}
        </Field>

        {isAsset && (
          <Field label="Account role">
            {(id) => (
              <Select id={id} value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="defaultAsset">Default asset account</option>
                <option value="savingAsset">Savings account</option>
                <option value="sharedAsset">Shared asset account</option>
                <option value="ccAsset">Credit card account</option>
                <option value="cashWalletAsset">Cash wallet</option>
              </Select>
            )}
          </Field>
        )}

        {isLiability && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Liability type">
              {(id) => (
                <Select id={id} value={liabilityType} onChange={(e) => setLiabilityType(e.target.value)}>
                  <option value="loan">Loan</option>
                  <option value="debt">Debt</option>
                  <option value="mortgage">Mortgage</option>
                </Select>
              )}
            </Field>

            <Field label="Liability direction">
              {(id) => (
                <Select
                  id={id}
                  value={liabilityDirection}
                  onChange={(e) => setLiabilityDirection(e.target.value)}
                >
                  <option value="debit">I owe this debt (debit)</option>
                  <option value="credit">I am owed this debt (credit)</option>
                </Select>
              )}
            </Field>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="IBAN">
            {(id) => (
              <Input
                id={id}
                value={iban}
                onChange={(e) => setIban(e.target.value)}
                placeholder="e.g. BH00ABCD0123456789"
              />
            )}
          </Field>
          <Field label="Account number">
            {(id) => (
              <Input
                id={id}
                value={accountNumber}
                onChange={(e) => setAccountNumber(e.target.value)}
                placeholder="e.g. 100200300"
              />
            )}
          </Field>
        </div>

        <div className="flex flex-col gap-2 rounded-xl border border-border bg-surface-2/40 p-3">
          <label className="flex cursor-pointer items-center justify-between gap-3 text-sm font-medium">
            <span>Active account</span>
            <input
              type="checkbox"
              checked={active}
              onChange={(e) => setActive(e.target.checked)}
              className="size-4 cursor-pointer rounded accent-primary"
            />
          </label>
          <label className="flex cursor-pointer items-center justify-between gap-3 text-sm font-medium">
            <span>Include in net worth calculations</span>
            <input
              type="checkbox"
              checked={includeNetWorth}
              onChange={(e) => setIncludeNetWorth(e.target.checked)}
              className="size-4 cursor-pointer rounded accent-primary"
            />
          </label>
        </div>

        <Field label="Notes / description (optional)">
          {(id) => (
            <textarea
              id={id}
              rows={3}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Additional information about this account…"
              className="w-full rounded-xl border border-border bg-surface p-3 text-base md:text-sm outline-none transition-colors focus:border-primary focus:ring-2 focus:ring-primary/25"
            />
          )}
        </Field>

        <div className="mt-2 flex items-center justify-end gap-2 border-t border-border pt-4">
          <Button type="button" variant="secondary" onClick={onClose} disabled={isSaving}>
            Cancel
          </Button>
          <Button type="submit" loading={isSaving}>
            Save changes
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}
