import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { sql } from 'drizzle-orm';
import type { Logger as WinstonLogger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { DrizzleProvider } from '../database/drizzle.provider';
import type { User, Locale } from '@strawboss/types';
import { USER_TOUCH_THROTTLE_MS } from '@strawboss/types';
import {
  DeadlineExceededError,
  SUPABASE_AUTH_CALL_DEADLINE_MS,
  withDeadline,
} from '../auth/jwks-fetch';
import { PIN_PATTERN, pinToAuthPassword, validateNewPin } from '../auth/pin-password';
import { CredentialThrottleService } from './credential-throttle.service';
import { deadlineFetch } from '../common/http/fetch-with-deadline';

/** Shortest password accepted for an account that signs in with a real password. */
const MIN_REAL_PASSWORD_LENGTH = 8;

/** The 503 for "Supabase Auth did not give us an answer" (timeout, network, 5xx). */
function authProviderUnavailable(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    error: 'Service Unavailable',
    code: 'AUTH_PROVIDER_UNAVAILABLE',
    message: 'Serviciul de autentificare nu este disponibil momentan. Încearcă din nou.',
  });
}

@Injectable()
export class ProfileService {
  private readonly logger = new Logger(ProfileService.name);
  private readonly supabase: SupabaseClient;

  /** Throttle window for `touchLastSeen` writes, per user, per replica (SSOT). */
  private static readonly TOUCH_THROTTLE_MS = USER_TOUCH_THROTTLE_MS;
  /** Last time (Date.now()) we actually wrote presence for a user, keyed by userId. */
  private readonly lastTouchMs = new Map<string, number>();
  /** device_uuid -> last-bound userId, so re-binding an unchanged pair is a no-op. */
  private readonly boundDevice = new Map<string, string>();

  constructor(
    private readonly drizzleProvider: DrizzleProvider,
    private readonly configService: ConfigService,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: WinstonLogger,
    private readonly credentialThrottle: CredentialThrottleService,
  ) {
    this.supabase = createClient(
      configService.get<string>('SUPABASE_URL')!,
      configService.get<string>('SUPABASE_SERVICE_ROLE_KEY')!,
      {
        auth: { autoRefreshToken: false, persistSession: false },
        // F06: Auth admin calls abort at the deadline instead of holding a socket.
        global: { fetch: deadlineFetch(SUPABASE_AUTH_CALL_DEADLINE_MS) },
      },
    );
  }

  async findByUserId(userId: string): Promise<User> {
    const result = await this.drizzleProvider.db.execute(sql`
      SELECT
        u.id, u.email, u.phone, u.full_name AS "fullName",
        u.role, u.is_active AS "isActive", u.locale,
        u.avatar_url AS "avatarUrl",
        u.signature_specimen_url AS "signatureSpecimenUrl",
        u.last_login_at AS "lastLoginAt",
        u.last_seen_at AS "lastSeenAt",
        u.assigned_machine_id AS "assignedMachineId",
        u.assigned_delivery_destination_id AS "assignedDeliveryDestinationId",
        u.notification_prefs AS "notificationPrefs",
        u.organization_id AS "organizationId",
        o.slug AS "organizationSlug",
        u.created_at AS "createdAt", u.updated_at AS "updatedAt",
        u.deleted_at AS "deletedAt"
      FROM users u
      LEFT JOIN organizations o
        ON o.id = u.organization_id AND o.deleted_at IS NULL
      WHERE u.id = ${userId}::uuid AND u.deleted_at IS NULL
      LIMIT 1
    `);
    const rows = result as unknown as User[];
    if (!rows.length) {
      throw new NotFoundException('User profile not found');
    }
    return rows[0];
  }

