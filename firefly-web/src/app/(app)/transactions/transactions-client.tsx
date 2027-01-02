"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import Decimal from "decimal.js";
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Filter,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  TrendingUp,
  Wallet,
  X,
} from "lucide-react";
import { api } from "@/lib/firefly/api";
import { mergePendingTransactionsIntoGroups } from "@/lib/offline-store";
import { useOfflineSync } from "@/lib/offline-sync";
import { accountHref } from "@/lib/native-wallet";
import type { Account, Resource, TransactionGroup, TransactionSplit } from "@/lib/firefly/types";
import { ASSET_LIKE, useAccounts, usePrimaryCurrency, useRatesToPrimary } from "@/lib/hooks";
import { cn, isoDate, monthRange } from "@/lib/utils";
import { AccountPicker } from "@/components/account-picker";
import { CategoryCascadeSelect } from "@/components/category-cascade";
import { DirectPeriodControl } from "@/components/direct-period-picker";
import { EditTransactionModal } from "@/components/edit-transaction-modal";
import { CsvImportModal } from "@/components/csv-import-modal";
import { QuickAssignModal } from "@/components/quick-assign-modal";
import { TransactionRow } from "@/components/transaction-row";
import { TransactionsBulkBar } from "@/components/transactions-bulk-bar";
import { PromptSheet } from "@/components/action-sheets";
import { loadLocalCategoryBudgetMap } from "@/lib/category-budget-links";
import { useUndoableDeleteTransaction } from "@/lib/use-undoable-delete";
import {
  buildTransactionsCsv,
  downloadTextFile,
  loadSavedViews,
  saveSavedViews,
  upsertView,
  type SavedView,
} from "@/lib/transaction-tools";
import { Bookmark, CheckSquare, Download, Upload } from "lucide-react";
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
  Select,
  Skeleton,
} from "@/components/ui";
import { useToast } from "@/components/providers";
import { useUniversalFilter, type AccountFilterMode } from "@/lib/filter-context";
import { formatDirectPeriodLabel } from "@/lib/filter-presets";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";

export interface Filters {
  text: string;
  type: "" | "withdrawal" | "deposit" | "transfer";
  accountId: string;
  category: string;
  tag: string;
  budget: string;
  payee?: string;
  dateAfter: string;
  dateBefore: string;
  amountMore: string;
  amountLess: string;
}

export const EMPTY_FILTERS: Filters = {
  text: "",
  type: "",
  accountId: "",
  category: "",
  tag: "",
  budget: "",
  payee: "",
  dateAfter: "",
  dateBefore: "",
  amountMore: "",
  amountLess: "",
};

export type TransactionSortOption = "date_desc" | "date_asc" | "amount_desc" | "amount_asc";

