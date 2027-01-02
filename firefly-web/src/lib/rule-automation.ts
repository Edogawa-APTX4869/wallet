import type { Resource, Rule, RuleMoment, RulePayload } from "@/lib/firefly/types";

export interface RuleTriggerOption {
  value: string;
  label: string;
  needsValue: boolean;
  hint?: string;
}

export interface RuleActionOption {
  value: string;
  label: string;
  needsValue: boolean;
  datalist?: "categories" | "budgets" | "tags" | "accounts" | "bills" | "piggy_banks";
  hint?: string;
}

export const TRIGGER_OPTIONS: RuleTriggerOption[] = [
  { value: "description_contains", label: "Description contains", needsValue: true, hint: "e.g. Uber, Netflix, Salary" },
  { value: "description_is", label: "Description is exactly", needsValue: true },
  { value: "description_starts", label: "Description starts with", needsValue: true },
  { value: "description_ends", label: "Description ends with", needsValue: true },
  { value: "source_account_is", label: "Source account is", needsValue: true, hint: "Exact account name" },
  { value: "source_account_contains", label: "Source account contains", needsValue: true },
  { value: "destination_account_is", label: "Destination account is", needsValue: true, hint: "Exact account name" },
  { value: "destination_account_contains", label: "Destination account contains", needsValue: true },
  { value: "account_is", label: "Any account is", needsValue: true, hint: "Matches source or destination" },
  { value: "account_contains", label: "Any account contains", needsValue: true },
  { value: "source_is_cash", label: "Source account is cash", needsValue: false },
  { value: "destination_is_cash", label: "Destination account is cash", needsValue: false },
  { value: "transaction_type", label: "Transaction type is", needsValue: true, hint: "withdrawal, deposit, or transfer" },
  { value: "amount_exactly", label: "Amount is exactly", needsValue: true, hint: "e.g. 25.000" },
  { value: "amount_more", label: "Amount is more than", needsValue: true },
  { value: "amount_less", label: "Amount is less than", needsValue: true },
  { value: "foreign_amount_is", label: "Foreign amount is exactly", needsValue: true, hint: "e.g. 19.99" },
  { value: "foreign_amount_more", label: "Foreign amount is more than", needsValue: true },
  { value: "foreign_amount_less", label: "Foreign amount is less than", needsValue: true },
  { value: "currency_is", label: "Currency code is", needsValue: true, hint: "e.g. BHD, USD" },
  { value: "foreign_currency_is", label: "Foreign currency is", needsValue: true, hint: "e.g. USD" },
  { value: "category_is", label: "Category is", needsValue: true },
  { value: "budget_is", label: "Budget is", needsValue: true },
  { value: "bill_is", label: "Bill / subscription is", needsValue: true },
  { value: "tag_is", label: "Has tag", needsValue: true },
  { value: "notes_contains", label: "Notes contain", needsValue: true },
  { value: "notes_is", label: "Notes are exactly", needsValue: true },
  { value: "date_on", label: "Transaction date is on", needsValue: true, hint: "YYYY-MM-DD, today, xxxx-xx-01" },
  { value: "date_before", label: "Transaction date is before", needsValue: true, hint: "YYYY-MM-DD, today, -7d" },
  { value: "date_after", label: "Transaction date is after", needsValue: true, hint: "YYYY-MM-DD, today, -30d" },
  { value: "reconciled", label: "Transaction is reconciled", needsValue: false },
  { value: "has_attachments", label: "Has attachments", needsValue: false },
  { value: "has_no_attachments", label: "Has no attachments", needsValue: false },
  { value: "any_notes", label: "Has any notes", needsValue: false },
  { value: "no_notes", label: "Has no notes", needsValue: false },
  { value: "has_no_category", label: "Has no category", needsValue: false },
  { value: "has_no_budget", label: "Has no budget", needsValue: false },
  { value: "has_no_bill", label: "Has no bill / subscription", needsValue: false },
  { value: "has_no_tag", label: "Has no tags", needsValue: false },
  { value: "has_any_category", label: "Has any category", needsValue: false },
  { value: "has_any_budget", label: "Has any budget", needsValue: false },
  { value: "has_any_bill", label: "Has any bill / subscription", needsValue: false },
  { value: "has_any_tag", label: "Has any tag", needsValue: false },
];

