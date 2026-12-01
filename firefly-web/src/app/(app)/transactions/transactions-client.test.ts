import { readFileSync } from "node:fs";
import path from "node:path";
import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import type { Account, Resource, TransactionGroup } from "@/lib/firefly/types";
import {
  formatDirectPeriodLabel,
  resolvePresetForDateRange,
  stepPeriod,
} from "@/lib/filter-presets";
import {
  buildSearchQuery,
  computeTransactionsOverview,
  EMPTY_FILTERS,
  filterGroupsForAccountScope,
  filtersFromParams,
  resolveTransactionsFetchPlan,
  shiftIsoDateByDays,
  sortTransactionGroups,
} from "./transactions-client";

const TRANSACTIONS_CLIENT_SRC = readFileSync(
  path.resolve(__dirname, "./transactions-client.tsx"),
  "utf8",
);

describe("buildSearchQuery", () => {
  it("returns empty string when all filters are empty", () => {
    expect(buildSearchQuery(EMPTY_FILTERS)).toBe("");
  });

  it("quotes multi-word category, tag, and budget names and combines all operators", () => {
    expect(
      buildSearchQuery({
        text: "coffee shop",
        type: "withdrawal",
        accountId: "12",
        category: "Dining Out",
        tag: "work-trip",
        budget: "Monthly Food",
        dateAfter: "2026-10-01",
        dateBefore: "2026-10-31",
        amountMore: "5",
        amountLess: "100",
      }),
    ).toBe(
      'type:withdrawal account_id:12 category_is:"Dining Out" tag_is:work-trip budget_is:"Monthly Food" date_after:2026-10-01 date_before:2026-10-31 amount_more:5 amount_less:100 coffee shop',
    );
  });

  it("hydrates filters from URL search params for dashboard drilldowns", () => {
    const params = new URLSearchParams("type=withdrawal&category=Food+%3A+Groceries&accountId=7&query=Carrefour");
    const f = filtersFromParams((k) => params.get(k));
    expect(f.type).toBe("withdrawal");
    expect(f.category).toBe("Food : Groceries");
    expect(f.accountId).toBe("7");
    expect(f.text).toBe("Carrefour");
    expect(buildSearchQuery(f)).toBe('type:withdrawal account_id:7 category_is:"Food : Groceries" Carrefour');
  });

  it("removes top DesktopStickyFilterBar & MobileFilterDock and leaves clearance for the + button and AI dock on bottom dock", () => {
    expect(TRANSACTIONS_CLIENT_SRC).not.toContain("DesktopStickyFilterBar");
    expect(TRANSACTIONS_CLIENT_SRC).not.toContain("MobileFilterDock");
    expect(TRANSACTIONS_CLIENT_SRC).toContain("mr-16");
    expect(TRANSACTIONS_CLIENT_SRC).toContain("md:mr-20");
    expect(TRANSACTIONS_CLIENT_SRC).toContain("ff:chatbar-dock-change");
  });
});

describe("filterGroupsForAccountScope (regression: never exclude expenses/deposits via counterparty accounts)", () => {
  const accounts: Array<Resource<Account>> = [
    {
      id: "1",
      type: "accounts",
      attributes: { name: "Khaleeji Bank", type: "asset", active: true, include_net_worth: true },
    },
    {
      id: "2",
      type: "accounts",
      attributes: { name: "Secret Vault", type: "asset", active: true, include_net_worth: false },
    },
    {
      id: "3",
      type: "accounts",
      attributes: { name: "Secret Vault 2", type: "asset", active: true, include_net_worth: false },
    },
    {
      id: "50",
      type: "accounts",
      // Firefly III sets include_net_worth: false on ALL expense & revenue accounts!
      attributes: { name: "Lulu Hypermarket", type: "expense", active: true, include_net_worth: false },
    },
    {
      id: "60",
      type: "accounts",
      attributes: { name: "Employer Ltd", type: "revenue", active: true, include_net_worth: false },
    },
  ];

  const groups: Array<Resource<TransactionGroup>> = [
    {
      id: "exp-included",
      type: "transactions",
      attributes: {
        transactions: [
          {
            type: "withdrawal",
            date: "2026-11-22T12:00:00+03:00",
            amount: "15.500",
            description: "Groceries",
            source_id: "1",
            source_name: "Khaleeji Bank",
            destination_id: "50",
            destination_name: "Lulu Hypermarket",
          },
        ],
      },
    },
    {
      id: "inc-included",
      type: "transactions",
      attributes: {
        transactions: [
          {
            type: "deposit",
            date: "2026-11-25T09:00:00+03:00",
            amount: "1200.000",
            description: "Salary",
            source_id: "60",
            source_name: "Employer Ltd",
            destination_id: "1",
            destination_name: "Khaleeji Bank",
          },
        ],
      },
    },
    {
      id: "exp-excluded-vault",
      type: "transactions",
      attributes: {
        transactions: [
          {
            type: "withdrawal",
            date: "2026-11-20T12:00:00+03:00",
            amount: "50.000",
            description: "Hidden spend",
            source_id: "2",
            source_name: "Secret Vault",
            destination_id: "50",
            destination_name: "Lulu Hypermarket",
          },
        ],
      },
    },
    {
      id: "transfer-both-excluded",
      type: "transactions",
      attributes: {
        transactions: [
          {
            type: "transfer",
            date: "2026-11-19T12:00:00+03:00",
            amount: "100.000",
            description: "Vault move",
            source_id: "2",
            destination_id: "3",
          },
        ],
      },
    },
    {
      id: "transfer-one-included",
      type: "transactions",
      attributes: {
        transactions: [
          {
            type: "transfer",
            date: "2026-11-18T12:00:00+03:00",
            amount: "25.000",
            description: "Fund vault",
            source_id: "1",
            destination_id: "2",
          },
        ],
      },
    },
  ];

  it("keeps expenses and deposits on included asset accounts even though merchant/employer have include_net_worth=false", () => {
    const kept = filterGroupsForAccountScope(groups, accounts, "all_stats").map((g) => g.id);
    expect(kept).toEqual(["exp-included", "inc-included", "transfer-one-included"]);
  });

  it("keeps all transactions when accountFilter is 'all'", () => {
    const kept = filterGroupsForAccountScope(groups, accounts, "all").map((g) => g.id);
    expect(kept).toHaveLength(5);
  });
});

