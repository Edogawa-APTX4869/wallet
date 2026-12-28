import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import Decimal from "decimal.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCheatSheetRows,
  buildEffectiveWatchlist,
  buildNativeWidgetRates,
  buildQuickRefPairText,
  buildRateHistorySeries,
  computeMarketSpreadPct,
  convertWithRate,
  formatConvertedAmount,
  loadPinnedPairs,
  loadRecentForeignCurrencies,
  loadTravelCurrency,
  normalizeExchangeCurrencies,
  promotePinnedPair,
  recordRecentForeignCurrency,
  resolveMarketRate,
  resolveRateFromList,
  saveTravelCurrency,
  smartQuickAmountsForRate,
  togglePinnedPair,
} from "@/lib/exchange";
import { CARD_CATALOG, makeCard, sanitizeCards } from "@/lib/dashboard-cards";
import { resolveWalletDeepLink } from "@/components/capacitor-bridge";
import { formatMoney } from "@/lib/utils";
import { setPrivacyMode } from "@/lib/privacy-mode";

const ROOT = path.resolve(__dirname, "../..");

const SAMPLE_RATES = [
  { id: "1", attributes: { from: "BHD", to: "USD", rate: "2.65", date: "2026-10-01" } },
  { id: "2", attributes: { from: "BHD", to: "USD", rate: "2.6525", date: "2026-12-01" } },
  { id: "3", attributes: { from: "BHD", to: "AMD", rate: "1020", date: "2026-11-01" } },
  { id: "4", attributes: { from: "BHD", to: "AMD", rate: "1032.4", date: "2026-12-20" } },
  { id: "5", attributes: { from: "EUR", to: "USD", rate: "1.08", date: "2026-12-10" } },
];