function quoteIfNeeded(val: string): string {
  const trimmed = val.trim().replace(/"/g, "");
  return /\s/.test(trimmed) ? `"${trimmed}"` : trimmed;
}

export interface UniversalFilterScope {
  startDate?: string;
  endDate?: string;
  accountFilter?: AccountFilterMode;
  selectedAccountIds?: string[];
}

export function buildSearchQuery(f: Filters, universal?: UniversalFilterScope): string {
  const parts: string[] = [];
  if (f.type) parts.push(`type:${f.type}`);

  if (f.accountId) {
    parts.push(`account_id:${f.accountId}`);
  } else if (universal) {
    if (universal.accountFilter === "custom" && universal.selectedAccountIds && universal.selectedAccountIds.length > 0) {
      if (universal.selectedAccountIds.length === 1) {
        parts.push(`account_id:${universal.selectedAccountIds[0]}`);
      } else {
        const joined = universal.selectedAccountIds.map((id) => `account_id:${id}`).join(" OR ");
        parts.push(`(${joined})`);
      }
    }
  }

  if (f.category.trim()) {
    if (f.category === "__none__") parts.push("has_no_category:true");
    else parts.push(`category_is:${quoteIfNeeded(f.category)}`);
  }
  if (f.tag.trim()) {
    if (f.tag === "__none__") parts.push("has_no_tag:true");
    else if (f.tag === "__any__") parts.push("has_any_tag:true");
    else parts.push(`tag_is:${quoteIfNeeded(f.tag)}`);
  }
  if (f.budget.trim()) {
    if (f.budget === "__none__") parts.push("has_no_budget:true");
    else parts.push(`budget_is:${quoteIfNeeded(f.budget)}`);
  }
  if (f.payee?.trim()) {
    if (f.type === "withdrawal") parts.push(`destination_is:${quoteIfNeeded(f.payee)}`);
    else if (f.type === "deposit") parts.push(`source_is:${quoteIfNeeded(f.payee)}`);
    else parts.push(quoteIfNeeded(f.payee));
  }

  const dateAfter = f.dateAfter || universal?.startDate;
  const dateBefore = f.dateBefore || universal?.endDate;

  if (dateAfter) parts.push(`date_after:${dateAfter}`);
  if (dateBefore) parts.push(`date_before:${dateBefore}`);
  if (f.amountMore.trim()) parts.push(`amount_more:${f.amountMore.trim()}`);
  if (f.amountLess.trim()) parts.push(`amount_less:${f.amountLess.trim()}`);
  if (f.text.trim()) parts.push(f.text.trim());
  return parts.join(" ");
}

/** Shifts an ISO `YYYY-MM-DD` date by `deltaDays` in UTC so Firefly's exclusive `date_after`/`date_before` search becomes inclusive. */
export function shiftIsoDateByDays(iso: string, deltaDays: number): string {
  const m = iso.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${d}`;
}

export type TransactionsFetchPlan =
  | {
      mode: "direct";
      accountId?: string;
      start?: string;
      end?: string;
      type?: Filters["type"];
    }
  | {
      mode: "search";
      query: string;
      inclusiveStart?: string;
      inclusiveEnd?: string;
    };

/**
 * Chooses the most accurate Firefly III endpoint:
 * - Standard browsing (date range, optional type, optional single account) uses `/api/v1/transactions`
 *   or `/api/v1/accounts/{id}/transactions`, which are natively inclusive of `[start, end]`.
 * - Keyword / category / tag / budget / amount / multi-account queries use `/api/v1/search/transactions`
 *   with `date_after`/`date_before` shifted by ±1 day so boundary dates (1st and last day of month) are included.
 */
export function resolveTransactionsFetchPlan(
  f: Filters,
  universal?: UniversalFilterScope,
): TransactionsFetchPlan {
  const start = (f.dateAfter || universal?.startDate || "").trim() || undefined;
  const end = (f.dateBefore || universal?.endDate || "").trim() || undefined;

  const hasMultiCustomAccounts =
    !f.accountId &&
    universal?.accountFilter === "custom" &&
    (universal.selectedAccountIds?.length ?? 0) > 1;

  const needsSearch = Boolean(
    f.text.trim() ||
      f.category.trim() ||
      f.tag.trim() ||
      f.budget.trim() ||
      f.payee?.trim() ||
      f.amountMore.trim() ||
      f.amountLess.trim() ||
      hasMultiCustomAccounts,
  );

  if (!needsSearch) {
    const singleAccountId =
      f.accountId ||
      (universal?.accountFilter === "custom" && universal.selectedAccountIds?.length === 1
        ? universal.selectedAccountIds[0]
        : undefined);
    return {
      mode: "direct",
      accountId: singleAccountId || undefined,
      start,
      end,
      type: f.type || undefined,
    };
  }

  const paddedFilters: Filters = {
    ...f,
    dateAfter: start ? shiftIsoDateByDays(start, -1) : "",
    dateBefore: end ? shiftIsoDateByDays(end, 1) : "",
  };
  const paddedScope: UniversalFilterScope | undefined = universal
    ? {
        ...universal,
        startDate: undefined,
        endDate: undefined,
      }
    : undefined;

  return {
    mode: "search",
    query: buildSearchQuery(paddedFilters, paddedScope),
    inclusiveStart: start,
    inclusiveEnd: end,
  };
}

/**
 * Filters transaction groups for the `all_stats` scope WITHOUT falsely treating
 * Expense (merchant) or Revenue (employer) accounts (`include_net_worth: false` in Firefly III)
 * as excluded user asset accounts.
 */
export function filterGroupsForAccountScope(
  groups: Array<Resource<TransactionGroup>>,
  accounts: Array<Resource<Account>> | undefined,
  accountFilter: AccountFilterMode,
): Array<Resource<TransactionGroup>> {
  if (accountFilter !== "all_stats" || !accounts || accounts.length === 0) {
    return groups;
  }

  const assetIdSet = new Set<string>();
  const excludedAssetIdSet = new Set<string>();
  for (const acc of accounts) {
    if (!ASSET_LIKE.has(acc.attributes.type)) continue;
    const idStr = String(acc.id);
    assetIdSet.add(idStr);
    if (acc.attributes.include_net_worth === false) {
      excludedAssetIdSet.add(idStr);
    }
  }

  if (excludedAssetIdSet.size === 0) return groups;

  return groups.filter((g) => {
    const splits = g.attributes.transactions;
    if (!splits || splits.length === 0) return true;

    let assetEndpoints = 0;
    let includedAssetEndpoints = 0;

    for (const s of splits) {
      const src = s.source_id ? String(s.source_id) : "";
      const dst = s.destination_id ? String(s.destination_id) : "";
      if (src && assetIdSet.has(src)) {
        assetEndpoints++;
        if (!excludedAssetIdSet.has(src)) includedAssetEndpoints++;
      }
      if (dst && assetIdSet.has(dst)) {
        assetEndpoints++;
        if (!excludedAssetIdSet.has(dst)) includedAssetEndpoints++;
      }
    }

    // Keep if no known asset endpoints (defensive) or at least one endpoint is an included asset/liability account
    return assetEndpoints === 0 || includedAssetEndpoints > 0;
  });
}

export function filtersFromParams(get: (key: string) => string | null): Filters {
  const rawType = get("type");
  const validType: Filters["type"] =
    rawType === "withdrawal" || rawType === "deposit" || rawType === "transfer" ? rawType : "";
  return {
    ...EMPTY_FILTERS,
    type: validType,
    text: get("query") ?? "",
    accountId: get("accountId") ?? "",
    category: get("category") ?? "",
    tag: get("tag") ?? "",
    budget: get("budget") ?? "",
    payee: get("payee") ?? "",
    dateAfter: get("dateAfter") ?? "",
    dateBefore: get("dateBefore") ?? "",
  };
}

export function hasNonEmptyLocalFilters(f: Filters): boolean {
  return Boolean(
    f.text.trim() ||
      f.type ||
      f.accountId ||
      f.category.trim() ||
      f.tag.trim() ||
      f.budget.trim() ||
      f.payee?.trim() ||
      f.dateAfter ||
      f.dateBefore ||
      f.amountMore.trim() ||
      f.amountLess.trim(),
  );
}

function groupAbsAmount(g: Resource<TransactionGroup>): number {
  let sum = 0;
  for (const s of g.attributes.transactions) {
    sum += Math.abs(Number(s.amount || 0)) || 0;
  }
  return sum;
}

export function sortTransactionGroups(
  groups: Array<Resource<TransactionGroup>>,
  sortBy: TransactionSortOption,
): Array<Resource<TransactionGroup>> {
  if (sortBy === "date_desc") return groups;
  const copy = [...groups];
  if (sortBy === "date_asc") {
    copy.sort((a, b) =>
      (a.attributes.transactions[0]?.date ?? "").localeCompare(b.attributes.transactions[0]?.date ?? ""),
    );
  } else if (sortBy === "amount_desc") {
    copy.sort((a, b) => groupAbsAmount(b) - groupAbsAmount(a));
  } else if (sortBy === "amount_asc") {
    copy.sort((a, b) => groupAbsAmount(a) - groupAbsAmount(b));
  }
  return copy;
}

export interface DailyTransactionSection {
  key: string;
  label: string;
  netSum: Decimal;
  incomeSum: Decimal;
  expenseSum: Decimal;
  transferSum: Decimal;
  cashflowCount: number;
  transferCount: number;
  items: Array<Resource<TransactionGroup>>;
}

export interface TransactionsOverview {
  incomeSum: Decimal;
  expenseSum: Decimal;
  netCashflow: Decimal;
  transferVolume: Decimal;
  incomeCount: number;
  expenseCount: number;
  transferCount: number;
  avgDailyExpense: Decimal;
  topCategory: { name: string; amount: Decimal } | null;
  topPayee: { name: string; amount: Decimal } | null;
  dailySections: DailyTransactionSection[];
}

function convertSplitToSummaryCurrency(
  split: TransactionSplit,
  targetCode: string,
  ratesToPrimary?: Record<string, { rate: Decimal } | null>,
  primaryCode?: string,
): Decimal {
  let rawAmt = new Decimal(0);
  try {
    rawAmt = new Decimal(split.amount || 0).abs();
  } catch {
    rawAmt = new Decimal(0);
  }

  const splitCode = (split.currency_code || "").toUpperCase();
  const targetUpper = (targetCode || "").toUpperCase();

  if (!splitCode || !targetUpper || splitCode === targetUpper) {
    return rawAmt;
  }

  if (
    split.foreign_currency_code &&
    split.foreign_currency_code.toUpperCase() === targetUpper &&
    split.foreign_amount
  ) {
    try {
      return new Decimal(split.foreign_amount).abs();
    } catch {
      // fall through
    }
  }

  if (primaryCode && targetUpper === primaryCode.toUpperCase()) {
    const resolved =
      ratesToPrimary?.[split.currency_code || ""] ??
      ratesToPrimary?.[splitCode] ??
      Object.entries(ratesToPrimary ?? {}).find(([k]) => k.trim().toUpperCase() === splitCode)?.[1];
    if (resolved?.rate && resolved.rate.gt(0)) {
      return rawAmt.mul(resolved.rate);
    }
    return new Decimal(0);
  }

  return rawAmt;
}

function formatDaySectionLabel(ymd: string, todayIso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return "Recent";
  const [y, m, d] = ymd.split("-").map(Number);
  const dateObj = new Date(y, m - 1, d);
  const formatted = dateObj.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  if (ymd === todayIso) return `Today · ${formatted}`;
  const yesterdayIso = shiftIsoDateByDays(todayIso, -1);
  if (ymd === yesterdayIso) return `Yesterday · ${formatted}`;
  return formatted;
}

export function computeTransactionsOverview(params: {
  groups: Array<Resource<TransactionGroup>>;
  summaryCurrencyCode: string;
  primaryCode: string;
  perspectiveAccountId?: string;
  ratesToPrimary?: Record<string, { rate: Decimal } | null>;
  startDate?: string;
  endDate?: string;
  todayIso?: string;
}): TransactionsOverview {
  const {
    groups,
    summaryCurrencyCode,
    primaryCode,
    perspectiveAccountId,
    ratesToPrimary,
    startDate,
    endDate,
    todayIso = isoDate(),
  } = params;

  let incomeSum = new Decimal(0);
  let expenseSum = new Decimal(0);
  let transferVolume = new Decimal(0);
  let netAccountTransferDelta = new Decimal(0);
  let incomeCount = 0;
  let expenseCount = 0;
  let transferCount = 0;

  const categoryTotals = new Map<string, Decimal>();
  const payeeTotals = new Map<string, Decimal>();
  const dayMap = new Map<string, DailyTransactionSection>();

  for (const g of groups) {
    const first = g.attributes.transactions[0];
    const ymd = (first?.date || "").slice(0, 10) || "unknown";

    let daySec = dayMap.get(ymd);
    if (!daySec) {
      daySec = {
        key: ymd,
        label: formatDaySectionLabel(ymd, todayIso),
        netSum: new Decimal(0),
        incomeSum: new Decimal(0),
        expenseSum: new Decimal(0),
        transferSum: new Decimal(0),
        cashflowCount: 0,
        transferCount: 0,
        items: [],
      };
      dayMap.set(ymd, daySec);
    }
    daySec.items.push(g);

    for (const split of g.attributes.transactions) {
      const converted = convertSplitToSummaryCurrency(
        split,
        summaryCurrencyCode,
        ratesToPrimary,
        primaryCode,
      );

      if (split.type === "deposit") {
        if (!perspectiveAccountId || split.destination_id === perspectiveAccountId || !split.destination_id) {
          incomeSum = incomeSum.plus(converted);
          incomeCount++;
          daySec.incomeSum = daySec.incomeSum.plus(converted);
          daySec.netSum = daySec.netSum.plus(converted);
          daySec.cashflowCount++;
        }
      } else if (split.type === "withdrawal") {
        if (!perspectiveAccountId || split.source_id === perspectiveAccountId) {
          expenseSum = expenseSum.plus(converted);
          expenseCount++;
          daySec.expenseSum = daySec.expenseSum.plus(converted);
          daySec.netSum = daySec.netSum.minus(converted);
          daySec.cashflowCount++;

          const cat = (split.category_name || "").trim();
          if (cat) {
            categoryTotals.set(cat, (categoryTotals.get(cat) ?? new Decimal(0)).plus(converted));
          }
          const payee = (split.destination_name || "").trim();
          if (payee) {
            payeeTotals.set(payee, (payeeTotals.get(payee) ?? new Decimal(0)).plus(converted));
          }
        }
      } else if (split.type === "transfer") {
        if (perspectiveAccountId) {
          if (split.destination_id === perspectiveAccountId) {
            let inAmt = converted;
            if (
              split.foreign_amount &&
              split.foreign_currency_code?.toUpperCase() === summaryCurrencyCode.toUpperCase()
            ) {
              try {
                inAmt = new Decimal(split.foreign_amount).abs();
              } catch {
                inAmt = converted;
              }
            }
            netAccountTransferDelta = netAccountTransferDelta.plus(inAmt);
            transferVolume = transferVolume.plus(inAmt);
            transferCount++;
            daySec.transferSum = daySec.transferSum.plus(inAmt);
            daySec.netSum = daySec.netSum.plus(inAmt);
            daySec.transferCount++;
          } else if (split.source_id === perspectiveAccountId) {
            netAccountTransferDelta = netAccountTransferDelta.minus(converted);
            transferVolume = transferVolume.plus(converted);
            transferCount++;
            daySec.transferSum = daySec.transferSum.plus(converted);
            daySec.netSum = daySec.netSum.minus(converted);
            daySec.transferCount++;
          }
        } else {
          transferVolume = transferVolume.plus(converted);
          transferCount++;
          daySec.transferSum = daySec.transferSum.plus(converted);
          daySec.transferCount++;
        }
      } else if (split.type === "opening balance" || split.type === "reconciliation") {
        let rawSigned = new Decimal(0);
        try {
          rawSigned = new Decimal(split.amount || 0);
        } catch {
          rawSigned = new Decimal(0);
        }
        const isInflow = perspectiveAccountId
          ? split.destination_id === perspectiveAccountId && split.source_id !== perspectiveAccountId
          : rawSigned.gte(0);
        if (isInflow) {
          daySec.netSum = daySec.netSum.plus(converted);
          daySec.cashflowCount++;
        } else {
          daySec.netSum = daySec.netSum.minus(converted);
          daySec.cashflowCount++;
        }
      }
    }
  }

  let elapsedDays = 1;
  if (startDate && endDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate) && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    const effectiveEnd = endDate > todayIso && startDate <= todayIso ? todayIso : endDate;
    const [sy, sm, sd] = startDate.split("-").map(Number);
    const [ey, em, ed] = effectiveEnd.split("-").map(Number);
    const diffMs = Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd);
    elapsedDays = Math.max(1, Math.floor(diffMs / 86_400_000) + 1);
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

  const netCashflow = perspectiveAccountId
    ? incomeSum.minus(expenseSum).plus(netAccountTransferDelta)
    : incomeSum.minus(expenseSum);

  return {
    incomeSum,
    expenseSum,
    netCashflow,
    transferVolume,
    incomeCount,
    expenseCount,
    transferCount,
    avgDailyExpense: expenseSum.div(elapsedDays),
    topCategory,
    topPayee,
    dailySections: [...dayMap.values()],
  };
}

export function TransactionsClient() {
  const toast = useToast();
  const searchParams = useSearchParams();
  const paramKey = searchParams.toString();
  const universalFilter = useUniversalFilter();
  const offlineSync = useOfflineSync();

  const [filters, setFilters] = useState<Filters>(() => filtersFromParams((k) => searchParams.get(k)));
  const [prevParamKey, setPrevParamKey] = useState(paramKey);
  if (paramKey !== prevParamKey) {
    setPrevParamKey(paramKey);
    setFilters(filtersFromParams((k) => searchParams.get(k)));
  }

  const [showFilters, setShowFilters] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [savedViews, setSavedViews] = useState<SavedView<Filters>[]>(() =>
    typeof window === "undefined" ? [] : loadSavedViews<Filters>(),
  );
  const [saveViewOpen, setSaveViewOpen] = useState(false);
  const toggleSelect = (id: string) =>
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const exitSelect = () => {
    setSelectMode(false);
    setSelectedIds(new Set());
  };
  const [sortBy, setSortBy] = useState<TransactionSortOption>("date_desc");
  const [editingGroup, setEditingGroup] = useState<Resource<TransactionGroup> | null>(null);
  const [importCsvOpen, setImportCsvOpen] = useState(false);
  const [quickAssignGroup, setQuickAssignGroup] = useState<Resource<TransactionGroup> | null>(null);
  const [chatbarDockOpen, setChatbarDockOpen] = useState(false);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const filterId = useId();

  useEffect(() => {
    const win = window as Window & { __walletFocusSearchPending?: boolean };
    if (win.__walletFocusSearchPending) {
      win.__walletFocusSearchPending = false;
      searchInputRef.current?.focus();
    }
  }, []);

  useEscapeDismiss(showFilters, () => setShowFilters(false), "transactions-filters");

  useEffect(() => {
    function onDockChange(e: Event) {
      const detail = (e as CustomEvent<{ open?: boolean }>).detail;
      setChatbarDockOpen(Boolean(detail?.open));
    }
    window.addEventListener("ff:chatbar-dock-change", onDockChange);
    return () => window.removeEventListener("ff:chatbar-dock-change", onDockChange);
  }, []);

  const accountsQ = useAccounts("all");
  const month = useMemo(() => monthRange(0), []);
  const today = useMemo(() => isoDate(), []);
  const categoriesQ = useQuery({ queryKey: ["categories-list"], queryFn: () => api.categories(), staleTime: 5 * 60_000 });
  const tagsQ = useQuery({ queryKey: ["tags-list"], queryFn: api.tags, staleTime: 5 * 60_000 });
  const budgetsQ = useQuery({
    queryKey: ["budgets-list"],
    queryFn: () => api.budgets(month.start, month.end),
    staleTime: 5 * 60_000,
  });

  const fetchPlan = useMemo(
    () =>
      resolveTransactionsFetchPlan(filters, {
        startDate: universalFilter.startDate,
        endDate: universalFilter.endDate,
        accountFilter: universalFilter.accountFilter,
        selectedAccountIds: universalFilter.selectedAccountIds,
      }),
    [
      filters,
      universalFilter.startDate,
      universalFilter.endDate,
      universalFilter.accountFilter,
      universalFilter.selectedAccountIds,
    ],
  );

  const hasUniversalFilters =
    universalFilter.preset !== "this_month" ||
    universalFilter.accountFilter !== "all_stats" ||
    universalFilter.selectedAccountIds.length > 0;
  const hasLocalFilters = hasNonEmptyLocalFilters(filters);
  const hasActiveFilters = hasLocalFilters || hasUniversalFilters || sortBy !== "date_desc";

  const txQ = useInfiniteQuery({
    queryKey: ["transactions", "list", fetchPlan],
    initialPageParam: 1,
    queryFn: ({ pageParam }) => {
      if (fetchPlan.mode === "search") {
        return api.searchTransactions(fetchPlan.query, pageParam);
      }
      const rangeParams = {
        ...(fetchPlan.start ? { start: fetchPlan.start } : {}),
        ...(fetchPlan.end ? { end: fetchPlan.end } : {}),
        ...(fetchPlan.type ? { type: fetchPlan.type } : {}),
      };
      if (fetchPlan.accountId) {
        return api.accountTransactions(fetchPlan.accountId, pageParam, rangeParams);
      }
      return api.transactions(pageParam, rangeParams);
    },
    getNextPageParam: (last) => {
      const p = last.meta?.pagination;
      return p && p.current_page < p.total_pages ? p.current_page + 1 : undefined;
    },
  });

  // Infinite scroll observer
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !txQ.hasNextPage || txQ.isFetchingNextPage) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) txQ.fetchNextPage();
      },
      { rootMargin: "240px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [txQ]);

  const [exportingCsv, setExportingCsv] = useState(false);
  const { pendingDeleteIds, scheduleDelete } = useUndoableDeleteTransaction();

  const effectiveStart = filters.dateAfter || universalFilter.startDate;
  const effectiveEnd = filters.dateBefore || universalFilter.endDate;

  const filterRawGroups = useMemo(() => {
    const payeeNeedle = (filters.payee ?? "").trim().toLowerCase();
    return (items: Array<Resource<TransactionGroup>>) =>
      items.filter((g) => {
        if (pendingDeleteIds.has(g.id)) return false;
        const d = (g.attributes.transactions[0]?.date || "").slice(0, 10);
        if (d) {
          if (effectiveStart && d < effectiveStart) return false;
          if (effectiveEnd && d > effectiveEnd) return false;
        }
        if (payeeNeedle) {
          const matchedPayee = g.attributes.transactions.some(
            (s) =>
              (s.source_name || "").toLowerCase().includes(payeeNeedle) ||
              (s.destination_name || "").toLowerCase().includes(payeeNeedle),
          );
          if (!matchedPayee) return false;
        }
        return true;
      });
  }, [pendingDeleteIds, effectiveStart, effectiveEnd, filters.payee]);

  const rawGroups = useMemo(() => {
    const merged = mergePendingTransactionsIntoGroups(
      txQ.data?.pages.flatMap((p) => p.data) ?? [],
      offlineSync.queue,
    );
    return filterRawGroups(merged);
  }, [txQ.data, offlineSync.queue, filterRawGroups]);

  const groups = useMemo(
    () => filterGroupsForAccountScope(rawGroups, accountsQ.data, universalFilter.accountFilter),
    [rawGroups, accountsQ.data, universalFilter.accountFilter],
  );

  const sortedGroups = useMemo(() => sortTransactionGroups(groups, sortBy), [groups, sortBy]);

  const knownPayees = useMemo(() => {
    const set = new Set<string>();
    for (const acc of accountsQ.data ?? []) {
      if (acc.attributes.type === "expense" || acc.attributes.type === "revenue") {
        const name = acc.attributes.name.trim();
        if (name) set.add(name);
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [accountsQ.data]);

  const assetAccounts = useMemo(
    () =>
      (accountsQ.data ?? []).filter(
        (a) =>
          ASSET_LIKE.has(a.attributes.type) &&
          a.attributes.active !== false &&
          !/^initial balance for/i.test(a.attributes.name || ""),
      ),
    [accountsQ.data],
  );

  const txCurrencyCodes = useMemo(() => {
    const set = new Set<string>();
    for (const g of groups) {
      for (const s of g.attributes.transactions) {
        if (s.currency_code) set.add(s.currency_code);
      }
    }
    return [...set];
  }, [groups]);

  const ratesToPrimaryQ = useRatesToPrimary(txCurrencyCodes, today);
  const primaryQ = usePrimaryCurrency();
  const primaryCode = primaryQ.data?.code ?? "BHD";
  const primaryDecimals = primaryQ.data?.decimal_places ?? 3;

  const perspectiveAccountId = useMemo(() => {
    if (filters.accountId) return filters.accountId;
    if (universalFilter.accountFilter === "custom" && universalFilter.selectedAccountIds.length === 1) {
      return universalFilter.selectedAccountIds[0];
    }
    return undefined;
  }, [filters.accountId, universalFilter.accountFilter, universalFilter.selectedAccountIds]);

  const activeAccountObj = useMemo(() => {
    if (!perspectiveAccountId) return null;
    return (accountsQ.data ?? []).find((a) => a.id === perspectiveAccountId) ?? null;
  }, [accountsQ.data, perspectiveAccountId]);

  const summaryCurrencyCode = activeAccountObj?.attributes.currency_code || primaryCode;
  const summaryDecimals = activeAccountObj?.attributes.currency_decimal_places ?? primaryDecimals;

  const overview = useMemo(
    () =>
      computeTransactionsOverview({
        groups,
        summaryCurrencyCode,
        primaryCode,
        perspectiveAccountId,
        ratesToPrimary: ratesToPrimaryQ.data,
        startDate: effectiveStart,
        endDate: effectiveEnd,
        todayIso: today,
      }),
    [
      groups,
      summaryCurrencyCode,
      primaryCode,
      perspectiveAccountId,
      ratesToPrimaryQ.data,
      effectiveStart,
      effectiveEnd,
      today,
    ],
  );

  const activeFilterCount =
    (filters.type ? 1 : 0) +
    (filters.accountId ? 1 : 0) +
    (filters.category.trim() ? 1 : 0) +
    (filters.budget.trim() ? 1 : 0) +
    (filters.tag.trim() ? 1 : 0) +
    (filters.payee?.trim() ? 1 : 0) +
    (filters.dateAfter || filters.dateBefore ? 1 : 0) +
    (filters.amountMore.trim() || filters.amountLess.trim() ? 1 : 0) +
    (sortBy !== "date_desc" ? 1 : 0);

  const effectivePeriodLabel = formatDirectPeriodLabel(effectiveStart, effectiveEnd);

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Transactions"
        subtitle={`${effectivePeriodLabel} · ${groups.length}${txQ.hasNextPage ? "+" : ""} record${groups.length === 1 ? "" : "s"}`}
        actions={
          <div className="flex w-full flex-wrap items-center gap-1.5 sm:w-auto sm:gap-2">
            <Button
              variant={showFilters || activeFilterCount > 0 ? "primary" : "secondary"}
              size="sm"
              data-compact-control="true"
              className="h-9 min-h-0 flex-1 sm:flex-none"
              aria-expanded={showFilters}
              onClick={() => setShowFilters((s) => !s)}
            >
              <Filter className="size-3.5 shrink-0" aria-hidden />
              <span>Filters{activeFilterCount > 0 ? ` (${activeFilterCount})` : ""}</span>
            </Button>
            <Button
              variant={selectMode ? "primary" : "secondary"}
              size="sm"
              data-compact-control="true"
              className="h-9 min-h-0 flex-1 sm:flex-none"
              aria-pressed={selectMode}
              onClick={() => (selectMode ? exitSelect() : setSelectMode(true))}
            >
              <CheckSquare className="size-3.5 shrink-0" aria-hidden /> <span>Select</span>
            </Button>
            <Link
              href={perspectiveAccountId ? `/new?type=withdrawal&sourceId=${perspectiveAccountId}` : "/new?type=withdrawal"}
              className="flex-1 sm:flex-none"
            >
              <Button size="sm" data-compact-control="true" className="h-9 min-h-0 w-full sm:w-auto">
                <Plus className="size-3.5 shrink-0" aria-hidden /> New
              </Button>
            </Link>
            <Button
              variant="secondary"
              size="sm"
              data-compact-control="true"
              className="h-9 min-h-0 shrink-0 px-2.5 sm:px-3"
              loading={exportingCsv}
              disabled={sortedGroups.length === 0 || exportingCsv}
              onClick={async () => {
                setExportingCsv(true);
                try {
                  let allPages = txQ.data?.pages ?? [];
                  let hasMore = Boolean(txQ.hasNextPage);
                  let pagesLoaded = allPages.length;
                  while (hasMore && pagesLoaded < 20) {
                    const nextRes = await txQ.fetchNextPage();
                    allPages = nextRes.data?.pages ?? allPages;
                    hasMore = Boolean(nextRes.hasNextPage);
                    pagesLoaded++;
                  }
                  const merged = mergePendingTransactionsIntoGroups(
                    allPages.flatMap((p) => p.data),
                    offlineSync.queue,
                  );
                  const scoped = sortTransactionGroups(
                    filterGroupsForAccountScope(
                      filterRawGroups(merged),
                      accountsQ.data,
                      universalFilter.accountFilter,
                    ),
                    sortBy,
                  );
                  downloadTextFile(
                    `transactions-${effectiveStart || "all"}_${effectiveEnd || today}.csv`,
                    buildTransactionsCsv(scoped),
                  );
                  toast(`Exported ${scoped.length} transaction${scoped.length === 1 ? "" : "s"}`, "success");
                } catch (err) {
                  toast((err as Error).message || "CSV export failed", "error");
                } finally {
                  setExportingCsv(false);
                }
              }}
              title="Export all matching filtered transactions to CSV"
            >
              <Download className="size-3.5 shrink-0" aria-hidden /> <span>CSV</span>
            </Button>
            <Button
              variant="secondary"
              size="sm"
              data-compact-control="true"
              className="h-9 min-h-0 shrink-0 px-2.5 sm:px-3"
              onClick={() => setImportCsvOpen(true)}
              title="Import transactions from a bank statement CSV"
            >
              <Upload className="size-3.5 shrink-0" aria-hidden /> <span>Import</span>
            </Button>
            {hasActiveFilters && (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  data-compact-control="true"
                  className="h-9 min-h-0 shrink-0 px-2.5"
                  onClick={() => setSaveViewOpen(true)}
                >
                  <Bookmark className="size-3.5 shrink-0" aria-hidden /> Save view
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  data-compact-control="true"
                  className="h-9 min-h-0 shrink-0 px-2.5"
                  onClick={() => {
                    setFilters(EMPTY_FILTERS);
                    setSortBy("date_desc");
                    universalFilter.resetFilters();
                  }}
                >
                  <RotateCcw className="size-3.5 shrink-0" aria-hidden /> Reset
                </Button>
              </>
            )}
          </div>
        }
      />

      {savedViews.length > 0 && (
        <div className="-mx-3.5 flex items-center gap-1.5 overflow-x-auto px-3.5 pb-0.5 no-scrollbar sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0" aria-label="Saved filter views">
          {savedViews.map((v) => (
            <span key={v.name} className="inline-flex items-center rounded-full border border-border bg-surface text-xs">
              <button
                type="button"
                data-compact-control="true"
                onClick={() => {
                  setFilters({ ...EMPTY_FILTERS, ...v.filters });
                  setShowFilters(false);
                }}
                className="rounded-l-full px-3 py-1.5 font-medium hover:bg-surface-2"
              >
                {v.name}
              </button>
              <button
                type="button"
                data-compact-control="true"
                aria-label={`Remove view ${v.name}`}
                onClick={() => {
                  const next = savedViews.filter((x) => x.name !== v.name);
                  setSavedViews(next);
                  saveSavedViews(next);
                }}
                className="rounded-r-full px-2 py-1.5 text-muted hover:bg-surface-2 hover:text-danger"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {selectMode && (
        <TransactionsBulkBar
          selected={sortedGroups.filter((g) => selectedIds.has(g.id))}
          totalCount={sortedGroups.length}
          categories={(categoriesQ.data ?? []).map((c) => c.attributes.name)}
          budgets={(budgetsQ.data ?? [])
            .filter((b) => b.attributes.active)
            .map((b) => ({ id: b.id, name: b.attributes.name }))}
          onSelectAll={() => setSelectedIds(new Set(sortedGroups.map((g) => g.id)))}
          onClearSelection={() => setSelectedIds(new Set())}
          onClear={exitSelect}
        />
      )}

      {/* Interactive 4-KPI Period Analytics Cards (Click to toggle type filter) */}
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <button
          type="button"
          onClick={() =>
            setFilters((f) => ({ ...f, type: f.type === "deposit" ? "" : "deposit" }))
          }
          aria-pressed={filters.type === "deposit"}
          className={cn(
            "!min-h-0 flex flex-col justify-between gap-1 rounded-2xl border p-3 text-left transition cursor-pointer",
            filters.type === "deposit"
              ? "border-success bg-success-soft/35 ring-1 ring-success/30"
              : "border-border bg-surface hover:bg-surface-2/60",
          )}
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Income
            </span>
            <span className="flex size-6 items-center justify-center rounded-lg bg-success-soft text-success">
              <ArrowDownLeft className="size-3.5" aria-hidden />
            </span>
          </div>
          <p className="truncate text-sm sm:text-base font-bold tabular text-success">
            <Money
              amount={overview.incomeSum.toString()}
              code={summaryCurrencyCode}
              decimals={summaryDecimals}
              signed={overview.incomeSum.gt(0)}
            />
          </p>
          <span className="text-[11px] text-muted">
            {overview.incomeCount} {overview.incomeCount === 1 ? "record" : "records"}
          </span>
        </button>

        <button
          type="button"
          onClick={() =>
            setFilters((f) => ({ ...f, type: f.type === "withdrawal" ? "" : "withdrawal" }))
          }
          aria-pressed={filters.type === "withdrawal"}
          className={cn(
            "!min-h-0 flex flex-col justify-between gap-1 rounded-2xl border p-3 text-left transition cursor-pointer",
            filters.type === "withdrawal"
              ? "border-danger bg-danger-soft/35 ring-1 ring-danger/30"
              : "border-border bg-surface hover:bg-surface-2/60",
          )}
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Expenses
            </span>
            <span className="flex size-6 items-center justify-center rounded-lg bg-danger-soft text-danger">
              <ArrowUpRight className="size-3.5" aria-hidden />
            </span>
          </div>
          <p className="truncate text-sm sm:text-base font-bold tabular text-danger">
            <Money
              amount={overview.expenseSum.neg().toString()}
              code={summaryCurrencyCode}
              decimals={summaryDecimals}
              signed={overview.expenseSum.gt(0)}
            />
          </p>
          <span className="truncate text-[11px] text-muted">
            {overview.expenseCount} {overview.expenseCount === 1 ? "record" : "records"}
            {overview.expenseSum.gt(0) && (
              <>
                {" · "}
                <Money
                  amount={overview.avgDailyExpense.toString()}
                  code={summaryCurrencyCode}
                  decimals={summaryDecimals}
                />
                /d
              </>
            )}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setFilters((f) => ({ ...f, type: "" }))}
          className={cn(
            "!min-h-0 flex flex-col justify-between gap-1 rounded-2xl border border-border bg-surface p-3 text-left transition hover:bg-surface-2/60 cursor-pointer",
          )}
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              {perspectiveAccountId ? "Account Net" : "Net Cash Flow"}
            </span>
            <span className="flex size-6 items-center justify-center rounded-lg bg-primary-soft text-primary">
              <TrendingUp className="size-3.5" aria-hidden />
            </span>
          </div>
          <p
            className={cn(
              "truncate text-sm sm:text-base font-bold tabular",
              overview.netCashflow.gt(0)
                ? "text-success"
                : overview.netCashflow.lt(0)
                  ? "text-danger"
                  : "text-fg",
            )}
          >
            <Money
              amount={overview.netCashflow.toString()}
              code={summaryCurrencyCode}
              decimals={summaryDecimals}
              signed={!overview.netCashflow.isZero()}
            />
          </p>
          <span className="truncate text-[11px] text-muted">
            {perspectiveAccountId ? "Includes transfers in/out" : "Income minus expenses"}
          </span>
        </button>

        <button
          type="button"
          onClick={() =>
            setFilters((f) => ({ ...f, type: f.type === "transfer" ? "" : "transfer" }))
          }
          aria-pressed={filters.type === "transfer"}
          className={cn(
            "!min-h-0 flex flex-col justify-between gap-1 rounded-2xl border p-3 text-left transition cursor-pointer",
            filters.type === "transfer"
              ? "border-primary bg-primary-soft/35 ring-1 ring-primary/30"
              : "border-border bg-surface hover:bg-surface-2/60",
          )}
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Transfers
            </span>
            <span className="flex size-6 items-center justify-center rounded-lg bg-surface-2 text-fg">
              <ArrowLeftRight className="size-3.5" aria-hidden />
            </span>
          </div>
          <p className="truncate text-sm sm:text-base font-bold tabular text-fg">
            <Money
              amount={overview.transferVolume.toString()}
              code={summaryCurrencyCode}
              decimals={summaryDecimals}
            />
          </p>
          <span className="text-[11px] text-muted">
            {overview.transferCount} {overview.transferCount === 1 ? "transfer" : "transfers"}
          </span>
        </button>
      </div>

      {/* Quick Insights Strip (Top Category & Top Payee — 1-click drilldown) */}
      {(overview.topCategory || overview.topPayee) && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/80 bg-surface-2/40 px-3 py-2 text-xs">
          <span className="inline-flex items-center gap-1 font-semibold text-muted">
            <Sparkles className="size-3.5 text-primary" aria-hidden />
            Insights:
          </span>
          {overview.topCategory && (
            <button
              data-compact-control="true"
              type="button"
              onClick={() =>
                setFilters((f) => ({
                  ...f,
                  category: f.category === overview.topCategory!.name ? "" : overview.topCategory!.name,
                }))
              }
              className="!min-h-0 !min-w-0 inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-1 text-xs transition hover:border-primary/40 hover:bg-primary-soft/30"
            >
              <span className="text-muted">Top category:</span>
              <span className="font-semibold text-fg">
                {overview.topCategory.name.replace(/\s*:\s*/g, " › ")}
              </span>
              <span className="font-mono font-semibold text-danger tabular">
                <Money
                  amount={overview.topCategory.amount.toString()}
                  code={summaryCurrencyCode}
                  decimals={summaryDecimals}
                />
              </span>
            </button>
          )}
          {overview.topPayee && (
            <button
              data-compact-control="true"
              type="button"
              onClick={() =>
                setFilters((f) => ({
                  ...f,
                  text: f.text === overview.topPayee!.name ? "" : overview.topPayee!.name,
                }))
              }
              className="!min-h-0 !min-w-0 inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-1 text-xs transition hover:border-primary/40 hover:bg-primary-soft/30"
            >
              <span className="text-muted">Top payee:</span>
              <span className="font-semibold text-fg">{overview.topPayee.name}</span>
              <span className="font-mono font-semibold text-danger tabular">
                <Money
                  amount={overview.topPayee.amount.toString()}
                  code={summaryCurrencyCode}
                  decimals={summaryDecimals}
                />
              </span>
            </button>
          )}
        </div>
      )}

      {/* Search + Quick Type + Quick Account Filter Bar */}
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-col gap-2 sm:flex-row">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
            <Input
              ref={searchInputRef}
              type="search"
              value={filters.text}
              onChange={(e) => setFilters((f) => ({ ...f, text: e.target.value }))}
              placeholder="Search description, merchant, or Firefly query…"
              aria-label="Search transactions"
              className="pl-9"
            />
          </div>
          <Select
            aria-label="Filter by transaction type"
            value={filters.type}
            onChange={(e) => setFilters((f) => ({ ...f, type: e.target.value as Filters["type"] }))}
            className="w-full sm:w-40"
          >
            <option value="">All types</option>
            <option value="withdrawal">Expenses</option>
            <option value="deposit">Income</option>
            <option value="transfer">Transfers</option>
          </Select>
        </div>

        {/* 1-Tap Account Filter Strip */}
        {assetAccounts.length > 0 && (
          <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5">
            <button
              data-compact-control="true"
              type="button"
              onClick={() => {
                setFilters((f) => ({ ...f, accountId: "" }));
                universalFilter.setAccountFilter("all_stats", []);
              }}
              aria-pressed={!perspectiveAccountId && universalFilter.accountFilter === "all_stats"}
              className={cn(
                "!min-h-0 !min-w-0 inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition cursor-pointer",
                !perspectiveAccountId && universalFilter.accountFilter === "all_stats"
                  ? "border-primary bg-primary text-primary-fg shadow-2xs"
                  : "border-border bg-surface text-fg hover:bg-surface-2",
              )}
            >
              <Wallet className="size-3.5" aria-hidden />
              <span>Net-worth accounts</span>
            </button>

            {assetAccounts.some((a) => a.attributes.include_net_worth === false) && (
              <button
                data-compact-control="true"
                type="button"
                onClick={() => {
                  setFilters((f) => ({ ...f, accountId: "" }));
                  universalFilter.setAccountFilter("all", []);
                }}
                aria-pressed={!perspectiveAccountId && universalFilter.accountFilter === "all"}
                className={cn(
                  "!min-h-0 !min-w-0 inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition cursor-pointer",
                  !perspectiveAccountId && universalFilter.accountFilter === "all"
                    ? "border-primary bg-primary text-primary-fg shadow-2xs"
                    : "border-border bg-surface text-fg hover:bg-surface-2",
                )}
              >
                <span>All accounts (incl. excluded)</span>
              </button>
            )}

            {assetAccounts.map((acc) => {
              const selected = perspectiveAccountId === acc.id;
              return (
                <button
                  data-compact-control="true"
                  key={acc.id}
                  type="button"
                  onClick={() => {
                    if (selected) {
                      setFilters((f) => ({ ...f, accountId: "" }));
                      if (universalFilter.accountFilter === "custom") {
                        universalFilter.setAccountFilter("all_stats", []);
                      }
                    } else {
                      setFilters((f) => ({ ...f, accountId: acc.id }));
                    }
                  }}
                  aria-pressed={selected}
                  className={cn(
                    "!min-h-0 !min-w-0 inline-flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition cursor-pointer",
                    selected
                      ? "border-primary bg-primary-soft font-semibold text-primary ring-1 ring-primary/30"
                      : "border-border bg-surface text-fg hover:bg-surface-2",
                  )}
                >
                  <span>{acc.attributes.name}</span>
                  <span className="text-[10px] opacity-75">{acc.attributes.currency_code}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Dismissible Active Filter Chips */}
        {(hasLocalFilters || sortBy !== "date_desc") && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-muted">Active filters:</span>
            {filters.type && (
              <Badge tone="primary" className="gap-1 pr-1">
                Type: {filters.type === "withdrawal" ? "Expenses" : filters.type === "deposit" ? "Income" : "Transfers"}
                <button
                  data-compact-control="true"
                  type="button"
                  aria-label="Clear type filter"
                  onClick={() => setFilters((f) => ({ ...f, type: "" }))}
                  className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                >
                  <X className="size-3" aria-hidden />
                </button>
              </Badge>
            )}
            {activeAccountObj && (
              <Badge tone="primary" className="gap-1 pr-1">
                Account: {activeAccountObj.attributes.name}
                <button
                  data-compact-control="true"
                  type="button"
                  aria-label="Clear account filter"
                  onClick={() => {
                    setFilters((f) => ({ ...f, accountId: "" }));
                    if (universalFilter.accountFilter === "custom") {
                      universalFilter.setAccountFilter("all_stats", []);
                    }
                  }}
                  className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                >
                  <X className="size-3" aria-hidden />
                </button>
              </Badge>
            )}
            {filters.payee?.trim() && (
              <Badge tone="primary" className="gap-1 pr-1">
                Payee: {filters.payee.trim()}
                <button
                  data-compact-control="true"
                  type="button"
                  aria-label="Clear payee filter"
                  onClick={() => setFilters((f) => ({ ...f, payee: "" }))}
                  className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                >
                  <X className="size-3" aria-hidden />
                </button>
              </Badge>
            )}
            {filters.category && (
              <Badge tone="primary" className="gap-1 pr-1">
                Category: {filters.category === "__none__" ? "Uncategorized" : filters.category.replace(/\s*:\s*/g, " › ")}
                <button
                  data-compact-control="true"
                  type="button"
                  aria-label="Clear category filter"
                  onClick={() => setFilters((f) => ({ ...f, category: "" }))}
                  className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                >
                  <X className="size-3" aria-hidden />
                </button>
              </Badge>
            )}
            {filters.budget && (
              <Badge tone="primary" className="gap-1 pr-1">
                Budget: {filters.budget === "__none__" ? "Unbudgeted" : filters.budget}
                <button
                  data-compact-control="true"
                  type="button"
                  aria-label="Clear budget filter"
                  onClick={() => setFilters((f) => ({ ...f, budget: "" }))}
                  className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                >
                  <X className="size-3" aria-hidden />
                </button>
              </Badge>
            )}
            {filters.tag && (
              <Badge tone="primary" className="gap-1 pr-1">
                Tag: {filters.tag === "__none__" ? "No tags" : filters.tag === "__any__" ? "Any tagged" : `#${filters.tag}`}
                <button
                  data-compact-control="true"
                  type="button"
                  aria-label="Clear tag filter"
                  onClick={() => setFilters((f) => ({ ...f, tag: "" }))}
                  className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                >
                  <X className="size-3" aria-hidden />
                </button>
              </Badge>
            )}
            {(filters.dateAfter || filters.dateBefore) && (
              <Badge tone="primary" className="gap-1 pr-1">
                Dates: {filters.dateAfter || "…"} → {filters.dateBefore || "…"}
                <button
                  data-compact-control="true"
                  type="button"
                  aria-label="Clear date range filter"
                  onClick={() => setFilters((f) => ({ ...f, dateAfter: "", dateBefore: "" }))}
                  className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                >
                  <X className="size-3" aria-hidden />
                </button>
              </Badge>
            )}
            {(filters.amountMore.trim() || filters.amountLess.trim()) && (
              <Badge tone="primary" className="gap-1 pr-1">
                Amount: {filters.amountMore.trim() || "0"} – {filters.amountLess.trim() || "∞"}
                <button
                  data-compact-control="true"
                  type="button"
                  aria-label="Clear amount filter"
                  onClick={() => setFilters((f) => ({ ...f, amountMore: "", amountLess: "" }))}
                  className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                >
                  <X className="size-3" aria-hidden />
                </button>
              </Badge>
            )}
            {filters.text.trim() && (
              <Badge tone="primary" className="gap-1 pr-1">
                Search: &ldquo;{filters.text.trim()}&rdquo;
                <button
                  data-compact-control="true"
                  type="button"
                  aria-label="Clear search text"
                  onClick={() => setFilters((f) => ({ ...f, text: "" }))}
                  className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-primary/20"
                >
                  <X className="size-3" aria-hidden />
                </button>
              </Badge>
            )}
            {sortBy !== "date_desc" && (
              <Badge tone="neutral" className="gap-1 pr-1">
                Sort:{" "}
                {sortBy === "date_asc"
                  ? "Oldest first"
                  : sortBy === "amount_desc"
                    ? "Highest amount"
                    : "Lowest amount"}
                <button
                  data-compact-control="true"
                  type="button"
                  aria-label="Reset sort order"
                  onClick={() => setSortBy("date_desc")}
                  className="!min-h-0 !min-w-0 rounded-full p-0.5 hover:bg-surface-3"
                >
                  <X className="size-3" aria-hidden />
                </button>
              </Badge>
            )}
          </div>
        )}
      </div>

      {showFilters && (
        <section
          aria-label="Advanced transaction filters"
          className="overflow-hidden rounded-2xl border border-border bg-surface shadow-sm"
        >
          {/* Panel Header */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-surface-2/40 px-4 py-2.5">
            <div className="flex items-center gap-2">
              <Filter className="size-4 text-primary" aria-hidden />
              <span className="text-sm font-semibold text-fg">Advanced filters</span>
              <Badge tone="neutral" className="text-[11px]">
                {groups.length}
                {txQ.hasNextPage ? "+" : ""} matching
              </Badge>
            </div>
            <div className="flex items-center gap-1.5">
              {(hasLocalFilters || sortBy !== "date_desc") && (
                <button
                  data-compact-control="true"
                  type="button"
                  onClick={() => {
                    setFilters(EMPTY_FILTERS);
                    setSortBy("date_desc");
                  }}
                  className="!min-h-0 inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium text-muted hover:bg-surface-2 hover:text-fg transition cursor-pointer"
                >
                  <RotateCcw className="size-3" aria-hidden />
                  Clear filters
                </button>
              )}
              <button
                data-compact-control="true"
                type="button"
                aria-label="Close filters"
                onClick={() => setShowFilters(false)}
                className="!min-h-0 !min-w-0 flex size-7 items-center justify-center rounded-lg text-muted hover:bg-surface-2 hover:text-fg transition cursor-pointer"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>
          </div>

          <div className="flex flex-col gap-3.5 p-4">
            {/* Row 1: 1-Tap Audit Presets + Sort Order */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-xs font-medium text-muted">Quick presets:</span>
                {[
                  {
                    label: "Uncategorized",
                    active: filters.category === "__none__",
                    onClick: () =>
                      setFilters((f) => ({
                        ...f,
                        category: f.category === "__none__" ? "" : "__none__",
                      })),
                  },
                  {
                    label: "Unbudgeted",
                    active: filters.budget === "__none__",
                    onClick: () =>
                      setFilters((f) => ({
                        ...f,
                        budget: f.budget === "__none__" ? "" : "__none__",
                      })),
                  },
                  {
                    label: "Tagged",
                    active: filters.tag === "__any__",
                    onClick: () =>
                      setFilters((f) => ({
                        ...f,
                        tag: f.tag === "__any__" ? "" : "__any__",
                      })),
                  },
                  {
                    label: "Large (≥ 50)",
                    active: filters.amountMore === "50" && !filters.amountLess,
                    onClick: () =>
                      setFilters((f) => ({
                        ...f,
                        amountMore: f.amountMore === "50" && !f.amountLess ? "" : "50",
                        amountLess: f.amountMore === "50" && !f.amountLess ? f.amountLess : "",
                      })),
                  },
                ].map((preset) => (
                  <button
                    data-compact-control="true"
                    key={preset.label}
                    type="button"
                    aria-pressed={preset.active}
                    onClick={preset.onClick}
                    className={cn(
                      "!min-h-0 !min-w-0 rounded-full border px-2.5 py-1 text-xs font-medium transition cursor-pointer",
                      preset.active
                        ? "border-primary bg-primary-soft font-semibold text-primary"
                        : "border-border bg-surface-2/50 text-fg/85 hover:bg-surface-2",
                    )}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <label htmlFor={`${filterId}-sort`} className="text-xs font-medium text-muted">
                  Sort
                </label>
                <Select
                  id={`${filterId}-sort`}
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as TransactionSortOption)}
                  className="h-9 w-40 text-base md:text-xs"
                >
                  <option value="date_desc">Newest first</option>
                  <option value="date_asc">Oldest first</option>
                  <option value="amount_desc">Highest amount</option>
                  <option value="amount_asc">Lowest amount</option>
                </Select>
              </div>
            </div>

            {/* Row 2: Classification (Category + Sub-category | Budget | Tag) */}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 items-end">
              <div className="sm:col-span-2">
                <CategoryCascadeSelect
                  categories={categoriesQ.data}
                  value={filters.category}
                  onChange={(category) => setFilters((f) => ({ ...f, category }))}
                  allowCreate={false}
                />
              </div>

              <Field label="Budget">
                {(id) => (
                  <Select
                    id={id}
                    value={filters.budget}
                    onChange={(e) => setFilters((f) => ({ ...f, budget: e.target.value }))}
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
                {(id) => (
                  <Select
                    id={id}
                    value={filters.tag}
                    onChange={(e) => setFilters((f) => ({ ...f, tag: e.target.value }))}
                  >
                    <option value="">Any tag</option>
                    <option value="__any__">Any tagged</option>
                    <option value="__none__">No tags</option>
                    {tagsQ.data?.map((t) => (
                      <option key={t.id} value={t.attributes.tag}>
                        {t.attributes.tag}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            </div>

            {/* Row 3: Account | Payee / Merchant | Date Range | Amount Range */}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 items-start">
              <AccountPicker
                label="Account"
                accounts={assetAccounts}
                value={filters.accountId || null}
                onChange={(accountId) => setFilters((f) => ({ ...f, accountId }))}
                allowEmpty
                emptyLabel="Any account"
                placeholder="Any account"
              />

              <Field label="Payee / Merchant">
                {(id) => (
                  <>
                    <Input
                      id={id}
                      list={`${filterId}-payees`}
                      placeholder="Any merchant or payer…"
                      value={filters.payee ?? ""}
                      onChange={(e) => setFilters((f) => ({ ...f, payee: e.target.value }))}
                    />
                    <datalist id={`${filterId}-payees`}>
                      {knownPayees.map((p) => (
                        <option key={p} value={p} />
                      ))}
                    </datalist>
                  </>
                )}
              </Field>

              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium">Date range</span>
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  <Input
                    type="date"
                    aria-label="Date from"
                    value={filters.dateAfter}
                    onChange={(e) => setFilters((f) => ({ ...f, dateAfter: e.target.value }))}
                    className="min-w-0"
                  />
                  <Input
                    type="date"
                    aria-label="Date to"
                    value={filters.dateBefore}
                    onChange={(e) => setFilters((f) => ({ ...f, dateBefore: e.target.value }))}
                    className="min-w-0"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium">Amount range</span>
                <div className="grid grid-cols-2 gap-1.5">
                  <Input
                    inputMode="decimal"
                    placeholder="Min"
                    aria-label="Min amount"
                    value={filters.amountMore}
                    onChange={(e) => setFilters((f) => ({ ...f, amountMore: e.target.value }))}
                    className="min-w-0"
                  />
                  <Input
                    inputMode="decimal"
                    placeholder="Max"
                    aria-label="Max amount"
                    value={filters.amountLess}
                    onChange={(e) => setFilters((f) => ({ ...f, amountLess: e.target.value }))}
                    className="min-w-0"
                  />
                </div>
              </div>
            </div>
          </div>
        </section>
      )}

      <ErrorBox error={txQ.error} />

      {/* Active Account Quick Link Banner */}
      {activeAccountObj && (
        <div className="flex flex-col items-start gap-1.5 rounded-xl border border-primary/30 bg-primary-soft/15 px-3.5 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span className="font-medium text-muted">Viewing account:</span>
            <Link
              href={accountHref(activeAccountObj.id)}
              className="truncate font-bold text-primary hover:underline"
            >
              {activeAccountObj.attributes.name}
            </Link>
            <span className="text-muted">
              ({activeAccountObj.attributes.currency_code} · Balance{" "}
              <Money
                amount={activeAccountObj.attributes.current_balance}
                code={activeAccountObj.attributes.currency_code}
                decimals={activeAccountObj.attributes.currency_decimal_places}
              />
              )
            </span>
          </div>
          <Link
            href={accountHref(activeAccountObj.id)}
            className="shrink-0 whitespace-nowrap text-xs font-semibold text-primary hover:underline"
          >
            Open account details →
          </Link>
        </div>
      )}

      <Card className="p-0 overflow-hidden">
        {txQ.isLoading ? (
          <div className="flex flex-col gap-3 p-4">
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        ) : groups.length === 0 ? (
          <div className="p-6">
            <EmptyState title="No matching transactions">
              {hasActiveFilters ? "Try adjusting or resetting your filters." : "Create your first transaction to get started."}
            </EmptyState>
          </div>
        ) : (
          <>
            {sortBy === "amount_desc" || sortBy === "amount_asc" ? (
              <div className="flex flex-col">
                <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-surface-2/70 px-4 py-2 text-xs">
                  <span className="font-semibold text-fg/90">
                    {sortBy === "amount_desc" ? "Sorted by highest amount" : "Sorted by lowest amount"}
                  </span>
                  <span className="text-muted">
                    {sortedGroups.length} {sortedGroups.length === 1 ? "record" : "records"}
                  </span>
                </div>
                <ul className="divide-y divide-border px-3 sm:px-4">
                  {sortedGroups.map((g) => (
                    <TransactionRow
                      key={g.id}
                      group={g}
                      perspectiveAccountId={perspectiveAccountId}
                      onEdit={(item) => setEditingGroup(item)}
                      onQuickAssign={(item) => setQuickAssignGroup(item)}
                      onDelete={(id) => scheduleDelete(id)}
                      selectable={selectMode}
                      selected={selectedIds.has(g.id)}
                      onToggleSelect={toggleSelect}
                    />
                  ))}
                </ul>
              </div>
            ) : (
              <div className="flex flex-col divide-y divide-border">
                {(sortBy === "date_asc"
                  ? [...overview.dailySections].reverse()
                  : overview.dailySections
                ).map((sec, secIdx) => {
                  const isTransferOnlyDay =
                    !perspectiveAccountId && sec.cashflowCount === 0 && sec.transferCount > 0;
                  const sectionItems = sortBy === "date_asc" ? [...sec.items].reverse() : sec.items;

                  return (
                    <div key={sec.key} className={cn("flex flex-col", secIdx >= 5 && "cv-auto-card")}>
                      {/* Daily Section Header */}
                      <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-surface-2/70 px-4 py-2 text-xs">
                        <span className="font-semibold text-fg/90">{sec.label}</span>
                        {isTransferOnlyDay ? (
                          <span className="tabular font-mono text-muted">
                            {sec.transferCount} {sec.transferCount === 1 ? "transfer" : "transfers"} ·{" "}
                            <Money
                              amount={sec.transferSum.toString()}
                              code={summaryCurrencyCode}
                              decimals={summaryDecimals}
                            />{" "}
                            moved
                          </span>
                        ) : (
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
                              code={summaryCurrencyCode}
                              decimals={summaryDecimals}
                              signed={!sec.netSum.isZero()}
                            />
                          </span>
                        )}
                      </div>

                      <ul className="divide-y divide-border px-3 sm:px-4">
                        {sectionItems.map((g) => (
                          <TransactionRow
                            key={g.id}
                            group={g}
                            perspectiveAccountId={perspectiveAccountId}
                            compactDate
                            onEdit={(item) => setEditingGroup(item)}
                            onQuickAssign={(item) => setQuickAssignGroup(item)}
                            onDelete={(id) => scheduleDelete(id)}
                            selectable={selectMode}
                            selected={selectedIds.has(g.id)}
                            onToggleSelect={toggleSelect}
                          />
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </div>
            )}
            {txQ.hasNextPage && (
              <div ref={sentinelRef} className="flex justify-center border-t border-border/60 p-4">
                <Button
                  variant="secondary"
                  size="sm"
                  loading={txQ.isFetchingNextPage}
                  onClick={() => txQ.fetchNextPage()}
                >
                  Load more
                </Button>
              </div>
            )}
          </>
        )}
      </Card>

      {/* Direct Period Navigator Bar (clears + FAB & lifts when AI dock opens) */}
      <DirectPeriodControl
        variant="bar"
        placement="top"
        startDate={effectiveStart}
        endDate={effectiveEnd}
        onSelectRange={(start, end) => {
          setFilters((f) => ({ ...f, dateAfter: "", dateBefore: "" }));
          universalFilter.setDateRange(start, end);
        }}
        onSelectPreset={(preset) => {
          setFilters((f) => ({ ...f, dateAfter: "", dateBefore: "" }));
          universalFilter.setPreset(preset);
        }}
        onStep={(dir) => {
          setFilters((f) => ({ ...f, dateAfter: "", dateBefore: "" }));
          universalFilter.stepPeriod(dir);
        }}
        className={cn(
          "sticky bottom-[calc(4.75rem+env(safe-area-inset-bottom))] z-20 mr-16 sm:mr-18 md:mr-20 rounded-2xl border border-border bg-surface/95 px-3 py-2 shadow-lg backdrop-blur transition-all duration-200",
          chatbarDockOpen ? "md:bottom-22" : "md:bottom-8",
        )}
      />

      {editingGroup && (
        <EditTransactionModal
          key={editingGroup.id}
          group={editingGroup}
          accounts={assetAccounts}
          categories={categoriesQ.data}
          budgets={budgetsQ.data}
          onClose={() => setEditingGroup(null)}
        />
      )}

      <CsvImportModal
        open={importCsvOpen}
        onClose={() => setImportCsvOpen(false)}
        accounts={assetAccounts}
        recentGroups={sortedGroups}
        defaultAccountId={perspectiveAccountId || assetAccounts[0]?.id}
      />

      <QuickAssignModal
        key={quickAssignGroup?.id ?? "quick-assign"}
        group={quickAssignGroup}
        onClose={() => setQuickAssignGroup(null)}
        categories={categoriesQ.data ?? []}
        budgets={budgetsQ.data ?? []}
        categoryBudgetMap={loadLocalCategoryBudgetMap()}
      />

      <PromptSheet
        open={saveViewOpen}
        onClose={() => setSaveViewOpen(false)}
        onSubmit={(name) => {
          const next = upsertView(savedViews, { name, filters });
          setSavedViews(next);
          saveSavedViews(next);
          setSaveViewOpen(false);
          toast(`Saved view “${name}”`, "success");
        }}
        title="Save filter view"
        description="Save your current search and filter criteria as a 1-tap preset."
        label="View name"
        placeholder="e.g. Dining this quarter, Large withdrawals"
        submitLabel="Save view"
      />
    </div>
  );
}
