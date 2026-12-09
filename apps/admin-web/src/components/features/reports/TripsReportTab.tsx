'use client';

import { useMemo, useState } from 'react';
import { useAllTrips } from '@strawboss/api';
import { TripStatus, TRIP_STATUS_ORDER, type Trip } from '@strawboss/types';
import { TripList } from '@/components/features/trips/TripList';
import { driverLabel, sourceLabel, truckLabel } from '@/components/features/trips/trip-labels';
import { ExportButton } from '@/components/shared/ExportButton';
import { MultiSelectChips } from '@/components/shared/MultiSelectChips';
import { SearchInput } from '@/components/shared/SearchInput';
import { apiClient } from '@/lib/api';
import { exportCsv } from '@/lib/csv';
import { fmtDateTime } from '@/lib/date';
import { useI18n } from '@/lib/i18n';
import { useLocaleFormat } from '@/lib/use-locale-format';
import { normalizeList } from '@/lib/normalize-api-list';
import { useSeason } from '@/lib/season';
import { toTripCamelList } from '@/lib/trip-mapper';

interface TripsReportTabProps {
  /** From the page's filter bar. Empty means "use the selected season". */
  dateFrom: string;
  dateTo: string;
}

/**
 * The Curse ledger, as a report.
 *
 * Same table as `/trips` — literally the same `TripList` component, so the two
 * cannot drift — but framed as a report rather than a working surface: scoped to
 * the selected season instead of "everything", filterable across several
 * statuses at once, and with no delete action (`canDelete` defaults to false).
 *
 * `useAllTrips` walks every server page, because the table sorts and re-sorts in
 * the browser: sorting one 1000-row page would order that page and lie about the
 * rest of the year.
 */
export function TripsReportTab({ dateFrom, dateTo }: TripsReportTabProps) {
  const { t } = useI18n();
  const localeFmt = useLocaleFormat();
  const season = useSeason();

  const [search, setSearch] = useState('');
  const [statuses, setStatuses] = useState<string[]>([]);

  /*
   * The page CLEARS its date inputs on the active season (reports/page.tsx), and
   * an empty bound means "no bound" to the endpoint — which for a trips ledger
   * reads as all history, not this year. So the season window is the default
   * here, exactly as the km/hours tabs default to their own recent window.
   * Typing a date in the bar still overrides it.
   */
  const from = dateFrom || season.window.dateFrom;
  const to = dateTo || season.window.dateTo;

  const filters = useMemo(() => {
    // `isAuxiliary: 'false'` is what keeps an auxiliary trip — with its
    // structurally-NULL driver and parcel — out of the own-fleet ledger.
    const f: Record<string, string> = { isAuxiliary: 'false', dateFrom: from, dateTo: to };
    if (search) f.search = search;
    // The backend accepts a comma-separated status list, so multi-select stays
    // a server-side filter rather than shrinking a client-side page.
    if (statuses.length) f.status = statuses.join(',');
    return f;
  }, [from, to, search, statuses]);

  const query = useAllTrips(apiClient, filters);

  // GET /trips answers in snake_case; going through the mapper is not optional —
  // typed straight as `Trip`, every camelCase field would silently read undefined.
  const trips = useMemo<Trip[]>(
    () => toTripCamelList(normalizeList(query.data?.rows)),
    [query.data],
  );

  const statusOptions = useMemo(
    () => TRIP_STATUS_ORDER.map((s) => ({ value: s, label: t(`trips.status.${s}`) })),
    [t],
  );

  const totals = useMemo(() => {
    let bales = 0;
    let netWeight = 0;
    let completed = 0;
    let cancelled = 0;
    for (const trip of trips) {
      // `bale_count` is 0 on an unloaded trip, so only count what was loaded —
      // the same predicate `baleLabel` uses to decide whether to print a number.
      if (trip.loadingCompletedAt) bales += Number(trip.baleCount ?? 0);
      netWeight += Number(trip.netWeightKg ?? 0);
      if (trip.status === TripStatus.completed) completed++;
      if (trip.status === TripStatus.cancelled) cancelled++;
    }
    return { bales, netWeight, completed, cancelled };
  }, [trips]);

  const fmt = (n: number) => localeFmt.number.format(n);

  const handleExport = () => {
    exportCsv<Trip>(
      'trips-report',
      [
        { header: t('trips_list.colTripNumber'), value: (r) => r.tripNumber },
        { header: t('trips_list.colStatus'), value: (r) => t(`trips.status.${r.status}`) },
        { header: t('trips_list.colTruck'), value: (r) => truckLabel(r) },
        { header: t('trips_list.colDriver'), value: (r) => driverLabel(r) },
        { header: t('trips_list.colSource'), value: (r) => sourceLabel(r) },
        { header: t('trips_list.colDestination'), value: (r) => r.destinationName },
        {
          header: t('trips_list.colBales'),
          value: (r) => (r.loadingCompletedAt ? Number(r.baleCount ?? 0) : ''),
        },
        { header: t('trips_list.colNetWeight'), value: (r) => r.netWeightKg },
        {
          header: t('trips_list.colCreated'),
          value: (r) => fmtDateTime(r.createdAt, localeFmt.tag),
        },
      ],
      trips,
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-neutral-800">{t('reports.trips.heading')}</h2>
        <ExportButton
          label={t('reports.common.exportCsv')}
          onClick={handleExport}
          disabled={trips.length === 0}
        />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="w-72 max-w-full">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder={t('trips.searchPlaceholder')}
          />
        </div>
        <MultiSelectChips
          options={statusOptions}
          selected={statuses}
          onChange={setStatuses}
          allLabel={t('trips.allStatuses')}
          ariaLabel={t('trips_list.colStatus')}
        />
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <KpiTile label={t('reports.trips.kpiTotal')} value={fmt(trips.length)} />
        <KpiTile label={t('reports.trips.kpiCompleted')} value={fmt(totals.completed)} />
        <KpiTile label={t('reports.trips.kpiCancelled')} value={fmt(totals.cancelled)} />
        <KpiTile label={t('reports.trips.kpiBales')} value={fmt(totals.bales)} />
        <KpiTile label={t('reports.trips.kpiNetWeight')} value={fmt(totals.netWeight)} />
      </div>

      {/* A report that silently drops rows is worse than one that admits it. */}
      {query.data?.truncated && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-800">
          {t('reports.common.capNotice', { count: String(trips.length) })}
        </p>
      )}

      {query.isError ? (
        <div className="py-8 text-center text-sm text-red-500">{t('reports.common.error')}</div>
      ) : query.isLoading ? (
        <div className="py-8 text-center text-sm text-neutral-400">
          {t('reports.common.loading')}
        </div>
      ) : (
        // No `canDelete`: a report is a read surface. The prop defaults to false,
        // so the actions column is simply not built.
        <TripList trips={trips} emptyMessage={t('reports.common.noData')} />
      )}
    </div>
  );
}

// Local, like every other report tab's tile — `ReportKpiRow` is the page-level
// five-up produced/loaded/delivered strip and is a different thing.
function KpiTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-neutral-200 bg-white px-4 py-3">
      <p className="text-xs uppercase tracking-wide text-neutral-500">{label}</p>
      <p className="mt-1 text-2xl font-bold tabular-nums text-neutral-800">{value}</p>
    </div>
  );
}
