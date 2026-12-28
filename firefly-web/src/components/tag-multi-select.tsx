"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Plus, Tag as TagIcon, X } from "lucide-react";
import type { Resource, Tag } from "@/lib/firefly/types";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";
import { cn } from "@/lib/utils";

/**
 * Normalizes a single tag token by trimming outer whitespace and stripping
 * any leading `#` characters users sometimes type.
 */
export function normalizeTagToken(raw: string): string {
  return raw.trim().replace(/^[#\s]+/, "").trim();
}

/**
 * Parses a comma-separated tag string into an ordered, case-insensitively
 * deduplicated list of tag names (preserving first-seen casing).
 */
export function parseTagList(raw: string): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const token = normalizeTagToken(part);
    if (!token) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(token);
  }
  return out;
}

/**
 * Formats an array of tag names back into the comma-separated string format
 * stored by transaction forms.
 */
export function formatTagList(tags: readonly string[]): string {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const token = normalizeTagToken(raw);
    if (!token) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(token);
  }
  return deduped.join(", ");
}

/**
 * Adds one or more comma-separated tags from raw user input to the current
 * selection without introducing case-insensitive duplicates.
 */
export function addTagsToList(current: readonly string[], rawInput: string): string[] {
  const next = parseTagList(formatTagList(current));
  const seen = new Set(next.map((t) => t.toLowerCase()));
  for (const part of rawInput.split(",")) {
    const token = normalizeTagToken(part);
    if (!token) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(token);
  }
  return next;
}

/**
 * Toggles a tag in the current selection (case-insensitively) without
 * disturbing any other selected tags.
 */
export function toggleTagInList(current: readonly string[], tag: string): string[] {
  const token = normalizeTagToken(tag);
  if (!token) return [...current];
  const targetKey = token.toLowerCase();
  const base = parseTagList(formatTagList(current));
  if (base.some((t) => t.toLowerCase() === targetKey)) {
    return base.filter((t) => t.toLowerCase() !== targetKey);
  }
  return [...base, token];
}

/**
 * Removes a tag from the current selection (case-insensitively).
 */
export function removeTagFromList(current: readonly string[], tag: string): string[] {
  const targetKey = normalizeTagToken(tag).toLowerCase();
  if (!targetKey) return [...current];
  return parseTagList(formatTagList(current)).filter((t) => t.toLowerCase() !== targetKey);
}

export interface TagFilterResult {
  options: Array<{ tag: string; selected: boolean }>;
  exactMatch: boolean;
  normalizedQuery: string;
}

/**
 * Builds the searchable, sorted option list combining saved Firefly tags and
 * any newly added selected tags not yet persisted in `availableTags`.
 */
export function filterTagOptions(
  availableTags: readonly string[],
  query: string,
  selectedTags: readonly string[],
): TagFilterResult {
  const selectedKeys = new Set(
    selectedTags.map((t) => normalizeTagToken(t).toLowerCase()).filter(Boolean),
  );

  const combined: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...availableTags, ...selectedTags]) {
    const token = normalizeTagToken(raw);
    if (!token) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(token);
  }

  const normalizedQuery = normalizeTagToken(query);
  const queryLower = normalizedQuery.toLowerCase();
  const exactMatch = Boolean(queryLower && seen.has(queryLower));

  const filtered = queryLower
    ? combined.filter((tag) => tag.toLowerCase().includes(queryLower))
    : combined;

  const sorted = [...filtered].sort((a, b) => {
    if (queryLower) {
      const aPrefix = a.toLowerCase().startsWith(queryLower) ? 0 : 1;
      const bPrefix = b.toLowerCase().startsWith(queryLower) ? 0 : 1;
      if (aPrefix !== bPrefix) return aPrefix - bPrefix;
    }
    return a.localeCompare(b, undefined, { sensitivity: "base" });
  });

  return {
    options: sorted.map((tag) => ({
      tag,
      selected: selectedKeys.has(tag.toLowerCase()),
    })),
    exactMatch,
    normalizedQuery,
  };
}

function extractAvailableTagNames(input?: Array<Resource<Tag>> | readonly string[]): string[] {
  if (!input || input.length === 0) return [];
  const names: string[] = [];
  for (const item of input) {
    if (typeof item === "string") {
      names.push(item);
    } else if (item?.attributes?.tag) {
      names.push(item.attributes.tag);
    }
  }
  return names;
}

export interface TagMultiSelectProps {
  id?: string;
  value: string;
  onChange: (nextValue: string) => void;
  availableTags?: Array<Resource<Tag>> | string[];
  placeholder?: string;
  className?: string;
}

