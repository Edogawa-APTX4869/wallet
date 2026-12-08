import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import {
  buildNetWorthTrajectory,
  computeCurrencyExposure,
  computeEmergencyRunway,
  computeIncomeSourcesBreakdown,
  normalizeAnnualApr,
  projectCashOutlook,
  simulateDebtPayoff,
} from "@/app/(app)/reports/components/reports-math";
import {
  buildSmartDigestItems,
  computeBudgetAlerts,
  computeWeekdaySpendPattern,
  detectSpendingAnomalies,
} from "@/lib/insights";
import { CARD_CATALOG, DEFAULT_DASHBOARD_PREFS, sanitizeCards } from "@/lib/dashboard-cards";
import type { Account, Resource, TransactionGroup } from "@/lib/firefly/types";

const idToPrimary = (amt: string | number | Decimal) => new Decimal(amt || 0);

function makeGroup(
  id: string,
  overrides: Partial<TransactionGroup["transactions"][number]>,
): Resource<TransactionGroup> {
  return {
    id,
    type: "transactions",
    attributes: {
      group_title: null,
      transactions: [
        {
          transaction_journal_id: id,
          type: "withdrawal",
          date: "2026-12-05T10:00:00Z",
          amount: "50.00",
          description: "Expense",
          currency_code: "USD",
          source_id: "asset-1",
          source_name: "Checking",
          source_type: "Asset account",
          destination_id: "exp-1",
          destination_name: "Merchant",
          destination_type: "Expense account",
          category_name: "Dining",
          tags: [],
          ...overrides,
        },
      ],
    },
  };
}

function makeAccount(id: string, attrs: Partial<Account>): Resource<Account> {
  return {
    id,
    type: "accounts",
    attributes: {
      name: `Account ${id}`,
      type: "asset",
      active: true,
      currency_code: "USD",
      currency_symbol: "$",
      currency_decimal_places: 2,
      current_balance: "1000.00",
      ...attrs,
    },
  };
}

describe("1. Multi-Horizon Realistic Cash Outlook & What-If Simulator", () => {
  it("supports 60-day and 90-day horizons, realistic discretionary burn, and overdue bills on Day 1", () => {
    const res = projectCashOutlook({
      startingBalance: "2000",
      startDate: "2026-12-01",
      horizonDays: 60,
      dailyDiscretionaryBurn: "20",
      includeOverdueBills: true,
      safetyBuffer: "500",
      recurrences: [
        { name: "Salary", amount: "3000", type: "income", cadence: "monthly", dayOfMonth: 25 },
      ],
      unpaidBills: [
        { name: "Overdue Electric", amount: "200", dueDate: "2026-11-28" },
        { name: "Rent", amount: "1000", dueDate: "2026-12-10" },
      ],
      hypotheticalItems: [
        { id: "h1", title: "Laptop", kind: "expense", amount: "400", date: "2026-12-05" },
      ],
    });

    expect(res.dailyBalances).toHaveLength(60);
    expect(res.overdueTotal.toString()).toBe("200");
    // Day 1 (Dec 2): scheduled = 2000 - 200 = 1800, realistic = 1800 - 20 = 1780
    expect(res.dailyBalances[0].scheduledBalance.toString()).toBe("1800");
    expect(res.dailyBalances[0].balance.toString()).toBe("1780");

    // Day 4 (Dec 5, Laptop): scheduled = 1800 - 400 = 1400, realistic = 1400 - 80 = 1320
    const dec5 = res.dailyBalances.find((d) => d.date === "2026-12-05");
    expect(dec5?.scheduledBalance.toString()).toBe("1400");
    expect(dec5?.balance.toString()).toBe("1320");

    // Day 9 (Dec 10, Rent): scheduled = 1400 - 1000 = 400 (below 500 floor!), realistic = 400 - 180 = 220
    const dec10 = res.dailyBalances.find((d) => d.date === "2026-12-10");
    expect(dec10?.scheduledBalance.toString()).toBe("400");
    expect(dec10?.balance.toString()).toBe("220");
    expect(res.firstBufferBreachDate).toBe("2026-12-10");
    // Because scheduled balance on Day 9 is 400 < safetyBuffer 500, safeToSpendPerDay clamps to 0
    expect(res.safeToSpendPerDay.toString()).toBe("0");
  });

  it("computes exact Safe-to-Spend/Day bounded by the tightest mid-period cash trough", () => {
    // Start 1000, Rent 500 on Day 10 (Dec 11), Salary 3000 on Day 20 (Dec 21), safetyBuffer 100
    // From Day 10 through Day 19 (Dec 20, right before payday), scheduled balance stays at 500.
    // Tightest constraint across all days is Day 19: (500 - 100) / 19 = 21.05/day.
    const res = projectCashOutlook({
      startingBalance: "1000",
      startDate: "2026-12-01",
      horizonDays: 30,
      safetyBuffer: "100",
      recurrences: [
        { name: "Salary", amount: "3000", type: "income", cadence: "monthly", dayOfMonth: 21 },
      ],
      unpaidBills: [{ name: "Rent", amount: "500", dueDate: "2026-12-11" }],
    });

    expect(res.safeToSpendPerDay.toDecimalPlaces(2).toNumber()).toBe(21.05);
    expect(res.firstDeficitDate).toBeNull();
  });
});

