"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  List,
  CalendarDays,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  Tags as TagsIcon,
  Trash2,
  TrendingUp,
  X,
} from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Resource, Tag, TransactionGroup, TransactionSplit } from "@/lib/firefly/types";
import {
  formatDirectPeriodLabel,
  getPresetDateRange,
  resolvePresetForDateRange,
  stepPeriod,
  type PeriodPreset,
} from "@/lib/filter-presets";
import { useAccounts, usePrimaryCurrency, useRatesToPrimary } from "@/lib/hooks";
import { mergePendingTransactionsIntoGroups } from "@/lib/offline-store";
import { useOfflineSync } from "@/lib/offline-sync";
import { useUndoableDeleteTransaction } from "@/lib/use-undoable-delete";
import { DirectPeriodControl } from "@/components/direct-period-picker";
import { EditTransactionModal } from "@/components/edit-transaction-modal";
import { ResourceIconBadge, useResourceMeta, useUpdateResourceMeta } from "@/components/resource-icon";
import { TransactionRow } from "@/components/transaction-row";
import { ConfirmSheet } from "@/components/action-sheets";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBox,
  Field,
  Input,
  Money,
  PageHeader,
  Select,
  Skeleton,
} from "@/components/ui";
import { useToast } from "@/components/providers";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";
import { cn, formatDate, isoDate, monthRange } from "@/lib/utils";

export type TagPeriodSelection = "all" | PeriodPreset;
export type TagSortOption = "spent_desc" | "recent_desc" | "count_desc" | "name_asc";

export interface TagTreeGroup {
  parent: string;
  parentResource: Resource<Tag> | null;
  subtags: Array<{ sub: string; full: string; resource: Resource<Tag> }>;
}

const SEPARATORS = /\s*(?::|\/|>|›)\s*/;

export function parseTagName(raw: string): { parent: string; sub: string } {
  const trimmed = raw.trim();
  const parts = trimmed.split(SEPARATORS).map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 1) return { parent: trimmed, sub: "" };
  const [parent, ...rest] = parts;
  return { parent, sub: rest.join(": ") };
}

export function formatTagName(parent: string, sub?: string): string {
  const p = parent.trim();
  const s = (sub ?? "").trim();
  if (!p) return s;
  if (!s) return p;
  return `${p}: ${s}`;
}

export function buildTagTree(tags: Array<Resource<Tag>> = []): TagTreeGroup[] {
  const map = new Map<string, TagTreeGroup>();
  for (const r of tags) {
    const { parent, sub } = parseTagName(r.attributes.tag);
    if (!parent) continue;
    let group = map.get(parent);
    if (!group) {
      group = { parent, parentResource: null, subtags: [] };
      map.set(parent, group);
    }
    if (!sub) group.parentResource = r;
    else group.subtags.push({ sub, full: r.attributes.tag, resource: r });
  }
  for (const g of map.values()) {
    g.subtags.sort((a, b) => a.sub.localeCompare(b.sub));
  }
  return [...map.values()].sort((a, b) => a.parent.localeCompare(b.parent));
}

