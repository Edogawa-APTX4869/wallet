"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { Capacitor } from "@capacitor/core";
import { App } from "@capacitor/app";
import { StatusBar, Style } from "@capacitor/status-bar";
import { SplashScreen } from "@capacitor/splash-screen";
import { Haptics, ImpactStyle, NotificationType } from "@capacitor/haptics";
import { useTheme } from "@/components/theme-provider";
import { globalEscapeStack } from "@/lib/use-escape-dismiss";

const ALLOWED_DEEP_LINK_PREFIXES = [
  "/",
  "/new",
  "/transactions",
  "/accounts",
  "/reports",
  "/exchange",
  "/budgets",
  "/categories",
  "/tags",
  "/piggy-banks",
  "/rules",
  "/settings",
];

/**
 * Parses an Android launcher shortcut, custom-scheme URL (`com.alqubaiti.wallet://app/...`),
 * or share-target URI into a safe internal Wallet route.
 */
export function resolveWalletDeepLink(rawUrl?: string | null): string | null {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = trimmed.startsWith("/")
      ? new URL(trimmed, "https://wallet.local")
      : new URL(trimmed);
  } catch {
    return null;
  }

  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  const isCustomScheme =
    scheme === "com.alqubaiti.wallet" || scheme === "wallet";
  const isHttpScheme = scheme === "https" || scheme === "http";
  if (!isCustomScheme && !isHttpScheme) return null;

  let pathname = parsed.pathname || "/";
  if (isCustomScheme && parsed.hostname && parsed.hostname !== "app") {
    pathname = `/${parsed.hostname}${pathname === "/" ? "" : pathname}`;
  }
  pathname = pathname.replace(/\/+$/, "") || "/";

  const isAllowed = ALLOWED_DEEP_LINK_PREFIXES.some((prefix) =>
    prefix === "/" ? pathname === "/" : pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
  if (!isAllowed) return null;

  const params = new URLSearchParams(parsed.search);
  const sharedText = params.get("sharedText")?.trim();
  if (sharedText && pathname === "/new") {
    params.delete("sharedText");
    if (!params.get("notes")) {
      params.set("notes", sharedText);
    }
    if (!params.get("description")) {
      const firstLine = sharedText.split(/\r?\n/)[0]?.trim().slice(0, 80) || "";
      if (firstLine) params.set("description", firstLine);
    }
    if (!params.get("amount")) {
      const amtMatch = sharedText.match(
        /(?:BHD|USD|EUR|GBP|SAR|AED|KWD|QAR|OMR|\$|€|£)\s*(\d+(?:[.,]\d{1,3})?)|(\d+\.\d{1,3})\s*(?:BHD|USD|EUR|GBP|SAR|AED|KWD|QAR|OMR)?/i,
      );
      const rawNum = (amtMatch?.[1] || amtMatch?.[2] || "").replace(/,/g, "");
      if (rawNum && Number(rawNum) > 0) {
        params.set("amount", rawNum);
      }
    }
  }

  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

/**
 * Returns true if the given pathname is one of the 5 primary bottom-navigation
 * screens where the mobile navigation bar is displayed on screen:
 * `/` (Home), `/accounts` (Accounts list), `/transactions` (Records),
 * `/reports` (Reports), `/budgets` (Budgets).
 *
 * Secondary / drill-down / overlay routes (`/new`, `/accounts/[id]`, `/rules`,
 * `/piggy-banks`, `/categories`, `/tags`, `/settings`) return false because
 * they overlay the main view without the bottom navigation bar.
 */
export function isMainBottomNavRoute(pathname: string): boolean {
  const clean = (pathname || "/").split("?")[0].replace(/\/+$/, "") || "/";
  return (
    clean === "/" ||
    clean === "/accounts" ||
    clean === "/transactions" ||
    clean === "/reports" ||
    clean === "/budgets"
  );
}

/**
 * Checks whether the mobile bottom navigation bar is currently visible in the DOM.
 * Falls back to `isMainBottomNavRoute(window.location.pathname)` if DOM measurement
 * is unavailable (e.g. unit test environment).
 */
export function isBottomNavVisibleOnScreen(pathname?: string): boolean {
  if (globalEscapeStack.getStackSize() > 0) {
    return false;
  }
  if (typeof document !== "undefined") {
    const navEl = document.querySelector<HTMLElement>('[data-mobile-bottom-nav="true"]');
    if (navEl) {
      if (navEl.getAttribute("data-nav-hidden") === "true" || navEl.hidden) {
        return false;
      }
      return true;
    }
  }
  const currentPath =
    pathname ?? (typeof window !== "undefined" ? window.location.pathname : "/");
  return isMainBottomNavRoute(currentPath);
}

/**
 * Core Android hardware back-button / back-swipe resolution logic.
 *
 * Rules:
 * 1. If any overlay layer (modal, sheet, drawer, speed-dial, picker, or nested detail layer)
 *    is open in `globalEscapeStack`, dismiss the topmost layer and stay in the app.
 * 2. If the bottom navigation bar is visible on screen (main bottom-nav view with no
 *    overlay open), ANY back swipe in Android quits/minimizes the program (`minimizeApp`)
 *    instead of going to the previously opened page!
 * 3. Otherwise, the user is inside an overlay route / sub-page where the bottom navigation
 *    bar is hidden (`/new`, `/accounts/[id]`, `/rules`, `/piggy-banks`, `/categories`,
 *    `/tags`, `/settings`), so swiping back returns to the main view.
 */
export function handleAndroidBackSwipe(options?: {
  pathname?: string;
  canGoBack?: boolean;
  onNavigateBack?: () => void;
  onMinimizeApp?: () => void;
}): "dismissed-overlay" | "minimized-app" | "navigated-back" {
  // Priority 1: Dismiss topmost open overlay, modal, sheet, or drawer
  const dismissedOverlay = globalEscapeStack.handleKeyDown("Escape");
  if (dismissedOverlay) {
    return "dismissed-overlay";
  }

  const path =
    options?.pathname ?? (typeof window !== "undefined" ? window.location.pathname : "/");

  // Priority 2: If the navigation bar is shown on screen -> quit/minimize the program!
  if (isBottomNavVisibleOnScreen(path)) {
    if (options?.onMinimizeApp) {
      options.onMinimizeApp();
    } else {
      App.minimizeApp().catch(() => {});
    }
    return "minimized-app";
  }

  // Priority 3: User is in an overlay route (no bottom navigation bar shown) -> return to main view
  if (options?.onNavigateBack) {
    options.onNavigateBack();
  } else if (typeof window !== "undefined") {
    if (options?.canGoBack || window.history.length > 1) {
      window.history.back();
    } else {
      window.location.replace("/");
    }
  }
  return "navigated-back";
}

/**
 * Triggers a light native haptic tap when running inside the Capacitor Android APK.
 * Safe no-op on desktop/mobile web browsers.
 */
export async function triggerNativeHaptic(style: ImpactStyle = ImpactStyle.Light): Promise<void> {
  if (typeof window === "undefined" || !Capacitor.isNativePlatform()) return;
  try {
    await Haptics.impact({ style });
  } catch {
    // Ignore on unsupported devices
  }
}

/**
 * Triggers a native notification haptic (Success, Warning, Error) inside the Capacitor APK.
 * Safe no-op on desktop/mobile web browsers.
 */
export async function triggerNativeNotification(
  type: NotificationType = NotificationType.Success,
): Promise<void> {
  if (typeof window === "undefined" || !Capacitor.isNativePlatform()) return;
  try {
    await Haptics.notification({ type });
  } catch {
    // Ignore on unsupported devices
  }
}

declare global {
  interface Window {
    __walletBack?: () => "handled" | "exit" | "back";
  }
}

/**
 * Bridges native Android capabilities (Status Bar theme sync, Hardware Back Button
 * LIFO modal/drawer dismissal, Launcher Shortcuts / Share Target deep-links, and Splash Screen).
 */
export function CapacitorBridge() {
  const { resolvedTheme } = useTheme();
  const router = useRouter();
  const handledLaunchUrlRef = useRef<string | null>(null);

  // Always expose window.__walletBack so the native Android WebView host (MainActivity)
  // can query the live React escape stack and navigation bar state on any origin.
  useEffect(() => {
    if (typeof window === "undefined") return;
    window.__walletBack = () => {
      if (typeof document !== "undefined" && document.querySelector('[data-testid="biometric-lock-screen"]')) {
        return "exit";
      }
      const cleanPath = (window.location.pathname || "/").split("?")[0].replace(/\/+$/, "") || "/";
      if (cleanPath === "/login") {
        return "exit";
      }
      const dismissedOverlay = globalEscapeStack.handleKeyDown("Escape");
      if (dismissedOverlay) {
        return "handled";
      }
      if (isBottomNavVisibleOnScreen(window.location.pathname)) {
        return "exit";
      }
      return "back";
    };
    return () => {
      delete window.__walletBack;
    };
  }, []);

  // 1. Sync native Android status bar with active light/dark theme
  useEffect(() => {
    if (typeof window === "undefined" || !Capacitor.isNativePlatform()) return;

    const isDark = resolvedTheme === "dark";
    const bgColor = isDark ? "#161821" : "#f8f9fc";
    const barStyle = isDark ? Style.Dark : Style.Light;

    StatusBar.setStyle({ style: barStyle }).catch(() => {});
    StatusBar.setBackgroundColor({ color: bgColor }).catch(() => {});
  }, [resolvedTheme]);

  // 2. Hide native splash screen after initial client hydration
  useEffect(() => {
    if (typeof window === "undefined" || !Capacitor.isNativePlatform()) return;
    SplashScreen.hide().catch(() => {});
  }, []);

  // 3. Wire Android hardware back button into the LIFO Escape stack & navigation bar rule
  useEffect(() => {
    if (typeof window === "undefined" || !Capacitor.isNativePlatform()) return;

    const listenerPromise = App.addListener("backButton", ({ canGoBack }) => {
      handleAndroidBackSwipe({ canGoBack });
    });

    return () => {
      listenerPromise.then((handle) => handle.remove()).catch(() => {});
    };
  }, []);

  // 4. Handle Android launcher shortcuts & incoming Share Sheet deep links
  useEffect(() => {
    if (typeof window === "undefined" || !Capacitor.isNativePlatform()) return;

    App.getLaunchUrl()
      .then((launch) => {
        if (!launch?.url || handledLaunchUrlRef.current === launch.url) return;
        handledLaunchUrlRef.current = launch.url;
        const route = resolveWalletDeepLink(launch.url);
        if (route) router.push(route);
      })
      .catch(() => {});

    const openListenerPromise = App.addListener("appUrlOpen", ({ url }) => {
      handledLaunchUrlRef.current = url;
      const route = resolveWalletDeepLink(url);
      if (route) router.push(route);
    });

    return () => {
      openListenerPromise.then((handle) => handle.remove()).catch(() => {});
    };
  }, [router]);

  return null;
}
