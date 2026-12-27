import Decimal from "decimal.js";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type {
  Account,
  BasicSummary,
  Budget,
  ListResponse,
  NewSplit,
  Resource,
  SpentEntry,
  SummaryEntry,
  TransactionGroup,
  TransactionSplit,
} from "@/lib/firefly/types";

export type OptimisticTransactionGroup = Resource<TransactionGroup> & {
  __optimistic?: boolean;
  __offlinePending?: boolean;
  __offlineQueued?: boolean;
};

export interface OptimisticMutationHandle {
  rollback: () => void;
  reconcile: (serverGroup?: Resource<TransactionGroup>) => void;
}

export interface OptimisticCreateHandle extends OptimisticMutationHandle {
  optimisticGroup: OptimisticTransactionGroup;
}

export interface OptimisticDeleteHandle {
  rollback: () => void;
  settle: () => void;
}

type SplitLike = Partial<NewSplit | TransactionSplit>;

function safePositiveDecimal(raw: string | number | null | undefined): Decimal | null {
  if (raw === null || raw === undefined || raw === "") return null;
  try {
    const d = new Decimal(raw).abs();
    return d.isFinite() && d.gt(0) ? d : null;
  } catch {
    return null;
  }
}

function addDelta(map: Map<string, Decimal>, key: string, delta: Decimal) {
  if (delta.isZero()) return;
  const prev = map.get(key);
  const next = prev ? prev.plus(delta) : delta;
  if (next.isZero()) map.delete(key);
  else map.set(key, next);
}

function mergeDeltaMaps(a: Map<string, Decimal>, b: Map<string, Decimal>): Map<string, Decimal> {
  const out = new Map<string, Decimal>();
  for (const [k, v] of a.entries()) addDelta(out, k, v);
  for (const [k, v] of b.entries()) addDelta(out, k, v);
  return out;
}

function invertDeltaMap(map: Map<string, Decimal>): Map<string, Decimal> {
  const out = new Map<string, Decimal>();
  for (const [k, v] of map.entries()) out.set(k, v.neg());
  return out;
}

/**
 * Computes signed per-account balance deltas for a list of Firefly III transaction splits.
 * Follows strict double-entry accounting:
 * - source_id loses `amount` (or `foreign_amount` when account currency matches foreign currency)
 * - destination_id gains `amount` (or `foreign_amount` when account currency matches foreign currency)
 *
 * Works identically for asset accounts, credit cards, debit ("I owe") liabilities,
 * and credit ("Owed to me") liabilities under Firefly III's sign conventions.
 */
export function computeAccountBalanceDeltas(
  splits: ReadonlyArray<SplitLike>,
  accounts: ReadonlyArray<Resource<Account>>,
  direction: 1 | -1 = 1,
): Map<string, Decimal> {
  const deltas = new Map<string, Decimal>();
  const accountById = new Map<string, Resource<Account>>();
  for (const acc of accounts) {
    accountById.set(String(acc.id), acc);
  }

  for (const s of splits) {
    const amt = safePositiveDecimal(s.amount);
    if (!amt) continue;
    const forAmt = safePositiveDecimal(s.foreign_amount);
    const baseCode = (s.currency_code ?? "").toUpperCase();
    const forCode = (s.foreign_currency_code ?? "").toUpperCase();

    const resolveAmountForAccount = (acc?: Resource<Account>): Decimal => {
      if (acc && forAmt && forCode) {
        const accCode = (acc.attributes.currency_code ?? "").toUpperCase();
        if (accCode && accCode === forCode && accCode !== baseCode) {
          return forAmt;
        }
      }
      return amt;
    };

    if (s.source_id) {
      const srcId = String(s.source_id);
      const srcAmt = resolveAmountForAccount(accountById.get(srcId));
      addDelta(deltas, srcId, srcAmt.mul(-direction));
    }

    if (s.destination_id) {
      const dstId = String(s.destination_id);
      const dstAmt = resolveAmountForAccount(accountById.get(dstId));
      addDelta(deltas, dstId, dstAmt.mul(direction));
    }
  }

  return deltas;
}

/**
 * Applies signed balance deltas (and optional liability active/inactive toggle) to an account list,
 * preserving object references for untouched accounts.
 */
