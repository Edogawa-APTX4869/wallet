import Decimal from "decimal.js";
import type { Bill, Resource, TransactionGroup } from "@/lib/firefly/types";
import { buildNewTransactionUrlForBill } from "@/lib/bill-automation";
import { computeBudgetPace, isLoanPrincipalOrForgivenessSplit } from "@/lib/budget-analytics";
import { extractLocalDate, formatMoney } from "@/lib/utils";

export interface PiggyMilestoneSummary {
  pct: number;
  remaining: Decimal;
  milestones: Array<{ threshold: number; reached: boolean }>;
  nextMilestone: number | null;
  reachedCount: number;
  isComplete: boolean;
  monthlyNeeded: Decimal | null;
}

const MILESTONE_STEPS = [25, 50, 75, 100] as const;

/** Computes milestone progress (25/50/75/100%), remaining amount, and optional monthly pace needed. */
export function computePiggyMilestones(
  currentRaw: Decimal.Value | null | undefined,
  targetRaw: Decimal.Value | null | undefined,
  targetDate?: string | null,
  todayIso?: string,
): PiggyMilestoneSummary {
  let current = new Decimal(0);
  let target = new Decimal(0);
  try {
    current = Decimal.max(0, new Decimal(currentRaw || 0));
  } catch {
    current = new Decimal(0);
  }
  try {
    target = Decimal.max(0, new Decimal(targetRaw || 0));
  } catch {
    target = new Decimal(0);
  }

  const pct = target.gt(0) ? Math.min(100, Math.round(current.div(target).mul(100).toNumber())) : 0;
  const remaining = Decimal.max(0, target.minus(current));
  const milestones = MILESTONE_STEPS.map((threshold) => ({
    threshold,
    reached: target.gt(0) && pct >= threshold,
  }));
  const nextMilestone = milestones.find((m) => !m.reached)?.threshold ?? null;
  const reachedCount = milestones.filter((m) => m.reached).length;
  const isComplete = target.gt(0) && current.gte(target);

  let monthlyNeeded: Decimal | null = null;
  if (targetDate && remaining.gt(0)) {
    const cleanTarget = targetDate.slice(0, 10);
    const cleanToday = (todayIso || new Date().toISOString().slice(0, 10)).slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(cleanTarget) && cleanTarget > cleanToday) {
      const tMs = Date.parse(`${cleanTarget}T00:00:00Z`);
      const nowMs = Date.parse(`${cleanToday}T00:00:00Z`);
      const daysLeft = Math.max(1, Math.round((tMs - nowMs) / 86_400_000));
      const monthsLeft = Math.max(1, daysLeft / 30.4375);
      monthlyNeeded = remaining.div(monthsLeft);
    }
  }

  return {
    pct,
    remaining,
    milestones,
    nextMilestone,
    reachedCount,
    isComplete,
    monthlyNeeded,
  };
}

export interface PiggyQuickPreset {
  label: string;
  amount: string;
  isFillGoal?: boolean;
}

/** Builds 1-tap quick top-up presets for a piggy bank card. */
export function computePiggyQuickPresets(
  currentRaw: Decimal.Value | null | undefined,
  targetRaw: Decimal.Value | null | undefined,
  decimals = 2,
): PiggyQuickPreset[] {
  const { remaining } = computePiggyMilestones(currentRaw, targetRaw);
  const baseSteps = [5, 10, 25, 50];
  const presets: PiggyQuickPreset[] = baseSteps.map((n) => ({
    label: `+${n}`,
    amount: String(n),
  }));

  if (remaining.gt(0) && !baseSteps.some((n) => remaining.eq(n))) {
    presets.push({
      label: "Fill goal",
      amount: remaining.toFixed(decimals),
      isFillGoal: true,
    });
  }
  return presets;
}

export interface BudgetAlertPaceContext {
  rangeStart: string;
  rangeEnd: string;
  todayIso: string;
}

export interface BudgetAlertItem {
  id: string;
  name: string;
  spent: number;
  limit: number;
  code: string;
  decimals?: number;
  pct: number;
  overAmount: number;
  severity: "over" | "warning" | "pace";
  projectedEndSpend?: number | null;
  projectedOverAmount?: number;
  daysUntilExhausted?: number | null;
  safeDailySpend?: number | null;
}

const ALERT_SEVERITY_ORDER: Record<BudgetAlertItem["severity"], number> = {
  over: 0,
  warning: 1,
  pace: 2,
};

/**
 * Extracts budgets that are over 100%, >= 90% of their limit, or (when `paceContext` is provided)
 * pacing >10% over limit after at least 3 elapsed days, sorted most urgent first.
 */
