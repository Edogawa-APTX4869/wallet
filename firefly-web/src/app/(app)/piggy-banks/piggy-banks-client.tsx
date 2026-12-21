"use client";

import { useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import {
  AlertTriangle,
  CheckCircle2,
  Minus,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  Wand2,
} from "lucide-react";
import { adjustPiggyAccountsAmount, api } from "@/lib/firefly/api";
import type { PiggyBank, Resource } from "@/lib/firefly/types";
import { useAccounts, usePrimaryCurrency, useRatesToPrimary } from "@/lib/hooks";
import { useOptionalUniversalFilter } from "@/lib/filter-context";
import { pushRecentAccountId, resolveDefaultAccountForList } from "@/lib/recent-selections";
import {
  computePiggyAutoDistribution,
  computePiggyMilestones,
  computePiggyPortfolioSummary,
  computePiggyQuickPresets,
} from "@/lib/insights";
import { cn, formatDate, formatMoney, isoDate, parseAmount } from "@/lib/utils";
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
  ModalSheet,
  Money,
  PageHeader,
  Progress,
  Select,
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
  const todayIso = useMemo(() => isoDate(), []);

  const piggyQ = useQuery({ queryKey: ["piggy-banks"], queryFn: api.piggyBanks });
  const accountsQ = useAccounts("all");
  const primaryQ = usePrimaryCurrency();

  const assetAccounts = useMemo(
    () =>
      (accountsQ.data ?? []).filter(
        (a) => a.attributes.type === "asset" && a.attributes.active !== false,
      ),
    [accountsQ.data],
  );

  const items = useMemo(() => piggyQ.data ?? [], [piggyQ.data]);
  const primaryCode = primaryQ.data?.code || assetAccounts[0]?.attributes.currency_code || "USD";
  const primaryDecimals = primaryQ.data?.decimal_places ?? 2;

  const currencyCodes = useMemo(() => {
    const s = new Set<string>([primaryCode]);
    for (const p of items) {
      if (p.attributes.currency_code) s.add(p.attributes.currency_code.toUpperCase());
    }
    for (const a of assetAccounts) {
      if (a.attributes.currency_code) s.add(a.attributes.currency_code.toUpperCase());
    }
    return [...s];
  }, [items, assetAccounts, primaryCode]);

  const ratesQ = useRatesToPrimary(currencyCodes, todayIso);
  const toPrimary = useMemo(
    () => (amt: string | number | Decimal, code?: string | null): Decimal => {
      const d = new Decimal(amt || 0);
      const clean = (code || "").trim().toUpperCase();
      if (!clean || clean === primaryCode.toUpperCase()) return d;
      const r = ratesQ.data?.[clean];
      return r ? d.mul(r.rate) : d;
    },
    [primaryCode, ratesQ.data],
  );

  const portfolio = useMemo(
    () =>
      computePiggyPortfolioSummary({
        piggies: items,
        accounts: assetAccounts,
        toPrimary,
      }),
    [items, assetAccounts, toPrimary],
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

  // New goal form state
  const [name, setName] = useState("");
  const [accountId, setAccountId] = useState("");
  const [extraAccountIds, setExtraAccountIds] = useState<string[]>([]);
  const [targetAmount, setTargetAmount] = useState("");
  const [currentAmount, setCurrentAmount] = useState("0");
  const [targetDate, setTargetDate] = useState("");
  const [adjustDelta, setAdjustDelta] = useState<Record<string, string>>({});
  const [pendingDelete, setPendingDelete] = useState<{ id: string; name: string } | null>(null);

  // Edit goal modal state (multi-account map: accountId -> saved amount string)
  const [editingGoal, setEditingGoal] = useState<Resource<PiggyBank> | null>(null);
  const [editName, setEditName] = useState("");
  const [editAccounts, setEditAccounts] = useState<Record<string, string>>({});
  const [editTarget, setEditTarget] = useState("");
  const [editTargetDate, setEditTargetDate] = useState("");
  const [editNotes, setEditNotes] = useState("");

  // Auto-Distribute Surplus modal state
  const [distributeOpen, setDistributeOpen] = useState(false);
  const [distAmount, setDistAmount] = useState("");
  const [distMode, setDistMode] = useState<"proportional" | "equal">("proportional");
  const [distCurrency, setDistCurrency] = useState("");

  const availableGoalCurrencies = useMemo(() => {
    const s = new Set<string>();
    for (const p of items) {
      if (p.attributes.currency_code) s.add(p.attributes.currency_code.toUpperCase());
    }
    return s.size > 0 ? [...s] : [primaryCode.toUpperCase()];
  }, [items, primaryCode]);

  const effectiveDistCurrency = distCurrency || availableGoalCurrencies[0] || primaryCode.toUpperCase();

  const distPlan = useMemo(() => {
    const parsed = parseAmount(distAmount);
    if (!parsed) return null;
    return computePiggyAutoDistribution({
      piggies: items,
      surplusAmount: parsed,
      mode: distMode,
      currencyCode: effectiveDistCurrency,
    });
  }, [items, distAmount, distMode, effectiveDistCurrency]);

  const accountBalances = useMemo(() => {
    const map: Record<string, number> = {};
    for (const a of assetAccounts) {
      map[String(a.id)] = Number(a.attributes.current_balance ?? 0) || 0;
    }
    return map;
  }, [assetAccounts]);

  const openEditGoal = (p: Resource<PiggyBank>) => {
    setEditingGoal(p);
    setEditName(p.attributes.name || "");
    const nextAccs: Record<string, string> = {};
    if (Array.isArray(p.attributes.accounts) && p.attributes.accounts.length > 0) {
      for (const acc of p.attributes.accounts) {
        const aid = String(acc.account_id || acc.id || "");
        if (aid) nextAccs[aid] = String(acc.current_amount ?? "0");
      }
    } else if (p.attributes.account_id) {
      nextAccs[String(p.attributes.account_id)] = String(p.attributes.current_amount || "0");
    }
    setEditAccounts(nextAccs);
    setEditTarget(p.attributes.target_amount || "");
    setEditTargetDate((p.attributes.target_date || "").slice(0, 10));
    setEditNotes(p.attributes.notes || "");
  };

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
      const chosenAcc = assetAccounts.find((a) => a.id === String(defaultAccountId));
      const curCode = chosenAcc?.attributes.currency_code || undefined;
      const linkedIds = [
        String(defaultAccountId),
        ...extraAccountIds.filter((id) => {
          if (id === String(defaultAccountId)) return false;
          const acc = assetAccounts.find((a) => a.id === id);
          return !curCode || acc?.attributes.currency_code === curCode;
        }),
      ];
      return api.createPiggyBank({
        name: name.trim(),
        account_id: defaultAccountId,
        accounts: linkedIds.map((id, idx) => ({
          account_id: id,
          current_amount: idx === 0 ? current : "0",
        })),
        target_amount: target,
        current_amount: current,
        currency_code: curCode,
        target_date: targetDate || undefined,
      });
    },
    onSuccess: () => {
      toast("Piggy bank created");
      handleCloseNew();
      setName("");
      setExtraAccountIds([]);
      setTargetAmount("");
      setCurrentAmount("0");
      setTargetDate("");
      qc.invalidateQueries({ queryKey: ["piggy-banks"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const editMut = useMutation({
    mutationFn: async () => {
      if (!editingGoal) return;
      const target = parseAmount(editTarget);
      const linkedEntries = Object.entries(editAccounts);
      if (!editName.trim() || !target || linkedEntries.length === 0) {
        throw new Error("Enter a goal name, target amount, and select at least one asset account.");
      }
      const decimals = editingGoal.attributes.currency_decimal_places ?? 2;
      const accountsPayload = linkedEntries.map(([aid, rawAmt]) => {
        const acc = assetAccounts.find((a) => a.id === aid);
        const parsedAmt = parseAmount(rawAmt) || "0";
        return {
          account_id: aid,
          ...(acc?.attributes.name ? { name: acc.attributes.name } : {}),
          current_amount: new Decimal(parsedAmt).toFixed(decimals),
        };
      });
      const totalSaved = accountsPayload
        .reduce((sum, a) => sum.plus(new Decimal(a.current_amount || 0)), new Decimal(0))
        .toFixed(decimals);
      const firstAcc = assetAccounts.find((a) => a.id === accountsPayload[0]?.account_id);
      return api.updatePiggyBank(editingGoal.id, {
        name: editName.trim(),
        account_id: accountsPayload[0]?.account_id,
        accounts: accountsPayload,
        target_amount: target,
        current_amount: totalSaved,
        currency_code:
          editingGoal.attributes.currency_code || firstAcc?.attributes.currency_code || undefined,
        target_date: editTargetDate || null,
        notes: editNotes.trim() || null,
      });
    },
    onSuccess: () => {
      toast(`Updated ${editName.trim()}`, "success");
      setEditingGoal(null);
      qc.invalidateQueries({ queryKey: ["piggy-banks"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const distributeMut = useMutation({
    mutationFn: async () => {
      if (!distPlan || distPlan.items.length === 0) {
        throw new Error("Enter a positive surplus amount for incomplete goals.");
      }
      for (const entry of distPlan.items) {
        const goal = items.find((p) => p.id === entry.piggyId);
        if (!goal) continue;
        const linkedAccId = goal.attributes.account_id || defaultAccountId;
        const baseAccounts =
          goal.attributes.accounts && goal.attributes.accounts.length > 0
            ? goal.attributes.accounts
            : linkedAccId
              ? [{ account_id: linkedAccId, current_amount: goal.attributes.current_amount || "0" }]
              : [];
        const deltaNum = entry.newCurrentAmount
          .minus(new Decimal(goal.attributes.current_amount || 0))
          .toNumber();
        const updatedAccounts = adjustPiggyAccountsAmount(
          baseAccounts,
          deltaNum,
          entry.decimals,
          accountBalances,
        );
        await api.updatePiggyBank(goal.id, {
          name: goal.attributes.name,
          account_id: updatedAccounts[0]?.account_id || linkedAccId,
          accounts: updatedAccounts,
          target_amount: goal.attributes.target_amount || "0",
          current_amount: entry.newCurrentAmount.toFixed(entry.decimals),
          currency_code: goal.attributes.currency_code || undefined,
          target_date: goal.attributes.target_date,
          notes: goal.attributes.notes,
        });
      }
      return distPlan.items.length;
    },
    onSuccess: (count) => {
      toast(`Distributed surplus across ${count} savings goal${count === 1 ? "" : "s"}`, "success");
      setDistributeOpen(false);
      setDistAmount("");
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
      const linkedAccId = p.attributes.account_id || defaultAccountId;
      const baseAccounts =
        p.attributes.accounts && p.attributes.accounts.length > 0
          ? p.attributes.accounts
          : linkedAccId
            ? [{ account_id: linkedAccId, current_amount: p.attributes.current_amount || "0" }]
            : [];
      if (baseAccounts.length === 0) {
        throw new Error("Link an asset account first (tap the pencil icon to edit this goal).");
      }
      const decimals = p.attributes.currency_decimal_places ?? 2;
      const deltaDec = new Decimal(raw).mul(sign);
      const updatedAccounts = adjustPiggyAccountsAmount(
        baseAccounts,
        deltaDec.toNumber(),
        decimals,
        accountBalances,
      );
      const nextTotal = updatedAccounts
        .reduce((sum, a) => sum.plus(new Decimal(a.current_amount || 0)), new Decimal(0))
        .toFixed(decimals);
      return api.updatePiggyBank(p.id, {
        name: p.attributes.name,
        account_id: updatedAccounts[0]?.account_id || linkedAccId,
        accounts: updatedAccounts,
        target_amount: p.attributes.target_amount || "0",
        current_amount: nextTotal,
        currency_code: p.attributes.currency_code || undefined,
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

  const hasIncompleteGoals = items.some((p) =>
    new Decimal(p.attributes.target_amount || 0).gt(new Decimal(p.attributes.current_amount || 0)),
  );

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Piggy Banks & Savings Goals"
        subtitle="Track savings goals attached to your asset accounts · Click any icon to customize"
        actions={
          <div
            className={cn(
              "grid w-full gap-2 sm:flex sm:w-auto sm:items-center",
              hasIncompleteGoals ? "grid-cols-2" : "grid-cols-1",
            )}
          >
            {hasIncompleteGoals && (
              <Button
                size="sm"
                variant="secondary"
                data-compact-control="true"
                className="h-9 min-h-0 w-full sm:w-auto"
                onClick={() => setDistributeOpen(true)}
              >
                <Wand2 className="size-4 shrink-0" aria-hidden /> <span className="truncate">Auto-Distribute</span>
              </Button>
            )}
            <Button
              size="sm"
              data-compact-control="true"
              className="h-9 min-h-0 w-full sm:w-auto"
              onClick={() => (isNewOpen ? handleCloseNew() : setShowNew(true))}
            >
              <Plus className="size-4 shrink-0" aria-hidden /> <span className="truncate">New Piggy Bank</span>
            </Button>
          </div>
        }
      />

      {/* Portfolio Summary KPI Strip */}
      {items.length > 0 && (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <Card className="flex min-w-0 flex-col gap-1 border-l-4 border-l-primary p-3 sm:p-4">
            <span className="truncate text-[11px] font-medium text-muted">Total Saved</span>
            <span className="truncate font-mono text-base font-bold text-fg sm:text-xl">
              {formatMoney(portfolio.totalSavedPrimary.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
            </span>
            <span className="truncate text-[11px] text-muted">{portfolio.activeGoalCount} active goal{portfolio.activeGoalCount === 1 ? "" : "s"}</span>
          </Card>

          <Card className="flex min-w-0 flex-col gap-1 border-l-4 border-l-success p-3 sm:p-4">
            <span className="truncate text-[11px] font-medium text-muted">Overall Progress</span>
            <span className="truncate font-mono text-base font-bold text-success sm:text-xl">
              {portfolio.overallPct}%
            </span>
            <span className="truncate text-[11px] text-muted">
              {portfolio.completedCount}/{portfolio.activeGoalCount} completed
            </span>
          </Card>

          <Card className="flex min-w-0 flex-col gap-1 border-l-4 border-l-amber-500 p-3 sm:p-4">
            <span className="truncate text-[11px] font-medium text-muted">Remaining to Target</span>
            <span className="truncate font-mono text-base font-bold text-fg sm:text-xl">
              {formatMoney(portfolio.totalRemainingPrimary.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
            </span>
            <span className="truncate text-[11px] text-muted">
              of {formatMoney(portfolio.totalTargetPrimary.toFixed(0), primaryCode, 0)} goal total
            </span>
          </Card>

          <Card className="flex min-w-0 flex-col gap-1 border-l-4 border-l-emerald-500 p-3 sm:p-4">
            <span className="truncate text-[11px] font-medium text-muted">Account Coverage</span>
            <span
              className={cn(
                "truncate font-mono text-base font-bold sm:text-xl",
                portfolio.overAllocatedAccounts.length > 0 ? "text-danger" : "text-success",
              )}
            >
              {portfolio.overAllocatedAccounts.length > 0
                ? `${portfolio.overAllocatedAccounts.length} over`
                : "Healthy"}
            </span>
            <span className="truncate text-[11px] text-muted">
              {portfolio.overAllocatedAccounts.length > 0
                ? "Goals exceed account cash"
                : "All goals backed by cash"}
            </span>
          </Card>
        </div>
      )}

      {/* Over-Allocation Warning Banner */}
      {portfolio.overAllocatedAccounts.length > 0 && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 rounded-2xl border border-danger/35 bg-danger-soft/35 px-4 py-2.5 text-xs text-fg"
        >
          <AlertTriangle className="size-4 shrink-0 text-danger" aria-hidden />
          <span>
            <strong>Over-allocated savings account:</strong>{" "}
            {portfolio.overAllocatedAccounts.map((acc) => (
              <span key={acc.accountId} className="mr-2">
                {acc.accountName} goals exceed balance by{" "}
                <strong className="font-mono text-danger">
                  {formatMoney(acc.freeBalance.abs().toFixed(acc.decimals), acc.currencyCode, acc.decimals)}
                </strong>
              </span>
            ))}
          </span>
        </div>
      )}

      {isNewOpen && (
        <div className="rounded-xl border border-border bg-surface p-3.5 shadow-2xs sm:p-4">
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
              label="Linked asset account"
              accounts={assetAccounts}
              value={defaultAccountId}
              onChange={(val) => {
                setAccountId(val);
                pushRecentAccountId(val);
              }}
              placeholder="Select asset account"
            />
            <Field label="Target amount">
              {(id) => (
                <Input
                  id={id}
                  inputMode="decimal"
                  value={targetAmount}
                  onChange={(e) => setTargetAmount(e.target.value)}
                  placeholder="1000"
                  required
                />
              )}
            </Field>
            <Field label="Starting saved">
              {(id) => (
                <Input
                  id={id}
                  inputMode="decimal"
                  value={currentAmount}
                  onChange={(e) => setCurrentAmount(e.target.value)}
                  placeholder="0"
                />
              )}
            </Field>
            <Field label="Target date (optional)">
              {(id) => (
                <Input
                  id={id}
                  type="date"
                  value={targetDate}
                  onChange={(e) => setTargetDate(e.target.value)}
                />
              )}
            </Field>
            {(() => {
              const primaryAcc = assetAccounts.find((a) => a.id === String(defaultAccountId));
              const cur = primaryAcc?.attributes.currency_code;
              const peers = assetAccounts.filter(
                (a) => a.id !== String(defaultAccountId) && (!cur || a.attributes.currency_code === cur),
              );
              if (peers.length === 0) return null;
              return (
                <div className="flex flex-wrap items-center gap-1.5 text-xs sm:col-span-4">
                  <span className="text-muted">Also link ({cur || "same currency"}):</span>
                  {peers.map((acc) => {
                    const checked = extraAccountIds.includes(acc.id);
                    return (
                      <button
                        key={acc.id}
                        type="button"
                        data-compact-control="true"
                        onClick={() =>
                          setExtraAccountIds((prev) =>
                            checked ? prev.filter((id) => id !== acc.id) : [...prev, acc.id],
                          )
                        }
                        className={cn(
                          "rounded-full border px-2.5 py-1 text-xs font-medium transition",
                          checked
                            ? "border-primary bg-primary-soft text-primary"
                            : "border-border bg-surface hover:bg-surface-2",
                        )}
                      >
                        {checked ? "✓ " : "+ "}
                        {acc.attributes.name}
                      </button>
                    );
                  })}
                </div>
              );
            })()}
            <div className="flex items-end gap-2 sm:col-span-3 sm:justify-end">
              <Button type="button" variant="secondary" className="flex-1 sm:flex-none" onClick={handleCloseNew}>
                Cancel
              </Button>
              <Button type="submit" className="flex-1 sm:flex-none" loading={createMut.isPending}>
                Create goal
              </Button>
            </div>
          </form>
        </div>
      )}

      <ErrorBox error={piggyQ.error} />

      {piggyQ.isLoading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-44 rounded-2xl" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <Card>
          <EmptyState title="No piggy banks yet">
            <p>Create savings goals to set aside money inside any asset account.</p>
            <div className="flex flex-wrap justify-center gap-2 pt-2">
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
                  className="rounded-xl border border-border bg-surface-2 px-3 py-1.5 text-xs font-medium text-fg transition hover:border-primary/40 hover:bg-primary-soft hover:text-primary"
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
              todayIso,
            );
            const pct = Number(a.target_amount || 0) > 0 ? summary.pct : Number(a.percentage ?? 0);
            const presets = computePiggyQuickPresets(a.current_amount, a.target_amount, decimals);
            const accAlloc = a.account_id ? portfolio.allocationByAccountId[String(a.account_id)] : undefined;

            return (
              <Card key={p.id} className="flex flex-col gap-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <ResourceIconBadge entityType="piggy" entityId={p.id} defaultIcon="PiggyBank" />
                    <div className="min-w-0 flex-1">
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
                        {a.account_name ||
                          assetAccounts.find((x) => x.id === String(a.account_id))?.attributes.name ||
                          "No linked account"}
                        {a.target_date && ` · Target ${formatDate(a.target_date)}`}
                      </p>
                      {accAlloc && (
                        <p
                          className={cn(
                            "truncate text-[11px]",
                            accAlloc.isOverAllocated ? "font-medium text-danger" : "text-muted",
                          )}
                        >
                          {accAlloc.isOverAllocated
                            ? `Over-allocated by ${formatMoney(accAlloc.freeBalance.abs().toFixed(accAlloc.decimals), accAlloc.currencyCode, accAlloc.decimals)}`
                            : `Free in account: ${formatMoney(accAlloc.freeBalance.toFixed(accAlloc.decimals), accAlloc.currencyCode, accAlloc.decimals)}`}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      data-compact-control="true"
                      onClick={() => openEditGoal(p)}
                      aria-label={`Edit ${a.name}`}
                      title={`Edit ${a.name}`}
                      className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                    >
                      <Pencil className="size-3.5" aria-hidden />
                    </button>
                    <button
                      type="button"
                      data-compact-control="true"
                      onClick={() => setPendingDelete({ id: p.id, name: a.name })}
                      aria-label={`Delete ${a.name}`}
                      className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30"
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                    </button>
                  </div>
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

                <Progress value={pct} tone="success" />

                {/* Progress Milestones Strip (25% / 50% / 75% / 100%) */}
                {Number(a.target_amount || 0) > 0 && (
                  <div className="flex flex-col gap-1">
                    <div className="grid grid-cols-4 gap-1" aria-label="Savings milestones">
                      {summary.milestones.map((m) => (
                        <span
                          key={m.threshold}
                          className={cn(
                            "inline-flex items-center justify-center gap-0.5 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-medium",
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
                        "rounded-lg border px-2 py-1 font-mono text-[11px] font-semibold transition active:scale-95 disabled:opacity-50",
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
                  className="flex items-center gap-1.5 pt-1"
                >
                  <Input
                    inputMode="decimal"
                    value={adjustDelta[p.id] ?? ""}
                    onChange={(e) => setAdjustDelta((d) => ({ ...d, [p.id]: e.target.value }))}
                    placeholder={`Amount (${a.currency_code})`}
                    className="h-9 min-w-0 flex-1 text-base md:text-xs"
                  />
                  <button
                    type="submit"
                    data-compact-control="true"
                    disabled={adjustMut.isPending}
                    className="inline-flex h-9 shrink-0 items-center gap-1 rounded-lg border border-border/80 bg-surface-2 px-2.5 text-xs font-semibold text-fg transition-colors hover:bg-surface-3 disabled:opacity-50"
                  >
                    <Plus className="size-3.5" aria-hidden />
                    <span>Add</span>
                  </button>
                  <button
                    type="button"
                    data-compact-control="true"
                    onClick={() => adjustMut.mutate({ p, sign: -1 })}
                    disabled={adjustMut.isPending}
                    aria-label={`Remove from ${a.name}`}
                    className="inline-flex h-9 shrink-0 items-center gap-1 rounded-lg border border-border/70 bg-surface px-2.5 text-xs font-medium text-muted transition-colors hover:border-danger/40 hover:text-danger disabled:opacity-50"
                  >
                    <Minus className="size-3.5" aria-hidden />
                    <span className="hidden sm:inline">Remove</span>
                  </button>
                </form>
              </Card>
            );
          })}
        </div>
      )}

      {/* Edit Goal Modal */}
      <ModalSheet
        open={editingGoal !== null}
        onClose={() => setEditingGoal(null)}
        title={`Edit Goal · ${editingGoal?.attributes.name ?? ""}`}
        subtitle="Update target amount, deadline, linked account, or notes"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!editMut.isPending) editMut.mutate();
          }}
          className="flex flex-col gap-3.5"
        >
          <Field label="Goal name">
            {(id) => (
              <Input
                id={id}
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                required
                className="text-base sm:text-sm"
              />
            )}
          </Field>
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium">
                Linked asset accounts ({Object.keys(editAccounts).length} selected)
              </span>
              {editingGoal?.attributes.currency_code && (
                <Badge tone="neutral">{editingGoal.attributes.currency_code} only</Badge>
              )}
            </div>
            <p className="text-xs text-muted">
              Select one or more {editingGoal?.attributes.currency_code || ""} accounts. You can split your saved amount across multiple accounts.
            </p>
            <div className="max-h-56 divide-y divide-border overflow-y-auto rounded-xl border border-border bg-surface">
              {assetAccounts
                .filter((acc) => {
                  const goalCur = editingGoal?.attributes.currency_code;
                  return !goalCur || acc.attributes.currency_code === goalCur || acc.id in editAccounts;
                })
                .map((acc) => {
                  const isLinked = acc.id in editAccounts;
                  const savedVal = editAccounts[acc.id] ?? "0";
                  return (
                    <div
                      key={acc.id}
                      className={cn(
                        "flex flex-col items-stretch gap-2 px-3 py-2 text-sm transition sm:flex-row sm:items-center sm:justify-between",
                        isLinked && "bg-primary-soft/30",
                      )}
                    >
                      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={isLinked}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setEditAccounts((prev) => {
                              const next = { ...prev };
                              if (checked) {
                                next[acc.id] = "0";
                              } else {
                                delete next[acc.id];
                              }
                              return next;
                            });
                          }}
                          className="size-4 shrink-0 accent-primary"
                        />
                        <span className="min-w-0">
                          <span className="block truncate font-medium">{acc.attributes.name}</span>
                          <span className="block text-xs text-muted">
                            Balance:{" "}
                            <Money
                              amount={acc.attributes.current_balance}
                              code={acc.attributes.currency_code}
                              decimals={acc.attributes.currency_decimal_places}
                              symbol={acc.attributes.currency_symbol}
                            />
                          </span>
                        </span>
                      </label>
                      {isLinked && (
                        <div className="flex items-center gap-1.5 pl-6 sm:pl-0">
                          <span className="shrink-0 text-[11px] text-muted">Saved:</span>
                          <Input
                            inputMode="decimal"
                            value={savedVal}
                            onChange={(e) =>
                              setEditAccounts((prev) => ({ ...prev, [acc.id]: e.target.value }))
                            }
                            aria-label={`Saved amount in ${acc.attributes.name}`}
                            className="h-8 w-full px-2 text-right font-mono text-base sm:w-28 sm:text-xs"
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Target amount">
              {(id) => (
                <Input
                  id={id}
                  inputMode="decimal"
                  value={editTarget}
                  onChange={(e) => setEditTarget(e.target.value)}
                  required
                  className="font-mono text-base sm:text-sm"
                />
              )}
            </Field>
            <Field label="Target date (optional)">
              {(id) => (
                <Input
                  id={id}
                  type="date"
                  value={editTargetDate}
                  onChange={(e) => setEditTargetDate(e.target.value)}
                  className="text-base sm:text-sm"
                />
              )}
            </Field>
          </div>
          <Field label="Notes (optional)">
            {(id) => (
              <Input
                id={id}
                value={editNotes}
                onChange={(e) => setEditNotes(e.target.value)}
                placeholder="Notes about this savings goal"
                className="text-base sm:text-sm"
              />
            )}
          </Field>
          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="secondary" onClick={() => setEditingGoal(null)}>
              Cancel
            </Button>
            <Button type="submit" loading={editMut.isPending}>
              Save Changes
            </Button>
          </div>
        </form>
      </ModalSheet>

      {/* Auto-Distribute Surplus Modal */}
      <ModalSheet
        open={distributeOpen}
        onClose={() => setDistributeOpen(false)}
        title={
          <div className="flex items-center gap-2">
            <Wand2 className="size-5 text-primary" aria-hidden />
            <span>Auto-Distribute Savings Surplus</span>
          </div>
        }
        subtitle="Split a lump sum across incomplete goals automatically without exceeding any target"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!distributeMut.isPending) distributeMut.mutate();
          }}
          className="flex flex-col gap-4"
        >
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Surplus amount">
              {(id) => (
                <Input
                  id={id}
                  inputMode="decimal"
                  value={distAmount}
                  onChange={(e) => setDistAmount(e.target.value)}
                  placeholder="250"
                  required
                  className="font-mono text-base sm:text-sm"
                />
              )}
            </Field>
            <Field label="Currency">
              {(id) => (
                <Select
                  id={id}
                  value={effectiveDistCurrency}
                  onChange={(e) => setDistCurrency(e.target.value)}
                >
                  {availableGoalCurrencies.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Split method">
              {(id) => (
                <Select
                  id={id}
                  value={distMode}
                  onChange={(e) => setDistMode(e.target.value as "proportional" | "equal")}
                >
                  <option value="proportional">Proportional to remaining</option>
                  <option value="equal">Equal split</option>
                </Select>
              )}
            </Field>
          </div>

          {distPlan && distPlan.items.length > 0 ? (
            <div className="flex flex-col gap-2">
              <div className="max-h-52 overflow-y-auto divide-y divide-border rounded-xl border border-border">
                {distPlan.items.map((item) => (
                  <div key={item.piggyId} className="flex items-center justify-between px-3 py-2 text-xs">
                    <div className="min-w-0 pr-2">
                      <span className="block truncate font-semibold text-fg">{item.name}</span>
                      <span className="font-mono text-[11px] text-muted">
                        {formatMoney(item.currentAmount.toFixed(item.decimals), item.currencyCode, item.decimals)} →{" "}
                        {formatMoney(item.newCurrentAmount.toFixed(item.decimals), item.currencyCode, item.decimals)}
                      </span>
                    </div>
                    <span className="shrink-0 font-mono font-bold text-success">
                      +{formatMoney(item.addAmount.toFixed(item.decimals), item.currencyCode, item.decimals)}
                    </span>
                  </div>
                ))}
              </div>
              {distPlan.unallocatedRemainder.gt(0) && (
                <p className="text-[11px] text-muted">
                  All matching goals reach 100% —{" "}
                  <strong className="font-mono">
                    {formatMoney(distPlan.unallocatedRemainder.toFixed(2), effectiveDistCurrency)}
                  </strong>{" "}
                  remains unallocated.
                </p>
              )}
            </div>
          ) : (
            <p className="text-xs text-muted">
              Enter an amount above to preview how it will be distributed across incomplete {effectiveDistCurrency} goals.
            </p>
          )}

          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setDistributeOpen(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              loading={distributeMut.isPending}
              disabled={!distPlan || distPlan.items.length === 0}
            >
              Apply Distribution
            </Button>
          </div>
        </form>
      </ModalSheet>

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
