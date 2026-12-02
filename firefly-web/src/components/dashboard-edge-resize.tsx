"use client";

import { useRef, useState } from "react";
import { cn } from "@/lib/utils";

export interface EdgeResizeDragPhysics {
  effectiveDx: number;
  widthDeltaPx: number;
  willSnap: boolean;
  scaleX: number;
  scaleY: number;
  blurPx: number;
  opacity: number;
  shadow: string;
}

export function computeEdgeResizePhysics(
  dx: number,
  cardWidth: number,
  span: 1 | 2 | 3,
  maxSpan: 2 | 3 = 2,
): EdgeResizeDragPhysics {
  const safeWidth = Math.max(240, cardWidth);
  // Expand direction is dx > 0 when span < maxSpan; shrink direction is dx < 0 when span > 1
  const isBlockedDirection = (span <= 1 && dx < 0) || (span >= maxSpan && dx > 0);

  let effectiveDx = dx;
  let widthDeltaPx = dx;
  if (isBlockedDirection) {
    // Logarithmic rubber-band resistance (~0.35 decay factor)
    const sign = Math.sign(dx);
    const abs = Math.abs(dx);
    effectiveDx = sign * Math.min(abs * 0.35, 65 * Math.log10(1 + abs / 35));
    widthDeltaPx = sign * Math.min(26, abs * 0.18);
  } else if (dx >= 0) {
    // 1:1 edge-tracking across the sibling column (+16px grid gap), then gentle damping
    const maxExpand = safeWidth + 16;
    widthDeltaPx =
      dx <= maxExpand ? dx : maxExpand + Math.min(56, (dx - maxExpand) * 0.22);
    effectiveDx = Math.min(180, dx * 0.65);
  } else {
    // dx < 0: 1:1 edge-tracking leftwards down to narrower column width, then gentle damping
    const maxShrink = Math.max(180, (safeWidth - 16) * 0.5);
    const abs = Math.abs(dx);
    widthDeltaPx =
      abs <= maxShrink ? dx : -(maxShrink + Math.min(48, (abs - maxShrink) * 0.22));
    effectiveDx = -Math.min(180, abs * 0.65);
  }

  const snapThreshold = Math.min(75, safeWidth * 0.2);
  const willSnap = !isBlockedDirection && Math.abs(dx) >= snapThreshold;

  const absEff = Math.abs(effectiveDx);
  const progress = Math.min(1, absEff / Math.min(160, safeWidth * 0.35));

  // Backwards-compatible fields for physics unit tests
  const scaleDelta = (effectiveDx / safeWidth) * 0.22;
  const scaleX = Number(Math.max(0.88, Math.min(1.16, 1 + scaleDelta)).toFixed(4));
  const scaleY = Number((1 - progress * 0.012).toFixed(4));
  const blurPx = Number(Math.min(10, progress * 10).toFixed(2));
  const opacity = Number((1 - progress * 0.12).toFixed(3));
  const shadow = willSnap
    ? "0 24px 48px -12px rgba(0, 0, 0, 0.32), 0 0 0 2px color-mix(in srgb, var(--primary) 70%, transparent)"
    : "0 20px 40px -12px rgba(0, 0, 0, 0.25), 0 0 0 1.5px color-mix(in srgb, var(--primary) 40%, transparent)";

  return {
    effectiveDx,
    widthDeltaPx,
    willSnap,
    scaleX,
    scaleY,
    blurPx,
    opacity,
    shadow,
  };
}

export function getEffectiveGridMaxSpan(el: HTMLElement | null): 2 | 3 {
  if (!el || typeof window === "undefined") return 2;
  const grid = el.closest(".grid") as HTMLElement | null;
  if (!grid) return window.innerWidth >= 1536 ? 3 : 2;
  const cols = window
    .getComputedStyle(grid)
    .gridTemplateColumns.trim()
    .split(/\s+/)
    .filter(Boolean).length;
  return cols >= 3 ? 3 : 2;
}

