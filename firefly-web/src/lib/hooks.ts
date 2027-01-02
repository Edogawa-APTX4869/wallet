"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchMarketReferenceRates } from "@/lib/exchange";
import { api } from "@/lib/firefly/api";
import { resolveMarketRateToPrimary, resolveRate, type ResolvedRate } from "@/lib/fx/resolve";
import type { Account, Resource } from "@/lib/firefly/types";

export const qk = {
  accounts: (type: string) => ["accounts", type] as const,
  primary: ["currency", "primary"] as const,
  currencies: ["currencies"] as const,
  rates: (from: string, to: string) => ["rates", from, to] as const,
  allRates: ["rates", "all"] as const,
};

export function useAccounts(type = "all") {
  return useQuery({ queryKey: qk.accounts(type), queryFn: () => api.accounts(type), staleTime: 30_000 });
}

export function usePrimaryCurrency() {
  return useQuery({ queryKey: qk.primary, queryFn: api.primaryCurrency, staleTime: 10 * 60_000 });
}

export function useCurrencies() {
  return useQuery({ queryKey: qk.currencies, queryFn: api.currencies, staleTime: 10 * 60_000 });
}

/**
 * Resolves the stored Firefly III exchange rate `from → to` for `date`.
 * Each currency pair is fetched once and cached, so swapping accounts is instant.
 */
export function useExchangeRate(from?: string | null, to?: string | null, date?: string) {
  const qc = useQueryClient();
  const primary = usePrimaryCurrency();
  const primaryCode = primary.data?.code;
  return useQuery<ResolvedRate | null>({
    queryKey: ["resolved-rate", from, to, date, primaryCode],
    enabled: !!from && !!to && !!date && !primary.isLoading,
    staleTime: 60_000,
    queryFn: () =>
      resolveRate(
        from!,
        to!,
        date!,
        (f, t) =>
          qc.fetchQuery({ queryKey: qk.rates(f, t), queryFn: () => api.exchangeRatesFor(f, t), staleTime: 60_000 }),
        primaryCode,
        ["USD", "EUR"],
      ),
  });
}

export function accountCurrency(a?: Resource<Account> | null) {
  const code = a?.attributes.currency_code ?? "";
  let defaultDecimals = 2;
  if (code) {
    try {
      defaultDecimals = new Intl.NumberFormat(undefined, { style: "currency", currency: code }).resolvedOptions()
        .maximumFractionDigits ?? 2;
    } catch {
      defaultDecimals = 2;
    }
  }
  return {
    code,
    symbol: a?.attributes.currency_symbol ?? "",
    decimals: a?.attributes.currency_decimal_places ?? defaultDecimals,
  };
}

/**
 * Rates (code → primary) for a set of currency codes using the smart fallback chain:
 * 1. Saved Firefly III rate (direct / inverse)
 * 2. Saved Firefly III triangulated rate (via primary, USD, or EUR)
 * 3. Cached live market reference rate (`source: "market"`)
 * 4. `null` when unavailable (callers must never assume 1:1)
 */
export function useRatesToPrimary(codes: string[], date: string) {
  const qc = useQueryClient();
  const primary = usePrimaryCurrency();
  const p = primary.data?.code?.trim().toUpperCase();
  const unique = [...new Set(codes.map((c) => c.trim().toUpperCase()).filter(Boolean))].sort();
  return useQuery({
    queryKey: ["rates-to-primary", p, unique.join(","), date],
    enabled: !!p && unique.length > 0,
    staleTime: 60_000,
    queryFn: async () => {
      const out: Record<string, ResolvedRate | null> = {};
      const loadPair = (f: string, t: string) =>
        qc.fetchQuery({
          queryKey: qk.rates(f, t),
          queryFn: () => api.exchangeRatesFor(f, t),
          staleTime: 60_000,
        });

      await Promise.all(
        unique.map(async (code) => {
          out[code] = await resolveRate(code, p!, date, loadPair, p, ["USD", "EUR"]);
        }),
      );

      const missing = unique.filter((code) => code !== p && !out[code]);
      if (missing.length > 0) {
        try {
          const snapshot = await qc.fetchQuery({
            queryKey: ["market-fx-rates", p],
            queryFn: () => fetchMarketReferenceRates(p!),
            staleTime: 30 * 60_000,
            retry: false,
          });
          for (const code of missing) {
            const market = resolveMarketRateToPrimary(code, p!, snapshot);
            if (market) out[code] = market;
          }
        } catch {
          // Offline or provider unavailable — leave missing entries null (never 1:1)
        }
      }

      return out;
    },
  });
}

export const ASSET_LIKE = new Set(["asset", "liability", "liabilities", "loan", "debt", "mortgage"]);
