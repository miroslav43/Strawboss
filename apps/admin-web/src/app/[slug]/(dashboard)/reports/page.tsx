'use client';
export const dynamic = 'force-dynamic';

import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import {} from 'lucide-react';
import {
  useFarmReports,
  useDepotReports,
  useReportTimeline,
  useCostReport,
  useBaleProductionStats,
} from '@strawboss/api';
import type { FarmReport, DepotReport, ReportTimelinePoint, CostReport } from '@strawboss/types';
import { PageHeader } from '@/components/layout/PageHeader';
import { ReportFilters } from '@/components/features/reports/ReportFilters';
import { ReportKpiRow } from '@/components/features/reports/ReportKpiRow';
import { FarmReportTab } from '@/components/features/reports/FarmReportTab';
import { FieldReportTab } from '@/components/features/reports/FieldReportTab';
import { DepotReportTab } from '@/components/features/reports/DepotReportTab';
import { TripsReportTab } from '@/components/features/reports/TripsReportTab';
import { AuxTripsReportTab } from '@/components/features/reports/AuxTripsReportTab';
import { RankingsTab } from '@/components/features/reports/RankingsTab';
import { KmPerTruckTab } from '@/components/features/reports/KmPerTruckTab';
import { KmPerOperatorTab } from '@/components/features/reports/KmPerOperatorTab';
import { MachineProductionTab } from '@/components/features/reports/MachineProductionTab';
import { ConnectedHoursTab } from '@/components/features/reports/ConnectedHoursTab';
import { CostBreakdownChart } from '@/components/features/reports/CostBreakdownChart';
import { OperatorProductionChart } from '@/components/features/reports/OperatorProductionChart';
import type { OperatorProductionRow } from '@/components/features/reports/OperatorProductionChart';
import { DataTable, type Column } from '@/components/shared/DataTable';
import { exportCsv } from '@/lib/csv';
import { apiClient } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useI18n } from '@/lib/i18n';
import { useLocaleFormat } from '@/lib/use-locale-format';
import { useSeason, useSeasonParam } from '@/lib/season';
import { useFeatures } from '@/hooks/useFeatures';
import { useIsDispatcher } from '@/hooks/useIsDispatcher';
import { ExportButton } from '@/components/shared/ExportButton';
import type { FeatureKey } from '@strawboss/types';

type Tab =
  | 'farms'
  | 'fields'
  | 'depots'
  | 'tripsReport'
  | 'auxTripsReport'
  | 'rankings'
  | 'costs'
  | 'operators'
  | 'machineProduction'
  | 'kmPerTruck'
  | 'kmPerOperator'
  | 'connectedHours';

/**
 * `feature` marks the tabs a flag owns. `machineProduction` and `kmPerTruck`
 * are deliberately NOT under `analytics.report_operators`: they are per-machine
 * and per-truck, and that flag exists for organizations that must not track
 * individual people.
 */
const TABS: { id: Tab; labelKey: string; feature?: FeatureKey; dispatcherOnly?: boolean }[] = [
  { id: 'farms', labelKey: 'reports.tabs.farms' },
  { id: 'fields', labelKey: 'reports.tabs.fields' },
  { id: 'depots', labelKey: 'reports.tabs.depots' },
  // The two ledgers sit together, right after the stock report they feed.
  // `aux.requests` already exists in the registry: an organization without the
  // auxiliary module has no aux transports to report on.
  { id: 'tripsReport', labelKey: 'reports.tabs.tripsReport' },
  {
    id: 'auxTripsReport',
    labelKey: 'reports.tabs.auxTripsReport',
    feature: 'aux.requests',
    dispatcherOnly: true,
  },
  { id: 'rankings', labelKey: 'reports.tabs.rankings' },
  { id: 'costs', labelKey: 'reports.tabs.costs', feature: 'costs.report' },
  { id: 'operators', labelKey: 'reports.tabs.operators', feature: 'analytics.report_operators' },
  { id: 'machineProduction', labelKey: 'reports.tabs.machineProduction' },
  { id: 'kmPerTruck', labelKey: 'reports.tabs.kmPerTruck' },
  {
    id: 'kmPerOperator',
    labelKey: 'reports.tabs.kmPerOperator',
    feature: 'analytics.report_operators',
  },
  {
    id: 'connectedHours',
    labelKey: 'reports.tabs.connectedHours',
    feature: 'analytics.report_operators',
  },
];

interface CostRow extends Record<string, unknown> {
  entityId: string;
  entityName: string;
  entityType: string;
  fuelCost: number;
  consumableCost: number;
  totalCost: number;
}

