"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ImpactStyle } from "@capacitor/haptics";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Eye,
  EyeOff,
  GitMerge,
  GripVertical,
  Loader2,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { api, FireflyError } from "@/lib/firefly/api";
import { getPresetDateRange } from "@/lib/filter-presets";
import { buildCategoryTree, formatCategoryName } from "@/components/category-cascade";
import { MergeCategoriesModal } from "@/components/merge-categories-modal";
import { inferCategoryDefaultStyle, ResourceIconBadge } from "@/components/resource-icon";
import { triggerNativeHaptic } from "@/components/capacitor-bridge";
import { cn } from "@/lib/utils";
import { companionFetch } from "@/lib/offline-sync";
import type { DashboardPreferences } from "@/lib/dashboard-cards";
import {
  resolveEffectiveCategoryBudgetMap,
  resolveLinkedBudgetId,
  saveLocalCategoryBudgetMap,
} from "@/lib/category-budget-links";
import {
  isCategoryUsed,
  resolveEffectiveInactiveCategoryIds,
  saveLocalInactiveCategoryIds,
  toggleInactiveCategoryId,
} from "@/lib/category-status";
import { Button, Card, EmptyState, ErrorBox, Field, Input, ModalSheet, PageHeader, Skeleton } from "@/components/ui";
import { ConfirmSheet } from "@/components/action-sheets";
import { useToast } from "@/components/providers";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";

const CATEGORY_ORDER_STORAGE_KEY = "wallet_categories_order";
// Firefly III validates `start` as `date|after:1970-01-02`, so start must be >= 1970-01-03.
const ALL_TIME_START = "1970-01-03";
const ALL_TIME_END = "2037-12-31";

type StatusFilter = "all" | "active" | "inactive";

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

