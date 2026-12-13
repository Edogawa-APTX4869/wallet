import type { NewSplit, Resource, TransactionGroup } from "@/lib/firefly/types";

/** Patch applied to every split of a group during bulk edits. */
export interface BulkPatch {
  category_name?: string;
  budget_id?: string;
  addTag?: string;
  /** Reassign the merchant (withdrawals) / payer (deposits); transfers are left untouched. */
  payee_name?: string;
}

/** Builds the per-split PUT payload for a bulk edit (keeps journal ids so Firefly updates in place). */
export function buildBulkSplitPatch(group: Resource<TransactionGroup>, patch: BulkPatch): Partial<NewSplit>[] {
  return group.attributes.transactions.map((s) => {
    const out: Partial<NewSplit> = { transaction_journal_id: s.transaction_journal_id };
    if (patch.category_name !== undefined) out.category_name = patch.category_name;
    if (patch.budget_id !== undefined) out.budget_id = patch.budget_id;
    if (patch.payee_name) {
      if (s.type === "withdrawal") out.destination_name = patch.payee_name;
      else if (s.type === "deposit") out.source_name = patch.payee_name;
    }
    if (patch.addTag) {
      const tags = new Set([...(s.tags ?? []), patch.addTag]);
      out.tags = [...tags];
    }
    return out;
  });
}

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const CSV_HEADERS = [
  "date",
  "type",
  "description",
  "amount",
  "currency",
  "foreign_amount",
  "foreign_currency",
  "source",
  "destination",
  "category",
  "budget",
  "tags",
  "notes",
];

/** One CSV row per split. */
export function buildTransactionsCsv(groups: Resource<TransactionGroup>[]): string {
  const lines = [CSV_HEADERS.join(",")];
  for (const g of groups) {
    for (const s of g.attributes.transactions) {
      lines.push(
        [
          (s.date || "").slice(0, 10),
          s.type,
          s.description,
          s.amount,
          s.currency_code,
          s.foreign_amount ?? "",
          s.foreign_currency_code ?? "",
          s.source_name,
          s.destination_name,
          s.category_name ?? "",
          s.budget_name ?? "",
          (s.tags ?? []).join(";"),
          s.notes ?? "",
        ]
          .map(csvCell)
          .join(","),
      );
    }
  }
  return lines.join("\n");
}

export function downloadTextFile(name: string, content: string, mime = "text/csv;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Saved filter views (stored locally). */
export interface SavedView<F> {
  name: string;
  filters: F;
}

const VIEWS_KEY = "wallet_saved_tx_views";

export function loadSavedViews<F>(): SavedView<F>[] {
  try {
    const raw = localStorage.getItem(VIEWS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveSavedViews<F>(views: SavedView<F>[]) {
  try {
    localStorage.setItem(VIEWS_KEY, JSON.stringify(views));
  } catch {
    // ignore
  }
}

export function upsertView<F>(views: SavedView<F>[], view: SavedView<F>): SavedView<F>[] {
  const rest = views.filter((v) => v.name !== view.name);
  return [...rest, view];
}
