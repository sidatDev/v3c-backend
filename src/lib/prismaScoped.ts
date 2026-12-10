import { Prisma, PrismaClient } from '@prisma/client';
import crypto from 'crypto';
import { prismaApp } from './prisma';

const RLS_HMAC_SECRET = process.env.RLS_HMAC_SECRET || 'c8e71b52a4f6d90184e3a7b9c2d1e5f8a4b6c8d0e2f4a6b8c0d2e4f6a8b0c2d4';

export interface RlsSecurityContext {
  tenantId?: string | null;
  roleLevel?: string | null;
  groupId?: string | null;
  departmentId?: string | null;
  userId?: number | string | null;
}

export function generateRlsContextSql(context: RlsSecurityContext) {
  const tenantId = context.tenantId || '';
  const roleLevel = context.roleLevel || '';
  const groupId = context.groupId || '';
  const departmentId = context.departmentId || '';
  const userId = context.userId ? String(context.userId) : '';
  const nonce = crypto.randomUUID();
  const timestamp = Math.floor(Date.now() / 1000);

  const signature = crypto
    .createHmac('sha256', RLS_HMAC_SECRET)
    .update(`${tenantId}:${nonce}:${timestamp}`)
    .digest('hex');

  return Prisma.sql`
    SELECT set_config('app.current_tenant_id', ${tenantId}, true),
           set_config('app.current_role_level', ${roleLevel}, true),
           set_config('app.current_group_id', ${groupId}, true),
           set_config('app.current_department_id', ${departmentId}, true),
           set_config('app.current_user_id', ${userId}, true),
           set_config('app.context_nonce', ${nonce}, true),
           set_config('app.context_timestamp', ${String(timestamp)}, true),
           set_config('app.context_signature', ${signature}, true);
  `;
}

export function createScopedPrismaClient(
  context: RlsSecurityContext,
  basePrisma: PrismaClient | any = prismaApp
) {
  const client = basePrisma.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }: any) {
          const contextSql = generateRlsContextSql(context);
          const [, result] = await basePrisma.$transaction([
            basePrisma.$executeRaw(contextSql),
            query(args)
          ]);
          return result;
        }
      }
    },
    client: {
      async $scopedTransaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
        const contextSql = generateRlsContextSql(context);
        return basePrisma.$transaction(async (tx: any) => {
          await tx.$executeRaw(contextSql);
          tx.tenantId = context.tenantId || null;
          tx.rlsContext = context;
          return fn(tx);
        });
      }
    }
  });

  (client as any).tenantId = context.tenantId || null;
  (client as any).rlsContext = context;

  return client;
}

export type ScopedPrismaClient = ReturnType<typeof createScopedPrismaClient>;

export type ScopedTransactionClient = Prisma.TransactionClient & {
  tenantId?: string | null;
  rlsContext?: RlsSecurityContext;
};

export type BillingDbContext = ScopedPrismaClient | ScopedTransactionClient;

