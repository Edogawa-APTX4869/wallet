"use client";

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { NotificationType } from "@capacitor/haptics";
import {
  ArrowLeft,
  ArrowLeftRight,
  Calculator,
  Check,
  ChevronRight,
  Link2,
  Minus,
  Plus,
  Unlink2,
} from "lucide-react";
import Decimal from "decimal.js";
import { api } from "@/lib/firefly/api";
import { companionFetch } from "@/lib/offline-sync";
import { applyOptimisticTransactionUpdate } from "@/lib/optimistic-transactions";
import { triggerNativeNotification } from "@/components/capacitor-bridge";
import type { DashboardPreferences } from "@/lib/dashboard-cards";
import {
  computeBudgetOnCategoryChange,
  resolveEffectiveCategoryBudgetMap,
} from "@/lib/category-budget-links";
import { applyDenominationChip, evaluateCalcExpression } from "@/lib/math-expr";
import { resolveAmountKeyAction } from "@/lib/keyboard";
import { convert, convertBack, formatRate, impliedRate, resolveRate } from "@/lib/fx/resolve";
import type { Account, NewSplit, Resource, TransactionGroup, TransactionSplit } from "@/lib/firefly/types";
import { getEnabledCurrencies } from "@/lib/currency-settings";
import { ASSET_LIKE, useAccounts, useCurrencies, usePrimaryCurrency } from "@/lib/hooks";
import { isLiabilityAccount, resolveLiabilityCategory } from "@/lib/liability-actions";
import {
  getMostFrequentCategories,
  loadRecentAccountIds,
  pushRecentAccountId,
  recordCategoryUsage,
} from "@/lib/recent-selections";
import {
  cn,
  extractLocalDate,
  extractLocalTime,
  isoDateTimeWithOffset,
  monthRange,
  parseAmount,
} from "@/lib/utils";
import {
  FullScreenAccountSelectView,
  FullScreenBudgetSelectView,
  FullScreenCategorySelectView,
  FullScreenCounterpartySelectView,
} from "@/components/wallet-selection-views";
import {
  inferAccountDefaultStyle,
  inferCategoryDefaultStyle,
  ResourceIconBadge,
} from "@/components/resource-icon";
import { TagMultiSelect } from "@/components/tag-multi-select";
import { TimeInput24h } from "@/components/time-input-24h";
import { Badge, Button, Field, Input, Select } from "@/components/ui";
import { useToast } from "@/components/providers";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";

export interface EditSplitDraft {
  description: string;
  amount: string;
  foreignAmount: string;
  foreignCurrencyCode: string;
  date: string;
  time: string;
  sourceId: string;
  destId: string;
  counterparty: string;
  category: string;
  budgetId: string;
  tags: string;
  notes: string;
}

function splitToEditablePayload(split: TransactionSplit): Partial<NewSplit> {
  return {
    transaction_journal_id: split.transaction_journal_id,
    type: split.type,
    date: split.date,
    amount: String(Math.abs(Number(split.amount || 0))),
    description: split.description,
    source_id: split.source_id || undefined,
    source_name: split.source_id ? undefined : split.source_name || undefined,
    destination_id: split.destination_id || undefined,
    destination_name: split.destination_id ? undefined : split.destination_name || undefined,
    currency_code: split.currency_code || undefined,
    foreign_amount: split.foreign_amount ? String(Math.abs(Number(split.foreign_amount))) : undefined,
    foreign_currency_code: split.foreign_currency_code || undefined,
    category_name: split.type === "transfer" ? undefined : split.category_name ?? null,
    budget_id: split.type === "withdrawal" ? split.budget_id ?? null : undefined,
    tags: split.tags ?? [],
    notes: split.notes ?? null,
  };
}

/**
 * Pure builder for Firefly III `PUT /api/v1/transactions/{id}` split payloads.
 * Preserves `transaction_journal_id` (audit trail), multi-split siblings,
 * liability links, cross-currency amounts, and explicit field clearing.
 */