export function computeBudgetAlerts(
  rows: Array<{ id: string; name: string; spent: number; limit: number; code: string; decimals?: number }>,
  paceContext?: BudgetAlertPaceContext,
): BudgetAlertItem[] {
  const alerts: BudgetAlertItem[] = [];
  for (const b of rows) {
    if (!(b.limit > 0)) continue;
    const pct = Math.round((b.spent / b.limit) * 100);

    const pace = paceContext
      ? computeBudgetPace({
          spent: b.spent,
          limit: b.limit,
          rangeStart: paceContext.rangeStart,
          rangeEnd: paceContext.rangeEnd,
          todayIso: paceContext.todayIso,
        })
      : null;

    const paceFields = pace
      ? {
          projectedEndSpend: pace.projectedEndSpend ? pace.projectedEndSpend.toDecimalPlaces(2).toNumber() : null,
          projectedOverAmount: pace.projectedOverAmount.toDecimalPlaces(2).toNumber(),
          daysUntilExhausted: pace.daysUntilExhausted,
          safeDailySpend:
            pace.remainingDays > 0
              ? Math.max(0, (b.limit - b.spent) / pace.remainingDays)
              : 0,
        }
      : {};

    if (b.spent > b.limit) {
      alerts.push({
        ...b,
        pct,
        overAmount: b.spent - b.limit,
        severity: "over",
        ...paceFields,
      });
    } else if (pct >= 90) {
      alerts.push({
        ...b,
        pct,
        overAmount: 0,
        severity: "warning",
        ...paceFields,
      });
    } else if (
      pace &&
      pace.elapsedDays >= 3 &&
      pace.remainingDays > 0 &&
      pace.projectedEndSpend &&
      pace.projectedEndSpend.gt(new Decimal(b.limit).mul(1.1))
    ) {
      alerts.push({
        ...b,
        pct,
        overAmount: 0,
        severity: "pace",
        ...paceFields,
      });
    }
  }
  return alerts.sort((a, b) => {
    if (a.severity !== b.severity) {
      return ALERT_SEVERITY_ORDER[a.severity] - ALERT_SEVERITY_ORDER[b.severity];
    }
    if (a.severity === "pace") {
      return (b.projectedOverAmount ?? 0) - (a.projectedOverAmount ?? 0);
    }
    return b.pct - a.pct;
  });
}

export interface MonthOverMonthComparison {
  currentLabel: string;
  previousLabel: string;
  incomeDelta: number;
  incomeDeltaPct: number | null;
  expenseDelta: number;
  expenseDeltaPct: number | null;
}

/** Compares the last two months in the 6-month cashflow series. */
export function computeMonthOverMonthComparison(
  barData: Array<{ name: string; Income: number; Expense: number }>,
): MonthOverMonthComparison | null {
  if (barData.length < 2) return null;
  const prev = barData[barData.length - 2];
  const curr = barData[barData.length - 1];
  const incomeDelta = curr.Income - prev.Income;
  const expenseDelta = curr.Expense - prev.Expense;
  const incomeDeltaPct =
    prev.Income > 0 ? Math.round((incomeDelta / prev.Income) * 100) : null;
  const expenseDeltaPct =
    prev.Expense > 0 ? Math.round((expenseDelta / prev.Expense) * 100) : null;

  return {
    currentLabel: curr.name,
    previousLabel: prev.name,
    incomeDelta,
    incomeDeltaPct,
    expenseDelta,
    expenseDeltaPct,
  };
}

export interface DueSoonBillItem {
  id: string;
  name: string;
  dueDate: string;
  daysUntilDue: number;
  expectedAmount: string;
  currencyCode: string;
  currencyDecimals: number;
  currencySymbol?: string | null;
  payHref: string;
}

/**
 * Extracts active unpaid bills that are overdue (up to 14 days) or due within `windowDays`,
 * sorted earliest due date first, with prefilled `/new` payment URLs.
 */
export function computeDueSoonBills(
  bills: Resource<Bill>[],
  todayIso: string,
  windowDays = 7,
  defaultSourceAccountId?: string,
): DueSoonBillItem[] {
  const cleanToday = (todayIso || "").slice(0, 10);
  const todayMs = Date.parse(`${cleanToday}T00:00:00Z`);
  if (!Number.isFinite(todayMs) || !bills.length) return [];

  const out: DueSoonBillItem[] = [];
  for (const b of bills) {
    const a = b.attributes;
    if (a.active === false) continue;
    if ((a.paid_dates?.length ?? 0) > 0) continue;

    const rawDue = (a.next_expected_match || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDue)) continue;
    const dueMs = Date.parse(`${rawDue}T00:00:00Z`);
    if (!Number.isFinite(dueMs)) continue;

    const daysUntilDue = Math.round((dueMs - todayMs) / 86_400_000);
    if (daysUntilDue < -14 || daysUntilDue > windowDays) continue;

    const decimals = a.currency_decimal_places ?? 2;
    const expectedAmount = new Decimal(a.amount_min || 0)
      .plus(a.amount_max || 0)
      .div(2)
      .toFixed(decimals);

    out.push({
      id: b.id,
      name: a.name,
      dueDate: rawDue,
      daysUntilDue,
      expectedAmount,
      currencyCode: a.currency_code || "USD",
      currencyDecimals: decimals,
      currencySymbol: a.currency_symbol,
      payHref: buildNewTransactionUrlForBill({
        billId: b.id,
        billName: a.name,
        amount: expectedAmount,
        currencyCode: a.currency_code,
        sourceId: defaultSourceAccountId,
      }),
    });
  }

  return out.sort((x, y) => {
    if (x.daysUntilDue !== y.daysUntilDue) return x.daysUntilDue - y.daysUntilDue;
    return x.name.localeCompare(y.name);
  });
}

