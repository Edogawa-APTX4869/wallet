"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Search, X } from "lucide-react";
import { api } from "@/lib/firefly/api";
import { cn, monthRange } from "@/lib/utils";
import { accountHref, budgetHref } from "@/lib/native-wallet";

export interface PaletteItem {
  id: string;
  label: string;
  group: string;
  hint?: string;
  href?: string;
  action?: () => void;
}

export const STATIC_PALETTE_ITEMS: PaletteItem[] = [
  { id: "new-expense", label: "New expense", group: "Actions", hint: "N", href: "/new?type=withdrawal" },
  { id: "new-income", label: "New income", group: "Actions", hint: "I", href: "/new?type=deposit" },
  { id: "new-transfer", label: "New transfer", group: "Actions", hint: "T", href: "/new?type=transfer" },
  { id: "go-home", label: "Dashboard", group: "Pages", href: "/" },
  { id: "go-accounts", label: "Accounts", group: "Pages", href: "/accounts" },
  { id: "go-liabilities", label: "Loans & liabilities", group: "Pages", href: "/accounts?tab=liabilities" },
  { id: "go-transactions", label: "Transactions", group: "Pages", href: "/transactions" },
  { id: "go-reports", label: "Reports", group: "Pages", href: "/reports" },
  { id: "go-exchange", label: "Currency exchange & converter", group: "Pages", href: "/exchange" },
  { id: "go-budgets", label: "Budgets", group: "Pages", href: "/budgets" },
  { id: "go-categories", label: "Categories", group: "Pages", href: "/categories" },
  { id: "go-tags", label: "Tags", group: "Pages", href: "/tags" },
  { id: "go-piggy", label: "Piggy banks & goals", group: "Pages", href: "/piggy-banks" },
  { id: "go-bills", label: "Bills & subscriptions", group: "Pages", href: "/rules?tab=bills" },
  { id: "go-recurring", label: "Recurring transactions", group: "Pages", href: "/rules?tab=recurrences" },
  { id: "go-rules", label: "Automatic rules", group: "Pages", href: "/rules?tab=rules" },
  { id: "go-settings", label: "Settings", group: "Pages", href: "/settings" },
];

/** Ranks items by match quality: prefix > word-prefix > substring. Returns [] for no match. */
export function filterPaletteItems(items: PaletteItem[], query: string, limit = 40): PaletteItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items.filter((i) => i.group === "Actions" || i.group === "Pages").slice(0, limit);
  const scored: { item: PaletteItem; score: number }[] = [];
  for (const item of items) {
    const l = item.label.toLowerCase();
    let score = -1;
    if (l.startsWith(q)) score = 3;
    else if (l.split(/[\s&/-]+/).some((w) => w.startsWith(q))) score = 2;
    else if (l.includes(q)) score = 1;
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label));
  return scored.slice(0, limit).map((s) => s.item);
}

