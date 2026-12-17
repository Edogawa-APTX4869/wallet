import Decimal from "decimal.js";
import type { Account, ChartDataSet, Resource, TransactionGroup } from "@/lib/firefly/types";
import { isLoanPrincipalOrForgivenessSplit } from "@/lib/budget-analytics";
import { getLiabilityRemainingAmount, isLiabilityAccount } from "@/lib/liability-actions";
import { extractLocalDate } from "@/lib/utils";

export interface BalanceTrendResult {
  currentTotal: Decimal;
  previousTotal: Decimal;
  difference: Decimal;
  percentageChange: number;
  trend: "up" | "down" | "flat";
}

/**
 * Computes balance trend and percentage change vs prior period.
 */
export function computeBalanceTrend(params: {
  currentTotal: Decimal | number | string;
  previousTotal: Decimal | number | string;
}): BalanceTrendResult {
  const cur = new Decimal(params.currentTotal || 0);
  const prev = new Decimal(params.previousTotal || 0);
  const diff = cur.minus(prev);

  let percentageChange = 0;
  if (!prev.isZero()) {
    percentageChange = diff.div(prev.abs()).mul(100).toDecimalPlaces(2).toNumber();
  } else if (!cur.isZero()) {
    percentageChange = cur.isPositive() ? 100 : -100;
  }

  const trend: "up" | "down" | "flat" = diff.gt(0) ? "up" : diff.lt(0) ? "down" : "flat";

  return {
    currentTotal: cur,
    previousTotal: prev,
    difference: diff,
    percentageChange,
    trend,
  };
}

export interface CashFlowKpis {
  inflow: Decimal;
  outflow: Decimal;
  netSaved: Decimal;
  savingsRatePercent: number;
}

/**
 * Computes inflow, outflow, net saved, and savings rate percentage.
 */
export function computeCashFlowKpis(
  transactions: Array<{ type: string; amount: string | number; destination_id?: string; source_id?: string }>,
): CashFlowKpis {
  let inflow = new Decimal(0);
  let outflow = new Decimal(0);

  for (const tx of transactions) {
    const amt = new Decimal(tx.amount || 0).abs();
    if (tx.type === "deposit") {
      inflow = inflow.plus(amt);
    } else if (tx.type === "withdrawal") {
      outflow = outflow.plus(amt);
    }
  }

  const netSaved = inflow.minus(outflow);
  let savingsRatePercent = 0;
  if (inflow.gt(0)) {
    savingsRatePercent = netSaved.div(inflow).mul(100).toDecimalPlaces(2).toNumber();
  }

  return {
    inflow,
    outflow,
    netSaved,
    savingsRatePercent,
  };
}

export interface SpendingCategoryItem {
  name: string;
  amount: Decimal;
  percentage: number;
}

export interface SpendingBreakdownResult {
  categories: SpendingCategoryItem[];
  totalSpend: Decimal;
  dailyAverage: Decimal;
}

/**
 * Computes spending breakdown by category and daily average spend.
 */
export function computeSpendingBreakdown(params: {
  expenses: Array<{ category?: string; amount: string | number }>;
  periodDays: number;
}): SpendingBreakdownResult {
  const { expenses, periodDays } = params;
  const map = new Map<string, Decimal>();
  let totalSpend = new Decimal(0);

  for (const exp of expenses) {
    const cat = exp.category?.trim() || "Uncategorized";
    const amt = new Decimal(exp.amount || 0).abs();
    totalSpend = totalSpend.plus(amt);
    const existing = map.get(cat) || new Decimal(0);
    map.set(cat, existing.plus(amt));
  }

  const categories: SpendingCategoryItem[] = [];
  for (const [name, amt] of map.entries()) {
    const percentage = totalSpend.gt(0)
      ? amt.div(totalSpend).mul(100).toDecimalPlaces(2).toNumber()
      : 0;
    categories.push({ name, amount: amt, percentage });
  }

  // Sort descending by amount
  categories.sort((a, b) => (b.amount.gt(a.amount) ? 1 : b.amount.lt(a.amount) ? -1 : 0));

  const days = Math.max(1, periodDays);
  const dailyAverage = totalSpend.div(days).toDecimalPlaces(2);

  return {
    categories,
    totalSpend,
    dailyAverage,
  };
}

export interface RecurrenceConfig {
  name: string;
  amount: Decimal | number | string;
  type: "income" | "expense";
  cadence: "daily" | "weekly" | "monthly" | "ndom" | "yearly";
  dayOfWeek?: number; // 0 = Sun, 6 = Sat
  dayOfMonth?: number; // 1-31
  clampMonthEnd?: boolean; // When true, dayOfMonth=31 clamps to Feb 28/29 or Apr 30 ("last" / EOM)
  nthWeek?: number; // 1-5 for ndom (e.g., 2nd Wednesday)
  monthOfYear?: number; // 1-12 for yearly
  dayOfYearMonth?: number; // 1-31 for yearly
  skip?: number; // 0 = every period, 1 = every 2nd period, 2 = quarterly (every 3rd month), etc.
  firstDate?: string; // YYYY-MM-DD
  repeatUntil?: string | null; // YYYY-MM-DD
  occurrences?: string[]; // Explicit ISO dates from Firefly III when provided
}

export interface UnpaidBillConfig {
  name: string;
  amount: Decimal | number | string;
  dueDate: string; // YYYY-MM-DD
}

export interface DailyProjection {
  date: string;
  balance: Decimal;
  scheduledBalance: Decimal;
}

export interface HypotheticalCashItem {
  id: string;
  title: string;
  kind: "income" | "expense";
  amount: Decimal | number | string;
  date: string; // YYYY-MM-DD
}

export interface OutlookProjectionResult {
  dailyBalances: DailyProjection[];
  minBalance: Decimal;
  minBalanceDate: string;
  endingBalance: Decimal;
  scheduledMinBalance: Decimal;
  scheduledMinBalanceDate: string;
  scheduledEndingBalance: Decimal;
  overdueTotal: Decimal;
  safeToSpendPerDay: Decimal;
  firstDeficitDate: string | null;
  firstBufferBreachDate: string | null;
}

function parseIsoCalendarParts(iso: string): [number, number, number] {
  const [yStr, mStr, dStr] = iso.slice(0, 10).split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  return [y, m, d];
}

/**
 * Evaluates whether a recurrence fires on `targetDateStr` (`YYYY-MM-DD`),
 * honoring `occurrences`, `firstDate`/`repeatUntil`, `skip` intervals, `ndom`, `yearly`,
 * and optional month-end clamping (`clampMonthEnd`).
 */
