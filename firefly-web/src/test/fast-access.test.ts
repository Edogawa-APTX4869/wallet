import { describe, it, expect, afterEach } from "vitest";
import { filterPaletteItems, STATIC_PALETTE_ITEMS } from "@/components/command-palette";
import { setPrivacyMode, isPrivacyMode, PRIVACY_MASK } from "@/lib/privacy-mode";
import { formatMoney } from "@/lib/utils";

describe("command palette ranking", () => {
  it("shows actions and pages for empty query", () => {
    const r = filterPaletteItems(STATIC_PALETTE_ITEMS, "");
    expect(r.length).toBeGreaterThan(0);
    expect(r.every((i) => i.group === "Actions" || i.group === "Pages")).toBe(true);
  });

  it("ranks prefix matches above substring matches", () => {
    const items = [
      { id: "a", label: "Groceries budget", group: "Categories" },
      { id: "b", label: "Budgets", group: "Pages" },
      { id: "c", label: "My budget account", group: "Accounts" },
    ];
    const r = filterPaletteItems(items, "budg");
    expect(r[0].id).toBe("b");
    expect(r.map((i) => i.id)).toContain("a");
  });

  it("returns empty for no match", () => {
    expect(filterPaletteItems(STATIC_PALETTE_ITEMS, "zzzzqq")).toEqual([]);
  });
});

describe("privacy mode", () => {
  afterEach(() => setPrivacyMode(false));

  it("masks formatted money when enabled", () => {
    expect(formatMoney(12.5, "USD")).not.toBe(PRIVACY_MASK);
    setPrivacyMode(true);
    expect(isPrivacyMode()).toBe(true);
    expect(formatMoney(12.5, "USD")).toBe(PRIVACY_MASK);
  });
});

import { buildBulkSplitPatch, buildTransactionsCsv, upsertView } from "@/lib/transaction-tools";
import type { Resource, TransactionGroup } from "@/lib/firefly/types";

const g = {
  id: "1",
  type: "transactions",
  attributes: {
    transactions: [
      { transaction_journal_id: "11", type: "withdrawal", date: "2026-01-05T10:00:00", description: 'Cafe, "best"', amount: "3.5", currency_code: "USD", source_name: "Bank", destination_name: "Cafe", category_name: "Food", tags: ["a"] },
      { transaction_journal_id: "12", type: "withdrawal", date: "2026-01-05T10:00:00", description: "Tip", amount: "1", currency_code: "USD", source_name: "Bank", destination_name: "Cafe", tags: [] },
    ],
  },
} as unknown as Resource<TransactionGroup>;

describe("transaction tools", () => {
  it("bulk patch keeps journal ids and merges tags", () => {
    const p = buildBulkSplitPatch(g, { category_name: "Dining", addTag: "a" });
    expect(p).toHaveLength(2);
    expect(p[0]).toMatchObject({ transaction_journal_id: "11", category_name: "Dining", tags: ["a"] });
    expect(p[1].tags).toEqual(["a"]);
  });

  it("csv escapes quotes/commas, one row per split", () => {
    const csv = buildTransactionsCsv([g]).split("\n");
    expect(csv).toHaveLength(3);
    expect(csv[1]).toContain('"Cafe, ""best"""');
    expect(csv[1].startsWith("2026-01-05,withdrawal")).toBe(true);
  });

  it("upsertView replaces same name", () => {
    const v = upsertView([{ name: "x", filters: 1 }], { name: "x", filters: 2 });
    expect(v).toEqual([{ name: "x", filters: 2 }]);
  });
});

import { computePullState, PULL_REFRESH_THRESHOLD } from "@/components/pull-to-refresh";
import { resolveWalletDeepLink } from "@/components/capacitor-bridge";
import { OPEN_OFFLINE_OUTBOX_EVENT, openOfflineOutbox } from "@/components/offline-status-banner";

