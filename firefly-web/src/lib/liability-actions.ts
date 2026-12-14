import Decimal from "decimal.js";
import type { Account, Category, NewSplit, Resource } from "@/lib/firefly/types";

export type AccountStatusFilter = "active" | "inactive" | "all";

export type LiabilityActionKind = "give" | "take" | "pay" | "collect";

export interface LiabilityCategoryPrefs {
  /** Lending money out ("+ Lend") */
  giveCategory?: string;
  /** Borrowing money ("+ Borrow") */
  takeCategory?: string;
  /** Paying back a loan/debt you owe ("I'm paying") */
  payCategory?: string;
  /** Collecting repayment from someone who owes you ("They paid me") */
  collectCategory?: string;
  /** Legacy fallback for "Owed to me" (credit) */
  owedToMeCategory: string;
  /** Legacy fallback for "I owe" (debit) */
  iOweCategory: string;
}

export const LIABILITY_CATEGORY_STORAGE_KEY = "ff_liability_category_prefs_v1";

const LIABILITY_ACCOUNT_TYPES = new Set([
  "liability",
  "liabilities",
  "loan",
  "debt",
  "mortgage",
]);

export function isLiabilityAccount(acc: Resource<Account> | null | undefined): boolean {
  if (!acc) return false;
  const t = String(acc.attributes.type || "").toLowerCase().trim();
  return LIABILITY_ACCOUNT_TYPES.has(t) || Boolean(acc.attributes.liability_type);
}

/**
 * Filters accounts by active/inactive status.
 * Firefly III treats `active === false` as inactive; `active === true` or `undefined` is active.
 */
export function filterAccountsByStatus<T extends { attributes: { active?: boolean } }>(
  accounts: T[],
  status: AccountStatusFilter,
): T[] {
  if (status === "all") return accounts;
  if (status === "inactive") return accounts.filter((a) => a.attributes.active === false);
  return accounts.filter((a) => a.attributes.active !== false);
}

export function countAccountsByStatus<T extends { attributes: { active?: boolean } }>(
  accounts: T[],
): { active: number; inactive: number; all: number } {
  let active = 0;
  let inactive = 0;
  for (const a of accounts) {
    if (a.attributes.active === false) inactive += 1;
    else active += 1;
  }
  return { active, inactive, all: accounts.length };
}

/**
 * Returns the remaining unsettled principal on a liability account as a non-negative Decimal.
 * - "Owed to me" (`credit`): positive balance is owed to the user (<= 0 means settled/overpaid -> 0).
 * - "I owe" (`debit`): negative balance is owed by the user (>= 0 means settled/overpaid -> 0).
 */
export function getLiabilityRemainingAmount(account: Resource<Account> | null | undefined): Decimal {
  if (!account) return new Decimal(0);
  try {
    const bal = new Decimal(account.attributes.current_balance ?? 0);
    const isCredit = account.attributes.liability_direction === "credit";
    if (isCredit) {
      return bal.gt(0) ? bal : new Decimal(0);
    }
    return bal.lt(0) ? bal.abs() : new Decimal(0);
  } catch {
    return new Decimal(0);
  }
}

export function getCurrencySettlementEpsilon(decimalPlaces?: number | null): Decimal {
  const dp = typeof decimalPlaces === "number" && decimalPlaces >= 0 && decimalPlaces <= 8 ? decimalPlaces : 2;
  return new Decimal(10).pow(-dp).div(2);
}

/**
 * Returns true when a liability account's remaining balance is 0 (or within rounding epsilon),
 * meaning it is settled and eligible for a 1-tap "Close loan" action.
 */
export function isLiabilitySettled(account: Resource<Account> | null | undefined): boolean {
  if (!account || !isLiabilityAccount(account)) return false;
  const remaining = getLiabilityRemainingAmount(account);
  const epsilon = getCurrencySettlementEpsilon(account.attributes.currency_decimal_places);
  return remaining.lte(epsilon);
}

/**
 * Evaluates whether a liability transaction settles the remaining balance and should
 * automatically close (deactivate) the liability account.
 */