export function doesRecurrenceMatchDate(rec: RecurrenceConfig, targetDateStr: string): boolean {
  const cleanTarget = targetDateStr.slice(0, 10);
  if (rec.repeatUntil && cleanTarget > rec.repeatUntil.slice(0, 10)) return false;
  if (rec.firstDate && cleanTarget < rec.firstDate.slice(0, 10)) return false;

  if (rec.occurrences && rec.occurrences.length > 0) {
    return rec.occurrences.some((occ) => occ.slice(0, 10) === cleanTarget);
  }

  const [ty, tm, td] = parseIsoCalendarParts(cleanTarget);
  if (!ty || !tm || !td) return false;
  const targetDate = new Date(Date.UTC(ty, tm - 1, td));
  const dayOfWeek = targetDate.getUTCDay();
  const dayOfMonth = targetDate.getUTCDate();
  const daysInTargetMonth = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
  const step = Math.max(1, (rec.skip ?? 0) + 1);

  const firstParts = rec.firstDate ? parseIsoCalendarParts(rec.firstDate.slice(0, 10)) : null;

  if (rec.cadence === "daily") {
    if (step > 1 && firstParts) {
      const [fy, fm, fd] = firstParts;
      const firstMs = Date.UTC(fy, fm - 1, fd);
      const diffDays = Math.round((targetDate.getTime() - firstMs) / 86_400_000);
      return diffDays >= 0 && diffDays % step === 0;
    }
    return true;
  }

  if (rec.cadence === "weekly") {
    if (rec.dayOfWeek !== dayOfWeek) return false;
    if (step > 1 && firstParts) {
      const [fy, fm, fd] = firstParts;
      const firstMs = Date.UTC(fy, fm - 1, fd);
      const diffDays = Math.round((targetDate.getTime() - firstMs) / 86_400_000);
      if (diffDays < 0) return false;
      const diffWeeks = Math.floor(diffDays / 7);
      return diffWeeks % step === 0;
    }
    return true;
  }

  if (rec.cadence === "monthly") {
    const requestedDom = Math.max(1, rec.dayOfMonth ?? 1);
    const effectiveDom = rec.clampMonthEnd ? Math.min(requestedDom, daysInTargetMonth) : requestedDom;
    if (dayOfMonth !== effectiveDom) return false;
    if (step > 1 && firstParts) {
      const [fy, fm] = firstParts;
      const monthsDiff = (ty - fy) * 12 + (tm - fm);
      return monthsDiff >= 0 && monthsDiff % step === 0;
    }
    return true;
  }

  if (rec.cadence === "ndom") {
    if (rec.dayOfWeek !== dayOfWeek) return false;
    const nth = Math.ceil(dayOfMonth / 7);
    if (nth !== (rec.nthWeek ?? 1)) return false;
    if (step > 1 && firstParts) {
      const [fy, fm] = firstParts;
      const monthsDiff = (ty - fy) * 12 + (tm - fm);
      return monthsDiff >= 0 && monthsDiff % step === 0;
    }
    return true;
  }

  if (rec.cadence === "yearly") {
    const targetMonth = rec.monthOfYear ?? 1;
    const requestedDay = Math.max(1, rec.dayOfYearMonth ?? rec.dayOfMonth ?? 1);
    if (tm !== targetMonth) return false;
    const effectiveDay = Math.min(requestedDay, daysInTargetMonth);
    if (dayOfMonth !== effectiveDay) return false;
    if (step > 1 && firstParts) {
      const [fy] = firstParts;
      const yearsDiff = ty - fy;
      return yearsDiff >= 0 && yearsDiff % step === 0;
    }
    return true;
  }

  return false;
}

/**
 * Projects daily cash balance forward over a configurable horizon (`30 | 60 | 90` days),
 * supporting both scheduled-only and realistic (+ daily discretionary burn) modes,
 * optional overdue bill settlement on Day 1, hypothetical what-if entries, and exact Safe-to-Spend/Day.
 */
export function projectCashOutlook(params: {
  startingBalance: Decimal | number | string;
  startDate: string;
  recurrences: RecurrenceConfig[];
  unpaidBills: UnpaidBillConfig[];
  horizonDays?: number;
  dailyDiscretionaryBurn?: Decimal | number | string;
  includeOverdueBills?: boolean;
  safetyBuffer?: Decimal | number | string;
  hypotheticalItems?: HypotheticalCashItem[];
}): OutlookProjectionResult {
  const {
    startingBalance,
    startDate,
    recurrences,
    unpaidBills,
    includeOverdueBills = false,
    hypotheticalItems = [],
  } = params;

  const horizon = Math.max(1, Math.min(365, Math.round(params.horizonDays ?? 30)));
  const cleanStart = startDate.slice(0, 10);
  const startDec = new Decimal(startingBalance || 0);
  const dailyBurn = Decimal.max(0, new Decimal(params.dailyDiscretionaryBurn || 0));
  const bufferDec = new Decimal(params.safetyBuffer || 0);

  let scheduledRunning = startDec;
  let running = startDec;
  const dailyBalances: DailyProjection[] = [];

  let minBalance = running;
  let minBalanceDate = cleanStart;
  let scheduledMinBalance = scheduledRunning;
  let scheduledMinBalanceDate = cleanStart;
  let overdueTotal = new Decimal(0);
  let minSafeDaily: Decimal | null = null;
  let firstDeficitDate: string | null = null;
  let firstBufferBreachDate: string | null = null;

  if (includeOverdueBills) {
    for (const bill of unpaidBills) {
      const due = bill.dueDate.slice(0, 10);
      if (due && due <= cleanStart) {
        overdueTotal = overdueTotal.plus(new Decimal(bill.amount || 0).abs());
      }
    }
  }

  const parts = cleanStart.split("-").map(Number);
  const baseDate = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));

  for (let dayOffset = 1; dayOffset <= horizon; dayOffset++) {
    const targetDate = new Date(
      Date.UTC(baseDate.getUTCFullYear(), baseDate.getUTCMonth(), baseDate.getUTCDate() + dayOffset),
    );
    const year = targetDate.getUTCFullYear();
    const month = String(targetDate.getUTCMonth() + 1).padStart(2, "0");
    const day = String(targetDate.getUTCDate()).padStart(2, "0");
    const targetDateStr = `${year}-${month}-${day}`;

    let scheduledDelta = new Decimal(0);

    // 0. Settle overdue unpaid bills on Day 1 when enabled
    if (dayOffset === 1 && overdueTotal.gt(0)) {
      scheduledDelta = scheduledDelta.minus(overdueTotal);
    }

    // 1. Process recurrences
    for (const rec of recurrences) {
      if (doesRecurrenceMatchDate(rec, targetDateStr)) {
        const amt = new Decimal(rec.amount || 0).abs();
        scheduledDelta = rec.type === "income" ? scheduledDelta.plus(amt) : scheduledDelta.minus(amt);
      }
    }

    // 2. Process unpaid bills matching this future date
    for (const bill of unpaidBills) {
      if (bill.dueDate.slice(0, 10) === targetDateStr) {
        const amt = new Decimal(bill.amount || 0).abs();
        scheduledDelta = scheduledDelta.minus(amt);
      }
    }

    // 3. Process temporary What-If hypothetical items (items dated on startDate apply on Day 1)
    for (const item of hypotheticalItems) {
      const itemDate = item.date.slice(0, 10);
      const matches = itemDate === targetDateStr || (dayOffset === 1 && itemDate <= cleanStart);
      if (matches) {
        const amt = new Decimal(item.amount || 0).abs();
        scheduledDelta = item.kind === "income" ? scheduledDelta.plus(amt) : scheduledDelta.minus(amt);
      }
    }

    scheduledRunning = scheduledRunning.plus(scheduledDelta);
    running = running.plus(scheduledDelta).minus(dailyBurn);

    dailyBalances.push({
      date: targetDateStr,
      balance: running,
      scheduledBalance: scheduledRunning,
    });

    if (scheduledRunning.lt(scheduledMinBalance)) {
      scheduledMinBalance = scheduledRunning;
      scheduledMinBalanceDate = targetDateStr;
    }

    if (running.lt(minBalance)) {
      minBalance = running;
      minBalanceDate = targetDateStr;
    }

    if (firstDeficitDate === null && running.lt(0)) {
      firstDeficitDate = targetDateStr;
    }
    if (firstBufferBreachDate === null && running.lt(bufferDec)) {
      firstBufferBreachDate = targetDateStr;
    }

    // Exact maximum daily flexible spend keeping scheduledBalance[t] - s * t >= safetyBuffer for all t
    const safeForDay = scheduledRunning.minus(bufferDec).div(dayOffset);
    if (minSafeDaily === null || safeForDay.lt(minSafeDaily)) {
      minSafeDaily = safeForDay;
    }
  }

  return {
    dailyBalances,
    minBalance,
    minBalanceDate,
    endingBalance: running,
    scheduledMinBalance,
    scheduledMinBalanceDate,
    scheduledEndingBalance: scheduledRunning,
    overdueTotal,
    safeToSpendPerDay: Decimal.max(0, minSafeDaily ?? new Decimal(0)),
    firstDeficitDate,
    firstBufferBreachDate,
  };
}