describe("Phase 3 native & offline helpers", () => {
  it("computes dampened pull-to-refresh progress and readiness threshold", () => {
    expect(computePullState(0)).toEqual({ pullPx: 0, progress: 0, ready: false });
    expect(computePullState(60).ready).toBe(false);
    const full = computePullState(160);
    expect(full.ready).toBe(true);
    expect(full.pullPx).toBeGreaterThanOrEqual(PULL_REFRESH_THRESHOLD);
    expect(full.progress).toBe(1);
  });

  it("resolves Android launcher shortcut deep links and rejects unsafe schemes", () => {
    expect(resolveWalletDeepLink("com.alqubaiti.wallet://app/new?type=withdrawal")).toBe(
      "/new?type=withdrawal",
    );
    expect(resolveWalletDeepLink("com.alqubaiti.wallet://app/new?type=deposit")).toBe(
      "/new?type=deposit",
    );
    expect(resolveWalletDeepLink("com.alqubaiti.wallet://app/new?type=transfer")).toBe(
      "/new?type=transfer",
    );
    expect(resolveWalletDeepLink("com.alqubaiti.wallet://app/transactions")).toBe(
      "/transactions",
    );
    expect(resolveWalletDeepLink("javascript:alert(1)")).toBeNull();
    expect(resolveWalletDeepLink("com.alqubaiti.wallet://app/unknown-admin")).toBeNull();
  });

  it("extracts amount, description, and notes from shared bank SMS text on Android", () => {
    const route = resolveWalletDeepLink(
      "com.alqubaiti.wallet://app/new?type=withdrawal&sharedText=" +
        encodeURIComponent("Card purchase BHD 4.500 at Carrefour\nRef 9912"),
    );
    expect(route).not.toBeNull();
    const u = new URL(route!, "https://wallet.local");
    expect(u.pathname).toBe("/new");
    expect(u.searchParams.get("type")).toBe("withdrawal");
    expect(u.searchParams.get("amount")).toBe("4.500");
    expect(u.searchParams.get("description")).toBe("Card purchase BHD 4.500 at Carrefour");
    expect(u.searchParams.get("notes")).toContain("Ref 9912");
  });

  it("dispatches openOfflineOutbox window event", () => {
    const prevWin = globalThis.window;
    const fakeWin = new EventTarget() as unknown as Window & typeof globalThis;
    globalThis.window = fakeWin;
    let fired = false;
    try {
      fakeWin.addEventListener(OPEN_OFFLINE_OUTBOX_EVENT, () => {
        fired = true;
      });
      openOfflineOutbox();
    } finally {
      globalThis.window = prevWin;
    }
    expect(fired).toBe(true);
  });
});

import {
  computeBudgetAlerts,
  computeMonthOverMonthComparison,
  computePiggyMilestones,
  computePiggyQuickPresets,
} from "@/lib/insights";

describe("Phase 4 insights & piggy bank helpers", () => {
  it("computes piggy bank milestones, remaining, and monthly pace", () => {
    const m = computePiggyMilestones("600", "1000", "2027-02-02", "2026-12-02");
    expect(m.pct).toBe(60);
    expect(m.remaining.toFixed(0)).toBe("400");
    expect(m.reachedCount).toBe(2);
    expect(m.nextMilestone).toBe(75);
    expect(m.isComplete).toBe(false);
    expect(m.monthlyNeeded?.toNumber()).toBeGreaterThan(190);
    expect(m.monthlyNeeded?.toNumber()).toBeLessThan(210);

    const presets = computePiggyQuickPresets("970", "1000", 3);
    expect(presets.map((p) => p.label)).toEqual(["+5", "+10", "+25", "+50", "Fill goal"]);
    expect(presets[presets.length - 1]?.amount).toBe("30.000");
  });

  it("extracts and prioritizes over-budget and near-limit alerts", () => {
    const alerts = computeBudgetAlerts([
      { id: "1", name: "Safe", spent: 40, limit: 100, code: "BHD" },
      { id: "2", name: "Near", spent: 92, limit: 100, code: "BHD" },
      { id: "3", name: "Over", spent: 125, limit: 100, code: "BHD" },
    ]);
    expect(alerts.map((a) => `${a.name}:${a.severity}:${a.pct}`)).toEqual([
      "Over:over:125",
      "Near:warning:92",
    ]);
    expect(alerts[0].overAmount).toBe(25);
  });

  it("computes month-over-month income and spending deltas", () => {
    const mom = computeMonthOverMonthComparison([
      { name: "Nov", Income: 1000, Expense: 500 },
      { name: "Dec", Income: 1100, Expense: 450 },
    ]);
    expect(mom).toEqual({
      currentLabel: "Dec",
      previousLabel: "Nov",
      incomeDelta: 100,
      incomeDeltaPct: 10,
      expenseDelta: -50,
      expenseDeltaPct: -10,
    });
  });
});
