"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import { CheckCircle2, Minus, Plus, Sparkles, Trash2 } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { PiggyBank, Resource } from "@/lib/firefly/types";
import { useAccounts } from "@/lib/hooks";
import { useOptionalUniversalFilter } from "@/lib/filter-context";
import { pushRecentAccountId, resolveDefaultAccountForList } from "@/lib/recent-selections";
import { computePiggyMilestones, computePiggyQuickPresets } from "@/lib/insights";
import { cn, formatDate, isoDate, parseAmount } from "@/lib/utils";
import { AccountPicker } from "@/components/account-picker";
import { ResourceIconBadge } from "@/components/resource-icon";
import { ConfirmSheet } from "@/components/action-sheets";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBox,
  Field,
  Input,
  Money,
  PageHeader,
  Progress,
  Skeleton,
} from "@/components/ui";
import { useToast } from "@/components/providers";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";

const STARTER_GOALS = [
  { name: "Emergency Fund", target: "1000" },
  { name: "Vacation", target: "500" },
  { name: "New Tech", target: "300" },
] as const;

export function PiggyBanksClient() {
  const qc = useQueryClient();
  const toast = useToast();
  const router = useRouter();
  const searchParams = useSearchParams();
  const filterCtx = useOptionalUniversalFilter();

  const piggyQ = useQuery({ queryKey: ["piggy-banks"], queryFn: api.piggyBanks });
  const accountsQ = useAccounts("all");

  const assetAccounts = (accountsQ.data ?? []).filter(
    (a) => a.attributes.type === "asset" && a.attributes.active !== false,
  );

  const createFromQuery = searchParams.get("create") === "1" || searchParams.get("create") === "true";
  const [showNew, setShowNew] = useState(false);
  const isNewOpen = showNew || createFromQuery;
  const handleCloseNew = () => {
    setShowNew(false);
    if (createFromQuery) {
      router.replace("/piggy-banks", { scroll: false });
    }
  };
  useEscapeDismiss(isNewOpen, handleCloseNew, "piggy-banks-new-form");
  const [name, setName] = useState("");
  const [accountId, setAccountId] = useState("");
  const [targetAmount, setTargetAmount] = useState("");
  const [currentAmount, setCurrentAmount] = useState("0");
  const [targetDate, setTargetDate] = useState("");
  const [adjustDelta, setAdjustDelta] = useState<Record<string, string>>({});
  const [pendingDelete, setPendingDelete] = useState<{ id: string; name: string } | null>(null);

  const defaultAccountId =
    accountId ||
    resolveDefaultAccountForList(assetAccounts, {
      filterSelectedIds: filterCtx?.selectedAccountIds,
    }) ||
    "";

  const createMut = useMutation({
    mutationFn: async () => {
      const target = parseAmount(targetAmount);
      const current = parseAmount(currentAmount) || "0";
      if (!name.trim() || !target || !defaultAccountId) {
        throw new Error("Enter a name, account, and target amount.");
      }
      return api.createPiggyBank({
        name: name.trim(),
        account_id: defaultAccountId,
        target_amount: target,
        current_amount: current,
        target_date: targetDate || undefined,
      });
    },
    onSuccess: () => {
      toast("Piggy bank created");
      handleCloseNew();
      setName("");
      setTargetAmount("");
      setCurrentAmount("0");
      setTargetDate("");
      qc.invalidateQueries({ queryKey: ["piggy-banks"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const adjustMut = useMutation({
    mutationFn: async ({
      p,
      sign,
      explicitAmount,
    }: {
      p: Resource<PiggyBank>;
      sign: 1 | -1;
      explicitAmount?: string;
    }) => {
      const raw = parseAmount(explicitAmount ?? adjustDelta[p.id] ?? "");
      if (!raw || new Decimal(raw).lte(0)) throw new Error("Enter an amount to add or remove.");
      const next = Decimal.max(
        0,
        new Decimal(p.attributes.current_amount || 0).plus(new Decimal(raw).mul(sign)),
      );
      return api.updatePiggyBank(p.id, {
        name: p.attributes.name,
        account_id: p.attributes.account_id,
        target_amount: p.attributes.target_amount || "0",
        current_amount: next.toFixed(p.attributes.currency_decimal_places ?? 2),
        target_date: p.attributes.target_date,
        notes: p.attributes.notes,
      });
    },
    onSuccess: (_res, { p, explicitAmount }) => {
      toast(`Updated ${p.attributes.name}`);
      if (!explicitAmount) {
        setAdjustDelta((d) => ({ ...d, [p.id]: "" }));
      }
      qc.invalidateQueries({ queryKey: ["piggy-banks"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const delMut = useMutation({
    mutationFn: (id: string) => api.deletePiggyBank(id),
    onSuccess: () => {
      toast("Piggy bank deleted", "info");
      qc.invalidateQueries({ queryKey: ["piggy-banks"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const items = piggyQ.data ?? [];

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Piggy Banks & Savings Goals"
        subtitle="Track savings goals attached to your asset accounts · Click any icon to customize"
        actions={
          <Button size="sm" onClick={() => (isNewOpen ? handleCloseNew() : setShowNew(true))}>
            <Plus className="size-4" aria-hidden /> New Piggy Bank
          </Button>
        }
      />

      {isNewOpen && (
        <div className="rounded-xl border border-border bg-surface p-3.5 sm:p-4 shadow-2xs">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createMut.mutate();
            }}
            className="grid gap-3 sm:grid-cols-4"
          >
            <Field label="Goal name">
              {(id) => (
                <Input
                  id={id}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Emergency Fund, New Car"
                  required
                />
              )}
            </Field>
            <AccountPicker
              label="Linked Asset Account"
              accounts={assetAccounts}
              value={defaultAccountId || null}
              onChange={(id) => {
                setAccountId(id);
                if (id) pushRecentAccountId(id);
              }}
            />
            <Field label="Target amount">
              {(id) => (
                <Input
                  id={id}
                  inputMode="decimal"
                  value={targetAmount}
                  onChange={(e) => setTargetAmount(e.target.value)}
                  placeholder="1000.000"
                  required
                />
              )}
            </Field>
            <Field label="Target date (optional)">
              {(id) => <Input id={id} type="date" value={targetDate} onChange={(e) => setTargetDate(e.target.value)} />}
            </Field>
            <div className="flex justify-end gap-2 sm:col-span-4">
              <Button type="button" variant="secondary" onClick={handleCloseNew}>
                Cancel
              </Button>
              <Button type="submit" loading={createMut.isPending}>
                Create Piggy Bank
              </Button>
            </div>
          </form>
        </div>
      )}

      <ErrorBox error={piggyQ.error} />

      {piggyQ.isLoading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
          <Skeleton className="h-48 rounded-2xl" />
          <Skeleton className="h-48 rounded-2xl" />
          <Skeleton className="h-48 rounded-2xl hidden lg:block" />
        </div>
      ) : items.length === 0 ? (
        <Card>
          <EmptyState title="No piggy banks yet">
            <p>Create a piggy bank to set aside savings inside your asset accounts.</p>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
              <Button size="sm" onClick={() => setShowNew(true)}>
                <Plus className="size-4" aria-hidden /> Create your first piggy bank
              </Button>
            </div>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
              <span className="text-xs text-muted">Or start from a template:</span>
              {STARTER_GOALS.map((goal) => (
                <button
                  key={goal.name}
                  type="button"
                  data-compact-control="true"
                  onClick={() => {
                    setName(goal.name);
                    setTargetAmount(goal.target);
                    setShowNew(true);
                  }}
                  className="rounded-full border border-border bg-surface-2 px-3 py-1 text-xs font-medium text-fg transition-colors hover:border-primary/40 hover:bg-primary-soft/20"
                >
                  + {goal.name}
                </button>
              ))}
            </div>
          </EmptyState>
        </Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
          {items.map((p) => {
            const a = p.attributes;
            const decimals = a.currency_decimal_places ?? 2;
            const summary = computePiggyMilestones(
              a.current_amount,
              a.target_amount,
              a.target_date,
              isoDate(),
            );
            const pct = Number(a.target_amount || 0) > 0 ? summary.pct : Number(a.percentage ?? 0);
            const presets = computePiggyQuickPresets(a.current_amount, a.target_amount, decimals);
            return (
              <Card key={p.id} className="flex flex-col gap-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <ResourceIconBadge entityType="piggy" entityId={p.id} defaultIcon="PiggyBank" />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h2 className="truncate font-semibold">{a.name}</h2>
                        <Badge tone={summary.isComplete || pct >= 100 ? "success" : "primary"}>
                          {summary.isComplete ? (
                            <span className="inline-flex items-center gap-1">
                              <Sparkles className="size-3" aria-hidden /> 100%
                            </span>
                          ) : (
                            `${pct}%`
                          )}
                        </Badge>
                      </div>
                      <p className="truncate text-xs text-muted">
                        {a.account_name ?? "Account"}
                        {a.target_date && ` · Target ${formatDate(a.target_date)}`}
                      </p>
                    </div>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => setPendingDelete({ id: p.id, name: a.name })}
                    aria-label={`Delete ${a.name}`}
                  >
                    <Trash2 className="size-4 text-danger" />
                  </Button>
                </div>

                <div className="flex items-baseline justify-between gap-2 text-sm">
                  <span className="font-bold">
                    <Money
                      amount={a.current_amount}
                      code={a.currency_code}
                      decimals={a.currency_decimal_places}
                      symbol={a.currency_symbol}
                    />
                  </span>
                  {a.target_amount && (
                    <span className="text-xs text-muted">
                      of{" "}
                      <Money
                        amount={a.target_amount}
                        code={a.currency_code}
                        decimals={a.currency_decimal_places}
                        symbol={a.currency_symbol}
                      />
                    </span>
                  )}
                </div>

                <Progress value={pct} tone={summary.isComplete || pct >= 100 ? "success" : "primary"} />

                {/* Progress Milestones Strip (25% / 50% / 75% / 100%) */}
                {Number(a.target_amount || 0) > 0 && (
                  <div className="flex flex-col gap-1">
                    <div className="grid grid-cols-4 gap-1" aria-label="Savings milestones">
                      {summary.milestones.map((m) => (
                        <span
                          key={m.threshold}
                          className={cn(
                            "inline-flex items-center justify-center gap-0.5 rounded-md border px-1.5 py-0.5 text-[10px] font-mono font-medium",
                            m.reached
                              ? "border-success/30 bg-success-soft text-success"
                              : "border-border bg-surface-2/60 text-muted",
                          )}
                        >
                          {m.reached && <CheckCircle2 className="size-2.5 shrink-0" aria-hidden />}
                          {m.threshold}%
                        </span>
                      ))}
                    </div>
                    {!summary.isComplete && summary.remaining.gt(0) && (
                      <p className="text-[11px] text-muted">
                        <Money
                          amount={summary.remaining.toFixed(decimals)}
                          code={a.currency_code}
                          decimals={decimals}
                          symbol={a.currency_symbol}
                        />{" "}
                        left
                        {summary.monthlyNeeded && (
                          <>
                            {" "}
                            · ~
                            <Money
                              amount={summary.monthlyNeeded.toFixed(decimals)}
                              code={a.currency_code}
                              decimals={decimals}
                              symbol={a.currency_symbol}
                            />
                            /mo to hit target
                          </>
                        )}
                      </p>
                    )}
                  </div>
                )}

                {/* 1-Tap Quick Top-Up Presets */}
                <div className="flex flex-wrap items-center gap-1.5" aria-label={`Quick top-up for ${a.name}`}>
                  {presets.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      data-compact-control="true"
                      disabled={adjustMut.isPending}
                      onClick={() =>
                        adjustMut.mutate({ p, sign: 1, explicitAmount: preset.amount })
                      }
                      className={cn(
                        "rounded-lg border px-2 py-1 text-[11px] font-mono font-semibold transition active:scale-95 disabled:opacity-50",
                        preset.isFillGoal
                          ? "border-success/40 bg-success-soft text-success hover:opacity-90"
                          : "border-border bg-surface-2 text-fg hover:border-primary/40 hover:bg-primary-soft hover:text-primary",
                      )}
                      title={`Add ${preset.amount} ${a.currency_code || ""} to ${a.name}`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!adjustMut.isPending) adjustMut.mutate({ p, sign: 1 });
                  }}
                  className="flex flex-wrap items-center gap-2 pt-1"
                >
                  <Input
                    inputMode="decimal"
                    value={adjustDelta[p.id] ?? ""}
                    onChange={(e) => setAdjustDelta((d) => ({ ...d, [p.id]: e.target.value }))}
                    placeholder={`Amount (${a.currency_code})`}
                    className="h-9 min-w-[120px] flex-1 text-base md:text-xs"
                  />
                  <Button
                    type="submit"
                    size="sm"
                    variant="secondary"
                    disabled={adjustMut.isPending}
                  >
                    <Plus className="size-3.5" aria-hidden /> Add
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => adjustMut.mutate({ p, sign: -1 })}
                    disabled={adjustMut.isPending}
                  >
                    <Minus className="size-3.5" aria-hidden /> Remove
                  </Button>
                </form>
              </Card>
            );
          })}
        </div>
      )}
      <ConfirmSheet
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => {
          if (!pendingDelete) return;
          delMut.mutate(pendingDelete.id, { onSettled: () => setPendingDelete(null) });
        }}
        title={`Delete “${pendingDelete?.name ?? "piggy bank"}”?`}
        description="This removes the savings goal. Your linked asset account balance will not be changed."
        confirmLabel="Delete goal"
        loading={delMut.isPending}
      />
    </div>
  );
}
