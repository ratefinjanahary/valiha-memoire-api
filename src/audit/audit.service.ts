import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditAction } from '../common/audit.actions.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

export interface AuditFilters {
  page?: number;
  limit?: number;
  /** Recherche libre : détails, e-mail, nom ou prénom de l'utilisateur */
  q?: string;
  /** Liste d'actions autorisées (tableau vide = aucun résultat) */
  actions?: string[];
  from?: Date;
  to?: Date;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Enregistre une action auditée de façon asynchrone (fire-and-forget).
   * Ne bloque jamais l'appelant. Les erreurs sont loggées, pas propagées.
   */
  log(action: AuditAction, userId?: string, details?: string): void {
    this.prisma.auditLog.create({
      data: {
        action,
        userId: userId ?? null,
        details: details ?? null,
      },
    })
    .catch((err: unknown) =>
      this.logger.error(`AuditLog failed [${action}]`, err),
    );
  }

  async findAll(filters: AuditFilters = {}) {
    const limit = Math.min(Math.max(filters.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
    const page = Math.max(filters.page ?? 1, 1);
    const skip = (page - 1) * limit;

    const { q, actions, from, to } = filters;

    // Chaque critère est optionnel ; les ternaires évitent de spreader des valeurs non-objet.
    const where = {
      ...(actions !== undefined ? { action: { in: actions } } : {}),
      ...(from || to
        ? {
            createdAt: {
              ...(from ? { gte: from } : {}),
              ...(to ? { lte: to } : {}),
            },
          }
        : {}),
      ...(q
        ? {
            // `mode: 'insensitive'` : PostgreSQL / MongoDB. Sur MySQL, retire-le
            // (la collation est déjà insensible à la casse) ; non supporté sur SQLite.
            OR: [
              { details: { contains: q, mode: 'insensitive' as const } },
              {
                user: {
                  OR: [
                    { email: { contains: q, mode: 'insensitive' as const } },
                    { nom: { contains: q, mode: 'insensitive' as const } },
                    { prenom: { contains: q, mode: 'insensitive' as const } },
                  ],
                },
              },
            ],
          }
        : {}),
    };

    const [total, data] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({
        where,
        // `id` en second critère : pagination stable quand plusieurs entrées ont le même createdAt
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
        include: {
          user: {
            select: { nom: true, prenom: true, email: true, role: true },
          },
        },
      }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async remove(id: string, actorId?: string) {
    const { count } = await this.prisma.auditLog.deleteMany({ where: { id } });
    if (count === 0) {
      throw new NotFoundException("Entrée du journal d'audit introuvable");
    }

    this.log(AuditAction.AUDIT_LOG_DELETED, actorId, `1 entrée supprimée (${id})`);
    return { deleted: count };
  }

  async removeMany(ids: string[], actorId?: string) {
    const { count } = await this.prisma.auditLog.deleteMany({
      where: { id: { in: ids } },
    });

    this.log(AuditAction.AUDIT_LOG_DELETED, actorId, `${count} entrée(s) supprimée(s)`);
    return { deleted: count };
  }
}