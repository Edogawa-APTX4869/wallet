"use client";

import { forwardRef, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Loader2, X } from "lucide-react";
import { cn, formatMoney } from "@/lib/utils";
import { isPrivacyMode, subscribePrivacyMode } from "@/lib/privacy-mode";
import { progressToneBarClass, type ProgressTone } from "@/lib/progress-colors";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";

type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md" | "lg" | "icon";
  loading?: boolean;
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "primary", size = "md", loading, className, children, disabled, ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      disabled={disabled || loading}
      className={cn(
        "inline-flex cursor-pointer select-none items-center justify-center gap-2 rounded-xl font-medium transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] active:scale-[0.97]",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary",
        "disabled:cursor-not-allowed disabled:opacity-50",
        variant === "primary" && "bg-primary text-primary-fg hover:opacity-90 active:opacity-95 shadow-2xs",
        variant === "secondary" && "border border-border bg-surface hover:bg-surface-2",
        variant === "ghost" && "hover:bg-surface-2",
        variant === "danger" && "bg-danger text-white hover:opacity-90 active:opacity-95",
        size === "sm" && "min-h-[48px] min-w-[48px] px-3.5 text-sm",
        size === "md" && "min-h-[48px] h-12 px-4 text-sm",
        size === "lg" && "min-h-[52px] h-[52px] px-6 text-base",
        size === "icon" && "min-h-[48px] min-w-[48px] size-12",
        className,
      )}
      {...props}
    >
      {loading && <Loader2 className="size-4 animate-spin" aria-hidden />}
      {children}
    </button>
  );
});

