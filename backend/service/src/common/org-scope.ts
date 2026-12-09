import { ForbiddenException } from '@nestjs/common';
import { UserRole } from '@strawboss/types';

/** The two fields of `RequestUser` the org scope is decided on. */
interface OrgScopedUser {
  organizationId: string | null;
  role: string;
}

/**
 * The organization a request may read or write — FAIL CLOSED (F27).
 *
 * Plenty of services build their org filter as `orgId !== null ? "AND org = $1" : ""`,
 * i.e. they read a NULL org as "every organization". That is correct for exactly
 * one caller, a super_admin acting across tenants, and a data leak for anybody
 * else: a non-super_admin whose `organization_id` is NULL (a mis-provisioned
 * account — there are none today, and nothing but convention stops one) would
 * silently get the whole platform. So the decision is made here, once, at the
 * controller boundary, instead of being re-derived (and sometimes forgotten) in
 * every service:
 *
 *   - a user with an organization -> that organization;
 *   - a super_admin               -> `null` (cross-org by design);
 *   - anyone else                 -> 403.
 *
 * Use it wherever a controller hands `user.organizationId` to a service that
 * accepts `string | null`. Controllers whose service takes a plain `string`
 * (the transporter / seasons / cmr-scans `requireOrg`) are already strict and
 * keep their own helper.
 */
export function scopeOrgId(user: OrgScopedUser): string | null {
  if (user.organizationId) return user.organizationId;
  if (user.role === UserRole.super_admin) return null;
  throw new ForbiddenException('No organization');
}

/**
 * Same, for the routes a super_admin can never reach (`@Roles(admin, dispatcher)`
 * and friends): there is no legitimate "all organizations" caller at all, so a
 * missing organization is always an error and the service gets a plain `string`.
 */
export function requireOrgId(user: OrgScopedUser): string {
  if (!user.organizationId) throw new ForbiddenException('No organization');
  return user.organizationId;
}
