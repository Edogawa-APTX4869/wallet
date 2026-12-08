import Decimal from "decimal.js";
import type { Bill, NewSplit, Resource, Rule, RulePayload, TransactionGroup } from "@/lib/firefly/types";
import { isLoanPrincipalOrForgivenessSplit } from "@/lib/budget-analytics";

/**
 * Finds if an existing automatic rule is linked to a bill by name.
 */
export function findMatchingRuleForBill(
  rules: Resource<Rule>[] | undefined,
  billName: string,
): Resource<Rule> | undefined {
  if (!rules || !billName) return undefined;
  const target = billName.trim().toLowerCase();
  return rules.find((r) =>
    r.attributes.actions?.some(
      (a) => a.type === "link_to_bill" && a.value?.trim().toLowerCase() === target,
    ),
  );
}

export interface BillRuleConfig {
  billName: string;
  ruleGroupId: string;
  title?: string;
  keyword?: string;
  matchType?: "description_contains" | "description_is" | "description_starts";
  category?: string;
  budgetId?: string;
  tag?: string;
}

/**
 * Builds the payload for creating an automated rule linked to a bill.
 */
export function buildBillRulePayload(config: BillRuleConfig): RulePayload {
  const cleanName = config.billName.trim();
  const keyword = config.keyword?.trim() || cleanName;
  const matchType = config.matchType || "description_contains";

  const triggers = [
    {
      type: matchType,
      value: keyword,
      active: true,
    },
  ];

  const actions: RulePayload["actions"] = [
    {
      type: "link_to_bill",
      value: cleanName,
      active: true,
    },
  ];

  if (config.category?.trim()) {
    actions.push({
      type: "set_category",
      value: config.category.trim(),
      active: true,
    });
  }

  if (config.budgetId?.trim()) {
    actions.push({
      type: "set_budget",
      value: config.budgetId.trim(),
      active: true,
    });
  }

  if (config.tag?.trim()) {
    actions.push({
      type: "add_tag",
      value: config.tag.trim(),
      active: true,
    });
  }

  return {
    title: config.title?.trim() || `Auto-match bill: ${cleanName}`,
    rule_group_id: String(config.ruleGroupId),
    trigger: "store-journal",
    strict: true,
    stop_processing: false,
    active: true,
    triggers,
    actions,
  };
}

export interface QuickPayParams {
  billId: string;
  billName: string;
  amount: string;
  currencyCode?: string;
  sourceAccountId: string;
  date?: string;
  category?: string;
  notes?: string;
}

/**
 * Builds the NewSplit transaction payload for immediate quick bill payment.
 */
export function buildQuickPaySplit(params: QuickPayParams): NewSplit {
  return {
    type: "withdrawal",
    date: params.date || new Date().toISOString().slice(0, 10),
    amount: params.amount,
    description: params.billName.trim(),
    source_id: params.sourceAccountId,
    destination_name: params.billName.trim(),
    currency_code: params.currencyCode,
    bill_id: params.billId,
    bill_name: params.billName.trim(),
    category_name: params.category?.trim() || undefined,
    notes: params.notes?.trim() || undefined,
  };
}

/**
 * Builds the URL with query parameters to open the /new transaction creation form pre-filled for a bill.
 */
export function buildNewTransactionUrlForBill(params: {
  billId: string;
  billName: string;
  amount: string;
  currencyCode?: string;
  sourceId?: string;
  category?: string;
}): string {
  const q = new URLSearchParams();
  q.set("type", "withdrawal");
  q.set("amount", params.amount);
  q.set("description", params.billName);
  q.set("counterparty", params.billName);
  q.set("billId", params.billId);
  q.set("billName", params.billName);
  if (params.sourceId) q.set("sourceId", params.sourceId);
  if (params.category) q.set("category", params.category);
  if (params.currencyCode) q.set("foreignCode", params.currencyCode);
  return `/new?${q.toString()}`;
}

