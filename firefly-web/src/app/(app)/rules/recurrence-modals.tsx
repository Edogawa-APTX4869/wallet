"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Calendar, Info, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type {
  Account,
  Bill,
  Budget,
  Category,
  Currency,
  PiggyBank,
  Recurrence,
  RecurrenceRepetition,
  Resource,
  Tag,
  TransactionGroup,
} from "@/lib/firefly/types";
import {
  buildRecurrencePayload,
  formatNdomMoment,
  formatRecurrenceEndCondition,
  formatRepetitionSummary,
  getUpcomingRecurrenceDates,
  NDOM_WEEK_OPTIONS,
  parseNdomMoment,
  RECURRENCE_FREQ_OPTIONS,
  resolveDefaultTriggerDate,
  resolveOrCreateAccountByName,
  resolveOrCreateCategoryId,
  validateRecurrenceForm,
  WEEKDAY_OPTIONS,
  WEEKEND_OPTIONS,
  type RecurrenceEndMode,
  type RecurrenceRepetitionInput,
} from "@/lib/recurrence-automation";
import { ASSET_LIKE } from "@/lib/hooks";
import { pushRecentAccountId } from "@/lib/recent-selections";
import { cn, formatDate, isoDate } from "@/lib/utils";
import { AccountPicker } from "@/components/account-picker";
import { CategoryCascadeSelect } from "@/components/category-cascade";
import { EditTransactionModal } from "@/components/edit-transaction-modal";
import { formatTagList, parseTagList, TagMultiSelect } from "@/components/tag-multi-select";
import { TransactionRow } from "@/components/transaction-row";
import {
  Badge,
  Button,
  EmptyState,
  ErrorBox,
  Field,
  Input,
  ModalSheet,
  Money,
  Select,
  Skeleton,
} from "@/components/ui";
import { useToast } from "@/components/providers";

function tomorrowIso(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return isoDate(d);
}

