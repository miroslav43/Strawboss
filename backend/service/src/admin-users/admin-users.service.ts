import { randomInt } from 'node:crypto';
import {
  Inject,
  Injectable,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  InternalServerErrorException,
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Logger as WinstonLogger } from 'winston';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { DrizzleProvider } from '../database/drizzle.provider';
import type { User, UserRole, FeatureKey, Locale } from '@strawboss/types';
import { MachineType, FEATURES, DEFAULT_LOCALE } from '@strawboss/types';
import { FeaturesService } from '../features/features.service';
import {
  DeadlineExceededError,
  SUPABASE_AUTH_CALL_DEADLINE_MS,
  SUPABASE_AUTH_TX_CALL_DEADLINE_MS,
  withDeadline,
} from '../auth/jwks-fetch';
import { PIN_PATTERN, pinToAuthPassword } from '../auth/pin-password';
import { deadlineFetch } from '../common/http/fetch-with-deadline';

/** Anything a transaction or the root db handle can run SQL through. */
type SqlExecutor = Pick<PostgresJsDatabase, 'execute'>;

/** The slice of Supabase's admin `updateUserById` attributes this service writes. */
interface AuthUserPatch {
  password?: string;
  app_metadata?: { role: string };
}

/**
 * What `updateUser` has done to Supabase Auth so far, so a failed commit can undo it.
 * `patch` is what was (or, after a timeout, may have been) applied; `revert` is the
 * previous value of each field in it that is known — a field missing from `revert`
 * cannot be restored.
 */
interface AuthState {
  applied: boolean;
  patch: AuthUserPatch;
  revert: AuthUserPatch;
}

/** SQLSTATE of a failed statement, whether postgres.js or drizzle's wrapper threw it. */
function pgErrorCode(err: unknown): string | undefined {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  const code = e?.code ?? e?.cause?.code;
  return typeof code === 'string' ? code : undefined;
}

/** A Supabase Auth error that means "that account is already gone". */
function isAuthUserNotFound(error: { status?: number; code?: string; message?: string }): boolean {
  return (
    error.status === 404 ||
    error.code === 'user_not_found' ||
    /user not found/i.test(error.message ?? '')
  );
}

/** Roles an org admin is allowed to assign — super_admin is excluded. */
type AdminAssignableRole = Exclude<UserRole, 'super_admin'>;

export interface CreateUserDto {
  /** Exactly two words: Surname Firstname (e.g. "Maletici Miroslav"). */
  fullName: string;
  role: AdminAssignableRole;
  phone?: string | null;
  /** Optional: admin can override the auto-generated username before submit. */
  usernameOverride?: string;
  /** Limba de interfață pentru contul nou. Implicit DEFAULT_LOCALE. */
  locale?: Locale;
}

export interface UpdateUserDto {
  fullName?: string;
  role?: AdminAssignableRole;
  phone?: string | null;
  isActive?: boolean;
  /** UUID of the machine to assign, or null to unassign. */
  assignedMachineId?: string | null;
  /** UUID of the delivery_destination depot to assign, or null to unassign. Only valid for depot_manager role. */
  assignedDeliveryDestinationId?: string | null;
  /** Admin can change the username (must be unique). */
  username?: string;
  /** Admin can change the 4-digit PIN (also updates Supabase Auth password). */
  pin?: string;
  /** UI locale preference for this user. */
  locale?: Locale;
}

/** Maps each operator role to its compatible machine type. */
const ROLE_MACHINE_TYPE: Partial<Record<UserRole, MachineType>> = {
  loader_operator: MachineType.loader,
  baler_operator: MachineType.baler,
  driver: MachineType.truck,
};

/**
 * Shared SELECT projection for the users table.
 *
 * `pin` stays in it for now: the live admin-web (accounts table, edit form,
 * "reveal credentials" dialog) reads `user.pin` off GET/POST/PATCH responses.
 * The explicit, logged reveal endpoint (`revealPin`, GET .../:id/pin) exists so
 * the field can be dropped from here once the admin-web no longer depends on it.
 */
const USER_SELECT_COLS = sql`
  id, email, username, pin, phone, full_name AS "fullName",
  role, is_active AS "isActive", locale,
  avatar_url AS "avatarUrl",
  signature_specimen_url AS "signatureSpecimenUrl",
  last_login_at AS "lastLoginAt",
  last_seen_at AS "lastSeenAt",
  assigned_machine_id AS "assignedMachineId",
  assigned_delivery_destination_id AS "assignedDeliveryDestinationId",
  created_at AS "createdAt", updated_at AS "updatedAt",
  deleted_at AS "deletedAt"
`;

