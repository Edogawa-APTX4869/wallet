"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Calendar, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import {
  formatDate,
  formatDirectPeriodLabel,
  getPresetDateRange,
  parseDate,
  type PeriodPreset,
} from "@/lib/filter-presets";
import { useEscapeDismiss } from "@/lib/use-escape-dismiss";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui";

const MONTH_SHORT_LABELS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const QUICK_SPANS: Array<{ key: PeriodPreset; label: string }> = [
  { key: "7D", label: "7D" },
  { key: "30D", label: "30D" },
  { key: "12W", label: "12W" },
  { key: "6M", label: "6M" },
  { key: "1Y", label: "1Y" },
  { key: "this_month", label: "Current month" },
];

export interface DirectPeriodControlProps {
  startDate: string;
  endDate: string;
  isAllTime?: boolean;
  allowAllTime?: boolean;
  allTimeLabel?: string;
  placement?: "top" | "bottom";
  variant?: "bar" | "compact";
  onSelectRange: (start: string, end: string) => void;
  onSelectPreset?: (preset: PeriodPreset) => void;
  onSelectAllTime?: () => void;
  onStep: (direction: -1 | 1) => void;
  className?: string;
}

export function DirectPeriodControl({
  startDate,
  endDate,
  isAllTime = false,
  allowAllTime = false,
  allTimeLabel = "All time",
  placement = "bottom",
  variant = "compact",
  onSelectRange,
  onSelectPreset,
  onSelectAllTime,
  onStep,
  className,
}: DirectPeriodControlProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const domId = useId();

  const initialYear = useMemo(() => {
    if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      return parseDate(startDate).getFullYear();
    }
    return new Date().getFullYear();
  }, [startDate]);

  const [pickerYear, setPickerYear] = useState(initialYear);
  const [draftStart, setDraftStart] = useState(startDate);
  const [draftEnd, setDraftEnd] = useState(endDate);

  const togglePopover = () => {
    if (!open) {
      const yr =
        startDate && /^\d{4}-\d{2}-\d{2}$/.test(startDate)
          ? parseDate(startDate).getFullYear()
          : new Date().getFullYear();
      const fallback = getPresetDateRange("this_month");
      setPickerYear(yr);
      setDraftStart(startDate || fallback.start);
      setDraftEnd(endDate || fallback.end);
      setOpen(true);
    } else {
      setOpen(false);
    }
  };

  useEscapeDismiss(open, () => setOpen(false), `direct-period-${domId}`);

  useEffect(() => {
    if (!open) return;
    function onDocMouseDown(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, [open]);

  const activeLabel = isAllTime
    ? allTimeLabel
    : formatDirectPeriodLabel(startDate, endDate);

  const activeMonthIndex = useMemo(() => {
    if (isAllTime || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      return -1;
    }
    const s = parseDate(startDate);
    const e = parseDate(endDate);
    const lastDay = new Date(s.getFullYear(), s.getMonth() + 1, 0).getDate();
    if (
      s.getFullYear() === pickerYear &&
      e.getFullYear() === pickerYear &&
      s.getMonth() === e.getMonth() &&
      s.getDate() === 1 &&
      e.getDate() === lastDay
    ) {
      return s.getMonth();
    }
    return -1;
  }, [isAllTime, startDate, endDate, pickerYear]);

  const isFullYearSelected = useMemo(() => {
    if (isAllTime) return false;
    return startDate === `${pickerYear}-01-01` && endDate === `${pickerYear}-12-31`;
  }, [isAllTime, startDate, endDate, pickerYear]);

  const selectMonth = (monthIdx: number) => {
    const start = formatDate(new Date(pickerYear, monthIdx, 1));
    const end = formatDate(new Date(pickerYear, monthIdx + 1, 0));
    onSelectRange(start, end);
    setOpen(false);
  };

  const selectFullYear = () => {
    onSelectRange(`${pickerYear}-01-01`, `${pickerYear}-12-31`);
    setOpen(false);
  };

  const popoverNode = open ? (
    <div
      role="dialog"
      aria-label="Select period"
      className={cn(
        "absolute z-50 w-[min(20rem,calc(100vw-2rem))] rounded-2xl border border-border bg-surface p-3.5 shadow-2xl popover-in",
        placement === "top"
          ? "bottom-full left-1/2 mb-2.5 -translate-x-1/2"
          : "top-full left-1/2 mt-2 -translate-x-1/2 sm:left-auto sm:right-0 sm:translate-x-0",
      )}
    >
      {/* Year & Month Direct Selector */}
      <div className="flex items-center justify-between gap-2 pb-2.5">
        <button
          type="button"
          data-compact-control="true"
          onClick={() => setPickerYear((y) => y - 1)}
          aria-label="Previous year"
          className="!min-h-0 !min-w-0 inline-flex size-8 items-center justify-center rounded-lg border border-border bg-surface-2 text-fg hover:bg-surface-3 transition cursor-pointer"
        >
          <ChevronLeft className="size-4" aria-hidden />
        </button>

        <button
          type="button"
          data-compact-control="true"
          onClick={selectFullYear}
          className={cn(
            "!min-h-0 rounded-lg px-3 py-1 text-sm font-bold transition cursor-pointer",
            isFullYearSelected
              ? "bg-primary text-primary-fg"
              : "text-fg hover:bg-surface-2",
          )}
        >
          {pickerYear} (Full year)
        </button>

        <button
          type="button"
          data-compact-control="true"
          onClick={() => setPickerYear((y) => y + 1)}
          aria-label="Next year"
          className="!min-h-0 !min-w-0 inline-flex size-8 items-center justify-center rounded-lg border border-border bg-surface-2 text-fg hover:bg-surface-3 transition cursor-pointer"
        >
          <ChevronRight className="size-4" aria-hidden />
        </button>
      </div>

      <div className="grid grid-cols-4 gap-1.5 pb-3 border-b border-border/70">
        {MONTH_SHORT_LABELS.map((mLabel, idx) => {
          const selected = activeMonthIndex === idx;
          return (
            <button
              key={mLabel}
              type="button"
              data-compact-control="true"
              onClick={() => selectMonth(idx)}
              aria-pressed={selected}
              className={cn(
                "!min-h-0 rounded-xl py-2 text-xs font-semibold transition cursor-pointer",
                selected
                  ? "bg-primary text-primary-fg shadow-2xs"
                  : "bg-surface-2/70 text-fg hover:bg-surface-3",
              )}
            >
              {mLabel}
            </button>
          );
        })}
      </div>

      {/* Quick Spans */}
      <div className="flex flex-wrap gap-1.5 py-2.5 border-b border-border/70">
        {allowAllTime && onSelectAllTime && (
          <button
            type="button"
            data-compact-control="true"
            onClick={() => {
              onSelectAllTime();
              setOpen(false);
            }}
            aria-pressed={isAllTime}
            className={cn(
              "!min-h-0 !min-w-0 rounded-lg px-2.5 py-1 text-xs font-semibold transition cursor-pointer",
              isAllTime
                ? "bg-primary text-primary-fg"
                : "border border-border bg-surface text-muted hover:text-fg",
            )}
          >
            {allTimeLabel}
          </button>
        )}
        {QUICK_SPANS.map((sp) => {
          const r = getPresetDateRange(sp.key);
          const active = !isAllTime && startDate === r.start && endDate === r.end;
          return (
            <button
              key={sp.key}
              type="button"
              data-compact-control="true"
              aria-pressed={active}
              onClick={() => {
                if (onSelectPreset) {
                  onSelectPreset(sp.key);
                } else {
                  onSelectRange(r.start, r.end);
                }
                setOpen(false);
              }}
              className={cn(
                "!min-h-0 !min-w-0 rounded-lg px-2.5 py-1 text-xs font-semibold transition cursor-pointer",
                active
                  ? "bg-primary text-primary-fg"
                  : "border border-border bg-surface text-muted hover:text-fg",
              )}
            >
              {sp.label}
            </button>
          );
        })}
      </div>

      {/* Direct Custom Date Inputs */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (draftStart && draftEnd) {
            const ordered = draftStart <= draftEnd ? [draftStart, draftEnd] : [draftEnd, draftStart];
            onSelectRange(ordered[0], ordered[1]);
            setOpen(false);
          }
        }}
        className="pt-2.5 flex flex-col gap-2"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div className="flex flex-col gap-1 min-w-0">
            <label htmlFor={`${domId}-from`} className="text-[11px] font-semibold text-muted">
              From
            </label>
            <input
              id={`${domId}-from`}
              type="date"
              value={draftStart}
              onChange={(e) => setDraftStart(e.target.value)}
              className="h-9 w-full min-w-0 rounded-xl border border-border bg-surface px-2.5 text-base md:text-xs outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
            />
          </div>
          <div className="flex flex-col gap-1 min-w-0">
            <label htmlFor={`${domId}-to`} className="text-[11px] font-semibold text-muted">
              To
            </label>
            <input
              id={`${domId}-to`}
              type="date"
              value={draftEnd}
              onChange={(e) => setDraftEnd(e.target.value)}
              className="h-9 w-full min-w-0 rounded-xl border border-border bg-surface px-2.5 text-base md:text-xs outline-none focus:border-primary focus:ring-2 focus:ring-primary/25"
            />
          </div>
        </div>
        <Button
          type="submit"
          size="sm"
          className="h-9 w-full rounded-xl text-xs font-semibold"
        >
          Apply custom dates
        </Button>
      </form>
    </div>
  ) : null;

  if (variant === "bar") {
    return (
      <div
        ref={rootRef}
        className={cn(
          "relative flex items-center justify-between gap-2",
          className,
        )}
      >
        <button
          type="button"
          data-compact-control="true"
          onClick={() => onStep(-1)}
          disabled={isAllTime}
          aria-label="Previous period"
          className="inline-flex size-10 sm:size-9 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 text-fg hover:bg-surface-3 transition active:scale-95 disabled:opacity-40 cursor-pointer"
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
        </button>

        <button
          type="button"
          data-compact-control="true"
          onClick={togglePopover}
          aria-expanded={open}
          aria-label={`Selected period: ${activeLabel}. Click to choose period`}
          className="!min-h-0 inline-flex h-10 sm:h-9 min-w-0 flex-1 sm:flex-none sm:min-w-[220px] items-center justify-center gap-2 rounded-xl border border-border bg-surface-2 px-3 sm:px-4 text-xs sm:text-sm font-bold text-fg hover:bg-surface-3 transition active:scale-98 cursor-pointer"
        >
          <Calendar className="size-3.5 text-primary shrink-0" aria-hidden />
          <span className="truncate">{activeLabel}</span>
          <ChevronDown
            className={cn(
              "size-3.5 text-muted shrink-0 transition-transform duration-150",
              open && "rotate-180",
            )}
            aria-hidden
          />
        </button>

        <button
          type="button"
          data-compact-control="true"
          onClick={() => onStep(1)}
          disabled={isAllTime}
          aria-label="Next period"
          className="inline-flex size-10 sm:size-9 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 text-fg hover:bg-surface-3 transition active:scale-95 disabled:opacity-40 cursor-pointer"
        >
          <ChevronRight className="size-4" aria-hidden="true" />
        </button>

        {popoverNode}
      </div>
    );
  }

  return (
    <div ref={rootRef} className={cn("relative inline-flex items-center gap-1 max-w-full", className)}>
      {!isAllTime && (
        <button
          type="button"
          data-compact-control="true"
          onClick={() => onStep(-1)}
          aria-label="Previous period"
          className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 text-fg hover:bg-surface-3 transition active:scale-95 cursor-pointer"
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
        </button>
      )}

      <button
        type="button"
        data-compact-control="true"
        onClick={togglePopover}
        aria-expanded={open}
        aria-label={`Selected period: ${activeLabel}. Click to choose period`}
        className="!min-h-0 inline-flex h-9 min-w-0 items-center gap-1.5 rounded-xl border border-border bg-surface-2 px-3 text-xs sm:text-sm font-semibold text-fg hover:bg-surface-3 transition active:scale-98 cursor-pointer"
      >
        <Calendar className="size-3.5 text-primary shrink-0" aria-hidden />
        <span className="truncate max-w-[160px] sm:max-w-[180px]">{activeLabel}</span>
        <ChevronDown
          className={cn(
            "size-3.5 text-muted shrink-0 transition-transform duration-150",
            open && "rotate-180",
          )}
          aria-hidden
        />
      </button>

      {!isAllTime && (
        <button
          type="button"
          data-compact-control="true"
          onClick={() => onStep(1)}
          aria-label="Next period"
          className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 text-fg hover:bg-surface-3 transition active:scale-95 cursor-pointer"
        >
          <ChevronRight className="size-4" aria-hidden="true" />
        </button>
      )}

      {popoverNode}
    </div>
  );
}
