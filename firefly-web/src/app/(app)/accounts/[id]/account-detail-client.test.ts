import React from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Account, Resource, TransactionGroup } from "@/lib/firefly/types";
import { resolveAccountPerspectiveSplitSummary } from "@/components/transaction-row";
import {
  computeAccount30dKpi,
  computeAccountRunningBalances,
  EditAccountModal,
  EMPTY_ACCOUNT_TX_FILTERS,
  filterAndSummarizeAccountTransactions,
  formatAccountRole,
} from "./account-detail-client";

describe("computeAccount30dKpi", () => {
  it("returns zero metrics when there are no transactions in the 30-day window", () => {
    const stats = computeAccount30dKpi([], "123");
    expect(stats.inflow.toString()).toBe("0");
    expect(stats.outflow.toString()).toBe("0");
    expect(stats.netChange.toString()).toBe("0");
    expect(stats.count).toBe(0);
  });

  it("accurately sums deposits as inflow and increments count", () => {
    const groups = [
      {
        attributes: {
          transactions: [
            { type: "deposit", amount: "100.50", destination_id: "123" },
            { type: "deposit", amount: "50.25", destination_id: "123" },
          ],
        },
      },
    ];
    const stats = computeAccount30dKpi(groups, "123");
    expect(stats.inflow.toString()).toBe("150.75");
    expect(stats.outflow.toString()).toBe("0");
    expect(stats.netChange.toString()).toBe("150.75");
    expect(stats.count).toBe(2);
  });

  it("accurately sums withdrawals as outflow and computes negative net change", () => {
    const groups = [
      {
        attributes: {
          transactions: [
            { type: "withdrawal", amount: "80.00", source_id: "123" },
            { type: "withdrawal", amount: "25.50", source_id: "123" },
          ],
        },
      },
    ];
    const stats = computeAccount30dKpi(groups, "123");
    expect(stats.inflow.toString()).toBe("0");
    expect(stats.outflow.toString()).toBe("105.5");
    expect(stats.netChange.toString()).toBe("-105.5");
    expect(stats.count).toBe(2);
  });

  it("accurately accounts for transfers where the account is destination (inflow) or source (outflow)", () => {
    const groups = [
      {
        attributes: {
          transactions: [
            // Outgoing transfer
            { type: "transfer", amount: "200.00", source_id: "123", destination_id: "456" },
            // Incoming transfer with foreign currency conversion
            {
              type: "transfer",
              amount: "150.00",
              foreign_amount: "175.50",
              source_id: "789",
              destination_id: "123",
            },
          ],
        },
      },
    ];
    const stats = computeAccount30dKpi(groups, "123");
    expect(stats.inflow.toString()).toBe("175.5");
    expect(stats.outflow.toString()).toBe("200");
    expect(stats.netChange.toString()).toBe("-24.5");
    expect(stats.count).toBe(2);
  });

  it("handles opening balance splits correctly for positive and negative values", () => {
    const groups = [
      {
        attributes: {
          transactions: [
            { type: "opening balance", amount: "500.00", destination_id: "123" },
            { type: "opening balance", amount: "-50.00", source_id: "123" },
          ],
        },
      },
    ];
    const stats = computeAccount30dKpi(groups, "123");
    expect(stats.inflow.toString()).toBe("500");
    expect(stats.outflow.toString()).toBe("50");
    expect(stats.netChange.toString()).toBe("450");
    expect(stats.count).toBe(2);
  });

  it("preserves exact decimal precision without floating point inaccuracies", () => {
    const groups = [
      {
        attributes: {
          transactions: [
            { type: "deposit", amount: "0.1", destination_id: "123" },
            { type: "deposit", amount: "0.2", destination_id: "123" },
          ],
        },
      },
    ];
    const stats = computeAccount30dKpi(groups, "123");
    expect(stats.inflow.toString()).toBe("0.3");
    expect(stats.netChange.toString()).toBe("0.3");
  });

  it("excludes splits belonging to other accounts in a multi-split journal", () => {
    const groups = [
      {
        attributes: {
          transactions: [
            // Outflow from target account 123
            { type: "withdrawal", amount: "100.00", source_id: "123", destination_id: "999" },
            // Outflow from another account 456 (should be ignored)
            { type: "withdrawal", amount: "50.00", source_id: "456", destination_id: "999" },
            // Inflow to target account 123
            { type: "deposit", amount: "250.00", source_id: "888", destination_id: "123" },
            // Inflow to another account 789 (should be ignored)
            { type: "deposit", amount: "75.00", source_id: "888", destination_id: "789" },
            // Transfer between other accounts (should be ignored)
            { type: "transfer", amount: "30.00", source_id: "456", destination_id: "789" },
            // Opening balance for another account (should be ignored)
            { type: "opening balance", amount: "1000.00", destination_id: "789" },
          ],
        },
      },
    ];

    const stats = computeAccount30dKpi(groups, "123");
    expect(stats.inflow.toString()).toBe("250");
    expect(stats.outflow.toString()).toBe("100");
    expect(stats.netChange.toString()).toBe("150");
    expect(stats.count).toBe(2);
  });
});

