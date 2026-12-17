import { describe, expect, it } from "vitest";
import Decimal from "decimal.js";
import type { Bill, Resource } from "@/lib/firefly/types";
import {
  computeLinkedBillsPeriodBreakdown,
  normalizeBillToMonthlyAmount,
  resolveLinkedBudgetIdForBill,
} from "@/lib/bill-budget-links";
import {
  computeBudgetBurnDownSeries,
  computeBudgetPace,
} from "@/lib/budget-analytics";

function makeBill(overrides: Partial<Bill> & { id: string }): Resource<Bill> {
  const { id, ...attrs } = overrides;
  return {
    id,
    type: "bills",
    attributes: {
      name: attrs.name ?? `Bill ${id}`,
      amount_min: attrs.amount_min ?? "10.000",
      amount_max: attrs.amount_max ?? "10.000",
      currency_code: attrs.currency_code ?? "BHD",
      currency_decimal_places: attrs.currency_decimal_places ?? 3,
      date: attrs.date ?? "2026-01-05",
      repeat_freq: attrs.repeat_freq ?? "monthly",
      skip: attrs.skip ?? 0,
      active: attrs.active ?? true,
      paid_dates: attrs.paid_dates ?? [],
      ...attrs,
    },
  };
}

describe("Subscription/Bill -> Budget links & Smart Schedule-Aware Forecasting", () => {
  it("normalizes weekly, monthly, quarterly, and yearly subscriptions to monthly equivalent", () => {
    expect(
      normalizeBillToMonthlyAmount(
        makeBill({ id: "1", amount_min: "12", amount_max: "12", repeat_freq: "yearly" }),
      ).toNumber(),
    ).toBeCloseTo(1, 4);
    expect(
      normalizeBillToMonthlyAmount(
        makeBill({ id: "2", amount_min: "15", amount_max: "15", repeat_freq: "quarterly" }),
      ).toNumber(),
    ).toBeCloseTo(5, 4);
    expect(
      normalizeBillToMonthlyAmount(
        makeBill({ id: "3", amount_min: "5", amount_max: "5", repeat_freq: "monthly" }),
      ).toNumber(),
    ).toBeCloseTo(5, 4);
  });

  it("splits linked subscriptions into paid vs upcoming occurrences within a month", () => {
    const bills = [
      makeBill({
        id: "b1",
        name: "Internet",
        amount_min: "12.000",
        amount_max: "12.000",
        date: "2026-01-05",
        paid_dates: [{ date: "2026-12-05" }],
      }),
      makeBill({
        id: "b2",
        name: "iCloud",
        amount_min: "3.500",
        amount_max: "3.500",
        date: "2026-01-25",
        paid_dates: [],
      }),
    ];

    const breakdown = computeLinkedBillsPeriodBreakdown({
      bills,
      billBudgetMap: { b1: "9", b2: "9" },
      budgetId: "9",
      rangeStart: "2026-12-01",
      rangeEnd: "2026-12-31",
      todayIso: "2026-12-17",
      targetCode: "BHD",
    });

    expect(breakdown.linkedBills).toHaveLength(2);
    expect(breakdown.paidOccurrences).toHaveLength(1);
    expect(breakdown.upcomingOccurrences).toHaveLength(1);
    expect(breakdown.upcomingOccurrences[0].dueDate).toBe("2026-12-25");
    expect(breakdown.paidInPeriod.toNumber()).toBe(12);
    expect(breakdown.upcomingInPeriod.toNumber()).toBe(3.5);
    expect(breakdown.monthlyEquivalentTotal.toNumber()).toBe(15.5);
  });

  it("uses schedule-aware forecast instead of naive linear extrapolation for Bills & Subscription", () => {
    // All 4 bills (22.260) already paid by Dec 17, 0 remaining bills due -> projected end is 22.260, NOT 40.592!
    const allPaid = computeBudgetPace({
      spent: "22.260",
      limit: "15.500",
      rangeStart: "2026-12-01",
      rangeEnd: "2026-12-31",
      todayIso: "2026-12-17",
      hasLinkedBills: true,
      linkedPaidBills: "22.260",
      linkedUpcomingBills: "0",
    });
    expect(allPaid.forecastModel).toBe("scheduled");
    expect(allPaid.projectedEndSpend?.toFixed(3)).toBe("22.260");

    // 1 upcoming bill of 3.500 due Dec 25 -> projected end is 25.760
    const oneLeft = computeBudgetPace({
      spent: "22.260",
      limit: "15.500",
      rangeStart: "2026-12-01",
      rangeEnd: "2026-12-31",
      todayIso: "2026-12-17",
      hasLinkedBills: true,
      linkedPaidBills: "22.260",
      linkedUpcomingBills: "3.500",
    });
    expect(oneLeft.forecastModel).toBe("scheduled");
    expect(oneLeft.projectedEndSpend?.toFixed(3)).toBe("25.760");
  });

  it("blends early-month variable spend with historical 3M average to avoid Day 2 spikes", () => {
    const early = computeBudgetPace({
      spent: "30",
      limit: "100",
      rangeStart: "2026-12-01",
      rangeEnd: "2026-12-31",
      todayIso: "2026-12-02",
      historicalMonthlyAvg: "90",
    });
    expect(early.forecastModel).toBe("blended");
    // Naive linear would be 30 / 2 * 31 = 465; blended with 90 (w = 2/5 = 0.4) -> 0.4*465 + 0.6*90 = 240
    expect(early.projectedEndSpend?.toNumber()).toBeCloseTo(240, 2);
  });

  it("plots step-wise upcoming bills on the burn-down forecast series", () => {
    const series = computeBudgetBurnDownSeries({
      groups: [],
      budgetId: "9",
      budgetCurrencyCode: "BHD",
      limit: "15.5",
      startDate: "2026-12-01",
      endDate: "2026-12-05",
      todayIso: "2026-12-02",
      decimals: 3,
      upcomingScheduledByDate: { "2026-12-04": new Decimal("3.5") },
      projectedDailyVariableRate: 0,
    });

    expect(series.find((p) => p.date === "2026-12-01")?.forecast).toBeNull();
    expect(series.find((p) => p.date === "2026-12-02")?.forecast).toBe(0);
    expect(series.find((p) => p.date === "2026-12-03")?.forecast).toBe(0);
    expect(series.find((p) => p.date === "2026-12-04")?.forecast).toBe(3.5);
    expect(series.find((p) => p.date === "2026-12-05")?.forecast).toBe(3.5);
  });

  it("resolves linked active budget ID for a bill", () => {
    const activeBudgets = [{ id: "9", attributes: { active: true } }];
    expect(
      resolveLinkedBudgetIdForBill({ billId: "b1", map: { b1: "9" }, activeBudgets }),
    ).toBe("9");
    expect(
      resolveLinkedBudgetIdForBill({ billId: "b2", map: { b1: "9" }, activeBudgets }),
    ).toBeNull();
  });
});
