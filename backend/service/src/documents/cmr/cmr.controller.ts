import { Controller, Post, Param, ParseUUIDPipe } from '@nestjs/common';
import { Roles } from '../../auth/roles.guard';
import { CurrentUser } from '../../auth/current-user.decorator';
import type { UserRole } from '@strawboss/types';
import type { RequestUser } from '../../auth/auth.guard';
import { CmrService } from './cmr.service';
import { RequireFeature } from '../../features/require-feature.decorator';
import { requireOrgId } from '../../common/org-scope';

@Controller('trips')
export class CmrController {
  constructor(private readonly cmrService: CmrService) {}

  @Post(':tripId/generate-cmr')
  @RequireFeature('documents.cmr_generate')
  @Roles('admin' as UserRole, 'dispatcher' as UserRole)
  generateCmr(
    // A non-UUID id used to reach the `::uuid` cast and answer 500 (F153).
    @Param('tripId', new ParseUUIDPipe()) tripId: string,
    @CurrentUser() user: RequestUser,
  ) {
    // `requireOrgId`, not `user.organizationId`: generateCmr treats a null org as
    // "no tenant filter", so a user with no organization must be refused here
    // rather than be allowed to render ANY trip's CMR (F27).
    return this.cmrService.generateCmr(tripId, requireOrgId(user));
  }
}
