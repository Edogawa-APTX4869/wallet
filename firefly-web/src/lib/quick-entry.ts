import type { Resource, TransactionGroup } from "@/lib/firefly/types";

export interface RecentPayeeChip {
  /** Normalized label shown on the chip (destination for withdrawals, source for deposits, else description). */
  label: string;
  /** Description to pre-fill. */
  description: string;
  /** Most recent amount (positive numeric string). */
  amount: string;
  /** Optional category name to pre-fill. */
  categoryName: string | null;
  /** Optional budget ID to pre-fill (withdrawals only). */
  budgetId: string | null;
  /** Asset account ID used most recently for this payee. */
  accountId: string | null;
  /** How many times this payee appeared in the recent history window. */
  count: number;
}

/**
 * Extracts the top frequent recent payees/merchants from recent transaction groups
 * so `/new` can offer 1-tap quick-fill chips.
 */
export function extractRecentPayeeChips(
  groups: Resource<TransactionGroup>[] | undefined,
  type: "withdrawal" | "deposit" | "transfer",
  limit = 5,
): RecentPayeeChip[] {
  if (!groups?.length || type === "transfer" || limit <= 0) return [];

  const buckets = new Map<
    string,
    {
      chip: RecentPayeeChip;
      latestDate: string;
    }
  >();

  for (const group of groups) {
    for (const split of group.attributes.transactions) {
      if (split.type !== type) continue;
      const rawPayee =
        type === "withdrawal"
          ? split.destination_name || split.description
          : split.source_name || split.description;
      const label = (rawPayee || "").trim();
      if (!label) continue;

      const key = label.toLowerCase();
      const amountNum = Math.abs(Number(split.amount || 0));
      const cleanAmount = Number.isFinite(amountNum) && amountNum > 0 ? String(amountNum) : "";
      const accountId =
        type === "withdrawal" ? split.source_id || null : split.destination_id || null;
      const dateStr = split.date || "";

      const existing = buckets.get(key);
      if (!existing) {
        buckets.set(key, {
          latestDate: dateStr,
          chip: {
            label,
            description: (split.description || label).trim(),
            amount: cleanAmount,
            categoryName: split.category_name || null,
            budgetId: type === "withdrawal" ? split.budget_id || null : null,
            accountId,
            count: 1,
          },
        });
      } else {
        existing.chip.count += 1;
        if (dateStr > existing.latestDate) {
          existing.latestDate = dateStr;
          existing.chip.description = (split.description || label).trim();
          if (cleanAmount) existing.chip.amount = cleanAmount;
          existing.chip.categoryName = split.category_name || existing.chip.categoryName;
          if (type === "withdrawal" && split.budget_id) {
            existing.chip.budgetId = split.budget_id;
          }
          if (accountId) existing.chip.accountId = accountId;
        }
      }
    }
  }

  return Array.from(buckets.values())
    .sort((a, b) => {
      if (b.chip.count !== a.chip.count) return b.chip.count - a.chip.count;
      return b.latestDate.localeCompare(a.latestDate);
    })
    .slice(0, limit)
    .map((entry) => entry.chip);
}
