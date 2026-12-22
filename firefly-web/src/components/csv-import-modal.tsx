"use client";

import { useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, FileSpreadsheet, Upload } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Account, Resource, TransactionGroup } from "@/lib/firefly/types";
import {
  buildCsvImportRows,
  inferCsvColumnMapping,
  parseCsvText,
  type CsvColumnMapping,
} from "@/lib/csv-import";
import { cn, formatMoney } from "@/lib/utils";
import { Badge, Button, Field, ModalSheet, Select } from "@/components/ui";
import { useToast } from "@/components/providers";

export interface CsvImportModalProps {
  open: boolean;
  onClose: () => void;
  accounts: Resource<Account>[];
  recentGroups: Resource<TransactionGroup>[];
  defaultAccountId?: string;
}

export function CsvImportModal({
  open,
  onClose,
  accounts,
  recentGroups,
  defaultAccountId,
}: CsvImportModalProps) {
  const qc = useQueryClient();
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [rawCsv, setRawCsv] = useState("");
  const [fileName, setFileName] = useState("");
  const [accountId, setAccountId] = useState(() => defaultAccountId || accounts[0]?.id || "");
  const [negateAmounts, setNegateAmounts] = useState(false);
  const [customMapping, setCustomMapping] = useState<CsvColumnMapping | null>(null);
  const [excludedRows, setExcludedRows] = useState<Set<number>>(() => new Set());
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  const effectiveAccountId = accountId || defaultAccountId || accounts[0]?.id || "";
  const selectedAccount = accounts.find((a) => String(a.id) === String(effectiveAccountId));
  const defaultCurrency = selectedAccount?.attributes.currency_code || "USD";
  const decimals = selectedAccount?.attributes.currency_decimal_places ?? 2;

  const parsed = useMemo(() => parseCsvText(rawCsv), [rawCsv]);
  const inferredMapping = useMemo(() => inferCsvColumnMapping(parsed.headers), [parsed.headers]);
  const mapping = customMapping ?? inferredMapping;

  const candidates = useMemo(() => {
    if (parsed.rows.length === 0 || !effectiveAccountId) return [];
    return buildCsvImportRows({
      rows: parsed.rows,
      mapping,
      accountId: effectiveAccountId,
      defaultCurrency,
      decimals,
      recentGroups,
      negateAmounts,
    });
  }, [parsed.rows, mapping, effectiveAccountId, defaultCurrency, decimals, recentGroups, negateAmounts]);

  // By default skip invalid rows and duplicate rows unless explicitly re-checked
  const selectedCandidates = useMemo(
    () =>
      candidates.filter((c) => {
        if (!c.split || c.error) return false;
        if (excludedRows.has(c.rowIndex)) return false;
        return true;
      }),
    [candidates, excludedRows],
  );

  const duplicateCount = candidates.filter((c) => c.isDuplicate).length;
  const errorCount = candidates.filter((c) => Boolean(c.error)).length;

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === "string" ? reader.result : "";
      setRawCsv(content);
      setCustomMapping(null);
      const nextParsed = parseCsvText(content);
      const nextMap = inferCsvColumnMapping(nextParsed.headers);
      const nextRows = buildCsvImportRows({
        rows: nextParsed.rows,
        mapping: nextMap,
        accountId: effectiveAccountId,
        defaultCurrency,
        decimals,
        recentGroups,
        negateAmounts,
      });
      // Pre-exclude flagged duplicates so users don't accidentally double-import
      setExcludedRows(new Set(nextRows.filter((r) => r.isDuplicate).map((r) => r.rowIndex)));
    };
    reader.readAsText(file);
  };

  const updateMapField = (key: keyof CsvColumnMapping, value: string) => {
    const idx = Number(value);
    setCustomMapping({ ...mapping, [key]: Number.isFinite(idx) ? idx : -1 });
  };

  const importMut = useMutation({
    mutationFn: async () => {
      if (selectedCandidates.length === 0) {
        throw new Error("No valid rows selected to import.");
      }
      setProgress({ done: 0, total: selectedCandidates.length });
      let imported = 0;
      for (const row of selectedCandidates) {
        if (!row.split) continue;
        await api.createTransaction([row.split]);
        imported++;
        setProgress({ done: imported, total: selectedCandidates.length });
      }
      return imported;
    },
    onSuccess: (count) => {
      toast(`Imported ${count} transaction${count === 1 ? "" : "s"}`, "success");
      qc.invalidateQueries({ queryKey: ["transactions"] });
      qc.invalidateQueries({ queryKey: ["accounts"] });
      qc.invalidateQueries({ queryKey: ["reports"] });
      setProgress(null);
      onClose();
    },
    onError: (err) => {
      setProgress(null);
      toast((err as Error).message || "CSV import failed", "error");
    },
  });

  const colOptions = (
    <>
      <option value="-1">— None —</option>
      {parsed.headers.map((h, i) => (
        <option key={`${h}-${i}`} value={String(i)}>
          {h || `Column ${i + 1}`}
        </option>
      ))}
    </>
  );

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      title={
        <div className="flex items-center gap-2">
          <FileSpreadsheet className="size-5 text-primary" aria-hidden />
          <span>Import Bank Statement CSV</span>
        </div>
      }
      subtitle="Auto-maps columns, flags duplicates, and imports directly into Firefly III"
    >
      <div className="flex flex-col gap-4">
        {/* Step 1: Target Account & File Upload / Paste */}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Target Account">
            {(id) => (
              <Select
                id={id}
                value={effectiveAccountId}
                onChange={(e) => setAccountId(e.target.value)}
              >
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.attributes.name} ({acc.attributes.currency_code})
                  </option>
                ))}
              </Select>
            )}
          </Field>

          <Field label="CSV File">
            {() => (
              <div className="flex items-center gap-2">
                <input
                  ref={fileRef}
                  type="file"
                  accept=".csv,text/csv,text/plain"
                  onChange={handleFileChange}
                  className="hidden"
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => fileRef.current?.click()}
                  className="w-full justify-center"
                >
                  <Upload className="size-4" aria-hidden />
                  <span className="truncate">{fileName || "Choose .csv file"}</span>
                </Button>
              </div>
            )}
          </Field>
        </div>

        {/* Optional quick paste area when no file chosen */}
        {!fileName && (
          <Field label="Or paste CSV text directly">
            {(id) => (
              <textarea
                id={id}
                rows={3}
                value={rawCsv}
                onChange={(e) => {
                  setRawCsv(e.target.value);
                  setCustomMapping(null);
                }}
                placeholder="date,description,amount,category&#10;2026-12-01,Coffee Shop,-4.50,Dining"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className="w-full rounded-xl border border-border bg-surface-2 px-3 py-2 font-mono text-base sm:text-xs text-fg focus:border-primary focus:outline-none"
              />
            )}
          </Field>
        )}

        {/* Step 2: Column Mapping */}
        {parsed.headers.length > 0 && (
          <div className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface-2/40 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-fg">
                Column Mapping ({parsed.rows.length} row{parsed.rows.length === 1 ? "" : "s"} found)
              </span>
              <label className="inline-flex items-center gap-1.5 text-xs text-muted cursor-pointer">
                <input
                  type="checkbox"
                  checked={negateAmounts}
                  onChange={(e) => setNegateAmounts(e.target.checked)}
                  className="size-3.5 accent-primary"
                />
                <span>Flip amount signs (+ = expense)</span>
              </label>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              <Field label="Date">
                {(id) => (
                  <Select id={id} value={String(mapping.dateCol)} onChange={(e) => updateMapField("dateCol", e.target.value)}>
                    {colOptions}
                  </Select>
                )}
              </Field>
              <Field label="Description">
                {(id) => (
                  <Select id={id} value={String(mapping.descriptionCol)} onChange={(e) => updateMapField("descriptionCol", e.target.value)}>
                    {colOptions}
                  </Select>
                )}
              </Field>
              <Field label="Amount (signed)">
                {(id) => (
                  <Select id={id} value={String(mapping.amountCol)} onChange={(e) => updateMapField("amountCol", e.target.value)}>
                    {colOptions}
                  </Select>
                )}
              </Field>
              <Field label="Debit (outflow)">
                {(id) => (
                  <Select id={id} value={String(mapping.debitCol)} onChange={(e) => updateMapField("debitCol", e.target.value)}>
                    {colOptions}
                  </Select>
                )}
              </Field>
              <Field label="Credit (inflow)">
                {(id) => (
                  <Select id={id} value={String(mapping.creditCol)} onChange={(e) => updateMapField("creditCol", e.target.value)}>
                    {colOptions}
                  </Select>
                )}
              </Field>
              <Field label="Category">
                {(id) => (
                  <Select id={id} value={String(mapping.categoryCol)} onChange={(e) => updateMapField("categoryCol", e.target.value)}>
                    {colOptions}
                  </Select>
                )}
              </Field>
            </div>
          </div>
        )}

        {/* Step 3: Preview Rows */}
        {candidates.length > 0 && (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Badge tone="primary">{selectedCandidates.length} ready to import</Badge>
              {duplicateCount > 0 && (
                <Badge tone="warning">
                  <AlertTriangle className="size-3" aria-hidden />
                  <span>{duplicateCount} possible duplicate{duplicateCount === 1 ? "" : "s"}</span>
                </Badge>
              )}
              {errorCount > 0 && <Badge tone="danger">{errorCount} invalid</Badge>}
            </div>

            <div className="max-h-56 overflow-y-auto divide-y divide-border rounded-xl border border-border">
              {candidates.slice(0, 60).map((row) => {
                const checked = Boolean(row.split) && !excludedRows.has(row.rowIndex);
                return (
                  <label
                    key={row.rowIndex}
                    className={cn(
                      "flex items-center justify-between gap-2 px-3 py-2 text-xs",
                      row.error ? "bg-danger-soft/20 opacity-65" : "hover:bg-surface-2/50 cursor-pointer",
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        disabled={!row.split}
                        checked={checked}
                        onChange={() =>
                          setExcludedRows((prev) => {
                            const next = new Set(prev);
                            if (next.has(row.rowIndex)) next.delete(row.rowIndex);
                            else next.add(row.rowIndex);
                            return next;
                          })
                        }
                        className="size-3.5 shrink-0 accent-primary"
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate font-semibold text-fg">{row.description}</span>
                          {row.isDuplicate && (
                            <Badge tone="warning" className="text-[10px] shrink-0">
                              Duplicate?
                            </Badge>
                          )}
                        </div>
                        <span className="block truncate text-[11px] text-muted">
                          {row.date}
                          {row.category ? ` · ${row.category}` : ""}
                          {row.error ? ` · ${row.error}` : ""}
                        </span>
                      </div>
                    </div>
                    <span
                      className={cn(
                        "shrink-0 font-mono font-bold",
                        row.type === "deposit" ? "text-success" : "text-danger",
                      )}
                    >
                      {row.type === "deposit" ? "+" : "-"}
                      {formatMoney(row.amount, row.currencyCode, decimals)}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        )}

        {progress && (
          <div className="flex items-center gap-2 rounded-xl border border-primary/30 bg-primary-soft/20 px-3 py-2 text-xs text-primary">
            <CheckCircle2 className="size-4 shrink-0" aria-hidden />
            <span>
              Importing {progress.done} / {progress.total} transactions…
            </span>
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="secondary" onClick={onClose} disabled={importMut.isPending}>
            Cancel
          </Button>
          <Button
            type="button"
            loading={importMut.isPending}
            disabled={selectedCandidates.length === 0}
            onClick={() => importMut.mutate()}
          >
            Import {selectedCandidates.length} Transaction{selectedCandidates.length === 1 ? "" : "s"}
          </Button>
        </div>
      </div>
    </ModalSheet>
  );
}
