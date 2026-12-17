// Shared (client + server safe) helpers for Subscription/Bill -> Budget links
// and schedule-aware linked bill period calculations.

import Decimal from "decimal.js";
import type { Bill, Resource } from "@/lib/firefly/types";
import { convertCurrencyAmount, type CurrencyRateMap } from "@/lib/budget-periods";

export const BILL_BUDGET_LINKS_STORAGE_KEY = "ff_bill_budget_links_v1";

/** Normalize a raw map of bill/subscription ID -> budget ID, discarding blank entries. */
export function sanitizeBillBudgetMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof k !== "string" || (typeof v !== "string" && typeof v !== "number")) continue;
    const key = k.trim();
    const val = String(v).trim();
    if (key && val) {
      out[key] = val;
    }
  }
  return out;
}

/** Read cached bill->budget links from localStorage (returns {} on SSR/unavailable). */
export function loadLocalBillBudgetMap(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(BILL_BUDGET_LINKS_STORAGE_KEY);
    if (!raw) return {};
    return sanitizeBillBudgetMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

/** Persist bill->budget links in localStorage for offline/standalone fallback. */
export function saveLocalBillBudgetMap(map: Record<string, string>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      BILL_BUDGET_LINKS_STORAGE_KEY,
      JSON.stringify(sanitizeBillBudgetMap(map)),
    );
  } catch {
    // Ignore storage quota / privacy errors
  }
}

/** Prefer server-synced prefs when available; fall back to localStorage otherwise. */
export function resolveEffectiveBillBudgetMap(
  serverMap?: Record<string, string> | null,
): Record<string, string> {
  if (serverMap !== undefined && serverMap !== null) {
    return sanitizeBillBudgetMap(serverMap);
  }
  return loadLocalBillBudgetMap();
}

/** Resolve the linked active budget ID for a given bill/subscription ID. */
export function resolveLinkedBudgetIdForBill(params: {
  billId?: string | null;
  map?: Record<string, string> | null;
  activeBudgets?: Array<{ id: string; attributes?: { active?: boolean } }>;
}): string | null {
  const billId = (params.billId ?? "").trim();
  if (!billId) return null;
  const clean = sanitizeBillBudgetMap(params.map);
  const budgetId = clean[billId];
  if (!budgetId) return null;
  if (params.activeBudgets) {
    const isValid = params.activeBudgets.some(
      (b) => String(b.id) === budgetId && b.attributes?.active !== false,
    );
    if (!isValid) return null;
  }
  return budgetId;
}

/** List bill IDs currently mapped to a given budget ID. */
export function billIdsForBudget(
  map: Record<string, string> | null | undefined,
  budgetId: string,
): string[] {
  const clean = sanitizeBillBudgetMap(map);
  const target = String(budgetId).trim();
  if (!target) return [];
  return Object.entries(clean)
    .filter(([, bId]) => bId === target)
    .map(([billId]) => billId)
    .sort((a, b) => a.localeCompare(b));
}

/** Return active bills/subscriptions linked to the given budget ID. */
export function billsForBudget(
  map: Record<string, string> | null | undefined,
  budgetId: string,
  bills: Resource<Bill>[] | null | undefined,
): Resource<Bill>[] {
  if (!bills || bills.length === 0) return [];
  const linkedSet = new Set(billIdsForBudget(map, budgetId));
  if (linkedSet.size === 0) return [];
  return bills.filter((b) => linkedSet.has(String(b.id)) && b.attributes.active !== false);
}

/** Expected single-occurrence amount for a bill/subscription (midpoint of min & max). */
export function billExpectedAmount(bill: Resource<Bill>): Decimal {
  try {
    const min = new Decimal(bill.attributes.amount_min || 0).abs();
    const max = new Decimal(bill.attributes.amount_max || 0).abs();
    if (min.gt(0) && max.gt(0)) return min.plus(max).div(2);
    return max.gt(0) ? max : min;
  } catch {
    return new Decimal(0);
  }
}

