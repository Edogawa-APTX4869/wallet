"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import {
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  CircleSlash,
  Copy,
  Pencil,
  Plus,
  PlusCircle,
  Settings2,
  Sparkles,
  Trash2,
} from "lucide-react";
import { api } from "@/lib/firefly/api";
import { budgetHref } from "@/lib/native-wallet";
import { companionFetch } from "@/lib/offline-sync";
import type { DashboardPreferences } from "@/lib/dashboard-cards";
import { categoriesForBudget, resolveEffectiveCategoryBudgetMap } from "@/lib/category-budget-links";
import {
  computeLinkedBillsPeriodBreakdown,
  resolveEffectiveBillBudgetMap,
} from "@/lib/bill-budget-links";
import { isLiabilityAccount } from "@/lib/liability-actions";
import { BUDGET_LEGEND_ITEMS, budgetProgressTone } from "@/lib/progress-colors";
import {
  analyzeUnbudgetedSpending,
  buildTargetedBudgetAssignmentPatch,
  computeBudgetPace,
  computeBudgetRebalancePlan,
  computeMissingLimitSeeds,
  isBudgetRowOverspent,
  sortAndFilterBudgetRows,
  type BudgetListFilter,
  type BudgetListSort,
} from "@/lib/budget-analytics";
import type { Budget, Resource } from "@/lib/firefly/types";
import {
  convertCurrencyAmount,
  formatBudgetAmountInput,
  paddedBudgetLimitRange,
  resolveBudgetPeriodRow,
  type BudgetPeriodRow,
} from "@/lib/budget-periods";
import { useAccounts, useCurrencies, usePrimaryCurrency, useRatesToPrimary } from "@/lib/hooks";
import { cn, isoDate, monthRange, parseAmount, sumDecimal } from "@/lib/utils";
import { ResourceIconBadge } from "@/components/resource-icon";
import { BudgetConfigModal } from "@/components/budget-config-modal";
import { BudgetAdjustModal } from "@/components/budget-adjust-modal";
import { BudgetTransferModal } from "@/components/budget-transfer-modal";
import { BudgetRebalanceModal } from "@/components/budget-rebalance-modal";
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
  Progress,
  Select,
  Skeleton,
} from "@/components/ui";
import { useToast } from "@/components/providers";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";

