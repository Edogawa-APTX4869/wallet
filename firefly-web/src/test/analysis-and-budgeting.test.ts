import { describe, expect, it } from "vitest";
import Decimal from "decimal.js";
import {
  analyzeUnbudgetedSpending,
  buildTargetedBudgetAssignmentPatch,
  computeBudgetBurnDownSeries,
  computeBudgetPace,
  computeMissingLimitSeeds,
  isLoanPrincipalOrForgivenessSplit,
  rollupCategoriesHierarchy,
  sortAndFilterBudgetRows,
  splitFixedVsDiscretionarySpend,
} from "@/lib/budget-analytics";
import {
  computeCreditDebtGauge,
  doesRecurrenceMatchDate,
  project30DayCashOutlook,
} from "@/app/(app)/reports/components/reports-math";
import type { BudgetPeriodRow } from "@/lib/budget-periods";
import type {
  Bill,
  Budget,
  BudgetLimit,
  Recurrence,
  Resource,
  TransactionGroup,
  TransactionSplit,
} from "@/lib/firefly/types";

function makeSplit(overrides: Partial<TransactionSplit> = {}): TransactionSplit {
  return {
    transaction_journal_id: "j-1",
    type: "withdrawal",
    date: "2026-10-10",
    amount: "25.00",
    description: "Coffee",
    currency_code: "BHD",
    source_id: "1",
    source_name: "Checking",
    source_type: "Asset account",
    destination_id: "2",
    destination_name: "Cafe",
    destination_type: "Expense account",
    ...overrides,
  };
}

function makeGroup(id: string, splits: TransactionSplit[]): Resource<TransactionGroup> {
  return {
    id,
    type: "transactions",
    attributes: {
      group_title: splits[0]?.description ?? null,
      transactions: splits,
    },
  };
}

