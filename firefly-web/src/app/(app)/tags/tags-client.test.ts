import { describe, expect, it } from "vitest";
import Decimal from "decimal.js";
import type { Resource, TransactionGroup } from "@/lib/firefly/types";
import {
  buildTaggedTransactionsQuery,
  buildTagTree,
  EMPTY_TAG_INNER_FILTERS,
  parseTagName,
  splitMatchesTag,
  summarizeTagTransactions,
} from "./tags-client";

function mockTxGroup(
  id: string,
  splits: TransactionGroup["transactions"],
): Resource<TransactionGroup> {
  return {
    id,
    type: "transactions",
    attributes: {
      group_title: null,
      transactions: splits,
    },
  };
}

describe("TagsClient pure helpers & Firefly tag ledger sums", () => {
  it("parses hierarchical tags and builds parent -> sub-tag trees", () => {
    expect(parseTagName("Winter2026")).toEqual({ parent: "Winter2026", sub: "" });
    expect(parseTagName("Kuwait: Flights")).toEqual({ parent: "Kuwait", sub: "Flights" });

    const tree = buildTagTree([
      { id: "1", type: "tags", attributes: { tag: "Kuwait" } },
      { id: "2", type: "tags", attributes: { tag: "Kuwait: Hotel" } },
      { id: "3", type: "tags", attributes: { tag: "Winter2026" } },
    ]);
    expect(tree).toHaveLength(2);
    expect(tree[0]?.parent).toBe("Kuwait");
    expect(tree[0]?.subtags).toHaveLength(1);
    expect(tree[0]?.subtags[0]?.sub).toBe("Hotel");
  });

  it("builds inclusive search query with shifted boundary dates", () => {
    expect(buildTaggedTransactionsQuery()).toBe("has_any_tag:true");
    expect(buildTaggedTransactionsQuery("2026-11-01", "2026-11-30")).toBe(
      "has_any_tag:true date_after:2026-10-31 date_before:2026-12-01",
    );
  });

  it("matches exact tags and rolls up sub-tags for parent tag summaries", () => {
    expect(splitMatchesTag(["Kuwait", "Winter2026"], "Winter2026", true)).toBe(true);
    expect(splitMatchesTag(["Trip: Flights"], "Trip", true)).toBe(true);
    expect(splitMatchesTag(["Trip: Flights"], "Trip", false)).toBe(false);
    expect(splitMatchesTag(["Trip: Flights"], "Trip: Flights", false)).toBe(true);
  });

  it("reproduces Firefly III tags/show sums (-208.406 BHD across 4 travel expenses) and breakdowns", () => {
    const groups: Array<Resource<TransactionGroup>> = [
      mockTxGroup("g1", [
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
          budget_name: "Travelling",
          tags: ["Winter2026"],
        },
      ]),
      mockTxGroup("g2", [
        {
          type: "withdrawal",
          date: "2026-11-28T13:00:00+03:00",
          amount: "17.195",
          currency_code: "BHD",
          description: "AJET",
          source_id: "25",
          source_name: "ila White",
          destination_name: "AJET",
          category_name: "Entertainment: Travel & Vacation",
          budget_name: "Travelling",
          tags: ["Winter2026"],
        },
      ]),
      mockTxGroup("g3", [
        {
          type: "withdrawal",
          date: "2026-11-27T11:00:00+03:00",
          amount: "8.500",
          currency_code: "BHD",
          description: "Travel Bag",
          source_id: "12",
          source_name: "Salary Account",
          destination_name: "Other",
          category_name: "Entertainment: Travel & Vacation",
          budget_name: "Travelling",
          tags: ["Winter2026"],
        },
      ]),
      mockTxGroup("g4", [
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
          budget_name: "Travelling",
          tags: ["Winter2026", "Kuwait"],
        },
      ]),
    ];

    const summary = summarizeTagTransactions({
      groups,
      targetTag: "Winter2026",
      includeSubtags: true,
      primaryCode: "BHD",
    });

    expect(summary.totalCount).toBe(4);
    expect(summary.withdrawalCount).toBe(4);
    expect(summary.withdrawalSum.toFixed(3)).toBe("208.406");
    expect(summary.sumExcludingTransfers.toFixed(3)).toBe("-208.406");
    expect(summary.sumAll.toFixed(3)).toBe("-208.406");
    expect(summary.latestDate).toBe("2026-11-28");

    // Breakdown by account: ila White (64.851 + 17.195 + 117.860 = 199.906) & Salary Account (8.500)
    expect(summary.byAccount[0]?.name).toBe("ila White");
    expect(summary.byAccount[0]?.amount.toFixed(3)).toBe("199.906");
    expect(summary.byAccount[1]?.name).toBe("Salary Account");
    expect(summary.byAccount[1]?.amount.toFixed(3)).toBe("8.500");

    // Inner filter by account "Salary Account" narrows to Travel Bag (-8.500)
    const salaryOnly = summarizeTagTransactions({
      groups,
      targetTag: "Winter2026",
      includeSubtags: true,
      primaryCode: "BHD",
      innerFilters: { ...EMPTY_TAG_INNER_FILTERS, account: "Salary Account" },
    });
    expect(salaryOnly.totalCount).toBe(1);
    expect(salaryOnly.sumExcludingTransfers.toFixed(3)).toBe("-8.500");
  });

  it("converts foreign-currency tagged splits using foreign_amount or FX rates", () => {
    const groups = [
      mockTxGroup("fx-1", [
        {
          type: "withdrawal",
          date: "2026-11-26T10:00:00+03:00",
          amount: "100.00",
          currency_code: "USD",
          description: "Hotel deposit",
          source_name: "ila Bank - USD",
          destination_name: "Hotel",
          tags: ["Kuwait"],
        },
      ]),
    ];

    const summary = summarizeTagTransactions({
      groups,
      targetTag: "Kuwait",
      primaryCode: "BHD",
      ratesToPrimary: { USD: { rate: new Decimal("0.377") } },
    });

    expect(summary.withdrawalSum.toFixed(3)).toBe("37.700");
    expect(summary.sumExcludingTransfers.toFixed(3)).toBe("-37.700");
  });
});