export function Card({
  className,
  compact = false,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { compact?: boolean }) {
  const isFlush = /(?:^|\s)!?p-0(?:\s|$)/.test(className ?? "");
  return (
    <div
      className={cn(
        "rounded-2xl border border-border bg-surface",
        !isFlush && "density-card",
        compact ? "p-2.5 sm:p-3.5" : "p-3 sm:p-4 md:p-4.5",
        className,
      )}
      {...props}
    />
  );
}

export function CardTitle({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return <h2 className={cn("text-sm font-semibold text-muted", className)} {...props} />;
}

export const Input = forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(function Input(
  {
    className,
    type,
    inputMode,
    autoCorrect,
    autoCapitalize,
    spellCheck,
    enterKeyHint,
    autoComplete,
    ...props
  },
  ref,
) {
  const effectiveType = type ?? "text";
  const effectiveInputMode =
    inputMode ??
    (effectiveType === "number"
      ? "decimal"
      : effectiveType === "url"
        ? "url"
        : effectiveType === "email"
          ? "email"
          : effectiveType === "tel"
            ? "tel"
            : effectiveType === "search"
              ? "search"
              : undefined);
  const isNumericMode = effectiveInputMode === "decimal" || effectiveInputMode === "numeric";
  const isStructuredMode =
    effectiveType === "password" ||
    effectiveType === "url" ||
    effectiveType === "email" ||
    effectiveType === "tel" ||
    effectiveInputMode === "url" ||
    effectiveInputMode === "email" ||
    effectiveInputMode === "tel" ||
    isNumericMode;
  const isNaturalText =
    (effectiveType === "text" || effectiveType === "search") && !isStructuredMode;

  return (
    <input
      ref={ref}
      type={type}
      inputMode={effectiveInputMode}
      autoComplete={autoComplete}
      autoCorrect={autoCorrect ?? (isStructuredMode ? "off" : isNaturalText ? "on" : undefined)}
      autoCapitalize={
        autoCapitalize ?? (isStructuredMode ? "none" : isNaturalText ? "sentences" : undefined)
      }
      spellCheck={spellCheck ?? (isStructuredMode ? false : isNaturalText ? true : undefined)}
      enterKeyHint={
        enterKeyHint ??
        (effectiveType === "search" || effectiveInputMode === "search" ? "search" : undefined)
      }
      className={cn(
        "h-11 w-full rounded-xl border border-border bg-surface px-3 text-base outline-none transition-colors md:text-sm",
        "placeholder:text-muted focus:border-primary focus:ring-2 focus:ring-primary/25",
        className,
      )}
      {...props}
    />
  );
});

const SELECT_WRAPPER_CLASS_RE =
  /^(?:(?:max-|min-)?[a-z0-9-]+:)*(?:w-|min-w-|max-w-|flex-|shrink|grow|basis-|col-span-|row-span-|self-|justify-self-|order-|m[trblxy]?-)/;

function splitSelectClassNames(className?: string) {
  if (!className) {
    return {
      wrapperClasses: "",
      controlClasses: "",
      hasSizingOrFlex: false,
      hasExplicitRightPad: false,
      isCompact: false,
    };
  }
  const wrapperTokens: string[] = [];
  const controlTokens: string[] = [];
  let hasSizingOrFlex = false;
  let hasExplicitRightPad = false;
  let isCompact = false;

  for (const token of className.split(/\s+/).filter(Boolean)) {
    if (SELECT_WRAPPER_CLASS_RE.test(token)) {
      wrapperTokens.push(token);
      if (/^(?:[a-z0-9-]+:)*(?:w-|flex-)/.test(token)) {
        hasSizingOrFlex = true;
      }
    } else {
      controlTokens.push(token);
      if (/^(?:[a-z0-9-]+:)*(?:pr|pe)-/.test(token)) {
        hasExplicitRightPad = true;
      }
      if (/^(?:[a-z0-9-]+:)*(?:h-(?:6|7|8|9)|px-(?:1|1\.5|2))$/.test(token)) {
        isCompact = true;
      }
    }
  }

  return {
    wrapperClasses: wrapperTokens.join(" "),
    controlClasses: controlTokens.join(" "),
    hasSizingOrFlex,
    hasExplicitRightPad,
    isCompact,
  };
}

export const Select = forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(function Select(
  { className, ...props },
  ref,
) {
  const { wrapperClasses, controlClasses, hasSizingOrFlex, hasExplicitRightPad, isCompact } =
    splitSelectClassNames(className);

  return (
    <div className={cn("relative min-w-0", !hasSizingOrFlex && "w-full", wrapperClasses)}>
      <select
        ref={ref}
        className={cn(
          "h-11 w-full appearance-none truncate rounded-xl border border-border bg-surface bg-none ps-3 pe-9 text-base font-medium text-fg outline-none transition-colors md:text-sm",
          "hover:bg-surface-2/40 focus:border-primary focus:ring-2 focus:ring-primary/25",
          "disabled:cursor-not-allowed disabled:opacity-50",
          controlClasses,
          !hasExplicitRightPad && (isCompact ? "pe-7" : "pe-9"),
        )}
        {...props}
      />
      <ChevronDown
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute top-1/2 -translate-y-1/2 text-muted",
          isCompact ? "end-2 size-3.5" : "end-3 size-4",
        )}
      />
    </div>
  );
});

export function Field({
  label,
  hint,
  error,
  children,
  className,
}: {
  label: string;
  hint?: React.ReactNode;
  error?: string;
  children: (id: string) => React.ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {children(id)}
      {error ? (
        <p className="text-xs text-danger">{error}</p>
      ) : hint ? (
        <p className="text-xs text-muted">{hint}</p>
      ) : null}
    </div>
  );
}

export function Badge({
  tone = "neutral",
  className,
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & { tone?: "neutral" | "primary" | "success" | "danger" | "warning" }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium",
        tone === "neutral" && "bg-surface-2 text-muted",
        tone === "primary" && "bg-primary-soft text-primary",
        tone === "success" && "bg-success-soft text-success",
        tone === "danger" && "bg-danger-soft text-danger",
        tone === "warning" && "bg-warning-soft text-warning",
        className,
      )}
      {...props}
    />
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn("animate-pulse rounded-lg bg-surface-2", className)} aria-hidden />;
}

import { AnimatedMoney, AnimatedNumber } from "@/components/animated-number";
import { AnimatedTabs, type AnimatedTabsProps, type TabItem } from "@/components/animated-tabs";

export { AnimatedMoney, AnimatedNumber, AnimatedTabs, type AnimatedTabsProps, type TabItem };

