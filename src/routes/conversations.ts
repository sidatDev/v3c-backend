import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import { protect } from '../middleware/auth';
import { restrictTo } from '../middleware/rbac';
import { parsePagination, formatPaginatedResponse } from '../utils/pagination';
import { AppError } from '../middleware/error';
import { applyTenantScope } from '../utils/tenantScope';

export default async function conversationsRoutes(fastify: FastifyInstance, options: FastifyPluginOptions) {

  // @route   GET /api/conversations
  // @desc    Get paginated list of aggregated visitor sessions for tenant
  fastify.get('/', { preHandler: [protect, restrictTo('conversations', 'view')] }, async (request, reply) => {
    const user = request.user!;
    const db = request.prisma;

    const { page, limit, skip, sortBy, sortOrder, search } = parsePagination(request, 'createdAt', 'desc');
    const query = (request.query as any) || {};
    const { period, startDate, endDate, channel } = query;

    const baseWhere: any = {
      // Only include sessions that have exchanged messages
      Conversation: { some: {} }
    };

    if (search) {
      baseWhere.OR = [
        { Lead: { some: { name: { contains: search, mode: 'insensitive' } } } },
        { Lead: { some: { email: { contains: search, mode: 'insensitive' } } } },
        { Conversation: { some: { message: { contains: search, mode: 'insensitive' } } } },
      ];
    }

    if (channel && (channel === 'chat' || channel === 'voice')) {
      baseWhere.channel = channel;
    }

    const dateFilter: any = {};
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

    if (Object.keys(dateFilter).length > 0) {
      baseWhere.createdAt = dateFilter;
    }

    const scopedWhere = applyTenantScope(baseWhere, user, 'VisitorSession');

    const [sessions, total] = await Promise.all([
      db.visitorSession.findMany({
        where: scopedWhere,
        skip,
        take: limit,
        orderBy: { [sortBy]: sortOrder },
        include: {
          Lead: {
            select: { id: true, name: true, email: true, phone: true, status: true }
          },
          Agent: {
            select: { id: true, name: true }
          },
          Conversation: {
            take: 1,
            orderBy: { createdAt: 'desc' },
            select: { id: true, message: true, createdAt: true, sender: true }
          }
        }
      }),
      db.visitorSession.count({ where: scopedWhere })
    ]);

    // Map sessions to formatted conversation items
    const conversations = sessions.map((session: any) => {
      const latestMsg = session.Conversation[0];
      const primaryLead = session.Lead[0] || null;

      return {
        id: session.id,
        message: latestMsg?.message || 'No messages',
        sender: latestMsg?.sender || 'visitor',
        createdAt: latestMsg?.createdAt || session.createdAt,
        Lead: primaryLead,
        Agent: session.Agent || null,
        VisitorSession: {
          id: session.id,
          channel: session.channel || 'chat',
          referrer: session.referrer,
          landingPage: session.landingPage,
          startedAt: session.startedAt,
          status: session.status,
          ipAddress: session.ipAddress,
          country: session.country,
          browser: session.browser,
          device: session.device,
          utmSource: session.utmSource,
          utmMedium: session.utmMedium,
          utmCampaign: session.utmCampaign,
          utmTerm: session.utmTerm,
          utmContent: session.utmContent
        }
      };
    });

    return formatPaginatedResponse(conversations, total, { page, limit });
  });

  // @route   GET /api/conversations/export-csv
  // @desc    Export CSV usage report for tenant conversations with token & billing calculations
  fastify.get('/export-csv', { preHandler: [protect, restrictTo('conversations', 'view')] }, async (request, reply) => {
    const user = request.user!;
    const db = request.prisma;

    const query = (request.query as any) || {};
    const { period, startDate, endDate, channel } = query;

    const baseWhere: any = {
      Conversation: { some: {} }
    };

    if (channel && (channel === 'chat' || channel === 'voice')) {
      baseWhere.channel = channel;
    }

    const dateFilter: any = {};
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

    if (Object.keys(dateFilter).length > 0) {
      baseWhere.createdAt = dateFilter;
    }

    const scopedWhere = applyTenantScope(baseWhere, user, 'VisitorSession');
    const aiLogScopedWhere = applyTenantScope(Object.keys(dateFilter).length > 0 ? { createdAt: dateFilter } : {}, user);

    const [sessions, aiLogs] = await Promise.all([
      db.visitorSession.findMany({
        where: scopedWhere,
        orderBy: { createdAt: 'desc' },
        take: 5000,
        include: {
          Lead: { select: { name: true, email: true } },
          Agent: { select: { name: true } },
          Conversation: {
            take: 1,
            orderBy: { createdAt: 'desc' },
            select: { message: true, sender: true }
          }
        }
      }),
      db.aiLog.findMany({
        where: aiLogScopedWhere,
        select: { promptTokens: true, completionTokens: true, estimatedCost: true }
      })
    ]);

    const totalPromptTokens = aiLogs.reduce((acc: number, l: any) => acc + (l.promptTokens || 0), 0);
    const totalCompletionTokens = aiLogs.reduce((acc: number, l: any) => acc + (l.completionTokens || 0), 0);
    const totalCost = aiLogs.reduce((acc: number, l: any) => acc + (l.estimatedCost || 0), 0);

    const headers = [
      'Session ID',
      'Timestamp',
      'Channel',
      'Latest Sender',
      'Lead Name',
      'Lead Email',
      'Agent',
      'Latest Message'
    ];

    const rows = sessions.map((s: any) => [
      s.id,
      new Date(s.createdAt).toISOString(),
      `"${s.channel === 'voice' ? 'Realtime Voice' : 'Text Chat'}"`,
      `"${(s.Conversation[0]?.sender || 'visitor').replace(/"/g, '""')}"`,
      `"${(s.Lead[0]?.name || '').replace(/"/g, '""')}"`,
      `"${(s.Lead[0]?.email || '').replace(/"/g, '""')}"`,
      `"${(s.Agent?.name || '').replace(/"/g, '""')}"`,
      `"${(s.Conversation[0]?.message || '').replace(/"/g, '""').replace(/\n/g, ' ')}"`
    ]);

    const summaryHeader = `\n"--- BILLING & AUDITING USAGE SUMMARY ---"`;
    const summaryRows = [
      `Total Session Volume,${sessions.length}`,
      `Total Telemetry Logs,${aiLogs.length}`,
      `Total Prompt Tokens,${totalPromptTokens}`,
      `Total Completion Tokens,${totalCompletionTokens}`,
      `Total Token Usage,${totalPromptTokens + totalCompletionTokens}`,
      `Total Cost Calculation (USD),$${totalCost.toFixed(6)}`
    ].join('\n');

    const csvContent = [headers.join(','), ...rows.map((r: any) => r.join(',')), summaryHeader, summaryRows].join('\n');

    reply
      .header('Content-Type', 'text/csv')
      .header('Content-Disposition', `attachment; filename="v3c-conversations-usage-${new Date().toISOString().split('T')[0]}.csv"`)
      .send(csvContent);
  });

  // @route   GET /api/conversations/:id
  // @desc    Get single conversation/session detail with full transcript messages
  fastify.get('/:id', { preHandler: [protect, restrictTo('conversations', 'view')] }, async (request, reply) => {
    const user = request.user!;
    const db = request.prisma;
    const paramId = parseInt((request.params as any).id);

    if (isNaN(paramId)) {
      throw new AppError('Invalid Conversation ID', 400);
    }

    // Try finding VisitorSession first by ID scoped to tenant
    let session = await db.visitorSession.findFirst({
      where: applyTenantScope({ id: paramId }, user, 'VisitorSession'),
      include: {
        Lead: true,
        Agent: true,
        Domain: true
      }
    });

    let conversation: any = null;

    if (session) {
      const latestConv = await db.conversation.findFirst({
        where: applyTenantScope({ visitorSessionId: session.id }, user, 'Conversation'),
        orderBy: { createdAt: 'desc' },
        include: { Lead: true, Agent: true, Domain: true }
      });

      conversation = latestConv
        ? {
            ...latestConv,
            Agent: latestConv.Agent || session.Agent || null,
            Lead: latestConv.Lead || session.Lead[0] || null,
            VisitorSession: {
              id: session.id,
              channel: session.channel || 'chat',
              referrer: session.referrer,
              landingPage: session.landingPage,
              startedAt: session.startedAt,
              status: session.status,
              ipAddress: session.ipAddress
            }
          }
        : {
            id: session.id,
            message: 'Session started',
            sender: 'visitor',
            createdAt: session.createdAt,
            tenantId: session.tenantId,
            Lead: session.Lead[0] || null,
            Agent: session.Agent || null,
            VisitorSession: {
              id: session.id,
              channel: session.channel || 'chat',
              referrer: session.referrer,
              landingPage: session.landingPage,
              startedAt: session.startedAt,
              status: session.status,
              ipAddress: session.ipAddress
            }
          };
    } else {
      // Fallback: try finding Conversation record by ID scoped to tenant
      conversation = await db.conversation.findFirst({
        where: applyTenantScope({ id: paramId }, user, 'Conversation'),
        include: {
          Lead: true,
          Agent: true,
          Domain: true,
          Visitor: true,
          VisitorSession: true
        }
      });

      if (!conversation) {
        throw new AppError('Conversation not found', 404);
      }
      session = conversation.VisitorSession as any;
    }

    const visitorSessionId = session?.id || conversation.visitorSessionId;

    let transcriptMessages: any[] = [];
    if (visitorSessionId) {
      transcriptMessages = await db.conversation.findMany({
        where: applyTenantScope({ visitorSessionId }, user, 'Conversation'),
        orderBy: { createdAt: 'asc' },
        include: {
          Lead: {
            select: { id: true, name: true, email: true }
          },
          Agent: {
            select: { id: true, name: true }
          }
        }
      });
    } else {
      transcriptMessages = [conversation];
    }

    return {
      status: 'success',
      data: {
        conversation,
        transcript: transcriptMessages
      }
    };
  });

  // @route   DELETE /api/conversations/:id
  // @desc    Delete single session or conversation transcript
  fastify.delete('/:id', { preHandler: [protect, restrictTo('conversations', 'view')] }, async (request, reply) => {
    const user = request.user!;
    const roleLevel = user.roleLevel || (user.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');
    if (roleLevel === 'L4_AGENT') {
      throw new AppError('Access denied: Agents cannot delete conversations', 403);
    }
    const paramId = parseInt((request.params as any).id);

    if (isNaN(paramId)) {
      throw new AppError('Invalid Conversation ID', 400);
    }

    const db = request.prisma;

    // Execute atomic cascaded deletion within scoped transaction under PostgreSQL RLS
    await db.$scopedTransaction(async (tx: any) => {
      // Try finding VisitorSession first by ID scoped to tenant
      const session = await tx.visitorSession.findFirst({
        where: applyTenantScope({ id: paramId }, user, 'VisitorSession')
      });

      if (session) {
        // Unlink or clean up related child records first to satisfy relational constraints
        await tx.conversationEvaluation.deleteMany({
          where: { visitorSessionId: session.id }
        }).catch(() => {});

        await tx.lead.updateMany({
          where: { visitorSessionId: session.id },
          data: { visitorSessionId: null }
        }).catch(() => {});

        await tx.interestedClient.updateMany({
          where: { visitorSessionId: session.id },
          data: { visitorSessionId: null }
        }).catch(() => {});

        await tx.conversation.deleteMany({
          where: { visitorSessionId: session.id }
        });

        await tx.visitorSession.delete({
          where: { id: session.id }
        });
      } else {
        const conversation = await tx.conversation.findFirst({
          where: applyTenantScope({ id: paramId }, user, 'Conversation')
        });

        if (!conversation) {
          throw new AppError('Conversation not found', 404);
        }

        if (conversation.visitorSessionId) {
          await tx.conversationEvaluation.deleteMany({
            where: { visitorSessionId: conversation.visitorSessionId }
          }).catch(() => {});

          await tx.lead.updateMany({
            where: { visitorSessionId: conversation.visitorSessionId },
            data: { visitorSessionId: null }
          }).catch(() => {});

          await tx.interestedClient.updateMany({
            where: { visitorSessionId: conversation.visitorSessionId },
            data: { visitorSessionId: null }
          }).catch(() => {});

          await tx.conversation.deleteMany({
            where: { visitorSessionId: conversation.visitorSessionId }
          });

          await tx.visitorSession.delete({
            where: { id: conversation.visitorSessionId }
          }).catch(() => {});
        } else {
          await tx.conversation.delete({
            where: { id: paramId }
          });
        }
      }
    });

    return {
      status: 'success',
      message: 'Conversation deleted successfully'
    };
  });
}