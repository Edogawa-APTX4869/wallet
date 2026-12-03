import Decimal from "decimal.js";
import type { NewSplit } from "@/lib/firefly/types";
import { parseAmount } from "@/lib/utils";

export interface ExtraSplitDraft {
  id: string;
  description: string;
  amount: string;
  category: string;
  budgetId: string;
}

export interface SharedAttachment {
  name: string;
  type: string;
  dataUrl: string;
}

export const SHARED_IMAGE_EVENT = "wallet:shared-image";

declare global {
  interface Window {
    __walletPendingSharedImage?: SharedAttachment | null;
  }
}

/** Reads and clears any pending receipt image shared via Android ACTION_SEND. */
export function consumePendingSharedImage(): SharedAttachment | null {
  if (typeof window === "undefined") return null;
  const img = window.__walletPendingSharedImage;
  if (!img || !img.dataUrl) return null;
  window.__walletPendingSharedImage = null;
  return img;
}

/**
 * Combines the primary split with any extra split lines into a Firefly III multi-split
 * payload, computing the combined total and group title.
 */
export function buildTransactionSplitsPayload(
  primarySplit: NewSplit,
  extraSplits: ExtraSplitDraft[],
  customGroupTitle?: string,
): { splits: NewSplit[]; groupTitle?: string; totalAmount: Decimal } {
  const activeExtras = extraSplits.filter(
    (s) => s.amount.trim() !== "" || s.description.trim() !== "" || s.category.trim() !== "",
  );
  if (activeExtras.length === 0) {
    return {
      splits: [primarySplit],
      groupTitle: undefined,
      totalAmount: new Decimal(primarySplit.amount || 0),
    };
  }

  const splits: NewSplit[] = [primarySplit];
  let total = new Decimal(primarySplit.amount || 0);

  for (let i = 0; i < activeExtras.length; i++) {
    const row = activeExtras[i];
    const parsed = parseAmount(row.amount);
    if (!parsed || new Decimal(parsed).lte(0)) {
      throw new Error(`Split #${i + 2}: enter an amount greater than zero.`);
    }
    total = total.plus(parsed);
    const nextSplit: NewSplit = {
      ...primarySplit,
      amount: parsed,
      description: row.description.trim() || `${primarySplit.description} (part ${i + 2})`,
      category_name: row.category.trim() || primarySplit.category_name,
      foreign_amount: undefined,
      foreign_currency_code: undefined,
    };
    if (primarySplit.type === "withdrawal") {
      nextSplit.budget_id = row.budgetId || primarySplit.budget_id;
    }
    splits.push(nextSplit);
  }

  const groupTitle = (customGroupTitle || primarySplit.description || "Split transaction").trim();
  return { splits, groupTitle, totalAmount: total };
}
