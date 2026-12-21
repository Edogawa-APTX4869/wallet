"use client";

import { useState } from "react";
import { usePathname } from "next/navigation";
import { cn, normalizePathname } from "@/lib/utils";

const TAB_ORDER: Record<string, number> = {
  "/": 0,
  "/accounts": 1,
  "/transactions": 2,
  "/reports": 3,
  "/budgets": 4,
};

function routeDepth(path: string): number {
  const clean = normalizePathname(path);
  if (clean === "/") return 0;
  return clean.split("/").filter(Boolean).length;
}

export function resolveRouteTransitionClass(prevPath: string | null, nextPath: string): string {
  if (!prevPath) return "";
  const prevClean = normalizePathname(prevPath);
  const nextClean = normalizePathname(nextPath);
  if (prevClean === nextClean) return "";

  // Modal-style creation screen rises from the bottom on mobile
  if (nextClean === "/new") {
    return "page-enter-modal";
  }

  // Directional horizontal slide between the 5 main bottom-nav tabs
  const prevTab = TAB_ORDER[prevClean];
  const nextTab = TAB_ORDER[nextClean];
  if (prevTab !== undefined && nextTab !== undefined && prevTab !== nextTab) {
    return nextTab > prevTab ? "page-enter-slide-left" : "page-enter-slide-right";
  }

  // Push / pop hierarchy transitions (e.g., /accounts -> /accounts/5 or back)
  const prevDepth = routeDepth(prevClean);
  const nextDepth = routeDepth(nextClean);
  if (nextDepth > prevDepth) return "page-enter-push";
  if (nextDepth < prevDepth) return "page-enter-pop";

  return "";
}

/**
 * Universal Route Change / Screen Transition Component:
 * Animates route navigations with directional GPU-composited transitions on mobile
 * (horizontal tab slides, detail push/pop, modal rise for /new) and automatic staggered
 * card entrance. Compatible with View Transitions API and prefers-reduced-motion.
 */
export function PageTransition({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  const pathname = normalizePathname(usePathname());
  const [navState, setNavState] = useState<{ prev: string | null; current: string }>({
    prev: null,
    current: pathname,
  });

  if (navState.current !== pathname) {
    setNavState({ prev: navState.current, current: pathname });
  }

  const directionClass = resolveRouteTransitionClass(navState.prev, navState.current);

  return (
    <div
      key={pathname}
      className={cn("page-enter min-w-0 flex-1", directionClass, className)}
      style={{
        viewTransitionName: "page-content",
      }}
    >
      {children}
    </div>
  );
}