export function BudgetsClient() {
  const qc = useQueryClient();
  const toast = useToast();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [monthOffset, setMonthOffset] = useState(0);
  const range = useMemo(() => monthRange(monthOffset), [monthOffset]);
  const prevRange = useMemo(() => monthRange(monthOffset - 1), [monthOffset]);
  const threeMonthStart = useMemo(() => monthRange(monthOffset - 3).start, [monthOffset]);
  const paddedRange = useMemo(
    () => paddedBudgetLimitRange(range.start, range.end),
    [range.start, range.end],
  );
  const primaryQ = usePrimaryCurrency();
  const currenciesQ = useCurrencies();
  const accountsQ = useAccounts("all");

  const budgetsQ = useQuery({
    queryKey: ["budgets", range.start, range.end],
    queryFn: () => api.budgets(range.start, range.end),
  });
  const limitsQ = useQuery({
    queryKey: ["budget-limits", paddedRange.start, paddedRange.end],
    queryFn: () => api.budgetLimits(paddedRange.start, paddedRange.end),
  });
  const budgetTxQ = useQuery({
    queryKey: ["transactions", "budget-range", paddedRange.start, paddedRange.end],
    queryFn: () => api.transactionsInRange(paddedRange.start, paddedRange.end, "withdrawal"),
    staleTime: 60_000,
  });
  const availableBudgetsQ = useQuery({
    queryKey: ["available-budgets", range.start, range.end],
    queryFn: () => api.availableBudgets(range.start, range.end),
  });
  const dashboardPrefsQ = useQuery({
    queryKey: ["dashboard-prefs"],
    queryFn: async () => {
      try {
        const json = await companionFetch<{ data?: DashboardPreferences }>("/api/companion/dashboard");
        return json.data ?? null;
      } catch {
        return null as DashboardPreferences | null;
      }
    },
    staleTime: 60_000,
  });
  const billsQ = useQuery({
    queryKey: ["bills", range.start, range.end],
    queryFn: () => api.bills(range.start, range.end),
    staleTime: 60_000,
  });
  const categoryBudgetMap = resolveEffectiveCategoryBudgetMap(
    dashboardPrefsQ.data?.categoryBudgetMap,
  );
  const billBudgetMap = resolveEffectiveBillBudgetMap(
    dashboardPrefsQ.data?.billBudgetMap,
  );
  const liabilityAccountIds = useMemo(
    () => new Set((accountsQ.data ?? []).filter(isLiabilityAccount).map((a) => String(a.id))),
    [accountsQ.data],
  );

  const [budgetFilter, setBudgetFilter] = useState<BudgetListFilter>("active");
  const [budgetSort, setBudgetSort] = useState<BudgetListSort>("urgency");
  const [newName, setNewName] = useState("");
  const [editingLimitId, setEditingLimitId] = useState<string | null>(null);
  const [editingSliceId, setEditingSliceId] = useState<string | null>(null);
  const [limitAmount, setLimitAmount] = useState("");
  const [editLimitError, setEditLimitError] = useState<string | null>(null);
  const [configOpen, setConfigOpen] = useState(false);
  const [configBudget, setConfigBudget] = useState<Resource<Budget> | null>(null);
  const [configInitialName, setConfigInitialName] = useState("");
  const [adjustRow, setAdjustRow] = useState<BudgetPeriodRow | null>(null);
  const [transferState, setTransferState] = useState<{
    open: boolean;
    sourceId: string | null;
    destId: string | null;
  }>({ open: false, sourceId: null, destId: null });
  const [rebalanceOpen, setRebalanceOpen] = useState(false);
  const [editingAvail, setEditingAvail] = useState(false);
  const [availAmount, setAvailAmount] = useState("");

  useEscapeDismiss(editingAvail, () => setEditingAvail(false), "available-budget-edit");

  const createMut = useMutation({
    mutationFn: async () => {
      const name = newName.trim();
      if (!name) throw new Error("Enter a budget name.");
      return api.createBudget(name);
    },
    onSuccess: () => {
      toast("Budget created");
      setNewName("");
      qc.invalidateQueries({ queryKey: ["budgets"] });
      qc.invalidateQueries({ queryKey: ["budgets-list"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const limitMut = useMutation({
    mutationFn: async ({
      budgetId,
      limitId,
      limitStart,
      limitEnd,
      amount,
      currencyCode,
      decimals,
    }: {
      budgetId: string;
      limitId: string | null;
      limitStart?: string;
      limitEnd?: string;
      amount: string;
      currencyCode?: string;
      decimals?: number;
    }) => {
      const parsed = parseAmount(amount);
      if (!parsed || new Decimal(parsed).lte(0)) throw new Error("Enter a valid limit amount greater than 0.");
      const formattedAmount = formatBudgetAmountInput(parsed, decimals) || parsed;
      return api.upsertBudgetLimit({
        budgetId,
        limitId,
        amount: formattedAmount,
        start: (limitStart || range.start).slice(0, 10),
        end: (limitEnd || range.end).slice(0, 10),
        currency_code: currencyCode || primaryQ.data?.code,
      });
    },
    onSuccess: async () => {
      toast("Budget limit updated");
      setEditingLimitId(null);
      setEditingSliceId(null);
      setLimitAmount("");
      setEditLimitError(null);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["budget-limits"] }),
        qc.invalidateQueries({ queryKey: ["budgets"] }),
        qc.invalidateQueries({ queryKey: ["budgets-list"] }),
        qc.invalidateQueries({ queryKey: ["available-budgets"] }),
      ]);
    },
    onError: (e) => {
      const msg = (e as Error).message || "Failed to update budget limit.";
      setEditLimitError(msg);
      toast(msg, "error");
    },
  });

  const defaultCode = primaryQ.data?.code || "USD";
  const defaultDecimals = primaryQ.data?.decimal_places;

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

  const availEntry = useMemo(() => {
    const list = availableBudgetsQ.data ?? [];
    return list.find((a) => a.attributes.currency_code === defaultCode) ?? list[0] ?? null;
  }, [availableBudgetsQ.data, defaultCode]);

  const availMut = useMutation({
    mutationFn: async (amount: string) => {
      const parsed = parseAmount(amount);
      if (!parsed || new Decimal(parsed).lt(0)) throw new Error("Enter a valid available budget amount.");
      if (new Decimal(parsed).eq(0) && availEntry) {
        await api.deleteAvailableBudget(availEntry.id);
        return;
      }
      if (availEntry) {
        return api.updateAvailableBudget(availEntry.id, {
          amount: parsed,
          start: range.start,
          end: range.end,
          currency_code: availEntry.attributes.currency_code || defaultCode,
        });
      }
      return api.setAvailableBudget({
        amount: parsed,
        start: range.start,
        end: range.end,
        currency_code: defaultCode,
      });
    },
    onSuccess: () => {
      toast("Available budget updated");
      setEditingAvail(false);
      setAvailAmount("");
      qc.invalidateQueries({ queryKey: ["available-budgets"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const budgetCurrencyCodes = useMemo(() => {
    const set = new Set<string>();
    if (defaultCode) set.add(defaultCode);
    for (const b of budgetsQ.data ?? []) {
      if (b.attributes.auto_budget_currency_code) set.add(b.attributes.auto_budget_currency_code);
      for (const se of b.attributes.spent ?? []) {
        if (se.currency_code) set.add(se.currency_code);
      }
    }
    for (const l of limitsQ.data ?? []) {
      if (l.attributes.currency_code) set.add(l.attributes.currency_code);
      if (Array.isArray(l.attributes.spent)) {
        for (const se of l.attributes.spent) {
          if (se.currency_code) set.add(se.currency_code);
        }
      }
    }
    for (const g of budgetTxQ.data ?? []) {
      for (const s of g.attributes.transactions) {
        if (s.currency_code) set.add(s.currency_code);
        if (s.foreign_currency_code) set.add(s.foreign_currency_code);
      }
    }
    return [...set];
  }, [defaultCode, budgetsQ.data, limitsQ.data, budgetTxQ.data]);

  const ratesToPrimaryQ = useRatesToPrimary(budgetCurrencyCodes, range.end);

  const rows: BudgetPeriodRow[] = useMemo(() => {
    const budgets = budgetsQ.data ?? [];
    const limits = limitsQ.data ?? [];
    const transactions = budgetTxQ.data;
    const today = isoDate();
    return budgets.map((b) =>
      resolveBudgetPeriodRow({
        budget: b,
        limits,
        rangeStart: range.start,
        rangeEnd: range.end,
        today,
        defaultCode,
        defaultDecimals,
        currencyDecimalsByCode,
        transactions,
        ratesToPrimary: ratesToPrimaryQ.data,
        primaryCode: defaultCode,
      }),
    );
  }, [
    budgetsQ.data,
    limitsQ.data,
    budgetTxQ.data,
    range.start,
    range.end,
    defaultCode,
    defaultDecimals,
    currencyDecimalsByCode,
    ratesToPrimaryQ.data,
  ]);

  const summary = useMemo(() => {
    const summaryCode = availEntry?.attributes.currency_code || defaultCode;
    const totalBudgeted = sumDecimal(
      rows.map((r) =>
        convertCurrencyAmount(
          r.monthLimit ?? r.limit,
          r.code,
          summaryCode,
          ratesToPrimaryQ.data,
          defaultCode,
        ),
      ),
    );
    const totalSpent = sumDecimal(
      rows.map((r) =>
        convertCurrencyAmount(
          r.monthSpent ?? r.spent,
          r.code,
          summaryCode,
          ratesToPrimaryQ.data,
          defaultCode,
        ),
      ),
    );
    const totalRemaining = totalBudgeted.minus(totalSpent);
    const availablePool = availEntry ? new Decimal(availEntry.attributes.amount || 0) : null;
    const unallocated = availablePool ? availablePool.minus(totalBudgeted) : null;
    const overspentRow = rows.find((r) => isBudgetRowOverspent(r)) ?? null;
    return {
      code: summaryCode,
      decimals:
        availEntry?.attributes.currency_decimal_places ??
        currencyDecimalsByCode[summaryCode.toUpperCase()] ??
        defaultDecimals,
      totalBudgeted,
      totalSpent,
      totalRemaining,
      availablePool,
      unallocated,
      overspentRow,
    };
  }, [rows, availEntry, defaultCode, defaultDecimals, currencyDecimalsByCode, ratesToPrimaryQ.data]);

  const unbudgetedAnalysis = useMemo(
    () =>
      analyzeUnbudgetedSpending({
        groups: budgetTxQ.data ?? [],
        rangeStart: range.start,
        rangeEnd: range.end,
        targetCurrency: summary.code,
        categoryBudgetMap,
        activeBudgets: budgetsQ.data ?? [],
        liabilityAccountIds,
        ratesToPrimary: ratesToPrimaryQ.data,
        primaryCode: defaultCode,
      }),
    [
      budgetTxQ.data,
      range.start,
      range.end,
      summary.code,
      categoryBudgetMap,
      budgetsQ.data,
      liabilityAccountIds,
      ratesToPrimaryQ.data,
      defaultCode,
    ],
  );

  const autoAssignMut = useMutation({
    mutationFn: async () => {
      let updated = 0;
      for (const item of unbudgetedAnalysis.autoAssignableGroups) {
        await api.updateTransaction(
          item.group.id,
          buildTargetedBudgetAssignmentPatch(item.group, item.assignments),
          item.group.attributes.group_title ?? undefined,
        );
        updated += item.assignments.length;
      }
      return updated;
    },
    onSuccess: async (updated) => {
      toast(`Assigned budget to ${updated} unbudgeted expense${updated === 1 ? "" : "s"}`);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["transactions"] }),
        qc.invalidateQueries({ queryKey: ["budgets"] }),
        qc.invalidateQueries({ queryKey: ["budget-limits"] }),
        qc.invalidateQueries({ queryKey: ["available-budgets"] }),
      ]);
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const missingManualLimitRows = useMemo(
    () =>
      rows.filter(
        (r) =>
          r.active !== false &&
          (!r.autoBudgetType || r.autoBudgetType === "none") &&
          (r.monthLimit ?? r.limit).lte(0),
      ),
    [rows],
  );

  const seedLimitsMut = useMutation({
    mutationFn: async (mode: "prev_month" | "avg_3m") => {
      const prevLimits =
        mode === "prev_month"
          ? await api.budgetLimits(paddedBudgetLimitRange(prevRange.start, prevRange.end).start, paddedBudgetLimitRange(prevRange.start, prevRange.end).end)
          : [];
      const historyTx =
        mode === "avg_3m"
          ? await api.transactionsInRange(threeMonthStart, prevRange.end, "withdrawal")
          : [];

      const seeds = computeMissingLimitSeeds({
        currentRows: rows,
        prevLimits,
        historyTx,
        prevRange: { start: prevRange.start, end: prevRange.end },
        threeMonthStart,
        threeMonthEnd: prevRange.end,
        mode,
        ratesToPrimary: ratesToPrimaryQ.data,
        primaryCode: defaultCode,
      });

      if (seeds.length === 0) {
        throw new Error(
          mode === "prev_month"
            ? `No limits found in ${prevRange.label} for missing budgets.`
            : "No trailing 3-month spending found for budgets without limits.",
        );
      }

      for (const seed of seeds) {
        const formattedAmount = formatBudgetAmountInput(seed.amount, seed.decimals) || seed.amount.toString();
        await api.upsertBudgetLimit({
          budgetId: seed.budgetId,
          limitId: seed.limitId,
          amount: formattedAmount,
          start: range.start,
          end: range.end,
          currency_code: seed.currencyCode,
        });
      }
      return seeds.length;
    },
    onSuccess: async (count) => {
      toast(`Applied limits to ${count} budget${count === 1 ? "" : "s"} for ${range.label}`);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["budget-limits"] }),
        qc.invalidateQueries({ queryKey: ["budgets"] }),
        qc.invalidateQueries({ queryKey: ["budgets-list"] }),
        qc.invalidateQueries({ queryKey: ["available-budgets"] }),
      ]);
    },
    onError: (e) => toast((e as Error).message, "info"),
  });

  const seedStarterMut = useMutation({
    mutationFn: async () => {
      const starterNames = ["Groceries", "Dining Out", "Transport", "Utilities & Bills", "Shopping"];
      let created = 0;
      for (const starterName of starterNames) {
        try {
          await api.createBudget({ name: starterName, active: true });
          created++;
        } catch {
          // Skip if already exists
        }
      }
      if (created === 0) throw new Error("Starter budgets already exist.");
      return created;
    },
    onSuccess: async (count) => {
      toast(`Created ${count} starter budget${count === 1 ? "" : "s"}`);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["budgets"] }),
        qc.invalidateQueries({ queryKey: ["budgets-list"] }),
        qc.invalidateQueries({ queryKey: ["budget-limits"] }),
      ]);
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const todayIso = isoDate();
  const effectiveFilter: BudgetListFilter =
    budgetFilter === "active" && rows.length > 0 && !rows.some((r) => r.active !== false)
      ? "all"
      : budgetFilter;

  const filterCounts = useMemo(
    () => ({
      active: rows.filter((r) => r.active !== false).length,
      overspent: rows.filter((r) => isBudgetRowOverspent(r)).length,
      no_limit: rows.filter((r) => r.active !== false && (r.monthLimit ?? r.limit).lte(0)).length,
      all: rows.length,
    }),
    [rows],
  );

  const visibleRows = useMemo(
    () =>
      sortAndFilterBudgetRows(rows, {
        filter: effectiveFilter,
        sortBy: budgetSort,
        todayIso,
      }),
    [rows, effectiveFilter, budgetSort, todayIso],
  );

  const openInlineLimitEditor = (row: BudgetPeriodRow, targetSliceId?: string | null) => {
    const slices = row.periodLimits ?? [];
    const selectedSlice =
      (targetSliceId ? slices.find((s) => s.id === targetSliceId) : null) ??
      slices.find(
        (s) =>
          s.id === row.limitId ||
          (row.limitId === null && s.start === row.limitStart && s.end === row.limitEnd),
      ) ??
      slices[0] ??
      null;
    const seedRaw =
      selectedSlice && selectedSlice.amount.gt(0)
        ? selectedSlice.amount
        : selectedSlice && selectedSlice.amount.eq(0) && row.autoBudgetAmount
          ? row.autoBudgetAmount
          : row.limit.gt(0)
            ? row.limit
            : row.autoBudgetAmount ?? 0;
    const seed = new Decimal(seedRaw || 0);
    const dec = selectedSlice?.decimals ?? row.decimals;
    setEditingLimitId(row.id);
    setEditingSliceId(selectedSlice?.id ?? null);
    setLimitAmount(seed.gt(0) ? formatBudgetAmountInput(seed, dec) : "");
    setEditLimitError(null);
  };

  const closeLimitEditor = () => {
    setEditingLimitId(null);
    setEditingSliceId(null);
    setEditLimitError(null);
  };

  const editRow = editingLimitId ? rows.find((r) => r.id === editingLimitId) ?? null : null;
  const editSlices = editRow?.periodLimits ?? [];
  const editSlice = editRow
    ? editSlices.find((s) => s.id === editingSliceId) ??
      editSlices.find(
        (s) =>
          s.id === editRow.limitId ||
          (editRow.limitId === null && s.start === editRow.limitStart && s.end === editRow.limitEnd),
      ) ??
      editSlices[0] ??
      null
    : null;
  const editTargetLimitId = editSlice ? editSlice.limitId : editRow?.limitId ?? null;
  const editTargetStart = editSlice ? editSlice.start : editRow?.limitStart ?? range.start;
  const editTargetEnd = editSlice ? editSlice.end : editRow?.limitEnd ?? range.end;
  const editTargetCode = editSlice?.currencyCode || editRow?.code || defaultCode;
  const editTargetDecimals = editSlice?.decimals ?? editRow?.decimals;
  const editTargetSpent = editSlice ? editSlice.spent : editRow?.spent ?? new Decimal(0);
  const editTargetLimit = editSlice ? editSlice.amount : editRow?.limit ?? new Decimal(0);

  const createFromQuery = searchParams.get("create") === "1" || searchParams.get("create") === "true";
  const isConfigOpen = configOpen || createFromQuery;

  const handleCloseConfig = () => {
    setConfigOpen(false);
    if (createFromQuery) {
      router.replace("/budgets", { scroll: false });
    }
  };

  const openCreateModal = (seedName = "") => {
    setConfigBudget(null);
    setConfigInitialName(seedName);
    setConfigOpen(true);
  };

  const openEditModal = (b: Resource<Budget>) => {
    setConfigBudget(b);
    setConfigInitialName("");
    setConfigOpen(true);
  };

  const rebalancePlan = useMemo(() => computeBudgetRebalancePlan(rows), [rows]);

  return (
    <div className="flex flex-col gap-3 sm:gap-5">
      <PageHeader
        title="Budgets"
        subtitle={`${range.start} → ${range.end}`}
        actions={
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
            <div className="flex w-full items-center gap-1 sm:order-last sm:w-auto">
              <Button
                variant="secondary"
                size="icon"
                data-compact-control="true"
                className="size-9 shrink-0"
                onClick={() => setMonthOffset((m) => m - 1)}
                aria-label="Previous month"
              >
                <ChevronLeft className="size-4" />
              </Button>
              <Button
                variant="secondary"
                size="sm"
                data-compact-control="true"
                className="h-9 flex-1 sm:min-w-[84px] sm:flex-none"
                onClick={() => setMonthOffset(0)}
              >
                {range.label}
              </Button>
              <Button
                variant="secondary"
                size="icon"
                data-compact-control="true"
                className="size-9 shrink-0"
                onClick={() => setMonthOffset((m) => m + 1)}
                aria-label="Next month"
              >
                <ChevronRight className="size-4" />
              </Button>
            </div>
            <div
              className={cn(
                "grid w-full gap-1.5 sm:flex sm:w-auto sm:items-center",
                rebalancePlan.transfers.length > 0 ? "grid-cols-3" : "grid-cols-2",
              )}
            >
              {rebalancePlan.transfers.length > 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  data-compact-control="true"
                  className="h-9 min-w-0 justify-center px-2 sm:px-3"
                  onClick={() => setRebalanceOpen(true)}
                  title="Automatically rebalance overspent budgets from under-spent ones"
                >
                  <Sparkles className="size-3.5 shrink-0 text-primary sm:size-4" aria-hidden />
                  <span className="truncate sm:hidden">Rebalance</span>
                  <span className="hidden sm:inline">Smart Rebalance</span>
                </Button>
              )}
              <Button
                size="sm"
                variant="secondary"
                data-compact-control="true"
                className="h-9 min-w-0 justify-center px-2 sm:px-3"
                disabled={rows.length < 2}
                onClick={() => setTransferState({ open: true, sourceId: null, destId: null })}
                title="Move budget limit between two budgets"
              >
                <ArrowLeftRight className="size-3.5 shrink-0 sm:size-4" aria-hidden />
                <span className="truncate">Transfer</span>
              </Button>
              <Button
                size="sm"
                data-compact-control="true"
                className="h-9 min-w-0 justify-center px-2 sm:px-3"
                onClick={() => openCreateModal(newName.trim())}
              >
                <Plus className="size-3.5 shrink-0 sm:size-4" aria-hidden />
                <span className="truncate sm:hidden">New</span>
                <span className="hidden sm:inline">New budget</span>
              </Button>
            </div>
          </div>
        }
      />

      {!budgetsQ.isLoading && !budgetsQ.error && rows.length === 0 && (
        <div className="rounded-xl border border-border bg-surface p-3 sm:p-3.5 shadow-2xs">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createMut.mutate();
            }}
            className="flex flex-wrap items-end gap-3"
          >
            <Field label="Quick add budget" className="min-w-0 flex-1 basis-52">
              {(id) => (
                <Input
                  id={id}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. Groceries, Dining Out, Subscriptions"
                  required
                />
              )}
            </Field>
            <Button type="submit" loading={createMut.isPending} className="w-full sm:w-auto">
              <Plus className="size-4" aria-hidden /> Add budget
            </Button>
          </form>
        </div>
      )}

      <ErrorBox error={budgetsQ.error || limitsQ.error} />

      {/* Period Summary & Available Budget Pool Bar */}
      {!budgetsQ.isLoading && (
        <div className="grid grid-cols-2 gap-x-3 gap-y-3 rounded-xl border border-border bg-surface p-3 shadow-2xs sm:gap-4 sm:p-3.5 lg:grid-cols-4">
          <div className={cn("flex min-w-0 flex-col gap-1", editingAvail && "col-span-2 lg:col-span-1")}>
            <div className="flex items-center justify-between gap-1.5">
              <span className="truncate text-[11px] font-medium text-muted sm:text-xs">
                Available pool
                <span className="hidden sm:inline"> ({range.label})</span>
              </span>
              <button
                type="button"
                data-compact-control="true"
                onClick={() => {
                  setEditingAvail((v) => !v);
                  setAvailAmount(summary.availablePool ? summary.availablePool.toString() : "");
                }}
                className="shrink-0 text-[11px] font-semibold text-primary hover:underline sm:text-xs"
              >
                {editingAvail ? "Cancel" : summary.availablePool ? "Edit" : "Set"}
                <span className="hidden sm:inline"> pool</span>
              </button>
            </div>
            {editingAvail ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  availMut.mutate(availAmount);
                }}
                className="mt-0.5 flex items-center gap-1.5"
              >
                <Input
                  inputMode="decimal"
                  value={availAmount}
                  onChange={(e) => setAvailAmount(e.target.value)}
                  placeholder={`Pool in ${summary.code}`}
                  className="h-9 min-w-0 flex-1 text-base sm:h-8 md:text-xs"
                  autoFocus
                />
                <Button type="submit" size="sm" data-compact-control="true" loading={availMut.isPending} className="h-9 shrink-0 px-2.5 text-xs sm:h-8">
                  Save
                </Button>
                {availEntry && (
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    data-compact-control="true"
                    className="size-9 shrink-0 text-danger sm:size-8"
                    title="Clear available pool"
                    aria-label="Clear available pool"
                    onClick={() => availMut.mutate("0")}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                )}
              </form>
            ) : (
              <span className="truncate text-[15px] font-bold text-fg tabular-nums sm:text-base">
                {summary.availablePool ? (
                  <Money
                    amount={summary.availablePool.toString()}
                    code={summary.code}
                    decimals={summary.decimals}
                  />
                ) : (
                  <span className="text-sm font-normal text-muted">Not set</span>
                )}
              </span>
            )}
          </div>

          <div className="flex min-w-0 flex-col gap-1">
            <span className="truncate text-[11px] font-medium text-muted sm:text-xs">Total budgeted</span>
            <div className="flex flex-col items-start gap-1">
              <span className="truncate text-[15px] font-bold text-fg tabular-nums sm:text-base">
                <Money
                  amount={summary.totalBudgeted.toString()}
                  code={summary.code}
                  decimals={summary.decimals}
                />
              </span>
              {summary.unallocated !== null && (
                <Badge tone={summary.unallocated.lt(0) ? "danger" : "neutral"} className="max-w-full text-[10px] sm:text-[11px]">
                  <span className="truncate">
                    {summary.unallocated.gte(0) ? "Left: " : "Over: "}
                    <Money
                      amount={summary.unallocated.abs().toString()}
                      code={summary.code}
                      decimals={summary.decimals}
                    />
                  </span>
                </Badge>
              )}
            </div>
          </div>

          <div className="flex min-w-0 flex-col gap-1">
            <span className="truncate text-[11px] font-medium text-muted sm:text-xs">Total spent</span>
            <span className="truncate text-[15px] font-bold text-fg tabular-nums sm:text-base">
              <Money
                amount={summary.totalSpent.toString()}
                code={summary.code}
                decimals={summary.decimals}
              />
            </span>
          </div>

          <div className="flex min-w-0 flex-col gap-1">
            <span className="truncate text-[11px] font-medium text-muted sm:text-xs">
              Remaining
              <span className="hidden sm:inline"> across budgets</span>
            </span>
            <div className="flex flex-col items-start gap-1">
              <span
                className={cn(
                  "truncate text-[15px] font-bold tabular-nums sm:text-base",
                  summary.totalRemaining.lt(0) ? "text-danger" : "text-success",
                )}
              >
                {summary.totalRemaining.lt(0) ? "−" : ""}
                <Money
                  amount={summary.totalRemaining.abs().toString()}
                  code={summary.code}
                  decimals={summary.decimals}
                />
              </span>
              {summary.overspentRow && rows.length >= 2 && (
                <button
                  type="button"
                  data-compact-control="true"
                  onClick={() =>
                    setTransferState({
                      open: true,
                      sourceId: null,
                      destId: summary.overspentRow!.id,
                    })
                  }
                  className="rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-[10px] font-semibold text-warning transition hover:bg-warning/20 sm:text-[11px]"
                >
                  Cover overspent
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Unbudgeted Spending Alert & 1-Tap Linked Category Backfill */}
      {!budgetTxQ.isLoading && unbudgetedAnalysis.totalUnbudgeted.gt(0) && (
        <div className="flex flex-col gap-2.5 rounded-xl border border-warning/40 bg-warning/10 p-3 text-xs sm:flex-row sm:items-center sm:justify-between sm:gap-3 sm:px-3.5 sm:py-2.5">
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <div className="flex items-start gap-2 sm:items-center">
              <CircleSlash className="mt-0.5 size-4 shrink-0 text-warning sm:mt-0" aria-hidden />
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                <span className="font-semibold text-fg">
                  Unbudgeted spend ({range.label}):{" "}
                  <span className="tabular-nums">
                    <Money
                      amount={unbudgetedAnalysis.totalUnbudgeted.toString()}
                      code={summary.code}
                      decimals={summary.decimals}
                    />
                  </span>
                </span>
                <span className="text-muted">
                  ({unbudgetedAnalysis.splitCount} expense{unbudgetedAnalysis.splitCount === 1 ? "" : "s"})
                </span>
              </div>
            </div>
            {unbudgetedAnalysis.topCategories.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pl-6 sm:pl-0">
                {unbudgetedAnalysis.topCategories.slice(0, 3).map((tc) => (
                  <Badge key={tc.category} tone="neutral" className="max-w-full whitespace-nowrap text-[10px] tabular-nums">
                    <span className="truncate">
                      {tc.category.replace(/\s*:\s*/g, " › ")}:{" "}
                      <Money amount={tc.amount.toString()} code={summary.code} decimals={summary.decimals} />
                    </span>
                  </Badge>
                ))}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-warning/25 pt-2 sm:shrink-0 sm:justify-end sm:border-t-0 sm:pt-0">
            {unbudgetedAnalysis.autoAssignableGroups.length > 0 && (
              <Button
                size="sm"
                variant="secondary"
                data-compact-control="true"
                className="h-8 text-xs"
                loading={autoAssignMut.isPending}
                onClick={() => autoAssignMut.mutate()}
              >
                <Sparkles className="size-3.5" aria-hidden />
                Auto-assign {unbudgetedAnalysis.autoAssignableSplitCount} linked
              </Button>
            )}
            <Link
              href={`/transactions?type=withdrawal&budget=__none__&dateAfter=${encodeURIComponent(range.start)}&dateBefore=${encodeURIComponent(range.end)}`}
              className="whitespace-nowrap font-semibold text-primary hover:underline"
            >
              Review unbudgeted →
            </Link>
          </div>
        </div>
      )}

      {/* Quick Seed Missing Limits & Filter / Sort Bar */}
      {!budgetsQ.isLoading && rows.length > 0 && (
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-2.5">
          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:flex-wrap sm:overflow-visible sm:pb-0">
            {(
              [
                { key: "active", label: `Active (${filterCounts.active})` },
                { key: "overspent", label: `Overspent (${filterCounts.overspent})` },
                { key: "no_limit", label: `No limit (${filterCounts.no_limit})` },
                { key: "all", label: `All (${filterCounts.all})` },
              ] as const
            ).map((f) => (
              <button
                key={f.key}
                type="button"
                data-compact-control="true"
                onClick={() => setBudgetFilter(f.key)}
                className={cn(
                  "shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium transition cursor-pointer",
                  effectiveFilter === f.key
                    ? "border-primary bg-primary-soft text-primary"
                    : "border-border bg-surface text-muted hover:text-fg",
                )}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            {missingManualLimitRows.length > 0 && (
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  data-compact-control="true"
                  className="h-8 text-xs"
                  loading={seedLimitsMut.isPending && seedLimitsMut.variables === "prev_month"}
                  disabled={seedLimitsMut.isPending}
                  onClick={() => seedLimitsMut.mutate("prev_month")}
                  title={`Copy ${prevRange.label} limits for ${missingManualLimitRows.length} budget(s) without limits`}
                >
                  <Copy className="size-3.5" aria-hidden /> Copy {prevRange.label}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  data-compact-control="true"
                  className="h-8 text-xs"
                  loading={seedLimitsMut.isPending && seedLimitsMut.variables === "avg_3m"}
                  disabled={seedLimitsMut.isPending}
                  onClick={() => seedLimitsMut.mutate("avg_3m")}
                  title="Set missing monthly limits from trailing 3-month average spend"
                >
                  <Sparkles className="size-3.5" aria-hidden /> Use 3M avg
                </Button>
              </>
            )}

            <Select
              aria-label="Sort budgets"
              value={budgetSort}
              onChange={(e) => setBudgetSort(e.target.value as BudgetListSort)}
              className="h-9 min-w-[140px] flex-1 text-base sm:h-8 sm:w-auto sm:flex-none md:text-xs"
            >
              <option value="urgency">Sort: Most urgent</option>
              <option value="overspent">Sort: Overspent first</option>
              <option value="remaining">Sort: Most remaining</option>
              <option value="spent">Sort: Highest spend</option>
              <option value="name">Sort: Name A–Z</option>
            </Select>
          </div>
        </div>
      )}

      {!budgetsQ.isLoading && rows.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted sm:gap-x-4 sm:text-xs">
          {BUDGET_LEGEND_ITEMS.map((item) => (
            <span key={item.tone} className="inline-flex items-center gap-1.5">
              <span className={cn("size-2.5 rounded-xs", item.swatchClass)} aria-hidden="true" />
              <span>{item.label}</span>
            </span>
          ))}
        </div>
      )}

      {budgetsQ.isLoading ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Skeleton className="h-20 rounded-2xl" />
            <Skeleton className="h-20 rounded-2xl" />
            <Skeleton className="h-20 rounded-2xl" />
            <Skeleton className="h-20 rounded-2xl" />
          </div>
          <div className="grid gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3 2xl:grid-cols-4">
            <Skeleton className="h-44 rounded-2xl" />
            <Skeleton className="h-44 rounded-2xl" />
            <Skeleton className="h-44 rounded-2xl hidden lg:block" />
          </div>
        </div>
      ) : rows.length === 0 ? (
        <EmptyState title="No budgets created yet">
          <p>Use the form above to add your first monthly budget, or start with a common set of envelopes.</p>
          <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
            <Button
              size="sm"
              loading={seedStarterMut.isPending}
              onClick={() => seedStarterMut.mutate()}
            >
              <Sparkles className="size-4" aria-hidden /> Create starter budgets
            </Button>
          </div>
        </EmptyState>
      ) : visibleRows.length === 0 ? (
        <EmptyState title="No budgets match this filter">
          Try switching the filter pill above back to <strong>Active</strong> or <strong>All</strong>.
        </EmptyState>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3 2xl:grid-cols-4">
          {visibleRows.map((r) => {
            const pct = r.limit.gt(0) ? r.spent.div(r.limit).mul(100).toNumber() : 0;
            const isOver = isBudgetRowOverspent(r);
            const tone = budgetProgressTone(pct, isOver);
            const isEditing = editingLimitId === r.id;
            const slices = r.periodLimits ?? [];
            const monthShort = range.label.split(" ")[0] || range.label;
            const linkedCats = categoriesForBudget(categoryBudgetMap, r.id);
            const linkedBills = computeLinkedBillsPeriodBreakdown({
              bills: billsQ.data ?? [],
              billBudgetMap,
              budgetId: r.id,
              rangeStart: r.limitStart,
              rangeEnd: r.limitEnd,
              todayIso,
              targetCode: r.code,
              rates: ratesToPrimaryQ.data,
            });
            const pace = computeBudgetPace({
              spent: r.spent,
              limit: r.limit,
              rangeStart: r.limitStart,
              rangeEnd: r.limitEnd,
              todayIso,
              hasLinkedBills: linkedBills.linkedBills.length > 0,
              linkedPaidBills: linkedBills.paidInPeriod,
              linkedUpcomingBills: linkedBills.upcomingInPeriod,
            });

            const detailHref = budgetHref(
              r.id,
              monthOffset !== 0 ? { start: range.start, end: range.end } : undefined,
            );

            return (
              <Card
                key={r.id}
                className="budget-card-interactive group flex min-w-0 flex-col gap-3"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <ResourceIconBadge entityType="budget" entityId={r.id} defaultIcon="PiggyBank" />
                    <h3 className="min-w-0 flex-1 truncate text-sm font-semibold sm:text-base">
                      <Link
                        href={detailHref}
                        className="card-link inline-flex max-w-full items-center gap-1 truncate text-fg group-hover:text-primary transition-colors"
                      >
                        <span className="truncate">{r.name}</span>
                        <ChevronRight
                          className="size-3.5 shrink-0 text-muted opacity-60 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity"
                          aria-hidden
                        />
                      </Link>
                    </h3>
                  </div>
                  <div className="-mr-1 flex shrink-0 items-center gap-0.5">
                    {!r.active && <Badge tone="warning">Inactive</Badge>}
                    {rows.length >= 2 && (
                      <Button
                        variant="ghost"
                        size="icon"
                        data-compact-control="true"
                        className="size-8 min-h-0 min-w-0 rounded-lg p-0"
                        onClick={() =>
                          setTransferState({
                            open: true,
                            sourceId: isOver ? null : r.id,
                            destId: isOver ? r.id : null,
                          })
                        }
                        title={isOver ? `Transfer to cover ${r.name}` : `Transfer from ${r.name}`}
                        aria-label={`Transfer between budgets for ${r.name}`}
                      >
                        <ArrowLeftRight className="size-3.5" aria-hidden />
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon"
                      data-compact-control="true"
                      className="size-8 min-h-0 min-w-0 rounded-lg p-0"
                      onClick={() => setAdjustRow(r)}
                      title="Manual adjust (+/-) or clear limit"
                      aria-label={`Adjust limit for ${r.name}`}
                    >
                      <PlusCircle className="size-3.5" aria-hidden />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      data-compact-control="true"
                      className="size-8 min-h-0 min-w-0 rounded-lg p-0"
                      onClick={() => openEditModal(r.raw)}
                      title="Configure budget"
                      aria-label={`Configure ${r.name}`}
                    >
                      <Settings2 className="size-3.5" aria-hidden />
                    </Button>
                    <Button
                      variant={isEditing ? "secondary" : "ghost"}
                      size="icon"
                      data-compact-control="true"
                      className="size-8 min-h-0 min-w-0 rounded-lg p-0"
                      onClick={() => {
                        if (isEditing) {
                          closeLimitEditor();
                        } else {
                          openInlineLimitEditor(r);
                        }
                      }}
                      title={r.limit.gt(0) ? "Edit limit" : "Set limit"}
                      aria-label={`${r.limit.gt(0) ? "Edit limit" : "Set limit"} for ${r.name}`}
                      aria-pressed={isEditing}
                    >
                      <Pencil className="size-3.5" aria-hidden />
                    </Button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <p className="whitespace-nowrap text-xs text-muted tabular-nums">
                    Spent{" "}
                    <span className="font-medium text-fg">
                      <Money amount={r.spent.toString()} code={r.code} decimals={r.decimals} />
                    </span>
                    {r.limit.gt(0) && (
                      <>
                        {" of "}
                        <Money amount={r.limit.toString()} code={r.code} decimals={r.decimals} />
                      </>
                    )}
                  </p>
                  {r.isSubPeriod && (
                    <Badge
                      tone={r.hasActiveSlice ? "primary" : "neutral"}
                      className="whitespace-nowrap font-mono text-[10px]"
                    >
                      {r.limitStart.slice(5)} → {r.limitEnd.slice(5)}
                    </Badge>
                  )}
                </div>

                {r.autoBudgetType && r.autoBudgetType !== "none" && r.autoBudgetAmount && (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <Badge tone="neutral" className="text-[11px]">
                      Auto: {r.autoBudgetType} ·{" "}
                      <Money
                        amount={r.autoBudgetAmount}
                        code={r.autoBudgetCurrencyCode || r.code}
                        decimals={r.decimals}
                      />{" "}
                      / {r.autoBudgetPeriod || "monthly"}
                    </Badge>
                  </div>
                )}

                {linkedCats.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 text-[11px]">
                    <span className="text-muted">Auto-fill:</span>
                    {linkedCats.slice(0, 3).map((cat) => (
                      <Badge key={cat} tone="primary" className="text-[10px]">
                        {cat.replace(/\s*:\s*/g, " › ")}
                      </Badge>
                    ))}
                    {linkedCats.length > 3 && (
                      <Badge tone="neutral" className="text-[10px]">
                        +{linkedCats.length - 3}
                      </Badge>
                    )}
                  </div>
                )}

                {(slices.length > 1 || r.isSubPeriod) && slices.length > 0 && (() => {
                  const periodNoun =
                    r.autoBudgetPeriod === "daily"
                      ? "days"
                      : r.autoBudgetPeriod === "weekly"
                        ? "weeks"
                        : "periods";
                  return (
                    <details className="budget-slices-details rounded-lg border border-border/70 bg-surface-2/40 text-[11px]">
                      <summary className="flex min-h-9 cursor-pointer select-none items-center justify-between gap-2 px-2 py-1.5 transition hover:bg-surface-2/70">
                        <span className="flex min-w-0 items-center gap-1.5 font-medium text-fg">
                          <ChevronRight
                            className="budget-slices-chevron size-3.5 shrink-0 text-muted"
                            aria-hidden
                          />
                          <span className="truncate">
                            {slices.length} {periodNoun}
                          </span>
                          {r.unattributedSpent && r.unattributedSpent.gt(0) && (
                            <span className="rounded bg-warning/15 px-1 py-0.25 text-[9px] font-semibold text-warning">
                              Unallocated
                            </span>
                          )}
                        </span>
                        {r.monthLimit && r.monthSpent && r.monthLeft ? (
                          <span className="shrink-0 whitespace-nowrap tabular-nums text-muted">
                            <span className={cn(r.monthLeft.lt(0) && "font-semibold text-danger")}>
                              <Money amount={r.monthSpent.toString()} code={r.code} decimals={r.decimals} />
                            </span>
                            {" / "}
                            <Money amount={r.monthLimit.toString()} code={r.code} decimals={r.decimals} />
                          </span>
                        ) : (
                          <span className="shrink-0 text-[10px] font-medium text-muted">
                            Tap to view
                          </span>
                        )}
                      </summary>

                      <div className="flex flex-col gap-1 border-t border-border/60 px-2 py-1.5">
                        {slices.map((slice) => {
                          const sliceCode = slice.currencyCode || r.code;
                          const sliceDec = slice.decimals ?? r.decimals ?? 2;
                          const showSliceCode = sliceCode !== r.code;
                          const isSelectedSlice =
                            (r.limitId !== null && slice.id === r.limitId) ||
                            (slice.start === r.limitStart && slice.end === r.limitEnd);
                          const isStraddling = slice.start < range.start || slice.end > range.end;
                          const showInMonthNote =
                            isStraddling &&
                            slice.inMonthSpent !== undefined &&
                            !slice.inMonthSpent.eq(slice.spent);
                          const isUpcomingSynthesized =
                            Boolean(slice.isSynthesized) && slice.start > todayIso && slice.spent.eq(0);

                          return (
                            <button
                              key={slice.id}
                              type="button"
                              data-compact-control="true"
                              onClick={() => openInlineLimitEditor(r, slice.id)}
                              className={cn(
                                "!min-h-0 !min-w-0 flex items-center justify-between gap-2 rounded-md px-1.5 py-1.5 text-left transition hover:bg-surface-2",
                                isSelectedSlice && "bg-primary-soft/25 font-medium",
                              )}
                              title={`${slice.isSynthesized ? "Set limit" : "Edit limit"} for ${slice.start} → ${slice.end}`}
                            >
                              <span className="flex min-w-0 flex-wrap items-center gap-1 whitespace-nowrap font-mono text-muted">
                                <span>
                                  {slice.start.slice(5)} → {slice.end.slice(5)}
                                </span>
                                {slice.isActive && (
                                  <span className="rounded bg-primary/15 px-1 py-0.25 font-sans text-[9px] font-semibold text-primary">
                                    Active
                                  </span>
                                )}
                                {slice.isSynthesized && (
                                  <span
                                    className={cn(
                                      "rounded px-1 py-0.25 font-sans text-[9px] font-semibold",
                                      isUpcomingSynthesized
                                        ? "bg-surface-2 text-muted font-medium"
                                        : "bg-warning/15 text-warning",
                                    )}
                                  >
                                    {isUpcomingSynthesized ? "Upcoming" : "No limit"}
                                  </span>
                                )}
                                {showInMonthNote && (
                                  <span className="font-sans text-[9px] text-muted/90">
                                    ({monthShort}: {slice.inMonthSpent!.toFixed(sliceDec)})
                                  </span>
                                )}
                              </span>
                              <span className="shrink-0 whitespace-nowrap tabular-nums text-fg">
                                <span
                                  className={cn(
                                    slice.isSynthesized
                                      ? slice.spent.gt(0)
                                        ? "text-danger font-semibold"
                                        : "text-muted"
                                      : slice.left.lt(0)
                                        ? "text-danger font-semibold"
                                        : "text-muted",
                                  )}
                                >
                                  {showSliceCode ? `${sliceCode} ` : ""}
                                  {slice.spent.toFixed(sliceDec)}
                                </span>
                                <span className="text-muted"> / </span>
                                {slice.isSynthesized ? (
                                  <span className="font-normal text-muted">No limit</span>
                                ) : (
                                  <span className="font-semibold">
                                    {showSliceCode ? `${sliceCode} ` : ""}
                                    {slice.amount.toFixed(sliceDec)}
                                  </span>
                                )}
                              </span>
                            </button>
                          );
                        })}
                        {r.unattributedSpent && r.unattributedSpent.gt(0) && (
                          <div className="flex items-center justify-between gap-2 px-1.5 py-0.5 text-[11px] text-warning">
                            <span className="truncate">Unallocated dates</span>
                            <span className="shrink-0 whitespace-nowrap font-semibold tabular-nums">
                              <Money amount={r.unattributedSpent.toString()} code={r.code} decimals={r.decimals} />
                            </span>
                          </div>
                        )}
                        {r.monthLimit && r.monthSpent && r.monthLeft && (
                          <div className="mt-0.5 flex items-center justify-between gap-2 border-t border-border/60 px-1 pt-1.5 text-[11px] text-muted">
                            <span className="truncate">Month total ({range.label})</span>
                            <span className="shrink-0 whitespace-nowrap tabular-nums">
                              <span className={cn(r.monthLeft.lt(0) && "font-semibold text-danger")}>
                                <Money amount={r.monthSpent.toString()} code={r.code} decimals={r.decimals} />
                              </span>
                              {" / "}
                              <Money amount={r.monthLimit.toString()} code={r.code} decimals={r.decimals} />
                            </span>
                          </div>
                        )}
                      </div>
                    </details>
                  );
                })()}

                {r.limitNotes && (
                  <p className="truncate text-[11px] italic text-muted" title={r.limitNotes}>
                    {r.limitNotes}
                  </p>
                )}

                {r.limit.gt(0) ? (
                  <div className="mt-auto flex flex-col gap-1.5 pt-1">
                    <Progress
                      value={pct}
                      tone={tone}
                      markerPct={pace.elapsedPct}
                      markerLabel={
                        pace.elapsedPct !== null
                          ? `Today (${Math.round(pace.elapsedPct)}% through period)`
                          : undefined
                      }
                    />
                    <div className="flex justify-between gap-2 whitespace-nowrap text-xs text-muted tabular-nums">
                      <span>{Math.round(pct)}% used</span>
                      <span>
                        {r.left.gte(0) ? (
                          <>
                            <Money amount={r.left.toString()} code={r.code} decimals={r.decimals} /> left
                          </>
                        ) : (
                          <span className="text-danger">
                            <Money amount={r.left.abs().toString()} code={r.code} decimals={r.decimals} /> over budget
                          </span>
                        )}
                      </span>
                    </div>
                    {pace.projectedEndSpend && pace.elapsedPct !== null && (
                      <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                        <span
                          className={cn(
                            pace.paceStatus === "over" || pace.paceStatus === "ahead"
                              ? "font-medium text-warning"
                              : "text-muted",
                          )}
                        >
                          Est. end:{" "}
                          <Money
                            amount={pace.projectedEndSpend.toString()}
                            code={r.code}
                            decimals={r.decimals}
                          />
                        </span>
                        <Badge
                          tone={
                            pace.paceStatus === "over"
                              ? "danger"
                              : pace.paceStatus === "ahead"
                                ? "warning"
                                : pace.paceStatus === "under"
                                  ? "success"
                                  : "neutral"
                          }
                          className="text-[10px]"
                        >
                          {pace.paceStatus === "over"
                            ? "Over limit"
                            : pace.paceStatus === "ahead"
                              ? "Ahead of pace"
                              : pace.paceStatus === "under"
                                ? "Under pace"
                                : "On track"}
                        </Badge>
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="mt-auto pt-1 text-xs text-muted">
                    {r.isSubPeriod
                      ? `No limit set for ${r.limitStart.slice(5)} → ${r.limitEnd.slice(5)}`
                      : `No limit set for ${range.label}`}
                  </p>
                )}
              </Card>
            );
          })}
        </div>
      )}

      <ModalSheet
        open={editRow !== null}
        onClose={closeLimitEditor}
        title={editRow ? `${editTargetLimit.gt(0) ? "Edit limit" : "Set limit"} · ${editRow.name}` : "Edit limit"}
        subtitle={
          editRow ? (
            <span className="font-mono">
              {editTargetStart} → {editTargetEnd}
            </span>
          ) : undefined
        }
        maxWidth="max-w-md"
      >
        {editRow && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setEditLimitError(null);
              limitMut.mutate({
                budgetId: editRow.id,
                limitId: editTargetLimitId,
                limitStart: editTargetStart,
                limitEnd: editTargetEnd,
                amount: limitAmount,
                currencyCode: editTargetCode,
                decimals: editTargetDecimals,
              });
            }}
            className="flex flex-col gap-4"
          >
            {editSlices.length > 1 && (
              <Field label="Period">
                {(id) => (
                  <Select
                    id={id}
                    value={editSlice?.id ?? ""}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      const nextSlice = editSlices.find((s) => s.id === nextId);
                      setEditingSliceId(nextId);
                      setEditLimitError(null);
                      if (nextSlice) {
                        const seed = nextSlice.amount.gt(0)
                          ? nextSlice.amount
                          : editRow.autoBudgetAmount ?? 0;
                        const seedDec = new Decimal(seed || 0);
                        setLimitAmount(
                          seedDec.gt(0)
                            ? formatBudgetAmountInput(seedDec, nextSlice.decimals ?? editRow.decimals)
                            : "",
                        );
                      }
                    }}
                  >
                    {editSlices.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.start} → {s.end}
                        {s.isActive ? " (Active)" : s.isSynthesized ? " (No limit)" : ""}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            )}

            <div className="grid grid-cols-2 gap-2 rounded-xl bg-surface-2/60 p-3 text-xs">
              <div className="flex flex-col gap-0.5">
                <span className="text-muted">Spent</span>
                <span className="font-semibold tabular-nums">
                  <Money amount={editTargetSpent.toString()} code={editTargetCode} decimals={editTargetDecimals} />
                </span>
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="text-muted">Current limit</span>
                <span className="font-semibold tabular-nums">
                  <Money amount={editTargetLimit.toString()} code={editTargetCode} decimals={editTargetDecimals} />
                </span>
              </div>
            </div>

            <Field label={`New limit (${editTargetCode})`}>
              {(id) => (
                <Input
                  id={id}
                  inputMode="decimal"
                  value={limitAmount}
                  onChange={(e) => {
                    setLimitAmount(e.target.value);
                    if (editLimitError) setEditLimitError(null);
                  }}
                  placeholder={formatBudgetAmountInput(0, editTargetDecimals) || "0"}
                  className="tabular-nums"
                  autoFocus
                />
              )}
            </Field>

            <ErrorBox error={editLimitError} />

            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={closeLimitEditor}>
                Cancel
              </Button>
              <Button type="submit" loading={limitMut.isPending}>
                Save limit
              </Button>
            </div>
          </form>
        )}
      </ModalSheet>

      <BudgetConfigModal
        open={isConfigOpen}
        onClose={handleCloseConfig}
        budget={configBudget}
        initialName={configInitialName}
      />

      <BudgetAdjustModal
        open={adjustRow !== null}
        onClose={() => setAdjustRow(null)}
        row={adjustRow}
        start={range.start}
        end={range.end}
        periodLabel={range.label}
      />

      <BudgetTransferModal
        open={transferState.open}
        onClose={() => setTransferState({ open: false, sourceId: null, destId: null })}
        rows={rows}
        initialSourceId={transferState.sourceId}
        initialDestId={transferState.destId}
        start={range.start}
        end={range.end}
        periodLabel={range.label}
      />

      {rebalanceOpen && (
        <BudgetRebalanceModal
          open={rebalanceOpen}
          onClose={() => setRebalanceOpen(false)}
          plan={rebalancePlan}
          rangeStart={range.start}
          rangeEnd={range.end}
        />
      )}
    </div>
  );
}