export function TriggerRecurrenceModal({
  recurrence,
  initialDate,
  onClose,
}: {
  recurrence: Resource<Recurrence>;
  initialDate?: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const a = recurrence.attributes;
  const tx = a.transactions?.[0];
  const upcomingDates = useMemo(() => getUpcomingRecurrenceDates(a), [a]);
  const defaultDate =
    initialDate || resolveDefaultTriggerDate(a) || upcomingDates[0] || isoDate();

  const [selectedDate, setSelectedDate] = useState(defaultDate);

  const triggerMut = useMutation({
    mutationFn: () => api.triggerRecurrence(recurrence.id, selectedDate),
    onSuccess: (res) => {
      const createdCount = Array.isArray(res?.data) ? res.data.length : 0;
      qc.invalidateQueries({ queryKey: ["recurrences"] });
      qc.invalidateQueries({ queryKey: ["recurrence-transactions", recurrence.id] });
      qc.invalidateQueries({ queryKey: ["transactions"] });
      qc.invalidateQueries({ queryKey: ["accounts"] });
      qc.invalidateQueries({ queryKey: ["summary"] });
      qc.invalidateQueries({ queryKey: ["dashboard"] });
      if (createdCount > 0) {
        toast(`Created ${createdCount} transaction${createdCount === 1 ? "" : "s"} from “${a.title}”!`);
        onClose();
      } else {
        toast(
          `No scheduled occurrence matched ${selectedDate}. Pick one of the upcoming dates listed on this recurrence.`,
          "info",
        );
      }
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  return (
    <ModalSheet
      open
      onClose={onClose}
      title={
        <div className="flex items-center gap-2">
          <Play className="size-5 text-primary" aria-hidden />
          <span className="truncate">Trigger “{a.title}”</span>
        </div>
      }
      subtitle="Run one scheduled occurrence right now"
      maxWidth="max-w-md"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          triggerMut.mutate();
        }}
        className="flex flex-col gap-4"
      >
        <div className="flex items-start gap-2 rounded-xl bg-surface-2 p-3 text-xs text-muted">
          <Info className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
          <p>
            Creates the transaction dated today and marks the selected future occurrence as fired so it won&apos;t run a second time on that date.
          </p>
        </div>

        {tx && (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-border/80 bg-surface p-3 text-sm">
            <div className="min-w-0">
              <p className="truncate font-semibold">{tx.description || a.title}</p>
              <p className="truncate text-xs text-muted">
                {tx.source_name || "Cash"} → {tx.destination_name || "Cash"}
              </p>
            </div>
            <span className="shrink-0 font-mono font-semibold tabular">
              <Money
                amount={tx.amount}
                code={tx.currency_code}
                decimals={tx.currency_decimal_places}
                symbol={tx.currency_symbol}
              />
            </span>
          </div>
        )}

        {upcomingDates.length > 0 ? (
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium text-muted">Upcoming occurrences</span>
            <div className="flex flex-wrap gap-1.5">
              {upcomingDates.slice(0, 6).map((d) => {
                const active = selectedDate === d;
                return (
                  <button
                    key={d}
                    type="button"
                    data-compact-control="true"
                    onClick={() => setSelectedDate(d)}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
                      active
                        ? "border-primary bg-primary text-primary-fg"
                        : "border-border bg-surface text-fg hover:bg-surface-2",
                    )}
                  >
                    <Calendar className="size-3" aria-hidden />
                    {formatDate(d)}
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-warning/40 bg-warning-soft/40 p-3 text-xs text-fg">
            {a.active
              ? "No upcoming occurrences were returned by Firefly III. Check the schedule end date or choose a matching date below."
              : "This recurring transaction is paused, so Firefly III may not have active occurrences. Resume it or choose a matching date below."}
          </div>
        )}

        <Field label="Occurrence date to trigger" hint="Must match a scheduled future occurrence date (YYYY-MM-DD)">
          {(id) => (
            <Input
              id={id}
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              required
            />
          )}
        </Field>

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={triggerMut.isPending} className="gap-1.5">
            <Play className="size-4" aria-hidden /> Trigger now
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}

export function RecurrenceDetailModal({
  recurrence,
  onClose,
  onEdit,
  onTrigger,
}: {
  recurrence: Resource<Recurrence>;
  onClose: () => void;
  onEdit: () => void;
  onTrigger: (date?: string) => void;
}) {
  const a = recurrence.attributes;
  const tx = a.transactions?.[0];
  const upcomingDates = useMemo(() => getUpcomingRecurrenceDates(a), [a]);
  const [editingTx, setEditingTx] = useState<Resource<TransactionGroup> | null>(null);

  const txHistoryQ = useQuery({
    queryKey: ["recurrence-transactions", recurrence.id],
    queryFn: () => api.recurrenceTransactions(recurrence.id),
  });

  return (
    <ModalSheet
      open
      onClose={onClose}
      title={a.title}
      subtitle="Recurring transaction schedule, template, and history"
      maxWidth="max-w-2xl"
    >
      <div className="flex flex-col gap-4">
        {/* Status & Meta */}
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone={a.active ? "success" : "neutral"}>{a.active ? "Active" : "Paused"}</Badge>
          <Badge tone="primary">{a.type}</Badge>
          <Badge tone="neutral">{a.apply_rules ? "Applies rules" : "Skips rules"}</Badge>
          <Badge tone="neutral">{formatRecurrenceEndCondition(a)}</Badge>
        </div>

        {(a.description || a.notes) && (
          <div className="flex flex-col gap-1.5 rounded-xl bg-surface-2 p-3 text-xs">
            {a.description && (
              <p className="text-fg">
                <span className="font-semibold text-muted">Description: </span>
                {a.description}
              </p>
            )}
            {a.notes && (
              <p className="whitespace-pre-wrap text-fg">
                <span className="font-semibold text-muted">Notes: </span>
                {a.notes}
              </p>
            )}
          </div>
        )}

        {/* Schedule section */}
        <div className="flex flex-col gap-2.5 rounded-xl border border-border/80 bg-surface p-3">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">Schedule</h4>
          <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-3">
            <div>
              <p className="text-muted">First date</p>
              <p className="font-medium text-fg">{a.first_date ? formatDate(a.first_date) : "—"}</p>
            </div>
            <div>
              <p className="text-muted">Last run</p>
              <p className="font-medium text-fg">{a.latest_date ? formatDate(a.latest_date) : "Never"}</p>
            </div>
            <div className="col-span-2 sm:col-span-1">
              <p className="text-muted">Ends</p>
              <p className="font-medium text-fg">{formatRecurrenceEndCondition(a)}</p>
            </div>
          </div>

          <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2">
            {(a.repetitions ?? []).map((rep, idx) => (
              <p key={rep.id ?? idx} className="text-xs font-medium text-fg">
                • {formatRepetitionSummary(rep)}
              </p>
            ))}
          </div>

          {upcomingDates.length > 0 && (
            <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2">
              <span className="text-[11px] font-medium text-muted">
                Upcoming occurrences (tap one to trigger now)
              </span>
              <div className="flex flex-wrap gap-1.5">
                {upcomingDates.slice(0, 8).map((d) => (
                  <button
                    key={d}
                    type="button"
                    data-compact-control="true"
                    onClick={() => onTrigger(d)}
                    className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-2/70 px-2.5 py-1 text-xs font-medium text-fg transition-colors hover:border-primary/50 hover:bg-primary/10"
                  >
                    <Play className="size-2.5 text-primary" aria-hidden />
                    {formatDate(d)}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Transaction Template section */}
        {tx && (
          <div className="flex flex-col gap-2.5 rounded-xl border border-border/80 bg-surface p-3">
            <div className="flex items-start justify-between gap-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
                Transaction Template
              </h4>
              <div className="text-right">
                <p className="font-mono text-sm font-bold tabular">
                  <Money
                    amount={tx.amount}
                    code={tx.currency_code}
                    decimals={tx.currency_decimal_places}
                    symbol={tx.currency_symbol}
                  />
                </p>
                {tx.foreign_amount && tx.foreign_currency_code && (
                  <p className="font-mono text-[11px] text-muted tabular">
                    Foreign:{" "}
                    <Money
                      amount={tx.foreign_amount}
                      code={tx.foreign_currency_code}
                      decimals={tx.foreign_currency_decimal_places ?? 2}
                      symbol={tx.foreign_currency_symbol ?? undefined}
                    />
                  </p>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
              <div>
                <p className="text-muted">Transaction description</p>
                <p className="font-medium text-fg">{tx.description || a.title}</p>
              </div>
              <div>
                <p className="text-muted">Accounts</p>
                <p className="font-medium text-fg">
                  {tx.source_name || "Cash"} → {tx.destination_name || "Cash"}
                </p>
              </div>
              {tx.category_name && (
                <div>
                  <p className="text-muted">Category</p>
                  <p className="font-medium text-fg">{tx.category_name}</p>
                </div>
              )}
              {tx.budget_name && (
                <div>
                  <p className="text-muted">Budget</p>
                  <p className="font-medium text-fg">{tx.budget_name}</p>
                </div>
              )}
              {tx.piggy_bank_name && (
                <div>
                  <p className="text-muted">Piggy bank</p>
                  <p className="font-medium text-fg">{tx.piggy_bank_name}</p>
                </div>
              )}
              {tx.bill_name && (
                <div>
                  <p className="text-muted">Linked bill</p>
                  <p className="font-medium text-fg">{tx.bill_name}</p>
                </div>
              )}
            </div>

            {tx.tags && tx.tags.length > 0 && (
              <div className="flex flex-wrap gap-1 pt-1">
                {tx.tags.map((t) => (
                  <Badge key={t} tone="neutral">#{t}</Badge>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Created Transactions History */}
        <div className="flex flex-col gap-2 rounded-xl border border-border/80 bg-surface p-3">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
              Created Transactions
            </h4>
            {txHistoryQ.data && (
              <Badge tone="neutral">{txHistoryQ.data.length}</Badge>
            )}
          </div>
          <ErrorBox error={txHistoryQ.error} />
          {txHistoryQ.isLoading ? (
            <div className="flex flex-col gap-2">
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
            </div>
          ) : (txHistoryQ.data ?? []).length === 0 ? (
            <EmptyState title="No transactions created yet" className="py-4">
              Trigger an upcoming occurrence or wait for Firefly III&apos;s scheduled cron run.
            </EmptyState>
          ) : (
            <ul className="max-h-60 divide-y divide-border overflow-y-auto">
              {(txHistoryQ.data ?? []).map((g) => (
                <TransactionRow key={g.id} group={g} onEdit={(grp) => setEditingTx(grp)} />
              ))}
            </ul>
          )}
        </div>

        {/* Footer actions */}
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onClose}>
            Close
          </Button>
          <Button type="button" variant="secondary" onClick={onEdit} className="gap-1.5">
            <Pencil className="size-3.5" aria-hidden /> Edit
          </Button>
          <Button type="button" onClick={() => onTrigger()} className="gap-1.5">
            <Play className="size-3.5" aria-hidden /> Trigger now
          </Button>
        </div>
      </div>

      {editingTx && (
        <EditTransactionModal
          key={editingTx.id}
          group={editingTx}
          onClose={() => setEditingTx(null)}
          onSaved={() => {
            txHistoryQ.refetch();
          }}
        />
      )}
    </ModalSheet>
  );
}

const NEW_COUNTERPARTY = "__new__";

export function RecurrenceFormModal({
  initial,
  accounts,
  categories,
  budgets,
  tags,
  bills,
  piggyBanks,
  currencies,
  primaryCode,
  defaultAssetId,
  onClose,
}: {
  initial: Resource<Recurrence> | null;
  accounts: Resource<Account>[];
  categories: Resource<Category>[];
  budgets: Resource<Budget>[];
  tags: Resource<Tag>[];
  bills: Resource<Bill>[];
  piggyBanks: Resource<PiggyBank>[];
  currencies: Resource<Currency>[];
  primaryCode: string;
  defaultAssetId: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const mode = initial ? "edit" : "create";
  const a = initial?.attributes;
  const initTx = a?.transactions?.[0];
  const todayStr = useMemo(() => isoDate(), []);

  const assetAndLiabilityAccounts = useMemo(
    () =>
      accounts.filter(
        (acc) =>
          (ASSET_LIKE.has(acc.attributes.type) || acc.attributes.type === "liability") &&
          acc.attributes.active !== false,
      ),
    [accounts],
  );
  const assetAccounts = useMemo(
    () => accounts.filter((acc) => ASSET_LIKE.has(acc.attributes.type) && acc.attributes.active !== false),
    [accounts],
  );
  const expenseAccounts = useMemo(
    () => accounts.filter((acc) => acc.attributes.type === "expense" && acc.attributes.active !== false),
    [accounts],
  );
  const revenueAccounts = useMemo(
    () => accounts.filter((acc) => acc.attributes.type === "revenue" && acc.attributes.active !== false),
    [accounts],
  );
  const activeBudgets = useMemo(
    () => budgets.filter((b) => b.attributes.active !== false),
    [budgets],
  );
  const activeBills = useMemo(
    () => bills.filter((b) => b.attributes.active !== false),
    [bills],
  );

  const initType = a?.type ?? "withdrawal";
  const initEndMode: RecurrenceEndMode =
    a?.nr_of_repetitions && Number(a.nr_of_repetitions) > 0
      ? "repetitions"
      : a?.repeat_until
        ? "until_date"
        : "forever";

  const [title, setTitle] = useState(a?.title ?? "");
  const [description, setDescription] = useState(a?.description ?? "");
  const [txType, setTxType] = useState<Recurrence["type"]>(initType);
  const [firstDate, setFirstDate] = useState(
    a?.first_date ? a.first_date.slice(0, 10) : tomorrowIso(),
  );
  const [endMode, setEndMode] = useState<RecurrenceEndMode>(initEndMode);
  const [repeatUntil, setRepeatUntil] = useState(a?.repeat_until?.slice(0, 10) ?? "");
  const [nrOfRepetitions, setNrOfRepetitions] = useState(
    a?.nr_of_repetitions ? String(a.nr_of_repetitions) : "12",
  );
  const [active, setActive] = useState(a ? a.active !== false : true);
  const [applyRules, setApplyRules] = useState(a ? a.apply_rules !== false : true);
  const [notes, setNotes] = useState(a?.notes ?? "");

  const [repetitions, setRepetitions] = useState<RecurrenceRepetitionInput[]>(() => {
    if (a?.repetitions?.length) {
      return a.repetitions.map((rep) => ({
        type: rep.type,
        moment: rep.moment ?? (rep.type === "daily" ? "" : "1"),
        skip: Math.max(0, Number(rep.skip) || 0),
        weekend: ([1, 2, 3, 4].includes(Number(rep.weekend)) ? Number(rep.weekend) : 1) as 1 | 2 | 3 | 4,
      }));
    }
    return [{ type: "monthly", moment: "1", skip: 0, weekend: 1 }];
  });

  const [txDescription, setTxDescription] = useState(initTx?.description ?? "");
  const [amount, setAmount] = useState(initTx?.amount ?? "");
  const [currencyCode, setCurrencyCode] = useState(
    initTx?.currency_code ||
      assetAccounts.find((acc) => acc.id === defaultAssetId)?.attributes.currency_code ||
      primaryCode ||
      "BHD",
  );
  const hadForeignInit = Boolean(initTx?.foreign_currency_code && initTx?.foreign_amount);
  const [showForeign, setShowForeign] = useState(hadForeignInit);
  const [foreignCurrencyCode, setForeignCurrencyCode] = useState(
    initTx?.foreign_currency_code ?? "",
  );
  const [foreignAmount, setForeignAmount] = useState(initTx?.foreign_amount ?? "");

  // Accounts
  const [assetSrcId, setAssetSrcId] = useState(
    initType === "deposit" ? "" : initTx?.source_id ? String(initTx.source_id) : defaultAssetId,
  );
  const [assetDstId, setAssetDstId] = useState(
    initType === "withdrawal"
      ? ""
      : initType === "deposit"
        ? initTx?.destination_id
          ? String(initTx.destination_id)
          : defaultAssetId
        : initTx?.destination_id
          ? String(initTx.destination_id)
          : assetAccounts.find((acc) => acc.id !== defaultAssetId)?.id || "",
  );
  const [counterpartyId, setCounterpartyId] = useState(() => {
    if (initType === "withdrawal") {
      return initTx?.destination_id ? String(initTx.destination_id) : "";
    }
    if (initType === "deposit") {
      return initTx?.source_id ? String(initTx.source_id) : "";
    }
    return "";
  });
  const [newCounterpartyName, setNewCounterpartyName] = useState("");

  const [categoryName, setCategoryName] = useState(initTx?.category_name ?? "");
  const [budgetId, setBudgetId] = useState(initTx?.budget_id ? String(initTx.budget_id) : "");
  const [billId, setBillId] = useState(initTx?.bill_id ? String(initTx.bill_id) : "");
  const [piggyBankId, setPiggyBankId] = useState(
    initTx?.piggy_bank_id ? String(initTx.piggy_bank_id) : "",
  );
  const [tagListValue, setTagListValue] = useState(formatTagList(initTx?.tags ?? []));

  const saveMut = useMutation({
    mutationFn: async () => {
      let resolvedSourceId = "";
      let resolvedDestId = "";
      let createdAccounts = false;

      if (txType === "withdrawal") {
        resolvedSourceId = assetSrcId;
        const cp = await resolveOrCreateAccountByName({
          accounts,
          accountType: "expense",
          selectedId: counterpartyId === NEW_COUNTERPARTY ? "" : counterpartyId,
          customName: counterpartyId === NEW_COUNTERPARTY ? newCounterpartyName : "",
          createAccount: (p) => api.createAccount(p),
        });
        resolvedDestId = cp.id ?? "";
        createdAccounts = cp.created;
      } else if (txType === "deposit") {
        resolvedDestId = assetDstId;
        const cp = await resolveOrCreateAccountByName({
          accounts,
          accountType: "revenue",
          selectedId: counterpartyId === NEW_COUNTERPARTY ? "" : counterpartyId,
          customName: counterpartyId === NEW_COUNTERPARTY ? newCounterpartyName : "",
          createAccount: (p) => api.createAccount(p),
        });
        resolvedSourceId = cp.id ?? "";
        createdAccounts = cp.created;
      } else {
        resolvedSourceId = assetSrcId;
        resolvedDestId = assetDstId;
      }

      const catRes = await resolveOrCreateCategoryId({
        categories,
        categoryName,
        createCategory: (name) => api.createCategory(name),
      });

      const formInput = {
        title,
        description,
        type: txType,
        firstDate,
        endMode,
        repeatUntil,
        nrOfRepetitions,
        applyRules,
        active,
        notes,
        repetitions,
        txId: initTx?.id ? String(initTx.id) : undefined,
        txDescription,
        amount,
        currencyCode,
        foreignCurrencyCode: showForeign ? foreignCurrencyCode : "",
        foreignAmount: showForeign ? foreignAmount : "",
        hadForeignCurrency: hadForeignInit,
        sourceId: resolvedSourceId,
        destinationId: resolvedDestId,
        categoryId: catRes.id ?? "",
        budgetId,
        piggyBankId,
        billId,
        tags: parseTagList(tagListValue),
      };

      const err = validateRecurrenceForm(formInput, mode, todayStr);
      if (err) throw new Error(err);

      if (createdAccounts) qc.invalidateQueries({ queryKey: ["accounts"] });
      if (catRes.created) qc.invalidateQueries({ queryKey: ["categories-list"] });

      if (mode === "edit" && initial) {
        return api.updateRecurrence(initial.id, buildRecurrencePayload(formInput, "edit"));
      }
      return api.createRecurrence(buildRecurrencePayload(formInput, "create"));
    },
    onSuccess: () => {
      toast(mode === "edit" ? "Recurring transaction updated" : "Recurring transaction created");
      qc.invalidateQueries({ queryKey: ["recurrences"] });
      qc.invalidateQueries({ queryKey: ["reports", "outlook-recurrences"] });
      onClose();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const updateRepetition = (idx: number, patch: Partial<RecurrenceRepetitionInput>) => {
    setRepetitions((list) => list.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
  };

  const handleTypeChange = (next: Recurrence["type"]) => {
    setTxType(next);
    setCounterpartyId("");
    setNewCounterpartyName("");
    if (next === "deposit" && !assetDstId) {
      setAssetDstId(defaultAssetId);
    }
    if (next === "transfer" && (!assetDstId || assetDstId === assetSrcId)) {
      const other = assetAccounts.find((acc) => acc.id !== assetSrcId);
      setAssetDstId(other?.id ?? "");
    }
  };

  const counterpartyList = txType === "deposit" ? revenueAccounts : expenseAccounts;

  return (
    <ModalSheet
      open
      onClose={onClose}
      title={mode === "edit" ? `Edit “${a?.title}”` : "New Recurring Transaction"}
      subtitle="Configure schedule rules, end conditions, and the transaction template"
      maxWidth="max-w-2xl"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          saveMut.mutate();
        }}
        className="flex flex-col gap-5"
      >
        {/* Section 1: Schedule & Settings */}
        <div className="flex flex-col gap-3 rounded-xl border border-border/80 bg-surface-2/40 p-3">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
            1. Schedule &amp; Settings
          </h4>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Schedule title">
              {(id) => (
                <Input
                  id={id}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. Monthly Rent, Quarterly Deposit Return"
                  required
                />
              )}
            </Field>
            <Field
              label="Transaction type"
              hint={mode === "edit" ? "Transaction type cannot be changed after creation" : undefined}
            >
              {(id) => (
                <Select
                  id={id}
                  value={txType}
                  disabled={mode === "edit"}
                  onChange={(e) => handleTypeChange(e.target.value as Recurrence["type"])}
                >
                  <option value="withdrawal">Expense (withdrawal)</option>
                  <option value="deposit">Income (deposit)</option>
                  <option value="transfer">Transfer</option>
                </Select>
              )}
            </Field>
          </div>

          <Field label="Schedule description (optional)" hint="Distinct from the transaction description created each run">
            {(id) => (
              <Input
                id={id}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Notes about this recurring rule"
              />
            )}
          </Field>

          <div className="grid gap-3 sm:grid-cols-3">
            <Field
              label="First occurrence"
              hint={mode === "create" ? "Must be in the future" : undefined}
            >
              {(id) => (
                <Input
                  id={id}
                  type="date"
                  value={firstDate}
                  onChange={(e) => setFirstDate(e.target.value)}
                  required
                />
              )}
            </Field>
            <Field label="End condition">
              {(id) => (
                <Select
                  id={id}
                  value={endMode}
                  onChange={(e) => setEndMode(e.target.value as RecurrenceEndMode)}
                >
                  <option value="forever">Repeats forever</option>
                  <option value="until_date">Until a specific date</option>
                  <option value="repetitions">Stop after N runs</option>
                </Select>
              )}
            </Field>
            {endMode === "until_date" && (
              <Field label="Repeat until">
                {(id) => (
                  <Input
                    id={id}
                    type="date"
                    value={repeatUntil}
                    onChange={(e) => setRepeatUntil(e.target.value)}
                    required
                  />
                )}
              </Field>
            )}
            {endMode === "repetitions" && (
              <Field label="Max runs (1–255)">
                {(id) => (
                  <Input
                    id={id}
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={255}
                    value={nrOfRepetitions}
                    onChange={(e) => setNrOfRepetitions(e.target.value)}
                    required
                  />
                )}
              </Field>
            )}
          </div>

          <Field label="Notes (optional)">
            {(id) => (
              <Input
                id={id}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Contract number, maturity terms, reminders..."
              />
            )}
          </Field>

          <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={active}
                onChange={(e) => setActive(e.target.checked)}
                className="size-4"
              />
              Active
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={applyRules}
                onChange={(e) => setApplyRules(e.target.checked)}
                className="size-4"
              />
              Apply rules after creating transaction
            </label>
          </div>
        </div>

        {/* Section 2: Repetition Rules */}
        <div className="flex flex-col gap-3 rounded-xl border border-border/80 bg-surface-2/40 p-3">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
              2. Repetition Rules
            </h4>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-compact-control="true"
              onClick={() =>
                setRepetitions((list) => [
                  ...list,
                  { type: "monthly", moment: "1", skip: 0, weekend: 1 },
                ])
              }
            >
              <Plus className="size-3.5" aria-hidden /> Add schedule
            </Button>
          </div>

          {repetitions.map((rep, idx) => {
            const ndom = parseNdomMoment(rep.moment);
            return (
              <div
                key={idx}
                className="flex flex-col gap-3 rounded-xl border border-border/70 bg-surface p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-primary">
                    {formatRepetitionSummary(rep as Partial<RecurrenceRepetition>)}
                  </span>
                  {repetitions.length > 1 && (
                    <button
                      type="button"
                      data-compact-control="true"
                      onClick={() => setRepetitions((list) => list.filter((_, i) => i !== idx))}
                      aria-label={`Remove schedule ${idx + 1}`}
                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30"
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                    </button>
                  )}
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Frequency">
                    {(id) => (
                      <Select
                        id={id}
                        value={rep.type}
                        onChange={(e) => {
                          const next = e.target.value as RecurrenceRepetition["type"];
                          let nextMoment = "";
                          if (next === "weekly") nextMoment = "1";
                          else if (next === "monthly") nextMoment = "1";
                          else if (next === "ndom") nextMoment = "1,1";
                          else if (next === "yearly") nextMoment = firstDate || tomorrowIso();
                          updateRepetition(idx, { type: next, moment: nextMoment });
                        }}
                      >
                        {RECURRENCE_FREQ_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>

                  {rep.type === "weekly" && (
                    <Field label="Day of week">
                      {(id) => (
                        <Select
                          id={id}
                          value={rep.moment || "1"}
                          onChange={(e) => updateRepetition(idx, { moment: e.target.value })}
                        >
                          {WEEKDAY_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                  )}

                  {rep.type === "monthly" && (
                    <Field label="Day of month (1–31)">
                      {(id) => (
                        <Input
                          id={id}
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={31}
                          value={rep.moment}
                          onChange={(e) => updateRepetition(idx, { moment: e.target.value })}
                          required
                        />
                      )}
                    </Field>
                  )}

                  {rep.type === "ndom" && (
                    <div className="grid grid-cols-2 gap-2">
                      <Field label="Week">
                        {(id) => (
                          <Select
                            id={id}
                            value={ndom.week}
                            onChange={(e) =>
                              updateRepetition(idx, {
                                moment: formatNdomMoment(e.target.value, ndom.day),
                              })
                            }
                          >
                            {NDOM_WEEK_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </Select>
                        )}
                      </Field>
                      <Field label="Weekday">
                        {(id) => (
                          <Select
                            id={id}
                            value={ndom.day}
                            onChange={(e) =>
                              updateRepetition(idx, {
                                moment: formatNdomMoment(ndom.week, e.target.value),
                              })
                            }
                          >
                            {WEEKDAY_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </Select>
                        )}
                      </Field>
                    </div>
                  )}

                  {rep.type === "yearly" && (
                    <Field label="Yearly date">
                      {(id) => (
                        <Input
                          id={id}
                          type="date"
                          value={rep.moment}
                          onChange={(e) => updateRepetition(idx, { moment: e.target.value })}
                          required
                        />
                      )}
                    </Field>
                  )}
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Skip occurrences" hint="0 = every time · 2 on monthly = quarterly">
                    {(id) => (
                      <Input
                        id={id}
                        type="number"
                        inputMode="numeric"
                        min={0}
                        max={31}
                        value={String(rep.skip)}
                        onChange={(e) =>
                          updateRepetition(idx, {
                            skip: Math.max(0, Math.min(31, Number.parseInt(e.target.value, 10) || 0)),
                          })
                        }
                      />
                    )}
                  </Field>
                  <Field label="If it falls on a weekend">
                    {(id) => (
                      <Select
                        id={id}
                        value={String(rep.weekend)}
                        onChange={(e) =>
                          updateRepetition(idx, {
                            weekend: (Number(e.target.value) || 1) as 1 | 2 | 3 | 4,
                          })
                        }
                      >
                        {WEEKEND_OPTIONS.map((opt) => (
                          <option key={opt.value} value={String(opt.value)}>
                            {opt.label}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Field>
                </div>
              </div>
            );
          })}
        </div>

        {/* Section 3: Transaction Template */}
        <div className="flex flex-col gap-3 rounded-xl border border-border/80 bg-surface-2/40 p-3">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
            3. Transaction Template
          </h4>

          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Transaction description" className="sm:col-span-3" hint="Defaults to schedule title if left blank">
              {(id) => (
                <Input
                  id={id}
                  value={txDescription}
                  onChange={(e) => setTxDescription(e.target.value)}
                  placeholder={title || "e.g. Monthly Apartment Rent"}
                />
              )}
            </Field>
            <Field label="Amount" className="sm:col-span-2">
              {(id) => (
                <Input
                  id={id}
                  inputMode="decimal"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder="0.000"
                  required
                />
              )}
            </Field>
            <Field label="Currency">
              {(id) => (
                <Select
                  id={id}
                  value={currencyCode}
                  onChange={(e) => setCurrencyCode(e.target.value)}
                >
                  {currencyCode && !currencies.some((c) => c.attributes.code === currencyCode) && (
                    <option value={currencyCode}>{currencyCode} (current)</option>
                  )}
                  {currencies.map((c) => (
                    <option key={c.id} value={c.attributes.code}>
                      {c.attributes.code} · {c.attributes.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          </div>

          {/* Foreign currency toggle */}
          <div className="flex flex-col gap-2">
            <label className="flex items-center gap-2 text-xs font-medium text-muted">
              <input
                type="checkbox"
                checked={showForeign}
                onChange={(e) => setShowForeign(e.target.checked)}
                className="size-4"
              />
              Add foreign currency amount
            </label>
            {showForeign && (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Foreign currency">
                  {(id) => (
                    <Select
                      id={id}
                      value={foreignCurrencyCode}
                      onChange={(e) => setForeignCurrencyCode(e.target.value)}
                    >
                      <option value="">Choose currency…</option>
                      {foreignCurrencyCode &&
                        foreignCurrencyCode !== currencyCode &&
                        !currencies.some((c) => c.attributes.code === foreignCurrencyCode) && (
                          <option value={foreignCurrencyCode}>
                            {foreignCurrencyCode} (current)
                          </option>
                        )}
                      {currencies
                        .filter((c) => c.attributes.code !== currencyCode)
                        .map((c) => (
                          <option key={c.id} value={c.attributes.code}>
                            {c.attributes.code} · {c.attributes.name}
                          </option>
                        ))}
                    </Select>
                  )}
                </Field>
                <Field label="Foreign amount">
                  {(id) => (
                    <Input
                      id={id}
                      inputMode="decimal"
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={foreignAmount}
                      onChange={(e) => setForeignAmount(e.target.value)}
                      placeholder="0.00"
                    />
                  )}
                </Field>
              </div>
            )}
          </div>

          {/* Accounts */}
          <div className="grid gap-3 sm:grid-cols-2">
            {txType === "withdrawal" && (
              <>
                <AccountPicker
                  label="Source account"
                  accounts={assetAndLiabilityAccounts}
                  value={assetSrcId || null}
                  onChange={(id) => {
                    setAssetSrcId(id);
                    if (id) pushRecentAccountId(id);
                  }}
                />
                <div className="flex flex-col gap-2">
                  <Field label="Destination (expense account)">
                    {(id) => (
                      <Select
                        id={id}
                        value={counterpartyId}
                        onChange={(e) => setCounterpartyId(e.target.value)}
                      >
                        <option value="">(Cash / unspecified)</option>
                        {counterpartyList.map((acc) => (
                          <option key={acc.id} value={String(acc.id)}>
                            {acc.attributes.name}
                          </option>
                        ))}
                        <option value={NEW_COUNTERPARTY}>+ Create new merchant / payee…</option>
                      </Select>
                    )}
                  </Field>
                  {counterpartyId === NEW_COUNTERPARTY && (
                    <Input
                      value={newCounterpartyName}
                      onChange={(e) => setNewCounterpartyName(e.target.value)}
                      placeholder="New merchant / payee name"
                      required
                    />
                  )}
                </div>
              </>
            )}

            {txType === "deposit" && (
              <>
                <div className="flex flex-col gap-2">
                  <Field label="Source (revenue account)">
                    {(id) => (
                      <Select
                        id={id}
                        value={counterpartyId}
                        onChange={(e) => setCounterpartyId(e.target.value)}
                      >
                        <option value="">(Cash / unspecified)</option>
                        {counterpartyList.map((acc) => (
                          <option key={acc.id} value={String(acc.id)}>
                            {acc.attributes.name}
                          </option>
                        ))}
                        <option value={NEW_COUNTERPARTY}>+ Create new payer / income source…</option>
                      </Select>
                    )}
                  </Field>
                  {counterpartyId === NEW_COUNTERPARTY && (
                    <Input
                      value={newCounterpartyName}
                      onChange={(e) => setNewCounterpartyName(e.target.value)}
                      placeholder="New payer name"
                      required
                    />
                  )}
                </div>
                <AccountPicker
                  label="Destination account"
                  accounts={assetAndLiabilityAccounts}
                  value={assetDstId || null}
                  onChange={(id) => {
                    setAssetDstId(id);
                    if (id) pushRecentAccountId(id);
                  }}
                />
              </>
            )}

            {txType === "transfer" && (
              <>
                <AccountPicker
                  label="Source account"
                  accounts={assetAccounts}
                  value={assetSrcId || null}
                  onChange={(id) => {
                    setAssetSrcId(id);
                    if (id) pushRecentAccountId(id);
                  }}
                />
                <AccountPicker
                  label="Destination account"
                  accounts={assetAccounts}
                  value={assetDstId || null}
                  excludeId={assetSrcId || null}
                  onChange={(id) => {
                    setAssetDstId(id);
                    if (id) pushRecentAccountId(id);
                  }}
                />
              </>
            )}
          </div>

          <CategoryCascadeSelect
            categories={categories}
            value={categoryName}
            onChange={setCategoryName}
          />

          {txType === "withdrawal" && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Budget (optional)">
                {(id) => (
                  <Select id={id} value={budgetId} onChange={(e) => setBudgetId(e.target.value)}>
                    <option value="">No budget</option>
                    {activeBudgets.map((b) => (
                      <option key={b.id} value={String(b.id)}>
                        {b.attributes.name}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <Field label="Linked bill / subscription (optional)">
                {(id) => (
                  <Select id={id} value={billId} onChange={(e) => setBillId(e.target.value)}>
                    <option value="">No linked bill</option>
                    {activeBills.map((b) => (
                      <option key={b.id} value={String(b.id)}>
                        {b.attributes.name}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            </div>
          )}

          {txType === "transfer" && piggyBanks.length > 0 && (
            <Field label="Piggy bank (optional)">
              {(id) => (
                <Select
                  id={id}
                  value={piggyBankId}
                  onChange={(e) => setPiggyBankId(e.target.value)}
                >
                  <option value="">No piggy bank</option>
                  {piggyBanks.map((p) => (
                    <option key={p.id} value={String(p.id)}>
                      {p.attributes.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}

          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">Tags (optional)</span>
            <TagMultiSelect
              value={tagListValue}
              onChange={setTagListValue}
              availableTags={tags}
              placeholder="Select or type tags…"
            />
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={saveMut.isPending}>
            {mode === "edit" ? "Save changes" : "Create schedule"}
          </Button>
        </div>
      </form>
    </ModalSheet>
  );
}
