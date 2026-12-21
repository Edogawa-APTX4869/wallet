// Shared (client + server safe) helpers for Category Active/Inactive status and usage detection.
// Firefly III's /api/v1/categories resource has no native `active` boolean field, so inactive
// category IDs are stored in companion dashboard preferences with a localStorage fallback.

import Decimal from "decimal.js";
import type { Category, Resource } from "@/lib/firefly/types";

export const INACTIVE_CATEGORIES_STORAGE_KEY = "ff_inactive_category_ids_v1";

/** Normalize a raw list of inactive category IDs: trim, drop blanks, deduplicate. */
export function sanitizeInactiveCategoryIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" && typeof item !== "number") continue;
    const id = String(item).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Read cached inactive category IDs from localStorage (returns [] on SSR/unavailable). */
export function loadLocalInactiveCategoryIds(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(INACTIVE_CATEGORIES_STORAGE_KEY);
    if (!raw) return [];
    return sanitizeInactiveCategoryIds(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** Persist inactive category IDs in localStorage for offline/standalone fallback. */
export function saveLocalInactiveCategoryIds(ids: string[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      INACTIVE_CATEGORIES_STORAGE_KEY,
      JSON.stringify(sanitizeInactiveCategoryIds(ids)),
    );
  } catch {
    // Ignore storage quota / privacy errors
  }
}

/** Prefer server-synced prefs when available; fall back to localStorage otherwise. */
export function resolveEffectiveInactiveCategoryIds(
  serverIds?: string[] | null,
): string[] {
  if (serverIds !== undefined && serverIds !== null) {
    return sanitizeInactiveCategoryIds(serverIds);
  }
  return loadLocalInactiveCategoryIds();
}

/**
 * Returns true if the category has any non-zero spent or earned entries.
 * Intended to be called with categories fetched over an all-time date range
 * (e.g. `1970-01-02` to `2099-12-31`). Note: transfers may not always appear
 * in spent/earned aggregates, so deletes should also perform a live transaction check.
 */
export function isCategoryUsed(
  cat: Pick<Resource<Category>, "attributes"> | null | undefined,
): boolean {
  if (!cat) return false;
  const entries = [
    ...(cat.attributes.spent ?? []),
    ...(cat.attributes.earned ?? []),
  ];
  for (const entry of entries) {
    try {
      const val = new Decimal(entry.sum || 0);
      if (!val.isZero()) return true;
    } catch {
      if (Number(entry.sum || 0) !== 0) return true;
    }
  }
  return false;
}

/**
 * Hide inactive categories from selection pickers while keeping the currently assigned
 * category name visible so historical edits never lose their existing value.
 */
export function filterActiveCategories(
  categories: Resource<Category>[],
  inactiveIds: string[],
  keepCategoryName?: string,
): Resource<Category>[] {
  if (!inactiveIds.length) return categories;
  const inactiveSet = new Set(inactiveIds.map((id) => String(id).trim()));
  const keepLower = (keepCategoryName ?? "").trim().toLowerCase();
  return categories.filter((c) => {
    if (!inactiveSet.has(String(c.id))) return true;
    if (keepLower && c.attributes.name.trim().toLowerCase() === keepLower) return true;
    return false;
  });
}

/** Toggle a single category ID inside an inactive ID list. */
export function toggleInactiveCategoryId(
  currentIds: string[],
  categoryId: string,
  nextActive: boolean,
): string[] {
  const cleanId = String(categoryId).trim();
  const cleanCurrent = sanitizeInactiveCategoryIds(currentIds);
  if (!cleanId) return cleanCurrent;
  if (nextActive) {
    return cleanCurrent.filter((id) => id !== cleanId);
  }
  return cleanCurrent.includes(cleanId) ? cleanCurrent : [...cleanCurrent, cleanId];
}