export function TagMultiSelect({
  id,
  value,
  onChange,
  availableTags,
  placeholder = "Select or type a new tag…",
  className,
}: TagMultiSelectProps) {
  const domId = useId();
  const inputId = id ?? `${domId}-input`;
  const listboxId = `${domId}-listbox`;
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [dropUp, setDropUp] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);

  const selected = useMemo(() => parseTagList(value), [value]);
  const availableNames = useMemo(() => extractAvailableTagNames(availableTags), [availableTags]);
  const { options, exactMatch, normalizedQuery } = useMemo(
    () => filterTagOptions(availableNames, query, selected),
    [availableNames, query, selected],
  );

  const showCreateRow = normalizedQuery.length > 0 && !exactMatch;
  const totalNavigableCount = (showCreateRow ? 1 : 0) + options.length;
  const safeHighlight =
    highlightedIndex >= 0 && highlightedIndex < totalNavigableCount ? highlightedIndex : -1;

  // Never pass hidesChrome: true so opening the tag dropdown inside modals or pages
  // does not lock document scroll.
  useEscapeDismiss(open, () => setOpen(false), `tag-multi-select-${domId}`);

  const computeDropUp = () => {
    if (typeof window === "undefined" || !containerRef.current) return false;
    const rect = containerRef.current.getBoundingClientRect();
    return window.innerHeight - rect.bottom < 240 && rect.top > 240;
  };

  const openDropdown = () => {
    setDropUp(computeDropUp());
    setOpen(true);
  };

  const commitQueryText = (raw: string) => {
    const next = addTagsToList(selected, raw);
    const formatted = formatTagList(next);
    if (formatted !== formatTagList(selected)) {
      onChange(formatted);
    } else if (next.length !== selected.length) {
      onChange(formatted);
    }
    setQuery("");
    setHighlightedIndex(-1);
  };

  const handleToggleTag = (tag: string) => {
    const next = toggleTagInList(selected, tag);
    onChange(formatTagList(next));
    if (normalizedQuery.length > 0) {
      setQuery("");
    }
    setHighlightedIndex(-1);
  };

  const handleRemoveTag = (tag: string) => {
    const next = removeTagFromList(selected, tag);
    onChange(formatTagList(next));
  };

  const handleClearAll = () => {
    onChange("");
    setQuery("");
    setHighlightedIndex(-1);
    inputRef.current?.focus();
  };

  // Close on outside click while open, committing any typed pending tag so work isn't lost.
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        if (query.trim()) {
          commitQueryText(query);
        }
        setOpen(false);
        setHighlightedIndex(-1);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  });

  const handleContainerBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    const nextTarget = e.relatedTarget as Node | null;
    if (containerRef.current && nextTarget && containerRef.current.contains(nextTarget)) {
      return;
    }
    if (query.trim()) {
      commitQueryText(query);
    }
    setOpen(false);
    setHighlightedIndex(-1);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      if (e.nativeEvent.isComposing) return;
      if (e.ctrlKey || e.metaKey) {
        if (normalizedQuery.length > 0) {
          commitQueryText(query);
        }
        if (open) {
          setOpen(false);
          setHighlightedIndex(-1);
        }
        return;
      }
      if (safeHighlight >= 0) {
        e.preventDefault();
        if (showCreateRow && safeHighlight === 0) {
          commitQueryText(normalizedQuery);
          return;
        }
        const optIdx = safeHighlight - (showCreateRow ? 1 : 0);
        const option = options[optIdx];
        if (option) {
          handleToggleTag(option.tag);
          return;
        }
      }
      if (normalizedQuery.length > 0) {
        e.preventDefault();
        commitQueryText(query);
        return;
      }
      if (open) {
        setOpen(false);
        setHighlightedIndex(-1);
      }
      return;
    }

    if (e.key === ",") {
      if (e.nativeEvent.isComposing) return;
      e.preventDefault();
      if (query.trim()) {
        commitQueryText(query);
      }
      return;
    }

    if (e.key === "Backspace" && query === "" && selected.length > 0) {
      e.preventDefault();
      handleRemoveTag(selected[selected.length - 1]);
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) {
        openDropdown();
        setHighlightedIndex(totalNavigableCount > 0 ? 0 : -1);
      } else if (totalNavigableCount > 0) {
        setHighlightedIndex(safeHighlight < totalNavigableCount - 1 ? safeHighlight + 1 : 0);
      }
      return;
    }

    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) {
        openDropdown();
        setHighlightedIndex(totalNavigableCount > 0 ? totalNavigableCount - 1 : -1);
      } else if (totalNavigableCount > 0) {
        setHighlightedIndex(safeHighlight > 0 ? safeHighlight - 1 : totalNavigableCount - 1);
      }
      return;
    }

    if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setHighlightedIndex(-1);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData?.getData("text") ?? "";
    if (pasted.includes(",")) {
      e.preventDefault();
      commitQueryText(`${query ? `${query},` : ""}${pasted}`);
    }
  };

  return (
    <div
      ref={containerRef}
      onBlur={handleContainerBlur}
      className={cn("relative", className)}
    >
      <div
        onClick={() => {
          inputRef.current?.focus();
          openDropdown();
        }}
        className={cn(
          "flex min-h-11 w-full cursor-text flex-wrap items-center gap-1.5 rounded-xl border border-border bg-surface px-2.5 py-1.5 transition-colors",
          "focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/25",
        )}
      >
        {selected.map((tag) => (
          <span
            key={tag.toLowerCase()}
            className="inline-flex max-w-full items-center gap-1 rounded-lg bg-primary-soft px-2 py-1 text-xs font-medium text-primary"
          >
            <span className="truncate">#{tag}</span>
            <button
              data-compact-control="true"
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation();
                handleRemoveTag(tag);
              }}
              aria-label={`Remove tag ${tag}`}
              className="inline-flex size-4 shrink-0 items-center justify-center rounded text-primary/70 transition hover:bg-primary/15 hover:text-primary focus-visible:outline-2 focus-visible:outline-primary"
            >
              <X className="size-3" aria-hidden />
            </button>
          </span>
        ))}

        <input
          ref={inputRef}
          id={inputId}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-autocomplete="list"
          value={query}
          onFocus={openDropdown}
          onChange={(e) => {
            const nextVal = e.target.value;
            if (nextVal.includes(",")) {
              commitQueryText(nextVal);
              if (!open) openDropdown();
              return;
            }
            setQuery(nextVal);
            setHighlightedIndex(-1);
            if (!open) openDropdown();
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={selected.length === 0 ? placeholder : "Add tag…"}
          autoComplete="off"
          autoCorrect="on"
          autoCapitalize="sentences"
          spellCheck={true}
          enterKeyHint="done"
          className="min-w-[8rem] flex-1 bg-transparent py-1 text-base text-fg outline-none placeholder:text-muted md:text-sm"
        />

        <button
          data-compact-control="true"
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            if (open) {
              setOpen(false);
              setHighlightedIndex(-1);
            } else {
              inputRef.current?.focus();
              openDropdown();
            }
          }}
          aria-label={open ? "Close tag options" : "Open tag options"}
          aria-expanded={open}
          aria-controls={listboxId}
          className="ml-auto inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-muted transition hover:bg-surface-2 hover:text-fg focus-visible:outline-2 focus-visible:outline-primary"
        >
          <ChevronDown
            className={cn("size-4 transition-transform duration-150", open && "rotate-180")}
            aria-hidden
          />
        </button>
      </div>

      {open && (
        <div
          id={listboxId}
          role="listbox"
          aria-multiselectable="true"
          className={cn(
            "absolute left-0 right-0 z-40 overflow-hidden rounded-xl border border-border bg-surface shadow-lg",
            dropUp ? "bottom-full mb-1.5" : "top-full mt-1.5",
          )}
        >
          <div className="flex items-center justify-between gap-2 border-b border-border bg-surface-2/50 px-3 py-1.5">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted">
              <TagIcon className="size-3.5" aria-hidden />
              {selected.length > 0 ? `${selected.length} selected` : "Select tags"}
            </span>
            <div className="flex items-center gap-1.5">
              {selected.length > 0 && (
                <button
                  data-compact-control="true"
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={handleClearAll}
                  className="rounded-md px-2 py-0.5 text-xs font-medium text-muted transition hover:bg-surface-2 hover:text-danger"
                >
                  Clear
                </button>
              )}
              <button
                data-compact-control="true"
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  if (query.trim()) {
                    commitQueryText(query);
                  }
                  setOpen(false);
                  setHighlightedIndex(-1);
                }}
                className="rounded-md bg-primary-soft px-2 py-0.5 text-xs font-semibold text-primary transition hover:opacity-90"
              >
                Done
              </button>
            </div>
          </div>

          {showCreateRow && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => commitQueryText(normalizedQuery)}
              className={cn(
                "flex min-h-10 w-full items-center gap-2 border-b border-border px-3 py-2 text-left text-sm font-medium text-primary transition hover:bg-primary-soft/50",
                safeHighlight === 0 && "bg-primary-soft/60",
              )}
            >
              <Plus className="size-4 shrink-0" aria-hidden />
              <span className="truncate">Add &ldquo;#{normalizedQuery}&rdquo;</span>
            </button>
          )}

          <div className="max-h-56 overflow-y-auto overscroll-contain p-1">
            {options.length > 0 ? (
              options.map((item, idx) => {
                const navIdx = (showCreateRow ? 1 : 0) + idx;
                const isHighlighted = safeHighlight === navIdx;
                return (
                  <button
                    data-compact-control="true"
                    key={item.tag.toLowerCase()}
                    type="button"
                    role="option"
                    aria-selected={item.selected}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => handleToggleTag(item.tag)}
                    className={cn(
                      "flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition",
                      item.selected
                        ? "bg-primary-soft/45 font-medium text-fg"
                        : "text-fg hover:bg-surface-2",
                      isHighlighted && "ring-2 ring-inset ring-primary/40 bg-surface-2",
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "inline-flex size-4 shrink-0 items-center justify-center rounded border transition",
                        item.selected
                          ? "border-primary bg-primary text-primary-fg"
                          : "border-border bg-surface",
                      )}
                    >
                      {item.selected && <Check className="size-3" strokeWidth={3} />}
                    </span>
                    <span className="min-w-0 flex-1 truncate">#{item.tag}</span>
                  </button>
                );
              })
            ) : !showCreateRow ? (
              <p className="px-3 py-3 text-xs text-muted">
                No saved tags yet — type a tag name and press Enter.
              </p>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