interface OperatorRow extends Record<string, unknown> {
  operatorId: string;
  operatorName: string;
  parcelCount: number;
  totalBales: number;
  sessionCount: number;
  avgPerSession: number;
}

export default function ReportsPage() {
  const { t } = useI18n();
  const fmt = useLocaleFormat();
  const [tab, setTab] = useState<Tab>('farms');
  const { isEnabled, ready } = useFeatures();
  const { isDispatcher } = useIsDispatcher();

  /*
   * `ready` matters here: useFeatures is fail-open while the profile loads, so
   * without it the strip would render every tab and then visibly reflow.
   */
  const visibleTabs = useMemo(
    () =>
      ready
        ? TABS.filter(
            (x) =>
              (!x.feature || isEnabled(x.feature)) &&
              // `GET /trip-requests` is @Roles(admin, dispatcher) while the rest
              // of this page is not. Hiding the tab means the query is never
              // fired at all, rather than painting a red 403 panel — the same
              // reasoning as the aux section on /trips.
              (!x.dispatcherOnly || isDispatcher),
          )
        : TABS,
    [ready, isEnabled, isDispatcher],
  );

  // The panels are separate `{tab === 'x' && ...}` blocks, not driven by the
  // array, so a tab that disappears while selected would leave its panel
  // rendered with nothing highlighted. Fall back to the first visible one.
  useEffect(() => {
    if (ready && !visibleTabs.some((x) => x.id === tab)) {
      setTab(visibleTabs[0]?.id ?? 'farms');
    }
  }, [ready, visibleTabs, tab]);
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const season = useSeason();

  /*
   * Four tabs — machine production, km per truck, km per operator, connected
   * hours — take ONLY dateFrom/dateTo and default to "the last 7 or 30 days of
   * today". Their endpoints have no `season` parameter at all (required from/to,
   * capped at 90 or 366 days), so the selector cannot reach them through the
   * query string; the only way to season-scope them is to move the date inputs.
   *
   * Without this, picking 2026 left those tabs showing 2027 data underneath a
   * banner announcing historical figures — the exact confusion the banner
   * exists to prevent.
   *
   * Only on a NON-active season, and only while the admin has not typed their
   * own dates: the everyday view keeps its familiar "recent" defaults.
   */
  const seasonWindowRef = useRef(season.window);
  useEffect(() => {
    const previous = seasonWindowRef.current;
    seasonWindowRef.current = season.window;
    if (previous.dateFrom === season.window.dateFrom) return;
    if (season.isActiveSeason) {
      setDateFrom('');
      setDateTo('');
    } else {
      setDateFrom(season.window.dateFrom);
      setDateTo(season.window.dateTo);
    }
  }, [season.window, season.isActiveSeason]);
  const [connectedHoursGroupBy, setConnectedHoursGroupBy] = useState<'day' | 'week' | 'month'>(
    'day',
  );

  // The season rides in the filter object, so it lands in BOTH the query string
  // and the TanStack query key. Without it in the key, switching seasons would
  // serve the previous season's cached numbers under the new heading.
  //
  // `useSeasonParam` returns {} for the active season on purpose: omitting the
  // parameter lets the backend resolve it, including the case where the
  // organization has never closed a season and must not be filtered at all.
  const seasonParam = useSeasonParam();
  const filters: Record<string, string> = { ...seasonParam };
  if (dateFrom) filters.dateFrom = dateFrom;
  if (dateTo) filters.dateTo = dateTo;
  const hasFilters = Object.keys(filters).length > 0;
  const activeFilters = hasFilters ? filters : undefined;

  // W17: each query only runs when its tab is active (or when farms/depots/rankings share data)
  const isFarmsOrRankings = tab === 'farms' || tab === 'rankings';
  const isDepotsOrRankings = tab === 'depots' || tab === 'rankings';

  const farmQuery = useFarmReports(apiClient, activeFilters, {
    enabled: isFarmsOrRankings || tab === 'fields',
  });
  const depotQuery = useDepotReports(apiClient, activeFilters, {
    enabled: isDepotsOrRankings,
  });
  const timelineQuery = useReportTimeline(apiClient, activeFilters, {
    enabled: tab === 'farms',
  });
  const costQuery = useCostReport(apiClient, activeFilters, {
    enabled: tab === 'costs',
  });
  const operatorStatsQuery = useBaleProductionStats(
    apiClient,
    {
      ...(hasFilters ? filters : {}),
      groupBy: 'operator',
    },
    { enabled: tab === 'operators' },
  );

  const farms: FarmReport[] = farmQuery.data ?? [];
  const depots: DepotReport[] = depotQuery.data ?? [];
  const timeline: ReportTimelinePoint[] = timelineQuery.data ?? [];
  const costs: CostReport[] = costQuery.data ?? [];
  const operatorStatsRaw: OperatorProductionRow[] = (operatorStatsQuery.data ??
    []) as OperatorProductionRow[];

  // KPI summary — computed client-side from the farm + depot reports.
  const totalProduced = farms.reduce((s, f) => s + f.produced, 0);
  const totalLoaded = farms.reduce((s, f) => s + f.loaded, 0);
  const totalDelivered = farms.reduce((s, f) => s + f.delivered, 0);
  const totalDepotStock = depots.reduce((s, d) => s + d.totalStock, 0);
  const lossPercentage =
    totalProduced > 0 ? ((totalProduced - totalDelivered) / totalProduced) * 100 : 0;

  const costRows: CostRow[] = costs.map((c) => ({ ...c }) as CostRow);
  const operatorRows: OperatorRow[] = operatorStatsRaw.map((o) => {
    const totalBales = Number(o.totalBales) || 0;
    const sessionCount = Number(o.sessionCount) || 0;
    return {
      operatorId: String(o.operatorId ?? ''),
      operatorName: String(o.operatorName ?? 'N/A'),
      parcelCount: Number(o.parcelCount) || 0,
      totalBales,
      sessionCount,
      avgPerSession: sessionCount > 0 ? totalBales / sessionCount : 0,
    };
  });

  const costColumns: Column<CostRow>[] = [
    {
      key: 'entityName',
      header: t('reports.costs.entity'),
      sortable: true,
      render: (row) => <span className="font-medium text-neutral-800">{row.entityName}</span>,
    },
    {
      key: 'entityType',
      header: t('reports.costs.type'),
      render: (row) => (
        <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-xs text-neutral-500">
          {String(row.entityType)}
        </span>
      ),
    },
    {
      key: 'fuelCost',
      header: t('reports.costs.fuelCost'),
      sortable: true,
      render: (row) => fmt.number.format(row.fuelCost),
    },
    {
      key: 'consumableCost',
      header: t('reports.costs.consumableCost'),
      sortable: true,
      render: (row) => fmt.number.format(row.consumableCost),
    },
    {
      key: 'totalCost',
      header: t('reports.costs.total'),
      sortable: true,
      render: (row) => (
        <span className="font-semibold text-neutral-800">{fmt.number.format(row.totalCost)}</span>
      ),
    },
  ];

  const operatorColumns: Column<OperatorRow>[] = [
    {
      key: 'operatorName',
      header: t('reports.operators.operator'),
      sortable: true,
      render: (row) => <span className="font-medium text-neutral-800">{row.operatorName}</span>,
    },
    {
      key: 'parcelCount',
      header: t('reports.operators.parcels'),
      sortable: true,
    },
    {
      key: 'totalBales',
      header: t('reports.operators.totalBales'),
      sortable: true,
    },
    {
      key: 'sessionCount',
      header: t('reports.operators.sessions'),
      sortable: true,
    },
    {
      key: 'avgPerSession',
      header: t('reports.operators.avgPerSession'),
      sortable: true,
      render: (row) => (
        <span className="text-sm font-medium text-neutral-700">
          {Number.isFinite(row.avgPerSession) ? row.avgPerSession.toFixed(1) : '--'}
        </span>
      ),
    },
  ];

  const handleExportCosts = () => {
    exportCsv<CostRow>(
      'costs-report',
      [
        { header: t('reports.costs.entity'), value: (r) => r.entityName },
        { header: t('reports.costs.type'), value: (r) => r.entityType },
        { header: t('reports.costs.fuelCost'), value: (r) => r.fuelCost },
        {
          header: t('reports.costs.consumableCost'),
          value: (r) => r.consumableCost,
        },
        { header: t('reports.costs.total'), value: (r) => r.totalCost },
      ],
      costRows,
    );
  };

  const handleExportOperators = () => {
    exportCsv<OperatorRow>(
      'operators-report',
      [
        {
          header: t('reports.operators.operator'),
          value: (r) => r.operatorName,
        },
        {
          header: t('reports.operators.parcels'),
          value: (r) => r.parcelCount,
        },
        {
          header: t('reports.operators.totalBales'),
          value: (r) => r.totalBales,
        },
        {
          header: t('reports.operators.sessions'),
          value: (r) => r.sessionCount,
        },
        {
          header: t('reports.operators.avgPerSession'),
          value: (r) => r.avgPerSession.toFixed(1),
        },
      ],
      operatorRows,
    );
  };

  const handleExportPdf = useCallback(() => {
    window.print();
  }, []);

  const periodLabel =
    dateFrom || dateTo ? `${dateFrom || '…'} – ${dateTo || '…'}` : new Date().toLocaleDateString();

  return (
    <div>
      {/* ── Print-only report layout ───────────────────────────────────────
          Visible only when window.print() is called. The main UI is hidden
          via @media print in globals.css (print:hidden on the dashboard shell).
      ──────────────────────────────────────────────────────────────────── */}
      <div className="hidden print:block print:text-black">
        <div className="mb-6 border-b pb-4">
          <h1 className="text-2xl font-bold">StrawBoss — {t('reports.title')}</h1>
          <p className="mt-1 text-sm text-neutral-500">{periodLabel}</p>
        </div>

        {/* KPI summary */}
        <div className="mb-6 grid grid-cols-5 gap-4">
          {[
            { label: t('reports.kpi.produced'), value: totalProduced },
            { label: t('reports.kpi.loaded'), value: totalLoaded },
            { label: t('reports.kpi.delivered'), value: totalDelivered },
            { label: t('reports.kpi.depotStock'), value: totalDepotStock },
            { label: t('reports.kpi.loss'), value: `${lossPercentage.toFixed(1)}%` },
          ].map(({ label, value }) => (
            <div key={label} className="rounded border p-3 text-center">
              <p className="text-xl font-bold">{value}</p>
              <p className="text-xs text-neutral-500">{label}</p>
            </div>
          ))}
        </div>

        {/* Farms table */}
        {farms.length > 0 && (
          <div className="mb-6">
            <h2 className="mb-2 text-base font-semibold">{t('reports.farms.heading')}</h2>
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b bg-neutral-50">
                  <th className="px-2 py-1 text-left">{t('reports.farms.farm')}</th>
                  <th className="px-2 py-1 text-right">{t('reports.farms.produced')}</th>
                  <th className="px-2 py-1 text-right">{t('reports.farms.loaded')}</th>
                  <th className="px-2 py-1 text-right">{t('reports.farms.delivered')}</th>
                  <th className="px-2 py-1 text-right">{t('reports.farms.loss')}</th>
                </tr>
              </thead>
              <tbody>
                {farms.map((f) => {
                  const loss =
                    f.produced > 0
                      ? (((f.produced - f.delivered) / f.produced) * 100).toFixed(1)
                      : '0.0';
                  return (
                    <tr key={f.farmId ?? f.farmName} className="border-b">
                      <td className="px-2 py-1 font-medium">{f.farmName}</td>
                      <td className="px-2 py-1 text-right">{f.produced}</td>
                      <td className="px-2 py-1 text-right">{f.loaded}</td>
                      <td className="px-2 py-1 text-right">{f.delivered}</td>
                      <td className="px-2 py-1 text-right">{loss}%</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Depots table */}
        {depots.length > 0 && (
          <div className="mb-6">
            <h2 className="mb-2 text-base font-semibold">{t('reports.depots.heading')}</h2>
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b bg-neutral-50">
                  <th className="px-2 py-1 text-left">{t('reports.depots.depot')}</th>
                  <th className="px-2 py-1 text-right">{t('reports.depots.totalStock')}</th>
                  <th className="px-2 py-1 text-right">{t('reports.depots.receivedInPeriod')}</th>
                  <th className="px-2 py-1 text-right">{t('reports.depots.arrivingNow')}</th>
                </tr>
              </thead>
              <tbody>
                {depots.map((d) => (
                  <tr key={d.depotId} className="border-b">
                    <td className="px-2 py-1 font-medium">{d.depotName}</td>
                    <td className="px-2 py-1 text-right">{d.totalStock}</td>
                    <td className="px-2 py-1 text-right">{d.receivedInPeriod}</td>
                    <td className="px-2 py-1 text-right">{d.arrivingNow}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <p className="mt-8 text-xs text-neutral-400">
          {t('reports.title')} · {new Date().toLocaleString()}
        </p>
      </div>

      {/* ── Screen-only UI (hidden on print) ───────────────────────────── */}
      <div className="print:hidden">
        <PageHeader
          title={t('reports.title')}
          actions={
            <ExportButton
              variant="pdf"
              label={t('reports.common.exportPdf')}
              onClick={handleExportPdf}
            />
          }
        />

        {/* Filters */}
        <div className="mb-6">
          <ReportFilters
            dateFrom={dateFrom}
            dateTo={dateTo}
            onDateFromChange={setDateFrom}
            onDateToChange={setDateTo}
          />
        </div>

        {/* KPI summary */}
        <div className="mb-6">
          <ReportKpiRow
            produced={totalProduced}
            loaded={totalLoaded}
            delivered={totalDelivered}
            depotStock={totalDepotStock}
            lossPercentage={lossPercentage}
          />
        </div>

        {/* Tab selector */}
        <div className="mb-6 flex flex-wrap gap-1 rounded-lg bg-neutral-100 p-1">
          {visibleTabs.map((tabDef) => (
            <button
              key={tabDef.id}
              onClick={() => setTab(tabDef.id)}
              className={cn(
                'rounded-md px-4 py-2 text-sm font-medium transition-colors',
                tab === tabDef.id
                  ? 'bg-white text-neutral-800 shadow-sm'
                  : 'text-neutral-500 hover:text-neutral-700',
              )}
            >
              {t(tabDef.labelKey)}
            </button>
          ))}
        </div>

        {/* Content */}
        {tab === 'farms' && (
          <FarmReportTab
            farms={farms}
            timeline={timeline}
            isLoading={farmQuery.isLoading || timelineQuery.isLoading}
            isError={farmQuery.isError || timelineQuery.isError}
          />
        )}

        {tab === 'fields' && (
          <FieldReportTab
            farms={farms}
            isLoading={farmQuery.isLoading}
            isError={farmQuery.isError}
          />
        )}

        {tab === 'depots' && (
          <DepotReportTab
            depots={depots}
            isLoading={depotQuery.isLoading}
            isError={depotQuery.isError}
          />
        )}

        {tab === 'tripsReport' && <TripsReportTab dateFrom={dateFrom} dateTo={dateTo} />}

        {tab === 'auxTripsReport' && <AuxTripsReportTab dateFrom={dateFrom} dateTo={dateTo} />}

        {tab === 'rankings' && (
          <RankingsTab
            farms={farms}
            depots={depots}
            isLoading={farmQuery.isLoading || depotQuery.isLoading}
            isError={farmQuery.isError || depotQuery.isError}
          />
        )}

        {tab === 'costs' && (
          <div className="space-y-6">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-semibold text-neutral-800">
                {t('reports.costs.heading')}
              </h2>
              <ExportButton
                label={t('reports.common.exportCsv')}
                onClick={handleExportCosts}
                disabled={costRows.length === 0}
              />
            </div>
            {costQuery.isLoading ? (
              <div className="py-8 text-center text-sm text-neutral-400">
                {t('reports.common.loading')}
              </div>
            ) : costQuery.isError ? (
              <div className="py-8 text-center text-sm text-red-500">
                {t('reports.common.error')}
              </div>
            ) : (
              <>
                <CostBreakdownChart data={costs} />
                <DataTable<CostRow>
                  columns={costColumns}
                  data={costRows}
                  keyExtractor={(row) => row.entityId}
                />
              </>
            )}
          </div>
        )}

        {tab === 'machineProduction' && (
          <MachineProductionTab dateFrom={dateFrom} dateTo={dateTo} />
        )}

        {tab === 'kmPerTruck' && <KmPerTruckTab dateFrom={dateFrom} dateTo={dateTo} />}

        {tab === 'kmPerOperator' && <KmPerOperatorTab dateFrom={dateFrom} dateTo={dateTo} />}

        {tab === 'connectedHours' && (
          <ConnectedHoursTab
            dateFrom={dateFrom}
            dateTo={dateTo}
            groupBy={connectedHoursGroupBy}
            onChangeGroupBy={setConnectedHoursGroupBy}
          />
        )}

        {tab === 'operators' && (
          <div className="space-y-6">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-semibold text-neutral-800">
                {t('reports.operators.heading')}
              </h2>
              <ExportButton
                label={t('reports.common.exportCsv')}
                onClick={handleExportOperators}
                disabled={operatorRows.length === 0}
              />
            </div>
            {operatorStatsQuery.isLoading ? (
              <div className="py-8 text-center text-sm text-neutral-400">
                {t('reports.common.loading')}
              </div>
            ) : operatorStatsQuery.isError ? (
              <div className="py-8 text-center text-sm text-red-500">
                {t('reports.common.error')}
              </div>
            ) : (
              <>
                <OperatorProductionChart data={operatorStatsRaw} />
                <DataTable<OperatorRow>
                  columns={operatorColumns}
                  data={operatorRows}
                  keyExtractor={(row) => row.operatorId}
                />
              </>
            )}
          </div>
        )}
      </div>
      {/* end print:hidden */}
    </div>
  );
}
