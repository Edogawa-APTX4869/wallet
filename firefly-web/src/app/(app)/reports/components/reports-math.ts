import Decimal from "decimal.js";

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
}

export interface OutlookProjectionResult {
  dailyBalances: DailyProjection[];
  minBalance: Decimal;
  minBalanceDate: string;
  endingBalance: Decimal;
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
 * Projects daily cash balance forward 30 days factoring recurrences and unpaid bills.
 */
export function project30DayCashOutlook(params: {
  startingBalance: Decimal | number | string;
  startDate: string;
  recurrences: RecurrenceConfig[];
  unpaidBills: UnpaidBillConfig[];
}): OutlookProjectionResult {
  const { startingBalance, startDate, recurrences, unpaidBills } = params;
  let running = new Decimal(startingBalance || 0);
  const dailyBalances: DailyProjection[] = [];

  let minBalance = running;
  let minBalanceDate = startDate;

  const parts = startDate.split("-").map(Number);
  const baseDate = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));

  for (let dayOffset = 1; dayOffset <= 30; dayOffset++) {
    const targetDate = new Date(
      Date.UTC(baseDate.getUTCFullYear(), baseDate.getUTCMonth(), baseDate.getUTCDate() + dayOffset),
    );
    const year = targetDate.getUTCFullYear();
    const month = String(targetDate.getUTCMonth() + 1).padStart(2, "0");
    const day = String(targetDate.getUTCDate()).padStart(2, "0");
    const targetDateStr = `${year}-${month}-${day}`;

    // 1. Process recurrences
    for (const rec of recurrences) {
      if (doesRecurrenceMatchDate(rec, targetDateStr)) {
        const amt = new Decimal(rec.amount || 0).abs();
        if (rec.type === "income") {
          running = running.plus(amt);
        } else {
          running = running.minus(amt);
        }
      }
    }

    // 2. Process unpaid bills matching this date
    for (const bill of unpaidBills) {
      if (bill.dueDate === targetDateStr) {
        const amt = new Decimal(bill.amount || 0).abs();
        running = running.minus(amt);
      }
    }

    dailyBalances.push({
      date: targetDateStr,
      balance: running,
    });

    if (running.lt(minBalance)) {
      minBalance = running;
      minBalanceDate = targetDateStr;
    }
  }

  return {
    dailyBalances,
    minBalance,
    minBalanceDate,
    endingBalance: running,
  };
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
