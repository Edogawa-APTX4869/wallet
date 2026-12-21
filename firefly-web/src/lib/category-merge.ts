import type { Category, Resource, TransactionGroup, TransactionSplit } from "@/lib/firefly/types";
import { sanitizeCategoryBudgetMap } from "@/lib/category-budget-links";
import { sanitizeInactiveCategoryIds } from "@/lib/category-status";
import { nameSimilarity } from "@/lib/payee-merge";

export interface CategoryRef {
  id: string;
  name: string;
}

export interface CategoryMergeResult {
  moved: number;
  failed: number;
  complete: boolean;
  deletedSource: boolean;
}

/** Validate that two categories can be merged safely. */
export function canMergeCategories(
  source: CategoryRef,
  target: CategoryRef,
): { ok: boolean; reason?: string } {
  if (!source.id || !target.id) {
    return { ok: false, reason: "Select both a source and target category." };
  }
  if (source.id === target.id) {
    return { ok: false, reason: "Choose two different categories." };
  }
  if (!source.name.trim() || !target.name.trim()) {
    return { ok: false, reason: "Category names must not be empty." };
  }
  return { ok: true };
}

function splitMatchesCategory(split: TransactionSplit, source: CategoryRef): boolean {
  if (split.category_id !== undefined && split.category_id !== null && String(split.category_id) === source.id) {
    return true;
  }
  const splitName = (split.category_name ?? "").trim().toLowerCase();
  const srcName = source.name.trim().toLowerCase();
  return Boolean(splitName && srcName && splitName === srcName);
}

/** Group id -> split patches (only splits referencing the source category). */
export function buildCategoryMergePatches(
  groups: Array<Pick<Resource<TransactionGroup>, "id" | "attributes">>,
  source: CategoryRef,
  target: CategoryRef,
): Map<string, Array<Record<string, string>>> {
  const out = new Map<string, Array<Record<string, string>>>();
  for (const g of groups) {
    for (const t of g.attributes.transactions as TransactionSplit[]) {
      if (!t.transaction_journal_id || !splitMatchesCategory(t, source)) continue;
      const patch: Record<string, string> = {
        transaction_journal_id: t.transaction_journal_id,
        category_id: target.id,
        category_name: target.name,
      };
      const list = out.get(g.id) ?? [];
      list.push(patch);
      out.set(g.id, list);
    }
  }
  return out;
}

const stripSeparators = (s: string) =>
  s
    .replace(/\s*(?::|\/|>|›|→)\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Clusters of categories with similar names (e.g. "Food: Dining" vs "Food: Dining Out"). */
export function detectSimilarCategoryClusters(
  categories: Array<Pick<Resource<Category>, "id" | "attributes">>,
  threshold = 0.78,
): CategoryRef[][] {
  const refs: CategoryRef[] = categories.map((c) => ({
    id: c.id,
    name: c.attributes.name,
  }));
  const used = new Set<string>();
  const clusters: CategoryRef[][] = [];

  for (let i = 0; i < refs.length; i++) {
    if (used.has(refs[i].id)) continue;
    const baseName = stripSeparators(refs[i].name);
    const group = [refs[i]];
    for (let j = i + 1; j < refs.length; j++) {
      if (used.has(refs[j].id)) continue;
      const candidateName = stripSeparators(refs[j].name);
      if (nameSimilarity(baseName, candidateName) >= threshold) {
        group.push(refs[j]);
      }
    }
    if (group.length > 1) {
      group.forEach((g) => used.add(g.id));
      clusters.push(group);
    }
  }

  return clusters;
}

/**
 * Migrate companion category->budget links and inactive category IDs after a merge.
 * Preserves the source's budget link on the target if the target does not already have one,
 * and cleans up the source entries when the source category was deleted.
 */
export function migrateCategoryPrefsOnMerge(params: {
  source: CategoryRef;
  target: CategoryRef;
  deletedSource: boolean;
  categoryBudgetMap?: Record<string, string> | null;
  inactiveCategoryIds?: string[] | null;
}): {
  nextBudgetMap: Record<string, string>;
  nextInactiveIds: string[];
  budgetChanged: boolean;
  inactiveChanged: boolean;
} {
  const cleanMap = sanitizeCategoryBudgetMap(params.categoryBudgetMap);
  const srcLower = params.source.name.trim().toLowerCase();
  const tgtLower = params.target.name.trim().toLowerCase();

  let sourceBudgetId = "";
  let targetHasBudget = false;
  const nextBudgetMap: Record<string, string> = {};
  let budgetChanged = false;

  for (const [key, value] of Object.entries(cleanMap)) {
    const keyLower = key.trim().toLowerCase();
    if (keyLower === srcLower) {
      sourceBudgetId = value;
      if (params.deletedSource) {
        budgetChanged = true;
        continue;
      }
    }
    if (keyLower === tgtLower) {
      targetHasBudget = true;
    }
    nextBudgetMap[key] = value;
  }

  if (sourceBudgetId && !targetHasBudget) {
    nextBudgetMap[params.target.name] = sourceBudgetId;
    budgetChanged = true;
  }

  const cleanInactive = sanitizeInactiveCategoryIds(params.inactiveCategoryIds);
  const nextInactiveIds = params.deletedSource
    ? cleanInactive.filter((id) => id !== params.source.id)
    : cleanInactive;
  const inactiveChanged = nextInactiveIds.length !== cleanInactive.length;

  return { nextBudgetMap, nextInactiveIds, budgetChanged, inactiveChanged };
}

/** Runs a category merge. The source is deleted only if every page was read and every update succeeded. */
export async function mergeCategories(
  deps: {
    allCategoryTransactions: (id: string) => Promise<{ groups: Resource<TransactionGroup>[]; complete: boolean }>;
    updateTransaction: (
      id: string,
      splits: Array<Record<string, string>>,
      title: undefined,
      opts: { applyRules: boolean; fireWebhooks: boolean },
    ) => Promise<unknown>;
    deleteCategory: (id: string) => Promise<unknown>;
  },
  source: CategoryRef,
  target: CategoryRef,
  opts: { deleteSource: boolean; onProgress?: (done: number, total: number) => void },
): Promise<CategoryMergeResult> {
  const check = canMergeCategories(source, target);
  if (!check.ok) throw new Error(check.reason);

  const { groups, complete } = await deps.allCategoryTransactions(source.id);
  const patches = buildCategoryMergePatches(groups, source, target);

  let moved = 0;
  let failed = 0;
  let done = 0;
  for (const [groupId, splits] of patches) {
    try {
      await deps.updateTransaction(groupId, splits, undefined, { applyRules: false, fireWebhooks: false });
      moved += splits.length;
    } catch {
      failed += splits.length;
    }
    opts.onProgress?.(++done, patches.size);
  }

  let deletedSource = false;
  if (opts.deleteSource && complete && failed === 0) {
    await deps.deleteCategory(source.id);
    deletedSource = true;
  }

  return { moved, failed, complete, deletedSource };
}
