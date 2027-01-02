import Decimal from "decimal.js";
import type {
  Account,
  Category,
  Recurrence,
  RecurrenceRepetition,
  RecurrenceRepetitionPayload,
  RecurrenceStorePayload,
  RecurrenceTransactionPayload,
  RecurrenceUpdatePayload,
  Resource,
  SingleResponse,
} from "@/lib/firefly/types";
import { formatDate, isoDate, parseAmount } from "@/lib/utils";

export const RECURRENCE_FREQ_OPTIONS: Array<{
  value: RecurrenceRepetition["type"];
  label: string;
}> = [
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
  { value: "monthly", label: "Monthly (day of month)" },
  { value: "ndom", label: "Nth weekday of month" },
  { value: "yearly", label: "Yearly" },
];

export const WEEKDAY_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "1", label: "Monday" },
  { value: "2", label: "Tuesday" },
  { value: "3", label: "Wednesday" },
  { value: "4", label: "Thursday" },
  { value: "5", label: "Friday" },
  { value: "6", label: "Saturday" },
  { value: "7", label: "Sunday" },
];

export const NDOM_WEEK_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "1", label: "1st" },
  { value: "2", label: "2nd" },
  { value: "3", label: "3rd" },
  { value: "4", label: "4th" },
  { value: "5", label: "5th" },
];

export const WEEKEND_OPTIONS: Array<{ value: 1 | 2 | 3 | 4; label: string }> = [
  { value: 1, label: "Create on weekend" },
  { value: 2, label: "Skip if on weekend" },
  { value: 3, label: "Move to previous Friday" },
  { value: 4, label: "Move to next Monday" },
];

export type RecurrenceEndMode = "forever" | "until_date" | "repetitions";

export interface RecurrenceRepetitionInput {
  type: RecurrenceRepetition["type"];
  moment: string;
  skip: number;
  weekend: 1 | 2 | 3 | 4;
}

export interface RecurrenceFormInput {
  title: string;
  description: string;
  type: Recurrence["type"];
  firstDate: string;
  endMode: RecurrenceEndMode;
  repeatUntil: string;
  nrOfRepetitions: string;
  applyRules: boolean;
  active: boolean;
  notes: string;
  repetitions: RecurrenceRepetitionInput[];
  txId?: string;
  txDescription: string;
  amount: string;
  currencyCode: string;
  foreignCurrencyCode: string;
  foreignAmount: string;
  hadForeignCurrency?: boolean;
  sourceId: string;
  destinationId: string;
  categoryId: string;
  budgetId: string;
  piggyBankId: string;
  billId: string;
  tags: string[];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NDOM_RE = /^[1-5],[1-7]$/;

/** Returns deduplicated, chronologically sorted upcoming YYYY-MM-DD occurrence dates. */
export function getUpcomingRecurrenceDates(rec: Pick<Recurrence, "repetitions">): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rep of rec.repetitions ?? []) {
    for (const raw of rep.occurrences ?? []) {
      const dateStr = String(raw || "").slice(0, 10);
      if (!DATE_RE.test(dateStr) || seen.has(dateStr)) continue;
      seen.add(dateStr);
      out.push(dateStr);
    }
  }
  out.sort();
  return out;
}

/** Prefers the earliest upcoming occurrence >= todayIso, falling back to the first occurrence. */
export function resolveDefaultTriggerDate(
  rec: Pick<Recurrence, "repetitions">,
  todayIso: string = isoDate(),
): string | null {
  const dates = getUpcomingRecurrenceDates(rec);
  if (dates.length === 0) return null;
  return dates.find((d) => d >= todayIso) ?? dates[0] ?? null;
}

export function parseNdomMoment(moment: string): { week: string; day: string } {
  const parts = String(moment || "").split(",").map((p) => p.trim());
  const week = /^[1-5]$/.test(parts[0] ?? "") ? parts[0]! : "1";
  const day = /^[1-7]$/.test(parts[1] ?? "") ? parts[1]! : "1";
  return { week, day };
}

export function formatNdomMoment(week: string, day: string): string {
  const safeWeek = /^[1-5]$/.test(String(week)) ? String(week) : "1";
  const safeDay = /^[1-7]$/.test(String(day)) ? String(day) : "1";
  return `${safeWeek},${safeDay}`;
}

function getWeekdayLabel(day: string): string {
  return WEEKDAY_OPTIONS.find((w) => w.value === String(day))?.label ?? `day ${day}`;
}

