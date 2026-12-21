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
  CheckCircle2,
  Download,
  Filter,
  HandHeart,
  Pencil,
  Plus,
  Receipt,
  RotateCcw,
  Scale,
  Search,
  Sparkles,
  TrendingDown,
  TrendingUp,
  X,
  GitMerge,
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
import { useUndoableDeleteTransaction } from "@/lib/use-undoable-delete";
import { buildTransactionsCsv, downloadTextFile } from "@/lib/transaction-tools";
import {
  buildLiabilityActionHref,
  buildLiabilityUpdatePayload,
  computeLiabilityProgress,
  getAccountDetailLabels,
  isLiabilityAccount,
  isLiabilitySettled,
  type SemanticTone,
} from "@/lib/liability-actions";
import { buildContextualNewTxHref } from "@/lib/recent-selections";
import { CategoryCascadeSelect } from "@/components/category-cascade";
import { DirectPeriodControl } from "@/components/direct-period-picker";
import { EditAccountModal } from "@/components/edit-account-modal";
import { ForgiveLoanModal } from "@/components/forgive-loan-modal";
import { ReconcileAccountModal } from "@/components/reconcile-account-modal";
import { inferAccountDefaultStyle, ResourceIconBadge } from "@/components/resource-icon";
import { EditTransactionModal } from "@/components/edit-transaction-modal";

