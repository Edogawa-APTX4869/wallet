import Decimal from "decimal.js";
import type { NewSplit, Resource, TransactionGroup } from "@/lib/firefly/types";

export interface ParsedCsvData {
  headers: string[];
  rows: string[][];
  delimiter: "," | ";" | "\t";
}

/**
 * RFC-4180 compliant CSV parser supporting UTF-8 BOM stripping, quoted commas/newlines,
 * escaped quotes (`""`), and automatic `,` / `;` / `\t` delimiter detection.
 */
export function parseCsvText(rawText: string): ParsedCsvData {
  const text = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!text.trim()) return { headers: [], rows: [], delimiter: "," };

  // Detect delimiter from first non-empty line outside quotes
  const firstLine = text.split("\n").find((l) => l.trim().length > 0) ?? "";
  let inQuotes = false;
  let commas = 0;
  let semis = 0;
  let tabs = 0;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes) {
      if (ch === ",") commas++;
      else if (ch === ";") semis++;
      else if (ch === "\t") tabs++;
    }
  }
  const delimiter: "," | ";" | "\t" =
    tabs > commas && tabs > semis ? "\t" : semis > commas ? ";" : ",";

  const records: string[][] = [];
  let row: string[] = [];
  let cell = "";
  inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n") {
      row.push(cell.trim());
      cell = "";
      if (row.some((c) => c.length > 0)) records.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c.length > 0)) records.push(row);
  }

  if (records.length === 0) return { headers: [], rows: [], delimiter };
  const [headers, ...rows] = records;
  return { headers, rows, delimiter };
}

export interface CsvColumnMapping {
  dateCol: number;
  descriptionCol: number;
  amountCol: number; // -1 when using separate debit/credit columns
  debitCol: number;
  creditCol: number;
  payeeCol: number;
  categoryCol: number;
  notesCol: number;
  currencyCol: number;
}

/** Auto-infers column indices from common bank statement / spreadsheet CSV headers. */
export function inferCsvColumnMapping(headers: string[]): CsvColumnMapping {
  const norm = headers.map((h) => h.trim().toLowerCase());
  const find = (patterns: RegExp[]): number => {
    for (const p of patterns) {
      const idx = norm.findIndex((h) => p.test(h));
      if (idx >= 0) return idx;
    }
    return -1;
  };

  const dateCol = find([/^date$/, /trans.*date/, /post.*date/, /booking.*date/, /date/]);
  const descriptionCol = find([/^description$/, /memo/, /narrative/, /details/, /title/, /particulars/]);
  const debitCol = find([/^debit$/, /withdrawal/, /outflow/, /paid out/, /debit/]);
  const creditCol = find([/^credit$/, /deposit/, /inflow/, /paid in/, /credit/]);
  const amountCol =
    debitCol >= 0 || creditCol >= 0
      ? find([/^amount$/, /^value$/])
      : find([/^amount$/, /amount/, /value/, /sum/, /total/]);
  const payeeCol = find([/^payee$/, /merchant/, /counterparty/, /destination/, /vendor/, /beneficiary/, /name/]);
  const categoryCol = find([/^category$/, /category/]);
  const notesCol = find([/^notes?$/, /comment/, /reference/]);
  const currencyCol = find([/^currency$/, /curr/, /^ccy$/]);

  return {
    dateCol,
    descriptionCol: descriptionCol >= 0 ? descriptionCol : payeeCol,
    amountCol,
    debitCol,
    creditCol,
    payeeCol,
    categoryCol,
    notesCol,
    currencyCol,
  };
}

/** Normalizes common bank CSV date strings (`YYYY-MM-DD`, `YYYY/MM/DD`, `MM/DD/YYYY`, `DD/MM/YYYY`, `DD-MM-YYYY`) into `YYYY-MM-DD`. */
export function normalizeCsvDate(raw: string): string | null {
  const s = (raw || "").trim();
  if (!s) return null;

  // ISO prefix YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
  }

  // DD/MM/YYYY or MM/DD/YYYY or DD-MM-YYYY
  const slashMatch = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
  if (slashMatch) {
    const a = Number(slashMatch[1]);
    const b = Number(slashMatch[2]);
    let y = Number(slashMatch[3]);
    if (y < 100) y += 2000;
    let m: number;
    let d: number;
    if (a > 12 && b <= 12) {
      d = a;
      m = b;
    } else if (b > 12 && a <= 12) {
      m = a;
      d = b;
    } else {
      // Default to MM/DD/YYYY when both <= 12 (standard US/OFX CSV export)
      m = a;
      d = b;
    }
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
  }

  const parsed = Date.parse(s);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return null;
}

function parseCsvDecimal(raw: string): Decimal | null {
  const trimmed = (raw || "").trim();
  if (!trimmed) return null;
  const isAccountingNeg = /^\(.*\)$/.test(trimmed);
  let cleaned = trimmed.replace(/[()$\u20AC\u00A3\u00A5\s]/g, "").replace(/[A-Za-z]/g, "");
  // Handle European decimal comma (e.g. "1.234,56" or "12,50")
  if (/^-?\d{1,3}(\.\d{3})*,\d+$/.test(cleaned) || /^-?\d+,\d{1,3}$/.test(cleaned)) {
    cleaned = cleaned.replace(/\./g, "").replace(",", ".");
  } else {
    cleaned = cleaned.replace(/,/g, "");
  }
  if (!cleaned || cleaned === "-" || cleaned === "+") return null;
  try {
    const dec = new Decimal(cleaned);
    if (!dec.isFinite()) return null;
    return isAccountingNeg ? dec.abs().neg() : dec;
  } catch {
    return null;
  }
}

