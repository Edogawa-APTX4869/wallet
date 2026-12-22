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
  Budget,
  Category,
  Recurrence,
  Resource,
  Rule,
  RuleGroup,
  RuleMoment,
  RulePayload,
  TransactionGroup,
} from "@/lib/firefly/types";
import Decimal from "decimal.js";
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
  buildBillRulePayload,
  buildNewTransactionUrlForBill,
  buildQuickPaySplit,
  computeSubscriptionBurnSummary,
  detectUntrackedSubscriptions,
  findMatchingRuleForBill,
} from "@/lib/bill-automation";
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
  CardTitle,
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

// Common Firefly III rule triggers & whether they require a value
export const TRIGGER_OPTIONS: Array<{ value: string; label: string; needsValue: boolean; hint?: string }> = [
  { value: "description_contains", label: "Description contains", needsValue: true, hint: "e.g. Uber, Netflix, Salary" },
  { value: "description_is", label: "Description is exactly", needsValue: true },
  { value: "description_starts", label: "Description starts with", needsValue: true },
  { value: "description_ends", label: "Description ends with", needsValue: true },
  { value: "source_account_is", label: "Source account is", needsValue: true, hint: "Exact account name" },
  { value: "source_account_contains", label: "Source account contains", needsValue: true },
  { value: "destination_account_is", label: "Destination account is", needsValue: true, hint: "Exact account name" },
  { value: "destination_account_contains", label: "Destination account contains", needsValue: true },
  { value: "transaction_type", label: "Transaction type is", needsValue: true, hint: "withdrawal, deposit, or transfer" },
  { value: "amount_exactly", label: "Amount is exactly", needsValue: true, hint: "e.g. 25.000" },
  { value: "amount_more", label: "Amount is more than", needsValue: true },
  { value: "amount_less", label: "Amount is less than", needsValue: true },
  { value: "currency_is", label: "Currency code is", needsValue: true, hint: "e.g. BHD, USD" },
  { value: "foreign_currency_is", label: "Foreign currency is", needsValue: true, hint: "e.g. USD" },
  { value: "category_is", label: "Category is", needsValue: true },
  { value: "budget_is", label: "Budget is", needsValue: true },
  { value: "tag_is", label: "Has tag", needsValue: true },
  { value: "notes_contains", label: "Notes contain", needsValue: true },
  { value: "has_no_category", label: "Has no category", needsValue: false },
  { value: "has_no_budget", label: "Has no budget", needsValue: false },
  { value: "has_no_tag", label: "Has no tags", needsValue: false },
  { value: "has_any_category", label: "Has any category", needsValue: false },
  { value: "has_any_budget", label: "Has any budget", needsValue: false },
  { value: "has_any_tag", label: "Has any tag", needsValue: false },
];

export const ACTION_OPTIONS: Array<{
  value: string;
  label: string;
  needsValue: boolean;
  datalist?: "categories" | "budgets" | "tags" | "accounts" | "bills";
  hint?: string;
}> = [
  { value: "set_category", label: "Set category to", needsValue: true, datalist: "categories" },
  { value: "clear_category", label: "Clear category", needsValue: false },
  { value: "set_budget", label: "Set budget to", needsValue: true, datalist: "budgets" },
  { value: "clear_budget", label: "Clear budget", needsValue: false },
  { value: "add_tag", label: "Add tag", needsValue: true, datalist: "tags" },
  { value: "remove_tag", label: "Remove tag", needsValue: true, datalist: "tags" },
  { value: "remove_all_tags", label: "Remove all tags", needsValue: false },
  { value: "set_description", label: "Set description to", needsValue: true },
  { value: "set_source_account", label: "Set source account to", needsValue: true, datalist: "accounts" },
  { value: "set_destination_account", label: "Set destination account to", needsValue: true, datalist: "accounts" },
  { value: "set_notes", label: "Set notes to", needsValue: true },
  { value: "clear_notes", label: "Clear notes", needsValue: false },
  { value: "link_to_bill", label: "Link to bill / subscription", needsValue: true, datalist: "bills" },
  { value: "convert_withdrawal", label: "Convert to expense (withdrawal)", needsValue: true, datalist: "accounts", hint: "Destination expense account name" },
  { value: "convert_deposit", label: "Convert to income (deposit)", needsValue: true, datalist: "accounts", hint: "Source revenue account name" },
  { value: "convert_transfer", label: "Convert to transfer", needsValue: true, datalist: "accounts", hint: "Opposing asset account name" },
  { value: "switch_accounts", label: "Swap source and destination accounts", needsValue: false },
  { value: "delete_transaction", label: "Delete transaction", needsValue: false },
];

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

