import prisma from '../lib/prisma';
import { Worker, Job } from 'bullmq';
import { getRedisClient, isRedisEnabled } from '../lib/redis';

/**
 * Standard queue names corresponding to domain events
 */
export const QUEUE_NAMES = [
  'conversation',
  'usage',
  'audit',
  'lead',
  'webhook',
  'workflow',
  'token',
  'default',
] as const;

export type QueueName = typeof QUEUE_NAMES[number];

const workers: Map<string, Worker> = new Map();

/**
 * Validates that background jobs carry an authorized, active tenant context,
 * and that any referenced resources (sessions, leads, clients) belong to that tenant.
 * Background workers cannot process jobs for non-existent/inactive tenants or cross-tenant resources.
 */
export const validateJobTenantContext = async (job: Job): Promise<boolean> => {
  const payload = job.data || {};
  const tenantId = payload.tenantId || payload.tenant_id;

  const TENANT_SCOPED_QUEUES = ['conversation', 'usage', 'lead', 'webhook', 'workflow', 'token'];
  if (TENANT_SCOPED_QUEUES.includes(job.queueName)) {
    if (!tenantId) {
      throw new Error(`Worker security rejection: Job ${job.id} on queue '${job.queueName}' lacks required tenantId`);
    }

    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, status: true }
    });

    if (!tenant) {
      throw new Error(`Worker security rejection: Target tenant '${tenantId}' not found for job ${job.id}`);
    }

    if (tenant.status !== 'active') {
      throw new Error(`Worker security rejection: Target tenant '${tenantId}' is inactive/suspended`);
    }

    // 1. Cross-tenant resource validation: VisitorSession
    const sessionId = payload.sessionId || payload.visitorSessionId;
    if (sessionId && typeof sessionId === 'number') {
      const session = await prisma.visitorSession.findUnique({
        where: { id: sessionId },
        select: { tenantId: true }
      });
      if (session && session.tenantId && session.tenantId !== tenantId) {
        throw new Error(`Worker security rejection: Cross-tenant resource mismatch for session ${sessionId} (belongs to '${session.tenantId}', job specifies '${tenantId}')`);
      }
    }

    // 2. Cross-tenant resource validation: Lead
    const leadId = payload.leadId;
    if (leadId && typeof leadId === 'number') {
      const lead = await prisma.lead.findUnique({
        where: { id: leadId },
        select: { tenantId: true }
      });
      if (lead && lead.tenantId && lead.tenantId !== tenantId) {
        throw new Error(`Worker security rejection: Cross-tenant resource mismatch for lead ${leadId} (belongs to '${lead.tenantId}', job specifies '${tenantId}')`);
      }
    }

    // 3. Cross-tenant resource validation: InterestedClient
    const interestedClientId = payload.interestedClientId;
    if (interestedClientId && typeof interestedClientId === 'number') {
      const client = await prisma.interestedClient.findUnique({
        where: { id: interestedClientId },
        select: { tenantId: true }
      });
      if (client && client.tenantId && client.tenantId !== tenantId) {
        throw new Error(`Worker security rejection: Cross-tenant resource mismatch for interested client ${interestedClientId} (belongs to '${client.tenantId}', job specifies '${tenantId}')`);
      }
    }
  }

  return true;
};

/**
 * Processor for BullMQ workers enforcing tenant authorization boundaries.
 */
export const placeholderProcessor = async (job: Job): Promise<{ success: boolean; processedAt: string }> => {
  // Enforce tenant authorization boundaries in background jobs
  await validateJobTenantContext(job);

  const logData = {
    event: 'job.processed',
    queue: job.queueName,
    jobId: job.id,
    jobName: job.name,
    attemptsMade: job.attemptsMade,
    payload: job.data,
    timestamp: new Date().toISOString(),
  };

  console.log('[WORKER]', JSON.stringify(logData, null, 2));

  return {
    success: true,
    processedAt: new Date().toISOString(),
  };
};

/**
 * Bootstrap and start all queue workers
 */
export const startWorkers = async (): Promise<void> => {
  if (!isRedisEnabled()) {
    console.log('[WORKER] Redis is disabled; background workers were not started.');
    return;
  }

  if (workers.size > 0) {
    console.log('[WORKER] Workers are already running.');
    return;
  }

  const connection = getRedisClient();

  for (const queueName of QUEUE_NAMES) {
    try {
      const worker = new Worker(queueName, placeholderProcessor, {
        connection,
        concurrency: 5,
      });

      worker.on('completed', (job: Job) => {
        console.log(`[WORKER] Queue '${queueName}' completed job '${job.name}' (ID: ${job.id})`);
      });

      worker.on('failed', (job: Job | undefined, err: Error) => {
        console.error(`[WORKER ERROR] Queue '${queueName}' failed job '${job?.name}' (ID: ${job?.id}):`, {
          message: err.message,
          stack: err.stack,
        });
      });

      worker.on('error', (err: Error) => {
        console.error(`[WORKER ERROR] Queue '${queueName}' encountered error:`, err.message);
      });

      workers.set(queueName, worker);
    } catch (err: any) {
      console.error(`[WORKER] Failed to initialize worker for queue '${queueName}':`, err.message);
    }
  }

  console.log(`[WORKER] Successfully bootstrapped ${workers.size} workers for queues: ${Array.from(workers.keys()).join(', ')}`);
};

/**
 * Stop and close all active workers gracefully
 */
export const stopWorkers = async (): Promise<void> => {
  console.log(`[WORKER] Shutting down ${workers.size} worker(s)...`);
  for (const [queueName, worker] of workers.entries()) {
    try {
      await worker.close();
      console.log(`[WORKER] Closed worker for queue '${queueName}'`);
    } catch (err: any) {
      console.warn(`[WORKER] Error closing worker for queue '${queueName}':`, err.message);
    }
  }
  workers.clear();
};
