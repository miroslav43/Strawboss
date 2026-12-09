'use client';

import { cn } from '@/lib/utils';

export interface ChipOption {
  value: string;
  label: string;
}

interface MultiSelectChipsProps {
  options: ChipOption[];
  /** Empty means "no restriction" — the `all` chip is the active one. */
  selected: string[];
  onChange: (next: string[]) => void;
  /** Label for the reset chip, e.g. "Toate stările". */
  allLabel: string;
  /** Accessible name for the group. */
  ariaLabel?: string;
}

/**
 * A row of toggleable filter chips, with an "all" chip that clears the selection.
 *
 * A native `<select multiple>` was the obvious alternative and is the wrong one
 * here: it needs ctrl/cmd-click to deselect, which is undiscoverable, and it is
 * effectively unusable on the tablets this dashboard is read on. Chips make the
 * current filter legible at a glance, which is the whole point on a report.
 *
 * "Selected nothing" and "selected everything" are deliberately the SAME state
 * (an empty array). Anything else needs a rule for what an empty selection
 * means, and every answer to that is a table that is mysteriously blank.
 */
export function MultiSelectChips({
  options,
  selected,
  onChange,
  allLabel,
  ariaLabel,
}: MultiSelectChipsProps) {
  const toggle = (value: string) => {
    onChange(
      selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value],
    );
  };

  const chipCls = (active: boolean) =>
    cn(
      'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
      active
        ? 'bg-white text-neutral-800 shadow-sm'
        : 'text-neutral-500 hover:text-neutral-700',
    );

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="flex flex-wrap items-center gap-1 rounded-lg bg-neutral-100 p-1"
    >
      <button
        type="button"
        onClick={() => onChange([])}
        aria-pressed={selected.length === 0}
        className={chipCls(selected.length === 0)}
      >
        {allLabel}
      </button>
      {options.map((opt) => {
        const active = selected.includes(opt.value);
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => toggle(opt.value)}
            aria-pressed={active}
            className={chipCls(active)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
