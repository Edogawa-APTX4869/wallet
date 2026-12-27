import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import type {
  Account,
  BasicSummary,
  Budget,
  ListResponse,
  NewSplit,
  Resource,
  TransactionGroup,
} from "@/lib/firefly/types";
import {
  applyOptimisticTransactionCreate,
  applyOptimisticTransactionDelete,
  applyOptimisticTransactionUpdate,
  computeAccountBalanceDeltas,
} from "@/lib/optimistic-transactions";
import {
  NEW_TX_DRAFT_TTL_MS,
  clearAllNewTxDrafts,
  clearNewTxDraft,
  hasExplicitPrefillSearchParams,
  hasMeaningfulDraft,
  loadNewTxDraft,
  saveNewTxDraft,
  type NewTransactionDraft,
} from "@/lib/tx-draft";

const ROOT = path.resolve(__dirname, "../..");

function makeAccount(
  id: string,
  name: string,
  balance: string,
  opts: {
    type?: string;
    currencyCode?: string;
    decimals?: number;
    active?: boolean;
    liabilityDirection?: "credit" | "debit" | null;
  } = {},
): Resource<Account> {
  return {
    type: "accounts",
    id,
    attributes: {
      name,
      type: opts.type ?? "asset",
      account_role: "defaultAsset",
      currency_id: "1",
      currency_code: opts.currencyCode ?? "BHD",
      currency_symbol: opts.currencyCode === "USD" ? "$" : "BD",
      currency_decimal_places: opts.decimals ?? (opts.currencyCode === "USD" ? 2 : 3),
      current_balance: balance,
      current_balance_date: "2026-12-26",
      active: opts.active ?? true,
      include_net_worth: true,
      liability_direction: opts.liabilityDirection ?? null,
    },
  } as Resource<Account>;
}

function makeBudget(id: string, name: string, spent: string, currencyCode = "BHD"): Resource<Budget> {
  return {
    type: "budgets",
    id,
    attributes: {
      name,
      active: true,
      spent: [{ sum: spent, currency_code: currencyCode, currency_symbol: "BD", currency_decimal_places: 3 }],
    },
  } as Resource<Budget>;
}

function makeTxGroup(id: string, splits: Partial<NewSplit>[]): Resource<TransactionGroup> {
  return {
    type: "transactions",
    id,
    attributes: {
      group_title: null,
      transactions: splits.map((s, idx) => ({
        transaction_journal_id: `${id}-j-${idx}`,
        type: s.type ?? "withdrawal",
        date: s.date ?? "2026-12-26T10:00:00+03:00",
        amount: s.amount ?? "10.000",
        description: s.description ?? "Test tx",
        currency_code: s.currency_code ?? "BHD",
        currency_decimal_places: s.currency_code === "USD" ? 2 : 3,
        foreign_amount: s.foreign_amount ?? null,
        foreign_currency_code: s.foreign_currency_code ?? null,
        source_id: s.source_id ?? "1",
        source_name: s.source_name ?? "Main Bank",
        destination_id: s.destination_id ?? "99",
        destination_name: s.destination_name ?? "Shop",
        category_name: s.category_name ?? null,
        budget_id: s.budget_id ?? null,
        tags: s.tags ?? [],
        notes: s.notes ?? null,
      })),
    },
  } as Resource<TransactionGroup>;
}