export const ACTION_OPTIONS: RuleActionOption[] = [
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
  { value: "set_source_to_cash", label: "Set source account to cash", needsValue: false },
  { value: "set_destination_to_cash", label: "Set destination account to cash", needsValue: false },
  { value: "set_notes", label: "Set notes to", needsValue: true },
  { value: "clear_notes", label: "Clear notes", needsValue: false },
  { value: "set_amount", label: "Set amount to", needsValue: true, hint: "e.g. 25.000" },
  { value: "set_transaction_date", label: "Set transaction date to", needsValue: true, hint: "YYYY-MM-DD" },
  { value: "link_to_bill", label: "Link to bill / subscription", needsValue: true, datalist: "bills" },
  { value: "update_piggy", label: "Update piggy bank", needsValue: true, datalist: "piggy_banks" },
  { value: "convert_withdrawal", label: "Convert to expense (withdrawal)", needsValue: true, datalist: "accounts", hint: "Destination expense account name" },
  { value: "convert_deposit", label: "Convert to income (deposit)", needsValue: true, datalist: "accounts", hint: "Source revenue account name" },
  { value: "convert_transfer", label: "Convert to transfer", needsValue: true, datalist: "accounts", hint: "Opposing asset account name" },
  { value: "switch_accounts", label: "Swap source and destination accounts", needsValue: false },
  { value: "delete_transaction", label: "Delete transaction", needsValue: false },
];

export const TRIGGER_ALIAS_LABELS: Record<string, string> = {
  amount_is: "Amount is exactly",
  amount: "Amount is exactly",
  amount_min: "Amount is more than",
  amount_max: "Amount is less than",
  foreign_amount: "Foreign amount is exactly",
  from_account_is: "Source account is",
  from_account_contains: "Source account contains",
  from_account_starts: "Source account starts with",
  from_account_ends: "Source account ends with",
  to_account_is: "Destination account is",
  to_account_contains: "Destination account contains",
  to_account_starts: "Destination account starts with",
  to_account_ends: "Destination account ends with",
  subscription_is: "Bill / subscription is",
  has_any_subscription: "Has any bill / subscription",
  has_no_subscription: "Has no bill / subscription",
  notes_are: "Notes are exactly",
  notes_contain: "Notes contain",
  has_any_notes: "Has any notes",
  has_notes: "Has any notes",
  date_is: "Transaction date is on",
  date: "Transaction date is on",
  type: "Transaction type is",
};

export function getTriggerLabel(type: string): string {
  return (
    TRIGGER_OPTIONS.find((o) => o.value === type)?.label ??
    TRIGGER_ALIAS_LABELS[type] ??
    type.replaceAll("_", " ")
  );
}

export function getActionLabel(type: string): string {
  return ACTION_OPTIONS.find((o) => o.value === type)?.label ?? type.replaceAll("_", " ");
}

export type RuleValueKind =
  | "none"
  | "transaction_type"
  | "currency"
  | "category"
  | "budget"
  | "bill"
  | "piggy_bank"
  | "account"
  | "tag"
  | "amount"
  | "date"
  | "text";

export function getTriggerValueKind(type: string): RuleValueKind {
  const meta = TRIGGER_OPTIONS.find((o) => o.value === type);
  if (meta && !meta.needsValue) return "none";
  if (type === "transaction_type" || type === "type") return "transaction_type";
  if (type === "currency_is" || type === "foreign_currency_is") return "currency";
  if (type === "category_is") return "category";
  if (type === "budget_is") return "budget";
  if (type === "bill_is" || type === "subscription_is") return "bill";
  if (type === "tag_is" || type === "tag_is_not" || type === "tag") return "tag";
  if (
    type === "source_account_is" ||
    type === "from_account_is" ||
    type === "destination_account_is" ||
    type === "to_account_is" ||
    type === "account_is"
  ) {
    return "account";
  }
  if (
    type === "amount_exactly" ||
    type === "amount_is" ||
    type === "amount" ||
    type === "amount_more" ||
    type === "amount_min" ||
    type === "amount_less" ||
    type === "amount_max" ||
    type === "foreign_amount_is" ||
    type === "foreign_amount" ||
    type === "foreign_amount_more" ||
    type === "foreign_amount_less"
  ) {
    return "amount";
  }
  if (
    type === "date_on" ||
    type === "date_is" ||
    type === "date" ||
    type === "date_before" ||
    type === "date_after"
  ) {
    return "date";
  }
  return "text";
}

export function getActionValueKind(type: string): RuleValueKind {
  const meta = ACTION_OPTIONS.find((o) => o.value === type);
  if (meta && !meta.needsValue) return "none";
  if (type === "set_category") return "category";
  if (type === "set_budget") return "budget";
  if (type === "link_to_bill") return "bill";
  if (type === "update_piggy") return "piggy_bank";
  if (type === "add_tag" || type === "remove_tag") return "tag";
  if (
    type === "set_source_account" ||
    type === "set_destination_account" ||
    type === "convert_withdrawal" ||
    type === "convert_deposit" ||
    type === "convert_transfer"
  ) {
    return "account";
  }
  if (type === "set_amount") return "amount";
  if (type === "set_transaction_date") return "date";
  return "text";
}

