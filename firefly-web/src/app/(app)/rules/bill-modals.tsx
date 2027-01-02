"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, CreditCard, Info, Pencil, Wand2 } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type {
  Bill,
  Budget,
  Category,
  Currency,
  Resource,
  Rule,
  RuleGroup,
  TransactionGroup,
} from "@/lib/firefly/types";
import {
  buildBillPayload,
  buildBillRulePayload,
  formatBillCadence,
  resolvePreferredBillRuleGroupId,
  validateBillForm,
  type BillFormInput,
} from "@/lib/bill-automation";
import { formatDate, isoDate } from "@/lib/utils";
import { CategoryCascadeSelect } from "@/components/category-cascade";
import { EditTransactionModal } from "@/components/edit-transaction-modal";
import { TransactionRow } from "@/components/transaction-row";
import {
  Badge,
  Button,
  EmptyState,
  ErrorBox,
  Field,
  Input,
  ModalSheet,
  Money,
  Select,
  Skeleton,
} from "@/components/ui";
import { useToast } from "@/components/providers";

export function BillDetailModal({
  bill,
  matchingRule,
  activeBudgets,
  linkedBudgetId,
  onLinkBudget,
  onClose,
  onQuickPay,
  onEdit,
  onManageRule,
}: {
  bill: Resource<Bill>;
  matchingRule?: Resource<Rule>;
  activeBudgets: Resource<Budget>[];
  linkedBudgetId: string;
  onLinkBudget: (billId: string, billName: string, budgetId: string) => void;
  onClose: () => void;
  onQuickPay: () => void;
  onEdit: () => void;
  onManageRule: () => void;
}) {
  const a = bill.attributes;
  const isPaused = a.active === false;
  const paidDates = a.paid_dates ?? [];
  const [editingTx, setEditingTx] = useState<Resource<TransactionGroup> | null>(null);

  const txQ = useQuery({
    queryKey: ["bill-transactions", bill.id],
    queryFn: () => api.billTransactions(bill.id),
  });
  const rulesQ = useQuery({
    queryKey: ["bill-rules", bill.id],
    queryFn: () => api.billRules(bill.id),
  });

  const billRules = (rulesQ.data ?? []).length > 0
    ? rulesQ.data ?? []
    : matchingRule
      ? [matchingRule]
      : [];

  return (
    <ModalSheet
      open
      onClose={onClose}
      title={a.name}
      subtitle="Bill / subscription details, linked rules, and payment history"
      maxWidth="max-w-2xl"
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-1.5">
          {isPaused ? (
            <Badge tone="neutral">Paused</Badge>
          ) : (
            <Badge tone={paidDates.length > 0 ? "success" : "warning"}>
              {paidDates.length > 0 ? "Paid this period" : "Upcoming"}
            </Badge>
          )}
          <Badge tone="primary">{formatBillCadence(a.repeat_freq, a.skip ?? 0)}</Badge>
        </div>

        {/* Summary info */}
        <div className="grid grid-cols-2 gap-3 rounded-xl border border-border/80 bg-surface p-3 text-xs sm:grid-cols-3">
          <div>
            <p className="text-muted">Expected amount</p>
            <p className="font-mono text-sm font-semibold tabular text-fg">
              <Money amount={a.amount_min} code={a.currency_code} decimals={a.currency_decimal_places} />
              {a.amount_max !== a.amount_min && (
                <>
                  {" – "}
                  <Money amount={a.amount_max} code={a.currency_code} decimals={a.currency_decimal_places} />
                </>
              )}
            </p>
          </div>
          <div>
            <p className="text-muted">Start / bill date</p>
            <p className="font-medium text-fg">{formatDate(a.date)}</p>
          </div>
          <div>
            <p className="text-muted">Next expected</p>
            <p className="font-medium text-fg">
              {a.next_expected_match ? formatDate(a.next_expected_match) : "—"}
            </p>
          </div>
          {a.end_date && (
            <div>
              <p className="text-muted">End date</p>
              <p className="font-medium text-fg">{formatDate(a.end_date)}</p>
            </div>
          )}
          {a.extension_date && (
            <div>
              <p className="text-muted">Renewal / extension</p>
              <p className="font-medium text-fg">{formatDate(a.extension_date)}</p>
            </div>
          )}
          {activeBudgets.length > 0 && (
            <div className="col-span-2 sm:col-span-1">
              <p className="mb-1 text-muted">Linked budget</p>
              <Select
                aria-label={`Linked budget for ${a.name}`}
                value={linkedBudgetId}
                onChange={(e) => onLinkBudget(String(bill.id), a.name, e.target.value)}
                className="h-8 py-0 text-base md:text-xs"
              >
                <option value="">No budget</option>
                {activeBudgets.map((bg) => (
                  <option key={bg.id} value={String(bg.id)}>
                    {bg.attributes.name}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>

        {paidDates.length > 0 && (
          <div className="flex flex-col gap-1.5 rounded-xl bg-surface-2 p-3 text-xs">
            <span className="font-semibold text-muted">Paid dates this period</span>
            <div className="flex flex-wrap gap-1.5">
              {paidDates.map((pd, i) => (
                <Badge key={`${pd.date}-${i}`} tone="success">
                  {formatDate(pd.date)}
                </Badge>
              ))}
            </div>
          </div>
        )}

        {a.notes && (
          <div className="rounded-xl bg-surface-2 p-3 text-xs">
            <span className="font-semibold text-muted">Notes: </span>
            <span className="whitespace-pre-wrap text-fg">{a.notes}</span>
          </div>
        )}

        {/* Linked rules */}
        <div className="flex flex-col gap-2 rounded-xl border border-border/80 bg-surface p-3">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
              Linked Auto-Rules
            </h4>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-compact-control="true"
              onClick={onManageRule}
            >
              <Wand2 className="size-3.5 text-primary" aria-hidden />
              {matchingRule ? "Edit Auto-Rule" : "Create Auto-Rule"}
            </Button>
          </div>
          {rulesQ.isLoading ? (
            <Skeleton className="h-10" />
          ) : billRules.length === 0 ? (
            <p className="text-xs text-muted">No automatic rules link transactions to this bill yet.</p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {billRules.map((r) => (
                <li
                  key={r.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface-2/70 px-2.5 py-2 text-xs"
                >
                  <span className="font-medium text-fg">{r.attributes.title}</span>
                  <Badge tone={r.attributes.active ? "success" : "neutral"}>
                    {r.attributes.active ? "Active" : "Paused"}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Linked transactions history */}
        <div className="flex flex-col gap-2 rounded-xl border border-border/80 bg-surface p-3">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
              Linked Transactions
            </h4>
            {txQ.data && <Badge tone="neutral">{txQ.data.length}</Badge>}
          </div>
          <ErrorBox error={txQ.error} />
          {txQ.isLoading ? (
            <div className="flex flex-col gap-2">
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
            </div>
          ) : (txQ.data ?? []).length === 0 ? (
            <EmptyState title="No payments recorded yet" className="py-4">
              Use Quick Pay or create an auto-rule to link transactions to this bill.
            </EmptyState>
          ) : (
            <ul className="max-h-60 divide-y divide-border overflow-y-auto">
              {(txQ.data ?? []).map((g) => (
                <TransactionRow key={g.id} group={g} onEdit={(grp) => setEditingTx(grp)} />
              ))}
            </ul>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onClose}>
            Close
          </Button>
          <Button type="button" variant="secondary" onClick={onEdit} className="gap-1.5">
            <Pencil className="size-3.5" aria-hidden /> Edit
          </Button>
          <Button type="button" onClick={onQuickPay} className="gap-1.5">
            <CreditCard className="size-3.5" aria-hidden /> Quick Pay
          </Button>
        </div>
      </div>

      {editingTx && (
        <EditTransactionModal
          key={editingTx.id}
          group={editingTx}
          onClose={() => setEditingTx(null)}
          onSaved={() => {
            txQ.refetch();
          }}
        />
      )}
    </ModalSheet>
  );
}

export function BillFormModal({
  initial,
  prefill,
  currencies,
  primaryCode,
  activeBudgets,
  initialBudgetId,
  onLinkBudget,
  onClose,
}: {
  initial: Resource<Bill> | null;
  prefill?: Partial<BillFormInput> & { matchKeyword?: string };
  currencies: Resource<Currency>[];
  primaryCode: string;
  activeBudgets: Resource<Budget>[];
  initialBudgetId: string;
  onLinkBudget: (billId: string, billName: string, budgetId: string) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const mode = initial ? "edit" : "create";
  const a = initial?.attributes;

  const [name, setName] = useState(a?.name ?? prefill?.name ?? "");
  const [amountMin, setAmountMin] = useState(a?.amount_min ?? prefill?.amountMin ?? "");
  const [amountMax, setAmountMax] = useState(
    a?.amount_max ?? prefill?.amountMax ?? a?.amount_min ?? prefill?.amountMin ?? "",
  );
  const [currencyCode, setCurrencyCode] = useState(
    a?.currency_code ?? prefill?.currencyCode ?? primaryCode ?? currencies[0]?.attributes.code ?? "BHD",
  );
  const [repeatFreq, setRepeatFreq] = useState<Bill["repeat_freq"]>(
    a?.repeat_freq ?? prefill?.repeatFreq ?? "monthly",
  );
  const [skip, setSkip] = useState(String(a?.skip ?? prefill?.skip ?? 0));
  const [date, setDate] = useState((a?.date ?? prefill?.date ?? isoDate()).slice(0, 10));
  const [endDate, setEndDate] = useState((a?.end_date ?? prefill?.endDate ?? "").slice(0, 10));
  const [extensionDate, setExtensionDate] = useState(
    (a?.extension_date ?? prefill?.extensionDate ?? "").slice(0, 10),
  );
  const [active, setActive] = useState(a ? a.active !== false : prefill?.active ?? true);
  const [notes, setNotes] = useState(a?.notes ?? prefill?.notes ?? "");
  const [linkedBudgetId, setLinkedBudgetId] = useState(initialBudgetId);
  const [createMatchingRule, setCreateMatchingRule] = useState(mode === "create");
  const [matchKeyword, setMatchKeyword] = useState(prefill?.matchKeyword ?? "");

  const saveMut = useMutation({
    mutationFn: async () => {
      const formInput: BillFormInput = {
        name,
        amountMin,
        amountMax,
        currencyCode,
        date,
        endDate,
        extensionDate,
        repeatFreq,
        skip,
        active,
        notes,
      };
      const err = validateBillForm(formInput);
      if (err) throw new Error(err);

      const saved =
        mode === "edit" && initial
          ? await api.updateBill(initial.id, buildBillPayload(formInput, "edit"))
          : await api.createBill(buildBillPayload(formInput, "create"));

      const savedId = String(saved.data?.id ?? initial?.id ?? "");
      qc.invalidateQueries({ queryKey: ["bills"] });

      if (savedId && (mode === "create" ? Boolean(linkedBudgetId) : linkedBudgetId !== initialBudgetId)) {
        onLinkBudget(savedId, name.trim(), linkedBudgetId);
      }

      let ruleError: string | null = null;
      if (mode === "create" && createMatchingRule) {
        try {
          const groups = await api.ruleGroups();
          let groupId = resolvePreferredBillRuleGroupId(groups);
          if (!groupId) {
            const g = await api.createRuleGroup("Bills & Subscriptions");
            groupId = String(g.data.id);
          }
          const linkedBudgetName = linkedBudgetId
            ? activeBudgets.find((bg) => String(bg.id) === linkedBudgetId)?.attributes.name
            : undefined;
          await api.createRule(
            buildBillRulePayload({
              billName: name.trim(),
              ruleGroupId: groupId,
              keyword: matchKeyword.trim() || name.trim(),
              budgetId: linkedBudgetName,
            }),
          );
          qc.invalidateQueries({ queryKey: ["rules"] });
          qc.invalidateQueries({ queryKey: ["rule-groups"] });
        } catch (e) {
          ruleError = (e as Error).message;
        }
      }

      return { ruleError };
    },
    onSuccess: ({ ruleError }) => {
      if (ruleError) {
        toast(`Bill saved, but auto-rule failed: ${ruleError}`, "info");
      } else if (mode === "edit") {
        toast("Bill updated", "success");
      } else {
        toast(createMatchingRule ? "Bill + automatic matching rule created!" : "Bill created");
      }
      onClose();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const skipNum = Math.max(0, Number.parseInt(skip, 10) || 0);

  return (
    <ModalSheet
      open
      onClose={onClose}
      title={mode === "edit" ? `Edit “${a?.name}”` : "New Bill / Subscription"}
      subtitle={
        mode === "edit"
          ? "Update expected amount, schedule, renewal dates, or pause tracking"
          : "Track recurring commitments, renewal dates, and optional auto-matching rules"
      }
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
          {(id) => (
            <Input
              id={id}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Electricity, Internet, Netflix"
              required
            />
          )}
        </Field>

        <div className="grid grid-cols-2 gap-3">
          <div className="min-w-0">
            <Field label="Min expected amount">
              {(id) => (
                <Input
                  id={id}
                  inputMode="decimal"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={amountMin}
                  onChange={(e) => setAmountMin(e.target.value)}
                  placeholder="10.000"
                  required
                />
              )}
            </Field>
          </div>
          <div className="min-w-0">
            <Field label="Max expected amount" hint="Defaults to min if blank">
              {(id) => (
                <Input
                  id={id}
                  inputMode="decimal"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={amountMax}
                  onChange={(e) => setAmountMax(e.target.value)}
                  placeholder={amountMin || "15.000"}
                />
              )}
            </Field>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="min-w-0">
            <Field label="Currency">
              {(id) => (
                <Select
                  id={id}
                  value={currencyCode}
                  onChange={(e) => setCurrencyCode(e.target.value)}
                >
                  {currencyCode && !currencies.some((c) => c.attributes.code === currencyCode) && (
                    <option value={currencyCode}>{currencyCode} (current)</option>
                  )}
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
                <Select
                  id={id}
                  value={repeatFreq}
                  onChange={(e) => setRepeatFreq(e.target.value as Bill["repeat_freq"])}
                >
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
              {(id) => (
                <Input
                  id={id}
                  type="date"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  required
                />
              )}
            </Field>
          </div>
          <div className="min-w-0">
            <Field label="Skip periods" hint={formatBillCadence(repeatFreq, skipNum)}>
              {(id) => (
                <Input
                  id={id}
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={31}
                  value={skip}
                  onChange={(e) => setSkip(e.target.value)}
                />
              )}
            </Field>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="min-w-0">
            <Field label="End date (optional)" hint="Must be after bill date">
              {(id) => (
                <Input
                  id={id}
                  type="date"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                />
              )}
            </Field>
          </div>
          <div className="min-w-0">
            <Field label="Renewal date (optional)" hint="Extension reminder">
              {(id) => (
                <Input
                  id={id}
                  type="date"
                  value={extensionDate}
                  onChange={(e) => setExtensionDate(e.target.value)}
                />
              )}
            </Field>
          </div>
        </div>

        {activeBudgets.length > 0 && (
          <Field label="Linked budget (optional)" hint="Included in budget forecasting">
            {(id) => (
              <Select
                id={id}
                value={linkedBudgetId}
                onChange={(e) => setLinkedBudgetId(e.target.value)}
              >
                <option value="">No budget</option>
                {activeBudgets.map((bg) => (
                  <option key={bg.id} value={String(bg.id)}>
                    {bg.attributes.name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}

        <Field label="Notes (optional)">
          {(id) => (
            <Input
              id={id}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Account number, renewal details..."
            />
          )}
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

        {mode === "create" && (
          <div className="flex flex-col gap-2 rounded-xl bg-surface-2 p-3">
            <label className="flex items-center gap-2 text-sm font-medium">
              <input
                type="checkbox"
                checked={createMatchingRule}
                onChange={(e) => setCreateMatchingRule(e.target.checked)}
                className="size-4"
              />
              Automatically create a Rule to link matching transactions
            </label>
            {createMatchingRule && (
              <Input
                value={matchKeyword}
                onChange={(e) => setMatchKeyword(e.target.value)}
                placeholder={`Description contains (defaults to "${name || "bill name"}")`}
              />
            )}
          </div>
        )}

        <div className="mt-1 flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={saveMut.isPending}>
            {mode === "edit" ? "Save changes" : "Save bill"}
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}

export function CreateBillRuleModal({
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
  const [title, setTitle] = useState(
    existingRule?.attributes.title || `Auto-match bill: ${b.name}`,
  );
  const [keyword, setKeyword] = useState(
    existingRule?.attributes.triggers?.[0]?.value || b.name,
  );
  const [matchType, setMatchType] = useState<
    "description_contains" | "description_is" | "description_starts"
  >(
    existingRule?.attributes.triggers?.[0]?.type === "description_is" ||
      existingRule?.attributes.triggers?.[0]?.type === "description_starts"
      ? existingRule.attributes.triggers[0].type
      : "description_contains",
  );
  const [ruleGroupId, setRuleGroupId] = useState(
    existingRule?.attributes.rule_group_id ||
      resolvePreferredBillRuleGroupId(ruleGroups) ||
      "",
  );
  const [category, setCategory] = useState(
    existingRule?.attributes.actions?.find((a) => a.type === "set_category")?.value || "",
  );
  const [budgetName, setBudgetName] = useState(
    existingRule?.attributes.actions?.find((a) => a.type === "set_budget")?.value || "",
  );
  const [tag, setTag] = useState(
    existingRule?.attributes.actions?.find((a) => a.type === "add_tag")?.value || "",
  );

  const hasExtraTriggersOrActions = Boolean(
    existingRule &&
      ((existingRule.attributes.triggers?.length ?? 0) > 1 ||
        existingRule.attributes.actions?.some(
          (act) =>
            act.type !== "link_to_bill" &&
            act.type !== "set_category" &&
            act.type !== "set_budget" &&
            act.type !== "add_tag",
        )),
  );

  const saveMut = useMutation({
    mutationFn: async () => {
      if (!keyword.trim()) throw new Error("Please enter a match keyword.");

      let targetGroupId = ruleGroupId;
      if (!targetGroupId) {
        const preferred = resolvePreferredBillRuleGroupId(ruleGroups);
        if (preferred) {
          targetGroupId = preferred;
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
        budgetId: budgetName || undefined,
        tag: tag || undefined,
        existingRule,
      });

      if (existingRule) {
        return api.updateRule(existingRule.id, payload);
      }
      return api.createRule(payload);
    },
    onSuccess: () => {
      toast(
        existingRule
          ? `Automated rule for ${bill.attributes.name} updated!`
          : `Automated rule for ${bill.attributes.name} created!`,
      );
      qc.invalidateQueries({ queryKey: ["rules"] });
      qc.invalidateQueries({ queryKey: ["rule-groups"] });
      qc.invalidateQueries({ queryKey: ["bill-rules"] });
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
          <span>
            {existingRule ? "Edit Automated Rule" : "Create Automated Rule"} ·{" "}
            {bill.attributes.name}
          </span>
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
        <div className="flex flex-col gap-1.5 rounded-xl bg-surface-2 p-3 text-xs text-muted">
          <span className="font-semibold text-foreground">How this works:</span>
          <span>
            When any incoming bank sync or recorded transaction matches the rule, Firefly III will automatically attach it to{" "}
            <strong>{bill.attributes.name}</strong> and mark this bill period as paid.
          </span>
        </div>

        {hasExtraTriggersOrActions && (
          <div className="flex items-start gap-2 rounded-xl border border-primary/25 bg-primary/5 p-3 text-xs text-fg">
            <Info className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
            <span>
              Additional triggers and actions configured on this rule will be preserved when you save.
            </span>
          </div>
        )}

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

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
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
                onChange={(e) =>
                  setMatchType(
                    e.target.value as
                      | "description_contains"
                      | "description_is"
                      | "description_starts",
                  )
                }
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
            <span>
              Automatic Action: Link transaction to <strong>{bill.attributes.name}</strong>
            </span>
          </div>
        </div>

        <CategoryCascadeSelect
          categories={categories}
          value={category}
          onChange={setCategory}
        />

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Set Budget (optional)">
            {(id) => (
              <Select
                id={id}
                value={budgetName}
                onChange={(e) => setBudgetName(e.target.value)}
              >
                <option value="">No budget action</option>
                {budgets.map((bg) => (
                  <option key={bg.id} value={bg.attributes.name}>
                    {bg.attributes.name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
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
        </div>

        <Field label="Rule Group">
          {(id) => (
            <Select
              id={id}
              value={ruleGroupId}
              onChange={(e) => setRuleGroupId(e.target.value)}
            >
              {ruleGroups.length === 0 ? (
                <option value="">(Auto-create Bills &amp; Subscriptions group)</option>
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