/**
 * Projects daily cash balance forward 30 days factoring recurrences and unpaid bills.
 * Preserves backwards-compatible 30-day scheduled-only behavior.
 */
export function project30DayCashOutlook(params: {
  startingBalance: Decimal | number | string;
  startDate: string;
  recurrences: RecurrenceConfig[];
  unpaidBills: UnpaidBillConfig[];
}): OutlookProjectionResult {
  return projectCashOutlook({
    ...params,
    horizonDays: 30,
    dailyDiscretionaryBurn: 0,
    includeOverdueBills: false,
    safetyBuffer: 0,
  });
}

export interface CreditDebtGaugeResult {
  totalDebt: Decimal;
  creditCardDebt: Decimal;
  totalCreditLimit: Decimal;
  utilizationPercent: number;
  riskLevel: "healthy" | "moderate" | "high";
  owedToMe?: Decimal;
  netDebt?: Decimal;
}

/**
 * Computes total debt, credit card balances, revolving credit utilization, and risk tier.
 * Accounts with `liability_direction === "credit"` ("Owed to me") are separated into `owedToMe`
 * instead of inflating personal debt totals.
 */
export function computeCreditDebtGauge(
  accounts: Array<{
    type?: string;
    liability_type?: string;
    liability_direction?: string | null;
    account_role?: string | null;
    current_balance?: string | number;
    credit_limit?: string | number;
  }>,
): CreditDebtGaugeResult {
  let totalDebt = new Decimal(0);
  let creditCardDebt = new Decimal(0);
  let totalCreditLimit = new Decimal(0);
  let owedToMe = new Decimal(0);

  for (const acc of accounts) {
    const typeLower = (acc.type || "").toLowerCase().trim();
    if (
      typeLower === "initial-balance" ||
      typeLower === "reconciliation" ||
      typeLower === "import" ||
      typeLower.includes("initial")
    ) {
      continue;
    }

    const rawBal = new Decimal(acc.current_balance || 0);
    const bal = rawBal.abs();
    const limit = new Decimal(acc.credit_limit || 0).abs();

    const isLiability =
      acc.type === "liability" ||
      acc.type === "liabilities" ||
      acc.type === "loan" ||
      acc.type === "debt" ||
      acc.type === "mortgage" ||
      acc.account_role === "ccAsset" ||
      Boolean(acc.liability_type);

    if (isLiability) {
      if (acc.liability_direction === "credit") {
        const creditAmt = rawBal.gt(0) ? rawBal : new Decimal(0);
        owedToMe = owedToMe.plus(creditAmt);
        continue;
      }

      totalDebt = totalDebt.plus(bal);
      const isCard =
        acc.liability_type === "credit_card" ||
        acc.liability_type === "credit card" ||
        acc.account_role === "ccAsset";

      if (isCard) {
        creditCardDebt = creditCardDebt.plus(bal);
        totalCreditLimit = totalCreditLimit.plus(limit);
      }
    }
  }

  let utilizationPercent = 0;
  if (totalCreditLimit.gt(0)) {
    utilizationPercent = creditCardDebt.div(totalCreditLimit).mul(100).toDecimalPlaces(2).toNumber();
  }

  let riskLevel: "healthy" | "moderate" | "high" = "healthy";
  if (utilizationPercent > 50) {
    riskLevel = "high";
  } else if (utilizationPercent >= 30) {
    riskLevel = "moderate";
  }

  return {
    totalDebt,
    creditCardDebt,
    totalCreditLimit,
    utilizationPercent,
    riskLevel,
    owedToMe,
    netDebt: totalDebt.minus(owedToMe),
  };
}

function reportCsvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsvLines(headers: string[], rows: Array<Array<unknown>>): string {
  return [headers.map(reportCsvCell).join(","), ...rows.map((r) => r.map(reportCsvCell).join(","))].join("\n");
}

