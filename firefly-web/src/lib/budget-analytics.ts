import Decimal from "decimal.js";
import type {
  Bill,
  BudgetLimit,
  NewSplit,
  Recurrence,
  Resource,
  TransactionGroup,
  TransactionSplit,
} from "@/lib/firefly/types";
import {
  convertCurrencyAmount,
  convertSplitAmountToCurrency,
  shiftIsoDate,
  type BudgetPeriodRow,
  type CurrencyRateMap,
} from "@/lib/budget-periods";
import { resolveLinkedBudgetId } from "@/lib/category-budget-links";
import { extractLocalDate } from "@/lib/utils";

function splitDateYmd(split: TransactionSplit): string {
  const raw = (split.date ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  return extractLocalDate(raw);
}

function parseUtcDateMs(iso: string): number {
  const [yStr, mStr, dStr] = iso.slice(0, 10).split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return NaN;
  return Date.UTC(y, m - 1, d);
}

function splitBelongsToBudget(
  split: TransactionSplit,
  budgetId: string,
  budgetName?: string | null,
): boolean {
  if (split.type !== "withdrawal") return false;
  if (
    split.budget_id !== undefined &&
    split.budget_id !== null &&
    String(split.budget_id).trim() !== "" &&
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
 * Identifies loan principal movements (Asset <-> Liability) and forgiven loans
 * so operating cash-flow and spending analytics are not distorted by debt transfers/write-offs.
 */
export function isLoanPrincipalOrForgivenessSplit(
  split: TransactionSplit,
  liabilityAccountIds?: ReadonlySet<string>,
): boolean {
  const hasForgivenTag = (split.tags ?? []).some(
    (t) => t.trim().toLowerCase() === "loan-forgiven",
  );
  if (hasForgivenTag) return true;

  const srcName = (split.source_name ?? "").trim().toLowerCase();
  const destName = (split.destination_name ?? "").trim().toLowerCase();
  if (srcName === "loan forgiveness" || destName === "loan forgiveness") {
    return true;
  }

  const isLiabType = (t?: string | null): boolean => {
    const low = (t ?? "").trim().toLowerCase();
    return (
      low.includes("liabilit") ||
      low.includes("loan") ||
      low.includes("debt") ||
      low.includes("mortgage")
    );
  };
  if (isLiabType(split.source_type) || isLiabType(split.destination_type)) {
    return true;
  }

  if (liabilityAccountIds && liabilityAccountIds.size > 0) {
    const srcId = split.source_id ? String(split.source_id) : "";
    const destId = split.destination_id ? String(split.destination_id) : "";
    if ((srcId && liabilityAccountIds.has(srcId)) || (destId && liabilityAccountIds.has(destId))) {
      return true;
    }
  }

  return false;
}

export type BudgetPaceStatus = "over" | "ahead" | "on_track" | "under" | "none";
export type BudgetForecastModel = "scheduled" | "hybrid" | "blended" | "linear";

export interface BudgetPaceResult {
  totalDays: number;
  elapsedDays: number;
  remainingDays: number;
  elapsedPct: number | null;
  usedPct: number;
  projectedEndSpend: Decimal | null;
  projectedOverAmount: Decimal;
  paceDeltaPct: number | null;
  paceStatus: BudgetPaceStatus;
  daysUntilExhausted: number | null;
  forecastModel: BudgetForecastModel;
  upcomingScheduledAmount: Decimal;
}

/**
 * Computes mid-period calendar pace, Today-marker percentage, and schedule-aware end-of-period spend forecast.
 *
 * When linked subscriptions/bills are provided:
 * - `"scheduled"`: discrete fixed bills -> `spent + upcomingLinkedBills` (no phantom daily extrapolation).
 * - `"hybrid"`: linked bills + variable discretionary spend -> `spent + upcomingLinkedBills + variableDaily * remainingDays`.
 * When no linked bills exist:
 * - `"blended"`: early in period (`elapsedDays < 5`) with historical average -> smooths Day 1–4 spikes.
 * - `"linear"`: standard linear burn rate extrapolation.
 */
export function computeBudgetPace(params: {
  spent: Decimal.Value;
  limit: Decimal.Value;
  rangeStart: string;
  rangeEnd: string;
  todayIso: string;
  linkedUpcomingBills?: Decimal.Value;
  linkedPaidBills?: Decimal.Value;
  hasLinkedBills?: boolean;
  historicalMonthlyAvg?: Decimal.Value;
}): BudgetPaceResult {
  let spentDec: Decimal;
  let limitDec: Decimal;
  let linkedUpcomingDec: Decimal;
  let linkedPaidDec: Decimal;
  let histAvgDec: Decimal;
  try {
    spentDec = new Decimal(params.spent || 0).abs();
  } catch {
    spentDec = new Decimal(0);
  }
  try {
    limitDec = new Decimal(params.limit || 0);
  } catch {
    limitDec = new Decimal(0);
  }
  try {
    linkedUpcomingDec = new Decimal(params.linkedUpcomingBills || 0).abs();
  } catch {
    linkedUpcomingDec = new Decimal(0);
  }
  try {
    linkedPaidDec = new Decimal(params.linkedPaidBills || 0).abs();
  } catch {
    linkedPaidDec = new Decimal(0);
  }
  try {
    histAvgDec = new Decimal(params.historicalMonthlyAvg || 0).abs();
  } catch {
    histAvgDec = new Decimal(0);
  }

  const startStr = params.rangeStart.slice(0, 10);
  const endStr = params.rangeEnd.slice(0, 10);
  const todayStr = params.todayIso.slice(0, 10);

  const startMs = parseUtcDateMs(startStr);
  const endMs = parseUtcDateMs(endStr);
  const todayMs = parseUtcDateMs(todayStr);

  const totalDays =
    Number.isFinite(startMs) && Number.isFinite(endMs)
      ? Math.max(1, Math.round((endMs - startMs) / 86_400_000) + 1)
      : 30;

  const isCurrentPeriod = todayStr >= startStr && todayStr <= endStr;
  const isPastPeriod = todayStr > endStr;

  let elapsedDays = 0;
  let remainingDays = totalDays;

  if (isCurrentPeriod && Number.isFinite(startMs) && Number.isFinite(todayMs)) {
    elapsedDays = Math.min(
      totalDays,
      Math.max(1, Math.round((todayMs - startMs) / 86_400_000) + 1),
    );
    remainingDays = Math.max(0, totalDays - elapsedDays);
  } else if (isPastPeriod) {
    elapsedDays = totalDays;
    remainingDays = 0;
  }

  const elapsedPct = isCurrentPeriod
    ? Math.min(100, Math.max(0, Math.round((elapsedDays / totalDays) * 1000) / 10))
    : null;

  const usedPct = limitDec.gt(0) ? spentDec.div(limitDec).mul(100).toNumber() : 0;

  let projectedEndSpend: Decimal | null = null;
  let forecastModel: BudgetForecastModel = "linear";

  if (isCurrentPeriod && elapsedDays >= 1) {
    if (params.hasLinkedBills) {
      const variableSpent = Decimal.max(0, spentDec.minus(linkedPaidDec));
      const isMostlyScheduled =
        spentDec.isZero() || variableSpent.lte(spentDec.mul("0.15"));
      if (isMostlyScheduled) {
        forecastModel = "scheduled";
        projectedEndSpend = spentDec.plus(linkedUpcomingDec);
      } else {
        forecastModel = "hybrid";
        const variableDailyRate = variableSpent.div(elapsedDays);
        projectedEndSpend = spentDec
          .plus(linkedUpcomingDec)
          .plus(variableDailyRate.mul(remainingDays));
      }
    } else if (elapsedDays < 5 && histAvgDec.gt(0)) {
      forecastModel = "blended";
      const weight = elapsedDays / 5;
      const linearProj = spentDec.div(elapsedDays).mul(totalDays);
      const blended = linearProj.mul(weight).plus(histAvgDec.mul(1 - weight));
      projectedEndSpend = Decimal.max(spentDec, blended);
    } else {
      forecastModel = "linear";
      projectedEndSpend = spentDec.div(elapsedDays).mul(totalDays);
    }
  } else if (isPastPeriod) {
    projectedEndSpend = spentDec;
  }

  const projectedOverAmount =
    projectedEndSpend && limitDec.gt(0) && projectedEndSpend.gt(limitDec)
      ? projectedEndSpend.minus(limitDec)
      : new Decimal(0);

  const paceDeltaPct =
    elapsedPct !== null && limitDec.gt(0)
      ? Math.round((usedPct - elapsedPct) * 10) / 10
      : null;

  let paceStatus: BudgetPaceStatus = "none";
  if (limitDec.gt(0)) {
    if (spentDec.gt(limitDec)) {
      paceStatus = "over";
    } else if (params.hasLinkedBills && forecastModel === "scheduled" && projectedEndSpend) {
      if (projectedEndSpend.gt(limitDec)) paceStatus = "ahead";
      else if (projectedEndSpend.lt(limitDec.mul("0.92"))) paceStatus = "under";
      else paceStatus = "on_track";
    } else if (paceDeltaPct !== null) {
      if (paceDeltaPct > 8) paceStatus = "ahead";
      else if (paceDeltaPct < -8) paceStatus = "under";
      else paceStatus = "on_track";
    } else {
      paceStatus = "on_track";
    }
  }

  let daysUntilExhausted: number | null = null;
  if (isCurrentPeriod && limitDec.gt(spentDec) && elapsedDays >= 1 && spentDec.gt(0)) {
    const dailyRate = spentDec.div(elapsedDays);
    if (dailyRate.gt(0)) {
      daysUntilExhausted = Math.floor(limitDec.minus(spentDec).div(dailyRate).toNumber());
    }
  }

  return {
    totalDays,
    elapsedDays,
    remainingDays,
    elapsedPct,
    usedPct,
    projectedEndSpend,
    projectedOverAmount,
    paceDeltaPct,
    paceStatus,
    daysUntilExhausted,
    forecastModel,
    upcomingScheduledAmount: isCurrentPeriod ? linkedUpcomingDec : new Decimal(0),
  };
}

export interface BurnDownPoint {
  date: string;
  displayDate: string;
  ideal: number;
  actual: number | null;
  forecast: number | null;
  daily: number;
}

/**
 * Generates an intra-period daily cumulative burn-up series (`Actual Cumulative Spend` vs `Ideal Linear Pace`
 * and optional schedule-aware `Smart Forecast` from today through period end).
 * Leaves `actual` as `null` for future dates so charts stop cleanly at today.
 */
export function computeBudgetBurnDownSeries(params: {
  groups: Resource<TransactionGroup>[];
  budgetId: string;
  budgetName?: string | null;
  budgetCurrencyCode: string;
  limit: Decimal.Value;
  startDate: string;
  endDate: string;
  todayIso: string;
  decimals?: number;
  ratesToPrimary?: CurrencyRateMap;
  primaryCode?: string | null;
  /** Optional map of YYYY-MM-DD -> scheduled upcoming bill total due on that date. */
  upcomingScheduledByDate?: Record<string, Decimal.Value>;
  /** Optional projected daily variable spend rate added on future days. */
  projectedDailyVariableRate?: Decimal.Value;
}): BurnDownPoint[] {
  const startStr = params.startDate.slice(0, 10);
  const endStr = params.endDate.slice(0, 10);
  const todayStr = params.todayIso.slice(0, 10);
  if (!startStr || !endStr || endStr < startStr) return [];

  const startMs = parseUtcDateMs(startStr);
  const endMs = parseUtcDateMs(endStr);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return [];
  const totalDays = Math.round((endMs - startMs) / 86_400_000) + 1;
  if (totalDays < 1 || totalDays > 366) return [];

  const decimals = typeof params.decimals === "number" ? params.decimals : 2;
  let limitDec: Decimal;
  try {
    limitDec = new Decimal(params.limit || 0);
  } catch {
    limitDec = new Decimal(0);
  }
  let dailyVarRate = new Decimal(0);
  try {
    dailyVarRate = new Decimal(params.projectedDailyVariableRate || 0).abs();
  } catch {
    dailyVarRate = new Decimal(0);
  }

  const dailyTotals = new Map<string, Decimal>();
  for (const g of params.groups) {
    for (const s of g.attributes.transactions ?? []) {
      if (!splitBelongsToBudget(s, params.budgetId, params.budgetName)) continue;
      const ymd = splitDateYmd(s);
      if (ymd < startStr || ymd > endStr) continue;
      const amt = convertSplitAmountToCurrency(
        s,
        params.budgetCurrencyCode,
        params.ratesToPrimary,
        params.primaryCode,
      );
      dailyTotals.set(ymd, (dailyTotals.get(ymd) ?? new Decimal(0)).plus(amt));
    }
  }

  const scheduledMap = new Map<string, Decimal>();
  if (params.upcomingScheduledByDate) {
    for (const [k, v] of Object.entries(params.upcomingScheduledByDate)) {
      const ymd = k.slice(0, 10);
      try {
        const d = new Decimal(v || 0).abs();
        if (d.gt(0)) {
          scheduledMap.set(ymd, (scheduledMap.get(ymd) ?? new Decimal(0)).plus(d));
        }
      } catch {
        // ignore invalid
      }
    }
  }

  const hasForecastSeries =
    todayStr >= startStr &&
    todayStr < endStr &&
    (scheduledMap.size > 0 || dailyVarRate.gt(0) || params.upcomingScheduledByDate !== undefined);

  const points: BurnDownPoint[] = [];
  let running = new Decimal(0);
  let forecastRunning = new Decimal(0);
  const showAllAsPast = todayStr > endStr;

  for (let i = 0; i < totalDays; i++) {
    const dateIso = shiftIsoDate(startStr, i);
    const dayAmt = dailyTotals.get(dateIso) ?? new Decimal(0);
    const idealVal = limitDec.gt(0)
      ? Number(limitDec.mul(i + 1).div(totalDays).toFixed(decimals))
      : 0;

    const isReached = showAllAsPast || dateIso <= todayStr;
    if (isReached) {
      running = running.plus(dayAmt);
    }

    let forecastVal: number | null = null;
    if (hasForecastSeries) {
      if (dateIso === todayStr) {
        forecastRunning = running;
        forecastVal = Number(forecastRunning.toFixed(decimals));
      } else if (dateIso > todayStr) {
        const sched = scheduledMap.get(dateIso) ?? new Decimal(0);
        forecastRunning = forecastRunning.plus(sched).plus(dailyVarRate);
        forecastVal = Number(forecastRunning.toFixed(decimals));
      }
    }

    points.push({
      date: dateIso,
      displayDate: dateIso.slice(5),
      ideal: idealVal,
      actual: isReached ? Number(running.toFixed(decimals)) : null,
      forecast: forecastVal,
      daily: Number(dayAmt.toFixed(decimals)),
    });
  }

  return points;
}

export interface AutoAssignableGroupItem {
  group: Resource<TransactionGroup>;
  assignments: Array<{ splitIndex: number; budgetId: string; budgetName: string }>;
}

export interface UnbudgetedSpendingSummary {
  totalUnbudgeted: Decimal;
  splitCount: number;
  groupCount: number;
  topCategories: Array<{ category: string; amount: Decimal; count: number }>;
  autoAssignableGroups: AutoAssignableGroupItem[];
  autoAssignableSplitCount: number;
  autoAssignableAmount: Decimal;
}

/**
 * Finds non-loan withdrawal splits without a budget in `[rangeStart, rangeEnd]` and identifies
 * splits that match a category->budget auto-fill rule for 1-tap backfill.
 */
export function analyzeUnbudgetedSpending(params: {
  groups: Resource<TransactionGroup>[];
  rangeStart: string;
  rangeEnd: string;
  targetCurrency: string;
  categoryBudgetMap?: Record<string, string> | null;
  activeBudgets?: Array<{ id: string; attributes?: { name?: string; active?: boolean } }>;
  liabilityAccountIds?: ReadonlySet<string>;
  ratesToPrimary?: CurrencyRateMap;
  primaryCode?: string | null;
}): UnbudgetedSpendingSummary {
  const startStr = params.rangeStart.slice(0, 10);
  const endStr = params.rangeEnd.slice(0, 10);

  const budgetNameById = new Map<string, string>();
  for (const b of params.activeBudgets ?? []) {
    budgetNameById.set(String(b.id), b.attributes?.name || `Budget #${b.id}`);
  }

  let totalUnbudgeted = new Decimal(0);
  let splitCount = 0;
  const matchedGroupIds = new Set<string>();
  const categoryTotals = new Map<string, { amount: Decimal; count: number }>();
  const autoAssignableGroups: AutoAssignableGroupItem[] = [];
  let autoAssignableSplitCount = 0;
  let autoAssignableAmount = new Decimal(0);

  for (const g of params.groups) {
    const splits = g.attributes.transactions ?? [];
    const groupAssignments: Array<{ splitIndex: number; budgetId: string; budgetName: string }> = [];

    for (let idx = 0; idx < splits.length; idx++) {
      const s = splits[idx];
      if (s.type !== "withdrawal") continue;
      if (isLoanPrincipalOrForgivenessSplit(s, params.liabilityAccountIds)) continue;

      const ymd = splitDateYmd(s);
      if (ymd < startStr || ymd > endStr) continue;

      const hasBudgetId = s.budget_id !== undefined && s.budget_id !== null && String(s.budget_id).trim() !== "";
      const hasBudgetName = Boolean(s.budget_name && s.budget_name.trim() !== "");
      if (hasBudgetId || hasBudgetName) continue;

      const amt = convertSplitAmountToCurrency(
        s,
        params.targetCurrency,
        params.ratesToPrimary,
        params.primaryCode,
      );
      totalUnbudgeted = totalUnbudgeted.plus(amt);
      splitCount++;
      matchedGroupIds.add(String(g.id));

      const rawCat = (s.category_name ?? "").trim();
      const catLabel = rawCat || "Uncategorized";
      const prevCat = categoryTotals.get(catLabel) ?? { amount: new Decimal(0), count: 0 };
      categoryTotals.set(catLabel, {
        amount: prevCat.amount.plus(amt),
        count: prevCat.count + 1,
      });

      if (rawCat && params.categoryBudgetMap) {
        const resolvedBudgetId = resolveLinkedBudgetId({
          category: rawCat,
          map: params.categoryBudgetMap,
          activeBudgets: params.activeBudgets,
        });
        if (resolvedBudgetId) {
          groupAssignments.push({
            splitIndex: idx,
            budgetId: resolvedBudgetId,
            budgetName: budgetNameById.get(resolvedBudgetId) || `Budget #${resolvedBudgetId}`,
          });
          autoAssignableSplitCount++;
          autoAssignableAmount = autoAssignableAmount.plus(amt);
        }
      }
    }

    if (groupAssignments.length > 0) {
      autoAssignableGroups.push({ group: g, assignments: groupAssignments });
    }
  }

  const topCategories = [...categoryTotals.entries()]
    .map(([category, data]) => ({ category, amount: data.amount, count: data.count }))
    .sort((a, b) => b.amount.comparedTo(a.amount));

  return {
    totalUnbudgeted,
    splitCount,
    groupCount: matchedGroupIds.size,
    topCategories,
    autoAssignableGroups,
    autoAssignableSplitCount,
    autoAssignableAmount,
  };
}

/**
 * Builds a split-targeted PUT `/transactions/{id}` payload preserving journal IDs and sibling splits.
 */
export function buildTargetedBudgetAssignmentPatch(
  group: Resource<TransactionGroup>,
  assignments: Array<{ splitIndex: number; budgetId: string }>,
): Partial<NewSplit>[] {
  const byIndex = new Map<number, string>();
  for (const a of assignments) {
    byIndex.set(a.splitIndex, a.budgetId);
  }

  return (group.attributes.transactions ?? []).map((s, idx) => {
    const out: Partial<NewSplit> = {
      transaction_journal_id: s.transaction_journal_id,
    };
    const assignedBudgetId = byIndex.get(idx);
    if (assignedBudgetId) {
      out.budget_id = assignedBudgetId;
    } else if (s.budget_id !== undefined && s.budget_id !== null && String(s.budget_id).trim() !== "") {
      out.budget_id = String(s.budget_id);
    }
    return out;
  });
}

export type BudgetListFilter = "active" | "overspent" | "no_limit" | "all";
export type BudgetListSort = "urgency" | "overspent" | "remaining" | "spent" | "name";

/** Returns true only when a budget has a positive limit (> 0) and exceeded it. */
export function isBudgetRowOverspent(r: BudgetPeriodRow): boolean {
  return (r.limit.gt(0) && r.left.lt(0)) || Boolean(r.monthLimit?.gt(0) && r.monthLeft?.lt(0));
}

/**
 * Filters and sorts budget rows according to user selection.
 */
export function sortAndFilterBudgetRows(
  rows: BudgetPeriodRow[],
  opts: { filter: BudgetListFilter; sortBy: BudgetListSort; todayIso: string },
): BudgetPeriodRow[] {
  const filtered = rows.filter((r) => {
    if (opts.filter === "active") return r.active !== false;
    if (opts.filter === "overspent") return isBudgetRowOverspent(r);
    if (opts.filter === "no_limit") {
      const effectiveLimit = r.monthLimit ?? r.limit;
      return r.active !== false && effectiveLimit.lte(0);
    }
    return true;
  });

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    switch (opts.sortBy) {
      case "overspent": {
        const cmp = a.left.comparedTo(b.left);
        return cmp !== 0 ? cmp : a.name.localeCompare(b.name);
      }
      case "remaining": {
        const cmp = b.left.comparedTo(a.left);
        return cmp !== 0 ? cmp : a.name.localeCompare(b.name);
      }
      case "spent": {
        const aSpent = a.monthSpent ?? a.spent;
        const bSpent = b.monthSpent ?? b.spent;
        const cmp = bSpent.comparedTo(aSpent);
        return cmp !== 0 ? cmp : a.name.localeCompare(b.name);
      }
      case "name":
        return a.name.localeCompare(b.name);
      case "urgency":
      default: {
        // Active budgets before inactive
        if ((a.active !== false) !== (b.active !== false)) {
          return a.active !== false ? -1 : 1;
        }
        const aOver = isBudgetRowOverspent(a);
        const bOver = isBudgetRowOverspent(b);
        if (aOver !== bOver) return aOver ? -1 : 1;
        if (aOver && bOver) {
          const cmp = a.left.comparedTo(b.left);
          if (cmp !== 0) return cmp;
        }
        const aHasLimit = a.limit.gt(0);
        const bHasLimit = b.limit.gt(0);
        if (aHasLimit && bHasLimit) {
          const aPct = a.spent.div(a.limit);
          const bPct = b.spent.div(b.limit);
          const cmp = bPct.comparedTo(aPct);
          if (cmp !== 0) return cmp;
        } else if (aHasLimit !== bHasLimit) {
          return aHasLimit ? -1 : 1;
        }
        const spentCmp = (b.monthSpent ?? b.spent).comparedTo(a.monthSpent ?? a.spent);
        if (spentCmp !== 0) return spentCmp;
        return a.name.localeCompare(b.name);
      }
    }
  });

  return sorted;
}

export interface BudgetLimitSeed {
  budgetId: string;
  budgetName: string;
  limitId: string | null;
  amount: Decimal;
  currencyCode: string;
  decimals?: number;
}

/**
 * Computes limit seeds for active manual budgets missing a limit in the current month,
 * using either last month's limits (`prev_month`) or the trailing 3-month average spend (`avg_3m`).
 */
export function computeMissingLimitSeeds(params: {
  currentRows: BudgetPeriodRow[];
  prevLimits?: Resource<BudgetLimit>[];
  historyTx?: Resource<TransactionGroup>[];
  prevRange: { start: string; end: string };
  threeMonthStart: string;
  threeMonthEnd: string;
  mode: "prev_month" | "avg_3m";
  ratesToPrimary?: CurrencyRateMap;
  primaryCode?: string | null;
}): BudgetLimitSeed[] {
  const seeds: BudgetLimitSeed[] = [];

  for (const r of params.currentRows) {
    if (r.active === false) continue;
    if (r.autoBudgetType && r.autoBudgetType !== "none") continue;
    const effectiveLimit = r.monthLimit ?? r.limit;
    if (effectiveLimit.gt(0)) continue;

    let seedAmount = new Decimal(0);
    const dec = typeof r.decimals === "number" ? r.decimals : 2;

    if (params.mode === "prev_month") {
      for (const l of params.prevLimits ?? []) {
        if (String(l.attributes.budget_id) !== String(r.id)) continue;
        const lStart = (l.attributes.start || params.prevRange.start).slice(0, 10);
        const lEnd = (l.attributes.end || params.prevRange.end).slice(0, 10);
        if (lEnd < params.prevRange.start || lStart > params.prevRange.end) continue;
        const amt = convertCurrencyAmount(
          l.attributes.amount,
          l.attributes.currency_code || r.code,
          r.code,
          params.ratesToPrimary,
          params.primaryCode,
        );
        seedAmount = seedAmount.plus(amt);
      }
    } else {
      let threeMonthTotal = new Decimal(0);
      for (const g of params.historyTx ?? []) {
        for (const s of g.attributes.transactions ?? []) {
          if (!splitBelongsToBudget(s, r.id, r.name)) continue;
          const ymd = splitDateYmd(s);
          if (ymd < params.threeMonthStart.slice(0, 10) || ymd > params.threeMonthEnd.slice(0, 10)) {
            continue;
          }
          const amt = convertSplitAmountToCurrency(
            s,
            r.code,
            params.ratesToPrimary,
            params.primaryCode,
          );
          threeMonthTotal = threeMonthTotal.plus(amt);
        }
      }
      if (threeMonthTotal.gt(0)) {
        seedAmount = threeMonthTotal.div(3).toDecimalPlaces(dec);
      }
    }

    if (seedAmount.gt(0)) {
      seeds.push({
        budgetId: r.id,
        budgetName: r.name,
        limitId: r.limitId ?? null,
        amount: seedAmount.toDecimalPlaces(dec),
        currencyCode: r.code,
        decimals: r.decimals,
      });
    }
  }

  return seeds;
}

export interface RolledUpCategorySlice {
  name: string;
  filterName: string;
  amount: Decimal;
  priorAmount: Decimal;
  deltaPct: number | null;
  percentage: number;
  dailyAvg: Decimal;
}

/**
 * Aggregates spending categories into either Parent rollups (`"Food : Groceries"` -> `"Food"`)
 * or normalized Sub-categories (`"Food › Groceries"`), attaching prior-period percentage deltas.
 */
export function rollupCategoriesHierarchy(params: {
  current: Array<{ name: string; amount: Decimal.Value }>;
  prior?: Array<{ name: string; amount: Decimal.Value }>;
  mode: "parent" | "sub";
  periodDays: number;
}): {
  categories: RolledUpCategorySlice[];
  totalSpend: Decimal;
  priorTotalSpend: Decimal;
  dailyAverage: Decimal;
} {
  const days = Math.max(1, params.periodDays);
  const toKeyAndMeta = (rawName: string): { key: string; displayName: string; filterName: string } => {
    const trimmed = rawName.trim() || "Uncategorized";
    if (trimmed === "Uncategorized") {
      return { key: "__uncategorized__", displayName: "Uncategorized", filterName: "Uncategorized" };
    }
    const parts = trimmed.split(/\s*:\s*/).map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) {
      return { key: "__uncategorized__", displayName: "Uncategorized", filterName: "Uncategorized" };
    }
    if (params.mode === "parent") {
      const parent = parts[0];
      return {
        key: parent.toLowerCase(),
        displayName: parent,
        filterName: parent,
      };
    }
    return {
      key: parts.join(" : ").toLowerCase(),
      displayName: parts.join(" › "),
      filterName: trimmed,
    };
  };

  const currentMap = new Map<string, { displayName: string; filterName: string; amount: Decimal }>();
  let totalSpend = new Decimal(0);

  for (const item of params.current) {
    let amt: Decimal;
    try {
      amt = new Decimal(item.amount || 0).abs();
    } catch {
      amt = new Decimal(0);
    }
    if (amt.isZero()) continue;
    const meta = toKeyAndMeta(item.name);
    totalSpend = totalSpend.plus(amt);
    const prev = currentMap.get(meta.key);
    if (prev) {
      prev.amount = prev.amount.plus(amt);
    } else {
      currentMap.set(meta.key, {
        displayName: meta.displayName,
        filterName: meta.filterName,
        amount: amt,
      });
    }
  }

  const priorMap = new Map<string, Decimal>();
  let priorTotalSpend = new Decimal(0);
  for (const item of params.prior ?? []) {
    let amt: Decimal;
    try {
      amt = new Decimal(item.amount || 0).abs();
    } catch {
      amt = new Decimal(0);
    }
    if (amt.isZero()) continue;
    const meta = toKeyAndMeta(item.name);
    priorTotalSpend = priorTotalSpend.plus(amt);
    priorMap.set(meta.key, (priorMap.get(meta.key) ?? new Decimal(0)).plus(amt));
  }

  const categories: RolledUpCategorySlice[] = [];
  for (const [key, data] of currentMap.entries()) {
    const priorAmount = priorMap.get(key) ?? new Decimal(0);
    const deltaPct = priorAmount.gt(0)
      ? data.amount.minus(priorAmount).div(priorAmount).mul(100).toDecimalPlaces(1).toNumber()
      : null;
    const percentage = totalSpend.gt(0)
      ? data.amount.div(totalSpend).mul(100).toDecimalPlaces(1).toNumber()
      : 0;
    const dailyAvg = data.amount.div(days).toDecimalPlaces(2);

    categories.push({
      name: data.displayName,
      filterName: data.filterName,
      amount: data.amount,
      priorAmount,
      deltaPct,
      percentage,
      dailyAvg,
    });
  }

  categories.sort((a, b) => b.amount.comparedTo(a.amount));

  return {
    categories,
    totalSpend,
    priorTotalSpend,
    dailyAverage: totalSpend.div(days).toDecimalPlaces(2),
  };
}

