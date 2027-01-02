"use client";

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import { Check, Paperclip, Trash2, X } from "lucide-react";
import { api, type BudgetPayload } from "@/lib/firefly/api";
import { companionFetch } from "@/lib/offline-sync";
import type { AutoBudgetPeriod, AutoBudgetType, Budget, Resource } from "@/lib/firefly/types";
import type { DashboardPreferences } from "@/lib/dashboard-cards";
import {
  billIdsForBudget,
  normalizeBillToMonthlyAmount,
  resolveEffectiveBillBudgetMap,
  saveLocalBillBudgetMap,
} from "@/lib/bill-budget-links";
import {
  categoriesForBudget,
  resolveEffectiveCategoryBudgetMap,
  saveLocalCategoryBudgetMap,
} from "@/lib/category-budget-links";
import {
  analyzeUnbudgetedSpending,
  buildTargetedBudgetAssignmentPatch,
} from "@/lib/budget-analytics";
import { getEnabledCurrencies } from "@/lib/currency-settings";
import { useCurrencies, usePrimaryCurrency } from "@/lib/hooks";
import { cn, monthRange, parseAmount } from "@/lib/utils";
import { Button, Field, Input, ModalSheet, Select } from "@/components/ui";
import { useToast } from "@/components/providers";

export const AUTO_BUDGET_TYPES: Array<{ value: AutoBudgetType; label: string; hint: string }> = [
  { value: "none", label: "No auto-budget", hint: "Set monthly limits manually when needed" },
  {
    value: "reset",
    label: "Set a fixed amount every period",
    hint: "Resets the budget limit to this exact amount each period",
  },
  {
    value: "rollover",
    label: "Add an amount every period",
    hint: "Adds this amount on top of any unspent remainder",
  },
  {
    value: "adjusted",
    label: "Add an amount every period and correct for overspending",
    hint: "Adds this amount and adjusts for overspending from the prior period",
  },
];

export const AUTO_BUDGET_PERIODS: Array<{ value: AutoBudgetPeriod; label: string }> = [
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
  { value: "monthly", label: "Monthly" },
  { value: "quarterly", label: "Quarterly" },
  { value: "half-year", label: "Every half year" },
  { value: "yearly", label: "Yearly" },
];

export interface BudgetFormValues {
  name: string;
  active: boolean;
  autoBudgetType: AutoBudgetType;
  currencyCode: string;
  autoBudgetAmount: string;
  autoBudgetPeriod: AutoBudgetPeriod;
  notes: string;
}

/**
 * Validates and constructs a Firefly III `/api/v1/budgets` payload from form values.
 */
export function buildBudgetPayload(values: BudgetFormValues): BudgetPayload {
  const name = values.name.trim();
  if (!name) {
    throw new Error("Enter a budget name.");
  }

  const payload: BudgetPayload = {
    name,
    active: values.active,
    notes: values.notes.trim() || null,
  };

  if (values.autoBudgetType === "none") {
    payload.auto_budget_type = "none";
    payload.auto_budget_amount = null;
    payload.auto_budget_currency_code = null;
    payload.auto_budget_period = null;
  } else {
    const parsed = parseAmount(values.autoBudgetAmount);
    if (!parsed || new Decimal(parsed).lte(0)) {
      throw new Error("Enter a valid auto-budget amount greater than 0.");
    }
    payload.auto_budget_type = values.autoBudgetType;
    payload.auto_budget_amount = parsed;
    payload.auto_budget_currency_code = values.currencyCode.trim() || undefined;
    payload.auto_budget_period = values.autoBudgetPeriod;
  }

  return payload;
}

function normalizeAutoBudgetType(raw?: string | null): AutoBudgetType {
  if (raw === "reset" || raw === "rollover" || raw === "adjusted") return raw;
  return "none";
}

function normalizeAutoBudgetPeriod(raw?: string | null): AutoBudgetPeriod {
  if (
    raw === "daily" ||
    raw === "weekly" ||
    raw === "monthly" ||
    raw === "quarterly" ||
    raw === "half-year" ||
    raw === "yearly"
  ) {
    return raw;
  }
  return "monthly";
}