export function applyAccountBalanceDeltas(
  accounts: ReadonlyArray<Resource<Account>>,
  deltas: Map<string, Decimal>,
  opts?: { deactivateAccountId?: string | null; reactivateAccountId?: string | null },
): Resource<Account>[] {
  const deactivateId = opts?.deactivateAccountId ? String(opts.deactivateAccountId) : null;
  const reactivateId = opts?.reactivateAccountId ? String(opts.reactivateAccountId) : null;
  if (deltas.size === 0 && !deactivateId && !reactivateId) {
    return accounts as Resource<Account>[];
  }

  let changed = false;
  const next = accounts.map((acc) => {
    const id = String(acc.id);
    const delta = deltas.get(id);
    const shouldDeactivate = deactivateId === id && acc.attributes.active !== false;
    const shouldReactivate = reactivateId === id && acc.attributes.active === false;

    if ((!delta || delta.isZero()) && !shouldDeactivate && !shouldReactivate) {
      return acc;
    }

    changed = true;
    const dp =
      typeof acc.attributes.currency_decimal_places === "number"
        ? acc.attributes.currency_decimal_places
        : 2;

    let currentBal = new Decimal(0);
    try {
      currentBal = new Decimal(acc.attributes.current_balance ?? 0);
    } catch {
      currentBal = new Decimal(0);
    }

    const updatedBalance = delta && !delta.isZero()
      ? currentBal.plus(delta).toFixed(dp)
      : acc.attributes.current_balance;

    return {
      ...acc,
      attributes: {
        ...acc.attributes,
        current_balance: updatedBalance,
        ...(shouldDeactivate ? { active: false } : {}),
        ...(shouldReactivate ? { active: true } : {}),
      },
    };
  });

  return changed ? next : (accounts as Resource<Account>[]);
}

function applyDeltaToSingleAccount(
  acc: Resource<Account>,
  delta: Decimal | undefined,
  opts?: { deactivateAccountId?: string | null; reactivateAccountId?: string | null },
): Resource<Account> {
  const id = String(acc.id);
  const shouldDeactivate = opts?.deactivateAccountId === id && acc.attributes.active !== false;
  const shouldReactivate = opts?.reactivateAccountId === id && acc.attributes.active === false;
  if ((!delta || delta.isZero()) && !shouldDeactivate && !shouldReactivate) return acc;

  const dp =
    typeof acc.attributes.currency_decimal_places === "number"
      ? acc.attributes.currency_decimal_places
      : 2;
  let currentBal = new Decimal(0);
  try {
    currentBal = new Decimal(acc.attributes.current_balance ?? 0);
  } catch {
    currentBal = new Decimal(0);
  }
  return {
    ...acc,
    attributes: {
      ...acc.attributes,
      current_balance:
        delta && !delta.isZero()
          ? currentBal.plus(delta).toFixed(dp)
          : acc.attributes.current_balance,
      ...(shouldDeactivate ? { active: false } : {}),
      ...(shouldReactivate ? { active: true } : {}),
    },
  };
}

/**
 * Builds an optimistic TransactionGroup enriched with real account names, currency metadata,
 * and budget names from cached lists so UI rows render accurately before the API returns.
 */
export function buildOptimisticTransactionGroup(params: {
  tempId: string;
  splits: NewSplit[];
  groupTitle?: string | null;
  accounts?: ReadonlyArray<Resource<Account>>;
  budgets?: ReadonlyArray<Resource<Budget>>;
  optimistic?: boolean;
}): OptimisticTransactionGroup {
  const accountById = new Map<string, Resource<Account>>();
  for (const acc of params.accounts ?? []) {
    accountById.set(String(acc.id), acc);
  }
  const budgetById = new Map<string, Resource<Budget>>();
  for (const b of params.budgets ?? []) {
    budgetById.set(String(b.id), b);
  }

  const builtSplits = params.splits.map((s, idx): TransactionSplit => {
    const srcAcc = s.source_id ? accountById.get(String(s.source_id)) : undefined;
    const dstAcc = s.destination_id ? accountById.get(String(s.destination_id)) : undefined;
    const refAcc = srcAcc ?? dstAcc;
    const budget = s.budget_id ? budgetById.get(String(s.budget_id)) : undefined;

    return {
      transaction_journal_id: `${params.tempId}-j-${idx}`,
      type: s.type,
      date: s.date,
      amount: String(s.amount),
      description: s.description,
      currency_code: s.currency_code || refAcc?.attributes.currency_code || "",
      currency_symbol: refAcc?.attributes.currency_symbol ?? undefined,
      currency_decimal_places: refAcc?.attributes.currency_decimal_places ?? undefined,
      foreign_amount: s.foreign_amount ?? null,
      foreign_currency_code: s.foreign_currency_code ?? null,
      foreign_currency_symbol:
        s.foreign_currency_code && dstAcc?.attributes.currency_code?.toUpperCase() === s.foreign_currency_code.toUpperCase()
          ? dstAcc.attributes.currency_symbol ?? undefined
          : undefined,
      foreign_currency_decimal_places:
        s.foreign_currency_code && dstAcc?.attributes.currency_code?.toUpperCase() === s.foreign_currency_code.toUpperCase()
          ? dstAcc.attributes.currency_decimal_places ?? undefined
          : undefined,
      source_id: s.source_id ?? "",
      source_name: s.source_name || srcAcc?.attributes.name || (s.source_id ? "Selected account" : "Cash / External"),
      source_type: srcAcc?.attributes.type ?? undefined,
      destination_id: s.destination_id ?? "",
      destination_name:
        s.destination_name || dstAcc?.attributes.name || (s.destination_id ? "Destination account" : s.description),
      destination_type: dstAcc?.attributes.type ?? undefined,
      category_name: s.category_name ?? null,
      budget_id: s.budget_id ?? null,
      budget_name: budget?.attributes.name ?? null,
      bill_id: s.bill_id ?? null,
      bill_name: s.bill_name ?? null,
      tags: s.tags ?? [],
      notes: s.notes ?? null,
    };
  });

  return {
    id: params.tempId,
    type: "transactions",
    attributes: {
      group_title: params.groupTitle ?? null,
      created_at: new Date().toISOString(),
      transactions: builtSplits,
    },
    __optimistic: params.optimistic ?? true,
  };
}

