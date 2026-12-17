export type BudgetBarTone = "none" | "success" | "caution" | "warning" | "danger";

export type ProgressTone = "primary" | "success" | "caution" | "warning" | "danger";

export const BUDGET_LEGEND_ITEMS: ReadonlyArray<{
  tone: Exclude<BudgetBarTone, "none">;
  label: string;
  swatchClass: string;
}> = [
  { tone: "success", label: "On Track", swatchClass: "bg-success" },
  { tone: "caution", label: "60%+", swatchClass: "bg-amber-400" },
  { tone: "warning", label: "80%+", swatchClass: "bg-orange-500" },
  { tone: "danger", label: "Over budget", swatchClass: "bg-danger" },
];

/**
 * Maps a semantic progress tone to its Tailwind bar fill class.
 * Shared by `<Progress>` and custom budget progress bars so every screen uses the exact same palette.
 */
export function progressToneBarClass(tone: ProgressTone | BudgetBarTone): string {
  switch (tone) {
    case "danger":
      return "bg-danger";
    case "warning":
      return "bg-orange-500";
    case "caution":
      return "bg-amber-400";
    case "success":
      return "bg-success";
    case "primary":
      return "bg-primary";
    default:
      return "bg-surface-2";
  }
}

/**
 * Canonical 4-tier budget progress bar calculation:
 * - `> 100%` -> `"danger"` (Red: Over budget)
 * - `80% – 100%` -> `"warning"` (Orange: 80%+)
 * - `60% – 79.9%` -> `"caution"` (Amber: 60%+)
 * - `> 0% – 59.9%` -> `"success"` (Green: On Track)
 * - `0%` or no limit -> `"none"`
 */
export function budgetBarVisual(
  spent: number,
  limit: number,
): { widthPct: number; tone: BudgetBarTone; rawPct: number } {
  if (!(limit > 0)) return { widthPct: 0, tone: "none", rawPct: 0 };
  const rawPct = (Math.max(0, spent) / limit) * 100;
  if (rawPct <= 0) return { widthPct: 0, tone: "none", rawPct: 0 };
  const widthPct = Math.min(100, Math.max(rawPct, 1.5)); // tiny but non-zero spend stays visible
  const tone: Exclude<BudgetBarTone, "none"> =
    rawPct > 100 ? "danger" : rawPct >= 80 ? "warning" : rawPct >= 60 ? "caution" : "success";
  return { widthPct, tone, rawPct };
}

/**
 * Maps a budget utilization percentage (`0..N`) to the canonical 4-tier `<Progress>` tone.
 * Matches `budgetBarVisual` identically so Dashboard, Budgets, Budget Detail, and Reports stay 100% in sync.
 */
export function budgetProgressTone(pct: number, isOver = false): ProgressTone {
  if (isOver || pct > 100) return "danger";
  if (pct >= 80) return "warning";
  if (pct >= 60) return "caution";
  return "success";
}
