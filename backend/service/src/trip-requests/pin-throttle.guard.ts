import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { PinThrottleService } from './pin-throttle.service';
import { clientIpKeyOf } from '../common/http/client-ip-context';

/**
 * Applied to the public beneficiary PIN routes (verify + submit). Rejects with 429
 * when the beneficiary is locked out or the caller's IP is over its request cap,
 * before the handler ever reads the PIN.
 */
@Injectable()
export class PinThrottleGuard implements CanActivate {
  constructor(private readonly throttle: PinThrottleService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<{
      params?: Record<string, string>;
      ip?: string;
      socket?: { remoteAddress?: string };
    }>();
    const params = req.params ?? {};
    // Same address source as the rate-limit hook and the http log (request.ip under
    // trustProxy), as a per-IP counter key.
    const ip = clientIpKeyOf(req);
    await this.throttle.assertAllowed(params.slug ?? '', params.beneficiarySlug ?? '', ip);
    return true;
  }
}