  /**
   * Plan C — bump `users.last_seen_at` to NOW() and roll the user's session
   * history in `user_sessions`. Called by POST /profile/heartbeat (mobile, ~30 s).
   *
   * The two writes are intentionally NOT atomic. The `last_seen_at` bump powers
   * the admin "online now" presence dot and is the critical path — it must
   * succeed even if the secondary session-history roll fails. (Coupling them in
   * one statement once let a missing `user_sessions_user_started_unique`
   * constraint make every heartbeat 500 and roll the bump back too, freezing
   * presence org-wide. Keeping them independent prevents that recurring.)
   *
   * Session semantics (Plan A T4 — connected-hours report):
   *   - gap to last `ended_at` ≤ 2 min → extend the current session (UPDATE).
   *   - gap > 2 min                    → open a new session (INSERT).
   *
   * Restricted to mobile-app roles (operators). Admin/super_admin sessions from
   * the browser are intentionally not tracked.
   */
  async touchLastSeen(userId: string): Promise<void> {
    // Write diet: this is called from BOTH the 30s heartbeat AND every GPS
    // location report (~4.4x/min/phone). Throttle actual DB writes to once
    // per TOUCH_THROTTLE_MS per user per replica. Safe because the
    // user_sessions roll below only extends the current session when the gap
    // since its last `ended_at` is <= INTERVAL '2 minutes' — worst case
    // (TOUCH_THROTTLE_MS on this replica right after a write on the other)
    // is ~2 x 45s = 90s between writes for the same user, still comfortably
    // under that 2-minute window. The admin "online now" presence-dot window
    // is being widened to 180s in this same release to match.
    const now = Date.now();
    const last = this.lastTouchMs.get(userId);
    if (last !== undefined && now - last < ProfileService.TOUCH_THROTTLE_MS) {
      return;
    }
    // Bound the map: simpler than an LRU and correct here — it repopulates
    // within seconds from the next heartbeat/location report per active user.
    if (this.lastTouchMs.size > 10_000) {
      this.lastTouchMs.clear();
    }
    this.lastTouchMs.set(userId, now);

    // Critical path: presence "online now" dot. Never gate this on the
    // secondary session-history write below.
    await this.drizzleProvider.db.execute(sql`
      UPDATE users SET last_seen_at = NOW()
       WHERE id = ${userId}::uuid AND deleted_at IS NULL
    `);

    // Best-effort: roll the user's connected-session history for the
    // "connected hours" report. Any failure here is logged and swallowed so a
    // heartbeat never 500s — presence has already been updated above.
    try {
      await this.drizzleProvider.db.execute(sql`
        WITH me AS (
          SELECT id, organization_id, role
            FROM users
           WHERE id = ${userId}::uuid AND deleted_at IS NULL
        ),
        latest AS (
          SELECT id, ended_at
            FROM user_sessions
           WHERE user_id = ${userId}::uuid
           ORDER BY started_at DESC
           LIMIT 1
        ),
        extend AS (
          UPDATE user_sessions us
             SET ended_at = NOW()
            FROM latest, me
           WHERE us.id = latest.id
             AND me.organization_id IS NOT NULL
             AND me.role IN ('baler_operator', 'loader_operator', 'driver', 'geofence_maker', 'depot_manager')
             AND NOW() - latest.ended_at <= INTERVAL '2 minutes'
          RETURNING us.id
        )
        INSERT INTO user_sessions (user_id, organization_id, started_at, ended_at)
        SELECT me.id, me.organization_id, NOW(), NOW()
          FROM me
         WHERE me.organization_id IS NOT NULL
           AND me.role IN ('baler_operator', 'loader_operator', 'driver', 'geofence_maker', 'depot_manager')
           AND NOT EXISTS (SELECT 1 FROM extend)
        ON CONFLICT (user_id, started_at) DO NOTHING
      `);
    } catch (err) {
      this.logger.warn(
        `user_sessions roll failed for ${userId} (presence still updated): ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  /**
   * Bind a device to the operator currently logged into it — the secure source
   * for the super-admin fleet "connected user" display. Called from the
   * AUTHENTICATED heartbeat, so `userId` is the guard-verified JWT subject and
   * therefore unspoofable (unlike a value sent on the public check-in). The
   * device is identified by its own SecureStore UUID; a caller can only ever bind
   * a device to *their own* verified id, so the worst case is cosmetic.
   */
  async bindDeviceToUser(deviceUuid: string, userId: string): Promise<void> {
    // Binding only changes on re-login, so skip the UPDATE when the last
    // (deviceUuid -> userId) pair we wrote is unchanged.
    if (this.boundDevice.get(deviceUuid) === userId) {
      return;
    }
    await this.drizzleProvider.db.execute(sql`
      UPDATE devices
         SET last_user_id = ${userId}::uuid, updated_at = NOW()
       WHERE device_uuid = ${deviceUuid} AND deleted_at IS NULL
    `);
    this.boundDevice.set(deviceUuid, userId);
  }

  async updateProfile(
    userId: string,
    dto: {
      fullName?: string;
      phone?: string | null;
      locale?: Locale;
      notificationPrefs?: Record<string, boolean>;
      avatarUrl?: string | null;
      signatureSpecimenUrl?: string | null;
    },
  ): Promise<User> {
    await this.findByUserId(userId);

    const sets: ReturnType<typeof sql>[] = [sql`updated_at = NOW()`];

    if (dto.fullName !== undefined) {
      sets.push(sql`full_name = ${dto.fullName}`);
    }
    if (dto.phone !== undefined) {
      sets.push(sql`phone = ${dto.phone}`);
    }
    if (dto.locale !== undefined) {
      sets.push(sql`locale = ${dto.locale}`);
    }
    if (dto.notificationPrefs !== undefined) {
      sets.push(sql`notification_prefs = ${JSON.stringify(dto.notificationPrefs)}::jsonb`);
    }
    if (dto.avatarUrl !== undefined) {
      sets.push(sql`avatar_url = ${dto.avatarUrl}`);
    }
    if (dto.signatureSpecimenUrl !== undefined) {
      sets.push(sql`signature_specimen_url = ${dto.signatureSpecimenUrl}`);
    }

    const setClause = sql.join(sets, sql`, `);
    await this.drizzleProvider.db.execute(sql`
      UPDATE users SET ${setClause}
      WHERE id = ${userId}::uuid AND deleted_at IS NULL
    `);

    return this.findByUserId(userId);
  }

  /**
   * Change the caller's credential.
   *
   * What "password" means depends on the account, and getting that wrong is
   * what made this endpoint unusable for most of the fleet (F115):
   *
   *  - Accounts created from the admin console sign in with username + PIN. Their
   *    Supabase Auth password is `sb_<PIN>` (see `pinToAuthPassword`), so the
   *    "current password" the user types is their 4-digit PIN, and changing it
   *    means choosing a new PIN (1000-9999, not a trivially guessable one) —
   *    stored in `users.pin` (what the admin sees) AND as the new Auth password,
   *    kept in step.
   *  - Accounts with a real password (legacy / super_admin) keep the plain flow.
   *    Their `users.pin` no longer opens anything, so it is cleared rather than
   *    left to show the admin a credential that does not work.
   *
   * Which kind this account is cannot be read from a column (every account has a
   * `users.pin`, including ones whose Auth password was changed to something
   * else), so it is established the only reliable way: by signing in with the
   * credential the user supplied. A 4-digit `currentPassword` is tried as a PIN;
   * anything else as a real password.
   *
   * The check of the CURRENT credential is an oracle (9000 PINs), so it is
   * rate-limited per user — see `CredentialThrottleService`.
   *
   * Every failure is explicit — a stable `code` plus a message the UI can show —
   * and the caller's other sessions are left alone (only the temporary
   * verification session this method opens is revoked).
   */
  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    // Before any lookup or Auth call, RESERVE one attempt atomically: a user who
    // has used up the window's allowance gets a 429 that costs nothing, and
    // parallel guesses cannot all slip in under the limit before any is counted.
    await this.credentialThrottle.reserveAttempt(userId);

    const emailRows = (await this.drizzleProvider.db.execute(sql`
      SELECT email FROM users WHERE id = ${userId}::uuid AND deleted_at IS NULL LIMIT 1
    `)) as unknown as { email: string }[];
    if (!emailRows.length) {
      throw new NotFoundException('User profile not found');
    }
    const email = emailRows[0].email;

    const mode: 'pin' | 'password' = PIN_PATTERN.test(currentPassword) ? 'pin' : 'password';
    const currentAuthPassword =
      mode === 'pin' ? pinToAuthPassword(currentPassword) : currentPassword;
    if (!(await this.verifyAuthPassword(email, currentAuthPassword))) {
      // The attempt was already counted by reserveAttempt().
      throw new BadRequestException({
        error: 'Bad Request',
        code: 'CURRENT_PASSWORD_INCORRECT',
        message:
          mode === 'pin'
            ? 'PIN-ul curent este incorect.'
            : 'Parola curentă este incorectă. Dacă te autentifici cu un PIN, introdu PIN-ul curent de 4 cifre.',
      });
    }
    await this.credentialThrottle.recordSuccess(userId);

    if (mode === 'password') {
      if (newPassword.length < MIN_REAL_PASSWORD_LENGTH) {
        throw new BadRequestException({
          error: 'Bad Request',
          code: 'PASSWORD_TOO_SHORT',
          message: `Parola nouă trebuie să aibă cel puțin ${MIN_REAL_PASSWORD_LENGTH} caractere.`,
        });
      }
      await this.setAuthPassword(userId, newPassword);
      // This account now signs in with a real password: whatever sits in
      // `users.pin` (a PIN the admin can see, `GET .../pin` can reveal, and
      // `AdminUsersService.updateUser` would "restore" as `sb_<pin>`) is stale.
      await this.writeUsersOrRevertAuth(
        userId,
        currentAuthPassword,
        {
          code: 'PASSWORD_SYNC_FAILED',
          message: 'Parola nu a putut fi schimbată. Parola veche rămâne valabilă.',
        },
        () =>
          this.drizzleProvider.db.execute(sql`
          UPDATE users SET pin = NULL, updated_at = NOW()
          WHERE id = ${userId}::uuid AND deleted_at IS NULL AND pin IS NOT NULL
        `),
      );
      this.winston.log('flow', 'Password changed', {
        context: 'ProfileService',
        userId,
        kind: 'password',
      });
      return;
    }

    // PIN account. Same shape as a PIN the system would issue (1000-9999), and
    // not one an attacker tries first: the PIN stays four digits by decision, so
    // this is what keeps it from being a 20-guess credential.
    const verdict = validateNewPin(newPassword);
    if (verdict === 'invalid') {
      throw new BadRequestException({
        error: 'Bad Request',
        code: 'INVALID_PIN',
        message:
          'Contul tău se autentifică cu PIN: noul PIN trebuie să aibă exact 4 cifre (1000-9999).',
      });
    }
    if (newPassword === currentPassword) {
      throw new BadRequestException({
        error: 'Bad Request',
        code: 'PIN_UNCHANGED',
        message: 'Noul PIN trebuie să fie diferit de cel curent.',
      });
    }
    if (verdict === 'weak') {
      throw new BadRequestException({
        error: 'Bad Request',
        code: 'WEAK_PIN',
        message:
          'PIN-ul ales este prea ușor de ghicit (cifre identice, șir de cifre consecutive, repetiție sau PIN foarte comun). Alege altul.',
      });
    }

    // Auth first, then `users`. Auth is what the user actually signs in with, so
    // if the process dies between the two, they still hold a working credential
    // (the one they just chose) and only the PIN the admin can see is stale — the
    // reverse order would leave them with a PIN that no longer opens anything.
    await this.setAuthPassword(userId, pinToAuthPassword(newPassword));
    await this.writeUsersOrRevertAuth(
      userId,
      currentAuthPassword,
      {
        code: 'PIN_SYNC_FAILED',
        message: 'PIN-ul nu a putut fi salvat. PIN-ul vechi rămâne valabil.',
      },
      () =>
        this.drizzleProvider.db.execute(sql`
        UPDATE users SET pin = ${newPassword}, updated_at = NOW()
        WHERE id = ${userId}::uuid AND deleted_at IS NULL
      `),
    );

    this.winston.log('flow', 'PIN changed', { context: 'ProfileService', userId, kind: 'pin' });
  }

  /**
   * The second half of a credential change: Auth already holds the new password,
   * `write` brings `users` in line. If it throws, put the previous password back
   * in Auth so both stores agree again and answer with an explicit 500 (the old
   * credential stays valid). A failed revert is the one case that leaves them out
   * of step, so it is logged at error level with the user id.
   */
  private async writeUsersOrRevertAuth(
    userId: string,
    previousAuthPassword: string,
    failure: { code: string; message: string },
    write: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await write();
    } catch (err) {
      try {
        const { error } = await withDeadline(
          this.supabase.auth.admin.updateUserById(userId, { password: previousAuthPassword }),
          SUPABASE_AUTH_CALL_DEADLINE_MS,
          'auth.admin.updateUserById (revert)',
        );
        if (error) throw new Error(error.message);
      } catch (revertErr) {
        this.winston.error(
          'Credential change: users update failed AND Auth revert failed — out of sync',
          {
            context: 'ProfileService',
            userId,
            code: failure.code,
            error: revertErr instanceof Error ? revertErr.message : String(revertErr),
          },
        );
      }
      this.logger.error(
        `Credential change rolled back for ${userId} (${failure.code}): ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new InternalServerErrorException({
        error: 'Internal Server Error',
        code: failure.code,
        message: failure.message,
      });
    }
  }

  /**
   * Is `password` the account's current Supabase Auth password? Answered by
   * actually signing in with the public anon key, exactly as a login would.
   *
   * `true`/`false` only for a definite answer. Anything that is not one (the
   * service timed out, is rate-limiting, is down) is thrown as an explicit error
   * — never folded into `false`, which would tell a user with the right PIN that
   * it was wrong.
   */
  private async verifyAuthPassword(email: string, password: string): Promise<boolean> {
    const url = this.configService.getOrThrow<string>('SUPABASE_URL');
    // `SUPABASE_ANON_KEY` is the backend's own name for it; the `NEXT_PUBLIC_`
    // one is what the Next.js build uses and what older deployments only have.
    const anonKey =
      this.configService.get<string>('SUPABASE_ANON_KEY') ||
      this.configService.get<string>('NEXT_PUBLIC_SUPABASE_ANON_KEY');
    if (!anonKey) {
      this.logger.error('Neither SUPABASE_ANON_KEY nor NEXT_PUBLIC_SUPABASE_ANON_KEY is set');
      throw new ServiceUnavailableException({
        error: 'Service Unavailable',
        code: 'ANON_KEY_NOT_CONFIGURED',
        message: 'Schimbarea parolei nu este disponibilă: serverul nu este configurat complet.',
      });
    }

    const client = createClient(url, anonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
      global: { fetch: deadlineFetch(SUPABASE_AUTH_CALL_DEADLINE_MS) },
    });

    let result: Awaited<ReturnType<typeof client.auth.signInWithPassword>>;
    try {
      result = await withDeadline(
        client.auth.signInWithPassword({ email, password }),
        SUPABASE_AUTH_CALL_DEADLINE_MS,
        'auth.signInWithPassword',
      );
    } catch (err) {
      if (err instanceof DeadlineExceededError) throw authProviderUnavailable();
      throw err;
    }

    const { error } = result;
    if (!error) {
      // Revoke ONLY the verification session just opened. `scope: 'local'` is
      // the point: supabase-js's default (`global`) would sign the user out of
      // every device, this request's own session included.
      void client.auth.signOut({ scope: 'local' }).catch(() => undefined);
      return true;
    }
    if (error.status === 429) {
      throw new HttpException(
        {
          error: 'Too Many Requests',
          code: 'AUTH_RATE_LIMITED',
          message: 'Prea multe încercări. Așteaptă puțin și încearcă din nou.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (error.status === 400 || error.status === 401 || error.status === 422) return false;
    this.logger.warn(`Password verification inconclusive: ${error.name}/${error.status}`);
    throw authProviderUnavailable();
  }

  /** Set the Auth password through the admin API; failures become explicit errors. */
  private async setAuthPassword(userId: string, password: string): Promise<void> {
    let result: Awaited<ReturnType<SupabaseClient['auth']['admin']['updateUserById']>>;
    try {
      result = await withDeadline(
        this.supabase.auth.admin.updateUserById(userId, { password }),
        SUPABASE_AUTH_CALL_DEADLINE_MS,
        'auth.admin.updateUserById',
      );
    } catch (err) {
      if (err instanceof DeadlineExceededError) throw authProviderUnavailable();
      throw err;
    }
    const { error } = result;
    if (!error) return;

    // 4xx: Auth rejected the password itself (weak/too long) — the user can fix
    // that, so say so. Anything else is Auth being unwell.
    if (typeof error.status === 'number' && error.status >= 400 && error.status < 500) {
      throw new BadRequestException({
        error: 'Bad Request',
        code: 'PASSWORD_REJECTED',
        message: error.message || 'Parola nouă a fost respinsă.',
      });
    }
    this.logger.error(`Auth password update failed for ${userId}: ${error.message}`);
    throw authProviderUnavailable();
  }
}
