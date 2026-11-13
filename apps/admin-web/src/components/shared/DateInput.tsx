'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Calendar, ChevronLeft, ChevronRight } from 'lucide-react';
import { useI18n } from '@/lib/i18n';
import { useLocaleFormat } from '@/lib/use-locale-format';
import { addDays, fmtDate, todayInRomania } from '@/lib/date';
import { cn } from '@/lib/utils';

const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const PANEL_WIDTH = 288;
const GAP = 4;
const MARGIN = 8;

/** 0 = Monday … 6 = Sunday. */
function mondayIndex(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

/** Same day `months` months away, clamped to that month's last day (31 Jan + 1 → 28/29 Feb). */
function addMonths(ymd: string, months: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

function utc(ymd: string): Date {
  return new Date(`${ymd}T00:00:00Z`);
}

interface DateInputProps {
  /** `YYYY-MM-DD`, or `''` for no date — the same contract as `<input type="date">`. */
  value: string;
  onChange: (value: string) => void;
  /** Styles the trigger, so a call site keeps the `inputCls` it gave the native input. */
  className?: string;
  required?: boolean;
  min?: string;
  max?: string;
  disabled?: boolean;
  placeholder?: string;
  'aria-label'?: string;
  /** Show the "clear" action. Defaults to `!required`. */
  clearable?: boolean;
}

/**
 * Date field whose calendar always starts on Monday.
 *
 * Replaces `<input type="date">`, whose popup takes its first weekday from the
 * BROWSER's language, not the page's: a Chrome set to English (US) shows Sunday
 * in the first column even inside a Romanian UI, and `lang="ro"` does not change
 * that. Nothing on the page can fix the native picker, so we draw our own.
 *
 * The panel is portalled to `<body>` with fixed positioning because several call
 * sites sit inside modals with `overflow-hidden` / `overflow-y-auto`, which would
 * clip an absolutely positioned popover.
 */
export function DateInput({
  value,
  onChange,
  className,
  required,
  min,
  max,
  disabled,
  placeholder,
  clearable = !required,
  'aria-label': ariaLabel,
}: DateInputProps) {
  const { t } = useI18n();
  const fmt = useLocaleFormat();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const moveFocusRef = useRef(false);
  const [open, setOpen] = useState(false);
  // The day holding the roving tabIndex; its month is the month on screen.
  const [focused, setFocused] = useState('');
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const selected = BARE_DATE.test(value) ? value : '';
  const today = todayInRomania();
  const outOfRange = (d: string) => (!!min && d < min) || (!!max && d > max);

  const labels = useMemo(() => {
    const dayFmt = new Intl.DateTimeFormat(fmt.tag, { weekday: 'short', timeZone: 'UTC' });
    return {
      month: new Intl.DateTimeFormat(fmt.tag, { month: 'long', year: 'numeric', timeZone: 'UTC' }),
      full: new Intl.DateTimeFormat(fmt.tag, { dateStyle: 'full', timeZone: 'UTC' }),
      // 1 January 2024 was a Monday.
      weekdays: Array.from({ length: 7 }, (_, i) =>
        dayFmt.format(new Date(Date.UTC(2024, 0, 1 + i))).replace(/\.$/, ''),
      ),
    };
  }, [fmt.tag]);

  const close = (refocus: boolean) => {
    setOpen(false);
    setPos(null);
    if (refocus) triggerRef.current?.focus();
  };

  const openPanel = () => {
    let start = selected || today;
    if (min && start < min) start = min;
    if (max && start > max) start = max;
    setFocused(start);
    moveFocusRef.current = true;
    setOpen(true);
  };

  const select = (d: string) => {
    if (outOfRange(d)) return;
    onChange(d);
    close(true);
  };

  // Place the panel under the trigger (above it when there is no room below),
  // and keep it there while anything scrolls — including a modal's own body.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (!trigger || !panel) return;
      const r = trigger.getBoundingClientRect();
      const h = panel.offsetHeight;
      const below = window.innerHeight - r.bottom;
      const top =
        below < h + GAP + MARGIN && r.top > below
          ? Math.max(MARGIN, r.top - h - GAP)
          : r.bottom + GAP;
      const left = Math.max(MARGIN, Math.min(r.left, window.innerWidth - PANEL_WIDTH - MARGIN));
      setPos({ top, left });
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      close(false);
    };
    // Capture on window so Escape closes only the calendar: the modals that host
    // this field close themselves on a document-level Escape listener.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      e.preventDefault();
      close(true);
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  // Waits for `pos`: until placed, the panel is `visibility: hidden` and focus() is a no-op.
  useEffect(() => {
    if (!open || !pos || !moveFocusRef.current) return;
    moveFocusRef.current = false;
    panelRef.current?.querySelector<HTMLButtonElement>(`[data-date="${focused}"]`)?.focus();
  }, [open, pos, focused]);

  const onGridKeyDown = (e: React.KeyboardEvent) => {
    const step: Record<string, () => string> = {
      ArrowLeft: () => addDays(focused, -1),
      ArrowRight: () => addDays(focused, 1),
      ArrowUp: () => addDays(focused, -7),
      ArrowDown: () => addDays(focused, 7),
      Home: () => addDays(focused, -mondayIndex(focused)),
      End: () => addDays(focused, 6 - mondayIndex(focused)),
      PageUp: () => addMonths(focused, -1),
      PageDown: () => addMonths(focused, 1),
    };
    const next = step[e.key];
    if (!next) return;
    e.preventDefault();
    moveFocusRef.current = true;
    setFocused(next());
  };

  const display = selected ? fmtDate(selected, fmt.tag) : '';

  let panel: React.ReactNode = null;
  if (open && focused) {
    const monthKey = focused.slice(0, 7);
    const first = `${monthKey}-01`;
    const gridStart = addDays(first, -mondayIndex(first));
    const days = Array.from({ length: 42 }, (_, i) => addDays(gridStart, i));
    const rawTitle = labels.month.format(utc(first));
    const title = rawTitle.charAt(0).toUpperCase() + rawTitle.slice(1);
    const navBtnCls =
      'flex h-8 w-8 items-center justify-center rounded-md text-neutral-500 transition-colors ' +
      'hover:bg-neutral-100 hover:text-neutral-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40';

    panel = createPortal(
      <div
        ref={panelRef}
        role="dialog"
        aria-label={title}
        onBlur={(e) => {
          const next = e.relatedTarget as Node | null;
          if (next && !panelRef.current?.contains(next) && next !== triggerRef.current) {
            close(false);
          }
        }}
        style={{
          position: 'fixed',
          top: pos?.top ?? 0,
          left: pos?.left ?? 0,
          width: PANEL_WIDTH,
          visibility: pos ? 'visible' : 'hidden',
        }}
        className="z-[3000] rounded-xl border border-neutral-200 bg-white p-3 text-neutral-800 shadow-xl"
      >
        <div className="mb-2 flex items-center justify-between">
          <button
            type="button"
            onClick={() => setFocused(addMonths(focused, -1))}
            aria-label={t('datePicker.prevMonth')}
            className={navBtnCls}
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span className="text-sm font-semibold">{title}</span>
          <button
            type="button"
            onClick={() => setFocused(addMonths(focused, 1))}
            aria-label={t('datePicker.nextMonth')}
            className={navBtnCls}
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>

        <div className="mb-1 grid grid-cols-7" aria-hidden>
          {labels.weekdays.map((w, i) => (
            <span key={i} className="py-1 text-center text-[11px] font-medium text-neutral-400">
              {w}
            </span>
          ))}
        </div>

        <div className="grid grid-cols-7 gap-0.5" onKeyDown={onGridKeyDown}>
          {days.map((d) => {
            const inMonth = d.startsWith(monthKey);
            const isSelected = d === selected;
            const isToday = d === today;
            const isDisabled = outOfRange(d);
            return (
              <button
                key={d}
                type="button"
                data-date={d}
                tabIndex={d === focused ? 0 : -1}
                aria-label={labels.full.format(utc(d))}
                aria-pressed={isSelected}
                aria-current={isToday ? 'date' : undefined}
                aria-disabled={isDisabled || undefined}
                onClick={() => select(d)}
                className={cn(
                  'flex h-9 items-center justify-center rounded-md text-sm tabular-nums transition-colors',
                  'focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
                  inMonth ? 'text-neutral-800' : 'text-neutral-300',
                  isSelected ? 'bg-primary font-semibold text-white' : 'hover:bg-neutral-100',
                  isToday &&
                    !isSelected &&
                    'font-semibold text-primary ring-1 ring-inset ring-primary/40',
                  isDisabled && 'cursor-not-allowed opacity-40 hover:bg-transparent',
                )}
              >
                {Number(d.slice(8))}
              </button>
            );
          })}
        </div>

        <div className="mt-2 flex items-center justify-between border-t border-neutral-100 pt-2">
          <button
            type="button"
            onClick={() => select(today)}
            disabled={outOfRange(today)}
            className="rounded-md px-2 py-1 text-sm font-medium text-primary transition-colors hover:bg-primary/10 disabled:opacity-40"
          >
            {t('datePicker.today')}
          </button>
          {clearable && (
            <button
              type="button"
              onClick={() => {
                onChange('');
                close(true);
              }}
              className="rounded-md px-2 py-1 text-sm text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-800"
            >
              {t('datePicker.clear')}
            </button>
          )}
        </div>
      </div>,
      document.body,
    );
  }

  return (
    <span className="relative block">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={
          ariaLabel ? `${ariaLabel}: ${display || t('datePicker.placeholder')}` : undefined
        }
        onClick={() => (open ? close(false) : openPanel())}
        className={cn(
          className,
          'inline-flex items-center justify-between gap-2 text-left disabled:cursor-not-allowed disabled:opacity-60',
        )}
      >
        <span className={cn('truncate', !display && 'text-neutral-400')}>
          {display || placeholder || t('datePicker.placeholder')}
        </span>
        <Calendar className="h-4 w-4 shrink-0 text-neutral-400" aria-hidden />
      </button>
      {/* Keeps native `required` validation: the forms rely on the browser's
          "please fill out this field" bubble, which a <button> never triggers. */}
      {required && (
        <input
          tabIndex={-1}
          aria-hidden
          required
          value={selected}
          onChange={() => {}}
          className="pointer-events-none absolute bottom-0 left-3 h-px w-px opacity-0"
        />
      )}
      {panel}
    </span>
  );
}

interface DateTimeInputProps {
  /** `YYYY-MM-DDTHH:mm`, or `''` — the same contract as `<input type="datetime-local">`. */
  value: string;
  onChange: (value: string) => void;
  className?: string;
  required?: boolean;
  min?: string;
  max?: string;
  disabled?: boolean;
}

/**
 * `<input type="datetime-local">` replacement: a Monday-first {@link DateInput}
 * plus a native time field (which has no calendar, so nothing to fix there).
 * `min`/`max` bound the calendar by their date part and the time field on the
 * boundary day, which is what the native control enforced.
 */
export function DateTimeInput({
  value,
  onChange,
  className,
  required,
  min,
  max,
  disabled,
}: DateTimeInputProps) {
  const { t } = useI18n();
  const [rawDate = '', rawTime = ''] = value ? value.split('T') : [];
  const date = BARE_DATE.test(rawDate) ? rawDate : '';
  const time = rawTime.slice(0, 5);

  return (
    <span className="flex gap-2">
      <span className="min-w-0 flex-1">
        <DateInput
          value={date}
          onChange={(d) => onChange(d ? `${d}T${time || '00:00'}` : '')}
          className={className}
          required={required}
          min={min?.slice(0, 10)}
          max={max?.slice(0, 10)}
          disabled={disabled}
        />
      </span>
      <input
        type="time"
        value={time}
        onChange={(e) => onChange(date ? `${date}T${e.target.value || '00:00'}` : '')}
        min={date && min && date === min.slice(0, 10) ? min.slice(11, 16) : undefined}
        max={date && max && date === max.slice(0, 10) ? max.slice(11, 16) : undefined}
        disabled={disabled || !date}
        required={required}
        aria-label={t('datePicker.time')}
        className={cn(className, 'w-auto shrink-0 disabled:opacity-60')}
      />
    </span>
  );
}
