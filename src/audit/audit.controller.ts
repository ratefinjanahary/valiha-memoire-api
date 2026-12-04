import {
  BadRequestException,
  Body,
  Controller,
  DefaultValuePipe,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuditService } from './audit.service.js';
import { AuditAction } from '../common/audit.actions.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { RolesGuard } from '../auth/guards/roles.guard.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { Role } from '../auth/role.enum.js';

const MAX_BULK_DELETE = 100;
const MAX_SEARCH_LENGTH = 100;
const KNOWN_ACTIONS = new Set<string>(Object.values(AuditAction));

/** "from" / "to" : date ISO (ex. 2026-12-03T00:00:00.000Z) */
function parseDate(value: string | undefined, name: string): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestException(`"${name}" doit être une date ISO valide`);
  }
  return date;
}

/** "action=LOGIN,REGISTER" -> ['LOGIN', 'REGISTER']. Les actions inconnues sont écartées. */
function parseActions(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  return value
    .split(',')
    .map((a) => a.trim())
    .filter((a) => KNOWN_ACTIONS.has(a));
}

@Controller('api/audit')
@UseGuards(JwtAuthGuard, RolesGuard)
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  @Roles(Role.ADMIN)
  @Get()
  async getAuditLogs(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
    @Query('q') q?: string,
    @Query('action') action?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.auditService.findAll({
      page,
      limit,
      q: q?.trim().slice(0, MAX_SEARCH_LENGTH) || undefined,
      actions: parseActions(action),
      from: parseDate(from, 'from'),
      to: parseDate(to, 'to'),
    });
  }

  @Roles(Role.ADMIN)
  @Delete(':id')
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    // ⚠️ adapte `req.user?.id` à ce que ta JwtStrategy met dans req.user (id, userId, sub…)
    @Req() req: { user?: { id?: string } },
  ) {
    return this.auditService.remove(id, req.user?.id);
  }

  // POST plutôt que DELETE + body : certains proxys suppriment le body des DELETE
  @Roles(Role.ADMIN)
  @Post('bulk-delete')
  @HttpCode(200)
  async removeMany(
    @Body('ids') ids: unknown,
    @Req() req: { user?: { id?: string } },
  ) {
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > MAX_BULK_DELETE ||
      !ids.every((id) => typeof id === 'string')
    ) {
      throw new BadRequestException(
        `"ids" doit être un tableau de 1 à ${MAX_BULK_DELETE} identifiants`,
      );
    }

    return this.auditService.removeMany(ids as string[], req.user?.id);
  }
}