@Injectable()
export class AdminUsersService {
  private readonly supabaseAdmin: SupabaseClient;

  constructor(
    private readonly drizzleProvider: DrizzleProvider,
    private readonly configService: ConfigService,
    private readonly featuresService: FeaturesService,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly winston: WinstonLogger,
  ) {
    const url = this.configService.getOrThrow<string>('SUPABASE_URL');
    const serviceKey = this.configService.getOrThrow<string>('SUPABASE_SERVICE_ROLE_KEY');
    this.supabaseAdmin = createClient(url, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
      // F06: every Auth admin call really aborts at the deadline (withDeadline
      // above only stops waiting; the socket would otherwise stay open).
      global: { fetch: deadlineFetch(SUPABASE_AUTH_CALL_DEADLINE_MS) },
    });
  }

  /**
   * Reject creating (or switching an account onto) a role the organization has
   * switched off.
   *
   * `roles.*` keys map 1:1 onto UserRole, EXCEPT `admin` and `super_admin`,
   * which are deliberately absent from the registry: an org with no admin could
   * never be administered again, and super_admin lives outside every org. An
   * unknown key resolves to enabled, so those two always pass.
   */
  private async assertRoleEnabled(orgId: string, role: UserRole | string): Promise<void> {
    const key = `roles.${role}` as FeatureKey;
    if (!(key in FEATURES)) return;
    await this.featuresService.assertEnabledForOrg(orgId, key);
  }

  /**
   * Run one Supabase Auth call under a deadline. supabase-js has no timeout of
   * its own, and several callers below sit inside a transaction (pool
   * connection + row lock held), where a hung call would be indefinite.
   *
   * A timeout is ambiguous — the call may still land afterwards — so callers
   * treat it as a failure of that step and compensate as they would for an
   * error; the 503 tells the operator to retry rather than that nothing happened.
   *
   * `deadlineMs` is `SUPABASE_AUTH_TX_CALL_DEADLINE_MS` for a call made inside a
   * transaction (it holds a pool connection and locks while it waits).
   */
  private async authCall<T>(
    label: string,
    work: () => Promise<T>,
    deadlineMs: number = SUPABASE_AUTH_CALL_DEADLINE_MS,
  ): Promise<T> {
    try {
      return await withDeadline(work(), deadlineMs, label);
    } catch (err) {
      if (err instanceof DeadlineExceededError) {
        this.winston.warn(`Supabase Auth call timed out: ${label}`, {
          context: 'AdminUsersService',
        });
        throw new ServiceUnavailableException({
          error: 'Service Unavailable',
          code: 'AUTH_PROVIDER_TIMEOUT',
          message: 'Serviciul de autentificare nu a răspuns la timp. Încearcă din nou.',
        });
      }
      throw err;
    }
  }

  /**
   * `auth.admin.updateUserById`, with a failure surfaced as an explicit 5xx.
   * Only called from inside `updateUser`'s transaction, hence the shorter deadline.
   */
  private async updateAuthUser(id: string, patch: AuthUserPatch): Promise<void> {
    const { error } = await this.authCall(
      'auth.admin.updateUserById',
      () => this.supabaseAdmin.auth.admin.updateUserById(id, patch),
      SUPABASE_AUTH_TX_CALL_DEADLINE_MS,
    );
    if (error) {
      this.winston.error('Supabase Auth user update failed', {
        context: 'AdminUsersService',
        userId: id,
        fields: Object.keys(patch),
        authError: error.message,
      });
      throw new InternalServerErrorException({
        error: 'Internal Server Error',
        code: 'AUTH_UPDATE_FAILED',
        message: 'Actualizarea contului de autentificare a eșuat. Nu s-a modificat nimic.',
      });
    }
  }

  /**
   * Best-effort undo of an Auth update whose matching DB change did not commit.
   * Never throws: the caller is already propagating the original failure, and a
   * second one would hide it. A failure here is the one case that leaves Auth
   * and `users` out of step, so it is logged at error level with the user id.
   *
   * Equally an out-of-step case: a field that WAS applied but whose previous
   * value is not known (a PIN change on an account whose `users.pin` is empty or
   * not a PIN — nothing to rebuild `sb_<old pin>` from). There is nothing to
   * put back, so it is logged as loudly instead of silently returning.
   */
  private async revertAuthUser(
    id: string,
    applied: AuthUserPatch,
    revert: AuthUserPatch,
  ): Promise<void> {
    const unrecoverable = (Object.keys(applied) as (keyof AuthUserPatch)[]).filter(
      (field) => revert[field] === undefined,
    );
    if (unrecoverable.length) {
      this.winston.error(
        'Supabase Auth was updated, the DB change was rolled back, and the previous Auth value is unknown — Auth and users are out of sync',
        { context: 'AdminUsersService', userId: id, fields: unrecoverable },
      );
    }
    if (!revert.password && !revert.app_metadata) return;
    try {
      const { error } = await this.authCall('auth.admin.updateUserById (revert)', () =>
        this.supabaseAdmin.auth.admin.updateUserById(id, revert),
      );
      if (error) throw new Error(error.message);
    } catch (err) {
      this.winston.error('Supabase Auth revert FAILED — Auth and users are out of sync', {
        context: 'AdminUsersService',
        userId: id,
        fields: Object.keys(revert),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Delete an Auth account that no `users` row backs (create rolled back).
   * Never throws; a failure is logged with the Auth id so the orphan can be found.
   */
  private async deleteOrphanAuthAccount(authId: string): Promise<void> {
    try {
      const { error } = await this.authCall('auth.admin.deleteUser (orphan)', () =>
        this.supabaseAdmin.auth.admin.deleteUser(authId),
      );
      if (error && !isAuthUserNotFound(error)) throw new Error(error.message);
    } catch (err) {
      this.winston.error('Orphan Supabase Auth account left behind after a failed user insert', {
        context: 'AdminUsersService',
        authUserId: authId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Refuse a change that would leave `orgId` without an active admin.
   *
   * Callers hold `pg_advisory_xact_lock(hashtext('last-admin:' + orgId))` for
   * the whole transaction (see `lockOrgAdmins`). Without it two admins demoting
   * each other at the same moment would each see the other as "the remaining
   * admin" and both commit.
   */
  private async assertNotLastActiveAdmin(
    tx: SqlExecutor,
    orgId: string,
    excludeUserId: string,
  ): Promise<void> {
    const others = (await tx.execute(sql`
      SELECT 1 FROM users
      WHERE organization_id = ${orgId}::uuid
        AND role::text = 'admin'
        AND is_active = true
        AND deleted_at IS NULL
        AND id <> ${excludeUserId}::uuid
      LIMIT 1
    `)) as unknown as unknown[];
    if (!others.length) {
      throw new ConflictException({
        error: 'Conflict',
        code: 'LAST_ADMIN',
        message:
          'Nu poți dezactiva, șterge sau retrograda ultimul administrator activ al organizației.',
      });
    }
  }

  /** Serialise every admin-affecting change inside one organization (see above). */
  private async lockOrgAdmins(tx: SqlExecutor, orgId: string): Promise<void> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'last-admin:' + orgId}))`);
  }

  async listUsers(orgId: string): Promise<User[]> {
    const result = await this.drizzleProvider.db.execute(sql`
      SELECT ${USER_SELECT_COLS}
      FROM users
      WHERE deleted_at IS NULL AND organization_id = ${orgId}::uuid
      ORDER BY created_at DESC
      LIMIT 1000
    `);
    return result as unknown as User[];
  }

  async createUser(orgId: string, dto: CreateUserDto): Promise<User> {
    // Role toggles are GRANDFATHERED: they gate account CREATION only.
    // Nothing here touches login, routing or @Roles — an account that already
    // exists on a switched-off role keeps working forever, so an operator can
    // never be locked out mid-shift by a click in the super-admin console.
    await this.assertRoleEnabled(orgId, dto.role);
    const { username, email, pin } = await this.generateCredentials(
      dto.fullName,
      dto.usernameOverride,
    );

    // 1. Create the auth account in Supabase Auth. The user types the raw PIN
    // but we pad it to satisfy Supabase's minimum-password-length policy.
    const { data, error } = await this.authCall('auth.admin.createUser', () =>
      this.supabaseAdmin.auth.admin.createUser({
        email,
        password: pinToAuthPassword(pin),
        email_confirm: true,
        app_metadata: { role: dto.role },
        user_metadata: { full_name: dto.fullName },
      }),
    );

    if (error) {
      if (error.message.toLowerCase().includes('already registered')) {
        throw new ConflictException('A user with that email already exists');
      }
      throw new InternalServerErrorException(`Supabase Auth error: ${error.message}`);
    }

    const authId = data.user.id;

    // 2. Insert into public.users with the same UUID. Auth has no transaction
    // to join, so if this fails the account created above must be removed by
    // hand — otherwise it lingers as an orphan that holds the email address
    // (the next attempt for the same person dies on "already registered").
    let insertResult: unknown;
    try {
      insertResult = await this.drizzleProvider.db.execute(sql`
        INSERT INTO users (id, email, username, pin, phone, full_name, role, is_active, locale, organization_id)
        VALUES (
          ${authId}::uuid,
          ${email},
          ${username},
          ${pin},
          ${dto.phone ?? null},
          ${dto.fullName},
          ${dto.role}::user_role,
          true,
          ${dto.locale ?? DEFAULT_LOCALE},
          ${orgId}::uuid
        )
        RETURNING ${USER_SELECT_COLS}
      `);
    } catch (err) {
      await this.deleteOrphanAuthAccount(authId);
      // 23505: the username/email picked in generateCredentials was taken in
      // the meantime (check-then-insert race with another create).
      if (pgErrorCode(err) === '23505') {
        throw new ConflictException({
          error: 'Conflict',
          code: 'USER_ALREADY_EXISTS',
          message: 'Există deja un utilizator cu acest nume de utilizator sau email. Reîncearcă.',
        });
      }
      throw err;
    }

    this.winston.log('flow', 'User created', {
      context: 'AdminUsersService',
      userId: authId,
      organizationId: orgId,
      role: dto.role,
    });

    const rows = insertResult as User[];
    return rows[0];
  }

  /**
   * `actorId` is the authenticated caller. It is what makes "you cannot
   * deactivate or demote yourself" enforceable (F117) — the service otherwise
   * has no idea who is asking.
   */
  async updateUser(id: string, orgId: string, dto: UpdateUserDto, actorId: string): Promise<User> {
    const hasChanges =
      dto.fullName !== undefined ||
      dto.role !== undefined ||
      dto.phone !== undefined ||
      dto.isActive !== undefined ||
      dto.assignedMachineId !== undefined ||
      dto.assignedDeliveryDestinationId !== undefined ||
      dto.username !== undefined ||
      dto.pin !== undefined ||
      dto.locale !== undefined;

    if (!hasChanges) return this.getById(id, orgId);

    // Serialize concurrent PATCHes on the same user. Two interleaved requests
    // (e.g. one setting role=depot_manager, another role=driver) used to read
    // the same `existing` snapshot and decide cleanup independently, leaving
    // the row in a mixed state. Lock the target row up-front and run all
    // validation + the UPDATE inside one transaction.
    //
    // Supabase Auth has no transaction to join, so the Auth update (role claim,
    // PIN-derived password) is the LAST statement INSIDE this transaction: if
    // Auth refuses, the throw rolls the whole DB change back and nothing has
    // moved; if Auth accepts and the commit then fails, the catch below puts
    // Auth back. The window in which Auth and `users` can disagree is thereby
    // one commit, not "whenever the second call happens to fail".
    const authState: AuthState = { applied: false, patch: {}, revert: {} };
    try {
      await this.drizzleProvider.db.transaction(async (tx) => {
        await this.updateUserInTx(tx, id, orgId, dto, actorId, authState);
      });
    } catch (err) {
      if (authState.applied) await this.revertAuthUser(id, authState.patch, authState.revert);
      throw err;
    }

    this.winston.log('flow', 'User updated', {
      context: 'AdminUsersService',
      actorUserId: actorId,
      userId: id,
      organizationId: orgId,
      // Field NAMES only — never the values (pin, phone, ...).
      fields: Object.keys(dto),
    });

    return this.getById(id, orgId);
  }

  /** The transactional body of `updateUser`; see the comment there. */
  private async updateUserInTx(
    tx: SqlExecutor,
    id: string,
    orgId: string,
    dto: UpdateUserDto,
    actorId: string,
    authState: AuthState,
  ): Promise<void> {
    // Anything that can take an admin away from the organization (a role
    // change, a deactivation) is serialised per organization BEFORE the row is
    // read, so the "is anyone else still an active admin?" count below cannot
    // go stale between its read and our commit.
    if (dto.role !== undefined || dto.isActive === false) {
      await this.lockOrgAdmins(tx, orgId);
    }

    // Lock the target user row; also enforces org ownership.
    const lockWhere = sql`id = ${id}::uuid AND deleted_at IS NULL AND organization_id = ${orgId}::uuid`;
    const lockResult = await tx.execute(sql`
        SELECT ${USER_SELECT_COLS}
        FROM users WHERE ${lockWhere}
        FOR UPDATE
      `);
    const existingRows = lockResult as unknown as User[];
    if (!existingRows.length) throw new NotFoundException(`User ${id} not found`);
    const existing = existingRows[0];

    // F117 — nobody can lock themselves out, or leave the organization with
    // nobody able to administer it. Compared against the CURRENT row, not mere
    // presence in the payload: admin-web sends `role`/`isActive` only when
    // they changed, but a direct API caller may echo them back unchanged and
    // that is a no-op, not a demotion.
    const demotes = dto.role !== undefined && dto.role !== existing.role;
    const deactivates = dto.isActive === false && existing.isActive;
    if (actorId === id) {
      if (deactivates) {
        throw new ForbiddenException({
          error: 'Forbidden',
          code: 'CANNOT_DEACTIVATE_SELF',
          message: 'Nu îți poți dezactiva propriul cont.',
        });
      }
      if (demotes) {
        throw new ForbiddenException({
          error: 'Forbidden',
          code: 'CANNOT_CHANGE_OWN_ROLE',
          message: 'Nu îți poți schimba propriul rol.',
        });
      }
    }
    if (existing.role === 'admin' && existing.isActive && (deactivates || demotes)) {
      await this.assertNotLastActiveAdmin(tx, orgId, id);
    }

    /*
     * Moving an account ONTO a switched-off role is creation by another name,
     * so it is blocked. Every other edit — name, phone, PIN, machine, depot,
     * active flag — stays allowed on a grandfathered account.
     *
     * The comparison against `existing.role` is what makes that true, and it
     * has to happen HERE rather than before the transaction. Both admin-web
     * forms send `role` on every save (unlike `username`/`pin`, which they
     * omit when unchanged), so a presence-only check — `dto.role !== undefined`
     * — rejected every edit of an account whose role had since been switched
     * off: changing a dispatcher's phone number, or even deactivating them,
     * returned 403 and the operator was left with no way to manage the very
     * people grandfathering exists to protect.
     */
    if (dto.role !== undefined && dto.role !== existing.role) {
      await this.assertRoleEnabled(orgId, dto.role);
    }

    // Validate machine assignment compatibility.
    if (dto.assignedMachineId) {
      const effectiveRole: UserRole = dto.role ?? existing.role;
      // depot_manager users never operate a machine; reject up front so the
      // mutual exclusivity with assignedDeliveryDestinationId always holds,
      // even on a direct API call that bypasses the admin-web UI gating.
      if (effectiveRole === 'depot_manager') {
        throw new BadRequestException(
          'depot_manager users cannot be assigned a machine; assign a depot instead.',
        );
      }
      const requiredType = ROLE_MACHINE_TYPE[effectiveRole];

      if (requiredType) {
        const machineConditions: ReturnType<typeof sql>[] = [
          sql`id = ${dto.assignedMachineId!}::uuid`,
          sql`deleted_at IS NULL`,
        ];
        machineConditions.push(sql`organization_id = ${orgId}::uuid`);
        const machineWhere = sql.join(machineConditions, sql` AND `);
        const machineRows = await tx.execute(sql`
            SELECT machine_type FROM machines WHERE ${machineWhere} LIMIT 1
          `);
        const rows = machineRows as unknown as { machine_type: string }[];
        if (!rows.length) {
          throw new NotFoundException(`Machine ${dto.assignedMachineId} not found`);
        }
        if (rows[0].machine_type !== requiredType) {
          throw new BadRequestException(
            `Role "${effectiveRole}" requires a machine of type "${requiredType}", ` +
              `but the selected machine is of type "${rows[0].machine_type}".`,
          );
        }
      }
    }

    // Validate depot assignment: only depot_manager role may be assigned a depot.
    if (dto.assignedDeliveryDestinationId) {
      const effectiveRole: UserRole = dto.role ?? existing.role;
      if (effectiveRole !== 'depot_manager') {
        throw new BadRequestException(
          `Only depot_manager users may be assigned a delivery destination, ` +
            `but the effective role is "${effectiveRole}".`,
        );
      }
      const depotConditions: ReturnType<typeof sql>[] = [
        sql`id = ${dto.assignedDeliveryDestinationId}::uuid`,
        sql`deleted_at IS NULL`,
      ];
      depotConditions.push(sql`organization_id = ${orgId}::uuid`);
      const depotWhere = sql.join(depotConditions, sql` AND `);
      const depotRows = await tx.execute(sql`
          SELECT id FROM delivery_destinations WHERE ${depotWhere} LIMIT 1
        `);
      if (!(depotRows as unknown as { id: string }[]).length) {
        throw new NotFoundException(
          `Delivery destination ${dto.assignedDeliveryDestinationId} not found`,
        );
      }
    }

    // Invariant: a user's machine/depot assignment must stay compatible with
    // their role. On a role *transition*, drop the link that no longer fits.
    //
    // We compare the machine TYPE implied by the old vs new role rather than
    // blindly nulling assignedMachineId whenever `role` is present. The admin
    // "Edit user" modal ALWAYS sends `role` (even on a name/phone/PIN edit)
    // and never sends assignedMachineId, so the old "null on any role-bearing
    // payload" behaviour silently un-assigned the machine of every
    // driver/loader/baler on each profile edit. A null machine then breaks
    // fuel/consumable sync from the device, because fuel_logs.machine_id and
    // consumable_logs.machine_id are NOT NULL server-side — the push is
    // rejected (Postgres 23502) and the queue entry retries forever.
    //
    // A caller that explicitly sets assignedMachineId (the dedicated
    // machine-assign modal) is left untouched here; it is validated above.
    if (dto.role !== undefined && dto.assignedMachineId === undefined) {
      const oldMachineType = ROLE_MACHINE_TYPE[existing.role];
      const newMachineType = ROLE_MACHINE_TYPE[dto.role];
      // Clear only when the role no longer supports the SAME machine type
      // (e.g. loader_operator → driver, or driver → dispatcher/depot_manager).
      // A same-type edit — including a no-op role re-send — keeps the machine.
      if (oldMachineType !== newMachineType) {
        dto.assignedMachineId = null;
      }
    }
    // A depot link only applies to depot_manager. Drop a stale depot on any
    // transition away from that role, unless the caller is explicitly setting
    // it (validated above).
    if (
      dto.role !== undefined &&
      dto.role !== 'depot_manager' &&
      dto.assignedDeliveryDestinationId === undefined
    ) {
      dto.assignedDeliveryDestinationId = null;
    }

    // Check username uniqueness before update.
    if (dto.username !== undefined) {
      const usernameCheck = await tx.execute(sql`
          SELECT id FROM users
          WHERE username = ${dto.username} AND id != ${id}::uuid
          LIMIT 1
        `);
      if ((usernameCheck as unknown as { id: string }[]).length) {
        throw new ConflictException('Username already taken');
      }
    }

    await tx.execute(sql`
        UPDATE users SET
          full_name           = COALESCE(${dto.fullName ?? null}, full_name),
          role                = COALESCE(${dto.role !== undefined ? sql`${dto.role}::user_role` : null}, role),
          phone               = CASE WHEN ${dto.phone !== undefined} THEN ${dto.phone ?? null} ELSE phone END,
          is_active           = COALESCE(${dto.isActive ?? null}, is_active),
          assigned_machine_id = CASE
                                  WHEN ${dto.assignedMachineId !== undefined}
                                  THEN ${dto.assignedMachineId ?? null}::uuid
                                  ELSE assigned_machine_id
                                END,
          assigned_delivery_destination_id = CASE
                                  WHEN ${dto.assignedDeliveryDestinationId !== undefined}
                                  THEN ${dto.assignedDeliveryDestinationId ?? null}::uuid
                                  ELSE assigned_delivery_destination_id
                                END,
          username            = COALESCE(${dto.username ?? null}, username),
          pin                 = CASE WHEN ${dto.pin !== undefined} THEN ${dto.pin ?? null} ELSE pin END,
          locale              = COALESCE(${dto.locale ?? null}, locale),
          updated_at          = now()
        WHERE ${lockWhere}
      `);

    // Supabase Auth, last — see the comment in `updateUser`. The role claim
    // and the PIN-derived password (padded to satisfy Supabase's 6-char
    // minimum; the raw PIN stays in users.pin) go in ONE call, so Auth sees
    // either both or neither.
    const patch: AuthUserPatch = {};
    const revert: AuthUserPatch = {};
    if (dto.role !== undefined) {
      patch.app_metadata = { role: dto.role };
      revert.app_metadata = { role: existing.role };
    }
    if (dto.pin !== undefined) {
      patch.password = pinToAuthPassword(dto.pin);
      // Only restorable when the old PIN is known; an account whose password
      // was set to something else (see ProfileService.changePassword) has no
      // `sb_<pin>` to go back to, and a wrong guess would be worse than none.
      if (existing.pin && PIN_PATTERN.test(existing.pin)) {
        revert.password = pinToAuthPassword(existing.pin);
      }
    }
    if (patch.app_metadata || patch.password) {
      authState.patch = patch;
      authState.revert = revert;
      try {
        await this.updateAuthUser(id, patch);
      } catch (err) {
        // A timeout (the only 503 `updateAuthUser` raises) is ambiguous: Auth may
        // still apply the patch after we stopped waiting, with the DB change
        // rolled back by this throw. Count it as applied, so the catch in
        // `updateUser` puts Auth back — setting the old values again is
        // idempotent if the call never landed.
        if (err instanceof ServiceUnavailableException) authState.applied = true;
        throw err;
      }
      // From here on the DB must commit or Auth must be put back.
      authState.applied = true;
    }
  }

  /**
   * Persist a new avatar URL for the target user. Used by the admin upload
   * endpoint after `UploadsService.saveAvatar` has written the file to disk.
   */
  async setUserAvatar(id: string, orgId: string, avatarUrl: string): Promise<User> {
    // Validate the user exists (and isn't soft-deleted) before we touch the row.
    await this.getById(id, orgId);

    await this.drizzleProvider.db.execute(sql`
      UPDATE users SET avatar_url = ${avatarUrl}, updated_at = NOW()
      WHERE id = ${id}::uuid AND deleted_at IS NULL AND organization_id = ${orgId}::uuid
    `);

    return this.getById(id, orgId);
  }

  /**
   * Soft-delete the user (`DELETE /admin/users/:id`) and remove the Auth account.
   *
   * F117: nobody deletes themselves, and the last active admin of an
   * organization cannot be deleted. F116: the Auth deletion is the last
   * statement INSIDE the transaction and its result is checked — if Auth
   * refuses, the soft-delete rolls back and the operator gets an error instead
   * of a "deleted" account that can still sign in. An Auth account that is
   * already gone counts as success, so a retry after a commit that failed behind
   * a successful Auth delete completes the job.
   */
  async deactivateUser(id: string, orgId: string, actorId: string): Promise<void> {
    if (actorId === id) {
      throw new ForbiddenException({
        error: 'Forbidden',
        code: 'CANNOT_DELETE_SELF',
        message: 'Nu îți poți șterge propriul cont.',
      });
    }

    await this.drizzleProvider.db.transaction(async (tx) => {
      await this.lockOrgAdmins(tx, orgId);

      const targetRows = (await tx.execute(sql`
        SELECT role::text AS "role", is_active AS "isActive"
        FROM users
        WHERE id = ${id}::uuid AND deleted_at IS NULL AND organization_id = ${orgId}::uuid
        FOR UPDATE
      `)) as unknown as { role: string; isActive: boolean }[];
      if (!targetRows.length) throw new NotFoundException(`User ${id} not found`);

      const target = targetRows[0];
      if (target.role === 'admin' && target.isActive) {
        await this.assertNotLastActiveAdmin(tx, orgId, id);
      }

      await tx.execute(sql`
        UPDATE users SET is_active = false, deleted_at = now()
        WHERE id = ${id}::uuid AND deleted_at IS NULL AND organization_id = ${orgId}::uuid
      `);

      const { error } = await this.authCall(
        'auth.admin.deleteUser',
        () => this.supabaseAdmin.auth.admin.deleteUser(id),
        SUPABASE_AUTH_TX_CALL_DEADLINE_MS,
      );
      if (error && !isAuthUserNotFound(error)) {
        this.winston.error('Supabase Auth user delete failed', {
          context: 'AdminUsersService',
          userId: id,
          authError: error.message,
        });
        throw new InternalServerErrorException({
          error: 'Internal Server Error',
          code: 'AUTH_DELETE_FAILED',
          message: 'Ștergerea contului de autentificare a eșuat. Utilizatorul nu a fost șters.',
        });
      }
    });

    this.winston.log('flow', 'User deleted', {
      context: 'AdminUsersService',
      actorUserId: actorId,
      userId: id,
      organizationId: orgId,
    });
  }

  async getById(id: string, orgId: string): Promise<User> {
    const result = await this.drizzleProvider.db.execute(sql`
      SELECT ${USER_SELECT_COLS}
      FROM users
      WHERE id = ${id}::uuid AND deleted_at IS NULL AND organization_id = ${orgId}::uuid
      LIMIT 1
    `);
    const rows = result as unknown as User[];
    if (!rows.length) throw new NotFoundException(`User ${id} not found`);
    return rows[0];
  }

  /**
   * Return one user's PIN on explicit request (`GET .../:id/pin`).
   *
   * The PIN is the account's login credential (`sb_<pin>` is the Auth
   * password), so seeing it is an event worth a trail: who looked at whose,
   * when. The log line carries both user ids and NEVER the PIN itself.
   *
   * Org-scoped like every other read here: a caller can only reveal the PIN of
   * a user in the organization they administer (super_admin: the one named in
   * the URL).
   */
  async revealPin(id: string, orgId: string, actorId: string): Promise<{ pin: string | null }> {
    const rows = (await this.drizzleProvider.db.execute(sql`
      SELECT pin FROM users
      WHERE id = ${id}::uuid AND deleted_at IS NULL AND organization_id = ${orgId}::uuid
      LIMIT 1
    `)) as unknown as { pin: string | null }[];
    if (!rows.length) throw new NotFoundException(`User ${id} not found`);

    this.winston.log('flow', 'User PIN revealed', {
      context: 'AdminUsersService',
      actorUserId: actorId,
      targetUserId: id,
      organizationId: orgId,
    });

    return { pin: rows[0].pin };
  }

  /**
   * Resolve a username (or email) to an email address.
   * Used by the public /auth/resolve endpoint for username-based login.
   */
  async resolveLogin(login: string): Promise<string> {
    if (login.includes('@')) return login.trim();

    const normalized = login.trim();
    const result = await this.drizzleProvider.db.execute(sql`
      SELECT email FROM users
      WHERE lower(btrim(username)) = lower(${normalized})
        AND deleted_at IS NULL
        AND is_active = true
      LIMIT 1
    `);
    const rows = result as unknown as { email: string }[];
    if (!rows.length) throw new NotFoundException('User not found');
    return rows[0].email;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private async generateCredentials(
    fullName: string,
    usernameOverride?: string,
  ): Promise<{ username: string; email: string; pin: string }> {
    const parts = fullName.trim().split(/\s+/);
    if (parts.length < 2) {
      throw new BadRequestException('fullName must be exactly 2 words: Surname Firstname');
    }
    const [rawSurname, rawFirstname] = parts;
    const surname = this.slugify(rawSurname);
    const firstname = this.slugify(rawFirstname);

    const baseUsername = usernameOverride ?? firstname[0] + surname;
    const baseEmail = `${firstname}.${surname}@nortiauno.ro`;

    const username = await this.uniqueUsername(baseUsername);
    const email = await this.uniqueEmail(baseEmail);
    // 4 digits (1000-9999) by decision — the format is the user-facing login
    // contract and does not change — but drawn from the CSPRNG: Math.random()
    // is predictable from a handful of outputs, and the PIN is a credential.
    const pin = String(randomInt(1000, 10000));

    return { username, email, pin };
  }

  private slugify(s: string): string {
    return s
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
  }

  private async uniqueUsername(base: string): Promise<string> {
    let candidate = base;
    let n = 2;
    for (;;) {
      const rows = await this.drizzleProvider.db.execute(sql`
        SELECT 1 FROM users WHERE username = ${candidate} LIMIT 1
      `);
      if (!(rows as unknown as unknown[]).length) return candidate;
      candidate = base + n++;
    }
  }

  private async uniqueEmail(base: string): Promise<string> {
    const atIdx = base.lastIndexOf('@');
    const local = base.slice(0, atIdx);
    const domain = base.slice(atIdx + 1);
    let candidate = base;
    let n = 2;
    for (;;) {
      const rows = await this.drizzleProvider.db.execute(sql`
        SELECT 1 FROM users WHERE email = ${candidate} LIMIT 1
      `);
      if (!(rows as unknown as unknown[]).length) return candidate;
      candidate = `${local}${n++}@${domain}`;
    }
  }
}
