"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import Decimal from "decimal.js";
import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, Copy, Pencil, Trash2 } from "lucide-react";
import type { Resource, TransactionGroup, TransactionSplit } from "@/lib/firefly/types";
import { cn, formatDateTime, formatTime } from "@/lib/utils";
import { ICON_CATALOG, inferCategoryDefaultStyle, useResourceMeta } from "@/components/resource-icon";
import { accountHref, budgetHref } from "@/lib/native-wallet";
import { computeSwipeAction, type SwipeAction } from "@/lib/swipe-row";
import { isEdgeSwipeZone } from "@/components/swipeable-widget";
import { triggerNativeHaptic } from "@/components/capacitor-bridge";
import { Badge, Money } from "@/components/ui";
import { isLiabilityTypeName } from "@/lib/liability-actions";

export function signFor(split: TransactionSplit, perspectiveAccountId?: string): 1 | -1 | 0 {
  if (split.type === "withdrawal") return -1;
  if (split.type === "deposit") return 1;
  if (split.type === "transfer" && perspectiveAccountId) {
    if (split.source_id === perspectiveAccountId) return -1;
    if (split.destination_id === perspectiveAccountId) return 1;
  }
  if (split.type === "opening balance" || split.type === "reconciliation") {
    if (perspectiveAccountId) {
      if (split.destination_id === perspectiveAccountId && split.source_id !== perspectiveAccountId) return 1;
      if (split.source_id === perspectiveAccountId && split.destination_id !== perspectiveAccountId) return -1;
    }
    return Number(split.amount) >= 0 ? 1 : -1;
  }
  return 0;
}

export function resolveSplitAmountForAccount(
  split: TransactionSplit,
  accountId: string,
  accountCurrencyCode?: string | null,
): Decimal {
  let baseAmt = new Decimal(0);
  try {
    baseAmt = new Decimal(split.amount || 0).abs();
  } catch {
    baseAmt = new Decimal(0);
  }

  const accUpper = (accountCurrencyCode || "").trim().toUpperCase();
  const splitUpper = (split.currency_code || "").trim().toUpperCase();
  const foreignUpper = (split.foreign_currency_code || "").trim().toUpperCase();

  if (split.type === "transfer" && split.destination_id === accountId && split.source_id !== accountId) {
    if (split.foreign_amount && split.foreign_amount.trim()) {
      if (!accUpper || !foreignUpper || foreignUpper === accUpper) {
        try {
          return new Decimal(split.foreign_amount.trim()).abs();
        } catch {
          return baseAmt;
        }
      }
    }
    return baseAmt;
  }

  if (
    accUpper &&
    splitUpper &&
    splitUpper !== accUpper &&
    foreignUpper === accUpper &&
    split.foreign_amount &&
    split.foreign_amount.trim()
  ) {
    try {
      return new Decimal(split.foreign_amount.trim()).abs();
    } catch {
      return baseAmt;
    }
  }

  return baseAmt;
}

export interface AccountPerspectiveSplitSummary {
  primarySplit: TransactionSplit;
  netDelta: Decimal;
  sign: 1 | -1 | 0;
  shownAmount: number;
  shownCode?: string | null;
  shownDecimals?: number | null;
  secondaryAmount?: string | null;
  secondaryCode?: string | null;
  secondaryDecimals?: number | null;
  groupTotal: number;
  hasPartialSplitShare: boolean;
}

