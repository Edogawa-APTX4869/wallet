"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import Decimal from "decimal.js";
import {
  AlertTriangle,
  Calendar,
  Clock,
  Compass,
  ExternalLink,
  Flame,
  Plus,
  Repeat,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  TrendingDown,
  TrendingUp,
  X,
} from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Resource, Account } from "@/lib/firefly/types";
import { buildNewTransactionUrlForBill } from "@/lib/bill-automation";
import { splitFixedVsDiscretionarySpend } from "@/lib/budget-analytics";
import { isLiabilityAccount } from "@/lib/liability-actions";
import { cn, formatMoney, isoDate } from "@/lib/utils";
import { Badge, Button, Card, CardTitle, Select, Skeleton } from "@/components/ui";
import {
  doesRecurrenceMatchDate,
  projectCashOutlook,
  type HypotheticalCashItem,
  type RecurrenceConfig,
  type UnpaidBillConfig,
} from "./reports-math";

export interface OutlookTabProps {
  accounts: Resource<Account>[];
  allAccounts?: Resource<Account>[];
  selectedAccountIds?: string[];
  primaryCode: string;
  primaryDecimals: number;
  toPrimary: (amount: string | number | Decimal, code?: string | null) => Decimal;
}

interface ObligationItem {
  id: string;
  title: string;
  type: "bill" | "recurrence";
  kind: "income" | "expense";
  amount: Decimal;
  dueDate: string;
  displayDate: string;
  isOverdue?: boolean;
  payHref?: string;
}

function shiftDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.slice(0, 10).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

