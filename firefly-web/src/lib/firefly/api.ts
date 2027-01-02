import type {
  About,
  AboutUser,
  Account,
  AutoBudgetPeriod,
  AutoBudgetType,
  AvailableBudget,
  BasicSummary,
  Bill,
  BillCreatePayload,
  BillUpdatePayload,
  Budget,
  BudgetLimit,
  Category,
  ChartDataSet,
  ConfigEntry,
  Currency,
  ExchangeRate,
  InsightEntry,
  InsightTotalEntry,
  ListResponse,
  NewSplit,
  PiggyBank,
  Recurrence,
  RecurrenceStorePayload,
  RecurrenceUpdatePayload,
  Resource,
  Rule,
  RuleGroup,
  RulePayload,
  SingleResponse,
  Tag,
  TransactionGroup,
  Webhook,
} from "./types";
import type { StoredRate } from "@/lib/fx/resolve";
import {
  buildSyntheticTransactionGroup,
  enqueueOfflineOperation,
  getCachedOutboxSnapshot,
  getHttpCache,
  makeOfflineTempId,
  setHttpCache,
} from "@/lib/offline-store";
import {
  isNetworkOrGatewayFailure,
  markNetworkOffline,
  markNetworkOnline,
  syncOfflineQueue,
} from "@/lib/offline-sync";
import { executeFireflyHttp } from "@/lib/native-wallet";

export class FireflyError extends Error {
  status: number;
  fields: Record<string, string[]>;
  constructor(message: string, status: number, fields: Record<string, string[]> = {}) {
    super(message);
    this.status = status;
    this.fields = fields;
  }
}

export type Params = Record<
  string,
  string | number | boolean | undefined | null | Array<string | number>
>;

export function qs(params?: Params): string {
  if (!params) return "";
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v)) {
      const key = k.endsWith("[]") ? k : `${k}[]`;
      for (const item of v) {
        if (item !== undefined && item !== null && item !== "") {
          sp.append(key, String(item));
        }
      }
    } else {
      sp.set(k, String(v));
    }
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

function describeFireflyMutation(method: string, cleanPath: string, body?: unknown): string {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if ((method === "POST" || method === "PUT") && (cleanPath === "transactions" || cleanPath.startsWith("transactions/")) && Array.isArray(b.transactions)) {
    const sp = (b.transactions[0] ?? {}) as Partial<NewSplit>;
    const kindLabel = sp.type === "deposit" ? "Income" : sp.type === "transfer" ? "Transfer" : "Expense";
    const amtPart = sp.amount ? `${sp.amount}${sp.currency_code ? ` ${sp.currency_code}` : ""}` : "";
    const descPart = sp.description ? ` · ${sp.description}` : "";
    const prefix = method === "PUT" && !cleanPath.includes("offline-") ? "Edit " : "";
    return `${prefix}${kindLabel}${amtPart ? `: ${amtPart}` : ""}${descPart}`;
  }
  if (cleanPath.startsWith("transactions/")) {
    return method === "DELETE" ? "Delete transaction" : "Edit transaction";
  }
  if (cleanPath.includes("/limits")) return "Update budget limit";
  if (cleanPath.startsWith("available-budgets")) return "Update available budget";
  if (cleanPath.startsWith("budgets")) return `${method === "DELETE" ? "Delete" : "Save"} budget`;
  if (cleanPath.startsWith("piggy-banks")) return `${method === "DELETE" ? "Delete" : "Save"} piggy bank`;
  if (cleanPath.startsWith("categories")) return `${method === "DELETE" ? "Delete" : "Save"} category`;
  if (cleanPath.startsWith("accounts")) return `${method === "DELETE" ? "Delete" : "Save"} account`;
  if (cleanPath.startsWith("exchange-rates")) return "Save exchange rate";
  if (cleanPath.startsWith("tags")) return `${method === "DELETE" ? "Delete" : "Save"} tag`;
  if (cleanPath.startsWith("rules") || cleanPath.startsWith("rule-groups")) return "Save automation rule";
  if (cleanPath.startsWith("bills")) return `${method === "DELETE" ? "Delete" : "Save"} bill`;
  if (cleanPath.startsWith("recurrences")) return "Save recurring transaction";
  return `${method} ${cleanPath.split("?")[0]}`;
}

function buildOptimisticWriteResponse<T>(method: string, cleanPath: string, body: unknown, tempId?: string): T {
  if (method === "DELETE") return undefined as T;
  if (method === "POST" && cleanPath === "transactions") {
    const id = tempId || makeOfflineTempId("offline-tx");
    return {
      data: buildSyntheticTransactionGroup(id, (body ?? {}) as { group_title?: string; transactions?: NewSplit[] }),
      __offlineQueued: true,
    } as unknown as T;
  }
  const basePath = cleanPath.split("/")[0];
  const existingId = cleanPath.split("/")[1];
  return {
    data: {
      id: tempId || existingId || makeOfflineTempId("offline"),
      type: basePath,
      attributes: (body && typeof body === "object" ? body : {}) as Record<string, unknown>,
    },
    __offlineQueued: true,
  } as unknown as T;
}

