import type { ExchangeRate, Resource, TransactionGroup } from "@/lib/firefly/types";
import type { ParsedTransactionDraft } from "@/lib/ai-ramble-parser";
import { rateFrom, rateTo } from "@/lib/currency-settings";

export interface MerchantMemoryEntry {
  merchant: string;
  category?: string;
  budget?: string;
  account?: string;
  currency?: string;
  count: number;
}

export interface FinancialDigest {
  totalSpent30d: number;
  totalIncome30d: number;
  net30d: number;
  topCategories: Array<{ name: string; total: number }>;
  exchangeRates: Array<{ pair: string; rate: string; date: string }>;
}

/**
 * Builds a compact merchant memory map from recent transactions so AI can
 * auto-suggest category, budget, and source account for known merchants.
 */
export function buildMerchantMemoryMap(
  groups: Array<Pick<Resource<TransactionGroup>, "attributes">>,
  maxEntries = 40,
): MerchantMemoryEntry[] {
  const map = new Map<
    string,
    {
      merchant: string;
      categories: Map<string, number>;
      budgets: Map<string, number>;
      accounts: Map<string, number>;
      currency?: string;
      count: number;
    }
  >();

  for (const g of groups) {
    for (const s of g.attributes.transactions) {
      if (s.type !== "withdrawal") continue;
      const rawName = (s.destination_name || s.description || "").trim();
      if (!rawName || rawName.length < 2) continue;
      const key = rawName.toLowerCase();
      let entry = map.get(key);
      if (!entry) {
        entry = {
          merchant: rawName,
          categories: new Map(),
          budgets: new Map(),
          accounts: new Map(),
          currency: s.currency_code ?? undefined,
          count: 0,
        };
        map.set(key, entry);
      }
      entry.count++;
      if (s.category_name) {
        entry.categories.set(s.category_name, (entry.categories.get(s.category_name) ?? 0) + 1);
      }
      if (s.budget_name) {
        entry.budgets.set(s.budget_name, (entry.budgets.get(s.budget_name) ?? 0) + 1);
      }
      if (s.source_name) {
        entry.accounts.set(s.source_name, (entry.accounts.get(s.source_name) ?? 0) + 1);
      }
    }
  }

  const topKey = (m: Map<string, number>) => {
    let best: string | undefined;
    let bestCount = 0;
    for (const [k, v] of m) {
      if (v > bestCount) {
        best = k;
        bestCount = v;
      }
    }
    return best;
  };

  return [...map.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, maxEntries)
    .map((e) => ({
      merchant: e.merchant,
      category: topKey(e.categories),
      budget: topKey(e.budgets),
      account: topKey(e.accounts),
      currency: e.currency,
      count: e.count,
    }));
}

/**
 * Computes a compact 30-day cash-flow and FX digest for AI Q&A and context.
 */
export function buildFinancialDigestSnapshot(
  groups: Array<Pick<Resource<TransactionGroup>, "attributes">>,
  rates: Array<Pick<Resource<ExchangeRate>, "id" | "attributes">> = [],
): FinancialDigest {
  let totalSpent30d = 0;
  let totalIncome30d = 0;
  const catTotals = new Map<string, number>();

  for (const g of groups) {
    for (const s of g.attributes.transactions) {
      const amt = Number(s.amount || 0);
      if (!Number.isFinite(amt) || amt <= 0) continue;
      if (s.type === "withdrawal") {
        totalSpent30d += amt;
        const cat = s.category_name || "Uncategorized";
        catTotals.set(cat, (catTotals.get(cat) ?? 0) + amt);
      } else if (s.type === "deposit") {
        totalIncome30d += amt;
      }
    }
  }

  const topCategories = [...catTotals.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, total]) => ({ name, total: Number(total.toFixed(3)) }));

  const seenPairs = new Set<string>();
  const exchangeRates: Array<{ pair: string; rate: string; date: string }> = [];
  const sortedRates = [...rates].sort((a, b) =>
    String(b.attributes.date).localeCompare(String(a.attributes.date)),
  );
  for (const r of sortedRates) {
    const pair = `${rateFrom(r)}→${rateTo(r)}`;
    if (seenPairs.has(pair)) continue;
    seenPairs.add(pair);
    exchangeRates.push({
      pair,
      rate: String(r.attributes.rate),
      date: String(r.attributes.date).slice(0, 10),
    });
    if (exchangeRates.length >= 10) break;
  }

  return {
    totalSpent30d: Number(totalSpent30d.toFixed(3)),
    totalIncome30d: Number(totalIncome30d.toFixed(3)),
    net30d: Number((totalIncome30d - totalSpent30d).toFixed(3)),
    topCategories,
    exchangeRates,
  };
}

