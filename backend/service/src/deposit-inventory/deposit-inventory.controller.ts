import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { DepositInventoryService } from './deposit-inventory.service';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.guard';
import { Roles } from '../auth/roles.guard';
import { UserRole } from '@strawboss/types';
import { SeasonsService } from '../seasons/seasons.service';
import { scopeOrgId } from '../common/org-scope';

@Controller('deposit-inventory')
export class DepositInventoryController {
  constructor(
    private readonly depositInventoryService: DepositInventoryService,
    private readonly seasons: SeasonsService,
  ) {}

  /**
   * Plan C — depot list scoped to the caller's org. The mobile (deposit) tab
   * uses this to pick the depot when the user manages more than one.
   */
  @Get('depots')
  @Roles(UserRole.admin, UserRole.dispatcher, UserRole.depot_manager, UserRole.driver)
  listDepots(@CurrentUser() user: RequestUser) {
    return this.depositInventoryService.listDepotsForOrg(scopeOrgId(user), user.id, user.role);
  }

  /**
   * Plan C — inventory + incoming trips for one depot.
   */
  @Get(':depotId')
  @Roles(UserRole.admin, UserRole.dispatcher, UserRole.depot_manager, UserRole.driver)
  async getInventory(
    // A non-UUID id used to reach the `::uuid` cast and answer 500 (F146).
    @Param('depotId', new ParseUUIDPipe()) depotId: string,
    @CurrentUser() user: RequestUser,
  ) {
    const orgId = scopeOrgId(user);
    await this.depositInventoryService.ensureUserCanAccessDepot(
      user.id,
      depotId,
      orgId,
      user.role,
    );
    // Deliberately the ACTIVE season, never a caller-supplied one: this is the
    // depot operator's working screen, not a report. The season selector is an
    // admin reporting affordance and must not be able to change what the person
    // standing in the depot sees.
    return this.depositInventoryService.getInventory(
      depotId,
      orgId,
      this.seasons.resolveYear(orgId, user.activeSeasonYear),
    );
  }
}