// ============================================================================
// SPENDING ANOMALY DETECTOR (Category Spikes, Merchant Price Creep, Outliers)
// ============================================================================

export type SpendingAnomalyKind = "category_spike" | "price_creep" | "outlier_tx";

export interface SpendingAnomaly {
  id: string;
  kind: SpendingAnomalyKind;
  severity: "high" | "medium";
  title: string;
  detail: string;
  amount: Decimal;
  baselineAmount: Decimal;
  deltaPct: number;
  href: string;
}

function splitYmd(raw?: string | null): string {
  const s = (raw ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return extractLocalDate(s);
}

/**
 * Compares active-period withdrawals against a trailing 90-day baseline to detect:
 * 1. Category spending spikes (>= 1.5x baseline daily rate & >= 5% of total period spend)
 * 2. Recurring merchant price creep (consistent baseline payee with CV <= 0.25 jumping >= +10%)
 * 3. Single-transaction outliers (>= 2x category baseline mean & >= 10% of total period spend)
 */
export function detectSpendingAnomalies(params: {
  currentGroups: Resource<TransactionGroup>[];
  baselineGroups: Resource<TransactionGroup>[];
  currentDays: number;
  baselineDays: number;
  startDate: string;
  endDate: string;
  toPrimary: (amount: string | number | Decimal, code?: string | null) => Decimal;
  selectedAccountIds?: string[];
  liabilityAccountIds?: ReadonlySet<string>;
  maxItems?: number;
}): SpendingAnomaly[] {
  const {
    currentGroups,
    baselineGroups,
    startDate,
    endDate,
    toPrimary,
    selectedAccountIds = [],
    liabilityAccountIds,
    maxItems = 6,
  } = params;

  const curDays = Math.max(1, params.currentDays);
  const baseDays = Math.max(1, params.baselineDays);
  const accSet = selectedAccountIds.length > 0 ? new Set(selectedAccountIds) : null;

  const extractWithdrawals = (groups: Resource<TransactionGroup>[]) => {
    const list: Array<{
      id: string;
      date: string;
      description: string;
      payee: string;
      category: string;
      amount: Decimal;
    }> = [];
    for (const g of groups) {
      for (let i = 0; i < (g.attributes.transactions?.length ?? 0); i++) {
        const s = g.attributes.transactions[i];
        if (s.type !== "withdrawal") continue;
        if (isLoanPrincipalOrForgivenessSplit(s, liabilityAccountIds)) continue;
        if (accSet) {
          const srcOk = s.source_id && accSet.has(String(s.source_id));
          const destOk = s.destination_id && accSet.has(String(s.destination_id));
          if (!srcOk && !destOk) continue;
        }
        const amt = toPrimary(new Decimal(s.amount || 0).abs(), s.currency_code).abs();
        if (amt.lte(0)) continue;
        list.push({
          id: `${g.id}-${i}`,
          date: splitYmd(s.date),
          description: (s.description || "").trim() || (s.destination_name || "").trim() || "Expense",
          payee: (s.destination_name || "").trim(),
          category: (s.category_name || "").trim() || "Uncategorized",
          amount: amt,
        });
      }
    }
    return list;
  };

  const currentItems = extractWithdrawals(currentGroups);
  const baselineItems = extractWithdrawals(baselineGroups);
  if (currentItems.length === 0 || baselineItems.length === 0) return [];

  let totalCurrentSpend = new Decimal(0);
  const curByCat = new Map<string, { total: Decimal; count: number }>();
  const curByPayee = new Map<string, Decimal[]>();

  for (const item of currentItems) {
    totalCurrentSpend = totalCurrentSpend.plus(item.amount);
    const c = curByCat.get(item.category) ?? { total: new Decimal(0), count: 0 };
    c.total = c.total.plus(item.amount);
    c.count++;
    curByCat.set(item.category, c);

    if (item.payee) {
      const arr = curByPayee.get(item.payee) ?? [];
      arr.push(item.amount);
      curByPayee.set(item.payee, arr);
    }
  }

  const baseByCat = new Map<string, Decimal[]>();
  const baseByPayee = new Map<string, Decimal[]>();
  for (const item of baselineItems) {
    const arr = baseByCat.get(item.category) ?? [];
    arr.push(item.amount);
    baseByCat.set(item.category, arr);

    if (item.payee) {
      const pArr = baseByPayee.get(item.payee) ?? [];
      pArr.push(item.amount);
      baseByPayee.set(item.payee, pArr);
    }
  }

  const anomalies: SpendingAnomaly[] = [];

  // 1. Category spending spikes (normalized by period length)
  for (const [cat, cur] of curByCat.entries()) {
    const baseArr = baseByCat.get(cat);
    if (!baseArr || baseArr.length < 2) continue;
    const share = totalCurrentSpend.gt(0) ? cur.total.div(totalCurrentSpend).toNumber() : 0;
    if (share < 0.05) continue;

    const baseTotal = baseArr.reduce((s, x) => s.plus(x), new Decimal(0));
    const expectedForPeriod = baseTotal.div(baseDays).mul(curDays);
    if (expectedForPeriod.lte(0)) continue;

    const ratio = cur.total.div(expectedForPeriod).toNumber();
    if (ratio >= 1.5) {
      const deltaPct = Math.round((ratio - 1) * 100);
      const catParam = cat === "Uncategorized" ? "__none__" : cat;
      anomalies.push({
        id: `spike-${cat}`,
        kind: "category_spike",
        severity: ratio >= 2.0 ? "high" : "medium",
        title: `${cat.replace(/\s*:\s*/g, " › ")} spike (${ratio.toFixed(1)}× baseline)`,
        detail: `+${deltaPct}% above your trailing daily average across ${cur.count} txn${cur.count === 1 ? "" : "s"}.`,
        amount: cur.total,
        baselineAmount: expectedForPeriod,
        deltaPct,
        href: `/transactions?type=withdrawal&category=${encodeURIComponent(catParam)}&dateAfter=${encodeURIComponent(startDate)}&dateBefore=${encodeURIComponent(endDate)}`,
      });
    }
  }

  // 2. Merchant price creep (low-variance recurring payees jumping >= 10%)
  for (const [payee, curAmounts] of curByPayee.entries()) {
    const baseAmounts = baseByPayee.get(payee);
    if (!baseAmounts || baseAmounts.length < 2) continue;

    const baseMean = baseAmounts.reduce((s, x) => s.plus(x), new Decimal(0)).div(baseAmounts.length);
    if (baseMean.lte(0)) continue;

    // Require consistent baseline charges (CV <= 0.25) to avoid variable-cart merchants like supermarkets
    const variance =
      baseAmounts.reduce((s, x) => s + Math.pow(x.minus(baseMean).toNumber(), 2), 0) /
      baseAmounts.length;
    const cv = Math.sqrt(variance) / baseMean.toNumber();
    if (cv > 0.25) continue;

    const curMean = curAmounts.reduce((s, x) => s.plus(x), new Decimal(0)).div(curAmounts.length);
    const ratio = curMean.div(baseMean).toNumber();
    if (ratio >= 1.1) {
      const deltaPct = Math.round((ratio - 1) * 100);
      anomalies.push({
        id: `creep-${payee}`,
        kind: "price_creep",
        severity: deltaPct >= 25 ? "high" : "medium",
        title: `${payee} price creep (+${deltaPct}%)`,
        detail: `Avg charge rose vs ${baseAmounts.length} prior charges.`,
        amount: curMean,
        baselineAmount: baseMean,
        deltaPct,
        href: `/transactions?type=withdrawal&payee=${encodeURIComponent(payee)}&dateAfter=${encodeURIComponent(startDate)}&dateBefore=${encodeURIComponent(endDate)}`,
      });
    }
  }

  // 3. Outlier single transactions (>= 2x category baseline mean ticket)
  for (const item of currentItems) {
    const baseArr = baseByCat.get(item.category);
    if (!baseArr || baseArr.length < 3) continue;
    const share = totalCurrentSpend.gt(0) ? item.amount.div(totalCurrentSpend).toNumber() : 0;
    if (share < 0.1) continue;

    const baseMean = baseArr.reduce((s, x) => s.plus(x), new Decimal(0)).div(baseArr.length);
    if (baseMean.lte(0)) continue;

    const ratio = item.amount.div(baseMean).toNumber();
    if (ratio >= 2.0) {
      const deltaPct = Math.round((ratio - 1) * 100);
      const q = item.payee || item.description;
      anomalies.push({
        id: `outlier-${item.id}`,
        kind: "outlier_tx",
        severity: ratio >= 3.0 ? "high" : "medium",
        title: `Unusual expense: ${item.description}`,
        detail: `${ratio.toFixed(1)}× typical ${item.category.replace(/\s*:\s*/g, " › ")} charge (${item.date}).`,
        amount: item.amount,
        baselineAmount: baseMean,
        deltaPct,
        href: `/transactions?type=withdrawal&query=${encodeURIComponent(q)}&dateAfter=${encodeURIComponent(startDate)}&dateBefore=${encodeURIComponent(endDate)}`,
      });
    }
  }

  const kindPriority: Record<SpendingAnomalyKind, number> = {
    price_creep: 0,
    category_spike: 1,
    outlier_tx: 2,
  };

  return anomalies
    .sort((a, b) => {
      if (a.severity !== b.severity) return a.severity === "high" ? -1 : 1;
      if (b.deltaPct !== a.deltaPct) return b.deltaPct - a.deltaPct;
      return kindPriority[a.kind] - kindPriority[b.kind];
    })
    .slice(0, maxItems);
}

// ============================================================================
// WEEKDAY VS WEEKEND & DAY-OF-MONTH SPENDING RHYTHM
// ============================================================================

export interface WeekdaySpendBucket {
  dayIndex: number; // 0 = Mon .. 6 = Sun
  label: string;
  total: Decimal;
  count: number;
  avgPerTx: Decimal;
  sharePct: number;
  isWeekend: boolean;
  isPeak: boolean;
}

export interface DayOfMonthSpendBucket {
  day: number; // 1..31
  total: Decimal;
  count: number;
  isPeak: boolean;
}

export interface WeekdaySpendPatternResult {
  byWeekday: WeekdaySpendBucket[];
  byDayOfMonth: DayOfMonthSpendBucket[];
  totalSpend: Decimal;
  weekdayTotal: Decimal;
  weekendTotal: Decimal;
  weekdayAvgPerDay: Decimal;
  weekendAvgPerDay: Decimal;
  weekendPremiumPct: number | null;
  peakWeekday: WeekdaySpendBucket | null;
  earlyMonthPct: number; // days 1-10
  midMonthPct: number; // days 11-20
  lateMonthPct: number; // days 21-31
}

const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/**
 * Analyzes non-loan withdrawals by day of week (Mon–Sun) and day of month (1–31),
 * contrasting weekday vs weekend average daily burn.
 */
export function computeWeekdaySpendPattern(params: {
  groups: Resource<TransactionGroup>[];
  toPrimary: (amount: string | number | Decimal, code?: string | null) => Decimal;
  selectedAccountIds?: string[];
  liabilityAccountIds?: ReadonlySet<string>;
}): WeekdaySpendPatternResult {
  const { groups, toPrimary, selectedAccountIds = [], liabilityAccountIds } = params;
  const accSet = selectedAccountIds.length > 0 ? new Set(selectedAccountIds) : null;

  const weekdayTotals = Array.from({ length: 7 }, () => ({ total: new Decimal(0), count: 0 }));
  const domTotals = Array.from({ length: 31 }, () => ({ total: new Decimal(0), count: 0 }));
  let totalSpend = new Decimal(0);

  for (const g of groups) {
    for (const s of g.attributes.transactions ?? []) {
      if (s.type !== "withdrawal") continue;
      if (isLoanPrincipalOrForgivenessSplit(s, liabilityAccountIds)) continue;
      if (accSet) {
        const srcOk = s.source_id && accSet.has(String(s.source_id));
        const destOk = s.destination_id && accSet.has(String(s.destination_id));
        if (!srcOk && !destOk) continue;
      }

      const ymd = splitYmd(s.date);
      const match = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!match) continue;
      const y = Number(match[1]);
      const m = Number(match[2]);
      const d = Number(match[3]);
      const dt = new Date(Date.UTC(y, m - 1, d));
      const utcDow = dt.getUTCDay(); // 0 = Sun, 1 = Mon .. 6 = Sat
      const monIdx = (utcDow + 6) % 7; // 0 = Mon .. 5 = Sat, 6 = Sun

      const amt = toPrimary(new Decimal(s.amount || 0).abs(), s.currency_code).abs();
      if (amt.lte(0)) continue;

      totalSpend = totalSpend.plus(amt);
      weekdayTotals[monIdx].total = weekdayTotals[monIdx].total.plus(amt);
      weekdayTotals[monIdx].count++;

      if (d >= 1 && d <= 31) {
        domTotals[d - 1].total = domTotals[d - 1].total.plus(amt);
        domTotals[d - 1].count++;
      }
    }
  }

  let peakWdIdx = -1;
  let peakWdAmt = new Decimal(0);
  weekdayTotals.forEach((w, idx) => {
    if (w.total.gt(peakWdAmt)) {
      peakWdAmt = w.total;
      peakWdIdx = idx;
    }
  });

  const byWeekday: WeekdaySpendBucket[] = weekdayTotals.map((w, idx) => ({
    dayIndex: idx,
    label: WEEKDAY_LABELS[idx],
    total: w.total,
    count: w.count,
    avgPerTx: w.count > 0 ? w.total.div(w.count) : new Decimal(0),
    sharePct: totalSpend.gt(0) ? w.total.div(totalSpend).mul(100).toDecimalPlaces(1).toNumber() : 0,
    isWeekend: idx >= 5,
    isPeak: idx === peakWdIdx && peakWdAmt.gt(0),
  }));

  let peakDomIdx = -1;
  let peakDomAmt = new Decimal(0);
  domTotals.forEach((d, idx) => {
    if (d.total.gt(peakDomAmt)) {
      peakDomAmt = d.total;
      peakDomIdx = idx;
    }
  });

  const byDayOfMonth: DayOfMonthSpendBucket[] = domTotals.map((d, idx) => ({
    day: idx + 1,
    total: d.total,
    count: d.count,
    isPeak: idx === peakDomIdx && peakDomAmt.gt(0),
  }));

  const weekdayTotal = byWeekday
    .filter((w) => !w.isWeekend)
    .reduce((s, w) => s.plus(w.total), new Decimal(0));
  const weekendTotal = byWeekday
    .filter((w) => w.isWeekend)
    .reduce((s, w) => s.plus(w.total), new Decimal(0));

  const weekdayAvgPerDay = weekdayTotal.div(5);
  const weekendAvgPerDay = weekendTotal.div(2);
  const weekendPremiumPct = weekdayAvgPerDay.gt(0)
    ? weekendAvgPerDay.minus(weekdayAvgPerDay).div(weekdayAvgPerDay).mul(100).toDecimalPlaces(0).toNumber()
    : null;

  const earlyTotal = domTotals.slice(0, 10).reduce((s, d) => s.plus(d.total), new Decimal(0));
  const midTotal = domTotals.slice(10, 20).reduce((s, d) => s.plus(d.total), new Decimal(0));
  const lateTotal = domTotals.slice(20, 31).reduce((s, d) => s.plus(d.total), new Decimal(0));

  const pctOf = (part: Decimal) =>
    totalSpend.gt(0) ? part.div(totalSpend).mul(100).toDecimalPlaces(0).toNumber() : 0;

  return {
    byWeekday,
    byDayOfMonth,
    totalSpend,
    weekdayTotal,
    weekendTotal,
    weekdayAvgPerDay,
    weekendAvgPerDay,
    weekendPremiumPct,
    peakWeekday: peakWdIdx >= 0 ? byWeekday[peakWdIdx] : null,
    earlyMonthPct: pctOf(earlyTotal),
    midMonthPct: pctOf(midTotal),
    lateMonthPct: pctOf(lateTotal),
  };
}