describe("Currency Exchange FX engine", () => {
  it("resolves direct, inverse, identity, and triangulated rates cleanly", () => {
    expect(resolveRateFromList(SAMPLE_RATES, "BHD", "BHD", "BHD")?.source).toBe("identity");

    const direct = resolveRateFromList(SAMPLE_RATES, "BHD", "USD", "BHD");
    expect(direct?.source).toBe("direct");
    expect(direct?.rate.toString()).toBe("2.6525");

    const inv = resolveRateFromList(SAMPLE_RATES, "AMD", "BHD", "BHD");
    expect(inv?.source).toBe("inverse");
    expect(inv?.rate.toDecimalPlaces(6).toString()).toBe("0.000969");

    // USD -> AMD triangulates via BHD
    const tri = resolveRateFromList(SAMPLE_RATES, "USD", "AMD", "BHD");
    expect(tri?.source).toBe("triangulated");
    expect(tri?.path).toEqual(["USD", "BHD", "AMD"]);
    expect(tri?.rate.toDecimalPlaces(2).toString()).toBe("389.22");
  });

  it("computes live market cross-rates, spreads, and formatted conversions", () => {
    const snap = {
      base: "BHD",
      rates: { BHD: 1, USD: 2.6525, AMD: 1040, GEL: 7.21 },
      fetchedAt: 1_700_000_000_000,
    };
    const usdToAmd = resolveMarketRate(snap, "USD", "AMD");
    expect(usdToAmd?.toDecimalPlaces(2).toString()).toBe("392.08");

    const spread = computeMarketSpreadPct(new Decimal("1032.4"), new Decimal("1040"));
    expect(spread).toBe(-0.73);

    expect(formatConvertedAmount(convertWithRate("100", "1032.4", 2))).toBe("103,240.00");
    expect(formatConvertedAmount(convertWithRate("10000", new Decimal(1).div("1032.4"), 3))).toBe("9.686");
  });

  it("builds chronological rate history with min/max/changePct and adaptive travel cheat sheets", () => {
    const history = buildRateHistorySeries(SAMPLE_RATES, "BHD", "AMD");
    expect(history.points.map((p) => p.date)).toEqual(["2026-11-01", "2026-12-20"]);
    expect(history.min).toBe(1020);
    expect(history.max).toBe(1032.4);
    expect(history.changePct).toBe(1.22);

    // High-unit currency like AMD -> BHD scales quick amounts up (500..100,000)
    const amdToBhdRate = new Decimal(1).div("1032.4");
    expect(smartQuickAmountsForRate(amdToBhdRate)[0]).toBe(500);
    const cheat = buildCheatSheetRows(amdToBhdRate, 3);
    expect(cheat[0]).toEqual({ fromAmount: "500", toAmount: "0.484" });

    // Standard tier vs higher travel tier
    const tiers = buildQuickRefPairText("BHD", "GEL", new Decimal("7.21"), 2);
    expect(tiers.standard).toContain("10 BHD = 72.10 GEL");
    expect(tiers.alt).toContain("250 BHD = 1,802.50 GEL");

    // Standard currency like BHD -> USD uses 1..1,000
    expect(smartQuickAmountsForRate(new Decimal("2.65"))[0]).toBe(1);
  });

  it("deduplicates inverse pairs (so GEL is never pushed out by AMD<->BHD), supports travel currency & multi-page widget rows", () => {
    const store = new Map<string, string>();
    const mockStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };
    vi.stubGlobal("window", { localStorage: mockStorage });
    try {
      // Simulate Firefly having BOTH directions saved for AMD and USD plus enabled GEL
      const dupStoredRates = [
        { id: "10", attributes: { from: "AMD", to: "BHD", rate: "0.001088", date: "2026-12-27" } },
        { id: "11", attributes: { from: "BHD", to: "AMD", rate: "919.46", date: "2026-12-27" } },
        { id: "12", attributes: { from: "BHD", to: "USD", rate: "2.6455", date: "2026-12-26" } },
        { id: "13", attributes: { from: "USD", to: "BHD", rate: "0.378", date: "2026-12-26" } },
      ];
      const watchlistNoPin = buildEffectiveWatchlist({
        pinnedPairs: [],
        primaryCode: "BHD",
        enabledCodes: ["BHD", "AMD", "GEL", "USD", "EUR"],
        storedRates: dupStoredRates,
      });
      // Slot 1..4 are ALL distinct currencies (AMD, USD, GEL, EUR) with zero AMD->BHD + BHD->AMD duplication!
      expect(watchlistNoPin.slice(0, 4)).toEqual([
        { from: "BHD", to: "AMD" },
        { from: "BHD", to: "USD" },
        { from: "BHD", to: "GEL" },
        { from: "BHD", to: "EUR" },
      ]);

      // Setting Travel Currency or Recent Currency puts GEL right at Slot #1
      saveTravelCurrency("gel");
      expect(loadTravelCurrency()).toBe("GEL");
      const recent = recordRecentForeignCurrency("eur", "BHD");
      expect(recent).toEqual(["EUR"]);
      expect(loadRecentForeignCurrencies()).toEqual(["EUR"]);

      let pinned = togglePinnedPair([], "BHD", "AMD");
      pinned = togglePinnedPair(pinned, "BHD", "USD");
      pinned = promotePinnedPair(pinned, "BHD", "GEL");
      expect(loadPinnedPairs()[0]).toEqual({ from: "BHD", to: "GEL" });

      const watchlist = buildEffectiveWatchlist({
        pinnedPairs: pinned,
        primaryCode: "BHD",
        enabledCodes: ["BHD", "USD", "AMD", "EUR", "GEL"],
        storedRates: SAMPLE_RATES,
        travelCurrency: loadTravelCurrency(),
        recentForeignCodes: loadRecentForeignCurrencies(),
      });
      expect(watchlist[0]).toEqual({ from: "BHD", to: "GEL" });
      expect(watchlist[1]).toEqual({ from: "BHD", to: "USD" });
      expect(watchlist[2]).toEqual({ from: "BHD", to: "AMD" });

      const currencies = normalizeExchangeCurrencies(
        [
          { attributes: { code: "BHD", name: "Bahraini Dinar", symbol: "BD", decimal_places: 3, enabled: true, default: true } },
          { attributes: { code: "USD", name: "US Dollar", symbol: "$", decimal_places: 2, enabled: true } },
          { attributes: { code: "AMD", name: "Armenian Dram", symbol: "֏", decimal_places: 2, enabled: true } },
          { attributes: { code: "GEL", name: "Georgian Lari", symbol: "₾", decimal_places: 2, enabled: true } },
        ],
        "BHD",
      );
      const marketSnap = {
        base: "BHD",
        rates: { BHD: 1, USD: 2.6525, AMD: 1032.4, GEL: 7.21, EUR: 2.44 },
        fetchedAt: Date.now(),
      };
      const widgetRates = buildNativeWidgetRates({
        watchlist,
        storedRates: SAMPLE_RATES,
        currencies,
        primaryCode: "BHD",
        marketSnapshot: marketSnap,
      });
      expect(widgetRates.length).toBeGreaterThanOrEqual(4);
      expect(widgetRates[0]).toMatchObject({
        from: "BHD",
        to: "GEL",
        foreignCode: "GEL",
        source: "Market",
      });
      expect(widgetRates[0].quickRefAltText).toContain("250 BHD =");
      expect(widgetRates[0].invQuickRefText).toContain("10 GEL =");
      expect(widgetRates[1].rateText).toBe("1 BHD = 2.6525 USD");
      expect(widgetRates[1].source).toBe("Firefly");
      expect(widgetRates[2].quick100).toBe("103,240.00 AMD");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("allows unmasked snapshot formatting when privacy mode is enabled inside app", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
      dispatchEvent: () => true,
    });
    try {
      setPrivacyMode(true);
      expect(formatMoney("1250.5", "BHD", 3)).toBe("••••");
      const rawText = formatMoney("1250.5", "BHD", 3, undefined, { ignorePrivacy: true });
      expect(rawText).not.toBe("••••");
      expect(rawText).toContain("1,250.500");
    } finally {
      setPrivacyMode(false);
      vi.unstubAllGlobals();
    }
  });
});

