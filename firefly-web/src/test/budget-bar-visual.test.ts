import { describe, expect, it } from "vitest";
import { budgetBarVisual } from "@/app/(app)/dashboard-client";

describe("budgetBarVisual", () => {
  it("returns empty track (0 width, none tone) when spend is 0", () => {
    expect(budgetBarVisual(0, 10)).toEqual({ widthPct: 0, tone: "none", rawPct: 0 });
  });

  it("uses a thin 1.5% sliver for tiny non-zero spend so it remains visible", () => {
    const res = budgetBarVisual(0.3, 40);
    expect(res.widthPct).toBe(1.5);
    expect(res.tone).toBe("success");
    expect(res.rawPct).toBeCloseTo(0.75, 5);
  });

  it("matches the real percentage width when spend is under 60%", () => {
    const res = budgetBarVisual(56.4, 720.644);
    expect(res.widthPct).toBeCloseTo(7.8263, 2);
    expect(res.tone).toBe("success");
    expect(res.rawPct).toBeCloseTo(7.8263, 2);
  });

  it("switches to yellow caution when spend is between 60% and 79%", () => {
    const res = budgetBarVisual(6.5, 10);
    expect(res.widthPct).toBe(65);
    expect(res.tone).toBe("caution");
    expect(res.rawPct).toBe(65);
  });

  it("switches to orange warning when spend is between 80% and 100%", () => {
    const res = budgetBarVisual(9, 10);
    expect(res.widthPct).toBe(90);
    expect(res.tone).toBe("warning");
    expect(res.rawPct).toBe(90);
  });

  it("clamps width to 100% and uses danger when over 100%", () => {
    const res = budgetBarVisual(12, 10);
    expect(res.widthPct).toBe(100);
    expect(res.tone).toBe("danger");
    expect(res.rawPct).toBe(120);
  });

  it("returns empty track when limit is 0", () => {
    expect(budgetBarVisual(5, 0)).toEqual({ widthPct: 0, tone: "none", rawPct: 0 });
  });
});

import {
  BUDGET_LEGEND_ITEMS,
  budgetProgressTone,
  progressToneBarClass,
} from "@/lib/progress-colors";

describe("budgetProgressTone & progressToneBarClass parity", () => {
  it("matches budgetBarVisual across all percentage thresholds", () => {
    const cases = [
      { spent: 38, limit: 100, expected: "success" },
      { spent: 59.9, limit: 100, expected: "success" },
      { spent: 60, limit: 100, expected: "caution" },
      { spent: 79.9, limit: 100, expected: "caution" },
      { spent: 80, limit: 100, expected: "warning" },
      { spent: 90, limit: 100, expected: "warning" },
      { spent: 100, limit: 100, expected: "warning" },
      { spent: 100.1, limit: 100, expected: "danger" },
      { spent: 134, limit: 100, expected: "danger" },
    ] as const;

    for (const c of cases) {
      const vis = budgetBarVisual(c.spent, c.limit);
      expect(vis.tone).toBe(c.expected);
      expect(budgetProgressTone(vis.rawPct)).toBe(c.expected);
    }
  });

  it("forces danger tone when isOver is true", () => {
    expect(budgetProgressTone(100, true)).toBe("danger");
    expect(budgetProgressTone(50, true)).toBe("danger");
  });

  it("maps every legend item tone to its exact swatch class", () => {
    expect(BUDGET_LEGEND_ITEMS).toHaveLength(4);
    for (const item of BUDGET_LEGEND_ITEMS) {
      expect(progressToneBarClass(item.tone)).toBe(item.swatchClass);
    }
  });
});

