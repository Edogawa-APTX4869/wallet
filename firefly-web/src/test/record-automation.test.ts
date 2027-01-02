import { describe, expect, it, vi } from "vitest";
import {
  buildRecurrencePayload,
  formatNdomMoment,
  formatRecurrenceEndCondition,
  formatRepetitionSummary,
  getUpcomingRecurrenceDates,
  parseNdomMoment,
  resolveDefaultTriggerDate,
  resolveOrCreateAccountByName,
  resolveOrCreateCategoryId,
  validateRecurrenceForm,
  type RecurrenceFormInput,
} from "@/lib/recurrence-automation";
import {
  buildRulePayloadFromForm,
  buildRuleUpdateForToggle,
  getActionValueKind,
  getTriggerLabel,
  getTriggerValueKind,
  validateRuleDateRange,
  validateRuleForm,
} from "@/lib/rule-automation";
import {
  buildBillPayload,
  buildBillRulePayload,
  formatBillCadence,
  resolvePreferredBillRuleGroupId,
  validateBillForm,
  type BillFormInput,
} from "@/lib/bill-automation";
import { api } from "@/lib/firefly/api";
import type { Account, Category, Resource, Rule, RuleGroup } from "@/lib/firefly/types";

function makeRecInput(overrides: Partial<RecurrenceFormInput> = {}): RecurrenceFormInput {
  return {
    title: "Fixed Deposit 3M Profit",
    description: "",
    type: "deposit",
    firstDate: "2027-02-01",
    endMode: "forever",
    repeatUntil: "",
    nrOfRepetitions: "12",
    applyRules: true,
    active: true,
    notes: "",
    repetitions: [{ type: "monthly", moment: "1", skip: 2, weekend: 3 }],
    txDescription: "",
    amount: "17.500",
    currencyCode: "BHD",
    foreignCurrencyCode: "",
    foreignAmount: "",
    sourceId: "20",
    destinationId: "1",
    categoryId: "5",
    budgetId: "",
    piggyBankId: "",
    billId: "",
    tags: [],
    ...overrides,
  };
}

