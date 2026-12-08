"use client";

import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Scale } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Account, Resource } from "@/lib/firefly/types";
import { buildReconciliationSplit, computeReconciliationDelta } from "@/lib/reconciliation";
import { cn, formatMoney, isoDate, parseAmount } from "@/lib/utils";
import { Button, Field, Input, ModalSheet } from "@/components/ui";
import { useToast } from "@/components/providers";

export interface ReconcileAccountModalProps {
  open: boolean;
  onClose: () => void;
  account: Resource<Account>;
}

export function ReconcileAccountModal({
  open,
  onClose,
  account,
}: ReconcileAccountModalProps) {
  const qc = useQueryClient();
  const toast = useToast();
  const a = account.attributes;
  const currencyCode = a.currency_code || "USD";
  const decimals = a.currency_decimal_places ?? 2;
  const currentBalance = a.current_balance || "0";

  const [targetInput, setTargetInput] = useState(() => currentBalance);
  const [dateIso, setDateIso] = useState(() => isoDate());
  const [notes, setNotes] = useState("");

  const parsedTarget = useMemo(() => {
    const clean = parseAmount(targetInput);
    return clean ?? null;
  }, [targetInput]);

  const deltaInfo = useMemo(() => {
    if (parsedTarget === null) return null;
    return computeReconciliationDelta(currentBalance, parsedTarget, decimals);
  }, [currentBalance, parsedTarget, decimals]);

  const reconcileMut = useMutation({
    mutationFn: async () => {
      if (parsedTarget === null) {
        throw new Error("Enter the actual balance from your bank statement.");
      }
      const split = buildReconciliationSplit({
        accountId: account.id,
        accountName: a.name,
        currencyCode,
        decimals,
        currentBalance,
        targetBalance: parsedTarget,
        dateIso,
        notes,
      });
      if (!split) {
        throw new Error("Account balance already matches the statement balance.");
      }
      return api.createTransaction([split]);
    },
    onSuccess: () => {
      toast(`Reconciled ${a.name} to ${formatMoney(parsedTarget || "0", currencyCode, decimals)}`, "success");
      qc.invalidateQueries({ queryKey: ["accounts"] });
      qc.invalidateQueries({ queryKey: ["account", account.id] });
      qc.invalidateQueries({ queryKey: ["account-tx", account.id] });
      qc.invalidateQueries({ queryKey: ["transactions"] });
      qc.invalidateQueries({ queryKey: ["reports"] });
      onClose();
    },
    onError: (err) => toast((err as Error).message, "error"),
  });

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      title={
        <div className="flex items-center gap-2">
          <Scale className="size-5 text-primary" aria-hidden />
          <span>Reconcile Balance · {a.name}</span>
        </div>
      }
      subtitle="Align Firefly III with your real bank statement using a native reconciliation adjustment"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!reconcileMut.isPending) reconcileMut.mutate();
        }}
        className="flex flex-col gap-4"
      >
        <div className="grid grid-cols-2 gap-3 rounded-xl border border-border bg-surface-2/50 p-3 text-xs">
          <div>
            <span className="block text-muted">Current Firefly Balance</span>
            <span className="mt-0.5 block font-mono text-sm font-bold text-fg">
              {formatMoney(currentBalance, currencyCode, decimals, a.currency_symbol)}
            </span>
          </div>
          <div className="text-right">
            <span className="block text-muted">Adjustment Needed</span>
            {deltaInfo ? (
              <span
                className={cn(
                  "mt-0.5 block font-mono text-sm font-bold",
                  deltaInfo.direction === "surplus"
                    ? "text-success"
                    : deltaInfo.direction === "shortfall"
                      ? "text-danger"
                      : "text-muted",
                )}
              >
                {deltaInfo.direction === "exact"
                  ? "Balanced (0)"
                  : `${deltaInfo.delta.gt(0) ? "+" : ""}${formatMoney(
                      deltaInfo.delta.toFixed(decimals),
                      currencyCode,
                      decimals,
                      a.currency_symbol,
                    )}`}
              </span>
            ) : (
              <span className="mt-0.5 block font-mono text-sm text-muted">—</span>
            )}
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={`Actual Statement Balance (${currencyCode})`}>
            {(id) => (
              <Input
                id={id}
                inputMode="decimal"
                value={targetInput}
                onChange={(e) => setTargetInput(e.target.value)}
                placeholder={currentBalance}
                required
                className="font-mono text-base sm:text-sm"
              />
            )}
          </Field>
          <Field label="Reconciliation Date">
            {(id) => (
              <Input
                id={id}
                type="date"
                value={dateIso}
                onChange={(e) => setDateIso(e.target.value)}
                required
                className="text-base sm:text-sm"
              />
            )}
          </Field>
        </div>

        <Field label="Notes (optional)">
          {(id) => (
            <Input
              id={id}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Monthly bank statement check"
              className="text-base sm:text-sm"
            />
          )}
        </Field>

        {deltaInfo?.direction === "exact" && (
          <div className="flex items-center gap-2 rounded-xl border border-success/35 bg-success-soft/30 px-3 py-2 text-xs text-success">
            <CheckCircle2 className="size-4 shrink-0" aria-hidden />
            <span>Your account already matches this balance — no adjustment needed.</span>
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            loading={reconcileMut.isPending}
            disabled={!deltaInfo || deltaInfo.direction === "exact"}
          >
            Post Reconciliation
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}