export function CategoriesClient() {
  const qc = useQueryClient();
  const toast = useToast();
  const budgetRange = useMemo(() => getPresetDateRange("this_month"), []);

  // Fetch categories across all time purely to detect used vs unused status (no monthly totals clutter)
  const categoriesQ = useQuery({
    queryKey: ["categories", "all-time", ALL_TIME_START, ALL_TIME_END],
    queryFn: async () => {
      try {
        return await api.categories(ALL_TIME_START, ALL_TIME_END);
      } catch (err) {
        if (err instanceof FireflyError && err.status === 422) {
          return api.categories();
        }
        throw err;
      }
    },
  });

  const budgetsQ = useQuery({
    queryKey: ["budgets-list"],
    queryFn: () => api.budgets(budgetRange.start, budgetRange.end),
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
  const inactiveCategoryIds = useMemo(
    () => resolveEffectiveInactiveCategoryIds(dashboardPrefsQ.data?.inactiveCategoryIds),
    [dashboardPrefsQ.data?.inactiveCategoryIds],
  );
  const inactiveIdSet = useMemo(
    () => new Set(inactiveCategoryIds.map((id) => String(id).trim())),
    [inactiveCategoryIds],
  );

  // Tracks categories confirmed used via live transaction check (e.g. transfer-only categories)
  const [confirmedUsedIds, setConfirmedUsedIds] = useState<Set<string>>(() => new Set());
  const [checkingDeleteId, setCheckingDeleteId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergeSourceId, setMergeSourceId] = useState<string>("");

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

  const toggleActiveMut = useMutation({
    mutationFn: async ({ id, name, nextActive }: { id: string; name: string; nextActive: boolean }) => {
      const nextIds = toggleInactiveCategoryId(inactiveCategoryIds, id, nextActive);
      saveLocalInactiveCategoryIds(nextIds);
      try {
        await companionFetch("/api/companion/dashboard", {
          method: "PUT",
          label: nextActive ? "Activate category" : "Deactivate category",
          body: { inactiveCategoryIds: nextIds },
        });
      } catch {
        // LocalStorage fallback already saved
      }
      return { name, nextActive };
    },
    onSuccess: ({ name, nextActive }) => {
      qc.invalidateQueries({ queryKey: ["dashboard-prefs"] });
      void triggerNativeHaptic(ImpactStyle.Light);
      toast(
        nextActive
          ? `"${name}" is now active and visible in pickers`
          : `"${name}" marked inactive (hidden from new entries, history kept)`,
      );
    },
  });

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
  const effectiveParentOrder = useMemo(
    () => (parentOrder.length > 0 ? parentOrder : (dashboardPrefsQ.data?.categoryOrder ?? [])),
    [parentOrder, dashboardPrefsQ.data?.categoryOrder],
  );
  const [draggingParent, setDraggingParent] = useState<string | null>(null);
  const [dragOverInfo, setDragOverInfo] = useState<{ parent: string; pos: "before" | "after" } | null>(null);
  // null = default initial state (only the first category expanded)
  const [expandedParents, setExpandedParents] = useState<Set<string> | null>(null);
  const [budgetPickerTarget, setBudgetPickerTarget] = useState<{
    categoryName: string;
    displayLabel: string;
    isSub: boolean;
    parentName: string;
    directBudgetId: string;
    inheritedBudgetName?: string;
  } | null>(null);
  useEscapeDismiss(budgetPickerTarget !== null, () => setBudgetPickerTarget(null), "categories-budget-picker");

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["categories"] });
    qc.invalidateQueries({ queryKey: ["categories-list"] });
  };

  const createMut = useMutation({
    mutationFn: async (payload: { parent: string; sub?: string }) => {
      const fullName = formatCategoryName(payload.parent, payload.sub);
      if (!fullName) throw new Error("Enter a category name.");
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
    mutationFn: async ({ id, name }: { id: string; name: string }) => {
      await api.deleteCategory(id);
      // Clean up any stale companion metadata for the deleted unused category
      const nextInactive = inactiveCategoryIds.filter((x) => x !== id);
      const inactiveChanged = nextInactive.length !== inactiveCategoryIds.length;
      const nextBudgetMap: Record<string, string> = {};
      let budgetChanged = false;
      for (const [k, v] of Object.entries(categoryBudgetMap)) {
        if (k.trim().toLowerCase() === name.trim().toLowerCase()) {
          budgetChanged = true;
          continue;
        }
        nextBudgetMap[k] = v;
      }
      if (inactiveChanged || budgetChanged) {
        if (inactiveChanged) saveLocalInactiveCategoryIds(nextInactive);
        if (budgetChanged) saveLocalCategoryBudgetMap(nextBudgetMap);
        try {
          await companionFetch("/api/companion/dashboard", {
            method: "PUT",
            label: "Clean deleted category settings",
            body: {
              ...(inactiveChanged ? { inactiveCategoryIds: nextInactive } : {}),
              ...(budgetChanged ? { categoryBudgetMap: nextBudgetMap } : {}),
            },
          });
        } catch {
          // LocalStorage fallback already saved
        }
      }
    },
    onSuccess: () => {
      toast("Unused category deleted", "info");
      qc.invalidateQueries({ queryKey: ["dashboard-prefs"] });
      invalidate();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const requestDelete = async (id: string, name: string) => {
    setCheckingDeleteId(id);
    try {
      const check = await api.categoryTransactions(id, 1, { limit: 1 });
      if ((check.data?.length ?? 0) > 0) {
        setConfirmedUsedIds((prev) => {
          const next = new Set(prev);
          next.add(id);
          return next;
        });
        toast(
          `"${name}" is used by transactions and cannot be deleted. Set it Inactive or Merge it instead.`,
          "error",
        );
        return;
      }
      setPendingDelete({ id, name });
    } catch {
      // If live check fails (e.g. offline), let confirmation sheet warn the user before proceeding
      setPendingDelete({ id, name });
    } finally {
      setCheckingDeleteId(null);
    }
  };

  const allCategories = useMemo(() => categoriesQ.data ?? [], [categoriesQ.data]);

  const counts = useMemo(() => {
    let inactive = 0;
    for (const c of allCategories) {
      if (inactiveIdSet.has(String(c.id))) inactive++;
    }
    return {
      total: allCategories.length,
      inactive,
      active: allCategories.length - inactive,
    };
  }, [allCategories, inactiveIdSet]);

  const effectiveStatusFilter: StatusFilter = counts.inactive === 0 ? "all" : statusFilter;

  const fullTree = useMemo(
    () => buildCategoryTree(allCategories, effectiveParentOrder),
    [allCategories, effectiveParentOrder],
  );

  const visibleTree = useMemo(() => {
    if (effectiveStatusFilter === "all") return fullTree;
    const wantInactive = effectiveStatusFilter === "inactive";
    return fullTree
      .map((group) => {
        const parentMatches =
          group.parentResource !== null &&
          inactiveIdSet.has(String(group.parentResource.id)) === wantInactive;
        const matchingSubs = group.subcategories.filter(
          (s) => inactiveIdSet.has(String(s.resource.id)) === wantInactive,
        );
        if (!parentMatches && matchingSubs.length === 0) return null;
        return {
          ...group,
          subcategories: matchingSubs,
        };
      })
      .filter((g): g is NonNullable<typeof g> => g !== null);
  }, [fullTree, effectiveStatusFilter, inactiveIdSet]);

  const activeExpanded = useMemo(
    () => expandedParents ?? new Set(visibleTree[0] ? [visibleTree[0].parent] : []),
    [expandedParents, visibleTree],
  );

  const canReorder = effectiveStatusFilter === "all" && fullTree.length > 1;

  const moveCategory = (fromParent: string, toParent: string, pos: "before" | "after" = "before") => {
    if (fromParent === toParent) return;
    const allParents = fullTree.map((g) => g.parent);
    const fromIdx = allParents.indexOf(fromParent);
    if (fromIdx === -1 || !allParents.includes(toParent)) return;

    const remaining = allParents.filter((p) => p !== fromParent);
    const targetIdx = remaining.indexOf(toParent);
    const insertIdx = pos === "after" ? targetIdx + 1 : targetIdx;
    const newOrder = [...remaining.slice(0, insertIdx), fromParent, ...remaining.slice(insertIdx)];

    if (newOrder.every((p, i) => p === allParents[i])) return;

    if (expandedParents === null && visibleTree[0]) {
      setExpandedParents(new Set([visibleTree[0].parent]));
    }

    setParentOrder(newOrder);
    saveStoredCategoryOrder(newOrder);
    void companionFetch("/api/companion/dashboard", {
      method: "PUT",
      body: { categoryOrder: newOrder },
      label: "Reorder categories",
    }).then(() => qc.invalidateQueries({ queryKey: ["dashboard-prefs"] })).catch(() => {});
    void triggerNativeHaptic(ImpactStyle.Light);
    toast(`Moved "${fromParent}"`);
  };

  const handleDragPointerDown = (e: React.PointerEvent<HTMLElement>, fromParent: string) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    const handle = e.currentTarget;
    try {
      handle.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }

    setDraggingParent(fromParent);
    void triggerNativeHaptic(ImpactStyle.Light);

    let currentOver: { parent: string; pos: "before" | "after" } | null = null;
    let lastClientY = e.clientY;
    let autoScrollRaf: number | null = null;

    const updateTargetFromPoint = (clientX: number, clientY: number) => {
      const el = document.elementFromPoint(clientX, clientY);
      const cardEl = el?.closest("[data-cat-parent]") as HTMLElement | null;
      const targetParent = cardEl?.getAttribute("data-cat-parent");
      if (!cardEl || !targetParent || targetParent === fromParent) {
        if (currentOver !== null) {
          currentOver = null;
          setDragOverInfo(null);
        }
        return;
      }
      const rect = cardEl.getBoundingClientRect();
      const pos: "before" | "after" = clientY > rect.top + rect.height / 2 ? "after" : "before";
      if (!currentOver || currentOver.parent !== targetParent || currentOver.pos !== pos) {
        const changedParent = currentOver?.parent !== targetParent;
        currentOver = { parent: targetParent, pos };
        setDragOverInfo(currentOver);
        if (changedParent) {
          void triggerNativeHaptic(ImpactStyle.Light);
        }
      }
    };

    const tickAutoScroll = () => {
      const edge = 72;
      const vh = window.innerHeight;
      if (lastClientY < edge) {
        const strength = Math.max(2, Math.round(((edge - lastClientY) / edge) * 14));
        window.scrollBy(0, -strength);
      } else if (lastClientY > vh - edge) {
        const strength = Math.max(2, Math.round(((lastClientY - (vh - edge)) / edge) * 14));
        window.scrollBy(0, strength);
      }
      autoScrollRaf = window.requestAnimationFrame(tickAutoScroll);
    };
    autoScrollRaf = window.requestAnimationFrame(tickAutoScroll);

    const onMove = (ev: PointerEvent) => {
      if (ev.cancelable) ev.preventDefault();
      lastClientY = ev.clientY;
      updateTargetFromPoint(ev.clientX, ev.clientY);
    };

    const cleanup = () => {
      if (autoScrollRaf !== null) {
        window.cancelAnimationFrame(autoScrollRaf);
        autoScrollRaf = null;
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      try {
        if (handle.hasPointerCapture?.(e.pointerId)) {
          handle.releasePointerCapture(e.pointerId);
        }
      } catch {
        /* ignore */
      }
    };

    const onUp = () => {
      cleanup();
      if (currentOver && currentOver.parent !== fromParent) {
        moveCategory(fromParent, currentOver.parent, currentOver.pos);
      }
      setDraggingParent(null);
      setDragOverInfo(null);
    };

    const onCancel = () => {
      cleanup();
      setDraggingParent(null);
      setDragOverInfo(null);
    };

    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  const allCollapsed = visibleTree.length > 0 && visibleTree.every((g) => !activeExpanded.has(g.parent));

  const toggleCollapse = (parent: string) => {
    const next = new Set(activeExpanded);
    if (next.has(parent)) next.delete(parent);
    else next.add(parent);
    setExpandedParents(next);
  };

  const ensureExpanded = (parent: string) => {
    if (activeExpanded.has(parent)) return;
    const next = new Set(activeExpanded);
    next.add(parent);
    setExpandedParents(next);
  };

  const toggleCollapseAll = () => {
    if (allCollapsed) {
      setExpandedParents(new Set(visibleTree.map((g) => g.parent)));
    } else {
      setExpandedParents(new Set());
    }
  };

  const openMergeFor = (id = "") => {
    setMergeSourceId(id);
    setMergeOpen(true);
  };

  const subtitleParts = [
    counts.total > 0 ? `${counts.total} categor${counts.total === 1 ? "y" : "ies"}` : "Configure categories",
  ];
  if (counts.inactive > 0) subtitleParts.push(`${counts.inactive} inactive`);
  if (canReorder) subtitleParts.push("Drag ⋮⋮ to reorder");

  return (
    <div className="flex flex-col gap-3 sm:gap-4">
      <PageHeader
        title="Categories & Sub-categories"
        subtitle={subtitleParts.join(" · ")}
        actions={
          <div className="flex w-full items-center justify-end gap-1.5 sm:w-auto">
            {allCategories.length > 1 && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-compact-control="true"
                onClick={() => openMergeFor("")}
                aria-label="Merge categories"
                className="h-9 shrink-0 px-2.5 sm:px-3"
              >
                <GitMerge className="size-3.5" aria-hidden />
                <span>Merge</span>
              </Button>
            )}
            {visibleTree.length > 0 && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-compact-control="true"
                onClick={toggleCollapseAll}
                aria-label={allCollapsed ? "Expand all categories" : "Collapse all categories"}
                title={allCollapsed ? "Expand all" : "Collapse all"}
                className="size-9 shrink-0 p-0 sm:w-auto sm:px-3"
              >
                {allCollapsed ? (
                  <>
                    <ChevronsUpDown className="size-4" aria-hidden />
                    <span className="hidden sm:inline">Expand all</span>
                  </>
                ) : (
                  <>
                    <ChevronsDownUp className="size-4" aria-hidden />
                    <span className="hidden sm:inline">Collapse all</span>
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
              className="h-9 shrink-0 px-2.5 sm:px-3"
            >
              {showAddForm ? (
                <>
                  <X className="size-3.5" aria-hidden />
                  <span>Close</span>
                </>
              ) : (
                <>
                  <Plus className="size-3.5" aria-hidden />
                  <span>Add</span>
                  <span className="hidden sm:inline"> Category</span>
                </>
              )}
            </Button>
          </div>
        }
      />

      {/* Status filter pills (only shown once at least one category is inactive) */}
      {counts.inactive > 0 && (
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter categories by status">
          {(
            [
              { key: "all", label: `All (${counts.total})` },
              { key: "active", label: `Active (${counts.active})` },
              { key: "inactive", label: `Inactive (${counts.inactive})` },
            ] as const
          ).map((tab) => {
            const active = effectiveStatusFilter === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                data-compact-control="true"
                onClick={() => setStatusFilter(tab.key)}
                className={cn(
                  "inline-flex h-7 items-center rounded-full border px-2.5 text-xs font-medium transition-colors",
                  active
                    ? "border-primary bg-primary text-white"
                    : "border-border bg-surface text-muted hover:bg-surface-2 hover:text-fg",
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      )}

      {showAddForm && (
        <div className="rounded-xl border border-border bg-surface p-3 shadow-2xs sm:p-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createMut.mutate({ parent: newParent, sub: newSub });
            }}
            className="grid items-center gap-2.5 sm:grid-cols-[1fr_1fr_auto]"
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
                    autoCorrect="on"
                    autoCapitalize="sentences"
                    spellCheck={true}
                    autoFocus
                  />
                  <datalist id={`${id}-parents`}>
                    {fullTree.map((g) => (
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
                  autoCorrect="on"
                  autoCapitalize="sentences"
                  spellCheck={true}
                />
              )}
            </Field>

            <div className="flex sm:self-center sm:pt-0">
              <Button
                type="submit"
                loading={createMut.isPending}
                className="h-10 min-h-[40px] w-full px-5 text-sm font-semibold sm:w-auto"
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
        <div className="flex flex-col gap-2">
          {Array.from({ length: 4 }).map((_, idx) => (
            <Card key={idx} compact className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Skeleton className="size-6 rounded-lg" />
                <Skeleton className="h-4 w-28" />
              </div>
              <Skeleton className="h-4 w-16" />
            </Card>
          ))}
        </div>
      ) : visibleTree.length === 0 ? (
        <Card>
          <EmptyState title={fullTree.length === 0 ? "No categories yet" : "No matching categories"}>
            {fullTree.length === 0 ? (
              <>
                Tap <strong>Add</strong> above to create a main category (e.g. <strong>Food</strong>) and sub-categories (e.g. <strong>Groceries</strong>, <strong>Dining Out</strong>).
              </>
            ) : (
              <>Switch the status filter back to <strong>All</strong> to view other categories.</>
            )}
          </EmptyState>
        </Card>
      ) : (
        <div className="flex flex-col gap-2">
          {visibleTree.map((group) => {
            const parentRes = group.parentResource;
            const parentUsed = parentRes ? isCategoryUsed(parentRes) || confirmedUsedIds.has(parentRes.id) : false;
            const parentInactive = parentRes ? inactiveIdSet.has(String(parentRes.id)) : false;
            const isEditingParent = parentRes && editId === parentRes.id;
            const isCollapsed = !activeExpanded.has(group.parent);
            const isDragging = draggingParent === group.parent;
            const dropPos = dragOverInfo?.parent === group.parent && !isDragging ? dragOverInfo.pos : null;
            const directBudgetId =
              Object.entries(categoryBudgetMap).find(
                ([k]) => k.toLowerCase() === group.parent.toLowerCase(),
              )?.[1] ?? "";
            const directBudgetName = directBudgetId
              ? activeBudgets.find((b) => String(b.id) === directBudgetId)?.attributes.name
              : undefined;

            return (
              <Card
                key={group.parent}
                compact
                data-cat-parent={group.parent}
                className={cn(
                  "relative flex flex-col gap-2 rounded-xl px-2.5 py-2 transition-[transform,box-shadow,opacity,border-color] duration-150 sm:px-3 sm:py-2.5",
                  isDragging && "z-10 scale-[1.015] border-primary/50 opacity-85 shadow-lg ring-2 ring-primary/30",
                  dropPos !== null && "border-primary/40 bg-primary-soft/10",
                )}
              >
                {dropPos === "before" && (
                  <span
                    aria-hidden
                    className="pointer-events-none absolute -top-[5px] right-2 left-2 h-1 rounded-full bg-primary shadow-xs"
                  />
                )}
                {dropPos === "after" && (
                  <span
                    aria-hidden
                    className="pointer-events-none absolute right-2 -bottom-[5px] left-2 h-1 rounded-full bg-primary shadow-xs"
                  />
                )}

                {/* Parent Category Row */}
                <div
                  className={cn(
                    "flex items-center justify-between gap-2",
                    (!isCollapsed || quickAddUnderParent === group.parent) && "border-b border-border/60 pb-2",
                  )}
                >
                  {isEditingParent ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        updateMut.mutate({ id: parentRes.id, name: editName });
                      }}
                      className="flex flex-1 items-center gap-1.5"
                    >
                      <Input
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                        aria-label="Category name"
                        className="h-8 text-base md:text-xs"
                        autoFocus
                      />
                      <Button type="submit" size="icon" variant="primary" data-compact-control="true" className="size-8 shrink-0" aria-label="Save">
                        <Check className="size-3.5" />
                      </Button>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        data-compact-control="true"
                        className="size-8 shrink-0"
                        onClick={() => setEditId(null)}
                        aria-label="Cancel"
                      >
                        <X className="size-3.5" />
                      </Button>
                    </form>
                  ) : (
                    <>
                      <div className={cn("flex min-w-0 flex-1 items-center gap-1", parentInactive && "opacity-60")}>
                        {/* Unified Touch & Mouse Drag Handle */}
                        {canReorder && (
                          <button
                            type="button"
                            data-compact-control="true"
                            onPointerDown={(e) => handleDragPointerDown(e, group.parent)}
                            aria-label={`Drag to reorder ${group.parent}`}
                            title="Drag to reorder"
                            className="flex size-6 shrink-0 touch-none select-none cursor-grab items-center justify-center rounded-md text-muted/60 transition-colors hover:bg-surface-2 hover:text-fg active:cursor-grabbing active:bg-primary-soft/50 active:text-primary"
                          >
                            <GripVertical className="size-4" aria-hidden />
                          </button>
                        )}

                        <button
                          type="button"
                          data-compact-control="true"
                          onClick={() => toggleCollapse(group.parent)}
                          aria-expanded={!isCollapsed}
                          aria-label={isCollapsed ? `Expand ${group.parent}` : `Collapse ${group.parent}`}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                        >
                          {isCollapsed ? (
                            <ChevronRight className="size-3.5 shrink-0 text-muted" aria-hidden />
                          ) : (
                            <ChevronDown className="size-3.5 shrink-0 text-muted" aria-hidden />
                          )}

                          <ResourceIconBadge
                            entityType="category"
                            entityId={parentRes?.id ?? group.parent}
                            defaultIcon={inferCategoryDefaultStyle(group.parent).icon}
                            defaultColor={inferCategoryDefaultStyle(group.parent).color}
                            size="sm"
                          />

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <h2 className="truncate text-sm font-semibold text-fg">{group.parent}</h2>
                              {group.subcategories.length > 0 && (
                                <span className="shrink-0 rounded-full bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted">
                                  {group.subcategories.length}
                                </span>
                              )}
                              {parentInactive && (
                                <span className="shrink-0 rounded-full border border-warning/30 bg-warning-soft/50 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-warning">
                                  Inactive
                                </span>
                              )}
                            </div>
                          </div>
                        </button>
                      </div>

                      {/* Right side of parent header: compact collapsed mobile pill + desktop inline controls */}
                      <div className="flex shrink-0 items-center gap-1.5">
                        {isCollapsed && activeBudgets.length > 0 && directBudgetName && (
                          <button
                            type="button"
                            data-compact-control="true"
                            onClick={() =>
                              setBudgetPickerTarget({
                                categoryName: group.parent,
                                displayLabel: group.parent,
                                isSub: false,
                                parentName: group.parent,
                                directBudgetId,
                              })
                            }
                            className="inline-flex h-6 max-w-[92px] items-center rounded-md border border-primary/25 bg-primary-soft/50 px-1.5 text-[10px] font-semibold text-primary transition hover:bg-primary-soft sm:hidden"
                            title={`Default budget: ${directBudgetName} (tap to change)`}
                          >
                            <span className="truncate">{directBudgetName}</span>
                          </button>
                        )}

                        {/* Desktop inline controls */}
                        <div className="hidden items-center gap-1 sm:flex">
                          {activeBudgets.length > 0 && (
                            <button
                              type="button"
                              data-compact-control="true"
                              onClick={() =>
                                setBudgetPickerTarget({
                                  categoryName: group.parent,
                                  displayLabel: group.parent,
                                  isSub: false,
                                  parentName: group.parent,
                                  directBudgetId,
                                })
                              }
                              aria-label={`Default budget for ${group.parent}`}
                              className={cn(
                                "inline-flex h-7 max-w-[140px] items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors",
                                directBudgetName
                                  ? "border-primary/30 bg-primary-soft/40 text-primary hover:bg-primary-soft/70"
                                  : "border-border/70 bg-surface-2/60 text-muted hover:bg-surface-2 hover:text-fg",
                              )}
                            >
                              <span className="truncate">{directBudgetName ?? "Budget"}</span>
                              <ChevronDown className="size-3 shrink-0 opacity-70" aria-hidden />
                            </button>
                          )}
                          <button
                            type="button"
                            data-compact-control="true"
                            onClick={() => {
                              ensureExpanded(group.parent);
                              setQuickAddUnderParent(
                                quickAddUnderParent === group.parent ? null : group.parent,
                              );
                              setQuickSubName("");
                            }}
                            aria-label={`Add sub-category under ${group.parent}`}
                            title="Add sub-category"
                            className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-surface-2/70 text-fg transition-colors hover:bg-surface-2"
                          >
                            <Plus className="size-3.5" aria-hidden />
                          </button>
                          {parentRes && (
                            <>
                              {allCategories.length > 1 && (
                                <button
                                  type="button"
                                  data-compact-control="true"
                                  onClick={() => openMergeFor(parentRes.id)}
                                  aria-label={`Merge ${group.parent}`}
                                  title="Merge into another category"
                                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                                >
                                  <GitMerge className="size-3" aria-hidden />
                                </button>
                              )}
                              <button
                                type="button"
                                data-compact-control="true"
                                onClick={() => {
                                  setEditId(parentRes.id);
                                  setEditName(parentRes.attributes.name);
                                }}
                                aria-label={`Rename ${group.parent}`}
                                title="Rename category"
                                className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                              >
                                <Pencil className="size-3" aria-hidden />
                              </button>
                              {parentUsed ? (
                                <button
                                  type="button"
                                  data-compact-control="true"
                                  disabled={toggleActiveMut.isPending}
                                  onClick={() =>
                                    toggleActiveMut.mutate({
                                      id: parentRes.id,
                                      name: group.parent,
                                      nextActive: parentInactive,
                                    })
                                  }
                                  aria-label={parentInactive ? `Mark ${group.parent} active` : `Mark ${group.parent} inactive`}
                                  title={parentInactive ? "Used category — tap to activate" : "Used category — tap to deactivate"}
                                  className={cn(
                                    "inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors",
                                    parentInactive
                                      ? "border-warning/40 bg-warning-soft/50 text-warning hover:bg-warning-soft"
                                      : "border-success/35 bg-success-soft/40 text-success hover:bg-success-soft/70",
                                  )}
                                >
                                  {parentInactive ? (
                                    <>
                                      <EyeOff className="size-3" aria-hidden />
                                      <span>Inactive</span>
                                    </>
                                  ) : (
                                    <>
                                      <Eye className="size-3" aria-hidden />
                                      <span>Active</span>
                                    </>
                                  )}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  data-compact-control="true"
                                  disabled={checkingDeleteId === parentRes.id}
                                  onClick={() => void requestDelete(parentRes.id, group.parent)}
                                  aria-label={`Delete ${group.parent}`}
                                  title="Unused category — delete"
                                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30 disabled:opacity-50"
                                >
                                  {checkingDeleteId === parentRes.id ? (
                                    <Loader2 className="size-3 animate-spin" aria-hidden />
                                  ) : (
                                    <Trash2 className="size-3" aria-hidden />
                                  )}
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    </>
                  )}
                </div>

                {/* Compact Mobile Action Strip (shown only when expanded) */}
                {!isEditingParent && !isCollapsed && (
                  <div className="flex items-center gap-1.5 sm:hidden">
                    {activeBudgets.length > 0 && (
                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() =>
                          setBudgetPickerTarget({
                            categoryName: group.parent,
                            displayLabel: group.parent,
                            isSub: false,
                            parentName: group.parent,
                            directBudgetId,
                          })
                        }
                        aria-label={`Default budget for ${group.parent}`}
                        className={cn(
                          "inline-flex h-7 min-w-0 flex-1 items-center justify-between gap-1 rounded-lg border px-2 text-xs font-medium transition-colors",
                          directBudgetName
                            ? "border-primary/30 bg-primary-soft/40 text-primary"
                            : "border-border/70 bg-surface-2/60 text-muted",
                        )}
                      >
                        <span className="truncate">
                          {directBudgetName ? `Budget: ${directBudgetName}` : "Link budget…"}
                        </span>
                        <ChevronDown className="size-3 shrink-0 opacity-70" aria-hidden />
                      </button>
                    )}
                    <button
                      type="button"
                      data-compact-control="true"
                      onClick={() => {
                        setQuickAddUnderParent(
                          quickAddUnderParent === group.parent ? null : group.parent,
                        );
                        setQuickSubName("");
                      }}
                      aria-label={`Add sub-category under ${group.parent}`}
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border/80 bg-surface-2/70 px-2 text-xs font-medium text-fg transition-colors hover:bg-surface-2"
                    >
                      <Plus className="size-3.5" aria-hidden />
                      <span>Sub</span>
                    </button>
                    {parentRes && (
                      <>
                        {allCategories.length > 1 && (
                          <button
                            type="button"
                            data-compact-control="true"
                            onClick={() => openMergeFor(parentRes.id)}
                            aria-label={`Merge ${group.parent}`}
                            className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                          >
                            <GitMerge className="size-3" aria-hidden />
                          </button>
                        )}
                        <button
                          type="button"
                          data-compact-control="true"
                          onClick={() => {
                            setEditId(parentRes.id);
                            setEditName(parentRes.attributes.name);
                          }}
                          aria-label={`Rename ${group.parent}`}
                          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                        >
                          <Pencil className="size-3" aria-hidden />
                        </button>
                        {parentUsed ? (
                          <button
                            type="button"
                            data-compact-control="true"
                            disabled={toggleActiveMut.isPending}
                            onClick={() =>
                              toggleActiveMut.mutate({
                                id: parentRes.id,
                                name: group.parent,
                                nextActive: parentInactive,
                              })
                            }
                            aria-label={parentInactive ? `Mark ${group.parent} active` : `Mark ${group.parent} inactive`}
                            className={cn(
                              "inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border px-2 text-[11px] font-medium transition-colors",
                              parentInactive
                                ? "border-warning/40 bg-warning-soft/50 text-warning"
                                : "border-success/35 bg-success-soft/40 text-success",
                            )}
                          >
                            {parentInactive ? (
                              <>
                                <EyeOff className="size-3" aria-hidden />
                                <span>Inactive</span>
                              </>
                            ) : (
                              <>
                                <Eye className="size-3" aria-hidden />
                                <span>Active</span>
                              </>
                            )}
                          </button>
                        ) : (
                          <button
                            type="button"
                            data-compact-control="true"
                            disabled={checkingDeleteId === parentRes.id}
                            onClick={() => void requestDelete(parentRes.id, group.parent)}
                            aria-label={`Delete ${group.parent}`}
                            className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30 disabled:opacity-50"
                          >
                            {checkingDeleteId === parentRes.id ? (
                              <Loader2 className="size-3 animate-spin" aria-hidden />
                            ) : (
                              <Trash2 className="size-3" aria-hidden />
                            )}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* Quick inline add sub-category under this parent */}
                {quickAddUnderParent === group.parent && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      createMut.mutate({ parent: group.parent, sub: quickSubName });
                    }}
                    className="flex items-center gap-1.5 rounded-lg bg-surface-2 p-2"
                  >
                    <Input
                      value={quickSubName}
                      onChange={(e) => setQuickSubName(e.target.value)}
                      placeholder={`New sub under ${group.parent}…`}
                      className="h-8 min-w-0 flex-1 text-base md:text-xs"
                      autoFocus
                      required
                    />
                    <Button type="submit" size="sm" data-compact-control="true" className="h-8 shrink-0 px-2.5" loading={createMut.isPending}>
                      <Check className="size-3.5" aria-hidden />
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      data-compact-control="true"
                      className="h-8 shrink-0 px-2.5"
                      onClick={() => setQuickAddUnderParent(null)}
                    >
                      <X className="size-3.5" aria-hidden />
                    </Button>
                  </form>
                )}

                {/* Sub-categories list (hidden when collapsed) */}
                {!isCollapsed && (
                  group.subcategories.length === 0 ? (
                    <p className="px-1 text-[11px] text-muted">
                      No sub-categories yet. Tap <strong>+ Sub</strong> to add one.
                    </p>
                  ) : (
                    <ul className="divide-y divide-border/60 pl-1.5 sm:pl-4">
                      {group.subcategories.map(({ sub, full, resource }) => {
                        const isEditingSub = editId === resource.id;
                        const subUsed = isCategoryUsed(resource) || confirmedUsedIds.has(resource.id);
                        const subInactive = inactiveIdSet.has(String(resource.id));
                        const directSubBudgetId =
                          Object.entries(categoryBudgetMap).find(
                            ([k]) => k.toLowerCase() === full.toLowerCase(),
                          )?.[1] ?? "";
                        const directSubBudgetName = directSubBudgetId
                          ? activeBudgets.find((b) => String(b.id) === directSubBudgetId)?.attributes.name
                          : undefined;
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
                          <li key={resource.id} className="flex items-center justify-between gap-2 py-1.5">
                            {isEditingSub ? (
                              <form
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  updateMut.mutate({ id: resource.id, name: formatCategoryName(group.parent, editName) });
                                }}
                                className="flex flex-1 items-center gap-1.5"
                              >
                                <Input
                                  value={editName}
                                  onChange={(e) => setEditName(e.target.value)}
                                  aria-label="Sub-category name"
                                  className="h-8 text-base md:text-xs"
                                  autoFocus
                                />
                                <Button type="submit" size="icon" variant="primary" data-compact-control="true" className="size-7 shrink-0" aria-label="Save">
                                  <Check className="size-3.5" />
                                </Button>
                                <Button
                                  type="button"
                                  size="icon"
                                  variant="ghost"
                                  data-compact-control="true"
                                  className="size-7 shrink-0"
                                  onClick={() => setEditId(null)}
                                  aria-label="Cancel"
                                >
                                  <X className="size-3.5" />
                                </Button>
                              </form>
                            ) : (
                              <>
                                <div className={cn("flex min-w-0 flex-1 items-center gap-2", subInactive && "opacity-60")}>
                                  <ResourceIconBadge
                                    entityType="category"
                                    entityId={resource.id}
                                    defaultIcon={inferCategoryDefaultStyle(full).icon}
                                    defaultColor={inferCategoryDefaultStyle(full).color}
                                    size="sm"
                                  />
                                  <div className="min-w-0 flex-1">
                                    <p className="truncate text-[13px] font-medium leading-tight text-fg">
                                      {sub}
                                    </p>
                                    {subInactive && (
                                      <span className="mt-0.5 inline-flex items-center rounded-full border border-warning/30 bg-warning-soft/50 px-1.5 py-0.5 text-[9px] font-semibold leading-none text-warning">
                                        Inactive
                                      </span>
                                    )}
                                  </div>
                                </div>

                                <div className="flex shrink-0 items-center gap-1">
                                  {activeBudgets.length > 0 && (
                                    <button
                                      type="button"
                                      data-compact-control="true"
                                      onClick={() =>
                                        setBudgetPickerTarget({
                                          categoryName: full,
                                          displayLabel: `${group.parent} › ${sub}`,
                                          isSub: true,
                                          parentName: group.parent,
                                          directBudgetId: directSubBudgetId,
                                          inheritedBudgetName,
                                        })
                                      }
                                      aria-label={`Default budget for ${full}`}
                                      className={cn(
                                        "inline-flex h-7 max-w-[76px] items-center gap-0.5 rounded-md border px-1.5 text-[11px] font-medium transition-colors sm:max-w-[140px] sm:px-2",
                                        directSubBudgetName
                                          ? "border-primary/35 bg-primary-soft/50 text-primary hover:bg-primary-soft"
                                          : inheritedBudgetName
                                            ? "border-dashed border-border bg-surface-2/40 text-muted hover:text-fg"
                                            : "border-border/70 bg-surface text-muted/80 hover:text-fg",
                                      )}
                                      title={
                                        directSubBudgetName
                                          ? `Linked to ${directSubBudgetName}`
                                          : inheritedBudgetName
                                            ? `Inherits ${inheritedBudgetName} from ${group.parent}`
                                            : "Set budget override"
                                      }
                                    >
                                      <span className="truncate">
                                        {directSubBudgetName ?? inheritedBudgetName ?? "Budget"}
                                      </span>
                                      <ChevronDown className="size-3 shrink-0 opacity-60" aria-hidden />
                                    </button>
                                  )}
                                  {allCategories.length > 1 && (
                                    <button
                                      type="button"
                                      data-compact-control="true"
                                      onClick={() => openMergeFor(resource.id)}
                                      aria-label={`Merge ${full}`}
                                      title="Merge into another category"
                                      className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                                    >
                                      <GitMerge className="size-3" aria-hidden />
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    data-compact-control="true"
                                    onClick={() => {
                                      setEditId(resource.id);
                                      setEditName(sub);
                                    }}
                                    aria-label={`Rename ${full}`}
                                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                                  >
                                    <Pencil className="size-3" aria-hidden />
                                  </button>
                                  {subUsed ? (
                                    <button
                                      type="button"
                                      data-compact-control="true"
                                      disabled={toggleActiveMut.isPending}
                                      onClick={() =>
                                        toggleActiveMut.mutate({
                                          id: resource.id,
                                          name: full,
                                          nextActive: subInactive,
                                        })
                                      }
                                      aria-label={subInactive ? `Mark ${full} active` : `Mark ${full} inactive`}
                                      title={subInactive ? "Used category — tap to activate" : "Used category — tap to deactivate"}
                                      className={cn(
                                        "inline-flex size-7 shrink-0 items-center justify-center gap-1 rounded-md border text-[11px] font-medium transition-colors sm:w-auto sm:px-2",
                                        subInactive
                                          ? "border-warning/40 bg-warning-soft/50 text-warning hover:bg-warning-soft"
                                          : "border-success/35 bg-success-soft/40 text-success hover:bg-success-soft/70",
                                      )}
                                    >
                                      {subInactive ? (
                                        <>
                                          <EyeOff className="size-3" aria-hidden />
                                          <span className="hidden sm:inline">Inactive</span>
                                        </>
                                      ) : (
                                        <>
                                          <Eye className="size-3" aria-hidden />
                                          <span className="hidden sm:inline">Active</span>
                                        </>
                                      )}
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      data-compact-control="true"
                                      disabled={checkingDeleteId === resource.id}
                                      onClick={() => void requestDelete(resource.id, full)}
                                      aria-label={`Delete ${full}`}
                                      title="Unused category — delete"
                                      className="inline-flex size-7 shrink-0 items-center justify-center rounded-md border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30 disabled:opacity-50"
                                    >
                                      {checkingDeleteId === resource.id ? (
                                        <Loader2 className="size-3 animate-spin" aria-hidden />
                                      ) : (
                                        <Trash2 className="size-3" aria-hidden />
                                      )}
                                    </button>
                                  )}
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

      {/* Compact Budget Picker Sheet */}
      <ModalSheet
        open={budgetPickerTarget !== null}
        onClose={() => setBudgetPickerTarget(null)}
        title={budgetPickerTarget ? `Budget · ${budgetPickerTarget.displayLabel}` : "Select budget"}
        subtitle={
          budgetPickerTarget?.isSub
            ? `Choose an override, or inherit from ${budgetPickerTarget.parentName}.`
            : "Applies to all sub-categories unless overridden individually."
        }
        maxWidth="max-w-sm"
      >
        {budgetPickerTarget && (
          <div className="flex flex-col gap-1.5">
            <button
              type="button"
              data-compact-control="true"
              onClick={() => {
                linkCategoryBudgetMut.mutate({
                  categoryName: budgetPickerTarget.categoryName,
                  budgetId: "",
                });
                setBudgetPickerTarget(null);
              }}
              className={cn(
                "flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-left text-sm transition-colors",
                !budgetPickerTarget.directBudgetId
                  ? "border-primary bg-primary-soft/40 font-semibold text-primary"
                  : "border-border bg-surface text-fg hover:bg-surface-2",
              )}
            >
              <span className="truncate">
                {budgetPickerTarget.isSub && budgetPickerTarget.inheritedBudgetName
                  ? `Inherit (${budgetPickerTarget.inheritedBudgetName})`
                  : "No budget"}
              </span>
              {!budgetPickerTarget.directBudgetId && <Check className="size-4 shrink-0" aria-hidden />}
            </button>

            {activeBudgets.map((b) => {
              const selected = budgetPickerTarget.directBudgetId === String(b.id);
              return (
                <button
                  key={b.id}
                  type="button"
                  data-compact-control="true"
                  onClick={() => {
                    linkCategoryBudgetMut.mutate({
                      categoryName: budgetPickerTarget.categoryName,
                      budgetId: String(b.id),
                    });
                    setBudgetPickerTarget(null);
                  }}
                  className={cn(
                    "flex w-full items-center justify-between gap-2.5 rounded-xl border px-3 py-2 text-left text-sm transition-colors",
                    selected
                      ? "border-primary bg-primary-soft/40 font-semibold text-primary"
                      : "border-border bg-surface text-fg hover:bg-surface-2",
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <ResourceIconBadge
                      entityType="budget"
                      entityId={b.id}
                      defaultIcon="PiggyBank"
                      size="sm"
                      editable={false}
                    />
                    <span className="truncate">{b.attributes.name}</span>
                  </div>
                  {selected && <Check className="size-4 shrink-0" aria-hidden />}
                </button>
              );
            })}
          </div>
        )}
      </ModalSheet>

      <MergeCategoriesModal
        open={mergeOpen}
        onClose={() => setMergeOpen(false)}
        categories={allCategories}
        initialSourceId={mergeSourceId}
        categoryBudgetMap={categoryBudgetMap}
        inactiveCategoryIds={inactiveCategoryIds}
      />

      <ConfirmSheet
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => {
          if (!pendingDelete) return;
          delMut.mutate(pendingDelete, { onSettled: () => setPendingDelete(null) });
        }}
        title={`Delete unused category “${pendingDelete?.name ?? ""}”?`}
        description="This category has no transactions and will be permanently removed."
        confirmLabel="Delete category"
        loading={delMut.isPending}
      />
    </div>
  );
}