async function request<T>(method: string, path: string, params?: Params, body?: unknown): Promise<T> {
  const cleanPath = path.replace(/^\/+/, "");
  const fullPath = `${cleanPath}${qs(params)}`;
  const cacheKey = `ff:${fullPath}`;

  const tryOfflineRead = async (fallbackErr?: Error): Promise<T> => {
    const cached = await getHttpCache<T>(cacheKey);
    if (cached) return cached.data;
    throw fallbackErr ?? new FireflyError("Offline and no cached data available for this screen.", 0);
  };

  const queueOfflineWrite = async (): Promise<T> => {
    const isCreateTx = method === "POST" && cleanPath === "transactions";
    const tempId = method === "POST" ? makeOfflineTempId(isCreateTx ? "offline-tx" : "offline") : undefined;
    const res = await enqueueOfflineOperation({
      kind: "ff-request",
      method: method as "POST" | "PUT" | "DELETE",
      path: fullPath,
      label: describeFireflyMutation(method, cleanPath, body),
      body,
      tempId,
    });
    if (res.cancelledTempId) {
      return undefined as T;
    }
    return buildOptimisticWriteResponse<T>(method, cleanPath, body, res.item?.tempId ?? tempId);
  };

  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    markNetworkOffline();
    if (method === "GET") return tryOfflineRead();
    return queueOfflineWrite();
  }

  let transportRes: { status: number; ok: boolean; text: string; networkError: boolean; message?: string };
  try {
    transportRes = await executeFireflyHttp({
      method,
      fullPath,
      bodyJson: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if (isNetworkOrGatewayFailure(err)) {
      markNetworkOffline();
      if (method === "GET") {
        return tryOfflineRead(new FireflyError("You appear to be offline and this view is not cached.", 0));
      }
      return queueOfflineWrite();
    }
    throw err;
  }

  if (transportRes.networkError || isNetworkOrGatewayFailure(transportRes.status)) {
    markNetworkOffline();
    if (method === "GET") {
      return tryOfflineRead(
        new FireflyError(
          transportRes.status ? `Server unreachable (HTTP ${transportRes.status}).` : "You appear to be offline and this view is not cached.",
          transportRes.status,
        ),
      );
    }
    return queueOfflineWrite();
  }

  if (transportRes.status === 204) {
    markNetworkOnline();
    return undefined as T;
  }

  const text = transportRes.text;
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON */
  }

  if (!transportRes.ok) {
    const j = (json ?? {}) as { message?: string; errors?: Record<string, string[]> };
    if (transportRes.status === 401 && typeof window !== "undefined" && !cleanPath.startsWith("about")) {
      if (method !== "GET") {
        // Never discard user's typed write when auth expired; queue cleanly & prompt re-authentication
        const out = await queueOfflineWrite();
        void syncOfflineQueue();
        return out;
      }
      if (getCachedOutboxSnapshot().length > 0) {
        void syncOfflineQueue();
      } else {
        window.location.replace("/login?expired=1");
      }
    }
    const fieldMsgs = j.errors ? Object.values(j.errors).flat() : [];
    throw new FireflyError(
      fieldMsgs[0] || j.message || `Request failed (HTTP ${transportRes.status})`,
      transportRes.status,
      j.errors ?? {},
    );
  }

  markNetworkOnline();
  if (method === "GET") {
    void setHttpCache(cacheKey, json);
  }
  return json as T;
}

export const ff = {
  get: <T>(path: string, params?: Params) => request<T>("GET", path, params),
  post: <T>(path: string, body: unknown) => request<T>("POST", path, undefined, body),
  put: <T>(path: string, body: unknown) => request<T>("PUT", path, undefined, body),
  del: (path: string) => request<void>("DELETE", path),
};

/** Fetches every page of a list endpoint (capped to protect the server). */
export async function getAll<T>(path: string, params: Params = {}, maxPages = 20): Promise<Resource<T>[]> {
  const out: Resource<T>[] = [];
  let page = 1;
  for (;;) {
    const res = await ff.get<ListResponse<T>>(path, { ...params, page, limit: params.limit ?? 100 });
    out.push(...res.data);
    const total = res.meta?.pagination?.total_pages ?? 1;
    if (page >= total || page >= maxPages || res.data.length === 0) break;
    page++;
  }
  return out;
}

// ---------- Domain helpers ----------

export interface BudgetPayload {
  name: string;
  active?: boolean;
  order?: number;
  notes?: string | null;
  auto_budget_type?: AutoBudgetType | null;
  auto_budget_currency_id?: string | null;
  auto_budget_currency_code?: string | null;
  auto_budget_amount?: string | null;
  auto_budget_period?: AutoBudgetPeriod | null;
}

