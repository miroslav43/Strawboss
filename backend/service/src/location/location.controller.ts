import { Controller, Post, Get, Param, Query, Body, HttpCode, HttpStatus } from '@nestjs/common';
import { LocationService } from './location.service';
import { Roles } from '../auth/roles.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.guard';
import type { LocationReportBatchDto, LocationReportDto } from '@strawboss/types';
import { UserRole } from '@strawboss/types';
import { scopeOrgId } from '../common/org-scope';

@Controller('location')
export class LocationController {
  constructor(private readonly locationService: LocationService) {}

  /**
   * POST /api/v1/location/report
   * Any authenticated operator (baler, loader, driver) sends their GPS position.
   * Only accepts positions for machines belonging to the caller's organization.
   */
  @Post('report')
  @HttpCode(HttpStatus.NO_CONTENT)
  async report(@Body() dto: LocationReportDto, @CurrentUser() user: RequestUser): Promise<void> {
    await this.locationService.reportLocation(dto, user.id, scopeOrgId(user));
  }

  /**
   * POST /api/v1/location/report/batch
   * Batch variant of `report`: 1–30 pings collected while the mobile device
   * was offline (outbox flush). Same guards as the single endpoint — any
   * authenticated operator, own-org machines only. See
   * LocationService.reportLocationBatch for how the per-request lookups
   * (assigned machine, org check, presence touch, geofence nudge) are hoisted
   * to run once per batch instead of once per item.
   */
  @Post('report/batch')
  @HttpCode(HttpStatus.NO_CONTENT)
  async reportBatch(
    @Body() dto: LocationReportBatchDto,
    @CurrentUser() user: RequestUser,
  ): Promise<void> {
    await this.locationService.reportLocationBatch(dto?.reports, user.id, scopeOrgId(user));
  }

  /**
   * GET /api/v1/location/machines
   * Admin/dispatcher: last known GPS position for every machine in the caller's organization
   * (the dispatcher is a first-class web role and works from this map — F110).
   */
  @Get('machines')
  @Roles(UserRole.admin, UserRole.dispatcher)
  getLastKnownPositions(@CurrentUser() user: RequestUser) {
    return this.locationService.getLastKnownPositions(scopeOrgId(user));
  }

  /**
   * GET /api/v1/location/related-machines
   * Any authenticated user: last known positions of machines that share
   * today's task assignments with the current user (e.g. a loader's trucks).
   */
  @Get('related-machines')
  getRelatedMachineLocations(@CurrentUser() user: RequestUser) {
    return this.locationService.getRelatedMachineLocations(user.id);
  }

  /**
   * GET /api/v1/location/machines/:machineId/route?from=...&to=...
   * Admin/dispatcher (Tracks, read-only): GPS route history for a specific machine within a time range,
   * scoped to the caller's organization.
   *
   * The track is noise-filtered and split into segments by default. Optional
   * `raw=1` returns every stored ping untouched (the UI's "raw data" switch, and
   * the way to audit what the filter removed); optional `maxAccuracyM` overrides
   * the accuracy ceiling. Both are clamped service-side.
   */
  @Get('machines/:machineId/route')
  @Roles(UserRole.admin, UserRole.dispatcher)
  getRouteHistory(
    @Param('machineId') machineId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @CurrentUser() user: RequestUser,
    @Query('raw') rawRaw?: string,
    @Query('maxAccuracyM') maxAccuracyMRaw?: string,
  ) {
    const maxAccuracyM = maxAccuracyMRaw ? Number(maxAccuracyMRaw) : undefined;
    return this.locationService.getRouteHistory(machineId, from, to, scopeOrgId(user), {
      raw: rawRaw === '1' || rawRaw === 'true',
      maxAccuracyM: Number.isFinite(maxAccuracyM) ? maxAccuracyM : undefined,
    });
  }