export interface FixedVsDiscretionaryResult {
  fixedTotal: Decimal;
  discretionaryTotal: Decimal;
  total: Decimal;
  fixedPct: number;
  discretionaryPct: number;
  fixedCount: number;
  discretionaryCount: number;
}

/**
 * Classifies period withdrawals into Committed (linked to a Bill or Recurring transaction)
 * vs Flexible / Discretionary spending, excluding loan principal / forgiveness splits.
 */
export function splitFixedVsDiscretionarySpend(params: {
  groups: Resource<TransactionGroup>[];
  bills?: Resource<Bill>[];
  recurrences?: Resource<Recurrence>[];
  toPrimary: (amt: string | number | Decimal, code?: string | null) => Decimal;
  selectedAccountIds?: string[];
  liabilityAccountIds?: ReadonlySet<string>;
}): FixedVsDiscretionaryResult {
  const billNames = new Set<string>();
  for (const b of params.bills ?? []) {
    if (b.attributes.active === false) continue;
    const n = (b.attributes.name || "").trim().toLowerCase();
    if (n) billNames.add(n);
  }

  const recurrenceMarkers = new Set<string>();
  for (const r of params.recurrences ?? []) {
    if (r.attributes.active === false) continue;
    if (r.attributes.type !== "withdrawal") continue;
    const title = (r.attributes.title || "").trim().toLowerCase();
    if (title) recurrenceMarkers.add(title);
    for (const tx of r.attributes.transactions ?? []) {
      const desc = (tx.description || "").trim().toLowerCase();
      const dest = (tx.destination_name || "").trim().toLowerCase();
      if (desc) recurrenceMarkers.add(desc);
      if (dest) recurrenceMarkers.add(dest);
    }
  }

  const accountSet =
    params.selectedAccountIds && params.selectedAccountIds.length > 0
      ? new Set(params.selectedAccountIds)
      : null;

  let fixedTotal = new Decimal(0);
  let discretionaryTotal = new Decimal(0);
  let fixedCount = 0;
  let discretionaryCount = 0;

  for (const g of params.groups) {
    for (const s of g.attributes.transactions ?? []) {
      if (s.type !== "withdrawal") continue;
      if (isLoanPrincipalOrForgivenessSplit(s, params.liabilityAccountIds)) continue;
      if (accountSet) {
        const srcOk = s.source_id && accountSet.has(String(s.source_id));
        const destOk = s.destination_id && accountSet.has(String(s.destination_id));
        if (!srcOk && !destOk) continue;
      }

      const amt = params.toPrimary(new Decimal(s.amount || 0).abs(), s.currency_code).abs();
      const hasBillRef =
        (s.bill_id !== undefined && s.bill_id !== null && String(s.bill_id).trim() !== "") ||
        Boolean(s.bill_name && s.bill_name.trim() !== "");

      const descNorm = (s.description || "").trim().toLowerCase();
      const destNorm = (s.destination_name || "").trim().toLowerCase();
      const billNorm = (s.bill_name || "").trim().toLowerCase();

      const isCommitted =
        hasBillRef ||
        (billNorm && billNames.has(billNorm)) ||
        (descNorm && (billNames.has(descNorm) || recurrenceMarkers.has(descNorm))) ||
        (destNorm && (billNames.has(destNorm) || recurrenceMarkers.has(destNorm)));

      if (isCommitted) {
        fixedTotal = fixedTotal.plus(amt);
        fixedCount++;
      } else {
        discretionaryTotal = discretionaryTotal.plus(amt);
        discretionaryCount++;
      }
    }
  }

  const total = fixedTotal.plus(discretionaryTotal);
  const fixedPct = total.gt(0)
    ? fixedTotal.div(total).mul(100).toDecimalPlaces(1).toNumber()
    : 0;
  const discretionaryPct = total.gt(0)
    ? new Decimal(100).minus(fixedPct).toDecimalPlaces(1).toNumber()
    : 0;

  return {
    fixedTotal,
    discretionaryTotal,
    total,
    fixedPct,
    discretionaryPct,
    fixedCount,
    discretionaryCount,
  };
}