export function resolveAccountPerspectiveSplitSummary(
  group: Resource<TransactionGroup>,
  perspectiveAccountId: string,
  accountCurrencyCode?: string | null,
  accountDecimals?: number | null,
): AccountPerspectiveSplitSummary | null {
  const splits = group.attributes.transactions;
  const fallback = splits[0];
  if (!fallback) return null;

  const targetId = String(perspectiveAccountId);
  const matching = splits.filter(
    (s) =>
      (s.source_id != null && String(s.source_id) === targetId) ||
      (s.destination_id != null && String(s.destination_id) === targetId) ||
      (s.type === "deposit" && !s.destination_id),
  );
  const primarySplit = matching[0] ?? fallback;

  let netDelta = new Decimal(0);
  for (const s of matching) {
    const amt = resolveSplitAmountForAccount(s, perspectiveAccountId, accountCurrencyCode);
    const srcId = s.source_id != null ? String(s.source_id) : "";
    const dstId = s.destination_id != null ? String(s.destination_id) : "";
    if (s.type === "deposit") {
      if (dstId === targetId || (!dstId && srcId !== targetId)) {
        netDelta = netDelta.plus(amt);
      } else if (srcId === targetId) {
        netDelta = netDelta.minus(amt);
      }
    } else if (s.type === "withdrawal") {
      if (srcId === targetId) {
        netDelta = netDelta.minus(amt);
      } else if (dstId === targetId) {
        netDelta = netDelta.plus(amt);
      }
    } else if (s.type === "transfer") {
      if (s.destination_id === perspectiveAccountId && s.source_id !== perspectiveAccountId) {
        netDelta = netDelta.plus(amt);
      } else if (s.source_id === perspectiveAccountId && s.destination_id !== perspectiveAccountId) {
        netDelta = netDelta.minus(amt);
      }
    } else if (s.type === "opening balance" || s.type === "reconciliation") {
      if (s.destination_id === perspectiveAccountId && s.source_id !== perspectiveAccountId) {
        netDelta = netDelta.plus(amt);
      } else if (s.source_id === perspectiveAccountId && s.destination_id !== perspectiveAccountId) {
        netDelta = netDelta.minus(amt);
      } else {
        let rawSigned = new Decimal(0);
        try {
          rawSigned = new Decimal(s.amount || 0);
        } catch {
          rawSigned = new Decimal(0);
        }
        netDelta = rawSigned.gte(0) ? netDelta.plus(amt) : netDelta.minus(amt);
      }
    }
  }

  let groupTotalDec = new Decimal(0);
  for (const s of splits) {
    try {
      groupTotalDec = groupTotalDec.plus(new Decimal(s.amount || 0).abs());
    } catch {
      // ignore malformed
    }
  }

  const viewFromDest =
    primarySplit.type === "transfer" && primarySplit.destination_id === perspectiveAccountId;
  const sign: 1 | -1 | 0 = netDelta.gt(0)
    ? 1
    : netDelta.lt(0)
      ? -1
      : signFor(primarySplit, perspectiveAccountId);

  const absShown = matching.length > 0 ? netDelta.abs() : groupTotalDec;
  const shownCode =
    accountCurrencyCode ||
    (viewFromDest && primarySplit.foreign_currency_code
      ? primarySplit.foreign_currency_code
      : primarySplit.currency_code);
  const shownDecimals =
    accountDecimals ??
    (viewFromDest && primarySplit.foreign_currency_code
      ? primarySplit.foreign_currency_decimal_places
      : primarySplit.currency_decimal_places);

  const secondaryAmount = viewFromDest ? primarySplit.amount : primarySplit.foreign_amount;
  const secondaryCode = viewFromDest ? primarySplit.currency_code : primarySplit.foreign_currency_code;
  const secondaryDecimals = viewFromDest
    ? primarySplit.currency_decimal_places
    : primarySplit.foreign_currency_decimal_places;

  const hasPartialSplitShare =
    splits.length > 1 && matching.length > 0 && !absShown.eq(groupTotalDec);

  return {
    primarySplit,
    netDelta,
    sign,
    shownAmount: absShown.toNumber(),
    shownCode,
    shownDecimals,
    secondaryAmount: secondaryCode && secondaryCode !== shownCode ? secondaryAmount : null,
    secondaryCode: secondaryCode && secondaryCode !== shownCode ? secondaryCode : null,
    secondaryDecimals,
    groupTotal: groupTotalDec.toNumber(),
    hasPartialSplitShare,
  };
}

