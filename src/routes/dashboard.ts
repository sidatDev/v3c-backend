import { FastifyInstance, FastifyPluginOptions, FastifyRequest, FastifyReply } from 'fastify';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import prisma from '../lib/prisma';
import { protect } from '../middleware/auth';
import { AppError } from '../middleware/error';
import { applyTenantScope } from '../utils/tenantScope';
import { TenantConfigCache } from '../services/cache/TenantConfigCache';
import { EscalationService } from '../services/escalation/EscalationService';
import dashboardKbRoutes from './dashboard-kb';

export const VALID_AGENT_TYPES = ['primary', 'sales', 'support', 'complaint', 'general'] as const;
export type AgentType = typeof VALID_AGENT_TYPES[number];

function getAuthorizedTenantId(req: FastifyRequest): string {
  const user = req.user;
  if (!user) {
    throw new AppError('You are not logged in. Please log in to get access.', 401);
  }
  const tenantId = user.activeTenantId || user.tenantId;
  if (!tenantId) {
    throw new AppError('Authorized tenant context missing.', 403);
  }
  return tenantId;
}

export default async function dashboardRoutes(fastify: FastifyInstance, options: FastifyPluginOptions) {

  // @route   GET /api/dashboard/stats
  // @desc    Get dashboard metrics (conversations, active agents, leads, quota usage)
  fastify.get('/stats', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;

    // 1. Get counts from DB scoped to tenant hierarchy
    const [conversationsCount, activeAgentsCount, leadsCount] = await Promise.all([
      prisma.conversation.count({ where: applyTenantScope({}, user) }),
      prisma.agent.count({ where: applyTenantScope({ isActive: true }, user) }),
      prisma.lead.count({ where: applyTenantScope({}, user) })
    ]);

    // 2. Get active subscription plan profile
    const subscription = await prisma.adminProfile.findFirst({
      where: applyTenantScope({}, user),
      orderBy: { createdAt: 'desc' }
    });

    return {
      status: 'success',
      data: {
        conversationsCount,
        activeAgentsCount,
        leadsCount,
        subscription: subscription ? {
          packagePlan: subscription.packagePlan,
          price: subscription.price,
          nextBillingDate: subscription.nextBillingDate,
          conversationsIncluded: subscription.conversationsIncluded,
          conversationsUsed: subscription.conversationsUsed,
          leadsIncluded: subscription.leadsIncluded,
          leadsUsed: subscription.leadsUsed,
          storage: subscription.storage
        } : null
      }
    };
  });

  // @route   GET /api/dashboard/visitors
  // @desc    Get visitors count / daily conversations count over the last 30 days
  fastify.get('/visitors', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;

    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    thirtyDaysAgo.setHours(0, 0, 0, 0);

    // Fetch conversation times for the past 30 days scoped to hierarchy
    const conversations = await prisma.conversation.findMany({
      where: applyTenantScope({
        createdAt: {
          gte: thirtyDaysAgo
        }
      }, user),
      select: {
        createdAt: true
      },
      orderBy: {
        createdAt: 'asc'
      }
    });

    // Post-process to group by date
    const dailyMap: { [dateStr: string]: number } = {};
    
    // Pre-populate last 30 days with 0 counts to ensure complete graph data
    for (let i = 0; i < 30; i++) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().split('T')[0];
      dailyMap[dateStr] = 0;
    }

    // Accumulate actual counts
    conversations.forEach((conv) => {
      const dateStr = conv.createdAt.toISOString().split('T')[0];
      // Only record inside past 30 days window
      if (dailyMap[dateStr] !== undefined) {
        dailyMap[dateStr]++;
      }
    });

    // Format as list of objects sorted chronologically
    const chartData = Object.entries(dailyMap)
      .map(([date, count]) => ({ date, count }))
      .sort((a, b) => a.date.localeCompare(b.date));

    return {
      status: 'success',
      data: chartData
    };
  });

  // @route   GET /api/dashboard/agents
  // @desc    List all agents belonging to the tenant
  fastify.get('/agents', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const agents = await prisma.agent.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' }
    });
    return {
      status: 'success',
      data: agents
    };
  });

  // @route   POST /api/dashboard/agents
  // @desc    Create a new tenant-specific agent
  fastify.post('/agents', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const body = (request.body as any) || {};
    const { name, type, systemPrompt, isActive = true, isDefault = false, description, voice, language } = body;

    if (!name || typeof name !== 'string' || name.trim() === '') {
      return reply.status(400).send({
        status: 'error',
        message: 'Name is required'
      });
    }

    if (!type || !VALID_AGENT_TYPES.includes(type)) {
      return reply.status(400).send({
        status: 'error',
        message: `Invalid type. Must be one of: ${VALID_AGENT_TYPES.join(', ')}`
      });
    }

    if (!systemPrompt || typeof systemPrompt !== 'string' || systemPrompt.trim() === '') {
      return reply.status(400).send({
        status: 'error',
        message: 'systemPrompt is required'
      });
    }

    const isDefaultBool = Boolean(isDefault);
    const isActiveBool = isActive === undefined ? true : Boolean(isActive);

    let validatedKbId: string | null = null;
    if (body.knowledgeBaseId) {
      const kb = await prisma.knowledgeBase.findUnique({
        where: { id: body.knowledgeBaseId }
      });
      if (!kb) {
        return reply.status(404).send({
          status: 'error',
          message: 'Knowledge base not found'
        });
      }
      if (kb.tenantId !== tenantId) {
        return reply.status(403).send({
          status: 'error',
          message: 'Forbidden: Cannot link agent to a Knowledge base belonging to another tenant'
        });
      }
      validatedKbId = kb.id;
    }

    const newAgent = await prisma.$transaction(async (tx) => {
      if (isDefaultBool) {
        await tx.agent.updateMany({
          where: { tenantId },
          data: { isDefault: false }
        });
      }

      return tx.agent.create({
        data: {
          id: randomUUID(),
          name: name.trim(),
          tenantId,
          type,
          systemPrompt: systemPrompt.trim(),
          description: description || null,
          voice: voice || 'alloy',
          language: language || 'English',
          isActive: isActiveBool,
          isDefault: isDefaultBool,
          knowledgeBaseId: validatedKbId,
          updatedAt: new Date()
        }
      });
    });

    TenantConfigCache.invalidate(tenantId);

    return reply.status(200).send({
      status: 'success',
      data: newAgent
    });
  });

  // @route   PATCH /api/dashboard/agents/:id
  // @desc    Update an existing agent
  fastify.patch('/agents/:id', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const { id } = request.params as { id: string };
    const body = (request.body as any) || {};

    const existingAgent = await prisma.agent.findUnique({
      where: { id }
    });

    if (!existingAgent) {
      return reply.status(404).send({
        status: 'error',
        message: 'Agent not found'
      });
    }

    if (existingAgent.tenantId !== tenantId) {
      return reply.status(403).send({
        status: 'error',
        message: 'Forbidden: Cannot modify an agent belonging to another tenant'
      });
    }

    if (body.type !== undefined && !VALID_AGENT_TYPES.includes(body.type)) {
      return reply.status(400).send({
        status: 'error',
        message: `Invalid type. Must be one of: ${VALID_AGENT_TYPES.join(', ')}`
      });
    }

    const updateData: any = {};
    if (body.name !== undefined) updateData.name = String(body.name).trim();
    if (body.type !== undefined) updateData.type = body.type;
    if (body.systemPrompt !== undefined) updateData.systemPrompt = String(body.systemPrompt).trim();
    if (body.isActive !== undefined) updateData.isActive = Boolean(body.isActive);
    if (body.description !== undefined) updateData.description = body.description;
    if (body.voice !== undefined) updateData.voice = body.voice;
    if (body.language !== undefined) updateData.language = body.language;

    if (body.knowledgeBaseId !== undefined) {
      if (body.knowledgeBaseId === null || body.knowledgeBaseId === '') {
        updateData.knowledgeBaseId = null;
      } else {
        const kb = await prisma.knowledgeBase.findUnique({
          where: { id: body.knowledgeBaseId }
        });
        if (!kb) {
          return reply.status(404).send({
            status: 'error',
            message: 'Knowledge base not found'
          });
        }
        if (kb.tenantId !== tenantId) {
          return reply.status(403).send({
            status: 'error',
            message: 'Forbidden: Cannot link to a Knowledge base belonging to another tenant'
          });
        }
        updateData.knowledgeBaseId = body.knowledgeBaseId;
      }
    }

    const willBeDefault = body.isDefault !== undefined ? Boolean(body.isDefault) : false;

    let updatedAgent;
    if (willBeDefault) {
      updatedAgent = await prisma.$transaction(async (tx) => {
        await tx.agent.updateMany({
          where: { tenantId },
          data: { isDefault: false }
        });
        return tx.agent.update({
          where: { id },
          data: {
            ...updateData,
            isDefault: true,
            updatedAt: new Date()
          }
        });
      });
    } else {
      if (body.isDefault !== undefined) {
        updateData.isDefault = Boolean(body.isDefault);
      }
      updateData.updatedAt = new Date();
      updatedAgent = await prisma.agent.update({
        where: { id },
        data: updateData
      });
    }

    TenantConfigCache.invalidate(tenantId);

    return reply.status(200).send({
      status: 'success',
      data: updatedAgent
    });
  });

  // @route   DELETE /api/dashboard/agents/:id
  // @desc    Soft-delete / deactivate an agent
  fastify.delete('/agents/:id', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const { id } = request.params as { id: string };

    const existingAgent = await prisma.agent.findUnique({
      where: { id }
    });

    if (!existingAgent) {
      return reply.status(404).send({
        status: 'error',
        message: 'Agent not found'
      });
    }

    if (existingAgent.tenantId !== tenantId) {
      return reply.status(403).send({
        status: 'error',
        message: 'Forbidden: Cannot delete an agent belonging to another tenant'
      });
    }

    await prisma.agent.update({
      where: { id },
      data: {
        isActive: false,
        updatedAt: new Date()
      }
    });

    TenantConfigCache.invalidate(tenantId);

    return reply.status(200).send({
      status: 'success',
      message: 'Agent deactivated'
    });
  });

  // @route   GET /api/dashboard/escalations
  // @desc    List all escalation tickets for the tenant
  fastify.get('/escalations', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const escalations = await EscalationService.getEscalations(tenantId);
    return {
      status: 'success',
      data: escalations
    };
  });

  // @route   PATCH /api/dashboard/escalations/:id
  // @desc    Update an escalation ticket status and notes
  fastify.patch('/escalations/:id', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const { id } = request.params as { id: string };
    const body = (request.body as any) || {};
    const { status, notes } = body;

    const VALID_ESCALATION_STATUSES = ['pending', 'in_progress', 'resolved'] as const;

    if (status !== undefined && !VALID_ESCALATION_STATUSES.includes(status)) {
      return reply.status(400).send({
        status: 'error',
        message: `Invalid status. Must be one of: ${VALID_ESCALATION_STATUSES.join(', ')}`
      });
    }

    const updated = await EscalationService.updateEscalationStatus(id, tenantId, status, notes);

    return reply.status(200).send({
      status: 'success',
      data: updated
    });
  });

  // Modular Knowledge Base & Document management routes under /api/dashboard
  await fastify.register(dashboardKbRoutes);

  // @route   GET /api/dashboard/usage
  // @desc    Get monthly LLM token usage breakdown per model and agent for the tenant
  fastify.get('/usage', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);

    const existingTenant = await prisma.tenant.findUnique({
      where: { id: tenantId }
    });

    if (!existingTenant) {
      return reply.status(403).send({
        status: 'error',
        message: 'Forbidden: Invalid or unauthorized tenant ID'
      });
    }

    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);

    const usage = await prisma.usage.groupBy({
      by: ['model', 'agentId'],
      where: {
        tenantId,
        createdAt: { gte: startOfMonth }
      },
      _sum: {
        promptTokens: true,
        completionTokens: true,
        totalTokens: true
      }
    });

    const totalTokens = usage.reduce((sum, item) => sum + (item._sum.totalTokens || 0), 0);

    return reply.status(200).send({
      status: 'success',
      data: {
        totalTokens,
        breakdown: usage
      }
    });
  });
}
