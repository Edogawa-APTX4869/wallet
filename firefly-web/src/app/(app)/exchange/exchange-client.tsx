"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Decimal from "decimal.js";
import {
  ArrowLeftRight,
  ArrowUpRight,
  Check,
  Copy,
  Globe,
  LayoutGrid,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Smartphone,
  Sparkles,
  Trash2,
  TrendingUp,
  X,
} from "lucide-react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { api } from "@/lib/firefly/api";
import { useCurrencies, usePrimaryCurrency } from "@/lib/hooks";
import {
  invertRate,
  rateFrom,
  ratePreview,
  rateTo,
  sortAndFilterRates,
  swapPair,
} from "@/lib/currency-settings";
import { formatRate } from "@/lib/fx/resolve";
import { evaluateCalcExpression } from "@/lib/math-expr";
import {
  buildCheatSheetRows,
  buildEffectiveWatchlist,
  buildRateHistorySeries,
  computeMarketSpreadPct,
  convertWithRate,
  fetchMarketReferenceRates,
  formatConvertedAmount,
  loadConverterPrefs,
  loadPinnedPairs,
  loadRecentForeignCurrencies,
  loadTravelCurrency,
  normalizeExchangeCurrencies,
  promotePinnedPair,
  recordRecentForeignCurrency,
  resolveMarketRate,
  resolveRateFromList,
  saveConverterPrefs,
  saveTravelCurrency,
  smartQuickAmountsForRate,
  subscribeWatchlistPrefs,
  togglePinnedPair,
  type ExchangePair,
} from "@/lib/exchange";
import {
  DEFAULT_DASHBOARD_PREFS,
  makeCard,
  sanitizeCards,
  type DashboardCardKey,
  type DashboardPreferences,
} from "@/lib/dashboard-cards";
import { companionFetch } from "@/lib/offline-sync";
import {
  isNativeStandalone,
  requestPinNativeWidget,
  type NativeAndroidWidgetKind,
} from "@/lib/native-wallet";
import { triggerNativeHaptic } from "@/components/capacitor-bridge";
import { useToast } from "@/components/providers";
import { ConfirmSheet } from "@/components/action-sheets";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBox,
  Field,
  Input,
  PageHeader,
  Select,
  Skeleton,
} from "@/components/ui";
import { cn, formatDate, isoDate, parseAmount } from "@/lib/utils";

