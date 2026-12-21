import { NextRequest, NextResponse } from "next/server";
import { getKv, setKv } from "@/lib/server/db";
import { getSession } from "@/lib/server/session";
import { sanitizeBillBudgetMap } from "@/lib/bill-budget-links";
import { sanitizeCategoryBudgetMap } from "@/lib/category-budget-links";
import { sanitizeInactiveCategoryIds } from "@/lib/category-status";
import { DEFAULT_DASHBOARD_PREFS, sanitizeCards, type DashboardPreferences } from "@/lib/dashboard-cards";

function read(): DashboardPreferences {
  const saved = getKv<Partial<DashboardPreferences>>("dashboard_prefs", {});
  return {
    selectedAccountIds: Array.isArray(saved.selectedAccountIds) ? saved.selectedAccountIds.map(String) : [],
    // An explicitly saved empty list means the user removed every card — respect it.
    cards: Array.isArray(saved.cards) ? sanitizeCards(saved.cards) : DEFAULT_DASHBOARD_PREFS.cards,
    ...(Array.isArray(saved.categoryOrder) ? { categoryOrder: saved.categoryOrder.map(String) } : {}),
    ...(Array.isArray(saved.inactiveCategoryIds)
      ? { inactiveCategoryIds: sanitizeInactiveCategoryIds(saved.inactiveCategoryIds) }
      : {}),
    ...(saved.categoryBudgetMap && typeof saved.categoryBudgetMap === "object"
      ? { categoryBudgetMap: sanitizeCategoryBudgetMap(saved.categoryBudgetMap) }
      : {}),
    ...(saved.billBudgetMap && typeof saved.billBudgetMap === "object"
      ? { billBudgetMap: sanitizeBillBudgetMap(saved.billBudgetMap) }
      : {}),
    ...(saved.liabilityCategories && typeof saved.liabilityCategories === "object"
      ? {
          liabilityCategories: {
            giveCategory: String(saved.liabilityCategories.giveCategory || "").trim(),
            takeCategory: String(saved.liabilityCategories.takeCategory || "").trim(),
            payCategory: String(saved.liabilityCategories.payCategory || "").trim(),
            collectCategory: String(saved.liabilityCategories.collectCategory || "").trim(),
            owedToMeCategory: String(saved.liabilityCategories.owedToMeCategory || "").trim(),
            iOweCategory: String(saved.liabilityCategories.iOweCategory || "").trim(),
          },
        }
      : {}),
  };
}

export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  return NextResponse.json({ data: read() });
}

export async function PUT(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  const body = (await req.json()) as Partial<DashboardPreferences>;
  const current = read();
  const next: DashboardPreferences = {
    selectedAccountIds: Array.isArray(body.selectedAccountIds)
      ? body.selectedAccountIds.map(String)
      : current.selectedAccountIds,
    cards: Array.isArray(body.cards) ? sanitizeCards(body.cards) : current.cards,
    ...(Array.isArray(body.categoryOrder)
      ? { categoryOrder: body.categoryOrder.map(String) }
      : current.categoryOrder
        ? { categoryOrder: current.categoryOrder }
        : {}),
    ...(Array.isArray(body.inactiveCategoryIds)
      ? { inactiveCategoryIds: sanitizeInactiveCategoryIds(body.inactiveCategoryIds) }
      : current.inactiveCategoryIds
        ? { inactiveCategoryIds: current.inactiveCategoryIds }
        : {}),
    ...(body.categoryBudgetMap && typeof body.categoryBudgetMap === "object"
      ? { categoryBudgetMap: sanitizeCategoryBudgetMap(body.categoryBudgetMap) }
      : current.categoryBudgetMap
        ? { categoryBudgetMap: current.categoryBudgetMap }
        : {}),
    ...(body.billBudgetMap && typeof body.billBudgetMap === "object"
      ? { billBudgetMap: sanitizeBillBudgetMap(body.billBudgetMap) }
      : current.billBudgetMap
        ? { billBudgetMap: current.billBudgetMap }
        : {}),
    ...(body.liabilityCategories && typeof body.liabilityCategories === "object"
      ? {
          liabilityCategories: {
            giveCategory: String(body.liabilityCategories.giveCategory ?? "").trim(),
            takeCategory: String(body.liabilityCategories.takeCategory ?? "").trim(),
            payCategory: String(body.liabilityCategories.payCategory ?? "").trim(),
            collectCategory: String(body.liabilityCategories.collectCategory ?? "").trim(),
            owedToMeCategory: String(body.liabilityCategories.owedToMeCategory ?? "").trim(),
            iOweCategory: String(body.liabilityCategories.iOweCategory ?? "").trim(),
          },
        }
      : current.liabilityCategories
        ? { liabilityCategories: current.liabilityCategories }
        : {}),
  };
  setKv("dashboard_prefs", next);
  return NextResponse.json({ data: next });
}