export interface CsvImportCandidate {
  rowIndex: number;
  date: string;
  type: "withdrawal" | "deposit";
  amount: string;
  currencyCode: string;
  description: string;
  payee: string;
  category: string;
  notes: string;
  isDuplicate: boolean;
  error: string | null;
  split: NewSplit | null;
}

/**
 * Converts parsed CSV rows into validated Firefly III `NewSplit` import candidates,
 * flagging likely duplicates against `recentGroups` (same account/amount within +/-2 days & matching text).
 */
export function buildCsvImportRows(params: {
  rows: string[][];
  mapping: CsvColumnMapping;
  accountId: string;
  defaultCurrency: string;
  decimals?: number;
  recentGroups?: Resource<TransactionGroup>[];
  negateAmounts?: boolean;
}): CsvImportCandidate[] {
  const {
    rows,
    mapping,
    accountId,
    defaultCurrency,
    decimals = 2,
    recentGroups = [],
    negateAmounts = false,
  } = params;

  const recentIndex: Array<{ dateMs: number; amount: Decimal; type: string; key: string }> = [];
  for (const g of recentGroups) {
    for (const s of g.attributes.transactions ?? []) {
      const ymd = (s.date || "").slice(0, 10);
      const ms = Date.parse(`${ymd}T00:00:00Z`);
      if (!Number.isFinite(ms)) continue;
      let amt: Decimal;
      try {
        amt = new Decimal(s.amount || 0).abs();
      } catch {
        continue;
      }
      recentIndex.push({
        dateMs: ms,
        amount: amt,
        type: s.type,
        key: `${(s.description || "").trim().toLowerCase()}|${(s.destination_name || s.source_name || "").trim().toLowerCase()}`,
      });
    }
  }

  const colVal = (row: string[], idx: number): string => (idx >= 0 && idx < row.length ? row[idx] : "");

  return rows.map((row, rowIndex) => {
    const rawDate = colVal(row, mapping.dateCol);
    const date = normalizeCsvDate(rawDate);
    const rawDesc = colVal(row, mapping.descriptionCol);
    const rawPayee = colVal(row, mapping.payeeCol);
    const description = rawDesc || rawPayee || `Imported row #${rowIndex + 1}`;
    const payee = rawPayee || rawDesc || "Imported Counterparty";
    const category = colVal(row, mapping.categoryCol);
    const notes = colVal(row, mapping.notesCol);
    const currencyCode = (colVal(row, mapping.currencyCol) || defaultCurrency).trim().toUpperCase();

    let signedAmount: Decimal | null = null;
    if (mapping.amountCol >= 0) {
      signedAmount = parseCsvDecimal(colVal(row, mapping.amountCol));
      if (signedAmount && negateAmounts) signedAmount = signedAmount.neg();
    } else {
      const debit = mapping.debitCol >= 0 ? parseCsvDecimal(colVal(row, mapping.debitCol)) : null;
      const credit = mapping.creditCol >= 0 ? parseCsvDecimal(colVal(row, mapping.creditCol)) : null;
      if (debit && !debit.isZero()) signedAmount = debit.abs().neg();
      else if (credit && !credit.isZero()) signedAmount = credit.abs();
    }

    if (!date) {
      return {
        rowIndex,
        date: rawDate,
        type: "withdrawal",
        amount: "0",
        currencyCode,
        description,
        payee,
        category,
        notes,
        isDuplicate: false,
        error: "Invalid or missing date",
        split: null,
      };
    }

    if (!signedAmount || signedAmount.isZero()) {
      return {
        rowIndex,
        date,
        type: "withdrawal",
        amount: "0",
        currencyCode,
        description,
        payee,
        category,
        notes,
        isDuplicate: false,
        error: "Zero or unreadable amount",
        split: null,
      };
    }

    const type: "withdrawal" | "deposit" = signedAmount.lt(0) ? "withdrawal" : "deposit";
    const absAmt = signedAmount.abs();
    const amountStr = absAmt.toFixed(decimals);

    const rowMs = Date.parse(`${date}T00:00:00Z`);
    const descLow = description.trim().toLowerCase();
    const payeeLow = payee.trim().toLowerCase();
    const isDuplicate = recentIndex.some((r) => {
      if (r.type !== type) return false;
      if (!r.amount.eq(absAmt)) return false;
      if (Math.abs(r.dateMs - rowMs) > 2 * 86_400_000) return false;
      return r.key.includes(descLow) || (payeeLow.length > 0 && r.key.includes(payeeLow));
    });

    const split: NewSplit =
      type === "withdrawal"
        ? {
            type: "withdrawal",
            date,
            amount: amountStr,
            description,
            currency_code: currencyCode,
            source_id: String(accountId),
            destination_name: payee,
            ...(category ? { category_name: category } : {}),
            ...(notes ? { notes } : {}),
          }
        : {
            type: "deposit",
            date,
            amount: amountStr,
            description,
            currency_code: currencyCode,
            source_name: payee,
            destination_id: String(accountId),
            ...(category ? { category_name: category } : {}),
            ...(notes ? { notes } : {}),
          };

    return {
      rowIndex,
      date,
      type,
      amount: amountStr,
      currencyCode,
      description,
      payee,
      category,
      notes,
      isDuplicate,
      error: null,
      split,
    };
  });
}