describe("formatAccountRole", () => {
  it("formats standard roles and liability types correctly", () => {
    expect(formatAccountRole("defaultAsset")).toBe("Default asset account");
    expect(formatAccountRole("loan")).toBe("Loan liability");
    expect(formatAccountRole("debt")).toBe("Debt liability");
    expect(formatAccountRole("mortgage")).toBe("Mortgage liability");
    expect(formatAccountRole("credit_card")).toBe("Credit card liability");
    expect(formatAccountRole("liability")).toBe("Liability account");
    expect(formatAccountRole("liabilities")).toBe("Liability account");
    expect(formatAccountRole(null)).toBe("—");
  });
});

describe("EditAccountModal liability rendering", () => {
  it("renders liability type and liability direction fields for liability accounts", () => {
    const mockLiabilityAccount: Account = {
      name: "Tesla Auto Loan",
      type: "liability",
      active: true,
      liability_type: "loan",
      liability_direction: "debit",
    };

    const html = renderToStaticMarkup(
      React.createElement(EditAccountModal, {
        open: true,
        account: mockLiabilityAccount,
        onClose: () => {},
        onSave: () => {},
        isSaving: false,
      }),
    );

    expect(html).toContain("Liability type");
    expect(html).toContain("Liability direction");
    expect(html).toContain("I owe this debt (debit)");
    expect(html).toContain("I am owed this debt (credit)");
    expect(html).not.toContain("Default asset account");
  });

  it("renders liability fields when account type is specifically loan, debt, or mortgage", () => {
    const mockMortgageAccount: Account = {
      name: "Home Mortgage 30Y",
      type: "mortgage",
      active: true,
      liability_direction: "debit",
    };

    const html = renderToStaticMarkup(
      React.createElement(EditAccountModal, {
        open: true,
        account: mockMortgageAccount,
        onClose: () => {},
        onSave: () => {},
        isSaving: false,
      }),
    );

    expect(html).toContain("Liability type");
    expect(html).toContain("Liability direction");
    expect(html).not.toContain("Default asset account");
  });

  it("renders asset account roles and omits liability direction for asset accounts", () => {
    const mockAssetAccount: Account = {
      name: "Main Checking",
      type: "asset",
      active: true,
      account_role: "defaultAsset",
    };

    const html = renderToStaticMarkup(
      React.createElement(EditAccountModal, {
        open: true,
        account: mockAssetAccount,
        onClose: () => {},
        onSave: () => {},
        isSaving: false,
      }),
    );

    expect(html).toContain("Account role");
    expect(html).toContain("Default asset account");
    expect(html).not.toContain("Liability direction");
  });

  it("renders debt liability account with credit direction correctly", () => {
    const mockDebtAccount: Account = {
      name: "Loan to Family",
      type: "debt",
      active: true,
      liability_direction: "credit",
    };

    const html = renderToStaticMarkup(
      React.createElement(EditAccountModal, {
        open: true,
        account: mockDebtAccount,
        onClose: () => {},
        onSave: () => {},
        isSaving: false,
      }),
    );

    expect(html).toContain("Liability type");
    expect(html).toContain("Liability direction");
    expect(html).toContain("I am owed this debt (credit)");
  });

  it("omits duplicate inline Back to accounts link and duplicate Last records link", () => {
    const detailSrc = readFileSync(path.resolve(__dirname, "account-detail-client.tsx"), "utf8");
    expect(detailSrc).not.toContain("Back to accounts");
    const txLinks = detailSrc.match(/href=\{`\/transactions\?accountId=\$\{id\}`\}/g) ?? [];
    expect(txLinks).toHaveLength(1);
    expect(detailSrc).toContain('buildContextualNewTxHref("transfer", id)');
    expect(detailSrc).toContain('buildContextualNewTxHref("withdrawal", id)');
  });
});

