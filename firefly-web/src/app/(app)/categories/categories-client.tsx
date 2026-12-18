"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, GripVertical, Pencil, Plus, Trash2, X } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Category, SpentEntry } from "@/lib/firefly/types";
import { sumSpentEntriesInCurrency, type CurrencyRateMap } from "@/lib/budget-periods";
import {
  formatDirectPeriodLabel,
  getPresetDateRange,
  resolvePresetForDateRange,
  stepPeriod,
  type PeriodPreset,
} from "@/lib/filter-presets";
import { useCurrencies, usePrimaryCurrency, useRatesToPrimary } from "@/lib/hooks";
import { buildCategoryTree, formatCategoryName } from "@/components/category-cascade";
import { DirectPeriodControl } from "@/components/direct-period-picker";
import { inferCategoryDefaultStyle, ResourceIconBadge } from "@/components/resource-icon";
import { cn } from "@/lib/utils";
import { companionFetch } from "@/lib/offline-sync";
import type { DashboardPreferences } from "@/lib/dashboard-cards";
import {
  resolveEffectiveCategoryBudgetMap,
  resolveLinkedBudgetId,
  saveLocalCategoryBudgetMap,
} from "@/lib/category-budget-links";
import { Badge, Button, Card, EmptyState, ErrorBox, Field, Input, Money, PageHeader, Select, Skeleton } from "@/components/ui";
import { ConfirmSheet } from "@/components/action-sheets";
import { useToast } from "@/components/providers";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";

const CATEGORY_ORDER_STORAGE_KEY = "wallet_categories_order";

