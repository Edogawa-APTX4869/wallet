import { describe, expect, it } from "vitest";
import type { Budget, BudgetLimit, Resource, TransactionGroup } from "@/lib/firefly/types";
import { _setNativeWalletForTests, budgetHref } from "@/lib/native-wallet";
import {
  analyzeAndFilterBudgetTransactions,
  buildMonthlyBudgetHistory,
  EMPTY_BUDGET_TX_FILTERS,
} from "./budget-detail-client";

function mockTx(
  id: string,
  splits: TransactionGroup["transactions"],
): Resource<TransactionGroup> {
  return {
    id,
    type: "transactions",
    attributes: { group_title: null, transactions: splits },
  };
}

describe("budgetHref dual-mode Web & Capacitor routing", () => {
  it("builds dynamic route on Web and /budgets/detail/?id=... on standalone Android APK", () => {
    _setNativeWalletForTests({ standalone: false });
    expect(budgetHref("7")).toBe("/budgets/7");
    expect(budgetHref("7", { start: "2026-10-01", end: "2026-10-31" })).toBe(
      "/budgets/7?start=2026-10-01&end=2026-10-31",
    );

    _setNativeWalletForTests({ standalone: true });
    expect(budgetHref("7")).toBe("/budgets/detail/?id=7");
    expect(budgetHref("7", { start: "2026-10-01", end: "2026-10-31" })).toBe(
      "/budgets/detail/?id=7&start=2026-10-01&end=2026-10-31",
    );
    _setNativeWalletForTests({ standalone: null });
  });
});

describe("buildMonthlyBudgetHistory & analyzeAndFilterBudgetTransactions", () => {
  const budget: Resource<Budget> = {
    id: "5",
    type: "budgets",
    attributes: {
      name: "Travelling",
      active: true,
      auto_budget_type: "adjusted",
      auto_budget_amount: "100.000",
      auto_budget_period: "monthly",
      auto_budget_currency_code: "BHD",
    },
  };

  const limits: Array<Resource<BudgetLimit>> = [
    {
      id: "101",
      type: "budget_limits",
      attributes: {
        budget_id: "5",
        start: "2026-10-01",
        end: "2026-10-31",
        amount: "150.000",
        currency_code: "BHD",
        currency_decimal_places: 3,
      },
    },
    {
      id: "102",
      type: "budget_limits",
      attributes: {
        budget_id: "5",
        start: "2026-11-01",
        end: "2026-11-30",
        amount: "925.000",
        currency_code: "BHD",
        currency_decimal_places: 3,
      },
    },
  ];

  const txs: Array<Resource<TransactionGroup>> = [
    mockTx("t1", [
      {
        type: "withdrawal",
        date: "2026-10-14T10:00:00+03:00",
        amount: "180.000",
        currency_code: "BHD",
        description: "Visa Fee",
        source_id: "10",
        source_name: "Khaleeji Bank",
        destination_name: "Embassy",
        category_name: "Goverment: Passport & Visa",
        budget_id: "5",
        budget_name: "Travelling",
        tags: ["Kuwait"],
      },
    ]),
    mockTx("t2", [
      {
        type: "withdrawal",
        date: "2026-11-25T09:00:00+03:00",
        amount: "117.860",
        currency_code: "BHD",
        description: "Air Arabia",
        source_id: "25",
        source_name: "ila White",
        destination_name: "Air Arabia",
        category_name: "Entertainment: Travel & Vacation",
        budget_id: "5",
        budget_name: "Travelling",
        tags: ["Winter2026"],
      },
    ]),
    mockTx("t3", [
      {
        type: "withdrawal",
        date: "2026-11-28T14:00:00+03:00",
        amount: "64.851",
        currency_code: "BHD",
        description: "Pegasus",
        source_id: "25",
        source_name: "ila White",
        destination_name: "Pegasus",
        category_name: "Entertainment: Travel & Vacation",
        budget_id: "5",
        budget_name: "Travelling",
        tags: ["Winter2026"],
      },
    ]),
    mockTx("t4", [
      {
        type: "withdrawal",
        date: "2026-11-28T18:00:00+03:00",
        amount: "46.645",
        currency_code: "BHD",
        description: "Hotel Booking",
        source_id: "12",
        source_name: "Salary Account",
        destination_name: "ibis Hotels",
        category_name: "Travel: Hotels",
        budget_id: "5",
        budget_name: "Travelling",
      },
    ]),
  ];

  it("computes month-by-month limits, spend, remaining, and over-budget status across 12 months", () => {
    const history = buildMonthlyBudgetHistory({
      budget,
      limits,
      transactions: txs,
      anchorDateIso: "2026-11-29",
      monthCount: 12,
      defaultCode: "BHD",
      defaultDecimals: 3,
    });

    expect(history).toHaveLength(12);
    const oct = history.find((m) => m.monthKey === "2026-10")!;
    const nov = history.find((m) => m.monthKey === "2026-11")!;

    expect(oct.limit.toFixed(3)).toBe("150.000");
    expect(oct.spent.toFixed(3)).toBe("180.000");
    expect(oct.remaining.toFixed(3)).toBe("-30.000");
    expect(oct.isOverBudget).toBe(true);
    expect(oct.txCount).toBe(1);

    expect(nov.limit.toFixed(3)).toBe("925.000");
    expect(nov.spent.toFixed(3)).toBe("229.356");
    expect(nov.remaining.toFixed(3)).toBe("695.644");
    expect(nov.isOverBudget).toBe(false);
    expect(nov.txCount).toBe(3);
  });

  it("computes category, account, and payee breakdowns and filters transactions accurately", () => {
    const novAll = analyzeAndFilterBudgetTransactions({
      groups: txs,
      budgetId: "5",
      budgetName: "Travelling",
      budgetCurrencyCode: "BHD",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      filters: EMPTY_BUDGET_TX_FILTERS,
      todayIso: "2026-11-29",
    });

    expect(novAll.txCount).toBe(3);
    expect(novAll.totalSpent.toFixed(3)).toBe("229.356");
    expect(novAll.maxExpense?.description).toBe("Air Arabia");
    expect(novAll.byAccount[0]?.label).toBe("ila White");
    expect(novAll.byAccount[0]?.amount.toFixed(3)).toBe("182.711");
    expect(novAll.byCategory[0]?.label).toBe("Entertainment: Travel & Vacation");

    // Filter by account 12 (Salary Account) + parent category "Travel"
    const filtered = analyzeAndFilterBudgetTransactions({
      groups: txs,
      budgetId: "5",
      budgetName: "Travelling",
      budgetCurrencyCode: "BHD",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      filters: {
        ...EMPTY_BUDGET_TX_FILTERS,
        accountId: "12",
        category: "Travel",
      },
      todayIso: "2026-11-29",
    });
    expect(filtered.txCount).toBe(1);
    expect(filtered.totalSpent.toFixed(3)).toBe("46.645");
  });
});
