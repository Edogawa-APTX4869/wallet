"use client";

import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { GitMerge } from "lucide-react";
import { api } from "@/lib/firefly/api";
import type { Account, Resource } from "@/lib/firefly/types";
import { canMergePayees, detectSimilarPayeeClusters, mergePayees } from "@/lib/payee-merge";
import { Button, Field, ModalSheet, Select } from "@/components/ui";
import { useToast } from "@/components/providers";

export function MergePayeesModal({
  open,
  onClose,
  accounts,
  initialSourceId,
  onMerged,
}: {
  open: boolean;
  onClose: () => void;
  accounts: Array<Pick<Resource<Account>, "id" | "attributes">>;
  initialSourceId?: string;
  onMerged?: (targetId: string, sourceDeleted: boolean) => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const payees = useMemo(
    () =>
      accounts
        .filter((a) => a.attributes.type === "expense" || a.attributes.type === "revenue")
        .map((a) => ({ id: a.id, name: a.attributes.name, type: a.attributes.type }))
        .sort((x, y) => x.name.localeCompare(y.name)),
    [accounts],
  );
  const [sourceId, setSourceId] = useState(initialSourceId ?? "");
  const [targetId, setTargetId] = useState("");
  const [deleteSource, setDeleteSource] = useState(true);
  const [progress, setProgress] = useState("");

  const source = payees.find((p) => p.id === sourceId);
  const targets = payees.filter((p) => p.id !== sourceId && (!source || p.type === source.type));
  const target = payees.find((p) => p.id === targetId);
  const clusters = useMemo(() => detectSimilarPayeeClusters(accounts).slice(0, 5), [accounts]);
  const check = source && target ? canMergePayees(source, target) : { ok: false };

  const mergeMut = useMutation({
    mutationFn: async () => {
      if (!source || !target) throw new Error("Choose a source and a target.");
      return mergePayees(
        {
          allAccountTransactions: (id) => api.allAccountTransactions(id),
          updateTransaction: (id, splits, title, opts) => api.updateTransaction(id, splits, title, opts),
          deleteAccount: (id) => api.deleteAccount(id),
        },
        source,
        target,
        { deleteSource, onProgress: (d, t) => setProgress(`Moving transactions… ${d}/${t}`) },
      );
    },
    onSuccess: (r) => {
      setProgress("");
      if (r.failed > 0 || !r.complete) {
        toast(
          `Moved ${r.moved} split(s); ${r.failed} failed${r.complete ? "" : " and the list was truncated"}. "${source?.name}" was kept.`,
          "error",
        );
      } else {
        toast(`Moved ${r.moved} transaction split(s) to ${target?.name}${r.deletedSource ? " and removed " + source?.name : ""}`);
      }
      for (const key of ["accounts", "transactions", "dashboard", "reports", "account-ledger"]) {
        qc.invalidateQueries({ queryKey: [key] });
      }
      onMerged?.(target!.id, r.deletedSource);
      onClose();
    },
    onError: (e) => {
      setProgress("");
      toast((e as Error).message, "error");
    },
  });

  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      title="Merge payees"
      subtitle="Move every transaction from one merchant/payer to another."
    >
      <div className="flex flex-col gap-4">
        {clusters.length > 0 && !sourceId && (
          <div className="flex flex-col gap-1.5 rounded-xl bg-surface-2 p-3 text-xs">
            <p className="font-semibold">Possible duplicates</p>
            {clusters.map((c) => (
              <button
                key={c[0].id}
                type="button"
                data-compact-control="true"
                className="text-left text-primary hover:underline"
                onClick={() => {
                  setSourceId(c[1].id);
                  setTargetId(c[0].id);
                }}
              >
                {c.map((p) => p.name).join(" · ")}
              </button>
            ))}
          </div>
        )}
        <Field label="Merge (will be emptied)">
          {(id) => (
            <Select
              id={id}
              value={sourceId}
              onChange={(e) => {
                setSourceId(e.target.value);
                setTargetId("");
              }}
            >
              <option value="">Select payee…</option>
              {payees.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.type === "expense" ? "merchant" : "payer"})
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Into (keeps all transactions)">
          {(id) => (
            <Select id={id} value={targetId} onChange={(e) => setTargetId(e.target.value)} disabled={!source}>
              <option value="">Select target…</option>
              {targets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <label className="flex items-center gap-2 text-xs text-muted">
          <input type="checkbox" checked={deleteSource} onChange={(e) => setDeleteSource(e.target.checked)} />
          Delete “{source?.name ?? "source"}” afterwards (only if every transaction moved successfully)
        </label>
        <p className="text-xs text-muted">
          Rules and webhooks are skipped during the merge so existing rules cannot revert it.
        </p>
        {progress && <p className="text-xs text-primary">{progress}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!check.ok} loading={mergeMut.isPending} onClick={() => mergeMut.mutate()}>
            <GitMerge className="size-4" aria-hidden /> Merge
          </Button>
        </div>
      </div>
    </ModalSheet>
  );
}
