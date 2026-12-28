import Decimal from "decimal.js";
import { rateFrom, rateTo, type CurrencyLike, type RateLike } from "@/lib/currency-settings";
import { formatRate } from "@/lib/fx/resolve";

export interface ExchangeCurrency {
  code: string;
  name: string;
  symbol: string;
  decimals: number;
  enabled: boolean;
  primary: boolean;
}

export interface ExchangePair {
  from: string;
  to: string;
}

export interface ResolvedListRate {
  rate: Decimal;
  source: "identity" | "direct" | "inverse" | "triangulated" | "market";
  date?: string;
  path: string[];
}

export interface RateHistoryPoint {
  id: string;
  date: string;
  rate: number;
  rawRate: string;
  inverted: boolean;
}

export interface CheatSheetRow {
  fromAmount: string;
  toAmount: string;
}

export interface ConverterPrefs {
  from: string;
  to: string;
  amount: string;
}

export interface MarketRatesSnapshot {
  base: string;
  rates: Record<string, number>;
  fetchedAt: number;
  providerDate?: string;
}

export interface NativeWidgetRateEntry {
  from: string;
  to: string;
  foreignCode: string;
  source: "Firefly" | "Market";
  rateNum: string;
  invRateNum: string;
  fromDecimals: number;
  toDecimals: number;
  rateText: string;
  inverseText: string;
  date: string;
  quick10: string;
  quick50: string;
  quick100: string;
  quickRefText?: string;
  quickRefAltText?: string;
  invQuickRefText?: string;
  invQuickRefAltText?: string;
}

export interface NativeWidgetSnapshot {
  primaryCode: string;
  travelCurrency?: string | null;
  totalBalanceText: string;
  earned30dText: string;
  spent30dText: string;
  net30dText: string;
  earned7dText?: string;
  spent7dText?: string;
  net7dText?: string;
  updatedAtLabel: string;
  hideBalances?: boolean;
  topForeignCode: string;
  rates: NativeWidgetRateEntry[];
}

const WATCHLIST_KEY = "wallet_fx_watchlist_v1";
const CONVERTER_PREFS_KEY = "wallet_fx_converter_prefs_v1";
const MARKET_CACHE_KEY = "wallet_market_fx_cache_v1";
const TRAVEL_CURRENCY_KEY = "wallet_fx_travel_currency_v1";
const RECENT_CURRENCIES_KEY = "wallet_fx_recent_currencies_v1";
const WATCHLIST_EVENT = "wallet-fx-watchlist-change";
const MARKET_CACHE_TTL_MS = 30 * 60 * 1000;

function hasLocalStorage(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
  } catch {
    return false;
  }
}

export function normalizeExchangeCurrencies(
  list: ReadonlyArray<CurrencyLike> | undefined,
  primaryCode?: string | null,
): ExchangeCurrency[] {
  if (!list || list.length === 0) return [];
  const p = (primaryCode || "").trim().toUpperCase();
  return list
    .filter((c) => Boolean(c.attributes?.code))
    .map((c) => {
      const a = c.attributes;
      const code = a.code.trim().toUpperCase();
      return {
        code,
        name: a.name || code,
        symbol: a.symbol || code,
        decimals: typeof a.decimal_places === "number" ? a.decimal_places : 2,
        enabled: a.enabled !== false,
        primary: code === p || a.default === true || a.primary === true,
      };
    })
    .sort((x, y) => {
      if (x.primary !== y.primary) return x.primary ? -1 : 1;
      if (x.enabled !== y.enabled) return x.enabled ? -1 : 1;
      return x.code.localeCompare(y.code);
    });
}

function normCode(code?: string | null): string {
  return (code || "").trim().toUpperCase();
}

function normDate(date?: string | null): string {
  return String(date || "").slice(0, 10);
}