describe("resolveTransactionsFetchPlan & inclusive boundary dates", () => {
  it("uses direct inclusive /transactions endpoint for standard period and type/account browsing", () => {
    const plan = resolveTransactionsFetchPlan(
      { ...EMPTY_FILTERS, type: "withdrawal" },
      { startDate: "2026-11-01", endDate: "2026-11-30", accountFilter: "all_stats" },
    );
    expect(plan).toEqual({
      mode: "direct",
      accountId: undefined,
      start: "2026-11-01",
      end: "2026-11-30",
      type: "withdrawal",
    });
  });

  it("pads date_after (-1d) and date_before (+1d) when search endpoint is required so Nov 1 and Nov 30 are included", () => {
    expect(shiftIsoDateByDays("2026-11-01", -1)).toBe("2026-10-31");
    expect(shiftIsoDateByDays("2026-11-30", 1)).toBe("2026-12-01");

    const plan = resolveTransactionsFetchPlan(
      { ...EMPTY_FILTERS, category: "Petrol" },
      { startDate: "2026-11-01", endDate: "2026-11-30" },
    );
    expect(plan).toEqual({
      mode: "search",
      query: "category_is:Petrol date_after:2026-10-31 date_before:2026-12-01",
      inclusiveStart: "2026-11-01",
      inclusiveEnd: "2026-11-30",
    });
  });
});

describe("computeTransactionsOverview multi-currency & daily grouping", () => {
  it("converts foreign splits to primary currency, separates transfers from cashflow, and identifies top category/payee", () => {
    const groups: Array<Resource<TransactionGroup>> = [
      {
        id: "g1",
        type: "transactions",
        attributes: {
          transactions: [
            {
              type: "withdrawal",
              date: "2026-11-23T14:15:00+03:00",
              amount: "100.00",
              currency_code: "USD",
              description: "Hotel",
              category_name: "Travelling",
              destination_name: "Hilton",
              source_id: "1",
            },
          ],
        },
      },
      {
        id: "g2",
        type: "transactions",
        attributes: {
          transactions: [
            {
              type: "transfer",
              date: "2026-11-22T08:11:00+03:00",
              amount: "10.000",
              currency_code: "BHD",
              description: "Transfer to ila White",
              source_id: "1",
              destination_id: "2",
            },
          ],
        },
      },
    ];

    const overview = computeTransactionsOverview({
      groups,
      summaryCurrencyCode: "BHD",
      primaryCode: "BHD",
      ratesToPrimary: {
        USD: { rate: new Decimal("0.377") },
      },
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      todayIso: "2026-11-28",
    });

    expect(overview.expenseSum.toFixed(3)).toBe("37.700");
    expect(overview.incomeSum.toFixed(3)).toBe("0.000");
    expect(overview.netCashflow.toFixed(3)).toBe("-37.700");
    expect(overview.transferVolume.toFixed(3)).toBe("10.000");
    expect(overview.transferCount).toBe(1);
    expect(overview.topCategory?.name).toBe("Travelling");
    expect(overview.topPayee?.name).toBe("Hilton");
    expect(overview.dailySections).toHaveLength(2);
    expect(overview.dailySections[1].cashflowCount).toBe(0);
    expect(overview.dailySections[1].transferCount).toBe(1);
  });
});