interface RuleStarterTemplate {
  id: string;
  label: string;
  title: string;
  description: string;
  triggers: Array<{ type: string; value: string; prohibited: boolean }>;
  actions: Array<{ type: string; value: string }>;
}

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

  const [showBuilder, setShowBuilder] = useState(false);
  const [editingRule, setEditingRule] = useState<Resource<Rule> | null>(null);
  const [templateSeed, setTemplateSeed] = useState<RuleStarterTemplate | null>(null);
  const [newGroupTitle, setNewGroupTitle] = useState("");
  const [showNewGroup, setShowNewGroup] = useState(false);
  const [previewResult, setPreviewResult] = useState<{ title: string; matches: Resource<TransactionGroup>[] } | null>(null);

  useEscapeDismiss(
    showBuilder || editingRule !== null,
    () => {
      setShowBuilder(false);
      setEditingRule(null);
      setTemplateSeed(null);
    },
    "rules-builder",
  );
  useEscapeDismiss(showNewGroup, () => setShowNewGroup(false), "rules-new-group");
  useEscapeDismiss(previewResult !== null, () => setPreviewResult(null), "rules-preview-result");

  // Date range for testing / triggering rules on existing transactions
  const [execStart, setExecStart] = useState(month.start);
  const [execEnd, setExecEnd] = useState(month.end);
  const [editingTx, setEditingTx] = useState<Resource<TransactionGroup> | null>(null);

  const createGroupMut = useMutation({
    mutationFn: () => {
      if (!newGroupTitle.trim()) throw new Error("Enter a rule group title.");
      return api.createRuleGroup(newGroupTitle.trim());
    },
    onSuccess: () => {
      toast("Rule group created");
      setNewGroupTitle("");
      setShowNewGroup(false);
      qc.invalidateQueries({ queryKey: ["rule-groups"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const [pendingDeleteRule, setPendingDeleteRule] = useState<Resource<Rule> | null>(null);
  const delRuleMut = useMutation({
    mutationFn: (id: string) => api.deleteRule(id),
    onSuccess: () => {
      toast("Rule deleted", "info");
      qc.invalidateQueries({ queryKey: ["rules"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const toggleRuleMut = useMutation({
    mutationFn: (r: Resource<Rule>) =>
      api.updateRule(r.id, {
        title: r.attributes.title,
        rule_group_id: r.attributes.rule_group_id,
        trigger: r.attributes.trigger,
        strict: r.attributes.strict,
        stop_processing: r.attributes.stop_processing,
        active: !r.attributes.active,
        triggers: r.attributes.triggers.map((t) => ({
          type: t.type,
          value: t.value,
          prohibited: t.prohibited,
          active: t.active ?? true,
          stop_processing: t.stop_processing ?? false,
        })),
        actions: r.attributes.actions.map((a) => ({
          type: a.type,
          value: a.value,
          active: a.active ?? true,
          stop_processing: a.stop_processing ?? false,
        })),
      }),
    onSuccess: () => {
      toast("Rule updated");
      qc.invalidateQueries({ queryKey: ["rules"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const testRuleMut = useMutation({
    mutationFn: async (r: Resource<Rule>) => {
      const res = await api.testRule(r.id, { start: execStart, end: execEnd });
      return { title: r.attributes.title, matches: res.data ?? [] };
    },
    onSuccess: (data) => setPreviewResult(data),
    onError: (e) => toast((e as Error).message, "error"),
  });

  const triggerRuleMut = useMutation({
    mutationFn: (id: string) => api.triggerRule(id, { start: execStart, end: execEnd }),
    onSuccess: () => {
      toast("Rule executed on transactions in range!");
      qc.invalidateQueries({ queryKey: ["transactions"] });
      qc.invalidateQueries({ queryKey: ["accounts"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const triggerGroupMut = useMutation({
    mutationFn: (id: string) => api.triggerRuleGroup(id, { start: execStart, end: execEnd }),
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

  // Group rules by rule_group_id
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
      {/* Sleek Compact Toolbar */}
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-3 text-xs shadow-2xs sm:flex-row sm:flex-wrap sm:items-end sm:justify-between">
        <div className="grid grid-cols-2 gap-2.5 sm:flex sm:flex-wrap sm:items-end sm:gap-3">
          <div className="min-w-0">
            <Field label="Test / Run From">
              {(id) => <Input id={id} type="date" value={execStart} onChange={(e) => setExecStart(e.target.value)} className="h-9 text-base md:text-xs" />}
            </Field>
          </div>
          <div className="min-w-0">
            <Field label="To">
              {(id) => <Input id={id} type="date" value={execEnd} onChange={(e) => setExecEnd(e.target.value)} className="h-9 text-base md:text-xs" />}
            </Field>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
          <Button
            variant="secondary"
            size="sm"
            data-compact-control="true"
            className="w-full sm:w-auto"
            onClick={() => setShowNewGroup((s) => !s)}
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

      {showNewGroup && (
        <Card>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createGroupMut.mutate();
            }}
            className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end"
          >
            <Field label="New rule group title" className="min-w-0 flex-1 sm:min-w-56">
              {(id) => (
                <Input
                  id={id}
                  value={newGroupTitle}
                  onChange={(e) => setNewGroupTitle(e.target.value)}
                  placeholder="e.g. Categorization, Auto-Budget, Subscriptions"
                  autoFocus
                  required
                />
              )}
            </Field>
            <div className="flex items-center gap-2">
              <Button type="submit" size="sm" className="flex-1 sm:flex-none" loading={createGroupMut.isPending}>
                Create group
              </Button>
              <Button type="button" variant="secondary" size="sm" className="flex-1 sm:flex-none" onClick={() => setShowNewGroup(false)}>
                Cancel
              </Button>
            </div>
          </form>
        </Card>
      )}

      {(showBuilder || editingRule) && (
        <RuleBuilderCard
          key={editingRule?.id ?? templateSeed?.id ?? "new-rule"}
          groups={groups}
          initial={editingRule}
          template={editingRule ? null : templateSeed}
          accounts={(accountsQ.data ?? []).map((a) => a.attributes.name)}
          categories={categoriesQ.data ?? []}
          budgets={(budgetsQ.data ?? []).map((b) => b.attributes.name)}
          tags={(tagsQ.data ?? []).map((t) => t.attributes.tag)}
          bills={(billsQ.data ?? []).map((b) => b.attributes.name)}
          onClose={() => {
            setShowBuilder(false);
            setEditingRule(null);
            setTemplateSeed(null);
          }}
        />
      )}

      {previewResult && (
        <Card className="border-primary">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h3 className="truncate font-semibold">Test Matches for &ldquo;{previewResult.title}&rdquo;</h3>
              <p className="text-xs text-muted">
                {previewResult.matches.length} transaction(s) matched between {execStart} and {execEnd}
              </p>
            </div>
            <Button variant="ghost" size="icon" data-compact-control="true" onClick={() => setPreviewResult(null)} aria-label="Close test results">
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
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
              <div className="flex min-w-0 items-center gap-2">
                <h2 className="truncate font-semibold">{title}</h2>
                <Badge tone="neutral" className="shrink-0">{items.length} rules</Badge>
              </div>
              {group && items.length > 0 && (
                <Button
                  variant="secondary"
                  size="sm"
                  data-compact-control="true"
                  loading={triggerGroupMut.isPending}
                  onClick={() => triggerGroupMut.mutate(String(group.id))}
                >
                  <Play className="size-3.5 shrink-0" aria-hidden />
                  <span>Run group</span>
                </Button>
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
                                  <span className="font-medium">
                                    {TRIGGER_OPTIONS.find((o) => o.value === t.type)?.label ?? t.type}
                                  </span>
                                  {t.value && t.value !== "true" && (
                                    <>
                                      {": "}
                                      <code className="rounded bg-surface px-1 py-0.5">{t.value}</code>
                                    </>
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
                                  <span className="font-medium">
                                    {ACTION_OPTIONS.find((o) => o.value === act.type)?.label ?? act.type}
                                  </span>
                                  {act.value && (
                                    <>
                                      {": "}
                                      <code className="rounded bg-surface px-1 py-0.5">{act.value}</code>
                                    </>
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
                          disabled={testRuleMut.isPending && testRuleMut.variables?.id === r.id}
                          onClick={() => testRuleMut.mutate(r)}
                          title="Preview transactions that match this rule"
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-surface px-2.5 text-xs font-medium text-fg transition-colors hover:bg-surface-2 disabled:opacity-50"
                        >
                          <Eye className="size-3.5" aria-hidden />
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
    </div>
  );
}

function RuleBuilderCard({
  groups,
  initial,
  template,
  accounts,
  categories,
  budgets,
  tags,
  bills,
  onClose,
}: {
  groups: Resource<RuleGroup>[];
  initial: Resource<Rule> | null;
  template?: RuleStarterTemplate | null;
  accounts: string[];
  categories: Array<Resource<Category>>;
  budgets: string[];
  tags: string[];
  bills: string[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const initAttr = initial?.attributes;

  const [title, setTitle] = useState(initAttr?.title ?? template?.title ?? "");
  const [description, setDescription] = useState(initAttr?.description ?? template?.description ?? "");
  const [groupId, setGroupId] = useState(initAttr?.rule_group_id ?? String(groups[0]?.id ?? ""));
  const [groupTitle, setGroupTitle] = useState(groups.length === 0 ? "Default rules" : "");
  const [moment, setMoment] = useState<RuleMoment>(initAttr?.trigger ?? "store-journal");
  const [strict, setStrict] = useState(initAttr?.strict ?? true);
  const [stopProcessing, setStopProcessing] = useState(initAttr?.stop_processing ?? false);
  const [active, setActive] = useState(initAttr?.active ?? true);

  const [triggers, setTriggers] = useState<Array<{ type: string; value: string; prohibited: boolean }>>(
    initAttr?.triggers.length
      ? initAttr.triggers.map((t) => ({ type: t.type, value: t.value, prohibited: !!t.prohibited }))
      : template?.triggers.length
        ? template.triggers.map((t) => ({ ...t }))
        : [{ type: "description_contains", value: "", prohibited: false }],
  );

  const [actions, setActions] = useState<Array<{ type: string; value: string }>>(
    initAttr?.actions.length
      ? initAttr.actions.map((a) => ({ type: a.type, value: a.value ?? "" }))
      : template?.actions.length
        ? template.actions.map((a) => ({ ...a }))
        : [{ type: "set_category", value: "" }],
  );

  const saveMut = useMutation({
    mutationFn: async () => {
      if (!title.trim()) throw new Error("Enter a rule title.");
      let targetGroupId = groupId;
      if (!targetGroupId && groupTitle.trim()) {
        const created = await api.createRuleGroup(groupTitle.trim());
        targetGroupId = String(created.data.id);
      }
      if (!targetGroupId) throw new Error("Select or create a rule group.");

      const payload: RulePayload = {
        title: title.trim(),
        description: description.trim() || undefined,
        rule_group_id: targetGroupId,
        trigger: moment,
        strict,
        stop_processing: stopProcessing,
        active,
        triggers: triggers.map((t) => {
          const meta = TRIGGER_OPTIONS.find((o) => o.value === t.type);
          return {
            type: t.type,
            value: meta && !meta.needsValue ? "true" : t.value.trim(),
            prohibited: t.prohibited,
            active: true,
            stop_processing: false,
          };
        }),
        actions: actions.map((a) => {
          const meta = ACTION_OPTIONS.find((o) => o.value === a.type);
          return {
            type: a.type,
            value: meta && !meta.needsValue ? null : a.value.trim(),
            active: true,
            stop_processing: false,
          };
        }),
      };

      if (initial) return api.updateRule(initial.id, payload);
      return api.createRule(payload);
    },
    onSuccess: () => {
      toast(initial ? "Rule updated" : "Rule created");
      qc.invalidateQueries({ queryKey: ["rules"] });
      qc.invalidateQueries({ queryKey: ["rule-groups"] });
      onClose();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  return (
    <Card className="border-primary flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h3 className="text-base font-bold">{initial ? `Edit Rule: ${initAttr?.title}` : "Create Automatic Rule"}</h3>
        <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close builder">
          <X className="size-4" />
        </Button>
      </div>

      {/* Shared datalists for action values */}
      <datalist id="dl-categories">{categories.map((c) => <option key={c.id} value={c.attributes.name} />)}</datalist>
      <datalist id="dl-budgets">{budgets.map((n) => <option key={n} value={n} />)}</datalist>
      <datalist id="dl-tags">{tags.map((n) => <option key={n} value={n} />)}</datalist>
      <datalist id="dl-accounts">{accounts.map((n) => <option key={n} value={n} />)}</datalist>
      <datalist id="dl-bills">{bills.map((n) => <option key={n} value={n} />)}</datalist>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          saveMut.mutate();
        }}
        className="flex flex-col gap-4"
      >
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Rule title" className="sm:col-span-2">
            {(id) => (
              <Input
                id={id}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Auto-categorize Talabat & Uber Eats"
                required
              />
            )}
          </Field>

          {groups.length > 0 ? (
            <Field label="Rule group">
              {(id) => (
                <Select id={id} value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.attributes.title}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          ) : (
            <Field label="New rule group title">
              {(id) => <Input id={id} value={groupTitle} onChange={(e) => setGroupTitle(e.target.value)} required />}
            </Field>
          )}

          <Field label="When to trigger">
            {(id) => (
              <Select id={id} value={moment} onChange={(e) => setMoment(e.target.value as RuleMoment)}>
                <option value="store-journal">When transaction is created</option>
                <option value="update-journal">When transaction is updated</option>
                <option value="manual-activation">Only when triggered manually</option>
              </Select>
            )}
          </Field>

          <Field label="Trigger matching mode">
            {(id) => (
              <Select id={id} value={strict ? "strict" : "any"} onChange={(e) => setStrict(e.target.value === "strict")}>
                <option value="strict">ALL triggers must match (AND)</option>
                <option value="any">ANY trigger can match (OR)</option>
              </Select>
            )}
          </Field>

          <Field label="Description (optional)">
            {(id) => <Input id={id} value={description} onChange={(e) => setDescription(e.target.value)} />}
          </Field>
        </div>

        <div className="flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} className="size-4" />
            Rule is active
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={stopProcessing}
              onChange={(e) => setStopProcessing(e.target.checked)}
              className="size-4"
            />
            Stop processing other rules in group after this rule matches
          </label>
        </div>

        {/* Triggers */}
        <div className="flex flex-col gap-2 rounded-xl bg-surface-2 p-3">
          <div className="flex items-center justify-between gap-2">
            <CardTitle>Triggers (IF)</CardTitle>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-compact-control="true"
              onClick={() => setTriggers((t) => [...t, { type: "description_contains", value: "", prohibited: false }])}
            >
              <Plus className="size-3.5" aria-hidden /> Add condition
            </Button>
          </div>
          {triggers.map((t, i) => {
            const meta = TRIGGER_OPTIONS.find((o) => o.value === t.type);
            const needsValue = meta ? meta.needsValue : true;
            return (
              <div
                key={i}
                className="flex flex-col gap-2 rounded-xl border border-border/60 bg-surface p-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:border-0 sm:bg-transparent sm:p-0"
              >
                <div className="flex items-center gap-2 sm:contents">
                  <label className="flex shrink-0 items-center gap-1 text-xs font-medium">
                    <input
                      type="checkbox"
                      checked={t.prohibited}
                      onChange={(e) =>
                        setTriggers((list) => list.map((x, idx) => (idx === i ? { ...x, prohibited: e.target.checked } : x)))
                      }
                      className="size-3.5"
                    />
                    NOT
                  </label>
                  <Select
                    value={t.type}
                    onChange={(e) =>
                      setTriggers((list) => list.map((x, idx) => (idx === i ? { ...x, type: e.target.value } : x)))
                    }
                    className="min-w-0 flex-1 sm:w-60 sm:flex-none"
                    aria-label="Trigger type"
                  >
                    {TRIGGER_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                  {triggers.length > 1 && (
                    <button
                      type="button"
                      data-compact-control="true"
                      onClick={() => setTriggers((list) => list.filter((_, idx) => idx !== i))}
                      aria-label="Remove trigger"
                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30 sm:order-last"
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                    </button>
                  )}
                </div>
                {needsValue &&
                  (t.type === "category_is" ? (
                    <div className="min-w-0 flex-1">
                      <CategoryCascadeSelect
                        compact
                        categories={categories}
                        value={t.value}
                        onChange={(val) =>
                          setTriggers((list) => list.map((x, idx) => (idx === i ? { ...x, value: val } : x)))
                        }
                      />
                    </div>
                  ) : (() => {
                    const isAmountTrigger =
                      t.type === "amount_exactly" ||
                      t.type === "amount_more" ||
                      t.type === "amount_less";
                    const isCodeTrigger =
                      t.type === "currency_is" || t.type === "foreign_currency_is";
                    return (
                      <Input
                        value={t.value}
                        inputMode={isAmountTrigger ? "decimal" : undefined}
                        autoCorrect={isAmountTrigger || isCodeTrigger ? "off" : "on"}
                        autoCapitalize={
                          isCodeTrigger ? "characters" : isAmountTrigger ? "none" : undefined
                        }
                        spellCheck={!(isAmountTrigger || isCodeTrigger)}
                        onChange={(e) =>
                          setTriggers((list) => list.map((x, idx) => (idx === i ? { ...x, value: e.target.value } : x)))
                        }
                        placeholder={meta?.hint ?? "Match value…"}
                        className="min-w-0 flex-1 sm:min-w-48"
                        required
                      />
                    );
                  })())}
              </div>
            );
          })}
        </div>

        {/* Actions */}
        <div className="flex flex-col gap-2 rounded-xl bg-surface-2 p-3">
          <div className="flex items-center justify-between gap-2">
            <CardTitle>Actions (THEN)</CardTitle>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-compact-control="true"
              onClick={() => setActions((a) => [...a, { type: "set_category", value: "" }])}
            >
              <Plus className="size-3.5" aria-hidden /> Add action
            </Button>
          </div>
          {actions.map((a, i) => {
            const meta = ACTION_OPTIONS.find((o) => o.value === a.type);
            const needsValue = meta ? meta.needsValue : true;
            return (
              <div
                key={i}
                className="flex flex-col gap-2 rounded-xl border border-border/60 bg-surface p-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:border-0 sm:bg-transparent sm:p-0"
              >
                <div className="flex items-center gap-2 sm:contents">
                  <Select
                    value={a.type}
                    onChange={(e) =>
                      setActions((list) => list.map((x, idx) => (idx === i ? { ...x, type: e.target.value } : x)))
                    }
                    className="min-w-0 flex-1 sm:w-64 sm:flex-none"
                    aria-label="Action type"
                  >
                    {ACTION_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                  {actions.length > 1 && (
                    <button
                      type="button"
                      data-compact-control="true"
                      onClick={() => setActions((list) => list.filter((_, idx) => idx !== i))}
                      aria-label="Remove action"
                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30 sm:order-last"
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                    </button>
                  )}
                </div>
                {needsValue &&
                  (a.type === "set_category" ? (
                    <div className="min-w-0 flex-1">
                      <CategoryCascadeSelect
                        compact
                        categories={categories}
                        value={a.value}
                        onChange={(val) =>
                          setActions((list) => list.map((x, idx) => (idx === i ? { ...x, value: val } : x)))
                        }
                      />
                    </div>
                  ) : (
                    <Input
                      value={a.value}
                      list={meta?.datalist ? `dl-${meta.datalist}` : undefined}
                      onChange={(e) =>
                        setActions((list) => list.map((x, idx) => (idx === i ? { ...x, value: e.target.value } : x)))
                      }
                      placeholder={meta?.hint ?? "Action value…"}
                      className="min-w-0 flex-1 sm:min-w-48"
                      required
                    />
                  ))}
              </div>
            );
          })}
        </div>

        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={saveMut.isPending}>
            {initial ? "Save changes" : "Create rule"}
          </Button>
        </div>
      </form>
    </Card>
  );
}

// ============================================================================
// 2. RECURRING TRANSACTIONS
// ============================================================================

function RecurrencesSection() {
  const qc = useQueryClient();
  const toast = useToast();
  const filterCtx = useOptionalUniversalFilter();
  const recQ = useQuery({ queryKey: ["recurrences"], queryFn: api.recurrences });
  const accountsQ = useAccounts("all");
  const categoriesQ = useQuery({ queryKey: ["categories-list"], queryFn: () => api.categories(), staleTime: 5 * 60_000 });

  const [showNew, setShowNew] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<{ id: string; name: string } | null>(null);
  useEscapeDismiss(showNew, () => setShowNew(false), "recurrences-new-form");
  const [title, setTitle] = useState("");
  const [txType, setTxType] = useState<"withdrawal" | "deposit" | "transfer">("withdrawal");
  const [freq, setFreq] = useState<"daily" | "weekly" | "monthly" | "yearly">("monthly");
  const [moment, setMoment] = useState("1"); // day of month (1..31), day of week (1..7), or YYYY-MM-DD
  const [firstDate, setFirstDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return isoDate(d);
  });
  const [amount, setAmount] = useState("");
  const [sourceId, setSourceId] = useState("");
  const [destId, setDestId] = useState("");
  const [counterparty, setCounterparty] = useState("");
  const [category, setCategory] = useState("");

  const assetAccounts = useMemo(
    () => (accountsQ.data ?? []).filter((a) => ASSET_LIKE.has(a.attributes.type) && a.attributes.active !== false),
    [accountsQ.data],
  );
  const defaultSourceId =
    sourceId ||
    resolveDefaultAccountForList(assetAccounts, { filterSelectedIds: filterCtx?.selectedAccountIds }) ||
    "";
  const defaultDestId =
    destId ||
    assetAccounts.find((a) => a.id !== defaultSourceId)?.id ||
    assetAccounts[0]?.id ||
    "";

  const createMut = useMutation({
    mutationFn: async () => {
      const parsedAmt = parseAmount(amount);
      if (!title.trim() || !parsedAmt) throw new Error("Enter a title and valid amount.");
      const srcAcc = assetAccounts.find((a) => a.id === defaultSourceId);
      if (!srcAcc) throw new Error("Choose an account.");

      const tx: Record<string, unknown> = {
        description: title.trim(),
        amount: parsedAmt,
        currency_code: srcAcc.attributes.currency_code,
        category_name: category.trim() || undefined,
      };
      if (txType === "withdrawal") {
        tx.source_id = srcAcc.id;
        tx.destination_name = counterparty.trim() || title.trim();
      } else if (txType === "deposit") {
        tx.destination_id = srcAcc.id;
        tx.source_name = counterparty.trim() || title.trim();
      } else {
        tx.source_id = srcAcc.id;
        tx.destination_id = defaultDestId;
      }

      return api.createRecurrence({
        type: txType,
        title: title.trim(),
        description: title.trim(),
        first_date: firstDate,
        apply_rules: true,
        active: true,
        repetitions: [
          {
            type: freq,
            moment: freq === "daily" ? "" : moment,
            skip: 0,
            weekend: 1,
          },
        ],
        transactions: [tx],
      });
    },
    onSuccess: () => {
      toast("Recurring transaction created");
      setShowNew(false);
      setTitle("");
      setAmount("");
      qc.invalidateQueries({ queryKey: ["recurrences"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const triggerMut = useMutation({
    mutationFn: (id: string) => api.triggerRecurrence(id),
    onSuccess: () => {
      toast("Recurring transaction triggered!");
      qc.invalidateQueries({ queryKey: ["transactions"] });
      qc.invalidateQueries({ queryKey: ["accounts"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const delMut = useMutation({
    mutationFn: (id: string) => api.deleteRecurrence(id),
    onSuccess: () => {
      toast("Recurring transaction deleted", "info");
      qc.invalidateQueries({ queryKey: ["recurrences"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const items = recQ.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex justify-end">
        <Button size="sm" data-compact-control="true" onClick={() => setShowNew((s) => !s)}>
          <Plus className="size-4" aria-hidden /> New Recurring Transaction
        </Button>
      </div>

      {showNew && (
        <Card>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createMut.mutate();
            }}
            className="grid gap-3 sm:grid-cols-3"
          >
            <Field label="Title / Description">
              {(id) => <Input id={id} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Monthly Rent" required />}
            </Field>
            <Field label="Type">
              {(id) => (
                <Select id={id} value={txType} onChange={(e) => setTxType(e.target.value as typeof txType)}>
                  <option value="withdrawal">Expense</option>
                  <option value="deposit">Income</option>
                  <option value="transfer">Transfer</option>
                </Select>
              )}
            </Field>
            <Field label="Amount">
              {(id) => <Input id={id} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.000" required />}
            </Field>

            <AccountPicker
              label={txType === "deposit" ? "Destination account" : "Source account"}
              accounts={assetAccounts}
              value={defaultSourceId || null}
              onChange={(id) => {
                setSourceId(id);
                if (id) pushRecentAccountId(id);
              }}
            />

            {txType === "transfer" ? (
              <AccountPicker
                label="Destination account"
                accounts={assetAccounts}
                value={defaultDestId || null}
                excludeId={defaultSourceId || null}
                onChange={(id) => {
                  setDestId(id);
                  if (id) pushRecentAccountId(id);
                }}
              />
            ) : (
              <Field label={txType === "withdrawal" ? "Merchant / Payee" : "Payer"}>
                {(id) => <Input id={id} value={counterparty} onChange={(e) => setCounterparty(e.target.value)} placeholder="Optional" />}
              </Field>
            )}

            <div className="sm:col-span-2">
              <CategoryCascadeSelect
                categories={categoriesQ.data}
                value={category}
                onChange={setCategory}
              />
            </div>

            <Field label="Frequency">
              {(id) => (
                <Select
                  id={id}
                  value={freq}
                  onChange={(e) => {
                    const next = e.target.value as typeof freq;
                    setFreq(next);
                    if (next === "monthly") setMoment("1");
                    if (next === "weekly") setMoment("1");
                    if (next === "yearly") setMoment(firstDate);
                  }}
                >
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                  <option value="yearly">Yearly</option>
                </Select>
              )}
            </Field>

            {freq !== "daily" && (
              <Field label={freq === "monthly" ? "Day of month (1-31)" : freq === "weekly" ? "Day of week (1=Mon..7=Sun)" : "Date (YYYY-MM-DD)"}>
                {(id) => (
                  <Input
                    id={id}
                    type={freq === "yearly" ? "date" : "text"}
                    inputMode={freq === "monthly" || freq === "weekly" ? "numeric" : undefined}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={moment}
                    onChange={(e) => setMoment(e.target.value)}
                    required
                  />
                )}
              </Field>
            )}

            <Field label="First occurrence (must be in future)">
              {(id) => <Input id={id} type="date" value={firstDate} onChange={(e) => setFirstDate(e.target.value)} required />}
            </Field>

            <div className="flex items-end justify-end gap-2 sm:col-span-3">
              <Button type="button" variant="secondary" onClick={() => setShowNew(false)}>
                Cancel
              </Button>
              <Button type="submit" loading={createMut.isPending}>
                Create schedule
              </Button>
            </div>
          </form>
        </Card>
      )}

      <ErrorBox error={recQ.error} />

      <Card>
        {recQ.isLoading ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-14" />
            <Skeleton className="h-14" />
          </div>
        ) : items.length === 0 ? (
          <EmptyState title="No recurring transactions yet" />
        ) : (
          <ul className="divide-y divide-border">
            {items.map((r: Resource<Recurrence>) => {
              const a = r.attributes;
              const tx = a.transactions?.[0];
              const rep = a.repetitions?.[0];
              return (
                <li key={r.id} className="flex flex-col gap-2.5 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-semibold">{a.title}</span>
                      <Badge tone={a.active ? "success" : "neutral"}>{a.active ? "Active" : "Inactive"}</Badge>
                      <Badge tone="primary">{a.type}</Badge>
                    </div>
                    <p className="mt-0.5 text-xs text-muted">
                      {rep?.description || `${rep?.type ?? ""} (${rep?.moment ?? ""})`}
                      {tx && ` · ${tx.source_name ?? ""} → ${tx.destination_name ?? ""}`}
                      {a.first_date && ` · Starts ${formatDate(a.first_date)}`}
                    </p>
                  </div>
                  <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2 sm:shrink-0 sm:justify-end sm:border-t-0 sm:pt-0">
                    {tx && (
                      <span className="font-mono text-sm font-semibold tabular">
                        <Money
                          amount={tx.amount}
                          code={tx.currency_code}
                          decimals={tx.currency_decimal_places}
                          symbol={tx.currency_symbol}
                        />
                      </span>
                    )}
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        data-compact-control="true"
                        disabled={triggerMut.isPending && triggerMut.variables === r.id}
                        onClick={() => triggerMut.mutate(r.id)}
                        title="Create transaction now"
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/80 bg-surface-2/70 px-2.5 text-xs font-medium text-fg transition-colors hover:bg-surface-2 disabled:opacity-50"
                      >
                        <Play className="size-3.5" aria-hidden />
                        <span>Trigger now</span>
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
  onClose,
  accounts,
  categories,
}: {
  bill: Resource<Bill>;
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
  const [category, setCategory] = useState("");
  const [notes, setNotes] = useState("");

  const payMut = useMutation({
    mutationFn: async () => {
      const cleanAmt = parseAmount(amount);
      if (!cleanAmt) throw new Error("Please enter a valid amount.");
      if (!sourceId) throw new Error("Please select an asset account to pay from.");

      const split = buildQuickPaySplit({
        billId: bill.id,
        billName: bill.attributes.name,
        amount: cleanAmt,
        currencyCode: bill.attributes.currency_code,
        sourceAccountId: sourceId,
        date: isoDateTimeWithOffset(date, time),
        category: category || undefined,
        notes: notes || undefined,
      });

      return api.createTransaction([split]);
    },
    onSuccess: () => {
      toast(`Payment of ${amount} ${bill.attributes.currency_code ?? ""} recorded!`);
      qc.invalidateQueries({ queryKey: ["bills"] });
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
      subtitle={`Record payment for ${bill.attributes.name} (${bill.attributes.repeat_freq})`}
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

function CreateBillRuleModal({
  bill,
  existingRule,
  ruleGroups,
  categories,
  budgets,
  onClose,
}: {
  bill: Resource<Bill>;
  existingRule?: Resource<Rule>;
  ruleGroups: Resource<RuleGroup>[];
  categories: Resource<Category>[];
  budgets: Resource<Budget>[];
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(true);
  const handleClose = () => {
    setOpen(false);
    setTimeout(onClose, 240);
  };

  const b = bill.attributes;
  const [title, setTitle] = useState(existingRule?.attributes.title || `Auto-match bill: ${b.name}`);
  const [keyword, setKeyword] = useState(existingRule?.attributes.triggers?.[0]?.value || b.name);
  const [matchType, setMatchType] = useState<"description_contains" | "description_is" | "description_starts">(
    (existingRule?.attributes.triggers?.[0]?.type as "description_contains" | "description_is" | "description_starts") || "description_contains"
  );
  const [ruleGroupId, setRuleGroupId] = useState(
    existingRule?.attributes.rule_group_id ||
      ruleGroups.find((g) => /bill|subscription/i.test(g.attributes.title))?.id ||
      ruleGroups[0]?.id ||
      ""
  );
  const [category, setCategory] = useState(
    existingRule?.attributes.actions?.find((a) => a.type === "set_category")?.value || ""
  );
  const [budgetId, setBudgetId] = useState(
    existingRule?.attributes.actions?.find((a) => a.type === "set_budget")?.value || ""
  );
  const [tag, setTag] = useState(
    existingRule?.attributes.actions?.find((a) => a.type === "add_tag")?.value || ""
  );

  const saveMut = useMutation({
    mutationFn: async () => {
      if (!keyword.trim()) throw new Error("Please enter a match keyword.");

      let targetGroupId = ruleGroupId;
      if (!targetGroupId) {
        // Find or create "Bills & Subscriptions" group
        const existingBillsGroup = ruleGroups.find((g) => /bill|subscription/i.test(g.attributes.title));
        if (existingBillsGroup) {
          targetGroupId = existingBillsGroup.id;
        } else {
          const newGroup = await api.createRuleGroup("Bills & Subscriptions");
          targetGroupId = String(newGroup.data.id);
        }
      }

      const payload = buildBillRulePayload({
        billName: bill.attributes.name,
        ruleGroupId: targetGroupId,
        title: title.trim() || `Auto-match bill: ${bill.attributes.name}`,
        keyword: keyword.trim(),
        matchType,
        category: category || undefined,
        budgetId: budgetId || undefined,
        tag: tag || undefined,
      });

      if (existingRule) {
        return api.updateRule(existingRule.id, payload);
      } else {
        return api.createRule(payload);
      }
    },
    onSuccess: () => {
      toast(existingRule ? `Automated rule for ${bill.attributes.name} updated!` : `Automated rule for ${bill.attributes.name} created!`);
      qc.invalidateQueries({ queryKey: ["rules"] });
      qc.invalidateQueries({ queryKey: ["rule-groups"] });
      handleClose();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  return (
    <ModalSheet
      open={open}
      onClose={handleClose}
      title={
        <div className="flex items-center gap-2">
          <Wand2 className="size-5 text-primary" />
          <span>{existingRule ? "Edit Automated Rule" : "Create Automated Rule"} · {bill.attributes.name}</span>
        </div>
      }
      subtitle="Automatically link matching bank transactions to this subscription"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          saveMut.mutate();
        }}
        className="flex flex-col gap-4"
      >
        <div className="rounded-xl bg-surface-2 p-3 text-xs text-muted flex flex-col gap-1.5">
          <span className="font-semibold text-foreground">How this works:</span>
          <span>When any incoming bank sync or recorded transaction matches the rule, Firefly III will automatically attach it to <strong>{bill.attributes.name}</strong> and mark this bill period as paid.</span>
        </div>

        <Field label="Rule Title">
          {(id) => (
            <Input
              id={id}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={`Auto-match bill: ${bill.attributes.name}`}
              required
            />
          )}
        </Field>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Match Keyword">
            {(id) => (
              <Input
                id={id}
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="e.g. Netflix, AWS, Batelco"
                required
              />
            )}
          </Field>
          <Field label="Condition">
            {(id) => (
              <Select
                id={id}
                value={matchType}
                onChange={(e) => setMatchType(e.target.value as "description_contains" | "description_is" | "description_starts")}
              >
                <option value="description_contains">Description contains</option>
                <option value="description_is">Description is exactly</option>
                <option value="description_starts">Description starts with</option>
              </Select>
            )}
          </Field>
        </div>

        <div className="rounded-xl border border-primary/20 bg-primary/5 p-3">
          <div className="flex items-center gap-2 text-sm font-medium text-primary">
            <CheckCircle2 className="size-4 shrink-0" />
            <span>Automatic Action: Link transaction to <strong>{bill.attributes.name}</strong></span>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Set Category (optional)">
            {(id) => (
              <Select id={id} value={category} onChange={(e) => setCategory(e.target.value)}>
                <option value="">No category action</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.attributes.name}>
                    {c.attributes.name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Set Budget (optional)">
            {(id) => (
              <Select id={id} value={budgetId} onChange={(e) => setBudgetId(e.target.value)}>
                <option value="">No budget action</option>
                {budgets.map((b) => (
                  <option key={b.id} value={b.attributes.name}>
                    {b.attributes.name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Add Tag (optional)">
            {(id) => (
              <Input
                id={id}
                value={tag}
                onChange={(e) => setTag(e.target.value)}
                placeholder="e.g. Subscription, Recurring"
              />
            )}
          </Field>
          <Field label="Rule Group">
            {(id) => (
              <Select id={id} value={ruleGroupId} onChange={(e) => setRuleGroupId(e.target.value)}>
                {ruleGroups.length === 0 ? (
                  <option value="">(Auto-create Bills & Subscriptions group)</option>
                ) : (
                  ruleGroups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.attributes.title}
                    </option>
                  ))
                )}
              </Select>
            )}
          </Field>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="secondary" onClick={handleClose}>
            Cancel
          </Button>
          <Button type="submit" loading={saveMut.isPending} className="gap-1.5">
            <Wand2 className="size-4" /> {existingRule ? "Update Rule" : "Create Auto-Rule"}
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}

function BillsSection() {
  const qc = useQueryClient();
  const toast = useToast();
  const router = useRouter();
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
  const [rulingBill, setRulingBill] = useState<Resource<Bill> | null>(null);
  const [editingBill, setEditingBill] = useState<Resource<Bill> | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ id: string; name: string } | null>(null);

  const [showNew, setShowNew] = useState(false);
  useEscapeDismiss(showNew, () => setShowNew(false), "bills-new-form");
  const [name, setName] = useState("");
  const [minAmt, setMinAmt] = useState("");
  const [maxAmt, setMaxAmt] = useState("");
  const [code, setCode] = useState("");
  const [freq, setFreq] = useState<Bill["repeat_freq"]>("monthly");
  const [date, setDate] = useState(isoDate());
  const [createMatchingRule, setCreateMatchingRule] = useState(true);
  const [matchKeyword, setMatchKeyword] = useState("");

  const enabledCurrencies = (currenciesQ.data ?? []).filter((c) => c.attributes.enabled !== false);
  const primaryCode = primaryQ.data?.code || enabledCurrencies[0]?.attributes.code || "BHD";
  const primaryDecimals = primaryQ.data?.decimal_places ?? 2;
  const selectedCode = code || primaryCode;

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

  const createMut = useMutation({
    mutationFn: async () => {
      const min = parseAmount(minAmt);
      const max = parseAmount(maxAmt || minAmt);
      if (!name.trim() || !min || !max) throw new Error("Enter bill name and expected amount.");
      const billRes = await api.createBill({
        name: name.trim(),
        amount_min: min,
        amount_max: max,
        currency_code: selectedCode,
        date,
        repeat_freq: freq,
        skip: 0,
        active: true,
      });

      // Optionally create an automatic rule that links matching transactions to this bill
      if (createMatchingRule) {
        const groups = await api.ruleGroups();
        let groupId = groups[0]?.id;
        if (!groupId) {
          const g = await api.createRuleGroup("Bills & Subscriptions");
          groupId = g.data.id;
        }
        await api.createRule(
          buildBillRulePayload({
            billName: name.trim(),
            ruleGroupId: String(groupId),
            keyword: matchKeyword.trim() || name.trim(),
          })
        );
      }
      return billRes;
    },
    onSuccess: () => {
      toast(createMatchingRule ? "Bill + automatic matching rule created!" : "Bill created");
      setShowNew(false);
      setName("");
      setMinAmt("");
      setMaxAmt("");
      setMatchKeyword("");
      qc.invalidateQueries({ queryKey: ["bills"] });
      qc.invalidateQueries({ queryKey: ["rules"] });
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

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Tracked Bills & Subscriptions</h2>
          <p className="text-xs text-muted">
            Manage recurring commitments, quick-pay upcoming bills, and configure auto-matching rules
          </p>
        </div>
        <Button size="sm" onClick={() => setShowNew((s) => !s)}>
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

      {showNew && (
        <Card>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createMut.mutate();
            }}
            className="grid gap-3 sm:grid-cols-3"
          >
            <Field label="Bill name">
              {(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Electricity, Internet, Netflix" required />}
            </Field>
            <Field label="Min expected amount">
              {(id) => <Input id={id} inputMode="decimal" value={minAmt} onChange={(e) => setMinAmt(e.target.value)} placeholder="10.000" required />}
            </Field>
            <Field label="Max expected amount" hint="Leave blank if fixed amount">
              {(id) => <Input id={id} inputMode="decimal" value={maxAmt} onChange={(e) => setMaxAmt(e.target.value)} placeholder={minAmt || "15.000"} />}
            </Field>
            <Field label="Currency">
              {(id) => (
                <Select id={id} value={selectedCode} onChange={(e) => setCode(e.target.value)}>
                  {enabledCurrencies.map((c) => (
                    <option key={c.id} value={c.attributes.code}>
                      {c.attributes.code} · {c.attributes.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Repeat frequency">
              {(id) => (
                <Select id={id} value={freq} onChange={(e) => setFreq(e.target.value as Bill["repeat_freq"])}>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                  <option value="quarterly">Quarterly</option>
                  <option value="half-year">Every 6 months</option>
                  <option value="yearly">Yearly</option>
                </Select>
              )}
            </Field>
            <Field label="Bill date">
              {(id) => <Input id={id} type="date" value={date} onChange={(e) => setDate(e.target.value)} required />}
            </Field>

            <div className="flex flex-col gap-2 rounded-xl bg-surface-2 p-3 sm:col-span-3">
              <label className="flex items-center gap-2 text-sm font-medium">
                <input
                  type="checkbox"
                  checked={createMatchingRule}
                  onChange={(e) => setCreateMatchingRule(e.target.checked)}
                  className="size-4"
                />
                Automatically create a Rule to link transactions matching this keyword
              </label>
              {createMatchingRule && (
                <Input
                  value={matchKeyword}
                  onChange={(e) => setMatchKeyword(e.target.value)}
                  placeholder={`Description contains (defaults to "${name || "bill name"}")`}
                />
              )}
            </div>

            <div className="flex justify-end gap-2 sm:col-span-3">
              <Button type="button" variant="secondary" onClick={() => setShowNew(false)}>
                Cancel
              </Button>
              <Button type="submit" loading={createMut.isPending}>
                Save bill
              </Button>
            </div>
          </form>
        </Card>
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
                    setName(cand.payee);
                    setMinAmt(cand.minAmount.toFixed(cand.decimals));
                    setMaxAmt(cand.maxAmount.toFixed(cand.decimals));
                    setCode(cand.currencyCode);
                    setFreq(cand.inferredFreq);
                    setDate(cand.lastDate || isoDate());
                    setMatchKeyword(cand.payee);
                    setShowNew(true);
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
                  setName("Internet & Mobile");
                  setMinAmt("25");
                  setMaxAmt("35");
                  setFreq("monthly");
                  setMatchKeyword("Internet");
                  setShowNew(true);
                }}
              >
                <Sparkles className="size-4" aria-hidden /> Add starter bill
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setShowNew(true)}>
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
                        <Badge tone="neutral">{a.repeat_freq}</Badge>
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
                          onChange={(e) =>
                            linkBillBudgetMut.mutate({
                              billId: String(b.id),
                              billName: a.name,
                              budgetId: e.target.value,
                            })
                          }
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

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() => {
                          const ruleCategory = matchingRule?.attributes.actions?.find(
                            (act) => act.type === "set_category",
                          )?.value;
                          const url = buildNewTransactionUrlForBill({
                            billId: b.id,
                            billName: a.name,
                            amount: a.amount_min || a.amount_max || "0",
                            currencyCode: a.currency_code,
                            category: ruleCategory || undefined,
                          });
                          router.push(url);
                        }}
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
                        onClick={() => setEditingBill(b)}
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
          onClose={() => setPayingBill(null)}
          accounts={assetAccounts}
          categories={categoriesList}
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

      {/* Edit / Pause Bill Modal */}
      {editingBill && (
        <EditBillModal
          key={editingBill.id}
          bill={editingBill}
          currencies={enabledCurrencies}
          onClose={() => setEditingBill(null)}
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

function EditBillModal({
  bill,
  currencies,
  onClose,
}: {
  bill: Resource<Bill>;
  currencies: NonNullable<ReturnType<typeof useCurrencies>["data"]>;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const a = bill.attributes;

  const [name, setName] = useState(a.name ?? "");
  const [minAmt, setMinAmt] = useState(a.amount_min ?? "");
  const [maxAmt, setMaxAmt] = useState(a.amount_max ?? a.amount_min ?? "");
  const [code, setCode] = useState(a.currency_code ?? currencies[0]?.attributes.code ?? "BHD");
  const [freq, setFreq] = useState<Bill["repeat_freq"]>(a.repeat_freq ?? "monthly");
  const [skip, setSkip] = useState(String(a.skip ?? 0));
  const [date, setDate] = useState((a.date ?? isoDate()).slice(0, 10));
  const [active, setActive] = useState(a.active !== false);
  const [notes, setNotes] = useState(a.notes ?? "");

  const saveMut = useMutation({
    mutationFn: async () => {
      const min = parseAmount(minAmt);
      const max = parseAmount(maxAmt || minAmt);
      if (!name.trim() || !min || !max) throw new Error("Enter bill name and expected amount.");
      return api.updateBill(bill.id, {
        name: name.trim(),
        amount_min: min,
        amount_max: max,
        currency_code: code,
        date,
        repeat_freq: freq,
        skip: Math.max(0, Number.parseInt(skip, 10) || 0),
        active,
        notes: notes.trim() || null,
      });
    },
    onSuccess: () => {
      toast("Bill updated", "success");
      qc.invalidateQueries({ queryKey: ["bills"] });
      onClose();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  return (
    <ModalSheet
      open
      onClose={onClose}
      title={`Edit “${a.name}”`}
      subtitle="Update expected amount, cadence, or pause tracking without deleting history."
      maxWidth="max-w-lg"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          saveMut.mutate();
        }}
        className="flex flex-col gap-3"
      >
        <Field label="Bill name">
          {(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} required />}
        </Field>

        <div className="grid grid-cols-2 gap-3">
          <div className="min-w-0">
            <Field label="Min amount">
              {(id) => <Input id={id} inputMode="decimal" value={minAmt} onChange={(e) => setMinAmt(e.target.value)} required />}
            </Field>
          </div>
          <div className="min-w-0">
            <Field label="Max amount">
              {(id) => <Input id={id} inputMode="decimal" value={maxAmt} onChange={(e) => setMaxAmt(e.target.value)} />}
            </Field>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="min-w-0">
            <Field label="Currency">
              {(id) => (
                <Select id={id} value={code} onChange={(e) => setCode(e.target.value)}>
                  {currencies.map((c) => (
                    <option key={c.id} value={c.attributes.code}>
                      {c.attributes.code} · {c.attributes.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          </div>
          <div className="min-w-0">
            <Field label="Repeat frequency">
              {(id) => (
                <Select id={id} value={freq} onChange={(e) => setFreq(e.target.value as Bill["repeat_freq"])}>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                  <option value="quarterly">Quarterly</option>
                  <option value="half-year">Every 6 months</option>
                  <option value="yearly">Yearly</option>
                </Select>
              )}
            </Field>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="min-w-0">
            <Field label="Bill date">
              {(id) => <Input id={id} type="date" value={date} onChange={(e) => setDate(e.target.value)} required />}
            </Field>
          </div>
          <div className="min-w-0">
            <Field label="Skip periods" hint="0 = every period">
              {(id) => <Input id={id} type="number" inputMode="numeric" min={0} max={12} value={skip} onChange={(e) => setSkip(e.target.value)} />}
            </Field>
          </div>
        </div>

        <Field label="Notes (optional)">
          {(id) => <Input id={id} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Account number, renewal details..." />}
        </Field>

        <label className="flex items-center gap-2 rounded-xl border border-border/80 bg-surface-2/50 px-3 py-2.5 text-sm font-medium">
          <input
            type="checkbox"
            checked={active}
            onChange={(e) => setActive(e.target.checked)}
            className="size-4"
          />
          Active (uncheck to pause tracking &amp; exclude from monthly burn)
        </label>

        <div className="mt-1 flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={saveMut.isPending}>
            Save changes
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}