export function buildDuplicateHref(split: TransactionSplit): string {
  const p = new URLSearchParams();
  const t = split.type === "deposit" || split.type === "transfer" ? split.type : "withdrawal";
  p.set("type", t);
  if (split.amount) p.set("amount", String(Math.abs(Number(split.amount))));
  if (split.description) p.set("description", split.description);
  if (split.category_name) p.set("category", split.category_name);
  if (t === "withdrawal") {
    if (split.source_id) p.set("sourceId", String(split.source_id));
    if (split.destination_name) p.set("counterparty", split.destination_name);
  } else if (t === "deposit") {
    if (split.destination_id) p.set("sourceId", String(split.destination_id));
    if (split.source_name) p.set("counterparty", split.source_name);
  } else {
    if (split.source_id) p.set("sourceId", String(split.source_id));
    if (split.destination_id) p.set("destId", String(split.destination_id));
  }
  if (split.budget_id) p.set("budgetId", String(split.budget_id));
  if (split.tags?.length) p.set("tags", split.tags.join(", "));
  return `/new?${p.toString()}`;
}

export interface RunningBalanceDisplay {
  amount: string | number;
  code?: string | null;
  decimals?: number | null;
  symbol?: string | null;
}

export function TransactionRow({
  group,
  perspectiveAccountId,
  perspectiveAccountType,
  perspectiveLiabilityDirection,
  accountCurrencyCode,
  accountDecimals,
  runningBalance,
  compactDate = false,
  onEdit,
  onDelete,
  onQuickAssign,
  selectable = false,
  selected = false,
  onToggleSelect,
}: {
  group: Resource<TransactionGroup>;
  perspectiveAccountId?: string;
  perspectiveAccountType?: string | null;
  perspectiveLiabilityDirection?: string | null;
  accountCurrencyCode?: string | null;
  accountDecimals?: number | null;
  runningBalance?: RunningBalanceDisplay | null;
  compactDate?: boolean;
  onEdit?: (group: Resource<TransactionGroup>) => void;
  onDelete?: (id: string) => void;
  onQuickAssign?: (group: Resource<TransactionGroup>) => void;
  selectable?: boolean;
  selected?: boolean;
  onToggleSelect?: (id: string) => void;
}) {
  const meta = useResourceMeta();
  const [swipeOffset, setSwipeOffset] = useState(0);
  const [armedAction, setArmedAction] = useState<SwipeAction>(null);
  const liRef = useRef<HTMLLIElement | null>(null);
  const armedRef = useRef<SwipeAction>(null);
  const swipeGestureRef = useRef<{
    active: boolean;
    x: number;
    y: number;
    lockedAxis: "x" | "y" | null;
    movedX: boolean;
  }>({ active: false, x: 0, y: 0, lockedAxis: null, movedX: false });
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const swipeCtxRef = useRef({ onEdit, onDelete, group });

  useEffect(() => {
    swipeCtxRef.current = { onEdit, onDelete, group };
  }, [onEdit, onDelete, group]);

  useEffect(() => {
    return () => {
      if (suppressClickTimerRef.current) clearTimeout(suppressClickTimerRef.current);
    };
  }, []);

  const splits = group.attributes.transactions;
  const rawFirst = splits[0];
  const canEdit = Boolean(onEdit);
  const canDelete = Boolean(onDelete);
  const isSplit = splits.length > 1;
  const isOfflinePending = Boolean((group as { __offlinePending?: boolean }).__offlinePending);
  const isOptimisticSaving =
    Boolean((group as { __optimistic?: boolean }).__optimistic) ||
    String(group.id).startsWith("opt-tx-");
  const swipeEnabled = Boolean(rawFirst) && !selectable && !isOptimisticSaving && (canEdit || canDelete);

  useEffect(() => {
    const el = liRef.current;
    if (!el || !swipeEnabled) return;

    const resetSwipe = () => {
      swipeGestureRef.current.active = false;
      swipeGestureRef.current.lockedAxis = null;
      swipeGestureRef.current.movedX = false;
      armedRef.current = null;
      setSwipeOffset(0);
      setArmedAction(null);
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        resetSwipe();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      const t = e.touches[0];
      if (!t || (typeof window !== "undefined" && isEdgeSwipeZone(t.clientX, window.innerWidth))) {
        return;
      }
      swipeGestureRef.current = {
        active: true,
        x: t.clientX,
        y: t.clientY,
        lockedAxis: null,
        movedX: false,
      };
      armedRef.current = null;
    };

    const onTouchMove = (e: TouchEvent) => {
      const g = swipeGestureRef.current;
      if (!g.active || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dx = t.clientX - g.x;
      const dy = t.clientY - g.y;

      if (!g.lockedAxis) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (Math.abs(dy) > Math.abs(dx)) {
          g.lockedAxis = "y";
          g.active = false;
          return;
        }
        g.lockedAxis = "x";
      }

      if (g.lockedAxis !== "x") return;

      const res = computeSwipeAction(dx, dy, { canEdit, canDelete });
      if (res.offsetX !== 0) {
        g.movedX = true;
        if (e.cancelable) e.preventDefault();
      }
      if (res.armedAction && res.armedAction !== armedRef.current) {
        void triggerNativeHaptic();
      }
      armedRef.current = res.armedAction;
      setSwipeOffset(res.offsetX);
      setArmedAction(res.armedAction);
    };

    const onTouchEnd = () => {
      const g = swipeGestureRef.current;
      if (!g.active) return;
      const finalAction = armedRef.current;
      const movedX = g.movedX;
      resetSwipe();
      if (movedX) {
        suppressClickRef.current = true;
        if (suppressClickTimerRef.current) clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = setTimeout(() => {
          suppressClickRef.current = false;
        }, 180);
      }
      const ctx = swipeCtxRef.current;
      if (finalAction === "edit" && ctx.onEdit) {
        ctx.onEdit(ctx.group);
      } else if (finalAction === "delete" && ctx.onDelete) {
        ctx.onDelete(ctx.group.id);
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") resetSwipe();
    };

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", resetSwipe, { passive: true });
    window.addEventListener("blur", resetSwipe);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", resetSwipe);
      window.removeEventListener("blur", resetSwipe);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      resetSwipe();
    };
  }, [swipeEnabled, canEdit, canDelete]);

  if (!rawFirst) return null;

  const perspectiveSummary = perspectiveAccountId
    ? resolveAccountPerspectiveSplitSummary(
        group,
        perspectiveAccountId,
        accountCurrencyCode,
        accountDecimals,
      )
    : null;

  const first = perspectiveSummary?.primarySplit ?? rawFirst;
  const sign = perspectiveSummary ? perspectiveSummary.sign : signFor(first, perspectiveAccountId);
  const total = splits.reduce((acc, s) => acc + Math.abs(Number(s.amount)), 0);
  const viewFromDest = first.type === "transfer" && perspectiveAccountId && first.destination_id === perspectiveAccountId;

  const shownAmount = perspectiveSummary
    ? perspectiveSummary.shownAmount
    : viewFromDest && first.foreign_amount
      ? Math.abs(Number(first.foreign_amount))
      : total;
  const shownCode = perspectiveSummary
    ? perspectiveSummary.shownCode
    : viewFromDest && first.foreign_currency_code
      ? first.foreign_currency_code
      : first.currency_code;
  const shownDecimals = perspectiveSummary
    ? perspectiveSummary.shownDecimals
    : viewFromDest && first.foreign_currency_code
      ? first.foreign_currency_decimal_places
      : first.currency_decimal_places;
  const secondaryAmount = perspectiveSummary
    ? perspectiveSummary.secondaryAmount
    : viewFromDest
      ? first.amount
      : first.foreign_amount;
  const secondaryCode = perspectiveSummary
    ? perspectiveSummary.secondaryCode
    : viewFromDest
      ? first.currency_code
      : first.foreign_currency_code;
  const secondaryDecimals = perspectiveSummary
    ? perspectiveSummary.secondaryDecimals
    : viewFromDest
      ? first.currency_decimal_places
      : first.foreign_currency_decimal_places;

  const catMeta =
    (first.category_id ? meta.get("category", String(first.category_id)) : undefined) ||
    (first.category_name ? meta.get("category", first.category_name) : undefined);
  const inferredCat = first.category_name ? inferCategoryDefaultStyle(first.category_name) : undefined;
  const DefaultIcon =
    first.type === "transfer"
      ? ArrowLeftRight
      : first.type === "deposit" || sign > 0
        ? ArrowDownLeft
        : ArrowUpRight;
  const iconName = catMeta?.icon || inferredCat?.icon;
  const iconColor = catMeta?.color || inferredCat?.color;
  const Icon = (iconName && ICON_CATALOG[iconName]) || DefaultIcon;

  const isForgiven = splits.some((s) => (s.tags ?? []).some((t) => t.toLowerCase() === "loan-forgiven"));
  const isLiabilityPerspective = Boolean(perspectiveAccountId) && isLiabilityTypeName(perspectiveAccountType);
  const isSpecialType = first.type === "opening balance" || first.type === "reconciliation";

  let loanBadge: { label: string; tone: "success" | "warning" | "danger" } | null = null;
  let amountToneClass: string;
  if (isLiabilityPerspective && sign !== 0) {
    const isCredit = perspectiveLiabilityDirection === "credit";
    if (isForgiven) {
      amountToneClass = "text-warning";
    } else if (isCredit) {
      if (sign < 0) {
        amountToneClass = "text-success";
        if (!isSpecialType) loanBadge = { label: "Collected", tone: "success" };
      } else {
        amountToneClass = "text-warning";
        if (!isSpecialType) loanBadge = { label: "Lent", tone: "warning" };
      }
    } else if (sign > 0) {
      amountToneClass = "text-success";
      if (!isSpecialType) loanBadge = { label: "Paid", tone: "success" };
    } else {
      amountToneClass = "text-danger";
      if (!isSpecialType) loanBadge = { label: "Borrowed", tone: "danger" };
    }
  } else {
    amountToneClass = sign > 0 ? "text-success" : sign < 0 ? "text-danger" : "text-fg";
  }

  const defaultIconToneClass =
    isLiabilityPerspective && sign !== 0
      ? amountToneClass === "text-success"
        ? "bg-success-soft text-success"
        : amountToneClass === "text-warning"
          ? "bg-warning-soft text-warning"
          : "bg-danger-soft text-danger"
      : first.type === "withdrawal" || sign < 0
        ? "bg-danger-soft text-danger"
        : first.type === "deposit" || sign > 0
          ? "bg-success-soft text-success"
          : "bg-primary-soft text-primary";

  return (
    <li
      ref={liRef}
      data-no-swipe={swipeEnabled ? "true" : undefined}
      onClickCapture={(e) => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false;
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      className={cn(
        "relative overflow-hidden min-w-0",
        swipeEnabled && "touch-pan-y",
        selected && "bg-primary-soft/40",
      )}
    >
      {swipeEnabled && swipeOffset !== 0 && (
        <div
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-0 flex items-center px-3 text-xs font-semibold",
            swipeOffset > 0
              ? armedAction === "edit"
                ? "justify-start bg-primary text-primary-fg"
                : "justify-start bg-primary-soft text-primary"
              : armedAction === "delete"
                ? "justify-end bg-danger text-white"
                : "justify-end bg-danger-soft text-danger",
          )}
        >
          {swipeOffset > 0 ? (
            <span className="inline-flex items-center gap-1.5">
              <Pencil className="size-3.5" /> Edit
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5">
              Delete <Trash2 className="size-3.5" />
            </span>
          )}
        </div>
      )}
      <div
        style={
          swipeOffset !== 0
            ? { transform: `translateX(${swipeOffset}px)` }
            : undefined
        }
        className={cn(
          "density-row group relative flex items-center gap-2 sm:gap-3 py-2 sm:py-2.5 min-w-0 bg-surface",
          swipeOffset === 0 && "transition-transform duration-150 ease-out",
          selected && "bg-primary-soft/40",
        )}
      >
      {selectable && (
        <label className="flex min-h-[44px] min-w-[36px] shrink-0 cursor-pointer items-center justify-center">
          <input
            type="checkbox"
            checked={selected}
            onChange={() => onToggleSelect?.(group.id)}
            aria-label={`Select ${rawFirst.description}`}
            className="size-5 accent-[var(--color-primary)]"
          />
        </label>
      )}
      <span
        style={iconColor ? { backgroundColor: `${iconColor}22`, color: iconColor } : undefined}
        className={cn(
          "flex size-8 sm:size-9 shrink-0 items-center justify-center rounded-xl",
          !iconColor && defaultIconToneClass,
        )}
      >
        <Icon className="size-3.5 sm:size-4" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs sm:text-sm font-medium">
          {onEdit && !isOptimisticSaving ? (
            <button
              type="button"
              data-compact-control="true"
              onClick={() => onEdit(group)}
              title="Edit transaction"
              className="max-w-full cursor-pointer truncate text-left hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary rounded"
            >
              {isSplit ? group.attributes.group_title || first.description : first.description}
            </button>
          ) : (
            isSplit ? group.attributes.group_title || first.description : first.description
          )}
          {isSplit && <Badge className="ml-1.5 text-[10px] sm:text-xs">{splits.length} splits</Badge>}
          {first.type === "reconciliation" && (
            <Badge tone="neutral" className="ml-1.5 text-[10px] sm:text-xs">Reconciliation</Badge>
          )}
          {first.type === "opening balance" && (
            <Badge tone="neutral" className="ml-1.5 text-[10px] sm:text-xs">Opening balance</Badge>
          )}
          {isForgiven && (
            <Badge tone="warning" className="ml-1.5 text-[10px] sm:text-xs">Forgiven</Badge>
          )}
          {loanBadge && (
            <Badge tone={loanBadge.tone} className="ml-1.5 text-[10px] sm:text-xs">{loanBadge.label}</Badge>
          )}
          {isOptimisticSaving && !isOfflinePending && (
            <Badge tone="primary" className="ml-1.5 animate-pulse text-[10px] sm:text-xs">Saving…</Badge>
          )}
          {isOfflinePending && (
            <Badge tone="warning" className="ml-1.5 text-[10px] sm:text-xs">Pending sync</Badge>
          )}
        </p>
        <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] sm:text-xs text-muted">
          <span className="truncate max-w-full">
            <Link href={accountHref(first.source_id)} className="hover:underline">
              {first.source_name}
            </Link>
            {" → "}
            <Link href={accountHref(first.destination_id)} className="hover:underline">
              {first.destination_name}
            </Link>
          </span>
          {first.category_name ? (
            <>
              <span aria-hidden>·</span>
              <Link
                href={`/transactions?category=${encodeURIComponent(first.category_name)}`}
                className="rounded-md bg-surface-2 px-1.5 py-0.25 text-[10px] sm:text-[11px] font-medium text-fg/85 hover:bg-primary-soft hover:text-primary transition-colors"
              >
                {first.category_name.replace(/\s*:\s*/g, " › ")}
              </Link>
            </>
          ) : (
            onQuickAssign &&
            !isOfflinePending &&
            !isOptimisticSaving &&
            (first.type === "withdrawal" || first.type === "deposit") && (
              <>
                <span aria-hidden>·</span>
                <button
                  type="button"
                  data-compact-control="true"
                  onClick={(e) => {
                    e.stopPropagation();
                    onQuickAssign(group);
                  }}
                  className="rounded-md border border-dashed border-border px-1.5 py-0.25 text-[10px] sm:text-[11px] font-medium text-muted hover:border-primary/50 hover:bg-primary-soft/50 hover:text-primary transition-colors cursor-pointer"
                  title="Quick-assign category or budget"
                >
                  + Categorize
                </button>
              </>
            )
          )}
          {first.budget_name ? (
            <Link
              href={
                first.budget_id
                  ? budgetHref(String(first.budget_id))
                  : `/transactions?budget=${encodeURIComponent(first.budget_name)}`
              }
              className="rounded-md bg-primary-soft/60 px-1.5 py-0.25 text-[10px] sm:text-[11px] font-medium text-primary hover:bg-primary-soft transition-colors"
            >
              {first.budget_name}
            </Link>
          ) : (
            onQuickAssign &&
            !isOfflinePending &&
            !isOptimisticSaving &&
            first.type === "withdrawal" &&
            Boolean(first.category_name) && (
              <button
                type="button"
                data-compact-control="true"
                onClick={(e) => {
                  e.stopPropagation();
                  onQuickAssign(group);
                }}
                className="rounded-md border border-dashed border-border px-1.5 py-0.25 text-[10px] sm:text-[11px] font-medium text-muted hover:border-primary/50 hover:bg-primary-soft/50 hover:text-primary transition-colors cursor-pointer"
                title="Quick-assign budget"
              >
                + Budget
              </button>
            )
          )}
          {first.bill_name && (
            <span className="rounded-md bg-warning-soft/70 px-1.5 py-0.25 text-[10px] font-medium text-warning">
              {first.bill_name}
            </span>
          )}
          {first.tags &&
            first.tags.slice(0, 2).map((tag) => (
              <Link
                key={tag}
                href={`/transactions?tag=${encodeURIComponent(tag)}`}
                className="rounded-md border border-border/70 px-1.5 py-0.25 text-[10px] text-muted hover:border-primary/40 hover:text-primary transition-colors"
              >
                #{tag}
              </Link>
            ))}
          <span aria-hidden>·</span>
          <span className="tabular-nums">{compactDate ? formatTime(first.date) : formatDateTime(first.date)}</span>
        </div>
      </div>
      <div className="text-right shrink-0">
        <p className={cn("text-xs sm:text-sm font-semibold tabular", amountToneClass)}>
          <Money amount={sign * shownAmount || shownAmount} code={shownCode} decimals={shownDecimals} signed={sign !== 0} />
        </p>
        {perspectiveSummary?.hasPartialSplitShare && (
          <p className="text-[10px] sm:text-xs text-muted tabular">
            of{" "}
            <Money
              amount={perspectiveSummary.groupTotal}
              code={rawFirst.currency_code}
              decimals={rawFirst.currency_decimal_places}
            />{" "}
            split
          </p>
        )}
        {secondaryAmount && secondaryCode && !isSplit && (
          <p className="text-[10px] sm:text-xs text-muted tabular">
            <Money amount={Math.abs(Number(secondaryAmount))} code={secondaryCode} decimals={secondaryDecimals} />
          </p>
        )}
        {runningBalance != null && (
          <p className="mt-0.5 text-[10px] sm:text-[11px] font-mono text-muted tabular">
            <span>Bal </span>
            <span
              className={cn(
                "font-semibold",
                Number(runningBalance.amount) < 0 ? "text-danger/90" : "text-fg/80",
              )}
            >
              <Money
                amount={runningBalance.amount}
                code={runningBalance.code ?? shownCode}
                decimals={runningBalance.decimals ?? shownDecimals}
                symbol={runningBalance.symbol}
              />
            </span>
          </p>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-0.5 opacity-100 md:opacity-75 md:group-hover:opacity-100 md:focus-within:opacity-100 transition-opacity">
        {!isOptimisticSaving && onEdit && (
          <button
            type="button"
            data-compact-control="true"
            onClick={() => onEdit(group)}
            className="flex size-8 sm:size-7 items-center justify-center rounded-lg text-muted hover:bg-surface-2 hover:text-fg active:scale-95 transition-transform duration-120 ease-[cubic-bezier(0.16,1,0.3,1)]"
            title="Edit transaction"
            aria-label={`Edit ${first.description}`}
          >
            <Pencil className="size-3.5 sm:size-4" />
          </button>
        )}
        {!isOptimisticSaving && (
          <Link
            href={buildDuplicateHref(first)}
            className="flex size-8 sm:size-7 items-center justify-center rounded-lg text-muted hover:bg-surface-2 hover:text-fg active:scale-95 transition-transform duration-120 ease-[cubic-bezier(0.16,1,0.3,1)]"
            title="Duplicate transaction"
            aria-label={`Duplicate ${first.description}`}
          >
            <Copy className="size-3.5 sm:size-4" />
          </Link>
        )}
        {!isOptimisticSaving && onDelete && (
          <button
            type="button"
            data-compact-control="true"
            onClick={() => onDelete(group.id)}
            className="flex size-8 sm:size-7 items-center justify-center rounded-lg text-muted hover:bg-danger-soft hover:text-danger active:scale-95 transition-transform duration-120 ease-[cubic-bezier(0.16,1,0.3,1)]"
            title="Delete transaction"
            aria-label={`Delete ${first.description}`}
          >
            <Trash2 className="size-3.5 sm:size-4" />
          </button>
        )}
      </div>
      </div>
    </li>
  );
}
