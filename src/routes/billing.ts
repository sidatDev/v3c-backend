import { FastifyInstance, FastifyPluginOptions, FastifyRequest } from 'fastify';
import { prismaAuth } from '../lib/prisma';
import { createScopedPrismaClient } from '../lib/prismaScoped';
import { protect } from '../middleware/auth';
import { AppError } from '../middleware/error';
import { applyTenantScope } from '../utils/tenantScope';
import { XPayService, XPayPaymentMethod } from '../services/billing/XPayService';
import { DiscountAndInvoiceService } from '../services/billing/DiscountAndInvoiceService';

/**
 * Resolves and validates target tenantId strictly from database-verified authenticated session.
 * Eliminates unauthenticated query parameters, headers, or swallowed JWT error fallbacks.
 */
function getAuthenticatedBillingTenantId(request: FastifyRequest): string {
  const user = request.user;
  if (!user) {
    throw new AppError('Authentication required.', 401);
  }
  const tenantId = user.activeTenantId || user.tenantId;
  if (!tenantId) {
    throw new AppError('Tenant context missing from authenticated session.', 400);
  }
  return tenantId;
}

/**
 * Verifies that the caller has billing management privilege (L0 Platform, L1 Group, or L2 Company Admin).
 * Restricts L3 Department Managers and L4 Human Agents with 403 Forbidden.
 */
