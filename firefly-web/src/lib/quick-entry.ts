import type { Resource, TransactionGroup } from "@/lib/firefly/types";

export interface RecentPayeeChip {
  /** Normalized label shown on the chip (destination for withdrawals, source for deposits, "Src → Dest" for transfers). */
  label: string;
  /** Description to pre-fill. */
  description: string;
  /** Most recent amount (positive numeric string). */
  amount: string;
  /** Optional category name to pre-fill. */
  categoryName: string | null;
  /** Optional budget ID to pre-fill (withdrawals only). */
  budgetId: string | null;
  /** Asset/source account ID used most recently for this payee or transfer. */
  accountId: string | null;
  /** Optional destination account ID (for transfer chips). */
  destinationAccountId?: string | null;
  /** How many times this payee or transfer pair appeared in the recent history window. */
  count: number;
}

/**
 * Extracts the top frequent recent payees/merchants or transfer pairs from recent transaction groups
 * so `/new` can offer 1-tap quick-fill chips.
 */
export function extractRecentPayeeChips(
  groups: Resource<TransactionGroup>[] | undefined,
  type: "withdrawal" | "deposit" | "transfer",
  limit = 5,
): RecentPayeeChip[] {
  if (!groups?.length || limit <= 0) return [];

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

      if (type === "transfer") {
        const srcName = (split.source_name || "").trim();
        const destName = (split.destination_name || "").trim();
        if (!srcName && !split.source_id) continue;
        if (!destName && !split.destination_id) continue;
        const label = `${srcName || "Source"} → ${destName || "Destination"}`;
        const key = `${(split.source_id || srcName).toLowerCase()}->${(split.destination_id || destName).toLowerCase()}`;
        const amountNum = Math.abs(Number(split.amount || 0));
        const cleanAmount = Number.isFinite(amountNum) && amountNum > 0 ? String(amountNum) : "";
        const dateStr = split.date || "";

        const existing = buckets.get(key);
        if (!existing) {
          buckets.set(key, {
            latestDate: dateStr,
            chip: {
              label,
              description: (split.description || "Transfer").trim(),
              amount: cleanAmount,
              categoryName: null,
              budgetId: null,
              accountId: split.source_id || null,
              destinationAccountId: split.destination_id || null,
              count: 1,
            },
          });
        } else {
          existing.chip.count += 1;
          if (dateStr > existing.latestDate) {
            existing.latestDate = dateStr;
            existing.chip.description = (split.description || "Transfer").trim();
            if (cleanAmount) existing.chip.amount = cleanAmount;
            if (split.source_id) existing.chip.accountId = split.source_id;
            if (split.destination_id) existing.chip.destinationAccountId = split.destination_id;
          }
        }
        continue;
      }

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

export interface DuplicateCheckInput {
  type: "withdrawal" | "deposit" | "transfer";
  amount: string;
  accountId?: string | null;
  destAccountId?: string | null;
  counterparty?: string;
  description?: string;
  date: string;
}

export interface DuplicateTransactionMatch {
  groupId: string;
  description: string;
  amount: string;
  currencyCode: string;
  date: string;
  counterparty: string;
}

/**
 * Checks whether the current draft matches a recently logged transaction (same type,
 * amount, account(s), and payee/description within `windowDays`).
 */
export function findPotentialDuplicateTransaction(
  groups: Resource<TransactionGroup>[] | undefined,
  input: DuplicateCheckInput,
  windowDays = 2,
): DuplicateTransactionMatch | null {
  const amt = Number(input.amount);
  if (!groups?.length || !Number.isFinite(amt) || amt <= 0 || !input.accountId) return null;

  const inDate = (input.date || "").slice(0, 10);
  const inMs = Date.parse(`${inDate}T00:00:00Z`);
  if (!Number.isFinite(inMs)) return null;

  const inCp = (input.counterparty || "").trim().toLowerCase();
  const inDesc = (input.description || "").trim().toLowerCase();
  if (input.type !== "transfer" && inCp.length < 2 && inDesc.length < 2) {
    return null;
  }

  const maxDiffMs = Math.max(0, windowDays) * 86_400_000;

  for (const group of groups) {
    for (const split of group.attributes.transactions) {
      if (split.type !== input.type) continue;

      const spAmt = Math.abs(Number(split.amount || 0));
      if (!Number.isFinite(spAmt) || Math.abs(spAmt - amt) >= 0.0001) continue;

      const spDate = (split.date || "").slice(0, 10);
      const spMs = Date.parse(`${spDate}T00:00:00Z`);
      if (!Number.isFinite(spMs) || Math.abs(inMs - spMs) > maxDiffMs) continue;

      if (input.type === "withdrawal") {
        if (split.source_id !== input.accountId) continue;
      } else if (input.type === "deposit") {
        if (split.destination_id !== input.accountId) continue;
      } else {
        if (
          split.source_id !== input.accountId ||
          !input.destAccountId ||
          split.destination_id !== input.destAccountId
        ) {
          continue;
        }
      }

      const rawCounterparty =
        input.type === "withdrawal" ? split.destination_name : split.source_name;
      const spCp = (rawCounterparty || "").trim().toLowerCase();
      const spDesc = (split.description || "").trim().toLowerCase();

      if (input.type !== "transfer") {
        const cpMatches = inCp.length >= 2 && (spCp === inCp || spDesc === inCp);
        const descMatches = inDesc.length >= 2 && (spDesc === inDesc || spCp === inDesc);
        if (!cpMatches && !descMatches) continue;
      } else if (inDesc.length >= 2 && spDesc && spDesc !== inDesc) {
        // For transfers, if user specified a distinct custom description, require it to match
        continue;
      }

      return {
        groupId: group.id,
        description: (split.description || rawCounterparty || "Transaction").trim(),
        amount: String(spAmt),
        currencyCode: split.currency_code || "",
        date: spDate,
        counterparty: (rawCounterparty || "").trim(),
      };
    }
  }

  return null;
}
