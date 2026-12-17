"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { FireflyError } from "@/lib/firefly/api";
import { OFFLINE_SYNCED_EVENT, startOfflineSyncMonitor } from "@/lib/offline-sync";
import { isNativeStandalone } from "@/lib/native-wallet";
import { cn } from "@/lib/utils";
import {
  findActiveDialogForm,
  requestFormSubmit,
  shouldSubmitFormOnCtrlEnter,
} from "@/lib/keyboard";
import { globalEscapeStack } from "@/lib/use-escape-dismiss";
import { ThemeProvider } from "@/components/theme-provider";
import { CapacitorBridge } from "@/components/capacitor-bridge";

export interface ToastOptions {
  actionLabel?: string;
  onAction?: () => void;
  durationMs?: number;
}

type Toast = {
  id: number;
  message: string;
  tone: "success" | "error" | "info";
  actionLabel?: string;
  onAction?: () => void;
};
const ToastCtx = createContext<
  (message: string, tone?: Toast["tone"], opts?: ToastOptions) => void
>(() => {});

export function useToast() {
  return useContext(ToastCtx);
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            networkMode: "always",
            staleTime: 60_000,
            gcTime: 30 * 60_000,
            refetchOnWindowFocus: false,
            retry: (count, err) =>
              !(err instanceof FireflyError && (err.status === 0 || err.status < 500)) && count < 2,
          },
          mutations: {
            networkMode: "always",
          },
        },
      }),
  );
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback(
    (message: string, tone: Toast["tone"] = "success", opts?: ToastOptions) => {
      const id = Date.now() + Math.random();
      setToasts((t) => [
        ...t,
        { id, message, tone, actionLabel: opts?.actionLabel, onAction: opts?.onAction },
      ]);
      setTimeout(
        () => setToasts((t) => t.filter((x) => x.id !== id)),
        opts?.durationMs ?? 4000,
      );
    },
    [],
  );

  // Register service worker for web/PWA offline shell/data cache + warm routes when online.
  // Standalone Capacitor APK already bundles static assets inside the APK itself.
  useEffect(() => {
    if (isNativeStandalone()) return;
    if (process.env.NODE_ENV === "production" && "serviceWorker" in navigator) {
      navigator.serviceWorker
        .register("/sw.js")
        .then((reg) => {
          const worker = reg.active || navigator.serviceWorker.controller;
          if (worker && navigator.onLine) {
            worker.postMessage({ type: "WARM_CACHE" });
          }
        })
        .catch(() => {});
    }
  }, []);

  // Global keyboard ergonomics:
  // 1) Ctrl/Cmd+Enter submits the active form or open modal dialog from anywhere (including textareas/selects).
  // 2) Escape when no modal/popover overlay is open blurs active form controls so single-key shortcuts resume.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (!e.defaultPrevented && shouldSubmitFormOnCtrlEnter(e)) {
        const targetEl = e.target as HTMLElement | null;
        const form = targetEl?.closest("form") ?? findActiveDialogForm(document);
        if (form && requestFormSubmit(form)) {
          e.preventDefault();
        }
        return;
      }

      if (e.key === "Escape" && !e.defaultPrevented && globalEscapeStack.getStackSize() === 0) {
        const active = document.activeElement as HTMLElement | null;
        if (active && active.matches("input, textarea, select")) {
          if (active instanceof HTMLInputElement && active.type === "search" && active.value.length > 0) {
            return;
          }
          active.blur();
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Start offline queue monitor, auto-validate auth on reconnect & refresh queries after sync.
  useEffect(() => {
    const stopMonitor = startOfflineSyncMonitor();
    const onSynced = (ev: Event) => {
      const detail = (ev as CustomEvent<{ synced?: number }>).detail;
      const n = detail?.synced ?? 0;
      if (n > 0) {
        push(`Synced ${n} offline change${n === 1 ? "" : "s"}`, "success");
        void client.invalidateQueries();
      }
    };
    window.addEventListener(OFFLINE_SYNCED_EVENT, onSynced);
    return () => {
      stopMonitor();
      window.removeEventListener(OFFLINE_SYNCED_EVENT, onSynced);
    };
  }, [client, push]);

  return (
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <CapacitorBridge />
        <ToastCtx.Provider value={push}>
          {children}
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none fixed inset-x-0 bottom-[calc(6rem+env(safe-area-inset-bottom))] z-50 flex flex-col items-center gap-2 px-4 md:bottom-6"
          >
            {toasts.map((t) => (
              <div
                key={t.id}
                className={cn(
                  "toast-slide-up pointer-events-auto flex items-center gap-3 rounded-xl px-4 py-3 text-sm font-medium shadow-lg",
                  t.tone === "success" && "bg-success text-white",
                  t.tone === "error" && "bg-danger text-white",
                  t.tone === "info" && "bg-fg text-bg",
                )}
              >
                <span>{t.message}</span>
                {t.actionLabel && t.onAction && (
                  <button
                    type="button"
                    data-compact-control="true"
                    onClick={() => {
                      t.onAction?.();
                      setToasts((list) => list.filter((x) => x.id !== t.id));
                    }}
                    className="rounded-lg bg-white/20 px-2.5 py-1 text-xs font-bold uppercase tracking-wide hover:bg-white/30 active:scale-95 transition"
                  >
                    {t.actionLabel}
                  </button>
                )}
              </div>
            ))}
          </div>
        </ToastCtx.Provider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