function latestDirectOrInverse(
  rates: ReadonlyArray<RateLike>,
  from: string,
  to: string,
): { rate: Decimal; source: "direct" | "inverse"; date: string } | null {
  let bestDirect: { rate: Decimal; date: string } | null = null;
  let bestInverse: { rate: Decimal; date: string } | null = null;

  for (const r of rates) {
    const rf = normCode(rateFrom(r));
    const rt = normCode(rateTo(r));
    let val: Decimal;
    try {
      val = new Decimal(r.attributes.rate);
    } catch {
      continue;
    }
    if (!val.isFinite() || val.lte(0)) continue;
    const d = normDate(r.attributes.date);

    if (rf === from && rt === to) {
      if (!bestDirect || d >= bestDirect.date) {
        bestDirect = { rate: val, date: d };
      }
    } else if (rf === to && rt === from) {
      if (!bestInverse || d >= bestInverse.date) {
        bestInverse = { rate: new Decimal(1).div(val), date: d };
      }
    }
  }

  if (bestDirect && bestInverse) {
    return bestDirect.date >= bestInverse.date
      ? { rate: bestDirect.rate, source: "direct", date: bestDirect.date }
      : { rate: bestInverse.rate, source: "inverse", date: bestInverse.date };
  }
  if (bestDirect) return { rate: bestDirect.rate, source: "direct", date: bestDirect.date };
  if (bestInverse) return { rate: bestInverse.rate, source: "inverse", date: bestInverse.date };
  return null;
}

/**
 * Resolves `from → to` synchronously from stored Firefly III exchange rates:
 * identity → direct/inverse → triangulated via primary (or common bridge currencies USD/EUR).
 */
export function resolveRateFromList(
  rates: ReadonlyArray<RateLike>,
  rawFrom: string,
  rawTo: string,
  rawPrimary?: string | null,
): ResolvedListRate | null {
  const from = normCode(rawFrom);
  const to = normCode(rawTo);
  if (!from || !to) return null;
  if (from === to) {
    return { rate: new Decimal(1), source: "identity", path: [from] };
  }

  const direct = latestDirectOrInverse(rates, from, to);
  if (direct) {
    return {
      rate: direct.rate,
      source: direct.source,
      date: direct.date,
      path: [from, to],
    };
  }

  const bridges = [normCode(rawPrimary), "USD", "EUR"].filter(
    (b, idx, arr) => Boolean(b) && b !== from && b !== to && arr.indexOf(b) === idx,
  );
  for (const bridge of bridges) {
    const leg1 = latestDirectOrInverse(rates, from, bridge);
    const leg2 = latestDirectOrInverse(rates, bridge, to);
    if (leg1 && leg2) {
      return {
        rate: leg1.rate.mul(leg2.rate),
        source: "triangulated",
        date: leg1.date <= leg2.date ? leg1.date : leg2.date,
        path: [from, bridge, to],
      };
    }
  }

  return null;
}

/** Resolves a live market cross-rate `from → to` from a fetched market snapshot. */
export function resolveMarketRate(
  snapshot: MarketRatesSnapshot | null | undefined,
  rawFrom: string,
  rawTo: string,
): Decimal | null {
  if (!snapshot?.rates) return null;
  const from = normCode(rawFrom);
  const to = normCode(rawTo);
  const base = normCode(snapshot.base);
  if (!from || !to) return null;
  if (from === to) return new Decimal(1);

  const fromRate = from === base ? 1 : snapshot.rates[from];
  const toRate = to === base ? 1 : snapshot.rates[to];
  if (
    typeof fromRate !== "number" ||
    typeof toRate !== "number" ||
    !Number.isFinite(fromRate) ||
    !Number.isFinite(toRate) ||
    fromRate <= 0 ||
    toRate <= 0
  ) {
    return null;
  }
  return new Decimal(toRate).div(fromRate);
}

/** Converts an amount using a Decimal rate with banker-safe half-up rounding. */
export function convertWithRate(
  amount: Decimal.Value,
  rate: Decimal.Value,
  decimals = 2,
): string {
  try {
    const a = new Decimal(amount);
    const r = new Decimal(rate);
    if (!a.isFinite() || !r.isFinite() || r.lte(0)) return "0";
    return a.mul(r).toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP).toFixed(decimals);
  } catch {
    return "0";
  }
}

/** Formats a decimal string with thousands separators while preserving decimal places. */
export function formatConvertedAmount(raw: string): string {
  if (!raw) return "0";
  const neg = raw.startsWith("-");
  const clean = neg ? raw.slice(1) : raw;
  const [intPart, fracPart] = clean.split(".");
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const formatted = fracPart !== undefined ? `${grouped}.${fracPart}` : grouped;
  return neg ? `-${formatted}` : formatted;
}

/**
 * Extracts chronological rate history for `from → to` (including inverted reverse records).
 */