describe("Recurrence Automation Helpers", () => {
  it("extracts, deduplicates, and sorts upcoming occurrence dates and picks default >= today", () => {
    const rec = {
      repetitions: [
        {
          type: "monthly" as const,
          moment: "1",
          occurrences: ["2027-03-01T00:00:00+03:00", "2027-01-02", "2026-12-25"],
        },
        {
          type: "monthly" as const,
          moment: "15",
          occurrences: ["2027-01-02T00:00:00+00:00", "2027-02-15"],
        },
      ],
    };
    expect(getUpcomingRecurrenceDates(rec)).toEqual([
      "2026-12-25",
      "2027-01-02",
      "2027-02-15",
      "2027-03-01",
    ]);
    expect(resolveDefaultTriggerDate(rec, "2027-01-01")).toBe("2027-01-02");
    expect(resolveDefaultTriggerDate(rec, "2027-04-01")).toBe("2026-12-25");
    expect(resolveDefaultTriggerDate({ repetitions: [] }, "2027-01-01")).toBeNull();
  });

  it("formats all 5 repetition frequencies, skip counts, and weekend modes", () => {
    expect(formatRepetitionSummary({ type: "daily", moment: "", skip: 0, weekend: 1 })).toBe("Every day");
    expect(formatRepetitionSummary({ type: "daily", moment: "", skip: 2, weekend: 2 })).toBe(
      "Every 3 days · Skip if on weekend",
    );
    expect(formatRepetitionSummary({ type: "weekly", moment: "5", skip: 1, weekend: 3 })).toBe(
      "Every 2 weeks on Friday · Move to previous Friday",
    );
    expect(formatRepetitionSummary({ type: "monthly", moment: "15", skip: 2, weekend: 4 })).toBe(
      "Every 3 months on day 15 · Move to next Monday",
    );
    expect(formatRepetitionSummary({ type: "ndom", moment: "2,3", skip: 0, weekend: 1 })).toBe(
      "Every 2nd Wednesday",
    );
    expect(formatRepetitionSummary({ type: "yearly", moment: "2027-01-02", skip: 0, weekend: 1 })).toContain(
      "Every year on Jan 2",
    );
  });

  it("parses and formats ndom moments safely", () => {
    expect(parseNdomMoment("3,5")).toEqual({ week: "3", day: "5" });
    expect(parseNdomMoment("invalid")).toEqual({ week: "1", day: "1" });
    expect(formatNdomMoment("4", "2")).toBe("4,2");
    expect(formatNdomMoment("9", "9")).toBe("1,1");
  });

  it("formats end conditions clearly", () => {
    expect(formatRecurrenceEndCondition({ repeat_until: null, nr_of_repetitions: null })).toBe("Repeats forever");
    expect(formatRecurrenceEndCondition({ repeat_until: null, nr_of_repetitions: 1 })).toBe("Stops after 1 run");
    expect(formatRecurrenceEndCondition({ repeat_until: null, nr_of_repetitions: 6 })).toBe("Stops after 6 runs");
    expect(formatRecurrenceEndCondition({ repeat_until: "2027-12-31", nr_of_repetitions: null })).toContain("Until");
  });

  it("validates recurrence create vs edit rules accurately", () => {
    const today = "2027-01-01";
    expect(validateRecurrenceForm(makeRecInput({ firstDate: "2027-01-01" }), "create", today)).toMatch(
      /future/i,
    );
    expect(validateRecurrenceForm(makeRecInput({ firstDate: "2026-01-01" }), "edit", today)).toBeNull();
    expect(
      validateRecurrenceForm(
        makeRecInput({ endMode: "until_date", repeatUntil: "2027-01-10" }),
        "create",
        today,
      ),
    ).toMatch(/End date/i);
    expect(
      validateRecurrenceForm(
        makeRecInput({ endMode: "repetitions", nrOfRepetitions: "0" }),
        "create",
        today,
      ),
    ).toMatch(/1 and 255/i);
    expect(
      validateRecurrenceForm(
        makeRecInput({ type: "transfer", sourceId: "1", destinationId: "1" }),
        "create",
        today,
      ),
    ).toMatch(/different/i);
    expect(
      validateRecurrenceForm(
        makeRecInput({ repetitions: [{ type: "ndom", moment: "6,1", skip: 0, weekend: 1 }] }),
        "create",
        today,
      ),
    ).toMatch(/week/i);
    expect(
      validateRecurrenceForm(
        makeRecInput({ foreignCurrencyCode: "USD", foreignAmount: "" }),
        "create",
        today,
      ),
    ).toMatch(/foreign amount/i);
    expect(
      validateRecurrenceForm(
        makeRecInput({ foreignCurrencyCode: "BHD", foreignAmount: "10" }),
        "create",
        today,
      ),
    ).toMatch(/different/i);
  });

  it("builds Firefly III compliant create & update payloads", () => {
    const createdForever = buildRecurrencePayload(makeRecInput(), "create");
    expect(createdForever.type).toBe("deposit");
    expect("repeat_until" in createdForever).toBe(true);
    expect(createdForever.repeat_until).toBeNull();
    expect("nr_of_repetitions" in createdForever).toBe(false);
    expect("description" in createdForever).toBe(false);
    expect("notes" in createdForever).toBe(false);
    expect("tags" in createdForever.transactions[0]!).toBe(false);
    expect(createdForever.transactions[0]).toMatchObject({
      description: "Fixed Deposit 3M Profit",
      amount: "17.5",
      currency_code: "BHD",
      source_id: "20",
      destination_id: "1",
      category_id: "5",
    });
    expect("source_name" in createdForever.transactions[0]!).toBe(false);
    expect("destination_name" in createdForever.transactions[0]!).toBe(false);
    expect("category_name" in createdForever.transactions[0]!).toBe(false);

    const createdLimited = buildRecurrencePayload(
      makeRecInput({ endMode: "repetitions", nrOfRepetitions: "4", tags: ["fd", "profit"] }),
      "create",
    );
    expect(createdLimited.nr_of_repetitions).toBe(4);
    expect("repeat_until" in createdLimited).toBe(false);
    expect(createdLimited.transactions[0]?.tags).toEqual(["fd", "profit"]);

    const updated = buildRecurrencePayload(
      makeRecInput({
        txId: "99",
        hadForeignCurrency: true,
        foreignCurrencyCode: "",
        foreignAmount: "",
        categoryId: "",
        budgetId: "",
        billId: "",
        type: "withdrawal",
        tags: [],
        notes: "",
      }),
      "edit",
    );
    expect("type" in updated).toBe(false);
    expect(updated.notes).toBe("");
    expect(updated.repeat_until).toBeNull();
    expect(updated.transactions?.[0]).toMatchObject({
      id: "99",
      foreign_amount: null,
      category_id: null,
      budget_id: null,
      bill_id: null,
      tags: [],
    });
    expect("foreign_currency_code" in (updated.transactions?.[0] ?? {})).toBe(false);
  });

  it("resolves existing or creates new counterparty accounts and categories", async () => {
    const accounts: Resource<Account>[] = [
      {
        id: "10",
        type: "accounts",
        attributes: { name: "Netflix", type: "expense", current_balance: "0", active: true },
      },
    ];
    const createAccount = vi.fn().mockResolvedValue({
      data: { id: "44", type: "accounts", attributes: { name: "Batelco", type: "expense" } },
    });

    const hit = await resolveOrCreateAccountByName({
      accounts,
      accountType: "expense",
      selectedId: "",
      customName: "netflix",
      createAccount,
    });
    expect(hit).toEqual({ id: "10", created: false });
    expect(createAccount).not.toHaveBeenCalled();

    const created = await resolveOrCreateAccountByName({
      accounts,
      accountType: "expense",
      selectedId: "",
      customName: "Batelco",
      createAccount,
    });
    expect(created).toEqual({ id: "44", created: true });
    expect(createAccount).toHaveBeenCalledWith({ name: "Batelco", type: "expense" });

    const categories: Resource<Category>[] = [
      { id: "7", type: "categories", attributes: { name: "Utilities" } },
    ];
    const createCategory = vi.fn().mockResolvedValue({
      data: { id: "8", type: "categories", attributes: { name: "Investments" } },
    });
    expect(
      await resolveOrCreateCategoryId({
        categories,
        categoryName: "utilities",
        createCategory,
      }),
    ).toEqual({ id: "7", created: false });
    expect(
      await resolveOrCreateCategoryId({
        categories,
        categoryName: "Investments",
        createCategory,
      }),
    ).toEqual({ id: "8", created: true });
  });

  it("guards api.triggerRecurrence against empty date", async () => {
    await expect(api.triggerRecurrence("1", "")).rejects.toThrow(/upcoming occurrence date/i);
    await expect(api.triggerRecurrence("1", "   ")).rejects.toThrow(/upcoming occurrence date/i);
  });
});

