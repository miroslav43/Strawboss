import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Put,
  Query,
} from '@nestjs/common';
import { ParcelDailyStatusService } from './parcel-daily-status.service';
import { Roles } from '../auth/roles.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.guard';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import { upsertParcelDailyStatusSchema } from '@strawboss/validation';
import type { UserRole } from '@strawboss/types';
import { RequireFeature } from '../features/require-feature.decorator';
import { requireOrgId, scopeOrgId } from '../common/org-scope';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CALENDAR_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A real `YYYY-MM-DD` calendar day or a 400 (F146). A malformed or impossible
 * date (`2026-02-31`) used to reach the `::date` cast and surface as a 500 with
 * a Postgres error in the log.
 */
function parseDay(value: string | undefined, name: string): string {
  const v = value?.trim();
  if (!v || !CALENDAR_DAY_RE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) {
    throw new BadRequestException(`${name} must be a YYYY-MM-DD date`);
  }
  // Date.parse rolls 2026-02-31 into March; compare the round trip.
  if (new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) {
    throw new BadRequestException(`${name} must be a valid calendar date`);
  }
  return v;
}

@Controller('parcel-daily-status')
export class ParcelDailyStatusController {
  constructor(
    private readonly parcelDailyStatusService: ParcelDailyStatusService,
  ) {}

  @Get()
  listByDate(
    @CurrentUser() user: RequestUser,
    @Query('date') date: string,
  ) {
    return this.parcelDailyStatusService.listByDate(parseDay(date, 'date'), scopeOrgId(user));
  }

  @Put()
  @RequireFeature('bales.parcel_daily_status')
  @Roles('admin' as UserRole, 'dispatcher' as UserRole)
  upsert(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(upsertParcelDailyStatusSchema))
    dto: { parcelId: string; statusDate: string; isDone: boolean; notes?: string | null },
  ) {
    return this.parcelDailyStatusService.upsert(requireOrgId(user), dto);
  }

  @Delete()
  @RequireFeature('bales.parcel_daily_status')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Roles('admin' as UserRole, 'dispatcher' as UserRole)
  async remove(
    @CurrentUser() user: RequestUser,
    @Query('parcelId') parcelId?: string,
    @Query('date') date?: string,
  ) {
    if (!parcelId?.trim() || !date?.trim()) {
      throw new BadRequestException('parcelId and date query parameters are required');
    }
    if (!UUID_RE.test(parcelId.trim())) {
      throw new BadRequestException('parcelId must be a UUID');
    }
    await this.parcelDailyStatusService.removeForDate(
      parcelId.trim(),
      parseDay(date, 'date'),
      requireOrgId(user),
    );
  }
}
