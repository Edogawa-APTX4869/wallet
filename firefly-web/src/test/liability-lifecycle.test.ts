import { describe, expect, it } from "vitest";
import type { Account, Resource } from "@/lib/firefly/types";
import {
  appendAccountNote,
  buildForgiveLoanSplit,
  buildLiabilityUpdatePayload,
  countAccountsByStatus,
  evaluateLiabilityPayoff,
  filterAccountsByStatus,
  getLiabilityRemainingAmount,
  isLiabilitySettled,
} from "@/lib/liability-actions";

function makeAccount(overrides: Partial<Account> & { id: string }): Resource<Account> {
  const { id, ...attrs } = overrides;
  return {
    id,
    type: "accounts",
    attributes: {
      name: attrs.name ?? `Account ${id}`,
      type: attrs.type ?? "loan",
      active: attrs.active ?? true,
      current_balance: attrs.current_balance ?? "0.000",
      currency_code: attrs.currency_code ?? "BHD",
      currency_decimal_places: attrs.currency_decimal_places ?? 3,
      currency_symbol: attrs.currency_symbol ?? "BHD",
      liability_type: attrs.liability_type ?? "loan",
      liability_direction: attrs.liability_direction ?? "credit",
      include_net_worth: attrs.include_net_worth ?? true,
      ...attrs,
    },
  };
}

describe("Account status filtering (Active / Inactive / All)", () => {
  const accounts = [
    makeAccount({ id: "1", name: "Alnoohy - 70", active: true }),
    makeAccount({ id: "2", name: "Dad - 23.396", active: false }),
    makeAccount({ id: "3", name: "Sayed - 30", active: true }),
  ];

  it("excludes inactive accounts when status is 'active' (default)", () => {
    const res = filterAccountsByStatus(accounts, "active");
    expect(res.map((a) => a.id)).toEqual(["1", "3"]);
  });

  it("returns only inactive accounts when status is 'inactive'", () => {
    const res = filterAccountsByStatus(accounts, "inactive");
    expect(res.map((a) => a.id)).toEqual(["2"]);
  });

  it("returns all accounts when status is 'all'", () => {
    const res = filterAccountsByStatus(accounts, "all");
    expect(res.map((a) => a.id)).toEqual(["1", "2", "3"]);
  });

  it("counts active, inactive, and all accurately", () => {
    expect(countAccountsByStatus(accounts)).toEqual({ active: 2, inactive: 1, all: 3 });
  });
});

