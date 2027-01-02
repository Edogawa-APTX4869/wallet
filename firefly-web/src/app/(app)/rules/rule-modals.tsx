"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Eye, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type {
  Category,
  Currency,
  PiggyBank,
  Resource,
  Rule,
  RuleGroup,
  RuleMoment,
} from "@/lib/firefly/types";
import {
  ACTION_OPTIONS,
  buildRulePayloadFromForm,
  getActionLabel,
  getActionValueKind,
  getTriggerLabel,
  getTriggerValueKind,
  TRIGGER_OPTIONS,
  validateRuleForm,
  type RuleActionInput,
  type RuleTriggerInput,
} from "@/lib/rule-automation";
import { CategoryCascadeSelect } from "@/components/category-cascade";
import {
  Badge,
  Button,
  CardTitle,
  Field,
  Input,
  ModalSheet,
  Select,
} from "@/components/ui";
import { useToast } from "@/components/providers";

export interface RuleStarterTemplate {
  id: string;
  label: string;
  title: string;
  description: string;
  triggers: Array<{ type: string; value: string; prohibited: boolean }>;
  actions: Array<{ type: string; value: string }>;
}

export function RuleDetailModal({
  rule,
  onClose,
  onTest,
  onRun,
  onEdit,
}: {
  rule: Resource<Rule>;
  onClose: () => void;
  onTest: () => void;
  onRun: () => void;
  onEdit: () => void;
}) {
  const a = rule.attributes;
  return (
    <ModalSheet
      open
      onClose={onClose}
      title={a.title}
      subtitle={a.rule_group_title ? `Group: ${a.rule_group_title}` : "Automatic rule details"}
      maxWidth="max-w-xl"
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={a.active ? "success" : "neutral"}>{a.active ? "Active" : "Paused"}</Badge>
          <Badge tone="primary">
            {a.trigger === "store-journal"
              ? "On create"
              : a.trigger === "update-journal"
                ? "On update"
                : "Manual only"}
          </Badge>
          <Badge tone="neutral">{a.strict ? "ALL (AND)" : "ANY (OR)"}</Badge>
          {a.stop_processing && <Badge tone="warning">Stop group after match</Badge>}
        </div>

        {a.description && (
          <p className="rounded-xl bg-surface-2 p-3 text-xs text-fg">{a.description}</p>
        )}

        <div className="flex flex-col gap-2 rounded-xl border border-border/80 bg-surface p-3">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
            Triggers (IF {a.strict ? "ALL" : "ANY"})
          </h4>
          <ul className="flex flex-col gap-2">
            {a.triggers.map((t, idx) => (
              <li
                key={t.id ?? idx}
                className="flex flex-wrap items-center gap-1.5 rounded-lg bg-surface-2/70 px-2.5 py-2 text-xs"
              >
                {t.prohibited && <Badge tone="danger">NOT</Badge>}
                <span className="font-medium text-fg">{getTriggerLabel(t.type)}</span>
                {t.value && t.value !== "true" && (
                  <code className="rounded bg-surface px-1.5 py-0.5 text-fg">{t.value}</code>
                )}
                {t.active === false && <Badge tone="neutral">Paused</Badge>}
                {t.stop_processing && <Badge tone="warning">Stop</Badge>}
              </li>
            ))}
          </ul>
        </div>

        <div className="flex flex-col gap-2 rounded-xl border border-border/80 bg-surface p-3">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
            Actions (THEN)
          </h4>
          <ul className="flex flex-col gap-2">
            {a.actions.map((act, idx) => (
              <li
                key={act.id ?? idx}
                className="flex flex-wrap items-center gap-1.5 rounded-lg bg-surface-2/70 px-2.5 py-2 text-xs"
              >
                <span className="font-medium text-fg">{getActionLabel(act.type)}</span>
                {act.value && (
                  <code className="rounded bg-surface px-1.5 py-0.5 text-fg">{act.value}</code>
                )}
                {act.active === false && <Badge tone="neutral">Paused</Badge>}
                {act.stop_processing && <Badge tone="warning">Stop</Badge>}
              </li>
            ))}
          </ul>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onClose}>
            Close
          </Button>
          <Button type="button" variant="secondary" onClick={onTest} className="gap-1.5">
            <Eye className="size-3.5" aria-hidden /> Test
          </Button>
          <Button type="button" variant="secondary" onClick={onRun} className="gap-1.5">
            <Play className="size-3.5" aria-hidden /> Run
          </Button>
          <Button type="button" onClick={onEdit} className="gap-1.5">
            <Pencil className="size-3.5" aria-hidden /> Edit
          </Button>
        </div>
      </div>
    </ModalSheet>
  );
}