function updateSummaryEntry(
  summary: BasicSummary,
  key: string,
  delta: Decimal,
  currencyCode: string,
  fallbackTitle: string,
): BasicSummary {
  const existing: SummaryEntry | undefined = summary[key];
  if (!existing) {
    // Only synthesize spent/earned entries; only adjust balance/net-worth when already present
    if (!key.startsWith("earned-in-") && !key.startsWith("spent-in-")) {
      return summary;
    }
    return {
      ...summary,
      [key]: {
        key,
        title: fallbackTitle,
        monetary_value: delta.toString(),
        currency_code: currencyCode,
        currency_decimal_places: 2,
      },
    };
  }
  let prev = new Decimal(0);
  try {
    prev = new Decimal(existing.monetary_value ?? 0);
  } catch {
    prev = new Decimal(0);
  }
  const dp = typeof existing.currency_decimal_places === "number" ? existing.currency_decimal_places : 2;
  const nextVal = prev.plus(delta).toFixed(dp);
  return {
    ...summary,
    [key]: {
      ...existing,
      monetary_value: nextVal,
    },
  };
}

/**
 * Applies transaction splits to a Firefly III `BasicSummary` map for a date range.
 * Preserves Firefly III's convention where `spent-in-{CODE}` is negative and `earned-in-{CODE}` is positive.
 */
export function applySplitsToBasicSummary(
  summary: BasicSummary,
  splits: ReadonlyArray<SplitLike>,
  rangeStart: string,
  rangeEnd: string,
  direction: 1 | -1,
): BasicSummary {
  let next = summary;
  for (const s of splits) {
    const ymd = String(s.date || "").slice(0, 10);
    if (!ymd || ymd < rangeStart || ymd > rangeEnd) continue;
    const amt = safePositiveDecimal(s.amount);
    const code = (s.currency_code ?? "").toUpperCase();
    if (!amt || !code) continue;

    if (s.type === "deposit") {
      const signed = amt.mul(direction);
      next = updateSummaryEntry(next, `earned-in-${code}`, signed, code, `Earned (${code})`);
      if (next[`balance-in-${code}`]) {
        next = updateSummaryEntry(next, `balance-in-${code}`, signed, code, `Balance (${code})`);
      }
      if (next[`net-worth-in-${code}`]) {
        next = updateSummaryEntry(next, `net-worth-in-${code}`, signed, code, `Net worth (${code})`);
      }
    } else if (s.type === "withdrawal") {
      const signed = amt.mul(-direction);
      next = updateSummaryEntry(next, `spent-in-${code}`, signed, code, `Spent (${code})`);
      if (next[`balance-in-${code}`]) {
        next = updateSummaryEntry(next, `balance-in-${code}`, signed, code, `Balance (${code})`);
      }
      if (next[`net-worth-in-${code}`]) {
        next = updateSummaryEntry(next, `net-worth-in-${code}`, signed, code, `Net worth (${code})`);
      }
    }
  }
  return next;
}

/**
 * Adjusts cached budget `spent` arrays for withdrawal splits carrying a `budget_id`.
 * Follows Firefly III's negative `SpentEntry.sum` convention.
 */
