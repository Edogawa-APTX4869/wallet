"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CreditCard,
  HandHeart,
  Landmark,
  Plus,
  RotateCcw,
  Search,
  Store,
  Wallet,
  X,
  GitMerge,
} from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Account, Category, Resource } from "@/lib/firefly/types";
import type { DashboardPreferences } from "@/lib/dashboard-cards";
import {
  applyAccountDisplayOptions,
  buildLiabilityActionHref,
  buildLiabilityUpdatePayload,
  countAccountsByStatus,
  filterAccountsByStatus,
  isLiabilityAccount,
  isLiabilitySettled,
  type AccountSortMode,
  type AccountStatusFilter,
  type LiabilityCategoryPrefs,
} from "@/lib/liability-actions";
import { companionFetch } from "@/lib/offline-sync";
import { useAccounts, usePrimaryCurrency, useRatesToPrimary } from "@/lib/hooks";
import { convertAmountToPrimary, lookupResolvedRate } from "@/lib/fx/resolve";
import { cn, formatDate, isoDate } from "@/lib/utils";
import { inferAccountDefaultStyle, ResourceIconBadge } from "@/components/resource-icon";
import { CreateAccountModal } from "@/components/create-account-modal";
import { ForgiveLoanModal } from "@/components/forgive-loan-modal";
import { useToast } from "@/components/providers";
import { accountHref } from "@/lib/native-wallet";
import { formatAccountRole } from "./[id]/account-detail-client";
import { MergePayeesModal } from "@/components/merge-payees-modal";
import { AnimatedTabs, Badge, Button, Card, EmptyState, ErrorBox, Input, Money, PageHeader, Select, Skeleton } from "@/components/ui";

type GroupKey = "asset" | "liabilities" | "expense" | "revenue";

const GROUPS: { key: GroupKey; label: string; icon: typeof Wallet; types: Set<string> }[] = [
  { key: "asset", label: "Asset accounts", icon: Landmark, types: new Set(["asset", "cash"]) },
  {
    key: "liabilities",
    label: "Liabilities",
    icon: CreditCard,
    types: new Set(["liability", "liabilities", "loan", "debt", "mortgage"]),
  },
  { key: "expense", label: "Expense accounts", icon: Store, types: new Set(["expense"]) },
  { key: "revenue", label: "Revenue accounts", icon: Building2, types: new Set(["revenue"]) },
];