async function uploadAttachment(
  attachableType: "TransactionJournal" | "Budget",
  attachableId: string,
  file: { name: string; type: string; dataUrl: string },
) {
  const targetId = String(attachableId);
  const enqueueAtt = async () => {
    await enqueueOfflineOperation({
      kind: "ff-attachment",
      method: "POST",
      path: "attachments",
      label: `Attachment: ${file.name}`,
      attachment: { attachableType, attachableId: targetId, file },
    });
    return makeOfflineTempId("offline-att");
  };

  if (targetId.startsWith("offline-") || (typeof navigator !== "undefined" && navigator.onLine === false)) {
    return enqueueAtt();
  }

  try {
    const created = await ff.post<SingleResponse<{ filename: string }>>("attachments", {
      filename: file.name,
      attachable_type: attachableType,
      attachable_id: targetId,
      title: file.name,
      notes: "Uploaded via FireFly Companion",
    });
    if ((created as unknown as { __offlineQueued?: boolean })?.__offlineQueued) {
      return enqueueAtt();
    }
    const attachmentId = created.data.id;
    const base64Part = file.dataUrl.includes(",") ? file.dataUrl.split(",")[1] : file.dataUrl;
    const uploadRes = await executeFireflyHttp({
      method: "POST",
      fullPath: `attachments/${encodeURIComponent(attachmentId)}/upload`,
      bodyBase64: base64Part,
      contentType: "application/octet-stream",
    });
    if (uploadRes.networkError || isNetworkOrGatewayFailure(uploadRes.status)) {
      markNetworkOffline();
      return enqueueAtt();
    }
    if (!uploadRes.ok) {
      throw new Error(`Failed to upload binary for attachment ${file.name} (HTTP ${uploadRes.status})`);
    }
    return attachmentId;
  } catch (err) {
    if (isNetworkOrGatewayFailure(err)) {
      markNetworkOffline();
      return enqueueAtt();
    }
    throw err;
  }
}