/**
 * Safely evaluates simple inline math expressions (e.g. "3 * 2.5", "12 + 4.50", "20 - 3.25", "15 / 3")
 * and replaces them in the text with their computed decimal value.
 */
export function evaluateInlineMath(text: string): string {
  return text.replace(
    /(?<![\d.])(\d+(?:\.\d{1,4})?)\s*([+\-*/x×])\s*(\d+(?:\.\d{1,4})?)(?![\d.])/gi,
    (match, aStr: string, op: string, bStr: string) => {
      const a = Number(aStr);
      const b = Number(bStr);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return match;
      let res: number;
      if (op === "+") res = a + b;
      else if (op === "-") res = a - b;
      else if (op === "*" || op === "x" || op === "X" || op === "×") res = a * b;
      else if (op === "/") {
        if (b === 0) return match;
        res = a / b;
      } else return match;
      if (!Number.isFinite(res) || res < 0) return match;
      return Number(res.toFixed(4)).toString();
    },
  );
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function shiftIsoDate(todayIso: string, deltaDays: number): string {
  const [y, m, d] = todayIso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + deltaDays));
  return dt.toISOString().slice(0, 10);
}

/**
 * Resolves natural relative dates: today, yesterday, tomorrow, "N days ago",
 * "last week", "last monday".."last sunday", or explicit YYYY-MM-DD.
 */
export function resolveNaturalDate(text: string, todayIso: string): string {
  const explicit = text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (explicit) return explicit[1];

  const lower = text.toLowerCase();
  if (/\byesterday\b/.test(lower)) return shiftIsoDate(todayIso, -1);
  if (/\btomorrow\b/.test(lower)) return shiftIsoDate(todayIso, 1);
  if (/\blast\s+week\b/.test(lower)) return shiftIsoDate(todayIso, -7);

  const daysAgo = lower.match(/\b(\d{1,2})\s+days?\s+ago\b/);
  if (daysAgo) return shiftIsoDate(todayIso, -Number(daysAgo[1]));

  const weekdayMatch = lower.match(
    /\b(?:(last|on)\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/,
  );
  if (weekdayMatch) {
    const targetDow = WEEKDAYS.indexOf(weekdayMatch[2]);
    const [y, m, d] = todayIso.split("-").map(Number);
    const currentDow = new Date(Date.UTC(y, (m || 1) - 1, d || 1)).getUTCDay();
    let diff = currentDow - targetDow;
    if (diff <= 0) diff += 7;
    return shiftIsoDate(todayIso, -diff);
  }

  return todayIso;
}

/**
 * Checks if a transaction draft closely matches a recent transaction (same amount,
 * date within ±1 day, and overlapping description or merchant).
 */
export function findPotentialDuplicate(
  draft: Pick<ParsedTransactionDraft, "action_type" | "amount" | "date" | "description" | "destination_name">,
  recentGroups: Array<Pick<Resource<TransactionGroup>, "id" | "attributes">>,
): { groupId: string; description: string; date: string; amount: string } | null {
  if (draft.action_type && draft.action_type !== "transaction") return null;
  const draftAmt = Number(draft.amount || 0);
  if (!Number.isFinite(draftAmt) || draftAmt <= 0) return null;

  const draftTime = Date.parse(draft.date.slice(0, 10));
  const draftText = `${draft.description} ${draft.destination_name}`.toLowerCase();

  for (const g of recentGroups) {
    for (const s of g.attributes.transactions) {
      const sAmt = Number(s.amount || 0);
      if (Math.abs(sAmt - draftAmt) > 0.001) continue;
      const sDate = String(s.date).slice(0, 10);
      const sTime = Date.parse(sDate);
      if (Number.isFinite(draftTime) && Number.isFinite(sTime)) {
        if (Math.abs(draftTime - sTime) > 86_400_000) continue;
      }
      const sText = `${s.description || ""} ${s.destination_name || ""}`.toLowerCase();
      const draftTokens = draftText.split(/[^a-z0-9]+/i).filter((t) => t.length >= 3);
      const overlap = draftTokens.some((t) => sText.includes(t));
      if (overlap || draftTokens.length === 0) {
        return {
          groupId: g.id,
          description: s.description || s.destination_name || "Transaction",
          date: sDate,
          amount: String(s.amount),
        };
      }
    }
  }
  return null;
}