function makeDraft(overrides: Partial<NewTransactionDraft> = {}): NewTransactionDraft {
  return {
    type: "withdrawal",
    expr: "12.500",
    selectedAssetId: "1",
    destId: null,
    liabilityId: null,
    counterparty: "Coffee Shop",
    foreignCode: "",
    foreignToAmount: "",
    rateOverride: null,
    rateMode: "save",
    description: "Latte",
    date: "2026-12-26",
    time: "12:00",
    category: "Food",
    budgetId: "b1",
    budgetManuallySet: false,
    tags: "coffee",
    billId: null,
    billName: null,
    notes: "",
    extraSplits: [],
    detailsOpen: false,
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe("computeAccountBalanceDeltas", () => {
  const bhdMain = makeAccount("1", "Main Bank", "500.000", { currencyCode: "BHD", decimals: 3 });
  const bhdCash = makeAccount("2", "Wallet Cash", "100.000", { currencyCode: "BHD", decimals: 3 });
  const usdCard = makeAccount("3", "USD Travel", "1000.00", { currencyCode: "USD", decimals: 2 });
  const friendLiab = makeAccount("4", "Ali Loan", "200.000", {
    type: "liabilities",
    currencyCode: "BHD",
    decimals: 3,
    liabilityDirection: "credit",
  });
  const bankLoan = makeAccount("5", "Car Loan", "-5000.000", {
    type: "liabilities",
    currencyCode: "BHD",
    decimals: 3,
    liabilityDirection: "debit",
  });
  const accounts = [bhdMain, bhdCash, usdCard, friendLiab, bankLoan];

  it("handles expense (withdrawal) and income (deposit)", () => {
    const w = computeAccountBalanceDeltas(
      [{ type: "withdrawal", amount: "25.500", currency_code: "BHD", source_id: "1", destination_id: "99" }],
      accounts,
    );
    expect(w.get("1")?.toString()).toBe("-25.5");
    expect(w.get("99")?.toString()).toBe("25.5");

    const d = computeAccountBalanceDeltas(
      [{ type: "deposit", amount: "120.000", currency_code: "BHD", source_id: "88", destination_id: "1" }],
      accounts,
    );
    expect(d.get("1")?.toString()).toBe("120");
    expect(d.get("88")?.toString()).toBe("-120");
  });

  it("handles same-currency and cross-currency transfers", () => {
    const same = computeAccountBalanceDeltas(
      [{ type: "transfer", amount: "50.000", currency_code: "BHD", source_id: "1", destination_id: "2" }],
      accounts,
    );
    expect(same.get("1")?.toString()).toBe("-50");
    expect(same.get("2")?.toString()).toBe("50");

    const cross = computeAccountBalanceDeltas(
      [
        {
          type: "transfer",
          amount: "37.700",
          currency_code: "BHD",
          foreign_amount: "100.00",
          foreign_currency_code: "USD",
          source_id: "1",
          destination_id: "3",
        },
      ],
      accounts,
    );
    expect(cross.get("1")?.toString()).toBe("-37.7");
    expect(cross.get("3")?.toString()).toBe("100");
  });

  it("handles foreign-currency expense on native account", () => {
    const fxExpense = computeAccountBalanceDeltas(
      [
        {
          type: "withdrawal",
          amount: "7.540",
          currency_code: "BHD",
          foreign_amount: "20.00",
          foreign_currency_code: "USD",
          source_id: "1",
          destination_id: "99",
        },
      ],
      accounts,
    );
    expect(fxExpense.get("1")?.toString()).toBe("-7.54");
  });

  it("handles liability give, collect, take, and pay movements plus multi-split", () => {
    // Give loan to friend (credit liability): Main -> Ali
    const give = computeAccountBalanceDeltas(
      [{ type: "withdrawal", amount: "50.000", currency_code: "BHD", source_id: "1", destination_id: "4" }],
      accounts,
    );
    expect(give.get("1")?.toString()).toBe("-50");
    expect(give.get("4")?.toString()).toBe("50");

    // Collect repayment from friend: Ali -> Main
    const collect = computeAccountBalanceDeltas(
      [{ type: "deposit", amount: "30.000", currency_code: "BHD", source_id: "4", destination_id: "1" }],
      accounts,
    );
    expect(collect.get("4")?.toString()).toBe("-30");
    expect(collect.get("1")?.toString()).toBe("30");

    // Take loan / Pay bank loan (debit liability): Car Loan <-> Main
    const take = computeAccountBalanceDeltas(
      [{ type: "deposit", amount: "1000.000", currency_code: "BHD", source_id: "5", destination_id: "1" }],
      accounts,
    );
    expect(take.get("5")?.toString()).toBe("-1000");
    expect(take.get("1")?.toString()).toBe("1000");

    const pay = computeAccountBalanceDeltas(
      [{ type: "withdrawal", amount: "250.000", currency_code: "BHD", source_id: "1", destination_id: "5" }],
      accounts,
    );
    expect(pay.get("1")?.toString()).toBe("-250");
    expect(pay.get("5")?.toString()).toBe("250");

    // Multi-split withdrawal
    const multi = computeAccountBalanceDeltas(
      [
        { type: "withdrawal", amount: "10.000", currency_code: "BHD", source_id: "1", destination_id: "99" },
        { type: "withdrawal", amount: "15.250", currency_code: "BHD", source_id: "1", destination_id: "99" },
      ],
      accounts,
    );
    expect(multi.get("1")).toEqual(new Decimal("-25.25"));
  });
});

describe("optimistic transaction QueryClient orchestrators", () => {
  function seedClient() {
    const qc = new QueryClient();
    const acc1 = makeAccount("1", "Main Bank", "500.000");
    const acc2 = makeAccount("2", "Savings", "1000.000");
    const existing = makeTxGroup("tx-1", [
      {
        type: "withdrawal",
        amount: "20.000",
        currency_code: "BHD",
        source_id: "1",
        destination_id: "99",
        budget_id: "b1",
        date: "2026-12-20T12:00:00+03:00",
        description: "Groceries",
      },
    ]);
    const pool: ListResponse<TransactionGroup> = {
      data: [existing],
      meta: { pagination: { total: 1, count: 1, per_page: 50, current_page: 1, total_pages: 1 } },
    };
    const summary: BasicSummary = {
      "spent-in-BHD": {
        key: "spent-in-BHD",
        title: "Spent",
        monetary_value: "-20.000",
        currency_code: "BHD",
        currency_symbol: "BD",
        currency_decimal_places: 3,
        value_parsed: "-BD 20.000",
      },
    };

    qc.setQueryData(["accounts", "all"], [acc1, acc2]);
    qc.setQueryData(["account", "1"], acc1);
    qc.setQueryData(["transactions", "dashboard-pool"], pool);
    qc.setQueryData(["transactions", "account", "1", "all"], [existing]);
    qc.setQueryData(["dashboard", "summary", "2026-12-01", "2026-12-31"], summary);
    qc.setQueryData(["budgets", "2026-12-01", "2026-12-31"], [makeBudget("b1", "Food", "-20.000")]);
    return { qc, existing };
  }

  it("supports concurrent creates with selective rollback of A leaving B intact", () => {
    const { qc } = seedClient();

    const handleA = applyOptimisticTransactionCreate(qc, {
      tempId: "opt-tx-a",
      splits: [
        {
          type: "withdrawal",
          amount: "30.000",
          currency_code: "BHD",
          source_id: "1",
          destination_name: "Cafe",
          budget_id: "b1",
          date: "2026-12-26T10:00:00+03:00",
          description: "Coffee A",
        },
      ],
    });
    const handleB = applyOptimisticTransactionCreate(qc, {
      tempId: "opt-tx-b",
      splits: [
        {
          type: "withdrawal",
          amount: "15.000",
          currency_code: "BHD",
          source_id: "1",
          destination_name: "Bakery",
          budget_id: "b1",
          date: "2026-12-26T11:00:00+03:00",
          description: "Bread B",
        },
      ],
    });

    const accountsAfterBoth = qc.getQueryData<Resource<Account>[]>(["accounts", "all"])!;
    expect(accountsAfterBoth[0].attributes.current_balance).toBe("455.000");

    // Roll back only A; B must stay intact
    handleA.rollback();

    const accountsAfterRollbackA = qc.getQueryData<Resource<Account>[]>(["accounts", "all"])!;
    expect(accountsAfterRollbackA[0].attributes.current_balance).toBe("485.000");
    expect(qc.getQueryData<Resource<Account>>(["account", "1"])?.attributes.current_balance).toBe("485.000");

    const poolAfterRollbackA = qc.getQueryData<ListResponse<TransactionGroup>>(["transactions", "dashboard-pool"])!;
    expect(poolAfterRollbackA.data.map((g) => g.id)).toEqual(["opt-tx-b", "tx-1"]);

    // Reconcile B with server ID and verify no duplicates
    const serverB = makeTxGroup("tx-server-b", [
      {
        type: "withdrawal",
        amount: "15.000",
        currency_code: "BHD",
        source_id: "1",
        destination_name: "Bakery",
        budget_id: "b1",
        date: "2026-12-26T11:00:00+03:00",
        description: "Bread B",
      },
    ]);
    handleB.reconcile(serverB);
    const poolAfterReconcile = qc.getQueryData<ListResponse<TransactionGroup>>(["transactions", "dashboard-pool"])!;
    expect(poolAfterReconcile.data.map((g) => g.id)).toEqual(["tx-server-b", "tx-1"]);
  });

  it("updates balances on edit (amount + source account switch) and rolls back cleanly", () => {
    const { qc, existing } = seedClient();

    const handle = applyOptimisticTransactionUpdate(qc, {
      oldGroup: existing,
      newSplits: [
        {
          type: "withdrawal",
          amount: "50.000",
          source_id: "2",
          destination_id: "99",
          currency_code: "BHD",
          budget_id: "b1",
        },
      ],
    });

    const accountsAfterEdit = qc.getQueryData<Resource<Account>[]>(["accounts", "all"])!;
    // Acc 1 reversed +20.000 (500 -> 520); Acc 2 debited -50.000 (1000 -> 950)
    expect(accountsAfterEdit.find((a) => a.id === "1")?.attributes.current_balance).toBe("520.000");
    expect(accountsAfterEdit.find((a) => a.id === "2")?.attributes.current_balance).toBe("950.000");

    handle.rollback();

    const accountsAfterRollback = qc.getQueryData<Resource<Account>[]>(["accounts", "all"])!;
    expect(accountsAfterRollback.find((a) => a.id === "1")?.attributes.current_balance).toBe("500.000");
    expect(accountsAfterRollback.find((a) => a.id === "2")?.attributes.current_balance).toBe("1000.000");
    const pool = qc.getQueryData<ListResponse<TransactionGroup>>(["transactions", "dashboard-pool"])!;
    expect(pool.data[0].attributes.transactions[0].amount).toBe("20.000");
  });

  it("removes rows and reverses balance on delete, then restores exactly on rollback", () => {
    const { qc, existing } = seedClient();

    const handle = applyOptimisticTransactionDelete(qc, existing);

    expect(qc.getQueryData<Resource<Account>[]>(["accounts", "all"])?.[0].attributes.current_balance).toBe("520.000");
    expect(qc.getQueryData<ListResponse<TransactionGroup>>(["transactions", "dashboard-pool"])?.data).toHaveLength(0);
    expect(qc.getQueryData<Resource<TransactionGroup>[]>(["transactions", "account", "1", "all"])).toHaveLength(0);

    handle.rollback();

    expect(qc.getQueryData<Resource<Account>[]>(["accounts", "all"])?.[0].attributes.current_balance).toBe("500.000");
    expect(qc.getQueryData<ListResponse<TransactionGroup>>(["transactions", "dashboard-pool"])?.data.map((g) => g.id)).toEqual([
      "tx-1",
    ]);
    expect(qc.getQueryData<Resource<TransactionGroup>[]>(["transactions", "account", "1", "all"])?.map((g) => g.id)).toEqual([
      "tx-1",
    ]);
  });
});

describe("tx-draft persistence", () => {
  const store = new Map<string, string>();
  const mockLocalStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };

  beforeEach(() => {
    store.clear();
    if (typeof window === "undefined") {
      vi.stubGlobal("window", { localStorage: mockLocalStorage });
    } else {
      Object.defineProperty(window, "localStorage", { value: mockLocalStorage, configurable: true });
    }
    clearAllNewTxDrafts();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("isolates drafts per transaction type and supports clearing", () => {
    const w = makeDraft({ type: "withdrawal", expr: "14.500", description: "Lunch" });
    const t = makeDraft({ type: "transfer", expr: "100.000", destId: "2", description: "Move" });
    saveNewTxDraft(w);
    saveNewTxDraft(t);

    expect(loadNewTxDraft("withdrawal")?.description).toBe("Lunch");
    expect(loadNewTxDraft("transfer")?.description).toBe("Move");
    expect(loadNewTxDraft("deposit")).toBeNull();

    clearNewTxDraft("withdrawal");
    expect(loadNewTxDraft("withdrawal")).toBeNull();
    expect(loadNewTxDraft("transfer")?.expr).toBe("100.000");
  });

  it("expires drafts older than 24 hours", () => {
    const now = Date.now();
    saveNewTxDraft(makeDraft({ updatedAt: now - NEW_TX_DRAFT_TTL_MS - 1_000 }));
    expect(loadNewTxDraft("withdrawal", now)).toBeNull();

    saveNewTxDraft(makeDraft({ updatedAt: now - 60_000 }));
    expect(loadNewTxDraft("withdrawal", now)?.expr).toBe("12.500");
  });

  it("detects meaningful drafts and explicit prefill URL params", () => {
    expect(
      hasMeaningfulDraft(
        makeDraft({ expr: "", description: "", counterparty: "", category: "", tags: "", notes: "" }),
      ),
    ).toBe(false);
    expect(hasMeaningfulDraft(makeDraft({ expr: "5" }))).toBe(true);

    expect(hasExplicitPrefillSearchParams(new URLSearchParams("type=withdrawal&sourceId=1"))).toBe(false);
    expect(hasExplicitPrefillSearchParams(new URLSearchParams("type=withdrawal&amount=10"))).toBe(true);
    expect(hasExplicitPrefillSearchParams(new URLSearchParams("template=abc"))).toBe(true);
  });
});

describe("background preservation & Android split-screen guards", () => {
  it("keeps AppShell mounted behind lock overlay after first unlock", () => {
    const src = readFileSync(path.join(ROOT, "src/components/auth-gate.tsx"), "utf8");
    expect(src).toContain("hasUnlockedOnce");
    expect(src).toContain("invisible pointer-events-none select-none");
  });

  it("uses 60s background relock grace and keeps HTTP connections pooled", () => {
    const javaSrc = readFileSync(
      path.join(ROOT, "android/app/src/main/java/com/alqubaiti/wallet/WalletNativePlugin.java"),
      "utf8",
    );
    expect(javaSrc).toContain("BACKGROUND_RELOCK_MS = 60000L");
    expect(javaSrc).toContain("conn = null;");
    expect(javaSrc).toContain("if (conn != null && hop == maxRedirects)");
    expect(javaSrc).not.toMatch(/finally\s*\{\s*if\s*\(conn\s*!=\s*null\)\s*\{?\s*conn\.disconnect\(\)/);
  });

  it("enables Android resizeableActivity and adjustResize", () => {
    const manifest = readFileSync(path.join(ROOT, "android/app/src/main/AndroidManifest.xml"), "utf8");
    expect(manifest).toContain('android:resizeableActivity="true"');
    expect(manifest).toContain('android:windowSoftInputMode="adjustResize"');
  });

  it("keeps SpeedDial scrollable in short split-screen panes", () => {
    const src = readFileSync(path.join(ROOT, "src/components/speed-dial-fab.tsx"), "utf8");
    expect(src).toContain("max-h-[calc(100dvh-9rem)]");
    expect(src).toContain("data-speed-dial-root");
  });
});