export const api = {
  about: () => ff.get<{ data: About }>("about").then((r) => r.data),
  user: () => ff.get<{ data: { attributes: AboutUser } }>("about/user").then((r) => r.data.attributes),

  accounts: (type: string = "all") => getAll<Account>("accounts", { type }),
  account: (id: string) => ff.get<SingleResponse<Account>>(`accounts/${id}`).then((r) => r.data),
  updateAccount: (id: string, payload: Partial<Account>) =>
    ff.put<SingleResponse<Account>>(`accounts/${id}`, payload),
  createAccount: (payload: {
    name: string;
    type: string;
    currency_code?: string;
    account_role?: string;
    liability_type?: string;
    liability_direction?: string;
    iban?: string;
    account_number?: string;
    opening_balance?: string;
    opening_balance_date?: string;
    notes?: string;
  }) =>
    ff.post<SingleResponse<Account>>("accounts", payload),
  deleteAccount: (id: string) => ff.del(`accounts/${id}`),
  accountTransactions: (id: string, page = 1, params: Params = {}) =>
    ff.get<ListResponse<TransactionGroup>>(`accounts/${id}/transactions`, { page, limit: 50, ...params }),

  /** Every page of an account's transactions; `complete` is false if the page cap was hit. */
  allAccountTransactions: async (id: string, maxPages = 40) => {
    const groups: Resource<TransactionGroup>[] = [];
    let complete = false;
    for (let page = 1; page <= maxPages; page++) {
      const r = await ff.get<ListResponse<TransactionGroup>>(`accounts/${id}/transactions`, { page, limit: 50 });
      groups.push(...(r.data ?? []));
      const totalPages = r.meta?.pagination?.total_pages ?? 1;
      if (page >= totalPages) {
        complete = true;
        break;
      }
    }
    return { groups, complete };
  },
  transactions: (page = 1, params: Params = {}) =>
    ff.get<ListResponse<TransactionGroup>>("transactions", { page, limit: 50, ...params }),
  transactionsInRange: (start: string, end: string, type?: string) =>
    getAll<TransactionGroup>("transactions", { start, end, ...(type ? { type } : {}) }, 10),
  searchTransactions: (query: string, page = 1) =>
    ff.get<ListResponse<TransactionGroup>>("search/transactions", { query, page, limit: 50 }),
  createTransaction: (splits: NewSplit[], groupTitle?: string) =>
    ff.post<SingleResponse<TransactionGroup>>("transactions", {
      error_if_duplicate_hash: false,
      apply_rules: true,
      fire_webhooks: true,
      group_title: groupTitle,
      transactions: splits,
    }),
  uploadTransactionAttachment: (
    journalId: string,
    file: { name: string; type: string; dataUrl: string },
  ) => uploadAttachment("TransactionJournal", journalId, file),
  uploadBudgetAttachment: (
    budgetId: string,
    file: { name: string; type: string; dataUrl: string },
  ) => uploadAttachment("Budget", budgetId, file),
  updateTransaction: (
    id: string,
    splits: Partial<NewSplit>[],
    groupTitle?: string,
    opts: { applyRules?: boolean; fireWebhooks?: boolean } = {},
  ) =>
    ff.put<SingleResponse<TransactionGroup>>(`transactions/${id}`, {
      apply_rules: opts.applyRules ?? true,
      fire_webhooks: opts.fireWebhooks ?? true,
      group_title: groupTitle,
      transactions: splits,
    }),
  deleteTransaction: (id: string) => ff.del(`transactions/${id}`),

  currencies: () => getAll<Currency>("currencies"),
  primaryCurrency: async (): Promise<Currency | null> => {
    for (const path of ["currencies/primary", "currencies/default"]) {
      try {
        const r = await ff.get<SingleResponse<Currency>>(path);
        if (r?.data?.attributes?.code) return r.data.attributes;
      } catch {
        /* try next */
      }
    }
    return null;
  },

  exchangeRates: async (enabledCodes: string[] = [], primaryCode = ""): Promise<Resource<ExchangeRate>[]> => {
    let all: Resource<ExchangeRate>[] = [];
    try {
      all = await getAll<ExchangeRate>("exchange-rates", {}, 10);
    } catch (e) {
      if (!(e instanceof FireflyError && [404, 405, 422].includes(e.status))) throw e;
    }
    if (all.length > 0 || !primaryCode) return all;
    const others = enabledCodes.filter((c) => c !== primaryCode);
    const out: Resource<ExchangeRate>[] = [];
    const seen = new Set<string>();
    for (const code of others) {
      for (const [from, to] of [
        [code, primaryCode],
        [primaryCode, code],
      ]) {
        try {
          const list = await getAll<ExchangeRate>(`exchange-rates/${from}/${to}`, {}, 10);
          for (const r of list) {
            if (seen.has(r.id)) continue;
            seen.add(r.id);
            out.push(r);
          }
        } catch (e) {
          if (!(e instanceof FireflyError && [404, 405, 422].includes(e.status))) throw e;
        }
      }
    }
    return out;
  },
  exchangeRatesFor: async (from: string, to: string): Promise<StoredRate[]> => {
    try {
      const list = await getAll<ExchangeRate>(`exchange-rates/${from}/${to}`, {}, 10);
      return list.map((r) => ({
        from: r.attributes.from_currency_code ?? r.attributes.from ?? from,
        to: r.attributes.to_currency_code ?? r.attributes.to ?? to,
        rate: String(r.attributes.rate),
        date: String(r.attributes.date),
      }));
    } catch (e) {
      if (e instanceof FireflyError && (e.status === 404 || e.status === 422)) return [];
      throw e;
    }
  },
  storeExchangeRate: (from: string, to: string, rate: string, date: string) =>
    ff.post("exchange-rates", { from, to, rate, date }),
  deleteExchangeRate: (id: string) => ff.del(`exchange-rates/${id}`),

  summary: (start: string, end: string) => ff.get<BasicSummary>("summary/basic", { start, end }),
  accountChart: (start: string, end: string) =>
    ff.get<ChartDataSet[]>("chart/account/overview", { start, end }),

  // ---------- Insight & Analytical Helpers ----------
  insightExpenseCategory: (start: string, end: string, accountIds?: string[]) =>
    ff.get<InsightEntry[]>("insight/expense/category", {
      start,
      end,
      ...(accountIds?.length ? { accounts: accountIds } : {}),
    }),
  insightExpenseNoCategory: (start: string, end: string, accountIds?: string[]) =>
    ff.get<InsightEntry[]>("insight/expense/no-category", {
      start,
      end,
      ...(accountIds?.length ? { accounts: accountIds } : {}),
    }),
  insightRevenueCategory: (start: string, end: string, accountIds?: string[]) =>
    ff.get<InsightEntry[]>("insight/income/category", {
      start,
      end,
      ...(accountIds?.length ? { accounts: accountIds } : {}),
    }),
  insightIncomeCategory: (start: string, end: string, accountIds?: string[]) =>
    ff.get<InsightEntry[]>("insight/income/category", {
      start,
      end,
      ...(accountIds?.length ? { accounts: accountIds } : {}),
    }),
  insightExpenseAsset: (start: string, end: string, accountIds?: string[]) =>
    ff.get<InsightEntry[]>("insight/expense/asset", {
      start,
      end,
      ...(accountIds?.length ? { accounts: accountIds } : {}),
    }),
  insightExpenseBill: (start: string, end: string, accountIds?: string[]) =>
    ff.get<InsightEntry[]>("insight/expense/bill", {
      start,
      end,
      ...(accountIds?.length ? { accounts: accountIds } : {}),
    }),
  insightExpenseBudget: (start: string, end: string, accountIds?: string[]) =>
    ff.get<InsightEntry[]>("insight/expense/budget", {
      start,
      end,
      ...(accountIds?.length ? { accounts: accountIds } : {}),
    }),
  insightExpenseTotal: (start: string, end: string, accountIds?: string[]) =>
    ff.get<InsightTotalEntry[]>("insight/expense/total", {
      start,
      end,
      ...(accountIds?.length ? { accounts: accountIds } : {}),
    }),
  insightIncomeTotal: (start: string, end: string, accountIds?: string[]) =>
    ff.get<InsightTotalEntry[]>("insight/income/total", {
      start,
      end,
      ...(accountIds?.length ? { accounts: accountIds } : {}),
    }),

  budgets: (start: string, end: string) => getAll<Budget>("budgets", { start, end }),
  budget: (id: string, start?: string, end?: string) =>
    ff
      .get<SingleResponse<Budget>>(`budgets/${encodeURIComponent(id)}`, {
        ...(start ? { start } : {}),
        ...(end ? { end } : {}),
      })
      .then((r) => r.data),
  budgetLimits: (start: string, end: string) => getAll<BudgetLimit>("budget-limits", { start, end }),
  budgetLimitsForBudget: (id: string, start?: string, end?: string) =>
    getAll<BudgetLimit>(`budgets/${encodeURIComponent(id)}/limits`, {
      ...(start ? { start } : {}),
      ...(end ? { end } : {}),
    }),
  budgetTransactions: (id: string, params?: { start?: string; end?: string; limit?: number }) =>
    getAll<TransactionGroup>(`budgets/${encodeURIComponent(id)}/transactions`, params, 15),
  createBudget: (payload: string | BudgetPayload) =>
    ff.post<SingleResponse<Budget>>(
      "budgets",
      typeof payload === "string" ? { name: payload, active: true } : { active: true, ...payload },
    ),
  updateBudget: (id: string, payload: Partial<BudgetPayload>) =>
    ff.put<SingleResponse<Budget>>(`budgets/${encodeURIComponent(id)}`, payload),
  deleteBudget: (id: string) => ff.del(`budgets/${encodeURIComponent(id)}`),
  setBudgetLimit: (
    budgetId: string,
    amount: string,
    start: string,
    end: string,
    currency_code?: string,
    notes?: string | null,
  ) =>
    ff.post<SingleResponse<BudgetLimit>>(`budgets/${encodeURIComponent(budgetId)}/limits`, {
      budget_id: String(budgetId),
      amount,
      start: start.slice(0, 10),
      end: end.slice(0, 10),
      ...(currency_code ? { currency_code } : {}),
      ...(notes !== undefined ? { notes } : {}),
    }),
  updateBudgetLimit: (
    budgetId: string,
    limitId: string,
    amount: string,
    start: string,
    end: string,
    currency_code?: string,
    notes?: string | null,
  ) =>
    ff.put<SingleResponse<BudgetLimit>>(
      `budgets/${encodeURIComponent(budgetId)}/limits/${encodeURIComponent(limitId)}`,
      {
        budget_id: String(budgetId),
        amount,
        start: start.slice(0, 10),
        end: end.slice(0, 10),
        ...(currency_code ? { currency_code } : {}),
        ...(notes !== undefined ? { notes } : {}),
      },
    ),
  deleteBudgetLimit: (budgetId: string, limitId: string) =>
    ff.del(`budgets/${encodeURIComponent(budgetId)}/limits/${encodeURIComponent(limitId)}`),
  upsertBudgetLimit: (params: {
    budgetId: string;
    limitId?: string | null;
    amount: string;
    start: string;
    end: string;
    currency_code?: string;
    notes?: string | null;
  }) => {
    const payload = {
      budget_id: String(params.budgetId),
      amount: params.amount,
      start: params.start.slice(0, 10),
      end: params.end.slice(0, 10),
      ...(params.currency_code ? { currency_code: params.currency_code } : {}),
      ...(params.notes !== undefined ? { notes: params.notes } : {}),
    };
    return params.limitId
      ? ff.put<SingleResponse<BudgetLimit>>(
          `budgets/${encodeURIComponent(params.budgetId)}/limits/${encodeURIComponent(params.limitId)}`,
          payload,
        )
      : ff.post<SingleResponse<BudgetLimit>>(
          `budgets/${encodeURIComponent(params.budgetId)}/limits`,
          payload,
        );
  },

  availableBudgets: async (start: string, end: string): Promise<Resource<AvailableBudget>[]> => {
    try {
      return await getAll<AvailableBudget>("available-budgets", { start, end });
    } catch {
      return [];
    }
  },
  setAvailableBudget: (payload: {
    amount: string;
    start: string;
    end: string;
    currency_code?: string;
  }) => ff.post<SingleResponse<AvailableBudget>>("available-budgets", payload),
  updateAvailableBudget: (
    id: string,
    payload: { amount: string; start: string; end: string; currency_code?: string },
  ) => ff.put<SingleResponse<AvailableBudget>>(`available-budgets/${encodeURIComponent(id)}`, payload),
  deleteAvailableBudget: (id: string) => ff.del(`available-budgets/${encodeURIComponent(id)}`),

  categories: (start?: string, end?: string) => getAll<Category>("categories", { start, end }),
  categoryTransactions: (id: string, page = 1, params: Params = {}) =>
    ff.get<ListResponse<TransactionGroup>>(`categories/${encodeURIComponent(id)}/transactions`, { page, limit: 50, ...params }),
  /** Every page of a category's transactions; `complete` is false if the page cap was hit. */
  allCategoryTransactions: async (id: string, maxPages = 40) => {
    const groups: Resource<TransactionGroup>[] = [];
    let complete = false;
    for (let page = 1; page <= maxPages; page++) {
      const r = await ff.get<ListResponse<TransactionGroup>>(`categories/${encodeURIComponent(id)}/transactions`, { page, limit: 50 });
      groups.push(...(r.data ?? []));
      const totalPages = r.meta?.pagination?.total_pages ?? 1;
      if (page >= totalPages) {
        complete = true;
        break;
      }
    }
    return { groups, complete };
  },
  createCategory: (name: string) => ff.post<SingleResponse<Category>>("categories", { name }),
  updateCategory: (id: string, name: string) => ff.put<SingleResponse<Category>>(`categories/${id}`, { name }),
  deleteCategory: (id: string) => ff.del(`categories/${id}`),

  tags: () => getAll<Tag>("tags"),
  tagTransactions: (tagIdOrName: string, params?: { start?: string; end?: string }) =>
    getAll<TransactionGroup>(`tags/${encodeURIComponent(tagIdOrName)}/transactions`, params, 10),
  taggedTransactionsSearch: (query: string) =>
    getAll<TransactionGroup>("search/transactions", { query, limit: 100 }, 10),
  createTag: (tag: string) => ff.post<SingleResponse<Tag>>("tags", { tag }),
  updateTag: (id: string, tag: string) => ff.put<SingleResponse<Tag>>(`tags/${id}`, { tag }),
  deleteTag: (id: string) => ff.del(`tags/${id}`),

  // ---------- Automatic Rules & Rule Groups ----------
  rules: () => getAll<Rule>("rules"),
  rule: (id: string) => ff.get<SingleResponse<Rule>>(`rules/${id}`).then((r) => r.data),
  createRule: (payload: RulePayload) => ff.post<SingleResponse<Rule>>("rules", payload),
  updateRule: (id: string, payload: Partial<RulePayload>) => ff.put<SingleResponse<Rule>>(`rules/${id}`, payload),
  deleteRule: (id: string) => ff.del(`rules/${id}`),
  testRule: (id: string, params?: { start?: string; end?: string; accounts?: string }) =>
    ff.get<ListResponse<TransactionGroup>>(`rules/${id}/test`, params),
  triggerRule: (id: string, params?: { start?: string; end?: string; accounts?: string }) =>
    ff.post<void>(`rules/${id}/trigger${qs(params)}`, {}),

  ruleGroups: () => getAll<RuleGroup>("rule-groups"),
  createRuleGroup: (title: string, description?: string) =>
    ff.post<SingleResponse<RuleGroup>>("rule-groups", { title, description, active: true }),
  updateRuleGroup: (id: string, data: { title: string; description?: string; active?: boolean }) =>
    ff.put<SingleResponse<RuleGroup>>(`rule-groups/${id}`, data),
  deleteRuleGroup: (id: string) => ff.del(`rule-groups/${id}`),
  testRuleGroup: (id: string, params?: { start?: string; end?: string; accounts?: string }) =>
    ff.get<ListResponse<TransactionGroup>>(`rule-groups/${id}/test`, params),
  triggerRuleGroup: (id: string, params?: { start?: string; end?: string; accounts?: string }) =>
    ff.post<void>(`rule-groups/${id}/trigger${qs(params)}`, {}),

  // ---------- Recurring Transactions & Bills ----------
  recurrences: () => getAll<Recurrence>("recurrences"),
  recurrence: (id: string) =>
    ff.get<SingleResponse<Recurrence>>(`recurrences/${encodeURIComponent(id)}`).then((r) => r.data),
  createRecurrence: (payload: RecurrenceStorePayload) =>
    ff.post<SingleResponse<Recurrence>>("recurrences", payload),
  updateRecurrence: (id: string, payload: RecurrenceUpdatePayload) =>
    ff.put<SingleResponse<Recurrence>>(`recurrences/${encodeURIComponent(id)}`, payload),
  triggerRecurrence: (id: string, date: string) => {
    const clean = date?.trim();
    if (!clean) {
      return Promise.reject(new Error("Select an upcoming occurrence date to trigger."));
    }
    return ff.post<ListResponse<TransactionGroup>>(
      `recurrences/${encodeURIComponent(id)}/trigger${qs({ date: clean })}`,
      {},
    );
  },
  recurrenceTransactions: (id: string, params?: { start?: string; end?: string }) =>
    getAll<TransactionGroup>(`recurrences/${encodeURIComponent(id)}/transactions`, params),
  deleteRecurrence: (id: string) => ff.del(`recurrences/${encodeURIComponent(id)}`),

  bills: (start?: string, end?: string) => getAll<Bill>("bills", { start, end }),
  bill: (id: string) =>
    ff.get<SingleResponse<Bill>>(`bills/${encodeURIComponent(id)}`).then((r) => r.data),
  billRules: (id: string) => getAll<Rule>(`bills/${encodeURIComponent(id)}/rules`),
  billTransactions: (id: string, params?: { start?: string; end?: string }) =>
    getAll<TransactionGroup>(`bills/${encodeURIComponent(id)}/transactions`, params),
  createBill: (payload: BillCreatePayload) => ff.post<SingleResponse<Bill>>("bills", payload),
  updateBill: (id: string, payload: BillUpdatePayload) =>
    ff.put<SingleResponse<Bill>>(`bills/${encodeURIComponent(id)}`, payload),
  deleteBill: (id: string) => ff.del(`bills/${encodeURIComponent(id)}`),

  // ---------- Server Configuration, Currencies & Webhooks ----------
  configuration: () =>
    ff
      .get<{ data: Array<Resource<ConfigEntry> | ConfigEntry> } | Array<Resource<ConfigEntry> | ConfigEntry>>(
        "configuration",
      )
      .then((r) => {
        const list = Array.isArray(r) ? r : r.data ?? [];
        return list.map((item): ConfigEntry => {
          if ("attributes" in item && item.attributes) {
            return {
              title: item.attributes.title ?? item.id,
              value: item.attributes.value,
              editable: item.attributes.editable ?? true,
            };
          }
          return item as ConfigEntry;
        });
      }),
  updateConfiguration: (key: string, value: boolean | number | string) =>
    ff.put(`configuration/${key.replace(/^configuration\./, "")}`, { value }),

  createCurrency: (data: { code: string; name: string; symbol: string; decimal_places: number; enabled?: boolean }) =>
    ff.post<SingleResponse<Currency>>("currencies", data),
  updateCurrency: (
    code: string,
    data: { code: string; name: string; symbol: string; decimal_places: number; enabled?: boolean; primary?: boolean },
  ) => ff.put<SingleResponse<Currency>>(`currencies/${encodeURIComponent(code)}`, data),
  enableCurrency: (code: string) => ff.post<SingleResponse<Currency>>(`currencies/${encodeURIComponent(code)}/enable`, {}),
  disableCurrency: (code: string) => ff.post<SingleResponse<Currency>>(`currencies/${encodeURIComponent(code)}/disable`, {}),
  defaultCurrency: (code: string) => ff.post<SingleResponse<Currency>>(`currencies/${encodeURIComponent(code)}/primary`, {}),

  webhooks: () => getAll<Webhook>("webhooks"),
  createWebhook: (data: {
    title: string;
    url: string;
    trigger?: string;
    triggers?: string[];
    response?: string;
    responses?: string[];
    delivery?: string;
    deliveries?: string[];
    active?: boolean;
  }) => ff.post<SingleResponse<Webhook>>("webhooks", data),
  deleteWebhook: (id: string) => ff.del(`webhooks/${id}`),

  // ---------- Piggy Banks ----------
  piggyBanks: () =>
    getAll<PiggyBank>("piggy-banks").then((list) => list.map(normalizePiggyBankResource)),
  createPiggyBank: (data: {
    name: string;
    account_id?: string;
    accounts?: PiggyBank["accounts"];
    target_amount: string;
    current_amount?: string;
    currency_code?: string;
    start_date?: string;
    target_date?: string;
    notes?: string;
  }) =>
    ff
      .post<SingleResponse<PiggyBank>>(
        "piggy-banks",
        buildPiggyBankPayload({
          ...data,
          start_date: data.start_date || new Date().toISOString().slice(0, 10),
        }),
      )
      .then((res) => ({ ...res, data: normalizePiggyBankResource(res.data) })),
  updatePiggyBank: (
    id: string,
    data: {
      name: string;
      account_id?: string;
      accounts?: PiggyBank["accounts"];
      target_amount: string;
      current_amount?: string;
      currency_code?: string;
      target_date?: string | null;
      notes?: string | null;
    },
  ) =>
    ff
      .put<SingleResponse<PiggyBank>>(`piggy-banks/${id}`, buildPiggyBankPayload(data))
      .then((res) => ({ ...res, data: normalizePiggyBankResource(res.data) })),
  deletePiggyBank: (id: string) => ff.del(`piggy-banks/${id}`),
};

