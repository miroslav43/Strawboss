import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Query,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { FastifyReply } from 'fastify';
import { DocumentType, UserRole } from '@strawboss/types';
import { DocumentsService } from './documents.service';
import { CurrentUser } from '../auth/current-user.decorator';
import { Roles } from '../auth/roles.guard';
import type { RequestUser } from '../auth/auth.guard';
import { isUploadUrl, signUploadUrl, UPLOADS_RESPONSE_TTL_SEC } from '../uploads/uploads-signing';
import { scopeOrgId } from '../common/org-scope';

const DOCUMENT_TYPES: ReadonlySet<string> = new Set<string>(Object.values(DocumentType));

@Roles(UserRole.admin, UserRole.dispatcher)
@Controller('documents')
export class DocumentsController {
  constructor(
    private readonly documentsService: DocumentsService,
    private readonly config: ConfigService,
  ) {}

  @Get()
  list(
    @CurrentUser() user: RequestUser,
    // A malformed id / type used to reach the `::uuid` / enum cast and answer 500
    // (F153); both are 400 now. `optional` keeps `GET /documents` (no filter).
    @Query('tripId', new ParseUUIDPipe({ optional: true })) tripId?: string,
    @Query('documentType') documentType?: string,
  ) {
    if (documentType !== undefined && documentType !== '' && !DOCUMENT_TYPES.has(documentType)) {
      throw new BadRequestException('Invalid documentType');
    }
    return this.documentsService.list(scopeOrgId(user), user.role, {
      tripId,
      documentType: documentType || undefined,
    });
  }

  @Get(':id')
  findById(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser() user: RequestUser) {
    return this.documentsService.findById(id, scopeOrgId(user), user.role);
  }

  @Get(':id/download')
  async download(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() user: RequestUser,
    @Res() res: FastifyReply,
  ) {
    const doc = await this.documentsService.findById(id, scopeOrgId(user), user.role);
    const fileUrl = doc.fileUrl as string | null;

    if (!fileUrl) {
      throw new NotFoundException('Document file not available');
    }

    // Redirect to the file URL. The global UploadUrlSigningInterceptor never
    // runs here (this handler writes the response directly via @Res()), so
    // /api/v1/uploads/... targets (e.g. an aviz delivery_note) must be signed
    // explicitly or the unauthenticated static route will 401 on the redirect.
    // Short TTL: the redirect is followed immediately by the signed-in caller.
    const target = isUploadUrl(fileUrl)
      ? signUploadUrl(
          fileUrl,
          this.config.getOrThrow<string>('SUPABASE_JWT_SECRET'),
          Date.now(),
          UPLOADS_RESPONSE_TTL_SEC,
        )
      : fileUrl;
    res.redirect(target);
  }
}