describe("2. Debt Payoff Simulator (Avalanche vs. Snowball)", () => {
  it("normalizes daily, monthly, and yearly interest rates into annual APR", () => {
    expect(normalizeAnnualApr("18.5", "yearly").toNumber()).toBe(18.5);
    expect(normalizeAnnualApr("1.5", "monthly").toNumber()).toBe(18);
    expect(normalizeAnnualApr("0.05", "daily").toNumber()).toBe(18.25);
    expect(normalizeAnnualApr("-5", "yearly").toNumber()).toBe(0);
  });

  it("proves Avalanche saves interest over Snowball and rolls freed minimums forward", () => {
    const sim = simulateDebtPayoff({
      debts: [
        { id: "small-low", name: "Small 0% Loan", balance: "1000", aprPercent: "4", minPayment: "50" },
        { id: "big-high", name: "High APR Card", balance: "5000", aprPercent: "24", minPayment: "150" },
      ],
      extraMonthlyPayment: "200",
      startDateIso: "2026-12-01",
    });

    expect(sim.avalanche.unpayable).toBe(false);
    expect(sim.snowball.unpayable).toBe(false);
    // Snowball pays off Small Loan first; Avalanche targets High APR Card first
    expect(sim.snowball.payoffOrder[0]?.id).toBe("small-low");
    expect(sim.avalanche.totalInterestPaid.lt(sim.snowball.totalInterestPaid)).toBe(true);
    expect(sim.interestSavedVsSnowball.gt(0)).toBe(true);
    // Extra $200/mo beats minimum-only baseline
    expect(sim.avalanche.monthsToPayoff).toBeLessThan(sim.baseline.monthsToPayoff);
    expect(sim.interestSavedVsBaseline.gt(0)).toBe(true);
    expect(sim.monthlySeries.length).toBeGreaterThan(2);
  });

  it("flags negative-amortization debts as unpayable instead of looping infinitely", () => {
    const sim = simulateDebtPayoff({
      debts: [
        { id: "trap", name: "Predatory Loan", balance: "10000", aprPercent: "36", minPayment: "100" },
      ],
      extraMonthlyPayment: "0",
      startDateIso: "2026-12-01",
      maxMonths: 60,
    });

    expect(sim.avalanche.unpayable).toBe(true);
    expect(sim.avalanche.payoffDateIso).toBeNull();
  });
});