export function buildAccountsReportCsv(
  rows: Array<{
    name: string;
    type: string;
    currency: string;
    balance: string;
    balancePrimary: string;
    primaryCurrency: string;
  }>,
): string {
  return toCsvLines(
    ["Account", "Type", "Currency", "Native Balance", "Primary Balance", "Primary Currency"],
    rows.map((r) => [r.name, r.type, r.currency, r.balance, r.balancePrimary, r.primaryCurrency]),
  );
}

export function buildSpendingReportCsv(
  categories: SpendingCategoryItem[],
  primaryCurrency: string,
  decimals = 2,
): string {
  return toCsvLines(
    ["Category", "Currency", "Amount", "Share %"],
    categories.map((c) => [
      c.name,
      primaryCurrency,
      c.amount.toFixed(decimals),
      c.percentage.toFixed(1),
    ]),
  );
}

export function buildBudgetsReportCsv(
  rows: Array<{
    name: string;
    limit: string;
    spent: string;
    remaining: string;
    pctUsed: string;
    currency: string;
  }>,
): string {
  return toCsvLines(
    ["Budget", "Currency", "Limit", "Spent", "Remaining", "Used %"],
    rows.map((r) => [r.name, r.currency, r.limit, r.spent, r.remaining, r.pctUsed]),
  );
}

export function buildOutlookBillsReportCsv(
  rows: Array<{
    name: string;
    frequency: string;
    nextDue: string;
    expectedAmount: string;
    currency: string;
    status: string;
  }>,
): string {
  return toCsvLines(
    ["Obligation", "Frequency", "Next Due", "Currency", "Expected Amount", "Status"],
    rows.map((r) => [r.name, r.frequency, r.nextDue, r.currency, r.expectedAmount, r.status]),
  );
}

// ============================================================================
// DEBT PAYOFF SIMULATOR (AVALANCHE VS SNOWBALL)
// ============================================================================

export interface DebtAccountInput {
  id: string;
  name: string;
  balance: Decimal | number | string;
  aprPercent: Decimal | number | string;
  minPayment: Decimal | number | string;
}

export interface DebtPayoffOrderEntry {
  id: string;
  name: string;
  payoffMonth: number;
  payoffDateIso: string;
}

export interface DebtStrategyResult {
  strategy: "avalanche" | "snowball" | "baseline";
  monthsToPayoff: number;
  payoffDateIso: string | null;
  totalInterestPaid: Decimal;
  totalPaid: Decimal;
  unpayable: boolean;
  payoffOrder: DebtPayoffOrderEntry[];
  monthlyBalances: Decimal[];
}

export interface DebtPayoffSeriesPoint {
  month: number;
  dateLabel: string;
  avalanche: number;
  snowball: number;
  baseline: number;
}

export interface DebtPayoffSimulationResult {
  avalanche: DebtStrategyResult;
  snowball: DebtStrategyResult;
  baseline: DebtStrategyResult;
  monthlySeries: DebtPayoffSeriesPoint[];
  interestSavedVsSnowball: Decimal;
  interestSavedVsBaseline: Decimal;
  monthsSavedVsBaseline: number;
  totalMinimumPayment: Decimal;
}

/**
 * Normalizes Firefly III's `interest` + `interest_period` (`daily` | `monthly` | `yearly`)
 * into an annual APR percentage (`Decimal`).
 */
export function normalizeAnnualApr(
  interest?: string | number | Decimal | null,
  interestPeriod?: string | null,
): Decimal {
  let raw: Decimal;
  try {
    raw = new Decimal(interest || 0);
  } catch {
    return new Decimal(0);
  }
  if (!raw.isFinite() || raw.lte(0)) return new Decimal(0);
  const period = (interestPeriod || "yearly").trim().toLowerCase();
  if (period === "daily" || period === "day") return raw.mul(365);
  if (period === "monthly" || period === "month") return raw.mul(12);
  return raw;
}

function addMonthsIso(startDateIso: string, months: number): string {
  const [y, m, d] = parseIsoCalendarParts(startDateIso.slice(0, 10));
  if (!y || !m || !d) return startDateIso.slice(0, 10);
  const dt = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d, lastDay);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(clampedDay).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

function formatMonthLabel(startDateIso: string, months: number): string {
  const iso = addMonthsIso(startDateIso, months);
  const [y, m] = parseIsoCalendarParts(iso);
  if (!y || !m) return `M${months}`;
  const dt = new Date(Date.UTC(y, m - 1, 1));
  return dt.toLocaleDateString("en-US", { month: "short", year: "2-digit", timeZone: "UTC" });
}

function runDebtStrategy(params: {
  debts: Array<{ id: string; name: string; balance: Decimal; apr: Decimal; minPayment: Decimal }>;
  extraPayment: Decimal;
  strategy: "avalanche" | "snowball" | "baseline";
  startDateIso: string;
  maxMonths: number;
}): DebtStrategyResult {
  const { debts, extraPayment, strategy, startDateIso, maxMonths } = params;
  const active = debts.map((d) => ({ ...d, remaining: d.balance, paidOff: false }));
  const totalMinBudget = active.reduce((s, d) => s.plus(d.minPayment), new Decimal(0));
  const monthlyBudget = totalMinBudget.plus(extraPayment);

  const payoffOrder: DebtPayoffOrderEntry[] = [];
  const monthlyBalances: Decimal[] = [
    active.reduce((s, d) => s.plus(d.remaining), new Decimal(0)),
  ];
  let totalInterestPaid = new Decimal(0);
  let totalPaid = new Decimal(0);
  let monthsToPayoff = 0;
  let unpayable = false;

  const EPS = new Decimal("0.01");

  for (let m = 1; m <= maxMonths; m++) {
    let anyOpen = false;
    // 1. Accrue monthly interest
    for (const d of active) {
      if (d.remaining.lte(EPS)) continue;
      anyOpen = true;
      const monthlyRate = d.apr.div(100).div(12);
      const interest = d.remaining.mul(monthlyRate);
      d.remaining = d.remaining.plus(interest);
      totalInterestPaid = totalInterestPaid.plus(interest);
    }
    if (!anyOpen) break;

    let budgetLeft = monthlyBudget;

    // 2. Pay minimum on every open debt
    for (const d of active) {
      if (d.remaining.lte(EPS)) continue;
      const pay = Decimal.min(d.remaining, d.minPayment, budgetLeft);
      if (pay.gt(0)) {
        d.remaining = d.remaining.minus(pay);
        budgetLeft = budgetLeft.minus(pay);
        totalPaid = totalPaid.plus(pay);
      }
    }

    // 3. Rollover / extra payment targeted by strategy
    if (budgetLeft.gt(EPS)) {
      const candidates = active.filter((d) => d.remaining.gt(EPS));
      candidates.sort((a, b) => {
        if (strategy === "snowball") {
          const balCmp = a.remaining.comparedTo(b.remaining);
          return balCmp !== 0 ? balCmp : b.apr.comparedTo(a.apr);
        }
        // avalanche & baseline prioritize highest APR first, then smallest balance
        const aprCmp = b.apr.comparedTo(a.apr);
        return aprCmp !== 0 ? aprCmp : a.remaining.comparedTo(b.remaining);
      });

      for (const d of candidates) {
        if (budgetLeft.lte(EPS)) break;
        const pay = Decimal.min(d.remaining, budgetLeft);
        d.remaining = d.remaining.minus(pay);
        budgetLeft = budgetLeft.minus(pay);
        totalPaid = totalPaid.plus(pay);
      }
    }

    // 4. Record newly paid-off debts & sum remaining balance
    let totalRem = new Decimal(0);
    for (const d of active) {
      if (d.remaining.lte(EPS)) {
        d.remaining = new Decimal(0);
        if (!d.paidOff) {
          d.paidOff = true;
          payoffOrder.push({
            id: d.id,
            name: d.name,
            payoffMonth: m,
            payoffDateIso: addMonthsIso(startDateIso, m),
          });
        }
      } else {
        totalRem = totalRem.plus(d.remaining);
      }
    }

    monthsToPayoff = m;
    monthlyBalances.push(totalRem);

    if (totalRem.lte(EPS)) {
      break;
    }
    if (m === maxMonths) {
      unpayable = true;
    }
  }

  return {
    strategy,
    monthsToPayoff,
    payoffDateIso: unpayable || monthsToPayoff === 0 ? null : addMonthsIso(startDateIso, monthsToPayoff),
    totalInterestPaid: totalInterestPaid.toDecimalPlaces(2),
    totalPaid: totalPaid.toDecimalPlaces(2),
    unpayable,
    payoffOrder,
    monthlyBalances,
  };
}

