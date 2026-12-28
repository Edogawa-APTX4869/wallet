"use client";

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, RefreshCw } from "lucide-react";
import { syncOfflineQueue, useOfflineSync } from "@/lib/offline-sync";
import { triggerNativeHaptic } from "@/components/capacitor-bridge";
import { useHasActiveOverlay } from "@/lib/use-escape-dismiss";
import { useToast } from "@/components/providers";
import { cn } from "@/lib/utils";

export const PULL_REFRESH_THRESHOLD = 72;
export const PULL_REFRESH_MAX = 116;

/** Dampens raw vertical touch delta into visual pull distance and readiness. */
export function computePullState(rawDeltaY: number, threshold = PULL_REFRESH_THRESHOLD): {
  pullPx: number;
  progress: number;
  ready: boolean;
} {
  if (rawDeltaY <= 0) return { pullPx: 0, progress: 0, ready: false };
  const dampened = Math.min(PULL_REFRESH_MAX, Math.round(rawDeltaY * 0.52));
  const progress = Math.min(1, dampened / threshold);
  return {
    pullPx: dampened,
    progress,
    ready: dampened >= threshold,
  };
}

function hasScrolledAncestor(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  let el: HTMLElement | null = target;
  while (el && el !== document.body && el !== document.documentElement) {
    if (el.scrollTop > 0) return true;
    el = el.parentElement;
  }
  return false;
}

export function PullToRefresh({ disabled = false }: { disabled?: boolean }) {
  const qc = useQueryClient();
  const sync = useOfflineSync();
  const hasOverlay = useHasActiveOverlay();
  const toast = useToast();

  const [pullPx, setPullPx] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const startRef = useRef<{ x: number; y: number; active: boolean; hapticFired: boolean }>({
    x: 0,
    y: 0,
    active: false,
    hapticFired: false,
  });
  const pullRef = useRef(0);
  const refreshingRef = useRef(false);

  useEffect(() => {
    refreshingRef.current = refreshing;
  }, [refreshing]);

  useEffect(() => {
    if (disabled || hasOverlay) return;

    function onTouchStart(e: TouchEvent) {
      if (refreshingRef.current || e.touches.length !== 1) return;
      if (window.scrollY > 2) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(
          'input, textarea, select, [role="dialog"], .swipeable-card, [data-no-pull-refresh], .touch-none, [data-drag-handle]',
        )
      ) {
        return;
      }
      if (hasScrolledAncestor(target)) return;

      startRef.current = {
        x: e.touches[0].clientX,
        y: e.touches[0].clientY,
        active: true,
        hapticFired: false,
      };
    }

    function onTouchMove(e: TouchEvent) {
      const s = startRef.current;
      if (!s.active || refreshingRef.current || e.touches.length !== 1) return;
      if (window.scrollY > 2) {
        s.active = false;
        pullRef.current = 0;
        setPullPx(0);
        return;
      }
      const dx = e.touches[0].clientX - s.x;
      const dy = e.touches[0].clientY - s.y;
      if (dy <= 6) {
        if (pullRef.current !== 0) {
          pullRef.current = 0;
          setPullPx(0);
        }
        return;
      }
      // Ignore predominantly horizontal gestures
      if (Math.abs(dx) * 1.35 > dy) {
        s.active = false;
        pullRef.current = 0;
        setPullPx(0);
        return;
      }

      const next = computePullState(dy);
      pullRef.current = next.pullPx;
      setPullPx(next.pullPx);
      if (next.ready && !s.hapticFired) {
        s.hapticFired = true;
        void triggerNativeHaptic();
      }
    }

    function cancelTouch() {
      startRef.current.active = false;
      pullRef.current = 0;
      if (!refreshingRef.current) {
        setPullPx(0);
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState === "hidden") {
        cancelTouch();
      }
    }

    async function finishTouch() {
      const s = startRef.current;
      if (!s.active) return;
      s.active = false;
      const finalPull = pullRef.current;
      pullRef.current = 0;

      if (finalPull >= PULL_REFRESH_THRESHOLD && !refreshingRef.current) {
        setRefreshing(true);
        setPullPx(56);
        try {
          if (sync.isOnline && sync.queue.length > 0) {
            await syncOfflineQueue({ validateOnlyWhenEmpty: false });
          }
          await qc.invalidateQueries();
          toast("Refreshed", "info");
        } finally {
          setRefreshing(false);
          setPullPx(0);
        }
      } else {
        setPullPx(0);
      }
    }

    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchmove", onTouchMove, { passive: true });
    window.addEventListener("touchend", finishTouch, { passive: true });
    window.addEventListener("touchcancel", cancelTouch, { passive: true });
    window.addEventListener("blur", cancelTouch);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", finishTouch);
      window.removeEventListener("touchcancel", cancelTouch);
      window.removeEventListener("blur", cancelTouch);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      cancelTouch();
    };
  }, [disabled, hasOverlay, qc, sync.isOnline, sync.queue.length, toast]);

  if (pullPx <= 0 && !refreshing) return null;

  const ready = pullPx >= PULL_REFRESH_THRESHOLD;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 top-[calc(0.75rem+env(safe-area-inset-top))] z-50 flex justify-center md:hidden"
      style={{
        transform: `translateY(${Math.min(48, Math.max(0, pullPx - 20))}px)`,
        opacity: Math.min(1, pullPx / 36),
      }}
    >
      <div className="flex items-center gap-2 rounded-full border border-border bg-surface px-3.5 py-1.5 text-xs font-medium text-fg shadow-lg">
        {refreshing ? (
          <>
            <RefreshCw className="size-3.5 animate-spin text-primary" aria-hidden />
            <span>Refreshing…</span>
          </>
        ) : (
          <>
            <ArrowDown
              className={cn(
                "size-3.5 text-primary transition-transform duration-150",
                ready && "rotate-180",
              )}
              aria-hidden
            />
            <span>{ready ? "Release to refresh" : "Pull to refresh"}</span>
          </>
        )}
      </div>
    </div>
  );
}
