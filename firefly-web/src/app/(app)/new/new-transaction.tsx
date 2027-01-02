"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { NotificationType } from "@capacitor/haptics";
import Decimal from "decimal.js";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowLeftRight,
  Bookmark,
  Building2,
  Calculator,
  Check,
  ChevronLeft,
  ChevronRight,
  Delete,
  FileText,
  Minus,
  Paperclip,
  Plus,
  RotateCcw,
  Sparkles,
  Store,
  X,
} from "lucide-react";
import { api } from "@/lib/firefly/api";
import { companionFetch } from "@/lib/offline-sync";
import { makeOfflineTempId } from "@/lib/offline-store";
import { applyOptimisticTransactionCreate } from "@/lib/optimistic-transactions";
import {
  clearNewTxDraft,
  hasExplicitPrefillSearchParams,
  hasMeaningfulDraft,
  loadNewTxDraft,
  saveNewTxDraft,
  type NewTransactionDraft,
} from "@/lib/tx-draft";
import { suppressNativeAutoLock } from "@/lib/native-wallet";
import type { Account, NewSplit, Resource } from "@/lib/firefly/types";
import type { TransactionTemplateRow } from "@/lib/server/db";
import type { DashboardPreferences } from "@/lib/dashboard-cards";
import {
  appendAccountNote,
  buildLiabilityUpdatePayload,
  evaluateLiabilityPayoff,
  isLiabilityAccount,
  resolveLiabilityCategory,
} from "@/lib/liability-actions";
import {
  resolveEffectiveBillBudgetMap,
  resolveLinkedBudgetIdForBill,
} from "@/lib/bill-budget-links";
import {
  computeBudgetOnCategoryChange,
  resolveEffectiveCategoryBudgetMap,
  resolveLinkedBudgetId,
} from "@/lib/category-budget-links";
import { getEnabledCurrencies } from "@/lib/currency-settings";
import { accountCurrency, ASSET_LIKE, useAccounts, useCurrencies } from "@/lib/hooks";
import { formatRate } from "@/lib/fx/resolve";
import { useOptionalUniversalFilter } from "@/lib/filter-context";
import {
  getMostFrequentCategories,
  loadOutsideSelectedAccountIds,
  loadRecentAccountIds,
  pushRecentAccountId,
  recordCategoryUsage,
  resolveDefaultAccountId,
} from "@/lib/recent-selections";
import {
  buildTransactionSplitsPayload,
  consumePendingSharedImage,
  loadSavedSplitPresets,
  removeSplitPreset,
  saveSavedSplitPresets,
  SHARED_IMAGE_EVENT,
  upsertSplitPreset,
  type ExtraSplitDraft,
  type SavedSplitPreset,
} from "@/lib/split-builder";
import {
  extractRecentPayeeChips,
  findPotentialDuplicateTransaction,
  type RecentPayeeChip,
} from "@/lib/quick-entry";
import { hasPendingMathOperators, resolveAmountKeyAction } from "@/lib/keyboard";
import { triggerNativeNotification } from "@/components/capacitor-bridge";
import {
  cn,
  extractLocalDate,
  isoDate,
  isoDateTimeWithOffset,
  isoTime,
  monthRange,
  parseAmount,
  zeroPlaceholder,
} from "@/lib/utils";
import {
  FullScreenAccountSelectView,
  FullScreenBudgetSelectView,
  FullScreenCategorySelectView,
  FullScreenCounterpartySelectView,
} from "@/components/wallet-selection-views";
import { LinkedAmountFields, useLinkedAmounts, type CurrencyInfo } from "@/components/linked-amounts";
import { hasHorizontalScrollableAncestor, isEdgeSwipeZone } from "@/components/swipeable-widget";
import { inferAccountDefaultStyle, inferCategoryDefaultStyle, ResourceIconBadge } from "@/components/resource-icon";
import { TagMultiSelect } from "@/components/tag-multi-select";
import { TimeInput24h } from "@/components/time-input-24h";
import { PromptSheet } from "@/components/action-sheets";
import { AnimatedTabs, Badge, Button, Card, ErrorBox, Field, Input, ModalSheet, Select, Skeleton } from "@/components/ui";
import { useToast } from "@/components/providers";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";

type TxType = "withdrawal" | "deposit" | "transfer";

const TABS: { type: TxType; label: string; icon: typeof Minus }[] = [
  { type: "deposit", label: "INCOME", icon: Plus },
  { type: "withdrawal", label: "EXPENSE", icon: Minus },
  { type: "transfer", label: "TRANSFER", icon: ArrowLeftRight },
];

const MODE_ORDER: Record<TxType, number> = {
  deposit: 0,
  withdrawal: 1,
  transfer: 2,
};

const RECENT_KEY = "ff-recent-transfer-pairs";
type Pair = { s: string; d: string };

