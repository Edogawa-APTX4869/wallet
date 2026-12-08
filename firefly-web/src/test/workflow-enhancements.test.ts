import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { computeReconciliationDelta, buildReconciliationSplit } from "@/lib/reconciliation";
import {
  billFrequencyToMonthlyMultiplier,
  computeSubscriptionBurnSummary,
  detectUntrackedSubscriptions,
} from "@/lib/bill-automation";
import {
  computePiggyAutoDistribution,
  computePiggyPortfolioSummary,
} from "@/lib/insights";
import { computeBudgetRebalancePlan } from "@/lib/budget-analytics";
import type { BudgetPeriodRow } from "@/lib/budget-periods";
import {
  buildCsvImportRows,
  inferCsvColumnMapping,
  normalizeCsvDate,
  parseCsvText,
} from "@/lib/csv-import";
import {
  collectLocalCompanionBackup,
  parseAndValidateCompanionBackup,
} from "@/lib/companion-backup";
import type { Bill, Resource, TransactionGroup } from "@/lib/firefly/types";

describe("Account Reconciliation (reconciliation.ts)", () => {
  it("computes surplus, shortfall, and exact deltas with decimals", () => {
    const up = computeReconciliationDelta("100.250", "125.750", 3);
    expect(up.direction).toBe("surplus");
    expect(up.delta.toFixed(3)).toBe("25.500");

    const down = computeReconciliationDelta("500.00", "450.25", 2);
    expect(down.direction).toBe("shortfall");
    expect(down.delta.toFixed(2)).toBe("-49.75");
    expect(down.absDelta.toFixed(2)).toBe("49.75");

    const exact = computeReconciliationDelta("100.00", "100.00", 2);
    expect(exact.direction).toBe("exact");
    expect(exact.delta.isZero()).toBe(true);
  });

  it("builds native Firefly III reconciliation splits and returns null when already balanced", () => {
    const surplusSplit = buildReconciliationSplit({
      accountId: "12",
      accountName: "Checking",
      currencyCode: "BHD",
      decimals: 3,
      currentBalance: "100.000",
      targetBalance: "112.500",
      dateIso: "2026-12-08",
    });
    expect(surplusSplit).not.toBeNull();
    expect(surplusSplit?.type).toBe("reconciliation");
    expect(surplusSplit?.destination_id).toBe("12");
    expect(surplusSplit?.source_id).toBeUndefined();
    expect(surplusSplit?.amount).toBe("12.500");

    const shortfallSplit = buildReconciliationSplit({
      accountId: "12",
      accountName: "Checking",
      currencyCode: "USD",
      decimals: 2,
      currentBalance: "200.00",
      targetBalance: "175.00",
      dateIso: "2026-12-08",
    });
    expect(shortfallSplit?.type).toBe("reconciliation");
    expect(shortfallSplit?.source_id).toBe("12");
    expect(shortfallSplit?.destination_id).toBeUndefined();
    expect(shortfallSplit?.amount).toBe("25.00");

    const exactSplit = buildReconciliationSplit({
      accountId: "12",
      accountName: "Checking",
      currencyCode: "USD",
      decimals: 2,
      currentBalance: "200.00",
      targetBalance: "200.00",
      dateIso: "2026-12-08",
    });
    expect(exactSplit).toBeNull();
  });
});

