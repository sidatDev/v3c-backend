import prisma from '../lib/prisma';
import { AppError } from '../middleware/error';

/**
 * Validates that a requested knowledgeBaseId exists and belongs to the
 * authenticated tenant. Never trusts client-supplied tenantId or ownership.
 */
export async function validateKnowledgeBaseOwnership(
  kbId: unknown,
  authenticatedTenantId: string | null | undefined
): Promise<string | null> {
  if (kbId === null || kbId === undefined || kbId === '') {
    return null;
  }

  if (typeof kbId !== 'string') {
    throw new AppError('Invalid knowledgeBaseId: must be a string', 400);
  }

  const trimmedKbId = kbId.trim();
  if (!trimmedKbId) {
    return null;
  }

  if (!authenticatedTenantId) {
    throw new AppError('Tenant context required to assign a Knowledge Base', 400);
  }

  const kb = await prisma.knowledgeBase.findUnique({
    where: { id: trimmedKbId },
    select: { id: true, tenantId: true },
  });

  if (!kb) {
    throw new AppError('Knowledge Base not found', 404);
  }

  if (kb.tenantId !== authenticatedTenantId) {
    throw new AppError('Forbidden: Knowledge Base belongs to another tenant', 403);
  }

  return kb.id;
}

/**
 * Resolves the knowledgeBaseId to assign when creating a new agent.
 * If explicitly provided, validates ownership; if omitted, links to the tenant's
 * specific Knowledge Base (if one exists) rather than defaulting to Global (null).
 */
export async function resolveAgentKnowledgeBaseIdOnCreate(
  requestedKbId: unknown,
  authenticatedTenantId: string | null | undefined
): Promise<string | null> {
  const validated = await validateKnowledgeBaseOwnership(requestedKbId, authenticatedTenantId);
  if (validated) {
    return validated;
  }

  if (!authenticatedTenantId) {
    return null;
  }

  const defaultKb = await prisma.knowledgeBase.findFirst({
    where: { tenantId: authenticatedTenantId },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  });

  return defaultKb?.id || null;
}