/**
 * Simulates debt payoff under Avalanche (highest APR first), Snowball (lowest balance first),
 * and Minimums-Only Baseline with rollover payments.
 */
export function simulateDebtPayoff(params: {
  debts: DebtAccountInput[];
  extraMonthlyPayment?: Decimal | number | string;
  startDateIso: string;
  maxMonths?: number;
}): DebtPayoffSimulationResult {
  const maxMonths = Math.max(12, Math.min(600, params.maxMonths ?? 360));
  const extraPayment = Decimal.max(0, new Decimal(params.extraMonthlyPayment || 0));

  const normalized = params.debts
    .map((d) => {
      const balance = Decimal.max(0, new Decimal(d.balance || 0));
      const apr = Decimal.max(0, new Decimal(d.aprPercent || 0));
      const minRaw = Decimal.max(0, new Decimal(d.minPayment || 0));
      // Default minimum to max(2% of balance, 10) if user/account has 0 configured
      const minPayment = minRaw.gt(0) ? minRaw : Decimal.max(balance.mul("0.02"), Decimal.min(balance, 10));
      return { id: d.id, name: d.name, balance, apr, minPayment };
    })
    .filter((d) => d.balance.gt(0));

  const totalMinimumPayment = normalized.reduce((s, d) => s.plus(d.minPayment), new Decimal(0));

  if (normalized.length === 0) {
    const empty = (strategy: DebtStrategyResult["strategy"]): DebtStrategyResult => ({
      strategy,
      monthsToPayoff: 0,
      payoffDateIso: null,
      totalInterestPaid: new Decimal(0),
      totalPaid: new Decimal(0),
      unpayable: false,
      payoffOrder: [],
      monthlyBalances: [new Decimal(0)],
    });
    return {
      avalanche: empty("avalanche"),
      snowball: empty("snowball"),
      baseline: empty("baseline"),
      monthlySeries: [],
      interestSavedVsSnowball: new Decimal(0),
      interestSavedVsBaseline: new Decimal(0),
      monthsSavedVsBaseline: 0,
      totalMinimumPayment,
    };
  }

  const avalanche = runDebtStrategy({
    debts: normalized,
    extraPayment,
    strategy: "avalanche",
    startDateIso: params.startDateIso,
    maxMonths,
  });
  const snowball = runDebtStrategy({
    debts: normalized,
    extraPayment,
    strategy: "snowball",
    startDateIso: params.startDateIso,
    maxMonths,
  });
  const baseline = runDebtStrategy({
    debts: normalized,
    extraPayment: new Decimal(0),
    strategy: "baseline",
    startDateIso: params.startDateIso,
    maxMonths,
  });

  const maxLen = Math.max(
    avalanche.monthlyBalances.length,
    snowball.monthlyBalances.length,
    baseline.monthlyBalances.length,
  );
  const step = maxLen > 72 ? Math.ceil(maxLen / 60) : 1;
  const monthlySeries: DebtPayoffSeriesPoint[] = [];

  for (let i = 0; i < maxLen; i += step) {
    monthlySeries.push({
      month: i,
      dateLabel: i === 0 ? "Now" : formatMonthLabel(params.startDateIso, i),
      avalanche: (avalanche.monthlyBalances[i] ?? new Decimal(0)).toDecimalPlaces(2).toNumber(),
      snowball: (snowball.monthlyBalances[i] ?? new Decimal(0)).toDecimalPlaces(2).toNumber(),
      baseline: (baseline.monthlyBalances[i] ?? new Decimal(0)).toDecimalPlaces(2).toNumber(),
    });
  }
  const lastIdx = maxLen - 1;
  if (lastIdx > 0 && monthlySeries[monthlySeries.length - 1]?.month !== lastIdx) {
    monthlySeries.push({
      month: lastIdx,
      dateLabel: formatMonthLabel(params.startDateIso, lastIdx),
      avalanche: (avalanche.monthlyBalances[lastIdx] ?? new Decimal(0)).toDecimalPlaces(2).toNumber(),
      snowball: (snowball.monthlyBalances[lastIdx] ?? new Decimal(0)).toDecimalPlaces(2).toNumber(),
      baseline: (baseline.monthlyBalances[lastIdx] ?? new Decimal(0)).toDecimalPlaces(2).toNumber(),
    });
  }

  return {
    avalanche,
    snowball,
    baseline,
    monthlySeries,
    interestSavedVsSnowball: snowball.totalInterestPaid.minus(avalanche.totalInterestPaid).toDecimalPlaces(2),
    interestSavedVsBaseline: baseline.totalInterestPaid.minus(avalanche.totalInterestPaid).toDecimalPlaces(2),
    monthsSavedVsBaseline: Math.max(0, baseline.monthsToPayoff - avalanche.monthsToPayoff),
    totalMinimumPayment: totalMinimumPayment.toDecimalPlaces(2),
  };
}

