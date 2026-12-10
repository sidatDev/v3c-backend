import { randomUUID } from 'crypto';
import { ScopedPrismaClient } from '../../lib/prismaScoped';
import { XPayService } from './XPayService';

export async function recordUsage(
  tenantId: string,
  agentId: string | null,
  model: string,
  promptTokens: number,
  completionTokens: number,
  db?: ScopedPrismaClient | any
): Promise<void> {
  // Fail closed if tenantId is missing or empty
  if (!tenantId || typeof tenantId !== 'string' || !tenantId.trim()) {
    console.warn('[METERING] Aborted: missing or invalid tenantId context');
    return;
  }

  // Mandatory ScopedPrismaClient enforcement: fail closed if trusted database context is absent
  if (!db || !db.usage || typeof db.usage.create !== 'function') {
    console.warn(`[METERING] Aborted: missing trusted ScopedPrismaClient context for tenant ${tenantId}`);
    return;
  }

  // Anti-spoofing defense-in-depth: verify client tenant binding matches requested tenantId
  const boundTenantId = (db as any).tenantId ?? (db as any).rlsContext?.tenantId ?? (db as any).$rlsContext?.tenantId;
  if (boundTenantId && boundTenantId !== tenantId) {
    console.warn(
      `[METERING] Security violation: Tenant context mismatch. Caller attempted to record usage for tenant ${tenantId} using client bound to ${boundTenantId}`
    );
    throw new Error('Cross-tenant usage attribution denied: Client context mismatch');
  }

  const safePrompt = Math.max(0, Number(promptTokens) || 0);
  const safeCompletion = Math.max(0, Number(completionTokens) || 0);
  const totalTokens = safePrompt + safeCompletion;

  try {
    // Tenant-scoped database insertion under v3c_app and PostgreSQL RLS
    await db.usage.create({
      data: {
        id: randomUUID(),
        tenantId,
        agentId: agentId || null,
        model: model || 'gpt-4o-mini',
        promptTokens: safePrompt,
        completionTokens: safeCompletion,
        totalTokens,
        createdAt: new Date(),
      },
    });

    console.log(`[METERING] Recorded ${totalTokens} tokens for tenant ${tenantId} (model: ${model})`);

    // Asynchronous threshold alert evaluation
    XPayService.evaluateThresholdAlerts(tenantId, db).catch((alertErr) => {
      console.warn(`[METERING] Alert evaluation warning for tenant ${tenantId}:`, alertErr?.message || alertErr);
    });
  } catch (err: any) {
    console.warn(`[METERING] Failed to record usage for tenant ${tenantId}:`, err?.message || err);
    throw err;
  }
}

export class MeteringService {
  static recordUsage = recordUsage;
}

export default MeteringService;
