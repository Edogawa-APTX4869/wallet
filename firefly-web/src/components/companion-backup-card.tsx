"use client";

import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Download, HardDriveDownload, ShieldCheck, Upload } from "lucide-react";
import type { DashboardPreferences } from "@/lib/dashboard-cards";
import {
  applyLocalCompanionBackup,
  collectLocalCompanionBackup,
  parseAndValidateCompanionBackup,
  type CompanionBackupPayload,
  type CompanionBackupSummary,
} from "@/lib/companion-backup";
import { companionFetch } from "@/lib/offline-sync";
import { downloadTextFile } from "@/lib/transaction-tools";
import { isoDate } from "@/lib/utils";
import { Badge, Button, Card, ModalSheet } from "@/components/ui";
import { useToast } from "@/components/providers";

export interface CompanionBackupCardProps {
  dashboardPrefs?: DashboardPreferences | null;
}

export function CompanionBackupCard({ dashboardPrefs }: CompanionBackupCardProps) {
  const qc = useQueryClient();
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [exporting, setExporting] = useState(false);
  const [pendingRestore, setPendingRestore] = useState<{
    payload: CompanionBackupPayload;
    summary: CompanionBackupSummary;
    fileName: string;
  } | null>(null);

  const handleExport = async () => {
    setExporting(true);
    try {
      let resourceMeta: Record<string, { icon?: string | null; color?: string | null }> = {};
      try {
        const res = await companionFetch<{
          data?: Record<string, { icon?: string | null; color?: string | null }>;
        }>("/api/companion/meta");
        if (res?.data && typeof res.data === "object") resourceMeta = res.data;
      } catch {
        // Fallback cleanly if meta endpoint is unavailable
      }

      const payload = collectLocalCompanionBackup({
        dashboardPrefs: dashboardPrefs ?? null,
        resourceMeta,
      });
      const json = JSON.stringify(payload, null, 2);
      downloadTextFile(
        `wallet-companion-backup-${isoDate()}.json`,
        json,
        "application/json;charset=utf-8",
      );
      toast("Companion settings backup exported", "success");
    } catch (err) {
      toast((err as Error).message || "Could not export backup", "error");
    } finally {
      setExporting(false);
    }
  };

  const handleFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : "";
      const parsed = parseAndValidateCompanionBackup(text);
      if (!parsed.ok) {
        toast(parsed.error, "error");
        return;
      }
      setPendingRestore({
        payload: parsed.payload,
        summary: parsed.summary,
        fileName: file.name,
      });
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  const restoreMut = useMutation({
    mutationFn: async (payload: CompanionBackupPayload) => {
      applyLocalCompanionBackup(payload);

      if (payload.dashboardPrefs) {
        await companionFetch("/api/companion/dashboard", {
          method: "PUT",
          body: {
            ...payload.dashboardPrefs,
            ...(payload.categoryBudgetMap && Object.keys(payload.categoryBudgetMap).length > 0
              ? { categoryBudgetMap: payload.categoryBudgetMap }
              : {}),
            ...(payload.liabilityCategories
              ? { liabilityCategories: payload.liabilityCategories }
              : {}),
          },
        });
      }

      if (payload.resourceMeta && Object.keys(payload.resourceMeta).length > 0) {
        for (const [compositeKey, meta] of Object.entries(payload.resourceMeta)) {
          const idx = compositeKey.indexOf(":");
          if (idx <= 0) continue;
          const entityType = compositeKey.slice(0, idx);
          const entityId = compositeKey.slice(idx + 1);
          if (!entityType || !entityId) continue;
          await companionFetch("/api/companion/meta", {
            method: "PUT",
            body: {
              entity_type: entityType,
              entity_id: entityId,
              icon: meta.icon ?? null,
              color: meta.color ?? null,
            },
          });
        }
      }
    },
    onSuccess: () => {
      toast("Companion preferences restored!", "success");
      setPendingRestore(null);
      qc.invalidateQueries({ queryKey: ["dashboard-prefs"] });
      qc.invalidateQueries({ queryKey: ["resource-meta"] });
    },
    onError: (err) => toast((err as Error).message || "Restore failed", "error"),
  });

  return (
    <Card id="backup" className="scroll-mt-20 flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <HardDriveDownload className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <h2 className="font-semibold">Companion Backup &amp; Restore</h2>
            <p className="text-xs text-muted">
              Transfer dashboard layout, custom icons/colors, saved filter views, split presets, and category→budget links across devices.
            </p>
          </div>
        </div>
        <Badge tone="success" className="shrink-0 text-[11px]">
          <ShieldCheck className="size-3" aria-hidden />
          <span>No secrets exported</span>
        </Badge>
      </div>

      <div className="grid grid-cols-2 gap-2 pt-1 sm:flex sm:flex-wrap sm:items-center">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="w-full sm:w-auto"
          loading={exporting}
          onClick={() => void handleExport()}
        >
          <Download className="size-4 shrink-0" aria-hidden />
          <span className="truncate">Export JSON</span>
        </Button>

        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          onChange={handleFileSelected}
          className="hidden"
        />
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="w-full sm:w-auto"
          onClick={() => fileRef.current?.click()}
        >
          <Upload className="size-4 shrink-0" aria-hidden />
          <span className="truncate">Restore JSON</span>
        </Button>
      </div>

      <ModalSheet
        open={pendingRestore !== null}
        onClose={() => setPendingRestore(null)}
        title="Restore Companion Preferences?"
        subtitle={pendingRestore ? `Loaded from ${pendingRestore.fileName}` : undefined}
      >
        {pendingRestore && (
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="rounded-xl border border-border bg-surface-2/50 p-2.5">
                <span className="text-muted block">Dashboard Cards</span>
                <span className="font-mono text-sm font-bold text-fg">
                  {pendingRestore.summary.cardCount}
                </span>
              </div>
              <div className="rounded-xl border border-border bg-surface-2/50 p-2.5">
                <span className="text-muted block">Custom Icons / Colors</span>
                <span className="font-mono text-sm font-bold text-fg">
                  {pendingRestore.summary.iconMetaCount}
                </span>
              </div>
              <div className="rounded-xl border border-border bg-surface-2/50 p-2.5">
                <span className="text-muted block">Saved Views &amp; Presets</span>
                <span className="font-mono text-sm font-bold text-fg">
                  {pendingRestore.summary.savedViewCount} views · {pendingRestore.summary.splitPresetCount} splits
                </span>
              </div>
              <div className="rounded-xl border border-border bg-surface-2/50 p-2.5">
                <span className="text-muted block">Category → Budget Links</span>
                <span className="font-mono text-sm font-bold text-fg">
                  {pendingRestore.summary.categoryBudgetLinkCount}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2 rounded-xl border border-primary/25 bg-primary-soft/20 px-3 py-2 text-xs text-fg">
              <CheckCircle2 className="size-4 shrink-0 text-primary" aria-hidden />
              <span>
                Your Firefly III transactions, server connection, and API tokens are not affected.
              </span>
            </div>

            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setPendingRestore(null)}>
                Cancel
              </Button>
              <Button
                type="button"
                loading={restoreMut.isPending}
                onClick={() => restoreMut.mutate(pendingRestore.payload)}
              >
                Restore Preferences
              </Button>
            </div>
          </div>
        )}
      </ModalSheet>
    </Card>
  );
}