describe("Rule Automation Helpers", () => {
  const sampleRule: Resource<Rule> = {
    id: "5",
    type: "rules",
    attributes: {
      title: "Tag Coffee",
      description: "Adds dining category & coffee tag",
      rule_group_id: "2",
      trigger: "store-journal",
      strict: true,
      stop_processing: true,
      active: true,
      triggers: [
        { type: "description_contains", value: "Starbucks", prohibited: false, active: true, stop_processing: true },
        { type: "amount_is", value: "2.500", prohibited: true, active: false, stop_processing: false },
      ],
      actions: [
        { type: "set_category", value: "Dining", active: true, stop_processing: true },
        { type: "add_tag", value: "coffee", active: false, stop_processing: false },
      ],
    },
  };

  it("preserves description and per-item flags on toggleRule", () => {
    const toggled = buildRuleUpdateForToggle(sampleRule);
    expect(toggled.active).toBe(false);
    expect(toggled.description).toBe("Adds dining category & coffee tag");
    expect(toggled.stop_processing).toBe(true);
    expect(toggled.triggers[0]).toMatchObject({ active: true, stop_processing: true, prohibited: false });
    expect(toggled.triggers[1]).toMatchObject({ active: false, stop_processing: false, prohibited: true });
    expect(toggled.actions[0]).toMatchObject({ active: true, stop_processing: true });
    expect(toggled.actions[1]).toMatchObject({ active: false, stop_processing: false });
  });

  it("validates date ranges and rule form constraints", () => {
    expect(validateRuleDateRange("2027-01-10", "2027-01-05")).toMatch(/before/i);
    expect(validateRuleDateRange("2027-01-01", "2027-01-31")).toBeNull();

    expect(
      validateRuleForm({
        title: "Test",
        description: "",
        ruleGroupId: "1",
        trigger: "store-journal",
        strict: true,
        stopProcessing: false,
        active: true,
        triggers: [{ type: "description_contains", value: "x", prohibited: false, active: false, stop_processing: false }],
        actions: [{ type: "set_category", value: "Food", active: true, stop_processing: false }],
      }),
    ).toMatch(/trigger condition must be active/i);

    expect(
      validateRuleForm({
        title: "Test",
        description: "",
        ruleGroupId: "1",
        trigger: "store-journal",
        strict: true,
        stopProcessing: false,
        active: true,
        triggers: [{ type: "transaction_type", value: "invalid", prohibited: false, active: true, stop_processing: false }],
        actions: [{ type: "clear_category", value: "", active: true, stop_processing: false }],
      }),
    ).toMatch(/withdrawal, deposit, or transfer/i);
  });

  it("normalizes payload values and maps value kinds & alias labels", () => {
    const payload = buildRulePayloadFromForm({
      title: "  USD Withdrawals ",
      description: "",
      ruleGroupId: "3",
      trigger: "manual-activation",
      strict: false,
      stopProcessing: false,
      active: true,
      triggers: [
        { type: "currency_is", value: "usd", prohibited: false, active: true, stop_processing: true },
        { type: "has_no_category", value: "", prohibited: false, active: true, stop_processing: false },
      ],
      actions: [
        { type: "clear_budget", value: "ignored", active: true, stop_processing: true },
      ],
    });
    expect(payload.title).toBe("USD Withdrawals");
    expect("description" in payload).toBe(false);
    expect(payload.triggers[0]).toEqual({
      type: "currency_is",
      value: "USD",
      prohibited: false,
      active: true,
      stop_processing: true,
    });
    expect(payload.triggers[1]?.value).toBe("true");
    expect(payload.actions[0]?.value).toBeNull();
    expect(payload.actions[0]?.stop_processing).toBe(true);

    expect(getTriggerLabel("amount_is")).toBe("Amount is exactly");
    expect(getTriggerValueKind("amount_is")).toBe("amount");
    expect(getTriggerValueKind("bill_is")).toBe("bill");
    expect(getActionValueKind("update_piggy")).toBe("piggy_bank");
    expect(getActionValueKind("set_source_to_cash")).toBe("none");
  });
});

