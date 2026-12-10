import { randomUUID } from 'crypto';
import { ScopedPrismaClient } from '../../lib/prismaScoped';

export interface WhatsAppSessionContext {
  tenant: any;
  agent: any;
  domain: any;
  visitor: any;
  session: any;
}

/**
 * Resolves tenant, agent, visitor, and persistent visitor session for a WhatsApp sender
 * using validated ScopedPrismaClient enforcing PostgreSQL RLS.
 */
export async function resolveWhatsAppSession(
  dbClient: ScopedPrismaClient,
  waId: string,
  tenantId: string
): Promise<WhatsAppSessionContext | null> {
  if (!dbClient || typeof (dbClient as any).$transaction !== 'function') {
    throw new Error('Unauthorized: Validated database context (ScopedPrismaClient) is required');
  }

  if (!tenantId) {
    throw new Error('Unauthorized: Validated tenantId is required for WhatsApp session resolution');
  }

  // Find active agent for this tenant under RLS
  const agent =
    (await dbClient.agent.findFirst({
      where: { tenantId, isActive: true },
      orderBy: { updatedAt: 'desc' },
    })) ||
    (await dbClient.agent.findFirst({
      where: { tenantId },
      orderBy: { updatedAt: 'desc' },
    }));

  const domain = await dbClient.domain.findFirst({
    where: { tenantId },
  });

  // Find or create persistent Visitor keyed by wa-<tenantId>-<waId> for strict multi-tenant uniqueness
  const visitorSecureId = `wa-${tenantId}-${waId}`;
  let visitor = await dbClient.visitor.findFirst({
    where: {
      secureId: visitorSecureId,
      tenantId,
    },
  });

  const now = new Date();

  if (!visitor) {
    visitor = await dbClient.visitor.create({
      data: {
        secureId: visitorSecureId,
        tenantId,
        domainId: domain?.id || null,
        lastActivity: now,
        updatedAt: now,
      },
    });
  } else {
    await dbClient.visitor.update({
      where: { id: visitor.id },
      data: { lastActivity: now },
    });
  }

  // Find latest WhatsApp session for this visitor and tenant, or create one
  let session = await dbClient.visitorSession.findFirst({
    where: {
      visitorId: visitor.id,
      tenantId,
      channel: 'whatsapp',
    },
    orderBy: { createdAt: 'desc' },
  });

  if (!session) {
    session = await dbClient.visitorSession.create({
      data: {
        secureId: `sess-wa-${randomUUID()}`,
        visitorId: visitor.id,
        tenantId,
        domainId: domain?.id || null,
        aiAgentId: agent?.id || null,
        channel: 'whatsapp',
        startedAt: now,
        updatedAt: now,
      },
    });
  }

  return {
    tenant: { id: tenantId },
    agent,
    domain,
    visitor,
    session,
  };
}

export const WhatsAppSessionService = {
  resolveWhatsAppSession,
};

export default WhatsAppSessionService;
