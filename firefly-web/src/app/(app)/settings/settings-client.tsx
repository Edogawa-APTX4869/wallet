"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CategoryCascadeSelect } from "@/components/category-cascade";
import Decimal from "decimal.js";
import {
  Check,
  ArrowLeftRight,
  Coins,
  Search,
  ExternalLink,
  Eye,
  EyeOff,
  Fingerprint,
  Lock,
  LogOut,
  Monitor,
  Moon,
  Pencil,
  Plus,
  Server,
  ShieldCheck,
  Sliders,
  Star,
  Sun,
  Trash2,
  Wand2,
  Webhook as WebhookIcon,
  X,
} from "lucide-react";
import { api } from "@/lib/firefly/api";
import {
  isPrivacyDefaultOn,
  isPrivacyMode,
  setPrivacyDefaultOn,
  subscribePrivacyMode,
  togglePrivacyMode,
} from "@/lib/privacy-mode";
import { setUiDensity, useUiDensity } from "@/lib/ui-density";
import { companionFetch, resetAllOfflineData, syncOfflineQueue, useOfflineSync } from "@/lib/offline-sync";
import {
  checkNativeBiometric,
  disconnectWalletSession,
  getWalletSessionStatus,
  isNativeStandalone,
  lockNativeApp,
  setNativeBiometricEnabled,
  verifyNativeBiometric,
} from "@/lib/native-wallet";
import type { Currency } from "@/lib/firefly/types";
import type { AiProviderType } from "@/lib/ai-ramble-parser";
import { DEFAULT_GEMINI_MODEL, GEMINI_MODEL_OPTIONS, normalizeGeminiModel } from "@/lib/ai-ramble-client";
import type { DashboardPreferences } from "@/lib/dashboard-cards";
import {
  resolveLiabilityCategory,
  saveLocalLiabilityCategoryPrefs,
  type LiabilityCategoryPrefs,
} from "@/lib/liability-actions";
import {
  resolveEffectiveCategoryBudgetMap,
  sanitizeCategoryBudgetMap,
  saveLocalCategoryBudgetMap,
} from "@/lib/category-budget-links";
import { formatRate } from "@/lib/fx/resolve";
import {
  filterCurrencies,
  getEnabledCurrencies,
  latestRateToPrimary,
  planAddCurrency,
  rateFrom,
  ratePreview,
  rateTo,
  sortAndFilterRates,
  sortCurrencies,
  swapPair,
} from "@/lib/currency-settings";
import { qk, useCurrencies, usePrimaryCurrency } from "@/lib/hooks";
import { cn, formatDate, formatDateTime, isoDate, monthRange, parseAmount } from "@/lib/utils";
import {
  Badge,
  Button,
  Card,
  CardTitle,
  EmptyState,
  ErrorBox,
  Field,
  Input,
  PageHeader,
  Select,
  Skeleton,
} from "@/components/ui";
import { useToast } from "@/components/providers";
import { ConfirmSheet } from "@/components/action-sheets";
import { useTheme } from "@/components/theme-provider";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";
import { CompanionBackupCard } from "@/components/companion-backup-card";

const CONFIG_LABELS: Record<string, { label: string; desc: string }> = {
  "configuration.enable_exchange_rates": {
    label: "Enable Exchange Rates",
    desc: "Allow Firefly III to store and convert foreign currency rates.",
  },
  "configuration.enable_external_rates": {
    label: "Enable External Exchange Rates",
    desc: "Allow Firefly III to download exchange rates from external providers.",
  },
  "configuration.use_running_balance": {
    label: "Calculate Running Balances",
    desc: "Calculate and return running balances on account registers.",
  },
  "configuration.allow_webhooks": {
    label: "Allow Outgoing Webhooks",
    desc: "Let Firefly III send HTTP webhooks when transactions or budgets change.",
  },
  "configuration.enable_batch_processing": {
    label: "Enable Batch Processing",
    desc: "Allow batch rule & webhook processing.",
  },
  "configuration.single_user_mode": {
    label: "Single User Mode",
    desc: "Prevent new user registrations on this Firefly III instance.",
  },
};