// ============================================================================
// DASHBOARD SMART DIGEST SYNTHESIZER
// ============================================================================

export interface SmartDigestItem {
  id: string;
  tone: "danger" | "warning" | "success" | "primary";
  label: string;
  headline: string;
  subtext: string;
  href: string;
  icon: "runway" | "budget" | "outlook" | "trend";
}

/**
 * Distills 2-4 concise, prioritized financial insights for the Dashboard Smart Digest card
 * from already-loaded dashboard metrics, each deep-linking to the exact Reports tab.
 */
export function buildSmartDigestItems(params: {
  liquidBalance: Decimal;
  barData: Array<{ name: string; Income: number; Expense: number }>;
  budgetAlerts: BudgetAlertItem[];
  dueSoonBills: DueSoonBillItem[];
  primaryCode: string;
  primaryDecimals: number;
  toPrimary?: (amount: string | number | Decimal, code?: string | null) => Decimal;
}): SmartDigestItem[] {
  const {
    liquidBalance,
    barData,
    budgetAlerts,
    dueSoonBills,
    primaryCode,
    primaryDecimals,
    toPrimary,
  } = params;
  const items: SmartDigestItem[] = [];

  // 1. Emergency Runway (liquid balance / trailing 3-month average expense)
  const trailingExpenses = barData
    .slice(-3)
    .map((m) => m.Expense)
    .filter((v) => v > 0);
  if (trailingExpenses.length > 0 && liquidBalance.gt(0)) {
    const avgMonthlyExp = trailingExpenses.reduce((a, b) => a + b, 0) / trailingExpenses.length;
    if (avgMonthlyExp > 0) {
      const months = Math.round((liquidBalance.toNumber() / avgMonthlyExp) * 10) / 10;
      const tone: SmartDigestItem["tone"] =
        months >= 6 ? "success" : months >= 3 ? "warning" : "danger";
      items.push({
        id: "digest-runway",
        tone,
        label: "Emergency Runway",
        headline: `${months.toFixed(1)} mo of expenses`,
        subtext: `Based on ~${formatMoney(avgMonthlyExp, primaryCode, primaryDecimals)}/mo avg spend`,
        href: "/reports?tab=cash-flow",
        icon: "runway",
      });
    }
  }

  // 2. Budget Pace & Over-Limit Alerts
  if (budgetAlerts.length > 0) {
    const overCount = budgetAlerts.filter((a) => a.severity === "over").length;
    const paceCount = budgetAlerts.filter((a) => a.severity === "pace").length;
    const top = budgetAlerts[0];
    const tone: SmartDigestItem["tone"] = overCount > 0 ? "danger" : "warning";
    const headline =
      overCount > 0
        ? `${overCount} budget${overCount === 1 ? "" : "s"} over limit`
        : paceCount > 0
          ? `${paceCount} budget${paceCount === 1 ? "" : "s"} pacing over`
          : `${budgetAlerts.length} budget${budgetAlerts.length === 1 ? "" : "s"} near limit`;
    const subtext =
      top.severity === "pace" && top.daysUntilExhausted !== undefined && top.daysUntilExhausted !== null
        ? `${top.name} at ${top.pct}% · exhausts in ~${top.daysUntilExhausted}d`
        : `${top.name} is at ${top.pct}% of limit`;
    items.push({
      id: "digest-budgets",
      tone,
      label: "Budget Health",
      headline,
      subtext,
      href: "/reports?tab=budgets",
      icon: "budget",
    });
  } else {
    items.push({
      id: "digest-budgets-ok",
      tone: "success",
      label: "Budget Health",
      headline: "All budgets on pace",
      subtext: "No categories over limit or burning ahead of schedule",
      href: "/reports?tab=budgets",
      icon: "budget",
    });
  }

  // 3. Upcoming Cash Obligations / Outlook
  if (dueSoonBills.length > 0) {
    let totalDuePrimary = new Decimal(0);
    for (const b of dueSoonBills) {
      const amt = new Decimal(b.expectedAmount || 0);
      totalDuePrimary = totalDuePrimary.plus(toPrimary ? toPrimary(amt, b.currencyCode) : amt);
    }
    const overdueCount = dueSoonBills.filter((b) => b.daysUntilDue < 0).length;
    const projectedAfterBills = liquidBalance.minus(totalDuePrimary);
    const tone: SmartDigestItem["tone"] =
      overdueCount > 0 || projectedAfterBills.isNegative() ? "danger" : "warning";
    items.push({
      id: "digest-outlook",
      tone,
      label: "Cash Outlook",
      headline: `${dueSoonBills.length} bill${dueSoonBills.length === 1 ? "" : "s"} due (${formatMoney(totalDuePrimary.toFixed(primaryDecimals), primaryCode, primaryDecimals)})`,
      subtext:
        overdueCount > 0
          ? `${overdueCount} overdue · next: ${dueSoonBills[0].name}`
          : `Next up: ${dueSoonBills[0].name} on ${dueSoonBills[0].dueDate}`,
      href: "/reports?tab=outlook",
      icon: "outlook",
    });
  }

  // 4. Month-over-Month Spending Shift
  const mom = computeMonthOverMonthComparison(barData);
  if (mom && mom.expenseDeltaPct !== null) {
    const up = mom.expenseDeltaPct > 0;
    const tone: SmartDigestItem["tone"] =
      mom.expenseDeltaPct >= 15 ? "danger" : mom.expenseDeltaPct <= -10 ? "success" : "primary";
    items.push({
      id: "digest-mom",
      tone,
      label: "Spending Trend",
      headline: `Spend ${up ? "+" : ""}${mom.expenseDeltaPct}% vs ${mom.previousLabel}`,
      subtext: `${up ? "+" : ""}${formatMoney(mom.expenseDelta, primaryCode, primaryDecimals)} in ${mom.currentLabel}`,
      href: "/reports?tab=spending",
      icon: "trend",
    });
  }

  return items.slice(0, 4);
}