export function RuleGroupFormModal({
  initial,
  onClose,
}: {
  initial: Resource<RuleGroup> | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const isEdit = Boolean(initial);

  const [title, setTitle] = useState(initial?.attributes.title ?? "");
  const [description, setDescription] = useState(initial?.attributes.description ?? "");
  const [active, setActive] = useState(initial ? initial.attributes.active !== false : true);

  const saveMut = useMutation({
    mutationFn: () => {
      if (!title.trim()) throw new Error("Enter a rule group title.");
      if (initial) {
        return api.updateRuleGroup(initial.id, {
          title: title.trim(),
          description: description.trim() || undefined,
          active,
        });
      }
      return api.createRuleGroup(title.trim(), description.trim() || undefined);
    },
    onSuccess: () => {
      toast(isEdit ? "Rule group updated" : "Rule group created");
      qc.invalidateQueries({ queryKey: ["rule-groups"] });
      qc.invalidateQueries({ queryKey: ["rules"] });
      onClose();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  return (
    <ModalSheet
      open
      onClose={onClose}
      title={isEdit ? `Edit Group: ${initial?.attributes.title}` : "New Rule Group"}
      subtitle="Organize automatic rules into ordered execution groups"
      maxWidth="max-w-md"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          saveMut.mutate();
        }}
        className="flex flex-col gap-3"
      >
        <Field label="Group title">
          {(id) => (
            <Input
              id={id}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Categorization, Auto-Budget, Subscriptions"
              autoFocus
              required
            />
          )}
        </Field>
        <Field label="Description (optional)">
          {(id) => (
            <Input
              id={id}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What rules belong in this group?"
            />
          )}
        </Field>
        {isEdit && (
          <label className="flex items-center gap-2 rounded-xl border border-border/80 bg-surface-2/50 px-3 py-2.5 text-sm font-medium">
            <input
              type="checkbox"
              checked={active}
              onChange={(e) => setActive(e.target.checked)}
              className="size-4"
            />
            Group is active
          </label>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={saveMut.isPending}>
            {isEdit ? "Save changes" : "Create group"}
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}

export function RuleBuilderModal({
  groups,
  initial,
  template,
  accounts,
  categories,
  budgets,
  tags,
  bills,
  piggyBanks,
  currencies,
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
  piggyBanks: Array<Resource<PiggyBank>>;
  currencies: Array<Resource<Currency>>;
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

  const [triggers, setTriggers] = useState<RuleTriggerInput[]>(
    initAttr?.triggers.length
      ? initAttr.triggers.map((t) => ({
          type: t.type,
          value: t.value,
          prohibited: Boolean(t.prohibited),
          active: t.active ?? true,
          stop_processing: t.stop_processing ?? false,
        }))
      : template?.triggers.length
        ? template.triggers.map((t) => ({ ...t, active: true, stop_processing: false }))
        : [{ type: "description_contains", value: "", prohibited: false, active: true, stop_processing: false }],
  );

  const [actions, setActions] = useState<RuleActionInput[]>(
    initAttr?.actions.length
      ? initAttr.actions.map((a) => ({
          type: a.type,
          value: a.value ?? "",
          active: a.active ?? true,
          stop_processing: a.stop_processing ?? false,
        }))
      : template?.actions.length
        ? template.actions.map((a) => ({ ...a, active: true, stop_processing: false }))
        : [{ type: "set_category", value: "", active: true, stop_processing: false }],
  );

  const currencyCodes = currencies
    .filter((c) => c.attributes.enabled !== false)
    .map((c) => c.attributes.code);
  const piggyBankNames = piggyBanks.map((p) => p.attributes.name);

  const saveMut = useMutation({
    mutationFn: async () => {
      const preValidationErr = validateRuleForm({
        title,
        description,
        ruleGroupId: groupId,
        newGroupTitle: groupTitle,
        trigger: moment,
        strict,
        stopProcessing,
        active,
        triggers,
        actions,
      });
      if (preValidationErr) throw new Error(preValidationErr);

      let targetGroupId = groupId;
      if (!targetGroupId && groupTitle.trim()) {
        const created = await api.createRuleGroup(groupTitle.trim());
        targetGroupId = String(created.data.id);
      }

      const payload = buildRulePayloadFromForm({
        title,
        description,
        ruleGroupId: targetGroupId,
        trigger: moment,
        strict,
        stopProcessing,
        active,
        triggers,
        actions,
      });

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

  const renderSelectWithFallback = (
    value: string,
    options: string[],
    emptyLabel: string,
    onChange: (v: string) => void,
    ariaLabel: string,
  ) => {
    const hasCurrent = !value || options.includes(value);
    return (
      <Select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="min-w-0 flex-1 sm:min-w-44"
        aria-label={ariaLabel}
      >
        <option value="">{emptyLabel}</option>
        {!hasCurrent && <option value={value}>{value} (current)</option>}
        {options.map((opt) => (
          <option key={opt} value={opt}>
            {opt}
          </option>
        ))}
      </Select>
    );
  };

  return (
    <ModalSheet
      open
      onClose={onClose}
      title={initial ? `Edit Rule: ${initAttr?.title}` : "Create Automatic Rule"}
      subtitle="Define IF triggers and THEN actions executed on matching transactions"
      maxWidth="max-w-3xl"
    >
      <datalist id="dl-rule-accounts">{accounts.map((n) => <option key={n} value={n} />)}</datalist>
      <datalist id="dl-rule-tags">{tags.map((n) => <option key={n} value={n} />)}</datalist>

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
              {(id) => (
                <Input
                  id={id}
                  value={groupTitle}
                  onChange={(e) => setGroupTitle(e.target.value)}
                  required
                />
              )}
            </Field>
          )}

          <Field label="When to trigger">
            {(id) => (
              <Select
                id={id}
                value={moment}
                onChange={(e) => setMoment(e.target.value as RuleMoment)}
              >
                <option value="store-journal">When transaction is created</option>
                <option value="update-journal">When transaction is updated</option>
                <option value="manual-activation">Only when triggered manually</option>
              </Select>
            )}
          </Field>

          <Field label="Trigger matching mode">
            {(id) => (
              <Select
                id={id}
                value={strict ? "strict" : "any"}
                onChange={(e) => setStrict(e.target.value === "strict")}
              >
                <option value="strict">ALL triggers must match (AND)</option>
                <option value="any">ANY trigger can match (OR)</option>
              </Select>
            )}
          </Field>

          <Field label="Description (optional)">
            {(id) => (
              <Input
                id={id}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            )}
          </Field>
        </div>

        <div className="flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={active}
              onChange={(e) => setActive(e.target.checked)}
              className="size-4"
            />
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
              onClick={() =>
                setTriggers((t) => [
                  ...t,
                  {
                    type: "description_contains",
                    value: "",
                    prohibited: false,
                    active: true,
                    stop_processing: false,
                  },
                ])
              }
            >
              <Plus className="size-3.5" aria-hidden /> Add condition
            </Button>
          </div>
          {triggers.map((t, i) => {
            const meta = TRIGGER_OPTIONS.find((o) => o.value === t.type);
            const valueKind = getTriggerValueKind(t.type);
            const isAmountTrigger = valueKind === "amount";
            const isCodeTrigger = valueKind === "currency";
            const isKnownType = Boolean(meta);

            const updateT = (patch: Partial<RuleTriggerInput>) =>
              setTriggers((list) => list.map((x, idx) => (idx === i ? { ...x, ...patch } : x)));

            return (
              <div
                key={i}
                className="flex flex-col gap-2 rounded-xl border border-border/60 bg-surface p-2.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    value={t.type}
                    onChange={(e) => updateT({ type: e.target.value })}
                    className="min-w-0 flex-1 sm:w-64 sm:flex-none"
                    aria-label="Trigger type"
                  >
                    {!isKnownType && (
                      <option value={t.type}>{getTriggerLabel(t.type)} (current)</option>
                    )}
                    {TRIGGER_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>

                  <div className="flex flex-wrap items-center gap-3 text-xs font-medium text-muted">
                    <label className="flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={t.prohibited}
                        onChange={(e) => updateT({ prohibited: e.target.checked })}
                        className="size-3.5"
                      />
                      NOT
                    </label>
                    <label className="flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={t.active}
                        onChange={(e) => updateT({ active: e.target.checked })}
                        className="size-3.5"
                      />
                      Active
                    </label>
                    <label className="flex items-center gap-1" title="Stop evaluating remaining triggers after this one">
                      <input
                        type="checkbox"
                        checked={t.stop_processing}
                        onChange={(e) => updateT({ stop_processing: e.target.checked })}
                        className="size-3.5"
                      />
                      Stop
                    </label>
                  </div>

                  {triggers.length > 1 && (
                    <button
                      type="button"
                      data-compact-control="true"
                      onClick={() => setTriggers((list) => list.filter((_, idx) => idx !== i))}
                      aria-label="Remove trigger"
                      className="ml-auto inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30"
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                    </button>
                  )}
                </div>

                {valueKind === "category" && (
                  <CategoryCascadeSelect
                    compact
                    categories={categories}
                    value={t.value}
                    onChange={(val) => updateT({ value: val })}
                  />
                )}
                {valueKind === "transaction_type" && (
                  <Select
                    value={t.value.toLowerCase()}
                    onChange={(e) => updateT({ value: e.target.value })}
                    aria-label="Transaction type value"
                  >
                    <option value="">Choose type…</option>
                    <option value="withdrawal">withdrawal (expense)</option>
                    <option value="deposit">deposit (income)</option>
                    <option value="transfer">transfer</option>
                  </Select>
                )}
                {valueKind === "currency" &&
                  renderSelectWithFallback(
                    t.value.toUpperCase(),
                    currencyCodes,
                    "Choose currency…",
                    (val) => updateT({ value: val }),
                    "Currency code value",
                  )}
                {valueKind === "budget" &&
                  renderSelectWithFallback(
                    t.value,
                    budgets,
                    "Choose budget…",
                    (val) => updateT({ value: val }),
                    "Budget value",
                  )}
                {valueKind === "bill" &&
                  renderSelectWithFallback(
                    t.value,
                    bills,
                    "Choose bill / subscription…",
                    (val) => updateT({ value: val }),
                    "Bill value",
                  )}
                {(valueKind === "account" || valueKind === "tag") && (
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Input
                      value={t.value}
                      list={valueKind === "account" ? "dl-rule-accounts" : "dl-rule-tags"}
                      onChange={(e) => updateT({ value: e.target.value })}
                      placeholder={
                        valueKind === "account" ? "Account name…" : "Tag name…"
                      }
                      className="min-w-0 flex-1"
                      required
                    />
                    {(valueKind === "account" ? accounts : tags).length > 0 && (
                      <Select
                        value=""
                        onChange={(e) => {
                          if (e.target.value) updateT({ value: e.target.value });
                        }}
                        className="sm:w-48"
                        aria-label={`Quick pick ${valueKind}`}
                      >
                        <option value="">Quick pick…</option>
                        {(valueKind === "account" ? accounts : tags).map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </Select>
                    )}
                  </div>
                )}
                {(valueKind === "amount" || valueKind === "date" || valueKind === "text") && (
                  <Input
                    value={t.value}
                    inputMode={isAmountTrigger ? "decimal" : undefined}
                    autoCorrect={isAmountTrigger || isCodeTrigger || valueKind === "date" ? "off" : "on"}
                    autoCapitalize={
                      isCodeTrigger
                        ? "characters"
                        : isAmountTrigger || valueKind === "date"
                          ? "none"
                          : undefined
                    }
                    spellCheck={!(isAmountTrigger || isCodeTrigger || valueKind === "date")}
                    onChange={(e) => updateT({ value: e.target.value })}
                    placeholder={meta?.hint ?? "Match value…"}
                    className="min-w-0 flex-1"
                    required
                  />
                )}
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
              onClick={() =>
                setActions((a) => [
                  ...a,
                  { type: "set_category", value: "", active: true, stop_processing: false },
                ])
              }
            >
              <Plus className="size-3.5" aria-hidden /> Add action
            </Button>
          </div>
          {actions.map((a, i) => {
            const meta = ACTION_OPTIONS.find((o) => o.value === a.type);
            const valueKind = getActionValueKind(a.type);
            const isAmountAction = valueKind === "amount";
            const isKnownType = Boolean(meta);

            const updateA = (patch: Partial<RuleActionInput>) =>
              setActions((list) => list.map((x, idx) => (idx === i ? { ...x, ...patch } : x)));

            return (
              <div
                key={i}
                className="flex flex-col gap-2 rounded-xl border border-border/60 bg-surface p-2.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    value={a.type}
                    onChange={(e) => updateA({ type: e.target.value })}
                    className="min-w-0 flex-1 sm:w-64 sm:flex-none"
                    aria-label="Action type"
                  >
                    {!isKnownType && (
                      <option value={a.type}>{getActionLabel(a.type)} (current)</option>
                    )}
                    {ACTION_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>

                  <div className="flex flex-wrap items-center gap-3 text-xs font-medium text-muted">
                    <label className="flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={a.active}
                        onChange={(e) => updateA({ active: e.target.checked })}
                        className="size-3.5"
                      />
                      Active
                    </label>
                    <label className="flex items-center gap-1" title="Stop running remaining actions after this one">
                      <input
                        type="checkbox"
                        checked={a.stop_processing}
                        onChange={(e) => updateA({ stop_processing: e.target.checked })}
                        className="size-3.5"
                      />
                      Stop
                    </label>
                  </div>

                  {actions.length > 1 && (
                    <button
                      type="button"
                      data-compact-control="true"
                      onClick={() => setActions((list) => list.filter((_, idx) => idx !== i))}
                      aria-label="Remove action"
                      className="ml-auto inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30"
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                    </button>
                  )}
                </div>

                {valueKind === "category" && (
                  <CategoryCascadeSelect
                    compact
                    categories={categories}
                    value={a.value}
                    onChange={(val) => updateA({ value: val })}
                  />
                )}
                {valueKind === "budget" &&
                  renderSelectWithFallback(
                    a.value,
                    budgets,
                    "Choose budget…",
                    (val) => updateA({ value: val }),
                    "Budget action value",
                  )}
                {valueKind === "bill" &&
                  renderSelectWithFallback(
                    a.value,
                    bills,
                    "Choose bill / subscription…",
                    (val) => updateA({ value: val }),
                    "Bill action value",
                  )}
                {valueKind === "piggy_bank" &&
                  renderSelectWithFallback(
                    a.value,
                    piggyBankNames,
                    "Choose piggy bank…",
                    (val) => updateA({ value: val }),
                    "Piggy bank action value",
                  )}
                {(valueKind === "account" || valueKind === "tag") && (
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Input
                      value={a.value}
                      list={valueKind === "account" ? "dl-rule-accounts" : "dl-rule-tags"}
                      onChange={(e) => updateA({ value: e.target.value })}
                      placeholder={
                        meta?.hint ?? (valueKind === "account" ? "Account name…" : "Tag name…")
                      }
                      className="min-w-0 flex-1"
                      required
                    />
                    {(valueKind === "account" ? accounts : tags).length > 0 && (
                      <Select
                        value=""
                        onChange={(e) => {
                          if (e.target.value) updateA({ value: e.target.value });
                        }}
                        className="sm:w-48"
                        aria-label={`Quick pick ${valueKind}`}
                      >
                        <option value="">Quick pick…</option>
                        {(valueKind === "account" ? accounts : tags).map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </Select>
                    )}
                  </div>
                )}
                {valueKind === "amount" && (
                  <Input
                    value={a.value}
                    inputMode={isAmountAction ? "decimal" : undefined}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={(e) => updateA({ value: e.target.value })}
                    placeholder={meta?.hint ?? "e.g. 25.000"}
                    required
                  />
                )}
                {valueKind === "date" && (
                  <Input
                    type="date"
                    value={a.value}
                    onChange={(e) => updateA({ value: e.target.value })}
                    required
                  />
                )}
                {valueKind === "text" && (
                  <Input
                    value={a.value}
                    onChange={(e) => updateA({ value: e.target.value })}
                    placeholder={meta?.hint ?? "Action value…"}
                    required
                  />
                )}
              </div>
            );
          })}
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={saveMut.isPending}>
            {initial ? "Save changes" : "Create rule"}
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}
