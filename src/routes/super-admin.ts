import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import prisma from '../lib/prisma';
import { protect } from '../middleware/auth';
import { AppError } from '../middleware/error';
import { applyTenantScope } from '../utils/tenantScope';
import { TokenAllocationService } from '../services/billing/TokenAllocationService';

export default async function superAdminRoutes(fastify: FastifyInstance, options: FastifyPluginOptions) {

  // @route   GET /api/super-admin/tenants-usage
  // @desc    Get tenant leaderboard with token usage, session volume, and API costs
  fastify.get('/tenants-usage', { preHandler: protect }, async (request, reply) => {
    if (request.user?.roleLevel !== 'L0_PLATFORM' && request.user?.role !== 'super_admin') {
      throw new AppError('Access denied: Platform Admin privilege required', 403);
    }

    const { startDate, endDate, period } = request.query as any;

    let dateFilter: any = {};
    const now = new Date();

    if (startDate || endDate) {
      if (startDate) dateFilter.gte = new Date(startDate);
      if (endDate) dateFilter.lte = new Date(endDate);
    } else if (period && period !== 'all') {
      let days = 30;
      if (period === '24h') days = 1;
      else if (period === '3d') days = 3;
      else if (period === '7d') days = 7;
      else if (period === '30d') days = 30;

      dateFilter.gte = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    }

    const sessionWhere: any = {};
    const logWhere: any = {};

    if (Object.keys(dateFilter).length > 0) {
      sessionWhere.createdAt = dateFilter;
      logWhere.createdAt = dateFilter;
    }

    const [tenants, sessionGroups, logGroups] = await Promise.all([
      prisma.tenant.findMany({
        where: applyTenantScope({}, request.user, 'Tenant'),
        select: {
          id: true,
          name: true,
          slug: true,
          status: true,
          TenantLimit: {
            select: {
              maxConversations: true
            }
          },
          Subscription: {
            select: {
              status: true
            }
          }
        }
      }),
      prisma.visitorSession.groupBy({
        by: ['tenantId'],
        where: applyTenantScope({ ...sessionWhere, tenantId: { not: null } }, request.user),
        _count: { id: true },
        _sum: { totalInputTokens: true, totalOutputTokens: true, estimatedCost: true }
      }),
      prisma.aiLog.groupBy({
        by: ['tenantId'],
        where: applyTenantScope(logWhere, request.user),
        _count: { id: true },
        _sum: { promptTokens: true, completionTokens: true, estimatedCost: true }
      })
    ]);

    const sessionMap = new Map(sessionGroups.map(g => [g.tenantId, g]));
    const logMap = new Map(logGroups.map(g => [g.tenantId, g]));

    const tenantUsage = tenants.map((t) => {
      const sessionStats = sessionMap.get(t.id);
      const logStats = logMap.get(t.id);

      const sessionCount = sessionStats?._count.id || 0;
      const promptTokens = (sessionStats?._sum.totalInputTokens || 0) || (logStats?._sum.promptTokens || 0);
      const completionTokens = (sessionStats?._sum.totalOutputTokens || 0) || (logStats?._sum.completionTokens || 0);
      const totalTokens = promptTokens + completionTokens;
      const totalCost = (sessionStats?._sum.estimatedCost || 0) || (logStats?._sum.estimatedCost || 0);

      const limit = t.TenantLimit?.maxConversations || 1000;
      const quotaPercentage = limit > 0 ? Math.min(100, Math.round((sessionCount / limit) * 100)) : 0;

      return {
        id: t.id,
        name: t.name,
        slug: t.slug,
        status: t.status,
        plan: t.Subscription && t.Subscription.length > 0 ? t.Subscription[0].status : 'Standard Plan',
        sessionCount,
        promptTokens,
        completionTokens,
        totalTokens,
        totalCost: Math.round(totalCost * 1000000) / 1000000,
        quotaLimit: limit,
        quotaPercentage
      };
    });

    // Sort leaderboard by total tokens descending
    tenantUsage.sort((a, b) => b.totalTokens - a.totalTokens);

    return {
      status: 'success',
      data: tenantUsage
    };
  });

  // @route   GET /api/super-admin/export-usage
  // @desc    Export usage metrics as CSV string for auditing and accounting
  fastify.get('/export-usage', { preHandler: protect }, async (request, reply) => {
    if (request.user?.roleLevel !== 'L0_PLATFORM' && request.user?.role !== 'super_admin') {
      throw new AppError('Access denied: Platform Admin privilege required', 403);
    }

    const { startDate, endDate, period } = request.query as any;

    let dateFilter: any = {};
    if (startDate || endDate) {
      if (startDate) dateFilter.gte = new Date(startDate);
      if (endDate) dateFilter.lte = new Date(endDate);
    } else if (period && period !== 'all') {
      let days = 30;
      if (period === '24h') days = 1;
      else if (period === '3d') days = 3;
      else if (period === '7d') days = 7;
      else if (period === '30d') days = 30;

      dateFilter.gte = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    }

    const logWhere: any = {};
    if (Object.keys(dateFilter).length > 0) {
      logWhere.createdAt = dateFilter;
    }

    const logs = await prisma.aiLog.findMany({
      where: applyTenantScope(logWhere, request.user),
      select: {
        id: true,
        tenantId: true,
        mode: true,
        modelUsed: true,
        promptTokens: true,
        completionTokens: true,
        estimatedCost: true,
        latencyMs: true,
        fallbackTriggered: true,
        createdAt: true
      },
      orderBy: { createdAt: 'desc' },
      take: 5000
    });

    const headers = ['Log ID', 'Tenant ID', 'Mode', 'Model', 'Prompt Tokens', 'Completion Tokens', 'Total Tokens', 'Cost (USD)', 'Latency (ms)', 'Fallback', 'Timestamp'];
    const rows = logs.map(l => [
      l.id,
      l.tenantId,
      l.mode,
      l.modelUsed,
      l.promptTokens,
      l.completionTokens,
      l.promptTokens + l.completionTokens,
      l.estimatedCost.toFixed(6),
      l.latencyMs,
      l.fallbackTriggered ? 'Yes' : 'No',
      new Date(l.createdAt).toISOString()
    ]);

    const csvContent = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');

    reply
      .header('Content-Type', 'text/csv')
      .header('Content-Disposition', `attachment; filename="v3c-usage-report-${new Date().toISOString().split('T')[0]}.csv"`)
      .send(csvContent);
  });

  // @route   GET /api/super-admin/all-accounts
  // @desc    List all user accounts and their tenants (restricted exclusively to admin@example.com)
  fastify.get('/all-accounts', { preHandler: protect }, async (request, reply) => {
    const email = request.user?.email?.toLowerCase();
    if (email !== 'admin@example.com') {
      throw new AppError('Access denied: This page is restricted to admin@example.com.', 403);
    }

    const [users, totalTenants, tokenMap] = await Promise.all([
      prisma.user.findMany({
        orderBy: { id: 'asc' },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          status: true,
          createdAt: true,
          lastLogin: true,
          Tenant: {
            select: {
              id: true,
              name: true,
              slug: true,
              status: true
            }
          }
        }
      }),
      prisma.tenant.count(),
      TokenAllocationService.getAllTenantsTokenMap()
    ]);

    const enrichedUsers = users.map((u) => {
      const status = u.Tenant?.id ? tokenMap.get(u.Tenant.id) : undefined;
      return {
        ...u,
        tokenUsage: status || {
          tenantId: u.Tenant?.id || '',
          text: { used: 0, limit: null, remaining: null, percent: 0, depleted: false },
          voice: { used: 0, limit: null, remaining: null, percent: 0, depleted: false }
        }
      };
    });

    return {
      status: 'success',
      data: {
        users: enrichedUsers,
        totalUsers: enrichedUsers.length,
        totalTenants
      }
    };
  });

  // @route   PUT /api/super-admin/tenants/:tenantId/token-allocation
  // @desc    Top up (add) or set separate Text & Voice token limits for a tenant (admin@example.com only)
  fastify.put('/tenants/:tenantId/token-allocation', { preHandler: protect }, async (request, reply) => {
    const email = request.user?.email?.toLowerCase();
    if (email !== 'admin@example.com') {
      throw new AppError('Access denied: Only admin@example.com can allocate tokens.', 403);
    }

    const { tenantId } = request.params as { tenantId: string };
    const body = (request.body || {}) as {
      mode?: 'topup' | 'set';
      textTokenLimit?: number | null;
      voiceTokenLimit?: number | null;
      note?: string;
    };

    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, name: true }
    });
    if (!tenant) {
      throw new AppError('Tenant not found.', 404);
    }

    if (body.mode === 'topup') {
      await TokenAllocationService.topUpAllocation(tenantId, {
        textTokens: Number(body.textTokenLimit || 0),
        voiceTokens: Number(body.voiceTokenLimit || 0),
        note: body.note,
        allocatedBy: request.user?.email || 'admin@example.com'
      });
    } else {
      await TokenAllocationService.setAllocation(tenantId, {
        textTokenLimit: body.textTokenLimit,
        voiceTokenLimit: body.voiceTokenLimit
      });
    }

    const [updatedStatus, topups] = await Promise.all([
      TokenAllocationService.getTenantTokenStatus(tenantId),
      TokenAllocationService.getTopupHistory(tenantId)
    ]);

    return {
      status: 'success',
      data: {
        ...updatedStatus,
        topups
      }
    };
  });

  // @route   GET /api/super-admin/tenants/:tenantId/token-topups
  // @desc    Get mobile-style token top-up history for a tenant (admin@example.com only)
  fastify.get('/tenants/:tenantId/token-topups', { preHandler: protect }, async (request) => {
    const email = request.user?.email?.toLowerCase();
    if (email !== 'admin@example.com') {
      throw new AppError('Access denied: Only admin@example.com can view top-up history.', 403);
    }

    const { tenantId } = request.params as { tenantId: string };
    const [status, topups] = await Promise.all([
      TokenAllocationService.getTenantTokenStatus(tenantId),
      TokenAllocationService.getTopupHistory(tenantId)
    ]);

    return {
      status: 'success',
      data: {
        ...status,
        topups
      }
    };
  });

  // @route   DELETE /api/super-admin/accounts/:userId
  // @desc    Delete a user account AND its associated tenant/workspace (admin@example.com only)
  fastify.delete('/accounts/:userId', { preHandler: protect }, async (request, reply) => {
    const email = request.user?.email?.toLowerCase();
    if (email !== 'admin@example.com') {
      throw new AppError('Access denied: Only admin@example.com can delete accounts.', 403);
    }

    const { userId } = request.params as { userId: string };
    const id = parseInt(userId, 10);
    if (!Number.isFinite(id)) {
      throw new AppError('Invalid user ID.', 400);
    }

    const targetUser = await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        name: true,
        tenantId: true,
        Tenant: { select: { id: true, name: true, slug: true } }
      }
    });

    if (!targetUser) {
      throw new AppError('User account not found.', 404);
    }

    if (targetUser.email.toLowerCase() === 'admin@example.com') {
      throw new AppError('Cannot delete the primary admin@example.com account.', 400);
    }

    const tenantId = targetUser.tenantId;

    // Inspect existing public tables once so missing/unmigrated tables are safely skipped
    const existingTableRows = await prisma.$queryRawUnsafe<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
    );
    const existingTables = new Set(existingTableRows.map((r) => r.table_name));

    await prisma.$transaction(async (tx) => {
      if (!tenantId) {
        if (existingTables.has('AuditLog')) await tx.auditLog.deleteMany({ where: { userId: id } });
        if (existingTables.has('Notification')) await tx.notification.deleteMany({ where: { userId: id } });
        if (existingTables.has('Subscription')) await tx.subscription.deleteMany({ where: { userId: id } });
        if (existingTables.has('RefreshToken')) await tx.refreshToken.deleteMany({ where: { userId: id } });
        if (existingTables.has('UserSession')) await tx.userSession.deleteMany({ where: { userId: id } });
        if (existingTables.has('UserRole')) await tx.userRole.deleteMany({ where: { userId: id } });
        if (existingTables.has('AdminProfile')) await tx.adminProfile.deleteMany({ where: { userId: id } });
        await tx.user.delete({ where: { id } });
        return;
      }

      // Find all user IDs belonging to this tenant so we delete their user-scoped rows too
      const tenantUsers = await tx.user.findMany({
        where: { tenantId },
        select: { id: true }
      });
      const userIds = Array.from(new Set([id, ...tenantUsers.map((u) => u.id)]));

      // 1. Delete deepest child records referencing Tenant / Agent / Session / Lead / User
      if (existingTables.has('ConversationEvaluation')) await tx.conversationEvaluation.deleteMany({ where: { tenantId } });
      if (existingTables.has('Conversation')) await tx.conversation.deleteMany({ where: { tenantId } });
      if (existingTables.has('GuardrailLog')) await tx.guardrailLog.deleteMany({ where: { tenantId } });
      if (existingTables.has('IntegrationLog')) await tx.integrationLog.deleteMany({ where: { tenantId } });
      if (existingTables.has('Note')) await tx.note.deleteMany({ where: { tenantId } });
      if (existingTables.has('AiLog')) await tx.aiLog.deleteMany({ where: { tenantId } });
      if (existingTables.has('Escalation')) await tx.escalation.deleteMany({ where: { tenantId } });
      if (existingTables.has('InterestedClient')) await tx.interestedClient.deleteMany({ where: { tenantId } });
      if (existingTables.has('PotentialClient')) await tx.potentialClient.deleteMany({ where: { tenantId } });
      if (existingTables.has('VoipCall')) await tx.voipCall.deleteMany({ where: { tenantId } });
      if (existingTables.has('AuditLog')) await tx.auditLog.deleteMany({ where: { OR: [{ tenantId }, { userId: { in: userIds } }] } });
      if (existingTables.has('Notification')) await tx.notification.deleteMany({ where: { OR: [{ tenantId }, { userId: { in: userIds } }] } });

      // 2. Delete sessions, leads, visitors
      if (existingTables.has('Lead')) await tx.lead.deleteMany({ where: { tenantId } });
      if (existingTables.has('VisitorSession')) await tx.visitorSession.deleteMany({ where: { tenantId } });
      if (existingTables.has('Visitor')) await tx.visitor.deleteMany({ where: { tenantId } });

      // 3. Delete RAG / KB / agent config records
      if (existingTables.has('DocumentChunk')) await tx.documentChunk.deleteMany({ where: { tenantId } });
      if (existingTables.has('llamaindexnode')) await tx.llamaindexnode.deleteMany({ where: { tenant_id: tenantId } });
      if (existingTables.has('CrawledPage')) await tx.crawledPage.deleteMany({ where: { tenantId } });
      if (existingTables.has('KnowledgeBaseEntry')) await tx.knowledgeBaseEntry.deleteMany({ where: { tenantId } });
      if (existingTables.has('QuickQuestion')) await tx.quickQuestion.deleteMany({ where: { tenantId } });
      if (existingTables.has('AgentTopicLink')) await tx.agentTopicLink.deleteMany({ where: { tenantId } });
      if (existingTables.has('RetrievalConfig')) await tx.retrievalConfig.deleteMany({ where: { tenantId } });
      if (existingTables.has('GuardrailConfig')) await tx.guardrailConfig.deleteMany({ where: { tenantId } });
      if (existingTables.has('Persona')) await tx.persona.deleteMany({ where: { tenantId } });
      if (existingTables.has('WidgetConfig')) await tx.widgetConfig.deleteMany({ where: { tenantId } });

      // 4. Delete agents, knowledge bases, integrations, billing & config
      const adminProfiles = existingTables.has('AdminProfile')
        ? await tx.adminProfile.findMany({
            where: { OR: [{ tenantId }, { userId: { in: userIds } }] },
            select: { id: true }
          })
        : [];
      const adminProfileIds = adminProfiles.map((p) => p.id);

      if (existingTables.has('Agent')) await tx.agent.deleteMany({ where: { tenantId } });
      if (existingTables.has('KnowledgeBase')) await tx.knowledgeBase.deleteMany({ where: { tenantId } });
      if (existingTables.has('Integration')) await tx.integration.deleteMany({ where: { tenantId } });
      if (existingTables.has('VoipConfig')) await tx.voipConfig.deleteMany({ where: { tenantId } });
      if (existingTables.has('Secret')) await tx.secret.deleteMany({ where: { tenantId } });
      if (existingTables.has('Configuration')) await tx.configuration.deleteMany({ where: { tenantId } });
      if (existingTables.has('Invoice')) await tx.invoice.deleteMany({ where: { tenantId } });
      if (existingTables.has('PaymentIdempotencyLedger')) await tx.paymentIdempotencyLedger.deleteMany({ where: { tenantId } });
      if (existingTables.has('PaymentMethod')) {
        await tx.paymentMethod.deleteMany({
          where: adminProfileIds.length > 0
            ? { OR: [{ tenantId }, { adminProfileId: { in: adminProfileIds } }] }
            : { tenantId }
        });
      }
      if (existingTables.has('Subscription')) await tx.subscription.deleteMany({ where: { OR: [{ tenantId }, { userId: { in: userIds } }] } });
      if (existingTables.has('Plan')) await tx.plan.deleteMany({ where: { tenantId } });
      if (existingTables.has('Product')) await tx.product.deleteMany({ where: { tenantId } });
      if (existingTables.has('Usage')) await tx.usage.deleteMany({ where: { tenantId } });

      // 5. Delete auth/RBAC/team records
      if (existingTables.has('RefreshToken')) await tx.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
      if (existingTables.has('UserSession')) await tx.userSession.deleteMany({ where: { OR: [{ tenantId }, { userId: { in: userIds } }] } });
      if (existingTables.has('UserRole')) await tx.userRole.deleteMany({ where: { OR: [{ tenantId }, { userId: { in: userIds } }] } });
      if (existingTables.has('AdminProfile')) await tx.adminProfile.deleteMany({ where: { OR: [{ tenantId }, { userId: { in: userIds } }] } });
      if (existingTables.has('TeamMember')) await tx.teamMember.deleteMany({ where: { tenantId } });

      // 6. Delete user accounts first, then tenant-owned structural records
      await tx.user.deleteMany({ where: { id: { in: userIds } } });

      if (existingTables.has('Role')) await tx.role.deleteMany({ where: { tenantId } });
      if (existingTables.has('Department')) await tx.department.deleteMany({ where: { tenantId } });
      if (existingTables.has('Domain')) await tx.domain.deleteMany({ where: { tenantId } });
      if (existingTables.has('TenantLimit')) await tx.tenantLimit.deleteMany({ where: { tenantId } });

      // 7. Finally delete the tenant / workspace itself
      await tx.tenant.delete({ where: { id: tenantId } });
    });

    return {
      status: 'success',
      data: {
        deletedUserId: id,
        deletedEmail: targetUser.email,
        deletedTenantId: tenantId,
        deletedTenantName: targetUser.Tenant?.name || null
      }
    };
  });
}