// ============================================================================
// PIGGY BANKS PORTFOLIO SUMMARY & AUTO-DISTRIBUTION
// ============================================================================

export interface PiggyAccountAllocation {
  accountId: string;
  accountName: string;
  currencyCode: string;
  decimals: number;
  accountBalance: Decimal;
  allocatedTotal: Decimal;
  freeBalance: Decimal;
  isOverAllocated: boolean;
}

export interface PiggyPortfolioSummary {
  totalSavedPrimary: Decimal;
  totalTargetPrimary: Decimal;
  totalRemainingPrimary: Decimal;
  overallPct: number;
  completedCount: number;
  activeGoalCount: number;
  allocationByAccountId: Record<string, PiggyAccountAllocation>;
  overAllocatedAccounts: PiggyAccountAllocation[];
}

/**
 * Summarizes all piggy bank goals in primary currency and checks per-account allocation
 * so users immediately see free unallocated cash and over-allocation warnings.
 */
export function computePiggyPortfolioSummary(params: {
  piggies: Resource<{
    name: string;
    account_id?: string | null;
    account_name?: string | null;
    current_amount?: string | null;
    target_amount?: string | null;
    currency_code?: string | null;
    currency_decimal_places?: number | null;
  }>[];
  accounts: Resource<{
    name: string;
    current_balance?: string | null;
    currency_code?: string | null;
    currency_decimal_places?: number | null;
  }>[];
  toPrimary: (amount: string | number | Decimal, code?: string | null) => Decimal;
}): PiggyPortfolioSummary {
  const { piggies, accounts, toPrimary } = params;
  let totalSavedPrimary = new Decimal(0);
  let totalTargetPrimary = new Decimal(0);
  let completedCount = 0;

  const accountMap = new Map(accounts.map((a) => [String(a.id), a]));
  const allocMap = new Map<string, PiggyAccountAllocation>();

  for (const p of piggies) {
    const a = p.attributes;
    const saved = Decimal.max(0, new Decimal(a.current_amount || 0));
    const target = Decimal.max(0, new Decimal(a.target_amount || 0));
    const code = a.currency_code || "USD";
    const decimals = a.currency_decimal_places ?? 2;

    totalSavedPrimary = totalSavedPrimary.plus(toPrimary(saved, code));
    totalTargetPrimary = totalTargetPrimary.plus(toPrimary(target, code));
    if (target.gt(0) && saved.gte(target)) completedCount++;

    const accId = a.account_id ? String(a.account_id) : "";
    if (accId) {
      const linkedAcc = accountMap.get(accId);
      const existing = allocMap.get(accId) ?? {
        accountId: accId,
        accountName: linkedAcc?.attributes.name || a.account_name || `Account #${accId}`,
        currencyCode: linkedAcc?.attributes.currency_code || code,
        decimals: linkedAcc?.attributes.currency_decimal_places ?? decimals,
        accountBalance: new Decimal(linkedAcc?.attributes.current_balance || 0),
        allocatedTotal: new Decimal(0),
        freeBalance: new Decimal(0),
        isOverAllocated: false,
      };
      existing.allocatedTotal = existing.allocatedTotal.plus(saved);
      existing.freeBalance = existing.accountBalance.minus(existing.allocatedTotal);
      existing.isOverAllocated = existing.freeBalance.lt(0);
      allocMap.set(accId, existing);
    }
  }

  const totalRemainingPrimary = Decimal.max(0, totalTargetPrimary.minus(totalSavedPrimary));
  const overallPct = totalTargetPrimary.gt(0)
    ? Math.min(100, Math.round(totalSavedPrimary.div(totalTargetPrimary).mul(100).toNumber()))
    : 0;

  const allocationByAccountId: Record<string, PiggyAccountAllocation> = {};
  const overAllocatedAccounts: PiggyAccountAllocation[] = [];
  for (const [k, v] of allocMap.entries()) {
    allocationByAccountId[k] = v;
    if (v.isOverAllocated) overAllocatedAccounts.push(v);
  }

  return {
    totalSavedPrimary,
    totalTargetPrimary,
    totalRemainingPrimary,
    overallPct,
    completedCount,
    activeGoalCount: piggies.length,
    allocationByAccountId,
    overAllocatedAccounts,
  };
}