export function ExchangeClient() {
  const searchParams = useSearchParams();
  const qc = useQueryClient();
  const toast = useToast();

  const currenciesQ = useCurrencies();
  const primaryQ = usePrimaryCurrency();
  const primaryCode = primaryQ.data?.code ?? "BHD";

  const currencies = useMemo(
    () => normalizeExchangeCurrencies(currenciesQ.data, primaryCode),
    [currenciesQ.data, primaryCode],
  );
  const enabledCurrencies = useMemo(
    () => currencies.filter((c) => c.enabled),
    [currencies],
  );
  const enabledCodesKey = useMemo(
    () => enabledCurrencies.map((c) => c.code).join(","),
    [enabledCurrencies],
  );

  const ratesQ = useQuery({
    queryKey: ["exchange-rates", enabledCodesKey, primaryCode],
    queryFn: () =>
      api.exchangeRates(enabledCodesKey ? enabledCodesKey.split(",") : [], primaryCode),
    enabled: Boolean(currenciesQ.data),
    staleTime: 60_000,
  });

  const dashboardPrefsQ = useQuery({
    queryKey: ["dashboard-prefs"],
    queryFn: async () => {
      try {
        const res = await companionFetch<{ data?: DashboardPreferences }>(
          "/api/companion/dashboard",
        );
        return res.data ?? DEFAULT_DASHBOARD_PREFS;
      } catch {
        return DEFAULT_DASHBOARD_PREFS;
      }
    },
    staleTime: 60_000,
  });

  // Initial pair from URL query params or saved converter prefs
  const [savedPrefs] = useState(() => loadConverterPrefs());
  const urlFrom = searchParams.get("from")?.trim().toUpperCase() || "";
  const urlTo = searchParams.get("to")?.trim().toUpperCase() || "";
  const urlAmount = searchParams.get("amount")?.trim() || "";

  const [fromCodeState, setFromCodeState] = useState<string>(
    () => urlFrom || savedPrefs?.from || "",
  );
  const [toCodeState, setToCodeState] = useState<string>(
    () => urlTo || savedPrefs?.to || "",
  );
  const [amountExpr, setAmountExpr] = useState<string>(
    () => urlAmount || savedPrefs?.amount || "100",
  );
  const [customRateStr, setCustomRateStr] = useState<string>("");
  const [editingCustomRate, setEditingCustomRate] = useState(false);
  const [cheatFlipped, setCheatFlipped] = useState(false);

  const urlSig = `${urlFrom}|${urlTo}|${urlAmount}`;
  const [lastUrlSig, setLastUrlSig] = useState(urlSig);
  if (urlSig !== lastUrlSig) {
    setLastUrlSig(urlSig);
    if (urlFrom) setFromCodeState(urlFrom);
    if (urlTo) setToCodeState(urlTo);
    if (urlAmount) setAmountExpr(urlAmount);
    setCustomRateStr("");
  }

  const [pinnedPairs, setPinnedPairs] = useState<ExchangePair[]>(() => loadPinnedPairs());
  const [travelCurrency, setTravelCurrency] = useState<string | null>(() => loadTravelCurrency());
  const [recentForeignCodes, setRecentForeignCodes] = useState<string[]>(() =>
    loadRecentForeignCurrencies(),
  );
  const [showAddRate, setShowAddRate] = useState(false);
  const [newRateFrom, setNewRateFrom] = useState("");
  const [newRateTo, setNewRateTo] = useState("");
  const [newRateValue, setNewRateValue] = useState("");
  const [newRateDate, setNewRateDate] = useState(() => isoDate());
  const [alsoInverse, setAlsoInverse] = useState(true);
  const [rateFilter, setRateFilter] = useState<string | null>(null);
  const [rateToDelete, setRateToDelete] = useState<{ id: string; label: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    return subscribeWatchlistPrefs(() => {
      setPinnedPairs(loadPinnedPairs());
      setTravelCurrency(loadTravelCurrency());
      setRecentForeignCodes(loadRecentForeignCurrencies());
    });
  }, []);

  const fallbackForeign =
    enabledCurrencies.find((c) => c.code !== primaryCode)?.code ??
    (primaryCode === "USD" ? "EUR" : "USD");

  const fromCode =
    fromCodeState && enabledCurrencies.some((c) => c.code === fromCodeState)
      ? fromCodeState
      : primaryCode;
  const toCode =
    toCodeState && enabledCurrencies.some((c) => c.code === toCodeState) && toCodeState !== fromCode
      ? toCodeState
      : fromCode === primaryCode
        ? fallbackForeign
        : primaryCode;

  const fromMeta = enabledCurrencies.find((c) => c.code === fromCode);
  const toMeta = enabledCurrencies.find((c) => c.code === toCode);
  const toDecimals = toMeta?.decimals ?? 2;
  const fromDecimals = fromMeta?.decimals ?? 2;

  useEffect(() => {
    if (!fromCode || !toCode) return;
    saveConverterPrefs({ from: fromCode, to: toCode, amount: amountExpr });
  }, [fromCode, toCode, amountExpr]);

  // Live reference market rates (cached 30m in localStorage, never blocks Firefly stored rates)
  const marketQ = useQuery({
    queryKey: ["market-fx-rates", primaryCode],
    queryFn: () => fetchMarketReferenceRates(primaryCode),
    staleTime: 30 * 60_000,
    retry: false,
  });

  const storedRates = useMemo(() => ratesQ.data ?? [], [ratesQ.data]);

  const storedResolved = useMemo(
    () => resolveRateFromList(storedRates, fromCode, toCode, primaryCode),
    [storedRates, fromCode, toCode, primaryCode],
  );
  const marketRate = useMemo(
    () => resolveMarketRate(marketQ.data, fromCode, toCode),
    [marketQ.data, fromCode, toCode],
  );

  const parsedCustomRate = useMemo(() => {
    const clean = parseAmount(customRateStr);
    if (!clean) return null;
    try {
      const d = new Decimal(clean);
      return d.isFinite() && d.gt(0) ? d : null;
    } catch {
      return null;
    }
  }, [customRateStr]);

  const activeRate: Decimal | null =
    parsedCustomRate ?? storedResolved?.rate ?? marketRate ?? null;

  const activeRateSource: "custom" | "identity" | "direct" | "inverse" | "triangulated" | "market" | "none" =
    parsedCustomRate
      ? "custom"
      : storedResolved
        ? storedResolved.source
        : marketRate
          ? "market"
          : "none";

  const evaluatedAmount = useMemo(() => {
    const raw = amountExpr.trim();
    if (!raw) return "";
    const ev = /[+\-*/()]/.test(raw) ? evaluateCalcExpression(raw) : parseAmount(raw);
    return ev;
  }, [amountExpr]);

  const convertedRaw = useMemo(() => {
    if (!activeRate || !evaluatedAmount) return "";
    return convertWithRate(evaluatedAmount, activeRate, toDecimals);
  }, [activeRate, evaluatedAmount, toDecimals]);

  const inverseActiveRate = useMemo(() => {
    if (!activeRate || activeRate.lte(0)) return null;
    return new Decimal(1).div(activeRate);
  }, [activeRate]);

  const spreadPct = useMemo(() => {
    if (!storedResolved?.rate || !marketRate) return null;
    return computeMarketSpreadPct(storedResolved.rate, marketRate);
  }, [storedResolved, marketRate]);

  const quickChips = useMemo(() => smartQuickAmountsForRate(activeRate), [activeRate]);

  const cheatSheetRows = useMemo(() => {
    if (!activeRate || activeRate.lte(0)) return [];
    const effectiveRate = cheatFlipped ? new Decimal(1).div(activeRate) : activeRate;
    const dec = cheatFlipped ? fromDecimals : toDecimals;
    return buildCheatSheetRows(effectiveRate, dec);
  }, [activeRate, cheatFlipped, fromDecimals, toDecimals]);

  const historySeries = useMemo(
    () => buildRateHistorySeries(storedRates, fromCode, toCode),
    [storedRates, fromCode, toCode],
  );

  const effectiveWatchlist = useMemo(
    () =>
      buildEffectiveWatchlist({
        pinnedPairs,
        primaryCode,
        enabledCodes: enabledCurrencies.map((c) => c.code),
        storedRates,
        travelCurrency,
        recentForeignCodes,
        limit: 9,
      }),
    [pinnedPairs, primaryCode, enabledCurrencies, storedRates, travelCurrency, recentForeignCodes],
  );

  // Multi-currency board: convert current amount into all enabled currencies
  const multiBoardRows = useMemo(() => {
    const baseAmt = evaluatedAmount || "1";
    const pinnedSet = new Set(pinnedPairs.flatMap((p) => [p.from, p.to]));
    return enabledCurrencies
      .filter((c) => c.code !== fromCode)
      .map((c) => {
        const stored = resolveRateFromList(storedRates, fromCode, c.code, primaryCode);
        const mkt = resolveMarketRate(marketQ.data, fromCode, c.code);
        const rate = stored?.rate ?? mkt;
        const converted = rate ? convertWithRate(baseAmt, rate, c.decimals) : null;
        return {
          currency: c,
          rate,
          source: stored ? stored.source : mkt ? ("market" as const) : ("none" as const),
          date: stored?.date,
          converted,
          isPinned: pinnedSet.has(c.code),
        };
      })
      .sort((a, b) => {
        if (a.currency.primary !== b.currency.primary) return a.currency.primary ? -1 : 1;
        if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
        if (Boolean(a.rate) !== Boolean(b.rate)) return a.rate ? -1 : 1;
        return a.currency.code.localeCompare(b.currency.code);
      });
  }, [enabledCurrencies, fromCode, evaluatedAmount, storedRates, primaryCode, marketQ.data, pinnedPairs]);

  const isCurrentPairPinned = pinnedPairs.some((p) => p.from === fromCode && p.to === toCode);

  const saveRateMut = useMutation({
    mutationFn: async (opts: {
      from: string;
      to: string;
      rate: string;
      date: string;
      storeInverse: boolean;
    }) => {
      const parsed = parseAmount(opts.rate);
      if (!parsed || new Decimal(parsed).lte(0)) {
        throw new Error("Enter a positive exchange rate.");
      }
      if (opts.from === opts.to) {
        throw new Error("From and To currencies must be different.");
      }
      const res = await api.storeExchangeRate(opts.from, opts.to, parsed, opts.date);
      if (opts.storeInverse) {
        const inv = invertRate(parsed);
        if (inv) {
          await api.storeExchangeRate(opts.to, opts.from, inv, opts.date);
        }
      }
      return res;
    },
    onSuccess: (_res, vars) => {
      void triggerNativeHaptic();
      toast(`Saved rate 1 ${vars.from} = ${vars.rate} ${vars.to}`, "success");
      setShowAddRate(false);
      setNewRateValue("");
      setCustomRateStr("");
      setEditingCustomRate(false);
      void qc.invalidateQueries({ queryKey: ["exchange-rates"] });
      void qc.invalidateQueries({ queryKey: ["rates"] });
      void qc.invalidateQueries({ queryKey: ["resolved-rate"] });
      void qc.invalidateQueries({ queryKey: ["rates-to-primary"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const deleteRateMut = useMutation({
    mutationFn: (id: string) => api.deleteExchangeRate(id),
    onSuccess: () => {
      toast("Exchange rate deleted");
      void qc.invalidateQueries({ queryKey: ["exchange-rates"] });
      void qc.invalidateQueries({ queryKey: ["rates"] });
      void qc.invalidateQueries({ queryKey: ["resolved-rate"] });
      void qc.invalidateQueries({ queryKey: ["rates-to-primary"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const addDashboardWidgetMut = useMutation({
    mutationFn: async (cardKey: DashboardCardKey) => {
      const current = dashboardPrefsQ.data ?? DEFAULT_DASHBOARD_PREFS;
      const cleanCards = sanitizeCards(current.cards);
      const exists = cleanCards.find((c) => c.key === cardKey);
      const nextCards = exists
        ? cleanCards.map((c) => (c.key === cardKey ? { ...c, visible: true } : c))
        : [makeCard(cardKey), ...cleanCards];
      await companionFetch("/api/companion/dashboard", {
        method: "PUT",
        body: { ...current, cards: nextCards },
      });
      return cardKey;
    },
    onSuccess: (key) => {
      void triggerNativeHaptic();
      toast(
        key === "currency_converter"
          ? "Added Currency Converter widget to Home"
          : "Added Exchange Rates Watchlist widget to Home",
        "success",
      );
      void qc.invalidateQueries({ queryKey: ["dashboard-prefs"] });
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const refreshMarketMut = useMutation({
    mutationFn: () => fetchMarketReferenceRates(primaryCode, { force: true }),
    onSuccess: (snap) => {
      qc.setQueryData(["market-fx-rates", primaryCode], snap);
      void triggerNativeHaptic();
      toast("Live market reference rates updated", "success");
    },
    onError: (e) => toast((e as Error).message, "error"),
  });

  const savedDashboardCards = useMemo(
    () => sanitizeCards(dashboardPrefsQ.data?.cards),
    [dashboardPrefsQ.data],
  );
  const hasConverterCard = savedDashboardCards.some(
    (c) => c.key === "currency_converter" && c.visible,
  );
  const hasRatesCard = savedDashboardCards.some(
    (c) => c.key === "exchange_rates" && c.visible,
  );

  function handleSwap() {
    void triggerNativeHaptic();
    setFromCodeState(toCode);
    setToCodeState(fromCode);
    if (customRateStr.trim()) {
      setCustomRateStr(invertRate(customRateStr) ?? "");
    }
  }

  async function handleCopy(text: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      void triggerNativeHaptic();
      toast(`Copied ${text}`, "info");
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1500);
    } catch {
      toast("Clipboard unavailable", "error");
    }
  }

  async function handlePinAndroidWidget(kind: NativeAndroidWidgetKind, label: string) {
    const res = await requestPinNativeWidget(kind);
    if (res.requested) {
      void triggerNativeHaptic();
      toast(`Confirm adding “${label}” on your phone home screen`, "success");
    } else {
      toast(
        res.message ||
          "Long-press your Android home screen → Widgets → Wallet to add this widget.",
        "info",
        { durationMs: 6000 },
      );
    }
  }

  // Smart deep-link for "Log Expense": prefill foreign currency amount when converting involving foreign currency
  const logExpenseHref = useMemo(() => {
    const p = new URLSearchParams({ type: "withdrawal" });
    if (fromCode !== primaryCode && evaluatedAmount) {
      p.set("amount", evaluatedAmount);
      p.set("foreignCode", fromCode);
    } else if (toCode !== primaryCode && convertedRaw) {
      p.set("amount", convertedRaw);
      p.set("foreignCode", toCode);
    } else if (evaluatedAmount) {
      p.set("amount", evaluatedAmount);
    }
    return `/new?${p.toString()}`;
  }, [fromCode, toCode, primaryCode, evaluatedAmount, convertedRaw]);

  const logTransferHref = useMemo(() => {
    const p = new URLSearchParams({ type: "transfer" });
    if (evaluatedAmount) p.set("amount", evaluatedAmount);
    return `/new?${p.toString()}`;
  }, [evaluatedAmount]);

  const shownStoredRates = useMemo(
    () => sortAndFilterRates(storedRates, rateFilter),
    [storedRates, rateFilter],
  );

  const isNative = isNativeStandalone();

  if (currenciesQ.isLoading) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-14" />
        <Skeleton className="h-64" />
        <Skeleton className="h-48" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Currency Exchange"
        subtitle={`Primary ${primaryCode} · ${storedRates.length} stored rate${storedRates.length === 1 ? "" : "s"}`}
        actions={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              loading={refreshMarketMut.isPending}
              onClick={() => refreshMarketMut.mutate()}
              aria-label="Refresh live market rates"
            >
              <RefreshCw className="size-4" aria-hidden />
              <span className="hidden sm:inline">Live rates</span>
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                setNewRateFrom(fromCode);
                setNewRateTo(toCode);
                setNewRateValue(
                  activeRate ? activeRate.toSignificantDigits(8).toFixed() : "",
                );
                setNewRateDate(isoDate());
                setShowAddRate((v) => !v);
              }}
            >
              <Plus className="size-4" aria-hidden />
              <span>Save rate</span>
            </Button>
          </div>
        }
      />

      <ErrorBox error={currenciesQ.error || ratesQ.error} />

      {/* ====================================================================
          1. HERO INTERACTIVE CONVERTER CARD
         ==================================================================== */}
      <Card data-no-swipe="true" className="flex flex-col gap-4 border-primary/20 bg-surface">
        {/* Currency Pair Selectors */}
        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-2">
          <div className="min-w-0">
            <Field label="From">
              {(id) => (
                <Select
                  id={id}
                  value={fromCode}
                  onChange={(e) => {
                    setFromCodeState(e.target.value);
                    setCustomRateStr("");
                    recordRecentForeignCurrency(e.target.value, primaryCode);
                  }}
                >
                  {enabledCurrencies.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.code} · {c.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          </div>

          <button
            type="button"
            data-compact-control="true"
            onClick={handleSwap}
            aria-label="Swap currencies"
            title="Swap From and To currencies"
            className="mb-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 text-fg transition hover:border-primary/50 hover:bg-primary-soft hover:text-primary active:scale-95"
          >
            <ArrowLeftRight className="size-4" aria-hidden />
          </button>

          <div className="min-w-0">
            <Field label="To">
              {(id) => (
                <Select
                  id={id}
                  value={toCode}
                  onChange={(e) => {
                    setToCodeState(e.target.value);
                    setCustomRateStr("");
                    recordRecentForeignCurrency(e.target.value, primaryCode);
                  }}
                >
                  {enabledCurrencies.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.code} · {c.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          </div>
        </div>

        {/* Amount Input + Quick Denomination Chips */}
        <div className="flex flex-col gap-2">
          <div className="relative">
            <Input
              id="exchange-amount-input"
              aria-label={`Amount in ${fromCode}`}
              type="text"
              inputMode="decimal"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="done"
              value={amountExpr}
              onChange={(e) => setAmountExpr(e.target.value)}
              onBlur={() => {
                if (amountExpr && /[+\-*/()]/.test(amountExpr)) {
                  setAmountExpr(evaluateCalcExpression(amountExpr));
                }
              }}
              placeholder="100"
              className="tabular h-14 pr-20 text-2xl font-bold tracking-tight sm:text-3xl"
            />
            <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 rounded-lg bg-surface-2 px-2.5 py-1 text-xs font-bold text-muted">
              {fromCode}
            </span>
          </div>

          {amountExpr && /[+\-*/()]/.test(amountExpr) && evaluatedAmount && (
            <p className="text-xs font-medium text-primary">
              = {formatConvertedAmount(evaluatedAmount)} {fromCode}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            {quickChips.slice(0, 6).map((amt) => (
              <button
                key={amt}
                type="button"
                data-compact-control="true"
                onClick={() => {
                  void triggerNativeHaptic();
                  setAmountExpr(String(amt));
                }}
                className={cn(
                  "rounded-lg border px-2.5 py-1 text-xs font-semibold tabular transition active:scale-95",
                  evaluatedAmount === String(amt)
                    ? "border-primary/40 bg-primary-soft text-primary"
                    : "border-border bg-surface-2/70 text-fg hover:border-primary/40",
                )}
              >
                {formatConvertedAmount(String(amt))}
              </button>
            ))}
          </div>
        </div>

        {/* Converted Result Hero Box */}
        <div className="flex flex-col gap-2.5 rounded-2xl border border-primary/20 bg-primary-soft/40 p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-muted">
                {evaluatedAmount ? `${formatConvertedAmount(evaluatedAmount)} ${fromCode} equals` : "Converted result"}
              </p>
              <div className="mt-1 flex flex-wrap items-baseline gap-2">
                <span className="tabular text-3xl font-bold tracking-tight text-fg sm:text-4xl">
                  {convertedRaw ? formatConvertedAmount(convertedRaw) : "—"}
                </span>
                <span className="text-base font-semibold text-primary">
                  {toMeta?.symbol && toMeta.symbol !== toCode ? `${toMeta.symbol} ` : ""}
                  {toCode}
                </span>
              </div>
            </div>

            {convertedRaw && (
              <button
                type="button"
                data-compact-control="true"
                onClick={() => void handleCopy(convertedRaw, "hero")}
                aria-label="Copy converted amount"
                className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-border bg-surface text-muted transition hover:text-primary active:scale-95"
              >
                {copiedKey === "hero" ? (
                  <Check className="size-4 text-success" aria-hidden />
                ) : (
                  <Copy className="size-4" aria-hidden />
                )}
              </button>
            )}
          </div>

          {/* Unit Rate + Source + Inverse */}
          {activeRate ? (
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted">
              <span className="font-mono font-semibold text-fg tabular">
                1 {fromCode} = {formatRate(activeRate)} {toCode}
              </span>
              {inverseActiveRate && (
                <span className="font-mono tabular">
                  · 1 {toCode} = {formatRate(inverseActiveRate)} {fromCode}
                </span>
              )}
              <Badge
                tone={
                  activeRateSource === "custom"
                    ? "warning"
                    : activeRateSource === "market"
                      ? "primary"
                      : "success"
                }
              >
                {activeRateSource === "custom"
                  ? "Custom rate"
                  : activeRateSource === "market"
                    ? "Live market"
                    : activeRateSource === "triangulated"
                      ? `Via ${storedResolved?.path.join(" → ")}`
                      : storedResolved?.date
                        ? `Stored · ${formatDate(storedResolved.date)}`
                        : "Stored rate"}
              </Badge>
            </div>
          ) : (
            <p className="text-xs text-warning">
              No stored or market rate found for {fromCode} → {toCode}. Enter a custom rate or tap “Save rate” above.
            </p>
          )}

          {/* Market Rate Comparison & 1-tap Save */}
          {marketRate && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-surface/85 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <Globe className="size-3.5 shrink-0 text-primary" aria-hidden />
                <span className="text-muted">Live market:</span>
                <span className="font-mono font-semibold text-fg tabular">
                  1 {fromCode} = {formatRate(marketRate)} {toCode}
                </span>
                {spreadPct !== null && (
                  <Badge
                    tone={
                      Math.abs(spreadPct) < 0.5
                        ? "neutral"
                        : spreadPct > 0
                          ? "success"
                          : "warning"
                    }
                  >
                    {spreadPct > 0 ? `+${spreadPct}%` : `${spreadPct}%`} vs market
                  </Badge>
                )}
              </div>
              <button
                type="button"
                data-compact-control="true"
                disabled={saveRateMut.isPending}
                onClick={() =>
                  saveRateMut.mutate({
                    from: fromCode,
                    to: toCode,
                    rate: marketRate.toSignificantDigits(8).toFixed(),
                    date: isoDate(),
                    storeInverse: true,
                  })
                }
                className="inline-flex items-center gap-1 rounded-lg bg-primary-soft px-2.5 py-1 text-xs font-semibold text-primary transition hover:bg-primary hover:text-primary-fg active:scale-95"
              >
                <Sparkles className="size-3" aria-hidden />
                <span>Sync to Firefly</span>
              </button>
            </div>
          )}

          {/* Custom Rate Override Editor */}
          {editingCustomRate ? (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-surface p-2.5">
              <span className="text-xs font-medium text-muted">1 {fromCode} =</span>
              <Input
                aria-label="Custom exchange rate"
                type="text"
                inputMode="decimal"
                autoCapitalize="none"
                value={customRateStr}
                onChange={(e) => setCustomRateStr(e.target.value)}
                placeholder={activeRate ? formatRate(activeRate) : "0.00"}
                className="h-9 w-32 text-base md:text-sm font-mono"
              />
              <span className="text-xs font-semibold text-fg">{toCode}</span>
              <div className="ml-auto flex items-center gap-1.5">
                {parsedCustomRate && (
                  <Button
                    type="button"
                    size="sm"
                    data-compact-control="true"
                    loading={saveRateMut.isPending}
                    onClick={() =>
                      saveRateMut.mutate({
                        from: fromCode,
                        to: toCode,
                        rate: parsedCustomRate.toSignificantDigits(8).toFixed(),
                        date: isoDate(),
                        storeInverse: true,
                      })
                    }
                  >
                    Save to Firefly
                  </Button>
                )}
                <button
                  type="button"
                  data-compact-control="true"
                  onClick={() => {
                    setCustomRateStr("");
                    setEditingCustomRate(false);
                  }}
                  className="rounded-lg px-2 py-1 text-xs font-medium text-muted hover:bg-surface-2 hover:text-fg"
                >
                  Reset
                </button>
              </div>
            </div>
          ) : null}

          {/* Action Strip */}
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Link
              href={logExpenseHref}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-primary px-3 text-xs font-semibold text-primary-fg transition hover:opacity-95 active:scale-95"
            >
              <ArrowUpRight className="size-3.5" aria-hidden />
              <span>Log Expense</span>
            </Link>
            <Link
              href={logTransferHref}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-border bg-surface px-3 text-xs font-semibold text-fg transition hover:bg-surface-2 active:scale-95"
            >
              <ArrowLeftRight className="size-3.5" aria-hidden />
              <span>Log Transfer</span>
            </Link>
            <button
              type="button"
              data-compact-control="true"
              onClick={() => {
                void triggerNativeHaptic();
                const next = togglePinnedPair(pinnedPairs, fromCode, toCode);
                setPinnedPairs(next);
                toast(
                  isCurrentPairPinned
                    ? `Unpinned ${fromCode} → ${toCode}`
                    : `Pinned ${fromCode} → ${toCode} to watchlist & widgets`,
                  "info",
                );
              }}
              className={cn(
                "inline-flex h-9 items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold transition active:scale-95",
                isCurrentPairPinned
                  ? "border-primary/40 bg-primary-soft text-primary"
                  : "border-border bg-surface text-fg hover:bg-surface-2",
              )}
            >
              {isCurrentPairPinned ? (
                <>
                  <PinOff className="size-3.5" aria-hidden />
                  <span>Pinned</span>
                </>
              ) : (
                <>
                  <Pin className="size-3.5" aria-hidden />
                  <span>Pin pair</span>
                </>
              )}
            </button>
            <button
              type="button"
              data-compact-control="true"
              onClick={() => {
                if (!editingCustomRate && !customRateStr && activeRate) {
                  setCustomRateStr(activeRate.toSignificantDigits(8).toFixed());
                }
                setEditingCustomRate((v) => !v);
              }}
              className="inline-flex h-9 items-center gap-1 rounded-xl border border-border bg-surface px-2.5 text-xs font-medium text-muted transition hover:text-fg active:scale-95"
            >
              <span>{editingCustomRate ? "Hide custom rate" : "Test custom rate"}</span>
            </button>
          </div>
        </div>
      </Card>

      {/* Optional Add/Update Stored Rate Drawer Card */}
      {showAddRate && (
        <Card className="flex flex-col gap-3 border-primary/30 bg-surface-2/40">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-fg">Save Exchange Rate to Firefly III</h2>
            <button
              type="button"
              data-compact-control="true"
              onClick={() => setShowAddRate(false)}
              aria-label="Close save rate form"
              className="flex size-8 items-center justify-center rounded-lg text-muted hover:bg-surface-2 hover:text-fg"
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              saveRateMut.mutate({
                from: newRateFrom || fromCode,
                to: newRateTo || toCode,
                rate: newRateValue,
                date: newRateDate,
                storeInverse: alsoInverse,
              });
            }}
            className="flex flex-col gap-3"
          >
            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-2">
              <div className="min-w-0">
                <Field label="From">
                  {(id) => (
                    <Select
                      id={id}
                      value={newRateFrom || fromCode}
                      onChange={(e) => setNewRateFrom(e.target.value)}
                    >
                      {enabledCurrencies.map((c) => (
                        <option key={c.code} value={c.code}>
                          {c.code} · {c.name}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
              </div>
              <button
                type="button"
                data-compact-control="true"
                aria-label="Swap new rate currencies"
                onClick={() => {
                  const s = swapPair(newRateFrom || fromCode, newRateTo || toCode, newRateValue);
                  setNewRateFrom(s.from);
                  setNewRateTo(s.to);
                  setNewRateValue(s.rate);
                }}
                className="mb-0.5 flex size-10 items-center justify-center rounded-xl border border-border bg-surface text-muted hover:text-primary"
              >
                <ArrowLeftRight className="size-4" aria-hidden />
              </button>
              <div className="min-w-0">
                <Field label="To">
                  {(id) => (
                    <Select
                      id={id}
                      value={newRateTo || toCode}
                      onChange={(e) => setNewRateTo(e.target.value)}
                    >
                      {enabledCurrencies.map((c) => (
                        <option key={c.code} value={c.code}>
                          {c.code} · {c.name}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <Field label={`1 ${newRateFrom || fromCode} = ? ${newRateTo || toCode}`}>
                {(id) => (
                  <Input
                    id={id}
                    inputMode="decimal"
                    autoCapitalize="none"
                    placeholder="0.376"
                    value={newRateValue}
                    onChange={(e) => setNewRateValue(e.target.value)}
                    required
                  />
                )}
              </Field>
              <Field label="Effective date">
                {(id) => (
                  <Input
                    id={id}
                    type="date"
                    value={newRateDate}
                    onChange={(e) => setNewRateDate(e.target.value)}
                    required
                  />
                )}
              </Field>
            </div>

            {ratePreview(newRateFrom || fromCode, newRateTo || toCode, newRateValue) && (
              <p className="rounded-xl bg-surface px-3 py-2 text-xs font-medium text-fg">
                {ratePreview(newRateFrom || fromCode, newRateTo || toCode, newRateValue)}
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
                <span>
                  Also store inverse ({newRateTo || toCode} → {newRateFrom || fromCode})
                </span>
              </label>
              <div className="flex items-center gap-2">
                {marketQ.data && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      const m = resolveMarketRate(
                        marketQ.data,
                        newRateFrom || fromCode,
                        newRateTo || toCode,
                      );
                      if (m) setNewRateValue(m.toSignificantDigits(8).toFixed());
                    }}
                  >
                    <Globe className="size-3.5" aria-hidden />
                    <span>Fill market</span>
                  </Button>
                )}
                <Button type="submit" size="sm" loading={saveRateMut.isPending}>
                  <Check className="size-4" aria-hidden />
                  <span>Save rate</span>
                </Button>
              </div>
            </div>
          </form>
        </Card>
      )}

      {/* ====================================================================
          2. MULTI-CURRENCY BOARD & TRAVEL CHEAT SHEET (2-col on desktop)
         ==================================================================== */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* Multi-Currency Live Board */}
        <Card className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-fg">All Enabled Currencies</h2>
              <p className="text-xs text-muted">
                {formatConvertedAmount(evaluatedAmount || "1")} {fromCode} converted across your currencies
              </p>
            </div>
            <Badge tone="neutral">{multiBoardRows.length}</Badge>
          </div>

          {multiBoardRows.length === 0 ? (
            <EmptyState title="Only one currency enabled">
              Enable more currencies in Settings → Currencies to compare them side by side.
            </EmptyState>
          ) : (
            <ul className="divide-y divide-border/70">
              {multiBoardRows.map((row) => {
                const pairPinned = pinnedPairs.some(
                  (p) => p.from === fromCode && p.to === row.currency.code,
                );
                return (
                <li
                  key={row.currency.code}
                  className="flex items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0"
                >
                  <button
                    type="button"
                    data-compact-control="true"
                    onClick={() => {
                      setToCodeState(row.currency.code);
                      setCustomRateStr("");
                      recordRecentForeignCurrency(row.currency.code, primaryCode);
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left transition hover:text-primary"
                  >
                    <span
                      className={cn(
                        "flex size-9 shrink-0 items-center justify-center rounded-xl text-xs font-bold",
                        row.currency.code === toCode
                          ? "bg-primary text-primary-fg"
                          : "bg-surface-2 text-fg",
                      )}
                    >
                      {row.currency.code}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-semibold text-fg">
                          {row.currency.name}
                        </span>
                        {row.currency.primary && <Badge tone="primary">Primary</Badge>}
                      </div>
                      <p className="truncate font-mono text-[11px] text-muted tabular">
                        {row.rate
                          ? `1 ${fromCode} = ${formatRate(row.rate)} ${row.currency.code}`
                          : "No rate stored"}
                      </p>
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-1">
                    <div className="text-right">
                      <p className="font-mono text-sm font-bold tabular text-fg">
                        {row.converted ? formatConvertedAmount(row.converted) : "—"}
                      </p>
                      <p className="text-[10px] text-muted">
                        {row.source === "market"
                          ? "Live market"
                          : row.date
                            ? formatDate(row.date)
                            : row.currency.code}
                      </p>
                    </div>
                    <button
                      type="button"
                      data-compact-control="true"
                      onClick={() => {
                        void triggerNativeHaptic();
                        const next = togglePinnedPair(pinnedPairs, fromCode, row.currency.code);
                        setPinnedPairs(next);
                        toast(
                          pairPinned
                            ? `Unpinned ${fromCode} → ${row.currency.code}`
                            : `Pinned ${fromCode} → ${row.currency.code} to widget`,
                          "info",
                        );
                      }}
                      aria-label={
                        pairPinned
                          ? `Unpin ${fromCode} to ${row.currency.code}`
                          : `Pin ${fromCode} to ${row.currency.code} to widget`
                      }
                      title={
                        pairPinned
                          ? `Unpin ${fromCode} → ${row.currency.code}`
                          : `Pin ${fromCode} → ${row.currency.code} to widget`
                      }
                      className={cn(
                        "flex size-8 items-center justify-center rounded-lg transition",
                        pairPinned
                          ? "bg-primary-soft text-primary"
                          : "text-muted hover:bg-surface-2 hover:text-fg",
                      )}
                    >
                      {pairPinned ? (
                        <PinOff className="size-3.5" aria-hidden />
                      ) : (
                        <Pin className="size-3.5" aria-hidden />
                      )}
                    </button>
                    {row.converted && (
                      <button
                        type="button"
                        data-compact-control="true"
                        onClick={() =>
                          void handleCopy(row.converted!, `board-${row.currency.code}`)
                        }
                        aria-label={`Copy ${row.currency.code} amount`}
                        className="flex size-8 items-center justify-center rounded-lg text-muted hover:bg-surface-2 hover:text-fg"
                      >
                        {copiedKey === `board-${row.currency.code}` ? (
                          <Check className="size-3.5 text-success" aria-hidden />
                        ) : (
                          <Copy className="size-3.5" aria-hidden />
                        )}
                      </button>
                    )}
                  </div>
                </li>
                );
              })}
            </ul>
          )}
        </Card>

        {/* Quick Travel Cheat Sheet */}
        <Card className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-fg">Quick Reference Table</h2>
              <p className="text-xs text-muted">
                Instant travel price lookup:{" "}
                {cheatFlipped ? `${toCode} → ${fromCode}` : `${fromCode} → ${toCode}`}
              </p>
            </div>
            <button
              type="button"
              data-compact-control="true"
              onClick={() => setCheatFlipped((v) => !v)}
              className="inline-flex items-center gap-1 rounded-xl border border-border bg-surface-2 px-2.5 py-1.5 text-xs font-semibold text-fg transition hover:border-primary/40 hover:text-primary active:scale-95"
            >
              <ArrowLeftRight className="size-3.5" aria-hidden />
              <span>Flip</span>
            </button>
          </div>

          {cheatSheetRows.length === 0 ? (
            <EmptyState title="No active rate for reference table">
              Add a rate or refresh live market rates to generate quick lookup amounts.
            </EmptyState>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              {cheatSheetRows.map((row) => (
                <div
                  key={row.fromAmount}
                  className="flex items-center justify-between gap-2 rounded-xl border border-border/70 bg-surface-2/40 px-3 py-2 text-xs"
                >
                  <span className="font-mono font-semibold text-muted tabular">
                    {row.fromAmount} {cheatFlipped ? toCode : fromCode}
                  </span>
                  <span className="font-mono font-bold text-fg tabular">
                    {row.toAmount} {cheatFlipped ? fromCode : toCode}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      {/* ====================================================================
          3. RATE HISTORY CHART (when stored Firefly rates exist for pair)
         ==================================================================== */}
      {historySeries.points.length > 0 && (
        <Card className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="flex size-8 items-center justify-center rounded-xl bg-primary-soft text-primary">
                <TrendingUp className="size-4" aria-hidden />
              </span>
              <div>
                <h2 className="text-sm font-bold text-fg">
                  Stored Rate Trend ({fromCode} → {toCode})
                </h2>
                <p className="text-xs text-muted">
                  {historySeries.points.length} stored point{historySeries.points.length === 1 ? "" : "s"} in Firefly III
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {historySeries.min !== null && (
                <Badge tone="neutral">Min {formatRate(historySeries.min)}</Badge>
              )}
              {historySeries.max !== null && (
                <Badge tone="neutral">Max {formatRate(historySeries.max)}</Badge>
              )}
              {historySeries.changePct !== null && (
                <Badge
                  tone={
                    historySeries.changePct > 0
                      ? "success"
                      : historySeries.changePct < 0
                        ? "danger"
                        : "neutral"
                  }
                >
                  {historySeries.changePct > 0
                    ? `+${historySeries.changePct}%`
                    : `${historySeries.changePct}%`}
                </Badge>
              )}
            </div>
          </div>

          {historySeries.points.length >= 2 ? (
            <div data-no-swipe="true" className="h-48 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={historySeries.points}
                  margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
                >
                  <defs>
                    <linearGradient id="fxRateGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--color-primary)" stopOpacity={0.28} />
                      <stop offset="100%" stopColor="var(--color-primary)" stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} />
                  <XAxis
                    dataKey="date"
                    tick={{ fontSize: 11, fill: "var(--color-muted)" }}
                    tickLine={false}
                    axisLine={false}
                  />
                  <YAxis
                    domain={["auto", "auto"]}
                    tick={{ fontSize: 11, fill: "var(--color-muted)" }}
                    tickLine={false}
                    axisLine={false}
                    width={54}
                  />
                  <Tooltip
                    contentStyle={{
                      background: "var(--color-surface)",
                      border: "1px solid var(--color-border)",
                      borderRadius: "12px",
                      fontSize: "12px",
                    }}
                    formatter={(val) => [
                      `1 ${fromCode} = ${formatRate(Number(val ?? 0))} ${toCode}`,
                      "Rate",
                    ]}
                  />
                  <Area
                    type="monotone"
                    dataKey="rate"
                    stroke="var(--color-primary)"
                    strokeWidth={2.5}
                    fill="url(#fxRateGrad)"
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <p className="rounded-xl bg-surface-2/60 px-3 py-2 text-xs text-muted">
              Latest stored rate on {formatDate(historySeries.points[0].date)}:{" "}
              <strong className="font-mono text-fg">
                1 {fromCode} = {historySeries.points[0].rawRate} {toCode}
              </strong>
              . Save future rates to build your trend chart.
            </p>
          )}
        </Card>
      )}

      {/* ====================================================================
          4. HOME SCREEN & ANDROID LAUNCHER WIDGETS HUB
         ==================================================================== */}
      <Card className="flex flex-col gap-3.5">
        <div className="flex items-center gap-2.5">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary">
            <LayoutGrid className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <h2 className="text-sm font-bold text-fg">Add Useful Widgets to Your Screen</h2>
            <p className="text-xs text-muted">
              Pin live FX & quick-entry widgets to your Wallet dashboard or Android home screen.
            </p>
          </div>
        </div>

        {/* In-App Wallet Home Screen Widgets */}
        <div className="flex flex-col gap-2">
          <p className="text-[11px] font-semibold tracking-wider text-muted uppercase">
            Wallet Home Screen Widgets
          </p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex items-center justify-between gap-2.5 rounded-xl border border-border/80 bg-surface-2/40 p-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-fg">Currency Converter</p>
                <p className="text-xs text-muted">
                  Inline converter + 1-tap Log Expense right on Home
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant={hasConverterCard ? "secondary" : "primary"}
                disabled={hasConverterCard}
                loading={addDashboardWidgetMut.isPending}
                onClick={() => addDashboardWidgetMut.mutate("currency_converter")}
                className="shrink-0"
              >
                {hasConverterCard ? "Added" : "Add"}
              </Button>
            </div>

            <div className="flex items-center justify-between gap-2.5 rounded-xl border border-border/80 bg-surface-2/40 p-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-fg">Exchange Rates Watchlist</p>
                <p className="text-xs text-muted">
                  Pinned FX pairs with flip & quick-convert tap
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant={hasRatesCard ? "secondary" : "primary"}
                disabled={hasRatesCard}
                loading={addDashboardWidgetMut.isPending}
                onClick={() => addDashboardWidgetMut.mutate("exchange_rates")}
                className="shrink-0"
              >
                {hasRatesCard ? "Added" : "Add"}
              </Button>
            </div>
          </div>
        </div>

        {/* Active Travel Currency + Live Widget Slots Control */}
        <div className="flex flex-col gap-2.5 rounded-xl border border-border/80 bg-surface-2/40 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-semibold text-fg">Travel / Priority Currency</p>
              <p className="text-[11px] text-muted">
                Locks your top home-screen slot & Quick Bar expense currency (e.g., GEL while traveling).
              </p>
            </div>
            {travelCurrency && (
              <Badge tone="primary">Active: {travelCurrency}</Badge>
            )}
          </div>
          <div className="-mx-0.5 flex items-center gap-1.5 overflow-x-auto px-0.5 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <button
              type="button"
              data-compact-control="true"
              onClick={() => {
                void triggerNativeHaptic();
                setTravelCurrency(saveTravelCurrency(null));
                toast("Travel currency cleared (auto priority)", "info");
              }}
              className={cn(
                "shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
                !travelCurrency
                  ? "border-primary/40 bg-primary-soft text-primary"
                  : "border-border bg-surface text-muted hover:text-fg",
              )}
            >
              Auto
            </button>
            {enabledCurrencies
              .filter((c) => c.code !== primaryCode)
              .map((c) => {
                const active = travelCurrency === c.code;
                return (
                  <button
                    key={c.code}
                    type="button"
                    data-compact-control="true"
                    onClick={() => {
                      void triggerNativeHaptic();
                      const next = saveTravelCurrency(active ? null : c.code);
                      setTravelCurrency(next);
                      if (next) {
                        setPinnedPairs(promotePinnedPair(pinnedPairs, primaryCode, c.code));
                        toast(`Travel currency set to ${c.code} (Slot #1)`, "success");
                      } else {
                        toast("Travel currency cleared", "info");
                      }
                    }}
                    className={cn(
                      "shrink-0 rounded-full border px-2.5 py-1 text-xs font-semibold transition-colors",
                      active
                        ? "border-primary bg-primary text-primary-fg"
                        : "border-border bg-surface text-fg hover:border-primary/40",
                    )}
                  >
                    {c.code}
                  </button>
                );
              })}
          </div>

          {effectiveWatchlist.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-border/60">
              <span className="text-[11px] font-medium text-muted">
                Widget Page 1:
              </span>
              {effectiveWatchlist.slice(0, 3).map((pair, idx) => (
                <button
                  key={`${pair.from}-${pair.to}`}
                  type="button"
                  data-compact-control="true"
                  onClick={() => {
                    setFromCodeState(pair.from);
                    setToCodeState(pair.to);
                    setCustomRateStr("");
                    window.scrollTo({ top: 0, behavior: "smooth" });
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-2 py-0.5 text-[11px] font-semibold text-fg hover:border-primary/40 hover:text-primary"
                >
                  <span className="text-muted">#{idx + 1}</span>
                  <span>
                    {pair.from} → {pair.to}
                  </span>
                </button>
              ))}
              {effectiveWatchlist.length > 3 && (
                <span className="text-[11px] text-muted">
                  +{effectiveWatchlist.length - 3} more across widget pages
                </span>
              )}
            </div>
          )}
        </div>

        {/* Android Phone Home Screen Widgets */}
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <p className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wider text-muted uppercase">
              <Smartphone className="size-3.5" aria-hidden />
              <span>Android Phone Home Screen Widgets</span>
            </p>
            {!isNative && <Badge tone="neutral">Android APK</Badge>}
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {[
              {
                kind: "exchange" as const,
                title: "Currency Exchange (4×2+)",
                desc: "Tap any row to switch currency, flip ⇄, page 1/3 ›, tap quick amounts, or refresh ↻ live rates right from Home.",
              },
              {
                kind: "summary" as const,
                title: "Balance & Summary (4×2)",
                desc: "Total balance & net cashflow with in-place 30d/7d toggle, Hide/Show privacy button & fast entry.",
              },
              {
                kind: "quick_actions" as const,
                title: "Quick Actions Bar (4×1)",
                desc: "1-tap Expense (tracks active Travel Currency), Income, Transfer & Exchange dock.",
              },
            ].map((w) => (
              <div
                key={w.kind}
                className="flex flex-col justify-between gap-2.5 rounded-xl border border-border/80 bg-surface-2/40 p-3"
              >
                <div>
                  <p className="text-sm font-semibold text-fg">{w.title}</p>
                  <p className="mt-0.5 text-xs text-muted">{w.desc}</p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => void handlePinAndroidWidget(w.kind, w.title)}
                  className="w-full"
                >
                  <Plus className="size-3.5" aria-hidden />
                  <span>Add to Phone Screen</span>
                </Button>
              </div>
            ))}
          </div>
        </div>
      </Card>

      {/* ====================================================================
          5. STORED FIREFLY III EXCHANGE RATES LIST
         ==================================================================== */}
      <Card className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-fg">Stored Firefly III Rates</h2>
            <p className="text-xs text-muted">
              Tap any rate to load it in the converter above, or remove outdated entries.
            </p>
          </div>
          <Link
            href="/settings#currencies"
            className="text-xs font-semibold text-primary hover:underline"
          >
            Manage currencies →
          </Link>
        </div>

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
              key={c.code}
              type="button"
              data-compact-control="true"
              onClick={() => setRateFilter(c.code)}
              className={cn(
                "shrink-0 rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                rateFilter === c.code
                  ? "border-primary/40 bg-primary-soft text-primary"
                  : "border-border bg-surface text-muted hover:text-fg",
              )}
            >
              {c.code}
            </button>
          ))}
        </div>

        {ratesQ.isLoading ? (
          <div className="flex flex-col gap-2">
            <Skeleton className="h-14" />
            <Skeleton className="h-14" />
          </div>
        ) : shownStoredRates.length === 0 ? (
          <EmptyState title="No stored exchange rates yet">
            Tap “Save rate” above or “Sync to Firefly” on any live market rate.
          </EmptyState>
        ) : (
          <ul className="flex flex-col gap-2">
            {shownStoredRates.map((r) => {
              const rf = rateFrom(r);
              const rt = rateTo(r);
              return (
                <li
                  key={r.id}
                  className="flex items-center justify-between gap-2.5 rounded-xl border border-border/80 bg-surface p-3 text-sm"
                >
                  <button
                    type="button"
                    data-compact-control="true"
                    onClick={() => {
                      setFromCodeState(rf);
                      setToCodeState(rt);
                      setCustomRateStr("");
                      window.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone="primary">
                        {rf} → {rt}
                      </Badge>
                      <span className="text-[11px] text-muted">
                        {formatDate(r.attributes.date)}
                      </span>
                    </div>
                    <p className="mt-1 truncate font-mono text-sm font-semibold tabular text-fg">
                      1 {rf} = {formatRate(r.attributes.rate)} {rt}
                    </p>
                  </button>

                  <button
                    type="button"
                    data-compact-control="true"
                    onClick={() =>
                      setRateToDelete({
                        id: r.id,
                        label: `1 ${rf} = ${formatRate(r.attributes.rate)} ${rt}`,
                      })
                    }
                    aria-label={`Delete rate ${rf} to ${rt}`}
                    className="flex size-9 shrink-0 items-center justify-center rounded-xl text-muted hover:bg-danger-soft/50 hover:text-danger"
                  >
                    <Trash2 className="size-4" aria-hidden />
                  </button>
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
        confirmLabel="Delete"
        confirmVariant="danger"
        loading={deleteRateMut.isPending}
        onConfirm={() => {
          if (rateToDelete) {
            deleteRateMut.mutate(rateToDelete.id, {
              onSettled: () => setRateToDelete(null),
            });
          }
        }}
      />
    </div>
  );
}