describe("Dashboard FX widgets, deep links & interactive Android AppWidget contracts", () => {
  beforeEach(() => {});
  afterEach(() => {});

  it("registers currency_converter and exchange_rates in CARD_CATALOG and resolves /exchange deep links", () => {
    expect(CARD_CATALOG.some((c) => c.key === "currency_converter")).toBe(true);
    expect(CARD_CATALOG.some((c) => c.key === "exchange_rates")).toBe(true);

    const sanitized = sanitizeCards([makeCard("currency_converter"), makeCard("exchange_rates")]);
    expect(sanitized.map((c) => c.key)).toEqual(["currency_converter", "exchange_rates"]);

    expect(
      resolveWalletDeepLink("com.alqubaiti.wallet://app/exchange?from=BHD&to=GEL"),
    ).toBe("/exchange?from=BHD&to=GEL");
  });

  it("registers interactive Android AppWidget broadcast actions, 5 adaptive rows, and summary toggles", () => {
    const manifest = readFileSync(
      path.join(ROOT, "android/app/src/main/AndroidManifest.xml"),
      "utf8",
    );
    expect(manifest).toContain('android:name=".WalletExchangeWidgetProvider"');
    expect(manifest).toContain('android:name=".WalletSummaryWidgetProvider"');
    expect(manifest).toContain('android:name=".WalletQuickActionsWidgetProvider"');
    expect(manifest).toContain("android.appwidget.action.APPWIDGET_UPDATE");

    for (const rel of [
      "android/app/src/main/java/com/alqubaiti/wallet/WalletWidgetStore.java",
      "android/app/src/main/java/com/alqubaiti/wallet/WalletExchangeWidgetProvider.java",
      "android/app/src/main/java/com/alqubaiti/wallet/WalletSummaryWidgetProvider.java",
      "android/app/src/main/java/com/alqubaiti/wallet/WalletQuickActionsWidgetProvider.java",
      "android/app/src/main/res/drawable/widget_row_selected_pill.xml",
      "android/app/src/main/res/layout/widget_exchange.xml",
      "android/app/src/main/res/layout/widget_summary.xml",
      "android/app/src/main/res/layout/widget_quick_actions.xml",
      "android/app/src/main/res/xml/widget_exchange_info.xml",
      "android/app/src/main/res/xml/widget_summary_info.xml",
      "android/app/src/main/res/xml/widget_quick_actions_info.xml",
      "android/app/src/main/res/values/colors_widget.xml",
      "android/app/src/main/res/values-night/colors_widget.xml",
    ]) {
      expect(existsSync(path.join(ROOT, rel)), `Missing ${rel}`).toBe(true);
    }

    const exchangeProvider = readFileSync(
      path.join(ROOT, "android/app/src/main/java/com/alqubaiti/wallet/WalletExchangeWidgetProvider.java"),
      "utf8",
    );
    expect(exchangeProvider).toContain("ACTION_SELECT_ROW");
    expect(exchangeProvider).toContain("ACTION_TOGGLE_FLIP");
    expect(exchangeProvider).toContain("ACTION_CYCLE_TIER");
    expect(exchangeProvider).toContain("ACTION_NEXT_PAGE");
    expect(exchangeProvider).toContain("ACTION_REFRESH_MARKET");
    expect(exchangeProvider).toContain("onAppWidgetOptionsChanged");
    expect(exchangeProvider).toContain("widget_rate_row_5");

    const summaryProvider = readFileSync(
      path.join(ROOT, "android/app/src/main/java/com/alqubaiti/wallet/WalletSummaryWidgetProvider.java"),
      "utf8",
    );
    expect(summaryProvider).toContain("ACTION_TOGGLE_PRIVACY");
    expect(summaryProvider).toContain("ACTION_TOGGLE_PERIOD");
    expect(summaryProvider).toContain("earned7dText");

    const storeJava = readFileSync(
      path.join(ROOT, "android/app/src/main/java/com/alqubaiti/wallet/WalletWidgetStore.java"),
      "utf8",
    );
    expect(storeJava).toContain("applyLiveMarketRates");
    expect(storeJava).toContain("buildBroadcastIntent");

    const pluginSrc = readFileSync(
      path.join(ROOT, "android/app/src/main/java/com/alqubaiti/wallet/WalletNativePlugin.java"),
      "utf8",
    );
    expect(pluginSrc).toContain("public void syncWidgetData(");
    expect(pluginSrc).toContain("public void requestPinWidget(");
    expect(pluginSrc).toContain("WalletWidgetStore.clearSnapshot(getContext())");
  });
});
