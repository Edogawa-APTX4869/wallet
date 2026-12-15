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

import Decimal from "decimal.js";
import { computeLiabilityProgress, getAccountDetailLabels } from "@/lib/liability-actions";

describe("Account-perspective detail labels & liability progress", () => {
  it("returns loan-aware labels for 'Owed to me' (credit) liabilities", () => {
    const creditLoan = makeAccount({
      id: "lc1",
      name: "Ali Abdulwahed - 200",
      type: "liabilities",
      liability_type: "loan",
      liability_direction: "credit",
      current_balance: "150.000",
    });

    const labels = getAccountDetailLabels(creditLoan);
    expect(labels.mode).toBe("liability-credit");
    expect(labels.isLiability).toBe(true);
    expect(labels.negativeDeltaIsFavorable).toBe(true);
    expect(labels.kpiInflowTitle).toBe("30D Lent");
    expect(labels.kpiOutflowTitle).toBe("30D Collected");
    expect(labels.kpiOutflowTone).toBe("success");
    expect(labels.sumInTitle).toBe("Total Lent");
    expect(labels.sumOutTitle).toBe("Total Collected");
    expect(labels.progressTitle).toBe("Collection Progress");
    expect(labels.sumNetTitle).toBe("Remaining Owed");
    expect(labels.flowOptions.map((o) => o.value)).toEqual(["", "in", "out"]);
  });

  it("returns debt-aware labels for 'I owe' (debit) liabilities", () => {
    const debitLoan = makeAccount({
      id: "ld1",
      name: "Car Loan",
      type: "liabilities",
      liability_type: "loan",
      liability_direction: "debit",
      current_balance: "-150.000",
    });

    const labels = getAccountDetailLabels(debitLoan);
    expect(labels.mode).toBe("liability-debit");
    expect(labels.isLiability).toBe(true);
    expect(labels.negativeDeltaIsFavorable).toBe(false);
    expect(labels.kpiInflowTitle).toBe("30D Paid Back");
    expect(labels.kpiInflowTone).toBe("success");
    expect(labels.kpiOutflowTitle).toBe("30D Borrowed");
    expect(labels.sumInTitle).toBe("Total Paid Back");
    expect(labels.sumOutTitle).toBe("Total Borrowed");
    expect(labels.progressTitle).toBe("Payoff Progress");
    expect(labels.sumNetTitle).toBe("Remaining Debt");
  });

  it("returns merchant/payer labels for expense and revenue accounts", () => {
    const merchant = makeAccount({ id: "e1", type: "expense", liability_type: undefined, liability_direction: undefined });
    const payer = makeAccount({ id: "r1", type: "revenue", liability_type: undefined, liability_direction: undefined });

    const expLabels = getAccountDetailLabels(merchant);
    expect(expLabels.mode).toBe("expense");
    expect(expLabels.kpiInflowTitle).toBe("30D Spent");
    expect(expLabels.kpiOutflowTitle).toBe("30D Refunds");
    expect(expLabels.progressTitle).toBeNull();

    const revLabels = getAccountDetailLabels(payer);
    expect(revLabels.mode).toBe("revenue");
    expect(revLabels.kpiOutflowTitle).toBe("30D Received");
    expect(revLabels.kpiInflowTitle).toBe("30D Returned");
    expect(revLabels.progressTitle).toBeNull();
  });

  it("preserves exact standard asset labels for asset accounts", () => {
    const asset = makeAccount({ id: "a1", type: "asset", liability_type: undefined, liability_direction: undefined });
    const labels = getAccountDetailLabels(asset);
    expect(labels.mode).toBe("asset");
    expect(labels.isLiability).toBe(false);
    expect(labels.negativeDeltaIsFavorable).toBe(false);
    expect(labels.kpiInflowTitle).toBe("30D Inflow");
    expect(labels.kpiOutflowTitle).toBe("30D Outflow");
    expect(labels.sumInTitle).toBe("Sum Inflow");
    expect(labels.sumOutTitle).toBe("Sum Outflow");
    expect(labels.progressTitle).toBeNull();
    expect(labels.sumNetTitle).toBe("Net Sum (Σ)");
  });

  it("computes collection & payoff progress accurately", () => {
    const creditLoan = makeAccount({
      id: "p1",
      liability_direction: "credit",
      current_balance: "150.000",
    });
    const creditProg = computeLiabilityProgress({
      account: creditLoan,
      inflowSum: new Decimal("200"),
      outflowSum: new Decimal("50"),
    });
    expect(creditProg.pct).toBe(25);
    expect(creditProg.remainingAmount.toNumber()).toBe(150);

    const debitLoan = makeAccount({
      id: "p2",
      liability_direction: "debit",
      current_balance: "-100.000",
    });
    const debitProg = computeLiabilityProgress({
      account: debitLoan,
      inflowSum: new Decimal("100"),
      outflowSum: new Decimal("200"),
    });
    expect(debitProg.pct).toBe(50);
    expect(debitProg.remainingAmount.toNumber()).toBe(100);
  });
});

