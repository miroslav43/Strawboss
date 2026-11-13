'use client';

import { DateInput } from '@/components/shared/DateInput';

interface ReportFiltersProps {
  dateFrom: string;
  dateTo: string;
  onDateFromChange: (v: string) => void;
  onDateToChange: (v: string) => void;
}

export function ReportFilters({
  dateFrom,
  dateTo,
  onDateFromChange,
  onDateToChange,
}: ReportFiltersProps) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <label className="text-xs text-neutral-500">From</label>
      <DateInput
        value={dateFrom}
        onChange={onDateFromChange}
        className="rounded-md border border-neutral-200 bg-white px-3 py-1.5 text-sm text-neutral-700 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
      />
      <label className="text-xs text-neutral-500">To</label>
      <DateInput
        value={dateTo}
        onChange={onDateToChange}
        className="rounded-md border border-neutral-200 bg-white px-3 py-1.5 text-sm text-neutral-700 focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
      />
    </div>
  );
}