describe("3. Pace-Aware Early Budget Alerts", () => {
  it("suppresses Day-1 noise and flags mid-month fast burners with safeDailySpend", () => {
    const rows = [
      { id: "b1", name: "Dining", spent: 150, limit: 300, code: "USD" }, // 50% spent on Day 5 -> pacing 930 (> 330)
      { id: "b2", name: "Groceries", spent: 50, limit: 300, code: "USD" }, // 16.7% spent on Day 5 -> on track
    ];

    // Day 2 (< 3 elapsed days): pace alert suppressed
    const day2 = computeBudgetAlerts(rows, {
      rangeStart: "2026-12-01",
      rangeEnd: "2026-12-31",
      todayIso: "2026-12-02",
    });
    expect(day2).toHaveLength(0);

    // Day 5: Dining triggers pace alert, Groceries stays clear
    const day5 = computeBudgetAlerts(rows, {
      rangeStart: "2026-12-01",
      rangeEnd: "2026-12-31",
      todayIso: "2026-12-05",
    });
    expect(day5).toHaveLength(1);
    expect(day5[0].name).toBe("Dining");
    expect(day5[0].severity).toBe("pace");
    expect(day5[0].daysUntilExhausted).toBe(5);
    expect(day5[0].safeDailySpend).toBeCloseTo(150 / 26, 2);
  });
});

describe("4. Spending Anomalies & Price-Creep Detection", () => {
  it("detects category spikes, recurring merchant price creep, and outlier charges while ignoring variable grocery carts", () => {
    const baseline = [
      // Stable subscription at $10 x3 (CV = 0)
      makeGroup("b1", { date: "2026-09-10", amount: "10", destination_name: "StreamFlix", category_name: "Subscriptions" }),
      makeGroup("b2", { date: "2026-10-10", amount: "10", destination_name: "StreamFlix", category_name: "Subscriptions" }),
      makeGroup("b3", { date: "2026-11-10", amount: "10", destination_name: "StreamFlix", category_name: "Subscriptions" }),
      // Variable supermarket (high CV > 0.25) — should NOT trigger price creep
      makeGroup("b4", { date: "2026-09-15", amount: "20", destination_name: "SuperMart", category_name: "Groceries" }),
      makeGroup("b5", { date: "2026-10-15", amount: "120", destination_name: "SuperMart", category_name: "Groceries" }),
      // Baseline Dining: 4 meals @ $25 = $100 over 90 days (~$33.33/30d)
      makeGroup("b6", { date: "2026-09-05", amount: "25", destination_name: "Cafe", category_name: "Dining" }),
      makeGroup("b7", { date: "2026-10-05", amount: "25", destination_name: "Cafe", category_name: "Dining" }),
      makeGroup("b8", { date: "2026-11-05", amount: "25", destination_name: "Cafe", category_name: "Dining" }),
      makeGroup("b9", { date: "2026-11-20", amount: "25", destination_name: "Cafe", category_name: "Dining" }),
    ];

    const current = [
      // StreamFlix jumped from $10 -> $13 (+30% price creep)
      makeGroup("c1", { date: "2026-12-10", amount: "13", destination_name: "StreamFlix", category_name: "Subscriptions" }),
      // SuperMart charge $100 (variable merchant -> ignored for price creep)
      makeGroup("c2", { date: "2026-12-12", amount: "100", destination_name: "SuperMart", category_name: "Groceries" }),
      // Dining huge dinner $200 (category spike + single-tx outlier vs $25 mean)
      makeGroup("c3", { date: "2026-12-14", amount: "200", description: "Steakhouse Gala", destination_name: "Steakhouse", category_name: "Dining" }),
    ];

    const anomalies = detectSpendingAnomalies({
      currentGroups: current,
      baselineGroups: baseline,
      currentDays: 30,
      baselineDays: 90,
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      toPrimary: idToPrimary,
    });

    expect(anomalies.some((a) => a.kind === "price_creep" && a.title.includes("StreamFlix"))).toBe(true);
    expect(anomalies.some((a) => a.kind === "price_creep" && a.title.includes("SuperMart"))).toBe(false);
    expect(anomalies.some((a) => a.kind === "category_spike" && a.title.includes("Dining"))).toBe(true);
    expect(anomalies.some((a) => a.kind === "outlier_tx" && a.title.includes("Steakhouse Gala"))).toBe(true);
  });
});