/**
 * Firefly III v6.2+ moved piggy bank account links from top-level `account_id` / `account_name`
 * into an `accounts[]` array. Normalize both formats so the UI always sees the linked account(s).
 */
export function normalizePiggyBankResource(r: Resource<PiggyBank>): Resource<PiggyBank> {
  if (!r?.attributes) return r;
  const a = r.attributes;
  const normalizedAccounts = Array.isArray(a.accounts)
    ? a.accounts.map((acc) => ({
        ...acc,
        account_id: String(acc.account_id || acc.id || ""),
      }))
    : undefined;
  const firstAcc = normalizedAccounts?.[0];
  const resolvedAccountId =
    (a.account_id ? String(a.account_id) : "") ||
    (firstAcc?.account_id ? String(firstAcc.account_id) : "");
  const resolvedAccountName =
    (a.account_name && a.account_name.trim()) ||
    (normalizedAccounts && normalizedAccounts.length > 0
      ? normalizedAccounts
          .map((acc) => acc.name?.trim())
          .filter(Boolean)
          .join(", ")
      : "");
  return {
    ...r,
    attributes: {
      ...a,
      ...(normalizedAccounts ? { accounts: normalizedAccounts } : {}),
      account_id: resolvedAccountId,
      account_name: resolvedAccountName || undefined,
    },
  };
}

