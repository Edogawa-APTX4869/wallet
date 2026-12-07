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

export interface SavedSplitPreset {
  id: string;
  name: string;
  type: "withdrawal" | "deposit";
  primaryDescription: string;
  primaryAmount: string;
  primaryCategory: string;
  primaryBudgetId: string;
  extraSplits: Array<Omit<ExtraSplitDraft, "id">>;
}

const SPLIT_PRESETS_KEY = "wallet_saved_split_presets";

export function loadSavedSplitPresets(): SavedSplitPreset[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(SPLIT_PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveSavedSplitPresets(presets: SavedSplitPreset[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SPLIT_PRESETS_KEY, JSON.stringify(presets));
  } catch {
    // ignore storage quota errors
  }
}

export function upsertSplitPreset(
  presets: SavedSplitPreset[],
  input: Omit<SavedSplitPreset, "id"> & { id?: string },
): SavedSplitPreset[] {
  const cleanName = input.name.trim();
  if (!cleanName) return presets;
  const id = input.id || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const nextItem: SavedSplitPreset = {
    ...input,
    id,
    name: cleanName,
  };
  const rest = presets.filter(
    (p) => p.id !== id && !(p.type === nextItem.type && p.name.toLowerCase() === cleanName.toLowerCase()),
  );
  return [nextItem, ...rest];
}

export function removeSplitPreset(presets: SavedSplitPreset[], id: string): SavedSplitPreset[] {
  return presets.filter((p) => p.id !== id);
}