export function evaluateLiabilityPayoff(params: {
  account: Resource<Account> | null | undefined;
  txType: "deposit" | "withdrawal" | "transfer";
  isSource: boolean;
  isDestination: boolean;
  amount: string | number | Decimal;
}): {
  isRepayment: boolean;
  previousRemaining: Decimal;
  remainingAfter: Decimal;
  shouldAutoClose: boolean;
} {
  const { account, txType, isSource, isDestination } = params;
  if (!account || !isLiabilityAccount(account)) {
    return {
      isRepayment: false,
      previousRemaining: new Decimal(0),
      remainingAfter: new Decimal(0),
      shouldAutoClose: false,
    };
  }

  let absAmount = new Decimal(0);
  try {
    absAmount = new Decimal(params.amount || 0).abs();
  } catch {
    absAmount = new Decimal(0);
  }

  const isCredit = account.attributes.liability_direction === "credit";
  // "Owed to me" repayment = deposit from liability -> asset
  // "I owe" repayment = withdrawal from asset -> liability
  const isRepayment = isCredit
    ? txType === "deposit" && isSource
    : txType === "withdrawal" && isDestination;

  const previousRemaining = getLiabilityRemainingAmount(account);
  const remainingAfter = isRepayment ? previousRemaining.minus(absAmount) : previousRemaining;
  const epsilon = getCurrencySettlementEpsilon(account.attributes.currency_decimal_places);

  const shouldAutoClose =
    isRepayment &&
    account.attributes.active !== false &&
    absAmount.gt(0) &&
    previousRemaining.gt(epsilon) &&
    remainingAfter.lte(epsilon);

  return {
    isRepayment,
    previousRemaining,
    remainingAfter: remainingAfter.gt(0) ? remainingAfter : new Decimal(0),
    shouldAutoClose,
  };
}

/**
 * Builds a complete Firefly III PUT `/accounts/{id}` payload for a liability account,
 * preserving required metadata so Firefly III does not wipe fields on update.
 */
export function buildLiabilityUpdatePayload(
  account: Resource<Account>,
  overrides: Partial<Account>,
): Partial<Account> {
  const a = account.attributes;
  const liabType =
    a.liability_type ||
    (a.type === "debt" ? "debt" : a.type === "mortgage" ? "mortgage" : "loan");

  return {
    name: a.name,
    liability_type: liabType,
    liability_direction: a.liability_direction || "debit",
    active: a.active ?? true,
    include_net_worth: a.include_net_worth ?? true,
    ...(a.iban ? { iban: a.iban } : {}),
    ...(a.account_number ? { account_number: a.account_number } : {}),
    ...(a.notes ? { notes: a.notes } : {}),
    ...overrides,
  };
}

export function appendAccountNote(existingNotes: string | null | undefined, noteLine: string): string {
  const trimmedNew = noteLine.trim();
  const trimmedExisting = (existingNotes ?? "").trim();
  if (!trimmedNew) return trimmedExisting;
  if (!trimmedExisting) return trimmedNew;
  return `${trimmedExisting}\n${trimmedNew}`;
}

/**
 * Builds the official Firefly III transaction split to forgive (write off) a lent loan
 * ("Owed to me" / credit liability) without touching any of the user's asset/bank accounts.
 *
 * Per Firefly III documentation:
 * "I am forgiving part of the loan. I do not expect the money back.
 *  Create a withdrawal from the liability into a (new) expense account (e.g. 'Loan Forgiveness')."
 */
export function buildForgiveLoanSplit(params: {
  account: Resource<Account>;
  amount: string | number | Decimal;
  date: string;
  expenseAccountName?: string;
  description?: string;
  categoryName?: string;
  notes?: string;
}): NewSplit {
  const a = params.account.attributes;
  const dp = typeof a.currency_decimal_places === "number" ? a.currency_decimal_places : 2;
  const cleanAmount = new Decimal(params.amount).abs().toFixed(dp);
  const destName = params.expenseAccountName?.trim() || "Loan Forgiveness";
  const desc = params.description?.trim() || `Loan Forgiven - ${a.name}`;
  const dateIso = params.date.includes("T") ? params.date : `${params.date}T12:00:00`;

  return {
    type: "withdrawal",
    date: dateIso,
    amount: cleanAmount,
    description: desc,
    source_id: String(params.account.id),
    destination_name: destName,
    ...(a.currency_code ? { currency_code: a.currency_code } : {}),
    ...(params.categoryName?.trim() ? { category_name: params.categoryName.trim() } : {}),
    tags: ["loan-forgiven"],
    ...(params.notes?.trim() ? { notes: params.notes.trim() } : {}),
  };
}

export function loadLocalLiabilityCategoryPrefs(): LiabilityCategoryPrefs | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(LIABILITY_CATEGORY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LiabilityCategoryPrefs>;
    const owedToMeCategory = typeof parsed.owedToMeCategory === "string" ? parsed.owedToMeCategory.trim() : "";
    const iOweCategory = typeof parsed.iOweCategory === "string" ? parsed.iOweCategory.trim() : "";
    return {
      giveCategory: typeof parsed.giveCategory === "string" ? parsed.giveCategory.trim() : "",
      takeCategory: typeof parsed.takeCategory === "string" ? parsed.takeCategory.trim() : "",
      payCategory: typeof parsed.payCategory === "string" ? parsed.payCategory.trim() : "",
      collectCategory: typeof parsed.collectCategory === "string" ? parsed.collectCategory.trim() : "",
      owedToMeCategory,
      iOweCategory,
    };
  } catch {
    return null;
  }
}