function verifyBillingAdminRole(request: FastifyRequest): void {
  const user = request.user;
  if (!user) {
    throw new AppError('Authentication required.', 401);
  }
  const roleLevel = user.roleLevel || (user.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');
  const allowedRoles = ['L0_PLATFORM', 'L1_GROUP', 'L2_COMPANY'];
  if (!allowedRoles.includes(roleLevel)) {
    throw new AppError('Access denied: You do not have permission to access or manage billing configurations.', 403);
  }
}

/**
 * Verifies platform/group administrative authority (L0 Platform Admin or L1 Group Admin).
 * Blueprint 6.3 & 6.5: Platform discounts and manual invoice token credits are strictly restricted to Super Users.
 */
function verifyPlatformAdminRole(request: FastifyRequest): void {
  const user = request.user;
  if (!user) {
    throw new AppError('Authentication required.', 401);
  }
  const roleLevel = user.roleLevel || (user.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');
  const allowedRoles = ['L0_PLATFORM', 'L1_GROUP'];
  if (!allowedRoles.includes(roleLevel)) {
    throw new AppError('Access denied: Only Platform Administrators or Group Admins can create platform discount rules or approve enterprise invoices.', 403);
  }
}

export default async function billingRoutes(fastify: FastifyInstance, options: FastifyPluginOptions) {

  // @route   GET /api/billing/summary
  // @desc    Get subscription status, conversation limits, and accurate cost breakdown
  fastify.get('/summary', { preHandler: protect }, async (request, reply) => {
    verifyBillingAdminRole(request);
    const user = request.user!;
    const db = request.prisma;
    const isL0 = user.roleLevel === 'L0_PLATFORM' || user.role === 'super_admin';
    const isL1 = user.roleLevel === 'L1_GROUP';

    const query = (request.query as any) || {};
    const { period, startDate, endDate, tenantId: overrideTenantId } = query;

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

    const baseFilter: any = {};
    if (Object.keys(dateFilter).length > 0) {
      baseFilter.createdAt = dateFilter;
    }

    if (overrideTenantId && overrideTenantId !== 'all') {
      baseFilter.tenantId = overrideTenantId;
    }

    const logWhere = applyTenantScope(baseFilter, user);
    const sessionWhere = applyTenantScope(baseFilter, user);

    const effectiveTenantId = (overrideTenantId && overrideTenantId !== 'all' && (isL0 || isL1))
      ? overrideTenantId
      : user.tenantId;

    const [tenant, tenantsList, sessionStats, voiceLogStats, chatLogStats, voiceSessionStats] = await Promise.all([
      effectiveTenantId
        ? db.tenant.findFirst({
            where: applyTenantScope({ id: effectiveTenantId }, user, 'Tenant')
          })
        : null,
      (isL0 || isL1)
        ? db.tenant.findMany({
            where: applyTenantScope({}, user, 'Tenant'),
            select: { id: true, name: true, slug: true }
          })
        : Promise.resolve([]),
      db.visitorSession.aggregate({
        where: sessionWhere,
        _count: { id: true }
      }),
      db.aiLog.aggregate({
        where: { ...logWhere, mode: 'voice' },
        _count: { id: true },
        _sum: { promptTokens: true, completionTokens: true, estimatedCost: true }
      }),
      db.aiLog.aggregate({
        where: { ...logWhere, mode: 'chat' },
        _count: { id: true },
        _sum: { promptTokens: true, completionTokens: true, estimatedCost: true }
      }),
      db.visitorSession.aggregate({
        where: { ...sessionWhere, channel: 'voice' },
        _count: { id: true },
        _sum: { totalInputTokens: true, totalOutputTokens: true, estimatedCost: true }
      })
    ]);

    const tenantLimit = tenant ? await db.tenantLimit.findUnique({ where: { tenantId: tenant.id } }) : null;
    const subscription = tenant ? await db.subscription.findFirst({ where: { tenantId: tenant.id }, orderBy: { createdAt: 'desc' } }) : null;

    const sessionCount = sessionStats._count.id || 0;
    const maxConversations = tenantLimit?.maxConversations || 1000;
    const quotaPercentage = Math.min(100, Math.round((sessionCount / maxConversations) * 100));

    let voicePromptTokens = voiceLogStats._sum.promptTokens || 0;
    let voiceCompletionTokens = voiceLogStats._sum.completionTokens || 0;
    let voiceCost = voiceLogStats._sum.estimatedCost || 0;

    // Fallback to VisitorSession voice channel totals if AiLog is empty for older voice calls
    if (voicePromptTokens === 0 && voiceSessionStats._sum.totalInputTokens) {
      voicePromptTokens = voiceSessionStats._sum.totalInputTokens || 0;
      voiceCompletionTokens = voiceSessionStats._sum.totalOutputTokens || 0;
      voiceCost = voiceSessionStats._sum.estimatedCost || 0;
    }

    const chatPromptTokens = chatLogStats._sum.promptTokens || 0;
    const chatCompletionTokens = chatLogStats._sum.completionTokens || 0;
    const chatCost = chatLogStats._sum.estimatedCost || 0;

    const totalPromptTokens = voicePromptTokens + chatPromptTokens;
    const totalCompletionTokens = voiceCompletionTokens + chatCompletionTokens;
    const totalTokens = totalPromptTokens + totalCompletionTokens;
    const totalCost = voiceCost + chatCost;

    return {
      status: 'success',
      data: {
        tenant: tenant ? { id: tenant.id, name: tenant.name, slug: tenant.slug } : null,
        tenantsList,
        plan: {
          name: subscription?.status || 'Enterprise Tier',
          status: tenant?.status || 'active',
          maxConversations,
          usedConversations: sessionCount,
          quotaPercentage
        },
        billingSummary: {
          totalCost: Math.round(totalCost * 1000000) / 1000000,
          voiceCost: Math.round(voiceCost * 1000000) / 1000000,
          chatCost: Math.round(chatCost * 1000000) / 1000000,
          totalTokens,
          totalPromptTokens,
          totalCompletionTokens,
          voiceTokens: voicePromptTokens + voiceCompletionTokens,
          chatTokens: chatPromptTokens + chatCompletionTokens,
          sessionCount
        }
      }
    };
  });

  // @route   GET /api/billing/quota
  // @desc    Get Phase 5 token quota status, 80%/95%/100% alert state, bundles & XPay transactions
  fastify.get('/quota', { preHandler: protect }, async (request, reply) => {
    verifyBillingAdminRole(request);
    const tenantId = getAuthenticatedBillingTenantId(request);
    const data = await XPayService.getQuotaStatus(tenantId, request.prisma);
    return {
      status: 'success',
      data
    };
  });

  // @route   PUT /api/billing/quota
  // @desc    Update tenant monthly token limit and hard-stop enforcement setting
  fastify.put('/quota', { preHandler: protect }, async (request, reply) => {
    verifyBillingAdminRole(request);
    const tenantId = getAuthenticatedBillingTenantId(request);
    const body = (request.body || {}) as {
      baseTokenLimit?: number;
      hardStopEnabled?: boolean;
    };

    const data = await XPayService.updateQuotaSettings(tenantId, body, request.prisma);
    return {
      status: 'success',
      data
    };
  });

  // @route   POST /api/billing/xpay/create-intent
  // @desc    Create an XPay Sandbox Payment Intent (Card, JazzCash, EasyPaisa) with HMAC-SHA256 signature
  fastify.post('/xpay/create-intent', { preHandler: protect }, async (request, reply) => {
    verifyBillingAdminRole(request);
    const tenantId = getAuthenticatedBillingTenantId(request);
    const body = (request.body || {}) as {
      bundleId?: string;
      paymentMethod?: XPayPaymentMethod;
      customer?: { name?: string; email?: string; phone?: string };
    };

    if (!body.bundleId) {
      throw new AppError('bundleId is required', 400);
    }

    const intent = await XPayService.createPaymentIntent({
      tenantId,
      bundleId: body.bundleId,
      paymentMethod: body.paymentMethod || 'card',
      customer: body.customer,
      db: request.prisma
    });

    return {
      status: 'success',
      data: intent
    };
  });

  // @route   POST /api/billing/xpay/confirm-sandbox
  // @desc    Confirm an XPay Sandbox payment (Card / JazzCash / EasyPaisa) and credit bundle tokens
  fastify.post('/xpay/confirm-sandbox', { preHandler: protect }, async (request, reply) => {
    if (process.env.NODE_ENV === 'production') {
      throw new AppError('Sandbox payment confirmation is disabled in production environment.', 403);
    }
    verifyBillingAdminRole(request);
    const tenantId = getAuthenticatedBillingTenantId(request);
    const body = (request.body || {}) as {
      paymentIntentId?: string;
      maskedAccount?: string;
    };

    if (!body.paymentIntentId) {
      throw new AppError('paymentIntentId is required', 400);
    }

    const result = await XPayService.confirmSandboxPayment({
      tenantId,
      paymentIntentId: body.paymentIntentId,
      maskedAccount: body.maskedAccount,
      db: request.prisma
    });

    return {
      status: 'success',
      data: result
    };
  });

  // @route   POST /api/billing/xpay/webhook
  // @desc    Wave 4 Batch 4D: Explicitly disabled live payment gateway webhook route (rejection before body parsing)
  fastify.post(
    '/xpay/webhook',
    {
      onRequest: async (request, reply) => {
        reply.status(503).send({
          status: 'error',
          code: 'XPAY_WEBHOOK_DISABLED',
          message:
            'XPay live webhook processing is disabled: Provider webhook signing and reconciliation contract is unverified (Wave 4 Batch 4D Security Lock)'
        });
        return reply;
      }
    },
    async (request, reply) => {
      // Unreachable due to onRequest hook early termination
      reply.status(503).send({
        status: 'error',
        code: 'XPAY_WEBHOOK_DISABLED',
        message: 'XPay live webhook processing is disabled'
      });
    }
  );

  // @route   GET /api/billing/discounts-and-invoices
  // @desc    Blueprint Sec 6.3 & 6.5: Get active discounts, self-serve threshold & enterprise invoices
  fastify.get('/discounts-and-invoices', { preHandler: protect }, async (request, reply) => {
    verifyBillingAdminRole(request);
    const tenantId = getAuthenticatedBillingTenantId(request);
    const data = await DiscountAndInvoiceService.getOverview(tenantId, request.prisma);
    return { status: 'success', data };
  });

  // @route   POST /api/billing/discounts
  // @desc    Blueprint Sec 6.5: Create a discount rule (strictly L0 Platform Admin or L1 Group Admin)
  fastify.post('/discounts', { preHandler: protect }, async (request, reply) => {
    verifyPlatformAdminRole(request);
    const body = (request.body || {}) as any;

    if (!body.code || !body.type) {
      throw new AppError('Discount code and type are required', 400);
    }

    const isL0 = request.user?.roleLevel === 'L0_PLATFORM' || request.user?.role === 'super_admin';
    const tenantId = (isL0 && body.tenantId) ? body.tenantId : getAuthenticatedBillingTenantId(request);
    const targetPrisma = (isL0 && body.tenantId && body.tenantId !== request.user?.tenantId)
      ? createScopedPrismaClient({ tenantId, roleLevel: 'L0_PLATFORM' })
      : request.prisma;

    const rule = await DiscountAndInvoiceService.createDiscountRule(
      tenantId,
      {
        ...body,
        appliedBy: request.user?.name || request.user?.email || 'Platform Admin',
        userGroupId: request.user?.groupId || null,
      },
      targetPrisma
    );
    return { status: 'success', data: rule };
  });

  // @route   POST /api/billing/invoices/request
  // @desc    Blueprint Sec 6.3: Submit a formal Enterprise Invoice Request (> PKR 100,000 threshold)
  fastify.post('/invoices/request', { preHandler: protect }, async (request, reply) => {
    verifyBillingAdminRole(request);
    const tenantId = getAuthenticatedBillingTenantId(request);
    const body = (request.body || {}) as {
      requestedTokens?: number;
      grossAmountPkr?: number;
      discountCode?: string;
      notes?: string;
    };

    if (!body.requestedTokens || !body.grossAmountPkr) {
      throw new AppError('requestedTokens and grossAmountPkr are required', 400);
    }

    const invoice = await DiscountAndInvoiceService.submitEnterpriseInvoiceRequest(
      tenantId,
      {
        requestedTokens: Number(body.requestedTokens),
        grossAmountPkr: Number(body.grossAmountPkr),
        discountCode: body.discountCode,
        notes: body.notes,
        requestedBy: request.user?.name || request.user?.email || 'Company Admin',
        userGroupId: request.user?.groupId || null,
      },
      request.prisma
    );

    return { status: 'success', data: invoice };
  });

  // @route   POST /api/billing/invoices/:invoiceId/approve-credit
  // @desc    Blueprint Sec 6.3: Sidat Super User manual token credit upon invoice payment confirmation (strictly L0 Platform Admin or L1 Group Admin)
  fastify.post('/invoices/:invoiceId/approve-credit', { preHandler: protect }, async (request, reply) => {
    verifyPlatformAdminRole(request);
    const { invoiceId } = request.params as { invoiceId: string };
    const body = (request.body || {}) as { approvedBy?: string; reason?: string; tenantId?: string };

    const isL0 = request.user?.roleLevel === 'L0_PLATFORM' || request.user?.role === 'super_admin';
    const targetTenantId = (isL0 && body.tenantId) ? body.tenantId : getAuthenticatedBillingTenantId(request);
    const targetPrisma = (isL0 && body.tenantId && body.tenantId !== request.user?.tenantId)
      ? createScopedPrismaClient({ tenantId: targetTenantId, roleLevel: 'L0_PLATFORM' })
      : request.prisma;

    const result = await DiscountAndInvoiceService.approveAndCreditInvoice(
      targetTenantId,
      invoiceId,
      {
        approvedBy: request.user?.name || request.user?.email || 'Sidat Super User',
        reason: body.reason
      },
      targetPrisma
    );
    return { status: 'success', data: result };
  });
}
