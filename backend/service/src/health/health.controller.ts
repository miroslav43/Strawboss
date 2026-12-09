import { Controller, Get, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Public } from '../auth/auth.guard';
import { HealthService, type LiveReport } from './health.service';

@Controller('health')
export class HealthController {
  constructor(private readonly health: HealthService) {}

  /**
   * Cheap static check: the process is up and routing. Safe to hit as often as you
   * like (nginx, uptime monitors). Does NOT prove the request path works — that is
   * `/health/live`.
   */
  @Public()
  @Get()
  check() {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }

  /**
   * The Swarm healthcheck (docker-stack.yml). 200 while the process can serve an
   * authenticated request and its event loop is not blocked; 503 otherwise, which
   * makes Swarm replace the replica. See HealthService for exactly what is and is
   * not part of that decision (the database deliberately is not — so neither is an
   * in-flight request that is merely waiting on the database: a pooler outage would
   * then restart both replicas in a loop).
   *
   * DEPLOY WIRING: this route is only effective once docker-stack.yml's backend
   * healthcheck points at it (`http://127.0.0.1:3001/api/v1/health/live`, today it
   * still calls the static `/api/v1/health`).
   */
  @Public()
  @Get('live')
  async live(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const report = await this.health.live();
    if (!report.healthy) void reply.code(503);
    // The detail (reasons, loop lag, probe timings) is for the Swarm healthcheck and
    // operators on the box; through nginx an anonymous caller only gets the verdict.
    const socketAddr = req.raw.socket?.remoteAddress;
    const loopback =
      socketAddr === '127.0.0.1' || socketAddr === '::1' || socketAddr === '::ffff:127.0.0.1';
    return loopback
      ? this.shape(report)
      : { status: report.healthy ? 'ok' : 'unhealthy', timestamp: new Date().toISOString() };
  }

  /**
   * Target of the loopback self-probe: a route that REQUIRES authentication and
   * does nothing else, so a request with a deliberately invalid token is rejected
   * (401) by AuthGuard before reaching this handler. Not @Public on purpose — the
   * whole point is to drive the guard.
   */
  @Get('auth-probe')
  authProbe() {
    return { ok: true };
  }

  private shape(report: LiveReport) {
    return {
      status: report.healthy ? 'ok' : 'unhealthy',
      timestamp: new Date().toISOString(),
      uptimeSec: report.uptimeSec,
      eventLoopLagMs: report.eventLoopLagMs,
      authProbe: report.authProbe
        ? {
            status: report.authProbe.status,
            durationMs: report.authProbe.durationMs,
            ...(report.authProbe.degraded ? { degraded: report.authProbe.degraded } : {}),
          }
        : null,
      ...(report.healthy ? {} : { reasons: report.reasons }),
    };
  }
}