  /**
   * GET /api/v1/location/trucks-at-loader/:loaderMachineId
   * Loader/admin-only: returns trucks currently within proximity of the loader,
   * scoped to the caller's organization.
   * Optional `radiusM` (default 75) and `windowMinutes` (default 15) query params.
   */
  @Get('trucks-at-loader/:loaderMachineId')
  @Roles(UserRole.admin, UserRole.loader_operator)
  getTrucksAtLoader(
    @Param('loaderMachineId') loaderMachineId: string,
    @CurrentUser() user: RequestUser,
    @Query('radiusM') radiusMRaw?: string,
    @Query('windowMinutes') windowMinutesRaw?: string,
  ) {
    const radiusM = radiusMRaw ? Number(radiusMRaw) : undefined;
    const windowMinutes = windowMinutesRaw ? Number(windowMinutesRaw) : undefined;
    return this.locationService.getTrucksAtLoader(
      loaderMachineId,
      {
        radiusM: Number.isFinite(radiusM) ? radiusM : undefined,
        windowMinutes: Number.isFinite(windowMinutes) ? windowMinutes : undefined,
      },
      scopeOrgId(user),
    );
  }

  /**
   * GET /api/v1/location/loader-board/:loaderMachineId
   * Loader/admin-only: the loader's work board — trucks ASSIGNED to this loader
   * (trips.loader_id) with a here/on-the-way/loaded presence badge, plus trucks
   * merely within GPS proximity that are NOT assigned. Scoped to the caller's org.
   * Optional `radiusM` (default 75) and `windowMinutes` (default 15) query params.
   */
  @Get('loader-board/:loaderMachineId')
  @Roles(UserRole.admin, UserRole.loader_operator)
  getLoaderBoard(
    @Param('loaderMachineId') loaderMachineId: string,
    @CurrentUser() user: RequestUser,
    @Query('radiusM') radiusMRaw?: string,
    @Query('windowMinutes') windowMinutesRaw?: string,
  ) {
    const radiusM = radiusMRaw ? Number(radiusMRaw) : undefined;
    const windowMinutes = windowMinutesRaw ? Number(windowMinutesRaw) : undefined;
    return this.locationService.getLoaderBoard(
      loaderMachineId,
      {
        radiusM: Number.isFinite(radiusM) ? radiusM : undefined,
        windowMinutes: Number.isFinite(windowMinutes) ? windowMinutes : undefined,
      },
      scopeOrgId(user),
    );
  }

  /**
   * GET /api/v1/location/machines/:machineId/km-by-day?from=...&to=...
   * Admin/dispatcher: per-day kilometre totals for one machine (T18).
   */
  @Get('machines/:machineId/km-by-day')
  @Roles(UserRole.admin, UserRole.dispatcher)
  getKmByDay(
    @Param('machineId') machineId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.locationService.getKmByDay(machineId, from, to, scopeOrgId(user));
  }

  /**
   * GET /api/v1/location/loaders-near-truck/:truckMachineId
   * Driver/admin-only: loaders currently within proximity of the truck,
   * scoped to the caller's organization. Mirror of trucks-at-loader.
   * Optional `radiusM` (default 75) and `windowMinutes` (default 15) query params.
   */
  @Get('loaders-near-truck/:truckMachineId')
  @Roles(UserRole.admin, UserRole.driver)
  getLoadersNearTruck(
    @Param('truckMachineId') truckMachineId: string,
    @CurrentUser() user: RequestUser,
    @Query('radiusM') radiusMRaw?: string,
    @Query('windowMinutes') windowMinutesRaw?: string,
  ) {
    const radiusM = radiusMRaw ? Number(radiusMRaw) : undefined;
    const windowMinutes = windowMinutesRaw ? Number(windowMinutesRaw) : undefined;
    return this.locationService.getLoadersNearTruck(
      truckMachineId,
      {
        radiusM: Number.isFinite(radiusM) ? radiusM : undefined,
        windowMinutes: Number.isFinite(windowMinutes) ? windowMinutes : undefined,
      },
      scopeOrgId(user),
    );
  }

  /**
   * GET /api/v1/location/machine/:machineId/last
   * Driver/admin-only: last known position of one machine if it reported GPS
   * within `windowMinutes` (default 30), scoped to the caller's organization.
   * Returns the position or null. Used by the driver trip screen to navigate to
   * the trip's loader when "live", falling back to the loading field otherwise.
   */
  @Get('machine/:machineId/last')
  @Roles(UserRole.admin, UserRole.driver)
  getMachineLastLocation(
    @Param('machineId') machineId: string,
    @CurrentUser() user: RequestUser,
    @Query('windowMinutes') windowMinutesRaw?: string,
  ) {
    const w = windowMinutesRaw ? Number(windowMinutesRaw) : undefined;
    return this.locationService.getMachineLastLocation(
      machineId,
      Number.isFinite(w) ? (w as number) : 30,
      scopeOrgId(user),
    );
  }
}