function loadPairs(): Pair[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
  } catch {
    return [];
  }
}
function savePair(p: Pair) {
  try {
    const list = [p, ...loadPairs().filter((x) => !(x.s === p.s && x.d === p.d))].slice(0, 6);
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch {
    /* storage unavailable */
  }
}

import {
  applyDenominationChip,
  evaluateCalcExpression,
  tokenizeMathExpression,
  type MathToken,
} from "@/lib/math-expr";

export { applyDenominationChip, evaluateCalcExpression, tokenizeMathExpression, type MathToken };

export function NewTransaction() {
  const params = useSearchParams();
  const raw = params.get("type");
  const templateParam = params.get("template");
  const type: TxType =
    raw === "deposit" || raw === "transfer" ? raw : "withdrawal";

  return (
    <div className="mx-auto w-full max-w-5xl">
      <WalletCalculatorForm key={templateParam ?? "default"} type={type} initialTemplateId={templateParam} />
    </div>
  );
}

// ============================================================================
// BUDGETBAKERS WALLET-STYLE CALCULATOR + SWIPE DETAILS + SETUP CURRENCY MODAL
// ============================================================================

function WalletCalculatorForm({
  type,
  initialTemplateId,
}: {
  type: "withdrawal" | "deposit" | "transfer";
  initialTemplateId?: string | null;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const qc = useQueryClient();
  const toast = useToast();
  const filterCtx = useOptionalUniversalFilter();

  const accountsQ = useAccounts("all");
  const dashboardPrefsQ = useQuery({
    queryKey: ["dashboard-prefs"],
    queryFn: async () => {
      try {
        const json = await companionFetch<{
          data?: DashboardPreferences;
        }>("/api/companion/dashboard");
        return json.data ?? null;
      } catch {
        return null as DashboardPreferences | null;
      }
    },
    staleTime: 60_000,
  });
  const currenciesQ = useCurrencies();
  const month = monthRange(0);
  const budgetsQ = useQuery({
    queryKey: ["budgets-list"],
    queryFn: () => api.budgets(month.start, month.end),
    enabled: type === "withdrawal",
    staleTime: 5 * 60_000,
  });
  const categoriesQ = useQuery({ queryKey: ["categories-list"], queryFn: () => api.categories(), staleTime: 5 * 60_000 });
  const tagsQ = useQuery({ queryKey: ["tags-list"], queryFn: api.tags, staleTime: 5 * 60_000 });
  const templatesQ = useQuery({
    queryKey: ["companion-templates"],
    queryFn: async () => {
      try {
        const json = await companionFetch<{ data?: TransactionTemplateRow[] }>("/api/companion/templates");
        return json.data ?? [];
      } catch {
        return [] as TransactionTemplateRow[];
      }
    },
  });

  const all = accountsQ.data ?? [];
  const assetLike = all
    .filter((a) => ASSET_LIKE.has(a.attributes.type) && a.attributes.active !== false)
    .sort((a, b) => (a.attributes.type === "asset" ? 0 : 1) - (b.attributes.type === "asset" ? 0 : 1));
  const pureAssets = assetLike.filter((a) => !isLiabilityAccount(a));
  const liabilityAccounts = all.filter(
    (a) =>
      isLiabilityAccount(a) &&
      a.attributes.active !== false &&
      !/^initial balance for/i.test(a.attributes.name || ""),
  );
  const expenseAccounts = all.filter((a) => a.attributes.type === "expense");
  const revenueAccounts = all.filter((a) => a.attributes.type === "revenue");
  const activeBudgets = (budgetsQ.data ?? []).filter((b) => b.attributes.active);

  // Persistent draft restoration (ignored when opening an explicit prefill or template)
  const [initialDraft] = useState<NewTransactionDraft | null>(() => {
    if (initialTemplateId || hasExplicitPrefillSearchParams(searchParams)) return null;
    const saved = loadNewTxDraft(type);
    return saved && hasMeaningfulDraft(saved) ? saved : null;
  });
  const [restoredDraftNotice, setRestoredDraftNotice] = useState<boolean>(() => Boolean(initialDraft));
  const [seededInitialDraft, setSeededInitialDraft] = useState(false);

  // Form state (supports pre-filling from URL query params or restoring unsaved local draft)
  const [selectedAssetId, setAssetId] = useState<string | null>(
    () => searchParams.get("sourceId") ?? initialDraft?.selectedAssetId ?? null,
  );
  const [destId, setDestId] = useState<string | null>(
    () => searchParams.get("destId") ?? initialDraft?.destId ?? null,
  );
  const [liabilityId, setLiabilityId] = useState<string | null>(
    () => searchParams.get("liabilityId") ?? initialDraft?.liabilityId ?? null,
  );
  const [counterparty, setCounterparty] = useState(
    () => searchParams.get("counterparty") ?? initialDraft?.counterparty ?? "",
  );
  const [foreignCode, setForeignCode] = useState(
    () => searchParams.get("foreignCode") ?? initialDraft?.foreignCode ?? "",
  );
  const [description, setDescription] = useState(
    () => searchParams.get("description") ?? initialDraft?.description ?? "",
  );
  const [date, setDate] = useState(() =>
    searchParams.get("date") ? extractLocalDate(searchParams.get("date")) : initialDraft?.date || isoDate(),
  );
  const [time, setTime] = useState(() => searchParams.get("time") || initialDraft?.time || isoTime());
  const [category, setCategory] = useState(
    () => searchParams.get("category") ?? initialDraft?.category ?? "",
  );
  const [budgetId, setBudgetId] = useState(
    () => searchParams.get("budgetId") ?? initialDraft?.budgetId ?? "",
  );
  const [budgetManuallySet, setBudgetManuallySet] = useState(
    () => Boolean(searchParams.get("budgetId")) || Boolean(initialDraft?.budgetManuallySet),
  );
  const [budgetAutoFilled, setBudgetAutoFilled] = useState(false);
  const [seededInitialCategoryBudget, setSeededInitialCategoryBudget] = useState(false);
  const [tags, setTags] = useState(() => searchParams.get("tags") ?? initialDraft?.tags ?? "");
  const [billId, setBillId] = useState<string | null>(
    () => searchParams.get("billId") ?? searchParams.get("bill_id") ?? initialDraft?.billId ?? null,
  );
  const [billName, setBillName] = useState<string | null>(
    () => searchParams.get("billName") ?? searchParams.get("bill_name") ?? initialDraft?.billName ?? null,
  );
  const [notes, setNotes] = useState(() => searchParams.get("notes") ?? initialDraft?.notes ?? "");
  const [attachments, setAttachments] = useState<Array<{ name: string; type: string; dataUrl: string }>>([]);
  const [extraSplits, setExtraSplits] = useState<ExtraSplitDraft[]>(() => initialDraft?.extraSplits ?? []);
  const [splitPresets, setSplitPresets] = useState<SavedSplitPreset[]>(() => loadSavedSplitPresets());
  const [savePresetPromptOpen, setSavePresetPromptOpen] = useState(false);
  const [dismissedDupKey, setDismissedDupKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pairs, setPairs] = useState<Pair[]>(() => (typeof window !== "undefined" ? loadPairs() : []));

  useEffect(() => {
    const consume = () => {
      const img = consumePendingSharedImage();
      if (!img) return;
      setAttachments((prev) =>
        prev.some((a) => a.dataUrl === img.dataUrl) ? prev : [...prev, img],
      );
      toast(`Attached shared receipt (${img.name})`, "info");
    };
    consume();
    window.addEventListener(SHARED_IMAGE_EVENT, consume);
    return () => window.removeEventListener(SHARED_IMAGE_EVENT, consume);
  }, [toast]);

  // Calculator, Sub-View Drilldown & Details Drawer state
  const [expr, setExpr] = useState(() =>
    searchParams.get("foreignCode") ? "" : searchParams.get("amount") ?? initialDraft?.expr ?? "",
  );
  const [detailsOpen, setDetailsOpen] = useState(() => Boolean(initialDraft?.detailsOpen));
  const [paneTransition, setPaneTransition] = useState<"none" | "to-details" | "to-calc" | "from-subview">("none");
  const [lastType, setLastType] = useState<TxType>(type);
  const [modeDir, setModeDir] = useState<"none" | "next" | "prev">("none");
  const [activeSubView, setActiveSubView] = useState<
    null | "source-account" | "dest-account" | "category" | "counterparty" | "budget"
  >(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const [seededUrlAmount, setSeededUrlAmount] = useState(false);
  const draftHydratedRef = useRef(true);
  const skipNextDraftSaveRef = useRef(false);
  const latestDraftRef = useRef<NewTransactionDraft | null>(null);
  const lastSubmitAtRef = useRef(0);

  const widgetDeepLinkSig = [
    searchParams.get("type") ?? "",
    searchParams.get("foreignCode") ?? "",
    searchParams.get("amount") ?? "",
    searchParams.get("sourceId") ?? "",
    searchParams.get("destId") ?? "",
    searchParams.get("sharedText") ?? "",
  ].join("|");
  const [lastWidgetDeepLinkSig, setLastWidgetDeepLinkSig] = useState(widgetDeepLinkSig);
  if (widgetDeepLinkSig !== lastWidgetDeepLinkSig) {
    setLastWidgetDeepLinkSig(widgetDeepLinkSig);
    const nextForeign = searchParams.get("foreignCode");
    const nextAmount = searchParams.get("amount");
    const nextSourceId = searchParams.get("sourceId");
    const nextDestId = searchParams.get("destId");
    if (nextForeign !== null) setForeignCode(nextForeign);
    else if (searchParams.get("type")) setForeignCode("");
    if (nextSourceId) setAssetId(nextSourceId);
    if (nextDestId) setDestId(nextDestId);
    if (nextAmount) {
      setSeededUrlAmount(false);
    } else if (nextForeign) {
      setExpr("");
    }
  }

  if (type !== lastType) {
    setModeDir(MODE_ORDER[type] > MODE_ORDER[lastType] ? "next" : "prev");
    setLastType(type);
    setError(null);
  }

  const goToDetails = (open: boolean) => {
    if (open === detailsOpen) return;
    setPaneTransition(open ? "to-details" : "to-calc");
    setDetailsOpen(open);
  };

  const closeSubView = () => {
    setPaneTransition("from-subview");
    setActiveSubView(null);
  };

  // Two-toggle Exchange Rate Mode:
  // "save" = Save the new exchange rate to Firefly III
  // "once" = Just one-time change for this transaction only
  const [rateMode, setRateMode] = useState<"save" | "once">(() => initialDraft?.rateMode ?? "save");
  const [currencyModalOpen, setCurrencyModalOpen] = useState(false);
  const [modalSourceAmt, setModalSourceAmt] = useState("");
  const [modalTargetAmt, setModalTargetAmt] = useState("");
  const [modalRateStr, setModalRateStr] = useState("");
  const [appliedInitTemplate, setAppliedInitTemplate] = useState<string | null>(null);
  const effectiveCategoryBudgetMap = resolveEffectiveCategoryBudgetMap(
    dashboardPrefsQ.data?.categoryBudgetMap,
  );

  const recentTxQ = useQuery({
    queryKey: ["transactions", "quick-entry-recents"],
    queryFn: () => api.transactions(1),
    staleTime: 60_000,
  });

  const recentPayeeChips = extractRecentPayeeChips(recentTxQ.data?.data, type, 5);
  const todayIso = isoDate();
  const yesterdayIso = (() => {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return isoDate(d);
  })();

  function applyRecentPayeeChip(chip: RecentPayeeChip) {
    if (type === "transfer") {
      if (chip.accountId && assetLike.some((a) => a.id === chip.accountId)) {
        setAssetId(chip.accountId);
      }
      if (chip.destinationAccountId && assetLike.some((a) => a.id === chip.destinationAccountId)) {
        setDestId(chip.destinationAccountId);
      }
      setDescription(chip.description || "Transfer");
      if (chip.amount) {
        setExpr(chip.amount);
        linked.controls.setFrom(chip.amount);
      }
      resetFxKeepAmount();
      return;
    }

    setCounterparty(chip.label);
    setDescription(chip.description || chip.label);
    if (chip.amount) {
      setExpr(chip.amount);
      linked.controls.setFrom(chip.amount);
    }
    if (chip.categoryName) {
      applyCategorySelection(chip.categoryName);
    }
    if (type === "withdrawal" && chip.budgetId) {
      setBudgetId(chip.budgetId);
      setBudgetAutoFilled(false);
    }
    if (chip.accountId && assetLike.some((a) => a.id === chip.accountId)) {
      setAssetId(chip.accountId);
    }
  }

  function applyCategorySelection(nextCat: string) {
    setCategory(nextCat);
    const nextBudget = computeBudgetOnCategoryChange({
      type,
      nextCategory: nextCat,
      currentBudgetId: budgetId,
      budgetManuallySet,
      budgetAutoFilled,
      map: effectiveCategoryBudgetMap,
      activeBudgets,
    });
    setBudgetId(nextBudget.budgetId);
    setBudgetAutoFilled(nextBudget.budgetAutoFilled);
  }

  if (
    !seededInitialCategoryBudget &&
    type === "withdrawal" &&
    (Boolean(billId) || Boolean(category.trim())) &&
    !budgetManuallySet &&
    !budgetId &&
    budgetsQ.data !== undefined &&
    dashboardPrefsQ.data !== undefined
  ) {
    setSeededInitialCategoryBudget(true);
    const effectiveBillBudgetMap = resolveEffectiveBillBudgetMap(
      dashboardPrefsQ.data?.billBudgetMap,
    );
    const linked =
      resolveLinkedBudgetIdForBill({
        billId,
        map: effectiveBillBudgetMap,
        activeBudgets,
      }) ??
      resolveLinkedBudgetId({
        category,
        map: effectiveCategoryBudgetMap,
        activeBudgets,
      });
    if (linked) {
      setBudgetId(linked);
      setBudgetAutoFilled(true);
    }
  }

  useEscapeDismiss(activeSubView !== null, closeSubView, "new-tx-subview");
  useEscapeDismiss(detailsOpen, () => goToDetails(false), "new-transaction-details");

  const handleCancelOrBack = () => {
    if (activeSubView !== null) {
      closeSubView();
      return;
    }
    if (detailsOpen) {
      goToDetails(false);
      return;
    }
    if (typeof window !== "undefined" && window.history.length > 1) {
      router.back();
    } else {
      router.push("/");
    }
  };

  const outsideSelectedIds =
    (dashboardPrefsQ.data?.selectedAccountIds?.length ?? 0) > 0
      ? dashboardPrefsQ.data!.selectedAccountIds!
      : (filterCtx?.selectedAccountIds.length ?? 0) > 0
        ? filterCtx!.selectedAccountIds
        : loadOutsideSelectedAccountIds();
  const recentAccountIds = loadRecentAccountIds();
  const eligiblePrimaryAccounts =
    type === "transfer"
      ? destId && !selectedAssetId && assetLike.length > 1
        ? assetLike.filter((a) => a.id !== destId)
        : assetLike
      : pureAssets.length > 0
        ? pureAssets
        : assetLike;
  const defaultAssetId = resolveDefaultAccountId({
    urlSourceId: searchParams.get("sourceId"),
    outsideSelectedIds,
    recentAccountIds,
    eligibleAccountIds: eligiblePrimaryAccounts.map((a) => a.id),
  });

  const assetId = selectedAssetId ?? defaultAssetId ?? eligiblePrimaryAccounts[0]?.id ?? assetLike[0]?.id ?? null;
  const asset = all.find((a) => a.id === assetId) ?? null;
  const defaultDest = assetLike.find((a) => a.id !== assetId) ?? assetLike[0] ?? null;
  const effectiveDestId = destId ?? (type === "transfer" ? defaultDest?.id ?? null : null);
  const dest = all.find((a) => a.id === effectiveDestId) ?? null;

  const linkedLiability: Resource<Account> | null =
    type === "transfer"
      ? null
      : (liabilityId ? liabilityAccounts.find((a) => a.id === liabilityId) ?? null : null) ??
        (counterparty.trim()
          ? liabilityAccounts.find(
              (a) => a.attributes.name.toLowerCase() === counterparty.trim().toLowerCase(),
            ) ?? null
          : null);

  const assetCur: CurrencyInfo | null = asset ? accountCurrency(asset) : null;
  let otherCur: CurrencyInfo | null = null;
  if (type === "transfer") otherCur = dest ? accountCurrency(dest) : null;
  else if (foreignCode && (!assetCur || foreignCode.toUpperCase() !== assetCur.code.toUpperCase())) {
    const c = currenciesQ.data?.find(
      (x) => x.attributes.code.toUpperCase() === foreignCode.toUpperCase(),
    );
    otherCur = c
      ? { code: c.attributes.code, symbol: c.attributes.symbol, decimals: c.attributes.decimal_places }
      : { code: foreignCode.toUpperCase(), decimals: 2 };
  } else otherCur = assetCur;

  const linked = useLinkedAmounts(assetCur, otherCur, date);
  const { state } = linked;

  if (!seededInitialDraft && initialDraft && (!initialDraft.foreignToAmount || assetCur)) {
    setSeededInitialDraft(true);
    if (initialDraft.foreignToAmount) {
      linked.controls.setTo(initialDraft.foreignToAmount);
    } else if (initialDraft.expr) {
      const evaluated = evaluateCalcExpression(initialDraft.expr);
      linked.controls.setFrom(evaluated === "0" ? "" : evaluated);
    }
    if (initialDraft.rateOverride) {
      linked.controls.setRateOverride(initialDraft.rateOverride);
    }
  }

  const urlAmount = searchParams.get("amount");
  const urlForeignCode = searchParams.get("foreignCode");
  if (urlAmount && !seededUrlAmount && (!urlForeignCode || assetCur)) {
    setSeededUrlAmount(true);
    if (urlForeignCode && assetCur && urlForeignCode.toUpperCase() !== assetCur.code.toUpperCase()) {
      // Cross-currency prefill (e.g. $19.90 USD bill on a BHD account):
      // Seed `toAmount` = 19.90 USD so `useLinkedAmounts` converts it into the account's BHD currency (`fromAmount`).
      linked.controls.setTo(urlAmount);
    } else {
      if (urlForeignCode && assetCur && urlForeignCode.toUpperCase() === assetCur.code.toUpperCase()) {
        setForeignCode("");
      }
      setExpr(urlAmount);
      linked.controls.setFrom(urlAmount);
    }
  }

  // Keep latest draft snapshot up to date and auto-save (debounced) so switching to SMS never loses input
  useEffect(() => {
    if (!draftHydratedRef.current || skipNextDraftSaveRef.current) return;
    const draft: NewTransactionDraft = {
      type,
      expr,
      selectedAssetId,
      destId,
      liabilityId,
      counterparty,
      foreignCode,
      foreignToAmount: state.isCross && linked.controls.lead === "to" ? state.toAmount : "",
      rateOverride: linked.controls.rateOverride ?? null,
      rateMode,
      description,
      date,
      time,
      category,
      budgetId,
      budgetManuallySet,
      tags,
      billId,
      billName,
      notes,
      extraSplits,
      detailsOpen,
      updatedAt: 0,
    };
    latestDraftRef.current = draft;
    const timer = window.setTimeout(() => {
      if (skipNextDraftSaveRef.current) return;
      if (hasMeaningfulDraft(draft)) {
        saveNewTxDraft({ ...draft, updatedAt: Date.now() });
      } else {
        clearNewTxDraft(type);
      }
    }, 150);
    return () => window.clearTimeout(timer);
  }, [
    type,
    expr,
    selectedAssetId,
    destId,
    liabilityId,
    counterparty,
    foreignCode,
    state.isCross,
    state.toAmount,
    linked.controls.lead,
    linked.controls.rateOverride,
    rateMode,
    description,
    date,
    time,
    category,
    budgetId,
    budgetManuallySet,
    tags,
    billId,
    billName,
    notes,
    extraSplits,
    detailsOpen,
  ]);

  // Synchronously flush unsaved draft when switching apps (e.g., opening SMS) or hiding/closing the page
  useEffect(() => {
    const flush = () => {
      if (!draftHydratedRef.current || skipNextDraftSaveRef.current) return;
      const draft = latestDraftRef.current;
      if (!draft) return;
      if (hasMeaningfulDraft(draft)) {
        saveNewTxDraft({ ...draft, updatedAt: Date.now() });
      } else {
        clearNewTxDraft(draft.type);
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", flush);
    };
  }, []);

  // Displayed primary expression: when cross-currency is driven by the foreign target amount (`lead === "to"`),
  // show the live exchange-rate-converted account amount (`state.fromAmount`).
  const displayedExpr =
    state.isCross && linked.controls.lead === "to" ? state.fromAmount || expr : expr;

  const liveDraftAmount = state.fromAmount || (expr ? parseAmount(evaluateCalcExpression(expr)) : "");
  const duplicateMatch = findPotentialDuplicateTransaction(recentTxQ.data?.data, {
    type,
    amount: liveDraftAmount,
    accountId: asset?.id ?? null,
    destAccountId: dest?.id ?? null,
    counterparty,
    description,
    date,
  });
  const dupKey = duplicateMatch ? `${duplicateMatch.groupId}:${liveDraftAmount}:${date}` : null;
  const matchingSplitPresets =
    type === "transfer" ? [] : splitPresets.filter((p) => p.type === type);

  function applySplitPreset(preset: SavedSplitPreset) {
    if (preset.primaryDescription) setDescription(preset.primaryDescription);
    if (preset.primaryAmount) {
      setExpr(preset.primaryAmount);
      linked.controls.setFrom(preset.primaryAmount);
    }
    if (preset.primaryCategory) {
      applyCategorySelection(preset.primaryCategory);
    }
    if (type === "withdrawal" && preset.primaryBudgetId) {
      setBudgetId(preset.primaryBudgetId);
      setBudgetManuallySet(true);
      setBudgetAutoFilled(false);
    }
    setExtraSplits(
      preset.extraSplits.map((s, idx) => ({
        ...s,
        id: `${preset.id}-${idx}`,
      })),
    );
    toast(`Applied split preset “${preset.name}”`, "info");
  }

  // Apply URL `?template=` once loaded
  if (initialTemplateId && appliedInitTemplate !== initialTemplateId && templatesQ.data) {
    const found = templatesQ.data.find((t) => t.id === initialTemplateId);
    if (found) {
      setAppliedInitTemplate(initialTemplateId);
      if (found.source_id) setAssetId(found.source_id);
      if (found.destination_id) setDestId(found.destination_id);
      if (found.destination_name || found.source_name) setCounterparty(found.destination_name || found.source_name);
      if (found.foreign_currency_code) setForeignCode(found.foreign_currency_code);
      if (found.description) setDescription(found.description);
      if (found.category_name) setCategory(found.category_name);
      if (found.budget_id) {
        setBudgetId(found.budget_id);
        setBudgetManuallySet(true);
        setBudgetAutoFilled(false);
      } else if (found.category_name && type === "withdrawal") {
        const linked = resolveLinkedBudgetId({
          category: found.category_name,
          map: effectiveCategoryBudgetMap,
          activeBudgets,
        });
        if (linked) {
          setBudgetId(linked);
          setBudgetAutoFilled(true);
        }
      }
      if (found.tags) setTags(found.tags);
      if (found.notes) setNotes(found.notes);
      if (found.amount) {
        setExpr(found.amount);
        linked.controls.setFrom(found.amount);
      }
    }
  }

  function applyLiabilityQuickAction(liabAcc: Resource<Account>) {
    const a = liabAcc.attributes;
    const isCredit = a.liability_direction === "credit";
    const resolvedCat = resolveLiabilityCategory({
      direction: isCredit ? "credit" : "debit",
      txType: type,
      prefs: dashboardPrefsQ.data?.liabilityCategories,
      categories: categoriesQ.data,
    });
    setLiabilityId(liabAcc.id);
    setCounterparty(a.name);
    if (resolvedCat) applyCategorySelection(resolvedCat);

    if (type === "deposit") {
      setDescription(isCredit ? `Collect Loan - ${a.name}` : `Loan from ${a.name}`);
    } else {
      setDescription(isCredit ? `Loan to ${a.name}` : `Loan Payment - ${a.name}`);
    }

    const bal = new Decimal(a.current_balance ?? 0).abs();
    if (bal.gt(0) && ((isCredit && type === "deposit") || (!isCredit && type === "withdrawal"))) {
      const amtStr = bal.toString();
      setExpr(amtStr);
      linked.controls.setFrom(amtStr);
    }
    toast(
      type === "deposit"
        ? `Prefilled repayment from ${a.name}`
        : `Prefilled payment to ${a.name}`,
    );
  }

  function onCalcPress(key: string) {
    let next = expr;
    if (key === "BACK") {
      next = expr.slice(0, -1);
    } else if (key === "C") {
      next = "";
    } else if (key === "=") {
      next = evaluateCalcExpression(expr);
    } else if (["+", "-", "*", "/"].includes(key)) {
      if (!expr) next = "0" + key;
      else if (/[+\-*/]$/.test(expr)) next = expr.slice(0, -1) + key;
      else next = expr + key;
    } else {
      next = expr === "0" && key !== "." ? key : expr + key;
    }
    setExpr(next);
    const val = evaluateCalcExpression(next);
    linked.controls.setFrom(val === "0" && !next ? "" : val);
  }

  function resetFxKeepAmount() {
    const currentFrom = state.fromAmount || (expr ? parseAmount(evaluateCalcExpression(expr)) : "");
    linked.controls.reset(Boolean(currentFrom));
    if (currentFrom && !state.fromAmount) {
      linked.controls.setFrom(currentFrom);
    }
  }

  function syncAccountSelectionFx(nextAccountId: string) {
    if (urlForeignCode && urlAmount) {
      const nextAcc = all.find((a) => a.id === nextAccountId);
      const nextCode = nextAcc?.attributes.currency_code;
      const nativeBillAmt = (state.isCross ? state.toAmount : state.fromAmount) || urlAmount;
      if (nextCode && nextCode.toUpperCase() !== urlForeignCode.toUpperCase()) {
        setForeignCode(urlForeignCode);
        setExpr("");
        linked.controls.setTo(nativeBillAmt);
        return;
      }
      if (nextCode && nextCode.toUpperCase() === urlForeignCode.toUpperCase()) {
        setForeignCode("");
        setExpr(nativeBillAmt);
        linked.controls.setFrom(nativeBillAmt);
        return;
      }
    }
    resetFxKeepAmount();
  }

  function swapTransferAccounts() {
    if (type !== "transfer" || !assetId || !effectiveDestId) return;
    setAssetId(effectiveDestId);
    setDestId(assetId);
    resetFxKeepAmount();
  }

  function openSetupCurrencyModal() {
    const srcAmt = state.fromAmount || "100";
    const curRate = state.rate ?? new Decimal(1);
    const dstDec = otherCur?.decimals ?? 2;
    const dstAmt = state.toAmount || new Decimal(srcAmt).mul(curRate).toFixed(dstDec);
    setModalSourceAmt(srcAmt);
    setModalTargetAmt(dstAmt);
    setModalRateStr(formatRate(curRate));
    setCurrencyModalOpen(true);
  }

  function onModalTargetChange(nextTarget: string) {
    setModalTargetAmt(nextTarget);
    const s = parseAmount(modalSourceAmt);
    const t = parseAmount(nextTarget);
    if (s && t && new Decimal(s).gt(0) && new Decimal(t).gt(0)) {
      const r = new Decimal(t).div(s);
      setModalRateStr(r.toSignificantDigits(8).toString());
    }
  }

  function onModalRateChange(nextRate: string) {
    setModalRateStr(nextRate);
    const s = parseAmount(modalSourceAmt) || "1";
    const r = parseAmount(nextRate);
    if (r && new Decimal(r).gt(0)) {
      const dstDec = otherCur?.decimals ?? 2;
      setModalTargetAmt(new Decimal(s).mul(r).toFixed(dstDec));
    }
  }

  function confirmSetupCurrencyModal() {
    const s = parseAmount(modalSourceAmt);
    const r = parseAmount(modalRateStr);
    if (s) {
      setExpr(s);
      linked.controls.setFrom(s);
    }
    if (r && new Decimal(r).gt(0)) {
      linked.controls.setRateOverride(r);
    }
    setCurrencyModalOpen(false);
  }

  function defaultDescription() {
    if (type === "transfer") return `Transfer to ${dest?.attributes.name ?? "account"}`;
    if (counterparty.trim()) return counterparty.trim();
    if (category.trim()) return category.trim();
    return type === "withdrawal" ? "Expense" : "Income";
  }

  function triggerSave(addAnother = false) {
    const now = Date.now();
    if (now - lastSubmitAtRef.current < 300) return;

    if (!asset) {
      setError("Choose an account.");
      return;
    }
    const amount = state.fromAmount || (expr ? parseAmount(evaluateCalcExpression(expr)) : "");
    if (!amount || new Decimal(amount).lte(0)) {
      setError("Enter an amount greater than zero.");
      return;
    }
    if (state.isCross && (!state.toAmount || new Decimal(state.toAmount).lte(0))) {
      setError(`Enter the ${otherCur?.code} amount.`);
      return;
    }

    const split: NewSplit = {
      type,
      date: isoDateTimeWithOffset(date, time),
      amount,
      description: description.trim() || defaultDescription(),
      currency_code: assetCur?.code || undefined,
      category_name: type === "transfer" ? undefined : category.trim() || undefined,
      tags: tags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
      notes: notes.trim() || undefined,
    };
    if (state.isCross) {
      split.foreign_amount = state.toAmount;
      split.foreign_currency_code = otherCur!.code;
    }
    if (type === "withdrawal") {
      split.source_id = asset.id;
      if (linkedLiability) {
        split.destination_id = linkedLiability.id;
        if (!split.category_name) {
          split.category_name = resolveLiabilityCategory({
            direction: linkedLiability.attributes.liability_direction,
            txType: "withdrawal",
            prefs: dashboardPrefsQ.data?.liabilityCategories,
            categories: categoriesQ.data,
          });
        }
      } else if (counterparty.trim()) {
        split.destination_name = counterparty.trim();
      }
      if (budgetId) split.budget_id = budgetId;
      if (billId) split.bill_id = billId;
      if (billName) split.bill_name = billName;
    } else if (type === "deposit") {
      split.destination_id = asset.id;
      if (linkedLiability) {
        split.source_id = linkedLiability.id;
        if (!split.category_name) {
          split.category_name = resolveLiabilityCategory({
            direction: linkedLiability.attributes.liability_direction,
            txType: "deposit",
            prefs: dashboardPrefsQ.data?.liabilityCategories,
            categories: categoriesQ.data,
          });
        }
      } else if (counterparty.trim()) {
        split.source_name = counterparty.trim();
      }
    } else {
      if (!dest) {
        setError("Choose the destination account.");
        return;
      }
      split.source_id = asset.id;
      split.destination_id = dest.id;
      // Firefly III requires movements between an Asset account and a Liability account
      // to use type "deposit" (Liability -> Asset) or "withdrawal" (Asset -> Liability).
      const srcIsLiab = isLiabilityAccount(asset);
      const dstIsLiab = isLiabilityAccount(dest);
      if (srcIsLiab && !dstIsLiab) {
        split.type = "deposit";
        split.category_name =
          category.trim() ||
          resolveLiabilityCategory({
            direction: asset.attributes.liability_direction,
            txType: "deposit",
            prefs: dashboardPrefsQ.data?.liabilityCategories,
            categories: categoriesQ.data,
          });
      } else if (!srcIsLiab && dstIsLiab) {
        split.type = "withdrawal";
        split.category_name =
          category.trim() ||
          resolveLiabilityCategory({
            direction: dest.attributes.liability_direction,
            txType: "withdrawal",
            prefs: dashboardPrefsQ.data?.liabilityCategories,
            categories: categoriesQ.data,
          });
      }
    }

    lastSubmitAtRef.current = now;
    setError(null);

    const { splits: payloadSplits, groupTitle } = buildTransactionSplitsPayload(
      split,
      type === "transfer" ? [] : extraSplits,
    );

    const targetLiability: Resource<Account> | null =
      linkedLiability ??
      (isLiabilityAccount(asset) ? asset : null) ??
      (isLiabilityAccount(dest) ? dest : null);

    let shouldAutoClose = false;
    if (targetLiability && (split.type === "deposit" || split.type === "withdrawal")) {
      const liabCode = targetLiability.attributes.currency_code?.toUpperCase();
      const effectivePayoffAmount =
        split.foreign_amount &&
        split.foreign_currency_code &&
        liabCode &&
        split.foreign_currency_code.toUpperCase() === liabCode
          ? split.foreign_amount
          : split.amount;

      const payoff = evaluateLiabilityPayoff({
        account: targetLiability,
        txType: split.type,
        isSource: String(split.source_id ?? "") === String(targetLiability.id),
        isDestination: String(split.destination_id ?? "") === String(targetLiability.id),
        amount: effectivePayoffAmount,
      });
      shouldAutoClose = payoff.shouldAutoClose;
    }

    const autoCloseLiabilityId = shouldAutoClose && targetLiability ? targetLiability.id : null;
    const autoCloseLiabilityName = shouldAutoClose && targetLiability ? targetLiability.attributes.name : null;

    const draftSnapshotForRecovery: NewTransactionDraft = {
      type,
      expr: expr || amount,
      selectedAssetId,
      destId,
      liabilityId,
      counterparty,
      foreignCode,
      foreignToAmount: state.isCross && linked.controls.lead === "to" ? state.toAmount : "",
      rateOverride: linked.controls.rateOverride ?? null,
      rateMode,
      description,
      date,
      time,
      category,
      budgetId,
      budgetManuallySet,
      tags,
      billId,
      billName,
      notes,
      extraSplits,
      detailsOpen,
      updatedAt: Date.now(),
    };
    const pendingAttachments = [...attachments];
    const pendingRateToSave =
      state.isCross &&
      state.isManualRate &&
      rateMode === "save" &&
      state.rate &&
      state.rate.gt(0) &&
      assetCur?.code &&
      otherCur?.code
        ? {
            fromCode: assetCur.code,
            toCode: otherCur.code,
            rate: state.rate.toSignificantDigits(12).toString(),
            date,
          }
        : null;
    const pendingDate = date;
    const savedType = type;
    const savedLabel = TABS.find((t) => t.type === type)?.label ?? "Transaction";
    const txDescLabel = split.description || savedLabel;

    // 1. Apply optimistically right now so all balances, dashboard summaries, budgets, and lists update instantly
    const optimistic = applyOptimisticTransactionCreate(qc, {
      tempId: makeOfflineTempId("opt-tx"),
      splits: payloadSplits,
      groupTitle,
      autoCloseLiabilityId,
    });

    // 2. Clear draft & reset UI immediately without waiting for network
    skipNextDraftSaveRef.current = true;
    latestDraftRef.current = null;
    clearNewTxDraft(savedType);
    setRestoredDraftNotice(false);

    void triggerNativeNotification();
    if (autoCloseLiabilityName) {
      toast(`Loan fully paid — ${autoCloseLiabilityName} automatically closed`, "success");
    } else {
      toast(`${savedLabel} saved`);
    }
    if (asset.id) {
      pushRecentAccountId(asset.id);
    }
    if (savedType !== "transfer" && category.trim()) {
      recordCategoryUsage(category.trim());
    }
    if (savedType === "transfer" && dest) {
      savePair({ s: asset.id, d: dest.id });
      setPairs(loadPairs());
    }

    linked.controls.reset();
    setExpr("");
    setDate(isoDate());
    setTime(isoTime());
    setDescription("");
    setTags("");
    setNotes("");
    setAttachments([]);
    setExtraSplits([]);
    setBudgetManuallySet(false);
    setBudgetAutoFilled(false);
    setError(null);

    if (addAnother) {
      window.setTimeout(() => {
        skipNextDraftSaveRef.current = false;
      }, 200);
      window.scrollTo({ top: 0 });
    } else {
      router.push("/");
    }

    // 3. Commit to Firefly III in the background; roll back & recover draft if the API rejects it
    void (async () => {
      try {
        const res = await api.createTransaction(payloadSplits, groupTitle);
        const queuedOffline = Boolean((res as unknown as { __offlineQueued?: boolean })?.__offlineQueued);

        if (queuedOffline) {
          toast("Saved offline — will sync & verify auth when online", "info");
          return;
        }

        optimistic.reconcile(res.data);

        const journalId =
          res.data.attributes.transactions?.[0]?.transaction_journal_id || res.data.id;

        if (pendingAttachments.length > 0 && journalId) {
          try {
            for (const file of pendingAttachments) {
              await api.uploadTransactionAttachment(String(journalId), file);
            }
          } catch (e) {
            toast(
              `Transaction saved, but attachment upload failed: ${(e as Error).message}`,
              "error",
            );
          }
        }

        if (pendingRateToSave) {
          try {
            await api.storeExchangeRate(
              pendingRateToSave.fromCode,
              pendingRateToSave.toCode,
              pendingRateToSave.rate,
              pendingRateToSave.date,
            );
            void qc.invalidateQueries({ queryKey: ["rates"] });
            void qc.invalidateQueries({ queryKey: ["resolved-rate"] });
            void qc.invalidateQueries({ queryKey: ["rates-to-primary"] });
          } catch (e) {
            toast(
              `Transaction saved, but the rate could not be stored: ${(e as Error).message}`,
              "error",
            );
          }
        }

        if (shouldAutoClose && targetLiability) {
          try {
            await api.updateAccount(
              targetLiability.id,
              buildLiabilityUpdatePayload(targetLiability, {
                active: false,
                notes: appendAccountNote(
                  targetLiability.attributes.notes,
                  `[${pendingDate}] Loan paid in full — automatically closed`,
                ),
              }),
            );
            void qc.invalidateQueries({ queryKey: ["account", targetLiability.id] });
            void qc.invalidateQueries({ queryKey: ["accounts"] });
          } catch {
            // Do not roll back the already-saved repayment transaction if auto-close fails
          }
        }
      } catch (e) {
        optimistic.rollback();
        saveNewTxDraft({ ...draftSnapshotForRecovery, updatedAt: Date.now() });
        void triggerNativeNotification(NotificationType.Error);
        const message = e instanceof Error ? e.message : "Server error";
        toast(`Could not save “${txDescLabel}”: ${message}`, "error", {
          durationMs: 8000,
          actionLabel: "Restore",
          onAction: () => router.push(`/new?type=${draftSnapshotForRecovery.type}`),
        });
      }
    })();
  }

  // Physical keyboard / numpad support when not focused inside an interactive element
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (currencyModalOpen || activeSubView !== null) return;
      if (e.isComposing) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        triggerSave(e.shiftKey);
        return;
      }
      const el = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (
        el?.closest(
          "input, textarea, select, button, a, [role=button], [role=tab], [role=radio], [role=switch], [contenteditable=true]",
        )
      ) {
        return;
      }
      if (/^[0-9.]$/.test(e.key)) {
        e.preventDefault();
        onCalcPress(e.key);
      } else if (["+", "-", "*", "/"].includes(e.key)) {
        e.preventDefault();
        onCalcPress(e.key);
      } else if (e.key === "Backspace") {
        e.preventDefault();
        onCalcPress("BACK");
      } else if (e.key === "=") {
        e.preventDefault();
        onCalcPress("=");
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (hasPendingMathOperators(expr)) onCalcPress("=");
        else triggerSave(e.shiftKey);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  if (accountsQ.isLoading) {
    return (
      <Card className="flex flex-col gap-4">
        <Skeleton className="h-48" />
        <Skeleton className="h-64" />
      </Card>
    );
  }
  if (accountsQ.error) return <ErrorBox error={accountsQ.error} />;

  // Accent follows the app's semantic tokens (not hard-coded brand colours)
  const accentText = type === "deposit" ? "text-success" : type === "withdrawal" ? "text-danger" : "text-primary";
  const accentSoft = type === "deposit" ? "bg-success-soft" : type === "withdrawal" ? "bg-danger-soft" : "bg-primary-soft";
  const frequentCategories = getMostFrequentCategories(
    (categoriesQ.data ?? []).map((c) => c.attributes.name),
    8,
  );

  if (activeSubView === "source-account") {
    return (
      <div
        key="subview-source-account"
        className="relative mx-auto flex min-h-dvh w-full flex-col overflow-hidden bg-surface animate-swipe-next lg:min-h-0 lg:max-w-5xl lg:rounded-2xl lg:border lg:border-border lg:shadow-sm"
      >
        <FullScreenAccountSelectView
          title={type === "deposit" ? "To account" : "Select account"}
          accounts={assetLike}
          selectedId={assetId}
          recentIds={recentAccountIds}
          onSelect={(id) => {
            setAssetId(id);
            pushRecentAccountId(id);
            syncAccountSelectionFx(id);
            closeSubView();
          }}
          onBack={closeSubView}
        />
      </div>
    );
  }

  if (activeSubView === "dest-account") {
    return (
      <div
        key="subview-dest-account"
        className="relative mx-auto flex min-h-dvh w-full flex-col overflow-hidden bg-surface animate-swipe-next lg:min-h-0 lg:max-w-5xl lg:rounded-2xl lg:border lg:border-border lg:shadow-sm"
      >
        <FullScreenAccountSelectView
          title="To account"
          accounts={assetLike}
          selectedId={effectiveDestId}
          excludeId={assetId}
          recentIds={recentAccountIds}
          onSelect={(id) => {
            setDestId(id);
            resetFxKeepAmount();
            closeSubView();
          }}
          onBack={closeSubView}
        />
      </div>
    );
  }

  if (activeSubView === "category" && type !== "transfer") {
    return (
      <div
        key="subview-category"
        className="relative mx-auto flex min-h-dvh w-full flex-col overflow-hidden bg-surface animate-swipe-next lg:min-h-0 lg:max-w-5xl lg:rounded-2xl lg:border lg:border-border lg:shadow-sm"
      >
        <FullScreenCategorySelectView
          categories={categoriesQ.data ?? []}
          selectedCategory={category}
          frequentCategories={frequentCategories}
          categoryOrder={dashboardPrefsQ.data?.categoryOrder}
          inactiveCategoryIds={dashboardPrefsQ.data?.inactiveCategoryIds}
          onSelect={(catName) => {
            if (catName) recordCategoryUsage(catName);
            applyCategorySelection(catName);
            closeSubView();
          }}
          onBack={closeSubView}
        />
      </div>
    );
  }

  if (activeSubView === "counterparty" && type !== "transfer") {
    return (
      <div
        key="subview-counterparty"
        className="relative mx-auto flex min-h-dvh w-full flex-col overflow-hidden bg-surface animate-swipe-next lg:min-h-0 lg:max-w-5xl lg:rounded-2xl lg:border lg:border-border lg:shadow-sm"
      >
        <FullScreenCounterpartySelectView
          title={type === "withdrawal" ? "Payee / Merchant (or Liability)" : "Payer (or Liability)"}
          mode={type}
          liabilities={liabilityAccounts}
          counterpartyAccounts={type === "withdrawal" ? expenseAccounts : revenueAccounts}
          selectedName={counterparty}
          selectedLiabilityId={linkedLiability?.id ?? null}
          onSelect={({ name, liabilityAccount }) => {
            if (liabilityAccount) {
              applyLiabilityQuickAction(liabilityAccount);
            } else {
              setLiabilityId(null);
              setCounterparty(name);
            }
            closeSubView();
          }}
          onBack={closeSubView}
        />
      </div>
    );
  }

  const selectedBudget = activeBudgets.find((b) => b.id === budgetId) ?? null;

  if (activeSubView === "budget" && type === "withdrawal") {
    return (
      <div
        key="subview-budget"
        className="relative mx-auto flex min-h-dvh w-full flex-col overflow-hidden bg-surface animate-swipe-next lg:min-h-0 lg:max-w-5xl lg:rounded-2xl lg:border lg:border-border lg:shadow-sm"
      >
        <FullScreenBudgetSelectView
          budgets={activeBudgets}
          selectedBudgetId={budgetId}
          onSelect={(nextBudgetId) => {
            setBudgetId(nextBudgetId);
            setBudgetManuallySet(true);
            setBudgetAutoFilled(false);
            closeSubView();
          }}
          onBack={closeSubView}
        />
      </div>
    );
  }

  return (
    <>
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        triggerSave(false);
      }}
      className={cn(
        "relative mx-auto flex min-h-dvh w-full flex-col overflow-hidden bg-surface lg:min-h-0 lg:max-w-5xl lg:rounded-2xl lg:border lg:border-border lg:shadow-sm",
        paneTransition === "from-subview" && "animate-swipe-prev",
      )}
      onTouchStart={(e) => {
        if (e.touches.length !== 1) {
          touchStartRef.current = null;
          return;
        }
        const target = e.target as HTMLElement | null;
        if (target?.closest("input, textarea, select, [contenteditable='true'], [data-no-swipe]")) {
          touchStartRef.current = null;
          return;
        }
        const t = e.touches[0];
        if (
          !t ||
          (typeof window !== "undefined" && isEdgeSwipeZone(t.clientX, window.innerWidth)) ||
          hasHorizontalScrollableAncestor(target, e.currentTarget)
        ) {
          touchStartRef.current = null;
          return;
        }
        touchStartRef.current = { x: t.clientX, y: t.clientY };
      }}
      onTouchEnd={(e) => {
        const start = touchStartRef.current;
        touchStartRef.current = null;
        if (!start) return;
        const t = e.changedTouches[0];
        if (!t) return;
        const deltaX = t.clientX - start.x;
        const deltaY = t.clientY - start.y;
        // Swipe left or right to toggle the in-depth details panel on mobile
        if (Math.abs(deltaX) > 65 && Math.abs(deltaX) > Math.abs(deltaY) * 1.5) {
          goToDetails(deltaX < 0);
        }
      }}
      onTouchCancel={() => {
        touchStartRef.current = null;
      }}
    >
      {/* Top Bar + Mode Tabs + Saved Templates */}
      <div className="flex flex-col gap-3 border-b border-border p-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:p-4 [@media(max-height:600px)]:gap-1.5 [@media(max-height:600px)]:py-1.5">
        <div className="flex items-center justify-between gap-2">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-compact-control="true"
            className="size-10 min-h-0 min-w-0 shrink-0 [@media(max-height:600px)]:size-9"
            onClick={handleCancelOrBack}
            aria-label={detailsOpen ? "Back to calculator" : "Back"}
          >
            <ArrowLeft className="size-5" />
          </Button>
          <span className="min-w-0 flex-1 truncate px-1 text-center text-sm font-semibold">
            {detailsOpen ? "Transaction details" : "New transaction"}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-compact-control="true"
              className="h-9 min-h-0 px-2.5 sm:px-3 [@media(max-height:600px)]:h-8"
              onClick={() => triggerSave(true)}
              aria-label="Save and add another"
              title="Save and stay here to add another (Ctrl+Shift+Enter)"
            >
              <Plus className="size-4 shrink-0" />
              <span className="hidden min-[390px]:inline">Another</span>
            </Button>
            <Button
              type="submit"
              size="sm"
              data-compact-control="true"
              className="h-9 min-h-0 px-3 [@media(max-height:600px)]:h-8"
              aria-label="Save transaction"
              title="Save transaction (Enter or Ctrl+Enter)"
            >
              <Check className="size-4 shrink-0" /> Save
            </Button>
          </div>
        </div>

        {/* Mode Tabs — same segmented control used across the app */}
        <AnimatedTabs
          tabs={TABS.map((t) => ({
            key: t.type,
            label: <span className="capitalize">{t.label.toLowerCase()}</span>,
            icon: t.icon,
          }))}
          activeTab={type}
          onChange={(newType) => router.replace(`/new?type=${newType}`, { scroll: false })}
          className="grid grid-cols-3"
          tabClassName="h-10 min-h-0 min-w-0 gap-1 px-1.5 text-xs sm:h-12 sm:gap-2 sm:px-4 sm:text-sm [@media(max-height:600px)]:h-8"
          ariaLabel="Transaction types"
        />
      </div>

      <ErrorBox error={error} />

      {restoredDraftNotice && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 border-b border-primary/25 bg-primary-soft/60 px-3 py-1.5 text-xs text-fg"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <RotateCcw className="size-3.5 shrink-0 text-primary" aria-hidden />
            <span className="truncate font-medium">Restored unsaved draft</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-compact-control="true"
              onClick={() => {
                skipNextDraftSaveRef.current = true;
                latestDraftRef.current = null;
                clearNewTxDraft(type);
                setRestoredDraftNotice(false);
                linked.controls.reset(false);
                setExpr("");
                setAssetId(null);
                setDestId(null);
                setLiabilityId(null);
                setCounterparty("");
                setForeignCode("");
                setDescription("");
                setDate(isoDate());
                setTime(isoTime());
                setCategory("");
                setBudgetId("");
                setBudgetManuallySet(false);
                setBudgetAutoFilled(false);
                setTags("");
                setBillId(null);
                setBillName(null);
                setNotes("");
                setExtraSplits([]);
                setDetailsOpen(false);
                setError(null);
                window.setTimeout(() => {
                  skipNextDraftSaveRef.current = false;
                }, 150);
              }}
              className="rounded-md px-2 py-0.5 text-[11px] font-semibold text-danger hover:bg-surface"
            >
              Clear
            </button>
            <button
              type="button"
              data-compact-control="true"
              onClick={() => setRestoredDraftNotice(false)}
              aria-label="Dismiss restored draft notice"
              className="rounded-md p-0.5 text-muted hover:bg-surface hover:text-fg"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
        </div>
      )}

      {/* ADAPTIVE WORKSPACE:
          - Mobile (< lg): flips between Keypad/Amount pane and Details pane via swipe or pull-tab
          - Desktop (>= lg): ergonomic keyboard-first 2-column form
            - Left Column (5 cols): Amount input with live math evaluation preview, denomination chips (+10, +50, +100), dual-currency preview with in-place rate editing
            - Right Column (7 cols): Description, Source/Destination Accounts, Category cascade select, Date/Budget, Tags, Notes, Attachments, Submit */}
      <div className="flex flex-1 flex-col lg:grid lg:grid-cols-12 lg:divide-x lg:divide-border">
        {/* LEFT PANE:
            - On Mobile (< lg): Keypad view with Giant Amount card, inline account select, and 4x4 keypad
            - On Desktop (>= lg): Keyboard-first financial core */}
        <div
          className={cn(
            "flex-1 flex-col lg:col-span-5 lg:flex",
            detailsOpen ? "hidden" : "flex",
            !detailsOpen && paneTransition === "to-calc" && "animate-swipe-prev lg:animate-none",
          )}
        >
          {/* MOBILE ONLY (< lg) KEYPAD VIEW */}
          <div className="relative flex flex-1 flex-col justify-between overflow-y-auto lg:hidden">
            <div
              key={type}
              className={cn(
                "flex flex-col gap-2.5 border-b border-border p-3 sm:p-4",
                modeDir === "next" && "animate-swipe-next",
                modeDir === "prev" && "animate-swipe-prev",
              )}
            >
              {(billName || billId) && (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-primary/25 bg-primary/10 px-3 py-2 text-xs font-semibold text-primary">
                  <div className="flex items-center gap-1.5 truncate">
                    <Sparkles className="size-3.5 shrink-0 text-primary" />
                    <span className="truncate">Paying Bill: <strong>{billName || "Linked Bill"}</strong></span>
                  </div>
                  <button
                    data-compact-control="true"
                    type="button"
                    onClick={() => { setBillId(null); setBillName(null); }}
                    className="rounded p-0.5 hover:bg-primary/20"
                    title="Remove bill link"
                    aria-label="Remove bill link"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              )}
              {linkedLiability && (
                <div
                  className={cn(
                    "flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs font-semibold",
                    type === "deposit"
                      ? "border-success/35 bg-success-soft/50 text-success"
                      : "border-primary/35 bg-primary-soft/50 text-primary",
                  )}
                >
                  <div className="flex items-center gap-1.5 truncate">
                    <Sparkles className="size-3.5 shrink-0" />
                    <span className="truncate">
                      {type === "deposit" ? "They paid (From Liability): " : "Paying / Lending (To Liability): "}
                      <strong>{linkedLiability.attributes.name}</strong>
                    </span>
                  </div>
                  <button
                    data-compact-control="true"
                    type="button"
                    onClick={() => {
                      setLiabilityId(null);
                      setCounterparty("");
                    }}
                    className="rounded p-0.5 hover:bg-surface/40"
                    title="Unlink liability account"
                    aria-label="Unlink liability account"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              )}
              {/* Giant Amount Display + Aligned Details Pull-Tab */}
              <div className={cn("relative flex min-h-24 flex-col items-center justify-center rounded-xl px-10 py-3 transition-colors [@media(max-height:600px)]:min-h-14 [@media(max-height:600px)]:py-1.5", accentSoft)}>
                <div className="flex items-baseline gap-2">
                  <span className={cn("tabular text-4xl font-semibold tracking-tight sm:text-5xl [@media(max-height:600px)]:text-2xl", accentText)}>
                    {type === "withdrawal" ? "−" : type === "deposit" ? "+" : ""}
                    {expr || state.fromAmount || "0"}
                  </span>
                  <span className="text-base font-medium text-muted">{assetCur?.code || "BHD"}</span>
                </div>
                {/* Live Formula Preview on mobile too if typing expression */}
                {expr && /[+\-*/()]/.test(expr) && (
                  <span className="mt-1 text-xs font-semibold text-muted">
                    = {evaluateCalcExpression(expr)} {assetCur?.code}
                  </span>
                )}
                {type !== "transfer" && category && (
                  <Badge className="mt-2 [@media(max-height:600px)]:mt-1">{category.replace(/\s*:\s*/g, " › ")}</Badge>
                )}
                <button
                  data-compact-control="true"
                  type="button"
                  onClick={() => goToDetails(true)}
                  aria-label="More details"
                  title="Swipe left or tap for more details"
                  className="!min-h-0 !min-w-0 absolute top-1/2 right-0 z-10 flex h-11 w-7 -translate-y-1/2 items-center justify-center rounded-l-full border border-r-0 border-border/70 bg-surface text-muted shadow-sm hover:text-fg active:scale-95 transition"
                >
                  <ChevronLeft className="size-4" />
                </button>
              </div>

              {/* Inline From → To / Category bar */}
              <div className="grid grid-cols-[1fr_auto_1fr] items-end gap-2">
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="text-xs text-muted">{type === "deposit" ? "To account" : "From account"}</span>
                  <button
                    data-compact-control="true"
                    type="button"
                    onClick={() => setActiveSubView("source-account")}
                    aria-label="Select primary account"
                    className="flex min-h-11 w-full items-center gap-2 rounded-xl border border-border bg-surface px-2.5 py-1.5 text-left text-sm font-medium text-fg hover:bg-surface-2 active:scale-[0.98] transition [@media(max-height:600px)]:min-h-9 [@media(max-height:600px)]:py-1"
                  >
                    {asset && (
                      <ResourceIconBadge
                        entityType="account"
                        entityId={asset.id}
                        defaultIcon={inferAccountDefaultStyle(asset.attributes).icon}
                        defaultColor={inferAccountDefaultStyle(asset.attributes).color}
                        size="xs"
                        editable={false}
                      />
                    )}
                    <span className="min-w-0 flex-1 truncate">
                      {asset ? asset.attributes.name : "Choose account"}
                    </span>
                    <ChevronRight className="size-3.5 shrink-0 text-muted" aria-hidden />
                  </button>
                </div>

                {type === "transfer" ? (
                  <button
                    data-compact-control="true"
                    type="button"
                    onClick={swapTransferAccounts}
                    title="Swap source and destination accounts"
                    aria-label="Swap source and destination accounts"
                    className="mb-0.5 flex size-10 items-center justify-center rounded-xl border border-border bg-surface-2 text-muted hover:text-fg [@media(max-height:600px)]:size-9"
                  >
                    <ArrowLeftRight className="size-4" aria-hidden />
                  </button>
                ) : (
                  <span className="pb-3 text-muted" aria-hidden>→</span>
                )}

                {type === "transfer" ? (
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="text-xs text-muted">To account</span>
                    <button
                      data-compact-control="true"
                      type="button"
                      onClick={() => setActiveSubView("dest-account")}
                      aria-label="Select destination account"
                      className="flex min-h-11 w-full items-center gap-2 rounded-xl border border-border bg-surface px-2.5 py-1.5 text-left text-sm font-medium text-fg hover:bg-surface-2 active:scale-[0.98] transition [@media(max-height:600px)]:min-h-9 [@media(max-height:600px)]:py-1"
                    >
                      {dest && (
                        <ResourceIconBadge
                          entityType="account"
                          entityId={dest.id}
                          defaultIcon={inferAccountDefaultStyle(dest.attributes).icon}
                          defaultColor={inferAccountDefaultStyle(dest.attributes).color}
                          size="xs"
                          editable={false}
                        />
                      )}
                      <span className="min-w-0 flex-1 truncate">
                        {dest ? dest.attributes.name : "Choose account"}
                      </span>
                      <ChevronRight className="size-3.5 shrink-0 text-muted" aria-hidden />
                    </button>
                  </div>
                ) : (
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="text-xs text-muted">Category</span>
                    <button
                      data-compact-control="true"
                      type="button"
                      onClick={() => setActiveSubView("category")}
                      aria-label="Select category"
                      className="flex min-h-11 w-full items-center gap-2 rounded-xl border border-border bg-surface px-2.5 py-1.5 text-left text-sm font-medium text-fg hover:bg-surface-2 active:scale-[0.98] transition [@media(max-height:600px)]:min-h-9 [@media(max-height:600px)]:py-1"
                    >
                      {category && (
                        <ResourceIconBadge
                          entityType="category"
                          entityId={
                            categoriesQ.data?.find((c) => c.attributes.name.toLowerCase() === category.toLowerCase())?.id ??
                            category
                          }
                          defaultIcon={inferCategoryDefaultStyle(category).icon}
                          defaultColor={inferCategoryDefaultStyle(category).color}
                          size="xs"
                          editable={false}
                        />
                      )}
                      <span className={cn("min-w-0 flex-1 truncate", !category && "text-muted")}>
                        {category ? category.replace(/\s*:\s*/g, " › ") : "Choose…"}
                      </span>
                      <ChevronRight className="size-3.5 shrink-0 text-muted" aria-hidden />
                    </button>
                  </div>
                )}
              </div>

              {/* Fast-access Payee / Merchant (or Payer) row directly beneath Account → Category */}
              {type !== "transfer" && (
                <button
                  data-compact-control="true"
                  type="button"
                  onClick={() => setActiveSubView("counterparty")}
                  aria-label={type === "withdrawal" ? "Select payee or merchant" : "Select payer"}
                  className="flex min-h-11 w-full items-center gap-2 rounded-xl border border-border bg-surface px-2.5 py-1.5 text-left text-sm font-medium text-fg hover:bg-surface-2 active:scale-[0.98] transition [@media(max-height:600px)]:min-h-9 [@media(max-height:600px)]:py-1"
                >
                  {linkedLiability ? (
                    <ResourceIconBadge
                      entityType="account"
                      entityId={linkedLiability.id}
                      defaultIcon={inferAccountDefaultStyle(linkedLiability.attributes).icon}
                      defaultColor={inferAccountDefaultStyle(linkedLiability.attributes).color}
                      size="xs"
                      editable={false}
                    />
                  ) : counterparty.trim() ? (
                    (() => {
                      const matchedAcc = (type === "withdrawal" ? expenseAccounts : revenueAccounts).find(
                        (a) => a.attributes.name.toLowerCase() === counterparty.trim().toLowerCase(),
                      );
                      return (
                        <ResourceIconBadge
                          entityType="account"
                          entityId={matchedAcc?.id ?? counterparty.trim()}
                          defaultIcon={
                            matchedAcc
                              ? inferAccountDefaultStyle(matchedAcc.attributes).icon
                              : type === "withdrawal"
                                ? "Store"
                                : "Building2"
                          }
                          defaultColor={
                            matchedAcc ? inferAccountDefaultStyle(matchedAcc.attributes).color : "#6366f1"
                          }
                          size="xs"
                          editable={false}
                        />
                      );
                    })()
                  ) : type === "withdrawal" ? (
                    <Store className="size-4 shrink-0 text-muted" aria-hidden />
                  ) : (
                    <Building2 className="size-4 shrink-0 text-muted" aria-hidden />
                  )}
                  <span className="shrink-0 text-xs font-normal text-muted">
                    {type === "withdrawal" ? "Payee / Merchant" : "Payer"}
                  </span>
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate text-right",
                      !linkedLiability && !counterparty.trim() && "text-muted",
                    )}
                  >
                    {linkedLiability
                      ? linkedLiability.attributes.name
                      : counterparty.trim() || "Choose…"}
                  </span>
                  <ChevronRight className="size-3.5 shrink-0 text-muted" aria-hidden />
                </button>
              )}
            </div>

            {/* Target Amount Bar for Cross-Currency Transfers / Foreign Expenses (Mobile) */}
            {state.isCross && otherCur && (
              <div className="flex flex-wrap items-center justify-center gap-2 border-b border-border bg-surface-2 px-4 py-2.5 text-xs">
                <span className="text-muted">Target amount ~</span>
                <button
                  type="button"
                  onClick={openSetupCurrencyModal}
                  className="font-semibold text-primary underline decoration-primary/50 underline-offset-2 hover:opacity-80"
                >
                  {otherCur.symbol || otherCur.code}
                  {state.toAmount || "0.00"} ({otherCur.code})
                </button>
                {state.rate && (
                  <span className="text-[11px] text-muted">
                    · 1 {assetCur?.code} = {formatRate(state.rate)} {otherCur.code}
                  </span>
                )}
                <Badge tone={rateMode === "save" && state.isManualRate ? "primary" : "neutral"}>
                  {state.isManualRate ? (rateMode === "save" ? "Saves new rate" : "One-time rate") : "Stored rate"}
                </Badge>
              </div>
            )}

            {/* 1-Tap Recent Merchant / Payee Chips (Mobile) */}
            {/* Quick Date, Time & Budget Strip above keypad (Mobile) */}
            <div className="flex items-center justify-between gap-1 border-b border-border bg-surface-2/40 px-2.5 py-1.5 [@media(max-height:600px)]:py-1">
              <div className="flex shrink-0 items-center gap-1">
                <input
                  type="date"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  aria-label="Transaction date"
                  className="h-9 rounded-lg border border-border bg-surface px-1.5 py-0 text-base md:text-xs font-medium text-fg outline-none focus:border-primary [@media(max-height:600px)]:h-8"
                />
                <TimeInput24h
                  compact
                  value={time}
                  onChange={setTime}
                  aria-label="Transaction time"
                  className="h-9 px-1.5 py-0 text-base md:text-xs [@media(max-height:600px)]:h-8"
                />
              </div>
              {type === "withdrawal" && activeBudgets.length > 0 && (
                <button
                  data-compact-control="true"
                  type="button"
                  onClick={() => setActiveSubView("budget")}
                  aria-label="Select budget"
                  className="ml-auto inline-flex h-9 min-w-0 max-w-[148px] items-center gap-0.5 rounded-lg border border-border bg-surface px-2 text-sm md:text-xs font-medium text-fg outline-none transition hover:bg-surface-2 active:scale-95 [@media(max-height:600px)]:h-8"
                >
                  <span className={cn("truncate", !selectedBudget && "text-muted")}>
                    {selectedBudget ? selectedBudget.attributes.name : "No budget"}
                  </span>
                  <ChevronRight className="size-3.5 shrink-0 text-muted" aria-hidden />
                </button>
              )}
            </div>

            {/* Duplicate Transaction Warning (Mobile) */}
            {duplicateMatch && dupKey !== dismissedDupKey && (
              <div
                role="status"
                className="flex items-center justify-between gap-2 border-b border-warning/40 bg-warning-soft/60 px-3 py-1.5 text-xs"
              >
                <div className="flex min-w-0 items-center gap-1.5 text-fg">
                  <AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden />
                  <span className="truncate">
                    Possible duplicate: <strong>{duplicateMatch.description}</strong> ({duplicateMatch.amount}{" "}
                    {duplicateMatch.currencyCode}) on {duplicateMatch.date}
                  </span>
                </div>
                <button
                  type="button"
                  data-compact-control="true"
                  onClick={() => setDismissedDupKey(dupKey)}
                  className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-semibold text-muted hover:bg-surface hover:text-fg"
                >
                  Dismiss
                </button>
              </div>
            )}

            {/* 4x4 Calculator Keypad (Mobile only) */}
            <div className="grid flex-1 grid-cols-4 select-none bg-surface pb-[env(safe-area-inset-bottom)]">
              <div className="col-span-3 grid grid-cols-3 grid-rows-4 divide-x divide-y divide-border">
                {["7", "8", "9", "4", "5", "6", "1", "2", "3"].map((digit) => (
                  <button
                    key={digit}
                    type="button"
                    onClick={() => onCalcPress(digit)}
                    className="flex min-h-16 items-center justify-center text-2xl font-normal text-fg hover:bg-surface-2/60 active:bg-surface-2 [@media(max-height:600px)]:min-h-10 [@media(max-height:600px)]:text-lg"
                  >
                    {digit}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => onCalcPress(".")}
                  className="flex min-h-16 items-center justify-center text-2xl font-normal text-fg hover:bg-surface-2/60 active:bg-surface-2 [@media(max-height:600px)]:min-h-10 [@media(max-height:600px)]:text-lg"
                >
                  .
                </button>
                <button
                  type="button"
                  onClick={() => onCalcPress("0")}
                  className="flex min-h-16 items-center justify-center text-2xl font-normal text-fg hover:bg-surface-2/60 active:bg-surface-2 [@media(max-height:600px)]:min-h-10 [@media(max-height:600px)]:text-lg"
                >
                  0
                </button>
                <button
                  type="button"
                  onClick={() => onCalcPress("BACK")}
                  aria-label="Backspace"
                  className="flex min-h-16 items-center justify-center text-muted hover:bg-surface-2/60 active:bg-surface-2 [@media(max-height:600px)]:min-h-10 [@media(max-height:600px)]:text-lg"
                >
                  <Delete className="size-5" />
                </button>
              </div>

              {/* Right column operators */}
              <div className="grid grid-rows-5 divide-y divide-border border-l border-border bg-surface-2">
                {[
                  { key: "/", label: "÷" },
                  { key: "*", label: "×" },
                  { key: "-", label: "−" },
                  { key: "+", label: "+" },
                  { key: "=", label: "=" },
                ].map((op) => (
                  <button
                    key={op.key}
                    data-compact-control="true"
                    type="button"
                    onClick={() => onCalcPress(op.key)}
                    className="flex items-center justify-center text-xl font-medium text-muted hover:text-fg active:bg-border [@media(max-height:600px)]:min-h-8 [@media(max-height:600px)]:text-base"
                  >
                    {op.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* DESKTOP KEYBOARD-FIRST FINANCIAL COLUMN (>= lg) */}
          <div className="hidden lg:flex flex-col gap-5 p-5">
            {(billName || billId) && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-primary/25 bg-primary/10 px-3 py-2 text-xs font-semibold text-primary">
                <div className="flex items-center gap-1.5 truncate">
                  <Sparkles className="size-3.5 shrink-0 text-primary" />
                  <span className="truncate">Paying Bill / Subscription: <strong>{billName || "Linked Bill"}</strong></span>
                </div>
                <button
                  data-compact-control="true"
                  type="button"
                  onClick={() => { setBillId(null); setBillName(null); }}
                  className="rounded p-0.5 hover:bg-primary/20"
                  title="Remove bill link"
                  aria-label="Remove bill link"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            )}
            {linkedLiability && (
              <div
                className={cn(
                  "flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs font-semibold",
                  type === "deposit"
                    ? "border-success/35 bg-success-soft/50 text-success"
                    : "border-primary/35 bg-primary-soft/50 text-primary",
                )}
              >
                <div className="flex items-center gap-1.5 truncate">
                  <Sparkles className="size-3.5 shrink-0" />
                  <span className="truncate">
                    {type === "deposit" ? "They paid (From Liability): " : "Paying / Lending (To Liability): "}
                    <strong>{linkedLiability.attributes.name}</strong>
                  </span>
                </div>
                <button
                  data-compact-control="true"
                  type="button"
                  onClick={() => {
                    setLiabilityId(null);
                    setCounterparty("");
                  }}
                  className="rounded p-0.5 hover:bg-surface/40"
                  title="Unlink liability account"
                  aria-label="Unlink liability account"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            )}
            {/* Amount Input with Live Math Evaluator */}
            <div className="flex flex-col gap-2">
              <label htmlFor="desktop-amount" className="flex items-center justify-between text-sm font-semibold">
                <span>Amount</span>
                <span className="text-xs font-normal text-muted">Keyboard math (e.g. 150 + 25 * 3)</span>
              </label>

              <div className="relative">
                <Input
                  id="desktop-amount"
                  name="amount"
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="done"
                  value={displayedExpr}
                  onChange={(e) => {
                    const val = e.target.value;
                    setExpr(val);
                    const evaluated = evaluateCalcExpression(val);
                    linked.controls.setFrom(evaluated === "0" && !val ? "" : evaluated);
                  }}
                  onBlur={() => {
                    if (expr && /[+\-*/()]/.test(expr)) {
                      const evaluated = evaluateCalcExpression(expr);
                      setExpr(evaluated);
                      linked.controls.setFrom(evaluated);
                    }
                  }}
                  onKeyDown={(e) => {
                    const action = resolveAmountKeyAction({
                      key: e.key,
                      expr,
                      ctrlOrMeta: e.ctrlKey || e.metaKey,
                      shiftKey: e.shiftKey,
                      isComposing: e.nativeEvent.isComposing,
                    });
                    if (action === "evaluate") {
                      e.preventDefault();
                      const evaluated = evaluateCalcExpression(expr);
                      setExpr(evaluated);
                      linked.controls.setFrom(evaluated);
                    } else if (action === "submit" || action === "submit-another") {
                      e.preventDefault();
                      e.stopPropagation();
                      triggerSave(action === "submit-another");
                    }
                  }}
                  placeholder="0.00"
                  className={cn(
                    "tabular h-14 pr-20 text-3xl font-semibold tracking-tight transition",
                    accentText,
                  )}
                  autoFocus
                />
                <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 rounded-lg bg-surface-2 px-2.5 py-1 text-xs font-bold text-muted">
                  {assetCur?.code || "—"}
                </span>
              </div>

              {/* Live Math Expression Evaluation Preview */}
              {expr && /[+\-*/()]/.test(expr) && (
                <div className="flex items-center justify-between rounded-xl border border-primary/20 bg-primary-soft/60 px-3.5 py-2 text-xs font-medium text-primary">
                  <div className="flex items-center gap-1.5">
                    <Calculator className="size-3.5" aria-hidden />
                    <span>Formula Preview (PEMDAS):</span>
                  </div>
                  <span className="tabular text-sm font-bold">
                    = {evaluateCalcExpression(expr)} {assetCur?.code}
                  </span>
                </div>
              )}

              {/* Quick Denomination Chips */}
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <span className="text-xs font-medium text-muted">Quick add:</span>
                {[10, 25, 50, 100, 500].map((delta) => (
                  <button
                    data-compact-control="true"
                    key={delta}
                    type="button"
                    onClick={() => {
                      const next = applyDenominationChip(expr || state.fromAmount || "0", delta);
                      setExpr(next);
                      linked.controls.setFrom(next);
                    }}
                    className="rounded-lg border border-border bg-surface px-2.5 py-1 text-xs font-semibold text-fg hover:border-primary hover:bg-primary-soft transition active:scale-95"
                  >
                    +{delta}
                  </button>
                ))}
                {expr && (
                  <button
                    data-compact-control="true"
                    type="button"
                    onClick={() => {
                      setExpr("");
                      linked.controls.setFrom("");
                    }}
                    className="ml-auto rounded-lg border border-border px-2 py-1 text-xs text-muted hover:border-danger hover:text-danger transition"
                    title="Clear amount"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            {/* Duplicate Transaction Warning (Desktop) */}
            {duplicateMatch && dupKey !== dismissedDupKey && (
              <div
                role="status"
                className="flex items-start justify-between gap-2 rounded-xl border border-warning/40 bg-warning-soft/60 px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 items-start gap-2 text-fg">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
                  <span className="leading-relaxed">
                    Possible duplicate: <strong>{duplicateMatch.description}</strong> ({duplicateMatch.amount}{" "}
                    {duplicateMatch.currencyCode}) on {duplicateMatch.date}
                  </span>
                </div>
                <button
                  type="button"
                  data-compact-control="true"
                  onClick={() => setDismissedDupKey(dupKey)}
                  className="shrink-0 rounded-md px-2 py-0.5 text-[11px] font-semibold text-muted hover:bg-surface hover:text-fg"
                >
                  Dismiss
                </button>
              </div>
            )}

            {/* Payment Currency Selector (when not transfer) */}
            {type !== "transfer" && (
              <Field label="Payment currency (optional foreign currency)">
                {(id) => (
                  <Select
                    id={id}
                    value={foreignCode}
                    onChange={(e) => {
                      setForeignCode(e.target.value === assetCur?.code ? "" : e.target.value);
                      resetFxKeepAmount();
                    }}
                  >
                    <option value="">{assetCur ? `${assetCur.code} (Account currency)` : "Account currency"}</option>
                    {getEnabledCurrencies(currenciesQ.data, assetCur?.code)
                      .filter((c) => c.attributes.code !== assetCur?.code)
                      .map((c) => (
                        <option key={c.id} value={c.attributes.code}>
                          {c.attributes.code} · {c.attributes.name}
                        </option>
                      ))}
                  </Select>
                )}
              </Field>
            )}

            {/* Live Dual-Currency Preview with In-Place Exchange Rate Editing */}
            {state.isCross && otherCur && (
              <div className="flex flex-col gap-3 rounded-2xl border border-border bg-surface-2/40 p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-muted">
                    Target amount ({otherCur.code})
                  </span>
                  <Badge tone={rateMode === "save" && state.isManualRate ? "primary" : "neutral"}>
                    {state.isManualRate ? (rateMode === "save" ? "Saves new rate" : "One-time rate") : "Stored rate"}
                  </Badge>
                </div>

                <div className="relative">
                  <Input
                    id="desktop-target-amount"
                    name="targetAmount"
                    inputMode="decimal"
                    value={linked.controls.toValue}
                    onChange={(e) => linked.controls.setTo(e.target.value)}
                    placeholder={zeroPlaceholder(otherCur.decimals)}
                    className="tabular h-12 pr-16 text-lg font-semibold"
                  />
                  <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 rounded-md bg-surface px-2 py-0.5 text-xs font-bold text-muted">
                    {otherCur.code}
                  </span>
                </div>

                {/* Inline Exchange Rate Editor */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface p-2.5 text-xs">
                  <div className="flex items-center gap-1.5">
                    <span className="text-muted">1 {assetCur?.code} =</span>
                    <Input
                      aria-label={`Exchange rate ${assetCur?.code} to ${otherCur.code}`}
                      inputMode="decimal"
                      value={linked.controls.rateOverride ?? (state.rate ? formatRate(state.rate) : "")}
                      onChange={(e) => linked.controls.setRateOverride(e.target.value || null)}
                      className="h-7 w-24 text-center font-bold text-base md:text-xs"
                    />
                    <span className="font-semibold">{otherCur.code}</span>
                  </div>

                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        if (state.rate && state.rate.gt(0)) {
                          const inv = new Decimal(1).div(state.rate).toSignificantDigits(8).toString();
                          linked.controls.setRateOverride(inv);
                        }
                      }}
                      className="h-7 px-2 text-xs"
                      title="Invert rate (1 ÷ r)"
                    >
                      <ArrowLeftRight className="size-3" /> Invert (1÷r)
                    </Button>
                    {linked.controls.rateOverride && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => linked.controls.setRateOverride(null)}
                        className="h-7 px-2 text-xs text-muted"
                        title="Use stored rate"
                      >
                        <RotateCcw className="size-3" />
                      </Button>
                    )}
                  </div>
                </div>

                {/* Inline Rate Mode Selector */}
                <div className="flex flex-col gap-1.5 pt-1">
                  <span className="text-[11px] font-semibold text-muted">How should this exchange rate apply?</span>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      data-compact-control="true"
                      type="button"
                      onClick={() => setRateMode("save")}
                      className={cn(
                        "rounded-lg border px-2.5 py-1.5 text-xs font-medium transition",
                        rateMode === "save"
                          ? "border-primary bg-primary-soft text-primary font-semibold"
                          : "border-border text-muted hover:bg-surface",
                      )}
                    >
                      Save new rate
                    </button>
                    <button
                      data-compact-control="true"
                      type="button"
                      onClick={() => setRateMode("once")}
                      className={cn(
                        "rounded-lg border px-2.5 py-1.5 text-xs font-medium transition",
                        rateMode === "once"
                          ? "border-primary bg-primary-soft text-primary font-semibold"
                          : "border-border text-muted hover:bg-surface",
                      )}
                    >
                      One-time change
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Transfer Pairs Quick Selector (when transfer) */}
            {type === "transfer" && pairs.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-2">
                <span className="text-xs text-muted">Recent pairs:</span>
                {pairs
                  .map((p) => ({ p, s: assetLike.find((a) => a.id === p.s), d: assetLike.find((a) => a.id === p.d) }))
                  .filter((x) => x.s && x.d)
                  .map(({ p, s, d }) => (
                    <button
                      data-compact-control="true"
                      key={`${p.s}-${p.d}`}
                      type="button"
                      onClick={() => {
                        setAssetId(p.s);
                        setDestId(p.d);
                        resetFxKeepAmount();
                      }}
                      className="rounded-full border border-border px-2.5 py-0.5 text-xs font-medium hover:border-primary hover:bg-surface-2 transition"
                    >
                      {s!.attributes.name} → {d!.attributes.name}
                    </button>
                  ))}
              </div>
            )}
          </div>
        </div>

        {/* RIGHT PANE: IN-DEPTH DETAILS VIEW
            - On Desktop (>= lg): Always visible, keyboard-first fields (Description, Source/Dest Account, Category, Budget, Tags, Date, Notes, Submission buttons)
            - On Mobile (< lg): Shown when detailsOpen is true */}
        <div
          className={cn(
            "relative flex-col gap-4 p-4 sm:p-5 lg:col-span-7 lg:flex",
            detailsOpen
              ? cn("flex", paneTransition === "to-details" && "animate-swipe-next lg:animate-none")
              : "hidden",
          )}
        >
          {state.isCross && (
            <div className="flex justify-end lg:hidden">
              <Button type="button" variant="secondary" size="sm" onClick={openSetupCurrencyModal}>
                Setup Currency & Rate
              </Button>
            </div>
          )}

          {/* Description field at top of right pane for clean keyboard tab navigation from Amount */}
          <Field label="Description">
            {(id) => (
              <Input
                id={id}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={defaultDescription()}
                autoCorrect="on"
                autoCapitalize="sentences"
                spellCheck={true}
                enterKeyHint="next"
              />
            )}
          </Field>

          {/* Account Pickers */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium">{type === "deposit" ? "Received into" : "From account"}</span>
              <button
                type="button"
                onClick={() => setActiveSubView("source-account")}
                className="flex min-h-14 w-full items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2 text-left transition hover:bg-surface-2 active:scale-[0.98]"
              >
                {asset ? (
                  <>
                    <ResourceIconBadge
                      entityType="account"
                      entityId={asset.id}
                      defaultIcon={inferAccountDefaultStyle(asset.attributes).icon}
                      defaultColor={inferAccountDefaultStyle(asset.attributes).color}
                      size="sm"
                      editable={false}
                    />
                    <div className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-fg">{asset.attributes.name}</span>
                      <span className="block text-xs text-muted">
                        {asset.attributes.currency_code} · {asset.attributes.current_balance}
                      </span>
                    </div>
                  </>
                ) : (
                  <span className="flex-1 text-muted">Choose account</span>
                )}
                <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden />
              </button>
            </div>
            {type === "transfer" ? (
              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium">To account</span>
                <button
                  type="button"
                  onClick={() => setActiveSubView("dest-account")}
                  className="flex min-h-14 w-full items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2 text-left transition hover:bg-surface-2 active:scale-[0.98]"
                >
                  {dest ? (
                    <>
                      <ResourceIconBadge
                        entityType="account"
                        entityId={dest.id}
                        defaultIcon={inferAccountDefaultStyle(dest.attributes).icon}
                        defaultColor={inferAccountDefaultStyle(dest.attributes).color}
                        size="sm"
                        editable={false}
                      />
                      <div className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-fg">{dest.attributes.name}</span>
                        <span className="block text-xs text-muted">
                          {dest.attributes.currency_code} · {dest.attributes.current_balance}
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
              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium">
                  {type === "withdrawal" ? "Payee / Merchant (or Liability)" : "Payer (or Liability)"}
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
                        defaultIcon={inferAccountDefaultStyle(linkedLiability.attributes).icon}
                        defaultColor={inferAccountDefaultStyle(linkedLiability.attributes).color}
                        size="sm"
                        editable={false}
                      />
                      <div className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-fg">
                          {linkedLiability.attributes.name}
                        </span>
                        <span className="block text-xs text-muted">
                          {linkedLiability.attributes.liability_direction === "credit" ? "Owed to me" : "I owe"} ·{" "}
                          {linkedLiability.attributes.currency_code} · {linkedLiability.attributes.current_balance}
                        </span>
                      </div>
                    </>
                  ) : counterparty.trim() ? (
                    <>
                      {(() => {
                        const matchedAcc = (type === "withdrawal" ? expenseAccounts : revenueAccounts).find(
                          (a) => a.attributes.name.toLowerCase() === counterparty.trim().toLowerCase(),
                        );
                        return (
                          <ResourceIconBadge
                            entityType="account"
                            entityId={matchedAcc?.id ?? counterparty.trim()}
                            defaultIcon={
                              matchedAcc
                                ? inferAccountDefaultStyle(matchedAcc.attributes).icon
                                : type === "withdrawal"
                                  ? "Store"
                                  : "Building2"
                            }
                            defaultColor={
                              matchedAcc ? inferAccountDefaultStyle(matchedAcc.attributes).color : "#6366f1"
                            }
                            size="sm"
                            editable={false}
                          />
                        );
                      })()}
                      <div className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-fg">{counterparty}</span>
                        <span className="block text-xs text-muted">
                          {type === "withdrawal" ? "Payee / Merchant" : "Payer"}
                        </span>
                      </div>
                    </>
                  ) : (
                    <span className="flex-1 text-muted">
                      {type === "withdrawal" ? "Choose payee or liability…" : "Choose payer or liability…"}
                    </span>
                  )}
                  <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden />
                </button>
              </div>
            )}
          </div>

          {/* Mobile-only LinkedAmountFields (Desktop uses Left Column financial core) */}
          <div className="flex flex-col gap-4 lg:hidden">
            {type !== "transfer" && (
              <Field label="Payment currency (optional foreign currency)">
                {(id) => (
                  <Select
                    id={id}
                    value={foreignCode}
                    onChange={(e) => {
                      setForeignCode(e.target.value === assetCur?.code ? "" : e.target.value);
                      resetFxKeepAmount();
                    }}
                  >
                    <option value="">{assetCur ? `${assetCur.code} (account currency)` : "Account currency"}</option>
                    {getEnabledCurrencies(currenciesQ.data, assetCur?.code)
                      .filter((c) => c.attributes.code !== assetCur?.code)
                      .map((c) => (
                        <option key={c.id} value={c.attributes.code}>
                          {c.attributes.code} · {c.attributes.name}
                        </option>
                      ))}
                  </Select>
                )}
              </Field>
            )}

            {state.isCross && (
              <LinkedAmountFields
                from={assetCur}
                to={otherCur}
                fromLabel={`Amount (${assetCur?.code || ""})`}
                toLabel={`Target amount (${otherCur?.code || ""})`}
                linked={{
                  ...linked,
                  controls: {
                    ...linked.controls,
                    setFrom: (v: string) => {
                      setExpr(v);
                      linked.controls.setFrom(v);
                    },
                  },
                }}
              />
            )}
          </div>

          {type !== "transfer" && (
            <div className="sm:col-span-2 flex flex-col gap-1.5">
              <span className="text-sm font-medium">Category</span>
              <button
                type="button"
                onClick={() => setActiveSubView("category")}
                className="flex min-h-12 w-full items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2 text-left transition hover:bg-surface-2 active:scale-[0.98]"
              >
                {category ? (
                  <>
                    <ResourceIconBadge
                      entityType="category"
                      entityId={
                        categoriesQ.data?.find((c) => c.attributes.name.toLowerCase() === category.toLowerCase())?.id ??
                        category
                      }
                      defaultIcon={inferCategoryDefaultStyle(category).icon}
                      defaultColor={inferCategoryDefaultStyle(category).color}
                      size="sm"
                      editable={false}
                    />
                    <span className="min-w-0 flex-1 truncate font-medium text-fg">
                      {category.replace(/\s*:\s*/g, " › ")}
                    </span>
                  </>
                ) : (
                  <span className="flex-1 text-muted">Choose category…</span>
                )}
                <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden />
              </button>
            </div>
          )}

          {recentPayeeChips.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" aria-label="Recent payees">
              <span className="text-xs font-medium text-muted">Recent:</span>
              {recentPayeeChips.map((chip) => (
                <button
                  key={chip.label}
                  type="button"
                  data-compact-control="true"
                  onClick={() => applyRecentPayeeChip(chip)}
                  className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2 px-2.5 py-1 text-xs font-medium text-fg transition hover:border-primary/40 hover:bg-primary-soft/20 active:scale-95"
                >
                  <span className="max-w-36 truncate">{chip.label}</span>
                </button>
              ))}
            </div>
          )}

          <div className={cn("grid gap-3", type === "withdrawal" ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="desktop-tx-date" className="text-sm font-medium">
                  Date
                </label>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    data-compact-control="true"
                    onClick={() => setDate(todayIso)}
                    className={cn(
                      "rounded-md border px-2 py-0.5 text-[11px] font-medium transition",
                      date === todayIso
                        ? "border-primary bg-primary-soft text-primary"
                        : "border-border bg-surface-2 text-muted hover:text-fg",
                    )}
                  >
                    Today
                  </button>
                  <button
                    type="button"
                    data-compact-control="true"
                    onClick={() => setDate(yesterdayIso)}
                    className={cn(
                      "rounded-md border px-2 py-0.5 text-[11px] font-medium transition",
                      date === yesterdayIso
                        ? "border-primary bg-primary-soft text-primary"
                        : "border-border bg-surface-2 text-muted hover:text-fg",
                    )}
                  >
                    Yesterday
                  </button>
                </div>
              </div>
              <Input
                id="desktop-tx-date"
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                required
              />
            </div>
            <Field label="Time">
              {(id) => <TimeInput24h id={id} value={time} onChange={setTime} required />}
            </Field>

            {type === "withdrawal" && (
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
                value={tags}
                onChange={setTags}
                availableTags={tagsQ.data}
              />
            )}
          </Field>

          {type !== "transfer" && (
            <div className="flex flex-col gap-2 rounded-xl border border-border bg-surface-2/40 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="text-xs font-semibold text-fg">Split transaction</span>
                  <p className="text-[11px] text-muted">
                    {extraSplits.length > 0
                      ? `${extraSplits.length + 1} splits · combined total ${(
                          Number(parseAmount(state.fromAmount || evaluateCalcExpression(expr) || "0") || 0) +
                          extraSplits.reduce((acc, s) => acc + Number(parseAmount(s.amount) || 0), 0)
                        ).toFixed(assetCur?.decimals ?? 2)} ${assetCur?.code ?? ""}`
                      : "Split one receipt across multiple categories or budgets"}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {extraSplits.length > 0 && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setSavePresetPromptOpen(true)}
                    >
                      <Bookmark className="size-3.5" aria-hidden /> Save split preset
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      setExtraSplits((prev) => [
                        ...prev,
                        {
                          id: `${Date.now()}-${prev.length}`,
                          description: "",
                          amount: "",
                          category: "",
                          budgetId: "",
                        },
                      ])
                    }
                  >
                    <Plus className="size-3.5" aria-hidden /> Add split
                  </Button>
                </div>
              </div>

              {matchingSplitPresets.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5" aria-label="Saved split presets">
                  <span className="text-[11px] font-medium text-muted">Presets:</span>
                  {matchingSplitPresets.map((p) => (
                    <div
                      key={p.id}
                      className="inline-flex items-center gap-1 rounded-full border border-border bg-surface pl-2.5 pr-1 py-0.5 text-xs"
                    >
                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() => applySplitPreset(p)}
                        className="font-medium text-fg hover:text-primary transition"
                      >
                        {p.name}
                      </button>
                      <button
                        type="button"
                        data-compact-control="true"
                        aria-label={`Delete preset ${p.name}`}
                        onClick={() => {
                          const next = removeSplitPreset(splitPresets, p.id);
                          setSplitPresets(next);
                          saveSavedSplitPresets(next);
                        }}
                        className="rounded-full p-0.5 text-muted hover:bg-danger-soft hover:text-danger transition"
                      >
                        <X className="size-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {extraSplits.length > 0 && (
                <div className="flex flex-col gap-2">
                  {extraSplits.map((sp, idx) => (
                    <div
                      key={sp.id}
                      className="grid gap-2 rounded-xl border border-border bg-surface p-2.5 sm:grid-cols-12"
                    >
                      <div className="flex items-center justify-between sm:col-span-12">
                        <span className="text-[11px] font-semibold uppercase tracking-wide text-muted">
                          Split #{idx + 2}
                        </span>
                        <button
                          type="button"
                          data-compact-control="true"
                          aria-label={`Remove split ${idx + 2}`}
                          onClick={() =>
                            setExtraSplits((prev) => prev.filter((item) => item.id !== sp.id))
                          }
                          className="rounded-lg p-1 text-muted hover:bg-danger-soft hover:text-danger"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>
                      <Input
                        inputMode="decimal"
                        value={sp.amount}
                        onChange={(e) =>
                          setExtraSplits((prev) =>
                            prev.map((item) =>
                              item.id === sp.id ? { ...item, amount: e.target.value } : item,
                            ),
                          )
                        }
                        placeholder={`Amount (${assetCur?.code || ""})`}
                        aria-label={`Split ${idx + 2} amount`}
                        className="text-base md:text-sm sm:col-span-3"
                      />
                      <Input
                        value={sp.description}
                        onChange={(e) =>
                          setExtraSplits((prev) =>
                            prev.map((item) =>
                              item.id === sp.id ? { ...item, description: e.target.value } : item,
                            ),
                          )
                        }
                        placeholder="Line description"
                        aria-label={`Split ${idx + 2} description`}
                        className="text-base md:text-sm sm:col-span-4"
                      />
                      <Select
                        value={sp.category}
                        onChange={(e) =>
                          setExtraSplits((prev) =>
                            prev.map((item) =>
                              item.id === sp.id ? { ...item, category: e.target.value } : item,
                            ),
                          )
                        }
                        aria-label={`Split ${idx + 2} category`}
                        className="sm:col-span-3"
                      >
                        <option value="">Same category</option>
                        {(categoriesQ.data ?? []).map((c) => (
                          <option key={c.id} value={c.attributes.name}>
                            {c.attributes.name}
                          </option>
                        ))}
                      </Select>
                      {type === "withdrawal" && (
                        <Select
                          value={sp.budgetId}
                          onChange={(e) =>
                            setExtraSplits((prev) =>
                              prev.map((item) =>
                                item.id === sp.id ? { ...item, budgetId: e.target.value } : item,
                              ),
                            )
                          }
                          aria-label={`Split ${idx + 2} budget`}
                          className="sm:col-span-2"
                        >
                          <option value="">Same budget</option>
                          {activeBudgets.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.attributes.name}
                            </option>
                          ))}
                        </Select>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <Field label="Notes">
            {(id) => (
              <textarea
                id={id}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={2}
                placeholder="Optional notes or memos…"
                autoCorrect="on"
                autoCapitalize="sentences"
                spellCheck={true}
                className="w-full rounded-xl border border-border bg-surface px-3 py-2 text-base md:text-sm outline-none focus:border-primary"
              />
            )}
          </Field>

          <Field label="Attachments (Receipt Image or PDF)">
            {(id) => (
              <div className="flex flex-col gap-2">
                <label
                  htmlFor={id}
                  onClick={() => void suppressNativeAutoLock()}
                  className="inline-flex cursor-pointer items-center gap-2 self-start rounded-xl border border-dashed border-border bg-surface-2/60 px-3.5 py-2 text-xs font-medium text-fg transition hover:border-primary hover:bg-primary-soft/30"
                >
                  <Paperclip className="size-3.5 text-primary" aria-hidden />
                  <span>Add receipt or attachment…</span>
                </label>
                <input
                  id={id}
                  type="file"
                  accept="image/*,application/pdf"
                  multiple
                  className="hidden"
                  onChange={async (e) => {
                    const files = Array.from(e.target.files ?? []);
                    const next: Array<{ name: string; type: string; dataUrl: string }> = [];
                    for (const file of files) {
                      if (file.size > 8 * 1024 * 1024) {
                        toast(`File ${file.name} exceeds 8 MB limit.`, "error");
                        continue;
                      }
                      const dataUrl = await new Promise<string>((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onload = () => resolve(String(reader.result));
                        reader.onerror = () => reject(new Error("Failed to read file"));
                        reader.readAsDataURL(file);
                      });
                      next.push({ name: file.name, type: file.type || "application/octet-stream", dataUrl });
                    }
                    setAttachments((prev) => [...prev, ...next]);
                    e.target.value = "";
                  }}
                />
                {attachments.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {attachments.map((att, idx) => (
                      <div
                        key={idx}
                        className="flex items-center gap-1.5 rounded-lg border border-border bg-surface-2 px-2.5 py-1 text-xs"
                      >
                        <FileText className="size-3.5 text-primary" aria-hidden />
                        <span className="max-w-44 truncate">{att.name}</span>
                        <button
                          type="button"
                          data-compact-control="true"
                          onClick={() => setAttachments((list) => list.filter((_, i) => i !== idx))}
                          aria-label={`Remove ${att.name}`}
                          className="text-muted hover:text-danger"
                        >
                          <X className="size-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </Field>
        </div>
      </div>
    </form>

      {/* ====================================================================
          "SETUP CURRENCY" MODAL SHEET WITH TWO RATE MODE TOGGLES
         ==================================================================== */}
      {assetCur && otherCur && (
        <ModalSheet
          open={currencyModalOpen}
          onClose={() => setCurrencyModalOpen(false)}
          title="Setup Currency & Exchange Rate"
          subtitle={`Convert ${assetCur.code} (${assetCur.decimals} decimals) → ${otherCur.code} (${otherCur.decimals} decimals)`}
          maxWidth="max-w-md"
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              e.stopPropagation();
              confirmSetupCurrencyModal();
            }}
            className="flex flex-col gap-4"
          >
            <div className="grid grid-cols-2 gap-3">
              <Field label={`Source Amount (${assetCur.code})`}>
                {(id) => (
                  <Input
                    id={id}
                    inputMode="decimal"
                    value={modalSourceAmt}
                    onChange={(e) => {
                      setModalSourceAmt(e.target.value);
                      const s = parseAmount(e.target.value);
                      const r = parseAmount(modalRateStr);
                      if (s && r && new Decimal(r).gt(0)) {
                        setModalTargetAmt(new Decimal(s).mul(r).toFixed(otherCur.decimals));
                      }
                    }}
                  />
                )}
              </Field>
              <Field label="Currency">
                {(id) => <Input id={id} value={assetCur.code} disabled className="opacity-70" />}
              </Field>

              <Field label={`Target Amount (${otherCur.code})`}>
                {(id) => (
                  <Input
                    id={id}
                    inputMode="decimal"
                    value={modalTargetAmt}
                    onChange={(e) => onModalTargetChange(e.target.value)}
                  />
                )}
              </Field>
              <Field label="Currency">
                {(id) => <Input id={id} value={otherCur.code} disabled className="opacity-70" />}
              </Field>
            </div>

            {/* Editable Exchange Rate Line + 1-click Invert Helper */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-surface-2 p-3 text-xs">
              <div className="flex items-center gap-2">
                <span className="font-medium text-muted">1 {assetCur.code} =</span>
                <Input
                  inputMode="decimal"
                  value={modalRateStr}
                  onChange={(e) => onModalRateChange(e.target.value)}
                  className="h-8 w-28 text-center font-bold"
                  aria-label="Exchange rate"
                />
                <span className="font-semibold">{otherCur.code}</span>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  const r = parseAmount(modalRateStr);
                  if (r && new Decimal(r).gt(0)) {
                    const inv = new Decimal(1).div(r).toSignificantDigits(8).toString();
                    onModalRateChange(inv);
                  }
                }}
                title="Invert rate (1 ÷ rate)"
              >
                <ArrowLeftRight className="size-3.5" /> Invert (1÷r)
              </Button>
            </div>

            {/* Two Toggles requested by User:
                1. Save the new exchange rate
                2. Just one-time change */}
            <div className="flex flex-col gap-2">
              <p className="text-xs font-semibold text-muted">How should this exchange rate change apply?</p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setRateMode("save")}
                  className={cn(
                    "rounded-xl border px-3 py-2.5 text-xs font-semibold transition-colors",
                    rateMode === "save"
                      ? "border-primary bg-primary-soft text-primary"
                      : "border-border text-muted hover:bg-surface-2",
                  )}
                >
                  Save new exchange
                </button>
                <button
                  type="button"
                  onClick={() => setRateMode("once")}
                  className={cn(
                    "rounded-xl border px-3 py-2.5 text-xs font-semibold transition-colors",
                    rateMode === "once"
                      ? "border-primary bg-primary-soft text-primary"
                      : "border-border text-muted hover:bg-surface-2",
                  )}
                >
                  Just one-time change
                </button>
              </div>
            </div>

            <div className="mt-2 flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setCurrencyModalOpen(false)}>
                Cancel
              </Button>
              <Button type="submit">
                Confirm
              </Button>
            </div>
          </form>
        </ModalSheet>
      )}

      {type !== "transfer" && (
        <PromptSheet
          open={savePresetPromptOpen}
          onClose={() => setSavePresetPromptOpen(false)}
          title="Save split preset"
          description="Save the current primary line and extra split rows so you can reuse this breakdown in one tap."
          label="Preset name"
          placeholder="e.g. Monthly Costco split"
          initialValue={description.trim()}
          submitLabel="Save preset"
          onSubmit={(name) => {
            const next = upsertSplitPreset(splitPresets, {
              name,
              type,
              primaryDescription: description.trim(),
              primaryAmount: liveDraftAmount,
              primaryCategory: category.trim(),
              primaryBudgetId: type === "withdrawal" ? budgetId : "",
              extraSplits: extraSplits.map(({ description: d, amount: a, category: c, budgetId: b }) => ({
                description: d,
                amount: a,
                category: c,
                budgetId: b,
              })),
            });
            setSplitPresets(next);
            saveSavedSplitPresets(next);
            setSavePresetPromptOpen(false);
            toast(`Saved split preset “${name}”`, "success");
          }}
        />
      )}
    </>
  );
}