// ============================================================================
// EMERGENCY RUNWAY & INCOME SOURCES BREAKDOWN
// ============================================================================

export interface EmergencyRunwayResult {
  months: number | null;
  avgMonthlyOutflow: Decimal;
  tier: "strong" | "moderate" | "low" | "none";
}

/**
 * Computes Emergency Runway (`liquidAssets / avgMonthlyOperatingOutflow`) using up to the
 * last 3 positive monthly operating outflows.
 */
export function computeEmergencyRunway(params: {
  liquidAssets: Decimal | number | string;
  monthlyOutflows: Array<Decimal | number | string>;
}): EmergencyRunwayResult {
  const assets = Decimal.max(0, new Decimal(params.liquidAssets || 0));
  const positive = params.monthlyOutflows
    .map((v) => new Decimal(v || 0).abs())
    .filter((v) => v.gt(0));

  const recent = positive.slice(-3);
  if (recent.length === 0) {
    return { months: null, avgMonthlyOutflow: new Decimal(0), tier: "none" };
  }

  const avgMonthlyOutflow = recent
    .reduce((s, v) => s.plus(v), new Decimal(0))
    .div(recent.length)
    .toDecimalPlaces(2);

  if (avgMonthlyOutflow.lte(0)) {
    return { months: null, avgMonthlyOutflow: new Decimal(0), tier: "none" };
  }

  const months = assets.div(avgMonthlyOutflow).toDecimalPlaces(1).toNumber();
  const tier: EmergencyRunwayResult["tier"] =
    months >= 6 ? "strong" : months >= 3 ? "moderate" : "low";

  return { months, avgMonthlyOutflow, tier };
}

export interface IncomeSourceRow {
  name: string;
  total: Decimal;
  count: number;
  avgPerTx: Decimal;
  sharePct: number;
}

/**
 * Aggregates period deposits by revenue source (falling back to category or "Other Income"),
 * optionally excluding loan principal / forgiveness splits.
 */
export function computeIncomeSourcesBreakdown(params: {
  groups: Resource<TransactionGroup>[];
  toPrimary: (amount: string | number | Decimal, code?: string | null) => Decimal;
  selectedAccountIds?: string[];
  liabilityAccountIds?: ReadonlySet<string>;
  excludeLoanPrincipal?: boolean;
}): { sources: IncomeSourceRow[]; totalIncome: Decimal } {
  const {
    groups,
    toPrimary,
    selectedAccountIds = [],
    liabilityAccountIds,
    excludeLoanPrincipal = true,
  } = params;
  const accSet = selectedAccountIds.length > 0 ? new Set(selectedAccountIds) : null;
  const map = new Map<string, { total: Decimal; count: number }>();
  let totalIncome = new Decimal(0);

  for (const g of groups) {
    for (const s of g.attributes.transactions ?? []) {
      if (s.type !== "deposit") continue;
      if (excludeLoanPrincipal && isLoanPrincipalOrForgivenessSplit(s, liabilityAccountIds)) {
        continue;
      }
      if (accSet) {
        const srcOk = s.source_id && accSet.has(String(s.source_id));
        const destOk = s.destination_id && accSet.has(String(s.destination_id));
        if (!srcOk && !destOk) continue;
      }

      const name =
        s.source_name?.trim() ||
        s.category_name?.trim() ||
        "Other Income";
      const amt = toPrimary(new Decimal(s.amount || 0).abs(), s.currency_code).abs();
      if (amt.lte(0)) continue;

      totalIncome = totalIncome.plus(amt);
      const cur = map.get(name) ?? { total: new Decimal(0), count: 0 };
      cur.total = cur.total.plus(amt);
      cur.count++;
      map.set(name, cur);
    }
  }

  const sources: IncomeSourceRow[] = [...map.entries()]
    .map(([name, d]) => ({
      name,
      total: d.total,
      count: d.count,
      avgPerTx: d.count > 0 ? d.total.div(d.count) : new Decimal(0),
      sharePct: totalIncome.gt(0)
        ? d.total.div(totalIncome).mul(100).toDecimalPlaces(1).toNumber()
        : 0,
    }))
    .sort((a, b) => b.total.comparedTo(a.total));

  return { sources, totalIncome };
}

// ============================================================================
// TRUE NET WORTH TRAJECTORY & CURRENCY EXPOSURE
// ============================================================================

export interface NetWorthTrajectoryPoint {
  fullDate: string;
  displayDate: string;
  assets: number;
  liabilitiesNet: number;
  netWorth: number;
}

function normaliseChartDatasetEntries(ds: ChartDataSet): Map<string, number> {
  const out = new Map<string, number>();
  const entries = ds.entries;
  if (!entries) return out;
  if (Array.isArray(entries)) {
    for (const e of entries) {
      const k = (e.date || e.key || "").slice(0, 10);
      if (k) out.set(k, Number(e.value) || 0);
    }
  } else {
    for (const [k, v] of Object.entries(entries)) {
      out.set(k.slice(0, 10), Number(v) || 0);
    }
  }
  return out;
}

/**
 * Combines daily liquid asset balances with daily net liability positions (`+ owedToMe - debtIOwe`).
 * Prefers Firefly III `accountChart` datasets when present for a liability, and otherwise reconstructs
 * daily liability balances backwards from today's balance using double-entry liability transactions.
 */
