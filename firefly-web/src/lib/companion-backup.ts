import { sanitizeCards, type DashboardPreferences } from "@/lib/dashboard-cards";
import {
  loadLocalCategoryBudgetMap,
  sanitizeCategoryBudgetMap,
  saveLocalCategoryBudgetMap,
} from "@/lib/category-budget-links";
import {
  sanitizeInactiveCategoryIds,
  saveLocalInactiveCategoryIds,
} from "@/lib/category-status";
import {
  loadLocalLiabilityCategoryPrefs,
  saveLocalLiabilityCategoryPrefs,
  type LiabilityCategoryPrefs,
} from "@/lib/liability-actions";
import {
  isPrivacyDefaultOn,
  setPrivacyDefaultOn,
} from "@/lib/privacy-mode";
import {
  loadSavedSplitPresets,
  saveSavedSplitPresets,
  type SavedSplitPreset,
} from "@/lib/split-builder";
import {
  loadSavedViews,
  saveSavedViews,
  type SavedView,
} from "@/lib/transaction-tools";
import {
  getUiDensity,
  setUiDensity,
  type UiDensity,
} from "@/lib/ui-density";

export interface CompanionBackupPayload {
  version: 1;
  exportedAt: string;
  dashboardPrefs?: DashboardPreferences | null;
  resourceMeta?: Record<string, { icon?: string | null; color?: string | null }>;
  savedViews?: SavedView<Record<string, unknown>>[];
  splitPresets?: SavedSplitPreset[];
  categoryBudgetMap?: Record<string, string>;
  liabilityCategories?: LiabilityCategoryPrefs | null;
  uiDensity?: UiDensity;
  privacyDefaultOn?: boolean;
}

export interface CompanionBackupSummary {
  cardCount: number;
  iconMetaCount: number;
  savedViewCount: number;
  splitPresetCount: number;
  categoryBudgetLinkCount: number;
  hasLiabilityCategories: boolean;
  uiDensity: UiDensity | null;
  privacyDefaultOn: boolean | null;
}

const FORBIDDEN_SECRET_KEYS = new Set([
  "token",
  "apiKey",
  "api_key",
  "accessToken",
  "access_token",
  "password",
  "secret",
  "cookie",
  "fireflyToken",
  "pat",
]);

function stripSecretsDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecretsDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEYS.has(k)) continue;
      out[k] = stripSecretsDeep(v);
    }
    return out;
  }
  return value;
}

/**
 * Collects all non-sensitive companion preferences (dashboard layout, icons/colors, saved views,
 * split presets, category→budget links, liability categories, density, and privacy default)
 * into a portable version-1 JSON payload. Never includes API tokens, cookies, or AI keys.
 */
export function collectLocalCompanionBackup(params: {
  dashboardPrefs?: DashboardPreferences | null;
  resourceMeta?: Record<string, { icon?: string | null; color?: string | null }>;
  exportedAt?: string;
}): CompanionBackupPayload {
  const safeDash = params.dashboardPrefs
    ? ({
        selectedAccountIds: Array.isArray(params.dashboardPrefs.selectedAccountIds)
          ? params.dashboardPrefs.selectedAccountIds.map(String)
          : [],
        cards: sanitizeCards(params.dashboardPrefs.cards),
        ...(Array.isArray(params.dashboardPrefs.categoryOrder)
          ? { categoryOrder: params.dashboardPrefs.categoryOrder.map(String) }
          : {}),
        ...(Array.isArray(params.dashboardPrefs.inactiveCategoryIds)
          ? { inactiveCategoryIds: sanitizeInactiveCategoryIds(params.dashboardPrefs.inactiveCategoryIds) }
          : {}),
        ...(params.dashboardPrefs.categoryBudgetMap
          ? { categoryBudgetMap: sanitizeCategoryBudgetMap(params.dashboardPrefs.categoryBudgetMap) }
          : {}),
        ...(params.dashboardPrefs.liabilityCategories
          ? { liabilityCategories: params.dashboardPrefs.liabilityCategories }
          : {}),
      } satisfies DashboardPreferences)
    : null;

  const safeMeta: Record<string, { icon?: string | null; color?: string | null }> = {};
  if (params.resourceMeta && typeof params.resourceMeta === "object") {
    for (const [k, v] of Object.entries(params.resourceMeta)) {
      if (v && typeof v === "object") {
        safeMeta[k] = {
          ...(v.icon ? { icon: String(v.icon) } : {}),
          ...(v.color ? { color: String(v.color) } : {}),
        };
      }
    }
  }

  const localCatMap = loadLocalCategoryBudgetMap();
  const mergedCatMap = sanitizeCategoryBudgetMap({
    ...(safeDash?.categoryBudgetMap ?? {}),
    ...localCatMap,
  });

  const payload: CompanionBackupPayload = {
    version: 1,
    exportedAt: params.exportedAt ?? new Date().toISOString(),
    dashboardPrefs: safeDash,
    resourceMeta: safeMeta,
    savedViews: loadSavedViews<Record<string, unknown>>(),
    splitPresets: loadSavedSplitPresets(),
    categoryBudgetMap: mergedCatMap,
    liabilityCategories: safeDash?.liabilityCategories ?? loadLocalLiabilityCategoryPrefs(),
    uiDensity: getUiDensity(),
    privacyDefaultOn: isPrivacyDefaultOn(),
  };

  return stripSecretsDeep(payload) as CompanionBackupPayload;
}

/**
 * Validates and parses an imported companion backup JSON string, returning both the sanitized
 * payload and human-readable preview counts.
 */