export { EditAccountModal };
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
  Money,
  PageHeader,
  Progress,
  Select,
  Skeleton,
} from "@/components/ui";
import { useToast } from "@/components/providers";
import { MergePayeesModal } from "@/components/merge-payees-modal";
import { useAccounts } from "@/lib/hooks";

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

      const srcId = split.source_id != null ? String(split.source_id) : "";
      const dstId = split.destination_id != null ? String(split.destination_id) : "";
      const targetId = String(accountId);

      if (split.type === "deposit") {
        if (dstId === targetId || (!dstId && srcId !== targetId)) {
          inflow = inflow.plus(amt);
          count++;
        } else if (srcId === targetId) {
          // Liability / revenue account supplying funds into an asset account
          outflow = outflow.plus(amt);
          count++;
        }
      } else if (split.type === "withdrawal") {
        if (srcId === targetId) {
          outflow = outflow.plus(amt);
          count++;
        } else if (dstId === targetId) {
          // Liability / expense account receiving funds from an asset account
          inflow = inflow.plus(amt);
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

    const srcId = split.source_id != null ? String(split.source_id) : "";
    const dstId = split.destination_id != null ? String(split.destination_id) : "";
    const targetId = String(accountId);

    if (split.type === "deposit") {
      if (dstId === targetId || (!dstId && srcId !== targetId)) {
        inflow = inflow.plus(amt);
        incomeOnly = incomeOnly.plus(amt);
        hasDeposit = true;
        splitTouches = true;
        if (split.source_name?.trim()) counterparties.add(split.source_name.trim());
      } else if (srcId === targetId) {
        // Liability / revenue account supplying funds into an asset account
        outflow = outflow.plus(amt);
        hasDeposit = true;
        splitTouches = true;
        if (split.destination_name?.trim()) counterparties.add(split.destination_name.trim());
      }
    } else if (split.type === "withdrawal") {
      if (srcId === targetId) {
        outflow = outflow.plus(amt);
        expenseOnly = expenseOnly.plus(amt);
        hasWithdrawal = true;
        splitTouches = true;
        if (!split.budget_id && !split.budget_name?.trim()) {
          hasUnbudgetedWithdrawal = true;
        }
        if (split.destination_name?.trim()) counterparties.add(split.destination_name.trim());
      } else if (dstId === targetId) {
        // Liability / expense account receiving funds from an asset account
        inflow = inflow.plus(amt);
        expenseOnly = expenseOnly.plus(amt);
        hasWithdrawal = true;
        splitTouches = true;
        if (split.source_name?.trim()) counterparties.add(split.source_name.trim());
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
  const [mergeOpen, setMergeOpen] = useState(false);
  const allAccountsQ = useAccounts("all");
  const [forgiveOpen, setForgiveOpen] = useState(false);
  const [reconcileOpen, setReconcileOpen] = useState(false);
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

  const { pendingDeleteIds, scheduleDelete } = useUndoableDeleteTransaction({
    extraQueryKeys: [
      ["account", id],
      ["account-transactions-30d", id],
    ],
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
    return merged.filter(
      (g) => !pendingDeleteIds.has(g.id) && computeAccountGroupMetrics(g, id, a?.currency_code).touched,
    );
  }, [ledgerQ.data, offlineSync.queue, pendingDeleteIds, id, a?.currency_code]);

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

  const sourceGroupsForFilter = useMemo(
    () =>
      needsDeepRangeFetch && deepRangeQ.data
        ? deepRangeQ.data.filter((g) => !pendingDeleteIds.has(g.id))
        : ledgerGroups,
    [needsDeepRangeFetch, deepRangeQ.data, ledgerGroups, pendingDeleteIds],
  );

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

  const labels = getAccountDetailLabels(accQ.data);
  const liabilityProgress = labels.isLiability
    ? computeLiabilityProgress({
        account: accQ.data,
        inflowSum: accountSummary.inflowSum,
        outflowSum: accountSummary.outflowSum,
      })
    : null;

  const toneIconBg = (tone: SemanticTone) =>
    tone === "success"
      ? "bg-success-soft text-success"
      : tone === "danger"
        ? "bg-danger-soft text-danger"
        : tone === "warning"
          ? "bg-warning-soft text-warning"
          : tone === "primary"
            ? "bg-primary-soft text-primary"
            : "bg-surface-2 text-fg";

  const toneText = (tone: SemanticTone) =>
    tone === "success"
      ? "text-success"
      : tone === "danger"
        ? "text-danger"
        : tone === "warning"
          ? "text-warning"
          : tone === "primary"
            ? "text-primary"
            : "text-fg";

  const toneActiveBorder = (tone: SemanticTone) =>
    tone === "success"
      ? "border-success bg-success-soft/35 ring-1 ring-success/30"
      : tone === "danger"
        ? "border-danger bg-danger-soft/35 ring-1 ring-danger/30"
        : tone === "warning"
          ? "border-warning bg-warning-soft/35 ring-1 ring-warning/30"
          : "border-primary bg-primary-soft/35 ring-1 ring-primary/30";

  const isDeltaFavorable = (val: number | Decimal) => {
    const n = typeof val === "number" ? val : val.toNumber();
    if (n === 0) return null;
    return labels.negativeDeltaIsFavorable ? n < 0 : n > 0;
  };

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
            <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
              <div className="hidden text-right sm:block">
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
              <div className="grid w-full grid-cols-2 gap-1.5 sm:flex sm:w-auto sm:flex-wrap sm:items-center sm:gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  data-compact-control="true"
                  className="h-9 min-h-0 w-full sm:w-auto"
                  onClick={() => setEditing(true)}
                  title="Edit account details (Shortcut: E)"
                >
                  <Pencil className="size-4" aria-hidden /> Edit
                </Button>
                {(a.type === "expense" || a.type === "revenue") && (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-compact-control="true"
                    className="h-9 min-h-0 w-full sm:w-auto"
                    onClick={() => setMergeOpen(true)}
                    title="Merge into another payee"
                  >
                    <GitMerge className="size-4" aria-hidden /> Merge into…
                  </Button>
                )}
                {accQ.data && !isLiabilityAccount(accQ.data) && a.active !== false && (
                  <Button
                    variant="secondary"
                    size="sm"
                    data-compact-control="true"
                    className="h-9 min-h-0 w-full sm:w-auto"
                    onClick={() => setReconcileOpen(true)}
                    title="Reconcile balance with bank statement"
                  >
                    <Scale className="size-4" aria-hidden /> Reconcile
                  </Button>
                )}
                <Link href={buildContextualNewTxHref("transfer", id)} className="w-full sm:w-auto">
                  <Button variant="secondary" size="sm" data-compact-control="true" className="h-9 min-h-0 w-full sm:w-auto">
                    <ArrowLeftRight className="size-4" aria-hidden /> Transfer
                  </Button>
                </Link>
                <Link href={buildContextualNewTxHref("withdrawal", id)} className="w-full sm:w-auto">
                  <Button size="sm" data-compact-control="true" className="h-9 min-h-0 w-full sm:w-auto">
                    <Plus className="size-4" aria-hidden /> New
                  </Button>
                </Link>
              </div>
            </div>
          }
        />
      ) : null}

      <MergePayeesModal
        open={mergeOpen}
        onClose={() => setMergeOpen(false)}
        accounts={(allAccountsQ.data ?? []).filter((x) => x.attributes.type === a?.type)}
        initialSourceId={id}
        onMerged={(targetId, deleted) => {
          if (deleted) router.push(`/accounts/${targetId}`);
        }}
      />

      <ErrorBox error={accQ.error || ledgerQ.error || deepRangeQ.error || kpiQ.error} />

      {/* BudgetBakers Wallet-Style Hero Balance & 30-Day Trend Chart Card */}
      {a && (
        <Card className="flex flex-col gap-4 p-3.5 sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-2 sm:gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-[11px] font-bold uppercase tracking-wider text-muted">TODAY</p>
              <div className="mt-0.5 flex items-center gap-2">
                <p className="tabular min-w-0 truncate font-mono text-2xl sm:text-3xl font-bold tracking-tight text-fg">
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
                      {isLiabilitySettled(accQ.data) ? (
                        <button
                          type="button"
                          data-compact-control="true"
                          disabled={updateMut.isPending}
                          onClick={() =>
                            updateMut.mutate(buildLiabilityUpdatePayload(accQ.data!, { active: false }))
                          }
                          className="inline-flex items-center gap-1.5 rounded-xl border border-success/40 bg-success-soft/70 px-3 py-1.5 text-xs font-semibold text-success hover:bg-success-soft transition active:scale-95 cursor-pointer disabled:opacity-50"
                        >
                          <CheckCircle2 className="size-3.5" aria-hidden />
                          <span>{updateMut.isPending ? "Closing…" : "Close loan"}</span>
                        </button>
                      ) : (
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
                      )}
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
                      {a.liability_direction === "credit" && !isLiabilitySettled(accQ.data) && (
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
                  isDeltaFavorable(pctChange30d) === true
                    ? "text-success"
                    : isDeltaFavorable(pctChange30d) === false
                      ? labels.mode === "liability-credit"
                        ? "text-warning"
                        : "text-danger"
                      : "text-muted",
                )}
              >
                {pctChange30d > 0 ? `+${pctChange30d}%` : `${pctChange30d}%`}
              </p>
            </div>
          </div>

          <div className="h-44 sm:h-52 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartPoints30d} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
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
                  width={44}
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
                  cursor={{ stroke: inferred.color || "var(--primary)", strokeWidth: 1.5, strokeDasharray: "3 3" }}
                  contentStyle={{
                    background: "var(--surface)",
                    borderColor: "var(--border)",
                    color: "var(--fg)",
                    borderRadius: "0.75rem",
                    fontSize: "0.8125rem",
                  }}
                  labelStyle={{ color: "var(--fg)", fontWeight: 600 }}
                />
                <Area
                  type="monotone"
                  dataKey="Balance"
                  stroke={inferred.color || "var(--primary)"}
                  strokeWidth={2.5}
                  fill={`url(#accGrad-${id})`}
                  isAnimationActive
                  animationDuration={600}
                  animationEasing="ease-out"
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
          {/* Inflow / Lent / Paid Back / Spent Card */}
          <Card className="flex min-w-0 flex-col justify-between gap-2 p-3 sm:p-4">
            <div className="flex items-center justify-between gap-1.5">
              <span className="min-w-0 truncate text-xs font-medium text-muted">{labels.kpiInflowTitle}</span>
              <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-lg", toneIconBg(labels.kpiInflowTone))}>
                {labels.kpiInflowIcon === "down-left" ? (
                  <ArrowDownLeft className="size-4" aria-hidden />
                ) : (
                  <ArrowUpRight className="size-4" aria-hidden />
                )}
              </span>
            </div>
            <div className="min-w-0">
              <p className="truncate text-sm font-bold sm:text-xl">
                <Money
                  amount={stats.inflow.toString()}
                  code={a?.currency_code}
                  decimals={a?.currency_decimal_places}
                  symbol={a?.currency_symbol}
                />
              </p>
              <p className="truncate text-[11px] text-muted">{labels.kpiInflowSubtitle}</p>
            </div>
          </Card>

          {/* Outflow / Collected / Borrowed / Refunds Card */}
          <Card className="flex min-w-0 flex-col justify-between gap-2 p-3 sm:p-4">
            <div className="flex items-center justify-between gap-1.5">
              <span className="min-w-0 truncate text-xs font-medium text-muted">{labels.kpiOutflowTitle}</span>
              <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-lg", toneIconBg(labels.kpiOutflowTone))}>
                {labels.kpiOutflowIcon === "down-left" ? (
                  <ArrowDownLeft className="size-4" aria-hidden />
                ) : (
                  <ArrowUpRight className="size-4" aria-hidden />
                )}
              </span>
            </div>
            <div className="min-w-0">
              <p className="truncate text-sm font-bold sm:text-xl">
                <Money
                  amount={stats.outflow.toString()}
                  code={a?.currency_code}
                  decimals={a?.currency_decimal_places}
                  symbol={a?.currency_symbol}
                />
              </p>
              <p className="truncate text-[11px] text-muted">{labels.kpiOutflowSubtitle}</p>
            </div>
          </Card>

          {/* Net 30D Change Card */}
          <Card className="flex min-w-0 flex-col justify-between gap-2 p-3 sm:p-4">
            <div className="flex items-center justify-between gap-1.5">
              <span className="min-w-0 truncate text-xs font-medium text-muted">{labels.kpiNetTitle}</span>
              <span
                className={cn(
                  "flex size-7 shrink-0 items-center justify-center rounded-lg",
                  isDeltaFavorable(stats.netChange) !== false
                    ? "bg-success-soft text-success"
                    : labels.mode === "liability-credit"
                      ? "bg-warning-soft text-warning"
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
            <div className="min-w-0">
              <p
                className={cn(
                  "truncate text-sm font-bold sm:text-xl",
                  isDeltaFavorable(stats.netChange) === true
                    ? "text-success"
                    : isDeltaFavorable(stats.netChange) === false
                      ? labels.mode === "liability-credit"
                        ? "text-warning"
                        : "text-danger"
                      : "text-fg",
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
              <p className="truncate text-[11px] text-muted">{labels.kpiNetSubtitle}</p>
            </div>
          </Card>

          {/* 30D Transactions Count Card */}
          <Card className="flex min-w-0 flex-col justify-between gap-2 p-3 sm:p-4">
            <div className="flex items-center justify-between gap-1.5">
              <span className="min-w-0 truncate text-xs font-medium text-muted">{labels.kpiCountTitle}</span>
              <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
                <Receipt className="size-4" aria-hidden />
              </span>
            </div>
            <div className="min-w-0">
              <p className="truncate text-sm font-bold sm:text-xl">{stats.count}</p>
              <p className="truncate text-[11px] text-muted">{labels.kpiCountSubtitle}</p>
            </div>
          </Card>
        </div>
      )}

      {/* Account Metadata Card */}
      {a && (
        <Card className="flex flex-col gap-4">
          <div className="flex flex-col items-start gap-2 border-b border-border pb-3 sm:flex-row sm:items-center sm:justify-between">
            <h2 className="text-sm font-semibold text-fg">Account Metadata</h2>
            <div className="flex flex-wrap items-center gap-1.5">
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
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 sm:gap-4">
            <div className="min-w-0">
              <p className="text-xs font-medium text-muted">IBAN</p>
              <p className="mt-1 break-all font-mono text-sm font-medium">{a.iban || "—"}</p>
            </div>
            <div className="min-w-0">
              <p className="text-xs font-medium text-muted">Role</p>
              <p className="mt-1 truncate text-sm font-medium">{formatAccountRole(a.account_role || a.liability_type || a.type)}</p>
            </div>
            <div className="min-w-0">
              <p className="text-xs font-medium text-muted">Opening balance date</p>
              <p className="mt-1 truncate text-sm font-medium">{openingDate}</p>
            </div>
            <div className="min-w-0">
              <p className="text-xs font-medium text-muted">Currency</p>
              <p className="mt-1 truncate text-sm font-medium">
                {a.currency_code ? `${a.currency_code}${a.currency_symbol ? ` (${a.currency_symbol})` : ""}` : "—"}
              </p>
            </div>
          </div>
          {a.notes ? (
            <div className="border-t border-border pt-3">
              <p className="text-xs font-medium text-muted">Notes</p>
              <p className="mt-1 break-words whitespace-pre-wrap text-sm text-fg/90">{a.notes}</p>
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
        <div className="flex flex-col gap-2.5 border-b border-border/60 pb-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="min-w-0">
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

          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center sm:gap-1.5">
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
              className="w-full sm:w-auto"
            />

            <div className="flex items-center gap-1.5">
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
                className="h-9 min-h-0 shrink-0 px-3"
                aria-label="Export CSV"
                disabled={accountSummary.totalCount === 0}
                onClick={() => {
                  const groups = accountSummary.dailySections.flatMap((s) => s.items);
                  if (groups.length === 0) return;
                  const slug = (a?.name || id || "account")
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, "-")
                    .replace(/(^-|-$)/g, "");
                  downloadTextFile(
                    `wallet-account-${slug || "ledger"}-${todayIso}.csv`,
                    buildTransactionsCsv(groups),
                  );
                  toast(`Exported ${groups.length} transactions`, "success");
                }}
              >
                <Download className="size-4" aria-hidden />
                <span className="hidden sm:inline">Export CSV</span>
              </Button>

              {hasActiveFilters && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-compact-control="true"
                  className="h-9 min-h-0 shrink-0 px-2.5"
                  onClick={() => updateTxFilters(EMPTY_ACCOUNT_TX_FILTERS)}
                >
                  <RotateCcw className="size-4" aria-hidden /> Reset
                </Button>
              )}
            </div>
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
                ? toneActiveBorder(labels.sumInTone)
                : "border-border bg-surface hover:bg-surface-2/60",
            )}
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                {labels.sumInTitle}
              </span>
              <span className={cn("flex size-6 items-center justify-center rounded-lg", toneIconBg(labels.sumInTone))}>
                {labels.sumInIcon === "down-left" ? (
                  <ArrowDownLeft className="size-3.5" aria-hidden />
                ) : (
                  <ArrowUpRight className="size-3.5" aria-hidden />
                )}
              </span>
            </div>
            <p className={cn("truncate text-sm sm:text-base font-bold tabular", toneText(labels.sumInTone))}>
              <Money
                amount={accountSummary.inflowSum.toString()}
                code={a?.currency_code}
                decimals={a?.currency_decimal_places}
                symbol={a?.currency_symbol}
                signed={!labels.isLiability && accountSummary.inflowSum.gt(0)}
              />
            </p>
            <span className="truncate text-[11px] text-muted">
              {accountSummary.inflowCount}{" "}
              {accountSummary.inflowCount === 1 ? labels.sumInSingular : labels.sumInPlural}
              {!labels.isLiability &&
                accountSummary.transferInSum.gt(0) &&
                accountSummary.incomeOnlySum.gt(0) && <> · incl. transfers</>}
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
                ? toneActiveBorder(labels.sumOutTone)
                : "border-border bg-surface hover:bg-surface-2/60",
            )}
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                {labels.sumOutTitle}
              </span>
              <span className={cn("flex size-6 items-center justify-center rounded-lg", toneIconBg(labels.sumOutTone))}>
                {labels.sumOutIcon === "down-left" ? (
                  <ArrowDownLeft className="size-3.5" aria-hidden />
                ) : (
                  <ArrowUpRight className="size-3.5" aria-hidden />
                )}
              </span>
            </div>
            <p className={cn("truncate text-sm sm:text-base font-bold tabular", toneText(labels.sumOutTone))}>
              <Money
                amount={
                  labels.isLiability
                    ? accountSummary.outflowSum.toString()
                    : accountSummary.outflowSum.neg().toString()
                }
                code={a?.currency_code}
                decimals={a?.currency_decimal_places}
                symbol={a?.currency_symbol}
                signed={!labels.isLiability && accountSummary.outflowSum.gt(0)}
              />
            </p>
            <span className="truncate text-[11px] text-muted">
              {accountSummary.outflowCount}{" "}
              {accountSummary.outflowCount === 1 ? labels.sumOutSingular : labels.sumOutPlural}
              {!labels.isLiability &&
                accountSummary.transferOutSum.gt(0) &&
                accountSummary.expenseOnlySum.gt(0) && (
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

          {labels.progressTitle && liabilityProgress ? (
            <div className="!min-h-0 flex flex-col justify-between gap-1 rounded-2xl border border-border bg-surface p-3 text-left">
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                  {labels.progressTitle}
                </span>
                <span
                  className={cn(
                    "flex size-6 items-center justify-center rounded-lg",
                    liabilityProgress.pct >= 100
                      ? "bg-success-soft text-success"
                      : "bg-primary-soft text-primary",
                  )}
                >
                  <CheckCircle2 className="size-3.5" aria-hidden />
                </span>
              </div>
              <p
                className={cn(
                  "truncate text-sm sm:text-base font-bold tabular",
                  liabilityProgress.pct >= 100 ? "text-success" : "text-fg",
                )}
              >
                {liabilityProgress.pct}%
              </p>
              <div className="flex flex-col gap-1">
                <Progress value={liabilityProgress.pct} tone="success" />
                <span className="truncate text-[11px] text-muted">
                  {liabilityProgress.remainingAmount.lte(0) ? (
                    "Settled"
                  ) : (
                    <>
                      <Money
                        amount={liabilityProgress.remainingAmount.toString()}
                        code={a?.currency_code}
                        decimals={a?.currency_decimal_places}
                        symbol={a?.currency_symbol}
                      />{" "}
                      remaining
                    </>
                  )}
                </span>
              </div>
            </div>
          ) : (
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
          )}

          <button
            type="button"
            onClick={() => updateTxFilters((f) => ({ ...f, flow: "" }))}
            className="!min-h-0 flex flex-col justify-between gap-1 rounded-2xl border border-border bg-surface p-3 text-left transition hover:bg-surface-2/60 cursor-pointer"
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                {labels.sumNetTitle}
              </span>
              <span className="flex size-6 items-center justify-center rounded-lg bg-primary-soft text-primary">
                <TrendingUp className="size-3.5" aria-hidden />
              </span>
            </div>
            <p
              className={cn(
                "truncate text-sm sm:text-base font-bold tabular",
                labels.isLiability && !hasActiveFilters && liabilityProgress
                  ? liabilityProgress.remainingAmount.lte(0)
                    ? "text-success"
                    : labels.mode === "liability-credit"
                      ? "text-fg"
                      : "text-danger"
                  : isDeltaFavorable(accountSummary.netSum) === true
                    ? "text-success"
                    : isDeltaFavorable(accountSummary.netSum) === false
                      ? labels.mode === "liability-credit"
                        ? "text-warning"
                        : "text-danger"
                      : "text-fg",
              )}
            >
              {labels.isLiability && !hasActiveFilters && liabilityProgress ? (
                <Money
                  amount={liabilityProgress.remainingAmount.toString()}
                  code={a?.currency_code}
                  decimals={a?.currency_decimal_places}
                  symbol={a?.currency_symbol}
                />
              ) : (
                <Money
                  amount={accountSummary.netSum.toString()}
                  code={a?.currency_code}
                  decimals={a?.currency_decimal_places}
                  symbol={a?.currency_symbol}
                  signed={!accountSummary.netSum.isZero()}
                />
              )}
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
              {labels.topSpendLabel}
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
              className="w-full sm:w-44"
            >
              {labels.flowOptions.map((opt) => (
                <option key={opt.value || "all"} value={opt.value}>
                  {opt.label}
                </option>
              ))}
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
                  Flow: {labels.flowBadgeLabels[txFilters.flow]}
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
                        isDeltaFavorable(sec.netSum) === true
                          ? "text-success"
                          : isDeltaFavorable(sec.netSum) === false
                            ? labels.mode === "liability-credit"
                              ? "text-warning"
                              : "text-danger"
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
                          perspectiveAccountType={a?.liability_type || a?.type}
                          perspectiveLiabilityDirection={a?.liability_direction}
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
                          onDelete={scheduleDelete}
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

      {accQ.data && reconcileOpen && (
        <ReconcileAccountModal
          open={reconcileOpen}
          account={accQ.data}
          onClose={() => setReconcileOpen(false)}
        />
      )}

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