export function applySplitsToBudgets(
  budgets: ReadonlyArray<Resource<Budget>>,
  splits: ReadonlyArray<SplitLike>,
  rangeStart: string | undefined,
  rangeEnd: string | undefined,
  direction: 1 | -1,
): Resource<Budget>[] {
  const byBudgetAndCur = new Map<string, Map<string, Decimal>>();
  for (const s of splits) {
    if (s.type !== "withdrawal" || !s.budget_id) continue;
    const ymd = String(s.date || "").slice(0, 10);
    if (rangeStart && ymd && ymd < rangeStart) continue;
    if (rangeEnd && ymd && ymd > rangeEnd) continue;
    const amt = safePositiveDecimal(s.amount);
    const code = (s.currency_code ?? "").toUpperCase();
    if (!amt || !code) continue;

    const bId = String(s.budget_id);
    let curMap = byBudgetAndCur.get(bId);
    if (!curMap) {
      curMap = new Map<string, Decimal>();
      byBudgetAndCur.set(bId, curMap);
    }
    addDelta(curMap, code, amt.mul(-direction));
  }

  if (byBudgetAndCur.size === 0) return budgets as Resource<Budget>[];

  let changed = false;
  const next = budgets.map((b) => {
    const curMap = byBudgetAndCur.get(String(b.id));
    if (!curMap) return b;
    changed = true;
    const existingSpent: SpentEntry[] = [...(b.attributes.spent ?? [])];

    for (const [code, delta] of curMap.entries()) {
      const idx = existingSpent.findIndex((se) => (se.currency_code ?? "").toUpperCase() === code);
      if (idx >= 0) {
        const prevEntry = existingSpent[idx];
        let prevSum = new Decimal(0);
        try {
          prevSum = new Decimal(prevEntry.sum ?? 0);
        } catch {
          prevSum = new Decimal(0);
        }
        const dp = typeof prevEntry.currency_decimal_places === "number" ? prevEntry.currency_decimal_places : 2;
        existingSpent[idx] = {
          ...prevEntry,
          sum: prevSum.plus(delta).toFixed(dp),
        };
      } else if (direction === 1) {
        existingSpent.push({
          sum: delta.toString(),
          currency_code: code,
        });
      }
    }

    return {
      ...b,
      attributes: {
        ...b.attributes,
        spent: existingSpent,
      },
    };
  });

  return changed ? next : (budgets as Resource<Budget>[]);
}

// ---------------------------------------------------------------------------
// QueryClient inspection & cache patching helpers
// ---------------------------------------------------------------------------

function getAllCachedAccounts(qc: QueryClient): Resource<Account>[] {
  const exactAll = qc.getQueryData<Resource<Account>[]>(["accounts", "all"]);
  if (Array.isArray(exactAll) && exactAll.length > 0) return exactAll;

  const merged = new Map<string, Resource<Account>>();
  for (const [, data] of qc.getQueriesData<unknown>({ queryKey: ["accounts"] })) {
    if (Array.isArray(data)) {
      for (const item of data as Resource<Account>[]) {
        if (item?.id) merged.set(String(item.id), item);
      }
    }
  }
  for (const [, data] of qc.getQueriesData<unknown>({ queryKey: ["account"] })) {
    const single = data as Resource<Account> | undefined;
    if (single?.id && single.attributes?.name) {
      merged.set(String(single.id), single);
    }
  }
  return [...merged.values()];
}

function getAllCachedBudgets(qc: QueryClient): Resource<Budget>[] {
  const list = qc.getQueryData<Resource<Budget>[]>(["budgets-list"]);
  if (Array.isArray(list) && list.length > 0) return list;
  const merged = new Map<string, Resource<Budget>>();
  for (const [, data] of qc.getQueriesData<unknown>({ queryKey: ["budgets"] })) {
    if (Array.isArray(data)) {
      for (const item of data as Resource<Budget>[]) {
        if (item?.id) merged.set(String(item.id), item);
      }
    }
  }
  return [...merged.values()];
}

function groupMatchesAccount(group: Resource<TransactionGroup>, accountId: string): boolean {
  const target = String(accountId);
  return group.attributes.transactions.some(
    (s) => String(s.source_id ?? "") === target || String(s.destination_id ?? "") === target,
  );
}

function groupMatchesDateRange(
  group: Resource<TransactionGroup>,
  start?: string,
  end?: string,
): boolean {
  if (!start && !end) return true;
  return group.attributes.transactions.some((s) => {
    const ymd = String(s.date || "").slice(0, 10);
    if (!ymd) return true;
    if (start && ymd < start) return false;
    if (end && ymd > end) return false;
    return true;
  });
}

function matchesDirectFetchPlan(plan: unknown, group: Resource<TransactionGroup>): boolean {
  if (!plan || typeof plan !== "object") return false;
  const p = plan as {
    mode?: string;
    accountId?: string;
    start?: string;
    end?: string;
    type?: string;
  };
  if (p.mode !== "direct") return false;
  if (p.accountId && !groupMatchesAccount(group, p.accountId)) return false;
  if (p.type && !group.attributes.transactions.some((s) => s.type === p.type)) return false;
  if (!groupMatchesDateRange(group, p.start, p.end)) return false;
  return true;
}

function sortGroupsByDateDesc(groups: Resource<TransactionGroup>[]): Resource<TransactionGroup>[] {
  return [...groups].sort((a, b) => {
    const da = a.attributes.transactions[0]?.date ?? "";
    const db = b.attributes.transactions[0]?.date ?? "";
    return db.localeCompare(da);
  });
}

function stripOptimisticFlags(group: Resource<TransactionGroup>): Resource<TransactionGroup> {
  const copy = { ...(group as OptimisticTransactionGroup) };
  delete copy.__optimistic;
  delete copy.__offlinePending;
  delete copy.__offlineQueued;
  return copy;
}

