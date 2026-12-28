import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import Decimal from "decimal.js";
import {
  SwipePaginationDots,
  isEdgeSwipeZone,
} from "@/components/swipeable-widget";
import { computeDragAnchorY } from "@/components/dashboard-dnd";
import { NeedleGauge } from "@/components/needle-gauge";
import { TransactionRow } from "@/components/transaction-row";
import { ResourceIconBadge } from "@/components/resource-icon";
import {
  ExtraCard,
  formatCompactAxisTick,
  type ExtraCardContext,
} from "@/app/(app)/dashboard-extra-cards";
import type { Account, PiggyBank, Resource, TransactionGroup } from "@/lib/firefly/types";
import { makeCard } from "@/lib/dashboard-cards";

function renderWithQuery(ui: React.ReactElement): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

function makeTxGroup(id: string, description: string, amount: string, category = "Groceries"): Resource<TransactionGroup> {
  return {
    type: "transactions",
    id,
    attributes: {
      created_at: "2026-12-01T10:00:00Z",
      group_title: null,
      transactions: [
        {
          transaction_journal_id: id,
          type: "withdrawal",
          date: new Date().toISOString().slice(0, 10) + "T10:00:00+03:00",
          currency_id: "1",
          currency_code: "BHD",
          currency_symbol: "BD",
          currency_decimal_places: 3,
          amount,
          description,
          source_id: "1",
          source_name: "Daily Checking",
          source_type: "Asset account",
          destination_id: "2",
          destination_name: "Lulu Hypermarket",
          destination_type: "Expense account",
          category_id: "10",
          category_name: category,
          budget_id: null,
          budget_name: null,
          bill_id: null,
          bill_name: null,
          tags: ["weekly"],
          notes: null,
        },
      ],
    },
  };
}

function makeLiability(id: string, name: string, balance: string): Resource<Account> {
  return {
    type: "accounts",
    id,
    attributes: {
      name,
      type: "liabilities",
      account_role: null,
      currency_code: "BHD",
      currency_symbol: "BD",
      currency_decimal_places: 3,
      current_balance: balance,
      active: true,
      include_net_worth: true,
      liability_type: "loan",
      liability_direction: "debit",
      liability_amount: "1000.000",
    },
  };
}

function makePiggy(id: string, name: string): Resource<PiggyBank> {
  return {
    type: "piggy_banks",
    id,
    attributes: {
      name,
      account_id: "1",
      currency_code: "BHD",
      currency_symbol: "BD",
      currency_decimal_places: 3,
      target_amount: "3000.000",
      current_amount: "1250.500",
      percentage: 42,
      left_to_save: "1749.500",
      active: true,
    },
  };
}

function makeBaseCtx(): ExtraCardContext {
  const liabilities = Array.from({ length: 6 }, (_, i) =>
    makeLiability(String(100 + i), `Installment Plan #${i + 1} Long Name`, "-450.000"),
  );
  return {
    transactions: [
      makeTxGroup("t1", "Monthly Supermarket Groceries Haul", "124.750", "Food : Groceries"),
      makeTxGroup("t2", "Car Insurance Renewal", "240.000", "Transport"),
    ],
    allTransactions: [
      makeTxGroup("t1", "Monthly Supermarket Groceries Haul", "124.750", "Food : Groceries"),
      makeTxGroup("t2", "Car Insurance Renewal", "240.000", "Transport"),
    ],
    accounts: [],
    allAccounts: liabilities,
    toPrimary: (amount) => new Decimal(amount || 0),
    primaryCode: "BHD",
    primaryDecimals: 3,
    primarySymbol: "BD",
    balancesByCurrency: [{ code: "BHD", decimals: 3, symbol: "BD", total: new Decimal("4520.500") }],
    bills: [],
    piggies: [makePiggy("p1", "Emergency Rainy Day Savings Reserve Fund")],
    barData: [
      { name: "Nov", Income: 1800, Expense: 950 },
      { name: "Dec", Income: 2100, Expense: 1120 },
    ],
    trendData: [
      { date: "11-20", Balance: 14500 },
      { date: "12-01", Balance: 15250 },
    ],
  };
}

