import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { PinThrottleService } from './pin-throttle.service';
import { clientIpKeyOf } from '../common/http/client-ip-context';

/**
 * Applied to the public arrival-CMR routes (`GET`/`POST /public/cmr/:token`).
 *
 * Its predecessor, `/public/sign/:token`, shipped with ZERO throttling despite
 * being a bearer-token URL in a place access logs and referrers can see it.
 * This closes that gap using the exact mechanism the beneficiary PIN portal
 * already has, rather than inventing a second one.
 *
 * `PinThrottleService`'s two string keys (`orgSlug`, `beneficiarySlug`) are
 * opaque Redis-key components, not semantically tied to those names, so a
 * fixed namespace + the token slot in unchanged. The per-IP counter
 * (`pin:ip:<ip>`) ends up SHARED with the PIN portal by consequence — both are
 * anonymous public surfaces, and a combined per-IP request budget across them
 * is a reasonable default, not a bug.
 */
@Injectable()
export class TokenThrottleGuard implements CanActivate {
  private static readonly NAMESPACE = 'cmr-token';

  constructor(private readonly throttle: PinThrottleService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<{
      params?: Record<string, string>;
      ip?: string;
      socket?: { remoteAddress?: string };
    }>();
    const params = req.params ?? {};
    const ip = clientIpKeyOf(req);
    await this.throttle.assertAllowed(TokenThrottleGuard.NAMESPACE, params.token ?? '', ip);
    return true;
  }
}