export function Money({
  amount,
  code,
  decimals,
  symbol,
  signed,
  colored,
  skipCurrency,
  className,
  animated = false,
}: {
  amount: string | number | null | undefined;
  code?: string | null;
  decimals?: number | null;
  symbol?: string | null;
  signed?: boolean;
  colored?: boolean;
  skipCurrency?: boolean;
  className?: string;
  animated?: boolean;
}) {
  const privacyOn = useSyncExternalStore(subscribePrivacyMode, isPrivacyMode, () => false);
  if (animated && !privacyOn) {
    return (
      <AnimatedMoney
        amount={amount}
        code={code}
        decimals={decimals}
        symbol={symbol}
        signed={signed}
        colored={colored}
        skipCurrency={skipCurrency}
        className={className}
      />
    );
  }
  const n = Number(amount ?? 0);
  return (
    <span
      className={cn(
        "tabular whitespace-nowrap",
        colored && n > 0 && "text-success",
        colored && n < 0 && "text-danger",
        className,
      )}
    >
      {formatMoney(amount, code, decimals, symbol, { signed, skipCurrency })}
    </span>
  );
}

export function EmptyState({
  title,
  children,
  className,
}: {
  title: string;
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-1 flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-border p-8 text-center min-h-[140px] w-full", className)}>
      <p className="font-medium">{title}</p>
      {children && <div className="text-sm text-muted">{children}</div>}
    </div>
  );
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div role="alert" className="rounded-xl bg-danger-soft px-4 py-3 text-sm text-danger">
      {error instanceof Error ? error.message : String(error)}
    </div>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="mb-3.5 sm:mb-5 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-xl sm:text-2xl font-bold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-0.5 text-xs sm:text-sm text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex w-full min-w-0 max-w-full flex-wrap items-center gap-2 sm:w-auto">{actions}</div>}
    </div>
  );
}

export function Progress({
  value,
  tone = "primary",
  markerPct,
  markerLabel,
}: {
  value: number;
  tone?: ProgressTone;
  markerPct?: number | null;
  markerLabel?: string;
}) {
  const pct = Math.max(0, Math.min(100, value));
  const hasMarker = typeof markerPct === "number" && Number.isFinite(markerPct) && markerPct > 0 && markerPct < 100;
  return (
    <div className="relative h-2 w-full overflow-hidden rounded-full bg-surface-2" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <div
        className={cn(
          "h-full rounded-full transition-all duration-500 ease-out",
          progressToneBarClass(tone),
        )}
        style={{ width: `${pct}%`, transitionTimingFunction: "cubic-bezier(0.16, 1, 0.3, 1)" }}
      />
      {hasMarker && (
        <div
          aria-hidden
          title={markerLabel}
          className="pointer-events-none absolute top-0 bottom-0 z-10 w-0.5 bg-fg/70"
          style={{ left: `${Math.min(99, Math.max(1, markerPct))}%` }}
        />
      )}
    </div>
  );
}

/**
 * Adaptive Modal / Bottom Sheet:
 * - On mobile (< sm): slides up from the bottom edge with a grab pill and safe-area padding.
 * - On desktop (>= sm): centered elevated dialog card.
 */
