"use client";

import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import { ArrowRight, CheckCircle2, Sparkles } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { BudgetRebalancePlan } from "@/lib/budget-analytics";
import { cn, formatMoney } from "@/lib/utils";
import { Badge, Button, ModalSheet } from "@/components/ui";
import { useToast } from "@/components/providers";

export interface BudgetRebalanceModalProps {
  open: boolean;
  onClose: () => void;
  plan: BudgetRebalancePlan;
  rangeStart: string;
  rangeEnd: string;
}

export function BudgetRebalanceModal({
  open,
  onClose,
  plan,
  rangeStart,
  rangeEnd,
}: BudgetRebalanceModalProps) {
  const qc = useQueryClient();
  const toast = useToast();
  const [disabledIds, setDisabledIds] = useState<Set<string>>(() => new Set());

  const selectedTransfers = useMemo(
    () => plan.transfers.filter((t) => !disabledIds.has(t.id)),
    [plan.transfers, disabledIds],
  );

  const applyMut = useMutation({
    mutationFn: async () => {
      if (selectedTransfers.length === 0) {
        throw new Error("Select at least one transfer to apply.");
      }

      // Accumulate net limit changes per budget in case one budget participates in multiple transfers
      const finalLimits = new Map<
        string,
        {
          budgetId: string;
          limitId: string | null;
          amount: Decimal;
          currencyCode: string;
          decimals: number;
        }
      >();

      for (const t of selectedTransfers) {
        const fromEntry = finalLimits.get(t.fromBudgetId) ?? {
          budgetId: t.fromBudgetId,
          limitId: t.fromLimitId,
          amount: t.fromOldLimit,
          currencyCode: t.currencyCode,
          decimals: t.decimals,
        };
        fromEntry.amount = Decimal.max(0, fromEntry.amount.minus(t.amount));
        finalLimits.set(t.fromBudgetId, fromEntry);

        const toEntry = finalLimits.get(t.toBudgetId) ?? {
          budgetId: t.toBudgetId,
          limitId: t.toLimitId,
          amount: t.toOldLimit,
          currencyCode: t.currencyCode,
          decimals: t.decimals,
        };
        toEntry.amount = toEntry.amount.plus(t.amount);
        finalLimits.set(t.toBudgetId, toEntry);
      }

      for (const entry of finalLimits.values()) {
        await api.upsertBudgetLimit({
          budgetId: entry.budgetId,
          limitId: entry.limitId,
          amount: entry.amount.toFixed(entry.decimals),
          start: rangeStart,
          end: rangeEnd,
          currency_code: entry.currencyCode,
        });
      }
    },
    onSuccess: () => {
      toast(
        `Applied ${selectedTransfers.length} budget rebalance transfer${selectedTransfers.length === 1 ? "" : "s"}`,
        "success",
      );
      qc.invalidateQueries({ queryKey: ["budgets"] });
      qc.invalidateQueries({ queryKey: ["budget-limits"] });
      qc.invalidateQueries({ queryKey: ["reports"] });
      onClose();
    },
    onError: (err) => toast((err as Error).message, "error"),
  });

  const toggleId = (id: string) => {
    setDisabledIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      title={
        <div className="flex items-center gap-2">
          <Sparkles className="size-5 text-primary" aria-hidden />
          <span>Smart Budget Rebalance</span>
        </div>
      }
      subtitle="Move unused limits from under-spent budgets to cover overspent ones in one click"
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/25 bg-primary-soft/20 px-3.5 py-2.5 text-xs">
          <span>
            Covering <strong>{plan.overspentCount}</strong> overspent budget
            {plan.overspentCount === 1 ? "" : "s"} with{" "}
            <strong>{selectedTransfers.length}</strong> limit transfer
            {selectedTransfers.length === 1 ? "" : "s"}
          </span>
          {plan.remainingDeficit.gt(0) ? (
            <Badge tone="warning" className="text-[11px]">
              Partial cover (some shortfall remains)
            </Badge>
          ) : (
            <Badge tone="success" className="text-[11px]">
              <CheckCircle2 className="size-3" aria-hidden />
              <span>100% deficit covered</span>
            </Badge>
          )}
        </div>

        <div className="flex max-h-72 flex-col gap-2 overflow-y-auto">
          {plan.transfers.map((t) => {
            const checked = !disabledIds.has(t.id);
            return (
              <label
                key={t.id}
                className={cn(
                  "flex items-center justify-between gap-3 rounded-xl border p-3 text-xs transition cursor-pointer",
                  checked
                    ? "border-border bg-surface-2/50 hover:border-primary/40"
                    : "border-border/50 bg-surface-2/20 opacity-55",
                )}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleId(t.id)}
                    className="size-4 shrink-0 rounded border-border accent-primary"
                  />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5 font-semibold text-fg">
                      <span className="truncate">{t.fromBudgetName}</span>
                      <ArrowRight className="size-3.5 shrink-0 text-primary" aria-hidden />
                      <span className="truncate">{t.toBudgetName}</span>
                    </div>
                    <p className="mt-0.5 font-mono text-[11px] text-muted">
                      Donor: {formatMoney(t.fromOldLimit.toFixed(t.decimals), t.currencyCode, t.decimals)} →{" "}
                      {formatMoney(t.fromNewLimit.toFixed(t.decimals), t.currencyCode, t.decimals)}
                    </p>
                  </div>
                </div>
                <span className="shrink-0 font-mono text-sm font-bold text-primary">
                  {formatMoney(t.amount.toFixed(t.decimals), t.currencyCode, t.decimals)}
                </span>
              </label>
            );
          })}
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            loading={applyMut.isPending}
            disabled={selectedTransfers.length === 0}
            onClick={() => applyMut.mutate()}
          >
            Apply {selectedTransfers.length} Transfer{selectedTransfers.length === 1 ? "" : "s"}
          </Button>
        </div>
      </div>
    </ModalSheet>
  );
}