export function CardEdgeResizeHandle({
  span,
  onSetSpan,
  onToggleSpan,
}: {
  span: 1 | 2 | 3;
  onSetSpan: (s: 1 | 2 | 3) => void;
  onToggleSpan: (maxSpan: 2 | 3) => void;
}) {
  const [isDragging, setIsDragging] = useState(false);
  const [snapReady, setSnapReady] = useState(false);
  const gestureRef = useRef<{
    pointerId: number;
    startX: number;
    lastX: number;
    lastTime: number;
    velocityX: number;
    cardWidth: number;
    initialSpan: 1 | 2 | 3;
    maxSpan: 2 | 3;
    shellEl: HTMLElement | null;
    snapReady: boolean;
  }>({
    pointerId: -1,
    startX: 0,
    lastX: 0,
    lastTime: 0,
    velocityX: 0,
    cardWidth: 400,
    initialSpan: span,
    maxSpan: 2,
    shellEl: null,
    snapReady: false,
  });

  const settleShellBounce = (shellEl: HTMLElement | null) => {
    if (!shellEl) return;
    shellEl.classList.remove("is-resizing");
    shellEl.classList.add("is-rubber-banding");
    shellEl.style.setProperty("--resize-delta-w", "0px");
    shellEl.style.removeProperty("--resize-shadow");
    window.setTimeout(() => {
      shellEl.classList.remove("is-rubber-banding");
      shellEl.style.removeProperty("--resize-delta-w");
    }, 300);
  };

  return (
    <div
      role="button"
      tabIndex={0}
      data-compact-control="true"
      aria-label={
        span === 3
          ? "Shrink card width"
          : span === 2
            ? "Resize card width (1 col or full width)"
            : "Expand card width"
      }
      title={
        span === 3
          ? "Click or pull left to shrink card"
          : span === 2
            ? "Pull left to shrink (1 col) or pull right for full width"
            : "Click or pull right to expand card"
      }
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onToggleSpan(getEffectiveGridMaxSpan(e.currentTarget as HTMLElement));
        }
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 && e.pointerType === "mouse") return;
        e.preventDefault();
        e.stopPropagation();
        const el = e.currentTarget as HTMLElement;
        const shellEl = el.closest(".resizable-bento-card") as HTMLElement | null;
        const cardEl = el.closest("[data-card-key]") as HTMLElement | null;
        const rect = (shellEl ?? cardEl)?.getBoundingClientRect();
        const maxSpan = getEffectiveGridMaxSpan(el);

        if (shellEl) {
          shellEl.classList.remove("is-rubber-banding");
          shellEl.classList.add("is-resizing");
          shellEl.style.setProperty("--resize-delta-w", "0px");
        }

        setIsDragging(true);
        setSnapReady(false);
        gestureRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          lastX: e.clientX,
          lastTime: performance.now(),
          velocityX: 0,
          cardWidth: rect?.width || 400,
          initialSpan: span,
          maxSpan,
          shellEl,
          snapReady: false,
        };
        try {
          el.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
      }}
      onPointerMove={(e) => {
        const g = gestureRef.current;
        if (!isDragging || e.pointerId !== g.pointerId) return;
        const dx = e.clientX - g.startX;
        const now = performance.now();
        const dt = Math.max(1, now - g.lastTime);
        const instantVel = (e.clientX - g.lastX) / dt;
        g.velocityX = g.velocityX * 0.4 + instantVel * 0.6;
        g.lastX = e.clientX;
        g.lastTime = now;

        const physics = computeEdgeResizePhysics(dx, g.cardWidth, g.initialSpan, g.maxSpan);
        if (g.shellEl) {
          g.shellEl.style.setProperty("--resize-delta-w", `${physics.widthDeltaPx.toFixed(1)}px`);
          g.shellEl.style.setProperty("--resize-shadow", physics.shadow);
        }
        if (physics.willSnap !== g.snapReady) {
          g.snapReady = physics.willSnap;
          setSnapReady(physics.willSnap);
        }
      }}
      onPointerUp={(e) => {
        const g = gestureRef.current;
        if (!isDragging || e.pointerId !== g.pointerId) return;
        try {
          if ((e.currentTarget as HTMLElement).hasPointerCapture?.(e.pointerId)) {
            (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
          }
        } catch {
          // ignore
        }
        setIsDragging(false);
        setSnapReady(false);

        const dx = e.clientX - g.startX;
        const absDx = Math.abs(dx);
        const absVel = Math.abs(g.velocityX);

        // Tap / click toggle (< 6px movement)
        if (absDx < 6) {
          if (g.shellEl) {
            g.shellEl.classList.remove("is-resizing");
            g.shellEl.style.removeProperty("--resize-delta-w");
            g.shellEl.style.removeProperty("--resize-shadow");
          }
          onToggleSpan(g.maxSpan);
          return;
        }

        // Velocity-aware threshold: >= 20% card width OR >= 75px drag OR flick velocity > 0.45 px/ms
        const thresholdMet = absDx >= Math.min(75, g.cardWidth * 0.2) || absVel > 0.45;

        if (thresholdMet && dx > 0 && g.initialSpan < g.maxSpan) {
          // Keep --resize-delta-w during synchronous onSetSpan call so FLIP captures the live pulled width!
          onSetSpan((g.initialSpan + 1) as 1 | 2 | 3);
          if (g.shellEl) {
            g.shellEl.classList.remove("is-resizing");
            g.shellEl.style.removeProperty("--resize-delta-w");
            g.shellEl.style.removeProperty("--resize-shadow");
          }
        } else if (thresholdMet && dx < 0 && g.initialSpan > 1) {
          onSetSpan((g.initialSpan - 1) as 1 | 2 | 3);
          if (g.shellEl) {
            g.shellEl.classList.remove("is-resizing");
            g.shellEl.style.removeProperty("--resize-delta-w");
            g.shellEl.style.removeProperty("--resize-shadow");
          }
        } else {
          // Smooth spring return to current column width
          settleShellBounce(g.shellEl);
        }
      }}
      onPointerCancel={() => {
        const g = gestureRef.current;
        setIsDragging(false);
        setSnapReady(false);
        settleShellBounce(g.shellEl);
      }}
      className="group/edge absolute right-0.5 inset-y-6 hidden w-5 cursor-ew-resize items-center justify-center lg:flex select-none touch-none z-20"
    >
      {/* Tactile Capsule Resize Pill with position indicator dots (1 col / 2 cols / Full) */}
      <div
        className={cn(
          "flex h-14 w-2.5 flex-col items-center justify-center gap-1 rounded-full border border-border/60 bg-surface-2/90 backdrop-blur-md shadow-xs transition-all duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover/edge:w-3.5 group-hover/edge:border-primary/60 group-hover/edge:bg-primary/20 group-hover/edge:shadow-[0_0_14px_rgba(99,102,241,0.45)]",
          isDragging &&
            (snapReady
              ? "w-4 border-primary bg-primary text-primary-fg ring-4 ring-primary/30 scale-y-115 shadow-[0_0_22px_rgba(99,102,241,0.75)]"
              : "w-3.5 border-primary/80 bg-primary/85 text-primary-fg ring-2 ring-primary/20 scale-y-105"),
        )}
      >
        <span
          className={cn(
            "rounded-full transition-all duration-200",
            span === 1
              ? "h-3 w-1 bg-primary group-hover/edge:bg-primary"
              : "size-1 bg-muted/60",
            isDragging && "bg-white",
          )}
        />
        <span
          className={cn(
            "rounded-full transition-all duration-200",
            span === 2
              ? "h-3 w-1 bg-primary group-hover/edge:bg-primary"
              : "size-1 bg-muted/60",
            isDragging && "bg-white",
          )}
        />
        <span
          className={cn(
            "hidden 2xl:block rounded-full transition-all duration-200",
            span === 3
              ? "h-3 w-1 bg-primary group-hover/edge:bg-primary"
              : "size-1 bg-muted/60",
            isDragging && "bg-white",
          )}
        />
      </div>
      <span
        className={cn(
          "pointer-events-none absolute bottom-2 right-6 rounded-lg border border-border/50 bg-fg/95 backdrop-blur-md px-2.5 py-1 text-[10px] font-semibold text-bg shadow-lg whitespace-nowrap z-30 transition-opacity duration-150",
          isDragging ? "block opacity-100" : "hidden group-hover/edge:block",
        )}
      >
        {isDragging
          ? snapReady
            ? span === 3
              ? "← Release to shrink (2 cols)"
              : span === 2
                ? "Release to snap width"
                : "Release to expand (2 cols) →"
            : span === 3
              ? "← Pull left to shrink"
              : span === 2
                ? "← Shrink (1 col) · Expand (Full) →"
                : "Pull right to expand (2 cols) →"
          : span === 3
            ? "← Pull or click to shrink"
            : span === 2
              ? "← Pull left (1 col) · Pull right (Full) →"
              : "Pull right or click to expand →"}
      </span>
    </div>
  );
}
