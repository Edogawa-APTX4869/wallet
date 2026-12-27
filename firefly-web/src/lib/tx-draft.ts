import type { ExtraSplitDraft } from "@/lib/split-builder";

export type NewTxDraftType = "withdrawal" | "deposit" | "transfer";

export interface NewTransactionDraft {
  type: NewTxDraftType;
  expr: string;
  selectedAssetId: string | null;
  destId: string | null;
  liabilityId: string | null;
  counterparty: string;
  foreignCode: string;
  foreignToAmount?: string;
  rateOverride?: string | null;
  rateMode: "save" | "once";
  description: string;
  date: string;
  time: string;
  category: string;
  budgetId: string;
  budgetManuallySet: boolean;
  tags: string;
  billId: string | null;
  billName: string | null;
  notes: string;
  extraSplits: ExtraSplitDraft[];
  detailsOpen: boolean;
  updatedAt: number;
}

const DRAFT_STORAGE_KEY = "wallet_new_tx_drafts_v1";
export const NEW_TX_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

const EXPLICIT_PREFILL_PARAMS = [
  "amount",
  "description",
  "counterparty",
  "category",
  "notes",
  "billId",
  "bill_id",
  "liabilityId",
  "template",
  "sharedText",
  "sharedImage",
] as const;

function hasLocalStorage(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
  } catch {
    return false;
  }
}

function readStore(): Partial<Record<NewTxDraftType, NewTransactionDraft>> {
  if (!hasLocalStorage()) return {};
  try {
    const raw = window.localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeStore(store: Partial<Record<NewTxDraftType, NewTransactionDraft>>): void {
  if (!hasLocalStorage()) return;
  try {
    if (Object.keys(store).length === 0) {
      window.localStorage.removeItem(DRAFT_STORAGE_KEY);
    } else {
      window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(store));
    }
  } catch {
    /* ignore storage quota or privacy-mode errors */
  }
}

/**
 * Returns true if the draft contains any user-entered content worth persisting or restoring.
 */
export function hasMeaningfulDraft(draft: Partial<NewTransactionDraft> | null | undefined): boolean {
  if (!draft) return false;
  return Boolean(
    draft.expr?.trim() ||
      draft.description?.trim() ||
      draft.counterparty?.trim() ||
      draft.category?.trim() ||
      draft.tags?.trim() ||
      draft.notes?.trim() ||
      draft.foreignCode?.trim() ||
      draft.foreignToAmount?.trim() ||
      draft.liabilityId ||
      draft.billId ||
      (Array.isArray(draft.extraSplits) && draft.extraSplits.length > 0),
  );
}

/**
 * Returns true when URL search params carry an explicit prefill (duplicate, bill pay,
 * template, share target, etc.) that should take priority over an older saved draft.
 * Contextual params like `type` or `sourceId` alone do NOT block draft restoration.
 */
export function hasExplicitPrefillSearchParams(params: Pick<URLSearchParams, "get">): boolean {
  return EXPLICIT_PREFILL_PARAMS.some((k) => Boolean(params.get(k)?.trim()));
}

/**
 * Loads an unexpired draft for the requested transaction type, pruning expired entries automatically.
 */
export function loadNewTxDraft(type: NewTxDraftType, nowMs: number = Date.now()): NewTransactionDraft | null {
  const store = readStore();
  let mutated = false;
  for (const key of ["withdrawal", "deposit", "transfer"] as const) {
    const entry = store[key];
    if (!entry) continue;
    if (
      typeof entry.updatedAt !== "number" ||
      nowMs - entry.updatedAt > NEW_TX_DRAFT_TTL_MS ||
      !hasMeaningfulDraft(entry)
    ) {
      delete store[key];
      mutated = true;
    }
  }
  if (mutated) writeStore(store);

  const match = store[type];
  return match ? { ...match } : null;
}

/**
 * Persists a draft for `draft.type`. Clears the slot instead if the draft is empty.
 */
export function saveNewTxDraft(draft: NewTransactionDraft): void {
  const store = readStore();
  if (!hasMeaningfulDraft(draft)) {
    if (store[draft.type]) {
      delete store[draft.type];
      writeStore(store);
    }
    return;
  }
  store[draft.type] = {
    ...draft,
    updatedAt: draft.updatedAt || Date.now(),
  };
  writeStore(store);
}

export function clearNewTxDraft(type: NewTxDraftType): void {
  const store = readStore();
  if (store[type]) {
    delete store[type];
    writeStore(store);
  }
}

export function clearAllNewTxDrafts(): void {
  writeStore({});
}