describe("Bill Automation Extensions", () => {
  const baseBill: BillFormInput = {
    name: "Netflix",
    amountMin: "5.500",
    amountMax: "6.500",
    currencyCode: "BHD",
    date: "2027-01-15",
    endDate: "",
    extensionDate: "",
    repeatFreq: "monthly",
    skip: "0",
    active: true,
    notes: "",
  };

  it("validates amount ordering and end/extension dates", () => {
    expect(validateBillForm(baseBill)).toBeNull();
    expect(validateBillForm({ ...baseBill, amountMax: "4.000" })).toMatch(/greater than or equal/i);
    expect(validateBillForm({ ...baseBill, endDate: "2027-01-15" })).toMatch(/after the bill date/i);
    expect(validateBillForm({ ...baseBill, extensionDate: "2027-01-10" })).toMatch(/after the bill date/i);
    expect(validateBillForm({ ...baseBill, skip: "40" })).toMatch(/0 and 31/i);
  });

  it("omits empty end_date/extension_date and clears notes safely on edit", () => {
    const createPayload = buildBillPayload(baseBill, "create");
    expect("end_date" in createPayload).toBe(false);
    expect("extension_date" in createPayload).toBe(false);
    expect("notes" in createPayload).toBe(false);

    const editPayload = buildBillPayload(baseBill, "edit");
    expect("end_date" in editPayload).toBe(false);
    expect("extension_date" in editPayload).toBe(false);
    expect(editPayload.notes).toBeNull();

    const withDates = buildBillPayload(
      { ...baseBill, endDate: "2027-12-31", extensionDate: "2027-11-30", notes: "Family plan" },
      "edit",
    );
    expect(withDates.end_date).toBe("2027-12-31");
    expect(withDates.extension_date).toBe("2027-11-30");
    expect(withDates.notes).toBe("Family plan");
  });

  it("preserves extra triggers, non-managed actions, and flags when updating an existing bill rule", () => {
    const existingRule: Resource<Rule> = {
      id: "88",
      type: "rules",
      attributes: {
        title: "Old Netflix Rule",
        description: "Keep this description",
        rule_group_id: "4",
        trigger: "update-journal",
        strict: false,
        stop_processing: true,
        active: false,
        triggers: [
          { type: "description_contains", value: "Netflix", prohibited: false, active: true, stop_processing: true },
          { type: "amount_more", value: "3", prohibited: false, active: true, stop_processing: false },
        ],
        actions: [
          { type: "link_to_bill", value: "Netflix", active: true },
          { type: "set_notes", value: "Auto-linked", active: true, stop_processing: true },
        ],
      },
    };

    const updated = buildBillRulePayload({
      billName: "Netflix",
      ruleGroupId: "4",
      title: "Netflix Updated",
      keyword: "NETFLIX.COM",
      matchType: "description_starts",
      category: "Entertainment",
      existingRule,
    });

    expect(updated.description).toBe("Keep this description");
    expect(updated.trigger).toBe("update-journal");
    expect(updated.strict).toBe(false);
    expect(updated.stop_processing).toBe(true);
    expect(updated.active).toBe(false);
    expect(updated.triggers).toHaveLength(2);
    expect(updated.triggers[0]).toMatchObject({ type: "description_starts", value: "NETFLIX.COM", stop_processing: true });
    expect(updated.triggers[1]).toMatchObject({ type: "amount_more", value: "3" });
    expect(updated.actions.map((a) => a.type)).toEqual(["link_to_bill", "set_category", "set_notes"]);
    expect(updated.actions[2]).toMatchObject({ type: "set_notes", value: "Auto-linked", stop_processing: true });
  });

  it("formats bill cadence and prefers Bills & Subscriptions rule group", () => {
    expect(formatBillCadence("monthly", 0)).toBe("Monthly");
    expect(formatBillCadence("monthly", 2)).toBe("Every 3 months");
    expect(formatBillCadence("quarterly", 1)).toBe("Every 6 months");
    const groups: Resource<RuleGroup>[] = [
      { id: "1", type: "rule-groups", attributes: { title: "General", active: true } },
      { id: "9", type: "rule-groups", attributes: { title: "Bills & Subscriptions", active: true } },
    ];
    expect(resolvePreferredBillRuleGroupId(groups)).toBe("9");
    expect(resolvePreferredBillRuleGroupId(groups.slice(0, 1))).toBe("1");
    expect(resolvePreferredBillRuleGroupId([])).toBeUndefined();
  });
});
