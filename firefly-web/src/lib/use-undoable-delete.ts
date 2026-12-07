"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/firefly/api";
import { useToast } from "@/components/providers";

export interface UseUndoableDeleteOptions {
  /** Additional React Query keys to invalidate when a transaction deletion settles. */
  extraQueryKeys?: ReadonlyArray<readonly unknown[]>;
  /** Milliseconds to wait before sending the DELETE request (default: 5000). */
  delayMs?: number;
}

/**
 * Buffers transaction deletions behind a 5-second Undo toast before committing the
 * API delete request, flushing any pending deletions cleanly on unmount.
 */
export function useUndoableDeleteTransaction(options?: UseUndoableDeleteOptions) {
  const qc = useQueryClient();
  const toast = useToast();
  const delayMs = options?.delayMs ?? 5000;
  const extraKeysRef = useRef(options?.extraQueryKeys);
  useEffect(() => {
    extraKeysRef.current = options?.extraQueryKeys;
  }, [options?.extraQueryKeys]);

  const [pendingDeleteIds, setPendingDeleteIds] = useState<Set<string>>(() => new Set());
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const delMut = useMutation({
    mutationFn: (id: string) => api.deleteTransaction(id),
    onSuccess: (_res, id) => {
      setPendingDeleteIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      qc.invalidateQueries({ queryKey: ["transactions"] });
      qc.invalidateQueries({ queryKey: ["accounts"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
      qc.invalidateQueries({ queryKey: ["budgets"] });
      qc.invalidateQueries({ queryKey: ["budget-limits"] });
      qc.invalidateQueries({ queryKey: ["tags"] });
      qc.invalidateQueries({ queryKey: ["tags-list"] });
      for (const key of extraKeysRef.current ?? []) {
        qc.invalidateQueries({ queryKey: [...key] });
      }
    },
    onError: (e, id) => {
      setPendingDeleteIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      toast((e as Error).message || "Could not delete transaction", "error");
    },
  });

  const delMutateRef = useRef(delMut.mutate);
  useEffect(() => {
    delMutateRef.current = delMut.mutate;
  }, [delMut.mutate]);

  // Flush any pending un-undone deletions if user navigates away before the undo window expires
  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const [id, timer] of timers.entries()) {
        clearTimeout(timer);
        timers.delete(id);
        delMutateRef.current(id);
      }
    };
  }, []);

  const scheduleDelete = useCallback(
    (id: string) => {
      if (timersRef.current.has(id)) return;
      setPendingDeleteIds((prev) => new Set(prev).add(id));
      const timer = setTimeout(() => {
        timersRef.current.delete(id);
        delMutateRef.current(id);
      }, delayMs);
      timersRef.current.set(id, timer);
      toast("Transaction deleted", "info", {
        durationMs: delayMs,
        actionLabel: "Undo",
        onAction: () => {
          const activeTimer = timersRef.current.get(id);
          if (activeTimer) {
            clearTimeout(activeTimer);
            timersRef.current.delete(id);
            setPendingDeleteIds((prev) => {
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
            toast("Deletion undone", "success", { durationMs: 2500 });
          }
        },
      });
    },
    [delayMs, toast],
  );

  return {
    pendingDeleteIds,
    scheduleDelete,
    isDeleting: delMut.isPending,
  };
}
