"use client";

import { useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  CreditCard,
  ExternalLink,
  Eye,
  FolderPlus,
  Pencil,
  Play,
  Plus,
  Repeat,
  Sparkles,
  Trash2,
  Wand2,
  X,
  Zap,
} from "lucide-react";
import { api } from "@/lib/firefly/api";
import type {
  Account,
  Bill,
  Category,
  Recurrence,
  Resource,
  Rule,
  RuleGroup,
  TransactionGroup,
} from "@/lib/firefly/types";
import Decimal from "decimal.js";
import { getEnabledCurrencies } from "@/lib/currency-settings";
import { ASSET_LIKE, useAccounts, useCurrencies, usePrimaryCurrency, useRatesToPrimary } from "@/lib/hooks";
import { useOptionalUniversalFilter } from "@/lib/filter-context";
import { pushRecentAccountId, resolveDefaultAccountForList } from "@/lib/recent-selections";
import { isLiabilityAccount } from "@/lib/liability-actions";
import { companionFetch } from "@/lib/offline-sync";
import type { DashboardPreferences } from "@/lib/dashboard-cards";
import {
  resolveEffectiveBillBudgetMap,
  saveLocalBillBudgetMap,
} from "@/lib/bill-budget-links";
import { cn, formatDate, formatMoney, isoDate, isoDateTimeWithOffset, isoTime, monthRange, parseAmount } from "@/lib/utils";
import {
  buildBillPayload,
  buildNewTransactionUrlForBill,
  buildQuickPaySplit,
  computeSubscriptionBurnSummary,
  detectUntrackedSubscriptions,
  findMatchingRuleForBill,
  formatBillCadence,
  type BillFormInput,
} from "@/lib/bill-automation";
import {
  formatRecurrenceEndCondition,
  formatRepetitionSummary,
  resolveDefaultTriggerDate,
} from "@/lib/recurrence-automation";
import {
  ACTION_OPTIONS,
  buildRuleUpdateForToggle,
  getActionLabel,
  getTriggerLabel,
  TRIGGER_OPTIONS,
  validateRuleDateRange,
} from "@/lib/rule-automation";
import { ConfirmSheet } from "@/components/action-sheets";
import { AccountPicker } from "@/components/account-picker";
import { ResourceIconBadge } from "@/components/resource-icon";
import { CategoryCascadeSelect } from "@/components/category-cascade";
import { EditTransactionModal } from "@/components/edit-transaction-modal";
import { TimeInput24h } from "@/components/time-input-24h";
import { TransactionRow } from "@/components/transaction-row";
import {
  AnimatedTabs,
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
  Select,
  Skeleton,
} from "@/components/ui";
import { useToast } from "@/components/providers";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";
import {
  RecurrenceDetailModal,
  RecurrenceFormModal,
  TriggerRecurrenceModal,
} from "./recurrence-modals";
import {
  RuleBuilderModal,
  RuleDetailModal,
  RuleGroupFormModal,
  type RuleStarterTemplate,
} from "./rule-modals";
import {
  BillDetailModal,
  BillFormModal,
  CreateBillRuleModal,
} from "./bill-modals";

export { TRIGGER_OPTIONS, ACTION_OPTIONS };

type TabKey = "rules" | "recurrences" | "bills";

export function RulesClient() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const rawTab = searchParams.get("tab");
  const tab: TabKey = rawTab === "recurrences" || rawTab === "bills" ? rawTab : "rules";
  const setTab = (next: TabKey) => router.replace(`/rules?tab=${next}`, { scroll: false });

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Automation & Rules"
        subtitle="Configure Firefly III's automatic rule engine, recurring transactions, and bills"
      />

      <AnimatedTabs
        tabs={[
          { key: "rules", label: <><span className="sm:hidden">Rules</span><span className="hidden sm:inline">Automatic Rules</span></>, icon: Wand2 },
          { key: "recurrences", label: <><span className="sm:hidden">Recurring</span><span className="hidden sm:inline">Recurring Transactions</span></>, icon: Repeat },
          { key: "bills", label: <><span className="sm:hidden">Bills</span><span className="hidden sm:inline">Bills & Subscriptions</span></>, icon: Sparkles },
        ]}
        activeTab={tab}
        onChange={setTab}
        size="lg"
        className="grid w-full grid-cols-3 sm:inline-flex sm:w-auto"
        tabClassName="h-10 min-h-0 min-w-0 px-2 text-xs sm:h-12 sm:px-5 sm:text-sm"
        ariaLabel="Automation sections"
      />

      <div key={`section-${tab}`} className="animate-tab-enter">
        {tab === "rules" && <RulesSection />}
        {tab === "recurrences" && <RecurrencesSection />}
        {tab === "bills" && <BillsSection />}
      </div>
    </div>
  );
}

// ============================================================================
// 1. AUTOMATIC RULES & RULE GROUPS
// ============================================================================

const RULE_STARTER_TEMPLATES: RuleStarterTemplate[] = [
  {
    id: "merchant-category",
    label: "Auto-categorize Merchant",
    title: "Auto-categorize Coffee & Dining",
    description: "Assign a category whenever the description matches a merchant keyword.",
    triggers: [{ type: "description_contains", value: "Starbucks", prohibited: false }],
    actions: [{ type: "set_category", value: "Dining" }],
  },
  {
    id: "salary-deposit",
    label: "Tag Salary Deposit",
    title: "Auto-tag Salary Income",
    description: "Tag incoming salary deposits automatically for reporting.",
    triggers: [
      { type: "transaction_type", value: "deposit", prohibited: false },
      { type: "description_contains", value: "Salary", prohibited: false },
    ],
    actions: [{ type: "add_tag", value: "salary" }],
  },
  {
    id: "large-withdrawal",
    label: "Flag Large Expense",
    title: "Flag Large Withdrawals for Review",
    description: "Add a review tag on withdrawals above a threshold amount.",
    triggers: [
      { type: "transaction_type", value: "withdrawal", prohibited: false },
      { type: "amount_more", value: "100", prohibited: false },
    ],
    actions: [{ type: "add_tag", value: "review" }],
  },
  {
    id: "subscription-budget",
    label: "Budget & Tag Subscription",
    title: "Auto-tag & Budget Subscription",
    description: "Tag recurring streaming or SaaS charges and attach a budget.",
    triggers: [{ type: "description_contains", value: "Netflix", prohibited: false }],
    actions: [
      { type: "add_tag", value: "subscription" },
      { type: "set_budget", value: "" },
    ],
  },
];