describe("5. Weekday vs Weekend & Day-of-Month Spending Rhythm", () => {
  it("computes weekday vs weekend daily averages and identifies peak spending day", () => {
    const groups = [
      makeGroup("w1", { date: "2026-12-01", amount: "50" }), // Tue
      makeGroup("w2", { date: "2026-12-05", amount: "200" }), // Sat
      makeGroup("w3", { date: "2026-12-06", amount: "100" }), // Sun
      makeGroup("w4", { date: "2026-12-25", amount: "50" }), // Fri
    ];
    const rhythm = computeWeekdaySpendPattern({ groups, toPrimary: idToPrimary });

    expect(rhythm.totalSpend.toNumber()).toBe(400);
    expect(rhythm.weekdayTotal.toNumber()).toBe(100); // 100 / 5 = 20/day
    expect(rhythm.weekendTotal.toNumber()).toBe(300); // 300 / 2 = 150/day
    expect(rhythm.weekdayAvgPerDay.toNumber()).toBe(20);
    expect(rhythm.weekendAvgPerDay.toNumber()).toBe(150);
    expect(rhythm.weekendPremiumPct).toBe(650);
    expect(rhythm.peakWeekday?.label).toBe("Sat");
    expect(rhythm.earlyMonthPct).toBe(88); // 350 / 400
    expect(rhythm.lateMonthPct).toBe(13); // 50 / 400
  });
});

describe("6. Emergency Runway & Income Sources Breakdown", () => {
  it("computes Emergency Runway tiers from trailing 3-month average outflow", () => {
    const strong = computeEmergencyRunway({
      liquidAssets: "18000",
      monthlyOutflows: ["2000", "2500", "3500", "3000"], // last 3: 2500, 3500, 3000 -> avg 3000 -> 6.0 mo
    });
    expect(strong.avgMonthlyOutflow.toNumber()).toBe(3000);
    expect(strong.months).toBe(6);
    expect(strong.tier).toBe("strong");

    const low = computeEmergencyRunway({
      liquidAssets: "4000",
      monthlyOutflows: ["2000", "2000"],
    });
    expect(low.months).toBe(2);
    expect(low.tier).toBe("low");
  });

  it("aggregates income sources and excludes loan principal deposits", () => {
    const groups = [
      makeGroup("d1", { type: "deposit", amount: "4000", source_name: "Acme Corp", source_id: "rev-1", destination_id: "asset-1" }),
      makeGroup("d2", { type: "deposit", amount: "1000", source_name: "Freelance", source_id: "rev-2", destination_id: "asset-1" }),
      makeGroup("d3", {
        type: "deposit",
        amount: "5000",
        source_name: "Car Loan",
        source_id: "liab-1",
        source_type: "Loan",
        destination_id: "asset-1",
      }),
    ];
    const res = computeIncomeSourcesBreakdown({
      groups,
      toPrimary: idToPrimary,
      liabilityAccountIds: new Set(["liab-1"]),
      excludeLoanPrincipal: true,
    });
    expect(res.totalIncome.toNumber()).toBe(5000);
    expect(res.sources).toHaveLength(2);
    expect(res.sources[0].name).toBe("Acme Corp");
    expect(res.sources[0].sharePct).toBe(80);
  });
});

