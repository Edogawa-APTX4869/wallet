"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import Decimal from "decimal.js";
import {
  ArrowLeftRight,
  ArrowUpRight,
  CalendarClock,
  ChevronRight,
  Flame,
  Pencil,
  ShieldCheck,
  TrendingUp,
} from "lucide-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { Account, Bill, PiggyBank, Resource, TransactionGroup } from "@/lib/firefly/types";
import type { DashboardCardConfig } from "@/lib/dashboard-cards";
import { api } from "@/lib/firefly/api";
import { useCurrencies } from "@/lib/hooks";
import { formatRate } from "@/lib/fx/resolve";
import { evaluateCalcExpression } from "@/lib/math-expr";
import {
  buildEffectiveWatchlist,
  convertWithRate,
  fetchMarketReferenceRates,
  formatConvertedAmount,
  loadConverterPrefs,
  loadPinnedPairs,
  loadRecentForeignCurrencies,
  loadTravelCurrency,
  normalizeExchangeCurrencies,
  recordRecentForeignCurrency,
  resolveMarketRate,
  resolveRateFromList,
  saveConverterPrefs,
  smartQuickAmountsForRate,
  subscribeWatchlistPrefs,
} from "@/lib/exchange";
import {
  buildSmartDigestItems,
  type BudgetAlertItem,
  type DueSoonBillItem,
} from "@/lib/insights";
import { cn, formatDate, isoDate, parseAmount } from "@/lib/utils";
import { EditTransactionModal } from "@/components/edit-transaction-modal";
import { ResourceIconBadge } from "@/components/resource-icon";
import { accountHref } from "@/lib/native-wallet";
import { Badge, EmptyState, Input, Money, Progress, Select } from "@/components/ui";

export interface ExtraCardContext {
  transactions: Array<Resource<TransactionGroup>>;
  allTransactions?: Array<Resource<TransactionGroup>>;
  accounts: Array<Resource<Account>>;
  allAccounts?: Array<Resource<Account>>;
  toPrimary: (amount: string | number | Decimal, code?: string | null) => Decimal;
  primaryCode: string;
  primaryDecimals: number;
  primarySymbol?: string | null;
  balancesByCurrency: Array<{ code: string; decimals: number; symbol?: string | null; total: Decimal }>;
  bills: Array<Resource<Bill>>;
  piggies: Array<Resource<PiggyBank>>;
  barData: Array<{ name: string; Income: number; Expense: number }>;
  trendData: Array<{ date: string; Balance: number }>;
  budgetAlerts?: BudgetAlertItem[];
  dueSoonBills?: DueSoonBillItem[];
  liquidBalance?: Decimal;
}

export const LIABILITY_TYPES = new Set(["liability", "liabilities", "loan", "debt", "mortgage"]);

export const SYSTEM_ACCOUNT_TYPES = new Set([
  "initial-balance",
  "reconciliation",
  "import",
  "system",
  "initial_balance",
]);

/** Identifies Firefly III double-entry system contra-accounts that must never be treated as user debts/assets. */
export function isSystemContraAccount(a: Resource<Account>): boolean {
  const type = String(a.attributes.type || "").toLowerCase().trim();
  const name = String(a.attributes.name || "").toLowerCase().trim();
  const role = String(a.attributes.account_role || "").toLowerCase().trim();
  return (
    SYSTEM_ACCOUNT_TYPES.has(type) ||
    type.includes("initial") ||
    role === "initialbalance" ||
    role === "initial-balance" ||
    role === "reconciliation" ||
    name.startsWith("initial balance for")
  );
}

/** Transactions within the card's period (by split date). */
export function inPeriod(txs: Array<Resource<TransactionGroup>>, days: number) {
  const from = new Date();
  from.setDate(from.getDate() - days);
  const fromIso = isoDate(from);
  return txs.filter((g) => (g.attributes.transactions[0]?.date ?? "").slice(0, 10) >= fromIso);
}

interface GroupedExpenseRow {
  id: string;
  name: string;
  total: Decimal;
  count: number;
  href: string;
}

function groupExpenses(
  ctx: ExtraCardContext,
  days: number,
  extract: (s: TransactionGroup["transactions"][number]) => { id: string; name: string; href: string },
): GroupedExpenseRow[] {
  const map = new Map<string, GroupedExpenseRow>();
  for (const g of inPeriod(ctx.transactions, days)) {
    for (const s of g.attributes.transactions) {
      if (s.type !== "withdrawal") continue;
      const info = extract(s);
      const key = info.name || "(Uncategorised)";
      const cur = map.get(key) ?? {
        id: info.id || key,
        name: key,
        total: new Decimal(0),
        count: 0,
        href: info.href,
      };
      cur.total = cur.total.plus(ctx.toPrimary(new Decimal(s.amount || 0).abs(), s.currency_code));
      cur.count++;
      map.set(key, cur);
    }
  }
  return [...map.values()].sort((a, b) => b.total.cmp(a.total));
}

function PrimaryMoney({
  ctx,
  value,
  animated = false,
}: {
  ctx: ExtraCardContext;
  value: Decimal | number;
  animated?: boolean;
}) {
  return (
    <Money
      amount={new Decimal(value).toFixed(ctx.primaryDecimals)}
      code={ctx.primaryCode}
      decimals={ctx.primaryDecimals}
      symbol={ctx.primarySymbol}
      animated={animated}
    />
  );
}

