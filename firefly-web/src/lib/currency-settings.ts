import Decimal from "decimal.js";

export interface CurrencyLike {
  id?: string;
  attributes: {
    code: string;
    name?: string;
    symbol?: string;
    enabled?: boolean;
    default?: boolean;
    primary?: boolean;
    decimal_places?: number;
  };
}

export interface RateLike {
  id: string;
  attributes: {
    from_currency_code?: string;
    to_currency_code?: string;
    from?: string;
    to?: string;
    rate: string | number;
    date: string;
  };
}

export function rateFrom(r: RateLike): string {
  return r.attributes.from_currency_code ?? r.attributes.from ?? "?";
}
export function rateTo(r: RateLike): string {
  return r.attributes.to_currency_code ?? r.attributes.to ?? "?";
}

/** Primary first, then enabled A–Z, then disabled A–Z. */
export function sortCurrencies<T extends CurrencyLike>(list: T[], primaryCode?: string | null): T[] {
  const rank = (c: T) => {
    const a = c.attributes;
    if (a.code === primaryCode || a.default === true || a.primary === true) return 0;
    return a.enabled === false ? 2 : 1;
  };
  return [...list].sort((x, y) => rank(x) - rank(y) || x.attributes.code.localeCompare(y.attributes.code));
}

/** Returns true unless the currency is explicitly disabled (`enabled === false`). */
export function isCurrencyEnabled(c: CurrencyLike): boolean {
  return c.attributes.enabled !== false;
}

/** Enabled currencies only, sorted with primary currency first then A–Z. */
export function getEnabledCurrencies<T extends CurrencyLike>(
  list: readonly T[] | undefined,
  primaryCode?: string | null,
): T[] {
  if (!list || list.length === 0) return [];
  return sortCurrencies(list.filter(isCurrencyEnabled), primaryCode);
}

/** Instant search across code, name and symbol. */
export function filterCurrencies<T extends CurrencyLike>(list: T[], query: string, enabledOnly: boolean): T[] {
  const q = query.trim().toLowerCase();
  return list.filter((c) => {
    const a = c.attributes;
    if (enabledOnly && a.enabled === false && !q) return false;
    if (!q) return true;
    return [a.code, a.name, a.symbol].some((v) => (v ?? "").toLowerCase().includes(q));
  });
}

/** Adding an ISO code Firefly already seeded must enable it, not POST (HTTP 422). */
export function planAddCurrency<T extends CurrencyLike>(
  existing: T[],
  code: string,
): { kind: "create" } | { kind: "enable"; currency: T } | { kind: "exists" } {
  const found = existing.find((c) => c.attributes.code.toUpperCase() === code.trim().toUpperCase());
  if (!found) return { kind: "create" };
  return found.attributes.enabled === false ? { kind: "enable", currency: found } : { kind: "exists" };
}

/** Invert a rate to 8 significant digits, without trailing zeros. */
export function invertRate(rate: string): string | null {
  try {
    const d = new Decimal(rate.replace(",", "."));
    if (!d.isFinite() || d.lte(0)) return null;
    return new Decimal(1).div(d).toSignificantDigits(8).toFixed();
  } catch {
    return null;
  }
}

/** Swap the From/To pair and invert any entered rate. */
export function swapPair(from: string, to: string, rate: string) {
  return { from: to, to: from, rate: rate.trim() ? (invertRate(rate) ?? "") : "" };
}

/** Live preview text for the rate form. */
export function ratePreview(from: string, to: string, rate: string, amount = 100): string | null {
  try {
    const d = new Decimal(rate.replace(",", "."));
    if (!d.isFinite() || d.lte(0) || !from || !to) return null;
    const inv = invertRate(rate);
    return `${amount} ${from} = ${d.mul(amount).toSignificantDigits(10).toFixed()} ${to} · Inverse: 1 ${to} = ${inv} ${from}`;
  } catch {
    return null;
  }
}

/** Newest first, optional currency filter (matches either side). */
export function sortAndFilterRates<T extends RateLike>(rates: T[], currency?: string | null): T[] {
  return rates
    .filter((r) => !currency || rateFrom(r) === currency || rateTo(r) === currency)
    .sort((a, b) => String(b.attributes.date).localeCompare(String(a.attributes.date)));
}

/** Latest stored rate for a currency → primary (direct, or inverted). */
export function latestRateToPrimary(
  rates: RateLike[],
  code: string,
  primary: string,
): { rate: string; inverted: boolean } | null {
  if (!code || !primary || code === primary) return null;
  const sorted = sortAndFilterRates(rates);
  const direct = sorted.find((r) => rateFrom(r) === code && rateTo(r) === primary);
  if (direct) return { rate: String(direct.attributes.rate), inverted: false };
  const inv = sorted.find((r) => rateFrom(r) === primary && rateTo(r) === code);
  if (inv) {
    const v = invertRate(String(inv.attributes.rate));
    if (v) return { rate: v, inverted: true };
  }
  return null;
}

/** Merge and dedupe rate lists (by pair + date). */
export function dedupeRates<T extends RateLike>(lists: T[][]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const r of lists.flat()) {
    const key = `${rateFrom(r)}>${rateTo(r)}@${r.attributes.date}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}