export function buildNetWorthTrajectory(params: {
  assetSeries: Array<{ fullDate: string; displayDate: string; balance: number }>;
  liabilityAccounts: Resource<Account>[];
  liabilityChartSets?: ChartDataSet[];
  transactions?: Resource<TransactionGroup>[];
  todayIso: string;
  toPrimary: (amount: string | number | Decimal, code?: string | null) => Decimal;
}): NetWorthTrajectoryPoint[] {
  const {
    assetSeries,
    liabilityAccounts,
    liabilityChartSets = [],
    transactions = [],
    todayIso,
    toPrimary,
  } = params;

  if (assetSeries.length === 0) return [];

  const activeLiabilities = liabilityAccounts.filter(
    (a) => isLiabilityAccount(a) && a.attributes.active !== false,
  );
  if (activeLiabilities.length === 0) {
    return assetSeries.map((pt) => ({
      fullDate: pt.fullDate,
      displayDate: pt.displayDate,
      assets: pt.balance,
      liabilitiesNet: 0,
      netWorth: pt.balance,
    }));
  }

  const chartByLowerName = new Map<string, ChartDataSet>();
  for (const ds of liabilityChartSets) {
    if (ds.label) chartByLowerName.set(ds.label.trim().toLowerCase(), ds);
  }

  // Pre-collect double-entry net deltas by liability account ID & date for backward reconstruction
  const deltasByAccount = new Map<string, Array<{ date: string; delta: Decimal }>>();
  const liabilityIds = new Set(activeLiabilities.map((a) => String(a.id)));

  for (const g of transactions) {
    for (const s of g.attributes.transactions ?? []) {
      const rawDate = (s.date ?? "").trim();
      const ymd = /^\d{4}-\d{2}-\d{2}/.test(rawDate) ? rawDate.slice(0, 10) : extractLocalDate(rawDate);
      if (!ymd) continue;
      const amtPrimary = toPrimary(new Decimal(s.amount || 0).abs(), s.currency_code).abs();
      if (amtPrimary.lte(0)) continue;

      const srcId = s.source_id ? String(s.source_id) : "";
      const destId = s.destination_id ? String(s.destination_id) : "";

      if (destId && liabilityIds.has(destId)) {
        const list = deltasByAccount.get(destId) ?? [];
        list.push({ date: ymd, delta: amtPrimary });
        deltasByAccount.set(destId, list);
      }
      if (srcId && liabilityIds.has(srcId)) {
        const list = deltasByAccount.get(srcId) ?? [];
        list.push({ date: ymd, delta: amtPrimary.neg() });
        deltasByAccount.set(srcId, list);
      }
    }
  }

  const cleanToday = todayIso.slice(0, 10);

  return assetSeries.map((pt) => {
    let liabilitiesNetDec = new Decimal(0);

    for (const acc of activeLiabilities) {
      const isCredit = acc.attributes.liability_direction === "credit";
      const ds = chartByLowerName.get(acc.attributes.name.trim().toLowerCase());
      if (ds) {
        const map = normaliseChartDatasetEntries(ds);
        if (map.has(pt.fullDate)) {
          const rawVal = map.get(pt.fullDate)!;
          const primVal = toPrimary(rawVal, ds.currency_code || acc.attributes.currency_code);
          const signedVal = isCredit ? primVal.abs() : primVal.gt(0) ? primVal.neg() : primVal;
          liabilitiesNetDec = liabilitiesNetDec.plus(signedVal);
          continue;
        }
      }

      // Backward reconstruction from today's balance
      const remainingNow = toPrimary(getLiabilityRemainingAmount(acc), acc.attributes.currency_code);
      let signedOnDate = isCredit ? remainingNow : remainingNow.neg();
      const accDeltas = deltasByAccount.get(String(acc.id)) ?? [];

      for (const entry of accDeltas) {
        if (pt.fullDate < cleanToday && entry.date > pt.fullDate && entry.date <= cleanToday) {
          signedOnDate = signedOnDate.minus(entry.delta);
        } else if (pt.fullDate > cleanToday && entry.date > cleanToday && entry.date <= pt.fullDate) {
          signedOnDate = signedOnDate.plus(entry.delta);
        }
      }

      liabilitiesNetDec = liabilitiesNetDec.plus(signedOnDate);
    }

    const liabilitiesNet = liabilitiesNetDec.toDecimalPlaces(2).toNumber();
    const netWorth = new Decimal(pt.balance).plus(liabilitiesNetDec).toDecimalPlaces(2).toNumber();

    return {
      fullDate: pt.fullDate,
      displayDate: pt.displayDate,
      assets: pt.balance,
      liabilitiesNet,
      netWorth,
    };
  });
}

export interface CurrencyExposureRow {
  code: string;
  symbol: string;
  decimals: number;
  nativeTotal: Decimal;
  primaryTotal: Decimal;
  sharePct: number;
  isPrimary: boolean;
  fxSensitivity5Pct: Decimal;
  accountCount: number;
}

/**
 * Computes multi-currency portfolio exposure across active accounts and the +/-5% FX impact
 * in primary currency for non-primary holdings.
 */
export function computeCurrencyExposure(params: {
  accounts: Resource<Account>[];
  primaryCode: string;
  toPrimary: (amount: string | number | Decimal, code?: string | null) => Decimal;
}): { rows: CurrencyExposureRow[]; totalPrimary: Decimal; foreignSharePct: number } {
  const { accounts, primaryCode, toPrimary } = params;
  const primaryUpper = primaryCode.trim().toUpperCase();

  const map = new Map<
    string,
    { symbol: string; decimals: number; nativeTotal: Decimal; primaryTotal: Decimal; count: number }
  >();

  let totalPositivePrimary = new Decimal(0);

  for (const acc of accounts) {
    if (acc.attributes.active === false) continue;
    const code = (acc.attributes.currency_code || primaryUpper).trim().toUpperCase();
    const native = new Decimal(acc.attributes.current_balance || 0);
    const prim = toPrimary(native, code);
    if (prim.gt(0)) totalPositivePrimary = totalPositivePrimary.plus(prim);

    const cur = map.get(code) ?? {
      symbol: acc.attributes.currency_symbol || "",
      decimals: acc.attributes.currency_decimal_places ?? 2,
      nativeTotal: new Decimal(0),
      primaryTotal: new Decimal(0),
      count: 0,
    };
    cur.nativeTotal = cur.nativeTotal.plus(native);
    cur.primaryTotal = cur.primaryTotal.plus(prim);
    cur.count++;
    map.set(code, cur);
  }

  let foreignPrimary = new Decimal(0);
  const rows: CurrencyExposureRow[] = [...map.entries()]
    .map(([code, d]) => {
      const isPrimary = code === primaryUpper;
      if (!isPrimary && d.primaryTotal.gt(0)) {
        foreignPrimary = foreignPrimary.plus(d.primaryTotal);
      }
      const sharePct =
        totalPositivePrimary.gt(0) && d.primaryTotal.gt(0)
          ? d.primaryTotal.div(totalPositivePrimary).mul(100).toDecimalPlaces(1).toNumber()
          : 0;
      return {
        code,
        symbol: d.symbol,
        decimals: d.decimals,
        nativeTotal: d.nativeTotal,
        primaryTotal: d.primaryTotal,
        sharePct,
        isPrimary,
        fxSensitivity5Pct: isPrimary ? new Decimal(0) : d.primaryTotal.abs().mul("0.05"),
        accountCount: d.count,
      };
    })
    .sort((a, b) => b.primaryTotal.comparedTo(a.primaryTotal));

  const foreignSharePct = totalPositivePrimary.gt(0)
    ? foreignPrimary.div(totalPositivePrimary).mul(100).toDecimalPlaces(1).toNumber()
    : 0;

  return { rows, totalPrimary: totalPositivePrimary, foreignSharePct };
}