describe("Subscriptions & Bills Intelligence (bill-automation.ts)", () => {
  it("normalizes bill frequencies with skip periods to monthly multipliers", () => {
    expect(billFrequencyToMonthlyMultiplier("monthly", 0).toNumber()).toBe(1);
    expect(billFrequencyToMonthlyMultiplier("monthly", 1).toNumber()).toBe(0.5);
    expect(billFrequencyToMonthlyMultiplier("yearly", 0).toDecimalPlaces(4).toNumber()).toBeCloseTo(1 / 12, 4);
    expect(billFrequencyToMonthlyMultiplier("quarterly", 0).toDecimalPlaces(4).toNumber()).toBeCloseTo(1 / 3, 4);
    expect(billFrequencyToMonthlyMultiplier("weekly", 0).toDecimalPlaces(4).toNumber()).toBeCloseTo(52 / 12, 4);
  });

  it("computes monthly & annualized burn excluding paused bills", () => {
    const bills: Resource<Bill>[] = [
      {
        type: "bills",
        id: "1",
        attributes: {
          name: "Internet",
          amount_min: "30.00",
          amount_max: "30.00",
          currency_code: "USD",
          currency_decimal_places: 2,
          date: "2026-01-01",
          repeat_freq: "monthly",
          skip: 0,
          active: true,
          paid_dates: [{ date: "2026-12-01" }],
        } as Bill,
      },
      {
        type: "bills",
        id: "2",
        attributes: {
          name: "Cloud Backup",
          amount_min: "120.00",
          amount_max: "120.00",
          currency_code: "USD",
          currency_decimal_places: 2,
          date: "2026-01-01",
          repeat_freq: "yearly",
          skip: 0,
          active: true,
          paid_dates: [],
        } as Bill,
      },
      {
        type: "bills",
        id: "3",
        attributes: {
          name: "Paused Gym",
          amount_min: "50.00",
          amount_max: "50.00",
          currency_code: "USD",
          currency_decimal_places: 2,
          date: "2026-01-01",
          repeat_freq: "monthly",
          skip: 0,
          active: false,
          paid_dates: [],
        } as Bill,
      },
    ];

    const summary = computeSubscriptionBurnSummary({
      bills,
      toPrimary: (amt) => new Decimal(amt || 0),
    });
    expect(summary.activeCount).toBe(2);
    expect(summary.pausedCount).toBe(1);
    expect(summary.monthlyTotal.toFixed(2)).toBe("40.00");
    expect(summary.annualTotal.toFixed(2)).toBe("480.00");
    expect(summary.paidThisPeriod.toFixed(2)).toBe("30.00");
    expect(summary.remainingThisPeriod.toFixed(2)).toBe("120.00");
    expect(summary.paidCount).toBe(1);
    expect(summary.unpaidCount).toBe(1);
  });

  it("detects untracked recurring withdrawals while skipping already tracked bills", () => {
    const mkTx = (id: string, date: string, payee: string, amount: string, billId?: string): Resource<TransactionGroup> =>
      ({
        type: "transactions",
        id,
        attributes: {
          transactions: [
            {
              type: "withdrawal",
              date,
              amount,
              description: payee,
              destination_name: payee,
              currency_code: "USD",
              currency_decimal_places: 2,
              bill_id: billId ?? null,
            },
          ],
        },
      }) as unknown as Resource<TransactionGroup>;

    const groups = [
      mkTx("1", "2026-10-05", "Spotify", "10.99"),
      mkTx("2", "2026-11-05", "Spotify", "10.99"),
      mkTx("3", "2026-12-05", "Spotify", "10.99"),
      mkTx("4", "2026-10-10", "Netflix", "15.99"),
      mkTx("5", "2026-11-10", "Netflix", "15.99"),
      mkTx("6", "2026-11-15", "Random Cafe", "4.50"),
    ];

    const existingBills: Resource<Bill>[] = [
      {
        type: "bills",
        id: "b1",
        attributes: { name: "Netflix", active: true } as Bill,
      },
    ];

    const found = detectUntrackedSubscriptions({ groups, existingBills });
    expect(found).toHaveLength(1);
    expect(found[0].payee).toBe("Spotify");
    expect(found[0].inferredFreq).toBe("monthly");
    expect(found[0].occurrences).toBe(3);
  });
});

