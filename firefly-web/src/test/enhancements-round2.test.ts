import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";
import Decimal from "decimal.js";
import { describe, expect, it, vi } from "vitest";
import { Card } from "@/components/ui";
import {
  extractRecentPayeeChips,
  findPotentialDuplicateTransaction,
} from "@/lib/quick-entry";
import {
  loadSavedSplitPresets,
  removeSplitPreset,
  saveSavedSplitPresets,
  upsertSplitPreset,
  type SavedSplitPreset,
} from "@/lib/split-builder";
import { applyAccountDisplayOptions } from "@/lib/liability-actions";
import {
  buildAccountsReportCsv,
  buildBudgetsReportCsv,
  buildOutlookBillsReportCsv,
  buildSpendingReportCsv,
} from "@/app/(app)/reports/components/reports-math";
import { computeDueSoonBills } from "@/lib/insights";
import type { Account, Bill, Resource, TransactionGroup } from "@/lib/firefly/types";

function makeTxGroup(
  id: string,
  overrides: Partial<TransactionGroup["transactions"][number]>,
): Resource<TransactionGroup> {
  return {
    type: "transactions",
    id,
    attributes: {
      group_title: null,
      transactions: [
        {
          transaction_journal_id: id,
          type: "withdrawal",
          date: "2026-12-05T10:00:00Z",
          currency_id: "1",
          currency_code: "USD",
          currency_symbol: "$",
          currency_decimal_places: 2,
          amount: "24.50",
          description: "Coffee Beans",
          source_id: "acc-1",
          source_name: "Checking",
          source_type: "Asset account",
          destination_id: "exp-1",
          destination_name: "Roastery",
          destination_type: "Expense account",
          category_name: "Food : Coffee",
          budget_id: "bud-1",
          tags: [],
          ...overrides,
        },
      ],
    },
  };
}

function makeAccount(
  id: string,
  name: string,
  balance: string,
  currencyCode = "USD",
): Resource<Account> {
  return {
    id,
    type: "accounts",
    attributes: {
      name,
      type: "asset",
      active: true,
      current_balance: balance,
      currency_code: currencyCode,
      currency_decimal_places: 2,
    },
  };
}

function makeBill(id: string, overrides: Partial<Bill>): Resource<Bill> {
  return {
    id,
    type: "bills",
    attributes: {
      name: "Internet",
      amount_min: "30.00",
      amount_max: "40.00",
      currency_code: "USD",
      currency_symbol: "$",
      currency_decimal_places: 2,
      date: "2026-01-01",
      repeat_freq: "monthly",
      active: true,
      next_expected_match: "2026-12-10",
      paid_dates: [],
      ...overrides,
    },
  };
}

describe("Card compact density wiring", () => {
  it("attaches density-card by default and omits it on p-0 flush cards", () => {
    const defaultHtml = renderToStaticMarkup(createElement(Card, null, "Hello"));
    expect(defaultHtml).toContain("density-card");

    const flushHtml = renderToStaticMarkup(
      createElement(Card, { className: "p-0 overflow-hidden" }, "Flush"),
    );
    expect(flushHtml).not.toContain("density-card");
  });
});

