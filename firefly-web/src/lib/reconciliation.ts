import Decimal from "decimal.js";
import type { NewSplit } from "@/lib/firefly/types";

export interface ReconciliationDeltaResult {
  current: Decimal;
  target: Decimal;
  delta: Decimal;
  absDelta: Decimal;
  direction: "surplus" | "shortfall" | "exact";
}

/**
 * Computes the adjustment required to align an account's Firefly III balance with an actual bank balance.
 * - `surplus`: target > current (inflow needed into account)
 * - `shortfall`: target < current (outflow needed from account)
 * - `exact`: delta is zero
 */
export function computeReconciliationDelta(
  currentBalance: Decimal.Value | null | undefined,
  targetBalance: Decimal.Value | null | undefined,
  decimals = 2,
): ReconciliationDeltaResult {
  let current = new Decimal(0);
  let target = new Decimal(0);
  try {
    current = new Decimal(currentBalance || 0);
  } catch {
    current = new Decimal(0);
  }
  try {
    target = new Decimal(targetBalance || 0);
  } catch {
    target = new Decimal(0);
  }

  const delta = target.minus(current).toDecimalPlaces(decimals);
  const absDelta = delta.abs();
  const direction: ReconciliationDeltaResult["direction"] = delta.gt(0)
    ? "surplus"
    : delta.lt(0)
      ? "shortfall"
      : "exact";

  return { current, target, delta, absDelta, direction };
}

/**
 * Builds a Firefly III v1 native `reconciliation` split payload so the account balance matches
 * `targetBalance` without distorting operating income/expense analytics.
 * Returns `null` when the account is already balanced (`delta === 0`).
 */
export function buildReconciliationSplit(params: {
  accountId: string;
  accountName: string;
  currencyCode: string;
  decimals?: number;
  currentBalance: Decimal.Value;
  targetBalance: Decimal.Value;
  dateIso: string;
  notes?: string | null;
}): NewSplit | null {
  const decimals = typeof params.decimals === "number" ? params.decimals : 2;
  const { delta, absDelta, direction } = computeReconciliationDelta(
    params.currentBalance,
    params.targetBalance,
    decimals,
  );
  if (direction === "exact" || absDelta.lte(0)) return null;

  const amountStr = absDelta.toFixed(decimals);
  const cleanDate = params.dateIso.slice(0, 10);
  const signLabel = delta.gt(0) ? "+" : "-";
  const defaultNotes = `Balance reconciliation (${signLabel}${amountStr} ${params.currencyCode} to reach ${new Decimal(params.targetBalance).toFixed(decimals)})`;

  if (direction === "surplus") {
    return {
      type: "reconciliation",
      date: cleanDate,
      amount: amountStr,
      description: `Reconciliation (${params.accountName})`,
      currency_code: params.currencyCode,
      destination_id: String(params.accountId),
      notes: params.notes?.trim() || defaultNotes,
    };
  }

  return {
    type: "reconciliation",
    date: cleanDate,
    amount: amountStr,
    description: `Reconciliation (${params.accountName})`,
    currency_code: params.currencyCode,
    source_id: String(params.accountId),
    notes: params.notes?.trim() || defaultNotes,
  };
}
