"use client";

import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { GitMerge } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Category, Resource } from "@/lib/firefly/types";
import {
  canMergeCategories,
  detectSimilarCategoryClusters,
  mergeCategories,
  migrateCategoryPrefsOnMerge,
} from "@/lib/category-merge";
import { saveLocalCategoryBudgetMap } from "@/lib/category-budget-links";
import { saveLocalInactiveCategoryIds } from "@/lib/category-status";
import { companionFetch } from "@/lib/offline-sync";
import { Button, Field, ModalSheet, Select } from "@/components/ui";
import { useToast } from "@/components/providers";

function formatDisplay(name: string) {
  return name.replace(/\s*:\s*/g, " › ");
}

export function MergeCategoriesModal({
  open,
  onClose,
  categories,
  initialSourceId,
  categoryBudgetMap,
  inactiveCategoryIds,
  onMerged,
}: {
  open: boolean;
  onClose: () => void;
  categories: Array<Pick<Resource<Category>, "id" | "attributes">>;
  initialSourceId?: string;
  categoryBudgetMap?: Record<string, string> | null;
  inactiveCategoryIds?: string[] | null;
  onMerged?: (targetId: string, sourceDeleted: boolean) => void;
}) {
  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      title="Merge categories"
      subtitle="Move every transaction from one category into another."
    >
      {open && (
        <MergeCategoriesForm
          key={initialSourceId || "__none__"}
          onClose={onClose}
          categories={categories}
          initialSourceId={initialSourceId}
          categoryBudgetMap={categoryBudgetMap}
          inactiveCategoryIds={inactiveCategoryIds}
          onMerged={onMerged}
        />
      )}
    </ModalSheet>
  );
}