describe("quick-entry transfer chips & duplicate detection", () => {
  it("extracts and ranks frequent transfer pair chips when transfer splits exist", () => {
    const groups = [
      makeTxGroup("t1", {
        type: "transfer",
        source_id: "acc-1",
        source_name: "Checking",
        destination_id: "acc-2",
        destination_name: "Savings",
        amount: "100",
        description: "Monthly save",
        date: "2026-12-01",
      }),
      makeTxGroup("t2", {
        type: "transfer",
        source_id: "acc-1",
        source_name: "Checking",
        destination_id: "acc-2",
        destination_name: "Savings",
        amount: "150",
        description: "Top up",
        date: "2026-12-05",
      }),
      makeTxGroup("t3", {
        type: "transfer",
        source_id: "acc-2",
        source_name: "Savings",
        destination_id: "acc-3",
        destination_name: "Brokerage",
        amount: "500",
        description: "Invest",
        date: "2026-12-04",
      }),
    ];

    const chips = extractRecentPayeeChips(groups, "transfer", 5);
    expect(chips).toHaveLength(2);
    expect(chips[0]).toMatchObject({
      label: "Checking → Savings",
      accountId: "acc-1",
      destinationAccountId: "acc-2",
      amount: "150",
      description: "Top up",
      count: 2,
    });
    expect(chips[1].label).toBe("Savings → Brokerage");
    expect(extractRecentPayeeChips([makeTxGroup("w1", {})], "transfer", 5)).toEqual([]);
  });

  it("detects matching withdrawal, deposit, and transfer duplicates within windowDays", () => {
    const groups = [
      makeTxGroup("w1", {
        type: "withdrawal",
        amount: "24.50",
        source_id: "acc-1",
        destination_name: "Roastery",
        description: "Coffee Beans",
        date: "2026-12-06T09:00:00Z",
      }),
      makeTxGroup("d1", {
        type: "deposit",
        amount: "3200",
        source_id: "rev-1",
        source_name: "Acme Payroll",
        destination_id: "acc-1",
        destination_name: "Checking",
        description: "Salary",
        date: "2026-12-05",
      }),
      makeTxGroup("tr1", {
        type: "transfer",
        amount: "500",
        source_id: "acc-1",
        destination_id: "acc-2",
        description: "Vault move",
        date: "2026-12-06",
      }),
    ];

    expect(
      findPotentialDuplicateTransaction(groups, {
        type: "withdrawal",
        amount: "24.5",
        accountId: "acc-1",
        counterparty: "Roastery",
        description: "",
        date: "2026-12-07",
      })?.groupId,
    ).toBe("w1");

    // Empty payee + description must not trigger false positives while typing just numbers
    expect(
      findPotentialDuplicateTransaction(groups, {
        type: "withdrawal",
        amount: "24.50",
        accountId: "acc-1",
        counterparty: "",
        description: "",
        date: "2026-12-07",
      }),
    ).toBeNull();

    // Deposit duplicate match
    expect(
      findPotentialDuplicateTransaction(groups, {
        type: "deposit",
        amount: "3200",
        accountId: "acc-1",
        counterparty: "Acme Payroll",
        date: "2026-12-06",
      })?.groupId,
    ).toBe("d1");

    // Transfer duplicate match + account mismatch
    expect(
      findPotentialDuplicateTransaction(groups, {
        type: "transfer",
        amount: "500",
        accountId: "acc-1",
        destAccountId: "acc-2",
        description: "Vault move",
        date: "2026-12-07",
      })?.groupId,
    ).toBe("tr1");

    expect(
      findPotentialDuplicateTransaction(groups, {
        type: "transfer",
        amount: "500",
        accountId: "acc-1",
        destAccountId: "acc-99",
        description: "Vault move",
        date: "2026-12-07",
      }),
    ).toBeNull();

    // Outside 2-day window
    expect(
      findPotentialDuplicateTransaction(groups, {
        type: "withdrawal",
        amount: "24.50",
        accountId: "acc-1",
        counterparty: "Roastery",
        date: "2026-12-12",
      }),
    ).toBeNull();
  });
});