/** Converts a Firefly III bill frequency + skip count into a monthly cost multiplier. */
export function billFrequencyToMonthlyMultiplier(
  freq: Bill["repeat_freq"] | string | undefined,
  skip = 0,
): Decimal {
  const divisor = Math.max(1, (Number(skip) || 0) + 1);
  switch ((freq || "monthly").toLowerCase()) {
    case "weekly":
      return new Decimal(52).div(12).div(divisor);
    case "quarterly":
      return new Decimal(1).div(3).div(divisor);
    case "half-year":
      return new Decimal(1).div(6).div(divisor);
    case "yearly":
      return new Decimal(1).div(12).div(divisor);
    case "monthly":
    default:
      return new Decimal(1).div(divisor);
  }
}

export interface SubscriptionBurnSummary {
  activeCount: number;
  pausedCount: number;
  monthlyTotal: Decimal;
  annualTotal: Decimal;
  paidThisPeriod: Decimal;
  remainingThisPeriod: Decimal;
  paidCount: number;
  unpaidCount: number;
}

/** Computes normalized monthly and annualized subscription burn across all bills. */
export function computeSubscriptionBurnSummary(params: {
  bills: Resource<Bill>[];
  toPrimary: (amount: string | number | Decimal, code?: string | null) => Decimal;
}): SubscriptionBurnSummary {
  const { bills, toPrimary } = params;
  let activeCount = 0;
  let pausedCount = 0;
  let monthlyTotal = new Decimal(0);
  let paidThisPeriod = new Decimal(0);
  let remainingThisPeriod = new Decimal(0);
  let paidCount = 0;
  let unpaidCount = 0;

  for (const b of bills) {
    const a = b.attributes;
    if (a.active === false) {
      pausedCount++;
      continue;
    }
    activeCount++;
    const avgNative = new Decimal(a.amount_min || 0).plus(a.amount_max || 0).div(2);
    const avgPrimary = toPrimary(avgNative, a.currency_code).abs();
    const mult = billFrequencyToMonthlyMultiplier(a.repeat_freq, a.skip ?? 0);
    monthlyTotal = monthlyTotal.plus(avgPrimary.mul(mult));

    const isPaid = (a.paid_dates?.length ?? 0) > 0;
    if (isPaid) {
      paidCount++;
      paidThisPeriod = paidThisPeriod.plus(avgPrimary);
    } else {
      unpaidCount++;
      remainingThisPeriod = remainingThisPeriod.plus(avgPrimary);
    }
  }

  return {
    activeCount,
    pausedCount,
    monthlyTotal: monthlyTotal.toDecimalPlaces(2),
    annualTotal: monthlyTotal.mul(12).toDecimalPlaces(2),
    paidThisPeriod: paidThisPeriod.toDecimalPlaces(2),
    remainingThisPeriod: remainingThisPeriod.toDecimalPlaces(2),
    paidCount,
    unpaidCount,
  };
}

export interface UntrackedSubscriptionCandidate {
  payee: string;
  avgAmount: Decimal;
  minAmount: Decimal;
  maxAmount: Decimal;
  currencyCode: string;
  decimals: number;
  inferredFreq: Bill["repeat_freq"];
  inferredSkip: number;
  lastDate: string;
  occurrences: number;
  categoryName: string;
}

/**
 * Scans trailing withdrawals to discover recurring merchants (2+ charges with regular
 * weekly, bi-weekly, or monthly intervals and consistent amounts within +/-15%)
 * that are not yet tracked as an active Firefly III bill.
 */