export function parseAndValidateCompanionBackup(jsonText: string): {
  ok: true;
  payload: CompanionBackupPayload;
  summary: CompanionBackupSummary;
} | {
  ok: false;
  error: string;
} {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return { ok: false, error: "File is not valid JSON." };
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Backup file must be a JSON object." };
  }

  const obj = stripSecretsDeep(raw) as Record<string, unknown>;
  if (obj.version !== 1) {
    return { ok: false, error: "Unsupported backup version (expected version: 1)." };
  }

  const rawDash = obj.dashboardPrefs as Partial<DashboardPreferences> | null | undefined;
  const dashboardPrefs: DashboardPreferences | null =
    rawDash && typeof rawDash === "object"
      ? {
          selectedAccountIds: Array.isArray(rawDash.selectedAccountIds)
            ? rawDash.selectedAccountIds.map(String)
            : [],
          cards: sanitizeCards(rawDash.cards),
          ...(Array.isArray(rawDash.categoryOrder)
            ? { categoryOrder: rawDash.categoryOrder.map(String) }
            : {}),
          ...(Array.isArray(rawDash.inactiveCategoryIds)
            ? { inactiveCategoryIds: sanitizeInactiveCategoryIds(rawDash.inactiveCategoryIds) }
            : {}),
          ...(rawDash.categoryBudgetMap && typeof rawDash.categoryBudgetMap === "object"
            ? { categoryBudgetMap: sanitizeCategoryBudgetMap(rawDash.categoryBudgetMap as Record<string, string>) }
            : {}),
          ...(rawDash.liabilityCategories && typeof rawDash.liabilityCategories === "object"
            ? { liabilityCategories: rawDash.liabilityCategories as LiabilityCategoryPrefs }
            : {}),
        }
      : null;

  const resourceMeta: Record<string, { icon?: string | null; color?: string | null }> = {};
  if (obj.resourceMeta && typeof obj.resourceMeta === "object" && !Array.isArray(obj.resourceMeta)) {
    for (const [k, v] of Object.entries(obj.resourceMeta as Record<string, unknown>)) {
      if (v && typeof v === "object") {
        const entry = v as { icon?: unknown; color?: unknown };
        resourceMeta[k] = {
          ...(typeof entry.icon === "string" ? { icon: entry.icon } : {}),
          ...(typeof entry.color === "string" ? { color: entry.color } : {}),
        };
      }
    }
  }

  const savedViews: SavedView<Record<string, unknown>>[] = Array.isArray(obj.savedViews)
    ? (obj.savedViews as SavedView<Record<string, unknown>>[]).filter(
        (v) => v && typeof v.name === "string" && v.filters && typeof v.filters === "object",
      )
    : [];

  const splitPresets: SavedSplitPreset[] = Array.isArray(obj.splitPresets)
    ? (obj.splitPresets as SavedSplitPreset[]).filter(
        (p) => p && typeof p.id === "string" && typeof p.name === "string" && Array.isArray(p.extraSplits),
      )
    : [];

  const categoryBudgetMap =
    obj.categoryBudgetMap && typeof obj.categoryBudgetMap === "object"
      ? sanitizeCategoryBudgetMap(obj.categoryBudgetMap as Record<string, string>)
      : {};

  const liabilityCategories =
    obj.liabilityCategories && typeof obj.liabilityCategories === "object"
      ? (obj.liabilityCategories as LiabilityCategoryPrefs)
      : null;

  const uiDensity: UiDensity | undefined =
    obj.uiDensity === "compact" || obj.uiDensity === "comfortable" ? obj.uiDensity : undefined;

  const privacyDefaultOn =
    typeof obj.privacyDefaultOn === "boolean" ? obj.privacyDefaultOn : undefined;

  const payload: CompanionBackupPayload = {
    version: 1,
    exportedAt: typeof obj.exportedAt === "string" ? obj.exportedAt : new Date().toISOString(),
    dashboardPrefs,
    resourceMeta,
    savedViews,
    splitPresets,
    categoryBudgetMap,
    liabilityCategories,
    uiDensity,
    privacyDefaultOn,
  };

  return {
    ok: true,
    payload,
    summary: {
      cardCount: dashboardPrefs?.cards.length ?? 0,
      iconMetaCount: Object.keys(resourceMeta).length,
      savedViewCount: savedViews.length,
      splitPresetCount: splitPresets.length,
      categoryBudgetLinkCount: Object.keys(categoryBudgetMap).length,
      hasLiabilityCategories: Boolean(liabilityCategories),
      uiDensity: uiDensity ?? null,
      privacyDefaultOn: privacyDefaultOn ?? null,
    },
  };
}

/** Applies the local-storage portion of a validated companion backup payload. */
export function applyLocalCompanionBackup(payload: CompanionBackupPayload): void {
  if (payload.savedViews) {
    saveSavedViews(payload.savedViews);
  }
  if (payload.splitPresets) {
    saveSavedSplitPresets(payload.splitPresets);
  }
  if (payload.categoryBudgetMap) {
    saveLocalCategoryBudgetMap(payload.categoryBudgetMap);
  }
  if (Array.isArray(payload.dashboardPrefs?.inactiveCategoryIds)) {
    saveLocalInactiveCategoryIds(payload.dashboardPrefs.inactiveCategoryIds);
  }
  if (payload.liabilityCategories) {
    saveLocalLiabilityCategoryPrefs(payload.liabilityCategories);
  }
  if (payload.uiDensity) {
    setUiDensity(payload.uiDensity);
  }
  if (typeof payload.privacyDefaultOn === "boolean") {
    setPrivacyDefaultOn(payload.privacyDefaultOn);
  }
}