describe("buildContextualNewTxHref & extractCurrentRouteAccountId", () => {
  it("sets destId when clicking Transfer inside an account card so funds transfer TO that account", async () => {
    const { buildContextualNewTxHref, extractCurrentRouteAccountId } = await import("@/lib/recent-selections");
    expect(extractCurrentRouteAccountId("/accounts/61")).toBe("61");
    expect(extractCurrentRouteAccountId("/accounts/detail/", "?id=61")).toBe("61");
    expect(extractCurrentRouteAccountId("/accounts")).toBeNull();
    expect(extractCurrentRouteAccountId("/transactions")).toBeNull();

    expect(buildContextualNewTxHref("transfer", "61")).toBe("/new?type=transfer&destId=61");
    expect(buildContextualNewTxHref("withdrawal", "61")).toBe("/new?type=withdrawal&sourceId=61");
    expect(buildContextualNewTxHref("deposit", "61")).toBe("/new?type=deposit&sourceId=61");
    expect(buildContextualNewTxHref("transfer", null)).toBe("/new?type=transfer");
  });
});

function mockGroup(
  id: string,
  splits: TransactionGroup["transactions"],
  groupTitle?: string,
): Resource<TransactionGroup> {
  return {
    id,
    type: "transactions",
    attributes: {
      group_title: groupTitle ?? null,
      transactions: splits,
    },
  };
}

describe("computeAccountRunningBalances & filterAndSummarizeAccountTransactions", () => {
  const sampleLedger: Array<Resource<TransactionGroup>> = [
    // Newest: expense 224.096 BHD from account 25 (ila White)
    mockGroup("tx-3", [
      {
        type: "withdrawal",
        date: "2026-11-25T18:30:00+03:00",
        amount: "224.096",
        currency_code: "BHD",
        description: "Electronics store",
        source_id: "25",
        source_name: "ila White",
        destination_id: "901",
        destination_name: "Extra Stores",
        category_name: "Personal: Shopping",
        tags: ["electronics"],
      },
    ]),
    // Middle: incoming transfer +30.000 BHD into account 25
    mockGroup("tx-2", [
      {
        type: "transfer",
        date: "2026-11-15T10:00:00+03:00",
        amount: "30.000",
        currency_code: "BHD",
        description: "Card payment",
        source_id: "10",
        source_name: "Khaleeji Bank",
        destination_id: "25",
        destination_name: "ila White",
      },
    ]),
    // Oldest: expense 40.000 BHD from account 25
    mockGroup("tx-1", [
      {
        type: "withdrawal",
        date: "2026-11-10T12:15:00+03:00",
        amount: "40.000",
        currency_code: "BHD",
        description: "Groceries",
        source_id: "25",
        source_name: "ila White",
        destination_id: "902",
        destination_name: "Lulu Hypermarket",
        category_name: "Food: Groceries",
        budget_id: "5",
        budget_name: "Groceries",
      },
    ]),
  ];

  it("computes exact running balance after each transaction anchored at current_balance", () => {
    const balances = computeAccountRunningBalances({
      groups: sampleLedger,
      accountId: "25",
      currentBalance: "-234.096",
      currentBalanceDate: "2026-11-29",
      accountCurrencyCode: "BHD",
    });

    // Latest tx-3 ended at current_balance = -234.096
    expect(balances.get("tx-3")?.toFixed(3)).toBe("-234.096");
    // Before tx-3 (-224.096), balance after tx-2 was -234.096 - (-224.096) = -10.000
    expect(balances.get("tx-2")?.toFixed(3)).toBe("-10.000");
    // Before tx-2 (+30.000), balance after tx-1 was -10.000 - (+30.000) = -40.000
    expect(balances.get("tx-1")?.toFixed(3)).toBe("-40.000");
  });

  it("summarizes inflow, outflow, expenses, and net sum across all matching records and filters accurately", () => {
    const allSummary = filterAndSummarizeAccountTransactions({
      groups: sampleLedger,
      accountId: "25",
      accountCurrencyCode: "BHD",
      filters: EMPTY_ACCOUNT_TX_FILTERS,
      todayIso: "2026-11-29",
    });

    expect(allSummary.totalCount).toBe(3);
    expect(allSummary.inflowSum.toFixed(3)).toBe("30.000");
    expect(allSummary.outflowSum.toFixed(3)).toBe("264.096");
    expect(allSummary.expenseOnlySum.toFixed(3)).toBe("264.096");
    expect(allSummary.netSum.toFixed(3)).toBe("-234.096");
    expect(allSummary.topCategory?.name).toBe("Personal: Shopping");
    expect(allSummary.topPayee?.name).toBe("Extra Stores");

    // Parent category filter "Food" matches "Food: Groceries"
    const foodOnly = filterAndSummarizeAccountTransactions({
      groups: sampleLedger,
      accountId: "25",
      accountCurrencyCode: "BHD",
      filters: { ...EMPTY_ACCOUNT_TX_FILTERS, category: "Food" },
      todayIso: "2026-11-29",
    });
    expect(foodOnly.totalCount).toBe(1);
    expect(foodOnly.netSum.toFixed(3)).toBe("-40.000");

    // Unbudgeted withdrawals filter ("__none__") catches tx-3 (no budget) and excludes tx-1 (Groceries budget) and tx-2 (transfer)
    const unbudgeted = filterAndSummarizeAccountTransactions({
      groups: sampleLedger,
      accountId: "25",
      accountCurrencyCode: "BHD",
      filters: { ...EMPTY_ACCOUNT_TX_FILTERS, budget: "__none__" },
      todayIso: "2026-11-29",
    });
    expect(unbudgeted.totalCount).toBe(1);
    expect(unbudgeted.filteredGroups[0]?.id).toBe("tx-3");
    expect(unbudgeted.outflowSum.toFixed(3)).toBe("224.096");
  });

  it("extracts exact account split delta for multi-split journals in TransactionRow", () => {
    const multiSplit = mockGroup(
      "tx-multi",
      [
        {
          type: "withdrawal",
          date: "2026-11-28T09:00:00+03:00",
          amount: "35.000",
          currency_code: "BHD",
          description: "Other card share",
          source_id: "10",
          source_name: "Khaleeji Bank",
          destination_id: "902",
          destination_name: "Lulu Hypermarket",
        },
        {
          type: "withdrawal",
          date: "2026-11-28T09:00:00+03:00",
          amount: "15.000",
          currency_code: "BHD",
          description: "ila White share",
          source_id: "25",
          source_name: "ila White",
          destination_id: "902",
          destination_name: "Lulu Hypermarket",
        },
      ],
      "Split Supermarket Bill",
    );

    const summary = resolveAccountPerspectiveSplitSummary(multiSplit, "25", "BHD", 3);
    expect(summary).not.toBeNull();
    expect(summary!.sign).toBe(-1);
    expect(summary!.shownAmount).toBe(15);
    expect(summary!.groupTotal).toBe(50);
    expect(summary!.hasPartialSplitShare).toBe(true);
    expect(summary!.primarySplit.source_id).toBe("25");
  });
});