export function shiftTagSearchDate(iso: string, deltaDays: number): string {
  const m = iso.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${d}`;
}

export function buildTaggedTransactionsQuery(startDate?: string, endDate?: string): string {
  const parts = ["has_any_tag:true"];
  if (startDate?.trim()) {
    parts.push(`date_after:${shiftTagSearchDate(startDate.trim(), -1)}`);
  }
  if (endDate?.trim()) {
    parts.push(`date_before:${shiftTagSearchDate(endDate.trim(), 1)}`);
  }
  return parts.join(" ");
}

function convertSplitAmountToPrimary(
  split: TransactionSplit,
  primaryCode: string,
  ratesToPrimary?: Record<string, { rate: Decimal } | null>,
): Decimal {
  let raw = new Decimal(0);
  try {
    raw = new Decimal(split.amount || 0).abs();
  } catch {
    raw = new Decimal(0);
  }
  const code = (split.currency_code || "").trim().toUpperCase();
  const target = (primaryCode || "").trim().toUpperCase();
  if (!code || !target || code === target) return raw;

  if (
    split.foreign_currency_code &&
    split.foreign_currency_code.trim().toUpperCase() === target &&
    split.foreign_amount
  ) {
    try {
      return new Decimal(split.foreign_amount).abs();
    } catch {
      // fall through
    }
  }

  const rateObj =
    ratesToPrimary?.[split.currency_code || ""] ??
    ratesToPrimary?.[code] ??
    Object.entries(ratesToPrimary ?? {}).find(([k]) => k.trim().toUpperCase() === code)?.[1];
  if (rateObj?.rate && rateObj.rate.gt(0)) {
    return raw.mul(rateObj.rate);
  }
  return new Decimal(0);
}

export interface TagBreakdownItem {
  name: string;
  amount: Decimal;
  count: number;
}

export interface TagStatsSummary {
  /** Sum including transfers (withdrawals negative, deposits positive, transfers neutral across net worth) */
  sumAll: Decimal;
  /** Firefly III "Sum (excluding transfers)" = deposits - withdrawals */
  sumExcludingTransfers: Decimal;
  /** Sum of withdrawals (positive magnitude; render negated with signed Money) */
  withdrawalSum: Decimal;
  /** Sum of deposits (positive magnitude) */
  depositSum: Decimal;
  /** Volume of tagged transfers */
  transferSum: Decimal;
  withdrawalCount: number;
  depositCount: number;
  transferCount: number;
  totalCount: number;
  latestDate: string;
  groups: Array<Resource<TransactionGroup>>;
  byCategory: TagBreakdownItem[];
  byAccount: TagBreakdownItem[];
  byBudget: TagBreakdownItem[];
  byPayee: TagBreakdownItem[];
}

export interface TagInnerFilters {
  text: string;
  type: "" | "withdrawal" | "deposit" | "transfer";
  category: string;
  account: string;
  budget: string;
}

export const EMPTY_TAG_INNER_FILTERS: TagInnerFilters = {
  text: "",
  type: "",
  category: "",
  account: "",
  budget: "",
};

/**
 * Checks whether a split's tags match `targetTag`.
 * When `includeSubtags` is true (e.g. parent tag `#Trip`), matches `#Trip` as well as `#Trip: Flights`.
 */
export function splitMatchesTag(
  splitTags: string[] | null | undefined,
  targetTag: string,
  includeSubtags = false,
): boolean {
  if (!splitTags || splitTags.length === 0) return false;
  const targetTrimmed = targetTag.trim().toLowerCase();
  if (!targetTrimmed) return false;
  const targetParsed = parseTagName(targetTag);
  const targetParentLower = targetParsed.parent.toLowerCase();

  for (const raw of splitTags) {
    const clean = (raw || "").trim();
    if (!clean) continue;
    if (clean.toLowerCase() === targetTrimmed) return true;
    if (includeSubtags && !targetParsed.sub) {
      const parsed = parseTagName(clean);
      if (parsed.parent.toLowerCase() === targetParentLower) return true;
    }
  }
  return false;
}

/**
 * Summarizes all transactions matching `targetTag` (with optional inner filters for drill-down exploration).
 * Matches Firefly III's `tags/show` metrics (`Sum`, `Sum (excluding transfers)`, `Sum of withdrawals`, `Sum of deposits`).
 */
export function summarizeTagTransactions(params: {
  groups: Array<Resource<TransactionGroup>>;
  targetTag: string;
  includeSubtags?: boolean;
  primaryCode: string;
  ratesToPrimary?: Record<string, { rate: Decimal } | null>;
  startDate?: string;
  endDate?: string;
  innerFilters?: TagInnerFilters;
}): TagStatsSummary {
  const {
    groups,
    targetTag,
    includeSubtags = false,
    primaryCode,
    ratesToPrimary,
    startDate,
    endDate,
    innerFilters,
  } = params;

  let withdrawalSum = new Decimal(0);
  let depositSum = new Decimal(0);
  let transferSum = new Decimal(0);
  let withdrawalCount = 0;
  let depositCount = 0;
  let transferCount = 0;
  let latestDate = "";

  const matchedGroups: Array<Resource<TransactionGroup>> = [];
  const catMap = new Map<string, { amount: Decimal; count: number }>();
  const accMap = new Map<string, { amount: Decimal; count: number }>();
  const budMap = new Map<string, { amount: Decimal; count: number }>();
  const payeeMap = new Map<string, { amount: Decimal; count: number }>();

  const qLower = innerFilters?.text.trim().toLowerCase() ?? "";
  const typeFilter = innerFilters?.type ?? "";
  const catFilter = innerFilters?.category.trim().toLowerCase() ?? "";
  const accFilter = innerFilters?.account.trim().toLowerCase() ?? "";
  const budFilter = innerFilters?.budget.trim().toLowerCase() ?? "";

  for (const g of groups) {
    const splits = g.attributes.transactions || [];
    const matchingSplits = splits.filter((s) => {
      if (!splitMatchesTag(s.tags, targetTag, includeSubtags)) return false;
      const ymd = (s.date || "").slice(0, 10);
      if (startDate && ymd && ymd < startDate) return false;
      if (endDate && ymd && ymd > endDate) return false;
      if (typeFilter && s.type !== typeFilter) return false;
      if (catFilter && (s.category_name || "").trim().toLowerCase() !== catFilter) return false;
      if (accFilter) {
        const src = (s.source_name || "").trim().toLowerCase();
        const dst = (s.destination_name || "").trim().toLowerCase();
        if (src !== accFilter && dst !== accFilter) return false;
      }
      if (budFilter && (s.budget_name || "").trim().toLowerCase() !== budFilter) return false;
      if (qLower) {
        const hay = [
          g.attributes.group_title ?? "",
          s.description ?? "",
          s.source_name ?? "",
          s.destination_name ?? "",
          s.category_name ?? "",
          s.budget_name ?? "",
          s.notes ?? "",
          s.amount ?? "",
          ...(s.tags ?? []),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });

    if (matchingSplits.length === 0) continue;
    matchedGroups.push(g);

    for (const s of matchingSplits) {
      const ymd = (s.date || "").slice(0, 10);
      if (ymd && ymd > latestDate) latestDate = ymd;

      const amt = convertSplitAmountToPrimary(s, primaryCode, ratesToPrimary);
      if (s.type === "withdrawal") {
        withdrawalSum = withdrawalSum.plus(amt);
        withdrawalCount++;

        const cat = (s.category_name || "").trim() || "Uncategorized";
        const prevCat = catMap.get(cat) ?? { amount: new Decimal(0), count: 0 };
        catMap.set(cat, { amount: prevCat.amount.plus(amt), count: prevCat.count + 1 });

        const srcAcc = (s.source_name || "").trim();
        if (srcAcc) {
          const prevAcc = accMap.get(srcAcc) ?? { amount: new Decimal(0), count: 0 };
          accMap.set(srcAcc, { amount: prevAcc.amount.plus(amt), count: prevAcc.count + 1 });
        }

        const bud = (s.budget_name || "").trim();
        if (bud) {
          const prevBud = budMap.get(bud) ?? { amount: new Decimal(0), count: 0 };
          budMap.set(bud, { amount: prevBud.amount.plus(amt), count: prevBud.count + 1 });
        }

        const payee = (s.destination_name || "").trim();
        if (payee) {
          const prevPayee = payeeMap.get(payee) ?? { amount: new Decimal(0), count: 0 };
          payeeMap.set(payee, { amount: prevPayee.amount.plus(amt), count: prevPayee.count + 1 });
        }
      } else if (s.type === "deposit") {
        depositSum = depositSum.plus(amt);
        depositCount++;

        const dstAcc = (s.destination_name || "").trim();
        if (dstAcc) {
          const prevAcc = accMap.get(dstAcc) ?? { amount: new Decimal(0), count: 0 };
          accMap.set(dstAcc, { amount: prevAcc.amount.plus(amt), count: prevAcc.count + 1 });
        }
      } else if (s.type === "transfer") {
        transferSum = transferSum.plus(amt);
        transferCount++;
      }
    }
  }

  const toSortedBreakdown = (m: Map<string, { amount: Decimal; count: number }>): TagBreakdownItem[] =>
    [...m.entries()]
      .map(([name, v]) => ({ name, amount: v.amount, count: v.count }))
      .sort((a, b) => b.amount.comparedTo(a.amount));

  const sumExcludingTransfers = depositSum.minus(withdrawalSum);
  const sumAll = sumExcludingTransfers;

  return {
    sumAll,
    sumExcludingTransfers,
    withdrawalSum,
    depositSum,
    transferSum,
    withdrawalCount,
    depositCount,
    transferCount,
    totalCount: matchedGroups.length,
    latestDate,
    groups: matchedGroups,
    byCategory: toSortedBreakdown(catMap),
    byAccount: toSortedBreakdown(accMap),
    byBudget: toSortedBreakdown(budMap),
    byPayee: toSortedBreakdown(payeeMap),
  };
}

function formatDaySectionHeader(ymd: string, todayIso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return "Recent";
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  const formatted = dt.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  if (ymd === todayIso) return `Today · ${formatted}`;
  if (ymd === shiftTagSearchDate(todayIso, -1)) return `Yesterday · ${formatted}`;
  return formatted;
}

export function TagsClient() {
  const qc = useQueryClient();
  const toast = useToast();
  const meta = useResourceMeta();
  const updateMeta = useUpdateResourceMeta();
  const offlineSync = useOfflineSync();

  const todayIso = useMemo(() => isoDate(), []);
  const currentMonth = useMemo(() => monthRange(0), []);

  // Period controls (default "all" so trip/project tags across months show full totals immediately)
  const [period, setPeriod] = useState<TagPeriodSelection>("all");
  const [dateAfter, setDateAfter] = useState("");
  const [dateBefore, setDateBefore] = useState("");

  // Tag list search, filter & sort
  const [tagSearch, setTagSearch] = useState("");
  const [tagMode, setTagMode] = useState<"all" | "active" | "todo">("all");
  const [sortBy, setSortBy] = useState<TagSortOption>("spent_desc");

  // Create / quick-add / rename state
  const [showAddForm, setShowAddForm] = useState(false);
  const [newParent, setNewParent] = useState("");
  const [newSub, setNewSub] = useState("");
  const [newIsTodo, setNewIsTodo] = useState(false);
  const [quickAddUnderParent, setQuickAddUnderParent] = useState<string | null>(null);
  const [quickSubName, setQuickSubName] = useState("");
  const [editId, setEditId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");

  // Expanded tag panels & per-tag inner transaction filters
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [innerFiltersByKey, setInnerFiltersByKey] = useState<Record<string, TagInnerFilters>>({});
  const [groupByDate, setGroupByDate] = useState(true);
  const [editingTx, setEditingTx] = useState<Resource<TransactionGroup> | null>(null);

  useEscapeDismiss(editId !== null, () => setEditId(null), "tags-edit");
  useEscapeDismiss(quickAddUnderParent !== null, () => setQuickAddUnderParent(null), "tags-quick-sub");

  const applyPeriod = (next: TagPeriodSelection) => {
    if (next === "all") {
      setPeriod("all");
      setDateAfter("");
      setDateBefore("");
      return;
    }
    if (next === "custom") {
      setPeriod("custom");
      setDateAfter((prev) => prev || currentMonth.start);
      setDateBefore((prev) => prev || currentMonth.end);
      return;
    }
    const r = getPresetDateRange(next);
    setPeriod(next);
    setDateAfter(r.startDate);
    setDateBefore(r.endDate);
  };

  const applyRangeDirectly = (start: string, end: string) => {
    setPeriod(resolvePresetForDateRange(start, end));
    setDateAfter(start);
    setDateBefore(end);
  };

  const handleStepPeriod = (dir: -1 | 1) => {
    if (period === "all") return;
    const next = stepPeriod(
      period,
      dateAfter || currentMonth.start,
      dateBefore || currentMonth.end,
      dir,
    );
    setPeriod(resolvePresetForDateRange(next.startDate, next.endDate));
    setDateAfter(next.startDate);
    setDateBefore(next.endDate);
  };

  const tagsQ = useQuery({
    queryKey: ["tags-list"],
    queryFn: api.tags,
  });

  const searchQueryStr = useMemo(
    () => buildTaggedTransactionsQuery(dateAfter || undefined, dateBefore || undefined),
    [dateAfter, dateBefore],
  );

  const taggedTxQ = useQuery({
    queryKey: ["transactions", "tagged-all", searchQueryStr],
    queryFn: async () => {
      try {
        return await api.taggedTransactionsSearch(searchQueryStr);
      } catch {
        // Fallback: fetch per-tag transactions if search endpoint is unavailable
        const tagResources = tagsQ.data ?? [];
        const byId = new Map<string, Resource<TransactionGroup>>();
        await Promise.all(
          tagResources.slice(0, 20).map(async (t) => {
            try {
              const list = await api.tagTransactions(t.id || t.attributes.tag, {
                ...(dateAfter ? { start: dateAfter } : {}),
                ...(dateBefore ? { end: dateBefore } : {}),
              });
              for (const g of list) byId.set(g.id, g);
            } catch {
              /* ignore individual tag error */
            }
          }),
        );
        return [...byId.values()];
      }
    },
    staleTime: 30_000,
  });

  const { pendingDeleteIds, scheduleDelete } = useUndoableDeleteTransaction({
    extraQueryKeys: [["tag-transactions"]],
  });

  const allTaggedGroups = useMemo(() => {
    const merged = mergePendingTransactionsIntoGroups(taggedTxQ.data ?? [], offlineSync.queue);
    return merged.filter(
      (g) =>
        !pendingDeleteIds.has(g.id) &&
        g.attributes.transactions.some((s) => {
          if (!s.tags || s.tags.length === 0) return false;
          const ymd = (s.date || "").slice(0, 10);
          if (dateAfter && ymd && ymd < dateAfter) return false;
          if (dateBefore && ymd && ymd > dateBefore) return false;
          return true;
        }),
    );
  }, [taggedTxQ.data, offlineSync.queue, pendingDeleteIds, dateAfter, dateBefore]);

  const txCurrencyCodes = useMemo(() => {
    const set = new Set<string>();
    for (const g of allTaggedGroups) {
      for (const s of g.attributes.transactions) {
        if (s.currency_code) set.add(s.currency_code);
      }
    }
    return [...set];
  }, [allTaggedGroups]);

  const primaryQ = usePrimaryCurrency();
  const primaryCode = primaryQ.data?.code ?? "BHD";
  const primaryDecimals = primaryQ.data?.decimal_places ?? 3;
  const primarySymbol = primaryQ.data?.symbol;
  const ratesToPrimaryQ = useRatesToPrimary(txCurrencyCodes, todayIso);
  const accountsQ = useAccounts("asset");

  const invalidateAll = () => {
    qc.invalidateQueries({ queryKey: ["tags-list"] });
    qc.invalidateQueries({ queryKey: ["transactions"] });
  };

  const createMut = useMutation({
    mutationFn: async (payload?: { parent: string; sub?: string; isTodo?: boolean }) => {
      const parentVal = payload ? payload.parent : newParent;
      const subVal = payload ? payload.sub : newSub;
      const todoVal = payload ? Boolean(payload.isTodo) : newIsTodo;
      const fullName = formatTagName(parentVal, subVal);
      if (!fullName) throw new Error("Enter a tag name.");
      const res = await api.createTag(fullName);
      if (todoVal && res?.data?.id) {
        await updateMeta.mutateAsync({
          entity_type: "tag",
          entity_id: String(res.data.id),
          is_todo: true,
        });
      }
      return res;
    },
    onSuccess: () => {
      toast("Tag created", "success");
      setNewParent("");
      setNewSub("");
      setNewIsTodo(false);
      setShowAddForm(false);
      setQuickAddUnderParent(null);
      setQuickSubName("");
      invalidateAll();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const updateMut = useMutation({
    mutationFn: ({ id, tag }: { id: string; tag: string }) => api.updateTag(id, tag.trim()),
    onSuccess: () => {
      toast("Tag updated", "success");
      setEditId(null);
      invalidateAll();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const [pendingDelete, setPendingDelete] = useState<{ id: string; name: string } | null>(null);
  const delMut = useMutation({
    mutationFn: (id: string) => api.deleteTag(id),
    onSuccess: () => {
      toast("Tag deleted", "info");
      invalidateAll();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  // Combine explicit tag resources with any ad-hoc tags discovered on transactions
  const combinedTagResources = useMemo(() => {
    const base = tagsQ.data ?? [];
    const seen = new Set(base.map((t) => t.attributes.tag.trim().toLowerCase()));
    const synthetic: Array<Resource<Tag>> = [];
    for (const g of allTaggedGroups) {
      for (const s of g.attributes.transactions) {
        for (const rawTag of s.tags ?? []) {
          const clean = (rawTag || "").trim();
          if (clean && !seen.has(clean.toLowerCase())) {
            seen.add(clean.toLowerCase());
            synthetic.push({
              id: clean,
              type: "tags",
              attributes: { tag: clean },
            });
          }
        }
      }
    }
    return [...base, ...synthetic];
  }, [tagsQ.data, allTaggedGroups]);

  const rawTree = useMemo(() => buildTagTree(combinedTagResources), [combinedTagResources]);

  // Compute full stats per parent tag group (rolling up sub-tags) and per sub-tag
  const enrichedTree = useMemo(() => {
    return rawTree.map((group) => {
      const parentStats = summarizeTagTransactions({
        groups: allTaggedGroups,
        targetTag: group.parent,
        includeSubtags: true,
        primaryCode,
        ratesToPrimary: ratesToPrimaryQ.data,
        startDate: dateAfter || undefined,
        endDate: dateBefore || undefined,
      });
      const subStatsMap = new Map<string, TagStatsSummary>();
      for (const sub of group.subtags) {
        subStatsMap.set(
          sub.full,
          summarizeTagTransactions({
            groups: allTaggedGroups,
            targetTag: sub.full,
            includeSubtags: false,
            primaryCode,
            ratesToPrimary: ratesToPrimaryQ.data,
            startDate: dateAfter || undefined,
            endDate: dateBefore || undefined,
          }),
        );
      }
      return {
        group,
        stats: parentStats,
        subStatsMap,
      };
    });
  }, [rawTree, allTaggedGroups, primaryCode, ratesToPrimaryQ.data, dateAfter, dateBefore]);

  // Global overview across all unique tagged transactions in the selected period
  const globalOverview = useMemo(() => {
    let spent = new Decimal(0);
    let earned = new Decimal(0);
    let txCount = 0;
    for (const g of allTaggedGroups) {
      let touched = false;
      for (const s of g.attributes.transactions) {
        if (!s.tags || s.tags.length === 0) continue;
        touched = true;
        const amt = convertSplitAmountToPrimary(s, primaryCode, ratesToPrimaryQ.data);
        if (s.type === "withdrawal") spent = spent.plus(amt);
        else if (s.type === "deposit") earned = earned.plus(amt);
      }
      if (touched) txCount++;
    }
    return {
      totalTags: combinedTagResources.length,
      spent,
      earned,
      net: earned.minus(spent),
      txCount,
    };
  }, [allTaggedGroups, combinedTagResources.length, primaryCode, ratesToPrimaryQ.data]);

  const visibleTree = useMemo(() => {
    const q = tagSearch.trim().toLowerCase();
    const filtered = enrichedTree.filter(({ group, stats }) => {
      const pMeta = group.parentResource ? meta.get("tag", group.parentResource.id) : undefined;
      const anySubTodo = group.subtags.some((st) => meta.get("tag", st.resource.id)?.is_todo);
      const isTodo = Boolean(pMeta?.is_todo || anySubTodo);

      if (tagMode === "active" && stats.totalCount === 0) return false;
      if (tagMode === "todo" && !isTodo) return false;

      if (q) {
        const matchName =
          group.parent.toLowerCase().includes(q) ||
          group.subtags.some((st) => st.full.toLowerCase().includes(q));
        const matchTx = stats.groups.some((g) =>
          g.attributes.transactions.some((s) =>
            [s.description, s.destination_name, s.source_name, s.category_name]
              .filter(Boolean)
              .join(" ")
              .toLowerCase()
              .includes(q),
          ),
        );
        if (!matchName && !matchTx) return false;
      }
      return true;
    });

    return [...filtered].sort((a, b) => {
      if (sortBy === "spent_desc") {
        const cmp = b.stats.withdrawalSum.comparedTo(a.stats.withdrawalSum);
        if (cmp !== 0) return cmp;
        const countCmp = b.stats.totalCount - a.stats.totalCount;
        if (countCmp !== 0) return countCmp;
      } else if (sortBy === "recent_desc") {
        if (a.stats.latestDate !== b.stats.latestDate) {
          return b.stats.latestDate.localeCompare(a.stats.latestDate);
        }
      } else if (sortBy === "count_desc") {
        if (b.stats.totalCount !== a.stats.totalCount) {
          return b.stats.totalCount - a.stats.totalCount;
        }
      }
      return a.group.parent.localeCompare(b.group.parent);
    });
  }, [enrichedTree, tagSearch, tagMode, sortBy, meta]);

  const toggleExpand = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const allParentKeys = visibleTree.map((item) => `parent:${item.group.parent}`);
  const allExpanded =
    allParentKeys.length > 0 && allParentKeys.every((k) => expandedKeys.has(k));

  const toggleExpandAll = () => {
    if (allExpanded) {
      setExpandedKeys(new Set());
    } else {
      setExpandedKeys(new Set(allParentKeys));
    }
  };

  const getInnerFilters = (key: string): TagInnerFilters =>
    innerFiltersByKey[key] ?? EMPTY_TAG_INNER_FILTERS;

  const updateInnerFilters = (
    key: string,
    updater: (prev: TagInnerFilters) => TagInnerFilters,
  ) => {
    setInnerFiltersByKey((prev) => ({
      ...prev,
      [key]: updater(prev[key] ?? EMPTY_TAG_INNER_FILTERS),
    }));
  };

  const renderExpandedTagLedger = (
    panelKey: string,
    targetTag: string,
    includeSubtags: boolean,
  ) => {
    const inner = getInnerFilters(panelKey);
    const hasInnerFilters = Boolean(
      inner.text.trim() || inner.type || inner.category || inner.account || inner.budget,
    );
    const detailStats = hasInnerFilters
      ? summarizeTagTransactions({
          groups: allTaggedGroups,
          targetTag,
          includeSubtags,
          primaryCode,
          ratesToPrimary: ratesToPrimaryQ.data,
          startDate: dateAfter || undefined,
          endDate: dateBefore || undefined,
          innerFilters: inner,
        })
      : summarizeTagTransactions({
          groups: allTaggedGroups,
          targetTag,
          includeSubtags,
          primaryCode,
          ratesToPrimary: ratesToPrimaryQ.data,
          startDate: dateAfter || undefined,
          endDate: dateBefore || undefined,
        });

    const dailyGroups = (() => {
      const map = new Map<
        string,
        { key: string; label: string; netSum: Decimal; items: Array<Resource<TransactionGroup>> }
      >();
      for (const g of detailStats.groups) {
        const firstDate = (g.attributes.transactions[0]?.date || "").slice(0, 10) || "unknown";
        let sec = map.get(firstDate);
        if (!sec) {
          sec = {
            key: firstDate,
            label: formatDaySectionHeader(firstDate, todayIso),
            netSum: new Decimal(0),
            items: [],
          };
          map.set(firstDate, sec);
        }
        sec.items.push(g);
        for (const s of g.attributes.transactions) {
          if (!splitMatchesTag(s.tags, targetTag, includeSubtags)) continue;
          const amt = convertSplitAmountToPrimary(s, primaryCode, ratesToPrimaryQ.data);
          if (s.type === "deposit") sec.netSum = sec.netSum.plus(amt);
          else if (s.type === "withdrawal") sec.netSum = sec.netSum.minus(amt);
        }
      }
      return [...map.values()];
    })();

    return (
      <div className="mt-2 flex flex-col gap-3 rounded-2xl border border-border/80 bg-surface-2/25 p-3 sm:p-4">
        {/* Firefly-III Style Meta Sums Grid (Sum, Sum Excl. Transfers, Withdrawals, Deposits/Transfers) */}
        <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
          <button
            type="button"
            onClick={() => updateInnerFilters(panelKey, (f) => ({ ...f, type: "" }))}
            className="!min-h-0 flex flex-col justify-between gap-1 rounded-xl border border-border bg-surface p-3 text-left transition hover:bg-surface-2/60 cursor-pointer"
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                Sum (excl. transfers)
              </span>
              <TrendingUp className="size-3.5 text-primary" aria-hidden />
            </div>
            <p
              className={cn(
                "truncate text-sm sm:text-base font-bold tabular",
                detailStats.sumExcludingTransfers.gt(0)
                  ? "text-success"
                  : detailStats.sumExcludingTransfers.lt(0)
                    ? "text-danger"
                    : "text-fg",
              )}
            >
              <Money
                amount={detailStats.sumExcludingTransfers.toString()}
                code={primaryCode}
                decimals={primaryDecimals}
                symbol={primarySymbol}
                signed={!detailStats.sumExcludingTransfers.isZero()}
              />
            </p>
            <span className="text-[11px] text-muted">
              {detailStats.totalCount} {detailStats.totalCount === 1 ? "transaction" : "transactions"}
            </span>
          </button>

          <button
            type="button"
            onClick={() =>
              updateInnerFilters(panelKey, (f) => ({
                ...f,
                type: f.type === "withdrawal" ? "" : "withdrawal",
              }))
            }
            aria-pressed={inner.type === "withdrawal"}
            className={cn(
              "!min-h-0 flex flex-col justify-between gap-1 rounded-xl border p-3 text-left transition cursor-pointer",
              inner.type === "withdrawal"
                ? "border-danger bg-danger-soft/35 ring-1 ring-danger/30"
                : "border-border bg-surface hover:bg-surface-2/60",
            )}
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                Sum of withdrawals
              </span>
              <ArrowUpRight className="size-3.5 text-danger" aria-hidden />
            </div>
            <p className="truncate text-sm sm:text-base font-bold tabular text-danger">
              <Money
                amount={detailStats.withdrawalSum.neg().toString()}
                code={primaryCode}
                decimals={primaryDecimals}
                symbol={primarySymbol}
                signed={detailStats.withdrawalSum.gt(0)}
              />
            </p>
            <span className="text-[11px] text-muted">
              {detailStats.withdrawalCount}{" "}
              {detailStats.withdrawalCount === 1 ? "expense" : "expenses"}
            </span>
          </button>

          <button
            type="button"
            onClick={() =>
              updateInnerFilters(panelKey, (f) => ({
                ...f,
                type: f.type === "deposit" ? "" : "deposit",
              }))
            }
            aria-pressed={inner.type === "deposit"}
            className={cn(
              "!min-h-0 flex flex-col justify-between gap-1 rounded-xl border p-3 text-left transition cursor-pointer",
              inner.type === "deposit"
                ? "border-success bg-success-soft/35 ring-1 ring-success/30"
                : "border-border bg-surface hover:bg-surface-2/60",
            )}
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                Sum of deposits
              </span>
              <ArrowDownLeft className="size-3.5 text-success" aria-hidden />
            </div>
            <p className="truncate text-sm sm:text-base font-bold tabular text-success">
              <Money
                amount={detailStats.depositSum.toString()}
                code={primaryCode}
                decimals={primaryDecimals}
                symbol={primarySymbol}
                signed={detailStats.depositSum.gt(0)}
              />
            </p>
            <span className="text-[11px] text-muted">
              {detailStats.depositCount}{" "}
              {detailStats.depositCount === 1 ? "deposit" : "deposits"}
            </span>
          </button>

          <button
            type="button"
            onClick={() =>
              updateInnerFilters(panelKey, (f) => ({
                ...f,
                type: f.type === "transfer" ? "" : "transfer",
              }))
            }
            aria-pressed={inner.type === "transfer"}
            className={cn(
              "!min-h-0 flex flex-col justify-between gap-1 rounded-xl border p-3 text-left transition cursor-pointer",
              inner.type === "transfer"
                ? "border-primary bg-primary-soft/35 ring-1 ring-primary/30"
                : "border-border bg-surface hover:bg-surface-2/60",
            )}
          >
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                Transfers
              </span>
              <ArrowLeftRight className="size-3.5 text-fg" aria-hidden />
            </div>
            <p className="truncate text-sm sm:text-base font-bold tabular text-fg">
              <Money
                amount={detailStats.transferSum.toString()}
                code={primaryCode}
                decimals={primaryDecimals}
                symbol={primarySymbol}
              />
            </p>
            <span className="text-[11px] text-muted">
              {detailStats.transferCount}{" "}
              {detailStats.transferCount === 1 ? "transfer" : "transfers"}
            </span>
          </button>
        </div>

        {/* 1-Tap Breakdown Pills (Category, Account, Budget) */}
        {(detailStats.byCategory.length > 0 ||
          detailStats.byAccount.length > 0 ||
          detailStats.byBudget.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="inline-flex items-center gap-1 font-semibold text-muted">
              <Sparkles className="size-3.5 text-primary" aria-hidden />
              Breakdown:
            </span>
            {detailStats.byAccount.slice(0, 4).map((acc) => (
              <button
                data-compact-control="true"
                key={`acc-${acc.name}`}
                type="button"
                aria-pressed={inner.account === acc.name}
                onClick={() =>
                  updateInnerFilters(panelKey, (f) => ({
                    ...f,
                    account: f.account === acc.name ? "" : acc.name,
                  }))
                }
                className={cn(
                  "!min-h-0 !min-w-0 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition cursor-pointer",
                  inner.account === acc.name
                    ? "border-primary bg-primary-soft font-semibold text-primary"
                    : "border-border bg-surface text-fg hover:border-primary/40",
                )}
              >
                <span className="text-muted">Account:</span>
                <span className="font-medium">{acc.name}</span>
                <span className="font-mono font-semibold tabular">
                  <Money
                    amount={acc.amount.toString()}
                    code={primaryCode}
                    decimals={primaryDecimals}
                    symbol={primarySymbol}
                  />
                </span>
              </button>
            ))}
            {detailStats.byCategory.slice(0, 4).map((cat) => (
              <button
                data-compact-control="true"
                key={`cat-${cat.name}`}
                type="button"
                aria-pressed={inner.category === cat.name}
                onClick={() =>
                  updateInnerFilters(panelKey, (f) => ({
                    ...f,
                    category: f.category === cat.name ? "" : cat.name,
                  }))
                }
                className={cn(
                  "!min-h-0 !min-w-0 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition cursor-pointer",
                  inner.category === cat.name
                    ? "border-primary bg-primary-soft font-semibold text-primary"
                    : "border-border bg-surface text-fg hover:border-primary/40",
                )}
              >
                <span className="text-muted">Category:</span>
                <span className="font-medium">{cat.name.replace(/\s*:\s*/g, " › ")}</span>
                <span className="font-mono font-semibold text-danger tabular">
                  <Money
                    amount={cat.amount.toString()}
                    code={primaryCode}
                    decimals={primaryDecimals}
                    symbol={primarySymbol}
                  />
                </span>
              </button>
            ))}
            {detailStats.byBudget.slice(0, 3).map((bud) => (
              <button
                data-compact-control="true"
                key={`bud-${bud.name}`}
                type="button"
                aria-pressed={inner.budget === bud.name}
                onClick={() =>
                  updateInnerFilters(panelKey, (f) => ({
                    ...f,
                    budget: f.budget === bud.name ? "" : bud.name,
                  }))
                }
                className={cn(
                  "!min-h-0 !min-w-0 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition cursor-pointer",
                  inner.budget === bud.name
                    ? "border-primary bg-primary-soft font-semibold text-primary"
                    : "border-border bg-surface text-fg hover:border-primary/40",
                )}
              >
                <span className="text-muted">Budget:</span>
                <span className="font-medium">{bud.name}</span>
                <span className="font-mono font-semibold text-primary tabular">
                  <Money
                    amount={bud.amount.toString()}
                    code={primaryCode}
                    decimals={primaryDecimals}
                    symbol={primarySymbol}
                  />
                </span>
              </button>
            ))}
          </div>
        )}

        {/* Inline Filter & Grouping Bar */}
        <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="relative min-w-0 flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted"
              aria-hidden
            />
            <Input
              type="search"
              value={inner.text}
              onChange={(e) =>
                updateInnerFilters(panelKey, (f) => ({ ...f, text: e.target.value }))
              }
              placeholder={`Search inside #${targetTag}…`}
              aria-label={`Search transactions in tag ${targetTag}`}
              className="h-9 pl-8 text-base sm:text-sm md:text-xs"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              data-compact-control="true"
              type="button"
              onClick={() => setGroupByDate((v) => !v)}
              aria-pressed={!groupByDate}
              className="!min-h-0 inline-flex h-9 items-center gap-1.5 rounded-xl border border-border bg-surface px-3 text-xs font-medium text-fg hover:bg-surface-2 transition cursor-pointer"
            >
              {groupByDate ? (
                <>
                  <List className="size-3.5 text-muted" aria-hidden />
                  <span>Flat list</span>
                </>
              ) : (
                <>
                  <CalendarDays className="size-3.5 text-primary" aria-hidden />
                  <span>Group by date</span>
                </>
              )}
            </button>

            {hasInnerFilters && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-compact-control="true"
                onClick={() => updateInnerFilters(panelKey, () => EMPTY_TAG_INNER_FILTERS)}
                className="h-9 min-h-0"
              >
                <RotateCcw className="size-3.5" aria-hidden /> Reset
              </Button>
            )}

            <Link
              href={`/transactions?tag=${encodeURIComponent(targetTag)}`}
              className="inline-flex h-9 items-center gap-1 whitespace-nowrap rounded-xl border border-border bg-surface px-3 text-xs font-semibold text-primary hover:bg-primary-soft/40 transition"
            >
              <span>Open in Transactions →</span>
            </Link>
          </div>
        </div>

        {/* Tag Transactions List */}
        {taggedTxQ.isLoading ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-11" />
            <Skeleton className="h-11" />
          </div>
        ) : detailStats.groups.length === 0 ? (
          <div className="rounded-xl border border-border bg-surface p-4 text-center text-xs text-muted">
            {hasInnerFilters
              ? "No transactions match your inner tag filters."
              : period === "all"
                ? `No transactions tagged with #${targetTag} yet.`
                : `No transactions tagged with #${targetTag} in the selected period.`}
          </div>
        ) : groupByDate ? (
          <div className="overflow-hidden rounded-xl border border-border bg-surface divide-y divide-border">
            {dailyGroups.map((sec) => (
              <div key={sec.key} className="flex flex-col">
                <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-surface-2/60 px-3.5 py-1.5 text-xs">
                  <span className="font-semibold text-fg/90">{sec.label}</span>
                  <span
                    className={cn(
                      "tabular font-mono font-semibold",
                      sec.netSum.gt(0)
                        ? "text-success"
                        : sec.netSum.lt(0)
                          ? "text-danger"
                          : "text-muted",
                    )}
                  >
                    <Money
                      amount={sec.netSum.toString()}
                      code={primaryCode}
                      decimals={primaryDecimals}
                      symbol={primarySymbol}
                      signed={!sec.netSum.isZero()}
                    />
                  </span>
                </div>
                <ul className="divide-y divide-border px-3 sm:px-4">
                  {sec.items.map((g) => (
                    <TransactionRow
                      key={g.id}
                      group={g}
                      compactDate
                      onEdit={(tx) => setEditingTx(tx)}
                      onDelete={scheduleDelete}
                    />
                  ))}
                </ul>
              </div>
            ))}
          </div>
        ) : (
          <ul className="overflow-hidden rounded-xl border border-border bg-surface divide-y divide-border px-3 sm:px-4">
            {detailStats.groups.map((g) => (
              <TransactionRow
                key={g.id}
                group={g}
                onEdit={(tx) => setEditingTx(tx)}
                onDelete={scheduleDelete}
              />
            ))}
          </ul>
        )}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Tags & Sub-tags"
        subtitle={
          period === "all"
            ? `All time · ${globalOverview.totalTags} ${globalOverview.totalTags === 1 ? "tag" : "tags"} · ${globalOverview.txCount} tagged ${globalOverview.txCount === 1 ? "transaction" : "transactions"}`
            : `${formatDirectPeriodLabel(dateAfter, dateBefore)} · ${globalOverview.txCount} tagged ${globalOverview.txCount === 1 ? "transaction" : "transactions"}`
        }
        actions={
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center sm:gap-1.5">
            <DirectPeriodControl
              allowAllTime
              allTimeLabel="All time"
              isAllTime={period === "all"}
              startDate={dateAfter}
              endDate={dateBefore}
              onSelectAllTime={() => applyPeriod("all")}
              onSelectRange={applyRangeDirectly}
              onSelectPreset={(p) => applyPeriod(p)}
              onStep={handleStepPeriod}
              className="w-full sm:w-auto"
            />

            <div
              className={cn(
                "grid w-full gap-1.5 sm:flex sm:w-auto sm:items-center",
                visibleTree.length > 0 ? "grid-cols-2" : "grid-cols-1",
              )}
            >
              {visibleTree.length > 0 && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  data-compact-control="true"
                  className="h-9 min-h-0 w-full sm:w-auto"
                  onClick={toggleExpandAll}
                >
                  {allExpanded ? (
                    <>
                      <ChevronsDownUp className="size-4 shrink-0" aria-hidden /> <span className="truncate">Collapse all</span>
                    </>
                  ) : (
                    <>
                      <ChevronsUpDown className="size-4 shrink-0" aria-hidden /> <span className="truncate">Expand all</span>
                    </>
                  )}
                </Button>
              )}

              <Button
                type="button"
                size="sm"
                variant={showAddForm ? "secondary" : "primary"}
                data-compact-control="true"
                className="h-9 min-h-0 w-full sm:w-auto"
                onClick={() => setShowAddForm((v) => !v)}
              >
                {showAddForm ? (
                  <>
                    <X className="size-3.5 shrink-0" aria-hidden /> <span>Close</span>
                  </>
                ) : (
                  <>
                    <Plus className="size-3.5 shrink-0" aria-hidden /> <span>Add Tag</span>
                  </>
                )}
              </Button>
            </div>
          </div>
        }
      />

      {/* Global Tagged Summary Strip */}
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <Card className="flex min-w-0 flex-col justify-between gap-1 p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Tags
            </span>
            <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
              <TagsIcon className="size-3.5" aria-hidden />
            </span>
          </div>
          <p className="text-lg font-bold tabular text-fg">{globalOverview.totalTags}</p>
          <span className="text-[11px] text-muted">
            {globalOverview.txCount} tagged{" "}
            {globalOverview.txCount === 1 ? "transaction" : "transactions"}
          </span>
        </Card>

        <Card className="flex flex-col justify-between gap-1 p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Tagged Spent
            </span>
            <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-danger-soft text-danger">
              <ArrowUpRight className="size-3.5" aria-hidden />
            </span>
          </div>
          <p className="truncate text-base sm:text-lg font-bold tabular text-danger">
            <Money
              amount={globalOverview.spent.neg().toString()}
              code={primaryCode}
              decimals={primaryDecimals}
              symbol={primarySymbol}
              signed={globalOverview.spent.gt(0)}
            />
          </p>
          <span className="text-[11px] text-muted">Total withdrawals with tags</span>
        </Card>

        <Card className="flex flex-col justify-between gap-1 p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Tagged Income
            </span>
            <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-success-soft text-success">
              <ArrowDownLeft className="size-3.5" aria-hidden />
            </span>
          </div>
          <p className="truncate text-base sm:text-lg font-bold tabular text-success">
            <Money
              amount={globalOverview.earned.toString()}
              code={primaryCode}
              decimals={primaryDecimals}
              symbol={primarySymbol}
              signed={globalOverview.earned.gt(0)}
            />
          </p>
          <span className="text-[11px] text-muted">Deposits &amp; reimbursements</span>
        </Card>

        <Card className="flex flex-col justify-between gap-1 p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Net Tagged Sum
            </span>
            <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-fg">
              <TrendingUp className="size-3.5" aria-hidden />
            </span>
          </div>
          <p
            className={cn(
              "truncate text-base sm:text-lg font-bold tabular",
              globalOverview.net.gt(0)
                ? "text-success"
                : globalOverview.net.lt(0)
                  ? "text-danger"
                  : "text-fg",
            )}
          >
            <Money
              amount={globalOverview.net.toString()}
              code={primaryCode}
              decimals={primaryDecimals}
              symbol={primarySymbol}
              signed={!globalOverview.net.isZero()}
            />
          </p>
          <span className="text-[11px] text-muted">Income minus withdrawals</span>
        </Card>
      </div>

      {/* Create Tag Form (collapsible) */}
      {showAddForm && (
        <div className="rounded-xl border border-border bg-surface p-3.5 shadow-2xs sm:p-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createMut.mutate(undefined);
            }}
            className="grid gap-3 sm:grid-cols-4"
          >
            <Field label="Main Tag">
              {(id) => (
                <>
                  <Input
                    id={id}
                    list={`${id}-parents`}
                    value={newParent}
                    onChange={(e) => setNewParent(e.target.value)}
                    placeholder="e.g. Trip, Reimbursable, Project"
                    required
                    autoFocus
                  />
                  <datalist id={`${id}-parents`}>
                    {rawTree.map((g) => (
                      <option key={g.parent} value={g.parent} />
                    ))}
                  </datalist>
                </>
              )}
            </Field>
            <Field label="Sub-tag (optional)">
              {(id) => (
                <Input
                  id={id}
                  value={newSub}
                  onChange={(e) => setNewSub(e.target.value)}
                  placeholder="e.g. Flights, Hotel, Client-A"
                />
              )}
            </Field>
            <div className="flex items-end pb-1 sm:pb-2">
              <label className="flex cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={newIsTodo}
                  onChange={(e) => setNewIsTodo(e.target.checked)}
                  className="size-4 shrink-0 accent-primary"
                />
                Mark as To-Do / Action tag
              </label>
            </div>
            <div className="flex items-end">
              <Button type="submit" loading={createMut.isPending} className="w-full">
                <Plus className="size-4" aria-hidden /> Add Tag
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* Search, Filter & Sort Tags Bar */}
      {rawTree.length > 0 && (
        <search
          aria-label="Filter tags and tagged transactions"
          className="flex flex-col gap-2 sm:flex-row sm:items-center"
        >
          <div className="relative min-w-0 flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted"
              aria-hidden
            />
            <Input
              type="search"
              value={tagSearch}
              onChange={(e) => setTagSearch(e.target.value)}
              placeholder="Search #tag name, merchant, or transaction…"
              aria-label="Search tags"
              className="pl-9"
            />
          </div>

          <div className="grid grid-cols-2 gap-2 sm:flex sm:shrink-0">
            <Select
              aria-label="Filter tags by status"
              value={tagMode}
              onChange={(e) => setTagMode(e.target.value as "all" | "active" | "todo")}
              className="min-w-0 sm:w-44"
            >
              <option value="all">All tags</option>
              <option value="active">With transactions</option>
              <option value="todo">To-Do tags only</option>
            </Select>

            <Select
              aria-label="Sort tags"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as TagSortOption)}
              className="min-w-0 sm:w-44"
            >
              <option value="spent_desc">Sort: Highest spend</option>
              <option value="recent_desc">Sort: Most recent</option>
              <option value="count_desc">Sort: Most transactions</option>
              <option value="name_asc">Sort: Name (A–Z)</option>
            </Select>
          </div>
        </search>
      )}

      <ErrorBox error={tagsQ.error || taggedTxQ.error} />

      {tagsQ.isLoading ? (
        <Card className="flex flex-col gap-3">
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
        </Card>
      ) : visibleTree.length === 0 ? (
        <Card>
          <EmptyState
            title={rawTree.length === 0 ? "No tags created yet" : "No matching tags"}
          >
            {rawTree.length > 0
              ? "Try clearing your tag search or switching the status filter above."
              : "Create a tag above or add tags when recording a transaction."}
          </EmptyState>
        </Card>
      ) : (
        <div className="flex flex-col gap-3">
          {visibleTree.map(({ group, stats, subStatsMap }) => {
            const pRes = group.parentResource;
            const pMeta = pRes ? meta.get("tag", pRes.id) : undefined;
            const isEditingParent = pRes && editId === pRes.id;
            const parentKey = `parent:${group.parent}`;
            const isExpanded = expandedKeys.has(parentKey);

            return (
              <Card key={group.parent} className="flex flex-col gap-2.5">
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                  {isEditingParent ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        updateMut.mutate({ id: pRes.id, tag: editValue });
                      }}
                      className="flex flex-1 items-center gap-2"
                    >
                      <Input
                        value={editValue}
                        onChange={(e) => setEditValue(e.target.value)}
                        aria-label={`Rename tag ${group.parent}`}
                        autoFocus
                      />
                      <Button type="submit" size="icon" data-compact-control="true" aria-label="Save tag name">
                        <Check className="size-4" />
                      </Button>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        data-compact-control="true"
                        onClick={() => setEditId(null)}
                        aria-label="Cancel rename"
                      >
                        <X className="size-4" />
                      </Button>
                    </form>
                  ) : (
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <button
                        data-compact-control="true"
                        type="button"
                        onClick={() => toggleExpand(parentKey)}
                        aria-expanded={isExpanded}
                        aria-label={
                          isExpanded
                            ? `Collapse transactions for #${group.parent}`
                            : `Show transactions for #${group.parent}`
                        }
                        className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted transition hover:bg-surface-2 hover:text-fg"
                      >
                        {isExpanded ? (
                          <ChevronDown className="size-4" aria-hidden />
                        ) : (
                          <ChevronRight className="size-4" aria-hidden />
                        )}
                      </button>

                      <ResourceIconBadge
                        entityType="tag"
                        entityId={pRes?.id ?? group.parent}
                        defaultIcon="Tags"
                        size="sm"
                      />

                      <h2 className="min-w-0 flex-1">
                        <button
                          type="button"
                          data-compact-control="true"
                          onClick={() => toggleExpand(parentKey)}
                          aria-expanded={isExpanded}
                          className="group flex w-full min-w-0 cursor-pointer flex-col gap-0.5 text-left"
                        >
                          <span className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-sm font-semibold text-fg transition-colors group-hover:text-primary sm:text-base">
                              #{group.parent}
                            </span>
                            <Badge tone="neutral">
                              {stats.totalCount}{" "}
                              {stats.totalCount === 1 ? "tx" : "txs"}
                            </Badge>
                            {group.subtags.length > 0 && (
                              <Badge tone="primary">{group.subtags.length} sub</Badge>
                            )}
                            {pMeta?.is_todo && <Badge tone="warning">To-Do</Badge>}
                          </span>

                          <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted">
                            {stats.withdrawalSum.gt(0) && (
                              <span>
                                Spent:{" "}
                                <strong className="font-mono font-semibold text-danger tabular">
                                  <Money
                                    amount={stats.withdrawalSum.neg().toString()}
                                    code={primaryCode}
                                    decimals={primaryDecimals}
                                    symbol={primarySymbol}
                                    signed
                                  />
                                </strong>
                              </span>
                            )}
                            {stats.depositSum.gt(0) && (
                              <span>
                                Deposits:{" "}
                                <strong className="font-mono font-semibold text-success tabular">
                                  <Money
                                    amount={stats.depositSum.toString()}
                                    code={primaryCode}
                                    decimals={primaryDecimals}
                                    symbol={primarySymbol}
                                    signed
                                  />
                                </strong>
                              </span>
                            )}
                            {(stats.depositSum.gt(0) && stats.withdrawalSum.gt(0)) && (
                              <span>
                                Net:{" "}
                                <strong
                                  className={cn(
                                    "font-mono font-semibold tabular",
                                    stats.sumExcludingTransfers.gte(0)
                                      ? "text-success"
                                      : "text-danger",
                                  )}
                                >
                                  <Money
                                    amount={stats.sumExcludingTransfers.toString()}
                                    code={primaryCode}
                                    decimals={primaryDecimals}
                                    symbol={primarySymbol}
                                    signed={!stats.sumExcludingTransfers.isZero()}
                                  />
                                </strong>
                              </span>
                            )}
                            {stats.totalCount === 0 && (
                              <span>Tap to inspect · No transactions in range</span>
                            )}
                            {stats.latestDate && (
                              <span>Last: {formatDate(stats.latestDate)}</span>
                            )}
                          </span>
                        </button>
                      </h2>
                    </div>
                  )}

                  {!isEditingParent && (
                    <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border/50 pt-2 sm:shrink-0 sm:justify-end sm:border-t-0 sm:pt-0">
                      <div className="flex items-center gap-1.5">
                        {!stats.sumExcludingTransfers.isZero() && (
                          <button
                            data-compact-control="true"
                            type="button"
                            onClick={() => toggleExpand(parentKey)}
                            className={cn(
                              "!min-h-0 rounded-lg border px-2.5 py-1 font-mono text-xs font-bold tabular transition cursor-pointer sm:text-sm",
                              stats.sumExcludingTransfers.gt(0)
                                ? "border-success/30 bg-success-soft/40 text-success hover:bg-success-soft/70"
                                : "border-danger/30 bg-danger-soft/40 text-danger hover:bg-danger-soft/70",
                            )}
                          >
                            <Money
                              amount={stats.sumExcludingTransfers.toString()}
                              code={primaryCode}
                              decimals={primaryDecimals}
                              symbol={primarySymbol}
                              signed
                            />
                          </button>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          data-compact-control="true"
                          onClick={() => {
                            setQuickAddUnderParent(
                              quickAddUnderParent === group.parent ? null : group.parent,
                            );
                            setQuickSubName("");
                          }}
                          aria-label={`Add sub-tag under ${group.parent}`}
                          title="Add sub-tag"
                          className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/80 bg-surface-2/70 text-fg transition-colors hover:bg-surface-2"
                        >
                          <Plus className="size-4" aria-hidden />
                        </button>

                        {pRes && (
                          <>
                            <button
                              type="button"
                              data-compact-control="true"
                              onClick={() =>
                                updateMeta.mutate({
                                  entity_type: "tag",
                                  entity_id: pRes.id,
                                  is_todo: !pMeta?.is_todo,
                                })
                              }
                              className={cn(
                                "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border px-2 text-xs font-medium transition-colors",
                                pMeta?.is_todo
                                  ? "border-primary/40 bg-primary-soft/40 text-primary"
                                  : "border-border/70 bg-surface text-muted hover:bg-surface-2 hover:text-fg",
                              )}
                            >
                              {pMeta?.is_todo ? (
                                <CheckSquare className="size-3.5 text-primary" aria-hidden />
                              ) : (
                                <Square className="size-3.5 text-muted" aria-hidden />
                              )}
                              <span>To-Do</span>
                            </button>
                            <button
                              type="button"
                              data-compact-control="true"
                              onClick={() => {
                                setEditId(pRes.id);
                                setEditValue(pRes.attributes.tag);
                              }}
                              aria-label={`Rename ${group.parent}`}
                              className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                            >
                              <Pencil className="size-3.5" aria-hidden />
                            </button>
                            <button
                              type="button"
                              data-compact-control="true"
                              onClick={() => setPendingDelete({ id: pRes.id, name: `#${group.parent}` })}
                              aria-label={`Delete ${group.parent}`}
                              className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30"
                            >
                              <Trash2 className="size-3.5" aria-hidden />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Inline Quick Add Sub-tag */}
                {quickAddUnderParent === group.parent && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      createMut.mutate({ parent: group.parent, sub: quickSubName });
                    }}
                    className="flex flex-col gap-2 rounded-xl bg-surface-2 p-2.5 sm:flex-row sm:items-center"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="shrink-0 text-xs font-medium text-muted">#{group.parent} :</span>
                      <Input
                        value={quickSubName}
                        onChange={(e) => setQuickSubName(e.target.value)}
                        placeholder="New sub-tag name (e.g. Flights, Hotel)…"
                        className="h-9 min-w-0 flex-1"
                        autoFocus
                        required
                      />
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Button type="submit" size="sm" data-compact-control="true" className="flex-1 sm:flex-none" loading={createMut.isPending}>
                        <Check className="size-3.5" aria-hidden /> Save
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        data-compact-control="true"
                        className="flex-1 sm:flex-none"
                        onClick={() => setQuickAddUnderParent(null)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}

                {/* Sub-tags List */}
                {group.subtags.length > 0 && (
                  <ul className="divide-y divide-border border-t border-border pt-2 pl-2 sm:pl-4">
                    {group.subtags.map(({ sub, full, resource }) => {
                      const sMeta = meta.get("tag", resource.id);
                      const isEditingSub = editId === resource.id;
                      const subKey = `sub:${full}`;
                      const isSubExpanded = expandedKeys.has(subKey);
                      const subStats = subStatsMap.get(full);

                      return (
                        <li key={resource.id} className="flex flex-col py-2 text-sm">
                          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                            {isEditingSub ? (
                              <form
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  updateMut.mutate({
                                    id: resource.id,
                                    tag: formatTagName(group.parent, editValue),
                                  });
                                }}
                                className="flex flex-1 items-center gap-2"
                              >
                                <span className="shrink-0 text-xs text-muted">{group.parent} :</span>
                                <Input
                                  value={editValue}
                                  onChange={(e) => setEditValue(e.target.value)}
                                  aria-label={`Rename sub-tag ${full}`}
                                  autoFocus
                                />
                                <Button type="submit" size="icon" data-compact-control="true" aria-label="Save sub-tag">
                                  <Check className="size-4" />
                                </Button>
                                <Button
                                  type="button"
                                  size="icon"
                                  variant="ghost"
                                  data-compact-control="true"
                                  onClick={() => setEditId(null)}
                                  aria-label="Cancel rename"
                                >
                                  <X className="size-4" />
                                </Button>
                              </form>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  data-compact-control="true"
                                  onClick={() => toggleExpand(subKey)}
                                  aria-expanded={isSubExpanded}
                                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left transition-colors hover:text-primary"
                                >
                                  {isSubExpanded ? (
                                    <ChevronDown className="size-3.5 shrink-0 text-muted" aria-hidden />
                                  ) : (
                                    <ChevronRight className="size-3.5 shrink-0 text-muted" aria-hidden />
                                  )}
                                  <ResourceIconBadge
                                    entityType="tag"
                                    entityId={resource.id}
                                    defaultIcon="Tags"
                                    size="sm"
                                  />
                                  <span className="hidden text-muted sm:inline">#{group.parent}</span>
                                  <ChevronRight className="hidden size-3.5 text-muted sm:inline" aria-hidden />
                                  <span className="truncate font-medium text-fg">{sub}</span>
                                  {subStats && (
                                    <Badge tone="neutral" className="shrink-0 text-[10px]">
                                      {subStats.totalCount}
                                    </Badge>
                                  )}
                                  {sMeta?.is_todo && <Badge tone="warning" className="shrink-0">To-Do</Badge>}
                                </button>

                                <div className="flex items-center justify-between gap-1.5 pl-6 sm:shrink-0 sm:justify-end sm:pl-0">
                                  <div>
                                    {subStats && !subStats.sumExcludingTransfers.isZero() && (
                                      <span
                                        className={cn(
                                          "font-mono text-xs font-semibold tabular",
                                          subStats.sumExcludingTransfers.gt(0)
                                            ? "text-success"
                                            : "text-danger",
                                        )}
                                      >
                                        <Money
                                          amount={subStats.sumExcludingTransfers.toString()}
                                          code={primaryCode}
                                          decimals={primaryDecimals}
                                          symbol={primarySymbol}
                                          signed
                                        />
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      data-compact-control="true"
                                      aria-label={`Toggle To-Do for ${full}`}
                                      onClick={() =>
                                        updateMeta.mutate({
                                          entity_type: "tag",
                                          entity_id: resource.id,
                                          is_todo: !sMeta?.is_todo,
                                        })
                                      }
                                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface transition-colors hover:bg-surface-2"
                                    >
                                      {sMeta?.is_todo ? (
                                        <CheckSquare className="size-3.5 text-primary" aria-hidden />
                                      ) : (
                                        <Square className="size-3.5 text-muted" aria-hidden />
                                      )}
                                    </button>
                                    <button
                                      type="button"
                                      data-compact-control="true"
                                      onClick={() => {
                                        setEditId(resource.id);
                                        setEditValue(sub);
                                      }}
                                      aria-label={`Rename ${full}`}
                                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                                    >
                                      <Pencil className="size-3.5" aria-hidden />
                                    </button>
                                    <button
                                      type="button"
                                      data-compact-control="true"
                                      onClick={() => setPendingDelete({ id: resource.id, name: `#${full}` })}
                                      aria-label={`Delete ${full}`}
                                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30"
                                    >
                                      <Trash2 className="size-3.5" aria-hidden />
                                    </button>
                                  </div>
                                </div>
                              </>
                            )}
                          </div>

                          {isSubExpanded && renderExpandedTagLedger(subKey, full, false)}
                        </li>
                      );
                    })}
                  </ul>
                )}

                {/* Expanded Parent Tag Ledger (Firefly III tags/show equivalent + filters) */}
                {isExpanded && renderExpandedTagLedger(parentKey, group.parent, true)}
              </Card>
            );
          })}
        </div>
      )}

      {editingTx && (
        <EditTransactionModal
          key={editingTx.id}
          group={editingTx}
          accounts={accountsQ.data}
          onClose={() => setEditingTx(null)}
        />
      )}

      <ConfirmSheet
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => {
          if (!pendingDelete) return;
          delMut.mutate(pendingDelete.id, { onSettled: () => setPendingDelete(null) });
        }}
        title={`Delete tag ${pendingDelete?.name ?? ""}?`}
        description="The tag will be removed from all transactions. Transactions themselves will not be deleted."
        confirmLabel="Delete tag"
        loading={delMut.isPending}
      />
    </div>
  );
}
