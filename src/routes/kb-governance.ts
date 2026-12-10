import { FastifyInstance, FastifyPluginOptions, FastifyRequest, FastifyReply } from 'fastify';
import { protect } from '../middleware/auth';
import { restrictTo } from '../middleware/rbac';
import { AppError } from '../middleware/error';
import { KbGovernanceService } from '../services/kb/KbGovernanceService';

function getAuthorizedTenantId(request: FastifyRequest): string {
  const user = (request as any).user;
  if (!user || (!user.activeTenantId && !user.tenantId)) {
    throw new AppError('Tenant context missing from authenticated session', 400);
  }
  return user.activeTenantId || user.tenantId;
}

function getScopedDb(request: FastifyRequest): any {
  const db = (request as any).prisma;
  if (!db) {
    throw new AppError('Validated database context (request.prisma) is required', 400);
  }
  return db;
}

export default async function kbGovernanceRoutes(fastify: FastifyInstance, options?: FastifyPluginOptions) {

  // @route   GET /api/kb/governance
  // @desc    Get governance overview with approval queues, SLA tracking, and expiry alerts
  fastify.get('/', { preHandler: [protect, restrictTo('knowledge_base', 'view')] }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);
    const user = (request as any).user;

    const overview = await KbGovernanceService.getGovernanceOverview(tenantId, db, user?.departmentId);
    return { status: 'success', data: overview };
  });

  // @route   GET /api/kb/governance/:entryId/versions
  // @desc    Get full version history snapshot log for a specific KB entry
  fastify.get('/:entryId/versions', { preHandler: [protect, restrictTo('knowledge_base', 'view')] }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);

    const entryId = parseInt((request.params as any).entryId, 10);
    if (isNaN(entryId)) throw new AppError('Invalid entryId', 400);

    const entryHistory = await KbGovernanceService.getEntryVersionHistory(tenantId, entryId, db);
    return { status: 'success', data: entryHistory };
  });

  // @route   POST /api/kb/governance/submit
  // @desc    Submit a new entry or edit an existing entry into the approval queue
  fastify.post('/submit', { preHandler: [protect, restrictTo('knowledge_base', 'create')] }, async (request: FastifyRequest, reply: FastifyReply) => {
    const user = (request as any).user!;
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);
    const body = request.body as any;

    const record = await KbGovernanceService.submitEntryChange(
      tenantId,
      { id: String(user.id || user.userId || 'admin'), name: user.name, department: user.departmentId },
      body,
      db
    );

    return { status: 'success', message: 'KB entry submitted into governance workflow', data: record };
  });

  // @route   POST /api/kb/governance/:entryId/decision
  // @desc    Approve or reject a submitted entry (Requires knowledge_base:manage permission)
  fastify.post('/:entryId/decision', { preHandler: [protect, restrictTo('knowledge_base', 'manage')] }, async (request: FastifyRequest, reply: FastifyReply) => {
    const user = (request as any).user!;
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);

    const entryId = parseInt((request.params as any).entryId, 10);
    if (isNaN(entryId)) throw new AppError('Invalid entryId', 400);

    const body = request.body as { decision: 'APPROVE' | 'REJECT'; reviewNotes?: string };
    const record = await KbGovernanceService.approveOrRejectEntry(
      tenantId,
      { id: String(user.id || user.userId || 'admin'), name: user.name },
      entryId,
      body.decision || 'APPROVE',
      body.reviewNotes,
      db
    );

    return {
      status: 'success',
      message: `KB entry #${entryId} ${body.decision === 'REJECT' ? 'rejected' : 'approved and activated'}`,
      data: record
    };
  });

  // @route   POST /api/kb/governance/:entryId/rollback
  // @desc    1-Click Version Rollback to a previous snapshot (Requires knowledge_base:manage permission)
  fastify.post('/:entryId/rollback', { preHandler: [protect, restrictTo('knowledge_base', 'manage')] }, async (request: FastifyRequest, reply: FastifyReply) => {
    const user = (request as any).user!;
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);

    const entryId = parseInt((request.params as any).entryId, 10);
    if (isNaN(entryId)) throw new AppError('Invalid entryId', 400);

    const body = request.body as { targetVersionNumber: number };
    const result = await KbGovernanceService.rollbackEntryVersion(
      tenantId,
      { id: String(user.id || user.userId || 'admin'), name: user.name },
      entryId,
      Number(body.targetVersionNumber || 1),
      db
    );

    return {
      status: 'success',
      message: `Rolled back KB entry #${entryId} to v${result.rolledBackToVersion}`,
      data: result
    };
  });

  // @route   POST /api/kb/governance/expiry-sweep
  // @desc    Trigger synchronous content expiry sweep for the authenticated tenant
  fastify.post('/expiry-sweep', { preHandler: [protect, restrictTo('knowledge_base', 'manage')] }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);

    const sweepResult = await KbGovernanceService.runExpirySweep(tenantId, db);
    return {
      status: 'success',
      message: 'KB content expiry sweep completed',
      data: sweepResult
    };
  });

  // @route   GET /api/kb/governance/export
  // @desc    Full structured JSON export for client ownership compliance
  fastify.get('/export', { preHandler: [protect, restrictTo('knowledge_base', 'view')] }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);

    const exportPayload = await KbGovernanceService.exportStructuredKbJson(tenantId, db);
    return { status: 'success', data: exportPayload };
  });
}