function OutlookTooltip({
  active,
  payload,
  label,
  primaryCode,
  primaryDecimals,
  isRealistic,
}: {
  active?: boolean;
  payload?: Array<{ dataKey?: string; value?: number }>;
  label?: string;
  primaryCode: string;
  primaryDecimals: number;
  isRealistic: boolean;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const balance = payload.find((p) => p.dataKey === "balance")?.value ?? 0;
  const scheduled = payload.find((p) => p.dataKey === "scheduledBalance")?.value;
  return (
    <div className="rounded-xl border border-border bg-surface px-3 py-2 shadow-lg text-xs min-w-[155px] flex flex-col gap-1">
      <div className="font-medium text-muted border-b border-border pb-1">{label}</div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-muted">{isRealistic ? "Realistic:" : "Projected:"}</span>
        <span className="font-mono font-semibold text-fg">
          {formatMoney(balance, primaryCode, primaryDecimals)}
        </span>
      </div>
      {isRealistic && scheduled !== undefined && (
        <div className="flex items-center justify-between gap-3">
          <span className="text-muted">Scheduled only:</span>
          <span className="font-mono font-medium text-muted">
            {formatMoney(scheduled, primaryCode, primaryDecimals)}
          </span>
        </div>
      )}
    </div>
  );
}

export function OutlookTab({
  accounts,
  allAccounts = [],
  selectedAccountIds = [],
  primaryCode,
  primaryDecimals,
  toPrimary,
}: OutlookTabProps) {
  const today = useMemo(() => isoDate(), []);
  const [horizonDays, setHorizonDays] = useState<30 | 60 | 90>(30);
  const [projectionMode, setProjectionMode] = useState<"scheduled" | "realistic">("realistic");
  const [baselineWindow, setBaselineWindow] = useState<30 | 90>(30);
  const [safetyBufferInput, setSafetyBufferInput] = useState<string>("0");

  // What-If Simulator local state (purely client-side, never mutates Firefly III)
  const [excludedIds, setExcludedIds] = useState<Set<string>>(() => new Set());
  const [hypotheticals, setHypotheticals] = useState<HypotheticalCashItem[]>([]);
  const [whatIfOpen, setWhatIfOpen] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftAmount, setDraftAmount] = useState("");
  const [draftKind, setDraftKind] = useState<"expense" | "income">("expense");
  const [draftDate, setDraftDate] = useState(() => shiftDaysIso(isoDate(), 7));

  const todayMinus30 = useMemo(() => shiftDaysIso(today, -30), [today]);
  const todayPlusHorizon = useMemo(() => shiftDaysIso(today, horizonDays), [today, horizonDays]);
  const trailingStart = useMemo(() => shiftDaysIso(today, -baselineWindow), [today, baselineWindow]);

  const liabilityAccountIds = useMemo(
    () => new Set(allAccounts.filter(isLiabilityAccount).map((a) => String(a.id))),
    [allAccounts],
  );

  // Starting liquid balance across active filtered asset accounts
  const startingBalance = useMemo(() => {
    let total = new Decimal(0);
    for (const acc of accounts) {
      const bal = new Decimal(acc.attributes.current_balance || 0);
      total = total.plus(toPrimary(bal, acc.attributes.currency_code));
    }
    return total;
  }, [accounts, toPrimary]);

  const defaultSourceAccountId = accounts[0]?.id;

  const safetyBuffer = useMemo(() => {
    try {
      const parsed = new Decimal(safetyBufferInput || 0);
      return parsed.isFinite() && parsed.gt(0) ? parsed : new Decimal(0);
    } catch {
      return new Decimal(0);
    }
  }, [safetyBufferInput]);

  // Query active recurrences
  const recurrencesQ = useQuery({
    queryKey: ["reports", "outlook-recurrences"],
    queryFn: api.recurrences,
    staleTime: 60_000,
  });

  // Query bills from 30 days ago through horizon so overdue unpaid bills are captured
  const billsQ = useQuery({
    queryKey: ["reports", "outlook-bills", todayMinus30, todayPlusHorizon],
    queryFn: () => api.bills(todayMinus30, todayPlusHorizon),
    staleTime: 60_000,
  });

  // Query trailing withdrawals to estimate flexible daily discretionary burn (non-bill / non-recurring)
  const trailingTxQ = useQuery({
    queryKey: ["reports", "outlook-trailing-withdrawals", trailingStart, today],
    queryFn: () => api.transactionsInRange(trailingStart, today, "withdrawal"),
    staleTime: 5 * 60_000,
  });

  const discretionaryBaseline = useMemo(() => {
    const split = splitFixedVsDiscretionarySpend({
      groups: trailingTxQ.data ?? [],
      bills: billsQ.data,
      recurrences: recurrencesQ.data,
      toPrimary,
      selectedAccountIds,
      liabilityAccountIds,
    });
    const dailyBurn = split.discretionaryTotal.div(baselineWindow);
    return {
      dailyBurn,
      totalDiscretionary: split.discretionaryTotal,
      count: split.discretionaryCount,
    };
  }, [
    trailingTxQ.data,
    billsQ.data,
    recurrencesQ.data,
    toPrimary,
    selectedAccountIds,
    liabilityAccountIds,
    baselineWindow,
  ]);

  // Map recurrences and bills into projection configurations + chronological obligations
  const { upcomingObligations, recurrenceByObligationId, billByObligationId } = useMemo(() => {
    const recList: Array<{ recIdx: number; config: RecurrenceConfig }> = [];
    const obligations: ObligationItem[] = [];
    const recByOb = new Map<string, { config: RecurrenceConfig; dueDate: string }>();
    const billByOb = new Map<string, UnpaidBillConfig>();

    for (const r of recurrencesQ.data ?? []) {
      if (r.attributes.active === false) continue;
      if (r.attributes.type === "transfer") continue;
      const tx = r.attributes.transactions?.[0];
      if (!tx) continue;

      const amtPrimary = toPrimary(new Decimal(tx.amount || 0).abs(), tx.currency_code);
      const isIncome = r.attributes.type === "deposit";
      const reps = r.attributes.repetitions?.length ? r.attributes.repetitions : [undefined];

      for (const rep of reps) {
        let cadence: RecurrenceConfig["cadence"] = "monthly";
        let dayOfWeek: number | undefined;
        let dayOfMonth: number | undefined;
        let clampMonthEnd: boolean | undefined;
        let nthWeek: number | undefined;
        let monthOfYear: number | undefined;
        let dayOfYearMonth: number | undefined;

        if (rep?.type === "daily") {
          cadence = "daily";
        } else if (rep?.type === "weekly") {
          cadence = "weekly";
          const rawDow = Number(rep.moment ?? 0);
          dayOfWeek = Number.isFinite(rawDow) ? rawDow % 7 : 0;
        } else if (rep?.type === "ndom") {
          cadence = "ndom";
          const [nthStr, dowStr] = String(rep.moment ?? "1,1").split(",");
          nthWeek = Math.max(1, Number(nthStr) || 1);
          const rawDow = Number(dowStr ?? 0);
          dayOfWeek = Number.isFinite(rawDow) ? rawDow % 7 : 0;
        } else if (rep?.type === "yearly") {
          cadence = "yearly";
          const momentStr = String(rep.moment || r.attributes.first_date || "").slice(0, 10);
          const fullMatch = momentStr.match(/^\d{4}-(\d{2})-(\d{2})/);
          const shortMatch = momentStr.match(/^(\d{2})-(\d{2})/);
          if (fullMatch) {
            monthOfYear = Number(fullMatch[1]);
            dayOfYearMonth = Number(fullMatch[2]);
          } else if (shortMatch) {
            monthOfYear = Number(shortMatch[1]);
            dayOfYearMonth = Number(shortMatch[2]);
          } else {
            monthOfYear = 1;
            dayOfYearMonth = 1;
          }
        } else {
          cadence = "monthly";
          const rawMoment = String(rep?.moment ?? "1").trim().toLowerCase();
          const isLastDay = rawMoment === "last" || rawMoment === "eom";
          dayOfMonth = isLastDay ? 31 : Number(rawMoment) || 1;
          clampMonthEnd = isLastDay;
        }

        recList.push({
          recIdx: recList.length,
          config: {
            name: r.attributes.title,
            amount: amtPrimary,
            type: isIncome ? "income" : "expense",
            cadence,
            dayOfWeek,
            dayOfMonth,
            clampMonthEnd,
            nthWeek,
            monthOfYear,
            dayOfYearMonth,
            skip: rep?.skip ?? 0,
            firstDate: r.attributes.first_date?.slice(0, 10),
            repeatUntil: r.attributes.repeat_until?.slice(0, 10) ?? null,
            occurrences: rep?.occurrences,
          },
        });
      }
    }

    // Process unpaid bills (including overdue bills up to 30 days ago)
    for (const b of billsQ.data ?? []) {
      if (b.attributes.active === false) continue;
      const isPaid = (b.attributes.paid_dates?.length ?? 0) > 0;
      if (isPaid) continue;

      const rawAmount = new Decimal(b.attributes.amount_min || 0)
        .plus(b.attributes.amount_max || 0)
        .div(2);
      const amtPrimary = toPrimary(rawAmount, b.attributes.currency_code);

      const rawDue = b.attributes.next_expected_match || b.attributes.date;
      if (!rawDue) continue;
      const dueDate = rawDue.slice(0, 10);
      if (dueDate < todayMinus30 || dueDate > todayPlusHorizon) continue;

      const id = `bill-${b.id}`;
      const decimals = b.attributes.currency_decimal_places ?? 2;
      const isOverdue = dueDate <= today;

      billByOb.set(id, {
        name: b.attributes.name,
        amount: amtPrimary,
        dueDate,
      });

      obligations.push({
        id,
        title: b.attributes.name,
        type: "bill",
        kind: "expense",
        amount: amtPrimary,
        dueDate,
        displayDate: dueDate.slice(5, 10),
        isOverdue,
        payHref: buildNewTransactionUrlForBill({
          billId: b.id,
          billName: b.attributes.name,
          amount: rawAmount.toFixed(decimals),
          currencyCode: b.attributes.currency_code,
          sourceId: defaultSourceAccountId,
        }),
      });
    }

    // Extract upcoming recurrence instances over the selected horizon
    for (let d = 1; d <= horizonDays; d++) {
      const dateStr = shiftDaysIso(today, d);
      for (const { recIdx, config } of recList) {
        if (doesRecurrenceMatchDate(config, dateStr)) {
          const id = `rec-${recIdx}-${config.name}-${dateStr}`;
          recByOb.set(id, { config, dueDate: dateStr });
          obligations.push({
            id,
            title: config.name,
            type: "recurrence",
            kind: config.type,
            amount: new Decimal(config.amount),
            dueDate: dateStr,
            displayDate: dateStr.slice(5, 10),
          });
        }
      }
    }

    obligations.sort((a, b) => a.dueDate.localeCompare(b.dueDate));

    return {
      upcomingObligations: obligations,
      recurrenceByObligationId: recByOb,
      billByObligationId: billByOb,
    };
  }, [
    recurrencesQ.data,
    billsQ.data,
    today,
    todayMinus30,
    todayPlusHorizon,
    horizonDays,
    toPrimary,
    defaultSourceAccountId,
  ]);

  // Build active bills & single-date recurrence configs respecting What-If exclusions
  const { activeRecurrences, activeBills } = useMemo(() => {
    const recs: RecurrenceConfig[] = [];
    const bills: UnpaidBillConfig[] = [];

    for (const ob of upcomingObligations) {
      if (excludedIds.has(ob.id)) continue;
      if (ob.type === "bill") {
        const billCfg = billByObligationId.get(ob.id);
        if (billCfg) bills.push(billCfg);
      } else {
        const recEntry = recurrenceByObligationId.get(ob.id);
        if (recEntry) {
          recs.push({
            ...recEntry.config,
            occurrences: [recEntry.dueDate],
          });
        }
      }
    }

    return { activeRecurrences: recs, activeBills: bills };
  }, [upcomingObligations, excludedIds, billByObligationId, recurrenceByObligationId]);

  // Run multi-horizon projection
  const projection = useMemo(() => {
    const dailyBurn =
      projectionMode === "realistic" ? discretionaryBaseline.dailyBurn : new Decimal(0);
    return projectCashOutlook({
      startingBalance,
      startDate: today,
      recurrences: activeRecurrences,
      unpaidBills: activeBills,
      horizonDays,
      dailyDiscretionaryBurn: dailyBurn,
      includeOverdueBills: true,
      safetyBuffer,
      hypotheticalItems: hypotheticals,
    });
  }, [
    startingBalance,
    today,
    activeRecurrences,
    activeBills,
    horizonDays,
    projectionMode,
    discretionaryBaseline.dailyBurn,
    safetyBuffer,
    hypotheticals,
  ]);

  const chartPoints = useMemo(() => {
    return projection.dailyBalances.map((pt) => ({
      date: pt.date,
      displayDate: pt.date.slice(5),
      balance: Math.round(pt.balance.toNumber() * 100) / 100,
      scheduledBalance: Math.round(pt.scheduledBalance.toNumber() * 100) / 100,
    }));
  }, [projection.dailyBalances]);

  // Total anticipated income vs bills (factoring What-If toggles and hypotheticals)
  const { totalExpectedIncome, totalExpectedBills } = useMemo(() => {
    let inc = new Decimal(0);
    let bills = new Decimal(0);
    for (const ob of upcomingObligations) {
      if (excludedIds.has(ob.id)) continue;
      if (ob.kind === "income") inc = inc.plus(ob.amount);
      else bills = bills.plus(ob.amount);
    }
    for (const h of hypotheticals) {
      const amt = new Decimal(h.amount || 0).abs();
      if (h.kind === "income") inc = inc.plus(amt);
      else bills = bills.plus(amt);
    }
    return { totalExpectedIncome: inc, totalExpectedBills: bills };
  }, [upcomingObligations, excludedIds, hypotheticals]);

  const toggleExcluded = (id: string) => {
    setExcludedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const addHypothetical = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = draftTitle.trim();
    const num = Number(draftAmount);
    if (!cleanTitle || !Number.isFinite(num) || num <= 0) return;
    setHypotheticals((prev) => [
      ...prev,
      {
        id: `hyp-${prev.length + 1}-${cleanTitle}-${draftDate}`,
        title: cleanTitle,
        kind: draftKind,
        amount: new Decimal(num).toFixed(primaryDecimals),
        date: draftDate || shiftDaysIso(today, 7),
      },
    ]);
    setDraftTitle("");
    setDraftAmount("");
    setWhatIfOpen(false);
  };

  const hasWhatIfEdits = excludedIds.size > 0 || hypotheticals.length > 0;
  const isDeficitRisk = projection.minBalance.isNegative();
  const isBufferBreached =
    !isDeficitRisk && safetyBuffer.gt(0) && projection.minBalance.lt(safetyBuffer);
  const isBufferLow =
    !isDeficitRisk &&
    !isBufferBreached &&
    startingBalance.gt(0) &&
    projection.minBalance.lt(startingBalance.mul(0.2));

  const isLoading = recurrencesQ.isLoading || billsQ.isLoading;
  const isRealistic = projectionMode === "realistic";

  return (
    <div className="flex flex-col gap-5">
      {/* Forecast Controls Bar: Horizon, Mode, Baseline & Safety Buffer */}
      <Card className="flex flex-col gap-3 p-3.5 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Horizon Switch (30d / 60d / 90d) */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-muted">Horizon:</span>
            <div className="inline-flex rounded-xl border border-border bg-surface-2 p-0.5 text-xs">
              {([30, 60, 90] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  data-compact-control="true"
                  onClick={() => setHorizonDays(d)}
                  className={cn(
                    "rounded-lg px-2.5 py-1 font-medium transition cursor-pointer",
                    horizonDays === d ? "bg-surface text-fg shadow-2xs" : "text-muted hover:text-fg",
                  )}
                >
                  {d} days
                </button>
              ))}
            </div>
          </div>

          {/* Projection Mode Switch (Scheduled vs Realistic) */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-xl border border-border bg-surface-2 p-0.5 text-xs">
              <button
                type="button"
                data-compact-control="true"
                onClick={() => setProjectionMode("scheduled")}
                className={cn(
                  "whitespace-nowrap rounded-lg px-2.5 py-1.5 font-medium transition cursor-pointer sm:py-1",
                  projectionMode === "scheduled"
                    ? "bg-surface text-fg shadow-2xs"
                    : "text-muted hover:text-fg",
                )}
              >
                Scheduled only
              </button>
              <button
                type="button"
                data-compact-control="true"
                onClick={() => setProjectionMode("realistic")}
                className={cn(
                  "inline-flex items-center gap-1 whitespace-nowrap rounded-lg px-2.5 py-1.5 font-medium transition cursor-pointer sm:py-1",
                  projectionMode === "realistic"
                    ? "bg-surface text-fg shadow-2xs"
                    : "text-muted hover:text-fg",
                )}
              >
                <Sparkles className="size-3 shrink-0 text-primary" aria-hidden />
                <span>Realistic (+ burn)</span>
              </button>
            </div>

            {isRealistic && (
              <div className="inline-flex rounded-xl border border-border bg-surface-2 p-0.5 text-[11px]">
                {([30, 90] as const).map((w) => (
                  <button
                    key={w}
                    type="button"
                    data-compact-control="true"
                    onClick={() => setBaselineWindow(w)}
                    className={cn(
                      "whitespace-nowrap rounded-lg px-2 py-1.5 font-medium transition cursor-pointer sm:py-1",
                      baselineWindow === w
                        ? "bg-surface text-fg shadow-2xs"
                        : "text-muted hover:text-fg",
                    )}
                  >
                    {w}d avg
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Safety Buffer Input */}
          <label className="flex items-center gap-1.5 text-xs text-muted">
            <span>Safety floor ({primaryCode}):</span>
            <input
              type="number"
              inputMode="decimal"
              enterKeyHint="done"
              min="0"
              step="any"
              value={safetyBufferInput}
              onChange={(e) => setSafetyBufferInput(e.target.value)}
              aria-label="Safety buffer amount"
              className="w-24 rounded-lg border border-border bg-surface-2 px-2 py-1 font-mono text-base sm:text-xs text-fg focus:border-primary focus:outline-none"
            />
          </label>
        </div>

        {/* Context info pills */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5 text-[11px] text-muted">
          <div className="flex flex-wrap items-center gap-2">
            {isRealistic ? (
              <span className="inline-flex items-center gap-1">
                <Flame className="size-3.5 text-amber-500" aria-hidden />
                Est. flexible burn:{" "}
                <strong className="font-mono text-fg">
                  {formatMoney(
                    discretionaryBaseline.dailyBurn.toFixed(primaryDecimals),
                    primaryCode,
                    primaryDecimals,
                  )}
                  /day
                </strong>{" "}
                ({baselineWindow}d non-bill average)
              </span>
            ) : (
              <span>Includes only explicit bills &amp; recurring schedules (excludes day-to-day flexible spending).</span>
            )}
            {projection.overdueTotal.gt(0) && (
              <Badge tone="danger" className="max-w-full flex-wrap whitespace-normal rounded-xl py-1 leading-snug text-[10px]">
                Includes{" "}
                {formatMoney(
                  projection.overdueTotal.toFixed(primaryDecimals),
                  primaryCode,
                  primaryDecimals,
                )}{" "}
                overdue unpaid bills on Day 1
              </Badge>
            )}
          </div>

          {hasWhatIfEdits && (
            <button
              type="button"
              data-compact-control="true"
              onClick={() => {
                setExcludedIds(new Set());
                setHypotheticals([]);
              }}
              className="inline-flex items-center gap-1 font-semibold text-primary hover:underline cursor-pointer"
            >
              <RotateCcw className="size-3" aria-hidden />
              <span>Reset What-If ({excludedIds.size + hypotheticals.length})</span>
            </button>
          )}
        </div>
      </Card>

      {/* Outlook KPI Summary Grid (5 Cards) */}
      <div className="grid grid-cols-2 gap-2.5 sm:gap-4 lg:grid-cols-5">
        {/* Safe-to-Spend / Day */}
        <Card className="col-span-2 lg:col-span-1 flex flex-col gap-1.5 p-3 sm:p-4 min-w-0 border-l-4 border-l-emerald-500">
          <div className="flex items-center justify-between gap-1 text-muted text-[11px] sm:text-xs font-medium">
            <span className="truncate">Safe-to-Spend / Day</span>
            <ShieldCheck className="size-4 shrink-0 text-emerald-500" />
          </div>
          <div className="font-mono text-base sm:text-xl font-bold text-emerald-600 dark:text-emerald-400 truncate">
            {formatMoney(
              projection.safeToSpendPerDay.toFixed(primaryDecimals),
              primaryCode,
              primaryDecimals,
            )}
          </div>
          <span className="text-[11px] text-muted truncate">
            {safetyBuffer.gt(0)
              ? `Keeps balance ≥ ${formatMoney(safetyBuffer.toFixed(0), primaryCode, 0)}`
              : `Max daily flex spend (${horizonDays}d)`}
          </span>
        </Card>

        {/* Expected Minimum Balance */}
        <Card className="flex flex-col gap-1.5 p-3 sm:p-4 min-w-0 border-l-4 border-l-amber-500">
          <div className="flex items-center justify-between gap-1 text-muted text-[11px] sm:text-xs font-medium">
            <span className="truncate">Expected Min Balance</span>
            <AlertTriangle className="size-4 shrink-0 text-amber-500" />
          </div>
          <div
            className={
              isDeficitRisk
                ? "font-mono text-base sm:text-xl font-bold text-danger truncate"
                : "font-mono text-base sm:text-xl font-bold text-fg truncate"
            }
          >
            {formatMoney(
              projection.minBalance.toFixed(primaryDecimals),
              primaryCode,
              primaryDecimals,
            )}
          </div>
          <div className="flex items-center gap-1.5 text-[11px] text-muted truncate">
            <Clock className="size-3 shrink-0" />
            <span className="truncate">On {projection.minBalanceDate}</span>
          </div>
        </Card>

        {/* Projected Ending Balance */}
        <Card className="flex flex-col gap-1.5 p-3 sm:p-4 min-w-0 border-l-4 border-l-primary">
          <div className="flex items-center justify-between gap-1 text-muted text-[11px] sm:text-xs font-medium">
            <span className="truncate">Projected Day {horizonDays}</span>
            <Compass className="size-4 shrink-0 text-primary" />
          </div>
          <div className="font-mono text-base sm:text-xl font-bold text-primary truncate">
            {formatMoney(
              projection.endingBalance.toFixed(primaryDecimals),
              primaryCode,
              primaryDecimals,
            )}
          </div>
          <div className="flex items-center gap-1 text-[11px] truncate">
            {projection.endingBalance.gte(startingBalance) ? (
              <span className="text-success flex items-center gap-0.5 truncate">
                <TrendingUp className="size-3 shrink-0" />
                Runway expanding
              </span>
            ) : (
              <span className="text-danger flex items-center gap-0.5 truncate">
                <TrendingDown className="size-3 shrink-0" />
                Net balance dipping
              </span>
            )}
          </div>
        </Card>

        {/* Anticipated Inflows */}
        <Card className="flex flex-col gap-1.5 p-3 sm:p-4 min-w-0 border-l-4 border-l-success">
          <div className="flex items-center justify-between gap-1 text-muted text-[11px] sm:text-xs font-medium">
            <span className="truncate">Upcoming Inflows</span>
            <TrendingUp className="size-4 shrink-0 text-success" />
          </div>
          <div className="font-mono text-base sm:text-xl font-bold text-success truncate">
            +{formatMoney(totalExpectedIncome.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
          </div>
          <span className="text-[11px] text-muted truncate">Scheduled deposits</span>
        </Card>

        {/* Upcoming Obligations */}
        <Card className="flex flex-col gap-1.5 p-3 sm:p-4 min-w-0 border-l-4 border-l-danger">
          <div className="flex items-center justify-between gap-1 text-muted text-[11px] sm:text-xs font-medium">
            <span className="truncate">Bills &amp; Outflows</span>
            <TrendingDown className="size-4 shrink-0 text-danger" />
          </div>
          <div className="font-mono text-base sm:text-xl font-bold text-danger truncate">
            -{formatMoney(totalExpectedBills.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
          </div>
          <span className="text-[11px] text-muted truncate">Unpaid bills &amp; recurring</span>
        </Card>
      </div>

      {/* Projection Dual-Curve Chart Card */}
      <Card className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
          <div>
            <CardTitle>{horizonDays}-Day Forward Balance Simulation</CardTitle>
            <p className="text-xs text-muted">
              {today} to {todayPlusHorizon} ·{" "}
              {isRealistic
                ? "Comparing realistic trajectory (filled) against scheduled-only baseline (dashed)."
                : "Scheduled bills & recurring commitments only."}
            </p>
          </div>

          <div className="flex items-center gap-2">
            {isDeficitRisk ? (
              <Badge tone="danger" className="text-xs font-semibold px-2.5 py-1">
                <AlertTriangle className="size-3.5" />
                <span>Deficit on {projection.firstDeficitDate || projection.minBalanceDate}</span>
              </Badge>
            ) : isBufferBreached ? (
              <Badge tone="warning" className="text-xs font-semibold px-2.5 py-1">
                <AlertTriangle className="size-3.5" />
                <span>Below floor on {projection.firstBufferBreachDate || projection.minBalanceDate}</span>
              </Badge>
            ) : isBufferLow ? (
              <Badge tone="warning" className="text-xs font-semibold px-2.5 py-1">
                <AlertTriangle className="size-3.5" />
                <span>Low buffer ({projection.minBalanceDate})</span>
              </Badge>
            ) : (
              <Badge tone="success" className="text-xs font-semibold px-2.5 py-1">
                <ShieldCheck className="size-3.5" />
                <span>Runway Healthy</span>
              </Badge>
            )}
          </div>
        </div>

        <div data-no-swipe="true" className="h-72 w-full">
          {isLoading ? (
            <Skeleton className="h-full w-full" />
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={chartPoints} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                <defs>
                  <linearGradient id="outlookGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="var(--primary)" stopOpacity={0.42} />
                    <stop offset="95%" stopColor="var(--primary)" stopOpacity={0.0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                <XAxis
                  dataKey="displayDate"
                  minTickGap={24}
                  tick={{ fontSize: 11, fill: "var(--muted)" }}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  width={48}
                  tick={{ fontSize: 11, fill: "var(--muted)" }}
                  axisLine={false}
                  tickLine={false}
                  tickFormatter={(v) => {
                    const n = Number(v);
                    if (!Number.isFinite(n)) return "";
                    const abs = Math.abs(n);
                    if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
                    if (abs >= 1_000) return `${(n / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}k`;
                    return String(Math.round(n));
                  }}
                />
                <Tooltip
                  cursor={{ stroke: "var(--primary)", strokeWidth: 1.5, strokeDasharray: "3 3" }}
                  content={
                    <OutlookTooltip
                      primaryCode={primaryCode}
                      primaryDecimals={primaryDecimals}
                      isRealistic={isRealistic}
                    />
                  }
                />
                {isRealistic && (
                  <Legend iconType="plainline" wrapperStyle={{ fontSize: 12, paddingBottom: 6 }} />
                )}
                {safetyBuffer.gt(0) && (
                  <ReferenceLine
                    y={safetyBuffer.toNumber()}
                    stroke="var(--warning)"
                    strokeDasharray="4 4"
                    label={{ value: "Floor", fill: "var(--warning)", fontSize: 10, position: "insideTopRight" }}
                  />
                )}
                {isDeficitRisk && (
                  <ReferenceLine y={0} stroke="var(--danger)" strokeWidth={1.5} />
                )}
                <ReferenceLine
                  x={projection.minBalanceDate.slice(5)}
                  stroke="var(--danger)"
                  strokeDasharray="3 3"
                  label={{ value: "Min", fill: "var(--danger)", fontSize: 10, position: "top" }}
                />
                <Area
                  type="monotone"
                  dataKey="balance"
                  name={isRealistic ? "Realistic balance" : "Projected balance"}
                  stroke="var(--primary)"
                  strokeWidth={2.5}
                  fill="url(#outlookGrad)"
                  isAnimationActive
                  animationDuration={600}
                  animationEasing="ease-out"
                />
                {isRealistic && (
                  <Line
                    type="monotone"
                    dataKey="scheduledBalance"
                    name="Scheduled only"
                    stroke="var(--muted)"
                    strokeWidth={1.75}
                    strokeDasharray="4 4"
                    dot={false}
                    isAnimationActive
                    animationDuration={600}
                    animationEasing="ease-out"
                  />
                )}
              </ComposedChart>
            </ResponsiveContainer>
          )}
        </div>
      </Card>

      {/* What-If Simulator & Upcoming Obligations List */}
      <Card className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
          <div>
            <CardTitle>Upcoming Obligations &amp; What-If Simulator</CardTitle>
            <p className="text-xs text-muted">
              Toggle items on/off or add hypothetical purchases/inflows to test your cash runway.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Badge tone="neutral" className="text-xs">
              {upcomingObligations.length - excludedIds.size + hypotheticals.length} active
            </Badge>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => setWhatIfOpen((v) => !v)}
            >
              <Plus className="size-3.5" aria-hidden />
              <span>Add What-If</span>
            </Button>
          </div>
        </div>

        {/* Inline Hypothetical What-If Form */}
        {whatIfOpen && (
          <form
            onSubmit={addHypothetical}
            className="grid gap-2.5 rounded-xl border border-primary/30 bg-primary-soft/20 p-3 sm:grid-cols-12"
          >
            <Select
              value={draftKind}
              onChange={(e) => setDraftKind(e.target.value as "expense" | "income")}
              aria-label="Hypothetical type"
              className="sm:col-span-2"
            >
              <option value="expense">Expense</option>
              <option value="income">Income</option>
            </Select>
            <input
              type="text"
              placeholder="e.g. New laptop or Freelance bonus"
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              autoCorrect="on"
              autoCapitalize="sentences"
              spellCheck={true}
              enterKeyHint="next"
              required
              className="w-full min-w-0 sm:col-span-4 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-base sm:text-xs text-fg"
            />
            <input
              type="number"
              inputMode="decimal"
              enterKeyHint="next"
              min="0.01"
              step="any"
              placeholder={`Amount (${primaryCode})`}
              value={draftAmount}
              onChange={(e) => setDraftAmount(e.target.value)}
              required
              className="w-full min-w-0 sm:col-span-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 font-mono text-base sm:text-xs text-fg"
            />
            <input
              type="date"
              value={draftDate}
              min={today}
              max={todayPlusHorizon}
              onChange={(e) => setDraftDate(e.target.value)}
              className="w-full min-w-0 sm:col-span-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-base sm:text-xs text-fg"
            />
            <Button type="submit" size="sm" className="w-full sm:w-auto sm:col-span-2">
              Simulate
            </Button>
          </form>
        )}

        {/* Active Hypothetical Items Chips */}
        {hypotheticals.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {hypotheticals.map((h) => (
              <span
                key={h.id}
                className={cn(
                  "inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium",
                  h.kind === "income"
                    ? "border-success/40 bg-success-soft/30 text-success"
                    : "border-primary/40 bg-primary-soft/30 text-primary",
                )}
              >
                <span className="min-w-0 truncate">What-if: {h.title}</span>
                <span className="shrink-0 font-mono font-bold">
                  {h.kind === "income" ? "+" : "-"}
                  {formatMoney(h.amount.toString(), primaryCode, primaryDecimals)}
                </span>
                <span className="shrink-0 text-[10px] opacity-80">({h.date.slice(5)})</span>
                <button
                  type="button"
                  data-compact-control="true"
                  onClick={() => setHypotheticals((prev) => prev.filter((x) => x.id !== h.id))}
                  aria-label={`Remove ${h.title}`}
                  className="ml-0.5 shrink-0 rounded-full p-0.5 hover:bg-surface/60 cursor-pointer"
                >
                  <X className="size-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {upcomingObligations.length === 0 ? (
          <div className="py-8 text-center text-sm text-muted">
            No upcoming bills or recurring transactions detected in the next {horizonDays} days.
          </div>
        ) : (
          <div className="max-h-96 overflow-y-auto divide-y divide-border">
            {upcomingObligations.slice(0, 40).map((ob) => {
              const isExcluded = excludedIds.has(ob.id);
              return (
                <div
                  key={ob.id}
                  className={cn(
                    "flex flex-col gap-1.5 py-2.5 px-2 transition-colors hover:bg-surface-2 rounded-xl sm:flex-row sm:items-center sm:justify-between sm:gap-2",
                    isExcluded && "opacity-50",
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <input
                      type="checkbox"
                      checked={!isExcluded}
                      onChange={() => toggleExcluded(ob.id)}
                      aria-label={`Include ${ob.title} in simulation`}
                      className="size-4 rounded border-border accent-primary cursor-pointer shrink-0"
                    />
                    <div className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-surface-2 text-muted">
                      {ob.type === "bill" ? (
                        <Calendar className="size-4" />
                      ) : (
                        <Repeat className="size-4 text-primary" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate text-xs font-semibold text-fg",
                            isExcluded && "line-through",
                          )}
                        >
                          {ob.title}
                        </span>
                        <span
                          className={cn(
                            "shrink-0 font-mono text-xs font-bold sm:hidden",
                            ob.kind === "income" ? "text-success" : "text-danger",
                            isExcluded && "line-through",
                          )}
                        >
                          {ob.kind === "income" ? "+" : "-"}
                          {formatMoney(ob.amount.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
                        </span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] text-muted">
                          Due: {ob.dueDate} · {ob.type === "bill" ? "Bill" : "Recurrence"}
                        </span>
                        {ob.isOverdue && (
                          <Badge tone="danger" className="text-[10px] shrink-0">
                            Overdue
                          </Badge>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-2 pl-[66px] sm:shrink-0 sm:pl-0">
                    {ob.payHref && (
                      <Link
                        href={ob.payHref}
                        className="inline-flex items-center gap-1 rounded-lg bg-primary-soft px-2.5 py-1.5 text-[11px] font-semibold text-primary hover:bg-primary/20 transition sm:px-2 sm:py-1"
                      >
                        <span>Pay now</span>
                        <ExternalLink className="size-2.5" aria-hidden />
                      </Link>
                    )}
                    <span
                      className={cn(
                        "hidden font-mono text-xs font-bold sm:inline",
                        ob.kind === "income" ? "text-success" : "text-danger",
                        isExcluded && "line-through",
                      )}
                    >
                      {ob.kind === "income" ? "+" : "-"}
                      {formatMoney(ob.amount.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}