/**
 * Distributes a positive (+Add) or negative (-Remove) delta across a piggy bank's linked
 * accounts so no individual account goes negative and additions respect account headroom.
 */
export function adjustPiggyAccountsAmount(
  accounts: Array<{ account_id?: string; id?: string; name?: string; current_amount?: string }>,
  delta: number,
  decimals = 2,
  accountBalances?: Record<string, number>,
): Array<{ account_id: string; name?: string; current_amount: string }> {
  const entries = accounts
    .map((acc) => ({
      account_id: String(acc.account_id || acc.id || ""),
      name: acc.name,
      current: Math.max(0, Number(acc.current_amount || 0) || 0),
    }))
    .filter((e) => Boolean(e.account_id));

  if (entries.length === 0) return [];

  if (delta < 0) {
    let toRemove = Math.abs(delta);
    for (const e of entries) {
      if (toRemove <= 0) break;
      const take = Math.min(e.current, toRemove);
      e.current = Math.max(0, e.current - take);
      toRemove -= take;
    }
  } else if (delta > 0) {
    let toAdd = delta;
    if (accountBalances) {
      for (const e of entries) {
        if (toAdd <= 0) break;
        const bal = accountBalances[e.account_id];
        if (typeof bal === "number" && Number.isFinite(bal)) {
          const room = Math.max(0, bal - e.current);
          const put = Math.min(room, toAdd);
          if (put > 0) {
            e.current += put;
            toAdd -= put;
          }
        }
      }
    }
    if (toAdd > 0) {
      entries[0].current += toAdd;
    }
  }

  return entries.map((e) => ({
    account_id: e.account_id,
    ...(e.name ? { name: e.name } : {}),
    current_amount: e.current.toFixed(decimals),
  }));
}