function isListResponse(data: unknown): data is ListResponse<TransactionGroup> {
  return Boolean(data && typeof data === "object" && Array.isArray((data as ListResponse<TransactionGroup>).data));
}

function isInfiniteListResponse(data: unknown): data is InfiniteData<ListResponse<TransactionGroup>> {
  return Boolean(data && typeof data === "object" && Array.isArray((data as InfiniteData<ListResponse<TransactionGroup>>).pages));
}

/**
 * Finds a cached TransactionGroup by group ID across all dashboard, list, account,
 * and budget transaction caches (useful for undoable delete rollbacks).
 */
export function findCachedTransactionGroupById(
  qc: QueryClient,
  id: string,
): Resource<TransactionGroup> | null {
  const target = String(id);
  for (const [, data] of qc.getQueriesData<unknown>({ queryKey: ["transactions"] })) {
    if (isListResponse(data)) {
      const hit = data.data.find((g) => String(g.id) === target);
      if (hit) return hit;
    } else if (isInfiniteListResponse(data)) {
      for (const page of data.pages) {
        const hit = page.data.find((g) => String(g.id) === target);
        if (hit) return hit;
      }
    } else if (Array.isArray(data)) {
      const hit = (data as Resource<TransactionGroup>[]).find((g) => String(g.id) === target);
      if (hit) return hit;
    }
  }
  for (const [, data] of qc.getQueriesData<unknown>({ queryKey: ["account-transactions-30d"] })) {
    if (Array.isArray(data)) {
      const hit = (data as Resource<TransactionGroup>[]).find((g) => String(g.id) === target);
      if (hit) return hit;
    }
  }
  return null;
}

type TxListUpdater = (
  items: Resource<TransactionGroup>[],
  meta: {
    queryKey: readonly unknown[];
    accepts: (group: Resource<TransactionGroup>) => boolean;
  },
) => Resource<TransactionGroup>[];

function patchAllTransactionCaches(qc: QueryClient, updater: TxListUpdater): void {
  const txQueries = qc.getQueriesData<unknown>({ queryKey: ["transactions"] });
  for (const [queryKey, data] of txQueries) {
    if (!data) continue;
    const subKey = queryKey[1];

    if ((subKey === "dashboard-pool" || subKey === "quick-entry-recents") && isListResponse(data)) {
      const nextData = updater(data.data, {
        queryKey,
        accepts: () => true,
      });
      if (nextData !== data.data) {
        qc.setQueryData(queryKey, { ...data, data: nextData });
      }
      continue;
    }

    if (subKey === "list" && isInfiniteListResponse(data)) {
      const plan = queryKey[2];
      const accepts = (g: Resource<TransactionGroup>) => matchesDirectFetchPlan(plan, g);
      const firstPage = data.pages[0];
      if (!firstPage) continue;

      // Flatten for idempotent prepend/remove/replace, then place changes cleanly on page 0
      const restPages = data.pages.slice(1);
      const restFlat = restPages.flatMap((p) => p.data);
      const allFlat = [...firstPage.data, ...restFlat];
      const updatedAll = updater(allFlat, { queryKey, accepts });
      if (updatedAll === allFlat) continue;

      // Preserve page lengths for pages 1..n where possible; keep newly prepended items on page 0
      const removedIds = new Set(
        allFlat.filter((g) => !updatedAll.some((u) => String(u.id) === String(g.id))).map((g) => String(g.id)),
      );
      const updatedMap = new Map(updatedAll.map((g) => [String(g.id), g]));
      const existingIds = new Set(allFlat.map((g) => String(g.id)));
      const newItems = updatedAll.filter((g) => !existingIds.has(String(g.id)));

      const nextFirstData = [
        ...newItems,
        ...firstPage.data
          .filter((g) => !removedIds.has(String(g.id)))
          .map((g) => updatedMap.get(String(g.id)) ?? g),
      ];
      const nextRestPages = restPages.map((p) => ({
        ...p,
        data: p.data
          .filter((g) => !removedIds.has(String(g.id)))
          .map((g) => updatedMap.get(String(g.id)) ?? g),
      }));
      qc.setQueryData(queryKey, {
        ...data,
        pages: [{ ...firstPage, data: nextFirstData }, ...nextRestPages],
      });
      continue;
    }

    if (subKey === "account" && Array.isArray(data)) {
      const accId = String(queryKey[2] ?? "");
      const mode = queryKey[3];
      const start = mode === "range" ? (queryKey[4] as string | undefined) : undefined;
      const end = mode === "range" ? (queryKey[5] as string | undefined) : undefined;
      const nextData = updater(data as Resource<TransactionGroup>[], {
        queryKey,
        accepts: (g) => groupMatchesAccount(g, accId) && groupMatchesDateRange(g, start, end),
      });
      if (nextData !== data) {
        qc.setQueryData(queryKey, nextData);
      }
      continue;
    }

    if (subKey === "budget-range" && Array.isArray(data)) {
      const start = queryKey[2] as string | undefined;
      const end = queryKey[3] as string | undefined;
      const nextData = updater(data as Resource<TransactionGroup>[], {
        queryKey,
        accepts: (g) =>
          g.attributes.transactions.some((s) => s.type === "withdrawal") &&
          groupMatchesDateRange(g, start, end),
      });
      if (nextData !== data) {
        qc.setQueryData(queryKey, nextData);
      }
    }
  }

  for (const [queryKey, data] of qc.getQueriesData<unknown>({ queryKey: ["account-transactions-30d"] })) {
    if (!Array.isArray(data)) continue;
    const accId = String(queryKey[1] ?? "");
    const start = queryKey[2] as string | undefined;
    const end = queryKey[3] as string | undefined;
    const nextData = updater(data as Resource<TransactionGroup>[], {
      queryKey,
      accepts: (g) => groupMatchesAccount(g, accId) && groupMatchesDateRange(g, start, end),
    });
    if (nextData !== data) {
      qc.setQueryData(queryKey, nextData);
    }
  }
}

