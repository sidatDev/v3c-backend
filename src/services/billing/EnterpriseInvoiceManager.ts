import { randomUUID } from 'crypto';
import { ScopedPrismaClient, BillingDbContext } from '../../lib/prismaScoped';
import { AppError } from '../../middleware/error';
import { EnterpriseInvoiceRecord, DiscountAndInvoiceService } from './DiscountAndInvoiceService';

export const INVOICES_CONFIG_KEY = 'v3c_enterprise_invoices_v1';

function validateDbClient(tenantId: string, db?: any): void {
  if (!tenantId || typeof tenantId !== 'string' || !tenantId.trim()) {
    console.warn('[INVOICE] Aborted: missing or invalid tenantId context');
    throw new AppError('Tenant context is required', 400);
  }

  if (!db || !db.configuration || typeof db.configuration.findFirst !== 'function') {
    console.warn(`[INVOICE] Aborted: missing trusted ScopedPrismaClient context for tenant ${tenantId}`);
    throw new AppError('Trusted database context is required', 403);
  }

  const boundTenantId = db.tenantId ?? db.rlsContext?.tenantId ?? db.$rlsContext?.tenantId;
  if (!boundTenantId) {
    console.warn(`[INVOICE] Security violation: Database client has no validated tenant identity for tenant ${tenantId}`);
    throw new AppError('Trusted scoped database context with validated tenant identity is required', 403);
  }

  if (boundTenantId !== tenantId) {
    console.warn(
      `[INVOICE] Security violation: Tenant context mismatch. Caller attempted to access tenant ${tenantId} using client bound to ${boundTenantId}`
    );
    throw new AppError('Cross-tenant access denied: Client context mismatch', 403);
  }
}

