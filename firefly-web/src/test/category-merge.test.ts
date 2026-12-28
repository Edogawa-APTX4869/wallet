import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Category, Resource, TransactionGroup } from "@/lib/firefly/types";
import {
  buildCategoryMergePatches,
  canMergeCategories,
  detectSimilarCategoryClusters,
  mergeCategories,
  migrateCategoryPrefsOnMerge,
} from "@/lib/category-merge";
import {
  filterActiveCategories,
  isCategoryUsed,
  sanitizeInactiveCategoryIds,
  toggleInactiveCategoryId,
} from "@/lib/category-status";

function makeCategory(
  id: string,
  name: string,
  opts?: { spent?: string; earned?: string },
): Resource<Category> {
  return {
    type: "categories",
    id,
    attributes: {
      name,
      spent: opts?.spent ? [{ currency_code: "BHD", sum: opts.spent }] : [],
      earned: opts?.earned ? [{ currency_code: "BHD", sum: opts.earned }] : [],
    },
  };
}

function makeGroup(
  id: string,
  splits: Array<{
    transaction_journal_id?: string;
    category_id?: string;
    category_name?: string;
  }>,
): Resource<TransactionGroup> {
  return {
    type: "transactions",
    id,
    attributes: {
      group_title: "",
      transactions: splits.map((s) => ({
        user: "1",
        transaction_journal_id: s.transaction_journal_id ?? "",
        type: "withdrawal",
        date: "2026-12-01T10:00:00+00:00",
        amount: "10.00",
        description: "Test",
        source_id: "1",
        source_name: "Checking",
        source_type: "Asset account",
        destination_id: "2",
        destination_name: "Store",
        destination_type: "Expense account",
        category_id: s.category_id,
        category_name: s.category_name,
      })),
    },
  };
}

describe("category-status helpers", () => {
  it("sanitizes inactive category IDs by trimming, dropping blanks, and deduplicating", () => {
    expect(sanitizeInactiveCategoryIds([" 1 ", "", "2", 1, null, "3", "2"])).toEqual(["1", "2", "3"]);
    expect(sanitizeInactiveCategoryIds("not-an-array")).toEqual([]);
  });

  it("detects used categories from spent or earned entries including small decimals", () => {
    expect(isCategoryUsed(makeCategory("1", "Unused"))).toBe(false);
    expect(isCategoryUsed(makeCategory("2", "Zero", { spent: "0.000", earned: "0" }))).toBe(false);
    expect(isCategoryUsed(makeCategory("3", "TinySpent", { spent: "-0.001" }))).toBe(true);
    expect(isCategoryUsed(makeCategory("4", "EarnedOnly", { earned: "12.50" }))).toBe(true);
  });

  it("filters inactive categories while keeping the currently assigned category visible", () => {
    const list = [
      makeCategory("1", "Food"),
      makeCategory("2", "Old Cat"),
      makeCategory("3", "Transport"),
    ];
    expect(filterActiveCategories(list, ["2"]).map((c) => c.id)).toEqual(["1", "3"]);
    expect(filterActiveCategories(list, ["2"], "old cat").map((c) => c.id)).toEqual(["1", "2", "3"]);
  });

  it("toggles active/inactive state cleanly without duplicates", () => {
    expect(toggleInactiveCategoryId(["1"], "2", false)).toEqual(["1", "2"]);
    expect(toggleInactiveCategoryId(["1", "2"], "2", false)).toEqual(["1", "2"]);
    expect(toggleInactiveCategoryId(["1", "2"], "1", true)).toEqual(["2"]);
  });
});