export function buildEditTransactionPayload({
  splits,
  activeSplitIndex = 0,
  draft,
  liabilityAccounts = [],
}: {
  splits: TransactionSplit[];
  activeSplitIndex?: number;
  draft: EditSplitDraft;
  liabilityAccounts?: Resource<Account>[];
}): Partial<NewSplit>[] {
  const target = splits[activeSplitIndex];
  if (!target) throw new Error("Transaction split not found.");

  const evaluatedRaw = /[+\-*/()]/.test(draft.amount)
    ? evaluateCalcExpression(draft.amount)
    : draft.amount;
  const parsedAmt = parseAmount(evaluatedRaw);
  if (!parsedAmt || Number(parsedAmt) <= 0) {
    throw new Error("Enter a valid amount greater than zero.");
  }

  const txType = target.type;
  const trimmedCounterparty = draft.counterparty.trim();
  const matchedLiability = trimmedCounterparty
    ? liabilityAccounts.find(
        (a) => a.attributes.name.trim().toLowerCase() === trimmedCounterparty.toLowerCase(),
      ) ?? null
    : null;

  let accountFields: Partial<NewSplit> = {};
  if (txType === "transfer") {
    accountFields = {
      source_id: draft.sourceId || target.source_id || undefined,
      destination_id: draft.destId || target.destination_id || undefined,
    };
  } else if (txType === "deposit") {
    const unchangedSource =
      trimmedCounterparty.toLowerCase() === (target.source_name ?? "").trim().toLowerCase() &&
      Boolean(target.source_id);
    accountFields = {
      destination_id: draft.sourceId || target.destination_id || undefined,
      ...(matchedLiability
        ? { source_id: matchedLiability.id }
        : unchangedSource
          ? { source_id: target.source_id || undefined }
          : trimmedCounterparty
            ? { source_name: trimmedCounterparty }
            : target.source_id
              ? { source_id: target.source_id || undefined }
              : {}),
    };
  } else if (txType === "withdrawal") {
    const unchangedDest =
      trimmedCounterparty.toLowerCase() === (target.destination_name ?? "").trim().toLowerCase() &&
      Boolean(target.destination_id);
    accountFields = {
      source_id: draft.sourceId || target.source_id || undefined,
      ...(matchedLiability
        ? { destination_id: matchedLiability.id }
        : unchangedDest
          ? { destination_id: target.destination_id || undefined }
          : trimmedCounterparty
            ? { destination_name: trimmedCounterparty }
            : target.destination_id
              ? { destination_id: target.destination_id || undefined }
              : {}),
    };
  } else {
    accountFields = {
      source_id: target.source_id || undefined,
      destination_id: target.destination_id || undefined,
    };
  }

  const parsedForeign = draft.foreignAmount.trim() ? parseAmount(draft.foreignAmount) : "";
  const foreignFields: Partial<NewSplit> =
    draft.foreignCurrencyCode && parsedForeign && Number(parsedForeign) > 0
      ? {
          foreign_amount: parsedForeign,
          foreign_currency_code: draft.foreignCurrencyCode,
        }
      : target.foreign_currency_code && !draft.foreignAmount.trim()
        ? {
            foreign_amount: null,
            foreign_currency_code: null,
          }
        : {};

  const isNonEditableClassification =
    txType === "transfer" || txType === "opening balance" || txType === "reconciliation";

  const editedSplit: Partial<NewSplit> = {
    transaction_journal_id: target.transaction_journal_id,
    type: txType,
    description: draft.description.trim() || target.description || "Transaction",
    amount: parsedAmt,
    date: draft.date
      ? isoDateTimeWithOffset(draft.date, draft.time)
      : target.date || isoDateTimeWithOffset(),
    ...accountFields,
    ...foreignFields,
    category_name: isNonEditableClassification ? undefined : draft.category.trim() || null,
    budget_id: txType === "withdrawal" ? draft.budgetId || null : undefined,
    tags: draft.tags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean),
    notes: draft.notes.trim() || null,
  };

  return splits.map((s, idx) =>
    idx === activeSplitIndex ? editedSplit : splitToEditablePayload(s),
  );
}

function makeInitialDraft(split: TransactionSplit | undefined): EditSplitDraft {
  const txType = split?.type ?? "withdrawal";
  return {
    description: split?.description ?? "",
    amount: String(Math.abs(Number(split?.amount ?? 0))),
    foreignAmount: split?.foreign_amount ? String(Math.abs(Number(split.foreign_amount))) : "",
    foreignCurrencyCode: split?.foreign_currency_code ?? "",
    date: extractLocalDate(split?.date),
    time: extractLocalTime(split?.date),
    sourceId:
      txType === "deposit" ? (split?.destination_id ?? "") : (split?.source_id ?? ""),
    destId: txType === "transfer" ? (split?.destination_id ?? "") : "",
    counterparty:
      txType === "deposit"
        ? (split?.source_name ?? "")
        : txType === "withdrawal"
          ? (split?.destination_name ?? "")
          : "",
    category: split?.category_name ?? "",
    budgetId: split?.budget_id ?? "",
    tags: (split?.tags ?? []).join(", "),
    notes: split?.notes ?? "",
  };
}

export interface EditTransactionModalProps {
  group: Resource<TransactionGroup>;
  accounts?: Awaited<ReturnType<typeof api.accounts>>;
  categories?: Awaited<ReturnType<typeof api.categories>>;
  budgets?: Awaited<ReturnType<typeof api.budgets>>;
  onClose: () => void;
  onSaved?: (updated: Resource<TransactionGroup>) => void;
}