/** Normalizes a bill/subscription's expected amount to a monthly equivalent for budget seeding. */
export function normalizeBillToMonthlyAmount(bill: Resource<Bill>): Decimal {
  const amt = billExpectedAmount(bill);
  if (amt.lte(0)) return new Decimal(0);
  const skip = Math.max(0, Number(bill.attributes.skip ?? 0));
  const step = skip + 1;
  switch (bill.attributes.repeat_freq) {
    case "weekly":
      return amt.mul(52).div(12).div(step);
    case "monthly":
      return amt.div(step);
    case "quarterly":
      return amt.div(3 * step);
    case "half-year":
      return amt.div(6 * step);
    case "yearly":
      return amt.div(12 * step);
    default:
      return amt.div(step);
  }
}

export interface LinkedBillOccurrence {
  billId: string;
  name: string;
  dueDate: string; // YYYY-MM-DD
  amount: Decimal; // converted to targetCode
  currencyCode: string;
  paid: boolean;
}

export interface LinkedBillsPeriodBreakdown {
  linkedBills: Resource<Bill>[];
  occurrences: LinkedBillOccurrence[];
  paidOccurrences: LinkedBillOccurrence[];
  upcomingOccurrences: LinkedBillOccurrence[];
  totalDueInPeriod: Decimal;
  paidInPeriod: Decimal;
  upcomingInPeriod: Decimal;
  monthlyEquivalentTotal: Decimal;
}

