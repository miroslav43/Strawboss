import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
} from '@nestjs/common';
import { AlertsService } from './alerts.service';
import { Roles } from '../auth/roles.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { UserRole } from '@strawboss/types';
import type { RequestUser } from '../auth/auth.guard';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import { createAlertSchema } from '@strawboss/validation';
import { RequireFeature } from '../features/require-feature.decorator';

@Controller('alerts')
export class AlertsController {
  constructor(private readonly alertsService: AlertsService) {}

  @Post()
  @RequireFeature('analytics.alerts')
  @Roles('admin' as UserRole)
  create(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(createAlertSchema)) dto: { category: string; severity?: string; title: string; description: string; machineId?: string | null },
  ) {
    return this.alertsService.create(user.organizationId, dto);
  }

  // F111: both reads are limited to the roles that actually have an alerts screen
  // (admin web: admin + dispatcher). They were open to every authenticated role — a
  // driver or loader could pull the whole org's alert feed, and the unbounded
  // `unacknowledged` list (538 rows / 165 days old and growing) was fetched by the
  // TopBar on every dashboard load.
  @Get()
  @Roles('admin' as UserRole, 'dispatcher' as UserRole, 'super_admin' as UserRole)
  list(
    @CurrentUser() user: RequestUser,
    @Query('category') category?: string,
    @Query('severity') severity?: string,
    @Query('isAcknowledged') isAcknowledged?: string,
    @Query('limit') limit?: string,
  ) {
    return this.alertsService.list(user.organizationId, {
      category,
      severity,
      isAcknowledged,
      limit: limit === undefined ? undefined : Number(limit),
    });
  }

  @Get('unacknowledged')
  @Roles('admin' as UserRole, 'dispatcher' as UserRole, 'super_admin' as UserRole)
  listUnacknowledged(@CurrentUser() user: RequestUser, @Query('limit') limit?: string) {
    return this.alertsService.listUnacknowledged(
      user.organizationId,
      limit === undefined ? undefined : Number(limit),
    );
  }

  @Patch(':id/acknowledge')
  @RequireFeature('analytics.alerts')
  @Roles('admin' as UserRole, 'dispatcher' as UserRole)
  acknowledge(
    @Param('id') id: string,
    @CurrentUser() user: RequestUser,
  ) {
    return this.alertsService.acknowledge(id, user.id, user.organizationId);
  }
}
