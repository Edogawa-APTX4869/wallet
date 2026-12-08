"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Tag } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Budget, Category, Resource, TransactionGroup } from "@/lib/firefly/types";
import { resolveLinkedBudgetId } from "@/lib/category-budget-links";
import { buildBulkSplitPatch } from "@/lib/transaction-tools";
import { CategoryCascadeSelect } from "@/components/category-cascade";
import { Button, Field, ModalSheet, Select } from "@/components/ui";
import { useToast } from "@/components/providers";

export interface QuickAssignModalProps {
  group: Resource<TransactionGroup> | null;
  onClose: () => void;
  categories: Resource<Category>[];
  budgets: Resource<Budget>[];
  categoryBudgetMap?: Record<string, string> | null;
}

export function QuickAssignModal({
  group,
  onClose,
  categories,
  budgets,
  categoryBudgetMap,
}: QuickAssignModalProps) {
  const qc = useQueryClient();
  const toast = useToast();
  const first = group?.attributes.transactions[0];
  const isWithdrawal = first?.type === "withdrawal";

  const [category, setCategory] = useState(first?.category_name ?? "");
  const [budgetId, setBudgetId] = useState(first?.budget_id ? String(first.budget_id) : "");

  const activeBudgets = budgets.filter((b) => b.attributes.active !== false);

  const handleCategoryChange = (nextCat: string) => {
    setCategory(nextCat);
    if (isWithdrawal && !budgetId && nextCat && categoryBudgetMap) {
      const linked = resolveLinkedBudgetId({
        category: nextCat,
        map: categoryBudgetMap,
        activeBudgets,
      });
      if (linked) setBudgetId(linked);
    }
  };

  const saveMut = useMutation({
    mutationFn: async () => {
      if (!group) return;
      const patch = buildBulkSplitPatch(group, {
        ...(category !== (first?.category_name ?? "") ? { category_name: category } : {}),
        ...(isWithdrawal && budgetId !== String(first?.budget_id ?? "") ? { budget_id: budgetId } : {}),
      });
      return api.updateTransaction(group.id, patch);
    },
    onSuccess: () => {
      toast("Transaction updated", "success");
      qc.invalidateQueries({ queryKey: ["transactions"] });
      qc.invalidateQueries({ queryKey: ["budgets"] });
      qc.invalidateQueries({ queryKey: ["reports"] });
      onClose();
    },
    onError: (err) => toast((err as Error).message, "error"),
  });

  if (!group || !first) return null;

  return (
    <ModalSheet
      open={Boolean(group)}
      onClose={onClose}
      title={
        <div className="flex items-center gap-2">
          <Tag className="size-4 text-primary" aria-hidden />
          <span className="truncate">Quick Assign · {first.description}</span>
        </div>
      }
      subtitle="Assign category and budget in 2 clicks (auto-fills linked budget when available)"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!saveMut.isPending) saveMut.mutate();
        }}
        className="flex flex-col gap-4"
      >
        <Field label="Category">
          {() => (
            <CategoryCascadeSelect
              categories={categories}
              value={category}
              onChange={handleCategoryChange}
            />
          )}
        </Field>

        {isWithdrawal && (
          <Field label="Budget">
            {(id) => (
              <Select id={id} value={budgetId} onChange={(e) => setBudgetId(e.target.value)}>
                <option value="">No budget</option>
                {activeBudgets.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.attributes.name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={saveMut.isPending}>
            Save Assignment
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}