export function ModalSheet({
  open,
  onClose,
  title,
  subtitle,
  maxWidth = "max-w-lg",
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  maxWidth?: string;
  children: React.ReactNode;
}) {
  useEscapeDismiss(open, onClose, undefined, { hidesChrome: true });

  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );
  const [rendered, setRendered] = useState(open);
  const [dragY, setDragY] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const dragGestureRef = useRef<{
    x: number;
    y: number;
    startTime: number;
    lastY: number;
    lockedAxis: "x" | "y" | null;
  } | null>(null);
  const dragYRef = useRef(0);

  if (open && !rendered) {
    setRendered(true);
    if (dragY !== 0) setDragY(0);
    if (isDragging) setIsDragging(false);
  }

  useEffect(() => {
    if (!open && rendered) {
      const timer = window.setTimeout(() => setRendered(false), 240);
      return () => window.clearTimeout(timer);
    }
  }, [open, rendered]);

  if (!open && !rendered) return null;

  const isClosing = !open && rendered;

  const resetHeaderDrag = () => {
    dragGestureRef.current = null;
    dragYRef.current = 0;
    setIsDragging(false);
    setDragY(0);
  };

  const handleHeaderTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) {
      resetHeaderDrag();
      return;
    }
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, a, input, select, textarea")) return;
    const t = e.touches[0];
    if (
      typeof window !== "undefined" &&
      (t.clientX <= 24 || t.clientX >= window.innerWidth - 24)
    ) {
      return;
    }
    dragYRef.current = 0;
    dragGestureRef.current = {
      x: t.clientX,
      y: t.clientY,
      startTime: performance.now(),
      lastY: t.clientY,
      lockedAxis: null,
    };
  };

  const handleHeaderTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const g = dragGestureRef.current;
    if (!g || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - g.x;
    const dy = t.clientY - g.y;
    if (!g.lockedAxis) {
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
      if (Math.abs(dx) > Math.abs(dy)) {
        resetHeaderDrag();
        return;
      }
      g.lockedAxis = "y";
      setIsDragging(true);
    }
    const clamped = dy > 0 ? dy : 0;
    g.lastY = t.clientY;
    dragYRef.current = clamped;
    setDragY(clamped);
  };

  const handleHeaderTouchEnd = () => {
    const g = dragGestureRef.current;
    if (!g) return;
    const finalDrag = dragYRef.current;
    const elapsed = Math.max(1, performance.now() - g.startTime);
    const velY = finalDrag / elapsed;
    resetHeaderDrag();
    if (finalDrag >= 84 || (finalDrag >= 36 && velY > 0.45)) {
      onClose();
    }
  };

  const handleHeaderTouchCancel = () => {
    if (!dragGestureRef.current && dragYRef.current === 0) return;
    resetHeaderDrag();
  };

  const modalNode = (
    <div
      className={cn(
        "fixed inset-0 z-[100] flex items-end justify-center bg-black/65 p-0 backdrop-blur-md overscroll-none touch-none sm:items-center sm:p-4",
        isClosing ? "drawer-backdrop-out pointer-events-none" : "drawer-backdrop-in",
      )}
      onClick={onClose}
      role="dialog"
      aria-modal="true"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={
          dragY > 0
            ? {
                transform: `translate3d(0, ${dragY}px, 0)`,
                transition: isDragging ? "none" : "transform 220ms cubic-bezier(0.16, 1, 0.3, 1)",
              }
            : undefined
        }
        className={cn(
          "flex max-h-[90dvh] w-full flex-col overflow-hidden rounded-t-3xl border border-border bg-surface shadow-2xl touch-auto sm:rounded-3xl [@media(max-height:540px)]:max-h-[96dvh]",
          maxWidth,
          isClosing ? "sheet-down pointer-events-none" : "sheet-up",
        )}
      >
        {/* Mobile grab pill + swipe-down handle */}
        <div
          onTouchStart={handleHeaderTouchStart}
          onTouchMove={handleHeaderTouchMove}
          onTouchEnd={handleHeaderTouchEnd}
          onTouchCancel={handleHeaderTouchCancel}
          className="touch-none select-none"
        >
          <div className="flex justify-center pt-2.5 sm:hidden" aria-hidden>
            <span className="h-1.5 w-10 rounded-full bg-border" />
          </div>

          <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-3.5 [@media(max-height:540px)]:px-4 [@media(max-height:540px)]:py-2">
            <div className="min-w-0">
              <h3 className="truncate text-base font-bold">{title}</h3>
              {subtitle && <p className="mt-0.5 text-xs text-muted">{subtitle}</p>}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close dialog"
              className="flex min-h-[48px] min-w-[48px] size-12 items-center justify-center rounded-xl text-muted hover:bg-surface-2 hover:text-fg active:scale-[0.96] transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)]"
            >
              <X className="size-5" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto overscroll-contain touch-pan-y p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] sm:pb-5 [@media(max-height:540px)]:p-3.5">
          {children}
        </div>
      </div>
    </div>
  );

  if (mounted && typeof document !== "undefined" && document.body) {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
}