export function detectUntrackedSubscriptions(params: {
  groups: Resource<TransactionGroup>[];
  existingBills: Resource<Bill>[];
  liabilityAccountIds?: ReadonlySet<string>;
  maxItems?: number;
}): UntrackedSubscriptionCandidate[] {
  const { groups, existingBills, liabilityAccountIds, maxItems = 6 } = params;

  const trackedNames = new Set<string>();
  for (const b of existingBills) {
    if (b.attributes.active === false) continue;
    const n = (b.attributes.name || "").trim().toLowerCase();
    if (n) trackedNames.add(n);
  }

  const byMerchant = new Map<
    string,
    {
      displayName: string;
      currencyCode: string;
      decimals: number;
      categoryName: string;
      entries: Array<{ date: string; ms: number; amount: Decimal }>;
    }
  >();

  for (const g of groups) {
    for (const s of g.attributes.transactions ?? []) {
      if (s.type !== "withdrawal") continue;
      if (isLoanPrincipalOrForgivenessSplit(s, liabilityAccountIds)) continue;
      if (s.bill_id || (s.bill_name && s.bill_name.trim() !== "")) continue;

      const rawName = (s.destination_name || s.description || "").trim();
      if (!rawName || rawName.length < 2) continue;
      const normKey = rawName.toLowerCase();
      // Skip if merchant matches an active bill name
      let alreadyTracked = false;
      for (const bn of trackedNames) {
        if (normKey === bn || normKey.includes(bn) || bn.includes(normKey)) {
          alreadyTracked = true;
          break;
        }
      }
      if (alreadyTracked) continue;

      const ymd = (s.date || "").slice(0, 10);
      const ms = Date.parse(`${ymd}T00:00:00Z`);
      if (!Number.isFinite(ms)) continue;
      let amt: Decimal;
      try {
        amt = new Decimal(s.amount || 0).abs();
      } catch {
        continue;
      }
      if (amt.lte(0)) continue;

      const cur = byMerchant.get(normKey) ?? {
        displayName: rawName,
        currencyCode: s.currency_code || "USD",
        decimals: s.currency_decimal_places ?? 2,
        categoryName: s.category_name || "",
        entries: [],
      };
      cur.entries.push({ date: ymd, ms, amount: amt });
      if (!cur.categoryName && s.category_name) cur.categoryName = s.category_name;
      byMerchant.set(normKey, cur);
    }
  }

  const candidates: UntrackedSubscriptionCandidate[] = [];

  for (const data of byMerchant.values()) {
    // Deduplicate same-day charges and sort chronologically
    const sorted = [...data.entries].sort((a, b) => a.ms - b.ms);
    if (sorted.length < 2) continue;

    // Check amount consistency (within +/- 15% of mean)
    const mean = sorted
      .reduce((s, e) => s.plus(e.amount), new Decimal(0))
      .div(sorted.length);
    if (mean.lte(0)) continue;
    const minAmt = sorted.reduce((m, e) => Decimal.min(m, e.amount), sorted[0].amount);
    const maxAmt = sorted.reduce((m, e) => Decimal.max(m, e.amount), sorted[0].amount);
    const spreadRatio = maxAmt.minus(minAmt).div(mean).toNumber();
    if (spreadRatio > 0.3) continue;

    // Compute consecutive day gaps
    const gaps: number[] = [];
    for (let i = 1; i < sorted.length; i++) {
      const days = Math.round((sorted[i].ms - sorted[i - 1].ms) / 86_400_000);
      if (days >= 4) gaps.push(days);
    }
    if (gaps.length === 0) continue;

    const avgGap = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    const allConsistent = gaps.every((g) => Math.abs(g - avgGap) <= 5);
    if (!allConsistent) continue;

    let inferredFreq: Bill["repeat_freq"] | null = null;
    let inferredSkip = 0;
    if (avgGap >= 5 && avgGap <= 9 && sorted.length >= 3) {
      inferredFreq = "weekly";
      inferredSkip = 0;
    } else if (avgGap >= 12 && avgGap <= 16 && sorted.length >= 2) {
      inferredFreq = "weekly";
      inferredSkip = 1;
    } else if (avgGap >= 25 && avgGap <= 35 && sorted.length >= 2) {
      inferredFreq = "monthly";
      inferredSkip = 0;
    }
    if (!inferredFreq) continue;

    candidates.push({
      payee: data.displayName,
      avgAmount: mean.toDecimalPlaces(data.decimals),
      minAmount: minAmt.toDecimalPlaces(data.decimals),
      maxAmount: maxAmt.toDecimalPlaces(data.decimals),
      currencyCode: data.currencyCode,
      decimals: data.decimals,
      inferredFreq,
      inferredSkip,
      lastDate: sorted[sorted.length - 1].date,
      occurrences: sorted.length,
      categoryName: data.categoryName,
    });
  }

  return candidates
    .sort((a, b) => {
      if (b.occurrences !== a.occurrences) return b.occurrences - a.occurrences;
      return b.avgAmount.comparedTo(a.avgAmount);
    })
    .slice(0, maxItems);
}