export function AccountsClient() {
  const accountsQ = useAccounts("all");
  const primaryQ = usePrimaryCurrency();
  const categoriesQ = useQuery({
    queryKey: ["categories-list"],
    queryFn: () => api.categories(),
    staleTime: 5 * 60_000,
  });
  const dashboardPrefsQ = useQuery({
    queryKey: ["dashboard-prefs"],
    queryFn: async () => {
      try {
        const json = await companionFetch<{ data?: DashboardPreferences }>("/api/companion/dashboard");
        return json.data ?? null;
      } catch {
        return null;
      }
    },
    staleTime: 60_000,
  });
  const qc = useQueryClient();
  const [mergeOpen, setMergeOpen] = useState(false);
  const toast = useToast();
  const searchParams = useSearchParams();
  const router = useRouter();
  const rawTab = searchParams.get("tab") as GroupKey | null;
  const tab: GroupKey = GROUPS.some((g) => g.key === rawTab) ? (rawTab as GroupKey) : "asset";
  const setTab = (next: GroupKey) => router.replace(`/accounts?tab=${next}`, { scroll: false });
  const rawStatus = searchParams.get("status") as AccountStatusFilter | null;
  const [statusFilter, setStatusFilter] = useState<AccountStatusFilter>(
    rawStatus === "inactive" || rawStatus === "all" ? rawStatus : "active",
  );
  const [sortBy, setSortBy] = useState<AccountSortMode>("default");
  const [hideZeroBalance, setHideZeroBalance] = useState(false);
  const [search, setSearch] = useState("");
  const createFromQuery = searchParams.get("create") === "1" || searchParams.get("create") === "true";
  const [createOpen, setCreateOpen] = useState(false);
  const [createTypeOverride, setCreateTypeOverride] = useState<string | null>(null);
  const [createRoleOverride, setCreateRoleOverride] = useState<string | undefined>(undefined);
  const [forgiveAccount, setForgiveAccount] = useState<Resource<Account> | null>(null);
  const [assetViewMode, setAssetViewMode] = useState<"grouped" | "grid">("grouped");
  const [collapsedCategories, setCollapsedCategories] = useState<Record<string, boolean>>({
    archived: true,
  });

  const toggleActiveMut = useMutation({
    mutationFn: ({ acc, active }: { acc: Resource<Account>; active: boolean }) =>
      api.updateAccount(acc.id, buildLiabilityUpdatePayload(acc, { active })),
    onSuccess: (_res, { acc, active }) => {
      toast(active ? `Reopened ${acc.attributes.name}` : `Closed ${acc.attributes.name}`, "success");
      qc.invalidateQueries({ queryKey: ["accounts"] });
      qc.invalidateQueries({ queryKey: ["account", acc.id] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: (err) => toast((err as Error).message || "Could not update account status", "error"),
  });

  const isCreateOpen = createOpen || createFromQuery;
  const handleCloseCreate = () => {
    setCreateOpen(false);
    setCreateTypeOverride(null);
    setCreateRoleOverride(undefined);
    if (createFromQuery) {
      router.replace(`/accounts?tab=${tab}`, { scroll: false });
    }
  };

  const openCreateWithRole = (typeStr: string, roleStr?: string) => {
    setCreateTypeOverride(typeStr);
    setCreateRoleOverride(roleStr);
    setCreateOpen(true);
  };

  const toggleCategoryCollapse = (catKey: string) => {
    setCollapsedCategories((prev) => ({ ...prev, [catKey]: !prev[catKey] }));
  };
  const today = isoDate();

  useEffect(() => {
    const handler = () => setCreateOpen(true);
    window.addEventListener("ff:open-create-account", handler);
    return () => window.removeEventListener("ff:open-create-account", handler);
  }, []);

  const currentGroup = GROUPS.find((g) => g.key === tab) ?? GROUPS[0];
  const groupAccounts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (accountsQ.data ?? [])
      .filter((a) => currentGroup.types.has(a.attributes.type))
      .filter(
        (a) =>
          !q ||
          a.attributes.name.toLowerCase().includes(q) ||
          (a.attributes.currency_code ?? "").toLowerCase().includes(q) ||
          (a.attributes.iban ?? "").toLowerCase().includes(q),
      );
  }, [accountsQ.data, currentGroup, search]);

  const statusCounts = useMemo(() => countAccountsByStatus(groupAccounts), [groupAccounts]);

  const filtered = useMemo(
    () => filterAccountsByStatus(groupAccounts, statusFilter),
    [groupAccounts, statusFilter],
  );

  const codes = useMemo(
    () => filtered.map((a) => a.attributes.currency_code || "").filter(Boolean),
    [filtered],
  );
  const ratesQ = useRatesToPrimary(codes, today);
  const primary = primaryQ.data;

  const displayAccounts = useMemo(() => {
    const primaryCode = primary?.code || "BHD";
    return applyAccountDisplayOptions(filtered, {
      hideZeroBalance,
      sortBy,
      toPrimaryBalance: (acc) =>
        convertAmountToPrimary(
          acc.attributes.current_balance ?? 0,
          acc.attributes.currency_code || primaryCode,
          primaryCode,
          ratesQ.data,
        ).value,
    });
  }, [filtered, hideZeroBalance, sortBy, primary?.code, ratesQ.data]);

  // Totals per currency in the current group
  const totalsByCurrency = useMemo(() => {
    const m = new Map<string, { code: string; decimals: number; symbol?: string | null; sum: Decimal }>();
    for (const a of filtered) {
      if (statusFilter !== "inactive" && a.attributes.active === false) continue;
      const code = a.attributes.currency_code || "";
      if (!code) continue;
      const cur = m.get(code) ?? {
        code,
        decimals: a.attributes.currency_decimal_places ?? 2,
        symbol: a.attributes.currency_symbol,
        sum: new Decimal(0),
      };
      cur.sum = cur.sum.plus(a.attributes.current_balance ?? 0);
      m.set(code, cur);
    }
    return [...m.values()];
  }, [filtered, statusFilter]);

  // Categorize asset accounts into Wallet-style collapsible accordion groups
  const assetCategories = useMemo(() => {
    if (tab !== "asset") return [];
    const primaryCode = primary?.code || "BHD";

    const groupsDef: Array<{
      key: string;
      label: string;
      defaultRole?: string;
      isArchived?: boolean;
      items: Resource<Account>[];
      totalPrimary: Decimal;
      marketCodes: Set<string>;
      missingCodes: Set<string>;
    }> = [
      { key: "cash", label: "Cash", defaultRole: "cashWalletAsset", items: [], totalPrimary: new Decimal(0), marketCodes: new Set(), missingCodes: new Set() },
      { key: "checking", label: "Checking account", defaultRole: "defaultAsset", items: [], totalPrimary: new Decimal(0), marketCodes: new Set(), missingCodes: new Set() },
      { key: "cc", label: "Credit card", defaultRole: "ccAsset", items: [], totalPrimary: new Decimal(0), marketCodes: new Set(), missingCodes: new Set() },
      { key: "savings", label: "Savings account", defaultRole: "savingAsset", items: [], totalPrimary: new Decimal(0), marketCodes: new Set(), missingCodes: new Set() },
      { key: "investments", label: "Investments", defaultRole: "savingAsset", items: [], totalPrimary: new Decimal(0), marketCodes: new Set(), missingCodes: new Set() },
      { key: "general", label: "General", defaultRole: "defaultAsset", items: [], totalPrimary: new Decimal(0), marketCodes: new Set(), missingCodes: new Set() },
      { key: "archived", label: "Archived", isArchived: true, items: [], totalPrimary: new Decimal(0), marketCodes: new Set(), missingCodes: new Set() },
    ];

    const byKey = new Map(groupsDef.map((g) => [g.key, g]));

    for (const acc of displayAccounts) {
      const a = acc.attributes;
      const role = a.account_role || "";
      const nameLower = (a.name || "").toLowerCase();
      const notesLower = (a.notes || "").toLowerCase();
      const code = a.currency_code || primaryCode;
      const codeUpper = code.trim().toUpperCase();
      const conv = convertAmountToPrimary(a.current_balance ?? 0, code, primaryCode, ratesQ.data);
      const balPrimary = conv.value;
      const isNonZero = !new Decimal(a.current_balance ?? 0).isZero();

      let targetKey = "general";
      if (a.active === false || a.include_net_worth === false) {
        targetKey = "archived";
      } else if (role === "cashWalletAsset" || a.type === "cash" || nameLower.includes("cash") || nameLower.includes("wallet")) {
        targetKey = "cash";
      } else if (
        role === "ccAsset" ||
        a.liability_type === "credit_card" ||
        nameLower.includes("credit card") ||
        nameLower.includes("visa") ||
        nameLower.includes("mastercard") ||
        nameLower.includes("amex") ||
        nameLower.includes("credit")
      ) {
        targetKey = "cc";
      } else if (
        nameLower.includes("stock") ||
        nameLower.includes("etf") ||
        nameLower.includes("eft") ||
        nameLower.includes("invest") ||
        nameLower.includes("crypto") ||
        nameLower.includes("gold") ||
        notesLower.includes("investment")
      ) {
        targetKey = "investments";
      } else if (role === "savingAsset" || nameLower.includes("saving") || nameLower.includes("deposit")) {
        targetKey = "savings";
      } else if (role === "defaultAsset" || role === "sharedAsset") {
        targetKey = "checking";
      }

      const grp = byKey.get(targetKey) ?? byKey.get("general")!;
      grp.items.push(acc);
      grp.totalPrimary = grp.totalPrimary.plus(balPrimary);
      if (isNonZero && codeUpper) {
        if (conv.source === "market") {
          grp.marketCodes.add(codeUpper);
        } else if (conv.source === "missing" && !ratesQ.isLoading) {
          grp.missingCodes.add(codeUpper);
        } else if (lookupResolvedRate(ratesQ.data, codeUpper)?.source === "market") {
          grp.marketCodes.add(codeUpper);
        }
      }
    }

    return groupsDef.filter((g) => g.items.length > 0);
  }, [tab, displayAccounts, primary?.code, ratesQ.data, ratesQ.isLoading]);

  return (
    <div className="flex flex-col gap-3 sm:gap-5">
      <PageHeader
        title="Accounts"
        subtitle="Balances across all currencies with automatic conversion to your main currency"
        actions={
          <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:items-center">
            <Button
              size="sm"
              data-compact-control="true"
              className="h-9 min-h-0 w-full justify-center whitespace-nowrap sm:w-auto"
              onClick={() => openCreateWithRole(tab)}
            >
              <Plus className="size-4 shrink-0" aria-hidden /> New account
            </Button>
            <Link href="/new?type=transfer" className="w-full sm:w-auto">
              <Button
                size="sm"
                variant="secondary"
                data-compact-control="true"
                className="h-9 min-h-0 w-full justify-center whitespace-nowrap sm:w-auto"
              >
                <ArrowLeftRight className="size-4 shrink-0" aria-hidden /> New transfer
              </Button>
            </Link>
          </div>
        }
      />

      <div className="flex flex-col gap-2.5 sm:gap-3">
        <div className="-mx-3.5 overflow-x-auto px-3.5 no-scrollbar sm:mx-0 sm:px-0">
          <AnimatedTabs
            tabs={GROUPS}
            activeTab={tab}
            onChange={setTab}
            ariaLabel="Account groups"
            className="w-max min-w-full flex-nowrap sm:w-auto sm:min-w-0"
            tabClassName="h-10 min-h-0 whitespace-nowrap px-3 text-xs sm:h-11 sm:px-4 sm:text-sm"
          />
        </div>

        <div className="flex w-full flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="-mx-3.5 flex items-center gap-1.5 overflow-x-auto px-3.5 no-scrollbar sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0 sm:gap-2">
            <div
              role="group"
              aria-label="Filter accounts by status"
              className="flex shrink-0 items-center gap-0.5 rounded-xl border border-border bg-surface-2 p-0.5 text-xs"
            >
              {(
                [
                  { key: "active", label: "Active", count: statusCounts.active },
                  { key: "inactive", label: "Inactive", count: statusCounts.inactive },
                  { key: "all", label: "All", count: statusCounts.all },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  data-compact-control="true"
                  aria-pressed={statusFilter === opt.key}
                  onClick={() => setStatusFilter(opt.key)}
                  className={cn(
                    "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg px-2.5 font-semibold transition-colors",
                    statusFilter === opt.key ? "bg-surface text-fg shadow-2xs" : "text-muted hover:text-fg",
                  )}
                >
                  <span>{opt.label}</span>
                  <span className="font-mono text-[11px] opacity-75">{opt.count}</span>
                </button>
              ))}
            </div>

            <button
              type="button"
              data-compact-control="true"
              aria-pressed={hideZeroBalance}
              onClick={() => setHideZeroBalance((v) => !v)}
              className={cn(
                "inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xl border px-3 text-xs font-semibold transition-colors",
                hideZeroBalance
                  ? "border-primary bg-primary-soft text-primary"
                  : "border-border bg-surface text-muted hover:text-fg",
              )}
            >
              Hide 0-bal
            </button>

            {(tab === "expense" || tab === "revenue") && (
              <button
                type="button"
                data-compact-control="true"
                onClick={() => setMergeOpen(true)}
                className="inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xl border border-border bg-surface px-3 text-xs font-semibold text-muted transition-colors hover:text-fg"
              >
                <GitMerge className="size-3.5" aria-hidden /> Merge payees
              </button>
            )}
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <Select
              aria-label="Sort accounts"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as AccountSortMode)}
              className="h-9 w-full text-base sm:w-auto sm:min-w-[150px] md:text-xs"
            >
              <option value="default">Sort: Default</option>
              <option value="balance-desc">Balance: High → Low</option>
              <option value="balance-asc">Balance: Low → High</option>
              <option value="name-asc">Name: A → Z</option>
            </Select>

            <div className="relative w-full min-w-0 sm:w-56">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
              <Input
                type="text"
                inputMode="search"
                enterKeyHint="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search accounts…"
                aria-label="Search accounts"
                className={cn("h-9 pl-9 text-base md:text-sm", search && "pr-9")}
              />
              {search && (
                <button
                  type="button"
                  data-compact-control="true"
                  onClick={() => setSearch("")}
                  aria-label="Clear search"
                  className="absolute top-1/2 right-2.5 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-muted transition-all hover:bg-surface-2 hover:text-fg active:scale-90"
                >
                  <X className="size-3.5" aria-hidden />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {totalsByCurrency.length > 0 && (tab === "asset" || tab === "liabilities") && (
        <div key={`totals-${tab}-${statusFilter}`} className="animate-tab-enter flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-muted">
              {statusFilter === "inactive" ? "Inactive totals:" : "Active totals:"}
            </span>
            {totalsByCurrency.map((t) => (
              <Badge key={t.code} tone="primary" className="px-2.5 py-1 text-xs transition-transform hover:scale-105 select-none">
                <Money animated amount={t.sum.toString()} code={t.code} decimals={t.decimals} symbol={t.symbol} />
              </Badge>
            ))}
          </div>

          {tab === "asset" && statusFilter !== "inactive" && (
            <div className="flex items-center gap-1 rounded-xl border border-border bg-surface-2 p-0.5 text-xs">
              <button
                type="button"
                data-compact-control="true"
                onClick={() => setAssetViewMode("grouped")}
                className={cn(
                  "rounded-lg px-2.5 py-1 font-semibold transition-colors cursor-pointer",
                  assetViewMode === "grouped" ? "bg-surface text-fg shadow-2xs" : "text-muted hover:text-fg",
                )}
              >
                Grouped
              </button>
              <button
                type="button"
                data-compact-control="true"
                onClick={() => setAssetViewMode("grid")}
                className={cn(
                  "rounded-lg px-2.5 py-1 font-semibold transition-colors cursor-pointer",
                  assetViewMode === "grid" ? "bg-surface text-fg shadow-2xs" : "text-muted hover:text-fg",
                )}
              >
                All in Grid
              </button>
            </div>
          )}
        </div>
      )}

      <MergePayeesModal
        open={mergeOpen}
        onClose={() => setMergeOpen(false)}
        accounts={(accountsQ.data ?? []).filter((a) => a.attributes.type === tab)}
      />

      <ErrorBox error={accountsQ.error} />

      {accountsQ.isLoading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <Skeleton className="h-32" />
          <Skeleton className="h-32" />
          <Skeleton className="h-32" />
        </div>
      ) : displayAccounts.length === 0 ? (
        <div key={`empty-${tab}-${statusFilter}-${hideZeroBalance ? "nz" : "all"}`} className="animate-tab-enter">
          <EmptyState
            title={
              filtered.length > 0 && hideZeroBalance
                ? "All matching accounts have a zero balance"
                : statusFilter === "inactive"
                  ? `No inactive ${currentGroup.label.toLowerCase()} found`
                  : statusFilter === "active"
                    ? `No active ${currentGroup.label.toLowerCase()} found`
                    : `No ${currentGroup.label.toLowerCase()} found`
            }
          >
            <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
              {filtered.length > 0 && hideZeroBalance ? (
                <Button size="sm" variant="secondary" onClick={() => setHideZeroBalance(false)}>
                  Show zero-balance accounts
                </Button>
              ) : statusFilter === "inactive" ? (
                <Button size="sm" variant="secondary" onClick={() => setStatusFilter("active")}>
                  Show active accounts
                </Button>
              ) : (
                <>
                  <Button size="sm" onClick={() => openCreateWithRole(tab)}>
                    <Plus className="size-4" aria-hidden /> New account
                  </Button>
                  {statusFilter === "active" && statusCounts.inactive > 0 && (
                    <Button size="sm" variant="secondary" onClick={() => setStatusFilter("inactive")}>
                      View {statusCounts.inactive} inactive
                    </Button>
                  )}
                </>
              )}
            </div>
          </EmptyState>
        </div>
      ) : tab === "asset" && assetViewMode === "grouped" && statusFilter !== "inactive" ? (
        <div key="asset-accordions" className="animate-tab-enter flex flex-col gap-4">
          {assetCategories.map((cat) => {
            const isCollapsed = Boolean(collapsedCategories[cat.key]);
            return (
              <Card key={cat.key} className="p-0 overflow-hidden">
                {/* Category Accordion Header */}
                <button
                  type="button"
                  onClick={() => toggleCategoryCollapse(cat.key)}
                  aria-expanded={!isCollapsed}
                  className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left hover:bg-surface-2/60 transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <h2 className="text-sm sm:text-base font-bold text-fg truncate">
                      {cat.label}
                    </h2>
                  </div>

                  <div className="flex items-center gap-2.5 shrink-0 text-xs text-muted">
                    <span>
                      {cat.items.length} {cat.items.length === 1 ? "account" : "accounts"}
                    </span>
                    {!cat.isArchived && primary?.code && (
                      <span className="inline-flex flex-wrap items-center justify-end gap-1.5 font-mono font-semibold text-fg">
                        <span>
                          ·{" "}
                          <Money
                            amount={cat.totalPrimary.toFixed(primary.decimal_places ?? 2)}
                            code={primary.code}
                            decimals={primary.decimal_places ?? 2}
                          />
                        </span>
                        {cat.marketCodes.size > 0 && (
                          <span className="font-sans text-[10px] font-medium text-muted">
                            ≈ live
                          </span>
                        )}
                        {cat.missingCodes.size > 0 && (
                          <span className="rounded-full border border-warning/40 bg-warning-soft/60 px-1.5 py-0.5 font-sans text-[10px] font-medium text-warning">
                            excl. {[...cat.missingCodes].sort().join(", ")}
                          </span>
                        )}
                      </span>
                    )}
                    {isCollapsed ? (
                      <ChevronDown className="size-4 text-muted" aria-hidden="true" />
                    ) : (
                      <ChevronUp className="size-4 text-muted" aria-hidden="true" />
                    )}
                  </div>
                </button>

                {/* Collapsible Content */}
                {!isCollapsed && (
                  <div className="border-t border-border/60 divide-y divide-border/60">
                    <div className="grid gap-3 p-3 sm:p-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
                      {cat.items.map((acc) => (
                        <AccountCard
                          key={acc.id}
                          acc={acc}
                          primaryCode={primary?.code}
                          primaryDecimals={primary?.decimal_places ?? 2}
                          rateToPrimary={
                            acc.attributes.currency_code
                              ? ratesQ.data?.[acc.attributes.currency_code]?.rate?.toString()
                              : undefined
                          }
                        />
                      ))}
                    </div>

                    {!cat.isArchived && (
                      <div className="px-4 py-2.5 bg-surface-2/30">
                        <button
                          data-compact-control="true"
                          type="button"
                          onClick={() => openCreateWithRole("asset", cat.defaultRole)}
                          className="flex w-full items-center justify-between text-xs sm:text-sm font-semibold text-primary hover: opacity-90 transition cursor-pointer py-0.5"
                        >
                          <span>Add account</span>
                          <Plus className="size-4 text-primary" aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </Card>
            );
          })}

          {/* Wallet-style "Add more accounts" -> "Other (Loan, Debt, Mortgage or anything else)" */}
          <div className="flex flex-col gap-2 pt-2">
            <p className="px-1 text-xs font-semibold text-muted">Add more accounts</p>
            <Card className="p-0 overflow-hidden">
              <button
                type="button"
                onClick={() => openCreateWithRole("liability")}
                className="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left hover:bg-surface-2/60 transition-colors cursor-pointer"
              >
                <div>
                  <p className="text-sm font-bold text-primary">Other</p>
                  <p className="text-xs text-muted">Loan, Debt, Mortgage or anything else</p>
                </div>
                <Plus className="size-5 text-primary shrink-0" aria-hidden="true" />
              </button>
            </Card>
          </div>
        </div>
      ) : (
        <div key={`grid-${tab}-${statusFilter}-${sortBy}-${hideZeroBalance ? "nz" : "all"}`} className="animate-tab-enter grid gap-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 3xl:grid-cols-5">
          {displayAccounts.map((acc) => (
            <AccountCard
              key={acc.id}
              acc={acc}
              primaryCode={primary?.code}
              primaryDecimals={primary?.decimal_places ?? 2}
              rateToPrimary={
                acc.attributes.currency_code ? ratesQ.data?.[acc.attributes.currency_code]?.rate?.toString() : undefined
              }
              liabilityPrefs={dashboardPrefsQ.data?.liabilityCategories}
              categories={categoriesQ.data}
              onForgive={setForgiveAccount}
              onReopen={(item) => toggleActiveMut.mutate({ acc: item, active: true })}
              onCloseLoan={(item) => toggleActiveMut.mutate({ acc: item, active: false })}
              isUpdatingStatus={toggleActiveMut.isPending && toggleActiveMut.variables?.acc.id === acc.id}
            />
          ))}
        </div>
      )}

      <CreateAccountModal
        open={isCreateOpen}
        onClose={handleCloseCreate}
        initialType={createTypeOverride ?? tab}
        initialRole={createRoleOverride}
      />

      <ForgiveLoanModal
        open={Boolean(forgiveAccount)}
        account={forgiveAccount}
        onClose={() => setForgiveAccount(null)}
        liabilityPrefs={dashboardPrefsQ.data?.liabilityCategories}
        categories={categoriesQ.data}
      />
    </div>
  );
}

function AccountCard({
  acc,
  primaryCode,
  primaryDecimals,
  rateToPrimary,
  liabilityPrefs,
  categories,
  onForgive,
  onReopen,
  onCloseLoan,
  isUpdatingStatus,
}: {
  acc: Resource<Account>;
  primaryCode?: string;
  primaryDecimals: number;
  rateToPrimary?: string;
  liabilityPrefs?: Partial<LiabilityCategoryPrefs> | null;
  categories?: Array<Resource<Category>>;
  onForgive?: (acc: Resource<Account>) => void;
  onReopen?: (acc: Resource<Account>) => void;
  onCloseLoan?: (acc: Resource<Account>) => void;
  isUpdatingStatus?: boolean;
}) {
  const router = useRouter();
  const a = acc.attributes;
  const bal = a.current_balance ?? "0";
  const inferred = inferAccountDefaultStyle(a, Number(acc.id) || 0);
  const isForeign = primaryCode && a.currency_code && a.currency_code !== primaryCode;
  const converted =
    isForeign && rateToPrimary ? new Decimal(bal).mul(rateToPrimary).toFixed(primaryDecimals) : null;
  const isLiab = isLiabilityAccount(acc);
  const isCredit = a.liability_direction === "credit";
  const isInactive = a.active === false;
  const isSettled = isLiab && !isInactive && isLiabilitySettled(acc);

  return (
    <Card
      onClick={() => router.push(accountHref(acc.id))}
      role="link"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          router.push(accountHref(acc.id));
        }
      }}
      className={cn(
        "group card-hover-spring flex h-full flex-col justify-between gap-3 cursor-pointer hover:border-primary/50 hover:shadow-md",
        isInactive && "opacity-85",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <ResourceIconBadge
            entityType="account"
            entityId={acc.id}
            defaultIcon={inferred.icon}
            defaultColor={inferred.color}
          />
          <div className="min-w-0">
            <h3 className="truncate font-semibold transition-colors group-hover:text-primary" title={a.name}>
              {a.name}
            </h3>
            <p className="truncate text-xs text-muted">
              {formatAccountRole(a.account_role || a.liability_type || a.type)}
              {a.iban ? ` · ${a.iban}` : a.account_number ? ` · ${a.account_number}` : ""}
            </p>
          </div>
        </div>
        <div className="flex max-w-[45%] shrink-0 items-center justify-end gap-1 flex-wrap">
          {a.liability_direction && (
            <Badge tone={isCredit ? "success" : "danger"}>
              {isCredit ? "Owed to me" : "I owe"}
            </Badge>
          )}
          {isInactive && <Badge tone="warning">Inactive</Badge>}
          {a.currency_code && <Badge tone="neutral">{a.currency_code}</Badge>}
        </div>
      </div>

      <div className="flex flex-col gap-2.5">
        <div className="min-w-0">
          <p className="truncate text-xl font-bold tracking-tight">
            <Money
              amount={bal}
              code={a.currency_code}
              decimals={a.currency_decimal_places}
              symbol={a.currency_symbol}
              colored={
                a.type === "asset" ||
                a.type === "liabilities" ||
                a.type === "liability" ||
                a.type === "loan" ||
                a.type === "debt" ||
                a.type === "mortgage"
              }
              animated
            />
          </p>
          {converted && primaryCode && (
            <p className="text-xs text-muted">
              ≈ <Money amount={converted} code={primaryCode} decimals={primaryDecimals} animated />
            </p>
          )}
          {a.current_balance_date && (
            <p className="mt-1 text-[11px] text-muted">As of {formatDate(a.current_balance_date)}</p>
          )}
        </div>

        {isLiab && (
          <div
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2.5"
          >
            {isInactive ? (
              <div className="flex w-full items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted">Closed loan</span>
                {onReopen && (
                  <button
                    type="button"
                    data-compact-control="true"
                    disabled={isUpdatingStatus}
                    onClick={() => onReopen(acc)}
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-border bg-surface-2/80 px-2.5 py-1.5 text-xs font-semibold text-fg hover:bg-surface-2 transition active:scale-95 cursor-pointer disabled:opacity-50"
                  >
                    <RotateCcw className="size-3.5 shrink-0" aria-hidden />
                    <span>{isUpdatingStatus ? "Reopening…" : "Reopen"}</span>
                  </button>
                )}
              </div>
            ) : (
              <>
                {isSettled && onCloseLoan && (
                  <button
                    type="button"
                    data-compact-control="true"
                    disabled={isUpdatingStatus}
                    onClick={() => onCloseLoan(acc)}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-success/40 bg-success-soft/70 px-2.5 py-1.5 text-xs font-semibold text-success hover:bg-success-soft transition active:scale-95 cursor-pointer disabled:opacity-50"
                    title={`Mark ${a.name} as closed (inactive)`}
                  >
                    <CheckCircle2 className="size-3.5 shrink-0" aria-hidden />
                    <span>{isUpdatingStatus ? "Closing…" : "Close loan"}</span>
                  </button>
                )}

                {!isSettled && (
                  <Link
                    href={buildLiabilityActionHref({
                      account: acc,
                      action: "repay",
                      prefs: liabilityPrefs,
                      categories,
                    })}
                    data-compact-control="true"
                    className={cn(
                      "inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-semibold transition active:scale-95",
                      isCredit
                        ? "border-success/35 bg-success-soft/60 text-success hover:bg-success-soft"
                        : "border-primary/35 bg-primary-soft/60 text-primary hover:bg-primary-soft",
                    )}
                    title={
                      isCredit
                        ? `Record repayment from ${a.name} into your account (Income)`
                        : `Record payment from your account towards ${a.name} (Expense)`
                    }
                  >
                    {isCredit ? (
                      <>
                        <ArrowDownLeft className="size-3.5 shrink-0" aria-hidden />
                        <span>They paid me</span>
                      </>
                    ) : (
                      <>
                        <ArrowUpRight className="size-3.5 shrink-0" aria-hidden />
                        <span>I&apos;m paying</span>
                      </>
                    )}
                  </Link>
                )}

                <Link
                  href={buildLiabilityActionHref({
                    account: acc,
                    action: "advance",
                    prefs: liabilityPrefs,
                    categories,
                    prefillAmount: false,
                  })}
                  data-compact-control="true"
                  className="inline-flex items-center justify-center gap-1 rounded-xl border border-border bg-surface-2/70 px-2.5 py-1.5 text-xs font-medium text-fg hover:bg-surface-2 transition active:scale-95"
                  title={
                    isCredit
                      ? `Lend more money to ${a.name} (Expense)`
                      : `Record borrowing more from ${a.name} (Income)`
                  }
                >
                  <Plus className="size-3 shrink-0" aria-hidden />
                  <span>{isCredit ? "Lend" : "Borrow"}</span>
                </Link>

                {isCredit && !isSettled && onForgive && (
                  <button
                    type="button"
                    data-compact-control="true"
                    onClick={() => onForgive(acc)}
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-warning/35 bg-warning-soft/60 px-2.5 py-1.5 text-xs font-semibold text-warning hover:bg-warning-soft transition active:scale-95 cursor-pointer"
                    title={`Forgive (write off) lent loan to ${a.name}`}
                  >
                    <HandHeart className="size-3.5 shrink-0" aria-hidden />
                    <span>Forgive</span>
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
