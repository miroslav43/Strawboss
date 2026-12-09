import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { promises as fsp } from 'node:fs';
import type { Logger } from 'winston';
import { WINSTON_MODULE_NEST_PROVIDER, WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { AppModule } from './app.module';
import { registerHttpLogging } from './common/http/http-logging';
import { RedisRateLimiter } from './common/rate-limit/redis-rate-limiter';
import { registerRateLimitHooks } from './common/rate-limit/rate-limit.hook';
import { resolveUploadsRoot } from './uploads/uploads.service';
import { registerUploadsGate } from './uploads/uploads-gate';
import { configureUploadsSigning, loadUploadsSigningConfig } from './uploads/uploads-signing';

/** An integer env var, or `fallback` when unset/invalid/below `min`. `0` is allowed when `min` is 0. */
function intEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

/**
 * Fastify's `trustProxy`: how many proxy hops to believe when reading the client
 * address from X-Forwarded-For. Default 1 (nginx). `TRUSTED_PROXY` overrides it with
 * a hop count (`2`) or a comma-separated list of addresses/CIDRs (`10.0.1.0/24`) —
 * the lever for pinning the trusted peer to nginx's address on the overlay once that
 * address is known. A bare default CIDR such as 10.0.0.0/8 is NOT used: the overlay
 * itself lives inside it, so it would trust the same peers as `1` while breaking the
 * moment the overlay subnet is not in that range.
 */
function trustProxySetting(): number | string[] {
  const raw = process.env.TRUSTED_PROXY?.trim();
  if (!raw) return 1;
  if (/^\d+$/.test(raw)) return Number(raw);
  const list = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return list.length > 0 ? list : 1;
}

async function bootstrap() {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      // Exactly one proxy in front (nginx). With 1 trusted hop `request.ip` is the
      // address nginx saw instead of nginx's own overlay address (10.0.1.x) — the
      // logs, the rate limiter and the audit trail all key on it. nginx APPENDS to
      // X-Forwarded-For, so for traffic that comes THROUGH nginx a client-forged
      // prefix never reaches the position read.
      // Limit of this model (same trust as the old X-Real-IP guards, not a
      // regression): `1` trusts whatever peer connects directly, so another container
      // on the strawboss-net overlay that talks to strawboss-backend:3001 itself can
      // choose its own `request.ip` and slip past the per-IP limits. Public traffic
      // cannot do that (only nginx publishes a port). To close it, set TRUSTED_PROXY to
      // nginx's overlay address/CIDR once pinned (see trustProxySetting).
      trustProxy: trustProxySetting(),
      // Node's server.requestTimeout: the longest the server will wait to RECEIVE a
      // whole request (it is not a handler deadline — a handler that hangs after the
      // body arrived keeps running past nginx's 504; F05 stays PARTIAL until a global
      // handler-timeout interceptor is added and tested on one endpoint first). Set
      // just under nginx's 60 s proxy_read_timeout so a stalled client connection is
      // dropped by us rather than idling until nginx gives up; nginx buffers request
      // bodies, so even a 250 MB APK reaches the backend at LAN speed. 0 disables;
      // env overrides.
      requestTimeout: intEnv('HTTP_REQUEST_TIMEOUT_MS', 55_000, 0),
      // Idle keep-alive sockets (loopback healthchecks, direct admin->backend calls).
      // Fastify's own default, made explicit; stays above any upstream keep-alive.
      keepAliveTimeout: intEnv('HTTP_KEEPALIVE_TIMEOUT_MS', 72_000, 1_000),
    }),
    { bufferLogs: true },
  );
  app.useLogger(app.get(WINSTON_MODULE_NEST_PROVIDER));
  app.setGlobalPrefix('api/v1');
  const winston = app.get<Logger>(WINSTON_MODULE_PROVIDER);

  // The NestJS Fastify adapter exposes the underlying instance with
  // `FastifyTypeProvider` (no default). @fastify/multipart and @fastify/static
  // are typed against the default provider (`FastifyTypeProviderDefault`), so
  // `register()` sees a structural mismatch even though the runtime behavior
  // is identical. `any` here is a pragmatic escape hatch — Fastify itself
  // guards against duplicate registration and invalid options.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fastify = app.getHttpAdapter().getInstance() as any;

  // Multipart for receipt uploads. 3 MB is plenty for a compressed WebP photo
  // (mobile targets ~100-200 KB); anything larger is almost certainly wrong.
  await fastify.register(fastifyMultipart, {
    limits: { fileSize: 3 * 1024 * 1024, files: 1 },
  });

  // Hook order is load-bearing and they must all be added BEFORE the static
  // plugin below is registered (it inherits the hooks present at that moment):
  //   1. request id + http log (onResponse/onRequestAbort) — sees EVERYTHING that
  //      follows, including throttled and signature-rejected requests;
  //   2. rate limits — before routing and before AuthGuard;
  //   3. the uploads signature gate.
  registerHttpLogging(fastify, winston);
  if (process.env.RATE_LIMIT_DISABLED === 'true') {
    // Emergency lever (one env flip + redeploy) if a budget ever throttles legitimate
    // traffic; the limiter is otherwise always on and fails open on its own.
    winston.warn('Rate limiting is DISABLED by RATE_LIMIT_DISABLED=true', { context: 'RateLimit' });
  } else {
    registerRateLimitHooks(fastify, app.get(RedisRateLimiter), winston);
  }

  // Serve uploaded receipts over HTTP. Mounted under `/uploads/` on the
  // underlying Fastify instance, which becomes `/api/v1/uploads/...` because
  // NestJS applies the global prefix for controller routes but @fastify/static
  // lives outside Nest routing — so we set the prefix explicitly to match.
  const configService = app.get(ConfigService);
  const uploadsRoot = resolveUploadsRoot(configService);
  await fsp.mkdir(uploadsRoot, { recursive: true });

  // The static route below lives OUTSIDE NestJS routing, so the AuthGuard never
  // runs for it. Gate it with an HMAC signature instead: every upload URL is
  // signed at response egress (UploadUrlSigningInterceptor) and verified here on
  // each GET/HEAD, on the DECODED path (see uploads-gate.ts) so an encoded prefix
  // cannot slip past. Unsigned / expired / tampered requests get 401.
  const uploadsSigning = loadUploadsSigningConfig(
    (key) => configService.get<string>(key),
    (message) => winston.warn(message, { context: 'UploadsSigning' }),
  );
  configureUploadsSigning(uploadsSigning);
  registerUploadsGate(fastify, uploadsSigning.verifyKeys);

  await fastify.register(fastifyStatic, {
    root: uploadsRoot,
    prefix: '/api/v1/uploads/',
    decorateReply: false,
  });

  const corsOrigins = ['https://nortiauno.com', 'https://www.nortiauno.com'];
  if (process.env.NODE_ENV !== 'production') {
    corsOrigins.push('http://localhost:3000', 'http://127.0.0.1:3000');
  }
  // Production Docker images still use NODE_ENV=production. If you run admin at
  // http://localhost:3000 against this API (e.g. ./strawboss.sh production), add:
  // CORS_EXTRA_ORIGINS=http://localhost:3000,http://127.0.0.1:3000
  const extraOrigins =
    process.env.CORS_EXTRA_ORIGINS?.split(',')
      .map((s) => s.trim())
      .filter(Boolean) ?? [];
  for (const o of extraOrigins) {
    if (!corsOrigins.includes(o)) corsOrigins.push(o);
  }

  app.enableCors({
    origin: corsOrigins,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
    credentials: true,
  });
  // Graceful shutdown: drain in-flight HTTP requests and let BullMQ workers
  // finish their active jobs before exit. Required for zero-downtime Swarm
  // rolling updates — on SIGTERM the outgoing replica must close cleanly instead
  // of dropping requests. enableShutdownHooks() is also what fires Nest's
  // onModuleDestroy lifecycle (which closes the BullMQ workers), so it must be
  // enabled for the SIGTERM/SIGINT path below to actually drain jobs.
  app.enableShutdownHooks();
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.get(WINSTON_MODULE_NEST_PROVIDER).log(`Received ${signal}, shutting down gracefully…`);
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  const port = process.env.PORT ?? 3001;
  await app.listen(port, '0.0.0.0');
  app.get(WINSTON_MODULE_NEST_PROVIDER).log(`StrawBoss backend listening on ${port}`);
}
bootstrap();