export function EditTransactionModal({
  group,
  accounts: accountsProp,
  categories: categoriesProp,
  budgets: budgetsProp,
  onClose,
  onSaved,
}: EditTransactionModalProps) {
  const qc = useQueryClient();
  const toast = useToast();
  const listId = useId();
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );
  const [open, setOpen] = useState(true);
  const [rendered, setRendered] = useState(true);
  const [activeSubView, setActiveSubView] = useState<
    null | "source-account" | "dest-account" | "category" | "counterparty" | "budget"
  >(null);

  const handleClose = () => {
    if (activeSubView !== null) {
      setActiveSubView(null);
      return;
    }
    setOpen(false);
    setTimeout(onClose, 220);
  };

  useEffect(() => {
    if (!open && rendered) {
      const timer = window.setTimeout(() => setRendered(false), 220);
      return () => window.clearTimeout(timer);
    }
  }, [open, rendered]);

  const amountInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open || activeSubView !== null) return;
    if (
      typeof window !== "undefined" &&
      window.matchMedia?.("(min-width: 1024px) and (pointer: fine)").matches
    ) {
      const id = window.requestAnimationFrame(() => amountInputRef.current?.focus());
      return () => window.cancelAnimationFrame(id);
    }
  }, [open, activeSubView]);

  useEscapeDismiss(open, handleClose, "edit-tx-modal", { hidesChrome: true });
  useEscapeDismiss(activeSubView !== null, () => setActiveSubView(null), "edit-tx-subview");

  const splits = group.attributes.transactions;
  const [activeSplitIdx, setActiveSplitIdx] = useState(0);
  const activeSplit = splits[activeSplitIdx] ?? splits[0];
  const txType = activeSplit?.type ?? "withdrawal";
  const isSystemType = txType === "opening balance" || txType === "reconciliation";

  const [groupTitle, setGroupTitle] = useState(group.attributes.group_title ?? "");
  const [draft, setDraft] = useState<EditSplitDraft>(() => makeInitialDraft(activeSplit));
  const [budgetManuallySet, setBudgetManuallySet] = useState(() => Boolean(activeSplit?.budget_id));
  const [budgetAutoFilled, setBudgetAutoFilled] = useState(false);

  const allAccountsQ = useAccounts("all");
  const currenciesQ = useCurrencies();
  const month = useMemo(() => monthRange(0), []);
  const categoriesQ = useQuery({
    queryKey: ["categories-list"],
    queryFn: () => api.categories(),
    enabled: !categoriesProp,
    staleTime: 5 * 60_000,
  });
  const budgetsQ = useQuery({
    queryKey: ["budgets-list"],
    queryFn: () => api.budgets(month.start, month.end),
    enabled: !budgetsProp && txType === "withdrawal",
    staleTime: 5 * 60_000,
  });
  const tagsQ = useQuery({
    queryKey: ["tags-list"],
    queryFn: api.tags,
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

  const allAccounts = useMemo(() => allAccountsQ.data ?? [], [allAccountsQ.data]);
  const assetAccounts = useMemo(() => {
    const base =
      accountsProp && accountsProp.length > 0
        ? accountsProp
        : allAccounts.filter(
            (a) => ASSET_LIKE.has(a.attributes.type) && a.attributes.active !== false,
          );
    return [...base].sort(
      (a, b) => (a.attributes.type === "asset" ? 0 : 1) - (b.attributes.type === "asset" ? 0 : 1),
    );
  }, [accountsProp, allAccounts]);

  const liabilityAccounts = useMemo(
    () =>
      allAccounts.filter(
        (a) =>
          isLiabilityAccount(a) &&
          a.attributes.active !== false &&
          !/^initial balance for/i.test(a.attributes.name || ""),
      ),
    [allAccounts],
  );
  const expenseAccounts = useMemo(
    () => allAccounts.filter((a) => a.attributes.type === "expense"),
    [allAccounts],
  );
  const revenueAccounts = useMemo(
    () => allAccounts.filter((a) => a.attributes.type === "revenue"),
    [allAccounts],
  );

  const categories = categoriesProp ?? categoriesQ.data ?? [];
  const activeBudgets = useMemo(
    () => (budgetsProp ?? budgetsQ.data ?? []).filter((b) => b.attributes.active),
    [budgetsProp, budgetsQ.data],
  );
  const selectedBudget = activeBudgets.find((b) => b.id === draft.budgetId) ?? null;
  const effectiveCategoryBudgetMap = resolveEffectiveCategoryBudgetMap(
    dashboardPrefsQ.data?.categoryBudgetMap,
  );
  const recentAccountIds = loadRecentAccountIds();
  const frequentCategories = getMostFrequentCategories(
    categories.map((c) => c.attributes.name),
    8,
  );

  const sourceAcc = assetAccounts.find((a) => a.id === draft.sourceId) ?? null;
  const destAcc = assetAccounts.find((a) => a.id === draft.destId) ?? null;
  const linkedLiability = useMemo(() => {
    if (txType === "transfer" || isSystemType || !draft.counterparty.trim()) return null;
    return (
      liabilityAccounts.find(
        (a) => a.attributes.name.toLowerCase() === draft.counterparty.trim().toLowerCase(),
      ) ?? null
    );
  }, [txType, isSystemType, draft.counterparty, liabilityAccounts]);

  const primaryQ = usePrimaryCurrency();
  const [fxLinked, setFxLinked] = useState(true);

  const primaryCurrencyCode =
    sourceAcc?.attributes.currency_code || activeSplit?.currency_code || "";
  const effectiveForeignCurrencyCode =
    txType === "transfer" &&
    sourceAcc?.attributes.currency_code &&
    destAcc?.attributes.currency_code &&
    sourceAcc.attributes.currency_code !== destAcc.attributes.currency_code
      ? destAcc.attributes.currency_code
      : draft.foreignCurrencyCode && draft.foreignCurrencyCode !== primaryCurrencyCode
        ? draft.foreignCurrencyCode
        : "";
  const showForeignAmount = Boolean(effectiveForeignCurrencyCode);

  const primaryDecimals =
    sourceAcc?.attributes.currency_decimal_places ??
    currenciesQ.data?.find((c) => c.attributes.code === primaryCurrencyCode)?.attributes.decimal_places ??
    activeSplit?.currency_decimal_places ??
    2;
  const foreignDecimals =
    (txType === "transfer" ? destAcc?.attributes.currency_decimal_places : undefined) ??
    currenciesQ.data?.find((c) => c.attributes.code === effectiveForeignCurrencyCode)?.attributes.decimal_places ??
    activeSplit?.foreign_currency_decimal_places ??
    2;

  const fxRateQ = useQuery({
    queryKey: ["resolved-rate", primaryCurrencyCode, effectiveForeignCurrencyCode, draft.date],
    queryFn: () =>
      resolveRate(
        primaryCurrencyCode,
        effectiveForeignCurrencyCode,
        draft.date,
        api.exchangeRatesFor,
        primaryQ.data?.code ?? undefined,
      ),
    enabled: Boolean(
      primaryCurrencyCode &&
        effectiveForeignCurrencyCode &&
        primaryCurrencyCode !== effectiveForeignCurrencyCode,
    ),
    staleTime: 60_000,
  });

  const originalPairImpliedRate: Decimal | null = (() => {
    if (!activeSplit) return null;
    if (
      activeSplit.currency_code !== primaryCurrencyCode ||
      activeSplit.foreign_currency_code !== effectiveForeignCurrencyCode
    ) {
      return null;
    }
    const origAmt = activeSplit.amount ? String(Math.abs(Number(activeSplit.amount))) : "";
    const origFor = activeSplit.foreign_amount ? String(Math.abs(Number(activeSplit.foreign_amount))) : "";
    if (!origAmt || !origFor) return null;
    return impliedRate(origAmt, origFor);
  })();

  const activeFxRate: Decimal | null = originalPairImpliedRate ?? fxRateQ.data?.rate ?? null;

  const recalculateForeignForPair = (fromCode: string, toCode: string, currentAmount: string) => {
    if (!fxLinked || !fromCode || !toCode || fromCode === toCode) return;
    const evalAmt = parseAmount(evaluateCalcExpression(currentAmount));
    if (!evalAmt || Number(evalAmt) <= 0) return;
    const targetDec =
      currenciesQ.data?.find((c) => c.attributes.code === toCode)?.attributes.decimal_places ?? 2;
    void resolveRate(
      fromCode,
      toCode,
      draft.date,
      api.exchangeRatesFor,
      primaryQ.data?.code ?? undefined,
    )
      .then((resolved) => {
        if (!resolved?.rate) return;
        setDraft((d) => ({
          ...d,
          foreignAmount: convert(evalAmt, resolved.rate, targetDec),
        }));
      })
      .catch(() => {
        // Ignore rate fetch error; user can still enter foreign amount manually
      });
  };

  const applyPrimaryAmountChange = (nextRaw: string) => {
    setDraft((d) => {
      if (!fxLinked || !showForeignAmount || !activeFxRate) {
        return { ...d, amount: nextRaw };
      }
      const evalAmt = parseAmount(evaluateCalcExpression(nextRaw));
      if (!evalAmt || Number(evalAmt) <= 0) {
        return { ...d, amount: nextRaw, foreignAmount: nextRaw.trim() ? d.foreignAmount : "" };
      }
      return {
        ...d,
        amount: nextRaw,
        foreignAmount: convert(evalAmt, activeFxRate, foreignDecimals),
      };
    });
  };

  const applyForeignAmountChange = (nextRawForeign: string) => {
    setDraft((d) => {
      if (!fxLinked || !showForeignAmount || !activeFxRate) {
        return { ...d, foreignAmount: nextRawForeign };
      }
      const parsedFor = parseAmount(nextRawForeign);
      if (!parsedFor || Number(parsedFor) <= 0) {
        return { ...d, foreignAmount: nextRawForeign };
      }
      return {
        ...d,
        foreignAmount: nextRawForeign,
        amount: convertBack(parsedFor, activeFxRate, primaryDecimals),
      };
    });
  };

  const switchSplit = (nextIdx: number) => {
    if (nextIdx === activeSplitIdx || !splits[nextIdx]) return;
    const nextSplit = splits[nextIdx];
    setActiveSplitIdx(nextIdx);
    setDraft(makeInitialDraft(nextSplit));
    setBudgetManuallySet(Boolean(nextSplit?.budget_id));
    setBudgetAutoFilled(false);
  };

  const applyCategorySelection = (nextCat: string) => {
    const nextBudget = computeBudgetOnCategoryChange({
      type: txType === "deposit" || txType === "transfer" ? txType : "withdrawal",
      nextCategory: nextCat,
      currentBudgetId: draft.budgetId,
      budgetManuallySet,
      budgetAutoFilled,
      map: effectiveCategoryBudgetMap,
      activeBudgets,
    });
    setDraft((d) => ({
      ...d,
      category: nextCat,
      budgetId: nextBudget.budgetId,
    }));
    setBudgetAutoFilled(nextBudget.budgetAutoFilled);
  };

  const submitGuardRef = useRef(false);
  const submitEdit = () => {
    if (submitGuardRef.current) return;
    let payload: Partial<NewSplit>[];
    try {
      payload = buildEditTransactionPayload({
        splits,
        activeSplitIndex: activeSplitIdx,
        draft: {
          ...draft,
          foreignCurrencyCode: effectiveForeignCurrencyCode,
        },
        liabilityAccounts,
      });
    } catch (e) {
      toast((e as Error).message, "error");
      return;
    }

    submitGuardRef.current = true;
    const nextGroupTitle =
      splits.length > 1 ? groupTitle.trim() || group.attributes.group_title || undefined : undefined;
    const optimistic = applyOptimisticTransactionUpdate(qc, {
      oldGroup: group,
      newSplits: payload,
      newGroupTitle: nextGroupTitle,
    });

    if (draft.sourceId) pushRecentAccountId(draft.sourceId);
    if (txType !== "transfer" && draft.category.trim()) {
      recordCategoryUsage(draft.category.trim());
    }
    toast("Transaction updated", "success");
    setOpen(false);
    setTimeout(onClose, 220);

    void api
      .updateTransaction(group.id, payload, nextGroupTitle)
      .then((res) => {
        const queuedOffline = Boolean(
          (res as unknown as { __offlineQueued?: boolean })?.__offlineQueued,
        );
        if (queuedOffline) {
          toast("Edit queued offline — will sync when online", "info");
        } else {
          optimistic.reconcile(res?.data);
        }
        if (res?.data) onSaved?.(res.data);
      })
      .catch((e) => {
        optimistic.rollback();
        void triggerNativeNotification(NotificationType.Error);
        toast(`Could not update transaction: ${(e as Error).message}`, "error", {
          durationMs: 7000,
        });
      });
  };

  if (!activeSplit || (!open && !rendered)) return null;

  const isClosing = !open && rendered;
  const accentText =
    txType === "deposit" ? "text-success" : txType === "withdrawal" ? "text-danger" : "text-primary";
  const typeLabel =
    txType === "deposit"
      ? "Income"
      : txType === "transfer"
        ? "Transfer"
        : txType === "opening balance"
          ? "Opening balance"
          : txType === "reconciliation"
            ? "Reconciliation"
            : "Expense";
  const TypeIcon =
    txType === "deposit" ? Plus : txType === "transfer" ? ArrowLeftRight : Minus;

  const subViewContent =
    activeSubView === "source-account" ? (
      <FullScreenAccountSelectView
        title={txType === "deposit" ? "To account" : "Select account"}
        accounts={assetAccounts}
        selectedId={draft.sourceId || null}
        recentIds={recentAccountIds}
        onSelect={(id) => {
          pushRecentAccountId(id);
          setDraft((d) => ({ ...d, sourceId: id }));
          setActiveSubView(null);
        }}
        onBack={() => setActiveSubView(null)}
      />
    ) : activeSubView === "dest-account" ? (
      <FullScreenAccountSelectView
        title="To account"
        accounts={assetAccounts}
        selectedId={draft.destId || null}
        excludeId={draft.sourceId || null}
        recentIds={recentAccountIds}
        onSelect={(id) => {
          setDraft((d) => ({ ...d, destId: id }));
          setActiveSubView(null);
        }}
        onBack={() => setActiveSubView(null)}
      />
    ) : activeSubView === "category" && txType !== "transfer" && !isSystemType ? (
      <FullScreenCategorySelectView
        categories={categories}
        selectedCategory={draft.category}
        frequentCategories={frequentCategories}
        categoryOrder={dashboardPrefsQ.data?.categoryOrder}
        inactiveCategoryIds={dashboardPrefsQ.data?.inactiveCategoryIds}
        onSelect={(catName) => {
          if (catName) recordCategoryUsage(catName);
          applyCategorySelection(catName);
          setActiveSubView(null);
        }}
        onBack={() => setActiveSubView(null)}
      />
    ) : activeSubView === "counterparty" && txType !== "transfer" && !isSystemType ? (
      <FullScreenCounterpartySelectView
        title={txType === "withdrawal" ? "Payee / Merchant (or Liability)" : "Payer (or Liability)"}
        mode={txType === "deposit" ? "deposit" : "withdrawal"}
        liabilities={liabilityAccounts}
        counterpartyAccounts={txType === "deposit" ? revenueAccounts : expenseAccounts}
        selectedName={draft.counterparty}
        selectedLiabilityId={linkedLiability?.id ?? null}
        onSelect={({ name, liabilityAccount }) => {
          if (liabilityAccount) {
            const resolvedCat = resolveLiabilityCategory({
              direction: liabilityAccount.attributes.liability_direction === "credit" ? "credit" : "debit",
              txType,
              prefs: dashboardPrefsQ.data?.liabilityCategories,
              categories,
            });
            setDraft((d) => ({
              ...d,
              counterparty: liabilityAccount.attributes.name,
              category: d.category || resolvedCat || d.category,
            }));
          } else {
            setDraft((d) => ({ ...d, counterparty: name }));
          }
          setActiveSubView(null);
        }}
        onBack={() => setActiveSubView(null)}
      />
    ) : activeSubView === "budget" && txType === "withdrawal" ? (
      <FullScreenBudgetSelectView
        budgets={activeBudgets}
        selectedBudgetId={draft.budgetId}
        onSelect={(nextBudgetId) => {
          setDraft((d) => ({ ...d, budgetId: nextBudgetId }));
          setBudgetManuallySet(true);
          setBudgetAutoFilled(false);
          setActiveSubView(null);
        }}
        onBack={() => setActiveSubView(null)}
      />
    ) : null;

  const modalNode = (
    <div
      className={cn(
        "fixed inset-0 z-[100] flex items-end justify-center bg-black/65 p-0 backdrop-blur-md overscroll-none touch-none sm:items-center sm:p-4",
        isClosing ? "drawer-backdrop-out pointer-events-none" : "drawer-backdrop-in",
      )}
      onClick={handleClose}
      role="dialog"
      aria-modal="true"
      aria-label="Edit transaction"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={cn(
          "flex max-h-[92dvh] w-full max-w-5xl flex-col overflow-hidden rounded-t-3xl border border-border bg-surface shadow-2xl touch-auto sm:rounded-2xl",
          isClosing ? "sheet-down pointer-events-none" : "sheet-up",
        )}
      >
        {subViewContent ? (
          <div key={activeSubView} className="flex max-h-[92dvh] flex-1 flex-col overflow-hidden animate-swipe-next">
            {subViewContent}
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitEdit();
            }}
            className="flex max-h-[92dvh] flex-col overflow-hidden"
          >
            {/* Unified Header Bar matching /new (Back arrow · Title + Type · Save button) */}
            <div className="flex items-center justify-between gap-2 border-b border-border bg-surface px-3 py-2.5 sm:px-5 sm:py-3">
              <button
                type="button"
                onClick={handleClose}
                aria-label="Close edit dialog"
                className="flex size-11 items-center justify-center rounded-xl text-fg hover:bg-surface-2 active:scale-95 transition"
              >
                <ArrowLeft className="size-5" aria-hidden />
              </button>

              <div className="flex min-w-0 flex-col items-center">
                <span className="truncate text-sm font-semibold text-fg sm:text-base">
                  Edit transaction
                </span>
                <span
                  className={cn(
                    "mt-0.5 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold",
                    txType === "deposit"
                      ? "bg-success-soft text-success"
                      : txType === "withdrawal"
                        ? "bg-danger-soft text-danger"
                        : "bg-primary-soft text-primary",
                  )}
                >
                  <TypeIcon className="size-3" aria-hidden />
                  {typeLabel}
                </span>
              </div>

              <Button
                type="submit"
                size="sm"
                aria-label="Save transaction"
                className="h-10 min-h-0 rounded-xl px-4 text-sm font-semibold"
              >
                <Check className="size-4" aria-hidden />
                <span>Save</span>
              </Button>
            </div>

            {/* Scrollable 2-Column Body matching /new (Left: Amount & Math · Right: Details & Pickers) */}
            <div className="flex-1 overflow-y-auto overscroll-contain touch-pan-y pb-[env(safe-area-inset-bottom)]">
              <div className="grid grid-cols-1 lg:grid-cols-12">
                {/* LEFT COLUMN: FINANCIAL CORE (Amount + Math + Quick Add + Currency) */}
                <div className="flex flex-col gap-4 border-b border-border p-4 sm:p-5 lg:col-span-5 lg:border-r lg:border-b-0">
                  {splits.length > 1 && (
                    <div className="flex flex-col gap-2 rounded-xl border border-border bg-surface-2/50 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-fg">
                          Split transaction ({splits.length} splits)
                        </span>
                        <Badge tone="primary">Other splits preserved</Badge>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {splits.map((sp, idx) => (
                          <button
                            data-compact-control="true"
                            key={sp.transaction_journal_id ?? idx}
                            type="button"
                            onClick={() => switchSplit(idx)}
                            className={cn(
                              "!min-h-0 !min-w-0 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors",
                              idx === activeSplitIdx
                                ? "bg-primary text-primary-fg"
                                : "border border-border bg-surface text-muted hover:text-fg",
                            )}
                          >
                            #{idx + 1}: {sp.description || "Split"}
                          </button>
                        ))}
                      </div>
                      <Field label="Group title">
                        {(id) => (
                          <Input
                            id={id}
                            value={groupTitle}
                            onChange={(e) => setGroupTitle(e.target.value)}
                            placeholder="Optional group title"
                          />
                        )}
                      </Field>
                    </div>
                  )}

                  {/* Amount Input with Live Math Evaluator */}
                  <div className="flex flex-col gap-2">
                    <label
                      htmlFor={`${listId}-amount`}
                      className="flex items-center justify-between text-sm font-semibold"
                    >
                      <span>Amount</span>
                      <span className="text-xs font-normal text-muted">
                        Keyboard math (e.g. 150 + 25 * 3)
                      </span>
                    </label>

                    <div className="relative">
                      <Input
                        ref={amountInputRef}
                        id={`${listId}-amount`}
                        name="amount"
                        type="text"
                        inputMode="decimal"
                        autoComplete="off"
                        value={draft.amount}
                        onChange={(e) => applyPrimaryAmountChange(e.target.value)}
                        onBlur={() => {
                          if (draft.amount && /[+\-*/()]/.test(draft.amount)) {
                            applyPrimaryAmountChange(evaluateCalcExpression(draft.amount));
                          }
                        }}
                        onKeyDown={(e) => {
                          const action = resolveAmountKeyAction({
                            key: e.key,
                            expr: draft.amount,
                            ctrlOrMeta: e.ctrlKey || e.metaKey,
                            shiftKey: e.shiftKey,
                            isComposing: e.nativeEvent.isComposing,
                          });
                          if (action === "evaluate") {
                            e.preventDefault();
                            applyPrimaryAmountChange(evaluateCalcExpression(draft.amount));
                          } else if (action === "submit" || action === "submit-another") {
                            e.preventDefault();
                            e.stopPropagation();
                            submitEdit();
                          }
                        }}
                        placeholder="0.00"
                        className={cn(
                          "tabular h-14 pr-20 text-3xl font-semibold tracking-tight transition",
                          accentText,
                        )}
                        required
                      />
                      <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 rounded-lg bg-surface-2 px-2.5 py-1 text-xs font-bold text-muted">
                        {primaryCurrencyCode || "—"}
                      </span>
                    </div>

                    {draft.amount && /[+\-*/()]/.test(draft.amount) && (
                      <div className="flex items-center justify-between rounded-xl border border-primary/20 bg-primary-soft/60 px-3.5 py-2 text-xs font-medium text-primary">
                        <div className="flex items-center gap-1.5">
                          <Calculator className="size-3.5" aria-hidden />
                          <span>Formula Preview (PEMDAS):</span>
                        </div>
                        <span className="tabular text-sm font-bold">
                          = {evaluateCalcExpression(draft.amount)} {primaryCurrencyCode}
                        </span>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span className="text-xs font-medium text-muted">Quick add:</span>
                      {[10, 25, 50, 100, 500].map((delta) => (
                        <button
                          data-compact-control="true"
                          key={delta}
                          type="button"
                          onClick={() =>
                            applyPrimaryAmountChange(applyDenominationChip(draft.amount || "0", delta))
                          }
                          className="!min-h-0 !min-w-0 rounded-lg border border-border bg-surface px-2.5 py-1 text-xs font-semibold text-fg hover:border-primary hover:bg-primary-soft transition active:scale-95"
                        >
                          +{delta}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Payment Currency & Cross-Currency Foreign Amount */}
                  {txType !== "transfer" && !isSystemType && (
                    <Field label="Payment currency (optional foreign currency)">
                      {(id) => (
                        <Select
                          id={id}
                          value={draft.foreignCurrencyCode}
                          onChange={(e) => {
                            const nextCode =
                              e.target.value === primaryCurrencyCode ? "" : e.target.value;
                            setDraft((d) => ({
                              ...d,
                              foreignCurrencyCode: nextCode,
                              foreignAmount: nextCode ? d.foreignAmount : "",
                            }));
                            if (nextCode) {
                              recalculateForeignForPair(primaryCurrencyCode, nextCode, draft.amount);
                            }
                          }}
                        >
                          <option value="">
                            {primaryCurrencyCode
                              ? `${primaryCurrencyCode} (account currency)`
                              : "Account currency"}
                          </option>
                          {draft.foreignCurrencyCode &&
                            draft.foreignCurrencyCode !== primaryCurrencyCode &&
                            !getEnabledCurrencies(currenciesQ.data, primaryCurrencyCode).some(
                              (c) => c.attributes.code === draft.foreignCurrencyCode,
                            ) && (
                              <option value={draft.foreignCurrencyCode}>
                                {draft.foreignCurrencyCode} (current)
                              </option>
                            )}
                          {getEnabledCurrencies(currenciesQ.data, primaryCurrencyCode)
                            .filter((c) => c.attributes.code !== primaryCurrencyCode)
                            .map((c) => (
                              <option key={c.id} value={c.attributes.code}>
                                {c.attributes.code} · {c.attributes.name}
                              </option>
                            ))}
                        </Select>
                      )}
                    </Field>
                  )}

                  {showForeignAmount && (
                    <div className="flex flex-col gap-1.5">
                      <Field
                        label={
                          txType === "transfer"
                            ? `Target / Received amount (${effectiveForeignCurrencyCode})`
                            : `Foreign amount (${effectiveForeignCurrencyCode})`
                        }
                      >
                        {(id) => (
                          <Input
                            id={id}
                            inputMode="decimal"
                            value={draft.foreignAmount}
                            onChange={(e) => applyForeignAmountChange(e.target.value)}
                            placeholder="0.00"
                          />
                        )}
                      </Field>
                      {activeFxRate && (
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
                          <span className="tabular">
                            1 {primaryCurrencyCode} = {formatRate(activeFxRate)}{" "}
                            {effectiveForeignCurrencyCode}
                          </span>
                          <button
                            type="button"
                            data-compact-control="true"
                            onClick={() => setFxLinked((v) => !v)}
                            className={cn(
                              "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition",
                              fxLinked
                                ? "border-primary/40 bg-primary-soft/60 text-primary"
                                : "border-border bg-surface text-muted hover:text-fg",
                            )}
                            title={
                              fxLinked
                                ? "Linked: editing either amount updates the other automatically"
                                : "Unlinked: edit both amounts independently for a custom rate"
                            }
                          >
                            {fxLinked ? (
                              <>
                                <Link2 className="size-3" aria-hidden /> Synced
                              </>
                            ) : (
                              <>
                                <Unlink2 className="size-3" aria-hidden /> Custom rate
                              </>
                            )}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* RIGHT COLUMN: DETAILS & UNIFIED DRILL-DOWN PICKERS */}
                <div className="flex flex-col gap-4 p-4 sm:p-5 lg:col-span-7">
                  <Field label="Description">
                    {(id) => (
                      <Input
                        id={id}
                        value={draft.description}
                        onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
                        autoCorrect="on"
                        autoCapitalize="sentences"
                        spellCheck={true}
                        enterKeyHint="next"
                        required
                      />
                    )}
                  </Field>

                  {!isSystemType && assetAccounts.length > 0 && (
                    <div
                      className={cn(
                        "grid gap-3",
                        txType === "transfer"
                          ? "sm:grid-cols-[1fr_auto_1fr] sm:items-end"
                          : "sm:grid-cols-2",
                      )}
                    >
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <span className="text-sm font-medium">
                          {txType === "deposit" ? "To account" : "From account"}
                        </span>
                        <button
                          type="button"
                          onClick={() => setActiveSubView("source-account")}
                          className="flex min-h-14 w-full items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2 text-left transition hover:bg-surface-2 active:scale-[0.98]"
                        >
                          {sourceAcc ? (
                            <>
                              <ResourceIconBadge
                                entityType="account"
                                entityId={sourceAcc.id}
                                defaultIcon={inferAccountDefaultStyle(sourceAcc.attributes).icon}
                                defaultColor={inferAccountDefaultStyle(sourceAcc.attributes).color}
                                size="sm"
                                editable={false}
                              />
                              <div className="min-w-0 flex-1">
                                <span className="block truncate font-medium text-fg">
                                  {sourceAcc.attributes.name}
                                </span>
                                <span className="block text-xs text-muted">
                                  {sourceAcc.attributes.currency_code} ·{" "}
                                  {sourceAcc.attributes.current_balance}
                                </span>
                              </div>
                            </>
                          ) : (
                            <span className="flex-1 text-muted">Choose account</span>
                          )}
                          <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden />
                        </button>
                      </div>

                      {txType === "transfer" && (
                        <button
                          type="button"
                          onClick={() =>
                            setDraft((d) => ({
                              ...d,
                              sourceId: d.destId || d.sourceId,
                              destId: d.sourceId || d.destId,
                            }))
                          }
                          title="Swap source and destination accounts"
                          aria-label="Swap source and destination accounts"
                          className="!min-h-0 !min-w-0 mb-2 hidden sm:flex size-10 items-center justify-center rounded-xl border border-border bg-surface-2 text-muted hover:text-fg transition"
                        >
                          <ArrowLeftRight className="size-4" aria-hidden />
                        </button>
                      )}

                      {txType === "transfer" ? (
                        <div className="flex min-w-0 flex-col gap-1.5">
                          <span className="text-sm font-medium">To account</span>
                          <button
                            type="button"
                            onClick={() => setActiveSubView("dest-account")}
                            className="flex min-h-14 w-full items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2 text-left transition hover:bg-surface-2 active:scale-[0.98]"
                          >
                            {destAcc ? (
                              <>
                                <ResourceIconBadge
                                  entityType="account"
                                  entityId={destAcc.id}
                                  defaultIcon={inferAccountDefaultStyle(destAcc.attributes).icon}
                                  defaultColor={inferAccountDefaultStyle(destAcc.attributes).color}
                                  size="sm"
                                  editable={false}
                                />
                                <div className="min-w-0 flex-1">
                                  <span className="block truncate font-medium text-fg">
                                    {destAcc.attributes.name}
                                  </span>
                                  <span className="block text-xs text-muted">
                                    {destAcc.attributes.currency_code} ·{" "}
                                    {destAcc.attributes.current_balance}
                                  </span>
                                </div>
                              </>
                            ) : (
                              <span className="flex-1 text-muted">Choose destination account</span>
                            )}
                            <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden />
                          </button>
                        </div>
                      ) : (
                        <div className="flex min-w-0 flex-col gap-1.5">
                          <span className="text-sm font-medium">
                            {txType === "deposit"
                              ? "Payer (or Liability)"
                              : "Payee / Merchant (or Liability)"}
                          </span>
                          <button
                            type="button"
                            onClick={() => setActiveSubView("counterparty")}
                            className="flex min-h-14 w-full items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2 text-left transition hover:bg-surface-2 active:scale-[0.98]"
                          >
                            {linkedLiability ? (
                              <>
                                <ResourceIconBadge
                                  entityType="account"
                                  entityId={linkedLiability.id}
                                  defaultIcon={
                                    inferAccountDefaultStyle(linkedLiability.attributes).icon
                                  }
                                  defaultColor={
                                    inferAccountDefaultStyle(linkedLiability.attributes).color
                                  }
                                  size="sm"
                                  editable={false}
                                />
                                <div className="min-w-0 flex-1">
                                  <span className="block truncate font-medium text-fg">
                                    {linkedLiability.attributes.name}
                                  </span>
                                  <span className="block text-xs text-muted">
                                    {linkedLiability.attributes.liability_direction === "credit"
                                      ? "Owed to me"
                                      : "I owe"}{" "}
                                    · {linkedLiability.attributes.currency_code} ·{" "}
                                    {linkedLiability.attributes.current_balance}
                                  </span>
                                </div>
                              </>
                            ) : draft.counterparty.trim() ? (
                              <>
                                {(() => {
                                  const matchedAcc = (
                                    txType === "deposit" ? revenueAccounts : expenseAccounts
                                  ).find(
                                    (a) =>
                                      a.attributes.name.toLowerCase() ===
                                      draft.counterparty.trim().toLowerCase(),
                                  );
                                  return (
                                    <ResourceIconBadge
                                      entityType="account"
                                      entityId={matchedAcc?.id ?? draft.counterparty.trim()}
                                      defaultIcon={
                                        matchedAcc
                                          ? inferAccountDefaultStyle(matchedAcc.attributes).icon
                                          : txType === "deposit"
                                            ? "Building2"
                                            : "Store"
                                      }
                                      defaultColor={
                                        matchedAcc
                                          ? inferAccountDefaultStyle(matchedAcc.attributes).color
                                          : "#6366f1"
                                      }
                                      size="sm"
                                      editable={false}
                                    />
                                  );
                                })()}
                                <div className="min-w-0 flex-1">
                                  <span className="block truncate font-medium text-fg">
                                    {draft.counterparty}
                                  </span>
                                  <span className="block text-xs text-muted">
                                    {txType === "deposit" ? "Payer" : "Payee / Merchant"}
                                  </span>
                                </div>
                              </>
                            ) : (
                              <span className="flex-1 text-muted">
                                {txType === "deposit"
                                  ? "Choose payer or liability…"
                                  : "Choose payee or liability…"}
                              </span>
                            )}
                            <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden />
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {txType !== "transfer" && !isSystemType && (
                    <div className="flex flex-col gap-1.5">
                      <span className="text-sm font-medium">Category</span>
                      <button
                        type="button"
                        onClick={() => setActiveSubView("category")}
                        className="flex min-h-12 w-full items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2 text-left transition hover:bg-surface-2 active:scale-[0.98]"
                      >
                        {draft.category ? (
                          <>
                            <ResourceIconBadge
                              entityType="category"
                              entityId={
                                categories.find(
                                  (c) =>
                                    c.attributes.name.toLowerCase() ===
                                    draft.category.toLowerCase(),
                                )?.id ?? draft.category
                              }
                              defaultIcon={inferCategoryDefaultStyle(draft.category).icon}
                              defaultColor={inferCategoryDefaultStyle(draft.category).color}
                              size="sm"
                              editable={false}
                            />
                            <span className="min-w-0 flex-1 truncate font-medium text-fg">
                              {draft.category.replace(/\s*:\s*/g, " › ")}
                            </span>
                          </>
                        ) : (
                          <span className="flex-1 text-muted">Choose category…</span>
                        )}
                        <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden />
                      </button>
                    </div>
                  )}

                  <div
                    className={cn(
                      "grid gap-3",
                      txType === "withdrawal" ? "sm:grid-cols-3" : "sm:grid-cols-2",
                    )}
                  >
                    <Field label="Date">
                      {(id) => (
                        <Input
                          id={id}
                          type="date"
                          value={draft.date}
                          onChange={(e) => setDraft((d) => ({ ...d, date: e.target.value }))}
                          required
                        />
                      )}
                    </Field>
                    <Field label="Time">
                      {(id) => (
                        <TimeInput24h
                          id={id}
                          value={draft.time}
                          onChange={(nextTime) => setDraft((d) => ({ ...d, time: nextTime }))}
                          required
                        />
                      )}
                    </Field>

                    {txType === "withdrawal" && (
                      <div className="flex flex-col gap-1.5">
                        <span className="text-sm font-medium">Budget</span>
                        <button
                          type="button"
                          onClick={() => setActiveSubView("budget")}
                          aria-label="Choose budget"
                          className="flex h-11 w-full items-center gap-2.5 rounded-xl border border-border bg-surface px-3 text-left text-sm transition hover:bg-surface-2/60 active:scale-[0.99]"
                        >
                          {selectedBudget ? (
                            <>
                              <ResourceIconBadge
                                entityType="budget"
                                entityId={selectedBudget.id}
                                defaultIcon="PiggyBank"
                                size="sm"
                                editable={false}
                              />
                              <span className="min-w-0 flex-1 truncate font-medium text-fg">
                                {selectedBudget.attributes.name}
                              </span>
                            </>
                          ) : (
                            <span className="min-w-0 flex-1 truncate text-muted">No budget</span>
                          )}
                          <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden />
                        </button>
                      </div>
                    )}
                  </div>

                  <Field label="Tags">
                    {(id) => (
                      <TagMultiSelect
                        id={id}
                        value={draft.tags}
                        onChange={(next) => setDraft((d) => ({ ...d, tags: next }))}
                        availableTags={tagsQ.data}
                      />
                    )}
                  </Field>

                  <Field label="Notes">
                    {(id) => (
                      <textarea
                        id={id}
                        rows={2}
                        value={draft.notes}
                        onChange={(e) => setDraft((d) => ({ ...d, notes: e.target.value }))}
                        placeholder="Optional notes or memos…"
                        autoCorrect="on"
                        autoCapitalize="sentences"
                        spellCheck={true}
                        className="w-full rounded-xl border border-border bg-surface px-3 py-2 text-base md:text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
                      />
                    )}
                  </Field>
                </div>
              </div>
            </div>
          </form>
        )}
      </div>
    </div>
  );

  if (mounted && typeof document !== "undefined" && document.body) {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
}