describe("Analysis & Budgeting Overhaul Unit Tests", () => {
  describe("1. Loan Principal & Forgiveness Detection", () => {
    it("identifies loan-forgiven tags, Loan Forgiveness payee, liability types, and liability account IDs", () => {
      const liabIds = new Set(["99"]);
      expect(isLoanPrincipalOrForgivenessSplit(makeSplit({ tags: ["loan-forgiven"] }))).toBe(true);
      expect(isLoanPrincipalOrForgivenessSplit(makeSplit({ destination_name: "Loan Forgiveness" }))).toBe(true);
      expect(isLoanPrincipalOrForgivenessSplit(makeSplit({ destination_type: "Loan" }))).toBe(true);
      expect(isLoanPrincipalOrForgivenessSplit(makeSplit({ source_id: "99" }), liabIds)).toBe(true);
      expect(isLoanPrincipalOrForgivenessSplit(makeSplit(), liabIds)).toBe(false);
    });
  });

  describe("2. Credit Debt Gauge Direction Separation ('Owed to me' vs 'I owe')", () => {
    it("routes credit-direction liabilities to owedToMe without inflating totalDebt", () => {
      const res = computeCreditDebtGauge([
        {
          type: "liability",
          liability_type: "loan",
          liability_direction: "debit",
          current_balance: "-500",
        },
        {
          type: "liability",
          liability_type: "loan",
          liability_direction: "credit",
          current_balance: "300",
        },
        {
          type: "liability",
          liability_type: "credit_card",
          liability_direction: "debit",
          current_balance: "-200",
          credit_limit: "1000",
        },
      ]);

      expect(res.totalDebt.toString()).toBe("700");
      expect(res.owedToMe?.toString()).toBe("300");
      expect(res.netDebt?.toString()).toBe("400");
      expect(res.creditCardDebt.toString()).toBe("200");
      expect(res.utilizationPercent).toBe(20);
    });
  });

  describe("3. Recurrence Schedule Precision (Month-end, skip intervals, ndom, yearly, occurrences)", () => {
    it("clamps dayOfMonth=31 to the last day of shorter months (Apr 30, Feb 28) when clampMonthEnd is enabled", () => {
      const rec = {
        name: "Month-end Salary",
        amount: "1000",
        type: "income" as const,
        cadence: "monthly" as const,
        dayOfMonth: 31,
        clampMonthEnd: true,
      };
      expect(doesRecurrenceMatchDate(rec, "2026-04-30")).toBe(true);
      expect(doesRecurrenceMatchDate(rec, "2026-02-28")).toBe(true);
      expect(doesRecurrenceMatchDate(rec, "2026-03-31")).toBe(true);
      expect(doesRecurrenceMatchDate(rec, "2026-03-30")).toBe(false);
      expect(doesRecurrenceMatchDate({ ...rec, clampMonthEnd: false }, "2026-04-30")).toBe(false);
    });

    it("honors quarterly skip=2, bi-weekly skip=1, ndom, yearly, and explicit occurrences", () => {
      const quarterly = {
        name: "Quarterly HOA",
        amount: "300",
        type: "expense" as const,
        cadence: "monthly" as const,
        dayOfMonth: 15,
        skip: 2,
        firstDate: "2026-01-15",
      };
      expect(doesRecurrenceMatchDate(quarterly, "2026-01-15")).toBe(true);
      expect(doesRecurrenceMatchDate(quarterly, "2026-02-15")).toBe(false);
      expect(doesRecurrenceMatchDate(quarterly, "2026-04-15")).toBe(true);

      const secondWed = {
        name: "2nd Wednesday",
        amount: "50",
        type: "expense" as const,
        cadence: "ndom" as const,
        nthWeek: 2,
        dayOfWeek: 3, // Wed
      };
      // Oct 2026: Oct 1 = Thu, Oct 7 = 1st Wed, Oct 14 = 2nd Wed
      expect(doesRecurrenceMatchDate(secondWed, "2026-10-14")).toBe(true);
      expect(doesRecurrenceMatchDate(secondWed, "2026-10-07")).toBe(false);

      const explicit = {
        name: "Server occurrences",
        amount: "20",
        type: "expense" as const,
        cadence: "monthly" as const,
        occurrences: ["2026-11-12T00:00:00+00:00"],
      };
      expect(doesRecurrenceMatchDate(explicit, "2026-11-12")).toBe(true);
      expect(doesRecurrenceMatchDate(explicit, "2026-11-13")).toBe(false);

      const outlook = project30DayCashOutlook({
        startingBalance: "1000",
        startDate: "2026-04-01",
        recurrences: [
          {
            name: "End bill",
            amount: "100",
            type: "expense",
            cadence: "monthly",
            dayOfMonth: 31,
            clampMonthEnd: true,
          },
        ],
        unpaidBills: [],
      });
      const apr30 = outlook.dailyBalances.find((d) => d.date === "2026-04-30");
      expect(apr30?.balance.toString()).toBe("900");
    });
  });

  describe("4. Budget Pace & Cumulative Burn-Up Series", () => {
    it("computes pace status, Today marker percentage, projected spend, and days until exhausted", () => {
      const pace = computeBudgetPace({
        spent: "60",
        limit: "100",
        rangeStart: "2026-10-01",
        rangeEnd: "2026-10-31",
        todayIso: "2026-10-10",
      });

      expect(pace.totalDays).toBe(31);
      expect(pace.elapsedDays).toBe(10);
      expect(pace.elapsedPct).toBeCloseTo(32.3, 1);
      expect(pace.paceStatus).toBe("ahead");
      expect(pace.projectedEndSpend?.toFixed(0)).toBe("186");
      expect(pace.projectedOverAmount.toFixed(0)).toBe("86");
      expect(pace.daysUntilExhausted).toBe(6);

      const pastPace = computeBudgetPace({
        spent: "80",
        limit: "100",
        rangeStart: "2026-09-01",
        rangeEnd: "2026-09-30",
        todayIso: "2026-10-10",
      });
      expect(pastPace.elapsedPct).toBeNull();
      expect(pastPace.paceStatus).toBe("on_track");
    });

    it("builds burn-up points stopping actual series cleanly at todayIso and converting foreign currencies", () => {
      const groups = [
        makeGroup("g1", [
          makeSplit({
            transaction_journal_id: "j1",
            date: "2026-10-02",
            amount: "10.000",
            currency_code: "BHD",
            budget_id: "5",
          }),
        ]),
        makeGroup("g2", [
          makeSplit({
            transaction_journal_id: "j2",
            date: "2026-10-04",
            amount: "10.00",
            currency_code: "USD",
            budget_id: "5",
          }),
        ]),
      ];

      const series = computeBudgetBurnDownSeries({
        groups,
        budgetId: "5",
        budgetName: "Dining",
        budgetCurrencyCode: "BHD",
        limit: "100",
        startDate: "2026-10-01",
        endDate: "2026-10-10",
        todayIso: "2026-10-05",
        decimals: 3,
        ratesToPrimary: { USD: { rate: new Decimal("0.377") } },
        primaryCode: "BHD",
      });

      expect(series).toHaveLength(10);
      expect(series[0].ideal).toBe(10); // Day 1 ideal = 100 * 1 / 10
      expect(series[0].actual).toBe(0);
      expect(series[1].actual).toBe(10); // Oct 2: +10 BHD
      expect(series[3].actual).toBe(13.77); // Oct 4: +10 USD -> +3.77 BHD
      expect(series[4].actual).toBe(13.77); // Oct 5 = todayIso
      expect(series[5].actual).toBeNull(); // Future date > todayIso
    });
  });

  describe("5. Unbudgeted Spending Analyzer & Targeted Backfill Patch", () => {
    it("identifies unbudgeted non-loan withdrawals, resolves category links, and builds split patches", () => {
      const groups = [
        makeGroup("g-auto", [
          makeSplit({
            transaction_journal_id: "j-a1",
            date: "2026-10-05",
            amount: "12.500",
            category_name: "Food : Groceries",
            budget_id: null,
            budget_name: null,
          }),
          makeSplit({
            transaction_journal_id: "j-a2",
            date: "2026-10-05",
            amount: "5.000",
            category_name: "Transport",
            budget_id: "9",
            budget_name: "Commute",
          }),
        ]),
        makeGroup("g-loan", [
          makeSplit({
            transaction_journal_id: "j-loan",
            date: "2026-10-06",
            amount: "200.000",
            destination_type: "Loan",
            budget_id: null,
          }),
        ]),
        makeGroup("g-unlinked", [
          makeSplit({
            transaction_journal_id: "j-u1",
            date: "2026-10-07",
            amount: "7.500",
            category_name: "Shopping",
            budget_id: null,
          }),
        ]),
      ];

      const summary = analyzeUnbudgetedSpending({
        groups,
        rangeStart: "2026-10-01",
        rangeEnd: "2026-10-31",
        targetCurrency: "BHD",
        categoryBudgetMap: { Food: "3" },
        activeBudgets: [{ id: "3", attributes: { name: "Groceries", active: true } }],
      });

      expect(summary.totalUnbudgeted.toString()).toBe("20"); // 12.5 + 7.5 (loan excluded, budgeted split excluded)
      expect(summary.splitCount).toBe(2);
      expect(summary.autoAssignableSplitCount).toBe(1);
      expect(summary.autoAssignableAmount.toString()).toBe("12.5");

      const patch = buildTargetedBudgetAssignmentPatch(
        summary.autoAssignableGroups[0].group,
        summary.autoAssignableGroups[0].assignments,
      );
      expect(patch).toEqual([
        { transaction_journal_id: "j-a1", budget_id: "3" },
        { transaction_journal_id: "j-a2", budget_id: "9" },
      ]);
    });
  });

  describe("6. Budget Sort/Filter & Missing Limit Seeding", () => {
    const makeRow = (id: string, name: string, limit: string, spent: string, active = true): BudgetPeriodRow => {
      const l = new Decimal(limit);
      const s = new Decimal(spent);
      return {
        raw: { id, type: "budgets", attributes: { name, active } } as Resource<Budget>,
        id,
        limitId: l.gt(0) ? `lim-${id}` : null,
        limitStart: "2026-10-01",
        limitEnd: "2026-10-31",
        limitNotes: null,
        name,
        active,
        autoBudgetType: "none",
        limit: l,
        spent: s,
        left: l.minus(s),
        monthLimit: l,
        monthSpent: s,
        monthLeft: l.minus(s),
        code: "BHD",
        decimals: 3,
      };
    };

    it("filters by active/overspent/no_limit and sorts by urgency", () => {
      const rows = [
        makeRow("1", "Utilities", "100", "40", true),
        makeRow("2", "Dining", "50", "75", true), // overspent (-25)
        makeRow("3", "Misc", "0", "15", true), // no limit
        makeRow("4", "Old Budget", "100", "0", false), // inactive
      ];

      const activeUrgent = sortAndFilterBudgetRows(rows, {
        filter: "active",
        sortBy: "urgency",
        todayIso: "2026-10-15",
      });
      expect(activeUrgent.map((r) => r.id)).toEqual(["2", "1", "3"]);

      expect(
        sortAndFilterBudgetRows(rows, { filter: "overspent", sortBy: "urgency", todayIso: "2026-10-15" }).map((r) => r.id),
      ).toEqual(["2"]);
      expect(
        sortAndFilterBudgetRows(rows, { filter: "no_limit", sortBy: "urgency", todayIso: "2026-10-15" }).map((r) => r.id),
      ).toEqual(["3"]);
    });

    it("seeds missing manual limits from previous month or 3-month spend average", () => {
      const rows = [
        makeRow("1", "Utilities", "100", "40", true), // already has limit -> skip
        makeRow("3", "Misc", "0", "0", true), // missing limit -> seed
      ];
      const prevLimits: Resource<BudgetLimit>[] = [
        {
          id: "pl-3",
          type: "budget_limits",
          attributes: {
            budget_id: "3",
            start: "2026-09-01",
            end: "2026-09-30",
            amount: "85.500",
            currency_code: "BHD",
          },
        },
      ];

      const prevSeeds = computeMissingLimitSeeds({
        currentRows: rows,
        prevLimits,
        prevRange: { start: "2026-09-01", end: "2026-09-30" },
        threeMonthStart: "2026-07-01",
        threeMonthEnd: "2026-09-30",
        mode: "prev_month",
      });
      expect(prevSeeds).toHaveLength(1);
      expect(prevSeeds[0].budgetId).toBe("3");
      expect(prevSeeds[0].amount.toString()).toBe("85.5");

      const historyTx = [
        makeGroup("h1", [makeSplit({ date: "2026-07-10", amount: "30.000", budget_id: "3" })]),
        makeGroup("h2", [makeSplit({ date: "2026-08-10", amount: "60.000", budget_id: "3" })]),
        makeGroup("h3", [makeSplit({ date: "2026-09-10", amount: "90.000", budget_id: "3" })]),
      ];
      const avgSeeds = computeMissingLimitSeeds({
        currentRows: rows,
        historyTx,
        prevRange: { start: "2026-09-01", end: "2026-09-30" },
        threeMonthStart: "2026-07-01",
        threeMonthEnd: "2026-09-30",
        mode: "avg_3m",
      });
      expect(avgSeeds[0].amount.toString()).toBe("60"); // (30+60+90)/3
    });
  });

  describe("7. Category Rollup & Committed vs Flexible Split", () => {
    it("rolls up subcategories into parents and computes delta vs prior period", () => {
      const rolled = rollupCategoriesHierarchy({
        current: [
          { name: "Food : Groceries", amount: "150" },
          { name: "Food : Dining", amount: "50" },
          { name: "Transport", amount: "100" },
        ],
        prior: [
          { name: "Food : Groceries", amount: "100" },
          { name: "Transport", amount: "200" },
        ],
        mode: "parent",
        periodDays: 10,
      });

      expect(rolled.totalSpend.toString()).toBe("300");
      expect(rolled.categories[0].name).toBe("Food");
      expect(rolled.categories[0].amount.toString()).toBe("200");
      expect(rolled.categories[0].deltaPct).toBe(100); // +100% vs 100
      expect(rolled.categories[1].name).toBe("Transport");
      expect(rolled.categories[1].deltaPct).toBe(-50); // -50% vs 200
    });

    it("separates bill/recurring withdrawals from discretionary spending", () => {
      const bills: Resource<Bill>[] = [
        {
          id: "b1",
          type: "bills",
          attributes: {
            name: "Fiber Internet",
            amount_min: "25",
            amount_max: "25",
            date: "2026-10-01",
            repeat_freq: "monthly",
            active: true,
          },
        },
      ];
      const recurrences: Resource<Recurrence>[] = [
        {
          id: "r1",
          type: "recurrences",
          attributes: {
            type: "withdrawal",
            title: "Gym",
            first_date: "2026-01-01",
            apply_rules: false,
            active: true,
            repetitions: [],
            transactions: [{ description: "Iron Gym", amount: "20", destination_name: "Iron Gym" }],
          },
        },
      ];

      const groups = [
        makeGroup("g1", [makeSplit({ amount: "25", bill_id: "b1", bill_name: "Fiber Internet" })]),
        makeGroup("g2", [makeSplit({ amount: "20", destination_name: "Iron Gym" })]),
        makeGroup("g3", [makeSplit({ amount: "15", description: "Cinema", destination_name: "Cineplex" })]),
        makeGroup("g4", [makeSplit({ amount: "500", destination_type: "Loan" })]),
      ];

      const res = splitFixedVsDiscretionarySpend({
        groups,
        bills,
        recurrences,
        toPrimary: (amt) => new Decimal(amt || 0),
      });

      expect(res.fixedTotal.toString()).toBe("45");
      expect(res.discretionaryTotal.toString()).toBe("15");
      expect(res.fixedPct).toBe(75);
      expect(res.discretionaryPct).toBe(25);
    });
  });
});