describe("saved split presets", () => {
  it("upserts, deduplicates case-insensitively per type, removes, and round-trips via localStorage", () => {
    const baseInput = {
      name: "Costco Split",
      type: "withdrawal" as const,
      primaryDescription: "Groceries",
      primaryAmount: "80",
      primaryCategory: "Food",
      primaryBudgetId: "bud-1",
      extraSplits: [
        { description: "Household", amount: "45", category: "Home", budgetId: "bud-2" },
      ],
    };

    const first = upsertSplitPreset([], baseInput);
    expect(first).toHaveLength(1);

    const updated = upsertSplitPreset(first, {
      ...baseInput,
      name: "costco split",
      primaryAmount: "95",
    });
    expect(updated).toHaveLength(1);
    expect(updated[0].primaryAmount).toBe("95");

    const withDeposit = upsertSplitPreset(updated, {
      ...baseInput,
      name: "Costco Split",
      type: "deposit",
    });
    expect(withDeposit).toHaveLength(2);

    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    });
    try {
      saveSavedSplitPresets(withDeposit);
      const loaded: SavedSplitPreset[] = loadSavedSplitPresets();
      expect(loaded).toHaveLength(2);
      const afterRemove = removeSplitPreset(loaded, withDeposit[0].id);
      expect(afterRemove).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("account sorting and hide zero-balance filtering", () => {
  it("filters near-zero balances and sorts across all display modes", () => {
    const accounts = [
      makeAccount("1", "Checking", "500.00", "USD"),
      makeAccount("2", "Empty Vault", "0.00", "USD"),
      makeAccount("3", "Euro Savings", "400.00", "EUR"),
      makeAccount("4", "Dust Wallet", "-0.000001", "USD"),
    ];

    const nonZero = applyAccountDisplayOptions(accounts, { hideZeroBalance: true });
    expect(nonZero.map((a) => a.id)).toEqual(["1", "3"]);

    const byName = applyAccountDisplayOptions(nonZero, { sortBy: "name-asc" });
    expect(byName.map((a) => a.attributes.name)).toEqual(["Checking", "Euro Savings"]);

    // Convert EUR at 1.5x USD so Euro Savings (600) outranks Checking (500)
    const toPrimaryBalance = (acc: Resource<Account>) =>
      new Decimal(acc.attributes.current_balance ?? 0).mul(
        acc.attributes.currency_code === "EUR" ? 1.5 : 1,
      );

    const highLow = applyAccountDisplayOptions(nonZero, {
      sortBy: "balance-desc",
      toPrimaryBalance,
    });
    expect(highLow.map((a) => a.id)).toEqual(["3", "1"]);

    const lowHigh = applyAccountDisplayOptions(nonZero, {
      sortBy: "balance-asc",
      toPrimaryBalance,
    });
    expect(lowHigh.map((a) => a.id)).toEqual(["1", "3"]);
  });
});

describe("report CSV export builders", () => {
  it("builds valid RFC-4180 escaped CSV across all report tables", () => {
    const accCsv = buildAccountsReportCsv([
      {
        name: 'Primary, "Main"',
        type: "checking",
        currency: "USD",
        balance: "100.00",
        balancePrimary: "100.00",
        primaryCurrency: "USD",
      },
    ]);
    expect(accCsv).toContain("Account,Type,Currency,Native Balance,Primary Balance,Primary Currency");
    expect(accCsv).toContain('"Primary, ""Main""",checking,USD,100.00,100.00,USD');

    const spendCsv = buildSpendingReportCsv(
      [{ name: "Dining", amount: new Decimal(120.5), percentage: 42.3 }],
      "BHD",
      3,
    );
    expect(spendCsv).toBe("Category,Currency,Amount,Share %\nDining,BHD,120.500,42.3");

    const budCsv = buildBudgetsReportCsv([
      {
        name: "Groceries",
        limit: "200.00",
        spent: "150.00",
        remaining: "50.00",
        pctUsed: "75.0",
        currency: "USD",
      },
    ]);
    expect(budCsv).toContain("Groceries,USD,200.00,150.00,50.00,75.0");

    const outCsv = buildOutlookBillsReportCsv([
      {
        name: "Fiber",
        frequency: "monthly",
        nextDue: "2026-12-10",
        expectedAmount: "35.00",
        currency: "USD",
        status: "Unpaid",
      },
    ]);
    expect(outCsv).toContain("Fiber,monthly,2026-12-10,USD,35.00,Unpaid");
  });
});

describe("dashboard due-soon bills insights", () => {
  it("selects overdue and due-within-7d unpaid active bills sorted earliest first", () => {
    const bills = [
      makeBill("b-soon", { name: "Water", next_expected_match: "2026-12-11" }),
      makeBill("b-overdue", { name: "Rent", next_expected_match: "2026-12-05" }),
      makeBill("b-paid", {
        name: "Phone",
        next_expected_match: "2026-12-08",
        paid_dates: [{ date: "2026-12-06" }],
      }),
      makeBill("b-far", { name: "Annual", next_expected_match: "2026-12-25" }),
      makeBill("b-inactive", { name: "Old", active: false, next_expected_match: "2026-12-08" }),
    ];

    const due = computeDueSoonBills(bills, "2026-12-07", 7, "acc-1");
    expect(due.map((b) => b.id)).toEqual(["b-overdue", "b-soon"]);
    expect(due[0].daysUntilDue).toBe(-2);
    expect(due[0].payHref).toContain("/new?");
    expect(due[0].payHref).toContain("billId=b-overdue");
    expect(due[0].payHref).toContain("sourceId=acc-1");
  });
});

describe("round-2 enhancements wiring & CI resilience", () => {
  const root = path.resolve(process.cwd(), "src");

  it("wires useUndoableDeleteTransaction across Transactions, Account Detail, Budget Detail, and Tags", () => {
    for (const rel of [
      "app/(app)/transactions/transactions-client.tsx",
      "app/(app)/accounts/[id]/account-detail-client.tsx",
      "app/(app)/budgets/[id]/budget-detail-client.tsx",
      "app/(app)/tags/tags-client.tsx",
    ]) {
      const src = fs.readFileSync(path.join(root, rel), "utf8");
      expect(src).toContain("useUndoableDeleteTransaction");
      expect(src).toMatch(/onDelete=\{.*scheduleDelete.*\}/);
    }
  });

  it("guards rule deletion with ConfirmSheet, upgrades CommandPalette, and hardens Android CI retries", () => {
    const rulesSrc = fs.readFileSync(path.join(root, "app/(app)/rules/rules-client.tsx"), "utf8");
    expect(rulesSrc).toContain("pendingDeleteRule");
    expect(rulesSrc).toContain("Delete rule?");

    const paletteSrc = fs.readFileSync(path.join(root, "components/command-palette.tsx"), "utf8");
    expect(paletteSrc).toContain("palette-budgets");
    expect(paletteSrc).toContain("palette-bills");
    expect(paletteSrc).toContain("scrollIntoView");

    const shellSrc = fs.readFileSync(path.join(root, "components/app-shell.tsx"), "utf8");
    expect(shellSrc).toContain("toggle-density");

    const gradleProps = fs.readFileSync(
      path.resolve(process.cwd(), "android/gradle.properties"),
      "utf8",
    );
    expect(gradleProps).toContain("org.gradle.internal.http.retry.max.attempts");

    const workflow = fs.readFileSync(
      path.resolve(process.cwd(), "../.github/workflows/android-apk.yml"),
      "utf8",
    );
    expect(workflow).toContain("attempt in 1 2 3");
    expect(workflow).toContain("./gradlew assembleRelease --no-daemon");
  });
});
