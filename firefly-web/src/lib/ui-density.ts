"use client";

import { useSyncExternalStore } from "react";

/** Global UI display density: comfortable (default) or compact (higher information density). */
export type UiDensity = "comfortable" | "compact";

const KEY = "wallet_ui_density";
const EVENT = "wallet-ui-density-change";

let cached: UiDensity | null = null;

export function getUiDensity(): UiDensity {
  if (cached !== null) return cached;
  try {
    if (typeof window === "undefined") {
      cached = "comfortable";
    } else {
      const raw = localStorage.getItem(KEY);
      cached = raw === "compact" ? "compact" : "comfortable";
    }
  } catch {
    cached = "comfortable";
  }
  return cached;
}

export function setUiDensity(density: UiDensity) {
  const next: UiDensity = density === "compact" ? "compact" : "comfortable";
  cached = next;
  try {
    localStorage.setItem(KEY, next);
    if (typeof document !== "undefined") {
      document.documentElement.dataset.density = next;
    }
    window.dispatchEvent(new Event(EVENT));
  } catch {
    // ignore in non-browser env
  }
}

export function subscribeUiDensity(cb: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(EVENT, cb);
  return () => window.removeEventListener(EVENT, cb);
}

export function useUiDensity(): UiDensity {
  return useSyncExternalStore(subscribeUiDensity, getUiDensity, () => "comfortable");
}

/** Resets in-memory cache (used by unit tests simulating a fresh app launch). */
export function resetUiDensityCacheForTests() {
  cached = null;
}
