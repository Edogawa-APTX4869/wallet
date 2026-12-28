"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/firefly/api";
import { useCurrencies, usePrimaryCurrency } from "@/lib/hooks";
import { isPrivacyMode, subscribePrivacyMode } from "@/lib/privacy-mode";
import {
  buildEffectiveWatchlist,
  buildNativeWidgetRates,
  fetchMarketReferenceRates,
  loadPinnedPairs,
  loadRecentForeignCurrencies,
  loadTravelCurrency,
  normalizeExchangeCurrencies,
  subscribeWatchlistPrefs,
} from "@/lib/exchange";
import { syncNativeWidgetSnapshot } from "@/lib/native-wallet";

/**
 * Headless global synchronizer mounted inside AppShell.
 * Keeps Android Home Screen AppWidgets continuously synced with:
 * - Privacy Mode (`hideBalances`)
 * - Active Travel Currency & Recent Foreign Currencies
 * - Deduplicated FX Watchlist (up to 9 pairs across Exchange widget pages)
 */
export function NativeWidgetSyncer() {
  const privacyOn = useSyncExternalStore(subscribePrivacyMode, isPrivacyMode, () => false);
  const [prefsRev, setPrefsRev] = useState(0);

  useEffect(() => {
    return subscribeWatchlistPrefs(() => setPrefsRev((v) => v + 1));
  }, []);

  const currenciesQ = useCurrencies();
  const primaryQ = usePrimaryCurrency();
  const primaryCode = primaryQ.data?.code ?? "BHD";

  const enabledCurrencies = useMemo(
    () => normalizeExchangeCurrencies(currenciesQ.data, primaryCode).filter((c) => c.enabled),
    [currenciesQ.data, primaryCode],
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

  const marketQ = useQuery({
    queryKey: ["market-fx-rates", primaryCode],
    queryFn: () => fetchMarketReferenceRates(primaryCode),
    enabled: Boolean(currenciesQ.data),
    staleTime: 30 * 60_000,
    retry: false,
  });

  // Always sync privacy toggle immediately, even before currencies load
  useEffect(() => {
    const travelCurrency = loadTravelCurrency();
    void syncNativeWidgetSnapshot({
      hideBalances: privacyOn,
      travelCurrency,
    });
  }, [privacyOn, prefsRev]);

  // Sync ranked, deduplicated FX rates + travel currency to Android widgets app-wide
  useEffect(() => {
    if (!currenciesQ.data) return;
    if (!ratesQ.data && !marketQ.data) return;

    const travelCurrency = loadTravelCurrency();
    const pinnedPairs = loadPinnedPairs();
    const recentForeignCodes = loadRecentForeignCurrencies();
    const enabledCodes = enabledCurrencies.map((c) => c.code);
    const storedRates = ratesQ.data ?? [];

    const watchlist = buildEffectiveWatchlist({
      pinnedPairs,
      primaryCode,
      enabledCodes,
      storedRates,
      travelCurrency,
      recentForeignCodes,
      limit: 9,
    });

    const widgetRates = buildNativeWidgetRates({
      watchlist,
      storedRates,
      currencies: enabledCurrencies,
      primaryCode,
      marketSnapshot: marketQ.data,
      maxCount: 9,
    });

    if (widgetRates.length === 0) return;

    const fallbackForeign =
      enabledCurrencies.find((c) => c.code !== primaryCode)?.code ?? "";
    const topForeign =
      travelCurrency || widgetRates[0]?.foreignCode || fallbackForeign;

    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");

    void syncNativeWidgetSnapshot({
      primaryCode,
      travelCurrency,
      hideBalances: privacyOn,
      topForeignCode: topForeign,
      rates: widgetRates,
      updatedAtLabel: `Updated ${hh}:${mm}`,
    });
  }, [
    currenciesQ.data,
    enabledCurrencies,
    primaryCode,
    ratesQ.data,
    marketQ.data,
    privacyOn,
    prefsRev,
  ]);

  return null;
}
