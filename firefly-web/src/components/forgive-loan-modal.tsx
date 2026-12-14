"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import { HandHeart, Info } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Account, Category, Resource } from "@/lib/firefly/types";
import {
  appendAccountNote,
  buildForgiveLoanSplit,
  buildLiabilityUpdatePayload,
  getCurrencySettlementEpsilon,
  getLiabilityRemainingAmount,
  resolveLiabilityCategory,
  type LiabilityCategoryPrefs,
} from "@/lib/liability-actions";
import { cn, isoDate } from "@/lib/utils";
import { useToast } from "@/components/providers";
import { Button, ErrorBox, Field, Input, ModalSheet, Money } from "@/components/ui";

export function ForgiveLoanModal({
  open,
  account,
  onClose,
  liabilityPrefs,
  categories,
}: {
  open: boolean;
  account: Resource<Account> | null;
  onClose: () => void;
  liabilityPrefs?: Partial<LiabilityCategoryPrefs> | null;
  categories?: Array<Resource<Category>>;
}) {
  if (!open || !account) return null;

  return (
    <ForgiveLoanModalContent
      key={`${account.id}-${account.attributes.current_balance ?? "0"}`}
      open={open}
      account={account}
      onClose={onClose}
      liabilityPrefs={liabilityPrefs}
      categories={categories}
    />
  );
}

