import type { Account, Resource, TransactionGroup, TransactionSplit } from "@/lib/firefly/types";

export type PayeeKind = "expense" | "revenue";

export interface PayeeRef {
  id: string;
  name: string;
  type: string;
}

/** Firefly rejects cross-type reassignment (expense ↔ revenue) with HTTP 422. */
export function canMergePayees(source: PayeeRef, target: PayeeRef): { ok: boolean; reason?: string } {
  if (source.id === target.id) return { ok: false, reason: "Choose two different payees." };
  if (source.type !== target.type) {
    return { ok: false, reason: "Only payees of the same type can be merged (merchant→merchant, payer→payer)." };
  }
  if (source.type !== "expense" && source.type !== "revenue") {
    return { ok: false, reason: "Only merchants (expense) and payers (revenue) can be merged." };
  }
  return { ok: true };
}

/** Which split field references the payee for this transaction type. */
export function payeeSide(kind: PayeeKind): "destination" | "source" {
  return kind === "expense" ? "destination" : "source";
}

/** Splits in `groups` that reference `sourceId` as the payee. */
export function findAffectedSplits(
  groups: Array<Pick<Resource<TransactionGroup>, "id" | "attributes">>,
  sourceId: string,
  kind: PayeeKind,
): Array<{ groupId: string; journalId?: string }> {
  const side = payeeSide(kind);
  const out: Array<{ groupId: string; journalId?: string }> = [];
  for (const g of groups) {
    for (const t of g.attributes.transactions) {
      const id = side === "destination" ? t.destination_id : t.source_id;
      if (String(id ?? "") === sourceId) out.push({ groupId: g.id, journalId: t.transaction_journal_id });
    }
  }
  return out;
}

/** Group id → split patches (only the splits pointing at the source payee). */
export function buildPayeeMergePatches(
  groups: Array<Pick<Resource<TransactionGroup>, "id" | "attributes">>,
  sourceId: string,
  target: { id: string },
  kind: PayeeKind,
): Map<string, Array<Record<string, string>>> {
  const side = payeeSide(kind);
  const out = new Map<string, Array<Record<string, string>>>();
  for (const g of groups) {
    for (const t of g.attributes.transactions as TransactionSplit[]) {
      const id = side === "destination" ? t.destination_id : t.source_id;
      if (String(id ?? "") !== sourceId || !t.transaction_journal_id) continue;
      const patch: Record<string, string> = {
        transaction_journal_id: t.transaction_journal_id,
        [side === "destination" ? "destination_id" : "source_id"]: target.id,
      };
      const list = out.get(g.id) ?? [];
      list.push(patch);
      out.set(g.id, list);
    }
  }
  return out;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\b(the|store|shop|branch|co|ltd|llc|wll|est)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function bigrams(s: string) {
  const out = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const b = s.slice(i, i + 2);
    out.set(b, (out.get(b) ?? 0) + 1);
  }
  return out;
}

/** Dice coefficient over bigrams, 0..1. */
export function nameSimilarity(a: string, b: string): number {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return 0.9;
  const bx = bigrams(x);
  const by = bigrams(y);
  let inter = 0;
  for (const [k, v] of bx) inter += Math.min(v, by.get(k) ?? 0);
  const total = [...bx.values()].reduce((p, c) => p + c, 0) + [...by.values()].reduce((p, c) => p + c, 0);
  return total ? (2 * inter) / total : 0;
}

/** Clusters of same-type payees that look like duplicates ("Carrefour", "CARREFOUR HYPER", "Carrefour #12"). */
export function detectSimilarPayeeClusters(
  accounts: Array<Pick<Resource<Account>, "id" | "attributes">>,
  threshold = 0.8,
): PayeeRef[][] {
  const refs: PayeeRef[] = accounts
    .filter((a) => a.attributes.type === "expense" || a.attributes.type === "revenue")
    .map((a) => ({ id: a.id, name: a.attributes.name, type: a.attributes.type }));
  const used = new Set<string>();
  const clusters: PayeeRef[][] = [];
  for (let i = 0; i < refs.length; i++) {
    if (used.has(refs[i].id)) continue;
    const group = [refs[i]];
    for (let j = i + 1; j < refs.length; j++) {
      if (used.has(refs[j].id) || refs[j].type !== refs[i].type) continue;
      if (nameSimilarity(refs[i].name, refs[j].name) >= threshold) group.push(refs[j]);
    }
    if (group.length > 1) {
      group.forEach((g) => used.add(g.id));
      clusters.push(group);
    }
  }
  return clusters;
}

export interface MergeResult {
  moved: number;
  failed: number;
  complete: boolean;
  deletedSource: boolean;
}

/** Runs a merge. The source is deleted only if every page was read and every update succeeded. */
export async function mergePayees(
  deps: {
    allAccountTransactions: (id: string) => Promise<{ groups: Resource<TransactionGroup>[]; complete: boolean }>;
    updateTransaction: (
      id: string,
      splits: Array<Record<string, string>>,
      title: undefined,
      opts: { applyRules: boolean; fireWebhooks: boolean },
    ) => Promise<unknown>;
    deleteAccount: (id: string) => Promise<unknown>;
  },
  source: PayeeRef,
  target: PayeeRef,
  opts: { deleteSource: boolean; onProgress?: (done: number, total: number) => void },
): Promise<MergeResult> {
  const check = canMergePayees(source, target);
  if (!check.ok) throw new Error(check.reason);
  const kind = source.type as PayeeKind;
  const { groups, complete } = await deps.allAccountTransactions(source.id);
  const patches = buildPayeeMergePatches(groups, source.id, target, kind);
  let moved = 0;
  let failed = 0;
  let done = 0;
  for (const [groupId, splits] of patches) {
    try {
      await deps.updateTransaction(groupId, splits, undefined, { applyRules: false, fireWebhooks: false });
      moved += splits.length;
    } catch {
      failed += splits.length;
    }
    opts.onProgress?.(++done, patches.size);
  }
  let deletedSource = false;
  if (opts.deleteSource && complete && failed === 0) {
    await deps.deleteAccount(source.id);
    deletedSource = true;
  }
  return { moved, failed, complete, deletedSource };
}