export function buildRateHistorySeries(
  rates: ReadonlyArray<RateLike>,
  rawFrom: string,
  rawTo: string,
): {
  points: RateHistoryPoint[];
  min: number | null;
  max: number | null;
  changePct: number | null;
} {
  const from = normCode(rawFrom);
  const to = normCode(rawTo);
  if (!from || !to || from === to) {
    return { points: [], min: null, max: null, changePct: null };
  }

  const byDate = new Map<string, RateHistoryPoint>();
  for (const r of rates) {
    const rf = normCode(rateFrom(r));
    const rt = normCode(rateTo(r));
    if (!((rf === from && rt === to) || (rf === to && rt === from))) continue;
    let d: Decimal;
    try {
      d = new Decimal(r.attributes.rate);
    } catch {
      continue;
    }
    if (!d.isFinite() || d.lte(0)) continue;
    const inverted = rf === to && rt === from;
    const effective = inverted ? new Decimal(1).div(d) : d;
    const date = normDate(r.attributes.date);
    const existing = byDate.get(date);
    // Prefer direct record if both direct and inverse exist on the same day
    if (!existing || (existing.inverted && !inverted)) {
      byDate.set(date, {
        id: r.id,
        date,
        rate: effective.toNumber(),
        rawRate: formatRate(effective),
        inverted,
      });
    }
  }

  const points = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (points.length === 0) return { points: [], min: null, max: null, changePct: null };

  let min = points[0].rate;
  let max = points[0].rate;
  for (const p of points) {
    if (p.rate < min) min = p.rate;
    if (p.rate > max) max = p.rate;
  }

  const first = points[0].rate;
  const last = points[points.length - 1].rate;
  const changePct =
    points.length >= 2 && first > 0 ? Number((((last - first) / first) * 100).toFixed(2)) : null;

  return { points, min, max, changePct };
}

/**
 * Generates smart travel denomination amounts adapted to the currency's scale
 * (e.g., 1..1,000 for BHD/USD/EUR, or 500..100,000 for AMD/JPY/KRW).
 */
export function smartQuickAmountsForRate(rateToReference: Decimal | null): number[] {
  if (rateToReference && rateToReference.gt(0) && rateToReference.lt(0.01)) {
    return [500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];
  }
  if (rateToReference && rateToReference.gt(0) && rateToReference.lt(0.08)) {
    return [50, 100, 250, 500, 1000, 2500, 5000, 10000];
  }
  return [1, 5, 10, 25, 50, 100, 500, 1000];
}

export function buildCheatSheetRows(
  rate: Decimal,
  toDecimals = 2,
): CheatSheetRow[] {
  if (!rate.isFinite() || rate.lte(0)) return [];
  const amounts = smartQuickAmountsForRate(rate);
  return amounts.map((amt) => ({
    fromAmount: formatConvertedAmount(String(amt)),
    toAmount: formatConvertedAmount(convertWithRate(amt, rate, toDecimals)),
  }));
}

/**
 * Computes percentage spread between a stored rate and live market rate:
 * positive means stored rate gives MORE target currency than market.
 */
export function computeMarketSpreadPct(storedRate: Decimal, marketRate: Decimal): number | null {
  if (!storedRate.isFinite() || !marketRate.isFinite() || marketRate.lte(0)) return null;
  return Number(storedRate.minus(marketRate).div(marketRate).mul(100).toFixed(2));
}

function notifyWatchlistPrefsChanged(): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(new Event(WATCHLIST_EVENT));
    } catch {
      /* ignore in stub environments */
    }
  }
}