export function SettingsClient() {
  const router = useRouter();
  const qc = useQueryClient();
  const toast = useToast();

  const { theme, resolvedTheme, setTheme, systemTheme } = useTheme();
  const isSystemDark = (systemTheme ?? (resolvedTheme === "dark" ? "dark" : "light")) === "dark";

  const sessionQ = useQuery({
    queryKey: ["session"],
    queryFn: getWalletSessionStatus,
  });

  const isNativeApp = useSyncExternalStore(
    () => () => {},
    isNativeStandalone,
    () => false,
  );
  const [bioAvailable, setBioAvailable] = useState(false);
  const [bioEnabled, setBioEnabled] = useState(true);
  const [biometryType, setBiometryType] = useState("fingerprint");
  const [bioBusy, setBioBusy] = useState(false);

  useEffect(() => {
    if (!isNativeApp) return;
    let active = true;
    void checkNativeBiometric().then((info) => {
      if (!active) return;
      setBioAvailable(info.available);
      setBioEnabled(info.biometricEnabled);
      setBiometryType(info.biometryType || "fingerprint");
    });
    return () => {
      active = false;
    };
  }, [isNativeApp]);
  const aboutQ = useQuery({ queryKey: ["about"], queryFn: api.about });
  const userQ = useQuery({ queryKey: ["about-user"], queryFn: api.user });
  const primaryQ = usePrimaryCurrency();
  const currenciesQ = useCurrencies();
  const configQ = useQuery({ queryKey: ["configuration"], queryFn: api.configuration });
  const webhooksQ = useQuery({ queryKey: ["webhooks"], queryFn: api.webhooks });
  const categoriesQ = useQuery({
    queryKey: ["categories-list"],
    queryFn: () => api.categories(),
    staleTime: 5 * 60_000,
  });
  const currentMonthRange = monthRange(0);
  const budgetsQ = useQuery({
    queryKey: ["budgets-list"],
    queryFn: () => api.budgets(currentMonthRange.start, currentMonthRange.end),
    staleTime: 5 * 60_000,
  });
  const dashboardPrefsQ = useQuery({
    queryKey: ["dashboard-prefs"],
    queryFn: async () => {
      try {
        const json = await companionFetch<{ data?: DashboardPreferences }>("/api/companion/dashboard");
        return json.data ?? null;
      } catch {
        return null;
      }
    },
    staleTime: 60_000,
  });

  const [giveCatDraft, setGiveCatDraft] = useState<string | null>(null);
  const [takeCatDraft, setTakeCatDraft] = useState<string | null>(null);
  const [payCatDraft, setPayCatDraft] = useState<string | null>(null);
  const [collectCatDraft, setCollectCatDraft] = useState<string | null>(null);
  const [linkCatDraft, setLinkCatDraft] = useState("");
  const [linkBudgetDraft, setLinkBudgetDraft] = useState("");

  const effectiveCategoryBudgetMap = resolveEffectiveCategoryBudgetMap(
    dashboardPrefsQ.data?.categoryBudgetMap,
  );

  const saveCategoryBudgetMapMut = useMutation({
    mutationFn: async (nextMap: Record<string, string>) => {
      const clean = sanitizeCategoryBudgetMap(nextMap);
      saveLocalCategoryBudgetMap(clean);
      try {
        await companionFetch("/api/companion/dashboard", {
          method: "PUT",
          label: "Save category-budget links",
          body: { categoryBudgetMap: clean },
        });
      } catch {
        // LocalStorage fallback already saved for offline / standalone APK mode
      }
      return clean;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["dashboard-prefs"] });
      toast("Category auto-fill links updated");
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const effectiveGiveCat =
    giveCatDraft ??
    resolveLiabilityCategory({
      action: "give",
      prefs: dashboardPrefsQ.data?.liabilityCategories,
      categories: categoriesQ.data,
    });

  const effectiveTakeCat =
    takeCatDraft ??
    resolveLiabilityCategory({
      action: "take",
      prefs: dashboardPrefsQ.data?.liabilityCategories,
      categories: categoriesQ.data,
    });

  const effectivePayCat =
    payCatDraft ??
    resolveLiabilityCategory({
      action: "pay",
      prefs: dashboardPrefsQ.data?.liabilityCategories,
      categories: categoriesQ.data,
    });

  const effectiveCollectCat =
    collectCatDraft ??
    resolveLiabilityCategory({
      action: "collect",
      prefs: dashboardPrefsQ.data?.liabilityCategories,
      categories: categoriesQ.data,
    });

  const buildNextLiabilityPrefs = (): LiabilityCategoryPrefs => {
    const giveCategory = effectiveGiveCat.trim() || "Loan (Owed to me)";
    const takeCategory = effectiveTakeCat.trim() || "Loan";
    const payCategory = effectivePayCat.trim() || "Loan";
    const collectCategory = effectiveCollectCat.trim() || "Loan (Owed to me)";
    return {
      giveCategory,
      takeCategory,
      payCategory,
      collectCategory,
      owedToMeCategory: collectCategory || giveCategory,
      iOweCategory: payCategory || takeCategory,
    };
  };

  const saveLiabilityCatsMut = useMutation({
    mutationFn: async (nextPrefs: LiabilityCategoryPrefs) => {
      saveLocalLiabilityCategoryPrefs(nextPrefs);
      try {
        await companionFetch("/api/companion/dashboard", {
          method: "PUT",
          label: "Save liability category mapping",
          body: { liabilityCategories: nextPrefs },
        });
      } catch {
        // LocalStorage fallback already saved for offline / standalone APK mode
      }
      return nextPrefs;
    },
    onSuccess: (saved) => {
      setGiveCatDraft(saved.giveCategory ?? saved.owedToMeCategory);
      setTakeCatDraft(saved.takeCategory ?? saved.iOweCategory);
      setPayCatDraft(saved.payCategory ?? saved.iOweCategory);
      setCollectCatDraft(saved.collectCategory ?? saved.owedToMeCategory);
      qc.invalidateQueries({ queryKey: ["dashboard-prefs"] });
      toast("Liability category mapping saved");
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const enabledCodesKey = (currenciesQ.data ?? [])
    .filter((c) => c.attributes.enabled !== false)
    .map((c) => c.attributes.code)
    .sort()
    .join(",");
  const ratesQ = useQuery({
    queryKey: ["rates", "all", enabledCodesKey, primaryQ.data?.code ?? ""],
    queryFn: () => api.exchangeRates(enabledCodesKey ? enabledCodesKey.split(",") : [], primaryQ.data?.code ?? ""),
    enabled: !currenciesQ.isLoading,
  });
  const [rateToDelete, setRateToDelete] = useState<{ id: string; label: string } | null>(null);
  const [curSearch, setCurSearch] = useState("");
  const [curShowAll, setCurShowAll] = useState(false);
  const [showAddCurrency, setShowAddCurrency] = useState(false);
  const [showAddRate, setShowAddRate] = useState(false);
  const [showAddWebhook, setShowAddWebhook] = useState(false);
  const [rateFilter, setRateFilter] = useState<string | null>(null);
  const [alsoInverse, setAlsoInverse] = useState(false);
  const [selectedFromCode, setFromCode] = useState("");
  const [selectedToCode, setToCode] = useState("");
  const [rateInput, setRateInput] = useState("");
  const [rateDate, setRateDate] = useState(isoDate());

  const enabledCurrencies = getEnabledCurrencies(currenciesQ.data, primaryQ.data?.code);
  const fromCode = selectedFromCode || primaryQ.data?.code || enabledCurrencies[0]?.attributes.code || "";
  const toCode =
    selectedToCode ||
    enabledCurrencies.find((c) => c.attributes.code !== fromCode)?.attributes.code ||
    enabledCurrencies[0]?.attributes.code ||
    "";

  const invalidateFx = () => {
    for (const key of ["rates", "resolved-rate", "rates-to-primary", "dashboard", "reports", "budgets", "summary"]) {
      qc.invalidateQueries({ queryKey: [key] });
    }
  };

  const shownRates = sortAndFilterRates([...(ratesQ.data ?? [])], rateFilter);

  const addRateMut = useMutation({
    mutationFn: async () => {
      if (!fromCode || !toCode) throw new Error("Choose both currencies.");
      if (fromCode === toCode) throw new Error("Source and target currencies must differ.");
      const parsed = parseAmount(rateInput);
      if (!parsed || new Decimal(parsed).lte(0)) throw new Error("Enter a rate greater than zero.");
      const res = await api.storeExchangeRate(fromCode, toCode, parsed, rateDate);
      if (alsoInverse) {
        const inv = swapPair(fromCode, toCode, parsed).rate;
        if (inv) await api.storeExchangeRate(toCode, fromCode, inv, rateDate);
      }
      return res;
    },
    onSuccess: () => {
      toast(`Saved rate 1 ${fromCode} = ${rateInput} ${toCode}${alsoInverse ? " (+ inverse)" : ""}`);
      setRateInput("");
      setShowAddRate(false);
      invalidateFx();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const delRateMut = useMutation({
    mutationFn: (id: string) => api.deleteExchangeRate(id),
    onSuccess: () => {
      toast("Exchange rate deleted", "info");
      invalidateFx();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  // --- Currency Management ---
  const [newCurCode, setNewCurCode] = useState("");
  const [newCurName, setNewCurName] = useState("");
  const [newCurSymbol, setNewCurSymbol] = useState("");
  const [newCurDecimals, setNewCurDecimals] = useState("2");
  const [editingCur, setEditingCur] = useState<string | null>(null);
  useEscapeDismiss(editingCur !== null, () => setEditingCur(null), "settings-currency-edit");
  const [editDecimals, setEditDecimals] = useState("2");
  const [editSymbol, setEditSymbol] = useState("");
  const [editName, setEditName] = useState("");

  const totalEnabled = (currenciesQ.data ?? []).filter((c) => c.attributes.enabled !== false).length;
  const visibleCurrencies = sortCurrencies(
    filterCurrencies(currenciesQ.data ?? [], curSearch, !curShowAll),
    primaryQ.data?.code,
  );

  const jumpToRate = (code: string) => {
    const primary = primaryQ.data?.code ?? "";
    if (primary && code !== primary) {
      setFromCode(code);
      setToCode(primary);
    } else if (primary) {
      setFromCode(primary);
      setToCode("");
    }
    setRateFilter(code);
    setRateInput("");
    setShowAddRate(true);
    document.getElementById("rates")?.scrollIntoView({ behavior: "smooth", block: "start" });
    window.setTimeout(() => document.getElementById("rate-input")?.focus(), 450);
  };

  const addCurMut = useMutation({
    mutationFn: async () => {
      const code = newCurCode.trim().toUpperCase();
      const body = {
        code,
        name: newCurName.trim(),
        symbol: newCurSymbol.trim(),
        decimal_places: Math.max(0, Math.min(8, Number(newCurDecimals) || 2)),
        enabled: true,
      };
      const plan = planAddCurrency(currenciesQ.data ?? [], code);
      if (plan.kind === "exists") throw new Error(`${code} is already enabled.`);
      if (plan.kind === "enable") {
        await api.updateCurrency(code, body);
        return api.enableCurrency(code);
      }
      return api.createCurrency(body);
    },
    onSuccess: (res) => {
      toast(`Currency ${res?.data?.attributes?.code ?? newCurCode} ready`);
      setNewCurCode("");
      setNewCurName("");
      setNewCurSymbol("");
      setNewCurDecimals("2");
      setShowAddCurrency(false);
      qc.invalidateQueries({ queryKey: qk.currencies });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const updateCurMut = useMutation({
    mutationFn: (c: { code: string; name: string; symbol: string; decimal_places: number }) =>
      api.updateCurrency(c.code, {
        code: c.code,
        name: c.name,
        symbol: c.symbol,
        decimal_places: c.decimal_places,
      }),
    onSuccess: (res) => {
      toast(`Updated ${res.data.attributes.code} (${res.data.attributes.decimal_places} decimal places)`);
      setEditingCur(null);
      qc.invalidateQueries({ queryKey: qk.currencies });
      qc.invalidateQueries({ queryKey: qk.primary });
      qc.invalidateQueries({ queryKey: ["accounts"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const toggleCurMut = useMutation({
    mutationFn: (c: { code: string; enabled: boolean }) =>
      c.enabled ? api.enableCurrency(c.code) : api.disableCurrency(c.code),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: qk.currencies });
      invalidateFx();
      toast("Currency status updated");
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const defaultCurMut = useMutation({
    mutationFn: (code: string) => api.defaultCurrency(code),
    onSuccess: (_res, code) => {
      toast(`${code} set as primary currency`);
      qc.invalidateQueries({ queryKey: qk.currencies });
      qc.invalidateQueries({ queryKey: qk.primary });
      qc.invalidateQueries({ queryKey: ["accounts"] });
      invalidateFx();
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  // --- Server Configuration ---
  const configMut = useMutation({
    mutationFn: (p: { title: string; value: boolean | string }) => api.updateConfiguration(p.title, p.value),
    onSuccess: () => {
      toast("Server configuration updated");
      qc.invalidateQueries({ queryKey: ["configuration"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  // --- Webhooks ---
  const [whTitle, setWhTitle] = useState("");
  const [whUrl, setWhUrl] = useState("");
  const [whTrigger, setWhTrigger] = useState("STORE_TRANSACTION");
  const [whResponse, setWhResponse] = useState("TRANSACTIONS");

  const createWhMut = useMutation({
    mutationFn: () =>
      api.createWebhook({
        title: whTitle.trim(),
        url: whUrl.trim(),
        trigger: whTrigger,
        response: whResponse,
        delivery: "JSON",
        active: true,
      }),
    onSuccess: () => {
      toast("Webhook created");
      setWhTitle("");
      setWhUrl("");
      setShowAddWebhook(false);
      qc.invalidateQueries({ queryKey: ["webhooks"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const delWhMut = useMutation({
    mutationFn: (id: string) => api.deleteWebhook(id),
    onSuccess: () => {
      toast("Webhook deleted", "info");
      qc.invalidateQueries({ queryKey: ["webhooks"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  // --- AI Assistant ("Ramble") Configuration ---
  const llmConfigQ = useQuery({
    queryKey: ["llm-config"],
    queryFn: async () => {
      try {
        const json = await companionFetch<{
          data?: {
            enabled: boolean;
            provider: AiProviderType;
            endpoint: string;
            model: string;
            hasApiKey: boolean;
            verified: boolean;
            verifiedAt: string | null;
          };
        }>("/api/companion/ramble");
        if (json?.data) return json.data;
      } catch {
        /* ignore */
      }
      return {
        enabled: false,
        provider: "disabled" as AiProviderType,
        endpoint: "",
        model: DEFAULT_GEMINI_MODEL,
        hasApiKey: false,
        verified: false,
        verifiedAt: null as string | null,
      };
    },
  });
  const [llmProvider, setLlmProvider] = useState<AiProviderType | "">("");
  const [llmEndpoint, setLlmEndpoint] = useState("");
  const [llmModel, setLlmModel] = useState("");
  const [llmKey, setLlmKey] = useState("");

  const activeProvider: AiProviderType =
    (llmProvider as AiProviderType) || llmConfigQ.data?.provider || "gemini";

  const saveLlmMut = useMutation({
    mutationFn: async () => {
      return companionFetch("/api/companion/ramble", {
        method: "PUT",
        label: "Save AI assistant settings",
        body: {
          enabled: activeProvider !== "disabled",
          provider: activeProvider,
          endpoint: llmEndpoint || llmConfigQ.data?.endpoint || "",
          model:
            llmModel ||
            llmConfigQ.data?.model ||
            (activeProvider === "gemini" ? DEFAULT_GEMINI_MODEL : "gpt-4o-mini"),
          ...(llmKey ? { apiKey: llmKey } : {}),
        },
      });
    },
    onSuccess: () => {
      toast(
        activeProvider === "disabled"
          ? "AI Magic Chatbar disabled and hidden."
          : "AI connection verified! The fast-access Magic Chatbar is now active.",
      );
      setLlmKey("");
      qc.invalidateQueries({ queryKey: ["llm-config"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  function startEditCurrency(c: { id: string; attributes: Currency }) {
    setEditingCur(c.attributes.code);
    setEditDecimals(String(c.attributes.decimal_places ?? 2));
    setEditSymbol(c.attributes.symbol);
    setEditName(c.attributes.name);
  }

  async function disconnect() {
    await resetAllOfflineData();
    await disconnectWalletSession();
    qc.clear();
    router.replace("/login");
  }

  async function toggleBiometricLock(nextVal: boolean) {
    if (!isNativeApp) return;
    setBioBusy(true);
    try {
      if (bioAvailable) {
        const res = await verifyNativeBiometric({
          title: nextVal ? "Enable Fingerprint Lock" : "Disable Fingerprint Lock",
          subtitle: nextVal
            ? "Verify your fingerprint to turn on Wallet biometric lock"
            : "Verify your fingerprint to turn off Wallet biometric lock",
        });
        if (!res.verified) {
          toast(res.message || "Fingerprint verification cancelled.", "error");
          return;
        }
      }
      const saved = await setNativeBiometricEnabled(nextVal);
      setBioEnabled(saved);
      void qc.invalidateQueries({ queryKey: ["session"] });
      toast(
        saved
          ? "Fingerprint verification enabled on login & app open."
          : "Biometric lock disabled.",
      );
    } finally {
      setBioBusy(false);
    }
  }

  const offlineSync = useOfflineSync();
  const booleanConfigs = (configQ.data ?? []).filter(
    (item) => typeof item.value === "boolean" && item.editable !== false,
  );

  return (
    <div className="flex flex-col gap-5 sm:gap-6">
      <PageHeader
        title="Settings & Server Configuration"
        subtitle="Manage Firefly III server configuration, currencies & decimal places, exchange rates, and webhooks"
      />

      {/* Quick-jump section bar for fast mobile navigation */}
      <nav
        aria-label="Settings sections"
        className="-mx-1 flex items-center gap-1.5 overflow-x-auto px-1 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {(
          [
            { id: "connection", label: "Server" },
            ...(isNativeApp ? [{ id: "security", label: "Security" }] : []),
            { id: "appearance", label: "Theme" },
            { id: "privacy", label: "Display" },
            { id: "backup", label: "Backup" },
            { id: "liability-categories", label: "Loans" },
            { id: "category-budget-links", label: "Budgets" },
            { id: "currencies", label: "Currencies" },
            { id: "rates", label: "FX Rates" },
            { id: "system", label: "System" },
            { id: "webhooks", label: "Webhooks" },
            { id: "assistant", label: "AI" },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            data-compact-control="true"
            onClick={() => {
              document.getElementById(item.id)?.scrollIntoView({ behavior: "smooth", block: "start" });
            }}
            className="shrink-0 rounded-full border border-border/80 bg-surface px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:border-primary/40 hover:bg-primary-soft/40 hover:text-primary active:scale-95"
          >
            {item.label}
          </button>
        ))}
      </nav>

      {/* Connection info */}
      <Card id="connection" className="scroll-mt-20 flex flex-col gap-3.5">
        <div className="flex items-center justify-between gap-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
              <Server className="size-5" aria-hidden />
            </span>
            <div className="min-w-0">
              <h2 className="font-semibold">Firefly III Server</h2>
              <p className="truncate text-xs text-muted">{sessionQ.data?.url ?? "Connected"}</p>
            </div>
          </div>
          <Button variant="danger" size="sm" data-compact-control="true" className="shrink-0" onClick={disconnect}>
            <LogOut className="size-3.5" aria-hidden />
            <span>Disconnect</span>
          </Button>
        </div>

        <div className="grid grid-cols-2 gap-3 rounded-xl bg-surface-2 p-3 text-sm sm:grid-cols-3">
          <div className="col-span-2 min-w-0 sm:col-span-1">
            <p className="text-[11px] font-medium text-muted">Signed in as</p>
            <p className="truncate font-medium">{userQ.data?.email ?? "—"}</p>
          </div>
          <div className="min-w-0">
            <p className="text-[11px] font-medium text-muted">Firefly III version</p>
            <p className="truncate font-medium">
              {aboutQ.data ? `v${aboutQ.data.version}` : "—"}
              {aboutQ.data?.api_version ? (
                <span className="ml-1 text-xs font-normal text-muted">(API {aboutQ.data.api_version})</span>
              ) : null}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-[11px] font-medium text-muted">Primary currency</p>
            <p className="truncate font-medium">
              {primaryQ.data
                ? `${primaryQ.data.code} (${primaryQ.data.symbol}) · ${primaryQ.data.decimal_places}d`
                : "—"}
            </p>
          </div>
        </div>

        {/* Offline Mode & Auth Validation Status Strip */}
        <div className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface p-3 text-xs sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={offlineSync.isOnline ? "success" : "warning"}>
              {offlineSync.isOnline ? "Online" : "Offline mode"}
            </Badge>
            <span className="text-muted">
              {offlineSync.queue.length > 0
                ? `${offlineSync.queue.length} offline change${offlineSync.queue.length === 1 ? "" : "s"} pending`
                : offlineSync.lastSyncedAt
                  ? `Last synced ${formatDateTime(offlineSync.lastSyncedAt)}`
                  : "All changes synced"}
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="w-full sm:w-auto"
            disabled={!offlineSync.isOnline}
            loading={offlineSync.syncPhase === "validating_auth" || offlineSync.syncPhase === "syncing"}
            onClick={async () => {
              const res = await syncOfflineQueue({ validateOnlyWhenEmpty: true });
              if (res.authRequired) {
                toast("Authentication check failed — please re-enter your token.", "error");
              } else if (res.offline) {
                toast("Server unreachable right now.", "info");
              } else if (res.synced > 0) {
                toast(`Validated auth & synced ${res.synced} change${res.synced === 1 ? "" : "s"}`);
                void qc.invalidateQueries();
              } else {
                toast("Authentication validated ✓ Everything is up to date.");
              }
            }}
          >
            Validate Auth &amp; Sync
          </Button>
        </div>
      </Card>

      {/* Biometric Security (Standalone Android APK) */}
      {isNativeApp && (
        <Card id="security" className="scroll-mt-20 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
                <Fingerprint className="size-4" aria-hidden />
              </span>
              <div className="min-w-0">
                <h2 className="font-semibold">Biometric Security</h2>
                <p className="text-xs text-muted">
                  Standalone APK encryption &amp; fingerprint verification ({biometryType})
                </p>
              </div>
            </div>
            <Badge tone={bioAvailable && bioEnabled ? "success" : "neutral"} className="shrink-0">
              {bioAvailable
                ? bioEnabled
                  ? "Protected"
                  : "Disabled"
                : "Not enrolled on device"}
            </Badge>
          </div>

          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-border p-3 hover:bg-surface-2">
            <div className="min-w-0">
              <p className="text-sm font-medium">Require Fingerprint to Open &amp; Login</p>
              <p className="text-xs text-muted">
                Prompt Android BiometricPrompt whenever launching or returning to Wallet.
              </p>
            </div>
            <input
              type="checkbox"
              checked={bioAvailable && bioEnabled}
              disabled={!bioAvailable || bioBusy}
              onChange={(e) => void toggleBiometricLock(e.target.checked)}
              aria-label="Require fingerprint to open and login"
              className="size-4 shrink-0 accent-primary"
            />
          </label>

          {bioAvailable && (
            <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="w-full sm:w-auto"
                disabled={bioBusy}
                onClick={async () => {
                  const res = await verifyNativeBiometric({
                    title: "Verify Fingerprint",
                    subtitle: "Confirm your Samsung fingerprint works cleanly",
                  });
                  if (res.verified) toast("Fingerprint verified ✓");
                  else toast(res.message || "Fingerprint verification failed.", "error");
                }}
              >
                <ShieldCheck className="size-4 shrink-0" aria-hidden />
                <span className="truncate">Test Fingerprint</span>
              </Button>
              {bioEnabled && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="w-full sm:w-auto"
                  disabled={bioBusy}
                  onClick={() => void lockNativeApp()}
                >
                  <Lock className="size-4 shrink-0" aria-hidden />
                  <span className="truncate">Lock Now</span>
                </Button>
              )}
            </div>
          )}
        </Card>
      )}

      {/* Theme */}
      <Card id="appearance" className="scroll-mt-20 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <CardTitle>Color scheme</CardTitle>
          <span className="text-[11px] text-muted">
            {theme === "system" ? `Auto (${isSystemDark ? "Dark" : "Light"})` : theme === "dark" ? "Dark mode" : "Light mode"}
          </span>
        </div>
        <div role="radiogroup" aria-label="Color scheme" className="grid grid-cols-3 gap-2">
          {(
            [
              { key: "system", label: "System", icon: Monitor },
              { key: "light", label: "Light", icon: Sun },
              { key: "dark", label: "Dark", icon: Moon },
            ] as const
          ).map((opt) => {
            const checked = theme === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                role="radio"
                data-compact-control="true"
                aria-checked={checked}
                onClick={() => setTheme(opt.key)}
                className={cn(
                  "flex flex-col items-center justify-center gap-1.5 rounded-xl border px-2.5 py-2.5 text-center text-xs font-medium transition-colors sm:flex-row sm:gap-2.5 sm:px-3.5 sm:text-left sm:text-sm",
                  checked ? "border-primary bg-primary-soft text-primary" : "border-border hover:bg-surface-2",
                )}
              >
                <opt.icon className="size-4 shrink-0" aria-hidden />
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      </Card>

      {/* Privacy Mode & Display */}
      <PrivacySettingsCard />

      <CompanionBackupCard dashboardPrefs={dashboardPrefsQ.data} />

      {/* Liability & Loan Categories Mapping */}
      <Card id="liability-categories" className="scroll-mt-20 flex flex-col gap-4">
        <div className="flex items-center gap-2.5">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <Sliders className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <h2 className="font-semibold">Liability &amp; Loan Categories</h2>
            <p className="text-xs text-muted">
              Connect your Firefly III categories to each loan action (&ldquo;Give / Lend&rdquo;, &ldquo;Take / Borrow&rdquo;, &ldquo;Pay / Repay&rdquo;, and &ldquo;Collect&rdquo;) so every loan or repayment is prefilled with the exact category.
            </p>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          {(
            [
              {
                key: "give",
                label: "Give / Lend (+ Lend)",
                hint: "Used when lending money out to someone (Owed to me).",
                value: effectiveGiveCat,
                onChange: setGiveCatDraft,
              },
              {
                key: "take",
                label: "Take / Borrow (+ Borrow)",
                hint: "Used when borrowing money from someone (I owe).",
                value: effectiveTakeCat,
                onChange: setTakeCatDraft,
              },
              {
                key: "pay",
                label: "Pay / Repay (I'm paying)",
                hint: "Used when paying back a loan or debt you owe.",
                value: effectivePayCat,
                onChange: setPayCatDraft,
              },
              {
                key: "collect",
                label: "Collect (They paid me)",
                hint: "Used when collecting a repayment from someone who owes you.",
                value: effectiveCollectCat,
                onChange: setCollectCatDraft,
              },
            ] as const
          ).map((item) => (
            <div key={item.key} className="flex flex-col gap-1">
              <span className="text-sm font-medium text-fg">{item.label}</span>
              <CategoryCascadeSelect
                compact
                categories={categoriesQ.data}
                value={item.value}
                onChange={item.onChange}
                allowCreate={false}
              />
              <span className="text-xs text-muted">{item.hint}</span>
            </div>
          ))}
        </div>

        <div className="flex justify-end border-t border-border/60 pt-3">
          <Button
            type="button"
            size="sm"
            loading={saveLiabilityCatsMut.isPending}
            onClick={() => saveLiabilityCatsMut.mutate(buildNextLiabilityPrefs())}
            className="h-9 min-h-0 w-full px-4 text-xs sm:w-auto"
          >
            <Check className="size-3.5" aria-hidden /> Save category mapping
          </Button>
        </div>
      </Card>

      {/* Category -> Budget Auto-Fill */}
      <Card id="category-budget-links" className="scroll-mt-20 flex flex-col gap-3.5">
        <div className="flex flex-wrap items-start justify-between gap-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
              <Sliders className="size-4" aria-hidden />
            </span>
            <div className="min-w-0">
              <h2 className="font-semibold">Category → Budget Auto-Fill</h2>
              <p className="text-xs text-muted">
                Linking a parent category automatically applies to all its sub-categories unless you override a specific child.
              </p>
            </div>
          </div>
          <Link
            href="/categories"
            data-compact-control="true"
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-surface-2 px-3 py-1.5 text-xs font-semibold text-fg transition hover:bg-surface-3 active:scale-95"
          >
            <span>Manage on Categories →</span>
          </Link>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            const cat = linkCatDraft.trim();
            const bId = linkBudgetDraft.trim();
            if (!cat || !bId) return;
            const nextMap = { ...effectiveCategoryBudgetMap };
            for (const existingKey of Object.keys(nextMap)) {
              if (existingKey.toLowerCase() === cat.toLowerCase()) {
                delete nextMap[existingKey];
              }
            }
            nextMap[cat] = bId;
            saveCategoryBudgetMapMut.mutate(nextMap);
            setLinkCatDraft("");
          }}
          className="grid gap-3 rounded-xl bg-surface-2 p-3 sm:grid-cols-[1.2fr_1fr_auto] sm:items-end"
        >
          <CategoryCascadeSelect
            categories={categoriesQ.data}
            value={linkCatDraft}
            onChange={setLinkCatDraft}
            allowCreate={false}
          />

          <Field label="Default Budget">
            {(id) => (
              <Select
                id={id}
                value={linkBudgetDraft}
                onChange={(e) => setLinkBudgetDraft(e.target.value)}
              >
                <option value="">Choose budget…</option>
                {(budgetsQ.data ?? [])
                  .filter((b) => b.attributes.active !== false)
                  .map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.attributes.name}
                    </option>
                  ))}
              </Select>
            )}
          </Field>

          <Button
            type="submit"
            size="sm"
            loading={saveCategoryBudgetMapMut.isPending}
            disabled={!linkCatDraft.trim() || !linkBudgetDraft.trim()}
            className="h-10 min-h-0 w-full px-4 text-xs sm:w-auto"
          >
            <Plus className="size-3.5" aria-hidden /> Link
          </Button>
        </form>

        {Object.keys(effectiveCategoryBudgetMap).length === 0 ? (
          <p className="text-xs text-muted">
            No category-to-budget links configured yet. You can manage links directly on{" "}
            <Link href="/categories" className="font-semibold text-primary hover:underline">
              Classification → Categories &amp; sub
            </Link>{" "}
            or when configuring a budget.
          </p>
        ) : (
          <div className="flex flex-col divide-y divide-border rounded-xl border border-border bg-surface">
            {Object.entries(effectiveCategoryBudgetMap)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([catName, bId]) => {
                const matchedBudget = (budgetsQ.data ?? []).find((b) => String(b.id) === String(bId));
                const isParentOnly = !catName.includes(":");
                return (
                  <div
                    key={catName}
                    className="flex items-center justify-between gap-2 px-3 py-2 text-sm"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium text-fg">
                        {catName.replace(/\s*:\s*/g, " › ")}
                      </span>
                      {isParentOnly && (
                        <Badge tone="neutral" className="text-[10px]">
                          + all sub-categories
                        </Badge>
                      )}
                      <span className="text-xs text-muted" aria-hidden>→</span>
                      <Badge tone={matchedBudget ? "primary" : "warning"} className="text-xs">
                        {matchedBudget ? matchedBudget.attributes.name : `Budget #${bId} (inactive/missing)`}
                      </Badge>
                    </div>
                    <button
                      type="button"
                      data-compact-control="true"
                      aria-label={`Unlink ${catName}`}
                      onClick={() => {
                        const nextMap = { ...effectiveCategoryBudgetMap };
                        delete nextMap[catName];
                        saveCategoryBudgetMapMut.mutate(nextMap);
                      }}
                      className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-danger-soft/40 hover:text-danger transition"
                    >
                      <X className="size-3.5" aria-hidden />
                    </button>
                  </div>
                );
              })}
          </div>
        )}
      </Card>

      {/* Currencies & Decimal Places Configuration */}
      <Card id="currencies" className="scroll-mt-20 flex flex-col gap-3.5">
        <div className="flex items-start justify-between gap-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
              <Coins className="size-4" aria-hidden />
            </span>
            <div className="min-w-0">
              <h2 className="font-semibold">Currencies &amp; Precision</h2>
              <p className="text-xs text-muted">
                Manage enabled currencies, decimal places (e.g. 3 for BHD, 2 for USD), and your primary currency.
              </p>
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant={showAddCurrency ? "secondary" : "primary"}
            data-compact-control="true"
            className="shrink-0"
            onClick={() => setShowAddCurrency((v) => !v)}
          >
            {showAddCurrency ? (
              <>
                <X className="size-3.5" aria-hidden />
                <span>Close</span>
              </>
            ) : (
              <>
                <Plus className="size-3.5" aria-hidden />
                <span>Add</span>
              </>
            )}
          </Button>
        </div>

        {showAddCurrency && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              addCurMut.mutate();
            }}
            className="grid grid-cols-2 gap-3 rounded-xl border border-border/70 bg-surface-2 p-3 sm:grid-cols-5"
          >
            <Field label="ISO Code">
              {(id) => (
                <Input
                  id={id}
                  placeholder="BHD"
                  maxLength={5}
                  value={newCurCode}
                  onChange={(e) => setNewCurCode(e.target.value.toUpperCase())}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  required
                />
              )}
            </Field>
            <Field label="Symbol">
              {(id) => (
                <Input
                  id={id}
                  placeholder="BD"
                  value={newCurSymbol}
                  onChange={(e) => setNewCurSymbol(e.target.value)}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                />
              )}
            </Field>
            <div className="col-span-2 sm:col-span-1">
              <Field label="Name">
                {(id) => (
                  <Input
                    id={id}
                    placeholder="Bahraini Dinar"
                    value={newCurName}
                    onChange={(e) => setNewCurName(e.target.value)}
                    required
                  />
                )}
              </Field>
            </div>
            <div className="col-span-2 sm:col-span-1">
              <Field label="Decimal places">
                {(id) => (
                  <Select id={id} value={newCurDecimals} onChange={(e) => setNewCurDecimals(e.target.value)}>
                    {[0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                      <option key={n} value={String(n)}>
                        {n} decimals{n === 3 ? " (BHD)" : n === 8 ? " (Crypto)" : ""}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            </div>
            <div className="col-span-2 flex items-end sm:col-span-1">
              <Button type="submit" loading={addCurMut.isPending} className="w-full">
                <Plus className="size-4" aria-hidden /> Add currency
              </Button>
            </div>
          </form>
        )}

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" aria-hidden />
            <Input
              value={curSearch}
              onChange={(e) => setCurSearch(e.target.value)}
              placeholder="Search code, name or symbol"
              inputMode="search"
              enterKeyHint="search"
              className="pl-9"
              aria-label="Search currencies"
            />
          </div>
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-surface-2 p-1 sm:flex sm:w-auto sm:shrink-0">
            <button
              type="button"
              data-compact-control="true"
              onClick={() => setCurShowAll(false)}
              className={cn(
                "rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors",
                !curShowAll ? "bg-surface text-fg shadow-xs" : "text-muted hover:text-fg",
              )}
            >
              Enabled ({totalEnabled})
            </button>
            <button
              type="button"
              data-compact-control="true"
              onClick={() => setCurShowAll(true)}
              className={cn(
                "rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors",
                curShowAll ? "bg-surface text-fg shadow-xs" : "text-muted hover:text-fg",
              )}
            >
              All ({(currenciesQ.data ?? []).length})
            </button>
          </div>
        </div>

        {currenciesQ.isLoading ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-20 rounded-xl" />
            <Skeleton className="h-20 rounded-xl" />
          </div>
        ) : visibleCurrencies.length === 0 ? (
          <EmptyState title="No matching currencies">
            Try another code, name, or switch to All currencies.
          </EmptyState>
        ) : (
          <ul className="flex flex-col gap-2.5">
            {visibleCurrencies.map((c) => {
              const a = c.attributes;
              const isPrimary = a.default === true || a.primary === true || primaryQ.data?.code === a.code;
              const isEditing = editingCur === a.code;
              const lr =
                !isPrimary && a.enabled !== false && primaryQ.data?.code
                  ? latestRateToPrimary(ratesQ.data ?? [], a.code, primaryQ.data.code)
                  : null;
              return (
                <li
                  key={c.id}
                  className={cn(
                    "rounded-xl border p-3 transition-colors",
                    isPrimary
                      ? "border-primary/35 bg-primary-soft/15"
                      : "border-border/80 bg-surface",
                  )}
                >
                  {isEditing ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        updateCurMut.mutate({
                          code: a.code,
                          name: editName,
                          symbol: editSymbol,
                          decimal_places: Number(editDecimals),
                        });
                      }}
                      className="grid grid-cols-2 gap-2.5 sm:grid-cols-4"
                    >
                      <div className="col-span-2 sm:col-span-1">
                        <Input value={editName} onChange={(e) => setEditName(e.target.value)} placeholder="Name" autoFocus />
                      </div>
                      <Input
                        value={editSymbol}
                        onChange={(e) => setEditSymbol(e.target.value)}
                        placeholder="Symbol"
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                      />
                      <Select value={editDecimals} onChange={(e) => setEditDecimals(e.target.value)}>
                        {[0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                          <option key={n} value={String(n)}>
                            {n} decimals
                          </option>
                        ))}
                      </Select>
                      <div className="col-span-2 flex items-center gap-2 sm:col-span-1">
                        <Button
                          type="submit"
                          size="sm"
                          className="flex-1 sm:flex-none"
                          loading={updateCurMut.isPending}
                        >
                          <Check className="size-4" aria-hidden /> Save
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          className="flex-1 sm:flex-none"
                          onClick={() => setEditingCur(null)}
                        >
                          Cancel
                        </Button>
                      </div>
                    </form>
                  ) : (
                    <div className="flex flex-col gap-2.5">
                      {/* Top row: Code pill + Name + Meta + Edit button */}
                      <div className="flex items-start justify-between gap-2.5">
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          <span
                            className={cn(
                              "flex h-10 min-w-12 shrink-0 items-center justify-center rounded-xl px-2 font-mono text-xs font-bold tracking-tight",
                              isPrimary
                                ? "bg-primary text-primary-fg"
                                : a.enabled === false
                                  ? "bg-surface-2 text-muted"
                                  : "bg-surface-2 text-fg",
                            )}
                          >
                            {a.code}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate text-sm font-semibold text-fg">{a.name}</span>
                              {isPrimary && <Badge tone="success">Primary</Badge>}
                              {a.enabled === false && <Badge tone="warning">Disabled</Badge>}
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
                              <span className="font-mono font-medium text-fg/80">{a.symbol}</span>
                              <span>·</span>
                              <span>{a.decimal_places} dec</span>
                              {!isPrimary && a.enabled !== false && primaryQ.data?.code && (
                                <>
                                  <span>·</span>
                                  {lr ? (
                                    <span className="tabular font-medium text-fg/90">
                                      1 {a.code} = {formatRate(lr.rate)} {primaryQ.data.code}
                                    </span>
                                  ) : (
                                    <span className="font-medium text-warning">No FX rate</span>
                                  )}
                                </>
                              )}
                            </div>
                          </div>
                        </div>

                        <button
                          type="button"
                          data-compact-control="true"
                          onClick={() => startEditCurrency(c)}
                          aria-label={`Edit ${a.code}`}
                          className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface-2/60 text-muted transition-colors hover:bg-surface-2 hover:text-fg"
                        >
                          <Pencil className="size-3.5" aria-hidden />
                        </button>
                      </div>

                      {/* Bottom compact action bar */}
                      <div className="flex flex-wrap items-center gap-1.5 border-t border-border/50 pt-2">
                        {a.enabled !== false && (
                          <button
                            type="button"
                            data-compact-control="true"
                            onClick={() => jumpToRate(a.code)}
                            className={cn(
                              "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors",
                              !isPrimary && !lr
                                ? "border-primary/40 bg-primary-soft/50 text-primary hover:bg-primary-soft"
                                : "border-border/70 bg-surface-2/60 text-fg hover:bg-surface-2",
                            )}
                          >
                            <ArrowLeftRight className="size-3.5 shrink-0" aria-hidden />
                            <span>{isPrimary ? "View rates" : lr ? "Update rate" : "Set rate"}</span>
                          </button>
                        )}
                        {!isPrimary && a.enabled !== false && (
                          <button
                            type="button"
                            data-compact-control="true"
                            onClick={() => defaultCurMut.mutate(a.code)}
                            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-surface-2/60 px-2.5 text-xs font-medium text-fg transition-colors hover:bg-surface-2"
                          >
                            <Star className="size-3.5 shrink-0" aria-hidden />
                            <span>Make primary</span>
                          </button>
                        )}
                        {!isPrimary && (
                          <button
                            type="button"
                            data-compact-control="true"
                            onClick={() => toggleCurMut.mutate({ code: a.code, enabled: a.enabled === false })}
                            className={cn(
                              "inline-flex h-8 items-center rounded-lg border px-2.5 text-xs font-medium transition-colors",
                              a.enabled === false
                                ? "border-primary/40 bg-primary-soft/40 text-primary hover:bg-primary-soft"
                                : "sm:ml-auto border-border/70 bg-surface text-muted hover:border-danger/40 hover:text-danger",
                            )}
                          >
                            {a.enabled === false ? "Enable" : "Disable"}
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {/* Exchange-rate manager */}
      <Card id="rates" className="scroll-mt-20 flex flex-col gap-3.5">
        <div className="flex items-start justify-between gap-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
              <ArrowLeftRight className="size-4" aria-hidden />
            </span>
            <div className="min-w-0">
              <h2 className="font-semibold">Stored Exchange Rates</h2>
              <p className="text-xs text-muted">
                Used automatically for foreign transfers and expenses (direct, inverse, or via{" "}
                {primaryQ.data?.code ?? "your primary currency"}).
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Link
              href="/exchange"
              className="inline-flex h-9 items-center gap-1 rounded-xl border border-border bg-surface-2 px-2.5 text-xs font-semibold text-fg transition hover:border-primary/40 hover:text-primary active:scale-95"
            >
              <span>Converter</span>
            </Link>
            <Button
              type="button"
              size="sm"
              variant={showAddRate ? "secondary" : "primary"}
              data-compact-control="true"
              className="shrink-0"
              onClick={() => setShowAddRate((v) => !v)}
            >
              {showAddRate ? (
                <>
                  <X className="size-3.5" aria-hidden />
                  <span>Close</span>
                </>
              ) : (
                <>
                  <Plus className="size-3.5" aria-hidden />
                  <span>Add rate</span>
                </>
              )}
            </Button>
          </div>
        </div>

        {showAddRate && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              addRateMut.mutate();
            }}
            className="flex flex-col gap-3 rounded-xl border border-border/70 bg-surface-2 p-3"
          >
            {/* Row 1: From [Swap] To */}
            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-2">
              <div className="min-w-0">
                <Field label="From">
                  {(id) => (
                    <Select id={id} value={fromCode} onChange={(e) => setFromCode(e.target.value)}>
                      {enabledCurrencies.map((c) => (
                        <option key={c.id} value={c.attributes.code}>
                          {c.attributes.code} · {c.attributes.name}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
              </div>
              <button
                type="button"
                data-compact-control="true"
                aria-label="Swap currencies"
                title="Swap From and To currencies"
                onClick={() => {
                  const s = swapPair(fromCode, toCode, rateInput);
                  setFromCode(s.from);
                  setToCode(s.to);
                  setRateInput(s.rate);
                }}
                className="mb-0.5 inline-flex size-10 shrink-0 items-center justify-center rounded-xl border border-border bg-surface text-muted transition-colors hover:border-primary/40 hover:text-primary active:scale-95"
              >
                <ArrowLeftRight className="size-4" aria-hidden />
              </button>
              <div className="min-w-0">
                <Field label="To">
                  {(id) => (
                    <Select id={id} value={toCode} onChange={(e) => setToCode(e.target.value)}>
                      {enabledCurrencies.map((c) => (
                        <option key={c.id} value={c.attributes.code}>
                          {c.attributes.code} · {c.attributes.name}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
              </div>
            </div>

            {/* Row 2: Rate + Effective date */}
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="min-w-0">
                <Field label={`1 ${fromCode || "FROM"} = ? ${toCode || "TO"}`}>
                  {() => (
                    <Input
                      id="rate-input"
                      inputMode="decimal"
                      placeholder="0.376"
                      value={rateInput}
                      onChange={(e) => setRateInput(e.target.value)}
                      required
                    />
                  )}
                </Field>
              </div>
              <div className="min-w-0">
                <Field label="Effective date">
                  {(id) => <Input id={id} type="date" value={rateDate} onChange={(e) => setRateDate(e.target.value)} required />}
                </Field>
              </div>
            </div>

            {ratePreview(fromCode, toCode, rateInput) && (
              <p className="rounded-lg bg-surface px-2.5 py-1.5 text-xs font-medium text-fg/85">
                {ratePreview(fromCode, toCode, rateInput)}
              </p>
            )}

            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
                <input
                  type="checkbox"
                  checked={alsoInverse}
                  onChange={(e) => setAlsoInverse(e.target.checked)}
                  className="size-4 shrink-0 accent-primary"
                />
                <span>Also store inverse ({toCode || "TO"} → {fromCode || "FROM"})</span>
              </label>
              <Button type="submit" size="sm" loading={addRateMut.isPending} className="w-full sm:w-auto">
                <Check className="size-4" aria-hidden /> Save rate
              </Button>
            </div>
          </form>
        )}

        {(configQ.data ?? []).some((e) => e.title === "configuration.enable_exchange_rates" && e.value === false) && (
          <div className="flex flex-col gap-2 rounded-xl border border-warning/40 bg-warning-soft/40 p-3 text-xs sm:flex-row sm:items-center sm:justify-between">
            <span>Exchange rates are turned off on your Firefly III server, so stored rates are not applied.</span>
            <Button
              size="sm"
              className="w-full sm:w-auto"
              loading={configMut.isPending}
              onClick={() => configMut.mutate({ title: "configuration.enable_exchange_rates", value: true })}
            >
              Enable exchange rates
            </Button>
          </div>
        )}

        <div className="-mx-1 flex items-center gap-1.5 overflow-x-auto px-1 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <button
            type="button"
            data-compact-control="true"
            onClick={() => setRateFilter(null)}
            className={cn(
              "shrink-0 rounded-full border px-3 py-1 text-xs font-medium transition-colors",
              !rateFilter
                ? "border-primary/40 bg-primary-soft text-primary"
                : "border-border bg-surface text-muted hover:text-fg",
            )}
          >
            All pairs
          </button>
          {enabledCurrencies.map((c) => (
            <button
              key={c.id}
              type="button"
              data-compact-control="true"
              onClick={() => setRateFilter(c.attributes.code)}
              className={cn(
                "shrink-0 rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                rateFilter === c.attributes.code
                  ? "border-primary/40 bg-primary-soft text-primary"
                  : "border-border bg-surface text-muted hover:text-fg",
              )}
            >
              {c.attributes.code}
            </button>
          ))}
        </div>

        <ErrorBox error={ratesQ.error} />

        {ratesQ.isLoading ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-16 rounded-xl" />
            <Skeleton className="h-16 rounded-xl" />
          </div>
        ) : shownRates.length === 0 ? (
          <EmptyState title="No exchange rates stored yet">
            Tap “Add rate” above or enter a custom rate during a transfer to save it automatically.
          </EmptyState>
        ) : (
          <ul className="flex flex-col gap-2">
            {shownRates.map((r) => {
              const from = rateFrom(r);
              const to = rateTo(r);
              return (
                <li
                  key={r.id}
                  className="flex items-center justify-between gap-2.5 rounded-xl border border-border/80 bg-surface p-3 text-sm"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone="primary">
                        {from} → {to}
                      </Badge>
                      <span className="text-[11px] text-muted">{formatDate(r.attributes.date)}</span>
                    </div>
                    <p className="mt-1 truncate font-mono text-sm font-semibold tabular text-fg">
                      1 {from} = {formatRate(r.attributes.rate)} {to}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      data-compact-control="true"
                      onClick={() => {
                        setFromCode(from);
                        setToCode(to);
                        setRateInput(String(r.attributes.rate));
                        setRateDate(isoDate());
                        setShowAddRate(true);
                        window.setTimeout(() => document.getElementById("rate-input")?.focus(), 100);
                      }}
                      className="inline-flex h-8 items-center rounded-lg border border-border/70 bg-surface-2/60 px-2.5 text-xs font-medium text-fg transition-colors hover:bg-surface-2"
                    >
                      Update
                    </button>
                    <button
                      type="button"
                      data-compact-control="true"
                      onClick={() => setRateToDelete({ id: r.id, label: `${from} → ${to} (${r.attributes.date})` })}
                      aria-label={`Delete rate ${from} to ${to}`}
                      className="inline-flex size-8 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30"
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <ConfirmSheet
        open={rateToDelete !== null}
        onClose={() => setRateToDelete(null)}
        title="Delete exchange rate?"
        description={rateToDelete ? `Remove stored rate ${rateToDelete.label}.` : undefined}
        loading={delRateMut.isPending}
        onConfirm={() => {
          if (rateToDelete) delRateMut.mutate(rateToDelete.id, { onSettled: () => setRateToDelete(null) });
        }}
      />

      {/* Firefly III Server Configuration */}
      <Card id="system" className="scroll-mt-20 flex flex-col gap-3.5">
        <div className="flex items-center gap-2.5">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <Sliders className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <h2 className="font-semibold">Firefly III System Configuration</h2>
            <p className="text-xs text-muted">
              Toggle Firefly III server-level settings directly via <code>/api/v1/configuration</code>.
            </p>
          </div>
        </div>

        <ErrorBox error={configQ.error} />

        {configQ.isLoading ? (
          <Skeleton className="h-24" />
        ) : booleanConfigs.length === 0 ? (
          <p className="text-xs text-muted">No editable boolean configurations exposed by this Firefly III instance.</p>
        ) : (
          <div className="grid gap-2.5 sm:grid-cols-2">
            {booleanConfigs.map((item) => {
              const title = item.title;
              const val = Boolean(item.value);
              const meta = CONFIG_LABELS[title] ?? {
                label: title.replace(/^configuration\./, "").replaceAll("_", " "),
                desc: title,
              };
              return (
                <label
                  key={title}
                  className="flex cursor-pointer items-start justify-between gap-3 rounded-xl border border-border p-3 hover:bg-surface-2"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium capitalize">{meta.label}</p>
                    <p className="text-xs text-muted">{meta.desc}</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={val}
                    disabled={configMut.isPending}
                    onChange={(e) => configMut.mutate({ title, value: e.target.checked })}
                    className="mt-1 size-4 shrink-0 accent-primary"
                  />
                </label>
              );
            })}
          </div>
        )}
      </Card>

      {/* Outgoing Webhooks */}
      <Card id="webhooks" className="scroll-mt-20 flex flex-col gap-3.5">
        <div className="flex items-start justify-between gap-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
              <WebhookIcon className="size-4" aria-hidden />
            </span>
            <div className="min-w-0">
              <h2 className="font-semibold">Webhooks</h2>
              <p className="text-xs text-muted">
                Trigger external automations (n8n, Home Assistant, custom scripts) when transactions change.
              </p>
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant={showAddWebhook ? "secondary" : "primary"}
            data-compact-control="true"
            className="shrink-0"
            onClick={() => setShowAddWebhook((v) => !v)}
          >
            {showAddWebhook ? (
              <>
                <X className="size-3.5" aria-hidden />
                <span>Close</span>
              </>
            ) : (
              <>
                <Plus className="size-3.5" aria-hidden />
                <span>Add</span>
              </>
            )}
          </Button>
        </div>

        {showAddWebhook && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createWhMut.mutate();
            }}
            className="grid grid-cols-2 gap-3 rounded-xl border border-border/70 bg-surface-2 p-3 sm:grid-cols-5"
          >
            <div className="col-span-2 sm:col-span-1">
              <Field label="Title">
                {(id) => (
                  <Input
                    id={id}
                    placeholder="Notify Telegram / n8n"
                    value={whTitle}
                    onChange={(e) => setWhTitle(e.target.value)}
                    required
                  />
                )}
              </Field>
            </div>
            <div className="col-span-2 sm:col-span-1">
              <Field label="Target URL">
                {(id) => (
                  <Input
                    id={id}
                    type="url"
                    inputMode="url"
                    autoComplete="url"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="https://example.com/webhook"
                    value={whUrl}
                    onChange={(e) => setWhUrl(e.target.value)}
                    required
                  />
                )}
              </Field>
            </div>
            <Field label="Trigger event">
              {(id) => (
                <Select id={id} value={whTrigger} onChange={(e) => setWhTrigger(e.target.value)}>
                  <option value="STORE_TRANSACTION">Created</option>
                  <option value="UPDATE_TRANSACTION">Updated</option>
                  <option value="DESTROY_TRANSACTION">Deleted</option>
                </Select>
              )}
            </Field>
            <Field label="Payload">
              {(id) => (
                <Select id={id} value={whResponse} onChange={(e) => setWhResponse(e.target.value)}>
                  <option value="TRANSACTIONS">Transactions</option>
                  <option value="ACCOUNTS">Accounts</option>
                  <option value="NONE">Empty ping</option>
                </Select>
              )}
            </Field>
            <div className="col-span-2 flex items-end sm:col-span-1">
              <Button type="submit" loading={createWhMut.isPending} className="w-full">
                <Plus className="size-4" aria-hidden /> Add webhook
              </Button>
            </div>
          </form>
        )}

        {(webhooksQ.data?.length ?? 0) === 0 ? (
          <p className="text-xs text-muted">
            No outgoing webhooks configured yet. Tap &ldquo;Add&rdquo; above to connect n8n or Home Assistant.
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {webhooksQ.data!.map((w) => (
              <li
                key={w.id}
                className="flex items-center justify-between gap-2.5 rounded-xl border border-border/80 bg-surface p-3 text-sm"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate font-medium">{w.attributes.title}</span>
                    <Badge tone={w.attributes.active ? "success" : "neutral"}>{w.attributes.trigger}</Badge>
                  </div>
                  <p className="mt-0.5 truncate text-xs text-muted">{w.attributes.url}</p>
                </div>
                <button
                  type="button"
                  data-compact-control="true"
                  onClick={() => delWhMut.mutate(w.id)}
                  aria-label={`Delete webhook ${w.attributes.title}`}
                  className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-surface text-danger transition-colors hover:border-danger/40 hover:bg-danger-soft/30"
                >
                  <Trash2 className="size-3.5" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* AI Assistant ("Ramble") Configuration */}
      <Card id="assistant" className="scroll-mt-20 flex flex-col gap-3.5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
              <Wand2 className="size-4" aria-hidden />
            </span>
            <div className="min-w-0">
              <h2 className="font-semibold">AI Assistant</h2>
              <p className="text-xs text-muted">
                Natural-language entry &amp; receipt scanning via the Magic Chatbar.
              </p>
            </div>
          </div>

          {llmConfigQ.data?.enabled && llmConfigQ.data?.verified ? (
            <Badge tone="success" className="shrink-0">✓ Active ({llmConfigQ.data.provider})</Badge>
          ) : (
            <Badge tone="neutral" className="shrink-0">Hidden</Badge>
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            saveLlmMut.mutate();
          }}
          className="grid gap-3 rounded-xl bg-surface-2 p-3 sm:grid-cols-4"
        >
          <Field label="AI Provider">
            {(id) => (
              <Select
                id={id}
                value={activeProvider}
                onChange={(e) => {
                  const next = e.target.value as AiProviderType;
                  setLlmProvider(next);
                  if (next === "gemini") setLlmModel(DEFAULT_GEMINI_MODEL);
                  else if (next === "openai-compatible") setLlmModel("gpt-4o-mini");
                }}
              >
                <option value="gemini">Google Gemini</option>
                <option value="openai-compatible">OpenAI / Ollama / OpenRouter</option>
                <option value="local-heuristic">Smart Local Parser (No Key)</option>
                <option value="disabled">Disabled</option>
              </Select>
            )}
          </Field>

          {activeProvider === "gemini" && (
            <>
              <Field label="Gemini Model">
                {(id) => (
                  <Select
                    id={id}
                    value={normalizeGeminiModel(llmModel || llmConfigQ.data?.model)}
                    onChange={(e) => setLlmModel(e.target.value)}
                  >
                    {GEMINI_MODEL_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <Field
                label={llmConfigQ.data?.hasApiKey ? "Google AI Studio Key (saved)" : "Google AI Studio Key"}
                hint={
                  <a
                    href="https://aistudio.google.com/apikey"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
                  >
                    <span>Get key</span>
                    <ExternalLink className="size-3" aria-hidden />
                  </a>
                }
              >
                {(id) => (
                  <Input
                    id={id}
                    type="password"
                    autoComplete="new-password"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="AIzaSy..."
                    value={llmKey}
                    onChange={(e) => setLlmKey(e.target.value)}
                  />
                )}
              </Field>
            </>
          )}

          {activeProvider === "openai-compatible" && (
            <>
              <Field label="Endpoint URL">
                {(id) => (
                  <Input
                    id={id}
                    type="url"
                    inputMode="url"
                    autoComplete="url"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder={llmConfigQ.data?.endpoint || "https://api.openai.com/v1/chat/completions"}
                    value={llmEndpoint}
                    onChange={(e) => setLlmEndpoint(e.target.value)}
                  />
                )}
              </Field>
              <Field label="Model">
                {(id) => (
                  <Input
                    id={id}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder={llmConfigQ.data?.model || "gpt-4o-mini"}
                    value={llmModel}
                    onChange={(e) => setLlmModel(e.target.value)}
                  />
                )}
              </Field>
              <Field label={llmConfigQ.data?.hasApiKey ? "API Key (saved)" : "API Key"}>
                {(id) => (
                  <Input
                    id={id}
                    type="password"
                    autoComplete="new-password"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="sk-..."
                    value={llmKey}
                    onChange={(e) => setLlmKey(e.target.value)}
                  />
                )}
              </Field>
            </>
          )}

          <div className="flex items-end">
            <Button type="submit" loading={saveLlmMut.isPending} className="w-full">
              {activeProvider === "disabled" ? "Disable" : "Verify & Enable"}
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}

function PrivacySettingsCard() {
  const privacyOn = useSyncExternalStore(subscribePrivacyMode, isPrivacyMode, () => false);
  const defaultOn = useSyncExternalStore(subscribePrivacyMode, isPrivacyDefaultOn, () => false);
  const density = useUiDensity();

  return (
    <Card id="privacy" className="scroll-mt-20 flex flex-col gap-3">
      <div className="flex items-center gap-2.5">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
          {privacyOn ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
        </span>
        <div className="min-w-0">
          <h2 className="font-semibold">Privacy &amp; Display</h2>
          <p className="text-xs text-muted">
            Mask balances and amounts in public spaces (quick hotkey: <kbd className="rounded border border-border bg-surface-2 px-1 font-mono">P</kbd>).
          </p>
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <button
          type="button"
          role="switch"
          aria-checked={privacyOn}
          onClick={togglePrivacyMode}
          className={cn(
            "flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left text-sm transition-colors",
            privacyOn ? "border-primary bg-primary-soft/60 text-fg" : "border-border hover:bg-surface-2",
          )}
        >
          <div className="min-w-0">
            <p className="font-medium">Hide amounts now</p>
            <p className="text-xs text-muted">Masks all currency figures with ••••</p>
          </div>
          <span
            className={cn(
              "shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold",
              privacyOn ? "bg-primary text-primary-fg" : "bg-surface-2 text-muted",
            )}
          >
            {privacyOn ? "On" : "Off"}
          </span>
        </button>

        <button
          type="button"
          role="switch"
          aria-checked={defaultOn}
          onClick={() => setPrivacyDefaultOn(!defaultOn)}
          className={cn(
            "flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left text-sm transition-colors",
            defaultOn ? "border-primary bg-primary-soft/60 text-fg" : "border-border hover:bg-surface-2",
          )}
        >
          <div className="min-w-0">
            <p className="font-medium">Always launch in Privacy Mode</p>
            <p className="text-xs text-muted">Start every session with amounts hidden</p>
          </div>
          <span
            className={cn(
              "shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold",
              defaultOn ? "bg-primary text-primary-fg" : "bg-surface-2 text-muted",
            )}
          >
            {defaultOn ? "On" : "Off"}
          </span>
        </button>
      </div>

      <div className="flex flex-col gap-2.5 rounded-xl border border-border px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="text-sm font-medium">Display density</p>
          <p className="text-xs text-muted">
            Choose comfortable spacing or a tighter compact layout for transaction rows and cards.
          </p>
        </div>
        <div
          className="grid grid-cols-2 rounded-xl border border-border bg-surface-2 p-0.5 sm:inline-flex sm:shrink-0"
          role="group"
          aria-label="Display density"
        >
          {(
            [
              { value: "comfortable", label: "Comfortable" },
              { value: "compact", label: "Compact" },
            ] as const
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              data-compact-control="true"
              aria-pressed={density === opt.value}
              onClick={() => setUiDensity(opt.value)}
              className={cn(
                "rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors",
                density === opt.value
                  ? "bg-primary text-primary-fg shadow-2xs"
                  : "text-muted hover:text-fg",
              )}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>
    </Card>
  );
}