function patchAccountAndDerivedCaches(
  qc: QueryClient,
  accountDeltas: Map<string, Decimal>,
  splits: ReadonlyArray<SplitLike>,
  summaryAndBudgetDirection: 1 | -1,
  opts?: { deactivateAccountId?: string | null; reactivateAccountId?: string | null },
) {
  // Accounts list caches (["accounts", "all"], ["accounts", "asset"], etc.)
  for (const [queryKey, data] of qc.getQueriesData<unknown>({ queryKey: ["accounts"] })) {
    if (!Array.isArray(data)) continue;
    const next = applyAccountBalanceDeltas(data as Resource<Account>[], accountDeltas, opts);
    if (next !== data) qc.setQueryData(queryKey, next);
  }

  // Individual account caches (["account", id])
  for (const [queryKey, data] of qc.getQueriesData<unknown>({ queryKey: ["account"] })) {
    const single = data as Resource<Account> | undefined;
    if (!single?.id || !single.attributes) continue;
    const id = String(single.id);
    const updated = applyDeltaToSingleAccount(single, accountDeltas.get(id), opts);
    if (updated !== single) qc.setQueryData(queryKey, updated);
  }

  // Dashboard summaries (["dashboard", "summary", start, end])
  if (splits.length > 0) {
    for (const [queryKey, data] of qc.getQueriesData<unknown>({ queryKey: ["dashboard", "summary"] })) {
      if (!data || typeof data !== "object") continue;
      const start = String(queryKey[2] ?? "");
      const end = String(queryKey[3] ?? "");
      if (!start || !end) continue;
      const next = applySplitsToBasicSummary(
        data as BasicSummary,
        splits,
        start,
        end,
        summaryAndBudgetDirection,
      );
      if (next !== data) qc.setQueryData(queryKey, next);
    }

    // Budgets caches (["budgets", start, end])
    for (const [queryKey, data] of qc.getQueriesData<unknown>({ queryKey: ["budgets"] })) {
      if (!Array.isArray(data)) continue;
      const start = queryKey[1] as string | undefined;
      const end = queryKey[2] as string | undefined;
      const next = applySplitsToBudgets(
        data as Resource<Budget>[],
        splits,
        start,
        end,
        summaryAndBudgetDirection,
      );
      if (next !== data) qc.setQueryData(queryKey, next);
    }

    const budgetsList = qc.getQueryData<Resource<Budget>[]>(["budgets-list"]);
    if (Array.isArray(budgetsList)) {
      const next = applySplitsToBudgets(
        budgetsList,
        splits,
        undefined,
        undefined,
        summaryAndBudgetDirection,
      );
      if (next !== budgetsList) qc.setQueryData(["budgets-list"], next);
    }
  }
}

function cancelRelatedQueries(qc: QueryClient) {
  void qc.cancelQueries({ queryKey: ["accounts"] });
  void qc.cancelQueries({ queryKey: ["account"] });
  void qc.cancelQueries({ queryKey: ["transactions"] });
  void qc.cancelQueries({ queryKey: ["dashboard"] });
  void qc.cancelQueries({ queryKey: ["budgets"] });
  void qc.cancelQueries({ queryKey: ["budgets-list"] });
  void qc.cancelQueries({ queryKey: ["account-transactions-30d"] });
}