export function subscribeWatchlistPrefs(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => {};
  }
  const onStorage = (e: StorageEvent) => {
    if (
      !e.key ||
      e.key === WATCHLIST_KEY ||
      e.key === TRAVEL_CURRENCY_KEY ||
      e.key === RECENT_CURRENCIES_KEY
    ) {
      listener();
    }
  };
  window.addEventListener(WATCHLIST_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(WATCHLIST_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function loadTravelCurrency(): string | null {
  if (!hasLocalStorage()) return null;
  try {
    const raw = window.localStorage.getItem(TRAVEL_CURRENCY_KEY);
    const code = normCode(raw);
    return code || null;
  } catch {
    return null;
  }
}

export function saveTravelCurrency(code: string | null): string | null {
  const clean = normCode(code);
  const val = clean || null;
  if (hasLocalStorage()) {
    try {
      if (val) {
        window.localStorage.setItem(TRAVEL_CURRENCY_KEY, val);
      } else {
        window.localStorage.removeItem(TRAVEL_CURRENCY_KEY);
      }
      notifyWatchlistPrefsChanged();
    } catch {
      /* ignore */
    }
  }
  return val;
}

export function loadRecentForeignCurrencies(): string[] {
  if (!hasLocalStorage()) return [];
  try {
    const raw = window.localStorage.getItem(RECENT_CURRENCIES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is string => typeof x === "string")
      .map((x) => normCode(x))
      .filter(Boolean)
      .slice(0, 6);
  } catch {
    return [];
  }
}

export function recordRecentForeignCurrency(code: string, primaryCode?: string | null): string[] {
  const clean = normCode(code);
  const primary = normCode(primaryCode);
  const prev = loadRecentForeignCurrencies();
  if (!clean || (primary && clean === primary)) return prev;
  const next = [clean, ...prev.filter((c) => c !== clean)].slice(0, 6);
  if (hasLocalStorage()) {
    try {
      window.localStorage.setItem(RECENT_CURRENCIES_KEY, JSON.stringify(next));
      notifyWatchlistPrefsChanged();
    } catch {
      /* ignore */
    }
  }
  return next;
}

export function loadPinnedPairs(): ExchangePair[] {
  if (!hasLocalStorage()) return [];
  try {
    const raw = window.localStorage.getItem(WATCHLIST_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (x): x is ExchangePair =>
          Boolean(x) && typeof x.from === "string" && typeof x.to === "string" && x.from !== x.to,
      )
      .map((x) => ({ from: normCode(x.from), to: normCode(x.to) }))
      .slice(0, 12);
  } catch {
    return [];
  }
}

export function savePinnedPairs(pairs: ExchangePair[]): void {
  if (!hasLocalStorage()) return;
  try {
    const seen = new Set<string>();
    const clean: ExchangePair[] = [];
    for (const p of pairs) {
      const from = normCode(p.from);
      const to = normCode(p.to);
      if (!from || !to || from === to) continue;
      const key = `${from}:${to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      clean.push({ from, to });
    }
    window.localStorage.setItem(WATCHLIST_KEY, JSON.stringify(clean.slice(0, 12)));
    notifyWatchlistPrefsChanged();
  } catch {
    /* ignore quota errors */
  }
}

export function togglePinnedPair(
  current: ExchangePair[],
  from: string,
  to: string,
): ExchangePair[] {
  const f = normCode(from);
  const t = normCode(to);
  if (!f || !t || f === t) return current;
  const exists = current.some((p) => p.from === f && p.to === t);
  const next = exists
    ? current.filter((p) => !(p.from === f && p.to === t))
    : [{ from: f, to: t }, ...current].slice(0, 12);
  savePinnedPairs(next);
  return next;
}

export function promotePinnedPair(
  current: ExchangePair[],
  from: string,
  to: string,
): ExchangePair[] {
  const f = normCode(from);
  const t = normCode(to);
  if (!f || !t || f === t) return current;
  const next = [
    { from: f, to: t },
    ...current.filter((p) => !(p.from === f && p.to === t)),
  ].slice(0, 12);
  savePinnedPairs(next);
  return next;
}

export function loadConverterPrefs(): ConverterPrefs | null {
  if (!hasLocalStorage()) return null;
  try {
    const raw = window.localStorage.getItem(CONVERTER_PREFS_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<ConverterPrefs>;
    if (!p || typeof p.from !== "string" || typeof p.to !== "string") return null;
    return {
      from: normCode(p.from),
      to: normCode(p.to),
      amount: typeof p.amount === "string" ? p.amount : "100",
    };
  } catch {
    return null;
  }
}

export function saveConverterPrefs(prefs: ConverterPrefs): void {
  if (!hasLocalStorage()) return;
  try {
    window.localStorage.setItem(CONVERTER_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore */
  }
}

/**
 * Builds the default ordered watchlist of currency pairs combining active travel currency,
 * user-pinned pairs, recent activity, deduplicated stored Firefly III pairs, and remaining enabled currencies.
 */
export function buildEffectiveWatchlist(params: {
  pinnedPairs: ReadonlyArray<ExchangePair>;
  primaryCode: string;
  enabledCodes: ReadonlyArray<string>;
  storedRates: ReadonlyArray<RateLike>;
  travelCurrency?: string | null;
  recentForeignCodes?: ReadonlyArray<string>;
  limit?: number;
}): ExchangePair[] {
  const primary = normCode(params.primaryCode) || "USD";
  const max = params.limit ?? 9;
  const seenExact = new Set<string>();
  const seenCanonical = new Set<string>();
  const out: ExchangePair[] = [];

  const canonicalKey = (a: string, b: string) => (a < b ? `${a}:${b}` : `${b}:${a}`);

  const pushPinned = (from: string, to: string) => {
    const f = normCode(from);
    const t = normCode(to);
    if (!f || !t || f === t) return;
    const exact = `${f}:${t}`;
    if (seenExact.has(exact) || out.length >= max) return;
    seenExact.add(exact);
    seenCanonical.add(canonicalKey(f, t));
    out.push({ from: f, to: t });
  };

  const pushUnique = (from: string, to: string) => {
    const f = normCode(from);
    const t = normCode(to);
    if (!f || !t || f === t) return;
    const exact = `${f}:${t}`;
    const canon = canonicalKey(f, t);
    if (seenExact.has(exact) || seenCanonical.has(canon) || out.length >= max) return;
    seenExact.add(exact);
    seenCanonical.add(canon);
    out.push({ from: f, to: t });
  };

  // 1. Active travel currency takes top spot when explicitly selected
  const travel = normCode(params.travelCurrency);
  if (travel && travel !== primary) {
    pushUnique(primary, travel);
  }

  // 2. Explicit user-pinned pairs in priority order
  for (const p of params.pinnedPairs) pushPinned(p.from, p.to);

  // 3. Recently used foreign currencies (if enabled or referenced in stored rates)
  const knownCodes = new Set<string>();
  for (const c of params.enabledCodes) {
    const nc = normCode(c);
    if (nc) knownCodes.add(nc);
  }
  for (const r of params.storedRates) {
    const rf = normCode(rateFrom(r));
    const rt = normCode(rateTo(r));
    if (rf) knownCodes.add(rf);
    if (rt) knownCodes.add(rt);
  }
  for (const code of params.recentForeignCodes ?? []) {
    const nc = normCode(code);
    if (nc && nc !== primary && (knownCodes.size === 0 || knownCodes.has(nc))) {
      pushUnique(primary, nc);
    }
  }

  // 4. Recent stored rates involving primary, deduplicated canonically & oriented as primary -> foreign
  const sortedRates = [...params.storedRates].sort((a, b) =>
    normDate(b.attributes.date).localeCompare(normDate(a.attributes.date)),
  );
  for (const r of sortedRates) {
    const rf = normCode(rateFrom(r));
    const rt = normCode(rateTo(r));
    if (rf === primary && rt) {
      pushUnique(primary, rt);
    } else if (rt === primary && rf) {
      pushUnique(primary, rf);
    }
  }

  // 5. Cross-currency stored pairs
  for (const r of sortedRates) {
    pushUnique(rateFrom(r), rateTo(r));
  }

  // 6. Remaining enabled foreign currencies paired against primary (with market fallback on widget)
  for (const code of params.enabledCodes) {
    const c = normCode(code);
    if (c && c !== primary) pushUnique(primary, c);
  }

  return out;
}

/**
 * Fetches live reference exchange rates from open.er-api.com (no API key required)
 * with a 30-minute localStorage cache and graceful timeout handling.
 */
export async function fetchMarketReferenceRates(
  rawBase: string,
  options?: { force?: boolean },
): Promise<MarketRatesSnapshot> {
  const base = normCode(rawBase) || "USD";

  if (!options?.force && hasLocalStorage()) {
    try {
      const raw = window.localStorage.getItem(MARKET_CACHE_KEY);
      if (raw) {
        const cached = JSON.parse(raw) as MarketRatesSnapshot;
        if (
          cached &&
          normCode(cached.base) === base &&
          cached.rates &&
          Date.now() - cached.fetchedAt < MARKET_CACHE_TTL_MS
        ) {
          return cached;
        }
      }
    } catch {
      /* ignore corrupt cache */
    }
  }

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), 7000) : null;
  try {
    const res = await fetch(`https://open.er-api.com/v6/latest/${encodeURIComponent(base)}`, {
      signal: controller?.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`Market rate lookup failed (HTTP ${res.status})`);
    }
    const json = (await res.json()) as {
      result?: string;
      base_code?: string;
      time_last_update_utc?: string;
      rates?: Record<string, number>;
    };
    if (json.result !== "success" || !json.rates || typeof json.rates !== "object") {
      throw new Error("Unexpected response from market rates provider");
    }
    const snapshot: MarketRatesSnapshot = {
      base: normCode(json.base_code || base),
      rates: json.rates,
      fetchedAt: Date.now(),
      providerDate: json.time_last_update_utc,
    };
    if (hasLocalStorage()) {
      try {
        window.localStorage.setItem(MARKET_CACHE_KEY, JSON.stringify(snapshot));
      } catch {
        /* ignore quota errors */
      }
    }
    return snapshot;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export function buildQuickRefPairText(
  fromCode: string,
  toCode: string,
  rate: Decimal,
  toDecimals: number,
): { standard: string; alt: string } {
  const [stdTiers, altTiers] = rate.lt(0.01)
    ? ([
        [1000, 5000, 10000],
        [25000, 50000, 100000],
      ] as const)
    : rate.lt(0.08)
      ? ([
          [100, 500, 1000],
          [2500, 5000, 10000],
        ] as const)
      : ([
          [10, 50, 100],
          [250, 500, 1000],
        ] as const);

  const fmtLine = (tiers: readonly [number, number, number]) => {
    const [t0, t1, t2] = tiers;
    const q0 = formatConvertedAmount(convertWithRate(t0, rate, toDecimals));
    const q1 = formatConvertedAmount(convertWithRate(t1, rate, toDecimals));
    const q2 = formatConvertedAmount(convertWithRate(t2, rate, toDecimals));
    return `${formatConvertedAmount(String(t0))} ${fromCode} = ${q0} ${toCode}  ·  ${formatConvertedAmount(String(t1))} = ${q1} ${toCode}  ·  ${formatConvertedAmount(String(t2))} = ${q2} ${toCode}`;
  };

  return {
    standard: fmtLine(stdTiers),
    alt: fmtLine(altTiers),
  };
}

/**
 * Builds up to 9 native Android widget rate rows (supporting paging & in-place flip)
 * from the effective watchlist + stored Firefly III / live market rates.
 */
export function buildNativeWidgetRates(params: {
  watchlist: ReadonlyArray<ExchangePair>;
  storedRates: ReadonlyArray<RateLike>;
  currencies: ReadonlyArray<ExchangeCurrency>;
  primaryCode: string;
  marketSnapshot?: MarketRatesSnapshot | null;
  maxCount?: number;
}): NativeWidgetRateEntry[] {
  const primary = normCode(params.primaryCode) || "USD";
  const decByCode = new Map<string, number>();
  for (const c of params.currencies) decByCode.set(c.code, c.decimals);

  const maxRows = params.maxCount ?? 9;
  const out: NativeWidgetRateEntry[] = [];
  for (const pair of params.watchlist) {
    if (out.length >= maxRows) break;
    const resolved = resolveRateFromList(
      params.storedRates,
      pair.from,
      pair.to,
      primary,
    );
    const marketRate = !resolved
      ? resolveMarketRate(params.marketSnapshot, pair.from, pair.to)
      : null;
    const rate = resolved?.rate ?? marketRate;
    if (!rate || rate.lte(0)) continue;

    const fromDec = decByCode.get(pair.from) ?? 2;
    const toDec = decByCode.get(pair.to) ?? 2;
    const invRate = new Decimal(1).div(rate);
    const fwdQuick = buildQuickRefPairText(pair.from, pair.to, rate, toDec);
    const invQuick = buildQuickRefPairText(pair.to, pair.from, invRate, fromDec);
    const foreignCode = pair.from !== primary ? pair.from : pair.to;
    out.push({
      from: pair.from,
      to: pair.to,
      foreignCode,
      source: resolved ? "Firefly" : "Market",
      rateNum: rate.toSignificantDigits(10).toFixed(),
      invRateNum: invRate.toSignificantDigits(10).toFixed(),
      fromDecimals: fromDec,
      toDecimals: toDec,
      rateText: `1 ${pair.from} = ${formatRate(rate)} ${pair.to}`,
      inverseText: `1 ${pair.to} = ${formatRate(invRate)} ${pair.from}`,
      date: resolved?.date || (marketRate ? "Market" : ""),
      quick10: `${formatConvertedAmount(convertWithRate(10, rate, toDec))} ${pair.to}`,
      quick50: `${formatConvertedAmount(convertWithRate(50, rate, toDec))} ${pair.to}`,
      quick100: `${formatConvertedAmount(convertWithRate(100, rate, toDec))} ${pair.to}`,
      quickRefText: fwdQuick.standard,
      quickRefAltText: fwdQuick.alt,
      invQuickRefText: invQuick.standard,
      invQuickRefAltText: invQuick.alt,
    });
  }
  return out;
}