export interface DailyAssetPoint {
  fullDate: string;
  displayDate: string;
  balance: number;
}

/**
 * Reconstructs a day-by-day primary-currency asset balance series from `startDate` through
 * `min(endDate, todayIso)` by walking backward from each active account's current balance using
 * the period's transactions. Solves Firefly III's `/chart/account/overview` collapsing single-month
 * ranges (like "This month" or "Last month") into a single static point.
 */
export function buildDailyAssetTrajectory(params: {
  accounts: Resource<Account>[];
  transactions: Resource<TransactionGroup>[];
  startDate: string;
  endDate: string;
  todayIso: string;
  toPrimary: (amount: string | number | Decimal, code?: string | null) => Decimal;
}): DailyAssetPoint[] {
  const { accounts, transactions, startDate, endDate, todayIso, toPrimary } = params;
  const cleanStart = startDate.slice(0, 10);
  const cleanEnd = endDate.slice(0, 10);
  const cleanToday = todayIso.slice(0, 10);
  if (!cleanStart || !cleanEnd || cleanStart > cleanEnd) return [];

  // Cap future dates at today so "This month" plots up through today instead of flat future days
  const effectiveEnd =
    cleanStart <= cleanToday && cleanEnd > cleanToday ? cleanToday : cleanEnd;

  const activeAssets = accounts.filter((a) => a.attributes.active !== false);
  const accountIds = new Set(activeAssets.map((a) => String(a.id)));
  const accountCurrencyById = new Map<string, string>();

  let currentTotalPrimary = new Decimal(0);
  for (const acc of activeAssets) {
    const code = acc.attributes.currency_code || "";
    accountCurrencyById.set(String(acc.id), code);
    currentTotalPrimary = currentTotalPrimary.plus(
      toPrimary(new Decimal(acc.attributes.current_balance || 0), code),
    );
  }

  // Group net primary-currency deltas by YYYY-MM-DD across the included asset accounts
  const dailyNetDelta = new Map<string, Decimal>();
  for (const g of transactions) {
    for (const s of g.attributes.transactions ?? []) {
      const rawDate = (s.date ?? "").trim();
      const ymd = /^\d{4}-\d{2}-\d{2}/.test(rawDate) ? rawDate.slice(0, 10) : extractLocalDate(rawDate);
      if (!ymd) continue;

      const srcId = s.source_id ? String(s.source_id) : "";
      const destId = s.destination_id ? String(s.destination_id) : "";
      const srcIn = Boolean(srcId && accountIds.has(srcId));
      const destIn = Boolean(destId && accountIds.has(destId));

      if (!srcIn && !destIn) continue;

      let amtDec = new Decimal(0);
      try {
        amtDec = new Decimal(s.amount || 0).abs();
      } catch {
        continue;
      }
      if (amtDec.lte(0)) continue;

      // Transfers between two included accounts have zero net impact on total assets (aside from FX diff)
      let delta = new Decimal(0);
      if (destIn) {
        const destCode = accountCurrencyById.get(destId) || s.currency_code;
        const useForeign =
          s.foreign_amount &&
          s.foreign_currency_code &&
          destCode &&
          s.foreign_currency_code.toUpperCase() === destCode.toUpperCase();
        const destVal = useForeign
          ? toPrimary(new Decimal(s.foreign_amount!).abs(), s.foreign_currency_code)
          : toPrimary(amtDec, s.currency_code);
        delta = delta.plus(destVal);
      }
      if (srcIn) {
        const srcVal = toPrimary(amtDec, s.currency_code);
        delta = delta.minus(srcVal);
      }

      if (!delta.isZero()) {
        dailyNetDelta.set(ymd, (dailyNetDelta.get(ymd) ?? new Decimal(0)).plus(delta));
      }
    }
  }

  // Generate calendar days from cleanStart to effectiveEnd
  const days: string[] = [];
  const [sy, sm, sd] = parseIsoCalendarParts(cleanStart);
  const [ey, em, ed] = parseIsoCalendarParts(effectiveEnd);
  if (!sy || !sm || !sd || !ey || !em || !ed) return [];

  const cursor = new Date(Date.UTC(sy, sm - 1, sd));
  const endUtc = new Date(Date.UTC(ey, em - 1, ed));
  let guard = 0;
  while (cursor <= endUtc && guard < 400) {
    const y = cursor.getUTCFullYear();
    const m = String(cursor.getUTCMonth() + 1).padStart(2, "0");
    const d = String(cursor.getUTCDate()).padStart(2, "0");
    days.push(`${y}-${m}-${d}`);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    guard++;
  }

  if (days.length === 0) return [];

  // Anchor at effectiveEnd: walk from todayIso to effectiveEnd first if they differ
  let running = currentTotalPrimary;
  if (effectiveEnd < cleanToday) {
    for (const [ymd, delta] of dailyNetDelta.entries()) {
      if (ymd > effectiveEnd && ymd <= cleanToday) {
        running = running.minus(delta);
      }
    }
  } else if (effectiveEnd > cleanToday) {
    for (const [ymd, delta] of dailyNetDelta.entries()) {
      if (ymd > cleanToday && ymd <= effectiveEnd) {
        running = running.plus(delta);
      }
    }
  }

  // Walk backward from effectiveEnd down to cleanStart
  const pointsReversed: DailyAssetPoint[] = [];
  for (let i = days.length - 1; i >= 0; i--) {
    const day = days[i];
    pointsReversed.push({
      fullDate: day,
      displayDate: day.slice(5),
      balance: running.toDecimalPlaces(2).toNumber(),
    });
    const deltaOnDay = dailyNetDelta.get(day);
    if (deltaOnDay) {
      running = running.minus(deltaOnDay);
    }
  }

  return pointsReversed.reverse();
}

/**
 * Computes a zoomed, padded Y-axis domain `[min, max]` so subtle daily balance changes
 * (e.g. +/- 15 BHD on a 4,400 BHD portfolio) remain clearly visible instead of flattening out.
 */
export function computeChartYDomain(values: number[]): [number, number] | undefined {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return undefined;
  let min = finite[0];
  let max = finite[0];
  for (const v of finite) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min;
  const pad = span > 0 ? span * 0.2 : Math.max(Math.abs(max) * 0.02, 5);
  const lower = min >= 0 ? Math.max(0, Math.floor(min - pad)) : Math.floor(min - pad);
  const upper = Math.ceil(max + pad);
  return [lower, upper === lower ? upper + 1 : upper];
}