function softInvalidateAfterSettlement(qc: QueryClient, extraAccountIds: string[] = []) {
  const keys: ReadonlyArray<readonly unknown[]> = [
    ["accounts"],
    ["account"],
    ["transactions"],
    ["dashboard"],
    ["budgets"],
    ["budgets-list"],
    ["budget-limits"],
    ["tags-list"],
    ["account-transactions-30d"],
    ["summary"],
    ["reports"],
    ...extraAccountIds.map((id) => ["account", id] as const),
  ];
  for (const queryKey of keys) {
    void qc.invalidateQueries({ queryKey: [...queryKey], refetchType: "active" });
  }
}

// ---------------------------------------------------------------------------
// Public orchestrators
// ---------------------------------------------------------------------------

/**
 * Synchronously applies a newly created transaction across all cached accounts,
 * transactions, dashboard summaries, and budgets, returning concurrent-safe
 * delta-based `rollback()` and `reconcile(serverGroup)` handles.
 */
export function applyOptimisticTransactionCreate(
  qc: QueryClient,
  params: {
    tempId: string;
    splits: NewSplit[];
    groupTitle?: string | null;
    autoCloseLiabilityId?: string | null;
  },
): OptimisticCreateHandle {
  cancelRelatedQueries(qc);

  const cachedAccounts = getAllCachedAccounts(qc);
  const cachedBudgets = getAllCachedBudgets(qc);
  const deltas = computeAccountBalanceDeltas(params.splits, cachedAccounts, 1);
  const inverseDeltas = invertDeltaMap(deltas);
  const optimisticGroup = buildOptimisticTransactionGroup({
    tempId: params.tempId,
    splits: params.splits,
    groupTitle: params.groupTitle,
    accounts: cachedAccounts,
    budgets: cachedBudgets,
    optimistic: true,
  });

  patchAccountAndDerivedCaches(qc, deltas, params.splits, 1, {
    deactivateAccountId: params.autoCloseLiabilityId ?? null,
  });

  patchAllTransactionCaches(qc, (items, { accepts }) => {
    if (!accepts(optimisticGroup)) return items;
    if (items.some((g) => String(g.id) === params.tempId)) return items;
    return [optimisticGroup, ...items];
  });

  let rolledBack = false;
  let reconciled = false;

  return {
    optimisticGroup,
    rollback() {
      if (rolledBack || reconciled) return;
      rolledBack = true;
      patchAccountAndDerivedCaches(qc, inverseDeltas, params.splits, -1, {
        reactivateAccountId: params.autoCloseLiabilityId ?? null,
      });
      patchAllTransactionCaches(qc, (items) => {
        const filtered = items.filter((g) => String(g.id) !== params.tempId);
        return filtered.length === items.length ? items : filtered;
      });
    },
    reconcile(serverGroup?: Resource<TransactionGroup>) {
      if (rolledBack || reconciled) return;
      reconciled = true;
      if (serverGroup) {
        const cleanServer = stripOptimisticFlags(serverGroup);
        patchAllTransactionCaches(qc, (items) => {
          const idx = items.findIndex((g) => String(g.id) === params.tempId);
          if (idx < 0) return items;
          const next = [...items];
          next[idx] = cleanServer;
          return next;
        });
      }
      softInvalidateAfterSettlement(
        qc,
        params.autoCloseLiabilityId ? [params.autoCloseLiabilityId] : [],
      );
    },
  };
}

/**
 * Synchronously applies an edited transaction across cached accounts, transactions,
 * dashboard summaries, and budgets using exact net deltas (reverse old + apply new).
 */
