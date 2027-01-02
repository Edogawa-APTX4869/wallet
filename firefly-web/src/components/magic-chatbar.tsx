"use client";

import { mergePayees } from "@/lib/payee-merge";
import { buildFinancialDigestSnapshot, buildMerchantMemoryMap, findPotentialDuplicate } from "@/lib/ai-financial-context";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePathname } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Camera,
  ClipboardPaste,
  FileText,
  RotateCcw,
  Mic,
  MicOff,
  Paperclip,
  Send,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import { api } from "@/lib/firefly/api";
import { companionFetch } from "@/lib/offline-sync";
import { makeOfflineTempId } from "@/lib/offline-store";
import {
  applyOptimisticTransactionCreate,
  applyOptimisticTransactionDelete,
  findCachedTransactionGroupById,
} from "@/lib/optimistic-transactions";
import { suppressNativeAutoLock } from "@/lib/native-wallet";
import type { NewSplit } from "@/lib/firefly/types";
import type {
  AiActionKind,
  AiProviderType,
  AttachmentPayload,
  ParsedTransactionDraft,
} from "@/lib/ai-ramble-parser";
import { ASSET_LIKE, useAccounts, usePrimaryCurrency } from "@/lib/hooks";
import { useOptionalUniversalFilter } from "@/lib/filter-context";
import {
  getMostFrequentCategories,
  loadRecentAccountIds,
  pushRecentAccountId,
  recordCategoryUsage,
  resolveDefaultAccountForList,
} from "@/lib/recent-selections";
import { buildBillPayload, validateBillForm } from "@/lib/bill-automation";
import {
  buildRecurrencePayload,
  resolveOrCreateAccountByName,
  resolveOrCreateCategoryId,
  validateRecurrenceForm,
} from "@/lib/recurrence-automation";
import { paddedBudgetLimitRange } from "@/lib/budget-periods";
import { cn, formatTime, isoDate, isoDateTimeWithOffset, isoTime, monthRange, normalizePathname, sumDecimal } from "@/lib/utils";
import {
  FullScreenAccountSelectView,
  FullScreenCategorySelectView,
} from "@/components/wallet-selection-views";
import { Badge, Button, Input, ModalSheet, Select } from "@/components/ui";
import { useToast } from "@/components/providers";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";

export interface ChatDraftItem extends ParsedTransactionDraft {
  id: string;
  saved?: boolean;
  savedTxId?: string;
  attachments?: AttachmentPayload[];
}

export interface MagicChatMessage {
  id: string;
  role: "user" | "assistant";
  text?: string;
  attachments?: AttachmentPayload[];
  engine?: string;
  drafts?: ChatDraftItem[];
  createdAt: string;
}

export interface AiStatusData {
  enabled: boolean;
  provider: AiProviderType;
  endpoint: string;
  model: string;
  hasApiKey: boolean;
  verified: boolean;
  verifiedAt: string | null;
}

export function useAiAssistantConfig() {
  return useQuery({
    queryKey: ["llm-config"],
    queryFn: async (): Promise<AiStatusData> => {
      try {
        const json = await companionFetch<{ data?: AiStatusData }>("/api/companion/ramble");
        if (json?.data) return json.data;
      } catch {
        /* ignore */
      }
      return {
        enabled: false,
        provider: "disabled",
        endpoint: "",
        model: "gemini-4-hydrogen",
        hasApiKey: false,
        verified: false,
        verifiedAt: null,
      };
    },
    staleTime: 30_000,
  });
}

const QUICK_PROMPTS = [
  "Coffee 2.400 BHD Starbucks #food",
  "Transfer 25 BHD from Dining Out to Groceries budget",
  "Add 50 BHD to Emergency Fund piggy",
  "What are my balances?",
];

const ACTION_BADGE: Record<AiActionKind, string> = {
  transaction: "Transaction",
  budget_transfer: "Budget Transfer",
  budget_adjust: "Budget Limit",
  piggy_bank: "Piggy Bank",
  bill: "New Bill",
  recurrence: "Recurring",
  category: "New Category",
  account: "New Account",
  merge_payee: "Merge Payee",
  exchange_rate: "Exchange Rate",
};

export const CHATBAR_MIN_WIDTH = 360;
export const CHATBAR_DEFAULT_WIDTH = 672;
export const CHATBAR_MAX_WIDTH = 1040;
export const CHATBAR_COLLAPSE_WIDTH = 280;
export const CHATBAR_SNAP_POINTS = [420, 540, 672, 840, 1040] as const;

export function computeChatbarDragWidth(params: {
  startWidth: number;
  startX: number;
  currentX: number;
  side: "left" | "right";
  maxWidth?: number;
}): number {
  const { startWidth, startX, currentX, side, maxWidth = CHATBAR_MAX_WIDTH } = params;
  const upperBound = Math.max(CHATBAR_MIN_WIDTH, maxWidth);
  // Centered dock (mx-auto): multiplying edge delta by 2 keeps the active edge locked 1:1 under the pointer.
  const signedDelta = side === "right" ? (currentX - startX) * 2 : (startX - currentX) * 2;
  const raw = startWidth + signedDelta;

  if (raw < CHATBAR_COLLAPSE_WIDTH) {
    const undershoot = CHATBAR_COLLAPSE_WIDTH - raw;
    return Math.max(220, CHATBAR_COLLAPSE_WIDTH - undershoot * 0.25);
  }
  if (raw > upperBound) {
    const overshoot = raw - upperBound;
    return Math.min(upperBound + 48, upperBound + overshoot * 0.2);
  }
  return raw;
}

export function settleChatbarWidth(params: {
  rawWidth: number;
  maxWidth?: number;
}): { collapsed: boolean; width: number } {
  const { rawWidth, maxWidth = CHATBAR_MAX_WIDTH } = params;
  const upperBound = Math.max(CHATBAR_MIN_WIDTH, maxWidth);
  if (rawWidth <= CHATBAR_COLLAPSE_WIDTH) {
    return { collapsed: true, width: CHATBAR_DEFAULT_WIDTH };
  }
  const clamped = Math.min(upperBound, Math.max(CHATBAR_MIN_WIDTH, Math.round(rawWidth)));
  let bestSnap = clamped;
  let bestDist = 19; // snap within 18px
  for (const snap of CHATBAR_SNAP_POINTS) {
    if (snap > upperBound) continue;
    const dist = Math.abs(clamped - snap);
    if (dist < bestDist) {
      bestDist = dist;
      bestSnap = snap;
    }
  }
  return { collapsed: false, width: bestSnap };
}

let sessionMessages: MagicChatMessage[] = [];