describe("Mobile Widget Compatibility Suite", () => {
  describe("SwipeableWidget edge-gesture guard & pagination dots", () => {
    it("detects left and right Android/iOS edge-back gesture zones", () => {
      expect(isEdgeSwipeZone(0, 390)).toBe(true);
      expect(isEdgeSwipeZone(18, 390)).toBe(true);
      expect(isEdgeSwipeZone(24, 390)).toBe(true);
      expect(isEdgeSwipeZone(366, 390)).toBe(true);
      expect(isEdgeSwipeZone(389, 390)).toBe(true);

      // Safe center swipe zones
      expect(isEdgeSwipeZone(60, 390)).toBe(false);
      expect(isEdgeSwipeZone(195, 390)).toBe(false);
      expect(isEdgeSwipeZone(340, 390)).toBe(false);
    });

    it("keeps SwipePaginationDots subtly visible and tappable even when idle", () => {
      const idleHtml = renderToStaticMarkup(
        <SwipePaginationDots total={3} activeIndex={1} visible={false} />,
      );
      expect(idleHtml).toContain("opacity-45");
      expect(idleHtml).not.toContain("pointer-events-none");
      expect(idleHtml).not.toContain("opacity-0");

      const activeHtml = renderToStaticMarkup(
        <SwipePaginationDots total={3} activeIndex={1} visible={true} />,
      );
      expect(activeHtml).toContain("opacity-95");
    });
  });

  describe("Mobile drag-and-drop anchor ergonomics", () => {
    it("clamps tall widget drag anchor Y near user's finger on mobile so slot #0 is reachable", () => {
      // Desktop: uses true card center (clientY=100, pointerOffsetY=24, height=560 -> 100 - 24 + 280 = 356)
      expect(computeDragAnchorY(100, 24, 560, false)).toBe(356);

      // Mobile: clamps virtual height to 180px (100 - 24 + 90 = 166)
      const mobileAnchor = computeDragAnchorY(100, 24, 560, true);
      expect(mobileAnchor).toBe(166);
      expect(mobileAnchor).toBeLessThan(200);

      // Short cards on mobile keep normal center calculation
      expect(computeDragAnchorY(100, 24, 180, true)).toBe(166);
    });
  });

  describe("Compact chart axis formatting & NeedleGauge truncation", () => {
    it("formats large numbers compactly so mobile chart Y-axes never clip", () => {
      expect(formatCompactAxisTick(0)).toBe("0");
      expect(formatCompactAxisTick(450)).toBe("450");
      expect(formatCompactAxisTick(1500)).toBe("1.5k");
      expect(formatCompactAxisTick(12500)).toBe("13k");
      expect(formatCompactAxisTick(-2500)).toBe("-2.5k");
      expect(formatCompactAxisTick(1_250_000)).toBe("1.3M");
    });

    it("renders NeedleGauge with mobile-compact width and truncated label/value", () => {
      const html = renderToStaticMarkup(
        <NeedleGauge size="lg" pct={72} label="BALANCE" value="BHD 123,456.789" />,
      );
      expect(html).toContain("w-24");
      expect(html).toContain("sm:w-36");
      expect(html).toContain("truncate max-w-full");
    });
  });

  describe("Coarse-pointer compact control opt-out & nested button prevention", () => {
    it("marks TransactionRow title and inline action buttons with data-compact-control and isolates row swipes", () => {
      const tx = makeTxGroup("t1", "Long Merchant Purchase Description", "42.500");
      const html = renderWithQuery(
        <ul>
          <TransactionRow group={tx} onEdit={() => {}} onDelete={() => {}} />
        </ul>,
      );
      const compactMatches = html.match(/data-compact-control="true"/g) ?? [];
      expect(compactMatches.length).toBeGreaterThanOrEqual(3);
      expect(html).toContain("size-8 sm:size-7");
      expect(html).toContain('data-no-swipe="true"');
      expect(html).toContain("touch-pan-y");

      const selectableHtml = renderWithQuery(
        <ul>
          <TransactionRow group={tx} onEdit={() => {}} onDelete={() => {}} selectable />
        </ul>,
      );
      expect(selectableHtml).not.toContain('data-no-swipe="true"');

      const readOnlyHtml = renderWithQuery(
        <ul>
          <TransactionRow group={tx} />
        </ul>,
      );
      expect(readOnlyHtml).not.toContain('data-no-swipe="true"');
    });

    it("renders ResourceIconBadge as non-button span when editable={false} and marks editable button compact", () => {
      const staticHtml = renderWithQuery(
        <ResourceIconBadge entityType="category" entityId="1" defaultIcon="Store" editable={false} />,
      );
      expect(staticHtml).not.toContain("<button");

      const editableHtml = renderWithQuery(
        <ResourceIconBadge entityType="category" entityId="1" defaultIcon="Store" editable={true} />,
      );
      expect(editableHtml).toContain("<button");
      expect(editableHtml).toContain('data-compact-control="true"');
    });

    it("never nests button elements inside Links in top_categories, piggy_banks, or liabilities widgets", () => {
      const ctx = makeBaseCtx();

      for (const key of ["top_categories", "piggy_banks", "liabilities"] as const) {
        const html = renderWithQuery(<ExtraCard card={{ ...makeCard(key), recordLimit: 6 }} ctx={ctx} />);
        expect(html, `${key} should not render editable <button> inside <Link>`).not.toContain("<button");
      }
    });

    it("hides redundant trailing edit button on mobile in largest_expenses and marks row compact", () => {
      const ctx = makeBaseCtx();
      const html = renderWithQuery(<ExtraCard card={makeCard("largest_expenses")} ctx={ctx} />);
      expect(html).toContain("hidden sm:inline-flex");
      expect(html).toContain('data-compact-control="true"');
    });

    it("renders dynamic chart height and responsive 2+1 KPI grid in liabilities widget", () => {
      const ctx = makeBaseCtx();
      const html = renderWithQuery(
        <ExtraCard card={{ ...makeCard("liabilities"), recordLimit: 6 }} ctx={ctx} />,
      );
      // 6 items -> Math.max(152, 6 * 40 + 36) = 276px
      expect(html).toContain("height:276px");
      expect(html).toContain("grid-cols-2 gap-2 sm:grid-cols-3");
      expect(html).toContain("col-span-2 sm:col-span-1");
      expect(html).toContain('data-no-swipe="true"');
    });

    it("marks balance_trend and income_expense_bars charts with data-no-swipe", () => {
      const ctx = makeBaseCtx();
      const trendHtml = renderWithQuery(<ExtraCard card={makeCard("balance_trend")} ctx={ctx} />);
      const barHtml = renderWithQuery(<ExtraCard card={makeCard("income_expense_bars")} ctx={ctx} />);
      expect(trendHtml).toContain('data-no-swipe="true"');
      expect(barHtml).toContain('data-no-swipe="true"');
    });
  });

  describe("CSS & Android MainActivity WebView mobile contracts", () => {
    it("exempts [data-compact-control] from coarse-pointer 48px inflation in globals.css", () => {
      const css = fs.readFileSync(path.resolve(process.cwd(), "src/app/globals.css"), "utf8");
      expect(css).toContain(":not([data-pagination-dot]):not([data-compact-control])");
    });

    it("keeps View pagination tappable and subtly visible in MainActivity.java", () => {
      const java = fs.readFileSync(
        path.resolve(process.cwd(), "android/app/src/main/java/com/alqubaiti/wallet/MainActivity.java"),
        "utf8",
      );
      expect(java).toContain("opacity:0.45!important;pointer-events:auto!important");
      expect(java).toContain("wallet-dots-visible{opacity:0.95!important;pointer-events:auto!important;}");
      expect(java).not.toContain("[aria-label=\\\"View pagination\\\"]{display:flex!important;align-items:center!important;justify-content:center!important;gap:5px!important;padding:2px 0!important;margin:2px 0 0 0!important;min-height:0!important;height:10px!important;opacity:0!important;pointer-events:none!important");
    });
  });
});
