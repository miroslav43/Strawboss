import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Req,
  HttpCode,
  HttpStatus,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { AdminUsersService, CreateUserDto, UpdateUserDto } from './admin-users.service';
import { Roles } from '../auth/roles.guard';
import { Public, authUnavailable } from '../auth/auth.guard';
import { DeadlineExceededError, withDeadline } from '../auth/jwks-fetch';
import { CurrentUser } from '../auth/current-user.decorator';
import type { RequestUser } from '../auth/auth.guard';
import { UserRole } from '@strawboss/types';
import { createUserSchema, updateUserSchema } from '@strawboss/validation';
import { UploadsService } from '../uploads/uploads.service';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';

/**
 * The caller's organization, or a 403. AuthGuard already refuses every non-
 * super_admin without one, and `@Roles(admin)` keeps super_admin out of this
 * controller — so this cannot fire today. It is here so these handlers stay
 * fail-closed on their own: a null `organizationId` must never reach a query as
 * "no organization filter".
 */
function requireOrg(user: RequestUser): string {
  if (!user.organizationId) {
    throw new ForbiddenException({
      error: 'Forbidden',
      code: 'NO_ORGANIZATION',
      message: 'Contul nu este asociat unei organizații',
    });
  }
  return user.organizationId;
}

@Controller('admin/users')
@Roles(UserRole.admin)
export class AdminUsersController {
  constructor(
    private readonly adminUsersService: AdminUsersService,
    private readonly uploadsService: UploadsService,
  ) {}

  /** GET /api/v1/admin/users */
  @Get()
  list(@CurrentUser() user: RequestUser) {
    return this.adminUsersService.listUsers(requireOrg(user));
  }

  /** POST /api/v1/admin/users */
  @Post()
  create(
    @CurrentUser() user: RequestUser,
    @Body(new ZodValidationPipe(createUserSchema)) dto: CreateUserDto,
  ) {
    return this.adminUsersService.createUser(requireOrg(user), dto);
  }

  /** PATCH /api/v1/admin/users/:id */
  @Patch(':id')
  update(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(updateUserSchema)) dto: UpdateUserDto,
  ) {
    return this.adminUsersService.updateUser(id, requireOrg(user), dto, user.id);
  }

  /** DELETE /api/v1/admin/users/:id */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deactivate(@CurrentUser() user: RequestUser, @Param('id') id: string): Promise<void> {
    await this.adminUsersService.deactivateUser(id, requireOrg(user), user.id);
  }

  /**
   * GET /api/v1/admin/users/:id/pin
   *
   * Returns the target user's login PIN. Explicit and logged (who revealed
   * whose PIN, never the PIN) — the list/detail responses still carry `pin` for
   * the current admin-web, but this is the endpoint to use from now on.
   */
  @Get(':id/pin')
  revealPin(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.adminUsersService.revealPin(id, requireOrg(user), user.id);
  }

  /**
   * POST /api/v1/admin/users/:id/avatar
   *
   * Admin-only override: upload a profile picture on behalf of another user.
   * Mirrors `POST /api/v1/profile/avatar` but writes to the target user instead
   * of the caller.
   */
  @Post(':id/avatar')
  async uploadUserAvatar(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Req() req: FastifyRequest,
  ) {
    if (!req.isMultipart()) {
      throw new BadRequestException('Expected multipart/form-data');
    }

    const file = await req.file();
    if (!file) {
      throw new BadRequestException('Missing "file" part');
    }

    // Verify the target user belongs to the caller's org before touching disk
    const orgId = requireOrg(user);
    await this.adminUsersService.getById(id, orgId);

    const saved = await this.uploadsService.saveAvatar({
      userId: id,
      mimetype: file.mimetype,
      stream: file.file,
    });

    return this.adminUsersService.setUserAvatar(id, orgId, saved.url);
  }
}

/** Upper bound on POST /auth/resolve; the admin login page gives up at 10 s. */
const AUTH_RESOLVE_DEADLINE_MS = 8_000;

/**
 * Public endpoint — no auth guard — used by login pages to resolve
 * a username to an email so Supabase signInWithPassword can be called.
 */
@Controller('auth')
export class AuthResolveController {
  constructor(private readonly adminUsersService: AdminUsersService) {}

  /**
   * POST /api/v1/auth/resolve
   * Body: { login: string }  — a username or an email
   * Response: { email: string }
   */
  @Post('resolve')
  @Public()
  @HttpCode(HttpStatus.OK)
  async resolve(@Body() body: { login?: string }): Promise<{ email: string }> {
    if (!body.login || typeof body.login !== 'string') {
      throw new BadRequestException('login field is required');
    }
    let email: string;
    try {
      email = await withDeadline(
        this.adminUsersService.resolveLogin(body.login.trim()),
        AUTH_RESOLVE_DEADLINE_MS,
        'auth.resolve',
      );
    } catch (err) {
      // A stalled DB must read as "server unavailable" (503), not hang until nginx
      // gives up at 60 s and the login page shows "wrong password" (14/15/18 Dec 2026).
      if (err instanceof DeadlineExceededError) throw authUnavailable();
      throw err;
    }
    return { email };
  }
}