describe("category-merge helpers", () => {
  it("validates source and target categories", () => {
    expect(canMergeCategories({ id: "1", name: "Food" }, { id: "1", name: "Food" }).ok).toBe(false);
    expect(canMergeCategories({ id: "", name: "Food" }, { id: "2", name: "Groceries" }).ok).toBe(false);
    expect(canMergeCategories({ id: "1", name: " " }, { id: "2", name: "Groceries" }).ok).toBe(false);
    expect(canMergeCategories({ id: "1", name: "Food" }, { id: "2", name: "Groceries" }).ok).toBe(true);
  });

  it("builds split patches matching by id or case-insensitive name and skips unrelated/journal-less splits", () => {
    const groups = [
      makeGroup("g1", [
        { transaction_journal_id: "j1", category_id: "10", category_name: "Dining" },
        { transaction_journal_id: "j2", category_id: "99", category_name: "Other" },
        { transaction_journal_id: "", category_id: "10", category_name: "Dining" },
      ]),
      makeGroup("g2", [
        { transaction_journal_id: "j3", category_name: "  dining " },
      ]),
    ];

    const patches = buildCategoryMergePatches(
      groups,
      { id: "10", name: "Dining" },
      { id: "20", name: "Food: Dining Out" },
    );

    expect([...patches.entries()]).toEqual([
      ["g1", [{ transaction_journal_id: "j1", category_id: "20", category_name: "Food: Dining Out" }]],
      ["g2", [{ transaction_journal_id: "j3", category_id: "20", category_name: "Food: Dining Out" }]],
    ]);
  });

  it("clusters similar category names across separators", () => {
    const cats = [
      makeCategory("1", "Food: Dining"),
      makeCategory("2", "Food: Dining Out"),
      makeCategory("3", "Transport: Fuel"),
      makeCategory("4", "Utilities"),
    ];
    const clusters = detectSimilarCategoryClusters(cats);
    expect(clusters.length).toBe(1);
    expect(clusters[0].map((c) => c.id)).toEqual(["1", "2"]);
  });

  it("migrates companion budget links and inactive IDs appropriately", () => {
    const migrated = migrateCategoryPrefsOnMerge({
      source: { id: "1", name: "Dining" },
      target: { id: "2", name: "Food: Dining Out" },
      deletedSource: true,
      categoryBudgetMap: { Dining: "b1", Rent: "b2" },
      inactiveCategoryIds: ["1", "3"],
    });
    expect(migrated.nextBudgetMap).toEqual({ Rent: "b2", "Food: Dining Out": "b1" });
    expect(migrated.nextInactiveIds).toEqual(["3"]);
    expect(migrated.budgetChanged).toBe(true);
    expect(migrated.inactiveChanged).toBe(true);

    // Does not overwrite target's existing budget link
    const keepTarget = migrateCategoryPrefsOnMerge({
      source: { id: "1", name: "Dining" },
      target: { id: "2", name: "Food: Dining Out" },
      deletedSource: false,
      categoryBudgetMap: { Dining: "b1", "Food: Dining Out": "b9" },
      inactiveCategoryIds: ["1"],
    });
    expect(keepTarget.nextBudgetMap).toEqual({ Dining: "b1", "Food: Dining Out": "b9" });
    expect(keepTarget.nextInactiveIds).toEqual(["1"]);
    expect(keepTarget.budgetChanged).toBe(false);
    expect(keepTarget.inactiveChanged).toBe(false);
  });

  it("runs merge skipping rules/webhooks and deletes source only when complete and zero failures", async () => {
    const updateTransaction = vi.fn().mockResolvedValue({});
    const deleteCategory = vi.fn().mockResolvedValue({});
    const progress = vi.fn();

    const groups = [
      makeGroup("g1", [{ transaction_journal_id: "j1", category_id: "1", category_name: "A" }]),
      makeGroup("g2", [{ transaction_journal_id: "j2", category_id: "1", category_name: "A" }]),
    ];

    const okResult = await mergeCategories(
      {
        allCategoryTransactions: async () => ({ groups, complete: true }),
        updateTransaction,
        deleteCategory,
      },
      { id: "1", name: "A" },
      { id: "2", name: "B" },
      { deleteSource: true, onProgress: progress },
    );

    expect(okResult).toEqual({ moved: 2, failed: 0, complete: true, deletedSource: true });
    expect(updateTransaction).toHaveBeenCalledWith(
      "g1",
      [{ transaction_journal_id: "j1", category_id: "2", category_name: "B" }],
      undefined,
      { applyRules: false, fireWebhooks: false },
    );
    expect(deleteCategory).toHaveBeenCalledWith("1");
    expect(progress).toHaveBeenLastCalledWith(2, 2);

    // Truncated list must NOT delete source
    const deleteCategoryTrunc = vi.fn();
    const truncResult = await mergeCategories(
      {
        allCategoryTransactions: async () => ({ groups, complete: false }),
        updateTransaction: vi.fn().mockResolvedValue({}),
        deleteCategory: deleteCategoryTrunc,
      },
      { id: "1", name: "A" },
      { id: "2", name: "B" },
      { deleteSource: true },
    );
    expect(truncResult.deletedSource).toBe(false);
    expect(deleteCategoryTrunc).not.toHaveBeenCalled();

    // Failed update must NOT delete source
    const deleteCategoryFail = vi.fn();
    const failResult = await mergeCategories(
      {
        allCategoryTransactions: async () => ({ groups, complete: true }),
        updateTransaction: vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({}),
        deleteCategory: deleteCategoryFail,
      },
      { id: "1", name: "A" },
      { id: "2", name: "B" },
      { deleteSource: true },
    );
    expect(failResult).toEqual({ moved: 1, failed: 1, complete: true, deletedSource: false });
    expect(deleteCategoryFail).not.toHaveBeenCalled();
  });
});

describe("Categories screen integration contract", () => {
  it("removes the month picker and wires merge + used/unused conditional controls", () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), "src/app/(app)/categories/categories-client.tsx"),
      "utf8",
    );
    expect(src).not.toContain("DirectPeriodControl");
    expect(src).toContain("MergeCategoriesModal");
    expect(src).toContain("isCategoryUsed(");
    expect(src).toContain("ALL_TIME_START");
    const match = src.match(/ALL_TIME_START\s*=\s*"(\d{4}-\d{2}-\d{2})"/);
    expect(match?.[1]).toBeDefined();
    expect(match![1] > "1970-01-02").toBe(true);
    expect(src).toContain("err.status === 422");
    expect(src).toContain("toggleActiveMut");
    expect(src).toContain("api.categoryTransactions(");
  });
});
