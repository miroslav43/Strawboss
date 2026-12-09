import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  Inject,
} from '@nestjs/common';
import type { Logger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { Observable, tap } from 'rxjs';
import { AuditService } from './audit.service';
import { clientIpOf } from '../common/http/client-ip';

/** HTTP methods considered mutations. */
const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Interceptor that automatically logs mutations (POST, PUT, PATCH, DELETE)
 * to the audit_logs table.
 */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly auditService: AuditService,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: Logger,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest();
    const method: string = request.method;

    if (!MUTATION_METHODS.has(method)) {
      return next.handle();
    }

    const route: string = request.url ?? request.routerPath ?? '';
    const user = request.user as
      | { id: string; email: string; role: string }
      | undefined;
    const userId = user?.id ?? null;
    // The one client-address source (request.ip under trustProxy — see
    // common/http/client-ip.ts). The raw X-Forwarded-For fallback is gone: its first
    // hop is client-controlled.
    const clientIp = clientIpOf(request as { ip?: string; socket?: { remoteAddress?: string } });
    const ipAddress: string | null = clientIp === 'unknown' ? null : clientIp;

    // Derive table name from the route (first path segment after /api or /)
    const segments = route.replace(/^\/api\//, '/').split('/').filter(Boolean);
    const tableName = segments[0] ?? 'unknown';

    return next.handle().pipe(
      tap((responseBody) => {
        // Fire and forget — do not block the response
        const newValues =
          responseBody && typeof responseBody === 'object'
            ? (responseBody as Record<string, unknown>)
            : null;

        const operation = this.methodToOperation(method);

        void this.auditService
          .log(tableName, '', operation, null, newValues, userId, null, ipAddress)
          .catch((err: unknown) => {
            this.winston.error('AuditInterceptor failed to persist audit row', {
              context: 'AuditInterceptor',
              err:
                err instanceof Error
                  ? { message: err.message, stack: err.stack }
                  : err,
            });
          });
      }),
    );
  }

  private methodToOperation(method: string): string {
    switch (method) {
      case 'POST':
        return 'insert';
      case 'PUT':
      case 'PATCH':
        return 'update';
      case 'DELETE':
        return 'delete';
      default:
        return 'unknown';
    }
  }
}
