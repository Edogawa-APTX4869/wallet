"use client";

import { useCallback, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import {
  BarChart3,
  Calendar,
  CreditCard,
  Download,
  PieChart,
  Target,
  TrendingUp,
} from "lucide-react";
import Decimal from "decimal.js";
import { api } from "@/lib/firefly/api";
import { useUniversalFilter } from "@/lib/filter-context";
import { useAccounts, useCurrencies, usePrimaryCurrency, useRatesToPrimary } from "@/lib/hooks";
import { isLoanPrincipalOrForgivenessSplit, rollupCategoriesHierarchy, sortAndFilterBudgetRows } from "@/lib/budget-analytics";
import { convertCurrencyAmount, convertSplitAmountToCurrency, paddedBudgetLimitRange, resolveBudgetPeriodRow } from "@/lib/budget-periods";
import { getLiabilityRemainingAmount, isLiabilityAccount } from "@/lib/liability-actions";
import { buildTransactionsCsv, downloadTextFile } from "@/lib/transaction-tools";
import { isoDate } from "@/lib/utils";
import { Button, PageHeader } from "@/components/ui";
import { useToast } from "@/components/providers";
import { AnimatedTabs, type TabItem } from "@/components/animated-tabs";
import { SwipeableWidget } from "@/components/swipeable-widget";
import { DesktopStickyFilterBar } from "@/components/filter-bar-desktop";
import { MobileFilterDock } from "@/components/filter-dock-mobile";
import {
  buildAccountsReportCsv,
  buildBudgetsReportCsv,
  buildOutlookBillsReportCsv,
  buildSpendingReportCsv,
} from "./components/reports-math";
import { BalanceTab } from "./components/balance-tab";
import { CashFlowTab } from "./components/cashflow-tab";
import { SpendingTab } from "./components/spending-tab";
import { BudgetsReportTab } from "./components/budgets-report-tab";
import { OutlookTab } from "./components/outlook-tab";
import { DebtTab } from "./components/debt-tab";

export type ReportTabKey = "balance" | "cash-flow" | "spending" | "budgets" | "outlook" | "debt";

const REPORT_TABS: TabItem<ReportTabKey>[] = [
  { key: "balance", label: "Balance", icon: TrendingUp },
  { key: "cash-flow", label: "Cash-flow", icon: BarChart3 },
  { key: "spending", label: "Spending", icon: PieChart },
  { key: "budgets", label: "Budgets", icon: Target },
  { key: "outlook", label: "Cash Outlook", icon: Calendar },
  { key: "debt", label: "Credit & Debt", icon: CreditCard },
];

function normalizeTabKey(tab?: string | null): ReportTabKey {
  if (!tab) return "balance";
  const lower = tab.toLowerCase();
  if (lower === "balance") return "balance";
  if (lower === "cashflow" || lower === "cash-flow") return "cash-flow";
  if (lower === "spending" || lower === "categories") return "spending";
  if (lower === "budgets" || lower === "budget") return "budgets";
  if (lower === "outlook" || lower === "projection") return "outlook";
  if (lower === "credit" || lower === "debt" || lower === "liabilities") return "debt";
  return "balance";
}

export function ReportsClient() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const qc = useQueryClient();
  const toast = useToast();
  const [exportingCsv, setExportingCsv] = useState(false);

  // Tab synchronization from URL ?tab=...
  const currentTab = useMemo(() => {
    return normalizeTabKey(searchParams.get("tab"));
  }, [searchParams]);

  const handleTabChange = useCallback(
    (key: ReportTabKey) => {
      const sp = new URLSearchParams(searchParams.toString());
      sp.set("tab", key);
      router.replace(`${pathname}?${sp.toString()}`, { scroll: false });
    },
    [router, pathname, searchParams],
  );

  // Universal Filter Engine integration
  const {
    startDate,
    endDate,
    priorPeriod,
    selectedAccountIds,
    filterAccounts,
    isAccountIncluded,
  } = useUniversalFilter();

  const accountsQ = useAccounts("all");
  const currenciesQ = useCurrencies();
  const primaryQ = usePrimaryCurrency();

  // All currency codes across accounts AND enabled currencies so FX resolution works even for splits/bills
  const allCurrencyCodes = useMemo(() => {
    const codes = new Set<string>();
    for (const a of accountsQ.data ?? []) {
      if (a.attributes.currency_code) codes.add(a.attributes.currency_code.trim().toUpperCase());
    }
    for (const c of currenciesQ.data ?? []) {
      if (c.attributes.enabled !== false && c.attributes.code) {
        codes.add(c.attributes.code.trim().toUpperCase());
      }
    }
    return [...codes];
  }, [accountsQ.data, currenciesQ.data]);
  const ratesToPrimaryQ = useRatesToPrimary(allCurrencyCodes, endDate);

  const primary = primaryQ.data;
  const primaryCode = primary?.code || "USD";
  const primaryDecimals = primary?.decimal_places ?? 2;

  // Currency converter to primary currency
  const toPrimary = useCallback(
    (amount: string | number | Decimal, code?: string | null): Decimal => {
      const d = new Decimal(amount || 0);
      const clean = (code || "").trim().toUpperCase();
      if (!clean || clean === primaryCode.toUpperCase()) return d;
      const map = ratesToPrimaryQ.data;
      const r =
        map?.[clean] ??
        map?.[code!] ??
        Object.entries(map ?? {}).find(([k]) => k.trim().toUpperCase() === clean)?.[1];
      return r ? d.mul(r.rate) : d;
    },
    [primaryCode, ratesToPrimaryQ.data],
  );

  // Filtered asset accounts obeying Universal Filter net worth & account selection
  const filteredAssetAccounts = useMemo(() => {
    const rawAssetAccounts = (accountsQ.data ?? []).filter((a) => {
      const type = String(a.attributes.type || "").toLowerCase();
      const role = a.attributes.account_role;
      const isDebt =
        type.includes("liabilit") ||
        type.includes("loan") ||
        type.includes("debt") ||
        type.includes("mortgage") ||
        Boolean(a.attributes.liability_type) ||
        role === "ccAsset";

      if (isDebt) return false;
      return (type === "asset" || type === "cash" || type === "default") && a.attributes.active !== false;
    });

    return filterAccounts(rawAssetAccounts);
  }, [accountsQ.data, filterAccounts]);

  const handleExportCsv = useCallback(async () => {
    setExportingCsv(true);
    try {
      const allAccs = accountsQ.data ?? [];
      const liabilityAccountIds = new Set(allAccs.filter(isLiabilityAccount).map((a) => String(a.id)));
      const todayIso = isoDate();

      if (currentTab === "balance") {
        const csv = buildAccountsReportCsv(
          filteredAssetAccounts.map((acc) => {
            const nativeBal = new Decimal(acc.attributes.current_balance || 0);
            const primBal = toPrimary(nativeBal, acc.attributes.currency_code);
            return {
              name: acc.attributes.name,
              type: acc.attributes.account_role || acc.attributes.type,
              currency: acc.attributes.currency_code || primaryCode,
              balance: nativeBal.toFixed(acc.attributes.currency_decimal_places ?? 2),
              balancePrimary: primBal.toFixed(primaryDecimals),
              primaryCurrency: primaryCode,
            };
          }),
        );
        downloadTextFile(`wallet-report-balance-${startDate}-${endDate}.csv`, csv);
        toast(`Exported ${filteredAssetAccounts.length} accounts`, "success");
        return;
      }

      if (currentTab === "debt") {
        const debtAccounts = allAccs.filter((a) => {
          const t = String(a.attributes.type || "").toLowerCase();
          return (
            (isLiabilityAccount(a) || a.attributes.account_role === "ccAsset" || t.includes("liabilit")) &&
            a.attributes.active !== false
          );
        });
        const csv = buildAccountsReportCsv(
          debtAccounts.map((acc) => {
            const isCc =
              acc.attributes.liability_type === "credit_card" ||
              acc.attributes.liability_type === "credit card" ||
              acc.attributes.account_role === "ccAsset";
            const nativeBal =
              isCc && !acc.attributes.liability_direction
                ? new Decimal(acc.attributes.current_balance || 0).abs()
                : getLiabilityRemainingAmount(acc);
            const primBal = toPrimary(nativeBal, acc.attributes.currency_code);
            return {
              name: acc.attributes.name,
              type: isCc
                ? "Credit Card"
                : acc.attributes.liability_direction === "credit"
                  ? "Loan (Owed to me)"
                  : "Debt (I owe)",
              currency: acc.attributes.currency_code || primaryCode,
              balance: nativeBal.toFixed(acc.attributes.currency_decimal_places ?? 2),
              balancePrimary: primBal.toFixed(primaryDecimals),
              primaryCurrency: primaryCode,
            };
          }),
        );
        downloadTextFile(`wallet-report-debt-${todayIso}.csv`, csv);
        toast(`Exported ${debtAccounts.length} credit & debt accounts`, "success");
        return;
      }

      if (currentTab === "cash-flow") {
        const list = await qc.ensureQueryData({
          queryKey: ["reports", "cashflow-transactions", startDate, endDate],
          queryFn: () => api.transactionsInRange(startDate, endDate),
          staleTime: 60_000,
        });
        const selectedSet = selectedAccountIds.length > 0 ? new Set(selectedAccountIds) : null;
        const filtered = list.filter((g) =>
          g.attributes.transactions.some((s) => {
            if (selectedSet) {
              return (
                (s.source_id && selectedSet.has(String(s.source_id))) ||
                (s.destination_id && selectedSet.has(String(s.destination_id)))
              );
            }
            return (
              !s.source_id ||
              isAccountIncluded(null, String(s.source_id)) ||
              !s.destination_id ||
              isAccountIncluded(null, String(s.destination_id))
            );
          }),
        );
        downloadTextFile(`wallet-report-cashflow-${startDate}-${endDate}.csv`, buildTransactionsCsv(filtered));
        toast(`Exported ${filtered.length} transactions`, "success");
        return;
      }

      if (currentTab === "spending") {
        const [insightEntries, uncatEntries, txs] = await Promise.all([
          qc.ensureQueryData({
            queryKey: ["reports", "insight-categories", startDate, endDate, selectedAccountIds.join(",")],
            queryFn: () => api.insightExpenseCategory(startDate, endDate, selectedAccountIds),
            staleTime: 60_000,
          }),
          qc.ensureQueryData({
            queryKey: ["reports", "insight-no-category", startDate, endDate, selectedAccountIds.join(",")],
            queryFn: () => api.insightExpenseNoCategory(startDate, endDate, selectedAccountIds),
            staleTime: 60_000,
          }),
          qc.ensureQueryData({
            queryKey: ["reports", "spending-transactions", startDate, endDate],
            queryFn: () => api.transactionsInRange(startDate, endDate, "withdrawal"),
            staleTime: 60_000,
          }),
        ]);
        const rawCurrent: Array<{ name: string; amount: Decimal }> = [];
        if (insightEntries.length > 0 || uncatEntries.length > 0) {
          for (const e of insightEntries) {
            rawCurrent.push({
              name: e.name?.trim() || "Uncategorized",
              amount: toPrimary(new Decimal(e.difference_float || e.difference || 0).abs(), e.currency_code),
            });
          }
          for (const e of uncatEntries) {
            rawCurrent.push({
              name: "Uncategorized",
              amount: toPrimary(new Decimal(e.difference_float || e.difference || 0).abs(), e.currency_code),
            });
          }
        } else {
          const selectedSet = selectedAccountIds.length > 0 ? new Set(selectedAccountIds) : null;
          for (const group of txs) {
            for (const split of group.attributes.transactions) {
              if (split.type !== "withdrawal") continue;
              if (isLoanPrincipalOrForgivenessSplit(split, liabilityAccountIds)) continue;
              if (selectedSet) {
                const srcOk = split.source_id && selectedSet.has(String(split.source_id));
                const destOk = split.destination_id && selectedSet.has(String(split.destination_id));
                if (!srcOk && !destOk) continue;
              }
              rawCurrent.push({
                name: split.category_name?.trim() || "Uncategorized",
                amount: toPrimary(new Decimal(split.amount || 0).abs(), split.currency_code),
              });
            }
          }
        }
        const periodDays = Math.max(
          1,
          Math.round((new Date(endDate).getTime() - new Date(startDate).getTime()) / 86_400_000) + 1,
        );
        const rolled = rollupCategoriesHierarchy({ current: rawCurrent, mode: "sub", periodDays });
        const csv = buildSpendingReportCsv(rolled.categories, primaryCode, primaryDecimals);
        downloadTextFile(`wallet-report-spending-${startDate}-${endDate}.csv`, csv);
        toast(`Exported ${rolled.categories.length} categories`, "success");
        return;
      }

      if (currentTab === "budgets") {
        const padded = paddedBudgetLimitRange(startDate, endDate);
        const [budgets, limits, txs] = await Promise.all([
          qc.ensureQueryData({
            queryKey: ["reports", "budgets", startDate, endDate],
            queryFn: () => api.budgets(startDate, endDate),
            staleTime: 60_000,
          }),
          qc.ensureQueryData({
            queryKey: ["reports", "budget-limits", padded.start, padded.end],
            queryFn: () => api.budgetLimits(padded.start, padded.end),
            staleTime: 60_000,
          }),
          qc.ensureQueryData({
            queryKey: ["reports", "budget-withdrawals", startDate, endDate],
            queryFn: () => api.transactionsInRange(startDate, endDate, "withdrawal"),
            staleTime: 60_000,
          }),
        ]);
        const currencyDecimalsByCode: Record<string, number> = {
          [primaryCode.toUpperCase()]: primaryDecimals,
        };
        for (const c of currenciesQ.data ?? []) {
          if (c.attributes.code && typeof c.attributes.decimal_places === "number") {
            currencyDecimalsByCode[c.attributes.code.toUpperCase()] = c.attributes.decimal_places;
          }
        }
        const resolvedRows = budgets.map((b) =>
          resolveBudgetPeriodRow({
            budget: b,
            limits,
            rangeStart: startDate,
            rangeEnd: endDate,
            today: todayIso,
            defaultCode: primaryCode,
            defaultDecimals: primaryDecimals,
            currencyDecimalsByCode,
            transactions: txs,
            ratesToPrimary: ratesToPrimaryQ.data,
            primaryCode,
          }),
        );
        const ordered = sortAndFilterBudgetRows(resolvedRows, {
          filter: "all",
          sortBy: "urgency",
          todayIso,
        }).filter((r) => r.active !== false || (r.monthSpent ?? r.spent).gt(0));

        const csv = buildBudgetsReportCsv(
          ordered.map((r) => {
            const limitPrimary = convertCurrencyAmount(
              r.monthLimit ?? r.limit,
              r.code,
              primaryCode,
              ratesToPrimaryQ.data,
              primaryCode,
            );
            const hasAccFilter = selectedAccountIds.length > 0;
            let spentPrimary = convertCurrencyAmount(
              r.monthSpent ?? r.spent,
              r.code,
              primaryCode,
              ratesToPrimaryQ.data,
              primaryCode,
            );
            if (hasAccFilter) {
              const accSet = new Set(selectedAccountIds);
              let sum = new Decimal(0);
              for (const g of txs) {
                for (const s of g.attributes.transactions) {
                  if (s.type !== "withdrawal" || isLoanPrincipalOrForgivenessSplit(s, liabilityAccountIds)) continue;
                  const srcOk = s.source_id && accSet.has(String(s.source_id));
                  const destOk = s.destination_id && accSet.has(String(s.destination_id));
                  if (!srcOk && !destOk) continue;
                  if (
                    (s.budget_id && String(s.budget_id) === String(r.id)) ||
                    (s.budget_name && s.budget_name.trim().toLowerCase() === r.name.trim().toLowerCase())
                  ) {
                    sum = sum.plus(convertSplitAmountToCurrency(s, primaryCode, ratesToPrimaryQ.data, primaryCode));
                  }
                }
              }
              spentPrimary = sum;
            }
            const remaining = limitPrimary.minus(spentPrimary);
            const pct = limitPrimary.gt(0) ? spentPrimary.div(limitPrimary).mul(100).toFixed(1) : "0.0";
            return {
              name: r.name,
              limit: limitPrimary.toFixed(primaryDecimals),
              spent: spentPrimary.toFixed(primaryDecimals),
              remaining: remaining.toFixed(primaryDecimals),
              pctUsed: pct,
              currency: primaryCode,
            };
          }),
        );
        downloadTextFile(`wallet-report-budgets-${startDate}-${endDate}.csv`, csv);
        toast(`Exported ${ordered.length} budgets`, "success");
        return;
      }

      if (currentTab === "outlook") {
        const d30 = new Date();
        d30.setDate(d30.getDate() + 30);
        const todayPlus30 = isoDate(d30);
        const [bills, recurrences] = await Promise.all([
          qc.ensureQueryData({
            queryKey: ["reports", "outlook-bills", todayIso, todayPlus30],
            queryFn: () => api.bills(todayIso, todayPlus30),
            staleTime: 60_000,
          }),
          qc.ensureQueryData({
            queryKey: ["reports", "outlook-recurrences"],
            queryFn: api.recurrences,
            staleTime: 60_000,
          }),
        ]);
        const rows: Array<{
          name: string;
          frequency: string;
          nextDue: string;
          expectedAmount: string;
          currency: string;
          status: string;
        }> = [];
        for (const b of bills) {
          if (b.attributes.active === false) continue;
          const avg = new Decimal(b.attributes.amount_min || 0).plus(b.attributes.amount_max || 0).div(2);
          rows.push({
            name: b.attributes.name,
            frequency: b.attributes.repeat_freq || "bill",
            nextDue: (b.attributes.next_expected_match || b.attributes.date || "").slice(0, 10),
            expectedAmount: avg.toFixed(b.attributes.currency_decimal_places ?? 2),
            currency: b.attributes.currency_code || primaryCode,
            status: (b.attributes.paid_dates?.length ?? 0) > 0 ? "Paid" : "Unpaid",
          });
        }
        for (const r of recurrences) {
          if (r.attributes.active === false || r.attributes.type === "transfer") continue;
          const tx = r.attributes.transactions?.[0];
          if (!tx) continue;
          rows.push({
            name: r.attributes.title,
            frequency: r.attributes.repetitions?.[0]?.type || "recurring",
            nextDue: (r.attributes.first_date || "").slice(0, 10),
            expectedAmount: new Decimal(tx.amount || 0).abs().toFixed(tx.currency_decimal_places ?? 2),
            currency: tx.currency_code || primaryCode,
            status: r.attributes.type === "deposit" ? "Scheduled income" : "Scheduled expense",
          });
        }
        downloadTextFile(`wallet-report-outlook-${todayIso}.csv`, buildOutlookBillsReportCsv(rows));
        toast(`Exported ${rows.length} upcoming obligations`, "success");
      }
    } catch (err) {
      toast((err as Error).message || "Could not export report CSV", "error");
    } finally {
      setExportingCsv(false);
    }
  }, [
    accountsQ.data,
    currenciesQ.data,
    currentTab,
    endDate,
    filteredAssetAccounts,
    isAccountIncluded,
    primaryCode,
    primaryDecimals,
    qc,
    ratesToPrimaryQ.data,
    selectedAccountIds,
    startDate,
    toast,
    toPrimary,
  ]);

  return (
    <div className="flex flex-col gap-3 sm:gap-5 pb-4 lg:pb-8">
      {/* Page Header */}
      <PageHeader
        title="Statistics & Reports"
        subtitle="Deep financial analytics, budget adherence, cash-flow velocity, spending breakdowns, and forward projections."
        actions={
          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-compact-control="true"
            className="h-9 w-full min-h-0 sm:w-auto"
            loading={exportingCsv}
            onClick={handleExportCsv}
          >
            <Download className="size-4" aria-hidden />
            <span>Export CSV</span>
          </Button>
        }
      />

      {/* Desktop Sticky Universal Filter Command Bar */}
      <DesktopStickyFilterBar />

      {/* Mobile Filter Controls (immediately reachable above charts) */}
      <MobileFilterDock />

      {/* Navigation Animated Tabs */}
      <div className="overflow-x-auto no-scrollbar py-1 -mx-3.5 px-3.5 sm:mx-0 sm:px-0">
        <AnimatedTabs<ReportTabKey>
          tabs={REPORT_TABS}
          activeTab={currentTab}
          onChange={handleTabChange}
          ariaLabel="Report hub tabs"
          className="flex-nowrap w-max min-w-full sm:w-auto"
          tabClassName="whitespace-nowrap px-3 text-xs sm:text-sm"
        />
      </div>

      {/* Active Tab Panel (Swipeable across report tabs) */}
      <SwipeableWidget
        activeIndex={Math.max(0, REPORT_TABS.findIndex((t) => t.key === currentTab))}
        totalViews={REPORT_TABS.length}
        viewLabels={REPORT_TABS.map((t) => String(t.label))}
        onIndexChange={(idx) => {
          const target = REPORT_TABS[idx];
          if (target) handleTabChange(target.key);
        }}
      >
        <div key={currentTab}>
          {currentTab === "balance" && (
            <BalanceTab
              startDate={startDate}
              endDate={endDate}
              priorPeriod={priorPeriod}
              accounts={filteredAssetAccounts}
              allAccounts={accountsQ.data ?? []}
              primaryCode={primaryCode}
              primaryDecimals={primaryDecimals}
              toPrimary={toPrimary}
              isAccountIncluded={isAccountIncluded}
              selectedAccountIds={selectedAccountIds}
            />
          )}

          {currentTab === "cash-flow" && (
            <CashFlowTab
              startDate={startDate}
              endDate={endDate}
              accounts={filteredAssetAccounts}
              allAccounts={accountsQ.data ?? []}
              primaryCode={primaryCode}
              primaryDecimals={primaryDecimals}
              toPrimary={toPrimary}
              selectedAccountIds={selectedAccountIds}
              isAccountIncluded={isAccountIncluded}
            />
          )}

          {currentTab === "spending" && (
            <SpendingTab
              startDate={startDate}
              endDate={endDate}
              priorPeriod={priorPeriod}
              accounts={filteredAssetAccounts}
              allAccounts={accountsQ.data ?? []}
              primaryCode={primaryCode}
              primaryDecimals={primaryDecimals}
              toPrimary={toPrimary}
              selectedAccountIds={selectedAccountIds}
            />
          )}

          {currentTab === "budgets" && (
            <BudgetsReportTab
              startDate={startDate}
              endDate={endDate}
              primaryCode={primaryCode}
              primaryDecimals={primaryDecimals}
              ratesToPrimary={ratesToPrimaryQ.data}
              allAccounts={accountsQ.data ?? []}
              selectedAccountIds={selectedAccountIds}
            />
          )}

          {currentTab === "outlook" && (
            <OutlookTab
              accounts={filteredAssetAccounts}
              allAccounts={accountsQ.data ?? []}
              selectedAccountIds={selectedAccountIds}
              primaryCode={primaryCode}
              primaryDecimals={primaryDecimals}
              toPrimary={toPrimary}
            />
          )}

          {currentTab === "debt" && (
            <DebtTab
              allAccounts={accountsQ.data ?? []}
              primaryCode={primaryCode}
              primaryDecimals={primaryDecimals}
              toPrimary={toPrimary}
            />
          )}
        </div>
      </SwipeableWidget>
    </div>
  );
}