describe("7. True Net Worth Trajectory & Multi-Currency Exposure", () => {
  it("reconstructs historical liability balances backward for both debts and receivables", () => {
    // Today (Dec 10): Car Loan remaining = $9,500 (I owe -> -9500). On Dec 5 I repaid $500 -> before Dec 5 debt was -10,000.
    // Loan to Friend remaining = $800 (Owed to me -> +800). On Dec 5 friend repaid $200 -> before Dec 5 receivable was +1,000.
    const carLoan = makeAccount("liab-car", {
      name: "Car Loan",
      type: "liability",
      liability_type: "loan",
      liability_direction: "debit",
      current_balance: "-9500",
    });
    const friendLoan = makeAccount("liab-friend", {
      name: "Loan to Friend",
      type: "liability",
      liability_type: "loan",
      liability_direction: "credit",
      current_balance: "800",
    });

    const txs = [
      makeGroup("repay-car", {
        type: "transfer",
        date: "2026-12-05",
        amount: "500",
        source_id: "asset-1",
        destination_id: "liab-car",
      }),
      makeGroup("repay-friend", {
        type: "transfer",
        date: "2026-12-05",
        amount: "200",
        source_id: "liab-friend",
        destination_id: "asset-1",
      }),
    ];

    const series = buildNetWorthTrajectory({
      assetSeries: [
        { fullDate: "2026-12-04", displayDate: "12-04", balance: 20000 },
        { fullDate: "2026-12-05", displayDate: "12-05", balance: 19700 },
        { fullDate: "2026-12-10", displayDate: "12-10", balance: 19700 },
      ],
      liabilityAccounts: [carLoan, friendLoan],
      transactions: txs,
      todayIso: "2026-12-10",
      toPrimary: idToPrimary,
    });

    // Dec 4: assets 20000 + (-10000 + 1000) = 11000
    expect(series[0].liabilitiesNet).toBe(-9000);
    expect(series[0].netWorth).toBe(11000);
    // Dec 5 & Dec 10: assets 19700 + (-9500 + 800) = 11000 (net worth preserved on principal repayment!)
    expect(series[1].liabilitiesNet).toBe(-8700);
    expect(series[1].netWorth).toBe(11000);
    expect(series[2].netWorth).toBe(11000);
  });

  it("computes multi-currency allocation and 5% FX sensitivity", () => {
    const accounts = [
      makeAccount("a1", { currency_code: "USD", current_balance: "6000" }),
      makeAccount("a2", { currency_code: "EUR", currency_symbol: "€", current_balance: "4000" }),
    ];
    const exp = computeCurrencyExposure({
      accounts,
      primaryCode: "USD",
      toPrimary: (amt, code) =>
        code === "EUR" ? new Decimal(amt).mul("1.0") : new Decimal(amt),
    });

    expect(exp.totalPrimary.toNumber()).toBe(10000);
    expect(exp.foreignSharePct).toBe(40);
    const eur = exp.rows.find((r) => r.code === "EUR");
    expect(eur?.fxSensitivity5Pct.toNumber()).toBe(200);
    const usd = exp.rows.find((r) => r.code === "USD");
    expect(usd?.fxSensitivity5Pct.toNumber()).toBe(0);
  });
});

describe("8. Dashboard Smart Digest Card & Registry", () => {
  it("registers smart_digest in CARD_CATALOG and synthesizes deep-linked insight tiles", () => {
    expect(CARD_CATALOG.some((c) => c.key === "smart_digest")).toBe(true);
    expect(DEFAULT_DASHBOARD_PREFS.cards.some((c) => c.key === "smart_digest")).toBe(true);
    const sanitized = sanitizeCards([{ key: "smart_digest", visible: true }]);
    expect(sanitized).toHaveLength(1);
    expect(sanitized[0].key).toBe("smart_digest");

    const digest = buildSmartDigestItems({
      liquidBalance: new Decimal("12000"),
      barData: [
        { name: "Oct", Income: 4000, Expense: 2000 },
        { name: "Nov", Income: 4000, Expense: 2000 },
        { name: "Dec", Income: 4000, Expense: 2500 },
      ],
      budgetAlerts: [
        {
          id: "b1",
          name: "Dining",
          spent: 180,
          limit: 300,
          code: "USD",
          pct: 60,
          overAmount: 0,
          severity: "pace",
          daysUntilExhausted: 6,
        },
      ],
      dueSoonBills: [
        {
          id: "bill-1",
          name: "Internet",
          dueDate: "2026-12-10",
          daysUntilDue: 3,
          expectedAmount: "60.00",
          currencyCode: "USD",
          currencyDecimals: 2,
          payHref: "/new?type=withdrawal",
        },
      ],
      primaryCode: "USD",
      primaryDecimals: 2,
    });

    expect(digest).toHaveLength(4);
    expect(digest.map((d) => d.href)).toEqual([
      "/reports?tab=cash-flow",
      "/reports?tab=budgets",
      "/reports?tab=outlook",
      "/reports?tab=spending",
    ]);
    expect(digest[1].headline).toContain("pacing over");
  });
});