export function applyOptimisticTransactionUpdate(
  qc: QueryClient,
  params: {
    oldGroup: Resource<TransactionGroup>;
    newSplits: Partial<NewSplit>[];
    newGroupTitle?: string | null;
  },
): OptimisticMutationHandle {
  cancelRelatedQueries(qc);

  const cachedAccounts = getAllCachedAccounts(qc);
  const cachedBudgets = getAllCachedBudgets(qc);
  const oldSplits = params.oldGroup.attributes.transactions;

  const mergedNewSplits: NewSplit[] = params.newSplits.map((patch, idx) => {
    const prev = oldSplits[idx];
    return {
      transaction_journal_id: patch.transaction_journal_id ?? prev?.transaction_journal_id,
      type: (patch.type ?? prev?.type ?? "withdrawal") as NewSplit["type"],
      date: patch.date ?? prev?.date ?? new Date().toISOString(),
      amount: String(patch.amount ?? prev?.amount ?? "0"),
      description: patch.description ?? prev?.description ?? "",
      source_id: patch.source_id !== undefined ? patch.source_id : prev?.source_id ?? undefined,
      source_name: patch.source_name !== undefined ? patch.source_name : prev?.source_name ?? undefined,
      destination_id:
        patch.destination_id !== undefined ? patch.destination_id : prev?.destination_id ?? undefined,
      destination_name:
        patch.destination_name !== undefined ? patch.destination_name : prev?.destination_name ?? undefined,
      currency_code:
        patch.currency_code !== undefined ? patch.currency_code : prev?.currency_code ?? undefined,
      foreign_amount:
        patch.foreign_amount !== undefined ? patch.foreign_amount : prev?.foreign_amount ?? undefined,
      foreign_currency_code:
        patch.foreign_currency_code !== undefined
          ? patch.foreign_currency_code
          : prev?.foreign_currency_code ?? undefined,
      category_name:
        patch.category_name !== undefined ? patch.category_name : prev?.category_name ?? undefined,
      budget_id: patch.budget_id !== undefined ? patch.budget_id : prev?.budget_id ?? undefined,
      tags: patch.tags ?? prev?.tags ?? [],
      notes: patch.notes !== undefined ? patch.notes : prev?.notes ?? undefined,
      bill_id: patch.bill_id !== undefined ? patch.bill_id : prev?.bill_id ?? undefined,
      bill_name: patch.bill_name !== undefined ? patch.bill_name : prev?.bill_name ?? undefined,
    };
  });

  const oldInverse = computeAccountBalanceDeltas(oldSplits, cachedAccounts, -1);
  const newForward = computeAccountBalanceDeltas(mergedNewSplits, cachedAccounts, 1);
  const netDeltas = mergeDeltaMaps(oldInverse, newForward);
  const rollbackDeltas = invertDeltaMap(netDeltas);

  const optimisticGroup = buildOptimisticTransactionGroup({
    tempId: params.oldGroup.id,
    splits: mergedNewSplits,
    groupTitle:
      params.newGroupTitle !== undefined
        ? params.newGroupTitle
        : params.oldGroup.attributes.group_title,
    accounts: cachedAccounts,
    budgets: cachedBudgets,
    optimistic: true,
  });

  // Reverse old splits then apply new splits on summaries & budgets
  patchAccountAndDerivedCaches(qc, netDeltas, oldSplits, -1);
  patchAccountAndDerivedCaches(qc, new Map<string, Decimal>(), mergedNewSplits, 1);

  const targetId = String(params.oldGroup.id);
  patchAllTransactionCaches(qc, (items) => {
    const idx = items.findIndex((g) => String(g.id) === targetId);
    if (idx < 0) return items;
    const next = [...items];
    next[idx] = optimisticGroup;
    return next;
  });

  let rolledBack = false;
  let reconciled = false;

  return {
    rollback() {
      if (rolledBack || reconciled) return;
      rolledBack = true;
      patchAccountAndDerivedCaches(qc, rollbackDeltas, mergedNewSplits, -1);
      patchAccountAndDerivedCaches(qc, new Map<string, Decimal>(), oldSplits, 1);
      patchAllTransactionCaches(qc, (items) => {
        const idx = items.findIndex((g) => String(g.id) === targetId);
        if (idx < 0) return items;
        const next = [...items];
        next[idx] = params.oldGroup;
        return next;
      });
    },
    reconcile(serverGroup?: Resource<TransactionGroup>) {
      if (rolledBack || reconciled) return;
      reconciled = true;
      if (serverGroup) {
        const cleanServer = stripOptimisticFlags(serverGroup);
        patchAllTransactionCaches(qc, (items) => {
          const idx = items.findIndex((g) => String(g.id) === targetId);
          if (idx < 0) return items;
          const next = [...items];
          next[idx] = cleanServer;
          return next;
        });
      }
      softInvalidateAfterSettlement(qc);
    },
  };
}

/**
 * Synchronously removes a transaction from all list caches and reverses its balance,
 * summary, and budget effects. Calling `rollback()` (Undo or server error) restores it cleanly.
 */
export function applyOptimisticTransactionDelete(
  qc: QueryClient,
  group: Resource<TransactionGroup>,
): OptimisticDeleteHandle {
  cancelRelatedQueries(qc);

  const cachedAccounts = getAllCachedAccounts(qc);
  const splits = group.attributes.transactions;
  const reverseDeltas = computeAccountBalanceDeltas(splits, cachedAccounts, -1);
  const restoreDeltas = invertDeltaMap(reverseDeltas);
  const targetId = String(group.id);

  patchAccountAndDerivedCaches(qc, reverseDeltas, splits, -1);

  patchAllTransactionCaches(qc, (items) => {
    const filtered = items.filter((g) => String(g.id) !== targetId);
    return filtered.length === items.length ? items : filtered;
  });

  let rolledBack = false;
  let settled = false;

  return {
    rollback() {
      if (rolledBack || settled) return;
      rolledBack = true;
      patchAccountAndDerivedCaches(qc, restoreDeltas, splits, 1);
      patchAllTransactionCaches(qc, (items, { accepts }) => {
        if (!accepts(group)) return items;
        if (items.some((g) => String(g.id) === targetId)) return items;
        return sortGroupsByDateDesc([group, ...items]);
      });
    },
    settle() {
      if (rolledBack || settled) return;
      settled = true;
      softInvalidateAfterSettlement(qc);
    },
  };
}