export function saveLocalLiabilityCategoryPrefs(prefs: LiabilityCategoryPrefs): void {
  if (typeof window === "undefined") return;
  try {
    const giveCategory = (prefs.giveCategory ?? "").trim();
    const takeCategory = (prefs.takeCategory ?? "").trim();
    const payCategory = (prefs.payCategory ?? "").trim();
    const collectCategory = (prefs.collectCategory ?? "").trim();
    const owedToMeCategory = (prefs.owedToMeCategory || collectCategory || giveCategory).trim();
    const iOweCategory = (prefs.iOweCategory || payCategory || takeCategory).trim();
    window.localStorage.setItem(
      LIABILITY_CATEGORY_STORAGE_KEY,
      JSON.stringify({
        giveCategory,
        takeCategory,
        payCategory,
        collectCategory,
        owedToMeCategory,
        iOweCategory,
      }),
    );
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Determines which of the 4 loan actions applies from direction + action/txType:
 * - give: lending money out ("Owed to me" / credit + advance / withdrawal)
 * - take: borrowing money ("I owe" / debit + advance / deposit)
 * - pay: paying back a loan you owe ("I owe" / debit + repay / withdrawal)
 * - collect: collecting repayment from someone who owes you ("Owed to me" / credit + repay / deposit)
 */
export function resolveLiabilityActionKind(params: {
  direction?: "credit" | "debit" | string | null;
  action?: "repay" | "advance" | LiabilityActionKind;
  txType?: "deposit" | "withdrawal" | string;
}): LiabilityActionKind {
  if (
    params.action === "give" ||
    params.action === "take" ||
    params.action === "pay" ||
    params.action === "collect"
  ) {
    return params.action;
  }
  const isCredit = params.direction === "credit";
  if (params.action === "advance") return isCredit ? "give" : "take";
  if (params.action === "repay") return isCredit ? "collect" : "pay";
  if (params.txType === "withdrawal") return isCredit ? "give" : "pay";
  if (params.txType === "deposit") return isCredit ? "collect" : "take";
  return isCredit ? "collect" : "pay";
}

/**
 * Resolves the default category name for a liability transaction across the 4 actions
 * (`give`, `take`, `pay`, `collect`), with seamless fallback to legacy `owedToMeCategory` / `iOweCategory`.
 */
export function resolveLiabilityCategory(params: {
  direction?: "credit" | "debit" | string | null;
  action?: "repay" | "advance" | LiabilityActionKind;
  txType?: "deposit" | "withdrawal" | string;
  prefs?: Partial<LiabilityCategoryPrefs> | null;
  categories?: Array<Resource<Category>> | string[];
}): string {
  const kind = resolveLiabilityActionKind(params);
  const isCredit = kind === "give" || kind === "collect";
  const local = loadLocalLiabilityCategoryPrefs();

  const pick = (key: "giveCategory" | "takeCategory" | "payCategory" | "collectCategory") =>
    params.prefs?.[key]?.trim() || local?.[key]?.trim() || "";

  let configured = "";
  if (kind === "give") {
    configured = pick("giveCategory") || params.prefs?.owedToMeCategory?.trim() || local?.owedToMeCategory?.trim() || "";
  } else if (kind === "collect") {
    configured = pick("collectCategory") || params.prefs?.owedToMeCategory?.trim() || local?.owedToMeCategory?.trim() || "";
  } else if (kind === "take") {
    configured = pick("takeCategory") || params.prefs?.iOweCategory?.trim() || local?.iOweCategory?.trim() || "";
  } else {
    configured = pick("payCategory") || params.prefs?.iOweCategory?.trim() || local?.iOweCategory?.trim() || "";
  }

  if (configured) return configured;

  const names: string[] = (params.categories ?? []).map((c) =>
    typeof c === "string" ? c : c.attributes.name,
  );

  if (kind === "give") {
    const match = names.find((n) => /\b(lend|give)\b/i.test(n) && /loan|debt/i.test(n));
    if (match) return match;
  } else if (kind === "take") {
    const match = names.find((n) => /\b(borrow|take)\b/i.test(n) && /loan|debt/i.test(n));
    if (match) return match;
  } else if (kind === "collect") {
    const match = names.find((n) => /\b(collect|return|reimburse)\b/i.test(n) && /loan|debt/i.test(n));
    if (match) return match;
  } else if (kind === "pay") {
    const match = names.find((n) => /\b(repay|pay|installment)\b/i.test(n) && /loan|debt/i.test(n));
    if (match) return match;
  }

  if (isCredit) {
    const exactOwed = names.find((n) => /loan.*owed|owed.*me/i.test(n));
    if (exactOwed) return exactOwed;
  } else {
    const exactDebt = names.find((n) => /debt|repay|installment|loan/i.test(n) && !/owed to me/i.test(n));
    if (exactDebt) return exactDebt;
  }

  const anyLoan = names.find((n) => /loan|debt|liabilit/i.test(n));
  if (anyLoan) return anyLoan;

  return isCredit ? "Loan (Owed to me)" : "Loan";
}

/**
 * Builds a prefilled `/new` URL for recording a liability repayment or loan disbursement.
 *
 * Firefly III Accounting Rules for Liabilities:
 * - "Owed to me" (`liability_direction === "credit"`):
 *   - `action = "repay"` ("They paid me" / Collect): `type = "deposit"` (Income), `source_id = liability.id`, `destination_id = asset.id`
 *   - `action = "advance"` ("Lend more" / Give): `type = "withdrawal"` (Expense), `source_id = asset.id`, `destination_id = liability.id`
 * - "I owe" (`liability_direction !== "credit"`):
 *   - `action = "repay"` ("I'm paying" / Pay): `type = "withdrawal"` (Expense), `source_id = asset.id`, `destination_id = liability.id`
 *   - `action = "advance"` ("Borrow more" / Take): `type = "deposit"` (Income), `source_id = liability.id`, `destination_id = asset.id`
 */
export function buildLiabilityActionHref(params: {
  account: Resource<Account>;
  action: "repay" | "advance";
  prefs?: Partial<LiabilityCategoryPrefs> | null;
  categories?: Array<Resource<Category>> | string[];
  prefillAmount?: boolean;
}): string {
  const { account, action, prefs, categories, prefillAmount = action === "repay" } = params;
  const a = account.attributes;
  const isCredit = a.liability_direction === "credit";

  // Determine Firefly III transaction type:
  // Money coming into user's asset account from liability -> deposit (Income)
  // Money leaving user's asset account into liability -> withdrawal (Expense)
  const txType: "deposit" | "withdrawal" =
    (isCredit && action === "repay") || (!isCredit && action === "advance")
      ? "deposit"
      : "withdrawal";

  const category = resolveLiabilityCategory({
    direction: isCredit ? "credit" : "debit",
    action,
    txType,
    prefs,
    categories,
  });

  let description: string;
  if (isCredit) {
    description = action === "repay" ? `Collect Loan - ${a.name}` : `Loan to ${a.name}`;
  } else {
    description = action === "repay" ? `Loan Payment - ${a.name}` : `Loan from ${a.name}`;
  }

  const q = new URLSearchParams();
  q.set("type", txType);
  q.set("liabilityId", String(account.id));
  q.set("counterparty", a.name);
  q.set("description", description);
  if (category) q.set("category", category);

  if (prefillAmount) {
    try {
      const bal = new Decimal(a.current_balance ?? 0).abs();
      if (bal.gt(0)) {
        q.set("amount", bal.toString());
      }
    } catch {
      // ignore invalid balance
    }
  }

  return `/new?${q.toString()}`;
}

export type AccountSortMode = "default" | "balance-desc" | "balance-asc" | "name-asc";

/**
 * Filters (optional hide-zero-balance) and sorts an account list by display order.
 */
export function applyAccountDisplayOptions(
  accounts: Resource<Account>[],
  opts: {
    hideZeroBalance?: boolean;
    sortBy?: AccountSortMode;
    toPrimaryBalance?: (acc: Resource<Account>) => Decimal;
  },
): Resource<Account>[] {
  const { hideZeroBalance = false, sortBy = "default", toPrimaryBalance } = opts;

  const list = hideZeroBalance
    ? accounts.filter((acc) => {
        try {
          return new Decimal(acc.attributes.current_balance ?? 0).abs().gte("0.00001");
        } catch {
          return true;
        }
      })
    : accounts.slice();

  if (sortBy === "default") return list;

  if (sortBy === "name-asc") {
    return list.sort((a, b) =>
      (a.attributes.name || "").localeCompare(b.attributes.name || "", undefined, {
        sensitivity: "base",
      }),
    );
  }

  const getBal = (acc: Resource<Account>): Decimal => {
    try {
      return toPrimaryBalance ? toPrimaryBalance(acc) : new Decimal(acc.attributes.current_balance ?? 0);
    } catch {
      return new Decimal(0);
    }
  };

  return list.sort((a, b) => {
    const ba = getBal(a);
    const bb = getBal(b);
    const cmp = sortBy === "balance-desc" ? bb.comparedTo(ba) : ba.comparedTo(bb);
    if (cmp !== 0) return cmp;
    return (a.attributes.name || "").localeCompare(b.attributes.name || "", undefined, {
      sensitivity: "base",
    });
  });
}