describe("Direct period formatting & stepped preset normalization", () => {
  it("formats full calendar months, full years, single days, and custom spans directly without redundant preset prefixes", () => {
    expect(formatDirectPeriodLabel("2026-12-01", "2026-12-31")).toBe("December 2026");
    expect(formatDirectPeriodLabel("2026-11-01", "2026-11-30")).toBe("November 2026");
    expect(formatDirectPeriodLabel("2026-01-01", "2026-12-31")).toBe("2026");
    expect(formatDirectPeriodLabel("2026-11-29", "2026-11-29")).toBe("Nov 29, 2026");
    expect(formatDirectPeriodLabel("2026-10-31", "2026-11-29")).toBe("Oct 31 – Nov 29, 2026");
    expect(formatDirectPeriodLabel("2025-12-15", "2026-01-14")).toBe("Dec 15, 2025 – Jan 14, 2026");
  });

  it("switches stepped future/past months out of 'this_month' and preserves exact calendar-month stepping", () => {
    // On Nov 29, 2026: Nov 2026 -> 'this_month', Oct 2026 -> 'last_month', Dec 2026 -> 'custom' (NOT 'this_month'!)
    expect(resolvePresetForDateRange("2026-11-01", "2026-11-30", "2026-11-29")).toBe("this_month");
    expect(resolvePresetForDateRange("2026-10-01", "2026-10-31", "2026-11-29")).toBe("last_month");
    expect(resolvePresetForDateRange("2026-12-01", "2026-12-31", "2026-11-29")).toBe("custom");

    // Stepping forward from custom Dec 2026 lands cleanly on Jan 2027, then Feb 2027 (28 days)
    const jan2027 = stepPeriod("custom", "2026-12-01", "2026-12-31", 1);
    expect(jan2027).toEqual({
      start: "2027-01-01",
      end: "2027-01-31",
      startDate: "2027-01-01",
      endDate: "2027-01-31",
    });
    const feb2027 = stepPeriod("custom", jan2027.start, jan2027.end, 1);
    expect(feb2027).toEqual({
      start: "2027-02-01",
      end: "2027-02-28",
      startDate: "2027-02-01",
      endDate: "2027-02-28",
    });

    // TransactionsClient uses DirectPeriodControl and never prints displayLabel + raw ISO dates side-by-side
    expect(TRANSACTIONS_CLIENT_SRC).toContain("DirectPeriodControl");
    expect(TRANSACTIONS_CLIENT_SRC).not.toContain("universalFilter.displayLabel");
  });
});

describe("Filter Workbench: scroll lock fix, sentinels, payee search, and sorting", () => {
  it("does not pass hidesChrome: true to inline transactions-filters escape dismiss (prevents scroll freeze)", () => {
    expect(TRANSACTIONS_CLIENT_SRC).toContain(
      'useEscapeDismiss(showFilters, () => setShowFilters(false), "transactions-filters")',
    );
    expect(TRANSACTIONS_CLIENT_SRC).not.toContain('"transactions-filters", { hidesChrome: true }');
  });

  it("maps uncategorized, unbudgeted, tag sentinels, and payee into Firefly search operators", () => {
    expect(
      buildSearchQuery({
        ...EMPTY_FILTERS,
        category: "__none__",
        budget: "__none__",
        tag: "__none__",
      }),
    ).toBe("has_no_category:true has_no_tag:true has_no_budget:true");

    expect(
      buildSearchQuery({
        ...EMPTY_FILTERS,
        type: "withdrawal",
        tag: "__any__",
        payee: "Talabat",
      }),
    ).toBe("type:withdrawal has_any_tag:true destination_is:Talabat");
  });

  it("sorts transaction groups by date_desc, date_asc, amount_desc, and amount_asc", () => {
    const g1: Resource<TransactionGroup> = {
      id: "1",
      type: "transactions",
      attributes: {
        transactions: [{ type: "withdrawal", date: "2026-11-20T10:00:00Z", amount: "25.000", description: "Medium" }],
      },
    };
    const g2: Resource<TransactionGroup> = {
      id: "2",
      type: "transactions",
      attributes: {
        transactions: [{ type: "withdrawal", date: "2026-11-25T10:00:00Z", amount: "10.000", description: "Small" }],
      },
    };
    const g3: Resource<TransactionGroup> = {
      id: "3",
      type: "transactions",
      attributes: {
        transactions: [{ type: "withdrawal", date: "2026-11-15T10:00:00Z", amount: "100.000", description: "Large" }],
      },
    };

    expect(sortTransactionGroups([g1, g2, g3], "date_desc").map((g) => g.id)).toEqual(["1", "2", "3"]);
    expect(sortTransactionGroups([g1, g2, g3], "date_asc").map((g) => g.id)).toEqual(["3", "1", "2"]);
    expect(sortTransactionGroups([g1, g2, g3], "amount_desc").map((g) => g.id)).toEqual(["3", "1", "2"]);
    expect(sortTransactionGroups([g1, g2, g3], "amount_asc").map((g) => g.id)).toEqual(["2", "1", "3"]);
  });
});
