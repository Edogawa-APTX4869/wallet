import { describe, expect, it } from "vitest";
import { extractAmountAndCurrency } from "@/lib/ai-ramble-parser";
import {
  filterCurrencies,
  invertRate,
  latestRateToPrimary,
  planAddCurrency,
  ratePreview,
  sortAndFilterRates,
  sortCurrencies,
  swapPair,
} from "@/lib/currency-settings";
import {
  buildPayeeMergePatches,
  canMergePayees,
  detectSimilarPayeeClusters,
  mergePayees,
  nameSimilarity,
} from "@/lib/payee-merge";

const cur = (code: string, enabled = true, extra = {}) => ({ attributes: { code, name: code, symbol: code, enabled, ...extra } });

describe("amount extraction", () => {
  it("ignores card digits and balances", () => {
    expect(extractAmountAndCurrency("Card ending 4821 charged BHD 6.750", "BHD")?.amount).toBe("6.750");
    expect(extractAmountAndCurrency("Spent 5.000 BHD. Avail Bal 120.000 BHD", "BHD")?.amount).toBe("5.000");
  });
  it("prefers currency-attached number over quantity", () => {
    expect(extractAmountAndCurrency("2 coffees 3.500 BHD", "BHD")?.amount).toBe("3.500");
  });
});

describe("currency settings", () => {
  it("sorts primary, enabled, disabled", () => {
    const out = sortCurrencies([cur("ZAR", false), cur("USD"), cur("BHD"), cur("AED")], "BHD").map((c) => c.attributes.code);
    expect(out).toEqual(["BHD", "AED", "USD", "ZAR"]);
  });
  it("filters enabled by default but searches everything", () => {
    const list = [cur("ZAR", false), cur("USD")];
    expect(filterCurrencies(list, "", true)).toHaveLength(1);
    expect(filterCurrencies(list, "zar", true)).toHaveLength(1);
  });
  it("enables seeded currencies instead of creating", () => {
    expect(planAddCurrency([cur("EUR", false)], "eur").kind).toBe("enable");
    expect(planAddCurrency([cur("EUR")], "EUR").kind).toBe("exists");
    expect(planAddCurrency([], "EUR").kind).toBe("create");
  });
  it("inverts and swaps rates", () => {
    expect(invertRate("0.376")).toBe("2.6595745");
    expect(invertRate("0")).toBeNull();
    expect(swapPair("USD", "BHD", "0.5")).toEqual({ from: "BHD", to: "USD", rate: "2" });
    expect(ratePreview("USD", "BHD", "0.376")).toContain("100 USD = 37.6 BHD");
  });
  it("sorts rates newest first and finds latest to primary", () => {
    const rates = [
      { id: "1", attributes: { from: "USD", to: "BHD", rate: "0.37", date: "2026-01-01" } },
      { id: "2", attributes: { from: "USD", to: "BHD", rate: "0.376", date: "2026-02-01" } },
      { id: "3", attributes: { from: "BHD", to: "EUR", rate: "2.5", date: "2026-02-01" } },
    ];
    expect(sortAndFilterRates([...rates])[0].id).not.toBe("1");
    expect(latestRateToPrimary(rates, "USD", "BHD")?.rate).toBe("0.376");
    expect(latestRateToPrimary(rates, "EUR", "BHD")).toEqual({ rate: "0.4", inverted: true });
    expect(latestRateToPrimary(rates, "JPY", "BHD")).toBeNull();
  });
});