describe("Liability / expense / revenue account ledger perspective", () => {
  const dadGroups = [
    {
      id: "g-lend",
      type: "transactions",
      attributes: {
        transactions: [
          {
            type: "withdrawal",
            date: "2026-12-01T12:00:00+03:00",
            amount: "70.000",
            currency_code: "BHD",
            currency_decimal_places: 3,
            description: "Loan to Dad",
            source_id: "asset-bank",
            source_name: "ila White",
            destination_id: "liab-dad",
            destination_name: "Dad",
          },
        ],
      },
    },
    {
      id: "g-repay",
      type: "transactions",
      attributes: {
        transactions: [
          {
            type: "deposit",
            date: "2026-12-12T12:00:00+03:00",
            amount: "70.000",
            currency_code: "BHD",
            currency_decimal_places: 3,
            description: "Collect Loan - Dad",
            source_id: "liab-dad",
            source_name: "Dad",
            destination_id: "asset-bank",
            destination_name: "ila White",
          },
        ],
      },
    },
  ] as unknown as Resource<TransactionGroup>[];

  it("includes both lend (withdrawal to liability) and collect (deposit from liability) in 30d KPI and ledger", () => {
    const kpi = computeAccount30dKpi(dadGroups, "liab-dad");
    expect(kpi.inflow.toString()).toBe("70");
    expect(kpi.outflow.toString()).toBe("70");
    expect(kpi.netChange.toString()).toBe("0");
    expect(kpi.count).toBe(2);

    const summary = filterAndSummarizeAccountTransactions({
      groups: dadGroups,
      accountId: "liab-dad",
      accountCurrencyCode: "BHD",
      filters: EMPTY_ACCOUNT_TX_FILTERS,
      todayIso: "2026-12-14",
    });
    expect(summary.totalCount).toBe(2);
    expect(summary.inflowSum.toString()).toBe("70");
    expect(summary.outflowSum.toString()).toBe("70");
    expect(summary.netSum.toString()).toBe("0");

    const lendRow = resolveAccountPerspectiveSplitSummary(dadGroups[0], "liab-dad", "BHD", 3);
    const repayRow = resolveAccountPerspectiveSplitSummary(dadGroups[1], "liab-dad", "BHD", 3);
    expect(lendRow?.shownAmount).toBe(70);
    expect(lendRow?.sign).toBe(1);
    expect(repayRow?.shownAmount).toBe(70);
    expect(repayRow?.sign).toBe(-1);
  });
});