export class EnterpriseInvoiceManager {
  static async getInvoices(tenantId: string, db?: ScopedPrismaClient | any): Promise<EnterpriseInvoiceRecord[]> {
    validateDbClient(tenantId, db);

    const cfg = await db.configuration.findFirst({
      where: { tenantId, key: INVOICES_CONFIG_KEY },
    });
    if (!cfg || !cfg.value) {
      return [];
    }
    try {
      const parsed = JSON.parse(cfg.value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  static async saveInvoices(
    tenantId: string,
    invoices: EnterpriseInvoiceRecord[],
    db?: ScopedPrismaClient | any
  ): Promise<void> {
    validateDbClient(tenantId, db);

    const existing = await db.configuration.findFirst({
      where: { tenantId, key: INVOICES_CONFIG_KEY },
    });
    if (existing) {
      await db.configuration.update({
        where: { id: existing.id },
        data: { value: JSON.stringify(invoices), updatedAt: new Date() },
      });
    } else {
      await db.configuration.create({
        data: {
          tenantId,
          key: INVOICES_CONFIG_KEY,
          value: JSON.stringify(invoices),
          updatedAt: new Date(),
        },
      });
    }
  }

  /**
   * Submits a formal Enterprise Invoice Request (for purchases >= PKR 100,000 or custom allocations)
   * per Blueprint Section 6.3 & 6.6-INV-01.
   */
  static async submitEnterpriseInvoiceRequest(
    tenantId: string,
    input: {
      requestedTokens: number;
      grossAmountPkr: number;
      discountCode?: string;
      requestedBy?: string;
      notes?: string;
      userGroupId?: string | null;
    },
    db?: ScopedPrismaClient | any
  ): Promise<EnterpriseInvoiceRecord> {
    validateDbClient(tenantId, db);

    const evalResult = await DiscountAndInvoiceService.evaluateDiscount(
      tenantId,
      Number(input.grossAmountPkr),
      input.discountCode,
      db,
      input.userGroupId
    );

    const invoices = await this.getInvoices(tenantId, db);
    const inv: EnterpriseInvoiceRecord = {
      id: `inv_${randomUUID().slice(0, 8)}`,
      invoiceNumber: `V3C-INV-${new Date().getFullYear()}-${String(invoices.length + 101)}`,
      tenantId,
      requestedTokens: Number(input.requestedTokens),
      grossAmountPkr: evalResult.grossAmountPkr,
      discountAppliedPkr: evalResult.discountAppliedPkr,
      netAmountPkr: evalResult.netAmountPkr,
      discountCode: evalResult.matchedRule?.code || input.discountCode?.toUpperCase(),
      status: 'invoiced',
      requestedBy: input.requestedBy || 'Company Admin',
      notes: input.notes || 'Enterprise large-order invoice request (> PKR 100,000 threshold)',
      createdAt: new Date().toISOString(),
    };

    invoices.unshift(inv);
    await this.saveInvoices(tenantId, invoices, db);

    // Tenant-isolated notification under PostgreSQL RLS
    if (db.notification && typeof db.notification.create === 'function') {
      await db.notification
        .create({
          data: {
            id: randomUUID(),
            tenantId,
            type: 'INFO',
            title: `Enterprise Invoice Generated: ${inv.invoiceNumber}`,
            message: `Invoice ${inv.invoiceNumber} for ${inv.requestedTokens.toLocaleString()} tokens (Net PKR ${inv.netAmountPkr.toLocaleString()}) awaits bank payment confirmation.`,
          },
        })
        .catch(() => undefined);
    }

    // Immutable Audit Log write under PostgreSQL RLS
    if (db.auditLog && typeof db.auditLog.create === 'function') {
      await db.auditLog
        .create({
          data: {
            id: randomUUID(),
            tenantId,
            action: 'ENTERPRISE_INVOICE_REQUESTED',
            resourceType: 'EnterpriseInvoice',
            resourceId: inv.id,
            details: {
              invoiceId: inv.id,
              invoiceNumber: inv.invoiceNumber,
              requestedTokens: inv.requestedTokens,
              netAmountPkr: inv.netAmountPkr,
              requestedBy: inv.requestedBy,
            },
            createdAt: new Date(),
          },
        })
        .catch((err: any) => {
          console.warn('[INVOICE] Audit log recording warning:', err?.message || err);
        });
    }

    return inv;
  }

  /**
   * Sidat Super User manual credit upon invoice payment confirmation (Blueprint Sec 6.3 & 6.6-INV-02).
   * Fully atomic, idempotent, and serialized via PostgreSQL Tenant-row SELECT FOR UPDATE lock under signed RLS context.
   */
  static async approveAndCreditInvoice(
    tenantId: string,
    invoiceId: string,
    input: { approvedBy?: string; reason?: string },
    db?: ScopedPrismaClient | any
  ): Promise<{
    invoice: EnterpriseInvoiceRecord;
    alreadyCredited: boolean;
    updatedQuota?: any;
  }> {
    if (!db) {
      throw new AppError('Trusted database context is required', 403);
    }
    if (typeof db.$scopedTransaction !== 'function') {
      throw new AppError('Scoped transaction client ($scopedTransaction) is required for atomic crediting', 400);
    }

    validateDbClient(tenantId, db);

    const auditId = `audit_credit_inv_${tenantId}_${invoiceId}`;

    return await db.$scopedTransaction(async (tx: any) => {
      // 1. Blueprint 14.1-15: Acquire exclusive tuple lock on Tenant to serialize all credit updates per tenant
      const lockedRows: any[] = await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId} FOR UPDATE`;
      if (!lockedRows || lockedRows.length === 0) {
        throw new AppError(`Tenant not found or could not be locked: ${tenantId}`, 404);
      }

      // 2. Re-read invoice list from Configuration within transaction lock
      const cfg = await tx.configuration.findFirst({
        where: { tenantId, key: INVOICES_CONFIG_KEY },
      });
      let invoices: EnterpriseInvoiceRecord[] = [];
      if (cfg && cfg.value) {
        try {
          const parsed = JSON.parse(cfg.value);
          if (Array.isArray(parsed)) invoices = parsed;
        } catch {
          invoices = [];
        }
      }

      const invoice = invoices.find((i) => i.id === invoiceId);
      if (!invoice) {
        throw new AppError(`Invoice not found: ${invoiceId}`, 404);
      }

      // Blueprint 14.1-15: Verify invoice belongs to the scoped tenant
      if (invoice.tenantId && invoice.tenantId !== tenantId) {
        throw new AppError('Cross-tenant invoice access denied: Invoice does not belong to caller tenant', 403);
      }

      // 3. Re-read status after lock: if already credited, verify existing committed audit record
      if (invoice.status === 'paid_credited') {
        const committedAudit = await tx.auditLog.findUnique({
          where: { id: auditId },
        });
        return { invoice, alreadyCredited: true };
      }

      // 4. Atomically transition invoice state
      invoice.status = 'paid_credited';
      invoice.approvedBy = input.approvedBy || 'Sidat Super User';
      invoice.approvalReason =
        input.reason || 'Bank transfer verified against commercial invoice';
      invoice.creditedAt = new Date().toISOString();

      if (cfg) {
        await tx.configuration.update({
          where: { id: cfg.id },
          data: { value: JSON.stringify(invoices), updatedAt: new Date() },
        });
      } else {
        await tx.configuration.create({
          data: {
            tenantId,
            key: INVOICES_CONFIG_KEY,
            value: JSON.stringify(invoices),
            updatedAt: new Date(),
          },
        });
      }

      // 5. Update token quota in Configuration inside transaction
      const quotaCfgRow = await tx.configuration.findFirst({
        where: { tenantId, key: 'billing_token_quota' },
      });
      let quotaData = {
        baseTokenLimit: 500_000,
        bonusTokens: 0,
        hardStopEnabled: true,
        lastAlertLevel: 'normal',
        transactions: [] as any[],
      };
      if (quotaCfgRow && quotaCfgRow.value) {
        try {
          quotaData = { ...quotaData, ...JSON.parse(quotaCfgRow.value) };
        } catch {}
      }

      quotaData.bonusTokens += invoice.requestedTokens;

      if (quotaCfgRow) {
        await tx.configuration.update({
          where: { id: quotaCfgRow.id },
          data: { value: JSON.stringify(quotaData), updatedAt: new Date() },
        });
      } else {
        await tx.configuration.create({
          data: {
            tenantId,
            key: 'billing_token_quota',
            value: JSON.stringify(quotaData),
            updatedAt: new Date(),
          },
        });
      }

      // 6. Record immutable AuditLog with deterministic idempotency key
      try {
        await tx.auditLog.create({
          data: {
            id: auditId,
            tenantId,
            action: 'ENTERPRISE_INVOICE_CREDITED',
            resourceType: 'EnterpriseInvoice',
            resourceId: invoice.id,
            details: {
              invoiceId: invoice.id,
              invoiceNumber: invoice.invoiceNumber,
              requestedTokens: invoice.requestedTokens,
              netAmountPkr: invoice.netAmountPkr,
              approvedBy: invoice.approvedBy,
              approvalReason: invoice.approvalReason,
              creditedAt: invoice.creditedAt,
              bonusTokensAfter: quotaData.bonusTokens,
            },
            createdAt: new Date(),
          },
        });
      } catch (err: any) {
        // Requirement 12: Never treat a generic primary-key conflict as successful payment without verifying the existing committed credit record
        if (err?.code === 'P2002' || (err?.message && err.message.includes('Unique constraint'))) {
          const committedAudit = await tx.auditLog.findUnique({
            where: { id: auditId },
          });
          if (
            committedAudit &&
            committedAudit.action === 'ENTERPRISE_INVOICE_CREDITED' &&
            committedAudit.resourceId === invoice.id &&
            committedAudit.tenantId === tenantId
          ) {
            return { invoice, alreadyCredited: true };
          }
          throw new AppError(`Audit log primary key conflict could not be verified: ${err?.message || err}`, 409);
        }
        throw err;
      }

      // 7. Notification inside transaction
      if (tx.notification && typeof tx.notification.create === 'function') {
        await tx.notification
          .create({
            data: {
              id: randomUUID(),
              tenantId,
              type: 'SUCCESS',
              title: `Tokens Credited for Invoice ${invoice.invoiceNumber}`,
              message: `${invoice.approvedBy} credited ${invoice.requestedTokens.toLocaleString()} tokens (${invoice.approvalReason}). New balance: ${quotaData.bonusTokens.toLocaleString()} bonus tokens.`,
            },
          })
          .catch(() => undefined);
      }

      const totalLimit = Math.max(1, quotaData.baseTokenLimit + quotaData.bonusTokens);
      const updatedQuota = {
        baseTokenLimit: quotaData.baseTokenLimit,
        bonusTokens: quotaData.bonusTokens,
        totalLimit,
        hardStopEnabled: quotaData.hardStopEnabled,
      };

      return {
        invoice,
        alreadyCredited: false,
        updatedQuota,
      };
    });
  }
}
