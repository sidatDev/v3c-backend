import { FastifyInstance, FastifyPluginOptions, FastifyRequest } from 'fastify';
import { protect } from '../middleware/auth';
import { AppError } from '../middleware/error';
import { encrypt, decrypt } from '../lib/crypto';
import { logAudit } from '../lib/audit';
import { ByokRouterService } from '../services/ai/ByokRouterService';

function maskSecretValue(val: string): string {
  if (!val) return '';
  if (val.length <= 8) return '••••••••';
  return `${val.slice(0, 6)}••••••••${val.slice(-4)}`;
}

/**
 * Validates caller role and resolves the authorized target tenantId.
 * Non-L0/L1 callers are strictly locked to their database-verified tenantId.
 */
async function resolveTargetTenantId(request: FastifyRequest, requestedTenantId?: string): Promise<string> {
  const user = request.user;
  if (!user) {
    throw new AppError('You are not logged in. Please log in to get access.', 401);
  }

  const roleLevel = user.roleLevel || (user.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');
  const allowedRoles = ['L0_PLATFORM', 'L1_GROUP', 'L2_COMPANY'];
  if (!allowedRoles.includes(roleLevel)) {
    throw new AppError('Access denied: You do not have permission to manage API secrets.', 403);
  }

  const callerTenantId = user.activeTenantId || user.tenantId;

  if (requestedTenantId && requestedTenantId !== callerTenantId) {
    if (roleLevel === 'L0_PLATFORM') {
      return requestedTenantId;
    }
    if (roleLevel === 'L1_GROUP' && user.groupId) {
      const db = request.prisma;
      const tenantInGroup = await db.tenant.findFirst({
        where: { id: requestedTenantId, groupId: user.groupId },
        select: { id: true },
      });
      if (!tenantInGroup) {
        throw new AppError('Unauthorized: Target tenant does not belong to your group.', 403);
      }
      return requestedTenantId;
    }
    throw new AppError('Cross-tenant access denied: You do not have permission to manage secrets for another tenant.', 403);
  }

  if (!callerTenantId) {
    throw new AppError('Tenant ID is required.', 400);
  }

  return callerTenantId;
}

export default async function secretsRoutes(fastify: FastifyInstance, options: FastifyPluginOptions) {

  // @route   GET /api/secrets
  // @desc    List configured BYOK secrets (masked) and active routing status for tenant
  fastify.get('/', { preHandler: protect }, async (request, reply) => {
    const db = request.prisma;
    const query = (request.query || {}) as { tenantId?: string };
    const tenantId = await resolveTargetTenantId(request, query.tenantId);

    const secrets = await db.secret.findMany({
      where: { tenantId },
      orderBy: { updatedAt: 'desc' },
    });

    const items = secrets.map((s: any) => {
      let maskedValue = '••••••••';
      try {
        const raw = decrypt(s.encryptedValue, s.iv, s.authTag);
        maskedValue = s.keyName === 'BYOK_DEFAULT_MODEL' ? raw : maskSecretValue(raw);
      } catch (_) {}
      return {
        id: s.id,
        keyName: s.keyName,
        maskedValue,
        updatedAt: s.updatedAt,
      };
    });

    const routed = await ByokRouterService.resolveCompletionClient(tenantId);

    return {
      status: 'success',
      data: {
        tenantId,
        activeKeySource: routed.keySource,
        activeModel: routed.model,
        isByokActive: routed.isByok,
        secrets: items,
      },
    };
  });

  // @route   POST /api/secrets
  // @desc    Upsert an encrypted secret (BYOK)
  fastify.post('/', { preHandler: protect }, async (request, reply) => {
    const db = request.prisma;
    const { keyName, value, tenantId: requestedTenantId } = request.body as any;

    if (!keyName || typeof keyName !== 'string' || !value || typeof value !== 'string') {
      throw new AppError('Please provide both keyName and value strings.', 400);
    }

    const tenantId = await resolveTargetTenantId(request, requestedTenantId);

    // Envelope encryption using AES-256-GCM
    const { encryptedValue, iv, authTag } = encrypt(value.trim());

    const secret = await db.secret.upsert({
      where: {
        tenantId_keyName: {
          tenantId,
          keyName: keyName.trim(),
        },
      },
      create: {
        tenantId,
        keyName: keyName.trim(),
        encryptedValue,
        iv,
        authTag,
      },
      update: {
        encryptedValue,
        iv,
        authTag,
      },
    });

    // Invalidate BYOK cache so AiGateway immediately uses the updated secret
    ByokRouterService.invalidateCache(tenantId);

    if (request.user?.userId || request.user?.id) {
      await logAudit(
        db,
        request.user.userId || request.user.id,
        'SECRET_UPSERTED',
        'Secret',
        secret.id,
        { keyName: secret.keyName, tenantId },
        request.ip || null
      );
    }

    return {
      status: 'success',
      data: {
        id: secret.id,
        tenantId: secret.tenantId,
        keyName: secret.keyName,
        updatedAt: secret.updatedAt,
      },
    };
  });

  // @route   GET /api/secrets/:keyName
  // @desc    Retrieve secret metadata (masked by default; reveal only with explicit parameter)
  fastify.get('/:keyName', { preHandler: protect }, async (request, reply) => {
    const db = request.prisma;
    const { keyName } = request.params as { keyName: string };
    const { tenantId: requestedTenantId, reveal } = (request.query || {}) as { tenantId?: string; reveal?: string };

    const tenantId = await resolveTargetTenantId(request, requestedTenantId);

    const secret = await db.secret.findUnique({
      where: {
        tenantId_keyName: {
          tenantId,
          keyName,
        },
      },
    });

    if (!secret) {
      throw new AppError(`Secret '${keyName}' not found for this tenant.`, 404);
    }

    let decryptedValue: string;
    try {
      decryptedValue = decrypt(secret.encryptedValue, secret.iv, secret.authTag);
    } catch (err: any) {
      console.error('[SECRET DECRYPT ERROR]:', err?.message || err);
      throw new AppError('Failed to decrypt secret. Master key may have changed or data was corrupted.', 500);
    }

    const maskedValue = secret.keyName === 'BYOK_DEFAULT_MODEL' ? decryptedValue : maskSecretValue(decryptedValue);
    const shouldReveal = reveal === 'true';

    if (request.user?.userId || request.user?.id) {
      await logAudit(
        db,
        request.user.userId || request.user.id,
        shouldReveal ? 'SECRET_REVEALED' : 'SECRET_ACCESSED',
        'Secret',
        secret.id,
        { keyName: secret.keyName, tenantId, revealed: shouldReveal },
        request.ip || null
      );
    }

    return {
      status: 'success',
      data: {
        keyName: secret.keyName,
        value: shouldReveal ? decryptedValue : maskedValue,
        maskedValue,
        updatedAt: secret.updatedAt,
      },
    };
  });

  // @route   DELETE /api/secrets/:keyName
  // @desc    Delete a BYOK secret and revert to platform default key
  fastify.delete('/:keyName', { preHandler: protect }, async (request, reply) => {
    const db = request.prisma;
    const { keyName } = request.params as { keyName: string };
    const { tenantId: requestedTenantId } = (request.query || {}) as { tenantId?: string };

    const tenantId = await resolveTargetTenantId(request, requestedTenantId);

    const existing = await db.secret.findUnique({
      where: {
        tenantId_keyName: {
          tenantId,
          keyName,
        },
      },
    });

    if (!existing) {
      throw new AppError(`Secret '${keyName}' not found for this tenant.`, 404);
    }

    await db.secret.delete({
      where: { id: existing.id },
    });

    ByokRouterService.invalidateCache(tenantId);

    if (request.user?.userId || request.user?.id) {
      await logAudit(
        db,
        request.user.userId || request.user.id,
        'SECRET_DELETED',
        'Secret',
        existing.id,
        { keyName, tenantId },
        request.ip || null
      );
    }

    return {
      status: 'success',
      message: `Secret '${keyName}' removed; reverted to platform default.`,
    };
  });
}
