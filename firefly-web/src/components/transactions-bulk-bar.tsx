"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FolderTree, Tag, Trash2, X } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Resource, TransactionGroup } from "@/lib/firefly/types";
import { buildBulkSplitPatch, type BulkPatch } from "@/lib/transaction-tools";
import { useToast } from "@/components/providers";
import { Button } from "@/components/ui";

type Mode = null | "category" | "tag";

export function TransactionsBulkBar({
  selected,
  categories,
  onClear,
}: {
  selected: Resource<TransactionGroup>[];
  categories: string[];
  onClear: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [mode, setMode] = useState<Mode>(null);
  const [value, setValue] = useState("");

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["transactions"] });
    qc.invalidateQueries({ queryKey: ["accounts"] });
    qc.invalidateQueries({ queryKey: ["dashboard"] });
    qc.invalidateQueries({ queryKey: ["budgets"] });
  };

  const updateMut = useMutation({
    mutationFn: async (patch: BulkPatch) => {
      let failed = 0;
      for (const g of selected) {
        try {
          await api.updateTransaction(g.id, buildBulkSplitPatch(g, patch));
        } catch {
          failed++;
        }
      }
      return failed;
    },
    onSuccess: (failed) => {
      toast(
        failed ? `Updated ${selected.length - failed}, ${failed} failed` : `Updated ${selected.length} transactions`,
        failed ? "error" : "success",
      );
      setMode(null);
      setValue("");
      refresh();
      onClear();
    },
  });

  const deleteMut = useMutation({
    mutationFn: async () => {
      let failed = 0;
      for (const g of selected) {
        try {
          await api.deleteTransaction(g.id);
        } catch {
          failed++;
        }
      }
      return failed;
    },
    onSuccess: (failed) => {
      toast(failed ? `Deleted with ${failed} failures` : `Deleted ${selected.length} transactions`, failed ? "error" : "info");
      refresh();
      onClear();
    },
  });

  const busy = updateMut.isPending || deleteMut.isPending;
  const count = selected.length;

  const apply = () => {
    const v = value.trim();
    if (!v || !count) return;
    updateMut.mutate(mode === "category" ? { category_name: v } : { addTag: v });
  };

  return (
    <div className="fixed inset-x-3 bottom-[calc(5.5rem+env(safe-area-inset-bottom))] z-40 mx-auto flex max-w-3xl flex-col gap-2 rounded-2xl border border-border bg-surface p-3 shadow-xl md:bottom-6">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">{count} selected</span>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="secondary" disabled={!count || busy} onClick={() => setMode(mode === "category" ? null : "category")}>
            <FolderTree className="size-4" aria-hidden /> Category
          </Button>
          <Button size="sm" variant="secondary" disabled={!count || busy} onClick={() => setMode(mode === "tag" ? null : "tag")}>
            <Tag className="size-4" aria-hidden /> Add tag
          </Button>
          <Button
            size="sm"
            variant="danger"
            disabled={!count || busy}
            loading={deleteMut.isPending}
            onClick={() => {
              if (window.confirm(`Delete ${count} transactions? This cannot be undone.`)) deleteMut.mutate();
            }}
          >
            <Trash2 className="size-4" aria-hidden /> Delete
          </Button>
          <Button size="sm" variant="ghost" onClick={onClear} aria-label="Exit selection">
            <X className="size-4" aria-hidden />
          </Button>
        </div>
      </div>
      {mode && (
        <div className="flex items-center gap-2">
          <input
            list={mode === "category" ? "bulk-category-options" : undefined}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && apply()}
            placeholder={mode === "category" ? "Category name" : "Tag name"}
            aria-label={mode === "category" ? "Category name" : "Tag name"}
            className="h-11 flex-1 rounded-xl border border-border bg-surface-2 px-3 text-base"
            autoFocus
          />
          <datalist id="bulk-category-options">
            {categories.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
          <Button size="sm" onClick={apply} loading={updateMut.isPending} disabled={!value.trim()}>
            Apply
          </Button>
        </div>
      )}
    </div>
  );
}