describe("payee merge", () => {
  const acc = (id: string, name: string, type = "expense") => ({ id, attributes: { name, type } }) as never;
  it("only merges same-type payees", () => {
    expect(canMergePayees({ id: "1", name: "A", type: "expense" }, { id: "2", name: "B", type: "revenue" }).ok).toBe(false);
    expect(canMergePayees({ id: "1", name: "A", type: "expense" }, { id: "1", name: "A", type: "expense" }).ok).toBe(false);
    expect(canMergePayees({ id: "1", name: "A", type: "expense" }, { id: "2", name: "B", type: "expense" }).ok).toBe(true);
  });
  it("clusters similar names", () => {
    expect(nameSimilarity("Carrefour", "CARREFOUR Hyper")).toBeGreaterThan(0.8);
    const c = detectSimilarPayeeClusters([acc("1", "Carrefour"), acc("2", "Carrefour Hyper"), acc("3", "Talabat")]);
    expect(c).toHaveLength(1);
    expect(c[0].map((p) => p.id)).toEqual(["1", "2"]);
  });
  const groups = [
    { id: "g1", attributes: { transactions: [{ transaction_journal_id: "j1", destination_id: "10" }, { transaction_journal_id: "j2", destination_id: "99" }] } },
    { id: "g2", attributes: { transactions: [{ transaction_journal_id: "j3", destination_id: "10" }] } },
  ] as never;
  it("patches only splits pointing at the source", () => {
    const p = buildPayeeMergePatches(groups, "10", { id: "20" }, "expense");
    expect(p.get("g1")).toEqual([{ transaction_journal_id: "j1", destination_id: "20" }]);
    expect(p.size).toBe(2);
  });
  it("deletes the source only when complete and nothing failed", async () => {
    const mk = (complete: boolean, fail: boolean) => {
      const deleted: string[] = [];
      return {
        deleted,
        deps: {
          allAccountTransactions: async () => ({ groups: groups as never, complete }),
          updateTransaction: async (id: string) => {
            if (fail && id === "g2") throw new Error("x");
          },
          deleteAccount: async (id: string) => void deleted.push(id),
        },
      };
    };
    const src = { id: "10", name: "A", type: "expense" };
    const dst = { id: "20", name: "B", type: "expense" };
    const ok = mk(true, false);
    expect((await mergePayees(ok.deps, src, dst, { deleteSource: true })).deletedSource).toBe(true);
    const failed = mk(true, true);
    expect((await mergePayees(failed.deps, src, dst, { deleteSource: true })).deletedSource).toBe(false);
    const partial = mk(false, false);
    expect((await mergePayees(partial.deps, src, dst, { deleteSource: true })).deletedSource).toBe(false);
    expect(partial.deleted).toEqual([]);
  });
});

import { parseWithSmartHeuristics } from "@/lib/ai-ramble-parser";
import { buildBulkSplitPatch } from "@/lib/transaction-tools";

describe("AI merge / exchange-rate actions and bulk payee", () => {
  const ctx = {
    today: "2026-12-12",
    defaultCurrency: "BHD",
    defaultAccount: "Main",
    accounts: ["Main"],
    categories: [],
    budgets: [],
    tags: [],
  };
  it("parses merge and rate commands", () => {
    const m = parseWithSmartHeuristics({ ...ctx, text: "merge Carrefour Hyper into Carrefour" });
    expect(m[0]).toMatchObject({ action_type: "merge_payee", source_name: "Carrefour Hyper", destination_name: "Carrefour" });
    const r = parseWithSmartHeuristics({ ...ctx, text: "set exchange rate USD to BHD 0.376" });
    expect(r[0]).toMatchObject({ action_type: "exchange_rate", source_name: "USD", destination_name: "BHD", amount: "0.376" });
  });
  it("bulk payee patch touches withdrawals and deposits only", () => {
    const g = {
      id: "1",
      attributes: {
        transactions: [
          { transaction_journal_id: "a", type: "withdrawal" },
          { transaction_journal_id: "b", type: "deposit" },
          { transaction_journal_id: "c", type: "transfer" },
        ],
      },
    } as never;
    const p = buildBulkSplitPatch(g, { payee_name: "Shop" });
    expect(p[0].destination_name).toBe("Shop");
    expect(p[1].source_name).toBe("Shop");
    expect(p[2].destination_name).toBeUndefined();
  });
});