export function BudgetConfigModal({
  open,
  onClose,
  budget,
  initialName = "",
}: {
  open: boolean;
  onClose: () => void;
  budget?: Resource<Budget> | null;
  initialName?: string;
}) {
  const [rendered, setRendered] = useState(open);
  const [openSeq, setOpenSeq] = useState(0);
  const [prevOpen, setPrevOpen] = useState(open);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setRendered(true);
      setOpenSeq((n) => n + 1);
    }
  }

  useEffect(() => {
    if (!open && rendered) {
      const timer = window.setTimeout(() => setRendered(false), 240);
      return () => window.clearTimeout(timer);
    }
  }, [open, rendered]);

  if (!open && !rendered) return null;

  return (
    <BudgetConfigModalContent
      key={`${openSeq}-${budget?.id ?? `new-${initialName}`}`}
      open={open}
      onClose={onClose}
      budget={budget}
      initialName={initialName}
    />
  );
}

function BudgetConfigModalContent({
  open,
  onClose,
  budget,
  initialName = "",
}: {
  open: boolean;
  onClose: () => void;
  budget?: Resource<Budget> | null;
  initialName?: string;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const primaryQ = usePrimaryCurrency();
  const currenciesQ = useCurrencies();
  const currencies = getEnabledCurrencies(currenciesQ.data, primaryQ.data?.code);
  const primaryCode = primaryQ.data?.code ?? currencies[0]?.attributes.code ?? "USD";

  const isEdit = Boolean(budget);

  const [name, setName] = useState(() => (budget ? budget.attributes.name || "" : initialName));
  const [active, setActive] = useState(() => (budget ? budget.attributes.active !== false : true));
  const [autoBudgetType, setAutoBudgetType] = useState<AutoBudgetType>(() =>
    budget ? normalizeAutoBudgetType(budget.attributes.auto_budget_type) : "none",
  );
  const [selectedCurrency, setSelectedCurrency] = useState<string | null>(() =>
    budget ? budget.attributes.auto_budget_currency_code || null : null,
  );
  const [autoBudgetAmount, setAutoBudgetAmount] = useState(() =>
    budget && budget.attributes.auto_budget_amount ? String(budget.attributes.auto_budget_amount) : "",
  );
  const [autoBudgetPeriod, setAutoBudgetPeriod] = useState<AutoBudgetPeriod>(() =>
    budget ? normalizeAutoBudgetPeriod(budget.attributes.auto_budget_period) : "monthly",
  );
  const [notes, setNotes] = useState(() => (budget ? budget.attributes.notes || "" : ""));
  const [returnHere, setReturnHere] = useState(false);
  const [attachments, setAttachments] = useState<Array<{ name: string; type: string; dataUrl: string }>>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [linkedCatsDraft, setLinkedCatsDraft] = useState<string[] | null>(null);
  const [linkedBillsDraft, setLinkedBillsDraft] = useState<string[] | null>(null);
  const [backfillCurrentMonth, setBackfillCurrentMonth] = useState(false);

  const month = monthRange(0);
  const categoriesQ = useQuery({
    queryKey: ["categories-list"],
    queryFn: () => api.categories(),
    staleTime: 5 * 60_000,
    enabled: open,
  });
  const billsQ = useQuery({
    queryKey: ["bills-list", month.start, month.end],
    queryFn: () => api.bills(month.start, month.end),
    staleTime: 5 * 60_000,
    enabled: open,
  });
  const budgetsQ = useQuery({
    queryKey: ["budgets-list"],
    queryFn: () => api.budgets(month.start, month.end),
    staleTime: 5 * 60_000,
    enabled: open,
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
    enabled: open,
  });

  const effectiveCategoryBudgetMap = resolveEffectiveCategoryBudgetMap(
    dashboardPrefsQ.data?.categoryBudgetMap,
  );
  const effectiveBillBudgetMap = resolveEffectiveBillBudgetMap(
    dashboardPrefsQ.data?.billBudgetMap,
  );
  const linkedCats =
    linkedCatsDraft ??
    (budget ? categoriesForBudget(effectiveCategoryBudgetMap, budget.id) : []);
  const linkedBillIds =
    linkedBillsDraft ??
    (budget ? billIdsForBudget(effectiveBillBudgetMap, budget.id) : []);

  const activeBills = (billsQ.data ?? []).filter((b) => b.attributes.active !== false);
  const linkedBillsMonthlyTotal = activeBills
    .filter((b) => linkedBillIds.includes(String(b.id)))
    .reduce((sum, b) => sum.plus(normalizeBillToMonthlyAmount(b)), new Decimal(0));

  const toggleLinkedCategory = (catName: string) => {
    const current =
      linkedCatsDraft ??
      (budget ? categoriesForBudget(effectiveCategoryBudgetMap, budget.id) : []);
    const exists = current.some((c) => c.toLowerCase() === catName.toLowerCase());
    setLinkedCatsDraft(
      exists
        ? current.filter((c) => c.toLowerCase() !== catName.toLowerCase())
        : [...current, catName],
    );
  };

  const toggleLinkedBill = (billId: string) => {
    const current =
      linkedBillsDraft ??
      (budget ? billIdsForBudget(effectiveBillBudgetMap, budget.id) : []);
    const exists = current.includes(billId);
    setLinkedBillsDraft(
      exists ? current.filter((id) => id !== billId) : [...current, billId],
    );
  };

  const currencyCode = selectedCurrency ?? primaryCode;
  const currencyDecimals =
    currencies.find((c) => c.attributes.code === currencyCode)?.attributes.decimal_places ?? 2;

  const invalidateAll = () => {
    qc.invalidateQueries({ queryKey: ["budgets"] });
    qc.invalidateQueries({ queryKey: ["budgets-list"] });
    qc.invalidateQueries({ queryKey: ["budget-limits"] });
    qc.invalidateQueries({ queryKey: ["available-budgets"] });
    qc.invalidateQueries({ queryKey: ["transactions"] });
    qc.invalidateQueries({ queryKey: ["dashboard-prefs"] });
  };

  const saveMut = useMutation({
    mutationFn: async () => {
      const payload = buildBudgetPayload({
        name,
        active,
        autoBudgetType,
        currencyCode,
        autoBudgetAmount,
        autoBudgetPeriod,
        notes,
      });

      const res = isEdit && budget
        ? await api.updateBudget(budget.id, payload)
        : await api.createBudget(payload);

      const budgetId = res?.data?.id ?? budget?.id;
      if (budgetId && attachments.length > 0) {
        for (const file of attachments) {
          await api.uploadBudgetAttachment(budgetId, file);
        }
      }

      if (budgetId && (linkedCatsDraft !== null || linkedBillsDraft !== null)) {
        const prefBody: Partial<DashboardPreferences> = {};
        if (linkedCatsDraft !== null) {
          const nextMap: Record<string, string> = {};
          for (const [cat, bId] of Object.entries(effectiveCategoryBudgetMap)) {
            if (bId !== String(budgetId)) {
              nextMap[cat] = bId;
            }
          }
          for (const cat of linkedCatsDraft) {
            nextMap[cat] = String(budgetId);
          }
          saveLocalCategoryBudgetMap(nextMap);
          prefBody.categoryBudgetMap = nextMap;
        }
        if (linkedBillsDraft !== null) {
          const nextBillMap: Record<string, string> = {};
          for (const [billId, bId] of Object.entries(effectiveBillBudgetMap)) {
            if (bId !== String(budgetId)) {
              nextBillMap[billId] = bId;
            }
          }
          for (const billId of linkedBillsDraft) {
            nextBillMap[billId] = String(budgetId);
          }
          saveLocalBillBudgetMap(nextBillMap);
          prefBody.billBudgetMap = nextBillMap;
        }
        try {
          await companionFetch("/api/companion/dashboard", {
            method: "PUT",
            label: "Save budget links",
            body: prefBody,
          });
        } catch {
          // LocalStorage fallback already saved for offline / standalone APK mode
        }
      }

      let backfilledCount = 0;
      if (budgetId && backfillCurrentMonth && linkedCats.length > 0) {
        const targetMap: Record<string, string> = {};
        for (const cat of linkedCats) {
          targetMap[cat] = String(budgetId);
        }
        const monthTxs = await api.transactionsInRange(month.start, month.end, "withdrawal");
        const unbudgeted = analyzeUnbudgetedSpending({
          groups: monthTxs,
          rangeStart: month.start,
          rangeEnd: month.end,
          targetCurrency: currencyCode,
          categoryBudgetMap: targetMap,
          activeBudgets: [{ id: String(budgetId), attributes: { name: payload.name, active: payload.active } }],
        });
        for (const item of unbudgeted.autoAssignableGroups) {
          await api.updateTransaction(
            item.group.id,
            buildTargetedBudgetAssignmentPatch(item.group, item.assignments),
            item.group.attributes.group_title ?? undefined,
          );
          backfilledCount += item.assignments.length;
        }
      }

      return { res, backfilledCount };
    },
    onSuccess: ({ backfilledCount }) => {
      invalidateAll();
      setLinkedCatsDraft(null);
      setLinkedBillsDraft(null);
      setBackfillCurrentMonth(false);
      if (!isEdit && returnHere) {
        toast(
          backfilledCount > 0
            ? `Budget stored & backfilled ${backfilledCount} expense${backfilledCount === 1 ? "" : "s"}`
            : "Budget stored — ready to create another",
        );
        setName("");
        setAutoBudgetAmount("");
        setNotes("");
        setAttachments([]);
      } else {
        toast(
          backfilledCount > 0
            ? `${isEdit ? "Budget updated" : "Budget created"} · Backfilled ${backfilledCount} expense${backfilledCount === 1 ? "" : "s"}`
            : isEdit
              ? "Budget updated"
              : "Budget created",
        );
        onClose();
      }
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const deleteMut = useMutation({
    mutationFn: async () => {
      if (!budget) return;
      await api.deleteBudget(budget.id);
    },
    onSuccess: () => {
      invalidateAll();
      toast("Budget deleted");
      onClose();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    for (const file of files) {
      if (file.size > 100 * 1024 * 1024) {
        toast(`${file.name} exceeds 100 MB limit`, "error");
        continue;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === "string") {
          setAttachments((prev) => [
            ...prev,
            { name: file.name, type: file.type || "application/octet-stream", dataUrl: reader.result as string },
          ]);
        }
      };
      reader.readAsDataURL(file);
    }
    e.target.value = "";
  };

  const selectedTypeMeta = AUTO_BUDGET_TYPES.find((t) => t.value === autoBudgetType);

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      title={isEdit ? `Configure Budget · ${budget?.attributes.name}` : "Create a new budget"}
      subtitle={
        isEdit
          ? "Update budget settings, auto-budget schedule, active state, or attachments"
          : "Configure name, optional auto-budget schedule, currency, and attachments"
      }
      maxWidth="max-w-xl"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          saveMut.mutate();
        }}
        className="flex flex-col gap-4"
      >
        {/* Mandatory fields */}
        <div className="rounded-xl border border-border bg-surface-2/40 p-3.5 flex flex-col gap-3">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted">Mandatory fields</p>
          <Field label="Name">
            {(id) => (
              <Input
                id={id}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Groceries, Dining Out, Subscriptions"
                required
                autoFocus
              />
            )}
          </Field>
        </div>

        {/* Optional fields */}
        <div className="rounded-xl border border-border bg-surface-2/40 p-3.5 flex flex-col gap-3">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted">Optional fields</p>

          <Field label="Auto-budget" hint={selectedTypeMeta?.hint}>
            {(id) => (
              <Select
                id={id}
                value={autoBudgetType}
                onChange={(e) => setAutoBudgetType(e.target.value as AutoBudgetType)}
              >
                {AUTO_BUDGET_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </Select>
            )}
          </Field>

          {autoBudgetType !== "none" && (
            <div className="grid gap-3 sm:grid-cols-2 rounded-xl border border-primary/20 bg-primary-soft/15 p-3">
              <Field label="Currency">
                {(id) => (
                  <Select
                    id={id}
                    value={currencyCode}
                    onChange={(e) => setSelectedCurrency(e.target.value)}
                  >
                    {currencies.length > 0 ? (
                      <>
                        {currencyCode &&
                          !currencies.some((c) => c.attributes.code === currencyCode) && (
                            <option value={currencyCode}>{currencyCode} (current)</option>
                          )}
                        {currencies.map((c) => (
                          <option key={c.id} value={c.attributes.code}>
                            {c.attributes.name} ({c.attributes.code})
                          </option>
                        ))}
                      </>
                    ) : (
                      <option value={currencyCode}>{currencyCode}</option>
                    )}
                  </Select>
                )}
              </Field>

              <Field label="Auto-budget period">
                {(id) => (
                  <Select
                    id={id}
                    value={autoBudgetPeriod}
                    onChange={(e) => setAutoBudgetPeriod(e.target.value as AutoBudgetPeriod)}
                  >
                    {AUTO_BUDGET_PERIODS.map((p) => (
                      <option key={p.value} value={p.value}>
                        {p.label}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>

              <Field label="Auto-budget amount" className="sm:col-span-2">
                {(id) => (
                  <Input
                    id={id}
                    inputMode="decimal"
                    value={autoBudgetAmount}
                    onChange={(e) => setAutoBudgetAmount(e.target.value)}
                    placeholder={`Amount in ${currencyCode}`}
                    required
                  />
                )}
              </Field>
            </div>
          )}

          <Field label="Notes">
            {(id) => (
              <Input
                id={id}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Optional notes about this budget…"
              />
            )}
          </Field>

          <Field label="Attachments" hint="Maximum file size: 100 MB">
            {(id) => (
              <div className="flex flex-col gap-2">
                <label
                  htmlFor={id}
                  className="inline-flex cursor-pointer items-center gap-2 self-start rounded-xl border border-border bg-surface px-3 py-2 text-xs font-medium text-fg hover:bg-surface-2 transition-colors"
                >
                  <Paperclip className="size-3.5 text-muted" />
                  <span>Choose Files</span>
                  <input
                    id={id}
                    type="file"
                    multiple
                    onChange={handleFileChange}
                    className="sr-only"
                  />
                </label>
                {attachments.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {attachments.map((att, idx) => (
                      <span
                        key={`${att.name}-${idx}`}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1 text-xs"
                      >
                        <span className="max-w-44 truncate">{att.name}</span>
                        <button
                          type="button"
                          data-compact-control="true"
                          onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                          aria-label={`Remove ${att.name}`}
                          className="text-muted hover:text-danger cursor-pointer"
                        >
                          <X className="size-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </Field>

          <label className="flex items-center gap-2 text-sm text-fg cursor-pointer select-none pt-1">
            <input
              type="checkbox"
              checked={active}
              onChange={(e) => setActive(e.target.checked)}
              className="size-4 rounded border-border accent-primary cursor-pointer"
            />
            <span>Active budget</span>
          </label>
        </div>

        {/* Linked categories for auto-fill on new transactions */}
        <div className="rounded-xl border border-border bg-surface-2/40 p-3.5 flex flex-col gap-2">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-muted">
              Linked categories (auto-fill)
            </p>
            <p className="mt-0.5 text-xs text-muted">
              New expenses in checked categories will auto-fill this budget (still editable per transaction).
            </p>
          </div>
          {(categoriesQ.data?.length ?? 0) === 0 ? (
            <p className="text-xs text-muted">
              {categoriesQ.isLoading ? "Loading categories…" : "No categories found yet."}
            </p>
          ) : (
            <div className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto pt-1">
              {(categoriesQ.data ?? []).map((cat) => {
                const catName = cat.attributes.name;
                const isSelected = linkedCats.some(
                  (c) => c.toLowerCase() === catName.toLowerCase(),
                );
                const otherBudgetId = Object.entries(effectiveCategoryBudgetMap).find(
                  ([k, v]) => k.toLowerCase() === catName.toLowerCase() && v !== String(budget?.id ?? ""),
                )?.[1];
                const otherBudgetName = otherBudgetId
                  ? budgetsQ.data?.find((b) => String(b.id) === otherBudgetId)?.attributes.name
                  : undefined;

                return (
                  <button
                    data-compact-control="true"
                    key={cat.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => toggleLinkedCategory(catName)}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition cursor-pointer",
                      isSelected
                        ? "border-primary bg-primary-soft text-primary"
                        : "border-border bg-surface text-fg hover:bg-surface-2",
                    )}
                  >
                    {isSelected && <Check className="size-3 shrink-0" aria-hidden />}
                    <span>{catName.replace(/\s*:\s*/g, " › ")}</span>
                    {!isSelected && otherBudgetName && (
                      <span className="text-[10px] text-muted">· {otherBudgetName}</span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
          {linkedCats.length > 0 && (
            <label className="mt-1 flex items-center gap-2 border-t border-border/60 pt-2 text-xs text-fg cursor-pointer select-none">
              <input
                type="checkbox"
                checked={backfillCurrentMonth}
                onChange={(e) => setBackfillCurrentMonth(e.target.checked)}
                className="size-4 rounded border-border accent-primary cursor-pointer"
              />
              <span>
                Also backfill unbudgeted expenses in {linkedCats.length === 1 ? "this category" : "these categories"} for{" "}
                {month.label}
              </span>
            </label>
          )}
        </div>

        {/* Linked subscriptions & bills for smart schedule-aware forecasting & limit building */}
        <div className="rounded-xl border border-border bg-surface-2/40 p-3.5 flex flex-col gap-2">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-muted">
                Linked subscriptions &amp; bills (smart forecast)
              </p>
              <p className="mt-0.5 text-xs text-muted">
                Link fixed recurring bills so end-of-month forecasts use exact due dates instead of daily extrapolation.
              </p>
            </div>
            {linkedBillsMonthlyTotal.gt(0) && (
              <button
                data-compact-control="true"
                type="button"
                onClick={() => {
                  if (autoBudgetType === "none") setAutoBudgetType("reset");
                  setAutoBudgetPeriod("monthly");
                  setAutoBudgetAmount(linkedBillsMonthlyTotal.toFixed(currencyDecimals));
                }}
                className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary-soft px-2.5 py-1 text-[11px] font-semibold text-primary hover:bg-primary/15 transition cursor-pointer"
                title="Set monthly auto-budget limit from linked subscriptions"
              >
                Use {currencyCode} {linkedBillsMonthlyTotal.toFixed(currencyDecimals)}/mo as limit
              </button>
            )}
          </div>
          {activeBills.length === 0 ? (
            <p className="text-xs text-muted">
              {billsQ.isLoading ? "Loading subscriptions…" : "No active subscriptions or bills found yet."}
            </p>
          ) : (
            <div className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto pt-1">
              {activeBills.map((bill) => {
                const bId = String(bill.id);
                const isSelected = linkedBillIds.includes(bId);
                const otherBudgetId =
                  effectiveBillBudgetMap[bId] && effectiveBillBudgetMap[bId] !== String(budget?.id ?? "")
                    ? effectiveBillBudgetMap[bId]
                    : undefined;
                const otherBudgetName = otherBudgetId
                  ? budgetsQ.data?.find((b) => String(b.id) === otherBudgetId)?.attributes.name
                  : undefined;

                return (
                  <button
                    data-compact-control="true"
                    key={bill.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => toggleLinkedBill(bId)}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition cursor-pointer",
                      isSelected
                        ? "border-primary bg-primary-soft text-primary"
                        : "border-border bg-surface text-fg hover:bg-surface-2",
                    )}
                  >
                    {isSelected && <Check className="size-3 shrink-0" aria-hidden />}
                    <span>{bill.attributes.name}</span>
                    {!isSelected && otherBudgetName && (
                      <span className="text-[10px] text-muted">· {otherBudgetName}</span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Options */}
        {!isEdit && (
          <div className="rounded-xl border border-border bg-surface-2/40 p-3.5 flex flex-col gap-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted">Options</p>
            <label className="flex items-center gap-2 text-sm text-fg cursor-pointer select-none">
              <input
                type="checkbox"
                checked={returnHere}
                onChange={(e) => setReturnHere(e.target.checked)}
                className="size-4 rounded border-border accent-primary cursor-pointer"
              />
              <span>After storing, return here to create another one.</span>
            </label>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border">
          <div>
            {isEdit && !confirmDelete && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-danger hover:bg-danger-soft/40"
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 className="size-3.5" /> Delete budget
              </Button>
            )}
            {isEdit && confirmDelete && (
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  loading={deleteMut.isPending}
                  onClick={() => deleteMut.mutate()}
                >
                  Confirm delete
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>
                  Cancel
                </Button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 ml-auto">
            <Button type="button" variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={saveMut.isPending}>
              {isEdit ? "Save changes" : "Store new budget"}
            </Button>
          </div>
        </div>
      </form>
    </ModalSheet>
  );
}