function MergeCategoriesForm({
  onClose,
  categories,
  initialSourceId,
  categoryBudgetMap,
  inactiveCategoryIds,
  onMerged,
}: {
  onClose: () => void;
  categories: Array<Pick<Resource<Category>, "id" | "attributes">>;
  initialSourceId?: string;
  categoryBudgetMap?: Record<string, string> | null;
  inactiveCategoryIds?: string[] | null;
  onMerged?: (targetId: string, sourceDeleted: boolean) => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();

  const inactiveSet = useMemo(
    () => new Set((inactiveCategoryIds ?? []).map((id) => String(id).trim())),
    [inactiveCategoryIds],
  );

  const items = useMemo(
    () =>
      categories
        .map((c) => ({ id: c.id, name: c.attributes.name, inactive: inactiveSet.has(String(c.id)) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [categories, inactiveSet],
  );

  const [sourceId, setSourceId] = useState(initialSourceId ?? "");
  const [targetId, setTargetId] = useState("");
  const [deleteSource, setDeleteSource] = useState(true);
  const [progress, setProgress] = useState("");

  const source = items.find((c) => c.id === sourceId);
  const targets = items.filter((c) => c.id !== sourceId);
  const target = items.find((c) => c.id === targetId);
  const clusters = useMemo(() => detectSimilarCategoryClusters(categories).slice(0, 5), [categories]);
  const check = source && target ? canMergeCategories(source, target) : { ok: false };

  const mergeMut = useMutation({
    mutationFn: async () => {
      if (!source || !target) throw new Error("Choose a source and a target category.");
      const result = await mergeCategories(
        {
          allCategoryTransactions: (id) => api.allCategoryTransactions(id),
          updateTransaction: (id, splits, title, opts) => api.updateTransaction(id, splits, title, opts),
          deleteCategory: (id) => api.deleteCategory(id),
        },
        source,
        target,
        {
          deleteSource,
          onProgress: (d, t) => setProgress(`Moving transactions… ${d}/${t}`),
        },
      );

      const migrated = migrateCategoryPrefsOnMerge({
        source,
        target,
        deletedSource: result.deletedSource,
        categoryBudgetMap,
        inactiveCategoryIds,
      });

      if (migrated.budgetChanged || migrated.inactiveChanged) {
        if (migrated.budgetChanged) saveLocalCategoryBudgetMap(migrated.nextBudgetMap);
        if (migrated.inactiveChanged) saveLocalInactiveCategoryIds(migrated.nextInactiveIds);
        try {
          await companionFetch("/api/companion/dashboard", {
            method: "PUT",
            label: "Migrate merged category settings",
            body: {
              ...(migrated.budgetChanged ? { categoryBudgetMap: migrated.nextBudgetMap } : {}),
              ...(migrated.inactiveChanged ? { inactiveCategoryIds: migrated.nextInactiveIds } : {}),
            },
          });
        } catch {
          // LocalStorage fallback already saved
        }
      }

      return result;
    },
    onSuccess: (r) => {
      setProgress("");
      const srcLabel = source ? formatDisplay(source.name) : "source";
      const tgtLabel = target ? formatDisplay(target.name) : "target";
      if (r.failed > 0 || !r.complete) {
        toast(
          `Moved ${r.moved} split(s); ${r.failed} failed${r.complete ? "" : " and the list was truncated"}. "${srcLabel}" was kept.`,
          "error",
        );
      } else {
        toast(
          `Moved ${r.moved} transaction split(s) to ${tgtLabel}${r.deletedSource ? ` and removed ${srcLabel}` : ""}`,
        );
      }
      for (const key of ["categories", "categories-list", "transactions", "dashboard", "reports", "budgets", "dashboard-prefs"]) {
        qc.invalidateQueries({ queryKey: [key] });
      }
      if (target) onMerged?.(target.id, r.deletedSource);
      onClose();
    },
    onError: (e) => {
      setProgress("");
      toast((e as Error).message, "error");
    },
  });

  return (
    <div className="flex flex-col gap-4">
      {clusters.length > 0 && !sourceId && (
        <div className="flex flex-col gap-1.5 rounded-xl bg-surface-2 p-3 text-xs">
          <p className="font-semibold text-fg">Possible duplicates</p>
          {clusters.map((c) => (
            <button
              key={c[0].id}
              type="button"
              data-compact-control="true"
              className="text-left text-primary hover:underline"
              onClick={() => {
                setSourceId(c[1].id);
                setTargetId(c[0].id);
              }}
            >
              {c.map((cat) => formatDisplay(cat.name)).join(" · ")}
            </button>
          ))}
        </div>
      )}

      <Field label="Merge (will be emptied)">
        {(id) => (
          <Select
            id={id}
            value={sourceId}
            onChange={(e) => {
              setSourceId(e.target.value);
              if (targetId === e.target.value) setTargetId("");
            }}
          >
            <option value="">Select category…</option>
            {items.map((c) => (
              <option key={c.id} value={c.id}>
                {formatDisplay(c.name)}
                {c.inactive ? " (inactive)" : ""}
              </option>
            ))}
          </Select>
        )}
      </Field>

      <Field label="Into (keeps all transactions)">
        {(id) => (
          <Select id={id} value={targetId} onChange={(e) => setTargetId(e.target.value)} disabled={!source}>
            <option value="">Select target category…</option>
            {targets.map((c) => (
              <option key={c.id} value={c.id}>
                {formatDisplay(c.name)}
                {c.inactive ? " (inactive)" : ""}
              </option>
            ))}
          </Select>
        )}
      </Field>

      <label className="flex items-center gap-2 text-xs text-muted">
        <input
          type="checkbox"
          checked={deleteSource}
          onChange={(e) => setDeleteSource(e.target.checked)}
        />
        Delete “{source ? formatDisplay(source.name) : "source"}” afterwards (only if every transaction moved successfully)
      </label>

      <p className="text-xs text-muted">
        Rules and webhooks are skipped during the merge so existing rules cannot revert it. Linked budget settings are migrated if the target has no budget set.
      </p>

      {progress && <p className="text-xs font-medium text-primary">{progress}</p>}

      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button disabled={!check.ok} loading={mergeMut.isPending} onClick={() => mergeMut.mutate()}>
          <GitMerge className="size-4" aria-hidden /> Merge
        </Button>
      </div>
    </div>
  );
}
