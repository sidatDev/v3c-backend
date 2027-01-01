import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import prisma from '../lib/prisma';
import { protect } from '../middleware/auth';
import { parsePagination, formatPaginatedResponse } from '../utils/pagination';
import { AppError } from '../middleware/error';

export default async function contactsRoutes(fastify: FastifyInstance, _options: FastifyPluginOptions) {
  // @route   GET /api/contacts
  // @desc    Get paginated contact list (form + silent metadata) scoped to tenant, latest first
  fastify.get('/', { preHandler: protect }, async (request) => {
    const user = request.user!;
    const { page, limit, skip, search } = parsePagination(request, 'createdAt', 'desc');
    const isSuperAdmin = user.role === 'super_admin' || user.roleLevel === 'L0_PLATFORM';
    const query = (request.query as any) || {};
    const requestedTenantId = (request.headers['x-tenant-id'] as string | undefined)?.trim();

    const effectiveTenantId =
      (isSuperAdmin && (query.tenantId || requestedTenantId)) ||
      user.activeTenantId ||
      user.tenantId;

    const conditions: string[] = [];
    const params: any[] = [];

    if (!isSuperAdmin || (effectiveTenantId && effectiveTenantId !== 'all')) {
      if (!effectiveTenantId) {
        return formatPaginatedResponse([], 0, { page, limit });
      }
      params.push(effectiveTenantId);
      conditions.push(`"tenantId" = $${params.length}`);
    }

    if (search && search.trim()) {
      params.push(`%${search.trim()}%`);
      const idx = params.length;
      conditions.push(
        `("name" ILIKE $${idx} OR "email" ILIKE $${idx} OR "phone" ILIKE $${idx} OR "location" ILIKE $${idx} OR "ipAddress" ILIKE $${idx})`
      );
    }

    const filterField = typeof query.filterField === 'string' ? query.filterField.trim() : '';
    const filterValue = typeof query.filterValue === 'string' ? query.filterValue.trim() : '';
    const deviceType = typeof query.deviceType === 'string' ? query.deviceType.trim() : '';
    const dateFrom = typeof query.dateFrom === 'string' ? query.dateFrom.trim() : '';
    const dateTo = typeof query.dateTo === 'string' ? query.dateTo.trim() : '';

    if (filterField === 'contact' && filterValue) {
      params.push(`%${filterValue}%`);
      const idx = params.length;
      conditions.push(`("name" ILIKE $${idx} OR "email" ILIKE $${idx})`);
    } else if (filterField === 'phone' && filterValue) {
      params.push(`%${filterValue}%`);
      conditions.push(`"phone" ILIKE $${params.length}`);
    } else if (filterField === 'ipAddress' && filterValue) {
      params.push(`%${filterValue}%`);
      conditions.push(`"ipAddress" ILIKE $${params.length}`);
    } else if (filterField === 'location' && filterValue) {
      params.push(`%${filterValue}%`);
      conditions.push(`"location" ILIKE $${params.length}`);
    } else if (filterField === 'deviceBrowser') {
      if (deviceType) {
        params.push(`%${deviceType}%`);
        conditions.push(`"device" ILIKE $${params.length}`);
      }
      if (filterValue) {
        params.push(`%${filterValue}%`);
        const idx = params.length;
        conditions.push(`("browser" ILIKE $${idx} OR "device" ILIKE $${idx})`);
      }
    } else if (filterField === 'date') {
      if (dateFrom) {
        params.push(new Date(dateFrom));
        conditions.push(`"createdAt" >= $${params.length}`);
      }
      if (dateTo) {
        const end = new Date(dateTo);
        if (dateTo.length === 10) {
          end.setHours(23, 59, 59, 999);
        }
        params.push(end);
        conditions.push(`"createdAt" <= $${params.length}`);
      }
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRows = await prisma.$queryRawUnsafe<{ total: number }[]>(
      `SELECT count(*)::int AS total FROM "Contact" ${whereClause}`,
      ...params
    );
    const total = Number(countRows[0]?.total || 0);

    const dataParams = [...params, limit, skip];
    const contacts = await prisma.$queryRawUnsafe<any[]>(
      `SELECT id, "tenantId", name, email, phone, message, "ipAddress", location, browser, device,
              "screenResolution", timezone, "browserLanguage", referrer, "landingPage",
              "utmSource", "utmMedium", "utmCampaign", "utmTerm", "utmContent",
              "visitorSessionId", "createdAt", "updatedAt"
       FROM "Contact"
       ${whereClause}
       ORDER BY "createdAt" DESC, id DESC
       LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
      ...dataParams
    );

    return formatPaginatedResponse(contacts, total, { page, limit });
  });

  // @route   DELETE /api/contacts/:id
  // @desc    Delete a single contact record (tenant-scoped)
  fastify.delete('/:id', { preHandler: protect }, async (request) => {
    const user = request.user!;
    const { id } = request.params as { id: string };
    const contactId = parseInt(id, 10);
    if (!Number.isFinite(contactId)) {
      throw new AppError('Invalid contact ID.', 400);
    }

    const isSuperAdmin = user.role === 'super_admin' || user.roleLevel === 'L0_PLATFORM';
    const tenantId = user.activeTenantId || user.tenantId;

    let deletedCount = 0;
    if (isSuperAdmin) {
      deletedCount = await prisma.$executeRawUnsafe(`DELETE FROM "Contact" WHERE id = $1`, contactId);
    } else {
      deletedCount = await prisma.$executeRawUnsafe(
        `DELETE FROM "Contact" WHERE id = $1 AND "tenantId" = $2`,
        contactId,
        tenantId
      );
    }

    if (deletedCount === 0) {
      throw new AppError('Contact not found.', 404);
    }

    return { status: 'success', data: { deletedId: contactId, deletedCount } };
  });
}