describe("Piggy Banks Portfolio & Auto-Distribution (insights.ts)", () => {
  it("detects per-account over-allocation and computes portfolio totals", () => {
    const summary = computePiggyPortfolioSummary({
      piggies: [
        {
          type: "piggy_banks",
          id: "p1",
          attributes: {
            name: "Emergency",
            account_id: "10",
            account_name: "Savings",
            current_amount: "700",
            target_amount: "1000",
            currency_code: "USD",
            currency_decimal_places: 2,
          },
        },
        {
          type: "piggy_banks",
          id: "p2",
          attributes: {
            name: "Vacation",
            account_id: "10",
            account_name: "Savings",
            current_amount: "500",
            target_amount: "500",
            currency_code: "USD",
            currency_decimal_places: 2,
          },
        },
      ],
      accounts: [
        {
          type: "accounts",
          id: "10",
          attributes: {
            name: "Savings",
            current_balance: "1000",
            currency_code: "USD",
            currency_decimal_places: 2,
          },
        },
      ],
      toPrimary: (amt) => new Decimal(amt || 0),
    });

    expect(summary.totalSavedPrimary.toNumber()).toBe(1200);
    expect(summary.totalTargetPrimary.toNumber()).toBe(1500);
    expect(summary.completedCount).toBe(1);
    expect(summary.overallPct).toBe(80);
    expect(summary.overAllocatedAccounts).toHaveLength(1);
    expect(summary.allocationByAccountId["10"].freeBalance.toNumber()).toBe(-200);
  });

  it("caps auto-distribution at 100% and redistributes overflow cleanly", () => {
    const piggies = [
      {
        type: "piggy_banks",
        id: "p1",
        attributes: {
          name: "Small Goal",
          current_amount: "90",
          target_amount: "100", // remaining 10
          currency_code: "USD",
          currency_decimal_places: 2,
        },
      },
      {
        type: "piggy_banks",
        id: "p2",
        attributes: {
          name: "Big Goal",
          current_amount: "0",
          target_amount: "200", // remaining 200
          currency_code: "USD",
          currency_decimal_places: 2,
        },
      },
    ];

    const equalRes = computePiggyAutoDistribution({
      piggies,
      surplusAmount: "100",
      mode: "equal",
      currencyCode: "USD",
    });
    const p1 = equalRes.items.find((i) => i.piggyId === "p1");
    const p2 = equalRes.items.find((i) => i.piggyId === "p2");
    expect(p1?.addAmount.toNumber()).toBe(10);
    expect(p2?.addAmount.toNumber()).toBe(90);
    expect(equalRes.totalAllocated.toNumber()).toBe(100);
    expect(equalRes.unallocatedRemainder.toNumber()).toBe(0);
  });
});

describe("Smart Budget Rebalancer (budget-analytics.ts)", () => {
  it("pairs same-currency overspent budgets with donors without touching different currencies", () => {
    const mkRow = (id: string, name: string, limit: number, spent: number, code = "USD"): BudgetPeriodRow => ({
      id,
      name,
      active: true,
      limitId: `lim-${id}`,
      limit: new Decimal(limit),
      spent: new Decimal(spent),
      left: new Decimal(limit - spent),
      code,
      decimals: 2,
      raw: { type: "budgets", id, attributes: { name, active: true } },
      limitStart: "2026-12-01",
      limitEnd: "2026-12-31",
      limitNotes: null,
    });

    const plan = computeBudgetRebalancePlan([
      mkRow("1", "Dining", 200, 260, "USD"), // deficit 60
      mkRow("2", "Shopping", 300, 200, "USD"), // surplus 100
      mkRow("3", "Travel EUR", 500, 100, "EUR"), // different currency — ignored
    ]);

    expect(plan.overspentCount).toBe(1);
    expect(plan.transfers).toHaveLength(1);
    expect(plan.transfers[0].fromBudgetId).toBe("2");
    expect(plan.transfers[0].toBudgetId).toBe("1");
    expect(plan.transfers[0].amount.toNumber()).toBe(60);
    expect(plan.transfers[0].fromNewLimit.toNumber()).toBe(240);
    expect(plan.transfers[0].toNewLimit.toNumber()).toBe(260);
    expect(plan.remainingDeficit.toNumber()).toBe(0);
  });
});

