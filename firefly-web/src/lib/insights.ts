import Decimal from "decimal.js";
import type { Bill, Resource } from "@/lib/firefly/types";
import { buildNewTransactionUrlForBill } from "@/lib/bill-automation";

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

export interface BudgetAlertItem {
  id: string;
  name: string;
  spent: number;
  limit: number;
  code: string;
  decimals?: number;
  pct: number;
  overAmount: number;
  severity: "over" | "warning";
}

/** Extracts budgets that are over 100% or >= 90% of their limit, sorted most urgent first. */
export function computeBudgetAlerts(
  rows: Array<{ id: string; name: string; spent: number; limit: number; code: string; decimals?: number }>,
): BudgetAlertItem[] {
  const alerts: BudgetAlertItem[] = [];
  for (const b of rows) {
    if (!(b.limit > 0)) continue;
    const pct = Math.round((b.spent / b.limit) * 100);
    if (b.spent > b.limit) {
      alerts.push({
        ...b,
        pct,
        overAmount: b.spent - b.limit,
        severity: "over",
      });
    } else if (pct >= 90) {
      alerts.push({
        ...b,
        pct,
        overAmount: 0,
        severity: "warning",
      });
    }
  }
  return alerts.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === "over" ? -1 : 1;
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