export interface BudgetRebalanceTransfer {
  id: string;
  fromBudgetId: string;
  fromBudgetName: string;
  fromLimitId: string | null;
  fromOldLimit: Decimal;
  fromNewLimit: Decimal;
  toBudgetId: string;
  toBudgetName: string;
  toLimitId: string | null;
  toOldLimit: Decimal;
  toNewLimit: Decimal;
  amount: Decimal;
  currencyCode: string;
  decimals: number;
}

export interface BudgetRebalancePlan {
  transfers: BudgetRebalanceTransfer[];
  overspentCount: number;
  totalDeficit: Decimal;
  totalCovered: Decimal;
  remainingDeficit: Decimal;
}

/**
 * Generates an automatic same-currency limit rebalance plan pairing overspent active budgets
 * (`limit > 0 && left < 0`) with under-spent donor budgets (`limit > 0 && left > 0`, largest cushion first).
 */
export function computeBudgetRebalancePlan(rows: BudgetPeriodRow[]): BudgetRebalancePlan {
  const deficits = rows
    .filter((r) => r.active !== false && r.limit.gt(0) && r.left.lt(0))
    .map((r) => ({
      row: r,
      code: (r.code || "USD").trim().toUpperCase(),
      decimals: r.decimals ?? 2,
      needed: r.left.abs(),
      currentLimit: r.limit,
    }))
    .sort((a, b) => b.needed.comparedTo(a.needed));

  const donors = rows
    .filter((r) => r.active !== false && r.limit.gt(0) && r.left.gt(0))
    .map((r) => ({
      row: r,
      code: (r.code || "USD").trim().toUpperCase(),
      decimals: r.decimals ?? 2,
      surplus: r.left,
      currentLimit: r.limit,
    }))
    .sort((a, b) => b.surplus.comparedTo(a.surplus));

  const totalDeficit = deficits.reduce((s, d) => s.plus(d.needed), new Decimal(0));
  const transfers: BudgetRebalanceTransfer[] = [];
  let totalCovered = new Decimal(0);

  for (const def of deficits) {
    let stillNeeded = def.needed;
    const matchingDonors = donors.filter((d) => d.code === def.code && d.surplus.gt(0));
    matchingDonors.sort((a, b) => b.surplus.comparedTo(a.surplus));

    for (const donor of matchingDonors) {
      if (stillNeeded.lte(0)) break;
      const move = Decimal.min(stillNeeded, donor.surplus).toDecimalPlaces(def.decimals);
      if (move.lte(0)) continue;

      const fromOld = donor.currentLimit;
      const fromNew = fromOld.minus(move).toDecimalPlaces(def.decimals);
      const toOld = def.currentLimit;
      const toNew = toOld.plus(move).toDecimalPlaces(def.decimals);

      donor.surplus = donor.surplus.minus(move);
      donor.currentLimit = fromNew;
      def.currentLimit = toNew;
      stillNeeded = stillNeeded.minus(move);
      totalCovered = totalCovered.plus(move);

      transfers.push({
        id: `${donor.row.id}->${def.row.id}`,
        fromBudgetId: donor.row.id,
        fromBudgetName: donor.row.name,
        fromLimitId: donor.row.limitId ?? null,
        fromOldLimit: fromOld,
        fromNewLimit: fromNew,
        toBudgetId: def.row.id,
        toBudgetName: def.row.name,
        toLimitId: def.row.limitId ?? null,
        toOldLimit: toOld,
        toNewLimit: toNew,
        amount: move,
        currencyCode: def.code,
        decimals: def.decimals,
      });
    }
  }

  return {
    transfers,
    overspentCount: deficits.length,
    totalDeficit,
    totalCovered,
    remainingDeficit: Decimal.max(0, totalDeficit.minus(totalCovered)),
  };
}