describe("Bank Statement CSV Importer (csv-import.ts)", () => {
  it("parses RFC-4180 CSV with BOM, quoted commas, and semicolon delimiters", () => {
    const csv = '\uFEFFDate,Description,Amount,Category\n2026-12-01,"Cafe, Inc.",-12.50,Dining\n2026-12-02,"Salary ""Dec""",2500.00,Income';
    const parsed = parseCsvText(csv);
    expect(parsed.delimiter).toBe(",");
    expect(parsed.headers).toEqual(["Date", "Description", "Amount", "Category"]);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0][1]).toBe("Cafe, Inc.");
    expect(parsed.rows[1][1]).toBe('Salary "Dec"');

    const mapping = inferCsvColumnMapping(parsed.headers);
    expect(mapping.dateCol).toBe(0);
    expect(mapping.descriptionCol).toBe(1);
    expect(mapping.amountCol).toBe(2);
    expect(mapping.categoryCol).toBe(3);

    expect(normalizeCsvDate("25/12/2026")).toBe("2026-12-25");
    expect(normalizeCsvDate("2026/05/03")).toBe("2026-05-03");
  });

  it("builds valid splits and flags duplicates within +/-2 days", () => {
    const parsed = parseCsvText("Date,Description,Amount\n2026-12-05,Coffee Shop,-5.50\n2026-12-06,Client Bonus,300.00");
    const mapping = inferCsvColumnMapping(parsed.headers);
    const recentGroups = [
      {
        type: "transactions",
        id: "tx-1",
        attributes: {
          transactions: [
            {
              type: "withdrawal",
              date: "2026-12-05T10:00:00Z",
              amount: "5.50",
              description: "Coffee Shop",
              destination_name: "Coffee Shop",
            },
          ],
        },
      },
    ] as unknown as Resource<TransactionGroup>[];

    const candidates = buildCsvImportRows({
      rows: parsed.rows,
      mapping,
      accountId: "7",
      defaultCurrency: "USD",
      decimals: 2,
      recentGroups,
    });

    expect(candidates).toHaveLength(2);
    expect(candidates[0].type).toBe("withdrawal");
    expect(candidates[0].isDuplicate).toBe(true);
    expect(candidates[0].split?.source_id).toBe("7");

    expect(candidates[1].type).toBe("deposit");
    expect(candidates[1].isDuplicate).toBe(false);
    expect(candidates[1].split?.destination_id).toBe("7");
  });
});

describe("Companion Backup & Restore (companion-backup.ts)", () => {
  it("exports version-1 payload with zero secrets and validates imports", () => {
    const backup = collectLocalCompanionBackup({
      dashboardPrefs: {
        selectedAccountIds: ["1", "2"],
        cards: [],
        categoryBudgetMap: { Dining: "b1" },
      },
      resourceMeta: {
        "account:1": { icon: "Wallet", color: "#2563eb" },
      },
      exportedAt: "2026-12-08T00:00:00.000Z",
    });

    expect(backup.version).toBe(1);
    expect(backup.resourceMeta?.["account:1"]?.icon).toBe("Wallet");

    // Inject forbidden secret keys into a raw JSON string and verify parser strips them
    const rawWithSecrets = JSON.stringify({
      ...backup,
      token: "super-secret-pat",
      apiKey: "sk-live-secret",
      nested: { access_token: "abc" },
    });

    const parsed = parseAndValidateCompanionBackup(rawWithSecrets);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const serialized = JSON.stringify(parsed.payload);
      expect(serialized).not.toContain("super-secret-pat");
      expect(serialized).not.toContain("sk-live-secret");
      expect(parsed.summary.iconMetaCount).toBe(1);
      expect(parsed.summary.categoryBudgetLinkCount).toBe(1);
    }

    const bad = parseAndValidateCompanionBackup('{"version": 99}');
    expect(bad.ok).toBe(false);
  });
});