function parseUtcDate(iso: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

function toIsoUtc(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Generates due dates for a bill within `[rangeStart, rangeEnd]`.
 * Prefers Firefly III's `pay_dates` when present; otherwise projects from `next_expected_match` or `date`.
 */
export function billDueDatesInRange(
  bill: Resource<Bill>,
  rangeStart: string,
  rangeEnd: string,
): string[] {
  const cleanStart = rangeStart.slice(0, 10);
  const cleanEnd = rangeEnd.slice(0, 10);
  if (!cleanStart || !cleanEnd || cleanStart > cleanEnd) return [];

  const attrs = bill.attributes as Bill & { pay_dates?: string[] };
  if (Array.isArray(attrs.pay_dates) && attrs.pay_dates.length > 0) {
    return attrs.pay_dates
      .map((d) => String(d).slice(0, 10))
      .filter((d) => d >= cleanStart && d <= cleanEnd)
      .sort();
  }

  const endLimit = attrs.end_date ? attrs.end_date.slice(0, 10) : null;
  const effectiveEnd = endLimit && endLimit < cleanEnd ? endLimit : cleanEnd;
  if (effectiveEnd < cleanStart) return [];

  const anchorStr = (attrs.date || attrs.next_expected_match || "").slice(0, 10);
  const anchor = parseUtcDate(anchorStr);
  const startUtc = parseUtcDate(cleanStart);
  const endUtc = parseUtcDate(effectiveEnd);
  if (!anchor || !startUtc || !endUtc) return [];

  const step = Math.max(1, Number(attrs.skip ?? 0) + 1);
  const freq = attrs.repeat_freq;
  const results: string[] = [];

  if (freq === "weekly") {
    const cur = new Date(anchor.getTime());
    const stepDays = 7 * step;
    if (cur < startUtc) {
      const diffDays = Math.floor((startUtc.getTime() - cur.getTime()) / 86_400_000);
      const jumps = Math.floor(diffDays / stepDays);
      cur.setUTCDate(cur.getUTCDate() + jumps * stepDays);
      while (cur < startUtc) cur.setUTCDate(cur.getUTCDate() + stepDays);
    }
    let guard = 0;
    while (cur <= endUtc && guard < 60) {
      results.push(toIsoUtc(cur));
      cur.setUTCDate(cur.getUTCDate() + stepDays);
      guard++;
    }
    return results;
  }

  const monthsPerStep =
    freq === "yearly" ? 12 * step : freq === "half-year" ? 6 * step : freq === "quarterly" ? 3 * step : step;

  const anchorDay = anchor.getUTCDate();
  let totalMonths = anchor.getUTCFullYear() * 12 + anchor.getUTCMonth();
  const startMonths = startUtc.getUTCFullYear() * 12 + startUtc.getUTCMonth();
  const endMonths = endUtc.getUTCFullYear() * 12 + endUtc.getUTCMonth();

  if (totalMonths < startMonths) {
    const diff = startMonths - totalMonths;
    const jumps = Math.floor(diff / monthsPerStep);
    totalMonths += jumps * monthsPerStep;
    while (totalMonths < startMonths) totalMonths += monthsPerStep;
  }

  let guard = 0;
  while (totalMonths <= endMonths && guard < 60) {
    const y = Math.floor(totalMonths / 12);
    const m = totalMonths % 12;
    const maxDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    const d = new Date(Date.UTC(y, m, Math.min(anchorDay, maxDay)));
    const iso = toIsoUtc(d);
    if (iso >= cleanStart && iso <= effectiveEnd) {
      results.push(iso);
    }
    totalMonths += monthsPerStep;
    guard++;
  }

  return results;
}

/**
 * Computes paid vs upcoming linked subscription/bill occurrences for a budget within `[rangeStart, rangeEnd]`.
 */
export function computeLinkedBillsPeriodBreakdown(params: {
  bills: Resource<Bill>[];
  billBudgetMap?: Record<string, string> | null;
  budgetId: string;
  rangeStart: string;
  rangeEnd: string;
  todayIso: string;
  targetCode?: string | null;
  rates?: CurrencyRateMap | null;
  /** Optional bill IDs already observed as paid in this period's transactions. */
  paidBillIdsInPeriod?: ReadonlySet<string>;
}): LinkedBillsPeriodBreakdown {
  const linkedBills = billsForBudget(params.billBudgetMap, params.budgetId, params.bills);
  const cleanStart = params.rangeStart.slice(0, 10);
  const cleanEnd = params.rangeEnd.slice(0, 10);
  const cleanToday = params.todayIso.slice(0, 10);

  let totalDueInPeriod = new Decimal(0);
  let paidInPeriod = new Decimal(0);
  let upcomingInPeriod = new Decimal(0);
  let monthlyEquivalentTotal = new Decimal(0);

  const occurrences: LinkedBillOccurrence[] = [];
  const paidOccurrences: LinkedBillOccurrence[] = [];
  const upcomingOccurrences: LinkedBillOccurrence[] = [];

  for (const bill of linkedBills) {
    const billCode = bill.attributes.currency_code || params.targetCode || "";
    const rawMonthly = normalizeBillToMonthlyAmount(bill);
    const monthlyConverted = params.targetCode
      ? convertCurrencyAmount(rawMonthly, billCode, params.targetCode, params.rates ?? undefined)
      : rawMonthly;
    monthlyEquivalentTotal = monthlyEquivalentTotal.plus(monthlyConverted);

    const rawAmt = billExpectedAmount(bill);
    const convertedAmt = params.targetCode
      ? convertCurrencyAmount(rawAmt, billCode, params.targetCode, params.rates ?? undefined)
      : rawAmt;

    const paidDatesInPeriod = (bill.attributes.paid_dates ?? [])
      .map((p) => String(p.date || "").slice(0, 10))
      .filter((d) => d >= cleanStart && d <= cleanEnd);

    const dueDates = billDueDatesInRange(bill, cleanStart, cleanEnd);
    const txPaidMatch = Boolean(params.paidBillIdsInPeriod?.has(String(bill.id)));

    // Match each due occurrence against paid_dates or period transactions
    let paidRemaining = Math.max(paidDatesInPeriod.length, txPaidMatch ? 1 : 0);

    for (const dueDate of dueDates) {
      const isPaid = paidRemaining > 0;
      if (isPaid) paidRemaining--;

      const occ: LinkedBillOccurrence = {
        billId: String(bill.id),
        name: bill.attributes.name,
        dueDate,
        amount: convertedAmt,
        currencyCode: params.targetCode || billCode,
        paid: isPaid,
      };
      occurrences.push(occ);
      totalDueInPeriod = totalDueInPeriod.plus(convertedAmt);

      if (isPaid) {
        paidOccurrences.push(occ);
        paidInPeriod = paidInPeriod.plus(convertedAmt);
      } else if (dueDate >= cleanToday || cleanToday <= cleanEnd) {
        // Still unpaid within the current/future period -> counts as upcoming expected spend
        upcomingOccurrences.push(occ);
        upcomingInPeriod = upcomingInPeriod.plus(convertedAmt);
      }
    }
  }

  occurrences.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  paidOccurrences.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  upcomingOccurrences.sort((a, b) => a.dueDate.localeCompare(b.dueDate));

  return {
    linkedBills,
    occurrences,
    paidOccurrences,
    upcomingOccurrences,
    totalDueInPeriod,
    paidInPeriod,
    upcomingInPeriod,
    monthlyEquivalentTotal,
  };
}
