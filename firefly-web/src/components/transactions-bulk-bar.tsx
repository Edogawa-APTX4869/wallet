"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckCheck, FolderTree, PieChart, Store, Tag, Trash2, X } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Resource, TransactionGroup } from "@/lib/firefly/types";
import { buildBulkSplitPatch, type BulkPatch } from "@/lib/transaction-tools";
import { useToast } from "@/components/providers";
import { ConfirmSheet } from "@/components/action-sheets";
import { triggerNativeNotification } from "@/components/capacitor-bridge";
import { Button, Select } from "@/components/ui";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";

type Mode = null | "category" | "tag" | "budget" | "payee";

export function TransactionsBulkBar({
  selected,
  totalCount = selected.length,
  categories,
  budgets = [],
  onSelectAll,
  onClearSelection,
  onClear,
}: {
  selected: Resource<TransactionGroup>[];
  totalCount?: number;
  categories: string[];
  budgets?: Array<{ id: string; name: string }>;
  onSelectAll?: () => void;
  onClearSelection?: () => void;
  onClear: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [mode, setMode] = useState<Mode>(null);
  const [value, setValue] = useState("");
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  useEscapeDismiss(
    selected.length > 0 && !confirmDeleteOpen,
    () => {
      if (mode) setMode(null);
      else onClear();
    },
    "transactions-bulk-bar",
  );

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
          await api.updateTransaction(
            g.id,
            buildBulkSplitPatch(g, patch),
            undefined,
            patch.payee_name ? { applyRules: false, fireWebhooks: false } : {},
          );
        } catch {
          failed++;
        }
      }
      return failed;
    },
    onSuccess: (failed) => {
      if (!failed) void triggerNativeNotification();
      toast(
        failed
          ? `Updated ${selected.length - failed}, ${failed} failed`
          : `Updated ${selected.length} transaction${selected.length === 1 ? "" : "s"}`,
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
      if (!failed) void triggerNativeNotification();
      setConfirmDeleteOpen(false);
      toast(
        failed
          ? `Deleted with ${failed} failure${failed === 1 ? "" : "s"}`
          : `Deleted ${selected.length} transaction${selected.length === 1 ? "" : "s"}`,
        failed ? "error" : "info",
      );
      refresh();
      onClear();
    },
  });

  const busy = updateMut.isPending || deleteMut.isPending;
  const count = selected.length;
  const allSelected = totalCount > 0 && count >= totalCount;

  const openMode = (next: Exclude<Mode, null>) => {
    setValue("");
    setMode((cur) => (cur === next ? null : next));
  };

  const apply = () => {
    if (!count || !mode) return;
    if (mode === "budget") {
      if (!value) return;
      updateMut.mutate({ budget_id: value === "__none__" ? "" : value });
      return;
    }
    const v = value.trim();
    if (!v) return;
    updateMut.mutate(mode === "category" ? { category_name: v } : mode === "payee" ? { payee_name: v } : { addTag: v });
  };

  return (
    <div className="fixed inset-x-3 bottom-[calc(5.5rem+env(safe-area-inset-bottom))] z-40 mx-auto flex max-w-3xl flex-col gap-2 rounded-2xl border border-border bg-surface p-3 shadow-xl md:bottom-6">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">
          {count}
          {totalCount > 0 ? ` / ${totalCount}` : ""} selected
        </span>
        {(onSelectAll || onClearSelection) && totalCount > 0 && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => (allSelected ? onClearSelection?.() : onSelectAll?.())}
          >
            <CheckCheck className="size-4" aria-hidden /> {allSelected ? "Deselect all" : "Select all"}
          </Button>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            variant={mode === "category" ? "primary" : "secondary"}
            disabled={!count || busy}
            onClick={() => openMode("category")}
          >
            <FolderTree className="size-4" aria-hidden /> Category
          </Button>
          {budgets.length > 0 && (
            <Button
              size="sm"
              variant={mode === "budget" ? "primary" : "secondary"}
              disabled={!count || busy}
              onClick={() => openMode("budget")}
            >
              <PieChart className="size-4" aria-hidden /> Budget
            </Button>
          )}
          <Button
            size="sm"
            variant={mode === "payee" ? "primary" : "secondary"}
            disabled={!count || busy}
            onClick={() => openMode("payee")}
          >
            <Store className="size-4" aria-hidden /> Payee
          </Button>
          <Button
            size="sm"
            variant={mode === "tag" ? "primary" : "secondary"}
            disabled={!count || busy}
            onClick={() => openMode("tag")}
          >
            <Tag className="size-4" aria-hidden /> Add tag
          </Button>
          <Button
            size="sm"
            variant="danger"
            disabled={!count || busy}
            loading={deleteMut.isPending}
            onClick={() => setConfirmDeleteOpen(true)}
          >
            <Trash2 className="size-4" aria-hidden /> Delete
          </Button>
          <Button size="sm" variant="ghost" onClick={onClear} aria-label="Exit selection">
            <X className="size-4" aria-hidden />
          </Button>
        </div>
      </div>
      {mode && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            apply();
          }}
          className="flex items-center gap-2"
        >
          {mode === "budget" ? (
            <Select
              value={value}
              onChange={(e) => setValue(e.target.value)}
              aria-label="Choose budget"
              className="flex-1"
              autoFocus
            >
              <option value="">Choose a budget…</option>
              <option value="__none__">No budget (clear)</option>
              {budgets.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </Select>
          ) : (
            <>
              <input
                list={mode === "category" ? "bulk-category-options" : undefined}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder={mode === "category" ? "Category name" : mode === "payee" ? "Merchant / payer name" : "Tag name"}
                aria-label={mode === "category" ? "Category name" : mode === "payee" ? "Payee name" : "Tag name"}
                autoCorrect="on"
                autoCapitalize={mode === "tag" ? "none" : "words"}
                spellCheck={true}
                enterKeyHint="done"
                className="h-11 flex-1 rounded-xl border border-border bg-surface-2 px-3 text-base"
                autoFocus
              />
              <datalist id="bulk-category-options">
                {categories.map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
            </>
          )}
          <Button
            type="submit"
            size="sm"
            loading={updateMut.isPending}
            disabled={mode === "budget" ? !value : !value.trim()}
          >
            Apply
          </Button>
        </form>
      )}
      <ConfirmSheet
        open={confirmDeleteOpen}
        onClose={() => setConfirmDeleteOpen(false)}
        onConfirm={() => deleteMut.mutate()}
        title={`Delete ${count} transaction${count === 1 ? "" : "s"}?`}
        description="This action permanently deletes the selected transactions and cannot be undone."
        confirmLabel={`Delete ${count}`}
        loading={deleteMut.isPending}
      />
    </div>
  );
}