export interface PiggyDistributionItem {
  piggyId: string;
  name: string;
  currencyCode: string;
  decimals: number;
  currentAmount: Decimal;
  targetAmount: Decimal;
  remainingBefore: Decimal;
  addAmount: Decimal;
  newCurrentAmount: Decimal;
}

/**
 * Distributes a surplus amount across incomplete piggy banks matching `currencyCode`
 * either proportionally to remaining target (`proportional`) or evenly (`equal`),
 * capping every goal at 100% and redistributing overflow cleanly.
 */
export function computePiggyAutoDistribution(params: {
  piggies: Resource<{
    name: string;
    current_amount?: string | null;
    target_amount?: string | null;
    currency_code?: string | null;
    currency_decimal_places?: number | null;
  }>[];
  surplusAmount: Decimal.Value;
  mode: "proportional" | "equal";
  currencyCode?: string;
}): { items: PiggyDistributionItem[]; totalAllocated: Decimal; unallocatedRemainder: Decimal } {
  const surplus = Decimal.max(0, new Decimal(params.surplusAmount || 0));
  if (surplus.lte(0)) {
    return { items: [], totalAllocated: new Decimal(0), unallocatedRemainder: new Decimal(0) };
  }

  const targetCode = params.currencyCode?.trim().toUpperCase();
  const eligible = params.piggies
    .map((p) => {
      const a = p.attributes;
      const code = (a.currency_code || "USD").trim().toUpperCase();
      const decimals = a.currency_decimal_places ?? 2;
      const current = Decimal.max(0, new Decimal(a.current_amount || 0));
      const target = Decimal.max(0, new Decimal(a.target_amount || 0));
      const remaining = Decimal.max(0, target.minus(current));
      return { id: p.id, name: a.name, code, decimals, current, target, remaining, add: new Decimal(0) };
    })
    .filter((g) => g.remaining.gt(0) && (!targetCode || g.code === targetCode));

  if (eligible.length === 0) {
    return { items: [], totalAllocated: new Decimal(0), unallocatedRemainder: surplus };
  }

  let pool = surplus;
  // Iterative cap-and-redistribute loop guarantees no goal exceeds 100%
  for (let pass = 0; pass < eligible.length + 1 && pool.gt("0.001"); pass++) {
    const open = eligible.filter((g) => g.remaining.minus(g.add).gt("0.001"));
    if (open.length === 0) break;

    const totalWeight =
      params.mode === "proportional"
        ? open.reduce((s, g) => s.plus(g.remaining.minus(g.add)), new Decimal(0))
        : new Decimal(open.length);

    let distributedThisPass = new Decimal(0);
    for (const g of open) {
      const cap = g.remaining.minus(g.add);
      const weight = params.mode === "proportional" ? cap : new Decimal(1);
      const rawShare = pool.mul(weight).div(totalWeight).toDecimalPlaces(g.decimals, Decimal.ROUND_DOWN);
      const grant = Decimal.min(cap, rawShare);
      if (grant.gt(0)) {
        g.add = g.add.plus(grant);
        distributedThisPass = distributedThisPass.plus(grant);
      }
    }
    pool = pool.minus(distributedThisPass);
    if (distributedThisPass.lte(0)) break;
  }

  const items: PiggyDistributionItem[] = eligible
    .filter((g) => g.add.gt(0))
    .map((g) => ({
      piggyId: g.id,
      name: g.name,
      currencyCode: g.code,
      decimals: g.decimals,
      currentAmount: g.current,
      targetAmount: g.target,
      remainingBefore: g.remaining,
      addAmount: g.add.toDecimalPlaces(g.decimals),
      newCurrentAmount: g.current.plus(g.add).toDecimalPlaces(g.decimals),
    }));

  const totalAllocated = items.reduce((s, i) => s.plus(i.addAmount), new Decimal(0));
  const unallocatedRemainder = Decimal.max(0, surplus.minus(totalAllocated));

  return { items, totalAllocated, unallocatedRemainder };
}


