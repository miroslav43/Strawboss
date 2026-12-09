'use client';

import { useMemo, useState } from 'react';
import { useAllTripRequests } from '@strawboss/api';
import { AuxStage, AUX_STAGE_ORDER, type TripRequest } from '@strawboss/types';
import { AuxTripTable } from '@/components/features/trips/AuxTripTable';
import { RequestDetailsModal } from '@/components/features/trip-requests/RequestDetailsModal';
import { ExportButton } from '@/components/shared/ExportButton';
import { MultiSelectChips } from '@/components/shared/MultiSelectChips';
import { SearchInput } from '@/components/shared/SearchInput';
import { apiClient } from '@/lib/api';
import { buildAuxRows, type AuxRow } from '@/lib/aux-rows';
import { exportCsv } from '@/lib/csv';
import { fmtDate } from '@/lib/date';
import { useI18n } from '@/lib/i18n';
import { useLocaleFormat } from '@/lib/use-locale-format';
import { useSeason } from '@/lib/season';

interface AuxTripsReportTabProps {
  /** From the page's filter bar. Empty means "use the selected season". */
  dateFrom: string;
  dateTo: string;
}

/**
 * The Curse Aux ledger, as a report.
 *
 * Same table as `/trips`, in the read-only mode the transporter ledger already
 * uses: no actions column, static document chips, row click opens the details
 * modal. Unlike the working table, this one includes `pending` rows — on `/trips`
 * a pending request is a card in the intake strip, but a season's ledger that
 * omitted the requests nobody ever actioned would hide exactly the ones worth
 * counting.
 *
 * Stage filtering is CLIENT-side by necessity, not by preference:
 * `trip_requests.status` has three values and freezes at `confirmed` while the
 * transport is out on the road. The honest status is `AuxStage`, composed from
 * both axes by `composeAuxStage()` inside `buildAuxRows`.
 */
export function AuxTripsReportTab({ dateFrom, dateTo }: AuxTripsReportTabProps) {
  const { t } = useI18n();
  const localeFmt = useLocaleFormat();
  const season = useSeason();

  const [search, setSearch] = useState('');
  const [stages, setStages] = useState<string[]>([]);
  const [details, setDetails] = useState<TripRequest | null>(null);

  // See the same note in TripsReportTab: an empty bound means "no bound".
  const from = dateFrom || season.window.dateFrom;
  const to = dateTo || season.window.dateTo;

  const filters = useMemo(() => {
    const f: Record<string, string> = { dateFrom: from, dateTo: to };
    if (search) f.search = search;
    return f;
  }, [from, to, search]);

  const query = useAllTripRequests(apiClient, filters);

  const allRows = useMemo(() => buildAuxRows(query.data?.rows ?? []), [query.data]);

  const rows = useMemo(
    () => (stages.length ? allRows.filter((r) => stages.includes(r.stage)) : allRows),
    [allRows, stages],
  );

  const stageOptions = useMemo(
    () => AUX_STAGE_ORDER.map((s) => ({ value: s, label: t(`tripRequests.stage.${s}`) })),
    [t],
  );

  const totals = useMemo(() => {
    let bales = 0;
    let completed = 0;
    let cancelled = 0;
    let pending = 0;
    for (const row of rows) {
      // Same predicate as the table's Cursă cell: a planned trip is inserted with
      // bale_count 0, so counting it before loading finished would invent zeros.
      if (row.request.tripLoadingCompletedAt) bales += Number(row.request.tripBaleCount ?? 0);
      if (row.stage === AuxStage.completed) completed++;
      if (row.stage === AuxStage.cancelled) cancelled++;
      if (row.stage === AuxStage.pending) pending++;
    }
    return { bales, completed, cancelled, pending };
  }, [rows]);

  const fmt = (n: number) => localeFmt.number.format(n);

  const handleExport = () => {
    exportCsv<AuxRow>(
      'aux-trips-report',
      [
        { header: t('tripRequests.colStatus'), value: (r) => t(`tripRequests.stage.${r.stage}`) },
        {
          header: t('tripRequests.colRequester'),
          value: (r) => r.request.companyName || r.request.requesterName,
        },
        { header: t('tripRequests.colTruck'), value: (r) => r.request.truckRegistrationPlate },
        { header: t('tripRequests.colDriver'), value: (r) => r.request.driverName },
        { header: t('tripRequests.colCrop'), value: (r) => r.request.cropType },
        { header: t('tripRequests.colPickup'), value: (r) => String(r.pickupSort ?? '') },
        { header: t('tripRequests.colDestination'), value: (r) => r.request.destinationLocality },
        {
          header: t('tripRequests.colNeededDate'),
          value: (r) => fmtDate(r.request.neededDate, localeFmt.tag),
        },
        { header: t('tripRequests.colTrip'), value: (r) => r.request.tripNumber },
        {
          header: t('tripRequests.bales'),
          value: (r) =>
            r.request.tripLoadingCompletedAt ? Number(r.request.tripBaleCount ?? 0) : '',
        },
      ],
      rows,
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-neutral-800">{t('reports.auxTrips.heading')}</h2>
        <ExportButton
          label={t('reports.common.exportCsv')}
          onClick={handleExport}
          disabled={rows.length === 0}
        />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="w-72 max-w-full">
          <SearchInput
            value={search}
            onChange={setSearch}
            placeholder={t('reports.auxTrips.searchPlaceholder')}
          />
        </div>
        <MultiSelectChips
          options={stageOptions}
          selected={stages}
          onChange={setStages}
          allLabel={t('trips.stageAll')}
          ariaLabel={t('tripRequests.colStatus')}
        />
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <KpiTile label={t('reports.auxTrips.kpiTotal')} value={fmt(rows.length)} />
        <KpiTile label={t('reports.auxTrips.kpiCompleted')} value={fmt(totals.completed)} />
        <KpiTile label={t('reports.auxTrips.kpiPending')} value={fmt(totals.pending)} />
        <KpiTile label={t('reports.auxTrips.kpiCancelled')} value={fmt(totals.cancelled)} />
        <KpiTile label={t('reports.auxTrips.kpiBales')} value={fmt(totals.bales)} />
      </div>

      {query.data?.truncated && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-800">
          {t('reports.common.capNotice', { count: String(allRows.length) })}
        </p>
      )}

      {query.isError ? (
        <div className="py-8 text-center text-sm text-red-500">{t('reports.common.error')}</div>
      ) : query.isLoading ? (
        <div className="py-8 text-center text-sm text-neutral-400">
          {t('reports.common.loading')}
        </div>
      ) : (
        // `readOnly` with no `onDelete` drops the actions column entirely — the
        // same path the transporter's own ledger takes.
        <AuxTripTable
          rows={rows}
          readOnly
          onRowClick={(row) => setDetails(row.request)}
          emptyMessage={t('reports.common.noData')}
          // Same defaults as the working ledger on /trips, so the two surfaces
          // showing the same table do not disagree about its order.
          defaultSortKey="neededDate"
          defaultSortDir="desc"
          tieBreakKey="requesterName"
        />
      )}

      {details && <RequestDetailsModal request={details} onClose={() => setDetails(null)} />}
    </div>
  );
}

function KpiTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-neutral-200 bg-white px-4 py-3">
      <p className="text-xs uppercase tracking-wide text-neutral-500">{label}</p>
      <p className="mt-1 text-2xl font-bold tabular-nums text-neutral-800">{value}</p>
    </div>
  );
}