/** Formats large axis numbers compactly (e.g. 12500 -> 12.5k) so mobile chart axes never clip. */
export function formatCompactAxisTick(value: number): string {
  const num = Number(value);
  if (!Number.isFinite(num)) return "";
  const abs = Math.abs(num);
  if (abs >= 1_000_000) return `${(num / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1)}M`;
  if (abs >= 1_000) return `${(num / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(num * 100) / 100);
}

function RankedBars({
  ctx,
  rows,
  limit,
  entityType,
}: {
  ctx: ExtraCardContext;
  rows: GroupedExpenseRow[];
  limit: number;
  entityType?: "category" | "account";
}) {
  if (rows.length === 0) return <EmptyState title="No expenses in this period" />;
  const max = rows[0].total.toNumber() || 1;
  const total = rows.reduce((acc, r) => acc.plus(r.total), new Decimal(0));
  return (
    <div className="flex flex-1 flex-col gap-2.5">
      {rows.slice(0, limit).map((r) => {
        const pct = Math.round((r.total.toNumber() / max) * 100);
        const share = total.gt(0) ? Math.round(r.total.div(total).mul(100).toNumber()) : 0;
        return (
          <Link
            key={r.name}
            href={r.href}
            className="interactive-row flex flex-col gap-1.5 rounded-xl p-1.5 transition-all duration-150 hover:bg-surface-2 active:scale-[0.98]"
          >
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="flex min-w-0 items-center gap-2 truncate font-medium">
                {entityType && (
                  <ResourceIconBadge
                    entityType={entityType}
                    entityId={r.id}
                    defaultIcon={entityType === "category" ? "FolderTree" : "Landmark"}
                    size="sm"
                    editable={false}
                  />
                )}
                <span className="truncate">{r.name.replace(/\s*:\s*/g, " › ")}</span>
                <span className="shrink-0 text-xs text-muted">· {r.count}×</span>
              </span>
              <span className="tabular shrink-0 font-semibold text-danger">
                <PrimaryMoney ctx={ctx} value={r.total} />{" "}
                <span className="text-xs font-normal text-muted">({share}%)</span>
              </span>
            </div>
            <Progress value={pct} tone="danger" />
          </Link>
        );
      })}
    </div>
  );
}

export function ExtraCard({ card, ctx }: { card: DashboardCardConfig; ctx: ExtraCardContext }) {
  const [editingTx, setEditingTx] = useState<Resource<TransactionGroup> | null>(null);
  const days = card.periodDays;
  const limit = card.recordLimit || 5;

  switch (card.key) {
    case "top_categories":
      return (
        <RankedBars
          ctx={ctx}
          entityType="category"
          rows={groupExpenses(ctx, days, (s) => {
            const name = s.category_name || "Uncategorised";
            return {
              id: s.category_id || name,
              name,
              href: s.category_name
                ? `/transactions?category=${encodeURIComponent(s.category_name)}`
                : "/transactions?type=withdrawal",
            };
          })}
          limit={limit}
        />
      );

    case "top_payees":
      return (
        <RankedBars
          ctx={ctx}
          rows={groupExpenses(ctx, days, (s) => {
            const name = s.destination_name || "Unknown payee";
            return {
              id: s.destination_id || name,
              name,
              href: `/transactions?query=${encodeURIComponent(name)}`,
            };
          })}
          limit={limit}
        />
      );

    case "spending_by_account":
      return (
        <RankedBars
          ctx={ctx}
          entityType="account"
          rows={groupExpenses(ctx, days, (s) => {
            const name = s.source_name || "Account";
            return {
              id: s.source_id || name,
              name,
              href: s.source_id
                ? `/transactions?accountId=${encodeURIComponent(s.source_id)}`
                : `/transactions?query=${encodeURIComponent(name)}`,
            };
          })}
          limit={limit}
        />
      );

    case "largest_expenses": {
      const rows = inPeriod(ctx.transactions, days)
        .flatMap((g) => g.attributes.transactions.map((s) => ({ g, s })))
        .filter(({ s }) => s.type === "withdrawal")
        .sort((a, b) => new Decimal(b.s.amount || 0).abs().cmp(new Decimal(a.s.amount || 0).abs()))
        .slice(0, limit);
      if (rows.length === 0) return <EmptyState title="No expenses in this period" />;
      return (
        <>
          <ul className="flex-1 divide-y divide-border">
            {rows.map(({ g, s }, i) => (
              <li key={`${g.id}-${i}`} className="group flex items-center gap-1.5">
                <button
                  type="button"
                  data-compact-control="true"
                  onClick={() => setEditingTx(g)}
                  title="Edit transaction"
                  className="interactive-row flex min-h-[44px] min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-1.5 py-2 text-left text-sm transition-all duration-150 hover:bg-surface-2 active:scale-[0.98]"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{s.description}</span>
                    <span className="block truncate text-xs text-muted">
                      {(s.category_name || "Uncategorised").replace(/\s*:\s*/g, " › ")} · {formatDate(s.date)}
                    </span>
                  </span>
                  <span className="tabular shrink-0 font-semibold text-danger">
                    -
                    <Money
                      amount={new Decimal(s.amount || 0).abs().toString()}
                      code={s.currency_code}
                      decimals={s.currency_decimal_places}
                      symbol={s.currency_symbol}
                    />
                  </span>
                </button>
                <button
                  type="button"
                  data-compact-control="true"
                  onClick={() => setEditingTx(g)}
                  aria-label={`Edit ${s.description}`}
                  title="Edit transaction"
                  className="hidden sm:inline-flex rounded-lg p-1.5 text-muted opacity-70 group-hover:opacity-100 hover:bg-surface-2 hover:text-fg transition"
                >
                  <Pencil className="size-3.5" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
          {editingTx && (
            <EditTransactionModal
              key={editingTx.id}
              group={editingTx}
              onClose={() => setEditingTx(null)}
            />
          )}
        </>
      );
    }

    case "quick_stats": {
      const today = isoDate();
      const weekAgo = new Date();
      weekAgo.setDate(weekAgo.getDate() - 7);
      const weekIso = isoDate(weekAgo);
      let spentToday = new Decimal(0);
      let spentWeek = new Decimal(0);
      let spentPeriod = new Decimal(0);
      let earnedPeriod = new Decimal(0);
      for (const g of inPeriod(ctx.transactions, days)) {
        for (const s of g.attributes.transactions) {
          const amt = ctx.toPrimary(new Decimal(s.amount || 0).abs(), s.currency_code);
          const d = (s.date || "").slice(0, 10);
          if (s.type === "withdrawal") {
            spentPeriod = spentPeriod.plus(amt);
            if (d === today) spentToday = spentToday.plus(amt);
            if (d >= weekIso) spentWeek = spentWeek.plus(amt);
          } else if (s.type === "deposit") earnedPeriod = earnedPeriod.plus(amt);
        }
      }
      const stats = [
        { label: "Spent today", value: spentToday, tone: "text-danger" },
        { label: "Spent last 7 days", value: spentWeek, tone: "text-danger" },
        { label: `Spent (${days}d)`, value: spentPeriod, tone: "text-danger" },
        { label: "Daily average", value: spentPeriod.div(days), tone: "text-warning" },
        { label: `Earned (${days}d)`, value: earnedPeriod, tone: "text-success" },
        {
          label: `Net saved (${days}d)`,
          value: earnedPeriod.minus(spentPeriod),
          tone: earnedPeriod.gte(spentPeriod) ? "text-success" : "text-danger",
        },
      ];
      return (
        <div className="grid flex-1 grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
          {stats.map((s) => (
            <div key={s.label} className="rounded-xl border border-border/60 bg-surface-2 p-2.5 sm:p-3 min-w-0">
              <p className="text-[10px] sm:text-[11px] font-semibold tracking-wide text-muted uppercase truncate">{s.label}</p>
              <p className={`tabular mt-1 text-sm sm:text-base font-bold truncate ${s.tone}`}>
                <PrimaryMoney ctx={ctx} value={s.value} animated />
              </p>
            </div>
          ))}
        </div>
      );
    }

    case "balance_by_currency": {
      if (ctx.balancesByCurrency.length === 0) return <EmptyState title="No balances" />;
      return (
        <ul className="flex-1 divide-y divide-border">
          {ctx.balancesByCurrency.map((b) => (
            <li key={b.code} className="flex items-center justify-between gap-2 py-2.5 text-sm min-w-0">
              <div className="flex min-w-0 items-center gap-2">
                <Badge tone="primary" className="shrink-0">{b.code}</Badge>
                <span className="truncate text-xs text-muted">{b.decimals} decimals</span>
              </div>
              <span className="shrink-0 text-right">
                <span className="tabular block font-semibold">
                  <Money amount={b.total.toFixed(b.decimals)} code={b.code} decimals={b.decimals} symbol={b.symbol} />
                </span>
                {b.code !== ctx.primaryCode && (
                  <span className="tabular text-xs text-muted">
                    ≈ <PrimaryMoney ctx={ctx} value={ctx.toPrimary(b.total, b.code)} />
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      );
    }

    case "balance_trend":
      return (
        <div data-no-swipe="true" className="h-56 flex-1 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={ctx.trendData} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
              <XAxis
                dataKey="date"
                minTickGap={24}
                tick={{ fontSize: 11, fill: "var(--muted)" }}
                axisLine={false}
                tickLine={false}
              />
              <YAxis
                width={44}
                tickFormatter={formatCompactAxisTick}
                tick={{ fontSize: 11, fill: "var(--muted)" }}
                axisLine={false}
                tickLine={false}
              />
              <Tooltip
                cursor={{ stroke: "var(--primary)", strokeWidth: 1.5, strokeDasharray: "3 3" }}
                contentStyle={{
                  background: "var(--surface)",
                  borderColor: "var(--border)",
                  color: "var(--fg)",
                  borderRadius: "0.75rem",
                  fontSize: "0.875rem",
                }}
                labelStyle={{ color: "var(--fg)", fontWeight: 600 }}
              />
              <Area type="monotone" dataKey="Balance" stroke="var(--primary)" strokeWidth={2} fill="var(--primary-soft)" isAnimationActive animationDuration={600} animationEasing="ease-out" />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      );

    case "income_expense_bars":
      return (
        <div data-no-swipe="true" className="h-56 flex-1 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={ctx.barData} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
              <XAxis
                dataKey="name"
                minTickGap={16}
                tick={{ fontSize: 11, fill: "var(--muted)" }}
                axisLine={false}
                tickLine={false}
              />
              <YAxis
                width={44}
                tickFormatter={formatCompactAxisTick}
                tick={{ fontSize: 11, fill: "var(--muted)" }}
                axisLine={false}
                tickLine={false}
              />
              <Tooltip
                cursor={{ fill: "var(--surface-2)", opacity: 0.7 }}
                contentStyle={{
                  background: "var(--surface)",
                  borderColor: "var(--border)",
                  color: "var(--fg)",
                  borderRadius: "0.75rem",
                  fontSize: "0.875rem",
                }}
                labelStyle={{ color: "var(--fg)", fontWeight: 600 }}
              />
              <Legend iconType="circle" wrapperStyle={{ fontSize: 11, paddingTop: 4 }} />
              <Bar dataKey="Income" fill="var(--success)" radius={[4, 4, 0, 0]} isAnimationActive animationDuration={600} animationEasing="ease-out" />
              <Bar dataKey="Expense" fill="var(--danger)" radius={[4, 4, 0, 0]} isAnimationActive animationDuration={600} animationEasing="ease-out" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      );

    case "upcoming_bills": {
      const rows = ctx.bills
        .filter((b) => b.attributes.active && (b.attributes.paid_dates?.length ?? 0) === 0)
        .sort((a, b) => (a.attributes.next_expected_match ?? "9").localeCompare(b.attributes.next_expected_match ?? "9"))
        .slice(0, limit);
      if (rows.length === 0) return <EmptyState title="Nothing left to pay this month" />;
      return (
        <ul className="flex-1 divide-y divide-border">
          {rows.map((b) => {
            const a = b.attributes;
            const avg = new Decimal(a.amount_min || 0).plus(a.amount_max || 0).div(2);
            return (
              <li key={b.id}>
                <Link
                  href="/rules?tab=bills"
                  className="interactive-row flex items-center justify-between gap-2 rounded-lg px-1.5 py-2 text-sm transition-all duration-150 hover:bg-surface-2 active:scale-[0.98]"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{a.name}</span>
                    <span className="block truncate text-xs text-muted">
                      {a.repeat_freq}
                      {a.next_expected_match ? ` · due ${formatDate(a.next_expected_match)}` : ""}
                    </span>
                  </span>
                  <span className="tabular shrink-0 font-semibold">
                    <Money
                      amount={avg.toString()}
                      code={a.currency_code}
                      decimals={a.currency_decimal_places}
                      symbol={a.currency_symbol}
                    />
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      );
    }

    case "piggy_banks": {
      const rows = ctx.piggies.filter((p) => p.attributes.active !== false).slice(0, limit);
      if (rows.length === 0) return <EmptyState title="No savings goals yet" />;
      return (
        <div className="flex flex-1 flex-col gap-3">
          {rows.map((p) => {
            const a = p.attributes;
            const cur = Number(a.current_amount || 0);
            const target = Number(a.target_amount || 0);
            const pct = target > 0 ? Math.min(100, Math.round((cur / target) * 100)) : 0;
            return (
              <Link key={p.id} href="/piggy-banks" className="interactive-row flex flex-col gap-1.5 rounded-xl p-1.5 transition-all duration-150 hover:bg-surface-2 active:scale-[0.98]">
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="flex min-w-0 items-center gap-2 font-medium">
                    <ResourceIconBadge entityType="piggy" entityId={p.id} defaultIcon="PiggyBank" size="sm" editable={false} />
                    <span className="truncate">{a.name}</span>
                  </span>
                  <span className="tabular shrink-0 text-xs text-muted">
                    <Money amount={cur} code={a.currency_code} decimals={a.currency_decimal_places} skipCurrency={target > 0} />
                    {target > 0 && (
                      <>
                        {" / "}
                        <Money amount={target} code={a.currency_code} decimals={a.currency_decimal_places} />
                      </>
                    )}
                  </span>
                </div>
                <Progress value={pct} tone="success" />
              </Link>
            );
          })}
        </div>
      );
    }

    case "liabilities": {
      const sourceAccounts = ctx.allAccounts ?? ctx.accounts;
      const sourceTxs = ctx.allTransactions ?? ctx.transactions;
      const liabilityAccounts = sourceAccounts
        .filter((a) => {
          if (a.attributes.active === false) return false;
          if (isSystemContraAccount(a)) return false;
          const type = String(a.attributes.type || "").toLowerCase().trim();
          const role = a.attributes.account_role;
          const bal = Number(a.attributes.current_balance ?? 0);
          const isLiabilityType = LIABILITY_TYPES.has(type) || Boolean(a.attributes.liability_type);
          const isCcAssetDebt = role === "ccAsset" && bal < 0;
          return isLiabilityType || isCcAssetDebt;
        })
        .slice(0, limit);

      if (liabilityAccounts.length === 0) {
        return <EmptyState title="No active liabilities or debts — well done!" />;
      }

      // Compute Paid, Remaining, and Expected installment metrics for each liability from Firefly III data
      const items = liabilityAccounts.map((acc) => {
        const a = acc.attributes;
        const code = a.currency_code || ctx.primaryCode;
        const decimals = a.currency_decimal_places ?? ctx.primaryDecimals;
        const remainingRaw = new Decimal(a.current_balance ?? 0).abs();
        const isCredit = a.liability_direction === "credit";
        const accNameLower = a.name.toLowerCase();

        // 1. Determine original principal baseline (from Firefly III liability_amount, or name pattern like '- 415', '- 200')
        let originalPrincipal: Decimal | null = null;
        if (a.liability_amount) {
          const parsed = new Decimal(a.liability_amount).abs();
          if (parsed.gt(0)) originalPrincipal = parsed;
        }
        const nameAmountMatch = a.name.match(/(?:^|\s)[-–—]\s*(\d+(?:\.\d+)?)/);
        if (nameAmountMatch && nameAmountMatch[1]) {
          const fromName = new Decimal(nameAmountMatch[1]);
          if (fromName.gt(0)) {
            originalPrincipal = originalPrincipal ? Decimal.max(originalPrincipal, fromName) : fromName;
          }
        }

        // 2. Scan genuine repayments from transactions (strict direction-aware matching)
        let txRepaidRaw = new Decimal(0);
        let paymentCount = 0;

        for (const g of sourceTxs) {
          for (const s of g.attributes.transactions) {
            // Exclude non-payment events (initial balances, opening balances, reconciliations)
            if (
              s.type === "opening balance" ||
              s.type === "reconciliation" ||
              (s.description || "").toLowerCase().includes("initial balance") ||
              (s.description || "").toLowerCase().includes("opening balance")
            ) {
              continue;
            }

            const isDest = String(s.destination_id) === String(acc.id);
            const isSource = String(s.source_id) === String(acc.id);
            const nameMatch =
              (s.destination_name || "").toLowerCase() === accNameLower ||
              (s.source_name || "").toLowerCase() === accNameLower ||
              (s.description || "").toLowerCase().includes(accNameLower);

            if (isCredit) {
              // "Owed this debt" (Debtor owes user money):
              // Repayment is money coming FROM debtor INTO user's account.
              // Note: Withdrawals or transfers TO the debtor are loan disbursements, NEVER repayments!
              const isRepaymentToUser = isSource || (s.type === "deposit" && nameMatch);

              if (isRepaymentToUser) {
                const amt = new Decimal(s.amount || 0).abs();
                txRepaidRaw = txRepaidRaw.plus(amt);
                paymentCount++;
              }
            } else {
              // "I owe this debt" (User owes creditor money):
              // Repayment is money going OUT of user's account TO creditor.
              // Note: Deposits into user's account are loan drawdowns, NEVER repayments!
              const isRepaymentToCreditor = isDest || (s.type === "withdrawal" && nameMatch && !isSource);

              if (isRepaymentToCreditor) {
                const amt = new Decimal(s.amount || 0).abs();
                txRepaidRaw = txRepaidRaw.plus(amt);
                paymentCount++;
              }
            }
          }
        }

        // 3. Resolve paidRaw and totalPrincipalRaw
        let paidRaw: Decimal;
        let totalPrincipalRaw: Decimal;

        if (originalPrincipal && originalPrincipal.gt(remainingRaw)) {
          // If original principal is known and exceeds remaining, paid is principal minus remaining
          const calculatedPaid = originalPrincipal.minus(remainingRaw);
          paidRaw = Decimal.max(calculatedPaid, txRepaidRaw);
          totalPrincipalRaw = Decimal.max(originalPrincipal, remainingRaw.plus(paidRaw));
        } else if (txRepaidRaw.gt(0)) {
          paidRaw = txRepaidRaw;
          totalPrincipalRaw = remainingRaw.plus(paidRaw);
        } else if (originalPrincipal && originalPrincipal.gte(remainingRaw)) {
          paidRaw = new Decimal(0);
          totalPrincipalRaw = originalPrincipal;
        } else {
          paidRaw = new Decimal(0);
          totalPrincipalRaw = remainingRaw;
        }

        const paidPct = totalPrincipalRaw.gt(0)
          ? Math.min(100, Math.round(paidRaw.div(totalPrincipalRaw).mul(100).toNumber()))
          : 0;

        // 4. Expected recurring payment: match active bill by name, or average if recurring installment pattern
        let expectedRaw = new Decimal(0);
        let nextDue: string | null = null;
        for (const b of ctx.bills) {
          if (!b.attributes.active) continue;
          const bName = b.attributes.name.toLowerCase();
          if (bName.includes(accNameLower) || accNameLower.includes(bName)) {
            expectedRaw = new Decimal(b.attributes.amount_min || 0)
              .plus(b.attributes.amount_max || 0)
              .div(2);
            nextDue = b.attributes.next_expected_match || b.attributes.date || null;
            break;
          }
        }
        if (expectedRaw.lte(0) && paymentCount >= 2 && txRepaidRaw.gt(0)) {
          expectedRaw = txRepaidRaw.div(paymentCount);
        }

        const estMonthsLeft =
          expectedRaw.gt(0) && remainingRaw.gt(0)
            ? Math.ceil(remainingRaw.div(expectedRaw).toNumber())
            : null;

        return {
          acc,
          name: a.name,
          shortName: a.name.length > 14 ? `${a.name.slice(0, 12)}…` : a.name,
          role: a.liability_type || a.account_role || a.type,
          isCredit,
          code,
          decimals,
          symbol: a.currency_symbol,
          paidRaw,
          remainingRaw,
          expectedRaw,
          paidPrimary: ctx.toPrimary(paidRaw, code).toNumber(),
          remainingPrimary: ctx.toPrimary(remainingRaw, code).toNumber(),
          expectedPrimary: ctx.toPrimary(expectedRaw, code).toNumber(),
          paidPct,
          estMonthsLeft,
          nextDue,
        };
      });

      const totalPaidPrimary = items.reduce((s, x) => s + x.paidPrimary, 0);
      const totalRemainingPrimary = items.reduce((s, x) => s + x.remainingPrimary, 0);
      const totalExpectedPrimary = items.reduce((s, x) => s + x.expectedPrimary, 0);

      const chartHeightPx = Math.max(152, items.length * 40 + 36);

      return (
        <div className="flex flex-1 flex-col gap-4">
          {/* Global Debt KPI Summary Row */}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <div className="rounded-xl border border-success/30 bg-success-soft/30 p-2.5 min-w-0">
              <p className="text-[11px] sm:text-xs text-muted truncate">Paid / Collected</p>
              <p className="tabular mt-0.5 font-mono text-xs sm:text-sm font-bold text-success truncate">
                <PrimaryMoney ctx={ctx} value={totalPaidPrimary} animated />
              </p>
            </div>
            <div className="rounded-xl border border-danger/30 bg-danger-soft/30 p-2.5 min-w-0">
              <p className="text-[11px] sm:text-xs text-muted truncate">Remaining</p>
              <p className="tabular mt-0.5 font-mono text-xs sm:text-sm font-bold text-danger truncate">
                <PrimaryMoney ctx={ctx} value={totalRemainingPrimary} animated />
              </p>
            </div>
            <div className="col-span-2 sm:col-span-1 rounded-xl border border-warning/30 bg-warning-soft/30 p-2.5 min-w-0">
              <p className="text-[11px] sm:text-xs text-muted truncate">Expected / inst.</p>
              <p className="tabular mt-0.5 font-mono text-xs sm:text-sm font-bold text-warning truncate">
                {totalExpectedPrimary > 0 ? (
                  <PrimaryMoney ctx={ctx} value={totalExpectedPrimary} animated />
                ) : (
                  "—"
                )}
              </p>
            </div>
          </div>

          {/* Stacked Bar Chart: Paid vs Remaining per Liability */}
          <div
            data-no-swipe="true"
            style={{ height: `${chartHeightPx}px` }}
            className="w-full rounded-xl border border-border bg-surface-2/40 p-2"
          >
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={items} layout="vertical" margin={{ top: 4, right: 12, left: 4, bottom: 4 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" horizontal={false} />
                <XAxis
                  type="number"
                  tickFormatter={formatCompactAxisTick}
                  tick={{ fontSize: 11, fill: "var(--muted)" }}
                />
                <YAxis
                  type="category"
                  dataKey="shortName"
                  width={76}
                  tick={{ fontSize: 11, fill: "var(--fg)" }}
                />
                <Tooltip
                  cursor={{ fill: "var(--surface-2)", opacity: 0.7 }}
                  contentStyle={{
                    backgroundColor: "var(--surface)",
                    borderColor: "var(--border)",
                    color: "var(--fg)",
                    borderRadius: "0.75rem",
                    fontSize: "12px",
                  }}
                  labelStyle={{ color: "var(--fg)", fontWeight: 600 }}
                />
                <Legend iconType="circle" wrapperStyle={{ fontSize: 11, paddingTop: 4 }} />
                <Bar dataKey="paidPrimary" name={`Paid / Collected (${ctx.primaryCode})`} stackId="debt" fill="var(--success)" radius={[4, 0, 0, 4]} isAnimationActive animationDuration={600} animationEasing="ease-out" />
                <Bar dataKey="remainingPrimary" name={`Remaining (${ctx.primaryCode})`} stackId="debt" fill="var(--danger)" radius={[0, 4, 4, 0]} isAnimationActive animationDuration={600} animationEasing="ease-out" />
              </BarChart>
            </ResponsiveContainer>
          </div>

          {/* Per-Liability Breakdown Cards */}
          <div className="grid gap-2.5 sm:grid-cols-2">
            {items.map((item) => (
              <Link
                key={item.acc.id}
                href={accountHref(item.acc.id)}
                className="card-hover-spring flex flex-col justify-between gap-2 rounded-xl border border-border bg-surface-2/40 p-3 hover:border-primary/50 hover:bg-surface-2 hover:shadow-xs min-w-0"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <ResourceIconBadge
                      entityType="account"
                      entityId={item.acc.id}
                      defaultIcon="CreditCard"
                      defaultColor="#f97316"
                      size="sm"
                      editable={false}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <p className="truncate text-xs font-bold text-fg">{item.name}</p>
                        <span
                          className={cn(
                            "inline-flex items-center rounded-md px-1.5 py-0.5 text-[10px] font-semibold",
                            item.isCredit
                              ? "bg-success-soft/70 text-success border border-success/30"
                              : "bg-danger-soft/70 text-danger border border-danger/30",
                          )}
                        >
                          {item.isCredit ? "Owed to me" : "I owe"}
                        </span>
                      </div>
                      <p className="truncate text-xs text-muted">
                        {item.role}
                        {item.nextDue ? ` · Due ${formatDate(item.nextDue)}` : ""}
                      </p>
                    </div>
                  </div>
                  <Badge
                    tone={item.paidPct >= 50 ? "success" : "warning"}
                    className="shrink-0 min-w-[3rem] justify-center whitespace-nowrap text-center font-mono text-[11px]"
                  >
                    {item.paidPct}%
                  </Badge>
                </div>

                <Progress value={item.paidPct} tone="success" />

                <div className="grid grid-cols-3 gap-1.5 border-t border-border/60 pt-1.5 text-[11px] sm:text-xs">
                  <div className="min-w-0">
                    <p className="truncate text-muted">{item.isCredit ? "Collected" : "Paid"}</p>
                    <p className="tabular truncate font-mono font-semibold text-success">
                      <Money amount={item.paidRaw.toString()} code={item.code} decimals={item.decimals} symbol={item.symbol} skipCurrency />
                    </p>
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-muted">Remaining</p>
                    <p className="tabular truncate font-mono font-semibold text-danger">
                      <Money amount={item.remainingRaw.toString()} code={item.code} decimals={item.decimals} symbol={item.symbol} skipCurrency />
                    </p>
                  </div>
                  <div className="min-w-0 text-right">
                    <p className="truncate text-muted">Expected</p>
                    <p className="tabular truncate font-mono font-semibold text-warning">
                      {item.expectedRaw.gt(0) ? (
                        <Money amount={item.expectedRaw.toString()} code={item.code} decimals={item.decimals} symbol={item.symbol} skipCurrency />
                      ) : (
                        "—"
                      )}
                    </p>
                  </div>
                </div>

                {item.estMonthsLeft && (
                  <p className="text-xs text-muted">
                    Est. payoff: ~{item.estMonthsLeft} payment{item.estMonthsLeft === 1 ? "" : "s"} remaining ({item.code})
                  </p>
                )}
              </Link>
            ))}
          </div>
        </div>
      );
    }

    case "smart_digest": {
      const liquidBal =
        ctx.liquidBalance ??
        ctx.balancesByCurrency.reduce(
          (sum, b) => sum.plus(ctx.toPrimary(b.total, b.code)),
          new Decimal(0),
        );
      const digestItems = buildSmartDigestItems({
        liquidBalance: liquidBal,
        barData: ctx.barData,
        budgetAlerts: ctx.budgetAlerts ?? [],
        dueSoonBills: ctx.dueSoonBills ?? [],
        primaryCode: ctx.primaryCode,
        primaryDecimals: ctx.primaryDecimals,
        toPrimary: ctx.toPrimary,
      });

      if (digestItems.length === 0) {
        return <EmptyState title="Insights will appear as activity builds" />;
      }

      const toneClasses: Record<
        (typeof digestItems)[number]["tone"],
        { wrap: string; icon: string }
      > = {
        danger: {
          wrap: "border-danger/30 bg-danger-soft/30 hover:border-danger/55",
          icon: "bg-danger/15 text-danger",
        },
        warning: {
          wrap: "border-warning/30 bg-warning-soft/30 hover:border-warning/55",
          icon: "bg-warning/15 text-warning",
        },
        success: {
          wrap: "border-success/30 bg-success-soft/25 hover:border-success/55",
          icon: "bg-success/15 text-success",
        },
        primary: {
          wrap: "border-primary/30 bg-primary-soft/25 hover:border-primary/55",
          icon: "bg-primary/15 text-primary",
        },
      };

      const renderIcon = (kind: (typeof digestItems)[number]["icon"]) => {
        if (kind === "runway") return <ShieldCheck className="size-4" aria-hidden />;
        if (kind === "budget") return <Flame className="size-4" aria-hidden />;
        if (kind === "outlook") return <CalendarClock className="size-4" aria-hidden />;
        return <TrendingUp className="size-4" aria-hidden />;
      };

      return (
        <div className="grid flex-1 grid-cols-1 gap-2.5 sm:grid-cols-2">
          {digestItems.map((item) => {
            const cls = toneClasses[item.tone];
            return (
              <Link
                key={item.id}
                href={item.href}
                className={cn(
                  "group flex items-center justify-between gap-2.5 rounded-xl border p-3 transition hover:shadow-xs active:scale-[0.98] min-w-0",
                  cls.wrap,
                )}
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  <div
                    className={cn(
                      "flex size-8 shrink-0 items-center justify-center rounded-xl mt-0.5",
                      cls.icon,
                    )}
                  >
                    {renderIcon(item.icon)}
                  </div>
                  <div className="min-w-0">
                    <span className="block text-[10px] font-semibold uppercase tracking-wider text-muted">
                      {item.label}
                    </span>
                    <span className="block truncate text-xs sm:text-sm font-bold text-fg group-hover:text-primary transition-colors">
                      {item.headline}
                    </span>
                    <span className="block truncate text-[11px] text-muted">
                      {item.subtext}
                    </span>
                  </div>
                </div>
                <ChevronRight className="size-4 shrink-0 text-muted group-hover:text-primary transition-colors" />
              </Link>
            );
          })}
        </div>
      );
    }

    case "currency_converter":
      return <CurrencyConverterWidget ctx={ctx} />;

    case "exchange_rates":
      return <ExchangeRatesWatchlistWidget ctx={ctx} limit={card.recordLimit || 5} />;

    default:
      return null;
  }
}

function CurrencyConverterWidget({ ctx }: { ctx: ExtraCardContext }) {
  const currenciesQ = useCurrencies();
  const currencies = useMemo(() => {
    const normalized = normalizeExchangeCurrencies(currenciesQ.data, ctx.primaryCode).filter(
      (c) => c.enabled,
    );
    if (normalized.length > 0) return normalized;
    const codes = new Map<string, number>();
    codes.set(ctx.primaryCode, ctx.primaryDecimals);
    for (const b of ctx.balancesByCurrency) codes.set(b.code, b.decimals);
    return [...codes.entries()].map(([code, decimals]) => ({
      code,
      name: code,
      symbol: code,
      decimals,
      enabled: true,
      primary: code === ctx.primaryCode,
    }));
  }, [currenciesQ.data, ctx.primaryCode, ctx.primaryDecimals, ctx.balancesByCurrency]);

  const enabledCodesKey = currencies.map((c) => c.code).join(",");
  const ratesQ = useQuery({
    queryKey: ["exchange-rates", enabledCodesKey, ctx.primaryCode],
    queryFn: () =>
      api.exchangeRates(enabledCodesKey ? enabledCodesKey.split(",") : [], ctx.primaryCode),
    enabled: currencies.length > 1,
    staleTime: 60_000,
  });

  const marketQ = useQuery({
    queryKey: ["market-fx-rates", ctx.primaryCode],
    queryFn: () => fetchMarketReferenceRates(ctx.primaryCode),
    enabled: currencies.length > 1,
    staleTime: 30 * 60_000,
    retry: false,
  });

  const [saved] = useState(() => loadConverterPrefs());
  const [fromState, setFromState] = useState(() => saved?.from || ctx.primaryCode);
  const [toState, setToState] = useState(() => saved?.to || "");
  const [amountExpr, setAmountExpr] = useState(() => saved?.amount || "100");

  const fallbackForeign =
    currencies.find((c) => c.code !== ctx.primaryCode)?.code ?? ctx.primaryCode;
  const fromCode = currencies.some((c) => c.code === fromState) ? fromState : ctx.primaryCode;
  const toCode =
    toState && currencies.some((c) => c.code === toState) && toState !== fromCode
      ? toState
      : fromCode === ctx.primaryCode
        ? fallbackForeign
        : ctx.primaryCode;

  const toMeta = currencies.find((c) => c.code === toCode);
  const storedRates = ratesQ.data ?? [];
  const storedResolved = resolveRateFromList(storedRates, fromCode, toCode, ctx.primaryCode);
  const marketRate = !storedResolved ? resolveMarketRate(marketQ.data, fromCode, toCode) : null;
  const effectiveRate = storedResolved?.rate ?? marketRate ?? null;
  const evaluated = amountExpr.trim()
    ? /[+\-*/()]/.test(amountExpr)
      ? evaluateCalcExpression(amountExpr)
      : parseAmount(amountExpr)
    : "";
  const converted =
    effectiveRate && evaluated ? convertWithRate(evaluated, effectiveRate, toMeta?.decimals ?? 2) : "";
  const chips = smartQuickAmountsForRate(effectiveRate).slice(0, 4);

  const updatePrefs = (nextFrom: string, nextTo: string, nextAmt: string) => {
    saveConverterPrefs({ from: nextFrom, to: nextTo, amount: nextAmt });
  };

  const expenseHref = (() => {
    const p = new URLSearchParams({ type: "withdrawal" });
    if (fromCode !== ctx.primaryCode && evaluated) {
      p.set("amount", evaluated);
      p.set("foreignCode", fromCode);
    } else if (toCode !== ctx.primaryCode && converted) {
      p.set("amount", converted);
      p.set("foreignCode", toCode);
    } else if (evaluated) {
      p.set("amount", evaluated);
    }
    return `/new?${p.toString()}`;
  })();

  return (
    <div data-no-swipe="true" className="flex flex-1 flex-col justify-between gap-3">
      <div className="flex flex-col gap-2.5">
        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1.5">
          <Select
            aria-label="Convert from currency"
            value={fromCode}
            onChange={(e) => {
              setFromState(e.target.value);
              updatePrefs(e.target.value, toCode, amountExpr);
              recordRecentForeignCurrency(e.target.value, ctx.primaryCode);
            }}
            className="h-9 text-base md:text-xs"
          >
            {currencies.map((c) => (
              <option key={c.code} value={c.code}>
                {c.code}
              </option>
            ))}
          </Select>

          <button
            type="button"
            data-compact-control="true"
            aria-label="Swap converter currencies"
            onClick={() => {
              setFromState(toCode);
              setToState(fromCode);
              updatePrefs(toCode, fromCode, amountExpr);
            }}
            className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 text-muted transition hover:text-primary active:scale-95"
          >
            <ArrowLeftRight className="size-3.5" aria-hidden />
          </button>

          <Select
            aria-label="Convert to currency"
            value={toCode}
            onChange={(e) => {
              setToState(e.target.value);
              updatePrefs(fromCode, e.target.value, amountExpr);
              recordRecentForeignCurrency(e.target.value, ctx.primaryCode);
            }}
            className="h-9 text-base md:text-xs"
          >
            {currencies.map((c) => (
              <option key={c.code} value={c.code}>
                {c.code}
              </option>
            ))}
          </Select>
        </div>

        <div className="relative">
          <Input
            aria-label="Amount to convert"
            type="text"
            inputMode="decimal"
            autoCapitalize="none"
            enterKeyHint="done"
            value={amountExpr}
            onChange={(e) => {
              setAmountExpr(e.target.value);
              updatePrefs(fromCode, toCode, e.target.value);
            }}
            placeholder="100"
            className="tabular h-10 pr-14 text-base font-semibold"
          />
          <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-[11px] font-bold text-muted">
            {fromCode}
          </span>
        </div>

        <div className="flex flex-wrap gap-1">
          {chips.map((amt) => (
            <button
              key={amt}
              type="button"
              data-compact-control="true"
              onClick={() => {
                setAmountExpr(String(amt));
                updatePrefs(fromCode, toCode, String(amt));
              }}
              className="rounded-lg border border-border bg-surface-2/70 px-2 py-0.5 text-[11px] font-semibold text-fg tabular transition hover:border-primary/40 hover:text-primary active:scale-95"
            >
              {formatConvertedAmount(String(amt))}
            </button>
          ))}
        </div>

        <div className="rounded-xl border border-primary/20 bg-primary-soft/35 px-3 py-2.5">
          <div className="flex items-baseline justify-between gap-2">
            <span className="tabular text-xl font-bold text-fg">
              {converted ? formatConvertedAmount(converted) : "—"}
            </span>
            <span className="text-xs font-bold text-primary">{toCode}</span>
          </div>
          <p className="mt-0.5 truncate font-mono text-[11px] text-muted tabular">
            {effectiveRate
              ? `1 ${fromCode} = ${formatRate(effectiveRate)} ${toCode}${marketRate && !storedResolved ? " · Live" : ""}`
              : "Add or sync a rate in Exchange"}
          </p>
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <Link
          href={expenseHref}
          className="inline-flex items-center gap-1 rounded-full bg-primary px-2.5 py-1 text-xs font-semibold text-primary-fg transition hover:opacity-95 active:scale-95"
        >
          <ArrowUpRight className="size-3.5" aria-hidden />
          <span>Log Expense</span>
        </Link>
        <Link
          href={`/exchange?from=${encodeURIComponent(fromCode)}&to=${encodeURIComponent(toCode)}${evaluated ? `&amount=${encodeURIComponent(evaluated)}` : ""}`}
          className="inline-flex items-center gap-0.5 text-xs font-semibold text-primary hover:underline"
        >
          <span>Full Hub</span>
          <ChevronRight className="size-3.5" aria-hidden />
        </Link>
      </div>
    </div>
  );
}

function ExchangeRatesWatchlistWidget({
  ctx,
  limit,
}: {
  ctx: ExtraCardContext;
  limit: number;
}) {
  const currenciesQ = useCurrencies();
  const [flipped, setFlipped] = useState(false);
  const [prefsRev, setPrefsRev] = useState(0);

  useEffect(() => {
    return subscribeWatchlistPrefs(() => setPrefsRev((v) => v + 1));
  }, []);

  const enabledCodes = useMemo(() => {
    const list = normalizeExchangeCurrencies(currenciesQ.data, ctx.primaryCode)
      .filter((c) => c.enabled)
      .map((c) => c.code);
    if (list.length > 0) return list;
    return [ctx.primaryCode, ...ctx.balancesByCurrency.map((b) => b.code)];
  }, [currenciesQ.data, ctx.primaryCode, ctx.balancesByCurrency]);

  const enabledCodesKey = enabledCodes.join(",");
  const ratesQ = useQuery({
    queryKey: ["exchange-rates", enabledCodesKey, ctx.primaryCode],
    queryFn: () =>
      api.exchangeRates(enabledCodesKey ? enabledCodesKey.split(",") : [], ctx.primaryCode),
    enabled: enabledCodes.length > 1,
    staleTime: 60_000,
  });

  const marketQ = useQuery({
    queryKey: ["market-fx-rates", ctx.primaryCode],
    queryFn: () => fetchMarketReferenceRates(ctx.primaryCode),
    enabled: enabledCodes.length > 1,
    staleTime: 30 * 60_000,
    retry: false,
  });

  const { pinned, travelCurrency, recentForeignCodes } = useMemo(
    () => ({
      pinned: loadPinnedPairs(),
      travelCurrency: loadTravelCurrency(),
      recentForeignCodes: loadRecentForeignCurrencies(),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [prefsRev],
  );

  const storedRates = ratesQ.data ?? [];
  const watchlist = buildEffectiveWatchlist({
    pinnedPairs: pinned,
    primaryCode: ctx.primaryCode,
    enabledCodes,
    storedRates,
    travelCurrency,
    recentForeignCodes,
    limit,
  });

  const rows = watchlist.map((p) => {
    const f = flipped ? p.to : p.from;
    const t = flipped ? p.from : p.to;
    const resolved = resolveRateFromList(storedRates, f, t, ctx.primaryCode);
    const marketRate = !resolved ? resolveMarketRate(marketQ.data, f, t) : null;
    const rate = resolved?.rate ?? marketRate ?? null;
    return { from: f, to: t, rate, date: resolved?.date, isMarket: Boolean(!resolved && marketRate) };
  });

  return (
    <div className="flex flex-1 flex-col justify-between gap-2.5">
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold tracking-wider text-muted uppercase">
            Watched pairs{travelCurrency ? ` · ${travelCurrency}` : ""}
          </span>
          <button
            type="button"
            data-compact-control="true"
            onClick={() => setFlipped((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg border border-border bg-surface-2 px-2 py-0.5 text-[11px] font-semibold text-fg transition hover:border-primary/40 hover:text-primary active:scale-95"
          >
            <ArrowLeftRight className="size-3" aria-hidden />
            <span>Flip</span>
          </button>
        </div>

        {rows.length === 0 ? (
          <EmptyState title="No foreign currencies yet">
            Enable another currency or save a rate in Currency Exchange.
          </EmptyState>
        ) : (
          <ul className="divide-y divide-border/70">
            {rows.map((r) => (
              <li key={`${r.from}-${r.to}`} className="py-1 first:pt-0 last:pb-0">
                <Link
                  href={`/exchange?from=${encodeURIComponent(r.from)}&to=${encodeURIComponent(r.to)}`}
                  className="interactive-row flex min-h-[40px] items-center justify-between gap-2 rounded-lg px-1.5 py-1.5 transition-all duration-150 hover:bg-surface-2 active:scale-[0.98]"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Badge tone="primary" className="shrink-0">
                      {r.from} → {r.to}
                    </Badge>
                    {r.isMarket ? (
                      <span className="truncate text-[11px] text-primary">Live</span>
                    ) : (
                      r.date && (
                        <span className="truncate text-[11px] text-muted">
                          {formatDate(r.date)}
                        </span>
                      )
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-xs font-bold tabular text-fg">
                    {r.rate ? `${formatRate(r.rate)} ${r.to}` : "—"}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex items-center justify-between pt-0.5">
        <Link
          href="/exchange"
          className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2 px-3 py-1 text-xs font-semibold text-fg transition hover:bg-surface-3 active:scale-95"
        >
          <span>Open Exchange Hub</span>
        </Link>
      </div>
    </div>
  );
}
