import { z } from 'zod';

export const envSchema = z.object({
  PORT: z.coerce.number().default(3001),
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  SUPABASE_JWT_SECRET: z.string().min(1),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(1),
  STRAWBOSS_TRUCK_IDLE_THRESHOLD_MIN: z.coerce.number().int().positive().default(30),
  // Outbound email (Resend). Optional — without the key, email falls back to log-only.
  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM: z.string().optional(),
  // No-key OSM helpers for the confirmation-email route map + distance.
  OSRM_BASE_URL: z.string().default('https://router.project-osrm.org'),
  // Yandex static maps (no key, Latin labels). The old openstreetmap.de host was
  // discontinued and no longer resolves, so route-map images shipped broken.
  STATICMAP_BASE_URL: z.string().default('https://static-maps.yandex.ru/1.x'),
  // Platform hardening (B2) — documentation only, intentionally NOT validated here
  // (every one is optional and read straight from process.env / ConfigService):
  //   UPLOADS_SIGNING_KEY               dedicated HMAC key for /api/v1/uploads signed URLs
  //                                     (>= 32 random chars). Unset = fall back to
  //                                     SUPABASE_JWT_SECRET, with a boot warning.
  //   UPLOADS_SIGNING_KEY_VERIFY_ONLY   'true' = step 1 of the rollout: the dedicated key is
  //                                     already ACCEPTED, but the JWT secret still SIGNS. Deploy
  //                                     this first, then remove the flag (step 2) — switching in
  //                                     one rolling update gives a few minutes of 401 on images
  //                                     (a replica on the old config cannot verify the new key).
  //   UPLOADS_ACCEPT_LEGACY_SIGNATURES  'false' stops verifying links signed with the JWT
  //                                     secret (set it ~8 days after UPLOADS_SIGNING_KEY).
  //   TRUSTED_PROXY (1)                 Fastify trustProxy: hop count, or comma-separated
  //                                     addresses/CIDRs of the proxy (nginx on the overlay).
  //   DB_STATEMENT_TIMEOUT_MS           when set, sends statement_timeout (+ lock_timeout
  //                                     DB_LOCK_TIMEOUT_MS=10000, idle_in_transaction
  //                                     DB_IDLE_IN_TX_TIMEOUT_MS=60000) as connection
  //                                     startup parameters. Unset = nothing sent. Verify the
  //                                     Supabase pooler accepts them before enabling.
  //   HTTP_REQUEST_TIMEOUT_MS (55000)   Node server.requestTimeout; 0 disables.
  //   DB_WATCHDOG_ENABLED               'true' runs the 5-min Supabase DB-host watchdog
  //                                     (ops/db-host-watchdog.processor.ts). Set in
  //                                     docker-stack.yml only — dev shares .env and the DB.
  //   OPS_ALERT_EMAIL                   comma-separated recipients of the watchdog's alert
  //                                     email (needs RESEND_API_KEY + RESEND_FROM).
  //   HTTP_KEEPALIVE_TIMEOUT_MS (72000) idle keep-alive socket timeout.
  //   RATE_LIMIT_DISABLED ('true')      turns the Redis throttle (common/rate-limit) off.
  //   HEALTH_AUTH_PROBE ('on')          'off' disables the loopback auth probe of /health/live.
  //   HEALTH_AUTH_PROBE_TIMEOUT_MS (3000), HEALTH_EVENT_LOOP_LAG_MS (5000)
  //                                     thresholds of GET /api/v1/health/live.
  // Meteo module — documentation only, intentionally NOT validated here. Both
  // vars live in docker-stack.yml and must NOT be set in .env (dev and prod share
  // .env and the prod DB): METEO_JOBS_ENABLED ('true' enables the meteo BullMQ
  // jobs, default off) and OPEN_METEO_BASE_URL (self-hosted instance; the client
  // refuses *.open-meteo.com). OPEN_METEO_ARCHIVE_BASE_URL (ERA5 climate, empty =
  // off) follows the same rules. All are read straight from process.env.
});

export type EnvConfig = z.infer<typeof envSchema>;