/**
 * Builds a Firefly III piggy bank POST/PUT payload compatible with both v6.2+ (`accounts[]`
 * with per-account `account_id` + `current_amount` + `transaction_currency_code`) and legacy v6.0/v6.1.
 */
export function buildPiggyBankPayload(data: {
  name: string;
  account_id?: string;
  accounts?: PiggyBank["accounts"];
  target_amount: string;
  current_amount?: string;
  currency_code?: string;
  start_date?: string;
  target_date?: string | null;
  notes?: string | null;
}): Record<string, unknown> {
  const primaryId =
    (data.account_id ? String(data.account_id) : "") ||
    (data.accounts?.[0]?.account_id ? String(data.accounts[0].account_id) : "") ||
    (data.accounts?.[0]?.id ? String(data.accounts[0].id) : "");

  const hasExplicitAccounts = Array.isArray(data.accounts) && data.accounts.length > 0;
  const accountsPayload: Array<{ account_id: string; name?: string; current_amount: string }> =
    hasExplicitAccounts
      ? data.accounts!
          .map((acc) => {
            const aid = String(acc.account_id || acc.id || "");
            if (!aid) return null;
            return {
              account_id: aid,
              ...(acc.name ? { name: acc.name } : {}),
              current_amount:
                acc.current_amount !== undefined && acc.current_amount !== null
                  ? String(acc.current_amount)
                  : data.accounts!.length === 1
                    ? (data.current_amount ?? "0")
                    : "0",
            };
          })
          .filter(
            (x): x is { account_id: string; name?: string; current_amount: string } => Boolean(x),
          )
      : primaryId
        ? [{ account_id: primaryId, current_amount: data.current_amount ?? "0" }]
        : [];

  const totalCurrent =
    data.current_amount ??
    (accountsPayload.length > 0
      ? String(accountsPayload.reduce((acc, a) => acc + (Number(a.current_amount) || 0), 0))
      : "0");

  return {
    name: data.name,
    target_amount: data.target_amount,
    current_amount: totalCurrent,
    ...(primaryId ? { account_id: primaryId } : {}),
    ...(accountsPayload.length > 0 ? { accounts: accountsPayload } : {}),
    ...(data.currency_code
      ? { transaction_currency_code: data.currency_code, currency_code: data.currency_code }
      : {}),
    ...(data.start_date !== undefined ? { start_date: data.start_date } : {}),
    ...(data.target_date !== undefined ? { target_date: data.target_date } : {}),
    ...(data.notes !== undefined ? { notes: data.notes } : {}),
  };
}