function getStoredCategoryOrder(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(CATEGORY_ORDER_STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function saveStoredCategoryOrder(order: string[]) {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(CATEGORY_ORDER_STORAGE_KEY, JSON.stringify(order));
  } catch {
    /* ignore */
  }
}

function mergeTotals(list: Array<SpentEntry[]>): SpentEntry[] {
  const byCur = new Map<string, { code: string; symbol?: string; decimals?: number; sum: Decimal }>();
  for (const arr of list) {
    for (const item of arr) {
      const code = item.currency_code;
      const prev = byCur.get(code) ?? {
        code,
        symbol: item.currency_symbol,
        decimals: item.currency_decimal_places,
        sum: new Decimal(0),
      };
      prev.sum = prev.sum.plus(new Decimal(item.sum || 0).abs());
      byCur.set(code, prev);
    }
  }
  return [...byCur.values()].map((x) => ({
    currency_code: x.code,
    currency_symbol: x.symbol,
    currency_decimal_places: x.decimals,
    sum: x.sum.toString(),
  }));
}

export function CategoriesClient() {
  const qc = useQueryClient();
  const toast = useToast();
  const initialRange = useMemo(() => getPresetDateRange("this_month"), []);
  const [period, setPeriod] = useState<PeriodPreset>("this_month");
  const [startDate, setStartDate] = useState(initialRange.start);
  const [endDate, setEndDate] = useState(initialRange.end);

  const primaryQ = usePrimaryCurrency();
  const currenciesQ = useCurrencies();

  const categoriesQ = useQuery({
    queryKey: ["categories", startDate, endDate],
    queryFn: () => api.categories(startDate, endDate),
  });

  const budgetsQ = useQuery({
    queryKey: ["budgets-list"],
    queryFn: () => api.budgets(startDate, endDate),
    staleTime: 5 * 60_000,
  });

  const dashboardPrefsQ = useQuery({
    queryKey: ["dashboard-prefs"],
    queryFn: async () => {
      try {
        const json = await companionFetch<{ data?: DashboardPreferences }>("/api/companion/dashboard");
        return json.data ?? null;
      } catch {
        return null as DashboardPreferences | null;
      }
    },
    staleTime: 60_000,
  });

  const activeBudgets = useMemo(
    () => (budgetsQ.data ?? []).filter((b) => b.attributes.active !== false),
    [budgetsQ.data],
  );
  const categoryBudgetMap = resolveEffectiveCategoryBudgetMap(
    dashboardPrefsQ.data?.categoryBudgetMap,
  );

  const linkCategoryBudgetMut = useMutation({
    mutationFn: async ({ categoryName, budgetId }: { categoryName: string; budgetId: string }) => {
      const nextMap: Record<string, string> = {};
      for (const [k, v] of Object.entries(categoryBudgetMap)) {
        if (k.toLowerCase() !== categoryName.toLowerCase()) {
          nextMap[k] = v;
        }
      }
      if (budgetId) {
        nextMap[categoryName] = budgetId;
      }
      saveLocalCategoryBudgetMap(nextMap);
      try {
        await companionFetch("/api/companion/dashboard", {
          method: "PUT",
          label: "Link category to budget",
          body: { categoryBudgetMap: nextMap },
        });
      } catch {
        // LocalStorage fallback already saved
      }
      return { categoryName, budgetId };
    },
    onSuccess: ({ categoryName, budgetId }) => {
      qc.invalidateQueries({ queryKey: ["dashboard-prefs"] });
      const bName = activeBudgets.find((b) => String(b.id) === budgetId)?.attributes.name;
      toast(
        bName
          ? `Linked "${categoryName}" → ${bName} (auto-fills on new expenses)`
          : `Unlinked budget from "${categoryName}"`,
      );
    },
  });

  const primaryCode = primaryQ.data?.code || "USD";
  const primaryDecimals = primaryQ.data?.decimal_places ?? 2;

  const categoryCurrencyCodes = useMemo(() => {
    const set = new Set<string>();
    set.add(primaryCode);
    for (const c of currenciesQ.data ?? []) {
      if (c.attributes.enabled !== false && c.attributes.code) {
        set.add(c.attributes.code.toUpperCase());
      }
    }
    for (const cat of categoriesQ.data ?? []) {
      for (const s of cat.attributes.spent ?? []) {
        if (s.currency_code) set.add(s.currency_code.toUpperCase());
      }
      for (const e of cat.attributes.earned ?? []) {
        if (e.currency_code) set.add(e.currency_code.toUpperCase());
      }
    }
    return [...set];
  }, [primaryCode, currenciesQ.data, categoriesQ.data]);

  const ratesToPrimaryQ = useRatesToPrimary(categoryCurrencyCodes, endDate);

  const applyRange = (start: string, end: string) => {
    setPeriod(resolvePresetForDateRange(start, end));
    setStartDate(start);
    setEndDate(end);
  };

  const applyPreset = (next: PeriodPreset) => {
    const r = getPresetDateRange(next);
    setPeriod(next);
    setStartDate(r.start);
    setEndDate(r.end);
  };

  const handleStep = (dir: -1 | 1) => {
    const next = stepPeriod(period, startDate, endDate, dir);
    setPeriod(resolvePresetForDateRange(next.startDate, next.endDate));
    setStartDate(next.startDate);
    setEndDate(next.endDate);
  };

  const [showAddForm, setShowAddForm] = useState(false);
  const [newParent, setNewParent] = useState("");
  const [newSub, setNewSub] = useState("");
  const [quickAddUnderParent, setQuickAddUnderParent] = useState<string | null>(null);
  const [quickSubName, setQuickSubName] = useState("");

  const [editId, setEditId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");

  useEscapeDismiss(quickAddUnderParent !== null, () => setQuickAddUnderParent(null), "categories-quick-add");
  useEscapeDismiss(editId !== null, () => setEditId(null), "categories-edit");
  const [parentOrder, setParentOrder] = useState<string[]>(() => getStoredCategoryOrder());
  const prefsOrderQ = useQuery({
    queryKey: ["dashboard-prefs"],
    queryFn: async () => {
      try {
        const res = await companionFetch<{ data?: { categoryOrder?: string[] } }>("/api/companion/dashboard");
        return res.data ?? null;
      } catch {
        return null;
      }
    },
    staleTime: 60_000,
  });
  const effectiveParentOrder = useMemo(
    () => (parentOrder.length > 0 ? parentOrder : (prefsOrderQ.data?.categoryOrder ?? [])),
    [parentOrder, prefsOrderQ.data?.categoryOrder],
  );
  const [draggingParent, setDraggingParent] = useState<string | null>(null);
  const [dragOverParent, setDragOverParent] = useState<string | null>(null);
  const [collapsedParents, setCollapsedParents] = useState<Set<string>>(() => new Set());

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["categories"] });
    qc.invalidateQueries({ queryKey: ["categories-list"] });
  };

  const createMut = useMutation({
    mutationFn: async (payload: { parent: string; sub?: string }) => {
      const fullName = formatCategoryName(payload.parent, payload.sub);
      if (!fullName) throw new Error("Enter a category name.");
      // Also ensure the parent category exists as a top-level item if creating a sub-category
      const existingNames = new Set((categoriesQ.data ?? []).map((c) => c.attributes.name.toLowerCase()));
      if (payload.sub?.trim() && !existingNames.has(payload.parent.trim().toLowerCase())) {
        try {
          await api.createCategory(payload.parent.trim());
        } catch {
          /* ignore if already exists */
        }
      }
      return api.createCategory(fullName);
    },
    onSuccess: (_res, payload) => {
      toast(`Created "${formatCategoryName(payload.parent, payload.sub)}"`);
      setNewParent("");
      setNewSub("");
      setShowAddForm(false);
      setQuickAddUnderParent(null);
      setQuickSubName("");
      invalidate();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const updateMut = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => api.updateCategory(id, name.trim()),
    onSuccess: () => {
      toast("Category updated");
      setEditId(null);
      invalidate();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const [pendingDelete, setPendingDelete] = useState<{ id: string; name: string } | null>(null);
  const delMut = useMutation({
    mutationFn: (id: string) => api.deleteCategory(id),
    onSuccess: () => {
      toast("Category deleted", "info");
      invalidate();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const tree = useMemo(
    () => buildCategoryTree(categoriesQ.data ?? [], effectiveParentOrder),
    [categoriesQ.data, effectiveParentOrder],
  );

  const moveCategory = (fromParent: string, toParent: string) => {
    if (fromParent === toParent) return;
    const allParents = tree.map((g) => g.parent);
    const fromIdx = allParents.indexOf(fromParent);
    const toIdx = allParents.indexOf(toParent);
    if (fromIdx === -1 || toIdx === -1) return;
    const newOrder = [...allParents];
    const [moved] = newOrder.splice(fromIdx, 1);
    newOrder.splice(toIdx, 0, moved);
    setParentOrder(newOrder);
    saveStoredCategoryOrder(newOrder);
    void companionFetch("/api/companion/dashboard", {
      method: "PUT",
      body: { categoryOrder: newOrder },
      label: "Reorder categories",
    }).then(() => qc.invalidateQueries({ queryKey: ["dashboard-prefs"] })).catch(() => {});
    toast(`Reordered "${fromParent}"`);
  };

  const allCollapsed = tree.length > 0 && tree.every((g) => collapsedParents.has(g.parent));

  const toggleCollapse = (parent: string) => {
    setCollapsedParents((prev) => {
      const next = new Set(prev);
      if (next.has(parent)) next.delete(parent);
      else next.add(parent);
      return next;
    });
  };

  const toggleCollapseAll = () => {
    if (allCollapsed) {
      setCollapsedParents(new Set());
    } else {
      setCollapsedParents(new Set(tree.map((g) => g.parent)));
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Categories & Sub-categories"
        subtitle={`Hierarchical categories · Totals for ${formatDirectPeriodLabel(startDate, endDate)}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <DirectPeriodControl
              startDate={startDate}
              endDate={endDate}
              onSelectRange={applyRange}
              onSelectPreset={applyPreset}
              onStep={handleStep}
            />
            {tree.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                data-compact-control="true"
                onClick={toggleCollapseAll}
              >
                {allCollapsed ? (
                  <>
                    <ChevronsUpDown className="size-4" aria-hidden /> Expand all
                  </>
                ) : (
                  <>
                    <ChevronsDownUp className="size-4" aria-hidden /> Collapse all
                  </>
                )}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant={showAddForm ? "secondary" : "primary"}
              data-compact-control="true"
              onClick={() => setShowAddForm((v) => !v)}
            >
              {showAddForm ? (
                <>
                  <X className="size-3.5" aria-hidden /> Close
                </>
              ) : (
                <>
                  <Plus className="size-3.5" aria-hidden /> Add Category
                </>
              )}
            </Button>
          </div>
        }
      />

      {showAddForm && (
        <div className="rounded-xl border border-border bg-surface p-3.5 shadow-2xs sm:p-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createMut.mutate({ parent: newParent, sub: newSub });
            }}
            className="grid items-center gap-3 sm:grid-cols-[1fr_1fr_auto]"
          >
            <Field label="Main Category" hint="Pick an existing category or type a new one">
              {(id) => (
                <>
                  <Input
                    id={id}
                    list={`${id}-parents`}
                    value={newParent}
                    onChange={(e) => setNewParent(e.target.value)}
                    placeholder="e.g. Food, Housing, Transport"
                    required
                    autoComplete="off"
                    autoFocus
                  />
                  <datalist id={`${id}-parents`}>
                    {tree.map((g) => (
                      <option key={g.parent} value={g.parent} />
                    ))}
                  </datalist>
                </>
              )}
            </Field>

            <Field label="Sub-category (optional)" hint="Leave empty to create only the main category">
              {(id) => (
                <Input
                  id={id}
                  value={newSub}
                  onChange={(e) => setNewSub(e.target.value)}
                  placeholder="e.g. Groceries, Restaurants, Rent"
                  autoComplete="off"
                />
              )}
            </Field>

            <div className="flex sm:self-center sm:pt-0">
              <Button
                type="submit"
                loading={createMut.isPending}
                className="h-11 min-h-[44px] w-full px-5 text-sm font-semibold sm:w-auto"
              >
                <Plus className="size-4" aria-hidden />{" "}
                {newSub.trim() ? `Add "${formatCategoryName(newParent || "Category", newSub)}"` : "Add Category"}
              </Button>
            </div>
          </form>
        </div>
      )}

      <ErrorBox error={categoriesQ.error} />

      {categoriesQ.isLoading ? (
        <div className="flex flex-col gap-4">
          {Array.from({ length: 3 }).map((_, idx) => (
            <Card key={idx} className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <Skeleton className="size-9 rounded-xl" />
                  <div className="space-y-1.5">
                    <Skeleton className="h-4 w-32" />
                    <Skeleton className="h-3 w-20" />
                  </div>
                </div>
                <Skeleton className="h-7 w-24 rounded-lg" />
              </div>
              <div className="space-y-2 pl-4">
                <Skeleton className="h-9 w-full rounded-xl" />
                <Skeleton className="h-9 w-full rounded-xl" />
              </div>
            </Card>
          ))}
        </div>
      ) : tree.length === 0 ? (
        <Card>
          <EmptyState title="No categories yet">
            Tap <strong>Add Category</strong> above to create a main category (e.g. <strong>Food</strong>) and sub-categories (e.g. <strong>Groceries</strong>, <strong>Dining Out</strong>).
          </EmptyState>
        </Card>
      ) : (
        <div className="flex flex-col gap-3.5 sm:gap-4">
          {tree.map((group, groupIndex) => {
            const parentRes = group.parentResource;
            const allSpent = mergeTotals([
              parentRes?.attributes.spent ?? [],
              ...group.subcategories.map((s) => s.resource.attributes.spent ?? []),
            ]);
            const allEarned = mergeTotals([
              parentRes?.attributes.earned ?? [],
              ...group.subcategories.map((s) => s.resource.attributes.earned ?? []),
            ]);
            const isEditingParent = parentRes && editId === parentRes.id;
            const isCollapsed = collapsedParents.has(group.parent);
            const isDropTarget = dragOverParent === group.parent && draggingParent !== group.parent;

            return (
              <Card
                key={group.parent}
                className={cn(
                  "flex flex-col gap-3 transition-all duration-150",
                  isDropTarget && "border-primary bg-primary-soft/10 ring-2 ring-primary/40",
                  draggingParent === group.parent && "opacity-50",
                )}
                onDragOver={(e) => {
                  if (draggingParent && draggingParent !== group.parent) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    setDragOverParent(group.parent);
                  }
                }}
                onDragLeave={() => {
                  if (dragOverParent === group.parent) {
                    setDragOverParent(null);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (draggingParent && draggingParent !== group.parent) {
                    moveCategory(draggingParent, group.parent);
                  }
                  setDraggingParent(null);
                  setDragOverParent(null);
                }}
              >
                {/* Parent Category Header */}
                <div
                  className={cn(
                    "flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between",
                    (!isCollapsed || quickAddUnderParent === group.parent) && "border-b border-border pb-3",
                  )}
                >
                  {isEditingParent ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        updateMut.mutate({ id: parentRes.id, name: editName });
                      }}
                      className="flex flex-1 items-center gap-2"
                    >
                      <Input
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        aria-label="Category name"
                        autoFocus
                      />
                      <Button type="submit" size="icon" variant="primary" data-compact-control="true" aria-label="Save">
                        <Check className="size-4" />
                      </Button>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        data-compact-control="true"
                        onClick={() => setEditId(null)}
                        aria-label="Cancel"
                      >
                        <X className="size-4" />
                      </Button>
                    </form>
                  ) : (
                    <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
                      {/* Desktop drag handle */}
                      <button
                        type="button"
                        data-compact-control="true"
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", group.parent);
                          setDraggingParent(group.parent);
                        }}
                        onDragEnd={() => {
                          setDraggingParent(null);
                          setDragOverParent(null);
                        }}
                        aria-label={`Drag to reorder ${group.parent}`}
                        title="Drag to reorder category"
                        className="hidden size-6 shrink-0 cursor-grab items-center justify-center rounded-md text-muted/70 hover:bg-surface-2 hover:text-fg active:cursor-grabbing sm:flex"
                      >
                        <GripVertical className="size-4" />
                      </button>

                      {/* Touch-friendly reorder buttons (mobile / coarse pointer) */}
                      {tree.length > 1 && (
                        <div className="flex shrink-0 flex-col gap-0.5 sm:hidden">
                          <button
                            type="button"
                            data-compact-control="true"
                            disabled={groupIndex === 0}
                            onClick={() => {
                              if (groupIndex > 0) {
                                moveCategory(group.parent, tree[groupIndex - 1].parent);
                              }
                            }}
                            aria-label={`Move ${group.parent} up`}
                            className="flex size-5 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-fg disabled:opacity-30"
                          >
                            <ArrowUp className="size-3" aria-hidden />
                          </button>
                          <button
                            type="button"
                            data-compact-control="true"
                            disabled={groupIndex === tree.length - 1}
                            onClick={() => {
                              if (groupIndex < tree.length - 1) {
                                moveCategory(group.parent, tree[groupIndex + 1].parent);
                              }
                            }}
                            aria-label={`Move ${group.parent} down`}
                            className="flex size-5 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-fg disabled:opacity-30"
                          >
                            <ArrowDown className="size-3" aria-hidden />
                          </button>
                        </div>
                      )}

                      {/* Collapse / Expand toggle */}
                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() => toggleCollapse(group.parent)}
                        aria-label={isCollapsed ? `Expand ${group.parent}` : `Collapse ${group.parent}`}
                        aria-expanded={!isCollapsed}
                        title={isCollapsed ? "Expand category" : "Collapse category"}
                        className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                      >
                        {isCollapsed ? (
                          <ChevronRight className="size-4" aria-hidden />
                        ) : (
                          <ChevronDown className="size-4" aria-hidden />
                        )}
                      </button>

                      <ResourceIconBadge
                        entityType="category"
                        entityId={parentRes?.id ?? group.parent}
                        defaultIcon={inferCategoryDefaultStyle(group.parent).icon}
                        defaultColor={inferCategoryDefaultStyle(group.parent).color}
                      />

                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() => toggleCollapse(group.parent)}
                        className="min-w-0 flex-1 cursor-pointer text-left"
                      >
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <h2 className="truncate text-sm font-semibold text-fg sm:text-base">{group.parent}</h2>
                          <Badge tone="neutral" className="px-1.5 py-0 text-[11px]">
                            {group.subcategories.length}
                          </Badge>
                        </div>
                        <TotalsInline
                          spent={allSpent}
                          earned={allEarned}
                          labelPrefix="Total "
                          primaryCode={primaryCode}
                          primaryDecimals={primaryDecimals}
                          ratesToPrimary={ratesToPrimaryQ.data}
                        />
                      </button>
                    </div>
                  )}

                  {!isEditingParent && (
                    <div className="flex items-center gap-1.5 sm:shrink-0">
                      {activeBudgets.length > 0 && (() => {
                        const directBudgetId = Object.entries(categoryBudgetMap).find(
                          ([k]) => k.toLowerCase() === group.parent.toLowerCase(),
                        )?.[1] ?? "";
                        return (
                          <Select
                            aria-label={`Default budget for ${group.parent}`}
                            title="Link category to a budget (auto-selects when creating expenses)"
                            value={directBudgetId}
                            onChange={(e) =>
                              linkCategoryBudgetMut.mutate({
                                categoryName: group.parent,
                                budgetId: e.target.value,
                              })
                            }
                            className="h-8 min-w-0 flex-1 py-0 text-base sm:w-auto sm:flex-none sm:max-w-[165px] md:text-xs"
                          >
                            <option value="">No budget</option>
                            {activeBudgets.map((b) => (
                              <option key={b.id} value={String(b.id)}>
                                {b.attributes.name}
                              </option>
                            ))}
                          </Select>
                        );
                      })()}
                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() => {
                          if (isCollapsed) toggleCollapse(group.parent);
                          setQuickAddUnderParent(
                            quickAddUnderParent === group.parent ? null : group.parent,
                          );
                          setQuickSubName("");
                        }}
                        aria-label={`Add sub-category under ${group.parent}`}
                        title="Add sub-category"
                        className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-surface-2/70 text-fg transition-colors hover:bg-surface-2"
                      >
                        <Plus className="size-4" aria-hidden />
                      </button>
                      {parentRes && (
                        <>
                          <button
                            type="button"
                            data-compact-control="true"
                            onClick={() => {
                              setEditId(parentRes.id);
                              setEditName(parentRes.attributes.name);
                            }}
                            aria-label={`Rename ${group.parent}`}
                            title="Rename category"
                            className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                          >
                            <Pencil className="size-3.5" aria-hidden />
                          </button>
                          <button
                            type="button"
                            data-compact-control="true"
                            onClick={() => setPendingDelete({ id: parentRes.id, name: group.parent })}
                            aria-label={`Delete ${group.parent}`}
                            title="Delete category"
                            className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30"
                          >
                            <Trash2 className="size-3.5" aria-hidden />
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>

                {/* Quick inline add sub-category under this parent */}
                {quickAddUnderParent === group.parent && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      createMut.mutate({ parent: group.parent, sub: quickSubName });
                    }}
                    className="flex flex-col gap-2 rounded-xl bg-surface-2 p-2.5 sm:flex-row sm:items-center"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="shrink-0 text-xs font-medium text-muted">{group.parent} :</span>
                      <Input
                        value={quickSubName}
                        onChange={(e) => setQuickSubName(e.target.value)}
                        placeholder="New sub-category name…"
                        className="h-9 min-w-0 flex-1"
                        autoFocus
                        required
                      />
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button type="submit" size="sm" data-compact-control="true" className="flex-1 sm:flex-none" loading={createMut.isPending}>
                        <Check className="size-3.5" aria-hidden /> Save
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        data-compact-control="true"
                        className="flex-1 sm:flex-none"
                        onClick={() => setQuickAddUnderParent(null)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}

                {/* Sub-categories list (hidden when collapsed) */}
                {!isCollapsed && (
                  group.subcategories.length === 0 ? (
                    <p className="pl-2 text-xs text-muted">
                      No sub-categories under <strong>{group.parent}</strong> yet. Tap <strong>+</strong> to create one.
                    </p>
                  ) : (
                    <ul className="divide-y divide-border pl-2 sm:pl-4">
                      {group.subcategories.map(({ sub, full, resource }) => {
                        const isEditingSub = editId === resource.id;
                        const spent = resource.attributes.spent ?? [];
                        const earned = resource.attributes.earned ?? [];
                        const directSubBudgetId =
                          Object.entries(categoryBudgetMap).find(
                            ([k]) => k.toLowerCase() === full.toLowerCase(),
                          )?.[1] ?? "";
                        const inheritedBudgetId = !directSubBudgetId
                          ? resolveLinkedBudgetId({
                              category: full,
                              map: categoryBudgetMap,
                              activeBudgets,
                            })
                          : null;
                        const inheritedBudgetName = inheritedBudgetId
                          ? activeBudgets.find((b) => String(b.id) === inheritedBudgetId)?.attributes.name
                          : undefined;

                        return (
                          <li
                            key={resource.id}
                            className="flex flex-col gap-2 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                          >
                            {isEditingSub ? (
                              <form
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  updateMut.mutate({ id: resource.id, name: formatCategoryName(group.parent, editName) });
                                }}
                                className="flex flex-1 items-center gap-2"
                              >
                                <span className="shrink-0 text-xs font-medium text-muted">{group.parent} :</span>
                                <Input
                                  value={editName}
                                  onChange={(e) => setEditName(e.target.value)}
                                  aria-label="Sub-category name"
                                  autoFocus
                                />
                                <Button type="submit" size="icon" variant="primary" data-compact-control="true" aria-label="Save">
                                  <Check className="size-4" />
                                </Button>
                                <Button
                                  type="button"
                                  size="icon"
                                  variant="ghost"
                                  data-compact-control="true"
                                  onClick={() => setEditId(null)}
                                  aria-label="Cancel"
                                >
                                  <X className="size-4" />
                                </Button>
                              </form>
                            ) : (
                              <>
                                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                                  <ResourceIconBadge
                                    entityType="category"
                                    entityId={resource.id}
                                    defaultIcon={inferCategoryDefaultStyle(full).icon}
                                    defaultColor={inferCategoryDefaultStyle(full).color}
                                    size="sm"
                                  />
                                  <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-1.5 text-sm">
                                      <span className="hidden text-muted sm:inline">{group.parent}</span>
                                      <ChevronRight className="hidden size-3.5 text-muted sm:inline" aria-hidden />
                                      <span className="truncate font-medium text-fg">{sub}</span>
                                    </div>
                                    <TotalsInline
                                      spent={spent}
                                      earned={earned}
                                      primaryCode={primaryCode}
                                      primaryDecimals={primaryDecimals}
                                      ratesToPrimary={ratesToPrimaryQ.data}
                                    />
                                  </div>
                                </div>

                                <div className="flex items-center gap-1.5 pl-9 sm:shrink-0 sm:pl-0">
                                  {activeBudgets.length > 0 && (
                                    <Select
                                      aria-label={`Default budget for ${full}`}
                                      title="Override default budget for this sub-category"
                                      value={directSubBudgetId}
                                      onChange={(e) =>
                                        linkCategoryBudgetMut.mutate({
                                          categoryName: full,
                                          budgetId: e.target.value,
                                        })
                                      }
                                      className="h-8 min-w-0 flex-1 py-0 text-base sm:w-auto sm:flex-none sm:max-w-[160px] md:text-xs"
                                    >
                                      <option value="">
                                        {inheritedBudgetName ? `Inherit (${inheritedBudgetName})` : "No budget"}
                                      </option>
                                      {activeBudgets.map((b) => (
                                        <option key={b.id} value={String(b.id)}>
                                          {b.attributes.name}
                                        </option>
                                      ))}
                                    </Select>
                                  )}
                                  <button
                                    type="button"
                                    data-compact-control="true"
                                    onClick={() => {
                                      setEditId(resource.id);
                                      setEditName(sub);
                                    }}
                                    aria-label={`Rename ${full}`}
                                    className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                                  >
                                    <Pencil className="size-3.5" aria-hidden />
                                  </button>
                                  <button
                                    type="button"
                                    data-compact-control="true"
                                    onClick={() => setPendingDelete({ id: resource.id, name: full })}
                                    aria-label={`Delete ${full}`}
                                    className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30"
                                  >
                                    <Trash2 className="size-3.5" aria-hidden />
                                  </button>
                                </div>
                              </>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )
                )}
              </Card>
            );
          })}
        </div>
      )}

      <ConfirmSheet
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => {
          if (!pendingDelete) return;
          delMut.mutate(pendingDelete.id, { onSettled: () => setPendingDelete(null) });
        }}
        title={`Delete category “${pendingDelete?.name ?? ""}”?`}
        description="Transactions assigned to this category will become uncategorized. No transactions will be deleted."
        confirmLabel="Delete category"
        loading={delMut.isPending}
      />
    </div>
  );
}

function TotalsInline({
  spent,
  earned,
  labelPrefix = "",
  primaryCode,
  primaryDecimals,
  ratesToPrimary,
}: {
  spent: Category["spent"];
  earned: Category["earned"];
  labelPrefix?: string;
  primaryCode: string;
  primaryDecimals: number;
  ratesToPrimary?: CurrencyRateMap;
}) {
  if ((!spent || spent.length === 0) && (!earned || earned.length === 0)) return null;

  const spentNeedsFx = Boolean(
    spent &&
      spent.length > 0 &&
      (spent.length > 1 || spent.some((s) => s.currency_code?.toUpperCase() !== primaryCode.toUpperCase())),
  );
  const spentTotalPrimary = spentNeedsFx && spent
    ? sumSpentEntriesInCurrency(spent, primaryCode, null, ratesToPrimary, primaryCode)
    : null;

  const earnedNeedsFx = Boolean(
    earned &&
      earned.length > 0 &&
      (earned.length > 1 || earned.some((e) => e.currency_code?.toUpperCase() !== primaryCode.toUpperCase())),
  );
  const earnedTotalPrimary = earnedNeedsFx && earned
    ? sumSpentEntriesInCurrency(earned, primaryCode, null, ratesToPrimary, primaryCode)
    : null;

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted">
      {spentTotalPrimary !== null && (
        <span className="font-semibold text-fg">
          {labelPrefix}Spent: ≈{" "}
          <Money amount={spentTotalPrimary.toString()} code={primaryCode} decimals={primaryDecimals} />
        </span>
      )}
      {spent?.map((s) => (
        <span key={`s-${s.currency_code}`}>
          {spentTotalPrimary !== null ? "" : `${labelPrefix}Spent: `}
          <Money amount={Math.abs(Number(s.sum))} code={s.currency_code} decimals={s.currency_decimal_places} />
        </span>
      ))}
      {earnedTotalPrimary !== null && (
        <span className="font-semibold text-success">
          {labelPrefix}Earned: ≈{" "}
          <Money amount={earnedTotalPrimary.toString()} code={primaryCode} decimals={primaryDecimals} />
        </span>
      )}
      {earned?.map((e) => (
        <span key={`e-${e.currency_code}`} className="text-success">
          {earnedTotalPrimary !== null ? "" : `${labelPrefix}Earned: `}
          <Money amount={Math.abs(Number(e.sum))} code={e.currency_code} decimals={e.currency_decimal_places} />
        </span>
      ))}
    </div>
  );
}
