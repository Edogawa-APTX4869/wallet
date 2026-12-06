import { describe, expect, it, beforeEach } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "node:fs";
import path from "node:path";
import {
  getUiDensity,
  resetUiDensityCacheForTests,
  setUiDensity,
  subscribeUiDensity,
} from "@/lib/ui-density";
import { computeSwipeAction } from "@/lib/swipe-row";
import { extractRecentPayeeChips } from "@/lib/quick-entry";
import { ConfirmSheet, PromptSheet } from "@/components/action-sheets";
import type { Resource, TransactionGroup } from "@/lib/firefly/types";

function makeTxGroup(
  id: string,
  overrides: Partial<TransactionGroup["transactions"][number]>,
): Resource<TransactionGroup> {
  return {
    type: "transactions",
    id,
    attributes: {
      group_title: null,
      transactions: [
        {
          transaction_journal_id: id,
          type: "withdrawal",
          date: "2026-12-01T10:00:00Z",
          currency_id: "1",
          currency_code: "USD",
          currency_symbol: "$",
          currency_decimal_places: 2,
          amount: "12.50",
          description: "Coffee",
          source_id: "acc-1",
          source_name: "Checking",
          source_type: "Asset account",
          destination_id: "exp-1",
          destination_name: "Blue Bottle",
          destination_type: "Expense account",
          category_name: "Food : Coffee",
          budget_id: "bud-1",
          tags: [],
          ...overrides,
        },
      ],
    },
  };
}

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("ui-density store", () => {
  beforeEach(() => {
    resetUiDensityCacheForTests();
  });

  it("defaults to comfortable and persists compact updates", () => {
    expect(getUiDensity()).toBe("comfortable");
    let notified = 0;
    const unsub = subscribeUiDensity(() => {
      notified += 1;
    });
    setUiDensity("compact");
    expect(getUiDensity()).toBe("compact");
    if (typeof window !== "undefined") {
      expect(notified).toBeGreaterThanOrEqual(1);
    }
    setUiDensity("comfortable");
    expect(getUiDensity()).toBe("comfortable");
    unsub();
  });
});

describe("swipe-row gesture math", () => {
  it("ignores vertical scrolls and small taps", () => {
    expect(
      computeSwipeAction(4, 2, { canEdit: true, canDelete: true }),
    ).toEqual({ offsetX: 0, isHorizontal: false, armedAction: null });
    expect(
      computeSwipeAction(25, 40, { canEdit: true, canDelete: true }),
    ).toEqual({ offsetX: 0, isHorizontal: false, armedAction: null });
  });

  it("arms edit on right swipe past threshold and clamps offset", () => {
    const mid = computeSwipeAction(40, 5, { canEdit: true, canDelete: true });
    expect(mid).toEqual({ offsetX: 40, isHorizontal: true, armedAction: null });

    const armed = computeSwipeAction(120, 8, { canEdit: true, canDelete: true });
    expect(armed).toEqual({ offsetX: 88, isHorizontal: true, armedAction: "edit" });

    const blocked = computeSwipeAction(80, 0, { canEdit: false, canDelete: true });
    expect(blocked).toEqual({ offsetX: 0, isHorizontal: true, armedAction: null });
  });

  it("arms delete on left swipe past threshold and clamps offset", () => {
    const armed = computeSwipeAction(-95, -5, { canEdit: true, canDelete: true });
    expect(armed).toEqual({ offsetX: -88, isHorizontal: true, armedAction: "delete" });

    const blocked = computeSwipeAction(-80, 0, { canEdit: true, canDelete: false });
    expect(blocked).toEqual({ offsetX: 0, isHorizontal: true, armedAction: null });
  });
});

describe("quick-entry extractRecentPayeeChips", () => {
  it("ranks frequent payees first, deduplicates case-insensitively, and filters by type", () => {
    const groups = [
      makeTxGroup("1", { destination_name: "Starbucks", amount: "4.50", date: "2026-12-01" }),
      makeTxGroup("2", { destination_name: "starbucks", amount: "5.25", date: "2026-12-03" }),
      makeTxGroup("3", { destination_name: "Trader Joes", amount: "65.00", date: "2026-12-04" }),
      makeTxGroup("4", {
        type: "deposit",
        source_name: "Employer Inc",
        destination_id: "acc-1",
        destination_name: "Checking",
        amount: "3000",
        date: "2026-12-01",
      }),
    ];

    const withdrawalChips = extractRecentPayeeChips(groups, "withdrawal", 5);
    expect(withdrawalChips).toHaveLength(2);
    expect(withdrawalChips[0].label).toBe("Starbucks");
    expect(withdrawalChips[0].count).toBe(2);
    expect(withdrawalChips[0].amount).toBe("5.25");
    expect(withdrawalChips[1].label).toBe("Trader Joes");

    const depositChips = extractRecentPayeeChips(groups, "deposit", 5);
    expect(depositChips).toHaveLength(1);
    expect(depositChips[0].label).toBe("Employer Inc");
    expect(depositChips[0].budgetId).toBeNull();

    expect(extractRecentPayeeChips(groups, "transfer", 5)).toEqual([]);
  });
});

describe("themed ConfirmSheet & PromptSheet", () => {
  it("renders ConfirmSheet and PromptSheet cleanly via SSR", () => {
    const confirmHtml = renderToStaticMarkup(
      createElement(ConfirmSheet, {
        open: true,
        onClose: () => {},
        onConfirm: () => {},
        title: "Delete category?",
        description: "Transactions remain intact.",
        confirmLabel: "Delete category",
      }),
    );
    expect(confirmHtml).toContain("Delete category?");
    expect(confirmHtml).toContain("Transactions remain intact.");

    const promptHtml = renderToStaticMarkup(
      createElement(PromptSheet, {
        open: true,
        onClose: () => {},
        onSubmit: () => {},
        title: "Save filter view",
        label: "View name",
        placeholder: "Monthly dining",
      }),
    );
    expect(promptHtml).toContain("Save filter view");
    expect(promptHtml).toContain("View name");
  });

  it("ensures zero native window.confirm or window.prompt calls remain in src/app or src/components", () => {
    const root = path.resolve(process.cwd(), "src");
    const files = [
      ...walkSourceFiles(path.join(root, "app")),
      ...walkSourceFiles(path.join(root, "components")),
    ];
    const offenders: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      if (/window\.(confirm|prompt)\(/.test(content)) {
        offenders.push(path.relative(root, file));
      }
    }
    expect(offenders).toEqual([]);
  });
});