function RulesSection() {
  const qc = useQueryClient();
  const toast = useToast();
  const month = useMemo(() => monthRange(0), []);

  const rulesQ = useQuery({ queryKey: ["rules"], queryFn: api.rules });
  const groupsQ = useQuery({ queryKey: ["rule-groups"], queryFn: api.ruleGroups });
  const accountsQ = useAccounts("all");
  const categoriesQ = useQuery({ queryKey: ["categories-list"], queryFn: () => api.categories(), staleTime: 5 * 60_000 });
  const budgetsQ = useQuery({
    queryKey: ["budgets-list"],
    queryFn: () => api.budgets(month.start, month.end),
    staleTime: 5 * 60_000,
  });
  const tagsQ = useQuery({ queryKey: ["tags-list"], queryFn: api.tags, staleTime: 5 * 60_000 });
  const billsQ = useQuery({ queryKey: ["bills"], queryFn: () => api.bills(), staleTime: 5 * 60_000 });
  const piggyQ = useQuery({ queryKey: ["piggy-banks"], queryFn: api.piggyBanks, staleTime: 5 * 60_000 });
  const currenciesQ = useCurrencies();
  const primaryQ = usePrimaryCurrency();
  const enabledCurrencies = useMemo(
    () => getEnabledCurrencies(currenciesQ.data, primaryQ.data?.code),
    [currenciesQ.data, primaryQ.data?.code],
  );

  const [showBuilder, setShowBuilder] = useState(false);
  const [editingRule, setEditingRule] = useState<Resource<Rule> | null>(null);
  const [viewingRule, setViewingRule] = useState<Resource<Rule> | null>(null);
  const [templateSeed, setTemplateSeed] = useState<RuleStarterTemplate | null>(null);
  const [groupModal, setGroupModal] = useState<{ open: boolean; initial: Resource<RuleGroup> | null }>({
    open: false,
    initial: null,
  });
  const [pendingDeleteGroup, setPendingDeleteGroup] = useState<Resource<RuleGroup> | null>(null);
  const [pendingDeleteRule, setPendingDeleteRule] = useState<Resource<Rule> | null>(null);
  const [previewResult, setPreviewResult] = useState<{ title: string; matches: Resource<TransactionGroup>[] } | null>(null);
  const [editingTx, setEditingTx] = useState<Resource<TransactionGroup> | null>(null);

  useEscapeDismiss(previewResult !== null, () => setPreviewResult(null), "rules-preview-result");

  // Date range & optional account filter for testing / triggering rules
  const [execStart, setExecStart] = useState(month.start);
  const [execEnd, setExecEnd] = useState(month.end);
  const [filterAccountId, setFilterAccountId] = useState("");

  const assetAccounts = useMemo(
    () => (accountsQ.data ?? []).filter((a) => ASSET_LIKE.has(a.attributes.type) && a.attributes.active !== false),
    [accountsQ.data],
  );

  const ensureValidDateRange = () => {
    const err = validateRuleDateRange(execStart, execEnd);
    if (err) throw new Error(err);
    return {
      start: execStart,
      end: execEnd,
      ...(filterAccountId ? { accounts: filterAccountId } : {}),
    };
  };

  const delRuleMut = useMutation({
    mutationFn: (id: string) => api.deleteRule(id),
    onSuccess: () => {
      toast("Rule deleted", "info");
      qc.invalidateQueries({ queryKey: ["rules"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const delGroupMut = useMutation({
    mutationFn: (id: string) => api.deleteRuleGroup(id),
    onSuccess: () => {
      toast("Rule group deleted", "info");
      qc.invalidateQueries({ queryKey: ["rule-groups"] });
      qc.invalidateQueries({ queryKey: ["rules"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const toggleRuleMut = useMutation({
    mutationFn: (r: Resource<Rule>) => api.updateRule(r.id, buildRuleUpdateForToggle(r)),
    onSuccess: () => {
      toast("Rule updated");
      qc.invalidateQueries({ queryKey: ["rules"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const testRuleMut = useMutation({
    mutationFn: async (r: Resource<Rule>) => {
      const params = ensureValidDateRange();
      const res = await api.testRule(r.id, params);
      return { title: r.attributes.title, matches: res.data ?? [] };
    },
    onSuccess: (data) => setPreviewResult(data),
    onError: (e) => toast((e as Error).message, "error"),
  });

  const triggerRuleMut = useMutation({
    mutationFn: async (id: string) => {
      const params = ensureValidDateRange();
      return api.triggerRule(id, params);
    },
    onSuccess: () => {
      toast("Rule executed on transactions in range!");
      qc.invalidateQueries({ queryKey: ["transactions"] });
      qc.invalidateQueries({ queryKey: ["accounts"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const testGroupMut = useMutation({
    mutationFn: async (g: Resource<RuleGroup>) => {
      const params = ensureValidDateRange();
      const res = await api.testRuleGroup(String(g.id), params);
      return { title: `Group: ${g.attributes.title}`, matches: res.data ?? [] };
    },
    onSuccess: (data) => setPreviewResult(data),
    onError: (e) => toast((e as Error).message, "error"),
  });

  const triggerGroupMut = useMutation({
    mutationFn: async (id: string) => {
      const params = ensureValidDateRange();
      return api.triggerRuleGroup(id, params);
    },
    onSuccess: () => {
      toast("Rule group executed on transactions in range!");
      qc.invalidateQueries({ queryKey: ["transactions"] });
      qc.invalidateQueries({ queryKey: ["accounts"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const groups = groupsQ.data ?? [];
  const rules = rulesQ.data ?? [];

  const rulesByGroup = (() => {
    const map = new Map<string, { group: Resource<RuleGroup> | null; title: string; items: Resource<Rule>[] }>();
    for (const g of groups) {
      map.set(String(g.id), { group: g, title: g.attributes.title, items: [] });
    }
    for (const r of rules) {
      const gid = String(r.attributes.rule_group_id);
      const entry = map.get(gid) ?? {
        group: null,
        title: r.attributes.rule_group_title || `Group #${gid}`,
        items: [],
      };
      entry.items.push(r);
      map.set(gid, entry);
    }
    return [...map.values()];
  })();

  return (
    <div className="flex flex-col gap-4">
      {/* Compact Toolbar */}
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-3 text-xs shadow-2xs lg:flex-row lg:items-end lg:justify-between">
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:items-end">
          <div className="min-w-0">
            <Field label="Test / Run From">
              {(id) => (
                <Input
                  id={id}
                  type="date"
                  value={execStart}
                  onChange={(e) => setExecStart(e.target.value)}
                  className="h-9 text-base md:text-xs"
                />
              )}
            </Field>
          </div>
          <div className="min-w-0">
            <Field label="To">
              {(id) => (
                <Input
                  id={id}
                  type="date"
                  value={execEnd}
                  onChange={(e) => setExecEnd(e.target.value)}
                  className="h-9 text-base md:text-xs"
                />
              )}
            </Field>
          </div>
          <div className="col-span-2 min-w-0 sm:col-span-1">
            <Field label="Account filter">
              {(id) => (
                <Select
                  id={id}
                  value={filterAccountId}
                  onChange={(e) => setFilterAccountId(e.target.value)}
                  className="h-9 text-base md:text-xs"
                >
                  <option value="">All accounts</option>
                  {assetAccounts.map((acc) => (
                    <option key={acc.id} value={String(acc.id)}>
                      {acc.attributes.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
          <Button
            variant="secondary"
            size="sm"
            data-compact-control="true"
            className="w-full sm:w-auto"
            onClick={() => setGroupModal({ open: true, initial: null })}
          >
            <FolderPlus className="size-4 shrink-0" aria-hidden />
            <span className="truncate">New Group</span>
          </Button>
          <Button
            size="sm"
            data-compact-control="true"
            className="w-full sm:w-auto"
            onClick={() => {
              setEditingRule(null);
              setTemplateSeed(null);
              setShowBuilder(true);
            }}
          >
            <Plus className="size-4 shrink-0" aria-hidden />
            <span className="truncate">New Rule</span>
          </Button>
        </div>
      </div>

      {/* Quick Starter Templates */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-surface-2/40 px-3 py-2 text-xs">
        <span className="inline-flex items-center gap-1.5 font-medium text-muted">
          <Sparkles className="size-3.5 text-primary" aria-hidden />
          Quick templates:
        </span>
        {RULE_STARTER_TEMPLATES.map((tpl) => (
          <button
            key={tpl.id}
            type="button"
            data-compact-control="true"
            onClick={() => {
              setEditingRule(null);
              setTemplateSeed(tpl);
              setShowBuilder(true);
            }}
            className="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-2.5 py-1 text-xs font-medium text-fg transition-colors hover:border-primary/50 hover:bg-primary/5"
          >
            <Plus className="size-3 text-primary" aria-hidden />
            {tpl.label}
          </button>
        ))}
      </div>

      {previewResult && (
        <Card className="border-primary">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h3 className="truncate font-semibold">Test Matches for &ldquo;{previewResult.title}&rdquo;</h3>
              <p className="text-xs text-muted">
                {previewResult.matches.length} transaction(s) matched between {execStart} and {execEnd}
                {filterAccountId ? " (filtered by account)" : ""}
              </p>
            </div>
            <Button
              variant="ghost"
              size="icon"
              data-compact-control="true"
              onClick={() => setPreviewResult(null)}
              aria-label="Close test results"
            >
              <X className="size-4" />
            </Button>
          </div>
          {previewResult.matches.length === 0 ? (
            <p className="text-sm text-muted">No transactions in this date range matched the rule triggers.</p>
          ) : (
            <ul className="max-h-72 divide-y divide-border overflow-y-auto">
              {previewResult.matches.map((g) => (
                <TransactionRow key={g.id} group={g} onEdit={(tx) => setEditingTx(tx)} />
              ))}
            </ul>
          )}
        </Card>
      )}

      <ErrorBox error={rulesQ.error || groupsQ.error} />

      {rulesQ.isLoading ? (
        <div className="flex flex-col gap-3">
          <Skeleton className="h-32" />
          <Skeleton className="h-32" />
        </div>
      ) : rulesByGroup.length === 0 ? (
        <EmptyState title="No automatic rules configured yet">
          Click &ldquo;New Rule&rdquo; above to automatically categorize, budget, tag, or transform incoming transactions.
        </EmptyState>
      ) : (
        rulesByGroup.map(({ group, title, items }) => (
          <Card key={group?.id ?? title} className="flex flex-col gap-3">
            <div className="flex flex-col gap-2 border-b border-border pb-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="truncate font-semibold">{title}</h2>
                  <Badge tone="neutral" className="shrink-0">
                    {items.length} rule{items.length === 1 ? "" : "s"}
                  </Badge>
                  {group && group.attributes.active === false && (
                    <Badge tone="neutral">Paused</Badge>
                  )}
                </div>
                {group?.attributes.description && (
                  <p className="mt-0.5 text-xs text-muted">{group.attributes.description}</p>
                )}
              </div>
              {group && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {items.length > 0 && (
                    <>
                      <button
                        type="button"
                        data-compact-control="true"
                        disabled={testGroupMut.isPending && testGroupMut.variables?.id === group.id}
                        onClick={() => testGroupMut.mutate(group)}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-surface px-2.5 text-xs font-medium text-fg transition-colors hover:bg-surface-2 disabled:opacity-50"
                      >
                        <Eye className="size-3.5 shrink-0" aria-hidden />
                        <span>Test group</span>
                      </button>
                      <button
                        type="button"
                        data-compact-control="true"
                        disabled={triggerGroupMut.isPending && triggerGroupMut.variables === String(group.id)}
                        onClick={() => triggerGroupMut.mutate(String(group.id))}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/80 bg-surface-2/70 px-2.5 text-xs font-medium text-fg transition-colors hover:bg-surface-2 disabled:opacity-50"
                      >
                        <Play className="size-3.5 shrink-0" aria-hidden />
                        <span>Run group</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    data-compact-control="true"
                    onClick={() => setGroupModal({ open: true, initial: group })}
                    aria-label={`Edit group ${title}`}
                    className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                  >
                    <Pencil className="size-3.5" aria-hidden />
                  </button>
                  <button
                    type="button"
                    data-compact-control="true"
                    onClick={() => setPendingDeleteGroup(group)}
                    aria-label={`Delete group ${title}`}
                    className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30"
                  >
                    <Trash2 className="size-3.5" aria-hidden />
                  </button>
                </div>
              )}
            </div>

            {items.length === 0 ? (
              <p className="py-2 text-sm text-muted">No rules in this group yet.</p>
            ) : (
              <ul className="divide-y divide-border">
                {items.map((r) => {
                  const a = r.attributes;
                  return (
                    <li key={r.id} className="flex flex-col gap-2.5 py-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={cn("font-semibold", !a.active && "line-through text-muted")}>{a.title}</span>
                          <Badge tone={a.active ? "success" : "neutral"}>{a.active ? "Active" : "Paused"}</Badge>
                          <Badge tone="primary">
                            {a.trigger === "store-journal"
                              ? "On create"
                              : a.trigger === "update-journal"
                                ? "On update"
                                : "Manual"}
                          </Badge>
                          <Badge tone="neutral">{a.strict ? "ALL (AND)" : "ANY (OR)"}</Badge>
                          {a.stop_processing && <Badge tone="warning">Stop after match</Badge>}
                        </div>
                        {a.description && <p className="mt-0.5 text-xs text-muted">{a.description}</p>}

                        <div className="mt-2 grid gap-2 text-xs sm:grid-cols-2">
                          <div className="rounded-xl bg-surface-2 p-2.5">
                            <p className="mb-1 font-semibold uppercase text-muted">If ({a.strict ? "ALL" : "ANY"})</p>
                            <ul className="flex flex-col gap-1">
                              {a.triggers.map((t, idx) => (
                                <li key={t.id ?? idx} className="truncate">
                                  {t.prohibited && <span className="font-semibold text-danger">NOT </span>}
                                  <span className="font-medium">{getTriggerLabel(t.type)}</span>
                                  {t.value && t.value !== "true" && (
                                    <>
                                      {": "}
                                      <code className="rounded bg-surface px-1 py-0.5">{t.value}</code>
                                    </>
                                  )}
                                  {t.active === false && (
                                    <span className="ml-1 text-[10px] text-muted">(paused)</span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </div>

                          <div className="rounded-xl bg-surface-2 p-2.5">
                            <p className="mb-1 font-semibold uppercase text-muted">Then</p>
                            <ul className="flex flex-col gap-1">
                              {a.actions.map((act, idx) => (
                                <li key={act.id ?? idx} className="truncate">
                                  <span className="font-medium">{getActionLabel(act.type)}</span>
                                  {act.value && (
                                    <>
                                      {": "}
                                      <code className="rounded bg-surface px-1 py-0.5">{act.value}</code>
                                    </>
                                  )}
                                  {act.active === false && (
                                    <span className="ml-1 text-[10px] text-muted">(paused)</span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </div>
                        </div>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-border/50 pt-2 sm:border-t-0 sm:pt-0">
                        <button
                          type="button"
                          data-compact-control="true"
                          onClick={() => setViewingRule(r)}
                          aria-label={`View ${a.title}`}
                          title="View rule details"
                          className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                        >
                          <Eye className="size-3.5" aria-hidden />
                        </button>
                        <button
                          type="button"
                          data-compact-control="true"
                          disabled={testRuleMut.isPending && testRuleMut.variables?.id === r.id}
                          onClick={() => testRuleMut.mutate(r)}
                          title="Preview transactions that match this rule"
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-surface px-2.5 text-xs font-medium text-fg transition-colors hover:bg-surface-2 disabled:opacity-50"
                        >
                          <span>Test</span>
                        </button>
                        <button
                          type="button"
                          data-compact-control="true"
                          disabled={triggerRuleMut.isPending && triggerRuleMut.variables === r.id}
                          onClick={() => triggerRuleMut.mutate(r.id)}
                          title="Execute rule on transactions in the selected date range"
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/80 bg-surface-2/70 px-2.5 text-xs font-medium text-fg transition-colors hover:bg-surface-2 disabled:opacity-50"
                        >
                          <Play className="size-3.5" aria-hidden />
                          <span>Run</span>
                        </button>
                        <button
                          type="button"
                          data-compact-control="true"
                          onClick={() => toggleRuleMut.mutate(r)}
                          title={a.active ? "Pause rule" : "Activate rule"}
                          aria-label={a.active ? `Pause ${a.title}` : `Activate ${a.title}`}
                          className="ml-auto inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-surface transition-colors hover:bg-surface-2 sm:ml-0"
                        >
                          <CheckCircle2 className={cn("size-4", a.active ? "text-success" : "text-muted")} aria-hidden />
                        </button>
                        <button
                          type="button"
                          data-compact-control="true"
                          onClick={() => {
                            setEditingRule(r);
                            setShowBuilder(true);
                          }}
                          aria-label={`Edit ${a.title}`}
                          className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                        >
                          <Pencil className="size-3.5" aria-hidden />
                        </button>
                        <button
                          type="button"
                          data-compact-control="true"
                          onClick={() => setPendingDeleteRule(r)}
                          aria-label={`Delete ${a.title}`}
                          className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30"
                        >
                          <Trash2 className="size-3.5" aria-hidden />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
        ))
      )}

      {(showBuilder || editingRule) && (
        <RuleBuilderModal
          key={editingRule?.id ?? templateSeed?.id ?? "new-rule"}
          groups={groups}
          initial={editingRule}
          template={editingRule ? null : templateSeed}
          accounts={(accountsQ.data ?? []).map((a) => a.attributes.name)}
          categories={categoriesQ.data ?? []}
          budgets={(budgetsQ.data ?? []).map((b) => b.attributes.name)}
          tags={(tagsQ.data ?? []).map((t) => t.attributes.tag)}
          bills={(billsQ.data ?? []).map((b) => b.attributes.name)}
          piggyBanks={piggyQ.data ?? []}
          currencies={enabledCurrencies}
          onClose={() => {
            setShowBuilder(false);
            setEditingRule(null);
            setTemplateSeed(null);
          }}
        />
      )}

      {viewingRule && (
        <RuleDetailModal
          rule={viewingRule}
          onClose={() => setViewingRule(null)}
          onTest={() => {
            const target = viewingRule;
            setViewingRule(null);
            testRuleMut.mutate(target);
          }}
          onRun={() => {
            const target = viewingRule;
            setViewingRule(null);
            triggerRuleMut.mutate(target.id);
          }}
          onEdit={() => {
            const target = viewingRule;
            setViewingRule(null);
            setEditingRule(target);
            setShowBuilder(true);
          }}
        />
      )}

      {groupModal.open && (
        <RuleGroupFormModal
          key={groupModal.initial?.id ?? "new-group"}
          initial={groupModal.initial}
          onClose={() => setGroupModal({ open: false, initial: null })}
        />
      )}

      {editingTx && (
        <EditTransactionModal
          key={editingTx.id}
          group={editingTx}
          onSaved={(updated) => {
            setPreviewResult((prev) =>
              prev
                ? {
                    ...prev,
                    matches: prev.matches.map((m) => (m.id === updated.id ? updated : m)),
                  }
                : null,
            );
          }}
          onClose={() => setEditingTx(null)}
        />
      )}

      <ConfirmSheet
        open={Boolean(pendingDeleteRule)}
        onClose={() => setPendingDeleteRule(null)}
        title="Delete rule?"
        description={
          pendingDeleteRule
            ? `Delete automatic rule "${pendingDeleteRule.attributes.title}"? Existing transactions will not be modified.`
            : undefined
        }
        confirmLabel="Delete rule"
        confirmVariant="danger"
        loading={delRuleMut.isPending}
        onConfirm={() => {
          if (!pendingDeleteRule) return;
          delRuleMut.mutate(pendingDeleteRule.id, {
            onSettled: () => setPendingDeleteRule(null),
          });
        }}
      />

      <ConfirmSheet
        open={Boolean(pendingDeleteGroup)}
        onClose={() => setPendingDeleteGroup(null)}
        title="Delete rule group?"
        description={
          pendingDeleteGroup
            ? `Delete rule group "${pendingDeleteGroup.attributes.title}" and all rules inside it? Existing transactions will not be modified.`
            : undefined
        }
        confirmLabel="Delete group"
        confirmVariant="danger"
        loading={delGroupMut.isPending}
        onConfirm={() => {
          if (!pendingDeleteGroup) return;
          delGroupMut.mutate(pendingDeleteGroup.id, {
            onSettled: () => setPendingDeleteGroup(null),
          });
        }}
      />
    </div>
  );
}

// ============================================================================
// 2. RECURRING TRANSACTIONS
// ============================================================================

function RecurrencesSection() {
  const qc = useQueryClient();
  const toast = useToast();
  const filterCtx = useOptionalUniversalFilter();
  const month = useMemo(() => monthRange(0), []);

  const recQ = useQuery({ queryKey: ["recurrences"], queryFn: api.recurrences });
  const accountsQ = useAccounts("all");
  const categoriesQ = useQuery({ queryKey: ["categories-list"], queryFn: () => api.categories(), staleTime: 5 * 60_000 });
  const budgetsQ = useQuery({
    queryKey: ["budgets-list"],
    queryFn: () => api.budgets(month.start, month.end),
    staleTime: 5 * 60_000,
  });
  const tagsQ = useQuery({ queryKey: ["tags-list"], queryFn: api.tags, staleTime: 5 * 60_000 });
  const billsQ = useQuery({ queryKey: ["bills"], queryFn: () => api.bills(), staleTime: 5 * 60_000 });
  const piggyQ = useQuery({ queryKey: ["piggy-banks"], queryFn: api.piggyBanks, staleTime: 5 * 60_000 });
  const currenciesQ = useCurrencies();
  const primaryQ = usePrimaryCurrency();

  const [formState, setFormState] = useState<{ open: boolean; initial: Resource<Recurrence> | null }>({
    open: false,
    initial: null,
  });
  const [viewingRec, setViewingRec] = useState<Resource<Recurrence> | null>(null);
  const [triggeringRec, setTriggeringRec] = useState<{ rec: Resource<Recurrence>; date?: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ id: string; name: string } | null>(null);

  const enabledCurrencies = useMemo(
    () => getEnabledCurrencies(currenciesQ.data, primaryQ.data?.code),
    [currenciesQ.data, primaryQ.data?.code],
  );
  const primaryCode = primaryQ.data?.code || enabledCurrencies[0]?.attributes.code || "BHD";
  const assetAccounts = useMemo(
    () => (accountsQ.data ?? []).filter((a) => ASSET_LIKE.has(a.attributes.type) && a.attributes.active !== false),
    [accountsQ.data],
  );
  const defaultAssetId =
    resolveDefaultAccountForList(assetAccounts, { filterSelectedIds: filterCtx?.selectedAccountIds }) ||
    assetAccounts[0]?.id ||
    "";

  const toggleRecMut = useMutation({
    mutationFn: (r: Resource<Recurrence>) =>
      api.updateRecurrence(r.id, { active: !r.attributes.active }),
    onSuccess: (_, r) => {
      toast(r.attributes.active ? "Recurring transaction paused" : "Recurring transaction resumed");
      qc.invalidateQueries({ queryKey: ["recurrences"] });
      qc.invalidateQueries({ queryKey: ["reports", "outlook-recurrences"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const delMut = useMutation({
    mutationFn: (id: string) => api.deleteRecurrence(id),
    onSuccess: () => {
      toast("Recurring transaction deleted", "info");
      qc.invalidateQueries({ queryKey: ["recurrences"] });
      qc.invalidateQueries({ queryKey: ["reports", "outlook-recurrences"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const items = recQ.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex justify-end">
        <Button
          size="sm"
          data-compact-control="true"
          onClick={() => setFormState({ open: true, initial: null })}
        >
          <Plus className="size-4" aria-hidden /> New Recurring Transaction
        </Button>
      </div>

      <ErrorBox error={recQ.error} />

      <Card>
        {recQ.isLoading ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-14" />
            <Skeleton className="h-14" />
          </div>
        ) : items.length === 0 ? (
          <EmptyState title="No recurring transactions yet">
            Create a schedule to automatically generate income, expenses, or transfers.
          </EmptyState>
        ) : (
          <ul className="divide-y divide-border">
            {items.map((r: Resource<Recurrence>) => {
              const a = r.attributes;
              const tx = a.transactions?.[0];
              const rep = a.repetitions?.[0];
              const nextDate = resolveDefaultTriggerDate(a);
              const endSummary = formatRecurrenceEndCondition(a);
              const hasLimitedEnd = endSummary !== "Repeats forever";

              return (
                <li
                  key={r.id}
                  className={cn(
                    "flex flex-col gap-2.5 py-3.5 sm:flex-row sm:items-center sm:justify-between",
                    !a.active && "opacity-75",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-semibold">{a.title}</span>
                      <Badge tone={a.active ? "success" : "neutral"}>{a.active ? "Active" : "Paused"}</Badge>
                      <Badge tone="primary">{a.type}</Badge>
                      {hasLimitedEnd && <Badge tone="warning">{endSummary}</Badge>}
                      {tx?.category_name && <Badge tone="neutral">{tx.category_name}</Badge>}
                      {tx?.budget_name && <Badge tone="neutral">{tx.budget_name}</Badge>}
                    </div>
                    <p className="mt-1 text-xs text-muted">
                      {formatRepetitionSummary(rep)}
                      {(a.repetitions?.length ?? 0) > 1 ? ` (+${a.repetitions.length - 1} more)` : ""}
                      {tx && ` · ${tx.source_name ?? "Cash"} → ${tx.destination_name ?? "Cash"}`}
                    </p>
                    <p className="mt-0.5 text-xs text-muted">
                      {nextDate ? `Next: ${formatDate(nextDate)}` : a.first_date ? `Starts ${formatDate(a.first_date)}` : ""}
                      {a.latest_date ? ` · Last run: ${formatDate(a.latest_date)}` : ""}
                    </p>
                  </div>

                  <div className="flex flex-col gap-2 border-t border-border/50 pt-2 sm:shrink-0 sm:flex-row sm:items-center sm:justify-end sm:gap-3 sm:border-t-0 sm:pt-0">
                    {tx && (
                      <div className="flex flex-wrap items-center gap-1.5 sm:flex-col sm:items-end sm:gap-0.5">
                        <span className="font-mono text-sm font-semibold tabular">
                          <Money
                            amount={tx.amount}
                            code={tx.currency_code}
                            decimals={tx.currency_decimal_places}
                            symbol={tx.currency_symbol}
                          />
                        </span>
                        {tx.foreign_amount && tx.foreign_currency_code && (
                          <span className="font-mono text-[11px] text-muted tabular">
                            <Money
                              amount={tx.foreign_amount}
                              code={tx.foreign_currency_code}
                              decimals={tx.foreign_currency_decimal_places ?? 2}
                              symbol={tx.foreign_currency_symbol ?? undefined}
                            />
                          </span>
                        )}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() => setViewingRec(r)}
                        aria-label={`View ${a.title}`}
                        title="View details & history"
                        className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                      >
                        <Eye className="size-3.5" aria-hidden />
                      </button>
                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() => setTriggeringRec({ rec: r })}
                        title="Trigger an upcoming occurrence now"
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/80 bg-surface-2/70 px-2.5 text-xs font-medium text-fg transition-colors hover:bg-surface-2"
                      >
                        <Play className="size-3.5" aria-hidden />
                        <span>Trigger now</span>
                      </button>
                      <button
                        type="button"
                        data-compact-control="true"
                        disabled={toggleRecMut.isPending && toggleRecMut.variables?.id === r.id}
                        onClick={() => toggleRecMut.mutate(r)}
                        aria-label={a.active ? `Pause ${a.title}` : `Resume ${a.title}`}
                        title={a.active ? "Pause schedule" : "Resume schedule"}
                        className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-surface transition-colors hover:bg-surface-2 disabled:opacity-50"
                      >
                        <CheckCircle2 className={cn("size-4", a.active ? "text-success" : "text-muted")} aria-hidden />
                      </button>
                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() => setFormState({ open: true, initial: r })}
                        aria-label={`Edit ${a.title}`}
                        title="Edit schedule"
                        className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                      >
                        <Pencil className="size-3.5" aria-hidden />
                      </button>
                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() => setPendingDelete({ id: r.id, name: a.title })}
                        aria-label={`Delete ${a.title}`}
                        className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30"
                      >
                        <Trash2 className="size-3.5" aria-hidden />
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {formState.open && (
        <RecurrenceFormModal
          key={formState.initial?.id ?? "new-recurrence"}
          initial={formState.initial}
          accounts={accountsQ.data ?? []}
          categories={categoriesQ.data ?? []}
          budgets={budgetsQ.data ?? []}
          tags={tagsQ.data ?? []}
          bills={billsQ.data ?? []}
          piggyBanks={piggyQ.data ?? []}
          currencies={enabledCurrencies}
          primaryCode={primaryCode}
          defaultAssetId={defaultAssetId}
          onClose={() => setFormState({ open: false, initial: null })}
        />
      )}

      {viewingRec && (
        <RecurrenceDetailModal
          recurrence={viewingRec}
          onClose={() => setViewingRec(null)}
          onEdit={() => {
            const target = viewingRec;
            setViewingRec(null);
            setFormState({ open: true, initial: target });
          }}
          onTrigger={(date) => {
            const target = viewingRec;
            setViewingRec(null);
            setTriggeringRec({ rec: target, date });
          }}
        />
      )}

      {triggeringRec && (
        <TriggerRecurrenceModal
          key={`${triggeringRec.rec.id}-${triggeringRec.date ?? "default"}`}
          recurrence={triggeringRec.rec}
          initialDate={triggeringRec.date}
          onClose={() => setTriggeringRec(null)}
        />
      )}

      <ConfirmSheet
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => {
          if (!pendingDelete) return;
          delMut.mutate(pendingDelete.id, { onSettled: () => setPendingDelete(null) });
        }}
        title={`Delete “${pendingDelete?.name ?? "recurring transaction"}”?`}
        description="Future scheduled transactions will no longer be created. Past transactions remain untouched."
        confirmLabel="Delete recurrence"
        loading={delMut.isPending}
      />
    </div>
  );
}

// ============================================================================
// 3. BILLS & SUBSCRIPTIONS
// ============================================================================

function QuickPayModal({
  bill,
  initialCategory,
  initialBudgetId,
  onClose,
  accounts,
  categories,
}: {
  bill: Resource<Bill>;
  initialCategory?: string;
  initialBudgetId?: string;
  onClose: () => void;
  accounts: Resource<Account>[];
  categories: Resource<Category>[];
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const router = useRouter();
  const filterCtx = useOptionalUniversalFilter();
  const [open, setOpen] = useState(true);
  const handleClose = () => {
    setOpen(false);
    setTimeout(onClose, 240);
  };

  const a = bill.attributes;
  const initialAmount = a.amount_min || a.amount_max || "";

  const [amount, setAmount] = useState(initialAmount);
  const [sourceId, setSourceId] = useState(
    () =>
      resolveDefaultAccountForList(accounts, {
        filterSelectedIds: filterCtx?.selectedAccountIds,
      }) ||
      accounts[0]?.id ||
      "",
  );
  const [date, setDate] = useState(isoDate());
  const [time, setTime] = useState(() => isoTime());
  const [category, setCategory] = useState(initialCategory ?? "");
  const [notes, setNotes] = useState("");

  const payMut = useMutation({
    mutationFn: async () => {
      const cleanAmt = parseAmount(amount);
      if (!cleanAmt) throw new Error("Please enter a valid amount.");
      if (!sourceId) throw new Error("Please select an asset account to pay from.");

      const baseSplit = buildQuickPaySplit({
        billId: bill.id,
        billName: bill.attributes.name,
        amount: cleanAmt,
        currencyCode: bill.attributes.currency_code,
        sourceAccountId: sourceId,
        date: isoDateTimeWithOffset(date, time),
        category: category || undefined,
        notes: notes || undefined,
      });

      return api.createTransaction([
        {
          ...baseSplit,
          ...(initialBudgetId ? { budget_id: initialBudgetId } : {}),
        },
      ]);
    },
    onSuccess: () => {
      toast(`Payment of ${amount} ${bill.attributes.currency_code ?? ""} recorded!`);
      qc.invalidateQueries({ queryKey: ["bills"] });
      qc.invalidateQueries({ queryKey: ["bill-transactions", bill.id] });
      qc.invalidateQueries({ queryKey: ["transactions"] });
      qc.invalidateQueries({ queryKey: ["accounts"] });
      qc.invalidateQueries({ queryKey: ["summary"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
      handleClose();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const minAmt = a.amount_min;
  const maxAmt = a.amount_max;
  const hasRange = minAmt && maxAmt && minAmt !== maxAmt;

  const handleAdjustAmount = (delta: number) => {
    const cur = parseFloat(amount) || 0;
    const next = Math.max(0, cur + delta);
    setAmount(next.toFixed(a.currency_decimal_places ?? 2));
  };

  const handleOpenFullForm = () => {
    const url = buildNewTransactionUrlForBill({
      billId: bill.id,
      billName: bill.attributes.name,
      amount: amount || minAmt || "0",
      currencyCode: bill.attributes.currency_code,
      sourceId: sourceId || undefined,
      category: category || undefined,
    });
    router.push(url);
    handleClose();
  };

  return (
    <ModalSheet
      open={open}
      onClose={handleClose}
      title={
        <div className="flex items-center gap-2">
          <CreditCard className="size-5 text-primary" />
          <span>Quick Pay · {bill.attributes.name}</span>
        </div>
      }
      subtitle={`Record payment for ${bill.attributes.name} (${formatBillCadence(bill.attributes.repeat_freq, bill.attributes.skip ?? 0)})`}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          payMut.mutate();
        }}
        className="flex flex-col gap-4"
      >
        <div className="flex items-center justify-between rounded-xl bg-surface-2 p-3 text-xs text-muted">
          <span>Expected amount:</span>
          <span className="font-semibold text-foreground">
            <Money amount={a.amount_min ?? "0"} code={a.currency_code} decimals={a.currency_decimal_places} />
            {hasRange && (
              <>
                {" – "}
                <Money amount={a.amount_max ?? "0"} code={a.currency_code} decimals={a.currency_decimal_places} />
              </>
            )}
          </span>
        </div>

        <Field label="Amount to Pay">
          {(id) => (
            <div className="flex flex-col gap-2">
              <Input
                id={id}
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="0.000"
                required
                autoFocus
              />
              <div className="flex flex-wrap items-center gap-1.5 pt-1 text-xs">
                <span className="text-muted">Presets:</span>
                {minAmt && (
                  <button
                    data-compact-control="true"
                    type="button"
                    onClick={() => setAmount(minAmt)}
                    className="rounded-md bg-surface-2 px-2 py-0.5 font-medium hover:bg-surface-3 transition cursor-pointer"
                  >
                    {hasRange ? `Min (${minAmt})` : "Exact"}
                  </button>
                )}
                {hasRange && maxAmt && (
                  <button
                    data-compact-control="true"
                    type="button"
                    onClick={() => setAmount(maxAmt)}
                    className="rounded-md bg-surface-2 px-2 py-0.5 font-medium hover:bg-surface-3 transition cursor-pointer"
                  >
                    Max ({maxAmt})
                  </button>
                )}
                <button
                  data-compact-control="true"
                  type="button"
                  onClick={() => handleAdjustAmount(1)}
                  className="rounded-md bg-surface-2 px-2 py-0.5 font-medium hover:bg-surface-3 transition cursor-pointer"
                >
                  +1
                </button>
                <button
                  data-compact-control="true"
                  type="button"
                  onClick={() => handleAdjustAmount(5)}
                  className="rounded-md bg-surface-2 px-2 py-0.5 font-medium hover:bg-surface-3 transition cursor-pointer"
                >
                  +5
                </button>
                <button
                  data-compact-control="true"
                  type="button"
                  onClick={() => handleAdjustAmount(10)}
                  className="rounded-md bg-surface-2 px-2 py-0.5 font-medium hover:bg-surface-3 transition cursor-pointer"
                >
                  +10
                </button>
              </div>
            </div>
          )}
        </Field>

        <AccountPicker
          label="Pay From Account"
          accounts={accounts}
          value={sourceId || null}
          onChange={(id) => {
            setSourceId(id);
            if (id) pushRecentAccountId(id);
          }}
        />

        <div className="flex flex-col gap-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Payment Date">
              {(id) => <Input id={id} type="date" value={date} onChange={(e) => setDate(e.target.value)} required />}
            </Field>
            <Field label="Payment Time">
              {(id) => <TimeInput24h id={id} value={time} onChange={setTime} required />}
            </Field>
          </div>
          <div className="flex flex-col gap-1.5 pt-1">
            <span className="text-xs font-semibold text-fg">Category (optional)</span>
            <CategoryCascadeSelect
              categories={categories}
              value={category}
              onChange={setCategory}
            />
          </div>
        </div>

        <Field label="Notes / Reference (optional)">
          {(id) => (
            <Input
              id={id}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Reference #, Invoice ID"
            />
          )}
        </Field>

        <div className="flex flex-col-reverse sm:flex-row items-center justify-between gap-3 pt-2">
          <button
            data-compact-control="true"
            type="button"
            onClick={handleOpenFullForm}
            className="inline-flex items-center gap-1.5 text-xs text-primary hover:underline py-1 cursor-pointer"
          >
            <ExternalLink className="size-3.5" /> Open in full transaction form
          </button>
          <div className="flex w-full sm:w-auto items-center justify-end gap-2">
            <Button type="button" variant="secondary" onClick={handleClose}>
              Cancel
            </Button>
            <Button type="submit" loading={payMut.isPending} className="gap-1.5">
              <Zap className="size-4" /> Record Payment
            </Button>
          </div>
        </div>
      </form>
    </ModalSheet>
  );
}

function BillsSection() {
  const qc = useQueryClient();
  const toast = useToast();
  const month = useMemo(() => monthRange(0), []);
  const { todayIso, ninetyDaysAgoIso } = useMemo(() => {
    const now = new Date();
    const past = new Date(now);
    past.setDate(past.getDate() - 90);
    return { todayIso: isoDate(now), ninetyDaysAgoIso: isoDate(past) };
  }, []);

  const billsQ = useQuery({ queryKey: ["bills", month.start, month.end], queryFn: () => api.bills(month.start, month.end) });
  const rulesQ = useQuery({ queryKey: ["rules"], queryFn: api.rules });
  const ruleGroupsQ = useQuery({ queryKey: ["rule-groups"], queryFn: api.ruleGroups });
  const categoriesQ = useQuery({ queryKey: ["categories-list"], queryFn: () => api.categories(), staleTime: 5 * 60_000 });
  const budgetsQ = useQuery({ queryKey: ["budgets-list"], queryFn: () => api.budgets(month.start, month.end), staleTime: 5 * 60_000 });
  const dashboardPrefsQ = useQuery({
    queryKey: ["dashboard-prefs"],
    queryFn: async () => {
      try {
        const json = await companionFetch<{ data?: DashboardPreferences }>("/api/companion/dashboard");
        return json.data ?? null;
      } catch {
        return null as DashboardPreferences | null;
      }
    },
    staleTime: 60_000,
  });
  const activeBudgets = useMemo(
    () => (budgetsQ.data ?? []).filter((b) => b.attributes.active !== false),
    [budgetsQ.data],
  );
  const billBudgetMap = resolveEffectiveBillBudgetMap(dashboardPrefsQ.data?.billBudgetMap);
  const linkBillBudgetMut = useMutation({
    mutationFn: async ({ billId, billName, budgetId }: { billId: string; billName: string; budgetId: string }) => {
      const nextMap: Record<string, string> = { ...billBudgetMap };
      if (budgetId) {
        nextMap[billId] = budgetId;
      } else {
        delete nextMap[billId];
      }
      saveLocalBillBudgetMap(nextMap);
      try {
        await companionFetch("/api/companion/dashboard", {
          method: "PUT",
          label: "Link subscription to budget",
          body: { billBudgetMap: nextMap },
        });
      } catch {
        // LocalStorage fallback already saved
      }
      return { billName, budgetId };
    },
    onSuccess: ({ billName, budgetId }) => {
      qc.invalidateQueries({ queryKey: ["dashboard-prefs"] });
      const bName = activeBudgets.find((b) => String(b.id) === budgetId)?.attributes.name;
      toast(
        bName
          ? `Linked "${billName}" → ${bName} (included in budget forecast)`
          : `Unlinked budget from "${billName}"`,
      );
    },
  });
  const accountsQ = useAccounts("asset");
  const allAccountsQ = useAccounts("all");
  const currenciesQ = useCurrencies();
  const primaryQ = usePrimaryCurrency();
  const recentWithdrawalsQ = useQuery({
    queryKey: ["bills-untracked-scan", ninetyDaysAgoIso, todayIso],
    queryFn: () => api.transactionsInRange(ninetyDaysAgoIso, todayIso, "withdrawal"),
    staleTime: 5 * 60_000,
  });

  const [payingBill, setPayingBill] = useState<Resource<Bill> | null>(null);
  const [viewingBill, setViewingBill] = useState<Resource<Bill> | null>(null);
  const [rulingBill, setRulingBill] = useState<Resource<Bill> | null>(null);
  const [billFormState, setBillFormState] = useState<{
    open: boolean;
    initial: Resource<Bill> | null;
    prefill?: Partial<BillFormInput> & { matchKeyword?: string };
  }>({ open: false, initial: null });
  const [pendingDelete, setPendingDelete] = useState<{ id: string; name: string } | null>(null);

  const enabledCurrencies = getEnabledCurrencies(currenciesQ.data, primaryQ.data?.code);
  const primaryCode = primaryQ.data?.code || enabledCurrencies[0]?.attributes.code || "BHD";
  const primaryDecimals = primaryQ.data?.decimal_places ?? 2;

  const billCurrencyCodes = useMemo(
    () => (billsQ.data ?? []).map((b) => b.attributes.currency_code).filter((c): c is string => Boolean(c)),
    [billsQ.data],
  );
  const ratesQ = useRatesToPrimary(billCurrencyCodes, todayIso);

  const burnSummary = useMemo(() => {
    const rates = ratesQ.data ?? {};
    return computeSubscriptionBurnSummary({
      bills: billsQ.data ?? [],
      toPrimary: (amount, curCode) => {
        const val = new Decimal(amount || 0);
        if (!curCode || curCode === primaryCode) return val;
        const r = rates[curCode];
        return r ? val.mul(r.rate) : val;
      },
    });
  }, [billsQ.data, ratesQ.data, primaryCode]);

  const untrackedCandidates = useMemo(() => {
    const liabilityIds = new Set(
      (allAccountsQ.data ?? []).filter((a) => isLiabilityAccount(a)).map((a) => String(a.id)),
    );
    return detectUntrackedSubscriptions({
      groups: recentWithdrawalsQ.data ?? [],
      existingBills: billsQ.data ?? [],
      liabilityAccountIds: liabilityIds,
      maxItems: 6,
    });
  }, [recentWithdrawalsQ.data, billsQ.data, allAccountsQ.data]);

  const toggleBillMut = useMutation({
    mutationFn: (b: Resource<Bill>) => {
      const a = b.attributes;
      return api.updateBill(
        b.id,
        buildBillPayload(
          {
            name: a.name,
            amountMin: a.amount_min,
            amountMax: a.amount_max,
            currencyCode: a.currency_code || primaryCode,
            date: (a.date || isoDate()).slice(0, 10),
            endDate: (a.end_date || "").slice(0, 10),
            extensionDate: (a.extension_date || "").slice(0, 10),
            repeatFreq: a.repeat_freq,
            skip: String(a.skip ?? 0),
            active: a.active === false,
            notes: a.notes || "",
          },
          "edit",
        ),
      );
    },
    onSuccess: (_, b) => {
      toast(b.attributes.active === false ? "Bill resumed" : "Bill paused");
      qc.invalidateQueries({ queryKey: ["bills"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const delMut = useMutation({
    mutationFn: (id: string) => api.deleteBill(id),
    onSuccess: () => {
      toast("Bill deleted", "info");
      qc.invalidateQueries({ queryKey: ["bills"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const items = billsQ.data ?? [];
  const rulesList = rulesQ.data ?? [];
  const assetAccounts = accountsQ.data ?? [];
  const categoriesList = categoriesQ.data ?? [];
  const budgetsList = budgetsQ.data ?? [];
  const groupsList = ruleGroupsQ.data ?? [];

  const handleLinkBudget = (billId: string, billName: string, budgetId: string) => {
    linkBillBudgetMut.mutate({ billId, billName, budgetId });
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Tracked Bills & Subscriptions</h2>
          <p className="text-xs text-muted">
            Manage recurring commitments, quick-pay upcoming bills, and configure auto-matching rules
          </p>
        </div>
        <Button size="sm" onClick={() => setBillFormState({ open: true, initial: null })}>
          <Plus className="size-4" aria-hidden /> New Bill / Subscription
        </Button>
      </div>

      {/* Subscription Burn KPI Strip */}
      {items.length > 0 && (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <div className="rounded-xl border border-border/80 bg-surface p-3 shadow-2xs">
            <p className="text-[11px] font-medium text-muted">Monthly Burn</p>
            <p className="mt-0.5 text-base font-bold tabular">
              {formatMoney(burnSummary.monthlyTotal.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
            </p>
            <p className="text-[11px] text-muted">
              {burnSummary.activeCount} active
              {burnSummary.pausedCount > 0 ? ` · ${burnSummary.pausedCount} paused` : ""}
            </p>
          </div>
          <div className="rounded-xl border border-border/80 bg-surface p-3 shadow-2xs">
            <p className="text-[11px] font-medium text-muted">Annualized Total</p>
            <p className="mt-0.5 text-base font-bold tabular">
              {formatMoney(burnSummary.annualTotal.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
            </p>
            <p className="text-[11px] text-muted">Normalized 12-month cost</p>
          </div>
          <div className="rounded-xl border border-border/80 bg-surface p-3 shadow-2xs">
            <p className="text-[11px] font-medium text-muted">Paid This Period</p>
            <p className="mt-0.5 text-base font-bold tabular text-success">
              {formatMoney(burnSummary.paidThisPeriod.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
            </p>
            <p className="text-[11px] text-muted">{burnSummary.paidCount} paid</p>
          </div>
          <div className="rounded-xl border border-border/80 bg-surface p-3 shadow-2xs">
            <p className="text-[11px] font-medium text-muted">Remaining Due</p>
            <p className="mt-0.5 text-base font-bold tabular text-amber-600 dark:text-amber-400">
              {formatMoney(burnSummary.remainingThisPeriod.toFixed(primaryDecimals), primaryCode, primaryDecimals)}
            </p>
            <p className="text-[11px] text-muted">{burnSummary.unpaidCount} upcoming</p>
          </div>
        </div>
      )}

      {/* Untracked Recurring Charges Discovery */}
      {untrackedCandidates.length > 0 && (
        <Card className="border-primary/25 bg-primary/[0.03]">
          <div className="mb-3 flex flex-wrap items-start justify-between gap-2 sm:items-center">
            <div className="flex min-w-0 flex-1 items-start gap-2 sm:items-center">
              <Sparkles className="mt-0.5 size-4 shrink-0 text-primary sm:mt-0" aria-hidden />
              <div className="min-w-0">
                <h3 className="text-sm font-semibold">Untracked Recurring Charges Detected</h3>
                <p className="text-xs text-muted">
                  Repeating withdrawals found in your last 90 days that aren&apos;t tracked as bills yet
                </p>
              </div>
            </div>
            <Badge tone="neutral" className="shrink-0">{untrackedCandidates.length} found</Badge>
          </div>
          <ul className="divide-y divide-border/70">
            {untrackedCandidates.map((cand) => (
              <li
                key={`${cand.payee}-${cand.currencyCode}`}
                className="flex flex-col items-stretch gap-2 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-sm font-semibold">{cand.payee}</span>
                    <Badge tone="neutral">{cand.inferredFreq}</Badge>
                    <span className="text-xs text-muted">{cand.occurrences} charges</span>
                  </div>
                  <p className="text-xs text-muted">
                    Avg{" "}
                    <span className="font-mono font-medium text-fg">
                      {formatMoney(cand.avgAmount.toFixed(cand.decimals), cand.currencyCode, cand.decimals)}
                    </span>{" "}
                    · Last charged {formatDate(cand.lastDate)}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  data-compact-control="true"
                  className="h-9 min-h-0 w-full shrink-0 sm:w-auto"
                  onClick={() => {
                    setBillFormState({
                      open: true,
                      initial: null,
                      prefill: {
                        name: cand.payee,
                        amountMin: cand.minAmount.toFixed(cand.decimals),
                        amountMax: cand.maxAmount.toFixed(cand.decimals),
                        currencyCode: cand.currencyCode,
                        repeatFreq: cand.inferredFreq,
                        skip: String(cand.inferredSkip ?? 0),
                        date: cand.lastDate || isoDate(),
                        matchKeyword: cand.payee,
                      },
                    });
                  }}
                >
                  <Plus className="size-3.5" aria-hidden /> Track as Bill
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <ErrorBox error={billsQ.error} />

      <Card>
        {billsQ.isLoading ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-14" />
            <Skeleton className="h-14" />
          </div>
        ) : items.length === 0 ? (
          <EmptyState title="No bills or subscriptions tracked yet">
            <p>Track recurring rent, utilities, or streaming subscriptions to monitor upcoming due dates.</p>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
              <Button
                size="sm"
                onClick={() => {
                  setBillFormState({
                    open: true,
                    initial: null,
                    prefill: {
                      name: "Internet & Mobile",
                      amountMin: "25",
                      amountMax: "35",
                      repeatFreq: "monthly",
                      matchKeyword: "Internet",
                    },
                  });
                }}
              >
                <Sparkles className="size-4" aria-hidden /> Add starter bill
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setBillFormState({ open: true, initial: null })}
              >
                <Plus className="size-4" aria-hidden /> Custom bill
              </Button>
            </div>
          </EmptyState>
        ) : (
          <ul className="divide-y divide-border">
            {items.map((b: Resource<Bill>) => {
              const a = b.attributes;
              const isPaused = a.active === false;
              const paidThisPeriod = (a.paid_dates?.length ?? 0) > 0;
              const matchingRule = findMatchingRuleForBill(rulesList, a.name);

              return (
                <li
                  key={b.id}
                  className={cn(
                    "-mx-3 flex flex-col gap-3 rounded-xl px-3 py-4 transition-colors hover:bg-surface-2/40 sm:-mx-4 sm:flex-row sm:items-center sm:justify-between sm:px-4",
                    isPaused && "opacity-70",
                  )}
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <ResourceIconBadge entityType="bill" entityId={b.id} defaultIcon="Sparkles" />
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-semibold sm:text-base">{a.name}</span>
                        {isPaused ? (
                          <Badge tone="neutral">Paused</Badge>
                        ) : (
                          <Badge tone={paidThisPeriod ? "success" : "warning"}>
                            {paidThisPeriod ? "Paid" : "Upcoming"}
                          </Badge>
                        )}
                        <Badge tone="neutral">{formatBillCadence(a.repeat_freq, a.skip ?? 0)}</Badge>
                        {matchingRule ? (
                          <span
                            className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400"
                            title={`Linked rule: "${matchingRule.attributes.title}"`}
                          >
                            <CheckCircle2 className="size-3" aria-hidden /> Auto-rule
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                            No auto-rule
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-muted">
                        {a.next_expected_match ? `Next expected: ${formatDate(a.next_expected_match)}` : `Started ${formatDate(a.date)}`}
                        {a.extension_date ? ` · Renews ${formatDate(a.extension_date)}` : ""}
                        {a.end_date ? ` · Ends ${formatDate(a.end_date)}` : ""}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 border-t border-border/50 pt-2.5 sm:shrink-0 sm:flex-row sm:items-center sm:justify-end sm:gap-3 sm:border-t-0 sm:pt-0">
                    <div className="flex flex-col items-stretch gap-1.5 sm:flex-row sm:items-center sm:justify-end sm:gap-2">
                      <span className="font-mono text-sm font-semibold tabular">
                        <Money amount={a.amount_min} code={a.currency_code} decimals={a.currency_decimal_places} />
                        {a.amount_max !== a.amount_min && (
                          <>
                            {" – "}
                            <Money amount={a.amount_max} code={a.currency_code} decimals={a.currency_decimal_places} />
                          </>
                        )}
                      </span>
                      {activeBudgets.length > 0 && (
                        <Select
                          aria-label={`Linked budget for ${a.name}`}
                          title="Link this subscription to a budget for smart forecasting"
                          value={billBudgetMap[String(b.id)] ?? ""}
                          onChange={(e) => handleLinkBudget(String(b.id), a.name, e.target.value)}
                          className="h-8 w-auto max-w-[150px] py-0 text-base md:text-xs"
                        >
                          <option value="">No budget</option>
                          {activeBudgets.map((bg) => (
                            <option key={bg.id} value={String(bg.id)}>
                              {bg.attributes.name}
                            </option>
                          ))}
                        </Select>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() => setViewingBill(b)}
                        aria-label={`View ${a.name}`}
                        title="View details & history"
                        className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                      >
                        <Eye className="size-3.5" aria-hidden />
                      </button>

                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() => setPayingBill(b)}
                        className="inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-primary px-2.5 text-xs font-semibold text-primary-fg shadow-xs transition-colors hover:bg-primary/90 sm:flex-none"
                      >
                        <CreditCard className="size-3.5 shrink-0" aria-hidden />
                        <span>Quick Pay</span>
                      </button>

                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() => setRulingBill(b)}
                        className={cn(
                          "inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors sm:flex-none",
                          matchingRule
                            ? "border-border/70 bg-surface text-fg hover:bg-surface-2"
                            : "border-border/80 bg-surface-2/70 text-fg hover:bg-surface-2",
                        )}
                      >
                        <Wand2 className="size-3.5 shrink-0 text-primary" aria-hidden />
                        <span>{matchingRule ? "Edit Rule" : "Auto-Rule"}</span>
                      </button>

                      <button
                        type="button"
                        data-compact-control="true"
                        disabled={toggleBillMut.isPending && toggleBillMut.variables?.id === b.id}
                        onClick={() => toggleBillMut.mutate(b)}
                        aria-label={isPaused ? `Resume ${a.name}` : `Pause ${a.name}`}
                        title={isPaused ? "Resume tracking" : "Pause tracking"}
                        className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface transition-colors hover:bg-surface-2 disabled:opacity-50"
                      >
                        <CheckCircle2 className={cn("size-4", !isPaused ? "text-success" : "text-muted")} aria-hidden />
                      </button>

                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() => setBillFormState({ open: true, initial: b })}
                        aria-label={`Edit ${a.name}`}
                        className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                      >
                        <Pencil className="size-3.5" aria-hidden />
                      </button>

                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() => setPendingDelete({ id: b.id, name: a.name })}
                        aria-label={`Delete ${a.name}`}
                        className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30"
                      >
                        <Trash2 className="size-3.5" aria-hidden />
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {/* Quick Pay Modal */}
      {payingBill && (
        <QuickPayModal
          key={payingBill.id}
          bill={payingBill}
          initialCategory={
            findMatchingRuleForBill(rulesList, payingBill.attributes.name)?.attributes.actions?.find(
              (act) => act.type === "set_category",
            )?.value ?? undefined
          }
          initialBudgetId={billBudgetMap[String(payingBill.id)] || undefined}
          onClose={() => setPayingBill(null)}
          accounts={assetAccounts}
          categories={categoriesList}
        />
      )}

      {/* Bill Detail View Modal */}
      {viewingBill && (
        <BillDetailModal
          bill={viewingBill}
          matchingRule={findMatchingRuleForBill(rulesList, viewingBill.attributes.name)}
          activeBudgets={activeBudgets}
          linkedBudgetId={billBudgetMap[String(viewingBill.id)] ?? ""}
          onLinkBudget={handleLinkBudget}
          onClose={() => setViewingBill(null)}
          onQuickPay={() => {
            const target = viewingBill;
            setViewingBill(null);
            setPayingBill(target);
          }}
          onEdit={() => {
            const target = viewingBill;
            setViewingBill(null);
            setBillFormState({ open: true, initial: target });
          }}
          onManageRule={() => {
            const target = viewingBill;
            setViewingBill(null);
            setRulingBill(target);
          }}
        />
      )}

      {/* Create / Edit Auto Rule Modal */}
      {rulingBill && (
        <CreateBillRuleModal
          key={rulingBill.id}
          bill={rulingBill}
          existingRule={findMatchingRuleForBill(rulesList, rulingBill.attributes.name)}
          ruleGroups={groupsList}
          categories={categoriesList}
          budgets={budgetsList}
          onClose={() => setRulingBill(null)}
        />
      )}

      {/* Add / Edit Bill Modal */}
      {billFormState.open && (
        <BillFormModal
          key={billFormState.initial?.id ?? billFormState.prefill?.name ?? "new-bill"}
          initial={billFormState.initial}
          prefill={billFormState.prefill}
          currencies={enabledCurrencies}
          primaryCode={primaryCode}
          activeBudgets={activeBudgets}
          initialBudgetId={
            billFormState.initial ? billBudgetMap[String(billFormState.initial.id)] ?? "" : ""
          }
          onLinkBudget={handleLinkBudget}
          onClose={() => setBillFormState({ open: false, initial: null })}
        />
      )}

      <ConfirmSheet
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => {
          if (!pendingDelete) return;
          delMut.mutate(pendingDelete.id, { onSettled: () => setPendingDelete(null) });
        }}
        title={`Delete bill “${pendingDelete?.name ?? ""}”?`}
        description="This removes the tracked bill. Past transactions linked to it remain untouched."
        confirmLabel="Delete bill"
        loading={delMut.isPending}
      />
    </div>
  );
}