describe("Auto-close evaluation on loan repayment (evaluateLiabilityPayoff)", () => {
  it("auto-closes an 'Owed to me' (credit) loan when paid back in full", () => {
    const loan = makeAccount({
      id: "10",
      name: "Alnoohy - 70",
      liability_direction: "credit",
      current_balance: "70.000",
      active: true,
    });

    const result = evaluateLiabilityPayoff({
      account: loan,
      txType: "deposit",
      isSource: true,
      isDestination: false,
      amount: "70.000",
    });

    expect(result.isRepayment).toBe(true);
    expect(result.remainingAfter.toNumber()).toBe(0);
    expect(result.shouldAutoClose).toBe(true);
  });

  it("auto-closes an 'Owed to me' loan when slightly overpaid due to rounding", () => {
    const loan = makeAccount({
      id: "11",
      name: "Dad - 23.396",
      liability_direction: "credit",
      current_balance: "23.396",
      active: true,
    });

    const result = evaluateLiabilityPayoff({
      account: loan,
      txType: "deposit",
      isSource: true,
      isDestination: false,
      amount: "23.400",
    });

    expect(result.isRepayment).toBe(true);
    expect(result.shouldAutoClose).toBe(true);
  });

  it("does NOT auto-close on a partial repayment", () => {
    const loan = makeAccount({
      id: "12",
      name: "Alnoohy - 100 GYM",
      liability_direction: "credit",
      current_balance: "100.000",
      active: true,
    });

    const result = evaluateLiabilityPayoff({
      account: loan,
      txType: "deposit",
      isSource: true,
      isDestination: false,
      amount: "40.000",
    });

    expect(result.isRepayment).toBe(true);
    expect(result.remainingAfter.toNumber()).toBe(60);
    expect(result.shouldAutoClose).toBe(false);
  });

  it("does NOT auto-close when lending more money (advance)", () => {
    const loan = makeAccount({
      id: "13",
      name: "Sayed - 30",
      liability_direction: "credit",
      current_balance: "30.000",
      active: true,
    });

    const result = evaluateLiabilityPayoff({
      account: loan,
      txType: "withdrawal",
      isSource: false,
      isDestination: true,
      amount: "30.000",
    });

    expect(result.isRepayment).toBe(false);
    expect(result.shouldAutoClose).toBe(false);
  });

  it("auto-closes an 'I owe' (debit) loan when paid off completely", () => {
    const debt = makeAccount({
      id: "14",
      name: "Almosawi - 100",
      liability_direction: "debit",
      current_balance: "-100.000",
      active: true,
    });

    const result = evaluateLiabilityPayoff({
      account: debt,
      txType: "withdrawal",
      isSource: false,
      isDestination: true,
      amount: "100.000",
    });

    expect(result.isRepayment).toBe(true);
    expect(result.shouldAutoClose).toBe(true);
  });

  it("does NOT trigger auto-close if the loan is already inactive", () => {
    const closedLoan = makeAccount({
      id: "15",
      name: "Dad - 23.396",
      liability_direction: "credit",
      current_balance: "10.000",
      active: false,
    });

    const result = evaluateLiabilityPayoff({
      account: closedLoan,
      txType: "deposit",
      isSource: true,
      isDestination: false,
      amount: "10.000",
    });

    expect(result.shouldAutoClose).toBe(false);
  });

  it("computes remaining amount correctly for both credit and debit liabilities", () => {
    expect(
      getLiabilityRemainingAmount(
        makeAccount({ id: "a", liability_direction: "credit", current_balance: "70.000" }),
      ).toNumber(),
    ).toBe(70);
    expect(
      getLiabilityRemainingAmount(
        makeAccount({ id: "b", liability_direction: "credit", current_balance: "-0.004" }),
      ).toNumber(),
    ).toBe(0);
    expect(
      getLiabilityRemainingAmount(
        makeAccount({ id: "c", liability_direction: "debit", current_balance: "-100.000" }),
      ).toNumber(),
    ).toBe(100);
  });
});

describe("Forgive lent loan split & liability update payload", () => {
  it("builds a Firefly III withdrawal from the liability to an expense account without touching asset accounts", () => {
    const loan = makeAccount({
      id: "42",
      name: "Alnoohy - 70",
      liability_direction: "credit",
      current_balance: "70.000",
      currency_code: "BHD",
      currency_decimal_places: 3,
    });

    const split = buildForgiveLoanSplit({
      account: loan,
      amount: "70",
      date: "2026-12-02",
      expenseAccountName: "Loan Forgiveness",
      categoryName: "Loan (Owed to me)",
      notes: "Waived as a gift",
    });

    expect(split.type).toBe("withdrawal");
    expect(split.source_id).toBe("42");
    expect(split.destination_id).toBeUndefined();
    expect(split.destination_name).toBe("Loan Forgiveness");
    expect(split.amount).toBe("70.000");
    expect(split.currency_code).toBe("BHD");
    expect(split.description).toBe("Loan Forgiven - Alnoohy - 70");
    expect(split.category_name).toBe("Loan (Owed to me)");
    expect(split.tags).toEqual(["loan-forgiven"]);
    expect(split.notes).toBe("Waived as a gift");
  });

  it("preserves liability metadata when closing or reopening via buildLiabilityUpdatePayload", () => {
    const loan = makeAccount({
      id: "42",
      name: "Alnoohy - 70",
      liability_type: "loan",
      liability_direction: "credit",
      include_net_worth: true,
      notes: "Lent in Nov",
    });

    const payload = buildLiabilityUpdatePayload(loan, {
      active: false,
      notes: appendAccountNote(loan.attributes.notes, "[2026-12-02] Forgave 70.000 BHD"),
    });

    expect(payload).toEqual({
      name: "Alnoohy - 70",
      liability_type: "loan",
      liability_direction: "credit",
      active: false,
      include_net_worth: true,
      notes: "Lent in Nov\n[2026-12-02] Forgave 70.000 BHD",
    });
  });

  it("detects settled liabilities (0 or overpaid within epsilon) for 1-tap Close loan", () => {
    expect(isLiabilitySettled(makeAccount({ id: "s1", liability_direction: "credit", current_balance: "0.000" }))).toBe(true);
    expect(isLiabilitySettled(makeAccount({ id: "s2", liability_direction: "credit", current_balance: "-0.004" }))).toBe(true);
    expect(isLiabilitySettled(makeAccount({ id: "s3", liability_direction: "credit", current_balance: "15.000" }))).toBe(false);
    expect(isLiabilitySettled(makeAccount({ id: "s4", liability_direction: "debit", current_balance: "0.000" }))).toBe(true);
    expect(isLiabilitySettled(makeAccount({ id: "s5", liability_direction: "debit", current_balance: "-100.000" }))).toBe(false);
  });
});

