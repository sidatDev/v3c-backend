import { FastifyInstance, FastifyPluginOptions, FastifyRequest } from 'fastify';
import { randomUUID } from 'crypto';
import WebSocket from 'ws';
import { prismaAuth } from '../lib/prisma';
import { protect } from '../middleware/auth';
import { verifyToken } from '../utils/jwt';
import { parsePagination, formatPaginatedResponse } from '../utils/pagination';
import { AppError } from '../middleware/error';
import { applyTenantScope } from '../utils/tenantScope';
import { RealtimeHub } from '../services/realtime/RealtimeHub';
import { ChatService } from '../services/ai/ChatService';
import { ConversationService } from '../services/ai/ConversationService';

/**
 * Resolves a visitor session and verifies tenant, department, and assigned-agent authorization
 * strictly using the caller's scoped Prisma client under PostgreSQL Row-Level Security.
 */
async function resolveSessionAndTenant(request: FastifyRequest, sessionId: number, dbOverride?: any) {
  const user = request.user;
  if (!user) {
    throw new AppError('You are not logged in. Please log in to get access.', 401);
  }

  const db = dbOverride || request.prisma;
  if (!db) {
    throw new AppError('Database authorization context is missing', 500);
  }

  const roleLevel = user.roleLevel || (user.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');
  const userTenant = user.activeTenantId || user.tenantId;

  const session = await db.visitorSession.findFirst({
    where: {
      id: sessionId,
      ...(roleLevel === 'L0_PLATFORM' ? {} : { tenantId: userTenant })
    },
    include: {
      Agent: true,
      User: true
    }
  });

  if (!session) {
    throw new AppError('Conversation session not found', 404);
  }

  // L3 Department Isolation
  if (roleLevel === 'L3_DEPARTMENT') {
    if (!user.departmentId) {
      throw new AppError('Forbidden: User has no assigned department', 403);
    }
    if (session.User?.departmentId && session.User.departmentId !== user.departmentId) {
      throw new AppError('Forbidden: Session belongs to another department', 403);
    }
  }

  // L4 Human Agent Isolation
  if (roleLevel === 'L4_AGENT') {
    const agentUserId = user.id ?? user.userId;
    const isAssigned =
      (session.agentId !== null && session.agentId === agentUserId) ||
      (session.assignedUserId !== null && session.assignedUserId === agentUserId);

    const isTakeover = request.url?.includes('/takeover');
    const isUnassigned = !session.agentId && !session.assignedUserId;
    if (!isAssigned && !(isTakeover && isUnassigned)) {
      throw new AppError('Forbidden: You can only access conversations assigned to you', 403);
    }
  }

  return { session, tenantId: session.tenantId || userTenant || '' };
}

export default async function inboxRoutes(fastify: FastifyInstance, options: FastifyPluginOptions) {

  // @route   WS /api/inbox/ws
  // @desc    Real-time WebSocket stream for tenant escalation alerts, takeover events & live messages
  //          Uses least-privileged prismaAuth (v3c_auth, NOBYPASSRLS) for legitimate token & session verification.
  fastify.get('/ws', { websocket: true }, async (connection: any, req: any) => {
    const socket: WebSocket = connection.socket || connection;

    // 1. Extract token from query params, auth header, or cookies
    const query = (req.query || {}) as { tenantId?: string; token?: string };
    let token = query.token;

    if (!token) {
      const authHeader = req.headers?.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.split(' ')[1];
      } else if (req.headers?.['sec-websocket-protocol']) {
        const protocols = req.headers['sec-websocket-protocol'].split(',').map((p: string) => p.trim());
        const bearer = protocols.find((p: string) => p.startsWith('bearer-') || p.startsWith('Bearer-') || p.startsWith('Bearer '));
        if (bearer) {
          token = bearer.replace(/^(bearer-|Bearer-|Bearer\s+)/i, '');
        }
      }
    }

    if (!token && req.cookies && req.cookies.token) {
      token = req.cookies.token;
    }

    if (!token && req.headers?.cookie) {
      const match = req.headers.cookie.match(/(?:^|;\s*)token=([^;]+)/);
      if (match) {
        token = decodeURIComponent(match[1]);
      }
    }

    if (!token) {
      socket.close(1008, 'Unauthorized: Missing authentication token');
      return;
    }

    // 2. Verify token signature and expiry
    let decoded: any;
    try {
      decoded = verifyToken(token);
    } catch (err) {
      socket.close(1008, 'Unauthorized: Invalid or expired token');
      return;
    }

    // 3. Verify active session in DB via least-privileged prismaAuth (v3c_auth)
    const session = await prismaAuth.userSession.findUnique({
      where: { token },
      include: {
        User: {
          include: {
            Tenant: true,
            UserRole: { include: { Role: true } }
          }
        }
      }
    });

    if (!session || !session.isActive || session.expiresAt < new Date() || session.User?.status !== 'active') {
      socket.close(1008, 'Unauthorized: Session invalid, expired, or user inactive');
      return;
    }

    const userRoles = session.User?.UserRole || [];
    let roleLevel = decoded.roleLevel;
    if (!roleLevel) {
      if (userRoles.some(ur => ur.Role.name === 'super_admin' || ur.Role.level === 'L0_PLATFORM')) {
        roleLevel = 'L0_PLATFORM';
      } else if (userRoles.some(ur => ur.Role.level === 'L1_GROUP')) {
        roleLevel = 'L1_GROUP';
      } else if (userRoles.some(ur => ur.Role.level === 'L2_COMPANY')) {
        roleLevel = 'L2_COMPANY';
      } else if (userRoles.some(ur => ur.Role.level === 'L3_DEPARTMENT')) {
        roleLevel = 'L3_DEPARTMENT';
      } else {
        roleLevel = 'L4_AGENT';
      }
    }

    const homeTenantId = session.User?.tenantId || decoded.tenantId;
    const userGroupId = session.User?.Tenant?.groupId || decoded.groupId;

    // 4. Determine and validate target tenant
    const headerTenant = req.headers?.['x-tenant-id'];
    const requestedTenantId =
      query.tenantId?.trim() ||
      (Array.isArray(headerTenant) ? headerTenant[0] : headerTenant)?.trim();

    let authorizedTenantId = homeTenantId;

    if (requestedTenantId && requestedTenantId !== homeTenantId) {
      if (roleLevel === 'L0_PLATFORM') {
        const exists = await prismaAuth.tenant.findUnique({ where: { id: requestedTenantId } });
        if (!exists) {
          socket.close(1008, 'Forbidden: Target tenant not found');
          return;
        }
        authorizedTenantId = requestedTenantId;
      } else if (roleLevel === 'L1_GROUP' && userGroupId) {
        const groupTenant = await prismaAuth.tenant.findFirst({
          where: { id: requestedTenantId, groupId: userGroupId }
        });
        if (!groupTenant) {
          socket.close(1008, 'Forbidden: Target tenant does not belong to your group');
          return;
        }
        authorizedTenantId = requestedTenantId;
      } else {
        socket.close(1008, 'Forbidden: Cross-tenant access denied');
        return;
      }
    }

    if (!authorizedTenantId) {
      socket.close(1008, 'Forbidden: No authorized tenant found');
      return;
    }

    RealtimeHub.registerClient(authorizedTenantId, socket, {
      userId: session.User?.id,
      roleLevel,
      departmentId: session.User?.departmentId
    });
  });

  // @route   GET /api/inbox
  // @desc    Get CRM Conversation Inbox sessions with filtering & pagination
  fastify.get('/', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const db = request.prisma;
    const query = request.query as any;
    const { page, limit, skip, sortBy, sortOrder } = parsePagination(request, 'createdAt', 'desc');

    const whereCondition: any = {};

    if (query.status) {
      whereCondition.conversationStatus = query.status;
    }

    if (query.channel) {
      whereCondition.channel = query.channel;
    }

    if (query.agentId) {
      whereCondition.aiAgentId = query.agentId;
    }

    if (query.fallbackOnly === 'true') {
      whereCondition.fallbackTriggered = true;
    }

    if (query.search) {
      whereCondition.OR = [
        { Lead: { some: { name: { contains: query.search, mode: 'insensitive' } } } },
        { Conversation: { some: { message: { contains: query.search, mode: 'insensitive' } } } }
      ];
    }

    const scopedWhere = applyTenantScope(whereCondition, user, 'VisitorSession');

    const [sessions, total] = await Promise.all([
      db.visitorSession.findMany({
        where: scopedWhere,
        skip,
        take: limit,
        orderBy: { [sortBy]: sortOrder },
        include: {
          Agent: { select: { id: true, name: true, voice: true } },
          Lead: { select: { id: true, name: true, email: true, phone: true } },
          Conversation: {
            take: 1,
            orderBy: { createdAt: 'desc' },
            select: { message: true, createdAt: true, sender: true }
          },
          ConversationEvaluation: {
            take: 1,
            orderBy: { createdAt: 'desc' }
          }
        }
      }),
      db.visitorSession.count({ where: scopedWhere })
    ]);

    return formatPaginatedResponse(sessions, total, { page, limit });
  });

  // @route   GET /api/inbox/:sessionId
  // @desc    Get detailed conversation session with full transcript & metadata
  fastify.get('/:sessionId', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const db = request.prisma;
    const sessionId = parseInt((request.params as any).sessionId);

    if (isNaN(sessionId)) {
      throw new AppError('Invalid Session ID', 400);
    }

    const session = await db.visitorSession.findFirst({
      where: applyTenantScope({ id: sessionId }, user, 'VisitorSession'),
      include: {
        Agent: true,
        Lead: true,
        Domain: true,
        User: { select: { id: true, name: true, email: true } },
        Conversation: {
          orderBy: { createdAt: 'asc' },
          include: {
            Lead: { select: { name: true } }
          }
        },
        ConversationEvaluation: {
          orderBy: { createdAt: 'desc' },
          take: 5
        },
        AiLog: {
          orderBy: { createdAt: 'desc' },
          take: 10
        }
      }
    });

    if (!session) {
      throw new AppError('Conversation session not found', 404);
    }

    return {
      status: 'success',
      data: session
    };
  });

  // @route   PUT /api/inbox/:sessionId
  // @desc    Update session CRM attributes (status, tags, notes, assignment)
  fastify.put('/:sessionId', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const db = request.prisma;
    const sessionId = parseInt((request.params as any).sessionId);
    const body = request.body as any;

    const roleLevel = user.roleLevel || (user.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');
    if (roleLevel === 'L4_AGENT' && body.assignedUserId !== undefined && body.assignedUserId !== user.id) {
      throw new AppError('Forbidden: Agents cannot reassign sessions to other users', 403);
    }

    if (isNaN(sessionId)) {
      throw new AppError('Invalid Session ID', 400);
    }

    const session = await db.visitorSession.findFirst({
      where: applyTenantScope({ id: sessionId }, user, 'VisitorSession')
    });

    if (!session) {
      throw new AppError('Session not found', 404);
    }

    const updated = await db.visitorSession.update({
      where: { id: sessionId },
      data: {
        conversationStatus: body.status || session.conversationStatus,
        tags: body.tags || session.tags,
        humanNotes: body.humanNotes !== undefined ? body.humanNotes : session.humanNotes,
        assignedUserId: body.assignedUserId !== undefined ? body.assignedUserId : session.assignedUserId,
        escalated: body.escalated !== undefined ? Boolean(body.escalated) : session.escalated,
        updatedAt: new Date()
      }
    });

    return {
      status: 'success',
      data: updated
    };
  });

  // @route   POST /api/inbox/:sessionId/takeover
  // @desc    Switch session from AI control to Live Human Takeover (status = 'HUMAN') with first-accept concurrency locking
  fastify.post('/:sessionId/takeover', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const db = request.prisma;
    const sessionId = parseInt((request.params as any).sessionId, 10);
    if (isNaN(sessionId)) {
      throw new AppError('Invalid Session ID', 400);
    }

    const roleLevel = user.roleLevel || (user.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');
    const userTenant = user.activeTenantId || user.tenantId;

    const updatedSession = await db.$scopedTransaction(async (tx: any) => {
      // 1. Fetch current session within transaction
      const session = await tx.visitorSession.findFirst({
        where: {
          id: sessionId,
          ...(roleLevel === 'L0_PLATFORM' ? {} : { tenantId: userTenant })
        },
        include: { User: true }
      });

      if (!session) {
        throw new AppError('Conversation session not found', 404);
      }

      // L3 Department Isolation
      if (roleLevel === 'L3_DEPARTMENT') {
        if (!user.departmentId) {
          throw new AppError('Forbidden: User has no assigned department', 403);
        }
        if (session.User?.departmentId && session.User.departmentId !== user.departmentId) {
          throw new AppError('Forbidden: Session belongs to another department', 403);
        }
      }

      // Check if already taken over by another agent
      if (session.status === 'HUMAN' && session.assignedUserId && session.assignedUserId !== user.id) {
        throw new AppError('Conflict: This conversation has already been taken over by another agent', 409);
      }

      // L4 Assigned Agent Check (can take over unassigned or already assigned to self)
      if (roleLevel === 'L4_AGENT') {
        const agentUserId = user.id ?? user.userId;
        const isAssignedToOther =
          (session.agentId !== null && session.agentId !== agentUserId) ||
          (session.assignedUserId !== null && session.assignedUserId !== agentUserId);
        if (isAssignedToOther) {
          throw new AppError('Conflict: This conversation has already been taken over by another agent', 409);
        }
      }

      // 2. Database-enforced atomic conditional update (First-Accept Concurrency Locking)
      // Only updates if status is NOT already 'HUMAN' OR it is already assigned to the current user
      const updateResult = await tx.visitorSession.updateMany({
        where: {
          id: session.id,
          OR: [
            { status: { not: 'HUMAN' } },
            { assignedUserId: user.id },
            { agentId: user.id }
          ]
        },
        data: {
          status: 'HUMAN',
          escalated: true,
          conversationStatus: 'escalated',
          agentId: user.id,
          assignedUserId: user.id,
          updatedAt: new Date()
        }
      });

      if (updateResult.count === 0) {
        // Another agent completed takeover before this transaction acquired the row lock
        throw new AppError('Conflict: This conversation has already been taken over by another agent', 409);
      }

      return tx.visitorSession.findUnique({
        where: { id: session.id },
        include: { User: true, Agent: true }
      });
    });

    const tenantId = updatedSession.tenantId || userTenant || '';

    RealtimeHub.broadcast(tenantId, 'session_takeover', {
      sessionId: updatedSession.id,
      status: updatedSession.status,
      conversationStatus: updatedSession.conversationStatus,
      agentId: user.id,
      assignedUserId: user.id,
      departmentId: updatedSession.User?.departmentId || user.departmentId || null
    });

    return {
      status: 'success',
      data: updatedSession,
      message: 'Human takeover activated; AI is now in silent-listener mode.'
    };
  });

  // @route   POST /api/inbox/:sessionId/handback
  // @desc    Hand conversation back to AI control (status = 'AI') with ownership validation
  fastify.post('/:sessionId/handback', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const db = request.prisma;
    const sessionId = parseInt((request.params as any).sessionId, 10);
    if (isNaN(sessionId)) {
      throw new AppError('Invalid Session ID', 400);
    }

    const { session, tenantId } = await resolveSessionAndTenant(request, sessionId, db);

    const roleLevel = user.roleLevel || (user.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');

    // L4 Agent Ownership Verification: only assigned agent can hand back
    if (roleLevel === 'L4_AGENT') {
      const agentUserId = user.id ?? user.userId;
      if (session.assignedUserId !== agentUserId && session.agentId !== agentUserId) {
        throw new AppError('Forbidden: You can only hand back conversations assigned to you', 403);
      }
    }

    const updated = await db.visitorSession.update({
      where: { id: session.id },
      data: {
        status: 'AI',
        escalated: false,
        conversationStatus: 'open',
        updatedAt: new Date()
      }
    });

    RealtimeHub.broadcast(tenantId, 'session_handback', {
      sessionId: updated.id,
      status: updated.status,
      conversationStatus: updated.conversationStatus,
      assignedUserId: updated.assignedUserId,
      agentId: updated.agentId,
      departmentId: session.User?.departmentId || user.departmentId || null
    });

    return {
      status: 'success',
      data: updated,
      message: 'Session handed back to AI assistant.'
    };
  });

  // @route   POST /api/inbox/:sessionId/reply
  // @desc    Send a direct human agent reply in the session transcript
  fastify.post('/:sessionId/reply', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const db = request.prisma;
    const sessionId = parseInt((request.params as any).sessionId, 10);
    if (isNaN(sessionId)) {
      throw new AppError('Invalid Session ID', 400);
    }

    const body = (request.body || {}) as { message?: string };
    if (!body.message || !body.message.trim()) {
      throw new AppError('Reply message text is required', 400);
    }

    const { session, tenantId } = await resolveSessionAndTenant(request, sessionId, db);

    // Ensure an agentId exists for Conversation FK
    let agentId = session.aiAgentId;
    if (!agentId) {
      const fallbackAgent = await db.agent.findFirst({ where: { tenantId } });
      agentId = fallbackAgent?.id || null;
    }

    if (!agentId) {
      throw new AppError('No agent configured for this tenant session', 400);
    }

    await ConversationService.saveMessage(db as any, {
      tenantId,
      agentId,
      sessionId: session.id,
      visitorId: session.visitorId,
      sender: 'human_agent',
      message: body.message.trim()
    });

    return {
      status: 'success',
      data: {
        sessionId: session.id,
        sender: 'human_agent',
        message: body.message.trim(),
        createdAt: new Date().toISOString()
      }
    };
  });

  // @route   POST /api/inbox/:sessionId/suggest
  // @desc    Generate an AI silent-listener suggested reply for the human operator
  fastify.post('/:sessionId/suggest', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const db = request.prisma;
    const sessionId = parseInt((request.params as any).sessionId, 10);
    if (isNaN(sessionId)) {
      throw new AppError('Invalid Session ID', 400);
    }

    const { session, tenantId } = await resolveSessionAndTenant(request, sessionId, db);
    const result = await ChatService.generateSilentSuggestion(session.id, tenantId, db as any);

    return {
      status: 'success',
      data: result
    };
  });

  // @route   GET /api/inbox/:sessionId/csat
  // @desc    Get CSAT evaluations for a conversation session
  fastify.get('/:sessionId/csat', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const db = request.prisma;
    const sessionId = parseInt((request.params as any).sessionId, 10);
    if (isNaN(sessionId)) {
      throw new AppError('Invalid Session ID', 400);
    }

    const { session, tenantId } = await resolveSessionAndTenant(request, sessionId, db);

    const evaluations = await db.conversationEvaluation.findMany({
      where: { visitorSessionId: session.id, tenantId },
      orderBy: { createdAt: 'desc' }
    });

    return {
      status: 'success',
      data: evaluations
    };
  });

  // @route   POST /api/inbox/:sessionId/csat
  // @desc    Submit CSAT rating (1-5) and feedback for a conversation session
  fastify.post('/:sessionId/csat', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const db = request.prisma;
    const sessionId = parseInt((request.params as any).sessionId, 10);
    if (isNaN(sessionId)) {
      throw new AppError('Invalid Session ID', 400);
    }

    const body = (request.body || {}) as {
      rating?: number;
      customerSatisfaction?: number;
      resolutionQuality?: number;
      answerRelevance?: number;
      feedback?: string;
    };

    const rating = Number(body.rating ?? body.customerSatisfaction);
    if (isNaN(rating) || rating < 1 || rating > 5) {
      throw new AppError('rating (or customerSatisfaction) must be a number between 1 and 5', 400);
    }

    const { session, tenantId } = await resolveSessionAndTenant(request, sessionId, db);

    const resQuality = body.resolutionQuality !== undefined ? Number(body.resolutionQuality) : rating;
    const ansRelevance = body.answerRelevance !== undefined ? Number(body.answerRelevance) : rating;
    const overallScore = Number(((rating + resQuality + ansRelevance) / 3).toFixed(2));

    const evaluation = await db.conversationEvaluation.create({
      data: {
        id: randomUUID(),
        visitorSessionId: session.id,
        tenantId,
        customerSatisfaction: rating,
        resolutionQuality: resQuality,
        answerRelevance: ansRelevance,
        overallScore,
        feedback: body.feedback ? body.feedback.trim() : null
      }
    });

    RealtimeHub.broadcast(tenantId, 'csat_submitted', {
      sessionId: session.id,
      evaluation,
      assignedUserId: session.assignedUserId,
      agentId: session.agentId,
      departmentId: session.User?.departmentId || user.departmentId || null
    });

    return {
      status: 'success',
      data: evaluation
    };
  });
}