export function validateRuleDateRange(start: string, end: string): string | null {
  if (!start || !end) return "Select both start and end dates.";
  if (start > end) return "Start date must be on or before end date.";
  return null;
}

export interface RuleTriggerInput {
  type: string;
  value: string;
  prohibited: boolean;
  active: boolean;
  stop_processing: boolean;
}

export interface RuleActionInput {
  type: string;
  value: string;
  active: boolean;
  stop_processing: boolean;
}

export interface RuleFormInput {
  title: string;
  description: string;
  ruleGroupId: string;
  newGroupTitle?: string;
  trigger: RuleMoment;
  strict: boolean;
  stopProcessing: boolean;
  active: boolean;
  triggers: RuleTriggerInput[];
  actions: RuleActionInput[];
}

const VALID_TX_TYPES = new Set(["withdrawal", "deposit", "transfer"]);

export function validateRuleForm(input: RuleFormInput): string | null {
  if (!input.title.trim()) {
    return "Enter a rule title.";
  }
  if (!input.ruleGroupId.trim() && !input.newGroupTitle?.trim()) {
    return "Select or create a rule group.";
  }
  if (!input.triggers.length) {
    return "Add at least one trigger condition.";
  }
  if (!input.triggers.some((t) => t.active)) {
    return "At least one trigger condition must be active.";
  }
  for (let i = 0; i < input.triggers.length; i++) {
    const t = input.triggers[i]!;
    const meta = TRIGGER_OPTIONS.find((o) => o.value === t.type);
    const needsValue = meta ? meta.needsValue : true;
    if (needsValue && !t.value.trim()) {
      return `Enter a value for trigger #${i + 1} (${getTriggerLabel(t.type)}).`;
    }
    if ((t.type === "transaction_type" || t.type === "type") && !VALID_TX_TYPES.has(t.value.trim().toLowerCase())) {
      return `Trigger #${i + 1} transaction type must be withdrawal, deposit, or transfer.`;
    }
  }
  if (!input.actions.length) {
    return "Add at least one rule action.";
  }
  if (!input.actions.some((a) => a.active)) {
    return "At least one rule action must be active.";
  }
  for (let i = 0; i < input.actions.length; i++) {
    const a = input.actions[i]!;
    const meta = ACTION_OPTIONS.find((o) => o.value === a.type);
    const needsValue = meta ? meta.needsValue : true;
    if (needsValue && !a.value.trim()) {
      return `Enter a value for action #${i + 1} (${getActionLabel(a.type)}).`;
    }
  }
  return null;
}

export function buildRulePayloadFromForm(input: RuleFormInput): RulePayload {
  const desc = input.description.trim();
  return {
    title: input.title.trim(),
    ...(desc ? { description: desc } : {}),
    rule_group_id: input.ruleGroupId.trim(),
    trigger: input.trigger,
    strict: input.strict,
    stop_processing: input.stopProcessing,
    active: input.active,
    triggers: input.triggers.map((t) => {
      const meta = TRIGGER_OPTIONS.find((o) => o.value === t.type);
      const needsValue = meta ? meta.needsValue : true;
      const val = !needsValue
        ? "true"
        : t.type === "transaction_type" || t.type === "type"
          ? t.value.trim().toLowerCase()
          : t.type === "currency_is" || t.type === "foreign_currency_is"
            ? t.value.trim().toUpperCase()
            : t.value.trim();
      return {
        type: t.type,
        value: val,
        prohibited: t.prohibited,
        active: t.active,
        stop_processing: t.stop_processing,
      };
    }),
    actions: input.actions.map((a) => {
      const meta = ACTION_OPTIONS.find((o) => o.value === a.type);
      const needsValue = meta ? meta.needsValue : true;
      return {
        type: a.type,
        value: needsValue ? a.value.trim() : null,
        active: a.active,
        stop_processing: a.stop_processing,
      };
    }),
  };
}

/** Toggles a rule's active flag without wiping its description or per-item trigger/action flags. */
export function buildRuleUpdateForToggle(rule: Resource<Rule>): RulePayload {
  const a = rule.attributes;
  const desc = a.description?.trim();
  return {
    title: a.title,
    ...(desc ? { description: desc } : {}),
    rule_group_id: String(a.rule_group_id),
    trigger: a.trigger,
    strict: a.strict,
    stop_processing: a.stop_processing,
    active: !a.active,
    triggers: a.triggers.map((t) => ({
      type: t.type,
      value: t.value,
      prohibited: Boolean(t.prohibited),
      active: t.active ?? true,
      stop_processing: t.stop_processing ?? false,
    })),
    actions: a.actions.map((act) => ({
      type: act.type,
      value: act.value,
      active: act.active ?? true,
      stop_processing: act.stop_processing ?? false,
    })),
  };
}