import { buildLiabilityActionHref, resolveLiabilityActionKind, resolveLiabilityCategory } from "@/lib/liability-actions";

describe("4-way liability category mapping (give, take, pay, collect)", () => {
  const prefs = {
    giveCategory: "Loans: Give Loan",
    takeCategory: "Loans: Take Loan",
    payCategory: "Loans: Repay Loan",
    collectCategory: "Loans: Collect Loan",
    owedToMeCategory: "Loans: Legacy Owed",
    iOweCategory: "Loans: Legacy Owe",
  };

  it("maps direction + action/txType to give, take, pay, collect", () => {
    expect(resolveLiabilityActionKind({ direction: "credit", action: "advance" })).toBe("give");
    expect(resolveLiabilityActionKind({ direction: "credit", txType: "withdrawal" })).toBe("give");
    expect(resolveLiabilityActionKind({ direction: "debit", action: "advance" })).toBe("take");
    expect(resolveLiabilityActionKind({ direction: "debit", txType: "deposit" })).toBe("take");
    expect(resolveLiabilityActionKind({ direction: "debit", action: "repay" })).toBe("pay");
    expect(resolveLiabilityActionKind({ direction: "debit", txType: "withdrawal" })).toBe("pay");
    expect(resolveLiabilityActionKind({ direction: "credit", action: "repay" })).toBe("collect");
    expect(resolveLiabilityActionKind({ direction: "credit", txType: "deposit" })).toBe("collect");
  });

  it("resolves distinct categories for give, take, pay, and collect", () => {
    expect(resolveLiabilityCategory({ action: "give", prefs })).toBe("Loans: Give Loan");
    expect(resolveLiabilityCategory({ action: "take", prefs })).toBe("Loans: Take Loan");
    expect(resolveLiabilityCategory({ action: "pay", prefs })).toBe("Loans: Repay Loan");
    expect(resolveLiabilityCategory({ action: "collect", prefs })).toBe("Loans: Collect Loan");
  });

  it("falls back to legacy owedToMeCategory / iOweCategory when 4-way keys are unset", () => {
    const legacy = { owedToMeCategory: "Legacy Owed", iOweCategory: "Legacy Owe" };
    expect(resolveLiabilityCategory({ action: "give", prefs: legacy })).toBe("Legacy Owed");
    expect(resolveLiabilityCategory({ action: "collect", prefs: legacy })).toBe("Legacy Owed");
    expect(resolveLiabilityCategory({ action: "take", prefs: legacy })).toBe("Legacy Owe");
    expect(resolveLiabilityCategory({ action: "pay", prefs: legacy })).toBe("Legacy Owe");
  });

  it("prefills the exact category on buildLiabilityActionHref for all 4 actions", () => {
    const creditAcc = makeAccount({ id: "c1", name: "Ali", liability_direction: "credit", current_balance: "50" });
    const debitAcc = makeAccount({ id: "d1", name: "Bank", liability_direction: "debit", current_balance: "-100" });

    expect(new URLSearchParams(buildLiabilityActionHref({ account: creditAcc, action: "advance", prefs }).split("?")[1]).get("category")).toBe("Loans: Give Loan");
    expect(new URLSearchParams(buildLiabilityActionHref({ account: creditAcc, action: "repay", prefs }).split("?")[1]).get("category")).toBe("Loans: Collect Loan");
    expect(new URLSearchParams(buildLiabilityActionHref({ account: debitAcc, action: "advance", prefs }).split("?")[1]).get("category")).toBe("Loans: Take Loan");
    expect(new URLSearchParams(buildLiabilityActionHref({ account: debitAcc, action: "repay", prefs }).split("?")[1]).get("category")).toBe("Loans: Repay Loan");
  });
});