export function CommandPalette({
  open,
  onClose,
  extraActions = [],
}: {
  open: boolean;
  onClose: () => void;
  extraActions?: PaletteItem[];
}) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const accountsQ = useQuery({ queryKey: ["palette-accounts"], queryFn: () => api.accounts("all"), enabled: open, staleTime: 5 * 60_000 });
  const budgetsQ = useQuery({
    queryKey: ["palette-budgets"],
    queryFn: () => {
      const { start, end } = monthRange();
      return api.budgets(start, end);
    },
    enabled: open,
    staleTime: 5 * 60_000,
  });
  const billsQ = useQuery({ queryKey: ["palette-bills"], queryFn: () => api.bills(), enabled: open, staleTime: 5 * 60_000 });
  const categoriesQ = useQuery({ queryKey: ["categories-list"], queryFn: () => api.categories(), enabled: open, staleTime: 5 * 60_000 });
  const tagsQ = useQuery({ queryKey: ["palette-tags"], queryFn: () => api.tags(), enabled: open, staleTime: 5 * 60_000 });
  const piggyQ = useQuery({ queryKey: ["palette-piggy"], queryFn: () => api.piggyBanks(), enabled: open, staleTime: 5 * 60_000 });

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [...extraActions, ...STATIC_PALETTE_ITEMS];
    for (const a of accountsQ.data ?? []) {
      if (a.attributes.type === "initial-balance" || a.attributes.type === "reconciliation") continue;
      out.push({ id: `acc-${a.id}`, label: a.attributes.name, group: "Accounts", hint: a.attributes.type, href: accountHref(a.id) });
    }
    for (const b of budgetsQ.data ?? []) {
      if (b.attributes.active === false) continue;
      out.push({ id: `bud-${b.id}`, label: b.attributes.name, group: "Budgets", href: budgetHref(b.id) });
    }
    for (const bill of billsQ.data ?? []) {
      if (bill.attributes.active === false) continue;
      out.push({
        id: `bill-${bill.id}`,
        label: bill.attributes.name,
        group: "Bills & subscriptions",
        hint: bill.attributes.repeat_freq,
        href: "/rules?tab=bills",
      });
    }
    for (const c of categoriesQ.data ?? []) {
      out.push({ id: `cat-${c.id}`, label: c.attributes.name, group: "Categories", href: `/transactions?category=${encodeURIComponent(c.attributes.name)}` });
    }
    for (const t of tagsQ.data ?? []) {
      out.push({ id: `tag-${t.id}`, label: t.attributes.tag, group: "Tags", href: `/transactions?tag=${encodeURIComponent(t.attributes.tag)}` });
    }
    for (const p of piggyQ.data ?? []) {
      out.push({ id: `pig-${p.id}`, label: p.attributes.name, group: "Piggy banks", href: "/piggy-banks" });
    }
    return out;
  }, [extraActions, accountsQ.data, budgetsQ.data, billsQ.data, categoriesQ.data, tagsQ.data, piggyQ.data]);

  const results = useMemo(() => {
    const r = filterPaletteItems(items, query);
    if (query.trim()) {
      r.push({
        id: "search-tx",
        label: `Search transactions for “${query.trim()}”`,
        group: "Search",
        href: `/transactions?query=${encodeURIComponent(query.trim())}`,
      });
    }
    return r;
  }, [items, query]);

  useEffect(() => {
    if (open) {
      const t = setTimeout(() => inputRef.current?.focus(), 10);
      return () => clearTimeout(t);
    }
  }, [open]);

  useEffect(() => {
    if (!open || !listRef.current) return;
    const el = listRef.current.querySelector<HTMLElement>(`[data-palette-idx="${active}"]`);
    el?.scrollIntoView?.({ block: "nearest" });
  }, [active, open]);

  if (!open) return null;

  const close = () => {
    setQuery("");
    setActive(0);
    onClose();
  };

  const run = (item: PaletteItem | undefined) => {
    if (!item) return;
    close();
    if (item.action) item.action();
    else if (item.href) router.push(item.href);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      run(results[active]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  };

  return (
    <div
      className="fixed inset-0 z-[80] flex items-start justify-center bg-black/40 p-3 pt-[calc(4rem+env(safe-area-inset-top))] backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="w-full max-w-xl overflow-hidden rounded-2xl border border-border bg-surface shadow-2xl">
        <div className="flex items-center gap-2 border-b border-border px-3">
          <Search className="size-5 shrink-0 text-muted" aria-hidden />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            placeholder="Search pages, accounts, budgets, bills, categories, tags…"
            aria-label="Search"
            inputMode="search"
            enterKeyHint="search"
            autoCorrect="on"
            autoCapitalize="sentences"
            spellCheck={true}
            className="h-14 flex-1 bg-transparent text-base text-fg outline-none placeholder:text-muted"
          />
          <button
            type="button"
            onClick={close}
            aria-label="Close search"
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-muted hover:bg-surface-2 hover:text-fg"
          >
            <X className="size-5" />
          </button>
        </div>
        <ul ref={listRef} className="max-h-[60dvh] overflow-y-auto p-2" role="listbox">
          {results.length === 0 && <li className="px-3 py-6 text-center text-sm text-muted">No matches</li>}
          {results.map((item, idx) => {
            const header = idx === 0 || results[idx - 1].group !== item.group ? item.group : null;
            return (
              <li key={item.id}>
                {header && <div className="px-3 pb-1 pt-2 text-xs font-semibold uppercase tracking-wide text-muted">{header}</div>}
                <button
                  type="button"
                  role="option"
                  data-palette-idx={idx}
                  aria-selected={idx === active}
                  onMouseEnter={() => setActive(idx)}
                  onClick={() => run(item)}
                  className={cn(
                    "flex min-h-[44px] w-full items-center justify-between gap-3 rounded-xl px-3 text-left text-sm",
                    idx === active ? "bg-primary-soft text-fg" : "text-fg hover:bg-surface-2",
                  )}
                >
                  <span className="truncate">{item.label}</span>
                  <span className="flex shrink-0 items-center gap-2 text-xs text-muted">
                    {item.hint && <kbd className="rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono">{item.hint}</kbd>}
                    <ArrowRight className="size-3.5" aria-hidden />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