function ForgiveLoanModalContent({
  open,
  account,
  onClose,
  liabilityPrefs,
  categories,
}: {
  open: boolean;
  account: Resource<Account>;
  onClose: () => void;
  liabilityPrefs?: Partial<LiabilityCategoryPrefs> | null;
  categories?: Array<Resource<Category>>;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const a = account.attributes;
  const decimals = typeof a.currency_decimal_places === "number" ? a.currency_decimal_places : 2;
  const remaining = getLiabilityRemainingAmount(account);
  const epsilon = getCurrencySettlementEpsilon(decimals);
  const fullAmountStr = remaining.gt(0) ? remaining.toFixed(decimals) : "";

  const [mode, setMode] = useState<"full" | "partial">("full");
  const [amount, setAmount] = useState(fullAmountStr);
  const [date, setDate] = useState(() => isoDate());
  const [expenseAccount, setExpenseAccount] = useState("Loan Forgiveness");
  const [description, setDescription] = useState(`Loan Forgiven - ${a.name}`);
  const [reason, setReason] = useState("");
  const [closeAfter, setCloseAfter] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);

  const parsedAmount = (() => {
    try {
      const cleaned = amount.replace(/,/g, "").trim();
      if (!cleaned) return new Decimal(0);
      const d = new Decimal(cleaned);
      return d.isFinite() && d.gt(0) ? d : new Decimal(0);
    } catch {
      return new Decimal(0);
    }
  })();

  const remainingAfter = remaining.minus(parsedAmount);
  const settlesFully = remaining.gt(epsilon) && parsedAmount.gt(0) && remainingAfter.lte(epsilon);

  const handleModeChange = (nextMode: "full" | "partial") => {
    setMode(nextMode);
    setFormError(null);
    if (nextMode === "full") {
      setAmount(fullAmountStr);
      setCloseAfter(true);
    } else {
      setCloseAfter(false);
    }
  };

  const handleAmountChange = (val: string) => {
    setAmount(val);
    setFormError(null);
    try {
      const d = new Decimal(val.replace(/,/g, "").trim() || 0);
      if (d.isFinite() && remaining.gt(epsilon)) {
        const isFull = remaining.minus(d).lte(epsilon);
        setMode(isFull ? "full" : "partial");
        if (isFull) setCloseAfter(true);
      }
    } catch {
      // ignore partial numeric input while typing
    }
  };

  const forgiveMut = useMutation({
    mutationFn: async () => {
      if (parsedAmount.lte(0)) {
        throw new Error("Enter a valid positive amount to forgive.");
      }

      const categoryName = resolveLiabilityCategory({
        direction: "credit",
        action: "give",
        prefs: liabilityPrefs,
        categories,
      });

      const split = buildForgiveLoanSplit({
        account,
        amount: parsedAmount,
        date,
        expenseAccountName: expenseAccount,
        description,
        categoryName,
        notes: reason.trim()
          ? `Loan forgiven: ${reason.trim()}`
          : "Forgiven lent loan (written off without cash repayment)",
      });

      const txRes = await api.createTransaction([split]);
      const queuedOffline = Boolean((txRes as unknown as { __offlineQueued?: boolean })?.__offlineQueued);

      let closed = false;
      if (closeAfter && a.active !== false) {
        try {
          const noteSummary = `[${date}] Forgave ${parsedAmount.toFixed(decimals)} ${a.currency_code || ""}${
            reason.trim() ? ` — ${reason.trim()}` : ""
          }`.trim();
          await api.updateAccount(
            account.id,
            buildLiabilityUpdatePayload(account, {
              active: false,
              notes: appendAccountNote(a.notes, noteSummary),
            }),
          );
          closed = true;
        } catch {
          // Keep the forgiveness transaction even if closing failed
          closed = false;
        }
      }

      return { queuedOffline, closed };
    },
    onSuccess: ({ queuedOffline, closed }) => {
      if (queuedOffline) {
        toast("Forgiveness queued offline — will sync when online", "info");
      } else if (closed) {
        toast(`Loan forgiven — ${a.name} closed`, "success");
      } else {
        toast(
          `Forgave ${parsedAmount.toFixed(decimals)} ${a.currency_code || ""} on ${a.name}`,
          "success",
        );
      }
      qc.invalidateQueries({ queryKey: ["accounts"] });
      qc.invalidateQueries({ queryKey: ["account", account.id] });
      qc.invalidateQueries({ queryKey: ["transactions"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
      qc.invalidateQueries({ queryKey: ["summary"] });
      qc.invalidateQueries({ queryKey: ["account-transactions-30d", account.id] });
      onClose();
    },
    onError: (err) => {
      setFormError((err as Error).message || "Could not forgive loan.");
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (parsedAmount.lte(0)) {
      setFormError("Enter a valid positive amount to forgive.");
      return;
    }
    forgiveMut.mutate();
  };

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      title={
        <span className="inline-flex items-center gap-2">
          <HandHeart className="size-5 text-warning" aria-hidden />
          <span>Forgive lent loan</span>
        </span>
      }
      subtitle={`Write off money owed to you by ${a.name}`}
      maxWidth="max-w-lg"
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-2/60 px-3.5 py-2.5">
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Remaining owed to you
            </p>
            <p className="mt-0.5 text-lg font-bold tracking-tight text-fg">
              <Money
                amount={remaining.toFixed(decimals)}
                code={a.currency_code}
                decimals={decimals}
                symbol={a.currency_symbol}
              />
            </p>
          </div>

          <div className="flex items-center gap-1 rounded-xl border border-border bg-surface p-0.5 text-xs shrink-0">
            <button
              type="button"
              data-compact-control="true"
              onClick={() => handleModeChange("full")}
              className={cn(
                "rounded-lg px-2.5 py-1 font-semibold transition-colors cursor-pointer",
                mode === "full" ? "bg-warning/15 text-warning" : "text-muted hover:text-fg",
              )}
            >
              Full
            </button>
            <button
              type="button"
              data-compact-control="true"
              onClick={() => handleModeChange("partial")}
              className={cn(
                "rounded-lg px-2.5 py-1 font-semibold transition-colors cursor-pointer",
                mode === "partial" ? "bg-warning/15 text-warning" : "text-muted hover:text-fg",
              )}
            >
              Partial
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label={`Amount to forgive${a.currency_code ? ` (${a.currency_code})` : ""}`}>
            {(fieldId) => (
              <Input
                id={fieldId}
                type="text"
                inputMode="decimal"
                value={amount}
                onChange={(e) => handleAmountChange(e.target.value)}
                placeholder={fullAmountStr || "0.00"}
                className="text-base md:text-sm font-mono"
                required
              />
            )}
          </Field>

          <Field label="Date">
            {(fieldId) => (
              <Input
                id={fieldId}
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="text-base md:text-sm"
                required
              />
            )}
          </Field>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Write-off expense account">
            {(fieldId) => (
              <Input
                id={fieldId}
                type="text"
                value={expenseAccount}
                onChange={(e) => setExpenseAccount(e.target.value)}
                placeholder="Loan Forgiveness"
                className="text-base md:text-sm"
              />
            )}
          </Field>

          <Field label="Description">
            {(fieldId) => (
              <Input
                id={fieldId}
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={`Loan Forgiven - ${a.name}`}
                className="text-base md:text-sm"
              />
            )}
          </Field>
        </div>

        <Field label="Reason / note (optional)">
          {(fieldId) => (
            <Input
              id={fieldId}
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Gifted to family, waived remaining balance"
              className="text-base md:text-sm"
            />
          )}
        </Field>

        <label className="flex items-start gap-2.5 rounded-xl border border-border/80 bg-surface-2/40 px-3 py-2.5 text-sm cursor-pointer">
          <input
            type="checkbox"
            checked={closeAfter}
            onChange={(e) => setCloseAfter(e.target.checked)}
            className="mt-0.5 size-4 rounded border-border accent-primary"
          />
          <span className="flex flex-col">
            <span className="font-medium text-fg">Close this loan account automatically</span>
            <span className="text-xs text-muted">
              {settlesFully
                ? "Recommended — full remaining balance will be settled to 0."
                : "Marks the liability inactive so it is hidden from your active accounts."}
            </span>
          </span>
        </label>

        <div className="flex items-start gap-2 rounded-xl border border-border/60 bg-surface-2/30 px-3 py-2 text-xs text-muted">
          <Info className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden />
          <p>
            Records a write-off from <strong className="text-fg">{a.name}</strong> to{" "}
            <strong className="text-fg">{expenseAccount.trim() || "Loan Forgiveness"}</strong>. Your bank and
            cash account balances will not be changed.
          </p>
        </div>

        <ErrorBox error={formError} />

        <div className="flex items-center justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onClose} disabled={forgiveMut.isPending}>
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={forgiveMut.isPending || parsedAmount.lte(0)}
          >
            <HandHeart className="size-4" aria-hidden />
            {forgiveMut.isPending
              ? "Forgiving…"
              : closeAfter
                ? "Forgive & Close"
                : "Forgive amount"}
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}
