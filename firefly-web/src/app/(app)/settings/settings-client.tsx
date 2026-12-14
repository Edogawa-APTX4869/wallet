"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
  const [activeLoanCatField, setActiveLoanCatField] = useState<"give" | "take" | "pay" | "collect">("give");
  const [newLoanCatName, setNewLoanCatName] = useState("");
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

  const setActiveLoanCatValue = (name: string) => {
    if (activeLoanCatField === "give") setGiveCatDraft(name);
    else if (activeLoanCatField === "take") setTakeCatDraft(name);
    else if (activeLoanCatField === "pay") setPayCatDraft(name);
    else setCollectCatDraft(name);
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

  const createLoanCatMut = useMutation({
    mutationFn: async () => {
      const trimmed = newLoanCatName.trim();
      if (!trimmed) throw new Error("Enter a category name.");
      return api.createCategory(trimmed);
    },
    onSuccess: (res) => {
      const createdName = res.data.attributes.name;
      setNewLoanCatName("");
      setActiveLoanCatValue(createdName);
      qc.invalidateQueries({ queryKey: ["categories-list"] });
      qc.invalidateQueries({ queryKey: ["categories"] });
      toast(`Category "${createdName}" created`);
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
  const [rateFilter, setRateFilter] = useState<string | null>(null);
  const [alsoInverse, setAlsoInverse] = useState(false);
  const [selectedFromCode, setFromCode] = useState("");
  const [selectedToCode, setToCode] = useState("");
  const [rateInput, setRateInput] = useState("");
  const [rateDate, setRateDate] = useState(isoDate());

  const enabledCurrencies = (currenciesQ.data ?? []).filter((c) => c.attributes.enabled !== false);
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
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Settings & Server Configuration"
        subtitle="Manage Firefly III server configuration, currencies & decimal places, exchange rates, and webhooks"
      />

      {/* Connection info */}
      <Card id="connection" className="scroll-mt-6 flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="flex size-10 items-center justify-center rounded-xl bg-primary-soft text-primary">
              <Server className="size-5" aria-hidden />
            </span>
            <div>
              <h2 className="font-semibold">Firefly III Server</h2>
              <p className="text-xs text-muted">{sessionQ.data?.url ?? "Connected"}</p>
            </div>
          </div>
          <Button variant="danger" size="sm" onClick={disconnect}>
            <LogOut className="size-4" aria-hidden /> Disconnect
          </Button>
        </div>

        <div className="grid gap-3 rounded-xl bg-surface-2 p-3 text-sm sm:grid-cols-3">
          <div>
            <p className="text-xs text-muted">Signed in as</p>
            <p className="truncate font-medium">{userQ.data?.email ?? "—"}</p>
          </div>
          <div>
            <p className="text-xs text-muted">Firefly III version</p>
            <p className="font-medium">
              {aboutQ.data ? `v${aboutQ.data.version} (API ${aboutQ.data.api_version})` : "—"}
            </p>
          </div>
            <div>
              <p className="text-xs text-muted">Primary currency</p>
              <p className="font-medium">
                {primaryQ.data
                  ? `${primaryQ.data.code} (${primaryQ.data.symbol}) · ${primaryQ.data.decimal_places} decimals`
                  : "—"}
              </p>
            </div>
          </div>

          {/* Offline Mode & Auth Validation Status Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-xs">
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
        <Card id="security" className="scroll-mt-6 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <span className="flex size-9 items-center justify-center rounded-xl bg-primary-soft text-primary">
                <Fingerprint className="size-4" aria-hidden />
              </span>
              <div>
                <h2 className="font-semibold">Biometric Security</h2>
                <p className="text-xs text-muted">
                  Standalone APK encryption &amp; fingerprint verification ({biometryType})
                </p>
              </div>
            </div>
            <Badge tone={bioAvailable && bioEnabled ? "success" : "neutral"}>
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
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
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
                <ShieldCheck className="size-4" aria-hidden /> Test Fingerprint
              </Button>
              {bioEnabled && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={bioBusy}
                  onClick={() => void lockNativeApp()}
                >
                  <Lock className="size-4" aria-hidden /> Lock Wallet Now
                </Button>
              )}
            </div>
          )}
        </Card>
      )}

      {/* Theme */}
      <Card className="flex flex-col gap-3">
        <CardTitle>Color scheme</CardTitle>
        <div role="radiogroup" aria-label="Color scheme" className="grid gap-2 sm:grid-cols-3">
          {(
            [
              {
                key: "system",
                label: `System (${isSystemDark ? "currently dark" : "currently light"})`,
                icon: Monitor,
              },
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
                aria-checked={checked}
                onClick={() => setTheme(opt.key)}
                className={cn(
                  "flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-left text-sm font-medium transition-colors",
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
      <Card id="liability-categories" className="scroll-mt-6 flex flex-col gap-4">
        <div className="flex items-center gap-2.5">
          <span className="flex size-9 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <Sliders className="size-4" aria-hidden />
          </span>
          <div>
            <h2 className="font-semibold">Liability & Loan Categories</h2>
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
                placeholder: "e.g. Loans: Give Loan",
              },
              {
                key: "take",
                label: "Take / Borrow (+ Borrow)",
                hint: "Used when borrowing money from someone (I owe).",
                value: effectiveTakeCat,
                onChange: setTakeCatDraft,
                placeholder: "e.g. Loans: Take Loan",
              },
              {
                key: "pay",
                label: "Pay / Repay (I'm paying)",
                hint: "Used when paying back a loan or debt you owe.",
                value: effectivePayCat,
                onChange: setPayCatDraft,
                placeholder: "e.g. Loans: Repay Loan",
              },
              {
                key: "collect",
                label: "Collect (They paid me)",
                hint: "Used when collecting a repayment from someone who owes you.",
                value: effectiveCollectCat,
                onChange: setCollectCatDraft,
                placeholder: "e.g. Loans: Collect Loan",
              },
            ] as const
          ).map((item) => (
            <Field key={item.key} label={item.label} hint={item.hint}>
              {(id) => (
                <>
                  <Input
                    id={id}
                    list={`${id}-list`}
                    value={item.value}
                    onFocus={() => setActiveLoanCatField(item.key)}
                    onChange={(e) => item.onChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && !saveLiabilityCatsMut.isPending) {
                        e.preventDefault();
                        saveLiabilityCatsMut.mutate(buildNextLiabilityPrefs());
                      }
                    }}
                    placeholder={item.placeholder}
                    className={cn(activeLoanCatField === item.key && "border-primary/60")}
                  />
                  <datalist id={`${id}-list`}>
                    {(categoriesQ.data ?? []).map((c) => (
                      <option key={c.id} value={c.attributes.name} />
                    ))}
                  </datalist>
                </>
              )}
            </Field>
          ))}
        </div>

        {(categoriesQ.data?.length ?? 0) > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-muted">
              Quick pick for{" "}
              <strong className="text-fg">
                {activeLoanCatField === "give"
                  ? "Give / Lend"
                  : activeLoanCatField === "take"
                    ? "Take / Borrow"
                    : activeLoanCatField === "pay"
                      ? "Pay / Repay"
                      : "Collect"}
              </strong>
              :
            </span>
            {(categoriesQ.data ?? []).slice(0, 12).map((c) => {
              const name = c.attributes.name;
              const activeValue =
                activeLoanCatField === "give"
                  ? effectiveGiveCat
                  : activeLoanCatField === "take"
                    ? effectiveTakeCat
                    : activeLoanCatField === "pay"
                      ? effectivePayCat
                      : effectiveCollectCat;
              const isSelected = activeValue === name;
              return (
                <button
                  key={c.id}
                  type="button"
                  data-compact-control="true"
                  onClick={() => setActiveLoanCatValue(name)}
                  className={cn(
                    "rounded-full border px-2.5 py-1 text-xs font-medium transition",
                    isSelected
                      ? "border-primary bg-primary-soft text-primary"
                      : "border-border bg-surface hover:bg-surface-2",
                  )}
                >
                  {name}
                </button>
              );
            })}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
          <div className="flex flex-wrap sm:flex-nowrap flex-1 items-center gap-2 min-w-0 w-full sm:min-w-[220px]">
            <Input
              value={newLoanCatName}
              onChange={(e) => setNewLoanCatName(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.nativeEvent.isComposing &&
                  newLoanCatName.trim() &&
                  !createLoanCatMut.isPending
                ) {
                  e.preventDefault();
                  createLoanCatMut.mutate();
                }
              }}
              placeholder="Or create new category in Firefly III…"
              className="h-9 min-w-[140px] flex-1 text-base md:text-xs"
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={createLoanCatMut.isPending}
              disabled={!newLoanCatName.trim()}
              onClick={() => createLoanCatMut.mutate()}
              className="h-9 min-h-0 shrink-0 px-3 text-xs"
            >
              <Plus className="size-3.5" aria-hidden /> Create category
            </Button>
          </div>

          <Button
            type="button"
            size="sm"
            loading={saveLiabilityCatsMut.isPending}
            onClick={() => saveLiabilityCatsMut.mutate(buildNextLiabilityPrefs())}
            className="h-9 min-h-0 px-4 text-xs"
          >
            <Check className="size-3.5" aria-hidden /> Save category mapping
          </Button>
        </div>
      </Card>

      {/* Category -> Budget Auto-Fill */}
      <Card id="category-budget-links" className="scroll-mt-6 flex flex-col gap-4">
        <div className="flex items-center gap-2.5">
          <span className="flex size-9 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <Sliders className="size-4" aria-hidden />
          </span>
          <div>
            <h2 className="font-semibold">Category → Budget Auto-Fill</h2>
            <p className="text-xs text-muted">
              Link categories to a default budget so new expenses auto-fill the budget. You can still change or clear the budget manually on any transaction.
            </p>
          </div>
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
          className="grid gap-3 rounded-xl bg-surface-2 p-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
        >
          <Field label="Category">
            {(id) => (
              <Select
                id={id}
                value={linkCatDraft}
                onChange={(e) => setLinkCatDraft(e.target.value)}
              >
                <option value="">Choose category…</option>
                {(categoriesQ.data ?? []).map((c) => (
                  <option key={c.id} value={c.attributes.name}>
                    {c.attributes.name.replace(/\s*:\s*/g, " › ")}
                  </option>
                ))}
              </Select>
            )}
          </Field>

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
            className="h-10 min-h-0 px-4 text-xs"
          >
            <Plus className="size-3.5" aria-hidden /> Link
          </Button>
        </form>

        {Object.keys(effectiveCategoryBudgetMap).length === 0 ? (
          <p className="text-xs text-muted">
            No category-to-budget links configured yet. You can also assign categories directly when editing a budget on the Budgets page.
          </p>
        ) : (
          <div className="flex flex-col divide-y divide-border rounded-xl border border-border bg-surface">
            {Object.entries(effectiveCategoryBudgetMap)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([catName, bId]) => {
                const matchedBudget = (budgetsQ.data ?? []).find((b) => String(b.id) === String(bId));
                return (
                  <div
                    key={catName}
                    className="flex items-center justify-between gap-2 px-3 py-2 text-sm"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium text-fg">
                        {catName.replace(/\s*:\s*/g, " › ")}
                      </span>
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
      <Card id="currencies" className="scroll-mt-6 flex flex-col gap-4">
        <div className="flex items-center gap-2.5">
          <span className="flex size-9 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <Coins className="size-4" aria-hidden />
          </span>
          <div>
            <h2 className="font-semibold">Currencies & Decimal Precision</h2>
            <p className="text-xs text-muted">
              Configure exact decimal places per currency (e.g. 3 decimals for BHD/KWD/OMR, 2 for USD/EUR, 0 for JPY),
              enable/disable currencies, or change your primary currency.
            </p>
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            addCurMut.mutate();
          }}
          className="grid gap-3 rounded-xl bg-surface-2 p-3 sm:grid-cols-5"
        >
          <Field label="ISO Code">
            {(id) => (
              <Input
                id={id}
                placeholder="BHD"
                maxLength={5}
                value={newCurCode}
                onChange={(e) => setNewCurCode(e.target.value.toUpperCase())}
                required
              />
            )}
          </Field>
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
          <Field label="Symbol">
            {(id) => (
              <Input
                id={id}
                placeholder="BD"
                value={newCurSymbol}
                onChange={(e) => setNewCurSymbol(e.target.value)}
                required
              />
            )}
          </Field>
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
          <div className="flex items-end">
            <Button type="submit" loading={addCurMut.isPending} className="w-full">
              <Plus className="size-4" aria-hidden /> Add currency
            </Button>
          </div>
        </form>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted" aria-hidden />
            <Input
              value={curSearch}
              onChange={(e) => setCurSearch(e.target.value)}
              placeholder="Search code, name or symbol"
              className="pl-8"
              aria-label="Search currencies"
            />
          </div>
          <div className="flex gap-1 rounded-xl bg-surface-2 p-1">
            <button
              type="button"
              data-compact-control="true"
              onClick={() => setCurShowAll(false)}
              className={cn("rounded-lg px-2.5 py-1 text-xs font-medium", !curShowAll && "bg-surface shadow-sm")}
            >
              Enabled ({totalEnabled})
            </button>
            <button
              type="button"
              data-compact-control="true"
              onClick={() => setCurShowAll(true)}
              className={cn("rounded-lg px-2.5 py-1 text-xs font-medium", curShowAll && "bg-surface shadow-sm")}
            >
              All ({(currenciesQ.data ?? []).length})
            </button>
          </div>
        </div>

        {currenciesQ.isLoading ? (
          <Skeleton className="h-24" />
        ) : (
          <ul className="divide-y divide-border">
            {visibleCurrencies.map((c) => {
              const a = c.attributes;
              const isPrimary = a.default === true || a.primary === true || primaryQ.data?.code === a.code;
              const isEditing = editingCur === a.code;
              return (
                <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-sm">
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
                      className="grid flex-1 gap-2 sm:grid-cols-4"
                    >
                      <Input value={editName} onChange={(e) => setEditName(e.target.value)} placeholder="Name" autoFocus />
                      <Input value={editSymbol} onChange={(e) => setEditSymbol(e.target.value)} placeholder="Symbol" />
                      <Select value={editDecimals} onChange={(e) => setEditDecimals(e.target.value)}>
                        {[0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                          <option key={n} value={String(n)}>
                            {n} decimals
                          </option>
                        ))}
                      </Select>
                      <div className="flex gap-1.5">
                        <Button
                          type="submit"
                          size="sm"
                          loading={updateCurMut.isPending}
                        >
                          <Check className="size-4" aria-hidden /> Save
                        </Button>
                        <Button type="button" size="sm" variant="ghost" onClick={() => setEditingCur(null)}>
                          Cancel
                        </Button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-bold">{a.code}</span>
                        <span className="font-medium">{a.name}</span>
                        <Badge tone="neutral">{a.symbol}</Badge>
                        <Badge tone="primary">{a.decimal_places} decimals</Badge>
                        {isPrimary && <Badge tone="success">Primary</Badge>}
                        {a.enabled === false && <Badge tone="warning">Disabled</Badge>}
                        {!isPrimary && a.enabled !== false && primaryQ.data?.code && (() => {
                          const lr = latestRateToPrimary(ratesQ.data ?? [], a.code, primaryQ.data.code);
                          return lr ? (
                            <Badge tone="neutral">
                              1 {a.code} = {formatRate(lr.rate)} {primaryQ.data.code}
                            </Badge>
                          ) : (
                            <Badge tone="warning">No FX rate</Badge>
                          );
                        })()}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {a.enabled !== false && (
                          <Button variant="ghost" size="sm" onClick={() => jumpToRate(a.code)} title="Set or view exchange rate">
                            <ArrowLeftRight className="size-3.5" aria-hidden /> {isPrimary ? "Rates" : "Set rate"}
                          </Button>
                        )}
                        {!isPrimary && a.enabled !== false && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => defaultCurMut.mutate(a.code)}
                            title="Set as Primary Currency"
                          >
                            <Star className="size-3.5" aria-hidden /> Make Primary
                          </Button>
                        )}
                        {!isPrimary && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => toggleCurMut.mutate({ code: a.code, enabled: a.enabled === false })}
                          >
                            {a.enabled === false ? "Enable" : "Disable"}
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => startEditCurrency(c)}
                          aria-label={`Edit ${a.code}`}
                        >
                          <Pencil className="size-4" />
                        </Button>
                      </div>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {/* Exchange-rate manager */}
      <Card id="rates" className="scroll-mt-6 flex flex-col gap-4">
        <div>
          <h2 className="font-semibold">Stored Exchange Rates</h2>
          <p className="text-xs text-muted">
            Cross-currency transfers and foreign expenses automatically use these rates (direct, inverse, or triangulated via{" "}
            {primaryQ.data?.code ?? "your primary currency"}).
          </p>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            addRateMut.mutate();
          }}
          className="grid gap-3 rounded-xl bg-surface-2 p-3 sm:grid-cols-6"
        >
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
          <div className="flex items-end">
            <Button
              type="button"
              variant="ghost"
              className="w-full"
              onClick={() => {
                const s = swapPair(fromCode, toCode, rateInput);
                setFromCode(s.from);
                setToCode(s.to);
                setRateInput(s.rate);
              }}
            >
              <ArrowLeftRight className="size-4" aria-hidden /> Swap
            </Button>
          </div>
          <Field label={`Rate (1 ${fromCode || "FROM"} = ? ${toCode || "TO"})`}>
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
          <Field label="Effective date">
            {(id) => <Input id={id} type="date" value={rateDate} onChange={(e) => setRateDate(e.target.value)} required />}
          </Field>
          <div className="flex items-end">
            <Button type="submit" loading={addRateMut.isPending} className="w-full">
              <Plus className="size-4" aria-hidden /> Save rate
            </Button>
          </div>
          {ratePreview(fromCode, toCode, rateInput) && (
            <p className="text-xs text-muted sm:col-span-6">{ratePreview(fromCode, toCode, rateInput)}</p>
          )}
          <label className="flex items-center gap-2 text-xs text-muted sm:col-span-6">
            <input type="checkbox" checked={alsoInverse} onChange={(e) => setAlsoInverse(e.target.checked)} />
            Also store the inverse rate ({toCode || "TO"} → {fromCode || "FROM"})
          </label>
        </form>

        {(configQ.data ?? []).some((e) => e.title === "configuration.enable_exchange_rates" && e.value === false) && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/40 bg-warning-soft/40 p-3 text-xs">
            <span>Exchange rates are turned off on your Firefly III server, so stored rates are not applied.</span>
            <Button
              size="sm"
              loading={configMut.isPending}
              onClick={() => configMut.mutate({ title: "configuration.enable_exchange_rates", value: true })}
            >
              Enable exchange rates
            </Button>
          </div>
        )}

        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            data-compact-control="true"
            onClick={() => setRateFilter(null)}
            className={cn("rounded-full border border-border px-2.5 py-1 text-xs", !rateFilter && "bg-primary-soft text-primary")}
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
                "rounded-full border border-border px-2.5 py-1 text-xs",
                rateFilter === c.attributes.code && "bg-primary-soft text-primary",
              )}
            >
              {c.attributes.code}
            </button>
          ))}
        </div>

        <ErrorBox error={ratesQ.error} />

        {ratesQ.isLoading ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-10" />
            <Skeleton className="h-10" />
          </div>
        ) : shownRates.length === 0 ? (
          <EmptyState title="No exchange rates stored in Firefly III yet">
            Add a rate above or enter a custom rate during a transfer to save it automatically.
          </EmptyState>
        ) : (
          <ul className="divide-y divide-border">
            {shownRates.map((r) => {
              const from = rateFrom(r);
              const to = rateTo(r);
              return (
                <li key={r.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="primary">
                      {from} → {to}
                    </Badge>
                    <span className="tabular font-medium">
                      1 {from} = {formatRate(r.attributes.rate)} {to}
                    </span>
                    <span className="text-xs text-muted">· {formatDate(r.attributes.date)}</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setFromCode(from);
                        setToCode(to);
                        setRateInput(String(r.attributes.rate));
                        setRateDate(isoDate());
                        document.getElementById("rate-input")?.focus();
                      }}
                    >
                      Update
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => setRateToDelete({ id: r.id, label: `${from} → ${to} (${r.attributes.date})` })}
                      aria-label={`Delete rate ${from} to ${to}`}
                    >
                      <Trash2 className="size-4 text-danger" />
                    </Button>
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
      <Card id="system" className="scroll-mt-6 flex flex-col gap-4">
        <div className="flex items-center gap-2.5">
          <span className="flex size-9 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <Sliders className="size-4" aria-hidden />
          </span>
          <div>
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
                  <div>
                    <p className="text-sm font-medium capitalize">{meta.label}</p>
                    <p className="text-xs text-muted">{meta.desc}</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={val}
                    disabled={configMut.isPending}
                    onChange={(e) => configMut.mutate({ title, value: e.target.checked })}
                    className="mt-1 size-4 accent-primary"
                  />
                </label>
              );
            })}
          </div>
        )}
      </Card>

      {/* Outgoing Webhooks */}
      <Card id="webhooks" className="scroll-mt-6 flex flex-col gap-4">
        <div className="flex items-center gap-2.5">
          <span className="flex size-9 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <WebhookIcon className="size-4" aria-hidden />
          </span>
          <div>
            <h2 className="font-semibold">Webhooks</h2>
            <p className="text-xs text-muted">
              Trigger external automations (n8n, Home Assistant, custom scripts) when transactions are created or updated.
            </p>
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            createWhMut.mutate();
          }}
          className="grid gap-3 rounded-xl bg-surface-2 p-3 sm:grid-cols-5"
        >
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
          <Field label="Target URL">
            {(id) => (
              <Input
                id={id}
                type="url"
                placeholder="https://example.com/webhook"
                value={whUrl}
                onChange={(e) => setWhUrl(e.target.value)}
                required
              />
            )}
          </Field>
          <Field label="Trigger event">
            {(id) => (
              <Select id={id} value={whTrigger} onChange={(e) => setWhTrigger(e.target.value)}>
                <option value="STORE_TRANSACTION">When transaction is created</option>
                <option value="UPDATE_TRANSACTION">When transaction is updated</option>
                <option value="DESTROY_TRANSACTION">When transaction is deleted</option>
              </Select>
            )}
          </Field>
          <Field label="Payload">
            {(id) => (
              <Select id={id} value={whResponse} onChange={(e) => setWhResponse(e.target.value)}>
                <option value="TRANSACTIONS">Transaction details</option>
                <option value="ACCOUNTS">Account details</option>
                <option value="NONE">Empty ping</option>
              </Select>
            )}
          </Field>
          <div className="flex items-end">
            <Button type="submit" loading={createWhMut.isPending} className="w-full">
              <Plus className="size-4" aria-hidden /> Add webhook
            </Button>
          </div>
        </form>

        {(webhooksQ.data?.length ?? 0) > 0 && (
          <ul className="divide-y divide-border">
            {webhooksQ.data!.map((w) => (
              <li key={w.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{w.attributes.title}</span>
                    <Badge tone={w.attributes.active ? "success" : "neutral"}>{w.attributes.trigger}</Badge>
                  </div>
                  <p className="truncate text-xs text-muted">{w.attributes.url}</p>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => delWhMut.mutate(w.id)}
                  aria-label={`Delete webhook ${w.attributes.title}`}
                >
                  <Trash2 className="size-4 text-danger" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* AI Assistant ("Ramble") Configuration */}
      <Card id="assistant" className="scroll-mt-6 flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="flex size-8 items-center justify-center rounded-xl bg-primary-soft text-primary">
              <Wand2 className="size-4" aria-hidden />
            </span>
            <h2 className="font-semibold">AI Assistant</h2>
          </div>

          {llmConfigQ.data?.enabled && llmConfigQ.data?.verified ? (
            <Badge tone="success">✓ Active ({llmConfigQ.data.provider})</Badge>
          ) : (
            <Badge tone="neutral">Hidden</Badge>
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
    <Card id="privacy" className="scroll-mt-6 flex flex-col gap-3">
      <div className="flex items-center gap-2.5">
        <span className="flex size-9 items-center justify-center rounded-xl bg-primary-soft text-primary">
          {privacyOn ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
        </span>
        <div>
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

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border px-3.5 py-2.5">
        <div className="min-w-0">
          <p className="text-sm font-medium">Display density</p>
          <p className="text-xs text-muted">
            Choose comfortable spacing or a tighter compact layout for transaction rows and cards.
          </p>
        </div>
        <div className="inline-flex rounded-xl border border-border bg-surface-2 p-0.5" role="group" aria-label="Display density">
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