function getWeekOrdinal(week: string): string {
  return NDOM_WEEK_OPTIONS.find((w) => w.value === String(week))?.label ?? `${week}th`;
}

function formatYearlyDate(moment: string): string {
  if (!DATE_RE.test(moment)) return moment || "selected date";
  const [, mm, dd] = moment.split("-").map(Number);
  const d = new Date(Date.UTC(2024, (mm || 1) - 1, dd || 1));
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

export function formatRepetitionSummary(rep?: Partial<RecurrenceRepetition>): string {
  if (!rep || !rep.type) return "No schedule";
  const skip = Math.max(0, Number(rep.skip) || 0);
  const interval = skip + 1;
  const weekendNum = Number(rep.weekend) || 1;
  const weekendSuffix =
    weekendNum === 2
      ? " · Skip if on weekend"
      : weekendNum === 3
        ? " · Move to previous Friday"
        : weekendNum === 4
          ? " · Move to next Monday"
          : "";

  let base: string;
  switch (rep.type) {
    case "daily":
      base = interval === 1 ? "Every day" : `Every ${interval} days`;
      break;
    case "weekly": {
      const dayLabel = getWeekdayLabel(rep.moment || "1");
      base =
        interval === 1
          ? `Every week on ${dayLabel}`
          : `Every ${interval} weeks on ${dayLabel}`;
      break;
    }
    case "monthly": {
      const day = Number.parseInt(rep.moment || "1", 10) || 1;
      base =
        interval === 1
          ? `Every month on day ${day}`
          : `Every ${interval} months on day ${day}`;
      break;
    }
    case "ndom": {
      const { week, day } = parseNdomMoment(rep.moment || "1,1");
      const phrase = `${getWeekOrdinal(week)} ${getWeekdayLabel(day)}`;
      base = interval === 1 ? `Every ${phrase}` : `Every ${interval} months on the ${phrase}`;
      break;
    }
    case "yearly": {
      const dateLabel = formatYearlyDate(rep.moment || "");
      base =
        interval === 1
          ? `Every year on ${dateLabel}`
          : `Every ${interval} years on ${dateLabel}`;
      break;
    }
    default:
      base = `${String(rep.type)} (${rep.moment ?? ""})`;
  }

  return `${base}${weekendSuffix}`;
}

export function formatRecurrenceEndCondition(
  rec: Pick<Recurrence, "repeat_until" | "nr_of_repetitions">,
): string {
  const n = Number(rec.nr_of_repetitions) || 0;
  if (n > 0) {
    return `Stops after ${n} run${n === 1 ? "" : "s"}`;
  }
  if (rec.repeat_until) {
    const clean = rec.repeat_until.slice(0, 10);
    return `Until ${formatDate(clean)}`;
  }
  return "Repeats forever";
}

function isPositiveAmount(raw: string): boolean {
  const parsed = parseAmount(raw);
  if (!parsed) return false;
  try {
    return new Decimal(parsed).gt(0);
  } catch {
    return false;
  }
}

export function validateRecurrenceForm(
  input: RecurrenceFormInput,
  mode: "create" | "edit",
  todayIso: string = isoDate(),
): string | null {
  if (!input.title.trim()) {
    return "Enter a title for the recurring transaction.";
  }
  if (!isPositiveAmount(input.amount)) {
    return "Enter a valid amount greater than zero.";
  }

  const firstDate = input.firstDate.trim();
  if (!DATE_RE.test(firstDate)) {
    return "Select a valid first occurrence date.";
  }
  if (mode === "create" && firstDate <= todayIso) {
    return "First occurrence date must be in the future (after today).";
  }
  if (mode === "edit" && firstDate <= "1970-01-02") {
    return "First occurrence date must be after 1970-01-02.";
  }

  if (input.endMode === "until_date") {
    const until = input.repeatUntil.trim();
    if (!DATE_RE.test(until)) {
      return "Select a valid end date.";
    }
    if (until < firstDate) {
      return "End date must be on or after the first occurrence date.";
    }
  } else if (input.endMode === "repetitions") {
    const raw = input.nrOfRepetitions.trim();
    const num = Number(raw);
    if (!raw || !Number.isInteger(num) || num < 1 || num > 255) {
      return "Number of repetitions must be a whole number between 1 and 255.";
    }
  }

  if (!input.repetitions || input.repetitions.length === 0) {
    return "Add at least one repetition schedule.";
  }

  for (let i = 0; i < input.repetitions.length; i++) {
    const rep = input.repetitions[i]!;
    const idxLabel = input.repetitions.length > 1 ? ` (Schedule #${i + 1})` : "";
    const skip = Number(rep.skip);
    if (!Number.isInteger(skip) || skip < 0 || skip > 31) {
      return `Skip count must be between 0 and 31${idxLabel}.`;
    }
    if (![1, 2, 3, 4].includes(Number(rep.weekend))) {
      return `Select a valid weekend handling option${idxLabel}.`;
    }
    const moment = rep.moment.trim();
    switch (rep.type) {
      case "daily":
        break;
      case "weekly": {
        const day = Number(moment);
        if (!Number.isInteger(day) || day < 1 || day > 7) {
          return `Choose a weekday from Monday (1) to Sunday (7)${idxLabel}.`;
        }
        break;
      }
      case "monthly": {
        const day = Number(moment);
        if (!Number.isInteger(day) || day < 1 || day > 31) {
          return `Day of month must be between 1 and 31${idxLabel}.`;
        }
        break;
      }
      case "ndom": {
        if (!NDOM_RE.test(moment)) {
          return `Choose a valid week (1st-5th) and weekday${idxLabel}.`;
        }
        break;
      }
      case "yearly": {
        if (!DATE_RE.test(moment)) {
          return `Choose a valid yearly date${idxLabel}.`;
        }
        break;
      }
      default:
        return `Unsupported repetition frequency${idxLabel}.`;
    }
  }

  if (input.type === "transfer") {
    if (!input.sourceId.trim() || !input.destinationId.trim()) {
      return "Select both source and destination accounts for a transfer.";
    }
    if (input.sourceId.trim() === input.destinationId.trim()) {
      return "Source and destination accounts must be different.";
    }
  } else if (input.type === "withdrawal") {
    if (!input.sourceId.trim()) {
      return "Select a source account for this recurring expense.";
    }
  } else if (input.type === "deposit") {
    if (!input.destinationId.trim()) {
      return "Select a destination account for this recurring income.";
    }
  }

  const foreignCode = input.foreignCurrencyCode.trim().toUpperCase();
  const baseCode = input.currencyCode.trim().toUpperCase();
  const foreignAmtRaw = input.foreignAmount.trim();
  if (foreignCode && foreignCode !== baseCode) {
    if (!isPositiveAmount(foreignAmtRaw)) {
      return "Enter a valid foreign amount greater than zero.";
    }
  } else if (foreignAmtRaw) {
    return "Choose a foreign currency different from the primary currency.";
  }

  return null;
}

/**
 * Builds a Firefly III RecurrenceStorePayload (create) or RecurrenceUpdatePayload (edit)
 * matching StoreRequest/UpdateRequest/GetRecurrenceData/RecurrenceUpdateService contracts.
 */
export function buildRecurrencePayload(
  input: RecurrenceFormInput,
  mode: "create",
): RecurrenceStorePayload;
export function buildRecurrencePayload(
  input: RecurrenceFormInput,
  mode: "edit",
): RecurrenceUpdatePayload;
export function buildRecurrencePayload(
  input: RecurrenceFormInput,
  mode: "create" | "edit",
): RecurrenceStorePayload | RecurrenceUpdatePayload {
  const title = input.title.trim();
  const recDesc = input.description.trim();
  const txDesc = input.txDescription.trim() || title;
  const parsedAmount = parseAmount(input.amount) ?? input.amount.trim();
  const baseCode = input.currencyCode.trim().toUpperCase();
  const foreignCode = input.foreignCurrencyCode.trim().toUpperCase();
  const parsedForeignAmt = parseAmount(input.foreignAmount);
  const hasForeign = Boolean(foreignCode && foreignCode !== baseCode && parsedForeignAmt);
  const tags = input.tags.map((t) => t.trim()).filter(Boolean);

  const repetitions: RecurrenceRepetitionPayload[] = input.repetitions.map((rep) => ({
    type: rep.type,
    moment: rep.type === "daily" ? "" : rep.moment.trim(),
    skip: Math.max(0, Math.min(31, Math.trunc(Number(rep.skip) || 0))),
    weekend: ([1, 2, 3, 4].includes(Number(rep.weekend)) ? Number(rep.weekend) : 1) as 1 | 2 | 3 | 4,
  }));

  const tx: RecurrenceTransactionPayload = {
    description: txDesc,
    amount: parsedAmount,
    ...(baseCode ? { currency_code: baseCode } : {}),
  };

  if (mode === "edit" && input.txId) {
    tx.id = input.txId;
  }

  if (hasForeign && parsedForeignAmt) {
    tx.foreign_currency_code = foreignCode;
    tx.foreign_amount = parsedForeignAmt;
  } else if (mode === "edit" && input.hadForeignCurrency) {
    // RecurrenceUpdateService has an upstream typo when foreign_currency_code is empty/null.
    // Sending foreign_amount: null while omitting foreign_currency_code clears it cleanly.
    tx.foreign_amount = null;
  }

  if (input.sourceId.trim()) {
    tx.source_id = input.sourceId.trim();
  }
  if (input.destinationId.trim()) {
    tx.destination_id = input.destinationId.trim();
  }

  if (input.categoryId.trim()) {
    tx.category_id = input.categoryId.trim();
  } else if (mode === "edit") {
    tx.category_id = null;
  }

  if (input.type === "withdrawal") {
    if (input.budgetId.trim()) {
      tx.budget_id = input.budgetId.trim();
    } else if (mode === "edit") {
      tx.budget_id = null;
    }
    if (input.billId.trim()) {
      tx.bill_id = input.billId.trim();
    } else if (mode === "edit") {
      tx.bill_id = null;
    }
  } else if (input.type === "transfer") {
    if (input.piggyBankId.trim()) {
      tx.piggy_bank_id = input.piggyBankId.trim();
    } else if (mode === "edit") {
      tx.piggy_bank_id = null;
    }
  }

  if (mode === "create") {
    if (tags.length > 0) {
      tx.tags = tags;
    }
  } else {
    tx.tags = tags;
  }

  const endFields: Pick<RecurrenceStorePayload, "repeat_until" | "nr_of_repetitions"> =
    input.endMode === "until_date"
      ? { repeat_until: input.repeatUntil.trim() }
      : input.endMode === "repetitions"
        ? { nr_of_repetitions: Math.trunc(Number(input.nrOfRepetitions)) }
        : { repeat_until: null };

  const basePayload = {
    title,
    ...(recDesc ? { description: recDesc } : {}),
    first_date: input.firstDate.trim(),
    ...endFields,
    apply_rules: input.applyRules,
    active: input.active,
    ...(mode === "edit"
      ? { notes: input.notes.trim() }
      : input.notes.trim()
        ? { notes: input.notes.trim() }
        : {}),
    repetitions,
    transactions: [tx],
  };

  if (mode === "create") {
    return {
      type: input.type,
      ...basePayload,
    };
  }
  return basePayload;
}

export async function resolveOrCreateAccountByName(params: {
  accounts: Resource<Account>[];
  accountType: "expense" | "revenue";
  selectedId: string;
  customName: string;
  createAccount: (p: { name: string; type: string }) => Promise<SingleResponse<Account>>;
}): Promise<{ id: string | undefined; created: boolean }> {
  const cleanSelected = params.selectedId.trim();
  if (cleanSelected) {
    return { id: cleanSelected, created: false };
  }
  const cleanName = params.customName.trim();
  if (!cleanName) {
    return { id: undefined, created: false };
  }
  const match = params.accounts.find(
    (a) =>
      a.attributes.type === params.accountType &&
      a.attributes.name.trim().toLowerCase() === cleanName.toLowerCase(),
  );
  if (match) {
    return { id: String(match.id), created: false };
  }
  const res = await params.createAccount({ name: cleanName, type: params.accountType });
  return { id: String(res.data.id), created: true };
}

export async function resolveOrCreateCategoryId(params: {
  categories: Resource<Category>[];
  categoryName: string;
  createCategory: (name: string) => Promise<SingleResponse<Category>>;
}): Promise<{ id: string | undefined; created: boolean }> {
  const cleanName = params.categoryName.trim();
  if (!cleanName) {
    return { id: undefined, created: false };
  }
  const match = params.categories.find(
    (c) => c.attributes.name.trim().toLowerCase() === cleanName.toLowerCase(),
  );
  if (match) {
    return { id: String(match.id), created: false };
  }
  const res = await params.createCategory(cleanName);
  return { id: String(res.data.id), created: true };
}