export function MagicChatPanel({
  mode = "dock",
  alwaysShow = false,
  isMinimized = false,
  isResizing = false,
  onClose,
}: {
  mode?: "dock" | "inline";
  alwaysShow?: boolean;
  isMinimized?: boolean;
  isResizing?: boolean;
  onClose?: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const filterCtx = useOptionalUniversalFilter();
  const accountsQ = useAccounts("all");
  const primaryQ = usePrimaryCurrency();
  const aiConfigQ = useAiAssistantConfig();
  const month = monthRange(0);

  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<AttachmentPayload[]>([]);
  const [listening, setListening] = useState(false);
  const [voiceLang, setVoiceLang] = useState<"auto" | "en-US" | "ar-SA">(() => {
    if (typeof window === "undefined") return "auto";
    const v = window.localStorage.getItem("wallet-ai-voice-lang");
    return v === "en-US" || v === "ar-SA" ? v : "auto";
  });
  const [expanded, setExpanded] = useState(mode === "inline");
  const isChatActive =
    mode === "inline" ||
    expanded ||
    listening ||
    input.trim().length > 0 ||
    attachments.length > 0;

  const categoriesQ = useQuery({
    queryKey: ["categories-list"],
    queryFn: () => api.categories(),
    enabled: isChatActive,
    staleTime: 5 * 60_000,
  });
  const paddedMonth = paddedBudgetLimitRange(month.start, month.end);
  const budgetsQ = useQuery({
    queryKey: ["budgets-list"],
    queryFn: () => api.budgets(month.start, month.end),
    enabled: isChatActive,
    staleTime: 5 * 60_000,
  });
  const budgetLimitsQ = useQuery({
    queryKey: ["budget-limits", paddedMonth.start, paddedMonth.end],
    queryFn: () => api.budgetLimits(paddedMonth.start, paddedMonth.end),
    enabled: isChatActive,
    staleTime: 60_000,
  });
  const piggyBanksQ = useQuery({
    queryKey: ["piggy-banks"],
    queryFn: api.piggyBanks,
    enabled: isChatActive,
    staleTime: 60_000,
  });
  const recentTxQ = useQuery({
    queryKey: ["ai-recent-tx", month.start, month.end],
    queryFn: () => api.transactionsInRange(month.start, month.end),
    staleTime: 2 * 60_000,
    enabled: Boolean(aiConfigQ.data?.enabled),
  });
  const ratesQ = useQuery({
    queryKey: ["rates", "all"],
    queryFn: () => api.exchangeRates(),
    staleTime: 5 * 60_000,
    enabled: Boolean(aiConfigQ.data?.enabled),
  });
  const billsQ = useQuery({
    queryKey: ["bills", month.start, month.end],
    queryFn: () => api.bills(month.start, month.end),
    enabled: isChatActive,
    staleTime: 60_000,
  });
  const tagsQ = useQuery({
    queryKey: ["tags-list"],
    queryFn: api.tags,
    enabled: isChatActive,
    staleTime: 5 * 60_000,
  });
  useEscapeDismiss(
    mode === "dock" && expanded,
    () => setExpanded(false),
    "magic-chat-dock",
    { hidesChrome: true },
  );
  const [pickerTarget, setPickerTarget] = useState<null | {
    msgId: string;
    draftId: string;
    kind: "account" | "dest-account" | "category";
    currentVal: string;
  }>(null);
  useEscapeDismiss(
    pickerTarget !== null,
    () => setPickerTarget(null),
    "magic-chat-picker",
    { hidesChrome: true },
  );
  const [messages, setMessages] = useState<MagicChatMessage[]>(() => sessionMessages);
  useEffect(() => {
    // Survive unmounts (e.g. closing the mobile sheet) so drafts are never lost.
    sessionMessages = messages.slice(-30);
  }, [messages]);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const msgSeqRef = useRef(0);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const recognitionRef = useRef<any>(null);

  const assetAccounts = (accountsQ.data ?? []).filter(
    (a) => ASSET_LIKE.has(a.attributes.type) && a.attributes.active !== false,
  );
  const defaultAssetId = resolveDefaultAccountForList(assetAccounts, {
    filterSelectedIds: filterCtx?.selectedAccountIds,
  });
  const defaultAsset = assetAccounts.find((a) => a.id === defaultAssetId) ?? assetAccounts[0];
  const defaultCurrency =
    primaryQ.data?.code || defaultAsset?.attributes.currency_code || "BHD";

  useEffect(() => {
    if (threadRef.current) {
      threadRef.current.scrollTop = threadRef.current.scrollHeight;
    }
  }, [messages, expanded]);

  useEffect(() => {
    if (mode !== "dock") return;
    function handleOpenEvent(e: Event) {
      const detail = (e as CustomEvent<{ prompt?: string }>).detail;
      setExpanded(true);
      if (detail?.prompt) setInput(detail.prompt);
      setTimeout(() => inputRef.current?.focus(), 60);
    }
    window.addEventListener("ff:open-magic-chat", handleOpenEvent);
    return () => window.removeEventListener("ff:open-magic-chat", handleOpenEvent);
  }, [mode]);

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    if (files.length === 0) return;

    const loaded: AttachmentPayload[] = [];
    for (const file of files) {
      if (file.size > 8 * 1024 * 1024) {
        toast(`${file.name} exceeds 8 MB`, "error");
        continue;
      }
      let dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("Failed to read file"));
        reader.readAsDataURL(file);
      });
      let mimeType = file.type || "application/octet-stream";
      if (mimeType.startsWith("image/") && typeof document !== "undefined") {
        try {
          dataUrl = await new Promise<string>((resolve) => {
            const img = new Image();
            img.onload = () => {
              const maxDim = 1600;
              if (img.width <= maxDim && img.height <= maxDim) {
                resolve(dataUrl);
                return;
              }
              const scale = Math.min(maxDim / img.width, maxDim / img.height);
              const canvas = document.createElement("canvas");
              canvas.width = Math.round(img.width * scale);
              canvas.height = Math.round(img.height * scale);
              const ctx2d = canvas.getContext("2d");
              if (!ctx2d) {
                resolve(dataUrl);
                return;
              }
              ctx2d.drawImage(img, 0, 0, canvas.width, canvas.height);
              mimeType = "image/jpeg";
              resolve(canvas.toDataURL("image/jpeg", 0.82));
            };
            img.onerror = () => resolve(dataUrl);
            img.src = dataUrl;
          });
        } catch {
          /* keep original dataUrl */
        }
      }
      loaded.push({
        name: file.name,
        mimeType,
        dataUrl,
      });
    }

    setAttachments((prev) => [...prev, ...loaded]);
    if (fileInputRef.current) fileInputRef.current.value = "";
    if (cameraInputRef.current) cameraInputRef.current.value = "";
  }

  const parseMut = useMutation({
    mutationFn: async (payload: { promptText: string; files: AttachmentPayload[] }) => {
      const budgetsList = budgetsQ.data ?? [];
      const limitsList = budgetLimitsQ.data ?? [];
      const inCurrentMonth = (l: { attributes: { start?: string; end?: string } }) => {
        const s = (l.attributes.start || month.start).slice(0, 10);
        const e = (l.attributes.end || month.end).slice(0, 10);
        return e >= month.start && s <= month.end;
      };
      const budgetDetails = budgetsList.map((b) => {
        const matching = limitsList.filter(
          (l) => l.attributes.budget_id === b.id && inCurrentMonth(l),
        );
        const limitVal =
          matching.length > 0
            ? sumDecimal(matching.map((l) => new Decimal(l.attributes.amount || 0)))
            : new Decimal(b.attributes.auto_budget_amount ?? 0);
        const spentVal = sumDecimal((b.attributes.spent ?? []).map((s) => new Decimal(s.sum).abs()));
        return {
          name: b.attributes.name,
          limit: limitVal.toString(),
          spent: spentVal.toString(),
          left: limitVal.minus(spentVal).toString(),
          currency: matching[0]?.attributes.currency_code || b.attributes.auto_budget_currency_code || defaultCurrency,
        };
      });

      void suppressNativeAutoLock();
      return companionFetch<{
        data: ParsedTransactionDraft[];
        reply?: string;
        engine: string;
      }>("/api/companion/ramble", {
        method: "POST",
        label: "AI Magic request",
        body: {
          text: payload.promptText,
          attachments: payload.files,
          today: isoDate(),
          defaultCurrency,
          defaultAccount: defaultAsset?.attributes.name ?? "",
          accounts: assetAccounts.map((a) => a.attributes.name),
          categories: (categoriesQ.data ?? []).map((c) => c.attributes.name),
          budgets: budgetsList.map((b) => b.attributes.name),
          tags: (tagsQ.data ?? []).map((t) => t.attributes.tag),
          accountDetails: assetAccounts.map((a) => ({
            name: a.attributes.name,
            currency: a.attributes.currency_code || defaultCurrency,
            balance: String(a.attributes.current_balance ?? "0"),
            type: a.attributes.type,
          })),
          budgetDetails,
          piggyDetails: (piggyBanksQ.data ?? []).map((p) => ({
            name: p.attributes.name,
            current: String(p.attributes.current_amount ?? "0"),
            target: String(p.attributes.target_amount ?? "0"),
            account: p.attributes.account_name ?? undefined,
            currency: p.attributes.currency_code ?? defaultCurrency,
          })),
          billDetails: (billsQ.data ?? []).map((b) => ({
            name: b.attributes.name,
            amount: String(b.attributes.amount_min || b.attributes.amount_max || "0"),
            freq: b.attributes.repeat_freq,
            currency: b.attributes.currency_code || defaultCurrency,
          })),
          merchantMemory: buildMerchantMemoryMap(recentTxQ.data ?? []),
          financialDigest: buildFinancialDigestSnapshot(recentTxQ.data ?? [], ratesQ.data ?? []),
          history: messages
            .filter((m) => m.text)
            .slice(-6)
            .map((m) => ({ role: m.role, text: m.text || "" })),
        },
      });
    },
    onSuccess: (res, payload) => {
      msgSeqRef.current += 1;
      const seq = msgSeqRef.current;
      const userMsg: MagicChatMessage = {
        id: `u-${seq}`,
        role: "user",
        text: payload.promptText || (payload.files.length > 0 ? `${payload.files.length} file(s)` : ""),
        attachments: payload.files,
        createdAt: formatTime(new Date()),
      };
      const draftsWithIds: ChatDraftItem[] = (res.data ?? []).map((d, idx) => ({
        ...d,
        action_type: d.action_type ?? "transaction",
        id: `d-${seq}-${idx}`,
        saved: false,
        attachments: payload.files,
      }));
      const assistantMsg: MagicChatMessage = {
        id: `a-${seq}`,
        role: "assistant",
        engine: res.engine,
        drafts: draftsWithIds,
        text:
          res.reply ||
          (draftsWithIds.length === 0
            ? "Could not match an action. Try e.g. 'Spent 3.500 BHD lunch' or 'What are my balances?'."
            : undefined),
        createdAt: formatTime(new Date()),
      };
      setMessages((prev) => [...prev, userMsg, assistantMsg]);
      setExpanded(true);
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  async function saveDraftToFirefly(d: ChatDraftItem) {
    const kind: AiActionKind = d.action_type ?? "transaction";

    if (kind === "budget_transfer") {
      const budgetsList = budgetsQ.data ?? [];
      const limitsList = budgetLimitsQ.data ?? [];
      const srcBudget = budgetsList.find(
        (b) => b.attributes.name.toLowerCase() === (d.source_name || "").toLowerCase(),
      );
      const dstBudget = budgetsList.find(
        (b) => b.attributes.name.toLowerCase() === (d.destination_name || d.budget_name || "").toLowerCase(),
      );
      if (!srcBudget || !dstBudget || srcBudget.id === dstBudget.id) {
        throw new Error("Choose valid source and destination budgets.");
      }
      const xfer = new Decimal(d.amount || 0);
      if (xfer.lte(0)) throw new Error("Enter a transfer amount greater than 0.");
      const srcLim = limitsList.find((l) => l.attributes.budget_id === srcBudget.id);
      const dstLim = limitsList.find((l) => l.attributes.budget_id === dstBudget.id);
      const curSrc = new Decimal(srcLim?.attributes.amount ?? 0);
      const curDst = new Decimal(dstLim?.attributes.amount ?? 0);
      const nextSrc = curSrc.minus(xfer);
      if (nextSrc.lt(0)) throw new Error("Transfer exceeds source budget limit.");
      const nextDst = curDst.plus(xfer);
      const curCode = d.currency_code || defaultCurrency;
      const note = `AI budget transfer: ${curCode} ${xfer.toString()} ${srcBudget.attributes.name} → ${dstBudget.attributes.name}`;

      if (nextSrc.eq(0) && srcLim) {
        await api.deleteBudgetLimit(srcBudget.id, srcLim.id);
      } else {
        await api.upsertBudgetLimit({
          budgetId: srcBudget.id,
          limitId: srcLim?.id,
          amount: nextSrc.toString(),
          start: (srcLim?.attributes.start || month.start).slice(0, 10),
          end: (srcLim?.attributes.end || month.end).slice(0, 10),
          currency_code: curCode,
          notes: note,
        });
      }
      await api.upsertBudgetLimit({
        budgetId: dstBudget.id,
        limitId: dstLim?.id,
        amount: nextDst.toString(),
        start: (dstLim?.attributes.start || month.start).slice(0, 10),
        end: (dstLim?.attributes.end || month.end).slice(0, 10),
        currency_code: curCode,
        notes: note,
      });
      return;
    }

    if (kind === "budget_adjust") {
      const targetName = (d.budget_name || d.description || "").trim();
      if (!targetName) throw new Error("Enter a budget name.");
      const val = new Decimal(d.amount || 0);
      if (val.lte(0)) throw new Error("Enter a valid budget amount.");
      const budgetsList = budgetsQ.data ?? [];
      const limitsList = budgetLimitsQ.data ?? [];
      let existing = budgetsList.find((b) => b.attributes.name.toLowerCase() === targetName.toLowerCase());
      if (!existing) {
        const created = await api.createBudget(targetName);
        existing = created.data;
      }
      const lim = limitsList.find((l) => l.attributes.budget_id === existing!.id);
      const cur = new Decimal(lim?.attributes.amount ?? 0);
      const modeAdj = d.adjust_mode ?? "set";
      const nextLim =
        modeAdj === "add" ? cur.plus(val) : modeAdj === "subtract" ? cur.minus(val) : val;
      if (nextLim.lt(0)) throw new Error("Budget limit cannot be negative.");
      if (nextLim.eq(0) && lim) {
        await api.deleteBudgetLimit(existing.id, lim.id);
      } else {
        await api.upsertBudgetLimit({
          budgetId: existing.id,
          limitId: lim?.id,
          amount: nextLim.toString(),
          start: (lim?.attributes.start || month.start).slice(0, 10),
          end: (lim?.attributes.end || month.end).slice(0, 10),
          currency_code: d.currency_code || defaultCurrency,
        });
      }
      return;
    }

    if (kind === "piggy_bank") {
      const targetName = (d.destination_name || d.description || "").trim();
      if (!targetName) throw new Error("Enter a piggy bank name.");
      const val = new Decimal(d.amount || 0);
      if (val.lte(0)) throw new Error("Enter a valid amount.");
      const existing = (piggyBanksQ.data ?? []).find(
        (p) => p.attributes.name.toLowerCase() === targetName.toLowerCase(),
      );
      if (existing && d.adjust_mode !== "create") {
        const sign = d.adjust_mode === "subtract" ? -1 : 1;
        const nextCur = Decimal.max(
          0,
          new Decimal(existing.attributes.current_amount || 0).plus(val.mul(sign)),
        );
        await api.updatePiggyBank(existing.id, {
          name: existing.attributes.name,
          account_id: existing.attributes.account_id,
          target_amount: existing.attributes.target_amount || "0",
          current_amount: nextCur.toFixed(existing.attributes.currency_decimal_places ?? 2),
          target_date: existing.attributes.target_date,
          notes: existing.attributes.notes,
        });
      } else {
        const acc =
          assetAccounts.find((a) => a.attributes.name.toLowerCase() === (d.source_name || "").toLowerCase()) ||
          defaultAsset;
        if (!acc) throw new Error("Choose an asset account for this piggy bank.");
        await api.createPiggyBank({
          name: targetName,
          account_id: acc.id,
          target_amount: val.toString(),
          current_amount: "0",
          target_date: d.target_date || undefined,
        });
      }
      return;
    }

    if (kind === "bill") {
      const billName = (d.bill_name || d.description || "").trim();
      const billFreq: "weekly" | "monthly" | "quarterly" | "half-year" | "yearly" =
        d.repeat_freq && d.repeat_freq !== "daily" ? d.repeat_freq : "monthly";
      const billInput = {
        name: billName,
        amountMin: d.amount,
        amountMax: d.amount,
        currencyCode: d.currency_code || defaultCurrency,
        date: d.date || isoDate(),
        endDate: "",
        extensionDate: "",
        repeatFreq: billFreq,
        skip: "0",
        active: true,
        notes: d.notes || "",
      };
      const billErr = validateBillForm(billInput);
      if (billErr) throw new Error(billErr);
      await api.createBill(buildBillPayload(billInput, "create"));
      return;
    }

    if (kind === "recurrence") {
      const matchedAcc =
        assetAccounts.find((a) => a.attributes.name.toLowerCase() === (d.source_name || "").toLowerCase()) ||
        defaultAsset;
      if (!matchedAcc) throw new Error("Choose an account.");
      const repType: "daily" | "weekly" | "monthly" | "yearly" =
        d.repeat_freq === "daily" || d.repeat_freq === "weekly" || d.repeat_freq === "yearly"
          ? d.repeat_freq
          : "monthly";
      const todayStr = isoDate();
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      const tomorrowStr = isoDate(tomorrow);
      const firstDate = d.date && d.date > todayStr ? d.date : tomorrowStr;

      const recType: "withdrawal" | "deposit" | "transfer" =
        d.type === "deposit" || d.type === "transfer" ? d.type : "withdrawal";
      const recTitle = d.description.trim() || "Recurring Payment";
      let resolvedSourceId = "";
      let resolvedDestId = "";

      if (recType === "deposit") {
        resolvedDestId = String(matchedAcc.id);
        const cp = await resolveOrCreateAccountByName({
          accounts: accountsQ.data ?? [],
          accountType: "revenue",
          selectedId: "",
          customName: d.source_name || recTitle,
          createAccount: (p) => api.createAccount(p),
        });
        resolvedSourceId = cp.id ?? "";
      } else if (recType === "transfer") {
        resolvedSourceId = String(matchedAcc.id);
        resolvedDestId = String(
          assetAccounts.find((a) => a.attributes.name.toLowerCase() === (d.destination_name || "").toLowerCase())?.id ||
            assetAccounts.find((a) => a.id !== matchedAcc.id)?.id ||
            "",
        );
      } else {
        resolvedSourceId = String(matchedAcc.id);
        const cp = await resolveOrCreateAccountByName({
          accounts: accountsQ.data ?? [],
          accountType: "expense",
          selectedId: "",
          customName: d.destination_name || recTitle,
          createAccount: (p) => api.createAccount(p),
        });
        resolvedDestId = cp.id ?? "";
      }

      const catRes = await resolveOrCreateCategoryId({
        categories: categoriesQ.data ?? [],
        categoryName: d.category_name || "",
        createCategory: (name) => api.createCategory(name),
      });

      const repMoment =
        repType === "daily"
          ? ""
          : repType === "yearly"
            ? firstDate
            : "1";

      const recInput = {
        title: recTitle,
        description: "",
        type: recType,
        firstDate,
        endMode: "forever" as const,
        repeatUntil: "",
        nrOfRepetitions: "",
        applyRules: true,
        active: true,
        notes: d.notes || "",
        repetitions: [{ type: repType, moment: repMoment, skip: 0, weekend: 1 as const }],
        txDescription: recTitle,
        amount: d.amount,
        currencyCode: d.currency_code || matchedAcc.attributes.currency_code || defaultCurrency,
        foreignCurrencyCode: "",
        foreignAmount: "",
        sourceId: resolvedSourceId,
        destinationId: resolvedDestId,
        categoryId: catRes.id ?? "",
        budgetId: "",
        piggyBankId: "",
        billId: "",
        tags: [],
      };
      const recErr = validateRecurrenceForm(recInput, "create", todayStr);
      if (recErr) throw new Error(recErr);
      await api.createRecurrence(buildRecurrencePayload(recInput, "create"));
      return;
    }

    if (kind === "merge_payee") {
      const all = accountsQ.data ?? [];
      const find = (n: string) =>
        all.find(
          (a) =>
            (a.attributes.type === "expense" || a.attributes.type === "revenue") &&
            a.attributes.name.toLowerCase() === n.trim().toLowerCase(),
        );
      const src = find(d.source_name || "");
      const dst = find(d.destination_name || "");
      if (!src || !dst) throw new Error("Both payees must already exist (check the names).");
      const ref = (a: typeof src) => ({ id: a.id, name: a.attributes.name, type: a.attributes.type });
      const r = await mergePayees(
        {
          allAccountTransactions: (id) => api.allAccountTransactions(id),
          updateTransaction: (id, splits, title, opts) => api.updateTransaction(id, splits, title, opts),
          deleteAccount: (id) => api.deleteAccount(id),
        },
        ref(src),
        ref(dst),
        { deleteSource: true },
      );
      if (r.failed > 0 || !r.complete) throw new Error(`Moved ${r.moved}, ${r.failed} failed; "${src.attributes.name}" kept.`);
      return;
    }

    if (kind === "exchange_rate") {
      const from = (d.source_name || d.currency_code || "").toUpperCase();
      const to = (d.destination_name || "").toUpperCase();
      if (!from || !to || from === to) throw new Error("Enter two different currency codes.");
      if (new Decimal(d.amount || 0).lte(0)) throw new Error("Enter a rate greater than zero.");
      await api.storeExchangeRate(from, to, d.amount, d.date || isoDate());
      return;
    }

    if (kind === "category") {
      const name = (d.category_name || d.description || "").trim();
      if (!name) throw new Error("Enter a category name.");
      await api.createCategory(name);
      return;
    }

    if (kind === "account") {
      const name = (d.source_name || d.description || "").trim();
      if (!name) throw new Error("Enter an account name.");
      const accType = d.account_type || "asset";
      const bal = Number(d.amount || 0);
      await api.createAccount({
        name,
        type: accType,
        currency_code: d.currency_code || defaultCurrency,
        ...(accType === "asset" ? { account_role: "defaultAsset" } : {}),
        ...(accType === "liability" ? { liability_type: "loan", liability_direction: "debit" } : {}),
        ...(bal > 0 ? { opening_balance: String(d.amount), opening_balance_date: d.date || isoDate() } : {}),
      });
      return;
    }

    // Default: standard Transaction
    const matchedAcc =
      assetAccounts.find((a) => a.attributes.name.toLowerCase() === (d.source_name || "").toLowerCase()) ||
      assetAccounts.find((a) => a.attributes.name.toLowerCase() === (d.destination_name || "").toLowerCase()) ||
      defaultAsset;

    const matchedBudget = d.budget_name
      ? (budgetsQ.data ?? []).find((b) => b.attributes.name.toLowerCase() === d.budget_name.toLowerCase())
      : undefined;
    const matchedBill = d.bill_name
      ? (billsQ.data ?? []).find((b) => b.attributes.name.toLowerCase() === d.bill_name!.toLowerCase())
      : undefined;

    const split: NewSplit = {
      type: d.type,
      date: d.date ? (d.date.includes("T") ? d.date : isoDateTimeWithOffset(d.date, isoTime())) : isoDateTimeWithOffset(isoDate(), isoTime()),
      amount: d.amount,
      currency_code: d.currency_code || defaultCurrency,
      description: d.description,
      category_name: d.type === "transfer" ? undefined : d.category_name || undefined,
      budget_id: d.type === "withdrawal" && matchedBudget ? matchedBudget.id : undefined,
      bill_id: d.type === "withdrawal" && matchedBill ? matchedBill.id : undefined,
      bill_name: d.type === "withdrawal" && !matchedBill && d.bill_name ? d.bill_name : undefined,
      foreign_amount: d.foreign_amount || undefined,
      foreign_currency_code: d.foreign_currency_code || undefined,
      tags: d.tags,
      notes: d.notes || undefined,
    };

    if (d.type === "withdrawal") {
      split.source_id = matchedAcc?.id;
      split.destination_name = d.destination_name || d.description;
    } else if (d.type === "deposit") {
      split.destination_id = matchedAcc?.id;
      split.source_name = d.source_name || d.description;
    } else {
      split.source_id = matchedAcc?.id;
      const destAcc =
        assetAccounts.find((a) => a.attributes.name.toLowerCase() === (d.destination_name || "").toLowerCase()) ||
        assetAccounts.find((a) => a.id !== matchedAcc?.id);
      split.destination_id = destAcc?.id;
    }

    const tempId = makeOfflineTempId("opt-tx");
    const optimistic = applyOptimisticTransactionCreate(qc, {
      tempId,
      splits: [split],
    });
    let createdGroup;
    try {
      createdGroup = await api.createTransaction([split]);
    } catch (err) {
      optimistic.rollback();
      throw err;
    }
    const queuedOffline = Boolean(
      (createdGroup as unknown as { __offlineQueued?: boolean })?.__offlineQueued,
    );
    if (!queuedOffline) {
      optimistic.reconcile(createdGroup.data);
    }
    if (matchedAcc?.id) pushRecentAccountId(matchedAcc.id);
    if (d.type !== "transfer" && d.category_name) recordCategoryUsage(d.category_name);
    const journalId =
      createdGroup.data.attributes.transactions?.[0]?.transaction_journal_id ||
      createdGroup.data.id;

    if (d.attachments && d.attachments.length > 0 && journalId) {
      for (const file of d.attachments) {
        await api.uploadTransactionAttachment(String(journalId), {
          name: file.name,
          type: file.mimeType,
          dataUrl: file.dataUrl,
        });
      }
    }
    return createdGroup.data.id;
  }

  const saveDraftsMut = useMutation({
    mutationFn: async ({ msgId, draftIds }: { msgId: string; draftIds: string[] }) => {
      const msg = messages.find((m) => m.id === msgId);
      if (!msg?.drafts) return { count: 0, txIds: {} as Record<string, string> };
      const targets = msg.drafts.filter((d) => draftIds.includes(d.id) && !d.saved);
      const txIds: Record<string, string> = {};
      for (const d of targets) {
        const txId = await saveDraftToFirefly(d);
        if (txId) txIds[d.id] = txId;
      }
      return { count: targets.length, txIds };
    },
    onSuccess: ({ count, txIds }, { msgId, draftIds }) => {
      if (count > 0) {
        toast(`Saved ${count} item${count === 1 ? "" : "s"}`);
      }
      setMessages((prev) =>
        prev.map((m) =>
          m.id !== msgId
            ? m
            : {
                ...m,
                drafts: m.drafts?.map((d) =>
                  draftIds.includes(d.id) ? { ...d, saved: true, savedTxId: txIds[d.id] } : d,
                ),
              },
        ),
      );
      for (const key of [
        "transactions",
        "ai-recent-tx",
        "accounts",
        "dashboard",
        "budgets",
        "budget-limits",
        "piggy-banks",
        "bills",
        "recurrences",
        "categories",
        "categories-list",
        "rates",
      ]) {
        qc.invalidateQueries({ queryKey: [key] });
      }
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const undoDraftMut = useMutation({
    mutationFn: async ({ txId }: { msgId: string; draftId: string; txId: string }) => {
      const cached = findCachedTransactionGroupById(qc, txId);
      const handle = cached ? applyOptimisticTransactionDelete(qc, cached) : null;
      try {
        await api.deleteTransaction(txId);
        handle?.settle();
      } catch (err) {
        handle?.rollback();
        throw err;
      }
    },
    onSuccess: (_res, { msgId, draftId }) => {
      toast("Transaction undone", "info");
      setMessages((prev) =>
        prev.map((m) =>
          m.id !== msgId
            ? m
            : {
                ...m,
                drafts: m.drafts?.map((d) =>
                  d.id === draftId ? { ...d, saved: false, savedTxId: undefined } : d,
                ),
              },
        ),
      );
      for (const key of ["transactions", "ai-recent-tx", "accounts", "dashboard", "budgets"]) {
        qc.invalidateQueries({ queryKey: [key] });
      }
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  function updateDraftField(msgId: string, draftId: string, patch: Partial<ChatDraftItem>) {
    setMessages((prev) =>
      prev.map((m) =>
        m.id !== msgId
          ? m
          : {
              ...m,
              drafts: m.drafts?.map((d) => (d.id === draftId ? { ...d, ...patch } : d)),
            },
      ),
    );
  }

  function removeDraft(msgId: string, draftId: string) {
    setMessages((prev) =>
      prev.map((m) =>
        m.id !== msgId
          ? m
          : {
              ...m,
              drafts: m.drafts?.filter((d) => d.id !== draftId),
            },
      ),
    );
  }

  function handleSend(e?: React.FormEvent, overrideText?: string) {
    e?.preventDefault();
    const textToSend = (overrideText ?? input).trim();
    const filesToSend = overrideText ? [] : attachments;
    if ((!textToSend && filesToSend.length === 0) || parseMut.isPending) return;
    if (!overrideText) {
      setInput("");
      setAttachments([]);
    }
    parseMut.mutate({ promptText: textToSend, files: filesToSend });
  }

  function toggleVoiceDictation() {
    if (listening && recognitionRef.current) {
      recognitionRef.current.stop();
      setListening(false);
      return;
    }

    const SpeechRecognition =
      (window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown }).SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;

    if (!SpeechRecognition) {
      toast("Voice dictation is not supported in this browser.", "error");
      return;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rec = new (SpeechRecognition as any)();
    recognitionRef.current = rec;
    rec.lang = voiceLang === "auto" ? (typeof navigator !== "undefined" && navigator.language) || "en-US" : voiceLang;
    rec.interimResults = true;
    rec.continuous = true;
    setListening(true);
    // Text typed before dictation started; interim speech is shown after it, never replacing it.
    let committed = input.trim();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rec.onresult = (event: any) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; ++i) {
        const chunk = event.results[i][0].transcript as string;
        if (event.results[i].isFinal) committed = `${committed} ${chunk}`.trim();
        else interim += chunk;
      }
      setInput(interim ? `${committed} ${interim}`.trim() : committed);
    };

    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    rec.start();
  }

  useEffect(() => {
    if (!input && inputRef.current) inputRef.current.style.height = "auto";
  }, [input]);

  const totalUnsavedDrafts = messages.reduce(
    (acc, m) => acc + (m.drafts?.filter((d) => !d.saved).length ?? 0),
    0,
  );

  const isVerifiedAndEnabled = Boolean(aiConfigQ.data?.enabled && aiConfigQ.data?.verified);
  if (!alwaysShow && !aiConfigQ.isLoading && !isVerifiedAndEnabled) {
    return null;
  }

  return (
    <div
      className={cn(
        "ai-chatbar-surface flex flex-col overflow-hidden rounded-2xl border bg-surface/95",
        mode === "dock"
          ? cn(
              "backdrop-blur-md",
              isResizing
                ? "border-primary/50 shadow-2xl ring-2 ring-primary/20"
                : expanded
                  ? "border-primary/35 shadow-2xl"
                  : "border-border shadow-xl",
            )
          : "border-border shadow-xs",
      )}
    >
      <div
        className={cn(
          mode === "dock"
            ? cn("ai-chatbar-drawer-grid", expanded && !isMinimized && "is-expanded")
            : "flex flex-col",
        )}
        aria-hidden={mode === "dock" && !expanded}
      >
        <div
          className={cn(
            "min-h-0 overflow-hidden flex flex-col",
            (expanded || mode === "inline") && "border-b border-border",
          )}
        >
          {mode === "dock" && (
            <div className="flex items-center justify-between gap-2 border-b border-border bg-surface-2/60 px-3 py-1.5">
              <div className="flex items-center gap-1.5">
                <span className="flex size-5 items-center justify-center rounded-md bg-primary text-primary-fg">
                  <Sparkles className="size-3" aria-hidden />
                </span>
                <span className="text-xs font-bold">AI Assistant</span>
                <Badge tone="success" className="text-[10px]">
                  {aiConfigQ.data?.provider === "gemini"
                    ? "Gemini"
                    : aiConfigQ.data?.provider === "openai-compatible"
                      ? "LLM"
                      : "Local"}
                </Badge>
                {totalUnsavedDrafts > 0 && (
                  <Badge tone="warning" className="text-[10px]">
                    {totalUnsavedDrafts} pending
                  </Badge>
                )}
              </div>

              <div className="flex items-center gap-1">
                {messages.length > 0 && (
                  <button
                    data-compact-control="true"
                    type="button"
                    onClick={() => setMessages([])}
                    className="rounded-md px-2 py-0.5 text-[11px] font-medium text-muted hover:bg-surface hover:text-fg"
                  >
                    Clear
                  </button>
                )}
                <button
                  data-compact-control="true"
                  type="button"
                  onClick={() => {
                    setExpanded(false);
                    onClose?.();
                  }}
                  aria-label="Minimize AI chat drawer"
                  className="rounded-md p-1 text-muted hover:bg-surface hover:text-fg"
                >
                  <ChevronDown className="size-4" aria-hidden />
                </button>
              </div>
            </div>
          )}

          {mode === "inline" && (messages.length > 0 || totalUnsavedDrafts > 0) && (
            <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-surface-2/40 px-3 py-1 text-xs">
              <div className="flex items-center gap-1.5">
                <Badge tone="success" className="text-[10px]">
                  {aiConfigQ.data?.provider === "gemini" ? "Gemini" : isVerifiedAndEnabled ? "Active" : "Smart Parser"}
                </Badge>
                {totalUnsavedDrafts > 0 && (
                  <Badge tone="warning" className="text-[10px]">
                    {totalUnsavedDrafts} pending
                  </Badge>
                )}
              </div>
              {messages.length > 0 && (
                <button
                  data-compact-control="true"
                  type="button"
                  onClick={() => setMessages([])}
                  className="rounded-md px-2 py-0.5 text-[11px] font-medium text-muted hover:bg-surface hover:text-fg"
                >
                  Clear
                </button>
              )}
            </div>
          )}

          <div
            ref={threadRef}
            className={cn(
              "flex flex-col gap-2.5 overflow-y-auto px-3 py-2.5",
              mode === "dock" ? "max-h-[55dvh] sm:max-h-96" : "max-h-[65dvh]",
            )}
          >
            {messages.length === 0 ? (
              <div className="flex flex-col gap-1.5 py-0.5">
                <span className="text-[11px] font-medium text-muted">Quick suggestions:</span>
                <div className="flex flex-wrap gap-1.5">
                  {QUICK_PROMPTS.map((sample, i) => (
                    <button
                      data-compact-control="true"
                      key={i}
                      type="button"
                      onClick={() => handleSend(undefined, sample)}
                      className="interactive-tap rounded-lg border border-border bg-surface-2/70 px-2 py-1 text-left text-[11px] text-fg transition hover:border-primary hover:bg-primary-soft/40 active:scale-[0.98]"
                    >
                      {sample}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((m) => {
                if (m.role === "user") {
                  return (
                    <div key={m.id} className="flex flex-col items-end">
                      <div className="max-w-[85%] rounded-2xl rounded-br-xs bg-primary px-3 py-1.5 text-xs font-medium text-primary-fg shadow-xs">
                        {m.text && <p>{m.text}</p>}
                        {m.attachments && m.attachments.length > 0 && (
                          <div className="mt-1 flex flex-wrap gap-1">
                            {m.attachments.map((att, idx) => (
                              <div key={idx} className="flex items-center gap-1 rounded bg-black/20 px-1.5 py-0.5 text-[11px]">
                                <FileText className="size-3" aria-hidden />
                                <span className="max-w-28 truncate">{att.name}</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                }

                const drafts = m.drafts ?? [];
                const unsaved = drafts.filter((d) => !d.saved);

                return (
                  <div
                    key={m.id}
                    className="flex flex-col gap-2 rounded-xl border border-border bg-surface-2/40 p-2.5"
                  >
                    {(drafts.length > 0 || m.engine) && (
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-semibold">
                            {drafts.length > 0
                              ? `${drafts.length} action${drafts.length === 1 ? "" : "s"}`
                              : "Answer"}
                          </span>
                          {m.engine && (
                            <Badge tone="primary" className="text-[10px]">
                              {m.engine === "gemini" ? "Gemini" : m.engine === "llm" ? "LLM" : "Smart"}
                            </Badge>
                          )}
                        </div>

                        {unsaved.length > 1 && (
                          <Button
                            size="sm"
                            onClick={() =>
                              saveDraftsMut.mutate({
                                msgId: m.id,
                                draftIds: unsaved.map((d) => d.id),
                              })
                            }
                            loading={saveDraftsMut.isPending}
                            className="h-6 px-2 text-[11px]"
                          >
                            <Check className="size-3" aria-hidden /> Save All ({unsaved.length})
                          </Button>
                        )}
                      </div>
                    )}

                    {m.text && <p className="text-xs text-fg leading-snug">{m.text}</p>}

                    {drafts.length > 0 && (
                      <div className="grid gap-2 sm:grid-cols-2">
                        {drafts.map((d) => {
                          const kind: AiActionKind = d.action_type ?? "transaction";
                          const isTx = kind === "transaction";
                          const allUnsavedIds = unsaved.map((u) => u.id);
                          const onDraftKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
                            if (
                              e.key !== "Enter" ||
                              e.nativeEvent.isComposing ||
                              d.saved ||
                              saveDraftsMut.isPending
                            ) {
                              return;
                            }
                            e.preventDefault();
                            e.stopPropagation();
                            if ((e.ctrlKey || e.metaKey) && allUnsavedIds.length > 0) {
                              saveDraftsMut.mutate({ msgId: m.id, draftIds: allUnsavedIds });
                            } else {
                              saveDraftsMut.mutate({ msgId: m.id, draftIds: [d.id] });
                            }
                          };
                          return (
                            <div
                              key={d.id}
                              className={cn(
                                "flex flex-col gap-1.5 rounded-xl border p-2 transition-colors",
                                d.saved
                                  ? "border-success/40 bg-success-soft/20 opacity-80"
                                  : "border-border bg-surface",
                              )}
                            >
                              {/* Row 1: Action/Type + Amount + Currency + Save/Trash */}
                              <div className="flex items-center justify-between gap-1">
                                {isTx ? (
                                  <Select
                                    value={d.type}
                                    disabled={d.saved}
                                    onChange={(e) =>
                                      updateDraftField(m.id, d.id, {
                                        type: e.target.value as ChatDraftItem["type"],
                                      })
                                    }
                                    className="h-7 w-24 px-1.5 text-base md:text-xs font-semibold"
                                    aria-label="Transaction type"
                                  >
                                    <option value="withdrawal">Expense</option>
                                    <option value="deposit">Income</option>
                                    <option value="transfer">Transfer</option>
                                  </Select>
                                ) : (
                                  <Badge tone="primary" className="text-[10px]">
                                    {ACTION_BADGE[kind]}
                                  </Badge>
                                )}

                                <div className="flex items-center gap-1">
                                  {kind !== "category" && (
                                    <>
                                      <Input
                                        inputMode="decimal"
                                        enterKeyHint="done"
                                        disabled={d.saved}
                                        value={d.amount}
                                        onChange={(e) =>
                                          updateDraftField(m.id, d.id, { amount: e.target.value })
                                        }
                                        onKeyDown={onDraftKeyDown}
                                        className="h-7 w-20 px-1.5 text-right font-mono text-base md:text-xs font-bold"
                                        aria-label="Amount"
                                      />
                                      <Input
                                        disabled={d.saved}
                                        value={d.currency_code}
                                        onChange={(e) =>
                                          updateDraftField(m.id, d.id, {
                                            currency_code: e.target.value.toUpperCase(),
                                          })
                                        }
                                        onKeyDown={onDraftKeyDown}
                                        autoComplete="off"
                                        autoCorrect="off"
                                        autoCapitalize="characters"
                                        spellCheck={false}
                                        className="h-7 w-12 px-1 text-center font-mono text-[11px] font-semibold uppercase"
                                        aria-label="Currency"
                                      />
                                    </>
                                  )}
                                  {d.saved ? (
                                    <div className="flex items-center gap-1">
                                      <Check className="size-4 text-success shrink-0" aria-label="Saved" />
                                      {d.savedTxId && (
                                        <button
                                          data-compact-control="true"
                                          type="button"
                                          disabled={undoDraftMut.isPending}
                                          onClick={() =>
                                            undoDraftMut.mutate({ msgId: m.id, draftId: d.id, txId: d.savedTxId! })
                                          }
                                          aria-label="Undo saved transaction"
                                          className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted hover:bg-surface-2 hover:text-danger"
                                        >
                                          <RotateCcw className="size-3" aria-hidden /> Undo
                                        </button>
                                      )}
                                    </div>
                                  ) : (
                                    <>
                                      <button
                                        data-compact-control="true"
                                        type="button"
                                        onClick={() => removeDraft(m.id, d.id)}
                                        aria-label="Remove draft"
                                        className="rounded p-1 text-muted hover:text-danger"
                                      >
                                        <Trash2 className="size-3.5" aria-hidden />
                                      </button>
                                      <Button
                                        size="sm"
                                        onClick={() =>
                                          saveDraftsMut.mutate({ msgId: m.id, draftIds: [d.id] })
                                        }
                                        loading={saveDraftsMut.isPending}
                                        className="h-7 px-2 text-xs"
                                      >
                                        Save
                                      </Button>
                                    </>
                                  )}
                                </div>
                              </div>

                              {/* Row 2: Title/Description + Date */}
                              <div className="flex items-center gap-1.5">
                                <Input
                                  disabled={d.saved}
                                  value={d.description}
                                  onChange={(e) =>
                                    updateDraftField(m.id, d.id, { description: e.target.value })
                                  }
                                  onKeyDown={onDraftKeyDown}
                                  placeholder="Description"
                                  autoCorrect="on"
                                  autoCapitalize="sentences"
                                  spellCheck={true}
                                  className="h-7 flex-1 px-2 text-base md:text-xs"
                                  aria-label="Description"
                                />
                                {isTx && (
                                  <Input
                                    type="date"
                                    disabled={d.saved}
                                    value={d.date}
                                    onChange={(e) =>
                                      updateDraftField(m.id, d.id, { date: e.target.value })
                                    }
                                    onKeyDown={onDraftKeyDown}
                                    className="h-7 w-32 px-1.5 text-base md:text-xs"
                                    aria-label="Date"
                                  />
                                )}
                              </div>

                              {/* Duplicate warning badge */}
                              {isTx && !d.saved && (() => {
                                const dup = findPotentialDuplicate(d, recentTxQ.data ?? []);
                                return dup ? (
                                  <p className="rounded-lg bg-warning-soft/50 px-2 py-1 text-[11px] text-warning">
                                    Possible duplicate of “{dup.description}” ({dup.amount} on {dup.date})
                                  </p>
                                ) : null;
                              })()}

                              {/* Tailored editable fields for non-transaction actions */}
                              {(kind === "merge_payee" || kind === "exchange_rate" || kind === "budget_transfer") && (
                                <div className="grid grid-cols-2 gap-1.5">
                                  <Input
                                    disabled={d.saved}
                                    value={d.source_name}
                                    onChange={(e) => updateDraftField(m.id, d.id, { source_name: e.target.value })}
                                    placeholder={kind === "exchange_rate" ? "From (e.g. USD)" : kind === "merge_payee" ? "Source payee" : "From budget"}
                                    autoCorrect={kind === "exchange_rate" ? "off" : "on"}
                                    autoCapitalize={kind === "exchange_rate" ? "characters" : undefined}
                                    spellCheck={kind !== "exchange_rate"}
                                    className="h-7 px-2 text-base md:text-xs"
                                    aria-label="Source"
                                  />
                                  <Input
                                    disabled={d.saved}
                                    value={d.destination_name}
                                    onChange={(e) => updateDraftField(m.id, d.id, { destination_name: e.target.value })}
                                    placeholder={kind === "exchange_rate" ? "To (e.g. BHD)" : kind === "merge_payee" ? "Target payee" : "To budget"}
                                    autoCorrect={kind === "exchange_rate" ? "off" : "on"}
                                    autoCapitalize={kind === "exchange_rate" ? "characters" : undefined}
                                    spellCheck={kind !== "exchange_rate"}
                                    className="h-7 px-2 text-base md:text-xs"
                                    aria-label="Target"
                                  />
                                </div>
                              )}
                              {(kind === "budget_adjust" || kind === "piggy_bank") && (
                                <div className="grid grid-cols-2 gap-1.5">
                                  <Input
                                    disabled={d.saved}
                                    value={kind === "budget_adjust" ? d.budget_name : d.destination_name}
                                    onChange={(e) =>
                                      updateDraftField(
                                        m.id,
                                        d.id,
                                        kind === "budget_adjust" ? { budget_name: e.target.value } : { destination_name: e.target.value },
                                      )
                                    }
                                    placeholder={kind === "budget_adjust" ? "Budget name" : "Piggy bank name"}
                                    className="h-7 px-2 text-base md:text-xs"
                                    aria-label="Target name"
                                  />
                                  <Select
                                    disabled={d.saved}
                                    value={d.adjust_mode || "set"}
                                    onChange={(e) =>
                                      updateDraftField(m.id, d.id, {
                                        adjust_mode: e.target.value as ChatDraftItem["adjust_mode"],
                                      })
                                    }
                                    className="h-7 px-1.5 text-base md:text-xs"
                                    aria-label="Adjustment mode"
                                  >
                                    <option value="set">Set</option>
                                    <option value="add">Add</option>
                                    <option value="subtract">Subtract</option>
                                    <option value="create">Create</option>
                                  </Select>
                                </div>
                              )}
                              {(kind === "bill" || kind === "recurrence") && (
                                <Select
                                  disabled={d.saved}
                                  value={d.repeat_freq || "monthly"}
                                  onChange={(e) =>
                                    updateDraftField(m.id, d.id, {
                                      repeat_freq: e.target.value as ChatDraftItem["repeat_freq"],
                                    })
                                  }
                                  className="h-7 px-1.5 text-base md:text-xs"
                                  aria-label="Repeat frequency"
                                >
                                  <option value="daily">Daily</option>
                                  <option value="weekly">Weekly</option>
                                  <option value="monthly">Monthly</option>
                                  <option value="quarterly">Quarterly</option>
                                  <option value="half-year">Half-year</option>
                                  <option value="yearly">Yearly</option>
                                </Select>
                              )}

                              {/* Row 3: Account / Dest Account / Category / Budget */}
                              {isTx && (
                                <div className="grid grid-cols-2 gap-1.5">
                                  <button
                                    data-compact-control="true"
                                    type="button"
                                    disabled={d.saved}
                                    onClick={() => {
                                      const matched = assetAccounts.find(
                                        (a) =>
                                          a.attributes.name.toLowerCase() ===
                                          (d.source_name || "").toLowerCase(),
                                      );
                                      setPickerTarget({
                                        msgId: m.id,
                                        draftId: d.id,
                                        kind: "account",
                                        currentVal: matched?.id || defaultAsset?.id || "",
                                      });
                                    }}
                                    className="flex h-7 items-center justify-between gap-1 rounded-lg border border-border bg-surface px-2 text-left text-xs text-fg disabled:opacity-60"
                                  >
                                    <span className="truncate">
                                      {d.source_name || defaultAsset?.attributes.name || "Account"}
                                    </span>
                                    <ChevronRight className="size-3 shrink-0 text-muted" aria-hidden />
                                  </button>

                                  {d.type === "transfer" ? (
                                    <button
                                      data-compact-control="true"
                                      type="button"
                                      disabled={d.saved}
                                      onClick={() => {
                                        const matched = assetAccounts.find(
                                          (a) =>
                                            a.attributes.name.toLowerCase() ===
                                            (d.destination_name || "").toLowerCase(),
                                        );
                                        setPickerTarget({
                                          msgId: m.id,
                                          draftId: d.id,
                                          kind: "dest-account",
                                          currentVal: matched?.id || "",
                                        });
                                      }}
                                      className="flex h-7 items-center justify-between gap-1 rounded-lg border border-border bg-surface px-2 text-left text-xs text-fg disabled:opacity-60"
                                    >
                                      <span className={cn("truncate", !d.destination_name && "text-muted")}>
                                        {d.destination_name || "To account"}
                                      </span>
                                      <ChevronRight className="size-3 shrink-0 text-muted" aria-hidden />
                                    </button>
                                  ) : (
                                    <button
                                      data-compact-control="true"
                                      type="button"
                                      disabled={d.saved}
                                      onClick={() =>
                                        setPickerTarget({
                                          msgId: m.id,
                                          draftId: d.id,
                                          kind: "category",
                                          currentVal: d.category_name,
                                        })
                                      }
                                      aria-label="Category"
                                      className="flex h-7 items-center justify-between gap-1 rounded-lg border border-border bg-surface px-2 text-left text-xs text-fg disabled:opacity-60"
                                    >
                                      <span className={cn("truncate", !d.category_name && "text-muted")}>
                                        {d.category_name
                                          ? d.category_name.replace(/\s*:\s*/g, " › ")
                                          : "Category"}
                                      </span>
                                      <ChevronRight className="size-3 shrink-0 text-muted" aria-hidden />
                                    </button>
                                  )}

                                  {d.type === "withdrawal" && (budgetsQ.data?.length ?? 0) > 0 && (
                                    <Select
                                      disabled={d.saved}
                                      value={d.budget_name || ""}
                                      onChange={(e) =>
                                        updateDraftField(m.id, d.id, { budget_name: e.target.value })
                                      }
                                      aria-label="Budget"
                                      className="col-span-2 h-7 rounded-lg px-2 text-base md:text-xs font-normal"
                                    >
                                      <option value="">No budget</option>
                                      {budgetsQ.data
                                        ?.filter((b) => b.attributes.active)
                                        .map((b) => (
                                          <option key={b.id} value={b.attributes.name}>
                                            {b.attributes.name}
                                          </option>
                                        ))}
                                    </Select>
                                  )}
                                </div>
                              )}

                              {/* Attachments indicator if present */}
                              {d.attachments && d.attachments.length > 0 && (
                                <div className="flex items-center gap-1 text-[11px] text-muted">
                                  <Paperclip className="size-3 text-primary" aria-hidden />
                                  <span>{d.attachments.length} attachment(s)</span>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {attachments.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-surface-2/50 px-2.5 py-1">
          {attachments.map((att, idx) => (
            <div
              key={idx}
              className="flex items-center gap-1 rounded-md border border-border bg-surface px-1.5 py-0.5 text-[11px]"
            >
              <FileText className="size-3 text-primary" aria-hidden />
              <span className="max-w-28 truncate">{att.name}</span>
              <button
                type="button"
                data-compact-control="true"
                onClick={() => setAttachments((list) => list.filter((_, i) => i !== idx))}
                aria-label={`Remove ${att.name}`}
                className="text-muted hover:text-danger"
              >
                <X className="size-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      <form
        onSubmit={(e) => handleSend(e)}
        className={cn(
          "ai-chatbar-controls flex items-end gap-1.5 whitespace-nowrap bg-surface px-2 py-1.5",
          mode === "dock" && (isMinimized ? "scale-[0.96] opacity-0" : "scale-100 opacity-100"),
        )}
      >
        {mode === "dock" && (
          <button
            data-compact-control="true"
            type="button"
            onClick={() => setExpanded((e) => !e)}
            aria-label={expanded ? "Collapse AI chat history" : "Expand AI chat history"}
            className={cn(
              "flex size-9 shrink-0 items-center justify-center rounded-xl border transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] active:scale-95",
              expanded
                ? "border-primary bg-primary-soft text-primary"
                : "border-border bg-surface-2 text-primary hover:border-primary",
            )}
          >
            {expanded ? <ChevronDown className="size-4 shrink-0" /> : <Wand2 className="size-4 shrink-0" />}
          </button>
        )}

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*,application/pdf"
          multiple
          onChange={handleFileSelect}
          className="hidden"
        />
        <button
          data-compact-control="true"
          type="button"
          onClick={() => fileInputRef.current?.click()}
          aria-label="Attach receipt image or PDF"
          className={cn(
            "flex size-9 shrink-0 items-center justify-center rounded-xl border transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] active:scale-95",
            attachments.length > 0
              ? "border-primary bg-primary-soft text-primary"
              : "border-border bg-surface-2 text-muted hover:border-primary hover:text-fg",
          )}
        >
          <Paperclip className="size-4 shrink-0" aria-hidden />
        </button>
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          onChange={handleFileSelect}
          className="hidden"
        />
        <button
          data-compact-control="true"
          type="button"
          onClick={() => cameraInputRef.current?.click()}
          aria-label="Take receipt photo"
          title="Take receipt photo"
          className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 text-muted transition-transform duration-200 hover:border-primary hover:text-fg active:scale-95"
        >
          <Camera className="size-4 shrink-0" aria-hidden />
        </button>

        <button
          data-compact-control="true"
          type="button"
          onClick={async () => {
            try {
              const clip = await navigator.clipboard.readText();
              if (clip.trim()) setInput((prev) => (prev ? `${prev}\n${clip.trim()}` : clip.trim()));
              else toast("Clipboard is empty.", "info");
            } catch {
              toast("Clipboard access was blocked. Long-press the box and paste instead.", "error");
            }
          }}
          aria-label="Paste from clipboard (bank SMS, message)"
          title="Paste bank SMS / clipboard"
          className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 text-muted transition-transform duration-200 hover:border-primary hover:text-fg active:scale-95"
        >
          <ClipboardPaste className="size-4 shrink-0" aria-hidden />
        </button>

        <button
          data-compact-control="true"
          type="button"
          onClick={() => {
            const next = voiceLang === "auto" ? "en-US" : voiceLang === "en-US" ? "ar-SA" : "auto";
            setVoiceLang(next);
            window.localStorage.setItem("wallet-ai-voice-lang", next);
            if (listening) recognitionRef.current?.stop();
          }}
          aria-label={`Voice language: ${voiceLang}`}
          title="Voice language (Auto / English / العربية)"
          className="flex h-9 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 px-1.5 text-[10px] font-bold uppercase text-muted hover:border-primary hover:text-fg"
        >
          {voiceLang === "auto" ? "Auto" : voiceLang === "en-US" ? "EN" : "AR"}
        </button>

        <div className="relative flex shrink-0 items-center justify-center">
          {listening && (
            <span className="animate-voice-ripple absolute inset-0 rounded-xl bg-danger" aria-hidden />
          )}
          <button
            data-compact-control="true"
            type="button"
            onClick={toggleVoiceDictation}
            aria-label={listening ? "Stop voice dictation" : "Start voice dictation"}
            className={cn(
              "relative z-10 flex size-9 shrink-0 items-center justify-center rounded-xl border transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] active:scale-95",
              listening
                ? "border-danger bg-danger text-white shadow-md"
                : "border-border bg-surface-2 text-muted hover:border-primary hover:text-fg",
            )}
          >
            {listening ? <MicOff className="size-4 shrink-0" /> : <Mic className="size-4 shrink-0" />}
          </button>
        </div>

        <textarea
          ref={inputRef}
          rows={1}
          value={input}
          onFocus={() => {
            if (mode === "dock" && messages.length > 0) setExpanded(true);
          }}
          onChange={(e) => {
            setInput(e.target.value);
            e.target.style.height = "auto";
            e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`;
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }}
          placeholder={listening ? "Listening…" : "Ask or command AI…"}
          aria-label="AI Magic Assistant chat input"
          autoCorrect="on"
          autoCapitalize="sentences"
          spellCheck={true}
          enterKeyHint="send"
          className="max-h-[120px] min-h-9 min-w-0 flex-1 resize-none rounded-xl border border-border bg-surface-2/60 px-2.5 py-1.5 text-base leading-5 text-fg placeholder:text-muted focus:border-primary focus:bg-surface focus:outline-none md:text-sm"
        />

        <Button
          type="submit"
          size="sm"
          loading={parseMut.isPending}
          disabled={!input.trim() && attachments.length === 0}
          className="h-9 shrink-0 whitespace-nowrap rounded-xl px-2.5 text-xs font-semibold"
        >
          <Send className="size-3.5 shrink-0" aria-hidden />
          <span className="hidden sm:inline">Send</span>
        </Button>

        {mode === "dock" && messages.length > 0 && !expanded && (
          <button
            data-compact-control="true"
            type="button"
            onClick={() => setExpanded(true)}
            className="flex h-9 shrink-0 items-center gap-1 whitespace-nowrap rounded-xl bg-primary-soft px-2 text-xs font-semibold text-primary"
          >
            <ChevronUp className="size-3.5 shrink-0" aria-hidden />
            <span>{totalUnsavedDrafts > 0 ? totalUnsavedDrafts : "Chat"}</span>
          </button>
        )}
      </form>

      {pickerTarget !== null &&
        typeof document !== "undefined" &&
        createPortal(
          <div className="fixed inset-0 z-[10000] flex flex-col overflow-hidden bg-surface animate-swipe-next">
            {pickerTarget.kind === "account" || pickerTarget.kind === "dest-account" ? (
              <FullScreenAccountSelectView
                title={pickerTarget.kind === "dest-account" ? "To account" : "Select account"}
                accounts={assetAccounts}
                selectedId={pickerTarget.currentVal || null}
                recentIds={loadRecentAccountIds()}
                onSelect={(accId) => {
                  const chosen = assetAccounts.find((a) => a.id === accId);
                  if (chosen) {
                    pushRecentAccountId(chosen.id);
                    updateDraftField(
                      pickerTarget.msgId,
                      pickerTarget.draftId,
                      pickerTarget.kind === "dest-account"
                        ? { destination_name: chosen.attributes.name }
                        : { source_name: chosen.attributes.name },
                    );
                  }
                  setPickerTarget(null);
                }}
                onBack={() => setPickerTarget(null)}
              />
            ) : (
              <FullScreenCategorySelectView
                categories={categoriesQ.data ?? []}
                selectedCategory={pickerTarget.currentVal}
                frequentCategories={getMostFrequentCategories(
                  (categoriesQ.data ?? []).map((c) => c.attributes.name),
                  8,
                )}
                onSelect={(catName) => {
                  if (catName) recordCategoryUsage(catName);
                  updateDraftField(pickerTarget.msgId, pickerTarget.draftId, {
                    category_name: catName,
                  });
                  setPickerTarget(null);
                }}
                onBack={() => setPickerTarget(null)}
              />
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

export function MagicChatbar({
  onOpenSheet,
}: {
  onOpenSheet?: () => void;
} = {}) {
  const pathname = normalizePathname(usePathname());
  const aiConfigQ = useAiAssistantConfig();
  const [minimized, setMinimized] = useState(true);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [fabOpen, setFabOpen] = useState(false);
  const [barWidth, setBarWidth] = useState<number>(CHATBAR_DEFAULT_WIDTH);
  const [isResizing, setIsResizing] = useState(false);
  const [activeHandle, setActiveHandle] = useState<"left" | "right" | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const dockOpen = Boolean(aiConfigQ.data?.enabled && aiConfigQ.data?.verified && !minimized);
    window.dispatchEvent(new CustomEvent("ff:chatbar-dock-change", { detail: { open: dockOpen } }));
    return () => {
      window.dispatchEvent(new CustomEvent("ff:chatbar-dock-change", { detail: { open: false } }));
    };
  }, [minimized, aiConfigQ.data?.enabled, aiConfigQ.data?.verified]);

  const dockRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    side: "left" | "right";
    startX: number;
    startWidth: number;
    liveWidth: number;
    maxWidth: number;
  } | null>(null);

  useEffect(() => {
    function onOpen() {
      if (typeof window !== "undefined" && window.innerWidth < 768) {
        setMobileSheetOpen(true);
      } else {
        setMinimized(false);
      }
    }
    function onSpeedDialChange(e: Event) {
      const detail = (e as CustomEvent<{ open?: boolean }>).detail;
      setFabOpen(Boolean(detail?.open));
    }
    window.addEventListener("ff:open-magic-chat", onOpen);
    window.addEventListener("ff:speed-dial-change", onSpeedDialChange);
    return () => {
      window.removeEventListener("ff:open-magic-chat", onOpen);
      window.removeEventListener("ff:speed-dial-change", onSpeedDialChange);
    };
  }, []);

  if (pathname === "/new") return null;
  if (!aiConfigQ.data?.enabled || !aiConfigQ.data?.verified) return null;

  const computeAvailableMaxWidth = () => {
    if (typeof window === "undefined") return CHATBAR_MAX_WIDTH;
    // Account for left sidebar (288px) + right FAB clearance (96px) + margin
    const avail = window.innerWidth - 404;
    return Math.min(CHATBAR_MAX_WIDTH, Math.max(CHATBAR_MIN_WIDTH, avail));
  };

  const handleResizePointerDown = (
    e: React.PointerEvent<HTMLDivElement>,
    side: "left" | "right",
  ) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    e.stopPropagation();

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if synthetic test event lacks setPointerCapture support
    }

    const measured = dockRef.current?.getBoundingClientRect().width;
    const startWidth = measured && measured > 0 ? measured : barWidth;
    const maxWidth = computeAvailableMaxWidth();

    dragStateRef.current = {
      pointerId: e.pointerId,
      side,
      startX: e.clientX,
      startWidth,
      liveWidth: startWidth,
      maxWidth,
    };

    if (dockRef.current) {
      dockRef.current.classList.add("is-resizing");
      dockRef.current.style.width = `${Math.round(startWidth)}px`;
    }
    setActiveHandle(side);
    setIsResizing(true);
  };

  const handleResizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragStateRef.current;
    if (!st || e.pointerId !== st.pointerId) return;

    const nextWidth = computeChatbarDragWidth({
      startWidth: st.startWidth,
      startX: st.startX,
      currentX: e.clientX,
      side: st.side,
      maxWidth: st.maxWidth,
    });
    st.liveWidth = nextWidth;

    if (dockRef.current) {
      dockRef.current.style.width = `${Math.round(nextWidth)}px`;
      const nearCollapse = nextWidth <= CHATBAR_COLLAPSE_WIDTH;
      dockRef.current.style.opacity = nearCollapse ? "0.72" : "1";
      dockRef.current.style.transform = nearCollapse
        ? "translate3d(0, 4px, 0) scale(0.97)"
        : "translate3d(0, 0, 0) scale(1)";
    }
  };

  const finishResize = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragStateRef.current;
    if (!st || e.pointerId !== st.pointerId) return;
    dragStateRef.current = null;

    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release errors
    }

    // Re-enable smooth spring transitions immediately before settling
    if (dockRef.current) {
      dockRef.current.classList.remove("is-resizing");
      dockRef.current.style.opacity = "";
      dockRef.current.style.transform = "";
    }
    setIsResizing(false);
    setActiveHandle(null);

    const settled = settleChatbarWidth({
      rawWidth: st.liveWidth,
      maxWidth: st.maxWidth,
    });

    if (settled.collapsed) {
      setMinimized(true);
      setBarWidth(CHATBAR_DEFAULT_WIDTH);
      if (dockRef.current) {
        dockRef.current.style.width = `${CHATBAR_DEFAULT_WIDTH}px`;
      }
    } else {
      setBarWidth(settled.width);
      if (dockRef.current) {
        dockRef.current.style.width = `${settled.width}px`;
      }
    }
  };

  const handleResetWidth = () => {
    const next = Math.min(CHATBAR_DEFAULT_WIDTH, computeAvailableMaxWidth());
    setBarWidth(next);
    if (dockRef.current) {
      dockRef.current.style.width = `${next}px`;
    }
  };

  const handleTriggerClick = () => {
    onOpenSheet?.();
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      setMobileSheetOpen(true);
    } else {
      setMinimized(false);
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent("ff:open-magic-chat"));
      }, 50);
    }
  };

  return (
    <>
      <ModalSheet
        open={mobileSheetOpen}
        title="AI Assistant"
        onClose={() => setMobileSheetOpen(false)}
        maxWidth="max-w-2xl"
      >
        <div className="p-1 sm:p-2">
          <MagicChatPanel mode="inline" onClose={() => setMobileSheetOpen(false)} />
        </div>
      </ModalSheet>

      <div
        data-ai-chatbar-pill="true"
        className={cn(
          "fixed right-4 bottom-[calc(8.625rem+env(safe-area-inset-bottom))] z-35 transition-all duration-150 md:right-8 md:bottom-[6.125rem]",
          !minimized && "md:pointer-events-none md:opacity-0 md:scale-95",
          fabOpen && "pointer-events-none opacity-0 scale-95",
          mobileSheetOpen && "hidden",
        )}
      >
        <button
          data-compact-control="true"
          type="button"
          onClick={handleTriggerClick}
          aria-label="Ask AI Assistant"
          className="ai-chatbar-pill flex items-center gap-1.5 sm:gap-2 rounded-full border border-primary/30 bg-surface/95 px-2.5 py-1.5 sm:px-3.5 sm:py-2 text-xs font-semibold text-primary shadow-lg backdrop-blur hover:scale-105 active:scale-95 hover:bg-primary-soft hover:shadow-xl"
        >
          <Sparkles className="size-3 sm:size-3.5 shrink-0" aria-hidden />
          <span className="whitespace-nowrap">Ask AI / Ramble</span>
          {sessionMessages.reduce((acc, m) => acc + (m.drafts?.filter((d) => !d.saved).length ?? 0), 0) > 0 && (
            <span className="inline-flex size-4 items-center justify-center rounded-full bg-primary text-[10px] font-bold text-white">
              {sessionMessages.reduce((acc, m) => acc + (m.drafts?.filter((d) => !d.saved).length ?? 0), 0)}
            </span>
          )}
        </button>
      </div>

      <div
        className={cn(
          "fixed inset-x-2.5 bottom-[calc(4.25rem+env(safe-area-inset-bottom))] z-35 hidden md:flex md:right-24 md:bottom-5 md:left-72 md:justify-center",
          minimized && "pointer-events-none",
        )}
        aria-hidden={minimized}
      >
        <div
          ref={dockRef}
          style={{ width: `${barWidth}px`, maxWidth: "100%" }}
          className={cn(
            "ai-chatbar-dock relative",
            isResizing && "is-resizing",
            minimized
              ? "pointer-events-none translate-y-2.5 scale-[0.96] opacity-0"
              : "translate-y-0 scale-100 opacity-100",
          )}
        >
          {/* Left tactile resize / pull handle */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize AI command bar from left edge"
            data-resize-handle="left"
            title="Drag to resize · Double-click to reset"
            onPointerDown={(e) => handleResizePointerDown(e, "left")}
            onPointerMove={handleResizePointerMove}
            onPointerUp={finishResize}
            onPointerCancel={finishResize}
            onDoubleClick={handleResetWidth}
            className="group/handle absolute inset-y-1.5 -left-3 z-20 flex w-4 cursor-ew-resize touch-none select-none items-center justify-center"
          >
            <span
              className={cn(
                "h-6 w-1 rounded-full transition-all duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]",
                activeHandle === "left"
                  ? "h-8 w-1.5 scale-y-110 bg-primary opacity-100 shadow-[0_0_8px_var(--primary)]"
                  : "bg-muted/35 opacity-0 group-hover/handle:h-7 group-hover/handle:bg-primary/70 group-hover/handle:opacity-100",
              )}
            />
          </div>

          {/* Right tactile resize / pull handle */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize AI command bar from right edge"
            data-resize-handle="right"
            title="Drag to resize · Double-click to reset"
            onPointerDown={(e) => handleResizePointerDown(e, "right")}
            onPointerMove={handleResizePointerMove}
            onPointerUp={finishResize}
            onPointerCancel={finishResize}
            onDoubleClick={handleResetWidth}
            className="group/handle absolute inset-y-1.5 -right-3 z-20 flex w-4 cursor-ew-resize touch-none select-none items-center justify-center"
          >
            <span
              className={cn(
                "h-6 w-1 rounded-full transition-all duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]",
                activeHandle === "right"
                  ? "h-8 w-1.5 scale-y-110 bg-primary opacity-100 shadow-[0_0_8px_var(--primary)]"
                  : "bg-muted/35 opacity-0 group-hover/handle:h-7 group-hover/handle:bg-primary/70 group-hover/handle:opacity-100",
              )}
            />
          </div>

          <button
            data-compact-control="true"
            type="button"
            onClick={() => setMinimized(true)}
            aria-label="Minimize AI chatbar to pill"
            title="Minimize chatbar"
            className="absolute -top-2.5 -right-2 z-20 flex size-5 items-center justify-center rounded-full border border-border bg-surface text-muted shadow-xs transition-transform duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:scale-110 hover:text-fg active:scale-95"
          >
            <X className="size-3" aria-hidden />
          </button>

          <MagicChatPanel mode="dock" isMinimized={minimized} isResizing={isResizing} />
        </div>
      </div>
    </>
  );
}
