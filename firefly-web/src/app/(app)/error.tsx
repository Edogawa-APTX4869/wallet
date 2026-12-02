"use client";

import { useEffect } from "react";
import Link from "next/link";
import { AlertTriangle, Home, RotateCcw, Trash2 } from "lucide-react";
import { Button, Card } from "@/components/ui";

export default function AppErrorBoundary({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[Wallet AppErrorBoundary]", error);
  }, [error]);

  const handleResetUiCache = () => {
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (key && (key.startsWith("ff_") || key.startsWith("wallet_"))) {
          keysToRemove.push(key);
        }
      }
      for (const k of keysToRemove) {
        window.localStorage.removeItem(k);
      }
    } catch {
      // ignore storage errors
    }
    window.location.reload();
  };

  return (
    <div className="mx-auto flex min-h-[60dvh] w-full max-w-lg items-center justify-center px-4 py-8">
      <Card className="flex w-full flex-col items-center gap-4 p-6 text-center shadow-lg">
        <div className="flex size-12 items-center justify-center rounded-2xl bg-danger-soft text-danger">
          <AlertTriangle className="size-6" aria-hidden />
        </div>

        <div className="flex flex-col gap-1.5">
          <h1 className="text-lg font-bold text-fg">Something went wrong</h1>
          <p className="text-sm text-muted">
            This screen ran into an unexpected error. Your financial data in Firefly III is safe.
          </p>
          {error?.message && (
            <p className="mt-1 rounded-xl border border-border bg-surface-2/70 px-3 py-2 font-mono text-xs text-muted break-words">
              {error.message}
            </p>
          )}
        </div>

        <div className="flex w-full flex-wrap items-center justify-center gap-2 pt-1">
          <Button size="sm" onClick={reset}>
            <RotateCcw className="size-4" aria-hidden /> Try again
          </Button>
          <Link href="/">
            <Button size="sm" variant="secondary">
              <Home className="size-4" aria-hidden /> Dashboard
            </Button>
          </Link>
          <Button size="sm" variant="ghost" onClick={handleResetUiCache}>
            <Trash2 className="size-4" aria-hidden /> Reset UI cache
          </Button>
        </div>
      </Card>
    </div>
  );
}
